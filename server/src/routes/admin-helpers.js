import { z } from 'zod';
import { created, ok, paginate } from '../core/api.js';
import { badRequest, notFound } from '../core/errors.js';
import { money, pageQuery, patchOf } from '../core/schemas.js';
import { AuditLog } from '../models/index.js';

export const commissionOverrideBody = z.object({
  commissionType: z.enum(['percent', 'flat']).nullable().optional(),
  commissionPercent: z.number().min(0).max(100).nullable().optional(),
  commissionFlat: money.nullable().optional(),
});

export function parseCommissionOverride(input) {
  const { commissionType, commissionPercent, commissionFlat } = input;
  const clearing = commissionType === null || (
    commissionType === undefined && commissionPercent === null && (commissionFlat === null || commissionFlat === undefined)
  );
  if (clearing) return { commissionType: null, commissionPercent: null, commissionFlat: null };

  const type = commissionType || (typeof commissionFlat === 'number' ? 'flat' : 'percent');
  if (type === 'flat') {
    if (typeof commissionFlat !== 'number' || !Number.isFinite(commissionFlat) || commissionFlat < 0) {
      throw badRequest('Enter a valid flat commission amount');
    }
    return { commissionType: 'flat', commissionPercent: null, commissionFlat: Math.round(commissionFlat) };
  }
  if (typeof commissionPercent !== 'number' || !Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100) {
    throw badRequest('Commission percent must be between 0 and 100');
  }
  return { commissionType: 'percent', commissionPercent, commissionFlat: null };
}

export function audit(req, action, entity, entityId, meta) {
  return AuditLog.create({
    admin: req.user._id,
    adminName: req.user.name,
    action,
    entity,
    entityId: entityId ? String(entityId) : undefined,
    meta,
    ip: req.ip,
  });
}

/** Standard list/create/update/delete endpoints for simple admin-managed collections. */
export function crud(api, path, Model, { perm, tag, entity, body, sort = { createdAt: -1 }, populate, deletable = true }) {
  api.get(path, { summary: `List ${entity}s`, tag, perm, query: pageQuery }, async (req, res) => {
    let query = Model.find().sort(sort);
    if (populate) query = query.populate(populate);
    ok(res, await paginate(query, req.q));
  });

  api.post(path, { summary: `Create ${entity}`, tag, perm, body }, async (req, res) => {
    const doc = await Model.create(req.body);
    await audit(req, 'create', entity, doc._id);
    created(res, doc);
  });

  api.patch(`${path}/:id`, { summary: `Update ${entity}`, tag, perm, body: patchOf(body) }, async (req, res) => {
    const doc = await Model.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after', runValidators: true });
    if (!doc) throw notFound(`${entity} not found`);
    await audit(req, 'update', entity, doc._id, req.body);
    ok(res, doc);
  });

  if (deletable) {
    api.delete(`${path}/:id`, { summary: `Delete ${entity}`, tag, perm }, async (req, res) => {
      const doc = await Model.findByIdAndDelete(req.params.id);
      if (!doc) throw notFound(`${entity} not found`);
      await audit(req, 'delete', entity, doc._id);
      ok(res, { deleted: true });
    });
  }
}

/** Neutralises spreadsheet formula injection in exported user-entered text. */
export function csvCell(value) {
  let text = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
