const ROAD_FACTOR = 1.3;
const AVG_CITY_KMPH = 30;
export const AVG_HIGHWAY_KMPH = 50;
const WORKING_DAYS_PER_MONTH = 26;
const NIGHT_CHARGED_TYPES = ['hourly', 'oneway', 'roundtrip'];

export function haversineKm(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/** Straight-line distance scaled to approximate road distance. */
export const roadKm = (a, b) => Math.round(haversineKm(a, b) * ROAD_FACTOR * 10) / 10;
export const travelMinutes = (km, kmph = AVG_CITY_KMPH) => Math.ceil((km / kmph) * 60);

export function hourInZone(date, timeZone) {
  const hour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone }).format(date);
  return Number(hour);
}

export function isNight(date, settings) {
  const hour = hourInZone(date, settings.timezone);
  const { nightStartHour: start, nightEndHour: end } = settings;
  return start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

export function couponDiscount(coupon, subtotal) {
  if (!coupon) return 0;
  const raw = coupon.discountType === 'flat' ? coupon.value : (subtotal * coupon.value) / 100;
  const capped = coupon.maxDiscount > 0 ? Math.min(raw, coupon.maxDiscount) : raw;
  return Math.round(Math.min(capped, subtotal));
}

/**
 * Single source of truth for fares, used for the estimate and the final bill.
 * All amounts are whole rupees.
 */
export function calculateFare({ type, plan, settings, minutes = 0, km = 0, days = 1, hoursPerDay = 0, startAt, endAt, coupon, extraCharges = 0 }) {
  const fare = { base: 0, extraTime: 0, extraDistance: 0, allowances: 0, nightCharge: 0 };
  const includedMinutes = plan.includedHours * 60;

  if (type === 'hourly') {
    const extraMinutes = Math.ceil(Math.max(0, minutes - includedMinutes) / 15) * 15;
    fare.base = plan.baseFare;
    fare.extraTime = Math.round((extraMinutes / 60) * plan.extraHourRate);
  } else if (type === 'oneway') {
    const extraMinutes = Math.ceil(Math.max(0, minutes - includedMinutes) / 15) * 15;
    fare.base = plan.baseFare;
    fare.extraDistance = Math.round(Math.max(0, km - plan.includedKm) * plan.perKmRate);
    fare.extraTime = Math.round((extraMinutes / 60) * plan.extraHourRate);
    fare.allowances = plan.returnAllowance;
  } else if (type === 'roundtrip') {
    // Out of town and back the same day: the day rate covers the included hours and km, both ways.
    const extraMinutes = Math.ceil(Math.max(0, minutes - includedMinutes) / 15) * 15;
    fare.base = plan.perDayRate;
    fare.extraDistance = Math.round(Math.max(0, km - plan.includedKm) * plan.perKmRate);
    fare.extraTime = Math.round((extraMinutes / 60) * plan.extraHourRate);
    fare.allowances = plan.foodAllowancePerDay;
  } else if (type === 'outstation') {
    fare.base = plan.baseFare + days * plan.perDayRate;
    fare.allowances = days * plan.foodAllowancePerDay + Math.max(0, days - 1) * plan.stayAllowancePerNight;
  } else if (type === 'monthly') {
    fare.base = plan.monthlyRate;
    fare.extraTime = Math.round(Math.max(0, hoursPerDay - plan.includedHours) * plan.extraHourRate * WORKING_DAYS_PER_MONTH);
  }

  if (NIGHT_CHARGED_TYPES.includes(type) && (isNight(startAt, settings) || (endAt && isNight(endAt, settings)))) {
    fare.nightCharge = plan.nightCharge;
  }

  const subtotal = fare.base + fare.extraTime + fare.extraDistance + fare.allowances + fare.nightCharge;
  const discount = couponDiscount(coupon, subtotal);
  const tax = Math.round(((subtotal - discount) * settings.taxPercent) / 100);
  return { ...fare, subtotal, discount, tax, extraCharges, total: subtotal - discount + tax + extraCharges };
}

const isRate = (value) => typeof value === 'number' && Number.isFinite(value);

function overrideSpec(source, record) {
  if (!record) return null;
  if (record.commissionType === 'flat' && isRate(record.commissionFlat)) {
    return { source, rateType: 'flat', value: record.commissionFlat };
  }
  if (record.commissionType !== 'flat' && isRate(record.commissionPercent)) {
    return { source, rateType: 'percent', value: record.commissionPercent };
  }
  return null;
}

function ruleSpecificity(rule) {
  return [
    Boolean(rule.city),
    Boolean(rule.bookingType),
    Boolean(rule.carCategory),
    Boolean(rule.transmission),
    Boolean(rule.paymentMethod),
    Boolean(rule.timeWindow && rule.timeWindow !== 'any'),
    (rule.minFare ?? 0) > 0,
    isRate(rule.maxFare),
  ].filter(Boolean).length;
}

function ruleMatches(rule, context, settings) {
  if (rule.isActive === false) return false;
  if (rule.city && String(rule.city._id || rule.city) !== String(context.city?._id || context.city || '')) return false;
  if (rule.bookingType && rule.bookingType !== context.bookingType) return false;
  if (rule.carCategory && rule.carCategory !== context.carCategory) return false;
  if (rule.transmission && rule.transmission !== context.transmission) return false;
  if (rule.paymentMethod && rule.paymentMethod !== context.paymentMethod) return false;
  const subtotal = context.subtotal ?? 0;
  if ((rule.minFare ?? 0) > subtotal) return false;
  if (isRate(rule.maxFare) && subtotal > rule.maxFare) return false;
  if (rule.timeWindow && rule.timeWindow !== 'any') {
    const night = context.isNight ?? (context.scheduledAt ? isNight(new Date(context.scheduledAt), settings) : false);
    if (rule.timeWindow === 'night' && !night) return false;
    if (rule.timeWindow === 'day' && night) return false;
  }
  return true;
}

/**
 * Resolves the commission spec for a trip:
 * 1. Driver override
 * 2. Highest-priority matching dynamic rule
 * 3. Pricing plan override
 * 4. Platform default
 */
export function resolveCommission({ settings, plan, driver, rules = [], context = {} }) {
  const driverSpec = overrideSpec('driver', driver);
  if (driverSpec) return driverSpec;

  const matched = rules
    .filter((rule) => ruleMatches(rule, context, settings))
    .sort((a, b) => ((b.priority ?? 100) - (a.priority ?? 100)) || (ruleSpecificity(b) - ruleSpecificity(a)))[0];
  if (matched) {
    return {
      source: 'rule',
      rateType: matched.rateType || 'percent',
      value: matched.value,
      minCommission: matched.minCommission || 0,
      maxCommission: isRate(matched.maxCommission) ? matched.maxCommission : null,
      ruleId: matched._id,
      ruleName: matched.name,
    };
  }

  const planSpec = overrideSpec('plan', plan);
  if (planSpec) return planSpec;

  return overrideSpec('default', settings) || { source: 'default', rateType: 'percent', value: settings?.commissionPercent ?? 20 };
}

/** Booking fields that fix a resolved spec on the trip, so later rate or rule changes never alter it. */
export function commissionLockFields(spec) {
  return {
    commissionSource: spec.source,
    commissionType: spec.rateType,
    commissionPercent: spec.rateType === 'percent' ? spec.value : null,
    commissionFlat: spec.rateType === 'flat' ? spec.value : null,
    commissionMin: spec.minCommission || null,
    commissionMax: spec.maxCommission ?? null,
    commissionRule: spec.ruleId || null,
    commissionRuleName: spec.ruleName || null,
  };
}

/** The spec a booking was locked to on accept, or null when nothing has been fixed yet. */
export function lockedCommission(booking) {
  const shared = { source: booking.commissionSource || 'default', ruleId: booking.commissionRule, ruleName: booking.commissionRuleName };
  if (booking.commissionType === 'flat' && isRate(booking.commissionFlat)) {
    return { ...shared, rateType: 'flat', value: booking.commissionFlat };
  }
  if (isRate(booking.commissionPercent)) {
    return {
      ...shared,
      rateType: 'percent',
      value: booking.commissionPercent,
      minCommission: booking.commissionMin || 0,
      maxCommission: booking.commissionMax ?? null,
    };
  }
  return null;
}

/**
 * The platform funds coupons and keeps tax; the driver is paid on the pre-discount fare plus pass-through extras.
 * `spec` comes from resolveCommission() or lockedCommission(). The commission never exceeds the fare before tax.
 */
export function splitEarnings(fare, spec) {
  let commission;
  if (spec.rateType === 'flat') {
    commission = Math.round(spec.value || 0);
  } else {
    const pct = spec.value ?? 0;
    commission = Math.round((fare.subtotal * pct) / 100);
    if (isRate(spec.minCommission) && spec.minCommission > 0) commission = Math.max(commission, Math.round(spec.minCommission));
    if (isRate(spec.maxCommission) && spec.maxCommission >= 0) commission = Math.min(commission, Math.round(spec.maxCommission));
  }
  commission = Math.min(fare.subtotal, Math.max(0, commission));
  return { commission, driverEarning: fare.subtotal - commission + fare.extraCharges };
}
