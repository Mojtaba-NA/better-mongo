import type { ObjectId } from 'bson';
import type { AnyField } from './field.ts';

/** Runtime type of one aggregation value, independent of TypeScript. */
export type PipeType =
  | { kind: 'string' }
  | { kind: 'number' }
  | { kind: 'boolean' }
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'date' }
  | { kind: 'objectId' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'bigint' }
  | { kind: 'decimal' }
  | { kind: 'binary' }
  | { kind: 'json' }
  | { kind: 'bson' }
  | { kind: 'vector' }
  | { kind: 'null' }
  | { kind: 'unknown' }
  | { kind: 'array'; elem: PipeType }
  | { kind: 'object'; fields: PipeSchema }
  | { kind: 'union'; members: readonly PipeType[] };

export interface PipeField {
  type: PipeType;
  optional: boolean;
  /** Model name this field references, when it was declared with `f.ref`. */
  ref?: string;
}

/** Document shape the walker threads from stage to stage. */
export type PipeSchema = Record<string, PipeField>;

export interface SchemaFromDefOptions {
  timestamps?: boolean;
}

function fieldType(field: AnyField): PipeType {
  switch (field.kind) {
    case 'string':
      return { kind: 'string' };
    case 'number':
      return { kind: 'number' };
    case 'boolean':
      return { kind: 'boolean' };
    case 'date':
      return { kind: 'date' };
    case 'enum':
      return { kind: 'enum', values: field.enumValues ?? [] };
    case 'objectId':
    case 'ref':
      return { kind: 'objectId' };
    case 'bigint':
      return { kind: 'bigint' };
    case 'decimal':
      return { kind: 'decimal' };
    case 'binary':
      return { kind: 'binary' };
    case 'json':
      return { kind: 'json' };
    case 'bson':
      return { kind: 'bson' };
    case 'vector':
      return { kind: 'vector' };
    case 'array':
      return {
        kind: 'array',
        elem: field.elem !== undefined ? fieldType(field.elem) : { kind: 'unknown' },
      };
    case 'subdoc':
      return { kind: 'object', fields: schemaFromDef(field.subDef ?? {}) };
    default: {
      const neverCheck: never = field.kind;
      throw new Error(`strict-mongo: unknown field kind ${String(neverCheck)}`);
    }
  }
}

function isOutputRequired(field: AnyField): boolean {
  return field.required === true || field.hasDefault === true;
}

function refNameOf(field: AnyField): string | undefined {
  if (field.kind === 'ref') {
    if (field.refName !== undefined) return field.refName;
    return field.refTarget?.().name;
  }
  if (field.kind === 'array' && field.elem !== undefined) return refNameOf(field.elem);
  return undefined;
}

function pipeField(type: PipeType, optional: boolean, ref?: string): PipeField {
  return ref === undefined ? { type, optional } : { type, optional, ref };
}

/**
 * Convert a `defineModel` schema definition into the walker's document
 * shape. `_id` is always a required ObjectId. Optional fields stay
 * optional; defaults count as present on read, matching `DocOf`.
 */
export function schemaFromDef(
  def: Record<string, AnyField>,
  opts?: SchemaFromDefOptions,
): PipeSchema {
  const schema: PipeSchema = {
    _id: { type: { kind: 'objectId' }, optional: false },
  };
  for (const [key, field] of Object.entries(def)) {
    schema[key] = pipeField(fieldType(field), !isOutputRequired(field), refNameOf(field));
  }
  if (opts?.timestamps === true) {
    schema['createdAt'] = { type: { kind: 'date' }, optional: false };
    schema['updatedAt'] = { type: { kind: 'date' }, optional: false };
  }
  return schema;
}

export function required(type: PipeType): PipeField {
  return { type, optional: false };
}

export function optional(type: PipeType): PipeField {
  return { type, optional: true };
}

export function unionOf(members: readonly PipeType[]): PipeType {
  const flat: PipeType[] = [];
  for (const member of members) {
    if (member.kind === 'union') flat.push(...member.members);
    else flat.push(member);
  }
  const unique: PipeType[] = [];
  for (const member of flat) {
    if (!unique.some((seen) => pipeTypeEquals(seen, member))) unique.push(member);
  }
  if (unique.length === 0) return { kind: 'unknown' };
  if (unique.length === 1) return unique[0]!;
  return { kind: 'union', members: unique };
}

export function pipeTypeEquals(a: PipeType, b: PipeType): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'literal':
      return b.kind === 'literal' && a.value === b.value;
    case 'enum':
      return b.kind === 'enum' && a.values.join('\0') === b.values.join('\0');
    case 'array':
      return b.kind === 'array' && pipeTypeEquals(a.elem, b.elem);
    case 'object': {
      if (b.kind !== 'object') return false;
      const aKeys = Object.keys(a.fields);
      const bKeys = Object.keys(b.fields);
      if (aKeys.length !== bKeys.length) return false;
      return aKeys.every((key) => {
        const left = a.fields[key];
        const right = b.fields[key];
        return (
          left !== undefined &&
          right !== undefined &&
          left.optional === right.optional &&
          pipeTypeEquals(left.type, right.type)
        );
      });
    }
    case 'union':
      return (
        b.kind === 'union' &&
        a.members.length === b.members.length &&
        a.members.every((member, i) => {
          const other = b.members[i];
          return other !== undefined && pipeTypeEquals(member, other);
        })
      );
    default:
      return true;
  }
}

export function isNumeric(type: PipeType): boolean {
  if (type.kind === 'union') return type.members.every(isNumeric);
  if (type.kind === 'literal') return typeof type.value === 'number';
  return type.kind === 'number' || type.kind === 'bigint' || type.kind === 'decimal';
}

export function isUnknown(type: PipeType): boolean {
  return type.kind === 'unknown' || type.kind === 'bson' || type.kind === 'json';
}

/** Resolve a dotted path, unwrapping arrays the way aggregation paths do. */
export function pathField(schema: PipeSchema, path: string): PipeField | undefined {
  const parts = path.split('.');
  let current: PipeSchema | undefined = schema;
  let field: PipeField | undefined;
  for (const part of parts) {
    if (current === undefined) return undefined;
    field = current[part];
    if (field === undefined) return undefined;
    const unwrapped = unwrapArray(field.type);
    current = unwrapped.kind === 'object' ? unwrapped.fields : undefined;
  }
  return field;
}

export function unwrapArray(type: PipeType): PipeType {
  if (type.kind === 'array') return type.elem;
  if (type.kind === 'union') return unionOf(type.members.map(unwrapArray));
  return type;
}

export function arrayElem(type: PipeType): PipeType | undefined {
  if (type.kind === 'array') return type.elem;
  if (type.kind === 'union') {
    const elems = type.members
      .map(arrayElem)
      .filter((elem): elem is PipeType => elem !== undefined);
    if (elems.length === 0) return undefined;
    return unionOf(elems);
  }
  return undefined;
}

function tsOf(type: PipeType): string {
  switch (type.kind) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'literal':
      return typeof type.value === 'string' ? JSON.stringify(type.value) : String(type.value);
    case 'date':
      return 'Date';
    case 'objectId':
      return 'ObjectId';
    case 'enum':
      return type.values.map((value) => JSON.stringify(value)).join(' | ') || 'string';
    case 'bigint':
      return 'bigint';
    case 'decimal':
      return 'Decimal128';
    case 'binary':
      return 'Uint8Array';
    case 'json':
      return 'unknown';
    case 'bson':
      return 'unknown';
    case 'vector':
      return 'readonly number[]';
    case 'null':
      return 'null';
    case 'unknown':
      return 'unknown';
    case 'array':
      return `${needsParens(type.elem) ? `(${tsOf(type.elem)})` : tsOf(type.elem)}[]`;
    case 'object':
      return schemaToTs(type.fields);
    case 'union':
      return type.members
        .map((member) => (needsParens(member) ? `(${tsOf(member)})` : tsOf(member)))
        .join(' | ');
    default: {
      const neverCheck: never = type;
      throw new Error(`strict-mongo: unknown pipe type ${String(neverCheck)}`);
    }
  }
}

function needsParens(type: PipeType): boolean {
  return type.kind === 'union';
}

/** Emit a TypeScript object type for a walker schema. */
export function schemaToTs(schema: PipeSchema): string {
  const requiredKeys: string[] = [];
  const optionalKeys: string[] = [];
  for (const [key, field] of Object.entries(schema)) {
    const line = `${JSON.stringify(key)}: ${tsOf(field.type)}${field.optional ? ' | undefined' : ''}`;
    if (field.optional) optionalKeys.push(`  ${line};`);
    else requiredKeys.push(`  ${line};`);
  }
  const body = [...requiredKeys, ...optionalKeys].join('\n');
  return body.length === 0 ? '{}' : `{\n${body}\n}`;
}

export function schemaUsesObjectId(schema: PipeSchema): boolean {
  return typeUses(schema, 'objectId');
}

export function schemaUsesDecimal(schema: PipeSchema): boolean {
  return typeUses(schema, 'decimal');
}

function typeUses(schema: PipeSchema, kind: PipeType['kind']): boolean {
  for (const field of Object.values(schema)) {
    if (pipeTypeUses(field.type, kind)) return true;
  }
  return false;
}

function pipeTypeUses(type: PipeType, kind: PipeType['kind']): boolean {
  if (type.kind === kind) return true;
  if (type.kind === 'array') return pipeTypeUses(type.elem, kind);
  if (type.kind === 'union') return type.members.some((member) => pipeTypeUses(member, kind));
  if (type.kind === 'object') return typeUses(type.fields, kind);
  return false;
}

/** Phantom import so declaration emit keeps ObjectId available to schemaToTs consumers. */
export type SchemaObjectId = ObjectId;
