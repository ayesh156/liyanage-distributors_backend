import 'dotenv/config';
import prisma from '../src/lib/prisma.ts';
import { recalculateInvoiceTotals } from '../src/services/ledger.service.ts';

function toMoney(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? parseFloat(n.toFixed(2)) : 0;
}

interface MismatchRecord {
  id: string;
  documentNo: string;
  storeName: string;
  amount: number;
  storedReceived: number;
  expectedReceived: number;
  storedBalanceDue: number;
  expectedBalanceDue: number;
  storedStatus: string;
  expectedStatus: string;
}

async function verifyInvoiceLedger() {
  const shouldFix = process.argv.includes('--fix');
  console.log(`\n[Ledger Audit] Scanning all invoices (${shouldFix ? 'FIX MODE' : 'DRY-RUN MODE'})...\n`);

  const invoices = await prisma.invoice.findMany({
    select: {
      id: true,
      documentNo: true,
      amount: true,
      received: true,
      balanceDue: true,
      status: true,
      store: { select: { name: true } },
    },
    orderBy: { date: 'desc' },
  });

  const paymentSums = await prisma.payment.groupBy({
    by: ['invoiceId'],
    _sum: { amountPaid: true },
  });

  const sumByInvoiceId = new Map<string, number>();
  for (const row of paymentSums) {
    sumByInvoiceId.set(row.invoiceId, toMoney(row._sum.amountPaid ?? 0));
  }

  const mismatches: MismatchRecord[] = [];

  for (const inv of invoices) {
    const amount = toMoney(inv.amount);
    const storedReceived = toMoney(inv.received);
    const storedBalanceDue = toMoney(inv.balanceDue);
    const expectedReceived = sumByInvoiceId.get(inv.id) ?? 0;
    const expectedBalanceDue = Math.max(0, toMoney(amount - expectedReceived));

    let expectedStatus = inv.status;
    if (inv.status !== 'cancelled') {
      if (expectedBalanceDue <= 0.005) {
        expectedStatus = 'paid';
      } else if (inv.status === 'overdue') {
        expectedStatus = 'overdue';
      } else {
        expectedStatus = 'pending';
      }
    }

    const receivedDiffers = Math.abs(storedReceived - expectedReceived) > 0.005;
    const balanceDiffers = Math.abs(storedBalanceDue - expectedBalanceDue) > 0.005;
    const statusDiffers = inv.status !== expectedStatus;

    if (receivedDiffers || balanceDiffers || statusDiffers) {
      mismatches.push({
        id: inv.id,
        documentNo: inv.documentNo,
        storeName: inv.store?.name ?? 'Unknown Store',
        amount,
        storedReceived,
        expectedReceived,
        storedBalanceDue,
        expectedBalanceDue,
        storedStatus: inv.status,
        expectedStatus,
      });
    }
  }

  if (mismatches.length === 0) {
    console.log(`[Ledger Audit] OK: All ${invoices.length} invoices are 100% consistent with the payments table.\n`);
    return;
  }

  console.warn(`[Ledger Audit] Found ${mismatches.length} mismatched invoice(s) out of ${invoices.length}:\n`);
  for (const m of mismatches) {
    console.warn(
      ` - ${m.documentNo} (${m.id}) [${m.storeName}] | Amount: ${m.amount.toFixed(2)} | ` +
      `Received: ${m.storedReceived.toFixed(2)} -> ${m.expectedReceived.toFixed(2)} | ` +
      `BalanceDue: ${m.storedBalanceDue.toFixed(2)} -> ${m.expectedBalanceDue.toFixed(2)} | ` +
      `Status: ${m.storedStatus} -> ${m.expectedStatus}`,
    );
  }

  if (!shouldFix) {
    console.log('\n[Ledger Audit] Dry-run complete. Re-run with `--fix` to repair mismatched invoices.\n');
    return;
  }

  console.log('\n[Ledger Audit] Applying atomic recalculation fixes...');
  let fixedCount = 0;
  for (const m of mismatches) {
    await prisma.$transaction(async (tx) => {
      await recalculateInvoiceTotals(tx, m.id);
    });
    fixedCount += 1;
  }
  console.log(`[Ledger Audit] Successfully repaired ${fixedCount} invoice(s).\n`);
}

verifyInvoiceLedger()
  .catch((err) => {
    console.error('[Ledger Audit] Error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
