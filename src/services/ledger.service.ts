import { InvoiceStatus } from '@prisma/client';
import { AppError } from '../utils/appError.ts';

export function toMoneyNumber(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return parseFloat(numeric.toFixed(2));
}

export function computeBalanceDue(amount: unknown, received: unknown): number {
  const computed = parseFloat((Number(amount) - Number(received)).toFixed(2));
  return Math.max(0, Number.isFinite(computed) ? computed : 0);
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
 * Recomputes cached outstandingBalance on stores if the column exists.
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
 * Single source of truth for invoice ledger reconciliation.
 * Must be called inside an active prisma.$transaction(tx).
 *
 * Aggregates SUM(payments.amountPaid) for invoiceId, computes received,
 * balanceDue, and status, updates the invoice row atomically, and
 * refreshes the parent store's cached outstanding balance if present.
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

  const sumAmountPaid = Number(paymentAgg?._sum?.amountPaid ?? 0);
  const received = Number(sumAmountPaid.toFixed(2));
  const invoiceAmount = Number(invoice.amount ?? 0);
  const balanceDue = Math.max(0, Number((invoiceAmount - received).toFixed(2)));

  let status: InvoiceStatus = invoice.status;
  if (invoice.status === 'cancelled') {
    status = 'cancelled';
  } else if (balanceDue <= 0.005) {
    status = 'paid';
  } else if (invoice.status === 'overdue') {
    status = 'overdue';
  } else {
    status = 'pending';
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
