/**
 * Non-Destructive Invoice-Payment Ledger Audit & Repair Script
 *
 * Usage:
 *   npx tsx scripts/verifyInvoiceLedger.ts          # Dry-run (read-only audit)
 *   npx tsx scripts/verifyInvoiceLedger.ts --fix    # Atomically repair mismatches
 */
import 'dotenv/config';
import prisma from '../src/lib/prisma.ts';
import { recalculateInvoiceTotals } from '../src/services/ledger.service.ts';

interface LedgerMismatch {
  id: string;
  documentNo: string;
  amount: number;
  actualReceived: number;
  expectedReceived: number;
  actualBalanceDue: number;
  expectedBalanceDue: number;
  actualStatus: string;
  expectedStatus: string;
}

function computeExpectedStatus(currentStatus: string, expectedBalanceDue: number): string {
  if (currentStatus === 'cancelled') return 'cancelled';
  if (expectedBalanceDue <= 0.005) return 'paid';
  if (currentStatus === 'overdue') return 'overdue';
  return 'pending';
}

async function main() {
  const applyFix = process.argv.includes('--fix');
  console.log(`\n[verifyInvoiceLedger] Mode: ${applyFix ? 'FIX (atomic repair)' : 'DRY-RUN (read-only)'}`);

  const [invoices, paymentSums] = await Promise.all([
    prisma.invoice.findMany({
      orderBy: { date: 'asc' },
      select: {
        id: true,
        documentNo: true,
        amount: true,
        received: true,
        balanceDue: true,
        status: true,
      },
    }),
    prisma.payment.groupBy({
      by: ['invoiceId'],
      _sum: { amountPaid: true },
    }),
  ]);

  const paymentSumByInvoiceId = new Map<string, number>();
  for (const row of paymentSums) {
    paymentSumByInvoiceId.set(row.invoiceId, Number(Number(row._sum.amountPaid ?? 0).toFixed(2)));
  }

  const mismatches: LedgerMismatch[] = [];

  for (const inv of invoices) {
    const amount = Number(Number(inv.amount ?? 0).toFixed(2));
    const actualReceived = Number(Number(inv.received ?? 0).toFixed(2));
    const actualBalanceDue = Number(Number(inv.balanceDue ?? 0).toFixed(2));
    const expectedReceived = paymentSumByInvoiceId.get(inv.id) ?? 0;
    const expectedBalanceDue = Math.max(0, Number((amount - expectedReceived).toFixed(2)));
    const expectedStatus = computeExpectedStatus(inv.status, expectedBalanceDue);

    const receivedDiff = Math.abs(actualReceived - expectedReceived) > 0.005;
    const balanceDiff = Math.abs(actualBalanceDue - expectedBalanceDue) > 0.005;
    const statusDiff = inv.status !== expectedStatus;

    if (receivedDiff || balanceDiff || statusDiff) {
      mismatches.push({
        id: inv.id,
        documentNo: inv.documentNo,
        amount,
        actualReceived,
        expectedReceived,
        actualBalanceDue,
        expectedBalanceDue,
        actualStatus: inv.status,
        expectedStatus,
      });
    }
  }

  console.log(`[verifyInvoiceLedger] Scanned ${invoices.length} invoice(s). Found ${mismatches.length} mismatch(es).`);

  if (mismatches.length === 0) {
    console.log('[verifyInvoiceLedger] All invoice ledgers are in sync.');
    return;
  }

  for (const m of mismatches) {
    console.log(
      `  - ${m.documentNo} (${m.id}) | amount=${m.amount.toFixed(2)} | ` +
      `received: ${m.actualReceived.toFixed(2)} -> ${m.expectedReceived.toFixed(2)} | ` +
      `balanceDue: ${m.actualBalanceDue.toFixed(2)} -> ${m.expectedBalanceDue.toFixed(2)} | ` +
      `status: ${m.actualStatus} -> ${m.expectedStatus}`,
    );
  }

  if (!applyFix) {
    console.log('\n[verifyInvoiceLedger] Dry-run complete. Re-run with --fix to repair mismatched invoices.');
    return;
  }

  let repairedCount = 0;
  for (const m of mismatches) {
    await prisma.$transaction(async (tx) => {
      await recalculateInvoiceTotals(tx, m.id);
    });
    repairedCount += 1;
  }

  console.log(`\n[verifyInvoiceLedger] Atomically repaired ${repairedCount} invoice(s).`);
}

main()
  .catch((err) => {
    console.error('[verifyInvoiceLedger] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
