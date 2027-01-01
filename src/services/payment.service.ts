import prisma from '../lib/prisma.ts';
import { AppError } from '../utils/appError.ts';
import {
  recalculateInvoiceTotals,
  toMoneyNumber,
  computeBalanceDue,
} from './ledger.service.ts';
import {
  PaymentDTO,
  CreatePaymentInput,
  BulkPaymentInput,
  PaymentQueryParams,
  PaginatedResult,
} from '../types/index.ts';

function toDTO(record: any): PaymentDTO {
  return {
    id: record.id,
    date: record.date?.toISOString?.() || record.date,
    amountPaid: Number(record.amountPaid),
    description: record.description ?? undefined,
    notes: record.description ?? undefined,
    paymentMethod: record.paymentMethod as PaymentDTO['paymentMethod'],
    chequeNo: record.chequeNo ?? undefined,
    chequeNumber: record.chequeNo ?? undefined,
    referenceNo: record.chequeNo ?? undefined,
    bankName: record.bankName ?? undefined,
    branchName: record.branchName ?? undefined,
    recordedBy: record.invoice?.salesPerson?.name ?? undefined,
    invoiceId: record.invoiceId,
    invoiceDocumentNo: record.invoice?.documentNo ?? undefined,
    invoiceAmount: record.invoice?.amount ? Number(record.invoice.amount) : undefined,
    invoiceBalanceDue: record.invoice?.balanceDue ? Number(record.invoice.balanceDue) : undefined,
    invoiceStatus: record.invoice?.status as PaymentDTO['invoiceStatus'],
    storeName: record.invoice?.store?.name ?? undefined,
  };
}

export class PaymentService {
  /**
   * GET /api/payments
   * Paginated, filterable list of payments.
   */
  static async getAll(params: PaymentQueryParams): Promise<PaginatedResult<PaymentDTO>> {
    const { invoiceId, startDate, endDate, page = 1, limit = 50 } = params;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (invoiceId) where.invoiceId = invoiceId;
    if (startDate || endDate) {
      where.date = {};
      if (startDate) where.date.gte = new Date(startDate);
      if (endDate) where.date.lte = new Date(endDate);
    }

    const [total, items] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { date: 'desc' },
        include: {
          invoice: {
            select: {
              id: true,
              documentNo: true,
              amount: true,
              balanceDue: true,
              status: true,
              store: { select: { id: true, name: true } },
              salesPerson: { select: { id: true, name: true } },
            },
          },
        },
      }),
    ]);

    const pages = Math.ceil(total / limit);

    return {
      data: items.map(toDTO),
      pagination: { page, limit, total, pages },
    };
  }

  /**
   * GET /api/payments/:id
   */
  static async getById(id: string): Promise<PaymentDTO> {
    const item = await prisma.payment.findUnique({
      where: { id },
      include: {
        invoice: {
          include: {
            store: { select: { id: true, name: true } },
            salesPerson: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!item) {
      throw new AppError('Payment not found', 404);
    }

    return toDTO(item);
  }

  /**
   * POST /api/payments/collect
   *
   * ENTERPRISE PAYMENT COLLECTION WITH ATOMIC TRANSACTION.
   *
   * When a payment is collected:
   * 1. A new Payment record is INSERTED
   * 2. The corresponding Invoice is UPDATED:
   *    - received += amountPaid
   *    - balanceDue -= amountPaid
   *    - status dynamically adjusted (paid if fully cleared)
   *
   * BOTH operations happen inside a SINGLE Prisma $transaction.
   */
  static async collect(input: CreatePaymentInput): Promise<{ payment: PaymentDTO; invoice: any }> {
    if (!input.invoiceId) {
      throw new AppError('invoiceId is required', 400);
    }
    const payAmount = parseFloat(String(input.amountPaid));
    if (!payAmount || payAmount <= 0) {
      throw new AppError('amountPaid must be greater than 0', 400);
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Lock and read the invoice within the transaction
      const invoice = await tx.invoice.findUnique({
        where: { id: input.invoiceId },
        select: {
          id: true,
          documentNo: true,
          amount: true,
          received: true,
          balanceDue: true,
          status: true,
        },
      });

      if (!invoice) {
        throw new AppError(`Invoice ${input.invoiceId} not found`, 404);
      }

      const invoiceAmount = toMoneyNumber(invoice.amount);
      const livePaymentAgg = await tx.payment.aggregate({
        where: { invoiceId: invoice.id },
        _sum: { amountPaid: true },
      });
      const liveReceived = toMoneyNumber(livePaymentAgg?._sum?.amountPaid ?? 0);
      const liveBalance = computeBalanceDue(invoiceAmount, liveReceived);

      // 2. Validate: prevent over-collection beyond live remaining balance
      if (payAmount > liveBalance + 0.005) {
        throw new AppError(
          `Payment amount (${payAmount.toFixed(2)}) exceeds outstanding balance (${liveBalance.toFixed(2)}). ` +
          `Maximum collectible: ${liveBalance.toFixed(2)}`,
          400,
        );
      }

      // 3. Enforce 5-second duplicate-submission guard
      const paymentMethodVal = (input.paymentMethod || 'cash') as any;
      const fiveSecondsAgo = new Date(Date.now() - 5000);
      const recentDuplicate = await tx.payment.findFirst({
        where: {
          invoiceId: invoice.id,
          amountPaid: payAmount,
          paymentMethod: paymentMethodVal,
          createdAt: { gte: fiveSecondsAgo },
        },
        select: { id: true },
      });
      if (recentDuplicate) {
        throw new AppError('Duplicate payment submission detected. Please wait a moment before retrying.', 409);
      }

      // 4. INSERT the Payment record
      const payment = await tx.payment.create({
        data: {
          invoiceId: input.invoiceId,
          date: input.date ? new Date(input.date) : new Date(),
          amountPaid: payAmount,
          description: input.description || `Payment collected for ${invoice.documentNo}`,
          paymentMethod: paymentMethodVal,
          chequeNo: input.chequeNo || null,
        },
      });

      // 5. Atomically recalculate invoice totals
      const updatedInvoice = await recalculateInvoiceTotals(tx, invoice.id);

      return { payment: toDTO(payment), invoice: updatedInvoice };
    });

    return result;
  }

  /**
   * POST /api/payments/bulk-collect
   * Collect payments for multiple invoices in a single atomic transaction.
   */
  static async bulkCollect(input: BulkPaymentInput): Promise<any[]> {
    if (!input.payments || input.payments.length === 0) {
      throw new AppError('payments must be a non-empty array', 400);
    }

    // Validate all payments first
    for (const p of input.payments) {
      if (!p.invoiceId) {
        throw new AppError('All payments must have an invoiceId', 400);
      }
      if (!p.amountPaid || parseFloat(String(p.amountPaid)) <= 0) {
        throw new AppError(`All payments must have amountPaid > 0. Check invoice ${p.invoiceId}.`, 400);
      }
    }

    const results = await prisma.$transaction(async (tx) => {
      const processed: any[] = [];

      for (const p of input.payments) {
        const payAmount = parseFloat(String(p.amountPaid));

        const invoice = await tx.invoice.findUnique({
          where: { id: p.invoiceId },
          select: { id: true, documentNo: true, amount: true, received: true, balanceDue: true, status: true },
        });

        if (!invoice) {
          throw new AppError(`Invoice ${p.invoiceId} not found - rolling back all payments`, 404);
        }

        const invoiceAmount = toMoneyNumber(invoice.amount);
        const livePaymentAgg = await tx.payment.aggregate({
          where: { invoiceId: invoice.id },
          _sum: { amountPaid: true },
        });
        const liveReceived = toMoneyNumber(livePaymentAgg?._sum?.amountPaid ?? 0);
        const liveBalance = computeBalanceDue(invoiceAmount, liveReceived);

        if (payAmount > liveBalance + 0.005) {
          throw new AppError(
            `Payment ${payAmount.toFixed(2)} exceeds balance ${liveBalance.toFixed(2)} for invoice ${invoice.documentNo}. Rolling back.`,
            400,
          );
        }

        const paymentMethodVal = (p.paymentMethod || 'cash') as any;
        const fiveSecondsAgo = new Date(Date.now() - 5000);
        const recentDuplicate = await tx.payment.findFirst({
          where: {
            invoiceId: invoice.id,
            amountPaid: payAmount,
            paymentMethod: paymentMethodVal,
            createdAt: { gte: fiveSecondsAgo },
          },
          select: { id: true },
        });
        if (recentDuplicate) {
          throw new AppError(`Duplicate payment submission detected for invoice ${invoice.documentNo}. Rolling back.`, 409);
        }

        const payment = await tx.payment.create({
          data: {
            invoiceId: p.invoiceId,
            date: p.date ? new Date(p.date) : new Date(),
            amountPaid: payAmount,
            description: p.description || `Bulk payment for ${invoice.documentNo}`,
            paymentMethod: paymentMethodVal,
            chequeNo: p.chequeNo || null,
          },
        });

        const updatedInvoice = await recalculateInvoiceTotals(tx, invoice.id);

        processed.push({ payment: toDTO(payment), invoice: updatedInvoice });
      }

      return processed;
    });

    return results;
  }

  /**
   * DELETE /api/payments/:id (Reverse payment)
   * Reverses a payment and updates the invoice accordingly.
   * Uses a transaction to ensure atomic reversal.
   */
  static async reverse(id: string): Promise<{ payment: any; invoice: any }> {
    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id },
        select: { id: true, invoiceId: true, amountPaid: true },
      });

      if (!payment) {
        throw new AppError('Payment not found', 404);
      }

      await tx.payment.delete({ where: { id: payment.id } });
      const updatedInvoice = await recalculateInvoiceTotals(tx, payment.invoiceId);

      return { payment: { id: payment.id, amountPaid: payment.amountPaid }, invoice: updatedInvoice };
    });

    return result;
  }
}
