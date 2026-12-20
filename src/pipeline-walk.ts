import {
  arrayElem,
  isNumeric,
  isUnknown,
  optional,
  pathField,
  required,
  schemaFromDef,
  unionOf,
  unwrapArray,
  type PipeField,
  type PipeSchema,
  type PipeType,
} from './pipeline-schema.ts';
import { getRegisteredModel, listRegisteredModels, resolveLookupFrom } from './registry.ts';

export interface PipelineIssue {
  stage: number;
  message: string;
  needle?: string;
}

export interface CheckPipelineOk {
  ok: true;
  schema: PipeSchema;
}

export interface CheckPipelineFail {
  ok: false;
  errors: PipelineIssue[];
}

export type CheckPipelineResult = CheckPipelineOk | CheckPipelineFail;

export interface CheckPipelineOptions {
  /** Extra models keyed by model name, used by `$lookup`. */
  models?: Record<string, PipeSchema>;
  /** Map collection name → model name, used by `$lookup.from`. */
  collections?: Record<string, string>;
}

interface WalkCtx {
  models: Record<string, PipeSchema>;
  collections: Record<string, string>;
  errors: PipelineIssue[];
  vars: Record<string, PipeType>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function issue(ctx: WalkCtx, stage: number, message: string, needle?: string): void {
  ctx.errors.push(needle === undefined ? { stage, message } : { stage, message, needle });
}

function fieldPath(raw: string): string {
  return raw.startsWith('$') ? raw.slice(1) : raw;
}

function lookupModel(ctx: WalkCtx, from: string): PipeSchema | undefined {
  const direct = ctx.models[from];
  if (direct !== undefined) return direct;
  const mapped = ctx.collections[from];
  if (mapped !== undefined) return ctx.models[mapped];
  const registered = getRegisteredModel(from);
  if (registered !== undefined) {
    return schemaFromDef(registered.def, { timestamps: registered.timestamps === true });
  }
  for (const entry of listRegisteredModels()) {
    if (entry.collection.collectionName === from) {
      return schemaFromDef(entry.def, { timestamps: entry.timestamps === true });
    }
  }
  return undefined;
}

function modelsFromRegistry(): {
  models: Record<string, PipeSchema>;
  collections: Record<string, string>;
} {
  const models: Record<string, PipeSchema> = {};
  const collections: Record<string, string> = {};
  for (const entry of listRegisteredModels()) {
    models[entry.name] = schemaFromDef(entry.def, { timestamps: entry.timestamps === true });
    collections[entry.collection.collectionName] = entry.name;
  }
  return { models, collections };
}

function literalType(value: unknown): PipeType {
  if (value === null) return { kind: 'null' };
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'literal', value };
  }
  if (typeof value === 'bigint') return { kind: 'bigint' };
  if (value instanceof Date) return { kind: 'date' };
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'array', elem: { kind: 'unknown' } };
    return { kind: 'array', elem: unionOf(value.map(literalType)) };
  }
  if (isPlainObject(value)) {
    const fields: PipeSchema = {};
    for (const [key, inner] of Object.entries(value)) {
      fields[key] = required(literalType(inner));
    }
    return { kind: 'object', fields };
  }
  return { kind: 'unknown' };
}

function typeExpr(ctx: WalkCtx, schema: PipeSchema, expr: unknown, stage: number): PipeType {
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) {
      const name = expr.slice(2).split('.')[0] ?? '';
      const bound = ctx.vars[name];
      if (bound === undefined) {
        issue(ctx, stage, `Unknown variable '${expr}'`, expr);
        return { kind: 'unknown' };
      }
      const rest = expr.slice(2 + name.length);
      if (rest.startsWith('.')) {
        const nested = bound.kind === 'object' ? pathField(bound.fields, rest.slice(1)) : undefined;
        if (nested === undefined) {
          issue(ctx, stage, `Unknown path '${expr}'`, expr);
          return { kind: 'unknown' };
        }
        return nested.optional ? unionOf([nested.type, { kind: 'null' }]) : nested.type;
      }
      return bound;
    }
    if (expr.startsWith('$')) {
      const path = expr.slice(1);
      const field = pathField(schema, path);
      if (field === undefined) {
        issue(ctx, stage, `Unknown field path '${expr}'`, expr);
        return { kind: 'unknown' };
      }
      return field.optional ? unionOf([field.type, { kind: 'null' }]) : field.type;
    }
    return { kind: 'literal', value: expr };
  }
  if (!isPlainObject(expr)) return literalType(expr);

  const keys = Object.keys(expr);
  if (keys.length === 1 && keys[0]!.startsWith('$')) {
    const op = keys[0]!;
    const arg = expr[op];
    switch (op) {
      case '$sum':
      case '$avg':
      case '$min':
      case '$max':
        return numericAgg(ctx, schema, arg, stage, op);
      case '$first':
      case '$last':
        return typeExpr(ctx, schema, arg, stage);
      case '$push':
      case '$addToSet':
        return { kind: 'array', elem: typeExpr(ctx, schema, arg, stage) };
      case '$concat': {
        if (!Array.isArray(arg)) {
          issue(ctx, stage, '$concat expects an array of expressions', op);
          return { kind: 'string' };
        }
        for (const part of arg) typeExpr(ctx, schema, part, stage);
        return { kind: 'string' };
      }
      case '$toLower':
      case '$toUpper':
      case '$trim':
      case '$toString':
        typeExpr(ctx, schema, arg, stage);
        return { kind: 'string' };
      case '$toInt':
      case '$toDouble':
      case '$toLong':
      case '$size':
      case '$strLenCP':
      case '$indexOfArray':
        typeExpr(ctx, schema, Array.isArray(arg) ? arg[0] : arg, stage);
        return { kind: 'number' };
      case '$cond':
        return typeCond(ctx, schema, arg, stage);
      case '$ifNull': {
        if (!Array.isArray(arg) || arg.length < 2) {
          issue(ctx, stage, '$ifNull expects [expr, fallback]', op);
          return { kind: 'unknown' };
        }
        const left = typeExpr(ctx, schema, arg[0], stage);
        const right = typeExpr(ctx, schema, arg[1], stage);
        return unionOf([stripNull(left), right]);
      }
      case '$and':
      case '$or':
      case '$not':
      case '$eq':
      case '$ne':
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
      case '$in':
        checkBoolArgs(ctx, schema, arg, stage);
        return { kind: 'boolean' };
      case '$map':
        return typeMap(ctx, schema, arg, stage);
      case '$filter':
        return typeFilter(ctx, schema, arg, stage);
      case '$literal':
        return literalType(arg);
      case '$arrayElemAt': {
        const input = Array.isArray(arg) ? arg[0] : arg;
        const inputType = typeExpr(ctx, schema, input, stage);
        return arrayElem(inputType) ?? { kind: 'unknown' };
      }
      default:
        issue(ctx, stage, `Unsupported expression '${op}'`, op);
        return { kind: 'unknown' };
    }
  }

  const fields: PipeSchema = {};
  for (const [key, inner] of Object.entries(expr)) {
    fields[key] = required(typeExpr(ctx, schema, inner, stage));
  }
  return { kind: 'object', fields };
}

function stripNull(type: PipeType): PipeType {
  if (type.kind === 'union') {
    return unionOf(type.members.filter((member) => member.kind !== 'null'));
  }
  return type;
}

function numericAgg(
  ctx: WalkCtx,
  schema: PipeSchema,
  arg: unknown,
  stage: number,
  op: string,
): PipeType {
  if (typeof arg === 'number') return { kind: 'number' };
  if (Array.isArray(arg)) {
    for (const part of arg) {
      const t = typeExpr(ctx, schema, part, stage);
      if (!isNumericish(t)) {
        issue(ctx, stage, `${op} expects numeric expressions`, op);
      }
    }
    return { kind: 'number' };
  }
  const t = typeExpr(ctx, schema, arg, stage);
  if (!isNumericish(t)) {
    issue(ctx, stage, `${op} expects a numeric expression`, typeof arg === 'string' ? arg : op);
  }
  return { kind: 'number' };
}

function isNumericish(type: PipeType): boolean {
  if (isUnknown(type) || type.kind === 'null' || isNumeric(type)) return true;
  if (type.kind === 'union') return type.members.every(isNumericish);
  return false;
}

function typeCond(ctx: WalkCtx, schema: PipeSchema, arg: unknown, stage: number): PipeType {
  if (Array.isArray(arg) && arg.length === 3) {
    typeExpr(ctx, schema, arg[0], stage);
    return unionOf([typeExpr(ctx, schema, arg[1], stage), typeExpr(ctx, schema, arg[2], stage)]);
  }
  if (isPlainObject(arg) && 'if' in arg && 'then' in arg && 'else' in arg) {
    typeExpr(ctx, schema, arg['if'], stage);
    return unionOf([
      typeExpr(ctx, schema, arg['then'], stage),
      typeExpr(ctx, schema, arg['else'], stage),
    ]);
  }
  issue(ctx, stage, '$cond expects [if, then, else] or { if, then, else }', '$cond');
  return { kind: 'unknown' };
}

function checkBoolArgs(ctx: WalkCtx, schema: PipeSchema, arg: unknown, stage: number): void {
  if (Array.isArray(arg)) {
    for (const part of arg) typeExpr(ctx, schema, part, stage);
    return;
  }
  typeExpr(ctx, schema, arg, stage);
}

function typeMap(ctx: WalkCtx, schema: PipeSchema, arg: unknown, stage: number): PipeType {
  if (!isPlainObject(arg)) {
    issue(ctx, stage, '$map expects { input, as?, in }', '$map');
    return { kind: 'array', elem: { kind: 'unknown' } };
  }
  const inputType = typeExpr(ctx, schema, arg['input'], stage);
  const elem = arrayElem(inputType) ?? { kind: 'unknown' };
  const asName = typeof arg['as'] === 'string' ? arg['as'] : 'this';
  const prev = ctx.vars[asName];
  ctx.vars[asName] = elem;
  const mapped = typeExpr(ctx, schema, arg['in'], stage);
  if (prev === undefined) delete ctx.vars[asName];
  else ctx.vars[asName] = prev;
  return { kind: 'array', elem: mapped };
}

function typeFilter(ctx: WalkCtx, schema: PipeSchema, arg: unknown, stage: number): PipeType {
  if (!isPlainObject(arg)) {
    issue(ctx, stage, '$filter expects { input, as?, cond }', '$filter');
    return { kind: 'array', elem: { kind: 'unknown' } };
  }
  const inputType = typeExpr(ctx, schema, arg['input'], stage);
  const elem = arrayElem(inputType) ?? { kind: 'unknown' };
  const asName = typeof arg['as'] === 'string' ? arg['as'] : 'this';
  const prev = ctx.vars[asName];
  ctx.vars[asName] = elem;
  typeExpr(ctx, schema, arg['cond'], stage);
  if (prev === undefined) delete ctx.vars[asName];
  else ctx.vars[asName] = prev;
  return { kind: 'array', elem };
}

function checkMatch(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): void {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$match expects a filter object', '$match');
    return;
  }
  for (const [key, value] of Object.entries(spec)) {
    if (key === '$and' || key === '$or' || key === '$nor') {
      if (!Array.isArray(value)) {
        issue(ctx, stage, `${key} expects an array of filters`, key);
        continue;
      }
      for (const clause of value) checkMatch(ctx, schema, clause, stage);
      continue;
    }
    if (key.startsWith('$')) continue;
    const field = pathField(schema, key);
    if (field === undefined) {
      issue(ctx, stage, `Unknown field '${key}' in $match`, key);
      continue;
    }
    if (isPlainObject(value)) {
      for (const op of Object.keys(value)) {
        if (!op.startsWith('$')) {
          issue(ctx, stage, `Unknown match operator path '${key}.${op}'`, op);
        }
      }
    }
  }
}

function checkSort(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): void {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$sort expects an object of path → direction', '$sort');
    return;
  }
  for (const key of Object.keys(spec)) {
    if (pathField(schema, key) === undefined) {
      issue(ctx, stage, `Unknown field '${key}' in $sort`, key);
    }
  }
}

function projectSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$project expects an object', '$project');
    return schema;
  }
  const entries = Object.entries(spec);
  const inclusions = entries.filter(([, value]) => value === 1 || value === true);
  const exclusions = entries.filter(([, value]) => value === 0 || value === false);
  const computed = entries.filter(
    ([, value]) => value !== 1 && value !== true && value !== 0 && value !== false,
  );

  if (inclusions.length > 0 && exclusions.some(([key]) => key !== '_id')) {
    issue(ctx, stage, '$project cannot mix inclusion and exclusion (except _id)', '$project');
  }

  if (inclusions.length === 0 && computed.length === 0) {
    const next: PipeSchema = { ...schema };
    for (const [key] of exclusions) delete next[key];
    return next;
  }

  const next: PipeSchema = {};
  const idSpec = spec['_id'];
  if (idSpec !== 0 && idSpec !== false && schema['_id'] !== undefined) {
    next['_id'] = schema['_id'];
  }
  for (const [key, value] of inclusions) {
    if (key === '_id') continue;
    const field = pathField(schema, key);
    if (field === undefined) {
      issue(ctx, stage, `Unknown field '${key}' in $project`, key);
      next[key] = optional({ kind: 'unknown' });
    } else {
      next[key] = field;
    }
  }
  for (const [key, value] of computed) {
    if (typeof value === 'string' && value.startsWith('$')) {
      const field = pathField(schema, value.slice(1));
      if (field === undefined) {
        issue(ctx, stage, `Unknown field path '${value}' in $project`, value);
        next[key] = optional({ kind: 'unknown' });
      } else {
        next[key] = field;
      }
    } else {
      next[key] = required(typeExpr(ctx, schema, value, stage));
    }
  }
  return next;
}

function groupSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$group expects an object', '$group');
    return schema;
  }
  if (!('_id' in spec)) {
    issue(ctx, stage, '$group requires _id', '$group');
  }
  const next: PipeSchema = {};
  const id = spec['_id'];
  if (id === null) next['_id'] = required({ kind: 'null' });
  else next['_id'] = required(typeExpr(ctx, schema, id, stage));

  for (const [key, acc] of Object.entries(spec)) {
    if (key === '_id') continue;
    if (!isPlainObject(acc) || Object.keys(acc).length !== 1) {
      issue(ctx, stage, `$group field '${key}' must be a single accumulator`, key);
      next[key] = required({ kind: 'unknown' });
      continue;
    }
    next[key] = required(typeExpr(ctx, schema, acc, stage));
  }
  return next;
}

function unwindSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  const pathRaw = typeof spec === 'string' ? spec : isPlainObject(spec) ? spec['path'] : undefined;
  if (typeof pathRaw !== 'string') {
    issue(ctx, stage, '$unwind expects a path string or { path }', '$unwind');
    return schema;
  }
  const path = fieldPath(pathRaw);
  const head = path.split('.')[0] ?? path;
  const field = schema[head];
  if (field === undefined) {
    issue(ctx, stage, `Unknown field '${path}' in $unwind`, pathRaw);
    return schema;
  }
  const elem = arrayElem(field.type);
  if (elem === undefined && !isUnknown(field.type)) {
    issue(ctx, stage, `$unwind expects an array field, got '${path}'`, pathRaw);
    return schema;
  }
  const preserve = isPlainObject(spec) && spec['preserveNullAndEmptyArrays'] === true;
  return {
    ...schema,
    [head]: {
      type: elem ?? { kind: 'unknown' },
      optional: preserve ? true : field.optional,
    },
  };
}

function lookupSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$lookup expects an object', '$lookup');
    return schema;
  }
  const from = spec['from'];
  const as = spec['as'];
  if (typeof from !== 'string') {
    issue(ctx, stage, '$lookup.from must be a collection or model name', '$lookup');
    return schema;
  }
  if (typeof as !== 'string') {
    issue(ctx, stage, '$lookup.as must be a field name', '$lookup');
    return schema;
  }
  const foreign = lookupModel(ctx, from);
  if (foreign === undefined) {
    issue(ctx, stage, `Unknown $lookup target '${from}'`, from);
  }
  if (
    typeof spec['localField'] === 'string' &&
    pathField(schema, spec['localField']) === undefined
  ) {
    issue(ctx, stage, `Unknown localField '${spec['localField']}' in $lookup`, spec['localField']);
  }
  if (
    foreign !== undefined &&
    typeof spec['foreignField'] === 'string' &&
    pathField(foreign, spec['foreignField']) === undefined
  ) {
    issue(
      ctx,
      stage,
      `Unknown foreignField '${spec['foreignField']}' in $lookup`,
      spec['foreignField'],
    );
  }
  if (Array.isArray(spec['pipeline'])) {
    const inner = walkPipeline(foreign ?? {}, spec['pipeline'], ctx, stage);
    return {
      ...schema,
      [as]: required({
        kind: 'array',
        elem: { kind: 'object', fields: inner },
      }),
    };
  }
  return {
    ...schema,
    [as]: required({
      kind: 'array',
      elem: { kind: 'object', fields: foreign ?? {} },
    }),
  };
}

function addFieldsSchema(
  ctx: WalkCtx,
  schema: PipeSchema,
  spec: unknown,
  stage: number,
  op: string,
): PipeSchema {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, `${op} expects an object`, op);
    return schema;
  }
  const next: PipeSchema = { ...schema };
  for (const [key, expr] of Object.entries(spec)) {
    next[key] = required(typeExpr(ctx, schema, expr, stage));
  }
  return next;
}

function unsetSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  const keys = typeof spec === 'string' ? [spec] : Array.isArray(spec) ? spec : null;
  if (keys === null) {
    issue(ctx, stage, '$unset expects a path or array of paths', '$unset');
    return schema;
  }
  const next: PipeSchema = { ...schema };
  for (const key of keys) {
    if (typeof key !== 'string') {
      issue(ctx, stage, '$unset paths must be strings', '$unset');
      continue;
    }
    if (schema[key] === undefined) {
      issue(ctx, stage, `Unknown field '${key}' in $unset`, key);
    }
    delete next[key];
  }
  return next;
}

function facetSchema(ctx: WalkCtx, schema: PipeSchema, spec: unknown, stage: number): PipeSchema {
  if (!isPlainObject(spec)) {
    issue(ctx, stage, '$facet expects an object of pipelines', '$facet');
    return schema;
  }
  const fields: PipeSchema = {};
  for (const [key, pipeline] of Object.entries(spec)) {
    if (!Array.isArray(pipeline)) {
      issue(ctx, stage, `$facet.${key} must be a pipeline array`, key);
      fields[key] = required({ kind: 'array', elem: { kind: 'unknown' } });
      continue;
    }
    const inner = walkPipeline(schema, pipeline, ctx, stage);
    fields[key] = required({
      kind: 'array',
      elem: { kind: 'object', fields: inner },
    });
  }
  return fields;
}

function applyStage(
  ctx: WalkCtx,
  schema: PipeSchema,
  stageValue: unknown,
  stage: number,
): PipeSchema {
  if (!isPlainObject(stageValue)) {
    issue(ctx, stage, 'Each stage must be an object', undefined);
    return schema;
  }
  const keys = Object.keys(stageValue);
  if (keys.length !== 1) {
    issue(ctx, stage, 'Each stage must have exactly one operator');
    return schema;
  }
  const op = keys[0]!;
  const spec = stageValue[op];
  switch (op) {
    case '$match':
      checkMatch(ctx, schema, spec, stage);
      return schema;
    case '$sort':
      checkSort(ctx, schema, spec, stage);
      return schema;
    case '$limit':
    case '$skip':
      if (typeof spec !== 'number') issue(ctx, stage, `${op} expects a number`, op);
      return schema;
    case '$count':
      if (typeof spec !== 'string' || spec.length === 0) {
        issue(ctx, stage, '$count expects a field name', '$count');
        return { count: required({ kind: 'number' }) };
      }
      return { [spec]: required({ kind: 'number' }) };
    case '$project':
      return projectSchema(ctx, schema, spec, stage);
    case '$group':
      return groupSchema(ctx, schema, spec, stage);
    case '$unwind':
      return unwindSchema(ctx, schema, spec, stage);
    case '$lookup':
      return lookupSchema(ctx, schema, spec, stage);
    case '$set':
    case '$addFields':
      return addFieldsSchema(ctx, schema, spec, stage, op);
    case '$unset':
      return unsetSchema(ctx, schema, spec, stage);
    case '$replaceRoot':
    case '$replaceWith': {
      const next = typeExpr(
        ctx,
        schema,
        op === '$replaceRoot' && isPlainObject(spec) ? spec['newRoot'] : spec,
        stage,
      );
      if (next.kind !== 'object') {
        issue(ctx, stage, `${op} must produce an object`, op);
        return schema;
      }
      return next.fields;
    }
    case '$facet':
      return facetSchema(ctx, schema, spec, stage);
    case '$sample':
      return schema;
    default:
      issue(ctx, stage, `Unsupported stage '${op}'`, op);
      return schema;
  }
}

function walkPipeline(
  schema: PipeSchema,
  pipeline: readonly unknown[],
  ctx: WalkCtx,
  stageOffset = 0,
): PipeSchema {
  let current = schema;
  for (let i = 0; i < pipeline.length; i++) {
    current = applyStage(ctx, current, pipeline[i], stageOffset + i);
  }
  return current;
}

/**
 * Walk a pipeline against a document schema and return the output shape,
 * or the list of field/stage errors. `$lookup` resolves `from` through
 * `opts.models`, collection names, or the `defineModel` registry.
 */
export function checkPipeline(
  schema: PipeSchema,
  pipeline: readonly unknown[],
  opts?: CheckPipelineOptions,
): CheckPipelineResult {
  const registry = modelsFromRegistry();
  const ctx: WalkCtx = {
    models: { ...registry.models, ...(opts?.models ?? {}) },
    collections: { ...registry.collections, ...(opts?.collections ?? {}) },
    errors: [],
    vars: { ROOT: { kind: 'object', fields: schema }, CURRENT: { kind: 'object', fields: schema } },
  };
  if (!Array.isArray(pipeline)) {
    return { ok: false, errors: [{ stage: 0, message: 'Pipeline must be an array of stages' }] };
  }
  const out = walkPipeline(schema, pipeline, ctx);
  if (ctx.errors.length > 0) return { ok: false, errors: ctx.errors };
  return { ok: true, schema: out };
}

export function checkPipelineOrThrow(
  schema: PipeSchema,
  pipeline: readonly unknown[],
  opts?: CheckPipelineOptions,
): PipeSchema {
  const result = checkPipeline(schema, pipeline, opts);
  if (!result.ok) {
    const detail = result.errors
      .map((error) => `stage ${error.stage}: ${error.message}`)
      .join('; ');
    throw new Error(`strict-mongo: invalid pipeline (${detail})`);
  }
  return result.schema;
}

function rewriteStage(stage: unknown): unknown {
  if (!isPlainObject(stage)) return stage;
  const lookup = stage['$lookup'];
  if (isPlainObject(lookup)) {
    const nextLookup: Record<string, unknown> = { ...lookup };
    if (typeof lookup['from'] === 'string') {
      nextLookup['from'] = resolveLookupFrom(lookup['from']);
    }
    if (Array.isArray(lookup['pipeline'])) {
      nextLookup['pipeline'] = lookup['pipeline'].map(rewriteStage);
    }
    return { ...stage, $lookup: nextLookup };
  }
  const facet = stage['$facet'];
  if (isPlainObject(facet)) {
    const nextFacet: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(facet)) {
      nextFacet[key] = Array.isArray(value) ? value.map(rewriteStage) : value;
    }
    return { ...stage, $facet: nextFacet };
  }
  return stage;
}

/**
 * Copy a pipeline and rewrite `$lookup.from` model names to collection
 * names so the driver sees the same identifiers MongoDB expects.
 */
export function rewriteLookupCollections(
  pipeline: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return pipeline.map((stage) => rewriteStage(stage) as Record<string, unknown>);
}
