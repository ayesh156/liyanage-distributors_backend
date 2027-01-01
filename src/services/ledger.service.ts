import { AppError } from '../utils/appError.ts';

function toMoneyNumber(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return parseFloat(numeric.toFixed(2));
}

let storeOutstandingBalanceColumnExists: boolean | undefined;

async function hasStoreOutstandingBalanceColumn(tx: any): Promise<boolean> {
  if (storeOutstandingBalanceColumnExists !== undefined) {
    return storeOutstandingBalanceColumnExists;
  }

  const rows = await tx.$queryRaw`
    SELECT COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'stores'
      AND COLUMN_NAME = 'outstandingBalance'
    LIMIT 1
  `;

  storeOutstandingBalanceColumnExists = Array.isArray(rows) && rows.length > 0;
  return storeOutstandingBalanceColumnExists;
}

/**
 * Recomputes and updates `stores.outstandingBalance` (if present in DB)
 * from all non-cancelled invoices with balanceDue > 0.
 */
export async function recomputeStoreOutstandingBalance(tx: any, storeId: string): Promise<number> {
  if (!storeId) return 0;

  const aggregate = await tx.invoice.aggregate({
    where: {
      storeId,
      status: { not: 'cancelled' },
      balanceDue: { gt: 0 },
    },
    _sum: { balanceDue: true },
  });

  const outstandingBalance = toMoneyNumber(aggregate?._sum?.balanceDue);
  const hasOutstandingColumn = await hasStoreOutstandingBalanceColumn(tx);

  if (hasOutstandingColumn) {
    await tx.$executeRaw`
      UPDATE stores
      SET outstandingBalance = ${outstandingBalance.toFixed(2)}
      WHERE id = ${storeId}
    `;
  }

  return outstandingBalance;
}

/**
 * Single-Source-of-Truth atomic invoice ledger recalculation.
 * MUST be invoked strictly inside an active `prisma.$transaction` (`tx`).
 *
 * Aggregates `SUM(amountPaid)` from `payments` for `invoiceId`, computes
 * `received`, `balanceDue`, and `status`, updates the `invoices` row,
 * and refreshes the parent store's outstanding balance.
 */
export async function recalculateInvoiceTotals(tx: any, invoiceId: string) {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true,
      documentNo: true,
      storeId: true,
      amount: true,
      status: true,
    },
  });

  if (!invoice) {
    throw new AppError(`Invoice ${invoiceId} not found`, 404);
  }

  const paymentAgg = await tx.payment.aggregate({
    where: { invoiceId: invoice.id },
    _sum: { amountPaid: true },
  });

  const received = toMoneyNumber(paymentAgg?._sum?.amountPaid ?? 0);
  const invoiceAmount = toMoneyNumber(invoice.amount);
  const balanceDue = Math.max(0, toMoneyNumber(invoiceAmount - received));

  let status = invoice.status;
  if (invoice.status !== 'cancelled') {
    if (balanceDue <= 0.005) {
      status = 'paid';
    } else if (invoice.status === 'overdue') {
      status = 'overdue';
    } else {
      status = 'pending';
    }
  }

  const updatedInvoice = await tx.invoice.update({
    where: { id: invoice.id },
    data: {
      received,
      balanceDue,
      status,
    },
    select: {
      id: true,
      documentNo: true,
      storeId: true,
      amount: true,
      received: true,
      balanceDue: true,
      status: true,
    },
  });

  await recomputeStoreOutstandingBalance(tx, invoice.storeId);

  return updatedInvoice;
}
