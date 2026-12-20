import type {
  ArrayLiteralExpression,
  CallExpression,
  Expression,
  Identifier,
  Node,
  ObjectLiteralExpression,
  PropertyAssignment,
  SourceFile,
} from 'typescript/ast';
import {
  isArrayLiteralExpression,
  isAsExpression,
  isCallExpression,
  isFalseLiteral,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNullLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isSpreadElement,
  isStringLiteral,
  isTrueLiteral,
  isVariableDeclaration,
} from 'typescript/ast/is';
import { SyntaxKind } from 'typescript/ast';
import { SymbolFlags, TypeFlags } from 'typescript/sync';
import { locateNeedle } from './agg-file.ts';
import {
  schemaToTs,
  unionOf,
  type PipeField,
  type PipeSchema,
  type PipeType,
} from './pipeline-schema.ts';
import { checkPipeline, type PipelineIssue } from './pipeline-walk.ts';

type Awaitable<T> = T | Promise<T>;

interface SymbolLike {
  readonly name: string;
  readonly flags: number;
  readonly valueDeclaration?: { resolve(): Awaitable<Node | undefined> } | undefined;
}

interface TypeLike {
  readonly flags: TypeFlags;
  readonly id: number;
  readonly value?: string | number | boolean | bigint;
  isUnionType(): boolean;
  isIntersectionType(): boolean;
  isObjectType(): boolean;
  isStringLiteralType(): boolean;
  isErrorType(): boolean;
  getSymbol(): Awaitable<SymbolLike | undefined>;
  getTypes(): Awaitable<readonly TypeLike[]>;
}

interface CheckerLike {
  getTypeAtLocation(node: Node): Awaitable<TypeLike>;
  getPropertyOfType(type: TypeLike, name: string): Awaitable<SymbolLike | undefined>;
  getTypeOfSymbol(symbol: SymbolLike): Awaitable<TypeLike>;
  getPropertiesOfType(type: TypeLike): Awaitable<readonly SymbolLike[]>;
  typeToString(type: TypeLike): Awaitable<string>;
  isArrayType(type: TypeLike): Awaitable<boolean>;
  getTypeArguments(type: TypeLike): Awaitable<readonly TypeLike[]>;
  getResolvedSymbol(node: Identifier): Awaitable<SymbolLike | undefined>;
  getAliasedSymbol(symbol: SymbolLike): Awaitable<SymbolLike>;
}

interface ProgramLike {
  getSourceFile(file: string): Awaitable<SourceFile | undefined>;
  getSourceFileNames(): Awaitable<readonly string[]>;
  isSourceFileFromExternalLibrary(file: SourceFile): Awaitable<boolean>;
  isSourceFileDefaultLibrary(file: SourceFile): Awaitable<boolean>;
}

export interface InlineDiagnostic {
  file: string;
  start: number;
  length: number;
  line: number;
  column: number;
  message: string;
}

export interface AggregateCallInfo {
  file: string;
  start: number;
  end: number;
  resultType?: string;
  diagnostics: InlineDiagnostic[];
}

export interface CheckInlineResult {
  diagnostics: InlineDiagnostic[];
  calls: AggregateCallInfo[];
}

export interface HoverInfo {
  start: number;
  length: number;
  markdown: string;
}

export interface CompletionInfo {
  label: string;
  kind: 'stage' | 'field' | 'operator';
}

const STAGE_NAMES = [
  '$match',
  '$project',
  '$group',
  '$sort',
  '$limit',
  '$skip',
  '$count',
  '$unwind',
  '$lookup',
  '$set',
  '$addFields',
  '$unset',
  '$facet',
  '$replaceRoot',
  '$replaceWith',
] as const;

const MATCH_OPERATORS = [
  '$eq',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$in',
  '$nin',
  '$and',
  '$or',
  '$nor',
  '$not',
  '$exists',
  '$regex',
] as const;

const ACCUMULATORS = [
  '$sum',
  '$avg',
  '$min',
  '$max',
  '$first',
  '$last',
  '$push',
  '$addToSet',
] as const;

const LOOKUP_KEYS = ['from', 'localField', 'foreignField', 'as', 'let', 'pipeline'] as const;

const LOGICAL_MATCH = ['$and', '$or', '$nor'] as const;

const UNEVAL = Symbol('uneval');

interface ModelInfo {
  name: string;
  schema: PipeSchema;
}

interface ModelCatalog {
  models: Record<string, PipeSchema>;
  collections: Record<string, string>;
}

interface FoundCall {
  call: CallExpression;
  pipelineNode: Expression;
  arrayNode: ArrayLiteralExpression | undefined;
  pipeline: unknown[];
  stages: Node[];
  model: ModelInfo;
}

function isTsLike(fileName: string): boolean {
  return /\.[cm]?tsx?$/.test(fileName) && !fileName.endsWith('.d.ts');
}

function unwrap(expr: Expression): Expression {
  let current = expr;
  while (
    isParenthesizedExpression(current) ||
    isAsExpression(current) ||
    isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

async function isModelType(checker: CheckerLike, type: TypeLike): Promise<boolean> {
  if (type.isErrorType()) return false;
  const doc = await checker.getPropertyOfType(type, '__doc');
  const aggregate = await checker.getPropertyOfType(type, 'aggregate');
  return doc !== undefined && aggregate !== undefined;
}

function stripNullish(members: readonly TypeLike[]): {
  rest: TypeLike[];
  optional: boolean;
  nullable: boolean;
} {
  const rest: TypeLike[] = [];
  let optional = false;
  let nullable = false;
  for (const member of members) {
    if (member.flags & TypeFlags.Undefined) {
      optional = true;
      continue;
    }
    if (member.flags & TypeFlags.Null) {
      nullable = true;
      continue;
    }
    rest.push(member);
  }
  return { rest, optional, nullable };
}

async function typeName(checker: CheckerLike, type: TypeLike): Promise<string | undefined> {
  const symbol = await type.getSymbol();
  return symbol?.name;
}

async function pipeTypeFromTs(
  checker: CheckerLike,
  type: TypeLike,
  seen: Set<number>,
): Promise<PipeType> {
  if (type.isErrorType() || type.flags & TypeFlags.Any || type.flags & TypeFlags.Unknown) {
    return { kind: 'unknown' };
  }
  if (seen.has(type.id)) return { kind: 'unknown' };
  seen.add(type.id);

  if (type.isUnionType()) {
    const { rest, nullable } = stripNullish(await type.getTypes());
    if (rest.length === 0) return nullable ? { kind: 'null' } : { kind: 'unknown' };
    if (rest.every((member) => member.isStringLiteralType())) {
      const values = rest.map((member) => String(member.value));
      const enumType: PipeType = { kind: 'enum', values };
      return nullable ? unionOf([enumType, { kind: 'null' }]) : enumType;
    }
    const converted: PipeType[] = [];
    for (const member of rest) converted.push(await pipeTypeFromTs(checker, member, seen));
    if (nullable) converted.push({ kind: 'null' });
    return unionOf(converted);
  }

  if (type.flags & TypeFlags.String || type.flags & TypeFlags.StringLiteral)
    return { kind: 'string' };
  if (type.flags & TypeFlags.Number || type.flags & TypeFlags.NumberLiteral)
    return { kind: 'number' };
  if (type.flags & TypeFlags.Boolean || type.flags & TypeFlags.BooleanLiteral) {
    return { kind: 'boolean' };
  }
  if (type.flags & TypeFlags.BigInt || type.flags & TypeFlags.BigIntLiteral)
    return { kind: 'bigint' };
  if (type.flags & TypeFlags.Null) return { kind: 'null' };

  if (type.isIntersectionType()) {
    const members = await type.getTypes();
    for (const member of members) {
      const name = await typeName(checker, member);
      if (name === 'ObjectId') return { kind: 'objectId' };
    }
    return schemaType(await schemaFromDocType(checker, type, seen));
  }

  if (await checker.isArrayType(type)) {
    const args = await checker.getTypeArguments(type);
    const elem: PipeType =
      args[0] !== undefined ? await pipeTypeFromTs(checker, args[0], seen) : { kind: 'unknown' };
    return { kind: 'array', elem };
  }

  const name = await typeName(checker, type);
  if (name === 'Date') return { kind: 'date' };
  if (name === 'ObjectId') return { kind: 'objectId' };
  if (name === 'Decimal128') return { kind: 'decimal' };
  if (name === 'Uint8Array' || name === 'Binary' || name === 'Buffer') return { kind: 'binary' };

  const printed = await checker.typeToString(type);
  if (printed === 'JsonValue' || printed.includes('JsonValue')) return { kind: 'json' };
  if (printed === 'BsonValue' || printed.includes('BsonValue')) return { kind: 'bson' };

  if (type.isObjectType() || type.flags & TypeFlags.Object) {
    return schemaType(await schemaFromDocType(checker, type, seen));
  }

  return { kind: 'unknown' };
}

function schemaType(fields: PipeSchema): PipeType {
  return { kind: 'object', fields };
}

async function refNameFromTs(
  checker: CheckerLike,
  type: TypeLike,
  seen: Set<number> = new Set(),
): Promise<string | undefined> {
  if (type.isErrorType() || seen.has(type.id)) return undefined;
  seen.add(type.id);
  if (type.isUnionType()) {
    const { rest } = stripNullish(await type.getTypes());
    if (rest.length !== 1 || rest[0] === undefined) return undefined;
    return refNameFromTs(checker, rest[0], seen);
  }
  if (await checker.isArrayType(type)) {
    const args = await checker.getTypeArguments(type);
    return args[0] === undefined ? undefined : refNameFromTs(checker, args[0], seen);
  }
  const refProp = await checker.getPropertyOfType(type, '__ref');
  if (refProp === undefined) return undefined;
  const refType = await checker.getTypeOfSymbol(refProp);
  if (refType.isStringLiteralType() && typeof refType.value === 'string') return refType.value;
  if (refType.isUnionType()) {
    const literals = (await refType.getTypes()).filter(
      (member) => member.isStringLiteralType() && typeof member.value === 'string',
    );
    if (literals.length === 1 && typeof literals[0]?.value === 'string') return literals[0].value;
  }
  return undefined;
}

async function fieldFromTs(
  checker: CheckerLike,
  type: PipeType,
  optional: boolean,
  sourceType: TypeLike,
): Promise<PipeField> {
  const ref = await refNameFromTs(checker, sourceType);
  return ref === undefined ? { type, optional } : { type, optional, ref };
}

async function schemaFromDocType(
  checker: CheckerLike,
  docType: TypeLike,
  seen: Set<number> = new Set(),
): Promise<PipeSchema> {
  const schema: PipeSchema = {};
  const props = await checker.getPropertiesOfType(docType);
  for (const prop of props) {
    if (prop.name.startsWith('__')) continue;
    const raw = await checker.getTypeOfSymbol(prop);
    let optional = (prop.flags & SymbolFlags.Optional) !== 0;
    let valueType = raw;
    if (raw.isUnionType()) {
      const stripped = stripNullish(await raw.getTypes());
      optional = optional || stripped.optional;
      if (stripped.rest.length !== 1) {
        const members: PipeType[] = [];
        for (const member of stripped.rest) {
          members.push(await pipeTypeFromTs(checker, member, seen));
        }
        if (stripped.nullable) members.push({ kind: 'null' });
        schema[prop.name] = await fieldFromTs(checker, unionOf(members), optional, raw);
        continue;
      }
      if (stripped.rest[0] !== undefined) valueType = stripped.rest[0];
    }
    schema[prop.name] = await fieldFromTs(
      checker,
      await pipeTypeFromTs(checker, valueType, seen),
      optional,
      valueType,
    );
  }
  return schema;
}

async function modelNameOf(
  checker: CheckerLike,
  type: TypeLike,
  fallback: string,
): Promise<string> {
  const nameProp = await checker.getPropertyOfType(type, 'name');
  if (nameProp === undefined) return fallback;
  const nameType = await checker.getTypeOfSymbol(nameProp);
  if (nameType.isStringLiteralType() && typeof nameType.value === 'string') return nameType.value;
  return fallback;
}

async function modelFromExpression(
  checker: CheckerLike,
  expr: Expression,
): Promise<ModelInfo | undefined> {
  const type = await checker.getTypeAtLocation(expr);
  if (!(await isModelType(checker, type))) return undefined;
  const docProp = await checker.getPropertyOfType(type, '__doc');
  if (docProp === undefined) return undefined;
  const docType = await checker.getTypeOfSymbol(docProp);
  const fallback = isIdentifier(expr) ? expr.text : 'Model';
  return {
    name: await modelNameOf(checker, type, fallback),
    schema: await schemaFromDocType(checker, docType),
  };
}

async function resolveIdentifier(
  checker: CheckerLike,
  id: Identifier,
): Promise<Expression | undefined> {
  let symbol = await checker.getResolvedSymbol(id);
  if (symbol === undefined) return undefined;
  if (symbol.flags & SymbolFlags.Alias) symbol = await checker.getAliasedSymbol(symbol);
  const handle = symbol.valueDeclaration;
  if (handle === undefined) return undefined;
  const decl = await handle.resolve();
  if (decl === undefined || !isVariableDeclaration(decl) || decl.initializer === undefined) {
    return undefined;
  }
  return decl.initializer;
}

async function evalExpr(checker: CheckerLike, expr: Expression, seen: Set<Node>): Promise<unknown> {
  const node = unwrap(expr);
  if (seen.has(node)) return UNEVAL;
  seen.add(node);

  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (isNumericLiteral(node)) return Number(node.text);
  if (isTrueLiteral(node)) return true;
  if (isFalseLiteral(node)) return false;
  if (isNullLiteral(node)) return null;
  if (node.kind === SyntaxKind.NullKeyword) return null;

  if (isPrefixUnaryExpression(node) && node.operator === SyntaxKind.MinusToken) {
    const inner = await evalExpr(checker, node.operand, seen);
    return typeof inner === 'number' ? -inner : UNEVAL;
  }

  if (isArrayLiteralExpression(node)) {
    const values: unknown[] = [];
    for (const element of node.elements) {
      if (isSpreadElement(element)) return UNEVAL;
      const value = await evalExpr(checker, element, seen);
      if (value === UNEVAL) return UNEVAL;
      values.push(value);
    }
    return values;
  }

  if (isObjectLiteralExpression(node)) {
    const value: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (isSpreadAssignment(prop)) return UNEVAL;
      if (isShorthandPropertyAssignment(prop)) {
        if (!isIdentifier(prop.name)) return UNEVAL;
        const resolved = await evalExpr(checker, prop.name, seen);
        if (resolved === UNEVAL) return UNEVAL;
        value[prop.name.text] = resolved;
        continue;
      }
      if (!isPropertyAssignment(prop)) return UNEVAL;
      const key = propertyName(prop.name);
      if (key === undefined) return UNEVAL;
      const inner = await evalExpr(checker, prop.initializer, seen);
      if (inner === UNEVAL) return UNEVAL;
      value[key] = inner;
    }
    return value;
  }

  if (isIdentifier(node)) {
    const init = await resolveIdentifier(checker, node);
    if (init === undefined) return UNEVAL;
    return evalExpr(checker, init, seen);
  }

  if (isPropertyAccessExpression(node) && isIdentifier(node.name)) {
    const target = await evalExpr(checker, node.expression, seen);
    if (target === UNEVAL || target === null || typeof target !== 'object') return UNEVAL;
    return (target as Record<string, unknown>)[node.name.text];
  }

  return UNEVAL;
}

function propertyName(name: Node): string | undefined {
  if (isIdentifier(name) || isStringLiteral(name) || isNumericLiteral(name)) return name.text;
  return undefined;
}

function stringLiteralText(node: Node): string | undefined {
  const value = unwrap(node as Expression);
  if (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value)) return value.text;
  return undefined;
}

function collectionNameFromCollectionExpr(expr: Expression): string | undefined {
  const node = unwrap(expr);
  if (isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (!isPropertyAssignment(prop) || propertyName(prop.name) !== 'collectionName') continue;
      return stringLiteralText(prop.initializer);
    }
    return undefined;
  }
  if (!isCallExpression(node)) return undefined;
  for (const arg of node.arguments) {
    const text = stringLiteralText(arg);
    if (text !== undefined) return text;
  }
  return undefined;
}

function collectionNameFromDefineModel(expr: Expression): string | undefined {
  const node = unwrap(expr);
  if (!isCallExpression(node) || node.arguments.length < 3) return undefined;
  const opts = node.arguments[2];
  if (opts === undefined) return undefined;
  const options = unwrap(opts);
  if (!isObjectLiteralExpression(options)) return undefined;
  for (const prop of options.properties) {
    if (!isPropertyAssignment(prop) || propertyName(prop.name) !== 'collection') continue;
    return collectionNameFromCollectionExpr(prop.initializer);
  }
  return undefined;
}

function lookupSchemaOf(from: string, catalog: ModelCatalog): PipeSchema | undefined {
  const direct = catalog.models[from];
  if (direct !== undefined) return direct;
  const mapped = catalog.collections[from];
  return mapped === undefined ? undefined : catalog.models[mapped];
}

function lookupModelName(from: string, catalog: ModelCatalog): string | undefined {
  if (catalog.models[from] !== undefined) return from;
  return catalog.collections[from];
}

function lookupFromLabels(catalog: ModelCatalog): CompletionInfo[] {
  return labels(
    [...new Set([...Object.keys(catalog.models), ...Object.keys(catalog.collections)])],
    'field',
  );
}

async function pipelineFromArg(
  checker: CheckerLike,
  arg: Expression,
): Promise<
  | {
      pipeline: unknown[];
      stages: Node[];
      node: Expression;
      arrayNode: ArrayLiteralExpression | undefined;
    }
  | undefined
> {
  const value = await evalExpr(checker, arg, new Set());
  if (!Array.isArray(value)) return undefined;
  const resolved = await resolvedArrayNode(checker, arg);
  const stages = resolved?.elements ? [...resolved.elements] : [];
  return { pipeline: value, stages, node: arg, arrayNode: resolved };
}

async function resolvedArrayNode(
  checker: CheckerLike,
  expr: Expression,
): Promise<ArrayLiteralExpression | undefined> {
  const node = unwrap(expr);
  if (isArrayLiteralExpression(node)) return node;
  if (isIdentifier(node)) {
    const init = await resolveIdentifier(checker, node);
    if (init === undefined) return undefined;
    return resolvedArrayNode(checker, init);
  }
  return undefined;
}

function diagnosticAt(
  source: SourceFile,
  start: number,
  length: number,
  message: string,
): InlineDiagnostic {
  const loc = source.getLineAndCharacterOfPosition(start);
  return {
    file: source.fileName,
    start,
    length: Math.max(1, length),
    line: loc.line + 1,
    column: loc.character + 1,
    message,
  };
}

function locateIssue(source: SourceFile, call: FoundCall, issue: PipelineIssue): InlineDiagnostic {
  const stageNode = call.stages[issue.stage];
  const spanNode = stageNode ?? call.pipelineNode;
  const spanStart = spanNode.getStart(source);
  const spanText = source.text.slice(spanStart, spanNode.getEnd());
  const local = locateNeedle(spanText, issue.needle);
  return diagnosticAt(source, spanStart + local.start, local.length, issue.message);
}

async function collectModels(checker: CheckerLike, program: ProgramLike): Promise<ModelCatalog> {
  const models: Record<string, PipeSchema> = {};
  const collections: Record<string, string> = {};
  for (const fileName of await program.getSourceFileNames()) {
    if (!isTsLike(fileName)) continue;
    const source = await program.getSourceFile(fileName);
    if (source === undefined) continue;
    if (await program.isSourceFileDefaultLibrary(source)) continue;
    if (await program.isSourceFileFromExternalLibrary(source)) continue;
    const visit = async (node: Node): Promise<void> => {
      if (
        isVariableDeclaration(node) &&
        isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        const info = await modelFromExpression(checker, node.name);
        if (info !== undefined) {
          models[info.name] = info.schema;
          const collectionName = collectionNameFromDefineModel(node.initializer);
          if (collectionName !== undefined) collections[collectionName] = info.name;
        }
      }
      const children: Node[] = [];
      node.forEachChild((child) => {
        children.push(child);
        return undefined;
      });
      for (const child of children) await visit(child);
    };
    await visit(source);
  }
  return { models, collections };
}

async function findCalls(
  checker: CheckerLike,
  source: SourceFile,
  unevaluated = false,
): Promise<FoundCall[]> {
  const found: FoundCall[] = [];
  const visit = async (node: Node): Promise<void> => {
    if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
      const access = node.expression;
      if (isIdentifier(access.name) && access.name.text === 'aggregate') {
        const model = await modelFromExpression(checker, access.expression);
        const arg = node.arguments[0];
        if (model !== undefined && arg !== undefined) {
          const parsed = await pipelineFromArg(checker, arg);
          if (parsed !== undefined) {
            found.push({
              call: node,
              pipelineNode: parsed.node,
              arrayNode: parsed.arrayNode,
              pipeline: parsed.pipeline,
              stages: parsed.stages,
              model,
            });
          } else if (unevaluated) {
            const arrayNode = await resolvedArrayNode(checker, arg);
            if (arrayNode !== undefined) {
              found.push({
                call: node,
                pipelineNode: arg,
                arrayNode,
                pipeline: [],
                stages: [...arrayNode.elements],
                model,
              });
            }
          }
        }
      }
    }
    const children: Node[] = [];
    node.forEachChild((child) => {
      children.push(child);
      return undefined;
    });
    for (const child of children) await visit(child);
  };
  await visit(source);
  return found;
}

async function projectFiles(
  program: ProgramLike,
  files: readonly string[] | undefined,
): Promise<SourceFile[]> {
  const sources: SourceFile[] = [];
  for (const fileName of await program.getSourceFileNames()) {
    if (!isTsLike(fileName)) continue;
    if (files !== undefined && !files.some((file) => pathMatches(fileName, file))) {
      continue;
    }
    const source = await program.getSourceFile(fileName);
    if (source === undefined) continue;
    if (await program.isSourceFileDefaultLibrary(source)) continue;
    if (await program.isSourceFileFromExternalLibrary(source)) continue;
    sources.push(source);
  }
  return sources;
}

function asProgram(program: object): ProgramLike {
  return program as ProgramLike;
}

function asChecker(checker: object): CheckerLike {
  return checker as CheckerLike;
}

/** Compare editor paths with program paths across slash and Windows drive-letter differences. */
export function fileKey(fileName: string): string {
  const normalized = fileName.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathMatches(programFile: string, wanted: string): boolean {
  const left = fileKey(programFile);
  const right = fileKey(wanted);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

export async function sourceFileFor(
  program: object,
  fileName: string,
): Promise<SourceFile | undefined> {
  const typed = asProgram(program);
  const direct = await typed.getSourceFile(fileName);
  if (direct !== undefined) return direct;
  for (const candidate of await typed.getSourceFileNames()) {
    if (!pathMatches(candidate, fileName)) continue;
    const source = await typed.getSourceFile(candidate);
    if (source !== undefined) return source;
  }
  return undefined;
}

export async function checkInlineAggregates(
  program: object,
  checker: object,
  files?: readonly string[],
): Promise<CheckInlineResult> {
  const typedProgram = asProgram(program);
  const typedChecker = asChecker(checker);
  const catalog = await collectModels(typedChecker, typedProgram);
  const diagnostics: InlineDiagnostic[] = [];
  const calls: AggregateCallInfo[] = [];
  for (const source of await projectFiles(typedProgram, files)) {
    for (const found of await findCalls(typedChecker, source)) {
      const checked = checkPipeline(found.model.schema, found.pipeline, {
        models: catalog.models,
        collections: catalog.collections,
      });
      const callDiagnostics = checked.ok
        ? []
        : checked.errors.map((issue) => locateIssue(source, found, issue));
      diagnostics.push(...callDiagnostics);
      calls.push({
        file: source.fileName,
        start: found.call.getStart(source),
        end: found.call.getEnd(),
        diagnostics: callDiagnostics,
        ...(checked.ok ? { resultType: `${schemaToTs(checked.schema)}[]` } : {}),
      });
    }
  }
  return { diagnostics, calls };
}

function nodeContains(node: Node, position: number): boolean {
  return position >= node.getStart() && position <= node.getEnd();
}

export async function hoverInlineAggregate(
  program: object,
  checker: object,
  fileName: string,
  position: number,
): Promise<HoverInfo | undefined> {
  const source = await sourceFileFor(program, fileName);
  if (source === undefined) return undefined;
  const result = await checkInlineAggregates(program, checker, [fileName]);
  for (const call of result.calls) {
    if (position < call.start || position > call.end) continue;
    if (call.resultType === undefined) {
      const message = call.diagnostics[0]?.message ?? 'Invalid aggregate pipeline';
      return { start: call.start, length: call.end - call.start, markdown: message };
    }
    return {
      start: call.start,
      length: call.end - call.start,
      markdown: ['```ts', call.resultType, '```'].join('\n'),
    };
  }
  void source;
  return undefined;
}

function enclosingObject(node: Node | undefined): ObjectLiteralExpression | undefined {
  let current = node;
  while (current !== undefined) {
    if (isObjectLiteralExpression(current)) return current;
    current = current.parent;
  }
  return undefined;
}

function labels(items: readonly string[], kind: CompletionInfo['kind']): CompletionInfo[] {
  return items.map((label) => ({ label, kind }));
}

function fieldLabels(schema: PipeSchema): CompletionInfo[] {
  return Object.keys(schema).map((label) => ({ label, kind: 'field' as const }));
}

interface PathStep {
  readonly key?: string;
  readonly array: boolean;
}

function pathFrom(stage: Node, target: Node): PathStep[] {
  const steps: PathStep[] = [];
  let current: Node | undefined = target;
  while (current !== undefined && current !== stage) {
    const parent: Node | undefined = current.parent;
    if (parent === undefined || parent === current) break;
    if (isPropertyAssignment(parent)) {
      const init = parent.initializer;
      if (init === current || unwrap(init) === current) {
        const key = propertyName(parent.name);
        steps.unshift(key === undefined ? { array: false } : { key, array: false });
      }
    } else if (isArrayLiteralExpression(parent)) {
      steps.unshift({ array: true });
    }
    current = parent;
  }
  return current === stage ? steps : [];
}

function propertyAt(
  object: ObjectLiteralExpression,
  position: number,
): PropertyAssignment | undefined {
  for (const prop of object.properties) {
    if (!isPropertyAssignment(prop)) continue;
    if (position >= prop.getStart() && position <= prop.getEnd()) return prop;
  }
  return undefined;
}

function stringProperty(object: ObjectLiteralExpression, key: string): string | undefined {
  for (const prop of object.properties) {
    if (!isPropertyAssignment(prop) || propertyName(prop.name) !== key) continue;
    const init = unwrap(prop.initializer);
    if (isStringLiteral(init) || isNoSubstitutionTemplateLiteral(init)) return init.text;
  }
  return undefined;
}

function lookupBody(stageNode: Node | undefined): ObjectLiteralExpression | undefined {
  if (stageNode === undefined || !isObjectLiteralExpression(stageNode)) return undefined;
  for (const prop of stageNode.properties) {
    if (!isPropertyAssignment(prop) || propertyName(prop.name) !== '$lookup') continue;
    const init = unwrap(prop.initializer);
    if (isObjectLiteralExpression(init)) return init;
  }
  return undefined;
}

function lookupForeignSchema(
  stageNode: Node | undefined,
  catalog: ModelCatalog,
): PipeSchema | undefined {
  const body = lookupBody(stageNode);
  if (body === undefined) return undefined;
  const from = stringProperty(body, 'from');
  return from === undefined ? undefined : lookupSchemaOf(from, catalog);
}

async function prefixSchemaFor(
  checker: CheckerLike,
  found: FoundCall,
  stageIndex: number,
  catalog: ModelCatalog,
): Promise<PipeSchema> {
  if (stageIndex <= 0) return found.model.schema;
  let pipeline = found.pipeline.slice(0, stageIndex);
  if (pipeline.length < stageIndex) {
    pipeline = [];
    for (let index = 0; index < stageIndex; index++) {
      const stageNode = found.stages[index];
      if (stageNode === undefined) break;
      const value = await evalExpr(checker, stageNode as Expression, new Set());
      if (value === UNEVAL) break;
      pipeline.push(value);
    }
  }
  const walked = checkPipeline(found.model.schema, pipeline, {
    models: catalog.models,
    collections: catalog.collections,
  });
  return walked.ok ? walked.schema : found.model.schema;
}

function completeMatch(
  rest: readonly PathStep[],
  valuePos: boolean,
  typingDollar: boolean,
  schema: PipeSchema,
): CompletionInfo[] {
  if (rest.length === 0) {
    if (valuePos) return [];
    return [...fieldLabels(schema), ...labels(LOGICAL_MATCH, 'operator')];
  }
  const last = rest[rest.length - 1];
  if (last === undefined) return [];
  if (last.array) {
    if (valuePos) return [];
    return [...fieldLabels(schema), ...labels(LOGICAL_MATCH, 'operator')];
  }
  const key = last.key;
  if (key === undefined) return [];
  if (key === '$and' || key === '$or' || key === '$nor') {
    if (valuePos) return [];
    return [...fieldLabels(schema), ...labels(LOGICAL_MATCH, 'operator')];
  }
  if (key === '$not' || !key.startsWith('$')) {
    if (!valuePos || typingDollar) return labels(MATCH_OPERATORS, 'operator');
    return [];
  }
  return [];
}

function completeGroup(
  rest: readonly PathStep[],
  valuePos: boolean,
  typingDollar: boolean,
): CompletionInfo[] {
  if (rest.length === 0) {
    if (valuePos) return [];
    return [{ label: '_id', kind: 'field' }];
  }
  if (rest.length === 1 && rest[0]?.key !== '_id' && (!valuePos || typingDollar)) {
    return labels(ACCUMULATORS, 'operator');
  }
  return [];
}

function completeLookup(
  rest: readonly PathStep[],
  valuePos: boolean,
  propKey: string | undefined,
  typingDollar: boolean,
  quotedBody: string | undefined,
  prefixSchema: PipeSchema,
  catalog: ModelCatalog,
  stageNode: Node | undefined,
): CompletionInfo[] {
  const pipelineAt = rest.findIndex((step) => step.key === 'pipeline');
  if (pipelineAt >= 0) {
    const after = rest.slice(pipelineAt + 1);
    const nestedPath = after[0]?.array === true ? after.slice(1) : after;
    const foreign = lookupForeignSchema(stageNode, catalog) ?? prefixSchema;
    return completeFromPath({
      path: nestedPath,
      valuePos,
      propKey,
      typingDollar,
      quotedBody,
      prefixSchema: foreign,
      catalog,
      stageNode,
    });
  }
  if (rest.length === 0 && !valuePos) return labels(LOOKUP_KEYS, 'field');
  if (!valuePos) return [];
  if (propKey === 'from') return lookupFromLabels(catalog);
  if (propKey === 'localField') return localFieldLabels(prefixSchema, stageNode, catalog);
  if (propKey === 'foreignField') {
    const foreign = lookupForeignSchema(stageNode, catalog);
    return foreign === undefined ? [] : fieldLabels(foreign);
  }
  return [];
}

function localFieldLabels(
  prefixSchema: PipeSchema,
  stageNode: Node | undefined,
  catalog: ModelCatalog,
): CompletionInfo[] {
  const body = lookupBody(stageNode);
  const from = body === undefined ? undefined : stringProperty(body, 'from');
  const modelName = from === undefined ? undefined : lookupModelName(from, catalog);
  if (modelName === undefined) return fieldLabels(prefixSchema);
  const refs = Object.entries(prefixSchema)
    .filter(([, field]) => field.ref === modelName)
    .map(([label]) => label);
  return refs.length > 0 ? labels(refs, 'field') : fieldLabels(prefixSchema);
}

function completeQuoted(args: {
  op: string | undefined;
  rest: readonly PathStep[];
  valuePos: boolean;
  propKey: string | undefined;
  quotedBody: string;
  prefixSchema: PipeSchema;
  catalog: ModelCatalog;
  stageNode: Node | undefined;
}): CompletionInfo[] {
  const { op, rest, valuePos, propKey, quotedBody, prefixSchema, catalog, stageNode } = args;
  const pathFields = quotedBody.startsWith('$')
    ? Object.keys(prefixSchema).map((label) => ({ label: `$${label}`, kind: 'field' as const }))
    : fieldLabels(prefixSchema);
  if (op === '$lookup' && rest.length === 0 && valuePos) {
    if (propKey === 'from') return lookupFromLabels(catalog);
    if (propKey === 'localField') return localFieldLabels(prefixSchema, stageNode, catalog);
    if (propKey === 'foreignField') {
      const foreign = lookupForeignSchema(stageNode, catalog);
      return foreign === undefined ? [] : fieldLabels(foreign);
    }
  }
  if (op === '$unwind' && rest.length === 0 && valuePos) return pathFields;
  if (quotedBody.startsWith('$')) return pathFields;
  return [];
}

function completeFromPath(args: {
  path: readonly PathStep[];
  valuePos: boolean;
  propKey: string | undefined;
  typingDollar: boolean;
  quotedBody: string | undefined;
  prefixSchema: PipeSchema;
  catalog: ModelCatalog;
  stageNode: Node | undefined;
}): CompletionInfo[] {
  const { path, valuePos, propKey, typingDollar, quotedBody, prefixSchema, catalog, stageNode } =
    args;
  if (quotedBody !== undefined) {
    return completeQuoted({
      op: path[0]?.key,
      rest: path.slice(1),
      valuePos,
      propKey,
      quotedBody,
      prefixSchema,
      catalog,
      stageNode,
    });
  }
  if (path.length === 0) {
    if (!valuePos || typingDollar) return labels(STAGE_NAMES, 'stage');
    return [];
  }
  const op = path[0]?.key;
  const rest = path.slice(1);
  switch (op) {
    case '$match':
      return completeMatch(rest, valuePos, typingDollar, prefixSchema);
    case '$group':
      return completeGroup(rest, valuePos, typingDollar);
    case '$lookup':
      return completeLookup(
        rest,
        valuePos,
        propKey,
        typingDollar,
        quotedBody,
        prefixSchema,
        catalog,
        stageNode,
      );
    case '$project':
    case '$set':
    case '$addFields':
    case '$sort':
    case '$unset':
      if (rest.length === 0 && !valuePos) return fieldLabels(prefixSchema);
      return [];
    case '$unwind':
    case '$limit':
    case '$skip':
    case '$count':
    case '$facet':
    case '$replaceRoot':
    case '$replaceWith':
      return [];
    case undefined:
      return [];
    default:
      return [];
  }
}

export async function completeInlineAggregate(
  program: object,
  checker: object,
  fileName: string,
  position: number,
): Promise<CompletionInfo[]> {
  const typedProgram = asProgram(program);
  const typedChecker = asChecker(checker);
  const source = await sourceFileFor(program, fileName);
  if (source === undefined) return [];
  const catalog = await collectModels(typedChecker, typedProgram);
  for (const found of await findCalls(typedChecker, source, true)) {
    const inPipeline =
      nodeContains(found.pipelineNode, position) ||
      (found.arrayNode !== undefined && nodeContains(found.arrayNode, position)) ||
      nodeContains(found.call, position);
    if (!inPipeline) continue;
    const stageIndex = found.stages.findIndex((stage) => nodeContains(stage, position));
    const prefixSchema = await prefixSchemaFor(typedChecker, found, stageIndex, catalog);
    const before = source.text.slice(Math.max(0, position - 48), position);
    const lineStart = source.text.lastIndexOf('\n', position - 1) + 1;
    const lineBefore = source.text.slice(lineStart, position);
    const typingDollar = /\$[A-Za-z]*$/.test(before);
    const quotedBody = openQuoteBody(lineBefore);
    const stageNode = stageIndex >= 0 ? found.stages[stageIndex] : undefined;
    if (stageNode === undefined || !isObjectLiteralExpression(stageNode)) {
      if (typingDollar) return labels(STAGE_NAMES, 'stage');
      return [];
    }
    const object = enclosingObject(tokenAt(source, position)) ?? stageNode;
    const path = pathFrom(stageNode, object);
    const prop = propertyAt(object, position);
    const valuePos = prop !== undefined && position > prop.name.getEnd();
    const propKey = prop === undefined ? undefined : propertyName(prop.name);
    return completeFromPath({
      path,
      valuePos,
      propKey,
      typingDollar,
      quotedBody,
      prefixSchema,
      catalog,
      stageNode,
    });
  }
  return [];
}

function openQuoteBody(lineBefore: string): string | undefined {
  let quote: string | undefined;
  let body = '';
  for (let index = 0; index < lineBefore.length; index++) {
    const ch = lineBefore[index];
    if (quote === undefined) {
      if (ch === "'" || ch === '"') {
        quote = ch;
        body = '';
      }
      continue;
    }
    if (ch === '\\') {
      body += ch;
      const next = lineBefore[index + 1];
      if (next !== undefined) {
        body += next;
        index += 1;
      }
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      body = '';
      continue;
    }
    body += ch;
  }
  return quote === undefined ? undefined : body;
}

function tokenAt(source: SourceFile, position: number): Node | undefined {
  let found: Node | undefined;
  const visit = (node: Node): void => {
    if (position < node.pos || position > node.end) return;
    found = node;
    node.forEachChild((child) => {
      visit(child);
      return undefined;
    });
  };
  visit(source);
  return found;
}
