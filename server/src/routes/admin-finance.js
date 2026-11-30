import mongoose from 'mongoose';
import { z } from 'zod';
import { createApi, created, escapeRegex, ok, paginate } from '../core/api.js';
import { badRequest, notFound } from '../core/errors.js';
import { date, money, objectId, patchOf, searchQuery } from '../core/schemas.js';
import {
  Booking, BOOKING_TYPES, CAR_CATEGORIES, CashCollection, City, COLLECTION_METHODS,
  CommissionRule, Driver, PAYMENT_METHODS, PaymentOrder, Pricing, TRANSMISSIONS,
} from '../models/index.js';
import { recordCollection } from '../services/cash.js';
import { resolveCommission, splitEarnings } from '../services/fare.js';
import { getSettings } from '../services/settings.js';
import { audit, commissionOverrideBody, parseCommissionOverride } from './admin-helpers.js';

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

const hasOverrideFilter = { $or: [{ commissionPercent: { $ne: null } }, { commissionFlat: { $ne: null } }] };

const ruleBody = z.object({
  name: z.string().trim().min(2).max(80),
  isActive: z.boolean().default(true),
  priority: z.number().int().min(-1000).max(1000).default(100),
  city: objectId.nullable().optional().transform((v) => v || null),
  bookingType: z.enum(BOOKING_TYPES).nullable().optional().transform((v) => v || null),
  carCategory: z.enum(CAR_CATEGORIES).nullable().optional().transform((v) => v || null),
  transmission: z.enum(TRANSMISSIONS).nullable().optional().transform((v) => v || null),
  paymentMethod: z.enum(PAYMENT_METHODS).nullable().optional().transform((v) => v || null),
  timeWindow: z.enum(['any', 'day', 'night']).default('any'),
  minFare: money.default(0),
  maxFare: money.nullable().optional().transform((v) => (v === undefined ? null : v)),
  rateType: z.enum(['percent', 'flat']).default('percent'),
  value: z.number().min(0).max(500000),
  minCommission: money.default(0),
  maxCommission: money.nullable().optional().transform((v) => (v === undefined ? null : v)),
  note: z.string().trim().max(200).optional().transform((v) => v || undefined),
});

function validateRuleValues(rule) {
  if (rule.rateType === 'percent' && rule.value > 100) {
    throw badRequest('Percentage commission must be between 0 and 100');
  }
  if (rule.maxFare !== null && rule.maxFare !== undefined && rule.maxFare < (rule.minFare ?? 0)) {
    throw badRequest('Max fare must be greater than or equal to min fare');
  }
  if (rule.maxCommission !== null && rule.maxCommission !== undefined && rule.maxCommission < (rule.minCommission ?? 0)) {
    throw badRequest('Max commission must be greater than or equal to min commission');
  }
}

api.get('/commission', {
  summary: 'Commission configuration: default rate, dynamic rules, plan and driver overrides',
  tag: COMMISSION,
  perm: 'finance',
}, async (_req, res) => {
  const [settings, allPlans, drivers, rules, cities] = await Promise.all([
    getSettings(),
    Pricing.find().select('city bookingType commissionType commissionPercent commissionFlat isActive').populate('city', 'name').sort({ city: 1, bookingType: 1 }).lean(),
    Driver.find({ ...hasOverrideFilter, status: { $ne: 'deleted' } })
      .select('name phone city commissionType commissionPercent commissionFlat status').populate('city', 'name').sort({ name: 1 }).lean(),
    CommissionRule.find().populate('city', 'name').sort({ priority: -1, createdAt: -1 }).lean(),
    City.find().select('name state isActive').sort({ name: 1 }).lean(),
  ]);
  const plans = allPlans.filter((plan) => (plan.commissionPercent ?? null) !== null || (plan.commissionFlat ?? null) !== null);
  ok(res, {
    defaultType: settings.commissionType || 'percent',
    defaultPercent: settings.commissionPercent,
    defaultFlat: settings.commissionFlat || 0,
    plans,
    allPlans,
    drivers,
    rules,
    cities,
  });
});

api.put('/commission/default', {
  summary: 'Update the platform default commission rate or type',
  tag: COMMISSION,
  perm: 'finance',
  body: z.object({
    commissionType: z.enum(['percent', 'flat']).default('percent'),
    commissionPercent: z.number().min(0).max(100).optional(),
    commissionFlat: money.optional(),
  }),
}, async (req, res) => {
  const settings = await getSettings();
  const { commissionType, commissionPercent, commissionFlat } = req.body;
  if (commissionType === 'flat') {
    if (typeof commissionFlat !== 'number') throw badRequest('Enter a flat commission amount');
    settings.commissionType = 'flat';
    settings.commissionFlat = commissionFlat;
  } else {
    if (typeof commissionPercent !== 'number') throw badRequest('Enter a commission percentage');
    settings.commissionType = 'percent';
    settings.commissionPercent = commissionPercent;
  }
  await settings.save();
  await audit(req, 'update_commission_default', 'settings', settings._id, {
    commissionType: settings.commissionType,
    commissionPercent: settings.commissionPercent,
    commissionFlat: settings.commissionFlat,
  });
  ok(res, {
    defaultType: settings.commissionType,
    defaultPercent: settings.commissionPercent,
    defaultFlat: settings.commissionFlat,
  }, 'Default commission updated');
});

api.patch('/commission/plans/:id', {
  summary: 'Set or clear a custom commission rate for a pricing plan',
  tag: COMMISSION,
  perm: 'finance',
  body: commissionOverrideBody,
}, async (req, res) => {
  const override = parseCommissionOverride(req.body);
  const plan = await Pricing.findByIdAndUpdate(req.params.id, override, { returnDocument: 'after' }).populate('city', 'name');
  if (!plan) throw notFound('Pricing plan not found');
  await audit(req, 'set_plan_commission', 'pricing plan', plan._id, override);
  ok(res, plan, override.commissionType === null ? 'Plan is back on standard commission' : 'Plan commission updated');
});

api.get('/commission/drivers', {
  summary: 'Search drivers to assign a custom commission rate',
  tag: COMMISSION,
  perm: 'finance',
  query: searchQuery,
}, async (req, res) => {
  const filter = { ...nameOrPhone(req.q.search), status: { $ne: 'deleted' } };
  const items = await Driver.find(filter)
    .select('name phone city commissionType commissionPercent commissionFlat status')
    .populate('city', 'name')
    .sort({ name: 1 })
    .limit(20)
    .lean();
  ok(res, { items });
});

api.post('/commission/rules', {
  summary: 'Create a dynamic commission rule',
  tag: COMMISSION,
  perm: 'finance',
  body: ruleBody,
}, async (req, res) => {
  validateRuleValues(req.body);
  if (req.body.city && !(await City.exists({ _id: req.body.city }))) throw badRequest('City not found');
  const rule = await CommissionRule.create(req.body);
  await rule.populate('city', 'name');
  await audit(req, 'create', 'commission rule', rule._id, { name: rule.name, rateType: rule.rateType, value: rule.value });
  created(res, rule, 'Commission rule created');
});

api.patch('/commission/rules/:id', {
  summary: 'Update or toggle a dynamic commission rule',
  tag: COMMISSION,
  perm: 'finance',
  body: patchOf(ruleBody),
}, async (req, res) => {
  const existing = await CommissionRule.findById(req.params.id);
  if (!existing) throw notFound('Commission rule not found');
  const merged = { ...existing.toObject(), ...req.body };
  validateRuleValues(merged);
  if (req.body.city && !(await City.exists({ _id: req.body.city }))) throw badRequest('City not found');
  Object.assign(existing, req.body);
  await existing.save();
  await existing.populate('city', 'name');
  await audit(req, 'update', 'commission rule', existing._id, req.body);
  ok(res, existing, 'Commission rule updated');
});

api.delete('/commission/rules/:id', {
  summary: 'Delete a dynamic commission rule',
  tag: COMMISSION,
  perm: 'finance',
}, async (req, res) => {
  const rule = await CommissionRule.findByIdAndDelete(req.params.id);
  if (!rule) throw notFound('Commission rule not found');
  await audit(req, 'delete', 'commission rule', rule._id, { name: rule.name });
  ok(res, { deleted: true }, 'Commission rule deleted');
});

api.post('/commission/preview', {
  summary: 'Simulate which commission rule applies and calculate earnings',
  tag: COMMISSION,
  perm: 'finance',
  body: z.object({
    cityId: objectId.optional(),
    bookingType: z.enum(BOOKING_TYPES).default('hourly'),
    carCategory: z.enum(CAR_CATEGORIES).default('sedan'),
    transmission: z.enum(TRANSMISSIONS).default('manual'),
    paymentMethod: z.enum(PAYMENT_METHODS).default('cash'),
    subtotal: z.number().int().min(1).max(10000000).default(500),
    extraCharges: money.default(0),
    isNight: z.boolean().default(false),
    driverId: objectId.optional(),
  }),
}, async (req, res) => {
  const { cityId, bookingType, carCategory, transmission, paymentMethod, subtotal, extraCharges, isNight: night, driverId } = req.body;
  const [settings, plan, driver, rules] = await Promise.all([
    getSettings(),
    cityId ? Pricing.findOne({ city: cityId, bookingType }).lean() : null,
    driverId ? Driver.findById(driverId).select('name phone commissionType commissionPercent commissionFlat').lean() : null,
    CommissionRule.find({ isActive: true }).lean(),
  ]);
  const spec = resolveCommission({
    settings,
    plan,
    driver,
    rules,
    context: { city: cityId, bookingType, carCategory, transmission, paymentMethod, subtotal, isNight: night },
  });
  const split = splitEarnings({ subtotal, extraCharges }, spec);
  const effectivePercent = subtotal ? Math.round((split.commission / subtotal) * 1000) / 10 : 0;
  ok(res, { spec, ...split, subtotal, extraCharges, effectivePercent });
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
  const [[totals], byType, byCity, byDriver, byRate, bySource] = await Promise.all([
    Booking.aggregate([{ $match: match }, { $group: { _id: null, ...sums } }]),
    group('$type'),
    group('$city'),
    group('$driver', 50),
    group({ type: { $ifNull: ['$commissionType', 'percent'] }, percent: '$commissionPercent', flat: '$commissionFlat' }),
    group({ $ifNull: ['$commissionSource', 'default'] }),
  ]);
  const [cities, drivers] = await Promise.all([
    City.find({ _id: { $in: byCity.map((row) => row._id) } }).select('name').lean(),
    Driver.find({ _id: { $in: byDriver.map((row) => row._id) } }).select('name phone commissionType commissionPercent commissionFlat').lean(),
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
    bySource: bySource.map(({ _id, ...row }) => effective({ source: _id, ...row })),
    byRate: byRate
      .map(({ _id, ...row }) => effective({
        rateType: _id?.type || 'percent',
        percent: _id?.type === 'flat' ? null : (_id?.percent ?? null),
        flat: _id?.type === 'flat' ? (_id?.flat ?? null) : null,
        ...row,
      }))
      .sort((a, b) => (a.percent ?? 999999) - (b.percent ?? 999999)),
  });
});

export default api;
