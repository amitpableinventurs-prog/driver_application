import { badRequest, conflict, notFound } from '../core/errors.js';
import { CashCollection, Driver, nextSequence } from '../models/index.js';
import { notify } from './notify.js';
import { credit } from './wallet.js';

const METHOD_LABELS = { cash: 'cash', upi: 'UPI', bank_transfer: 'bank transfer' };

/**
 * Records dues a driver paid at the office and credits the wallet once.
 * A driver who holds customers' cash owes the platform its share; this is how that money comes back.
 */
export async function recordCollection(admin, { driverId, amount, method, reference, note }) {
  const driver = await Driver.findById(driverId).select('name walletBalance status');
  if (!driver || driver.status === 'deleted') throw notFound('Driver not found');
  const dues = Math.max(0, -driver.walletBalance);
  if (dues === 0) throw conflict('This driver has no dues to collect', 'NO_DUES');
  if (amount > dues) throw badRequest(`This driver owes ₹${dues}. Record at most that amount.`, 'AMOUNT_EXCEEDS_DUES', { dues });
  if (method !== 'cash' && !reference) throw badRequest(`Enter the ${METHOD_LABELS[method]} reference number`, 'REFERENCE_REQUIRED');

  const collection = new CashCollection({
    receiptNo: `RC${await nextSequence('receipt')}`,
    driver: driver._id,
    amount,
    method,
    reference,
    note,
    balanceBefore: driver.walletBalance,
    collectedBy: admin._id,
    collectedByName: admin.name,
  });
  const entry = await credit({
    role: 'driver',
    ownerId: driver._id,
    amount,
    category: 'dues_payment',
    key: `collection:${collection._id}`,
    note: `Receipt ${collection.receiptNo}, paid by ${METHOD_LABELS[method]}`,
  });
  collection.balanceAfter = entry.balanceAfter;
  await collection.save();

  await notify('driver', driver._id, {
    title: 'Dues payment received',
    body: `₹${amount} received by ${METHOD_LABELS[method]}. Receipt ${collection.receiptNo}. Wallet balance ₹${entry.balanceAfter}.`,
    type: 'payment',
    data: { receiptNo: collection.receiptNo },
  });
  return collection;
}
