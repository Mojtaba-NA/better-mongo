import type { ClientSession, HydratedDocument, Model, QueryFilter, UpdateQuery } from 'mongoose';
import { toFindCursor, type CursorLike } from './collection.ts';
import { populateDocs } from './populate.ts';
import type { AggregatePipeline, AggregateResult } from './pipeline-types.ts';
import type {
  DistinctValues,
  FilterKeysGuard,
  FindCursor,
  PopulateInput,
  Projection,
  ProjectionPaths,
  ReadResult,
  SelectInput,
  SortInput,
  TypedPopulate,
} from './projected.ts';

/**
 * A typed facade over an existing Mongoose model. This is the zero-migration
 * ramp: wrap a model you already have and get typed create/read/update
 * helpers without rewriting its schema.
 *
 * Reads use the same projection/populate engine as `defineModel`: brand
 * ref fields in your interface with `Ref<Name, TargetDoc>` and populate
 * paths, dotted selects, and cross-validation all derive from the
 * interface alone. Unbranded ObjectId fields are not populatable — the
 * engine cannot know their target — but the `model` populate option
 * remains available at runtime through `.model`.
 *
 * Note the ceiling. The document type stays hand-written separately from the
 * schema, so the two can drift in ways the compiler cannot see. Use
 * `defineModel` for new schemas where one definition should own both.
 */
function unwrapPopulateModel(model: unknown): unknown {
  if (model !== null && typeof model === 'object' && 'model' in model) {
    return (model as { model: unknown }).model;
  }
  return model;
}

/**
 * Pass Mongoose-native populate items through to the query, recursively
 * unwrapping a TypedModel-valued `model` entry (from untyped callers) into
 * the real Mongoose model. Everything else — paths, selects, nested
 * populate, match/limit/transform — is Mongoose's own option surface.
 */
function sanitizePopulate(spec: unknown): unknown {
  if (Array.isArray(spec)) return spec.map((item) => sanitizePopulate(item));
  if (spec !== null && typeof spec === 'object') {
    const out: Record<string, unknown> = { ...(spec as Record<string, unknown>) };
    if ('model' in out) out.model = unwrapPopulateModel(out.model);
    if (out.populate !== undefined) out.populate = sanitizePopulate(out.populate);
    return out;
  }
  return spec;
}

/**
 * Partition a populate spec into Mongoose-handled items and reverse
 * (`foreignField`) items. Mongoose only resolves `foreignField` through
 * schema virtuals, so the facade post-processes reverse items with the
 * core populate engine instead (top level only; nested reverse items
 * inside a forward item's `populate` are left to Mongoose).
 */
function splitReversePopulate(spec: unknown): {
  forward: unknown;
  reverse: Record<string, unknown>[];
} {
  const items = Array.isArray(spec) ? spec : [spec];
  const forward: unknown[] = [];
  const reverse: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item !== null && typeof item === 'object' && 'foreignField' in item) {
      reverse.push(item as Record<string, unknown>);
    } else {
      forward.push(item);
    }
  }
  if (reverse.length === 0) return { forward: spec, reverse };
  return {
    forward: forward.length === 1 && !Array.isArray(spec) ? forward[0] : forward,
    reverse,
  };
}

export interface TypedModel<TDoc extends { _id: unknown }> {
  readonly __doc: TDoc;
  readonly name: string;
  readonly model: Model<TDoc>;
  create(
    input: Omit<TDoc, '_id'> & { _id?: TDoc['_id'] },
    opts?: { session?: ClientSession },
  ): Promise<TDoc>;
  insertMany(
    inputs: (Omit<TDoc, '_id'> & { _id?: TDoc['_id'] })[],
    opts?: { session?: ClientSession },
  ): Promise<TDoc[]>;
  find<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      sort?: SortInput<TDoc>;
      skip?: number;
      limit?: number;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P>[]>;
  findOne<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      sort?: SortInput<TDoc>;
      skip?: number;
      limit?: number;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P> | null>;
  findCursor<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      sort?: SortInput<TDoc>;
      skip?: number;
      limit?: number;
      session?: ClientSession;
    },
  ): FindCursor<ReadResult<TDoc, F, P>>;
  updateOne<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    update: UpdateQuery<TDoc>,
    opts?: { upsert?: boolean; session?: ClientSession },
  ): Promise<Awaited<ReturnType<Model<TDoc>['updateOne']>>>;
  updateMany<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    update: UpdateQuery<TDoc>,
    opts?: { upsert?: boolean; session?: ClientSession },
  ): Promise<Awaited<ReturnType<Model<TDoc>['updateMany']>>>;
  findOneAndUpdate<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    update: UpdateQuery<TDoc>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      returnDocument?: 'before' | 'after';
      /** @deprecated Mongoose spelling, translated to `returnDocument`. */
      new?: boolean;
      upsert?: boolean;
      sort?: SortInput<TDoc>;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P> | null>;
  findOneAndDelete<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P> | null>;
  /** Insert `create` when no document matches `filter`, otherwise apply `update`. */
  upsert<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    args: {
      create: Omit<TDoc, '_id'> & { _id?: TDoc['_id'] };
      update: UpdateQuery<TDoc>;
    },
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P>>;
  /** Like `findOne`, but throws when no document matches. */
  firstOrThrow<
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
    const F extends Projection<TDoc> | undefined = undefined,
    const P extends TypedPopulate<TDoc> | undefined = undefined,
  >(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: {
      select?: SelectInput<TDoc, F>;
      populate?: PopulateInput<TDoc, F, P>;
      sort?: SortInput<TDoc>;
      skip?: number;
      session?: ClientSession;
    },
  ): Promise<ReadResult<TDoc, F, P>>;
  countDocuments<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: { session?: ClientSession },
  ): Promise<number>;
  estimatedDocumentCount(opts?: { session?: ClientSession }): Promise<number>;
  exists<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: { session?: ClientSession },
  ): Promise<boolean>;
  distinct<
    const P extends ProjectionPaths<TDoc>,
    const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>,
  >(
    path: P,
    filter?: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: { session?: ClientSession },
  ): Promise<DistinctValues<TDoc, P>[]>;
  /**
   * Run an aggregation pipeline. With no type argument, the result row
   * type is inferred from the stages. Pass `R` to assert the row type
   * and skip stage checking. Results are raw (Mongoose does not
   * hydrate aggregate output).
   */
  aggregate<
    R = never,
    const P extends readonly Record<string, unknown>[] = readonly Record<string, unknown>[],
  >(
    pipeline: AggregatePipeline<TDoc, R, P>,
    opts?: { session?: ClientSession },
  ): Promise<AggregateResult<TDoc, R, P>[]>;
  deleteOne<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: { session?: ClientSession },
  ): Promise<Awaited<ReturnType<Model<TDoc>['deleteOne']>>>;
  deleteMany<const Filt extends QueryFilter<TDoc> = QueryFilter<TDoc>>(
    filter: Filt & FilterKeysGuard<TDoc, Filt>,
    opts?: { session?: ClientSession },
  ): Promise<Awaited<ReturnType<Model<TDoc>['deleteMany']>>>;
}

export function typedModel<TDoc extends { _id: unknown }>(m: Model<TDoc>): TypedModel<TDoc> {
  type ReadOpts = {
    select?: Projection<TDoc>;
    populate?: TypedPopulate<TDoc>;
    sort?: SortInput<TDoc>;
    skip?: number;
    limit?: number;
    session?: ClientSession;
  };
  const applyReadOpts = <
    Q extends {
      sort(s: never): Q;
      skip(n: number): Q;
      limit(n: number): Q;
      session(s: ClientSession): Q;
    },
  >(
    q: Q,
    fopts?: ReadOpts,
  ): Q => {
    let out = q;
    if (fopts?.sort !== undefined) out = out.sort(fopts.sort as never);
    if (fopts?.skip !== undefined) out = out.skip(fopts.skip);
    if (fopts?.limit !== undefined) out = out.limit(fopts.limit);
    if (fopts?.session !== undefined) out = out.session(fopts.session);
    return out;
  };

  // Mongoose 9 deprecated `new` for findOneAndUpdate in favor of
  // `returnDocument`; translate so either spelling works warning-free.
  const translateReturnOpts = <O extends { new?: boolean; returnDocument?: 'before' | 'after' }>(
    opts?: O,
  ): Record<string, unknown> => {
    const { new: newOpt, ...rest } = opts ?? ({} as O);
    return newOpt === undefined ? rest : { ...rest, returnDocument: newOpt ? 'after' : 'before' };
  };
  const toPlain = (doc: HydratedDocument<TDoc>): TDoc => doc.toObject() as unknown as TDoc;

  /**
   * Map reverse-populate items to core-resolvable ones: a Mongoose model
   * (by name, class, or TypedModel) becomes a shim over its native
   * driver collection, which the core populate engine can query.
   */
  const toCoreReverseItems = (reverse: Record<string, unknown>[]): Record<string, unknown>[] =>
    reverse.map((item) => {
      const modelOpt = unwrapPopulateModel(item.model);
      // A core DefinedModel passes straight through.
      if (
        modelOpt !== null &&
        typeof modelOpt === 'object' &&
        'collection' in modelOpt &&
        typeof (modelOpt as { collection: { find?: unknown } }).collection.find === 'function'
      ) {
        return item;
      }
      let targetModel: Model<any> | undefined;
      try {
        if (typeof modelOpt === 'string') {
          targetModel = m.db.model(modelOpt) as Model<any>;
        } else if (typeof modelOpt === 'function' && 'modelName' in modelOpt) {
          targetModel = modelOpt as Model<any>;
        }
      } catch {
        targetModel = undefined;
      }
      if (targetModel === undefined) {
        throw new Error(
          `strict-mongo: reverse populate path "${String(item.path)}" needs a resolvable model`,
        );
      }
      return {
        ...item,
        model: {
          name: targetModel.modelName,
          collection: targetModel.db.collection(targetModel.collection.collectionName),
          schemaDef: {},
        },
      };
    });

  const applyReversePopulate = async (
    docs: Record<string, unknown>[],
    spec: unknown,
    session?: ClientSession,
  ): Promise<void> => {
    const { reverse } = splitReversePopulate(spec);
    if (reverse.length === 0) return;
    await populateDocs(docs, toCoreReverseItems(reverse), {}, session);
  };

  const facade = {
    name: m.modelName,
    model: m,
    create: async (
      input: Omit<TDoc, '_id'> & { _id?: TDoc['_id'] },
      opts?: { session?: ClientSession },
    ) => {
      // Mongoose only accepts a session via create() options when the
      // documents are passed as an array; a bare second argument would be
      // read as another document to create.
      if (opts?.session === undefined) {
        return toPlain((await m.create(input as never)) as unknown as HydratedDocument<TDoc>);
      }
      const created = (await m.create(
        [input] as never,
        opts as never,
      )) as unknown as HydratedDocument<TDoc>[];
      return toPlain(created[0] as HydratedDocument<TDoc>);
    },
    insertMany: async (
      inputs: (Omit<TDoc, '_id'> & { _id?: TDoc['_id'] })[],
      opts?: { session?: ClientSession },
    ) => {
      const docs = (await m.insertMany(
        inputs as never,
        opts as never,
      )) as unknown as HydratedDocument<TDoc>[];
      return docs.map(toPlain);
    },
    find: async (filter?: QueryFilter<TDoc>, fopts?: ReadOpts) => {
      const q = m.find(filter as never).lean();
      if (fopts?.select !== undefined) q.select(fopts.select as never);
      if (fopts?.populate !== undefined) {
        const forward = splitReversePopulate(fopts.populate).forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      const docs = (await applyReadOpts(q, fopts)) as unknown as Record<string, unknown>[];
      if (fopts?.populate !== undefined) {
        await applyReversePopulate(docs, fopts.populate, fopts.session);
      }
      return docs as unknown as TDoc[];
    },
    findOne: async (filter?: QueryFilter<TDoc>, fopts?: ReadOpts) => {
      const q = m.findOne(filter as never).lean();
      if (fopts?.select !== undefined) q.select(fopts.select as never);
      if (fopts?.populate !== undefined) {
        const forward = splitReversePopulate(fopts.populate).forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      const doc = (await applyReadOpts(q, fopts)) as unknown as Record<string, unknown> | null;
      if (doc !== null && fopts?.populate !== undefined) {
        await applyReversePopulate([doc], fopts.populate, fopts.session);
      }
      return doc as unknown as TDoc | null;
    },
    findCursor: (filter?: QueryFilter<TDoc>, fopts?: ReadOpts) => {
      const q = m.find(filter as never).lean();
      if (fopts?.select !== undefined) q.select(fopts.select as never);
      let reverse: Record<string, unknown>[] = [];
      if (fopts?.populate !== undefined) {
        const split = splitReversePopulate(fopts.populate);
        reverse = split.reverse;
        const forward = split.forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      applyReadOpts(q, fopts);
      const cursor = q.cursor() as unknown as CursorLike;
      if (reverse.length === 0) return toFindCursor<TDoc>(cursor);
      const coreItems = toCoreReverseItems(reverse);
      const wrapped: CursorLike = {
        [Symbol.asyncIterator]() {
          return (async function* () {
            for await (const doc of cursor) {
              const plain = doc as unknown as Record<string, unknown>;
              await populateDocs([plain], coreItems, {}, fopts?.session);
              yield plain;
            }
          })();
        },
        close: () => cursor.close(),
      };
      return toFindCursor<TDoc>(wrapped);
    },
    updateOne: (
      filter: QueryFilter<TDoc>,
      update: UpdateQuery<TDoc>,
      opts?: { upsert?: boolean; session?: ClientSession },
    ) =>
      opts === undefined
        ? m.updateOne(filter as never, update as never)
        : m.updateOne(filter as never, update as never, opts as never),
    updateMany: (
      filter: QueryFilter<TDoc>,
      update: UpdateQuery<TDoc>,
      opts?: { upsert?: boolean; session?: ClientSession },
    ) =>
      opts === undefined
        ? m.updateMany(filter as never, update as never)
        : m.updateMany(filter as never, update as never, opts as never),
    findOneAndUpdate: async (
      filter: QueryFilter<TDoc>,
      update: UpdateQuery<TDoc>,
      fopts?: {
        select?: Projection<TDoc>;
        populate?: TypedPopulate<TDoc>;
        returnDocument?: 'before' | 'after';
        new?: boolean;
        upsert?: boolean;
        sort?: SortInput<TDoc>;
        session?: ClientSession;
      },
    ) => {
      const { select, populate, ...rest } = fopts ?? {};
      const q = m
        .findOneAndUpdate(filter as never, update as never, translateReturnOpts(rest) as never)
        .lean();
      if (select !== undefined) q.select(select as never);
      if (populate !== undefined) {
        const forward = splitReversePopulate(populate).forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      const doc = (await q) as unknown as Record<string, unknown> | null;
      if (doc !== null && populate !== undefined) {
        await applyReversePopulate([doc], populate, (rest as { session?: ClientSession }).session);
      }
      return doc as unknown as TDoc | null;
    },
    findOneAndDelete: async (
      filter: QueryFilter<TDoc> | undefined,
      fopts?: {
        select?: Projection<TDoc>;
        populate?: TypedPopulate<TDoc>;
        session?: ClientSession;
      },
    ) => {
      const q = m.findOneAndDelete(filter as never, { session: fopts?.session } as never).lean();
      if (fopts?.select !== undefined) q.select(fopts.select as never);
      if (fopts?.populate !== undefined) {
        const forward = splitReversePopulate(fopts.populate).forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      const doc = (await q) as unknown as Record<string, unknown> | null;
      if (doc !== null && fopts?.populate !== undefined) {
        await applyReversePopulate([doc], fopts.populate, fopts.session);
      }
      return doc as unknown as TDoc | null;
    },
    upsert: async (
      filter: QueryFilter<TDoc>,
      args: {
        create: Omit<TDoc, '_id'> & { _id?: TDoc['_id'] };
        update: UpdateQuery<TDoc>;
      },
      fopts?: {
        select?: Projection<TDoc>;
        populate?: TypedPopulate<TDoc>;
        session?: ClientSession;
      },
    ) => {
      const { select, populate, session } = fopts ?? {};
      // Drop create fields the update also touches: MongoDB refuses
      // $setOnInsert paths that collide with the update operators.
      const setOnInsert: Record<string, unknown> = {
        ...(args.create as Record<string, unknown>),
      };
      const updateOps = args.update as Record<string, unknown>;
      const updateKeys = Object.keys(updateOps);
      if (updateKeys.some((key) => key.startsWith('$'))) {
        for (const op of updateKeys) {
          const operand = updateOps[op];
          if (operand !== null && typeof operand === 'object' && !Array.isArray(operand)) {
            for (const key of Object.keys(operand)) delete setOnInsert[key];
          }
        }
      } else {
        for (const key of updateKeys) delete setOnInsert[key];
      }
      const updateDoc = { $setOnInsert: setOnInsert, ...updateOps } as never;
      const q = m
        .findOneAndUpdate(filter as never, updateDoc, {
          upsert: true,
          returnDocument: 'after',
          ...(session !== undefined ? { session } : {}),
        } as never)
        .lean();
      if (select !== undefined) q.select(select as never);
      if (populate !== undefined) {
        const forward = splitReversePopulate(populate).forward;
        if (forward !== undefined && !(Array.isArray(forward) && forward.length === 0)) {
          q.populate(sanitizePopulate(forward) as never);
        }
      }
      const doc = (await q) as unknown as Record<string, unknown> | null;
      if (doc !== null && populate !== undefined) {
        await applyReversePopulate([doc], populate, session);
      }
      return doc as unknown as TDoc;
    },
    firstOrThrow: async (filter?: QueryFilter<TDoc>, fopts?: ReadOpts) => {
      const doc = await facade.findOne(filter, fopts);
      if (doc === null) {
        throw new Error(`strict-mongo: no "${m.modelName}" document matches the filter`);
      }
      return doc;
    },
    countDocuments: (filter?: QueryFilter<TDoc>, opts?: { session?: ClientSession }) =>
      m.countDocuments(filter as never, opts as never),
    estimatedDocumentCount: (opts?: { session?: ClientSession }) =>
      (m.estimatedDocumentCount as (o?: { session?: ClientSession }) => Promise<number>)(opts),
    exists: async (filter?: QueryFilter<TDoc>, opts?: { session?: ClientSession }) =>
      (await (m.exists as (c: never, o?: { session?: ClientSession }) => Promise<unknown>)(
        filter as never,
        opts,
      )) !== null,
    distinct: (path: string, filter?: QueryFilter<TDoc>, opts?: { session?: ClientSession }) =>
      filter === undefined
        ? m.distinct(path, undefined, opts as never)
        : m.distinct(path, filter as never, opts as never),
    aggregate: async (
      pipeline: readonly Record<string, unknown>[],
      opts?: { session?: ClientSession },
    ) => {
      const agg = m.aggregate(pipeline as never, opts as never);
      return (await agg.exec()) as unknown as Record<string, unknown>[];
    },
    deleteOne: (filter: QueryFilter<TDoc>, opts?: { session?: ClientSession }) =>
      m.deleteOne(filter as never, opts as never),
    deleteMany: (filter: QueryFilter<TDoc>, opts?: { session?: ClientSession }) =>
      m.deleteMany(filter as never, opts as never),
  };
  return facade as unknown as TypedModel<TDoc>;
}
