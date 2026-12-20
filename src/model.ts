import {
  toFindCursor,
  type CollectionLike,
  type CursorLike,
  type DbLike,
  type FindOptionsLike,
  type SessionLike,
} from './collection.ts';
import type { AnyField, DocOf, Field, FilterOf, InsertOf, UpdateOf } from './field.ts';
import { toJsonSchema } from './json-schema.ts';
import { fieldAtPath, populateDocs, toProjection } from './populate.ts';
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
import { rewriteLookupCollections } from './pipeline-walk.ts';
import { registerModel } from './registry.ts';
import {
  decodeDocs,
  decodeValue,
  parseBoundaryRefs,
  parseUpdateRefs,
  prepareInsert,
  prepareUpdate,
  toOperatorUpdate,
} from './validate.ts';

/** Driver index options accepted by `IndexDef.options` (plus pass-through keys). */
export interface IndexOptionsLike {
  name?: string;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
  collation?: Record<string, unknown>;
  weights?: Record<string, number>;
  default_language?: string;
  language_override?: string;
  wildcardProjection?: Record<string, unknown>;
  [key: string]: unknown;
}

/** One declarative index: a key spec plus driver index options. */
export interface IndexDef {
  keys: Record<string, 1 | -1 | 'text' | '2dsphere' | '2d' | 'hashed' | '$**'>;
  options?: IndexOptionsLike;
}

/**
 * Schema of a discriminated variant: the base fields with the
 * discriminator narrowed to the variant's literal value (optional on
 * insert — the variant stamps it), merged with the variant's own fields.
 */
export type VariantDef<
  S extends Record<string, AnyField>,
  Disc extends string,
  V extends string,
  Extra extends Record<string, AnyField>,
> = { [K in keyof S as K extends Disc ? never : K]: S[K] } & {
  [K in Disc]: Field<V, false, true, never, V>;
} & Extra;

export interface DefinedModel<
  S extends Record<string, AnyField>,
  TS extends boolean = false,
  C extends CollectionLike<DocOf<S, TS>> = CollectionLike<DocOf<S, TS>>,
  Name extends string = string,
  Disc extends string = never,
> {
  readonly name: Name;
  readonly __doc: DocOf<S, TS>;
  readonly schemaDef: S;
  readonly timestamps: TS;
  readonly collection: C;
  ensureIndexes(opts?: { session?: SessionLike }): Promise<void>;
  /**
   * Create the model's indexes (field `unique` indexes plus any declared
   * in `defineModel`'s `indexes` option) and, unless `validator: false`,
   * apply the `$jsonSchema` validator generated from the schema via
   * `collMod` — creating the collection with the validator when it does
   * not exist yet. Pass `command` to run database commands through your
   * own runner; otherwise the collection's `db.command` is used.
   */
  syncSchema(opts?: {
    session?: SessionLike;
    validator?: boolean;
    indexes?: boolean;
    command?: (cmd: Record<string, unknown>) => Promise<unknown>;
  }): Promise<void>;
  /** The `$jsonSchema` validator document generated from this model's schema. */
  toJsonSchema(): { $jsonSchema: Record<string, unknown> };
  create(input: InsertOf<S>, opts?: { session?: SessionLike }): Promise<DocOf<S, TS>>;
  insertMany(inputs: InsertOf<S>[], opts?: { session?: SessionLike }): Promise<DocOf<S, TS>[]>;
  find<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      sort?: SortInput<DocOf<S, TS>>;
      skip?: number;
      limit?: number;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P>[]>;
  findOne<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      sort?: SortInput<DocOf<S, TS>>;
      skip?: number;
      limit?: number;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P> | null>;
  findCursor<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      sort?: SortInput<DocOf<S, TS>>;
      skip?: number;
      limit?: number;
      session?: SessionLike;
    },
  ): FindCursor<ReadResult<DocOf<S, TS>, F, P>>;
  updateOne<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    update: UpdateOf<S>,
    opts?: { upsert?: boolean; session?: SessionLike },
  ): Promise<Awaited<ReturnType<C['updateOne']>>>;
  updateMany<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    update: UpdateOf<S>,
    opts?: { upsert?: boolean; session?: SessionLike },
  ): Promise<Awaited<ReturnType<C['updateMany']>>>;
  findOneAndUpdate<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    update: UpdateOf<S>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      returnDocument?: 'before' | 'after';
      /** @deprecated Mongoose spelling, translated to `returnDocument`. */
      new?: boolean;
      upsert?: boolean;
      sort?: SortInput<DocOf<S, TS>>;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P> | null>;
  findOneAndDelete<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P> | null>;
  /**
   * Insert `create` when no document matches `filter`, otherwise apply
   * `update`. Returns the resulting document (after-write image). On
   * insert the update operators apply alongside `create`; for fields
   * both touch, the update wins (MongoDB path-conflict rules).
   */
  upsert<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    args: { create: InsertOf<S>; update: UpdateOf<S> },
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P>>;
  /** Like `findOne`, but throws when no document matches. */
  firstOrThrow<
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
    const F extends Projection<DocOf<S, TS>> | undefined = undefined,
    const P extends TypedPopulate<DocOf<S, TS>> | undefined = undefined,
  >(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: {
      select?: SelectInput<DocOf<S, TS>, F>;
      populate?: PopulateInput<DocOf<S, TS>, F, P>;
      sort?: SortInput<DocOf<S, TS>>;
      skip?: number;
      session?: SessionLike;
    },
  ): Promise<ReadResult<DocOf<S, TS>, F, P>>;
  countDocuments<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter?: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: { session?: SessionLike },
  ): Promise<number>;
  estimatedDocumentCount(opts?: { session?: SessionLike }): Promise<number>;
  exists<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: { session?: SessionLike },
  ): Promise<boolean>;
  distinct<
    const P extends ProjectionPaths<DocOf<S, TS>>,
    const Filt extends FilterOf<S, TS> = FilterOf<S, TS>,
  >(
    path: P,
    filter?: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: { session?: SessionLike },
  ): Promise<DistinctValues<DocOf<S, TS>, P>[]>;
  /**
   * Run an aggregation pipeline against the collection. With no type
   * argument, the result row type is inferred from the stages
   * (`$match`, `$sort`, `$limit`, `$skip`, `$count`, `$project`,
   * `$group`, `$unwind`, `$lookup`, `$set`, `$addFields`, `$unset`).
   * Pass `R` to assert the row type and skip stage checking. Results
   * are raw driver values (no schema decode). On variants a `$match`
   * on the discriminator is prepended.
   */
  aggregate<
    R = never,
    const P extends readonly Record<string, unknown>[] = readonly Record<string, unknown>[],
  >(
    pipeline: AggregatePipeline<DocOf<S, TS>, R, P>,
    opts?: { session?: SessionLike },
  ): Promise<AggregateResult<DocOf<S, TS>, R, P>[]>;
  deleteOne<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: { session?: SessionLike },
  ): Promise<Awaited<ReturnType<C['deleteOne']>>>;
  deleteMany<const Filt extends FilterOf<S, TS> = FilterOf<S, TS>>(
    filter: Filt & FilterKeysGuard<DocOf<S, TS>, Filt>,
    opts?: { session?: SessionLike },
  ): Promise<Awaited<ReturnType<C['deleteMany']>>>;
  /**
   * Derive a variant model over the same collection, narrowed to the
   * documents whose discriminator field equals `value`. Requires the
   * `discriminator` option in `defineModel`. Variant creates stamp the
   * discriminator field; every read, write, and count is scoped to it.
   */
  variant<const V extends string, const Extra extends Record<string, AnyField>>(
    value: V,
    def: Extra,
  ): [Disc] extends [never]
    ? never
    : DefinedModel<
        VariantDef<S, Disc, V, Extra>,
        TS,
        CollectionLike<DocOf<VariantDef<S, Disc, V, Extra>, TS>>,
        Name,
        Disc
      >;
}

/**
 * Define a typed model over a MongoDB collection. The collection is
 * injected — pass `db.collection(name)` from the official driver, or any
 * object with the same shape — so the core depends on no driver package.
 * The model registers itself by `name` for populate resolution.
 */
export function defineModel<
  const S extends Record<string, AnyField>,
  const TS extends boolean = false,
  const C extends CollectionLike<DocOf<S, TS>> = CollectionLike<DocOf<S, TS>>,
  const Name extends string = string,
  const Disc extends string = never,
>(
  name: Name,
  def: S,
  opts: {
    collection: C;
    timestamps?: TS;
    indexes?: readonly IndexDef[];
    discriminator?: Disc;
  },
): DefinedModel<S, TS, C, Name, Disc> {
  const collection = opts?.collection as CollectionLike<DocOf<S, TS>> | undefined;
  if (collection === undefined || collection === null) {
    throw new Error(
      `strict-mongo: defineModel("${name}") requires a collection — pass { collection: db.collection("${name}") }`,
    );
  }
  const discField = opts.discriminator as string | undefined;
  if (discField !== undefined && !(discField in def)) {
    throw new Error(
      `strict-mongo: defineModel("${name}") discriminator "${discField}" is not a field in the schema`,
    );
  }
  registerModel({
    name,
    collection: collection as CollectionLike<any>,
    def,
    timestamps: opts.timestamps === true,
  });
  return buildModel(name, def, {
    collection: collection as CollectionLike<any>,
    timestamps: opts.timestamps ?? false,
    indexes: opts.indexes ?? [],
    discField,
  }) as unknown as DefinedModel<S, TS, C, Name, Disc>;
}

interface BuildModelOpts {
  collection: CollectionLike<any>;
  timestamps: boolean;
  indexes: readonly IndexDef[];
  discField?: string | undefined;
  /** Variant lock: every filter is scoped to `field === value`, creates stamp it. */
  lock?: { field: string; value: string } | undefined;
}

function buildModel<S extends Record<string, AnyField>, TS extends boolean = false>(
  name: string,
  def: S,
  opts: BuildModelOpts,
): Record<string, any> {
  const collection = opts.collection;
  const timestamps = opts.timestamps;
  const indexDefs = opts.indexes;
  const lock = opts.lock;

  const withLock = (filter: unknown): unknown => {
    if (lock === undefined) return filter;
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      return { [lock.field]: lock.value };
    }
    const rec = filter as Record<string, unknown>;
    if (lock.field in rec) return { $and: [rec, { [lock.field]: lock.value }] };
    return { ...rec, [lock.field]: lock.value };
  };

  const parsedFilter = (filter: unknown): Record<string, unknown> =>
    parseBoundaryRefs(withLock(filter), def) as Record<string, unknown>;

  const stampLock = (doc: Record<string, unknown>): Record<string, unknown> => {
    if (lock !== undefined) doc[lock.field] = lock.value;
    return doc;
  };

  type ReadOpts = {
    select?: Projection<DocOf<S, TS>>;
    populate?: TypedPopulate<DocOf<S, TS>>;
    sort?: SortInput<DocOf<S, TS>>;
    skip?: number;
    limit?: number;
    session?: SessionLike;
  };
  const toDriverFindOpts = (fopts?: ReadOpts): FindOptionsLike => ({
    ...(fopts?.select !== undefined ? { projection: toProjection(fopts.select) } : {}),
    ...(fopts?.sort !== undefined ? { sort: fopts.sort as FindOptionsLike['sort'] } : {}),
    ...(fopts?.skip !== undefined ? { skip: fopts.skip } : {}),
    ...(fopts?.limit !== undefined ? { limit: fopts.limit } : {}),
    ...(fopts?.session !== undefined ? { session: fopts.session } : {}),
  });
  const sessionOpt = (session?: SessionLike): { session?: SessionLike } =>
    session === undefined ? {} : { session };
  const prepareUpdateOp = async (
    update: UpdateOf<S>,
    fopts?: { upsert?: boolean | undefined },
  ): Promise<Record<string, unknown>> => {
    const parsed = parseUpdateRefs(toOperatorUpdate(update), def) as Record<string, unknown>;
    return prepareUpdate(parsed, {
      timestamps: timestamps === true,
      upsert: fopts?.upsert,
      def,
    });
  };

  const facade = {
    name,
    schemaDef: def,
    timestamps,
    collection,
    async ensureIndexes(opts?: { session?: SessionLike }): Promise<void> {
      if (typeof collection.createIndex !== 'function') return;
      for (const [key, field] of Object.entries(def)) {
        const unique = field.unique;
        if (unique === true || (unique !== undefined && unique !== false)) {
          const indexName = typeof unique === 'object' ? unique.name : undefined;
          await collection.createIndex(
            { [key]: 1 },
            {
              unique: true,
              ...(indexName !== undefined ? { name: indexName } : {}),
              ...sessionOpt(opts?.session),
            },
          );
        }
      }
      for (const index of indexDefs) {
        await collection.createIndex(index.keys as Record<string, any>, {
          ...(index.options ?? {}),
          ...sessionOpt(opts?.session),
        });
      }
    },
    toJsonSchema() {
      return toJsonSchema(def, { timestamps: timestamps === true });
    },
    variant(value: string, extraDef: Record<string, AnyField>) {
      if (lock !== undefined) {
        throw new Error(`strict-mongo: variant() called on an already-variant model "${name}"`);
      }
      const discField = opts.discField;
      if (discField === undefined) {
        throw new Error(
          `strict-mongo: "${name}" has no discriminator — pass { discriminator: '<field>' } to defineModel before calling variant()`,
        );
      }
      const baseField = def[discField] as AnyField;
      const discClone: AnyField = {
        ...baseField,
        required: false,
        hasDefault: true,
        defaultValue: value,
      };
      return buildModel(
        name,
        { ...def, [discField]: discClone, ...extraDef },
        {
          collection,
          timestamps,
          indexes: indexDefs,
          discField,
          lock: { field: discField, value },
        },
      );
    },
    async syncSchema(opts?: {
      session?: SessionLike;
      validator?: boolean;
      indexes?: boolean;
      command?: (cmd: Record<string, unknown>) => Promise<unknown>;
    }): Promise<void> {
      if (lock !== undefined) {
        throw new Error(
          'strict-mongo: syncSchema() is not available on variants — call it on the base model',
        );
      }
      if (opts?.indexes !== false) {
        await facade.ensureIndexes({ session: opts?.session } as { session?: SessionLike });
      }
      if (opts?.validator === false) return;
      const db: DbLike | undefined = collection.db;
      const command =
        opts?.command ??
        (db !== undefined && typeof db.command === 'function'
          ? (cmd: Record<string, unknown>) =>
              db.command(cmd, opts?.session !== undefined ? { session: opts.session } : {})
          : undefined);
      if (command === undefined) {
        throw new Error(
          `strict-mongo: syncSchema() on "${name}" needs a command runner — pass { command } or use a driver collection exposing db.command`,
        );
      }
      const validator = toJsonSchema(def, { timestamps: timestamps === true });
      const collName = collection.collectionName;
      const base = { validator, validationLevel: 'strict', validationAction: 'error' };
      try {
        await command({ collMod: collName, ...base });
      } catch (collModError) {
        try {
          await command({ create: collName, ...base });
        } catch {
          throw collModError;
        }
      }
    },
    async create(input: InsertOf<S>, opts?: { session?: SessionLike }) {
      const prepared = await prepareInsert(
        parseBoundaryRefs(input, def) as Record<string, unknown>,
        def,
        { modelName: name, timestamps: timestamps === true },
      );
      stampLock(prepared);
      await collection.insertOne(
        prepared as unknown as DocOf<S, TS>,
        opts?.session !== undefined ? { session: opts.session } : undefined,
      );
      return decodeDocs([prepared], def)[0] as unknown as DocOf<S, TS>;
    },
    async insertMany(inputs: InsertOf<S>[], opts?: { session?: SessionLike }) {
      const prepared = await Promise.all(
        inputs.map(async (input) =>
          stampLock(
            await prepareInsert(parseBoundaryRefs(input, def) as Record<string, unknown>, def, {
              modelName: name,
              timestamps: timestamps === true,
            }),
          ),
        ),
      );
      await collection.insertMany(
        prepared as unknown as DocOf<S, TS>[],
        opts?.session !== undefined ? { session: opts.session } : undefined,
      );
      return decodeDocs(prepared, def) as unknown as DocOf<S, TS>[];
    },
    async find(filter: FilterOf<S, TS>, fopts?: ReadOpts) {
      const docs: Record<string, unknown>[] = [];
      const cursor = collection.find(parsedFilter(filter), toDriverFindOpts(fopts));
      for await (const doc of cursor) docs.push(doc as Record<string, unknown>);
      decodeDocs(docs, def);
      if (fopts?.populate !== undefined) {
        await populateDocs(docs, fopts.populate, def, fopts.session);
      }
      return docs as unknown as DocOf<S, TS>[];
    },
    async findOne(filter: FilterOf<S, TS>, fopts?: ReadOpts) {
      const doc = await collection.findOne(parsedFilter(filter), toDriverFindOpts(fopts));
      if (doc !== null) {
        decodeDocs([doc as Record<string, unknown>], def);
        if (fopts?.populate !== undefined) {
          await populateDocs([doc as Record<string, unknown>], fopts.populate, def, fopts.session);
        }
      }
      return doc as unknown as DocOf<S, TS> | null;
    },
    findCursor(filter: FilterOf<S, TS>, fopts?: ReadOpts) {
      const raw = collection.find(parsedFilter(filter), toDriverFindOpts(fopts));
      const populated: CursorLike = {
        [Symbol.asyncIterator]() {
          return (async function* () {
            for await (const doc of raw) {
              const plain = doc as unknown as Record<string, unknown>;
              decodeDocs([plain], def);
              if (fopts?.populate !== undefined) {
                await populateDocs([plain], fopts.populate, def, fopts.session);
              }
              yield plain;
            }
          })();
        },
        close: () => (raw as unknown as CursorLike).close(),
      };
      return toFindCursor<DocOf<S, TS>>(populated);
    },
    updateOne: async (
      filter: FilterOf<S, TS>,
      update: UpdateOf<S>,
      opts?: { upsert?: boolean; session?: SessionLike },
    ) =>
      collection.updateOne(parsedFilter(filter), await prepareUpdateOp(update, opts), {
        ...(opts?.upsert !== undefined ? { upsert: opts.upsert } : {}),
        ...sessionOpt(opts?.session),
      }),
    updateMany: async (
      filter: FilterOf<S, TS>,
      update: UpdateOf<S>,
      opts?: { upsert?: boolean; session?: SessionLike },
    ) =>
      collection.updateMany(parsedFilter(filter), await prepareUpdateOp(update, opts), {
        ...(opts?.upsert !== undefined ? { upsert: opts.upsert } : {}),
        ...sessionOpt(opts?.session),
      }),
    async findOneAndUpdate(
      filter: FilterOf<S, TS>,
      update: UpdateOf<S>,
      fopts?: {
        select?: Projection<DocOf<S, TS>>;
        populate?: TypedPopulate<DocOf<S, TS>>;
        returnDocument?: 'before' | 'after';
        new?: boolean;
        upsert?: boolean;
        sort?: SortInput<DocOf<S, TS>>;
        session?: SessionLike;
      },
    ) {
      const { select, populate, new: newOpt, returnDocument, upsert, sort, session } = fopts ?? {};
      const result = await collection.findOneAndUpdate(
        parsedFilter(filter),
        await prepareUpdateOp(update, { upsert }),
        {
          ...(select !== undefined ? { projection: toProjection(select) } : {}),
          returnDocument: returnDocument ?? (newOpt === true ? 'after' : 'before'),
          ...(upsert !== undefined ? { upsert } : {}),
          ...(sort !== undefined ? { sort: sort as FindOptionsLike['sort'] } : {}),
          ...sessionOpt(session),
        },
      );
      if (result !== null) {
        decodeDocs([result as Record<string, unknown>], def);
        if (populate !== undefined) {
          await populateDocs([result as Record<string, unknown>], populate, def, session);
        }
      }
      return result as unknown as DocOf<S, TS> | null;
    },
    async findOneAndDelete(
      filter: FilterOf<S, TS>,
      fopts?: {
        select?: Projection<DocOf<S, TS>>;
        populate?: TypedPopulate<DocOf<S, TS>>;
        session?: SessionLike;
      },
    ) {
      const result = await collection.findOneAndDelete(parsedFilter(filter), {
        ...(fopts?.select !== undefined ? { projection: toProjection(fopts.select) } : {}),
        ...sessionOpt(fopts?.session),
      });
      if (result !== null) {
        decodeDocs([result as Record<string, unknown>], def);
        if (fopts?.populate !== undefined) {
          await populateDocs(
            [result as Record<string, unknown>],
            fopts.populate,
            def,
            fopts.session,
          );
        }
      }
      return result as unknown as DocOf<S, TS> | null;
    },
    async upsert(
      filter: FilterOf<S, TS>,
      args: { create: InsertOf<S>; update: UpdateOf<S> },
      fopts?: {
        select?: Projection<DocOf<S, TS>>;
        populate?: TypedPopulate<DocOf<S, TS>>;
        session?: SessionLike;
      },
    ) {
      const preparedCreate = await prepareInsert(
        parseBoundaryRefs(args.create, def) as Record<string, unknown>,
        def,
        { modelName: name, timestamps: timestamps === true },
      );
      stampLock(preparedCreate);
      const updateOp = await prepareUpdateOp(args.update, { upsert: true });
      const setOnInsert: Record<string, unknown> = {
        ...((updateOp['$setOnInsert'] as Record<string, unknown> | undefined) ?? {}),
        ...preparedCreate,
      };
      // MongoDB refuses an update whose $setOnInsert paths collide with
      // paths the other operators touch (timestamps set updatedAt in
      // $set while the prepared create also carries it). On insert the
      // update operators apply alongside $setOnInsert, so drop the
      // colliding create fields and let the update win for those paths.
      for (const op of Object.keys(updateOp)) {
        if (op === '$setOnInsert') continue;
        const operand = updateOp[op];
        if (operand !== null && typeof operand === 'object' && !Array.isArray(operand)) {
          for (const key of Object.keys(operand)) delete setOnInsert[key];
        }
      }
      const combined = { ...updateOp, $setOnInsert: setOnInsert };
      const result = await collection.findOneAndUpdate(parsedFilter(filter), combined, {
        upsert: true,
        returnDocument: 'after',
        ...(fopts?.select !== undefined ? { projection: toProjection(fopts.select) } : {}),
        ...sessionOpt(fopts?.session),
      });
      if (result !== null) {
        decodeDocs([result as Record<string, unknown>], def);
        if (fopts?.populate !== undefined) {
          await populateDocs(
            [result as Record<string, unknown>],
            fopts.populate,
            def,
            fopts?.session,
          );
        }
      }
      return result as unknown as DocOf<S, TS>;
    },
    async firstOrThrow(filter: FilterOf<S, TS>, fopts?: ReadOpts) {
      const doc = await facade.findOne(filter, fopts);
      if (doc === null) {
        throw new Error(`strict-mongo: no "${name}" document matches the filter`);
      }
      return doc;
    },
    countDocuments: (filter?: FilterOf<S, TS>, opts?: { session?: SessionLike }) =>
      collection.countDocuments(
        parsedFilter(filter),
        opts?.session !== undefined ? { session: opts.session } : undefined,
      ),
    estimatedDocumentCount: (opts?: { session?: SessionLike }) => {
      const countOpts = opts?.session !== undefined ? { session: opts.session } : undefined;
      return lock !== undefined
        ? collection.countDocuments({ [lock.field]: lock.value }, countOpts)
        : collection.estimatedDocumentCount(countOpts);
    },
    exists: async (filter: FilterOf<S, TS>, opts?: { session?: SessionLike }) =>
      (await collection.findOne(parsedFilter(filter), {
        projection: { _id: 1 },
        ...sessionOpt(opts?.session),
      })) !== null,
    distinct: async (path: string, filter?: FilterOf<S, TS>, opts?: { session?: SessionLike }) => {
      const values = await collection.distinct(
        path,
        parsedFilter(filter),
        opts?.session !== undefined ? { session: opts.session } : undefined,
      );
      const fieldAt = fieldAtPath(def, path.split('.'));
      const decodeField = fieldAt?.kind === 'array' ? fieldAt.elem : fieldAt;
      if (decodeField === undefined) return values;
      return values.map((value) => decodeValue(value, decodeField));
    },
    async aggregate(
      pipeline: readonly Record<string, unknown>[],
      opts?: { session?: SessionLike },
    ) {
      if (typeof collection.aggregate !== 'function') {
        throw new Error(`strict-mongo: the collection for "${name}" does not expose aggregate()`);
      }
      const rewritten = rewriteLookupCollections(pipeline);
      const stages: Record<string, unknown>[] =
        lock !== undefined ? [{ $match: { [lock.field]: lock.value } }, ...rewritten] : rewritten;
      const results: unknown[] = [];
      for await (const doc of collection.aggregate(stages, sessionOpt(opts?.session))) {
        results.push(doc);
      }
      return results;
    },
    deleteOne: (filter: FilterOf<S, TS>, opts?: { session?: SessionLike }) =>
      collection.deleteOne(parsedFilter(filter), sessionOpt(opts?.session)),
    deleteMany: (filter: FilterOf<S, TS>, opts?: { session?: SessionLike }) =>
      collection.deleteMany(parsedFilter(filter), sessionOpt(opts?.session)),
  };

  return facade;
}
