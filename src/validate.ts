import { Decimal128, Long, ObjectId } from 'bson';
import type { AnyField } from './field.ts';

/**
 * Whether a value is an ObjectId from any BSON copy. The official driver
 * and this package may load different `bson` module instances, so identity
 * is detected structurally (`_bsontype`) rather than with `instanceof`.
 */
export function isObjectIdLike(value: unknown): boolean {
  return (
    value instanceof ObjectId ||
    (value !== null &&
      typeof value === 'object' &&
      (value as { _bsontype?: unknown })._bsontype === 'ObjectId')
  );
}

function hasBsonType(value: unknown, name: string): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { _bsontype?: unknown })._bsontype === name
  );
}

function isDecimal128Like(value: unknown): boolean {
  return value instanceof Decimal128 || hasBsonType(value, 'Decimal128');
}

function isLongLike(value: unknown): boolean {
  return value instanceof Long || hasBsonType(value, 'Long');
}

function isBinaryLike(value: unknown): boolean {
  return hasBsonType(value, 'Binary');
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Convert an integer input to its stored int64 form; `undefined` when out of range. */
function toStorageLong(value: bigint | number): Long | undefined {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < INT64_MIN || big > INT64_MAX) return undefined;
  return Long.fromBigInt(big);
}

function tryDecimal128(text: string): Decimal128 | undefined {
  try {
    return Decimal128.fromString(text);
  } catch {
    return undefined;
  }
}

/**
 * Apply `convert` to a scalar filter/update operand, unwrapping operator
 * objects (`{$gte: ...}`, `{$in: [...]}`, `$not`) so leaf values convert
 * wherever they sit. Plain documents without `$` keys are leaves.
 */
function mapOperatorOperands(value: unknown, convert: (leaf: unknown) => unknown): unknown {
  const isRecord =
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array) &&
    (value as { _bsontype?: unknown })._bsontype === undefined;
  if (!isRecord) return convert(value);
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (!keys.some((key) => key.startsWith('$'))) return convert(value);
  let out: Record<string, unknown> | undefined;
  for (const key of keys) {
    const operand = rec[key];
    const parsed =
      (key === '$in' || key === '$nin' || key === '$all') && Array.isArray(operand)
        ? operand.map((item) => mapOperatorOperands(item, convert))
        : mapOperatorOperands(operand, convert);
    if (parsed !== operand) {
      out ??= { ...rec };
      out[key] = parsed;
    }
  }
  return out ?? value;
}

function parseFieldValue(value: unknown, field: AnyField): unknown {
  switch (field.kind) {
    case 'ref':
    case 'objectId':
      return mapOperatorOperands(value, (leaf) =>
        typeof leaf === 'string' ? new ObjectId(leaf) : leaf,
      );
    case 'bigint':
      return mapOperatorOperands(value, (leaf) =>
        typeof leaf === 'number' && Number.isInteger(leaf) ? (toStorageLong(leaf) ?? leaf) : leaf,
      );
    case 'decimal':
      return mapOperatorOperands(value, (leaf) => {
        if (typeof leaf !== 'string') return leaf;
        return tryDecimal128(leaf) ?? leaf;
      });
    case 'binary':
      return mapOperatorOperands(value, (leaf) =>
        leaf instanceof ArrayBuffer ? new Uint8Array(leaf) : leaf,
      );
    case 'subdoc':
      return parseBoundaryRefs(value, field.subDef ?? {});
    case 'array': {
      const elem = field.elem;
      if (elem === undefined || !Array.isArray(value)) return value;
      return value.map((item) => parseFieldValue(item, elem));
    }
    case 'string':
    case 'number':
    case 'boolean':
    case 'date':
    case 'enum':
    case 'json':
    case 'bson':
    case 'vector':
      return value;
    default: {
      const neverCheck: never = field.kind;
      throw new Error(`strict-mongo: unknown field kind ${String(neverCheck)}`);
    }
  }
}

/**
 * Parse boundary inputs into the values the driver expects. Ref and `_id`
 * inputs accept `ObjectId | string`; strings become ObjectIds here, once.
 * Returns the original value untouched when nothing needs parsing.
 */
export function parseBoundaryRefs(value: unknown, def: Record<string, AnyField>): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const src = value as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(src)) {
    let parsed: unknown = entry;
    if (key === '_id' && typeof entry === 'string') {
      parsed = new ObjectId(entry);
    } else {
      const field = def[key];
      if (field !== undefined) parsed = parseFieldValue(entry, field);
    }
    if (parsed !== entry) {
      out ??= { ...src };
      out[key] = parsed;
    }
  }
  return out ?? value;
}

/**
 * Parse one `$push`/`$pull`/`$addToSet` operand against the array field's
 * element field: a plain element (or `{$each: [...]}`) carrying string ref
 * ids becomes ObjectIds, mirroring `$set` and filter parsing.
 */
function parseArrayOperand(value: unknown, elem: AnyField): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '$each' in value &&
    Array.isArray((value as { $each: unknown }).$each)
  ) {
    const src = value as { $each: unknown[] };
    const parsedEach = src.$each.map((item) => parseFieldValue(item, elem));
    const changed = parsedEach.some((parsed, i) => parsed !== src.$each[i]);
    return changed ? { ...src, $each: parsedEach } : value;
  }
  return parseFieldValue(value, elem);
}

/**
 * Parse ref-string inputs across `$set`/`$setOnInsert` and the array
 * operators. Returns the original update untouched when nothing changes.
 */
export function parseUpdateRefs(update: unknown, def: Record<string, AnyField>): unknown {
  if (update === null || typeof update !== 'object' || Array.isArray(update)) return update;
  const src = update as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  const ensure = (): Record<string, unknown> => (out ??= { ...src });
  for (const op of ['$set', '$setOnInsert'] as const) {
    const operand = src[op];
    if (operand !== undefined) {
      const parsed = parseBoundaryRefs(operand, def);
      if (parsed !== operand) ensure()[op] = parsed;
    }
  }
  for (const op of ['$push', '$pull', '$addToSet'] as const) {
    const operand = src[op];
    if (operand === null || typeof operand !== 'object' || Array.isArray(operand)) continue;
    const ops = operand as Record<string, unknown>;
    let parsedOps: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(ops)) {
      const field = def[key];
      if (field?.kind !== 'array' || field.elem === undefined) continue;
      const parsed = parseArrayOperand(entry, field.elem);
      if (parsed !== entry) {
        parsedOps ??= { ...ops };
        parsedOps[key] = parsed;
      }
    }
    if (parsedOps !== undefined) ensure()[op] = parsedOps;
  }
  for (const op of ['$inc', '$mul'] as const) {
    const operand = src[op];
    if (operand === null || typeof operand !== 'object' || Array.isArray(operand)) continue;
    const ops = operand as Record<string, unknown>;
    let parsedOps: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(ops)) {
      const field = def[key];
      if (field === undefined) continue;
      const parsed = parseNumericOperand(entry, field);
      if (parsed !== entry) {
        parsedOps ??= { ...ops };
        parsedOps[key] = parsed;
      }
    }
    if (parsedOps !== undefined) ensure()[op] = parsedOps;
  }
  for (const op of ['$min', '$max'] as const) {
    const operand = src[op];
    if (operand === null || typeof operand !== 'object' || Array.isArray(operand)) continue;
    const ops = operand as Record<string, unknown>;
    let parsedOps: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(ops)) {
      const field = def[key];
      if (field === undefined) continue;
      const parsed = parseFieldValue(entry, field);
      if (parsed !== entry) {
        parsedOps ??= { ...ops };
        parsedOps[key] = parsed;
      }
    }
    if (parsedOps !== undefined) ensure()[op] = parsedOps;
  }
  return out ?? update;
}

/** Convert a `$inc`/`$mul` operand to the field's stored numeric form. */
function parseNumericOperand(value: unknown, field: AnyField): unknown {
  if (field.kind === 'bigint') {
    if (typeof value === 'bigint') return toStorageLong(value) ?? value;
    if (typeof value === 'number' && Number.isInteger(value)) {
      return toStorageLong(value) ?? value;
    }
    return value;
  }
  if (field.kind === 'decimal') {
    if (typeof value === 'string') return tryDecimal128(value) ?? value;
    if (typeof value === 'number') return tryDecimal128(String(value)) ?? value;
    return value;
  }
  return value;
}

/**
 * Wrap a replacement-style update (no `$` operators) in `$set`, matching
 * the casting Mongoose performed. Operator updates pass through untouched.
 */
export function toOperatorUpdate(update: unknown): unknown {
  if (update === null || typeof update !== 'object' || Array.isArray(update)) return update;
  if (Object.keys(update).some((key) => key.startsWith('$'))) return update;
  return { $set: update };
}

async function resolveDefault(value: unknown): Promise<unknown> {
  return typeof value === 'function' ? await (value as () => unknown)() : await value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !isObjectIdLike(value)
  );
}

async function prepareValue(
  value: unknown,
  field: AnyField,
  path: string,
  errors: string[],
): Promise<unknown> {
  switch (field.kind) {
    case 'string': {
      if (typeof value !== 'string') {
        errors.push(`${path} must be a string`);
        return value;
      }
      const out = field.trim === true ? value.trim() : value;
      if (field.required && out === '') errors.push(`${path} is required`);
      return out;
    }
    case 'number':
      if (typeof value !== 'number') errors.push(`${path} must be a number`);
      return value;
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`);
      return value;
    case 'date':
      if (!(value instanceof Date)) errors.push(`${path} must be a Date`);
      return value;
    case 'enum': {
      const out = typeof value === 'string' && field.trim === true ? value.trim() : value;
      const allowed = field.enumValues ?? [];
      if (typeof out !== 'string' || !(allowed as readonly string[]).includes(out)) {
        errors.push(`${path} must be one of: ${allowed.join(', ')}`);
      }
      return out;
    }
    case 'objectId':
    case 'ref': {
      const out = typeof value === 'string' ? new ObjectId(value) : value;
      if (!isObjectIdLike(out)) errors.push(`${path} must be an ObjectId`);
      return out;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`);
        return value;
      }
      const elem = field.elem;
      if (elem === undefined) return value;
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        out.push(await prepareValue(value[i], elem, `${path}.${i}`, errors));
      }
      return out;
    }
    case 'subdoc': {
      if (!isPlainObject(value)) {
        errors.push(`${path} must be an object`);
        return value;
      }
      return prepareObject(value, field.subDef ?? {}, path, errors);
    }
    case 'bigint': {
      if (isLongLike(value)) return value;
      if (typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))) {
        const stored = toStorageLong(value);
        if (stored === undefined) errors.push(`${path} is outside the int64 range`);
        return stored ?? value;
      }
      errors.push(`${path} must be an integer`);
      return value;
    }
    case 'decimal': {
      if (isDecimal128Like(value)) return value;
      if (typeof value === 'string') {
        const converted = tryDecimal128(value);
        if (converted === undefined) errors.push(`${path} must be a decimal`);
        return converted ?? value;
      }
      errors.push(`${path} must be a decimal`);
      return value;
    }
    case 'binary': {
      if (value instanceof Uint8Array || isBinaryLike(value)) return value;
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      errors.push(`${path} must be binary data`);
      return value;
    }
    case 'json': {
      if (!isJsonValue(value)) errors.push(`${path} must be a JSON value`);
      return value;
    }
    case 'bson': {
      if (!isBsonValue(value)) errors.push(`${path} must be a BSON value`);
      return value;
    }
    case 'vector': {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`);
        return value;
      }
      if (field.vectorLength !== undefined && value.length !== field.vectorLength) {
        errors.push(`${path} must have length ${field.vectorLength}`);
      }
      if (!value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
        errors.push(`${path} must contain only finite numbers`);
      }
      return value;
    }
    default: {
      const neverCheck: never = field.kind;
      throw new Error(`strict-mongo: unknown field kind ${String(neverCheck)}`);
    }
  }
}

async function prepareObject(
  input: Record<string, unknown>,
  def: Record<string, AnyField>,
  prefix: string,
  errors: string[],
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(def)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    let value = input[key];
    if (value === undefined && field.hasDefault) {
      value = await resolveDefault(field.defaultValue);
    }
    if (value === undefined && field.onUpdate === true && field.kind === 'date') {
      value = new Date();
    }
    if (value === undefined) {
      if (field.required) errors.push(`${path} is required`);
      continue;
    }
    if (value === null) {
      if (field.required) errors.push(`${path} is required`);
      else out[key] = null;
      continue;
    }
    out[key] = await prepareValue(value, field, path, errors);
  }
  return out;
}

/**
 * Turn a boundary-parsed insert input into the document to store: `_id`
 * generated when absent, defaults applied (awaited when async), string
 * transforms applied, unknown keys dropped, and every field validated
 * against the definition. Throws one Error listing all violations.
 */
export async function prepareInsert(
  input: Record<string, unknown>,
  def: Record<string, AnyField>,
  opts: { modelName: string; timestamps: boolean },
): Promise<Record<string, unknown>> {
  const errors: string[] = [];
  const out = await prepareObject(input, def, '', errors);
  const rawId = input._id;
  out._id =
    rawId === undefined ? new ObjectId() : typeof rawId === 'string' ? new ObjectId(rawId) : rawId;
  if (opts.timestamps) {
    const now = new Date();
    if (out.createdAt === undefined) out.createdAt = now;
    if (out.updatedAt === undefined) out.updatedAt = now;
  }
  if (errors.length > 0) {
    throw new Error(
      `strict-mongo: validation failed for "${opts.modelName}": ${errors.join('; ')}`,
    );
  }
  return out;
}

/**
 * Touch `updatedAt` (and `createdAt` on upsert-inserts) in an operator
 * update when timestamps are enabled, and refresh any per-field
 * `onUpdate` fields (to their default, or the current time for dates).
 * User-supplied values win per key. Returns the original update
 * untouched when neither timestamps nor `onUpdate` fields apply.
 */
export async function prepareUpdate(
  update: Record<string, unknown>,
  opts: {
    timestamps: boolean;
    upsert?: boolean | undefined;
    def?: Record<string, AnyField> | undefined;
  },
): Promise<Record<string, unknown>> {
  const def = opts.def ?? {};
  const onUpdateFields = Object.entries(def).filter(([, field]) => field.onUpdate === true);
  if (!opts.timestamps && onUpdateFields.length === 0) return update;
  const now = new Date();
  const out: Record<string, unknown> = { ...update };
  const set = { ...((out.$set as Record<string, unknown> | undefined) ?? {}) };
  for (const [key, field] of onUpdateFields) {
    if (key in set) continue;
    if (field.hasDefault) {
      set[key] = await resolveDefault(field.defaultValue);
    } else if (field.kind === 'date') {
      set[key] = now;
    }
  }
  const currentDate = (out.$currentDate as Record<string, unknown> | undefined) ?? {};
  if (opts.timestamps && !('updatedAt' in set) && !('updatedAt' in currentDate)) {
    set.updatedAt = now;
  }
  out.$set = set;
  if (opts.upsert === true) {
    const setOnInsert = {
      ...((out.$setOnInsert as Record<string, unknown> | undefined) ?? {}),
    };
    if (!('createdAt' in setOnInsert)) setOnInsert.createdAt = now;
    out.$setOnInsert = setOnInsert;
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Deep check: only null, booleans, finite numbers, strings, arrays and plain objects. */
function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      if (Array.isArray(value)) return value.every((item) => isJsonValue(item));
      if (!isPlainRecord(value)) return false;
      return Object.values(value).every((item) => isJsonValue(item));
    default:
      return false;
  }
}

/** Deep check: any value BSON can store, driver/BSON classes included. */
function isBsonValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
    case 'number':
    case 'bigint':
      return true;
    case 'object': {
      if (
        value instanceof Date ||
        value instanceof RegExp ||
        value instanceof Uint8Array ||
        value instanceof ArrayBuffer
      ) {
        return true;
      }
      if (Array.isArray(value)) return value.every((item) => isBsonValue(item));
      // Any BSON class instance from any module copy (ObjectId, Long,
      // Decimal128, Binary, Double, Int32, ...) carries `_bsontype`.
      if (typeof (value as { _bsontype?: unknown })._bsontype === 'string') return true;
      if (!isPlainRecord(value)) return false;
      return Object.values(value).every((item) => isBsonValue(item));
    }
    default:
      return false;
  }
}

function decodeBinary(value: unknown): Uint8Array {
  const v = value as { sub_bytes?: unknown; toString: (encoding?: string) => string };
  if (typeof v.sub_bytes === 'function') {
    return new Uint8Array(v.sub_bytes() as Uint8Array);
  }
  return new Uint8Array(Buffer.from(v.toString('base64'), 'base64'));
}

/**
 * Decode one stored value back to the field's declared TS shape:
 * int64 `Long`s become `bigint` and `Binary` becomes `Uint8Array`.
 * Everything else (including `Decimal128` and ObjectIds) already reads
 * back in its declared shape.
 */
export function decodeValue(value: unknown, field: AnyField): unknown {
  if (value === null || value === undefined) return value;
  switch (field.kind) {
    case 'bigint':
      return isLongLike(value) ? (value as Long).toBigInt() : value;
    case 'binary':
      return isBinaryLike(value) ? decodeBinary(value) : value;
    case 'array': {
      if (!Array.isArray(value) || field.elem === undefined) return value;
      const elem = field.elem;
      return value.map((item) => decodeValue(item, elem));
    }
    case 'subdoc':
      return isPlainObject(value) ? decodeObject(value, field.subDef ?? {}) : value;
    case 'string':
    case 'number':
    case 'boolean':
    case 'date':
    case 'enum':
    case 'objectId':
    case 'ref':
    case 'decimal':
    case 'json':
    case 'bson':
    case 'vector':
      return value;
    default: {
      const neverCheck: never = field.kind;
      throw new Error(`strict-mongo: unknown field kind ${String(neverCheck)}`);
    }
  }
}

function decodeObject(
  doc: Record<string, unknown>,
  def: Record<string, AnyField>,
): Record<string, unknown> {
  for (const [key, field] of Object.entries(def)) {
    if (key in doc) doc[key] = decodeValue(doc[key], field);
  }
  return doc;
}

/** Decode stored documents in place per the schema definition (see `decodeValue`). */
export function decodeDocs(
  docs: Record<string, unknown>[],
  def: Record<string, AnyField>,
): Record<string, unknown>[] {
  for (const doc of docs) decodeObject(doc, def);
  return docs;
}
