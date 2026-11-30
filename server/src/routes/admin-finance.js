import mongoose from 'mongoose';
import { z } from 'zod';
import { createApi, created, escapeRegex, ok, paginate } from '../core/api.js';
import { badRequest } from '../core/errors.js';
import { date, objectId, searchQuery } from '../core/schemas.js';
import {
  Booking, CashCollection, City, COLLECTION_METHODS, Driver, PaymentOrder, Pricing,
} from '../models/index.js';
import { recordCollection } from '../services/cash.js';
import { getSettings } from '../services/settings.js';
import { audit } from './admin-helpers.js';

const api = createApi({ prefix: '/admin', tag: 'Admin', auth: 'admin' });
const CASH = 'Admin: Cash collection';
const COMMISSION = 'Admin: Commission';
const DAY = 86400000;

const range = z.object({ from: date.optional(), to: date.optional() });

function rangeOf(q, days = 30) {
  const to = q.to || new Date();
  const from = q.from || new Date(to.getTime() - days * DAY);
  if (from > to) throw badRequest('from must be before to');
  if (to - from > 366 * DAY) throw badRequest('Choose a range of up to one year');
  return { from, to };
}

const nameOrPhone = (search) => {
  if (!search) return {};
  const pattern = new RegExp(escapeRegex(search), 'i');
  return { $or: [{ name: pattern }, { phone: pattern }] };
};

const byId = (rows) => new Map(rows.map(({ _id, ...row }) => [String(_id), row]));

/** Cash a driver took from customers on completed trips, and the platform's share of it. */
const cashTripTotals = {
  trips: { $sum: 1 },
  cashCollected: { $sum: '$fareFinal.total' },
  platformShare: { $sum: { $subtract: ['$fareFinal.total', '$driverEarning'] } },
};
const cashTripMatch = (extra) => ({ status: 'completed', paymentMethod: 'cash', paymentStatus: { $in: ['paid', 'refunded'] }, ...extra });

/* ------------------------------ cash collection ------------------------------ */

api.get('/cash/summary', {
  summary: 'Outstanding driver dues, cash taken on trips and dues received',
  tag: CASH,
  perm: 'finance',
  query: range,
}, async (req, res) => {
  const settings = await getSettings();
  const { from, to } = rangeOf(req.q);
  const within = { $gte: from, $lte: to };
  const [[owing], [trips], desk, [online]] = await Promise.all([
    Driver.aggregate([
      { $match: { walletBalance: { $lt: 0 }, status: { $ne: 'deleted' } } },
      {
        $group: {
          _id: null,
          drivers: { $sum: 1 },
          dues: { $sum: { $multiply: ['$walletBalance', -1] } },
          blocked: { $sum: { $cond: [{ $lt: ['$walletBalance', settings.driverMinWalletBalance] }, 1, 0] } },
        },
      },
    ]),
    Booking.aggregate([{ $match: cashTripMatch({ paidAt: within }) }, { $group: { _id: null, ...cashTripTotals } }]),
    CashCollection.aggregate([{ $match: { createdAt: within } }, { $group: { _id: '$method', amount: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    PaymentOrder.aggregate([
      { $match: { purpose: 'driver_dues', status: 'paid', updatedAt: within } },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
  ]);
  const byMethod = Object.fromEntries(COLLECTION_METHODS.map((method) => [method, desk.find((row) => row._id === method)?.amount || 0]));
  ok(res, {
    from,
    to,
    duesLimit: settings.driverMinWalletBalance,
    outstanding: { drivers: owing?.drivers || 0, dues: owing?.dues || 0, blocked: owing?.blocked || 0 },
    cashTrips: { trips: trips?.trips || 0, cashCollected: trips?.cashCollected || 0, platformShare: trips?.platformShare || 0 },
    received: {
      desk: { amount: desk.reduce((sum, row) => sum + row.amount, 0), count: desk.reduce((sum, row) => sum + row.count, 0), byMethod },
      online: { amount: online?.amount || 0, count: online?.count || 0 },
    },
  });
});

api.get('/cash/drivers', {
  summary: 'Drivers who owe the platform, most owed first',
  tag: CASH,
  perm: 'finance',
  query: searchQuery.extend({ scope: z.enum(['owing', 'blocked']).default('owing') }),
}, async (req, res) => {
  const settings = await getSettings();
  const below = req.q.scope === 'blocked' ? settings.driverMinWalletBalance : 0;
  const filter = { ...nameOrPhone(req.q.search), status: { $ne: 'deleted' }, walletBalance: { $lt: below } };
  const result = await paginate(
    Driver.find(filter).select('name phone city walletBalance status isOnline').populate('city', 'name').sort({ walletBalance: 1 }).lean(),
    req.q,
  );
  const ids = result.items.map((driver) => driver._id);
  const [trips, lastPaid] = await Promise.all([
    Booking.aggregate([
      { $match: cashTripMatch({ driver: { $in: ids }, paidAt: { $gte: new Date(Date.now() - 30 * DAY) } }) },
      { $group: { _id: '$driver', ...cashTripTotals } },
    ]),
    CashCollection.aggregate([
      { $match: { driver: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$driver', at: { $first: '$createdAt' }, amount: { $first: '$amount' }, receiptNo: { $first: '$receiptNo' } } },
    ]),
  ]);
  const tripsOf = byId(trips);
  const lastOf = byId(lastPaid);
  ok(res, {
    ...result,
    duesLimit: settings.driverMinWalletBalance,
    items: result.items.map((driver) => ({
      ...driver,
      dues: -driver.walletBalance,
      blocked: driver.walletBalance < settings.driverMinWalletBalance,
      last30Days: tripsOf.get(String(driver._id)) || { trips: 0, cashCollected: 0, platformShare: 0 },
      lastCollection: lastOf.get(String(driver._id)) || null,
    })),
  });
});

const collectionFilters = searchQuery.extend({
  driverId: objectId.optional(),
  method: z.enum(COLLECTION_METHODS).optional(),
  from: date.optional(),
  to: date.optional(),
});

api.get('/cash/collections', {
  summary: 'Dues collected at the office, with receipts',
  tag: CASH,
  perm: 'finance',
  query: collectionFilters,
}, async (req, res) => {
  const filter = {};
  // ObjectId, not the string: the same filter also feeds an aggregate, which does not cast.
  if (req.q.driverId) filter.driver = new mongoose.Types.ObjectId(req.q.driverId);
  if (req.q.method) filter.method = req.q.method;
  if (req.q.from || req.q.to) {
    filter.createdAt = {};
    if (req.q.from) filter.createdAt.$gte = req.q.from;
    if (req.q.to) filter.createdAt.$lte = req.q.to;
  }
  if (req.q.search) {
    const pattern = new RegExp(escapeRegex(req.q.search), 'i');
    const drivers = await Driver.find(nameOrPhone(req.q.search)).select('_id').limit(200);
    filter.$or = [{ receiptNo: pattern }, { reference: pattern }, { driver: { $in: drivers.map((driver) => driver._id) } }];
  }
  const [result, [total]] = await Promise.all([
    paginate(CashCollection.find(filter).sort({ createdAt: -1, _id: -1 }).populate('driver', 'name phone'), req.q),
    CashCollection.aggregate([{ $match: filter }, { $group: { _id: null, amount: { $sum: '$amount' } } }]),
  ]);
  ok(res, { ...result, totalAmount: total?.amount || 0 });
});

api.post('/cash/collections', {
  summary: 'Record dues a driver paid at the office; credits the wallet and issues a receipt',
  tag: CASH,
  perm: 'finance',
  body: z.object({
    driverId: objectId,
    amount: z.number().int().min(1).max(500000),
    method: z.enum(COLLECTION_METHODS),
    reference: z.string().trim().max(100).optional().transform((value) => value || undefined),
    note: z.string().trim().max(300).optional().transform((value) => value || undefined),
  }),
}, async (req, res) => {
  const collection = await recordCollection(req.user, req.body);
  await audit(req, 'record_collection', 'driver', collection.driver, {
    receiptNo: collection.receiptNo, amount: collection.amount, method: collection.method, reference: collection.reference,
  });
  created(res, collection, `Receipt ${collection.receiptNo} recorded`);
});

/* ------------------------------ commission ------------------------------ */

api.get('/commission', {
  summary: 'Commission rates: the platform default and every plan and driver override',
  tag: COMMISSION,
  perm: 'finance',
}, async (_req, res) => {
  const [settings, plans, drivers] = await Promise.all([
    getSettings(),
    Pricing.find({ commissionPercent: { $ne: null } }).select('city bookingType commissionPercent isActive').populate('city', 'name').sort({ city: 1, bookingType: 1 }),
    Driver.find({ commissionPercent: { $ne: null }, status: { $ne: 'deleted' } })
      .select('name phone city commissionPercent status').populate('city', 'name').sort({ name: 1 }),
  ]);
  ok(res, { defaultPercent: settings.commissionPercent, plans, drivers });
});

const effective = (row) => ({ ...row, effectivePercent: row.fares ? Math.round((row.commission / row.fares) * 1000) / 10 : 0 });

api.get('/reports/commission', {
  summary: 'Commission earned on completed trips, by booking type, city, driver and rate',
  tag: COMMISSION,
  perm: 'finance',
  query: range,
}, async (req, res) => {
  const { from, to } = rangeOf(req.q);
  const match = { status: 'completed', endedAt: { $gte: from, $lte: to } };
  const sums = {
    trips: { $sum: 1 },
    fares: { $sum: '$fareFinal.subtotal' },
    commission: { $sum: '$commission' },
    driverEarnings: { $sum: '$driverEarning' },
  };
  const group = (key, limit = 100) => Booking.aggregate([
    { $match: match },
    { $group: { _id: key, ...sums } },
    { $sort: { commission: -1 } },
    { $limit: limit },
  ]);
  const [[totals], byType, byCity, byDriver, byRate] = await Promise.all([
    Booking.aggregate([{ $match: match }, { $group: { _id: null, ...sums } }]),
    group('$type'),
    group('$city'),
    group('$driver', 50),
    group('$commissionPercent'),
  ]);
  const [cities, drivers] = await Promise.all([
    City.find({ _id: { $in: byCity.map((row) => row._id) } }).select('name').lean(),
    Driver.find({ _id: { $in: byDriver.map((row) => row._id) } }).select('name phone commissionPercent').lean(),
  ]);
  const cityName = byId(cities);
  const driverOf = byId(drivers);
  ok(res, {
    from,
    to,
    totals: effective(totals ? { trips: totals.trips, fares: totals.fares, commission: totals.commission, driverEarnings: totals.driverEarnings } : { trips: 0, fares: 0, commission: 0, driverEarnings: 0 }),
    byType: byType.map(({ _id, ...row }) => effective({ type: _id, ...row })),
    byCity: byCity.map(({ _id, ...row }) => effective({ cityId: _id, city: cityName.get(String(_id))?.name || 'Unknown', ...row })),
    byDriver: byDriver.map(({ _id, ...row }) => effective({ driverId: _id, ...driverOf.get(String(_id)), ...row })),
    byRate: byRate
      .map(({ _id, ...row }) => effective({ percent: _id ?? null, ...row }))
      .sort((a, b) => (a.percent ?? -1) - (b.percent ?? -1)),
  });
});

export default api;
