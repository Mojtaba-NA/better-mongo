import type { CollectionLike, FindOptionsLike, SessionLike } from './collection.ts';
import type { AnyField } from './field.ts';
import { getRegisteredModel, type RegistryEntry } from './registry.ts';
import { decodeDocs, parseBoundaryRefs } from './validate.ts';

/**
 * Runtime populate over plain documents. Each spec item names a ref path
 * (dotted paths into subdocuments included); ids are collected across all
 * documents, fetched from the target collection in one `$in` query per
 * level, and stitched back — single refs become the target document or
 * `null`, ref arrays become ordered arrays of documents with missing
 * targets dropped. Nested `populate` recurses before stitching.
 */

interface PopulateItemLike {
  path: string;
  model?: unknown;
  select?: unknown;
  match?: Record<string, unknown>;
  populate?: unknown;
  justOne?: boolean;
  transform?: (doc: unknown, id: unknown) => unknown;
  options?: { sort?: unknown; limit?: number; skip?: number };
  /** Reverse populate: field on the target documents pointing back at these documents. */
  foreignField?: string;
  /** Field on these documents the foreign field references. Defaults to `_id`. */
  localField?: string;
}

interface Slot {
  parent: Record<string, unknown>;
  key: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Convert a Mongoose-style select (object or string) to a driver projection. */
export function toProjection(select: unknown): Record<string, unknown> | undefined {
  if (select === undefined) return undefined;
  if (typeof select === 'string') {
    const out: Record<string, unknown> = {};
    for (const token of select.split(/\s+/).filter((t) => t !== '')) {
      if (token.startsWith('-')) out[token.slice(1)] = 0;
      else out[token] = 1;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return select as Record<string, unknown>;
}

function normalizeItem(item: unknown): PopulateItemLike {
  if (typeof item === 'string') return { path: item };
  if (isPlainObject(item) && typeof item.path === 'string') {
    return item as unknown as PopulateItemLike;
  }
  throw new Error('strict-mongo: populate items must be a path string or an object with a path');
}

function normalizeSpec(spec: unknown): PopulateItemLike[] {
  if (spec === undefined || spec === null) return [];
  if (Array.isArray(spec)) return spec.map(normalizeItem);
  return [normalizeItem(spec)];
}

export function fieldAtPath(
  def: Record<string, AnyField>,
  segments: readonly string[],
): AnyField | undefined {
  let curDef = def;
  let field: AnyField | undefined;
  for (let i = 0; i < segments.length; i++) {
    field = curDef[segments[i] as string];
    if (field === undefined) return undefined;
    if (i < segments.length - 1) {
      if (field.kind === 'subdoc') {
        curDef = field.subDef ?? {};
      } else if (field.kind === 'array' && field.elem?.kind === 'subdoc') {
        curDef = field.elem.subDef ?? {};
      } else {
        return undefined;
      }
    }
  }
  return field;
}

function collectSlots(
  objects: Record<string, unknown>[],
  segments: readonly string[],
  def: Record<string, AnyField>,
): { slots: Slot[]; field: AnyField | undefined } {
  const field = fieldAtPath(def, segments);
  const slots: Slot[] = [];
  const walk = (
    objs: Record<string, unknown>[],
    segs: readonly string[],
    curDef: Record<string, AnyField>,
  ): void => {
    const seg = segs[0] as string;
    const f = curDef[seg];
    if (f === undefined) return;
    if (segs.length === 1) {
      for (const o of objs) slots.push({ parent: o, key: seg });
      return;
    }
    const next: Record<string, unknown>[] = [];
    if (f.kind === 'subdoc') {
      for (const o of objs) {
        const v = o[seg];
        if (isPlainObject(v)) next.push(v);
      }
      walk(next, segs.slice(1), f.subDef ?? {});
    } else if (f.kind === 'array' && f.elem?.kind === 'subdoc') {
      for (const o of objs) {
        const v = o[seg];
        if (Array.isArray(v)) {
          for (const el of v) if (isPlainObject(el)) next.push(el);
        }
      }
      walk(next, segs.slice(1), f.elem.subDef ?? {});
    }
    // Deeper segments through a scalar ref cannot be walked; nested
    // populate goes through the item's own `populate`, not the path.
  };
  walk(objects, segments, def);
  return { slots, field };
}

function resolveTarget(field: AnyField | undefined, item: PopulateItemLike): RegistryEntry {
  const modelOpt = item.model;
  if (modelOpt !== null && typeof modelOpt === 'object') {
    const m = modelOpt as { name?: unknown; collection?: unknown; schemaDef?: unknown };
    if (
      m.collection !== null &&
      typeof m.collection === 'object' &&
      'find' in (m.collection as Record<string, unknown>)
    ) {
      return {
        name: typeof m.name === 'string' ? m.name : '',
        collection: m.collection as CollectionLike<any>,
        def: (m.schemaDef as Record<string, AnyField> | undefined) ?? {},
      };
    }
    if ('find' in (modelOpt as Record<string, unknown>) && 'collectionName' in modelOpt) {
      return { name: '', collection: modelOpt as CollectionLike<any>, def: {} };
    }
    if (typeof m.name === 'string') {
      const entry = getRegisteredModel(m.name);
      if (entry !== undefined) return entry;
    }
  }
  const names: string[] = [];
  if (field?.refName !== undefined) {
    names.push(field.refName);
  } else if (field?.refTarget !== undefined) {
    try {
      names.push(field.refTarget().name);
    } catch {
      // A thunk whose target does not exist yet cannot resolve; fall through.
    }
  }
  if (typeof modelOpt === 'string') names.push(modelOpt);
  for (const name of names) {
    const entry = getRegisteredModel(name);
    if (entry !== undefined) return entry;
  }
  throw new Error(
    `strict-mongo: cannot populate path "${item.path}": no model registered${
      names.length > 0 ? ` as "${names[0]}"` : ''
    }. Define the target with defineModel or pass { path, model } in the populate spec.`,
  );
}

function getPathValue(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setPathValue(obj: Record<string, unknown>, path: string, value: unknown): void {
  const segs = path.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i] as string;
    const next = cur[seg];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      const created: Record<string, unknown> = {};
      cur[seg] = created;
      cur = created;
    } else {
      cur = next as Record<string, unknown>;
    }
  }
  cur[segs[segs.length - 1] as string] = value;
}

/**
 * Reverse populate: attach target documents whose `foreignField` equals
 * each source document's `localField` value (default `_id`). One `$in`
 * query against the target collection, grouped back in memory. The
 * `path` is virtual — nothing is stored there.
 */
async function populateReverseItem(
  docs: Record<string, unknown>[],
  item: PopulateItemLike,
  session: SessionLike | undefined,
): Promise<void> {
  const foreignField = item.foreignField as string;
  const localField = item.localField ?? '_id';
  const target = resolveTarget(undefined, item);

  const values: unknown[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    const v = getPathValue(doc, localField);
    if (v === undefined || v === null) continue;
    const key = String(v);
    if (!seen.has(key)) {
      seen.add(key);
      values.push(v);
    }
  }
  if (values.length === 0) {
    for (const doc of docs) {
      setPathValue(doc, item.path, item.justOne === true ? null : []);
    }
    return;
  }

  const match =
    item.match !== undefined
      ? (parseBoundaryRefs(item.match, target.def) as Record<string, unknown>)
      : {};
  const projection = toProjection(item.select);
  const excludeId = projection?.['_id'] === 0;
  // Grouping needs the foreign field; fetch it whenever the caller's
  // projection does not explicitly keep it, then strip it below.
  const keepForeign = projection?.[foreignField] === 1;
  const fetchProjection =
    projection !== undefined
      ? {
          ...projection,
          ...(excludeId ? { _id: 1 } : {}),
          ...(keepForeign ? {} : { [foreignField]: 1 }),
        }
      : undefined;
  const findOpts: FindOptionsLike = {
    ...(fetchProjection !== undefined ? { projection: fetchProjection } : {}),
    ...(item.options?.sort !== undefined
      ? { sort: item.options.sort as FindOptionsLike['sort'] }
      : {}),
    ...(item.options?.limit !== undefined ? { limit: item.options.limit } : {}),
    ...(item.options?.skip !== undefined ? { skip: item.options.skip } : {}),
    ...(session !== undefined ? { session } : {}),
  };
  const fetched: Record<string, unknown>[] = [];
  for await (const doc of target.collection.find(
    { ...match, [foreignField]: { $in: values } },
    findOpts,
  )) {
    fetched.push(doc as Record<string, unknown>);
  }
  decodeDocs(fetched, target.def);
  if (item.populate !== undefined) {
    await populateDocs(fetched, item.populate, target.def, session);
  }
  const byForeign = new Map<string, Record<string, unknown>[]>();
  for (const doc of fetched) {
    const key = String(getPathValue(doc, foreignField));
    const group = byForeign.get(key);
    if (group !== undefined) group.push(doc);
    else byForeign.set(key, [doc]);
  }
  if (excludeId) {
    for (const doc of fetched) delete doc['_id'];
  }
  if (projection !== undefined && !keepForeign) {
    for (const doc of fetched) delete doc[foreignField];
  }
  for (const doc of docs) {
    const key = String(getPathValue(doc, localField));
    const group = byForeign.get(key) ?? [];
    const attached =
      typeof item.transform === 'function'
        ? group.map((targetDoc) =>
            (item.transform as (d: unknown, id: unknown) => unknown)(
              targetDoc,
              getPathValue(targetDoc, foreignField),
            ),
          )
        : group;
    setPathValue(doc, item.path, item.justOne === true ? (attached[0] ?? null) : attached);
  }
}

async function populateItem(
  docs: Record<string, unknown>[],
  item: PopulateItemLike,
  def: Record<string, AnyField>,
  session: SessionLike | undefined,
): Promise<void> {
  if (item.foreignField !== undefined) {
    await populateReverseItem(docs, item, session);
    return;
  }
  const segments = item.path.split('.');
  const { slots, field } = collectSlots(docs, segments, def);
  const target = resolveTarget(field, item);

  const ids: unknown[] = [];
  const seen = new Set<string>();
  const collect = (v: unknown): void => {
    const key = String(v);
    if (!seen.has(key)) {
      seen.add(key);
      ids.push(v);
    }
  };
  for (const slot of slots) {
    const v = slot.parent[slot.key];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const el of v) if (el !== undefined && el !== null) collect(el);
    } else {
      collect(v);
    }
  }
  if (ids.length === 0) return;

  const match =
    item.match !== undefined
      ? (parseBoundaryRefs(item.match, target.def) as Record<string, unknown>)
      : {};
  const projection = toProjection(item.select);
  // Matching needs `_id` even when the caller's select excludes it (the
  // exclusion is re-applied to fetched docs before stitching below).
  const excludeId = projection?.['_id'] === 0;
  const fetchProjection = excludeId ? { ...projection, _id: 1 } : projection;
  const findOpts: FindOptionsLike = {
    ...(fetchProjection !== undefined ? { projection: fetchProjection } : {}),
    ...(item.options?.sort !== undefined
      ? { sort: item.options.sort as FindOptionsLike['sort'] }
      : {}),
    ...(item.options?.limit !== undefined ? { limit: item.options.limit } : {}),
    ...(item.options?.skip !== undefined ? { skip: item.options.skip } : {}),
    ...(session !== undefined ? { session } : {}),
  };
  const fetched: Record<string, unknown>[] = [];
  for await (const doc of target.collection.find({ ...match, _id: { $in: ids } }, findOpts)) {
    fetched.push(doc as Record<string, unknown>);
  }
  decodeDocs(fetched, target.def);
  if (item.populate !== undefined) {
    await populateDocs(fetched, item.populate, target.def, session);
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const d of fetched) {
    if (d._id !== undefined && d._id !== null) byId.set(String(d._id), d);
  }
  if (excludeId) {
    for (const d of fetched) delete d._id;
  }
  const applyTransform = (doc: unknown, id: unknown): unknown =>
    typeof item.transform === 'function' ? item.transform(doc, id) : doc;

  for (const slot of slots) {
    const v = slot.parent[slot.key];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (item.justOne === true) {
        const first = v[0];
        const found = first !== undefined && first !== null ? byId.get(String(first)) : undefined;
        slot.parent[slot.key] = found !== undefined ? applyTransform(found, first) : null;
      } else {
        const out: unknown[] = [];
        for (const el of v) {
          if (el === undefined || el === null) continue;
          const found = byId.get(String(el));
          if (found !== undefined) out.push(applyTransform(found, el));
        }
        slot.parent[slot.key] = out;
      }
    } else {
      const found = byId.get(String(v));
      slot.parent[slot.key] = found !== undefined ? applyTransform(found, v) : null;
    }
  }
}

/**
 * Populate `docs` in place according to a Mongoose-shaped populate spec.
 * Target models resolve through the schema's ref declarations first, then
 * the item's `model` option, then the `defineModel` registry by name.
 */
export async function populateDocs(
  docs: Record<string, unknown>[],
  spec: unknown,
  def: Record<string, AnyField>,
  session?: SessionLike,
): Promise<void> {
  for (const item of normalizeSpec(spec)) {
    await populateItem(docs, item, def, session);
  }
}
