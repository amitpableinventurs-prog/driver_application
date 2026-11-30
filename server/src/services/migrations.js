import { Driver } from '../models/index.js';

/**
 * Brings records saved by older versions up to date. Each step is idempotent, so it runs on every start.
 */
export async function migrate() {
  // Bank approval: details saved before approval existed have never been checked, so they wait for review.
  const unreviewed = await Driver.updateMany(
    { bankStatus: { $exists: false }, 'bank.accountNumber': { $nin: [null, ''] } },
    { $set: { bankStatus: 'pending', bankSubmittedAt: new Date() } },
  );
  await Driver.updateMany({ bankStatus: { $exists: false } }, { $set: { bankStatus: 'not_added' } });
  if (unreviewed.modifiedCount) console.log(`[migrate] ${unreviewed.modifiedCount} driver bank accounts are waiting for approval`);
}
