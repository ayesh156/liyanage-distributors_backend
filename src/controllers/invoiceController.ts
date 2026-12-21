import prisma, { withTransactionRetry } from '../lib/prisma.ts';
import { PaymentMethod } from '@prisma/client';
import { syncInvoiceVanStockDelta, type InvoiceStockDeltaItem } from '../services/vanStock.service.ts';
import { AppError } from '../utils/appError.ts';

interface PaymentPayload {
  paymentSelector?: unknown;
  paymentMethod?: unknown;
  paymentMode?: unknown;
  docType?: unknown;
  bankSlip?: unknown;
}

function normalizeText(value) {
  const text = String(value ?? '').trim();
  return text.length > 0 ? text : null;
}

function normalizeSelector(value) {
  return String(value ?? '').trim().toUpperCase().replace(/[-_\s]+/g, '_');
}

function hasNonEmptyValue(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function normalizeOptionalText(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const text = String(value).trim();
  return text.length > 0 ? text : fallback;
}

function stripTrailingNoToken(value) {
  const normalized = normalizeOptionalText(value, null);
  if (!normalized) return normalized;
  return normalized.replace(/_no$/i, '').trim();
}

function normalizeOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return 0;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? parseFloat(numeric.toFixed(2)) : 0;
}

// Detects whether the invoice/payment payload represents a cheque or bank transaction.
function isChequeTransaction(payload: PaymentPayload = {}) {
  const paymentMethod = resolvePaymentMethodValue(payload);

  return (
    paymentMethod === PaymentMethod.cheque ||
    paymentMethod === PaymentMethod.bank_transfer ||
    Boolean(payload.bankSlip)
  );
}

// Resolves legacy payment selectors into the canonical Prisma payment method.
function resolvePaymentMethodValue(payload: PaymentPayload = {}) {
  const selector = normalizeSelector(
    payload.paymentSelector ||
    payload.paymentMethod ||
    payload.paymentMode ||
    payload.docType,
  );

  if (Boolean(payload.bankSlip)) {
    return PaymentMethod.bank_transfer;
  }

  switch (selector) {
    case 'BANK_SLIP':
    case 'BANKSLIP':
    case 'BANK_SLIP_PAYMENT':
    case 'BANK_TRANSFER':
      return PaymentMethod.bank_transfer;

    case 'CHEQUE':
    case 'CHECK':
    case 'CHEQUE_PAYMENT':
    case 'CHECK_PAYMENT':
      return PaymentMethod.cheque;

    case 'CASH':
    case 'CASH_PAYMENT':
    default:
      return PaymentMethod.cash;
  }
}

function toMoneyNumber(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return parseFloat(numeric.toFixed(2));
}

function computeBalanceDue(amount, received) {
  const computedBalanceDue = parseFloat((Number(amount) - Number(received)).toFixed(2));
  return Math.max(0, Number.isFinite(computedBalanceDue) ? computedBalanceDue : 0);
}

/**
 * Aggregates item quantities by productId for exact van stock delta reconciliation.
 */
function aggregateQuantitiesByProduct(items: Array<{ productId: number; quantity: number; unitPrice?: unknown; productName?: string; deductedFromVan?: boolean }>) {
  const map = new Map<number, { quantity: number; unitPrice: number; productName: string }>();
  for (const item of items) {
    if (item.deductedFromVan === false) continue;
    const pid = Number(item.productId);
    const qty = Number(item.quantity);
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
    const existing = map.get(pid);
    if (existing) {
      existing.quantity = Math.round((existing.quantity + qty) * 10000) / 10000;
    } else {
      map.set(pid, {
        quantity: qty,
        unitPrice: Number(item.unitPrice) || 0,
        productName: item.productName || `Product #${pid}`,
      });
    }
  }
  return map;
}

/**
 * Normalizes incoming invoice line items against the Product catalog and computes
 * authoritative line totals and calculatedSubtotal.
 */
async function buildNormalizedInvoiceItems(tx: any, rawItems: any[]) {
  const productIds = Array.from(
    new Set(
      rawItems
        .map((item) => Number(item.productId))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  );

  if (productIds.length === 0) {
    throw new AppError('Itemized invoice must contain valid product IDs.', 400);
  }

  const products = await tx.product.findMany({
    where: { id: { in: productIds } },
  });
  const productMap = new Map<number, any>(products.map((p: any) => [p.id, p]));

  let calculatedSubtotal = 0;
  const normalizedItems = rawItems.map((raw) => {
    const productId = Number(raw.productId);
    const product = productMap.get(productId);
    if (!product) {
      throw new AppError(`Product ID ${productId} not found in catalog.`, 400);
    }
    const quantity = Number(raw.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new AppError(`Quantity for ${product.name} must be greater than 0.`, 400);
    }

    const unitPrice =
      raw.unitPrice !== undefined && raw.unitPrice !== null && raw.unitPrice !== '' && Number.isFinite(Number(raw.unitPrice))
        ? toMoneyNumber(raw.unitPrice)
        : toMoneyNumber(product.basePrice);
    const discountPercent =
      raw.discountPercent !== undefined && raw.discountPercent !== null && raw.discountPercent !== '' && Number.isFinite(Number(raw.discountPercent))
        ? Math.max(0, Math.min(100, Number(raw.discountPercent)))
        : Number(product.companyDiscountPercent || 0);

    const netUnitPrice = unitPrice * (1 - discountPercent / 100);
    const lineTotal = toMoneyNumber(netUnitPrice * quantity);
    calculatedSubtotal = toMoneyNumber(calculatedSubtotal + lineTotal);

    return {
      productId,
      sku: normalizeOptionalText(raw.sku, product.sku) || '',
      productName: normalizeOptionalText(raw.productName, product.name) || product.name,
      unit: normalizeOptionalText(raw.unit, product.unit) || 'Unit',
      quantity: Math.round(quantity * 10000) / 10000,
      unitPrice,
      discountPercent,
      lineTotal,
      deductedFromVan: raw.deductedFromVan !== false,
    };
  });

  return { normalizedItems, calculatedSubtotal };
}

async function resolveUniqueInvoiceDocumentNo(inputDocumentNo) {
  let candidate = normalizeOptionalText(inputDocumentNo, null) || `INV-${Date.now()}`;

  while (true) {
    const existingInvoice = await prisma.invoice.findUnique({
      where: { documentNo: candidate },
      select: { id: true },
    });

    if (!existingInvoice) return candidate;

    const suffixMatch = candidate.match(/^(.*)_(\d+)$/);
    if (suffixMatch) {
      const baseCode = suffixMatch[1];
      const suffixValue = Number(suffixMatch[2]);
      candidate = `${baseCode}_${suffixValue + 1}`;
    } else {
      candidate = `${candidate}_1`;
    }
  }
}

let storeOutstandingBalanceColumnExists;

async function hasStoreOutstandingBalanceColumn(tx) {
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

async function recomputeStoreOutstandingBalance(tx, storeId) {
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

async function compileLedgerAggregates(tx) {
  const [invoiceAggregate, statusBuckets, storeBuckets] = await Promise.all([
    tx.invoice.aggregate({
      where: { status: { not: 'cancelled' } },
      _sum: {
        amount: true,
        received: true,
        balanceDue: true,
      },
      _count: { _all: true },
    }),
    tx.invoice.groupBy({
      by: ['status'],
      _count: { _all: true },
    }),
    tx.invoice.groupBy({
      by: ['storeId'],
      where: {
        status: { not: 'cancelled' },
        balanceDue: { gt: 0 },
      },
      _sum: { balanceDue: true },
    }),
  ]);

  return {
    totals: {
      totalBilled: toMoneyNumber(invoiceAggregate?._sum?.amount),
      totalReceived: toMoneyNumber(invoiceAggregate?._sum?.received),
      totalOutstanding: toMoneyNumber(invoiceAggregate?._sum?.balanceDue),
      count: invoiceAggregate?._count?._all || 0,
    },
    statusBuckets,
    stores: storeBuckets.map((bucket) => ({
      storeId: bucket.storeId,
      outstanding: toMoneyNumber(bucket?._sum?.balanceDue),
    })),
  };
}

/**
 * Invoice Controller (Core Ledger)
 * Handles all invoice operations with dynamic balance calculations.
 * When an invoice is created, balanceDue is calculated as: amount - received.
 */
const invoiceController = {
  /**
   * GET /api/invoices
   * List all invoices with filtering, search, and pagination.
   */
  async list(req, res) {
    try {
      const {
        search,
        storeId,
        salesPersonId,
        status,
        docType,
        startDate,
        endDate,
        cleared,
        outstandingOnly,
        page = 1,
        limit = 50,
      } = req.query;
      const skip = (parseInt(page) - 1) * parseInt(limit);

      const where: any = {};
      if (search) {
        where.OR = [
          { documentNo: { contains: search } },
          { description: { contains: search } },
          { chequeNo: { contains: search } },
        ];
      }
      if (storeId) where.storeId = storeId;
      if (salesPersonId) where.salesPersonId = salesPersonId;
      if (status) where.status = status;
      if (docType) where.docType = docType;
      if (String(cleared).toLowerCase() === 'true') {
        where.balanceDue = { lte: 0 };
        where.status = { not: 'cancelled' };
      } else if (String(outstandingOnly).toLowerCase() === 'true') {
        where.balanceDue = { gt: 0 };
        where.status = { not: 'cancelled' };
      }
      if (startDate || endDate) {
        where.date = {};
        if (startDate) where.date.gte = new Date(startDate);
        if (endDate) where.date.lte = new Date(endDate);
      }

      const [invoices, total] = await Promise.all([
        prisma.invoice.findMany({
          where,
          skip,
          take: parseInt(limit),
          orderBy: { date: 'desc' },
          include: {
            store: {
              select: {
                id: true,
                name: true,
                route: {
                  select: { id: true, name: true },
                },
              },
            },
            salesPerson: { select: { id: true, name: true } },
            items: {
              orderBy: { createdAt: 'asc' },
            },
            payments: {
              orderBy: { date: 'desc' },
              select: {
                id: true,
                date: true,
                amountPaid: true,
                description: true,
                paymentMethod: true,
                chequeNo: true,
                bankName: true,
                branchName: true,
                createdAt: true,
                invoiceId: true,
              },
            },
          },
        }),
        prisma.invoice.count({ where }),
      ]);

      // Enrich payments with all payment metadata fields
      const enrichedInvoices = invoices.map((inv: any) => ({
        ...inv,
        payments: (inv.payments || []).map((p: any) => ({
          ...p,
          chequeNumber: p.chequeNo ?? null,
          bankName: p.bankName ?? null,
          branchName: p.branchName ?? null,
          referenceNo: p.chequeNo ?? null,
          notes: p.description ?? null,
          recordedBy: inv.salesPerson?.name ?? null,
        })),
      }));

      res.json({
        success: true,
        data: enrichedInvoices,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / parseInt(limit)),
        },
      });
    } catch (error) {
      console.error('Error listing invoices:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * GET /api/invoices/outstanding
   * ---------------------------------------------------------------
   * FULL OUTSTANDING REPORT ENDPOINT
   * ---------------------------------------------------------------
   *
   * Returns all invoice rows with balance calculations, ordered by date ASC.
   * The frontend groups them by store and computes running balances
   * for the per-shop accordion in the Outstanding Report view.
   *
   * Query params:
   *   storeId   - Filter to a single store (optional)
   *   page      - Page number (default 1)
   *   limit     - Items per page (default 5000 for full dataset)
   */
  async outstanding(req, res) {
    try {
      const {
        storeId,
        startDate,
        endDate,
        year,
        month,
        aging,
        page = 1,
        limit = 5000,
      } = req.query;

      const where: any = {};
      if (storeId) where.storeId = storeId;

      const yearNum = Number(year);
      const monthNum = Number(month);
      const hasYear = Number.isInteger(yearNum) && yearNum >= 1900 && yearNum <= 9999;
      const hasMonth = Number.isInteger(monthNum) && monthNum >= 1 && monthNum <= 12;

      if (startDate || endDate) {
        where.date = {};
        if (startDate) where.date.gte = new Date(startDate);
        if (endDate) where.date.lte = new Date(endDate);
      } else if (hasYear && hasMonth) {
        where.date = {
          gte: new Date(Date.UTC(yearNum, monthNum - 1, 1)),
          lt: new Date(Date.UTC(yearNum, monthNum, 1)),
        };
      } else if (hasYear) {
        where.date = {
          gte: new Date(Date.UTC(yearNum, 0, 1)),
          lt: new Date(Date.UTC(yearNum + 1, 0, 1)),
        };
      }

      const agingMatch = String(aging || '').trim().toLowerCase().match(/^(\d+)d$/);
      const agingDays = agingMatch ? Number(agingMatch[1]) : null;
      const agingCutoff = agingDays && Number.isFinite(agingDays)
        ? new Date(Date.now() - (agingDays * 24 * 60 * 60 * 1000))
        : null;

      const invoices = await prisma.invoice.findMany({
        where,
        orderBy: [{ storeId: 'asc' }, { date: 'asc' }],
        select: {
          id: true,
          documentNo: true,
          date: true,
          docType: true,
          description: true,
          amount: true,
          received: true,
          balanceDue: true,
          status: true,
          chequeNo: true,
          bankName: true,
          branchName: true,
          storeId: true,
          store: {
            select: {
              id: true,
              name: true,
              phone: true,
              route: {
                select: { id: true, name: true },
              },
            },
          },
          payments: {
            orderBy: { date: 'asc' },
            select: {
              id: true,
              date: true,
              amountPaid: true,
              description: true,
              paymentMethod: true,
              chequeNo: true,
              bankName: true,
              branchName: true,
              createdAt: true,
              invoiceId: true,
            },
          },
        },
      });

      const filteredInvoices = invoices.filter((invoice) => {
        const computedBalanceDue = computeBalanceDue(invoice.amount, invoice.received);
        if (computedBalanceDue <= 0) return false;
        if (agingCutoff) {
          const postingDate = new Date(invoice.date);
          if (!(postingDate < agingCutoff)) return false;
        }
        return true;
      });

      const total = filteredInvoices.length;
      const skip = (parseInt(page) - 1) * parseInt(limit);
      
      const pagedInvoices = filteredInvoices.slice(skip, skip + parseInt(limit)).map((invoice: any) => {
        // Safe route extraction: supports Relation Object, String, or routeName
        const rawRoute = invoice.store?.route;
        const resolvedRouteName = 
          (typeof rawRoute === 'object' && rawRoute !== null ? rawRoute.name : null) ||
          (typeof rawRoute === 'string' && rawRoute.trim() !== '' ? rawRoute.trim() : null) ||
          invoice.store?.routeName ||
          invoice.route ||
          'Unassigned Route';

        return {
          ...invoice,
          route: resolvedRouteName,
          routeName: resolvedRouteName,
          store: {
            ...invoice.store,
            route: resolvedRouteName,
            routeName: resolvedRouteName,
          },
          payments: (invoice.payments || []).map((p: any) => ({
            ...p,
            chequeNumber: p.chequeNo ?? null,
            bankName: p.bankName ?? null,
            branchName: p.branchName ?? null,
            referenceNo: p.chequeNo ?? null,
            notes: p.description ?? null,
            recordedBy: invoice.salesPerson?.name ?? null,
          })),
        };
      });

      res.json({
        success: true,
        data: pagedInvoices,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / parseInt(limit)),
        },
      });
    } catch (error) {
      console.error('Error fetching outstanding report:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * GET /api/invoices/cleared
   * Dedicated Cleared / Paid Invoice History endpoint (balanceDue === 0).
   * Keeps settled cash/paid bills separate from active outstanding lists while
   * preserving full line items, manual total override metadata, and payments.
   */
  async cleared(req, res) {
    try {
      const {
        storeId,
        salesPersonId,
        search,
        startDate,
        endDate,
        page = 1,
        limit = 100,
      } = req.query;

      const where: any = {
        status: { not: 'cancelled' },
        balanceDue: { lte: 0 },
      };

      if (storeId) where.storeId = storeId;
      if (salesPersonId) where.salesPersonId = salesPersonId;
      if (search) {
        const q = String(search).trim();
        if (q) {
          where.OR = [
            { documentNo: { contains: q } },
            { description: { contains: q } },
            { chequeNo: { contains: q } },
            { store: { name: { contains: q } } },
          ];
        }
      }
      if (startDate || endDate) {
        where.date = {};
        if (startDate) where.date.gte = new Date(startDate);
        if (endDate) where.date.lte = new Date(endDate);
      }

      const skip = (parseInt(page) - 1) * parseInt(limit);

      const [invoices, total] = await Promise.all([
        prisma.invoice.findMany({
          where,
          skip,
          take: parseInt(limit),
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
          include: {
            store: {
              select: {
                id: true,
                name: true,
                phone: true,
                route: { select: { id: true, name: true } },
              },
            },
            salesPerson: { select: { id: true, name: true } },
            items: {
              orderBy: { createdAt: 'asc' },
            },
            payments: {
              orderBy: { date: 'desc' },
              select: {
                id: true,
                date: true,
                amountPaid: true,
                description: true,
                paymentMethod: true,
                chequeNo: true,
                bankName: true,
                branchName: true,
                createdAt: true,
                invoiceId: true,
              },
            },
          },
        }),
        prisma.invoice.count({ where }),
      ]);

      const enriched = invoices.map((inv: any) => ({
        ...inv,
        payments: (inv.payments || []).map((p: any) => ({
          ...p,
          chequeNumber: p.chequeNo ?? null,
          bankName: p.bankName ?? null,
          branchName: p.branchName ?? null,
          referenceNo: p.chequeNo ?? null,
          notes: p.description ?? null,
          recordedBy: inv.salesPerson?.name ?? null,
        })),
      }));

      res.json({
        success: true,
        data: enriched,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / parseInt(limit)),
        },
      });
    } catch (error) {
      console.error('Error fetching cleared invoices:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * GET /api/invoices/summary
   * Aggregate summary of all invoices for dashboard metrics.
   */
  async summary(req, res) {
    try {
      const { startDate, endDate } = req.query;

      const where: any = {};
      if (startDate || endDate) {
        where.date = {};
        if (startDate) where.date.gte = new Date(startDate);
        if (endDate) where.date.lte = new Date(endDate);
      }

      where.status = { not: 'cancelled' };

      const [aggregate, statusBuckets] = await Promise.all([
        prisma.invoice.aggregate({
          where,
          _sum: {
            amount: true,
            received: true,
            balanceDue: true,
          },
          _count: { _all: true },
        }),
        prisma.invoice.groupBy({
          where,
          by: ['status'],
          _count: { _all: true },
        }),
      ]);

      const metrics: any = {
        totalBilled: toMoneyNumber(aggregate?._sum?.amount),
        totalReceived: toMoneyNumber(aggregate?._sum?.received),
        totalOutstanding: toMoneyNumber(aggregate?._sum?.balanceDue),
        count: aggregate?._count?._all || 0,
        paidCount: 0,
        pendingCount: 0,
        overdueCount: 0,
      };

      statusBuckets.forEach((bucket) => {
        if (bucket.status === 'paid') metrics.paidCount = bucket._count._all;
        if (bucket.status === 'pending') metrics.pendingCount = bucket._count._all;
        if (bucket.status === 'overdue') metrics.overdueCount = bucket._count._all;
      });

      metrics.collectionRate =
        metrics.totalBilled > 0
          ? ((metrics.totalReceived / metrics.totalBilled) * 100).toFixed(2)
          : '0.00';

      res.json({ success: true, data: metrics });
    } catch (error) {
      console.error('Error computing invoice summary:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * GET /api/invoices/:id
   * Get a single invoice by ID with full relational data.
   */
  async getById(req, res) {
    try {
      const { id } = req.params;
      const invoice = await prisma.invoice.findUnique({
        where: { id },
        include: {
          store: true,
          salesPerson: true,
          items: { orderBy: { createdAt: 'asc' } },
          payments: {
            orderBy: { date: 'desc' },
          },
        },
      });

      if (!invoice) {
        return res.status(404).json({ success: false, error: 'Invoice not found' });
      }

      // Enrich payments with all payment metadata fields
      const enrichedPayments = (invoice.payments || []).map((p: any) => ({
        ...p,
        chequeNumber: p.chequeNo ?? null,
        bankName: p.bankName ?? null,
        branchName: p.branchName ?? null,
        referenceNo: p.chequeNo ?? null,
        notes: p.description ?? null,
        recordedBy: invoice.salesPerson?.name ?? null,
      }));

      res.json({ success: true, data: { ...invoice, payments: enrichedPayments } });
    } catch (error) {
      console.error('Error getting invoice:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * GET /api/invoices/document/:documentNo
   * Get an invoice by its document number.
   */
  async getByDocumentNo(req, res) {
    try {
      const { documentNo } = req.params;
      const invoice = await prisma.invoice.findUnique({
        where: { documentNo },
        include: {
          store: true,
          salesPerson: true,
          items: { orderBy: { createdAt: 'asc' } },
          payments: { orderBy: { date: 'desc' } },
        },
      });

      if (!invoice) {
        return res.status(404).json({ success: false, error: 'Invoice not found' });
      }

      // Enrich payments with all payment metadata fields
      const enrichedPayments = (invoice.payments || []).map((p: any) => ({
        ...p,
        chequeNumber: p.chequeNo ?? null,
        bankName: p.bankName ?? null,
        branchName: p.branchName ?? null,
        referenceNo: p.chequeNo ?? null,
        notes: p.description ?? null,
        recordedBy: invoice.salesPerson?.name ?? null,
      }));

      res.json({ success: true, data: { ...invoice, payments: enrichedPayments } });
    } catch (error) {
      console.error('Error getting invoice by document no:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * POST /api/invoices
   * Create a new invoice with dynamic balance calculations.
   * Supports both legacy lump-sum invoices (hasLineItems = false) and
   * itemized van-stock invoices (hasLineItems = true) with manual total override
   * and atomic daily van stock deduction inside withTransactionRetry.
   */
  async create(req, res, next) {
    try {
      const {
        storeId,
        salesPersonId,
        date,
        docType = 'Invoice',
        paymentMode,
        paymentMethod,
        description,
        amount,
        documentNo,
        docNo,
        received = 0,
        paidInFull = false,
        chequeNo,
        bankName,
        branchName,
        status,
        vehicleId,
        manualTotal,
        isManualTotal,
        items,
      } = req.body;

      // Validation
      if (!storeId) {
        return res.status(400).json({ success: false, error: 'storeId is required' });
      }
      if (!salesPersonId) {
        return res.status(400).json({ success: false, error: 'salesPersonId is required' });
      }

      const normalizedDocumentNo = stripTrailingNoToken(documentNo ?? docNo) || `INV-${Date.now()}`;
      const safeDocumentNo = await resolveUniqueInvoiceDocumentNo(normalizedDocumentNo);
      const safeDescription = stripTrailingNoToken(description);
      const invoiceDate = date ? new Date(date) : new Date();
      const hasItems = Array.isArray(items) && items.length > 0;

      // Verify store and sales person exist
      const [store, salesPerson] = await Promise.all([
        prisma.store.findUnique({ where: { id: storeId } }),
        prisma.salesPerson.findUnique({ where: { id: salesPersonId } }),
      ]);

      if (!store) {
        return res.status(400).json({ success: false, error: 'Store not found' });
      }
      if (!salesPerson) {
        return res.status(400).json({ success: false, error: 'Sales person not found' });
      }

      const resolvedPaymentMethod = resolvePaymentMethodValue({ paymentMode, paymentMethod });
      const isBankBasedMethod = resolvedPaymentMethod === PaymentMethod.cheque || resolvedPaymentMethod === PaymentMethod.bank_transfer;
      const normalizedChequeNo = normalizeOptionalText(chequeNo);
      const normalizedBankName = normalizeOptionalText(bankName);
      const normalizedBranchName = normalizeOptionalText(branchName);
      const actorName = (req as any).user?.username || salesPerson.name;

      const invoice = await withTransactionRetry(
        async (tx) => {
          let finalAmount = normalizeOptionalNumber(amount);
          let calculatedSubtotal: number | null = null;
          let isManualTotalFlag = false;
          let roundingAdjustment = 0;
          let normalizedItems: any[] = [];
          let resolvedVehicleId: string | null = null;
          let resolvedManifestId: string | null = null;

          if (hasItems) {
            const built = await buildNormalizedInvoiceItems(tx, items);
            normalizedItems = built.normalizedItems;
            calculatedSubtotal = built.calculatedSubtotal;

            const hasExplicitManualTotal =
              manualTotal !== undefined && manualTotal !== null && String(manualTotal).trim() !== '';
            if (hasExplicitManualTotal || isManualTotal === true) {
              const rawOverride = hasExplicitManualTotal ? manualTotal : amount;
              finalAmount = toMoneyNumber(rawOverride);
              if (finalAmount < 0) {
                throw new AppError('Final bill total cannot be negative.', 400);
              }
              roundingAdjustment = toMoneyNumber(finalAmount - calculatedSubtotal);
              isManualTotalFlag = Boolean(isManualTotal) || Math.abs(roundingAdjustment) > 0.001;
            } else {
              finalAmount = calculatedSubtotal;
              isManualTotalFlag = false;
              roundingAdjustment = 0;
            }

            // Atomically validate & deduct sold quantities from the active van
            const aggregated = aggregateQuantitiesByProduct(normalizedItems);
            const deltas: InvoiceStockDeltaItem[] = Array.from(aggregated.entries()).map(
              ([productId, info]) => ({
                productId,
                deltaQty: info.quantity,
                unitPrice: info.unitPrice,
                productName: info.productName,
              }),
            );

            if (deltas.length > 0) {
              const syncRes = await syncInvoiceVanStockDelta(tx, {
                vehicleId: vehicleId || 'VAN-01',
                invoiceNo: safeDocumentNo,
                storeName: store.name,
                performedBy: actorName,
                invoiceDate,
                deltas,
              });
              resolvedVehicleId = syncRes.vehicleId;
              resolvedManifestId = syncRes.manifestId || null;
            }
          }

          const receivedDecimal = paidInFull
            ? finalAmount
            : normalizeOptionalNumber(received);

          if (receivedDecimal > finalAmount + 0.001) {
            throw new AppError('Received payment cannot be greater than total invoice amount.', 400);
          }

          const balanceDue = computeBalanceDue(finalAmount, receivedDecimal);
          let invoiceStatus = status;
          if (!invoiceStatus) {
            invoiceStatus = balanceDue <= 0 ? 'paid' : 'pending';
          }

          const created = await tx.invoice.create({
            data: {
              documentNo: safeDocumentNo,
              date: invoiceDate,
              docType,
              description: safeDescription,
              amount: finalAmount,
              received: receivedDecimal,
              balanceDue,
              status: invoiceStatus,
              chequeNo: isBankBasedMethod ? normalizedChequeNo : null,
              bankName: isBankBasedMethod ? normalizedBankName : null,
              branchName: isBankBasedMethod ? normalizedBranchName : null,
              hasLineItems: hasItems,
              calculatedSubtotal,
              isManualTotal: isManualTotalFlag,
              roundingAdjustment,
              vehicleId: resolvedVehicleId,
              manifestId: resolvedManifestId,
              storeId,
              salesPersonId,
              ...(hasItems
                ? {
                    items: {
                      create: normalizedItems,
                    },
                  }
                : {}),
            },
            include: {
              store: { select: { id: true, name: true } },
              salesPerson: { select: { id: true, name: true } },
              items: { orderBy: { createdAt: 'asc' } },
            },
          });

          if (receivedDecimal > 0) {
            await tx.payment.create({
              data: {
                invoiceId: created.id,
                date: created.date,
                amountPaid: receivedDecimal,
                description: safeDescription,
                paymentMethod: resolvedPaymentMethod,
                chequeNo: isBankBasedMethod ? normalizedChequeNo : null,
                bankName: isBankBasedMethod ? normalizedBankName : null,
                branchName: isBankBasedMethod ? normalizedBranchName : null,
              },
            });
          }

          await recomputeStoreOutstandingBalance(tx, storeId);

          return created;
        },
        { maxWait: 10000, timeout: 20000, maxRetries: 2 },
      );

      res.status(201).json({ success: true, data: invoice });
    } catch (error: any) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ success: false, error: error.message });
      }
      console.error('Error creating invoice:', error);
      next(error);
    }
  },

  /**
   * PUT /api/invoices/:id
   * Update invoice fields. For sensitive financial fields (amount, received),
   * updates are propagated through payment collection instead.
   */
  async update(req, res, next) {
    try {
      const { id } = req.params;
      const {
        description,
        chequeNo,
        bankName,
        branchName,
        status,
        date,
        amount,
        received,
        docType,
        paymentMode,
        paymentMethod,
        paymentSelector,
        bankSlip,
        receivedAmount,
        amountPaid,
        paymentAmount,
        paymentDescription,
        documentNo,
        docNo,
        items,
        vehicleId,
        manualTotal,
        isManualTotal,
      } = req.body;

      const existing = await prisma.invoice.findUnique({
        where: { id },
        include: {
          items: true,
          store: { select: { id: true, name: true } },
          salesPerson: { select: { id: true, name: true } },
        },
      });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Invoice not found' });
      }

      const itemsProvided = Array.isArray(items);
      const manualTotalProvided = manualTotal !== undefined && manualTotal !== null && String(manualTotal).trim() !== '';

      // -- INVOICE EDIT OVERPAYMENT GUARD: Prevent received > amount ----------
      if (!itemsProvided && !manualTotalProvided) {
        if (received !== undefined && amount !== undefined && Number(received) > Number(amount)) {
          return res.status(400).json({
            success: false,
            message: "Received payment cannot be greater than total invoice amount.",
          });
        }
        if (received !== undefined && amount === undefined && Number(received) > Number(existing.amount)) {
          return res.status(400).json({
            success: false,
            message: "Received payment cannot be greater than total invoice amount.",
          });
        }
      }

      const updateData: any = {};
      if (description !== undefined) updateData.description = stripTrailingNoToken(description);
      if (status !== undefined) updateData.status = status;
      if (docType !== undefined) updateData.docType = docType;

      // -- Document Number Handling ----------------------------------
      // Safe-guard: if documentNo is provided, only update if it differs
      // from the existing value AND no other invoice already uses it.
      const resolvedDocNo =
        (documentNo !== undefined ? stripTrailingNoToken(documentNo) : undefined) ??
        (docNo !== undefined ? stripTrailingNoToken(docNo) : undefined);

      if (resolvedDocNo !== undefined) {
        const existingDocNo = normalizeOptionalText(existing.documentNo);
        const incomingDocNo = normalizeOptionalText(resolvedDocNo);

        if (incomingDocNo !== existingDocNo) {
          // documentNo is being changed - check for duplicate
          const duplicate = await prisma.invoice.findUnique({
            where: { documentNo: incomingDocNo },
            select: { id: true },
          });

          if (duplicate) {
            return res.status(400).json({
              success: false,
              message: "Document number already in use",
            });
          }

          updateData.documentNo = incomingDocNo;
        }
        // If incomingDocNo === existingDocNo, simply omit documentNo
        // from the update payload to avoid triggering the unique constraint.
      }
      // -- End Document Number Handling ------------------------------
      if (date !== undefined) updateData.date = new Date(date);

      const existingReceived = toMoneyNumber(existing.received);
      const amountProvided = amount !== undefined;
      const receivedProvided = received !== undefined;
      const receivedAmountProvided = hasNonEmptyValue(receivedAmount);
      const amountPaidProvided = hasNonEmptyValue(amountPaid);
      const paymentAmountProvided = hasNonEmptyValue(paymentAmount);
      const amountDecimal = amountProvided ? toMoneyNumber(amount) : toMoneyNumber(existing.amount);
      const explicitPaymentAmount = receivedAmountProvided
        ? toMoneyNumber(receivedAmount)
        : amountPaidProvided
          ? toMoneyNumber(amountPaid)
          : paymentAmountProvided
            ? toMoneyNumber(paymentAmount)
            : 0;

      let receivedDecimal = receivedProvided ? toMoneyNumber(received) : existingReceived;
      if (!receivedProvided && explicitPaymentAmount > 0) {
        receivedDecimal = toMoneyNumber(existingReceived + explicitPaymentAmount);
        updateData.received = receivedDecimal;
      }

      if (amountProvided) updateData.amount = amountDecimal;
      if (receivedProvided) updateData.received = receivedDecimal;
      if (amountProvided || receivedProvided || explicitPaymentAmount > 0) {
        updateData.balanceDue = computeBalanceDue(amountDecimal, receivedDecimal);
      }

      const normalizedChequeNo = normalizeText(chequeNo);
      const normalizedBankName = normalizeText(bankName);
      const normalizedBranchName = normalizeText(branchName);
      const explicitPaymentMethod = resolvePaymentMethodValue({
        paymentMode,
        paymentMethod,
        paymentSelector,
        bankSlip,
      });
      const isBankBasedMethod = explicitPaymentMethod === PaymentMethod.cheque || explicitPaymentMethod === PaymentMethod.bank_transfer;

      if (chequeNo !== undefined || bankName !== undefined || branchName !== undefined || paymentMode !== undefined || paymentMethod !== undefined) {
        updateData.chequeNo = normalizedChequeNo;
        updateData.bankName = normalizedBankName;
        updateData.branchName = normalizedBranchName;
      }

      if (status === undefined && (amountProvided || receivedProvided)) {
        if (updateData.balanceDue <= 0) updateData.status = 'paid';
        else if (receivedDecimal > 0) updateData.status = 'pending';
        else updateData.status = existing.status;
      }

      if (Object.keys(updateData).length === 0 && !itemsProvided && !manualTotalProvided) {
        return res.status(400).json({
          success: false,
          error: 'No updatable fields provided.',
        });
      }

      const receivedDelta = toMoneyNumber(receivedDecimal - existingReceived);
      const paymentAmountToCreate = receivedDelta > 0
        ? receivedDelta
        : explicitPaymentAmount > 0
          ? explicitPaymentAmount
          : 0;
      const paymentMetadataProvided = hasNonEmptyValue(paymentMethod)
        || hasNonEmptyValue(paymentMode)
        || hasNonEmptyValue(paymentSelector)
        || hasNonEmptyValue(bankSlip)
        || hasNonEmptyValue(chequeNo)
        || hasNonEmptyValue(bankName)
        || hasNonEmptyValue(branchName);
      const shouldCreatePayment = paymentAmountToCreate > 0 && (receivedDelta > 0 || paymentMetadataProvided || explicitPaymentAmount > 0);
      const paymentMethodValue = resolvePaymentMethodValue({
        paymentMethod,
        paymentMode,
        paymentSelector,
        bankSlip,
        docType,
      });
      const paymentIsBankBased = paymentMethodValue === PaymentMethod.cheque || paymentMethodValue === PaymentMethod.bank_transfer;
      const actorName = (req as any).user?.username || existing.salesPerson?.name || 'System';

      // Use bounded transaction timeout (maxWait: 10s, timeout: 20s) and retry transient P2034 write conflicts.
      const mutationResult = await withTransactionRetry(
        async (tx) => {
          const finalUpdateData: any = { ...updateData };

          // 1. Itemized line-item & van stock delta reconciliation
          if (itemsProvided) {
            const oldMap = aggregateQuantitiesByProduct(existing.items || []);

            if (items.length > 0) {
              const { normalizedItems, calculatedSubtotal } = await buildNormalizedInvoiceItems(tx, items);
              const newMap = aggregateQuantitiesByProduct(normalizedItems);

              const allProductIds = new Set<number>([...oldMap.keys(), ...newMap.keys()]);
              const deltas: InvoiceStockDeltaItem[] = [];
              for (const pid of allProductIds) {
                const oldEntry = oldMap.get(pid);
                const newEntry = newMap.get(pid);
                const oldQty = oldEntry?.quantity ?? 0;
                const newQty = newEntry?.quantity ?? 0;
                const deltaQty = Math.round((newQty - oldQty) * 10000) / 10000;
                if (Math.abs(deltaQty) >= 0.0001) {
                  deltas.push({
                    productId: pid,
                    deltaQty,
                    unitPrice: newEntry?.unitPrice ?? oldEntry?.unitPrice ?? 0,
                    productName: newEntry?.productName ?? oldEntry?.productName ?? `Product #${pid}`,
                  });
                }
              }

              if (deltas.length > 0) {
                const syncRes = await syncInvoiceVanStockDelta(tx, {
                  vehicleId: vehicleId || existing.vehicleId || 'VAN-01',
                  invoiceNo: finalUpdateData.documentNo || existing.documentNo,
                  storeName: existing.store?.name,
                  performedBy: actorName,
                  invoiceDate: finalUpdateData.date || existing.date,
                  reason: 'invoice item edit',
                  deltas,
                });
                finalUpdateData.vehicleId = syncRes.vehicleId;
                finalUpdateData.manifestId = syncRes.manifestId || existing.manifestId;
              } else {
                finalUpdateData.vehicleId = vehicleId || existing.vehicleId || 'VAN-01';
              }

              await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
              await tx.invoiceItem.createMany({
                data: normalizedItems.map((item) => ({
                  ...item,
                  invoiceId: id,
                })),
              });

              const resolvedFinalAmount = manualTotalProvided
                ? toMoneyNumber(manualTotal)
                : isManualTotal === true && amountProvided
                  ? amountDecimal
                  : calculatedSubtotal;
              const roundingAdj = toMoneyNumber(resolvedFinalAmount - calculatedSubtotal);

              finalUpdateData.hasLineItems = true;
              finalUpdateData.calculatedSubtotal = calculatedSubtotal;
              finalUpdateData.isManualTotal = manualTotalProvided || Boolean(isManualTotal) || Math.abs(roundingAdj) > 0.001;
              finalUpdateData.roundingAdjustment = roundingAdj;
              finalUpdateData.amount = resolvedFinalAmount;
              finalUpdateData.balanceDue = computeBalanceDue(resolvedFinalAmount, receivedDecimal);
            } else if (existing.hasLineItems) {
              // All line items removed: restore all previously deducted quantities back to van
              const deltas: InvoiceStockDeltaItem[] = Array.from(oldMap.entries()).map(([pid, info]) => ({
                productId: pid,
                deltaQty: -info.quantity,
                unitPrice: info.unitPrice,
                productName: info.productName,
              }));
              if (deltas.length > 0) {
                await syncInvoiceVanStockDelta(tx, {
                  vehicleId: vehicleId || existing.vehicleId || 'VAN-01',
                  invoiceNo: finalUpdateData.documentNo || existing.documentNo,
                  storeName: existing.store?.name,
                  performedBy: actorName,
                  invoiceDate: finalUpdateData.date || existing.date,
                  reason: 'converted to lump-sum invoice',
                  deltas,
                });
              }
              await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
              finalUpdateData.hasLineItems = false;
              finalUpdateData.calculatedSubtotal = null;
              finalUpdateData.isManualTotal = false;
              finalUpdateData.roundingAdjustment = 0;
            }
          } else if (manualTotalProvided && existing.hasLineItems) {
            const resolvedFinalAmount = toMoneyNumber(manualTotal);
            const baseSub = toMoneyNumber(existing.calculatedSubtotal ?? existing.amount);
            const roundingAdj = toMoneyNumber(resolvedFinalAmount - baseSub);
            finalUpdateData.amount = resolvedFinalAmount;
            finalUpdateData.isManualTotal = true;
            finalUpdateData.roundingAdjustment = roundingAdj;
            finalUpdateData.balanceDue = computeBalanceDue(resolvedFinalAmount, receivedDecimal);
          }

          if (finalUpdateData.amount !== undefined && receivedDecimal > toMoneyNumber(finalUpdateData.amount) + 0.001) {
            throw new AppError('Received payment cannot be greater than total invoice amount.', 400);
          }

          if (status === undefined && finalUpdateData.balanceDue !== undefined) {
            finalUpdateData.status = finalUpdateData.balanceDue <= 0 ? 'paid' : 'pending';
          }

          const writeOps: Promise<any>[] = [
            tx.invoice.update({
              where: { id },
              data: finalUpdateData,
            }),
          ];

          if (shouldCreatePayment) {
            writeOps.push(
              tx.payment.create({
                data: {
                  invoiceId: id,
                  date: date ? new Date(date) : new Date(),
                  amountPaid: paymentAmountToCreate,
                  description: normalizeOptionalText(paymentDescription),
                  paymentMethod: paymentMethodValue,
                  chequeNo: paymentIsBankBased ? normalizedChequeNo : null,
                  bankName: paymentIsBankBased ? normalizedBankName : null,
                  branchName: paymentIsBankBased ? normalizedBranchName : null,
                },
              }),
            );
          }

          await Promise.all(writeOps);

          const [invoice] = await Promise.all([
            tx.invoice.findUnique({
              where: { id },
              include: {
                store: { select: { id: true, name: true } },
                salesPerson: { select: { id: true, name: true } },
                items: { orderBy: { createdAt: 'asc' } },
                payments: {
                  orderBy: { date: 'desc' },
                  select: { id: true, date: true, amountPaid: true, description: true, paymentMethod: true, chequeNo: true, bankName: true, branchName: true },
                },
              },
            }),
            recomputeStoreOutstandingBalance(tx, existing.storeId),
          ]);

          return invoice;
        },
        { maxWait: 10000, timeout: 20000, maxRetries: 2 },
      );

      res.json({ success: true, data: mutationResult });
    } catch (error: any) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ success: false, error: error.message });
      }
      console.error('Error updating invoice:', error);
      next(error);
    }
  },

  /**
   * DELETE /api/invoices/:id
   * Permanently deletes an invoice and, if itemized, atomically restores
   * all deducted van stock quantities back to the vehicle with audit logging.
   */
  async delete(req, res, next) {
    try {
      const { id } = req.params;
      const actorName = (req as any).user?.username || 'System';

      const deletionResult = await withTransactionRetry(
        async (tx) => {
          const invoice = await tx.invoice.findUnique({
            where: { id },
            select: {
              id: true,
              documentNo: true,
              date: true,
              storeId: true,
              hasLineItems: true,
              vehicleId: true,
              store: { select: { name: true } },
              items: true,
            },
          });

          if (!invoice) {
            return null;
          }

          // Restore van stock for itemized invoices before cascade-deleting items
          if (invoice.hasLineItems && invoice.items && invoice.items.length > 0) {
            const oldMap = aggregateQuantitiesByProduct(invoice.items);
            const deltas: InvoiceStockDeltaItem[] = Array.from(oldMap.entries()).map(([pid, info]) => ({
              productId: pid,
              deltaQty: -info.quantity,
              unitPrice: info.unitPrice,
              productName: info.productName,
            }));

            if (deltas.length > 0) {
              await syncInvoiceVanStockDelta(tx, {
                vehicleId: invoice.vehicleId || 'VAN-01',
                invoiceNo: invoice.documentNo,
                storeName: invoice.store?.name,
                performedBy: actorName,
                invoiceDate: invoice.date,
                reason: 'invoice deleted',
                deltas,
              });
            }
          }

          await tx.invoice.delete({ where: { id } });

          const [remainingPayments, invoiceStillExists] = await Promise.all([
            tx.payment.count({ where: { invoiceId: id } }),
            tx.invoice.findUnique({ where: { id }, select: { id: true } }),
            recomputeStoreOutstandingBalance(tx, invoice.storeId),
          ]);

          return { remainingPayments, invoiceStillExists };
        },
        { maxWait: 10000, timeout: 20000, maxRetries: 2 },
      );

      if (!deletionResult) {
        return res.status(404).json({ success: false, error: 'Invoice not found' });
      }

      if (deletionResult.remainingPayments !== 0 || deletionResult.invoiceStillExists) {
        throw new Error('Database confirmation failed after invoice deletion');
      }

      res.json({ success: true, message: 'Invoice deleted permanently.' });
    } catch (error) {
      console.error('Error deleting invoice:', error);
      next(error);
    }
  },
};

export default invoiceController;
