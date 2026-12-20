import type { ObjectId } from 'bson';

/**
 * Read-side typing engine: dotted projections, typed populate, and the
 * composed result of the two. Everything here is a pure function of the
 * document type — for `defineModel` models that type is derived from the
 * schema (`DocOf`), for `typedModel` models it is the caller's interface.
 * Ref fields are recognized by the `Ref` brand from `field.ts`.
 *
 * The parameter types (`SelectInput`, `PopulateInput`) intersect the
 * inferred literal generics with the full allowed shape so editors offer
 * completion at every level, while the literal itself still drives the
 * computed result type (`ReadResult`).
 */

type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type IllegalProjection<Reason extends string> = {
  readonly __illegalProjection: Reason;
};

export type ProjectionOperator =
  | { readonly $slice: number | readonly number[] }
  | { readonly $elemMatch: object }
  | { readonly $meta: string };

type ProjectionLeaf =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | Date
  | ObjectId
  | Uint8Array
  | RegExp
  | ((...args: never[]) => unknown);

type ProjectionPathsInner<T, Depth extends number[]> = Depth['length'] extends 3
  ? never
  : T extends ProjectionLeaf
    ? never
    : T extends readonly (infer Elem)[]
      ?
          | ProjectionPathsInner<Elem, [...Depth, 1]>
          | `${number}`
          | '$'
          | `${number}.${ProjectionPathsInner<Elem, [...Depth, 1]>}`
          | `$.${ProjectionPathsInner<Elem, [...Depth, 1]>}`
      : T extends object
        ? {
            [K in Extract<keyof T, string>]:
              | K
              | `${K}.${ProjectionPathsInner<T[K], [...Depth, 1]>}`;
          }[Extract<keyof T, string>]
        : never;

/** Every dotted projection path of `T` up to three segments, plus `_id`. */
export type ProjectionPaths<T> = ProjectionPathsInner<T, []> | '_id';

/**
 * A Mongoose projection object over dotted paths, with literal `0 | 1` values.
 * For an `unknown` target (a string-form ref, whose model is known only by
 * name) any keys are accepted: the populated value stays `unknown`, so a
 * permissive `select` loses no safety while still letting callers project.
 */
export type Projection<T> =
  IsUnknownType<T> extends true
    ? Record<string, 0 | 1 | ProjectionOperator>
    : {
        [P in ProjectionPaths<T>]?: 0 | 1 | ProjectionOperator;
      };

export type SortDirection = 1 | -1 | 'asc' | 'desc' | 'ascending' | 'descending';

/**
 * Mongoose sort specification over dotted paths: a path (`'age'`,
 * `'-age'`), or an object mapping paths to directions. Unknown paths and
 * directions other than the Mongoose spellings are compile errors.
 */
export type SortInput<T> =
  IsUnknownType<T> extends true
    ? Record<string, SortDirection>
    : ProjectionPaths<T> | `-${ProjectionPaths<T>}` | { [P in ProjectionPaths<T>]?: SortDirection };

/**
 * A streaming read: an async iterable of plain documents, narrowed by the
 * same select/populate typing as `find`, plus `close()` to stop iteration
 * early and release the underlying cursor.
 */
export interface FindCursor<T> extends AsyncIterable<T> {
  close(): Promise<void>;
}

type PathHead<Path extends string> = Path extends `${infer Head}.${string}` ? Head : Path;

type PathRest<Path extends string, Head extends string> = Path extends `${Head}.${infer Rest}`
  ? Rest
  : never;

type IsIndexSegment<S extends string> = S extends `${number}` | '$' ? true : false;

/** `comments.0.body` reads as `comments.body` for result computation. */
export type NormalizeProjectionPath<P extends string> = P extends `${infer Head}.${infer Tail}`
  ? IsIndexSegment<Head> extends true
    ? NormalizeProjectionPath<Tail>
    : NormalizeProjectionPath<Tail> extends never
      ? Head
      : `${Head}.${NormalizeProjectionPath<Tail>}`
  : IsIndexSegment<P> extends true
    ? never
    : P;

type NormalizeKeyUnion<K> = K extends string ? NormalizeProjectionPath<K> : never;

type IncludeKeys<F> = {
  [K in keyof F]-?: [F[K]] extends [1] ? K & string : never;
}[keyof F];

type ExcludeKeys<F> = {
  [K in keyof F]-?: [F[K]] extends [0] ? K & string : never;
}[keyof F];

type IsOperatorValue<V> = V extends ProjectionOperator ? true : false;

type BadValueKeys<F> = {
  [K in keyof F]-?: [F[K]] extends [0]
    ? never
    : [F[K]] extends [1]
      ? never
      : IsOperatorValue<F[K]> extends true
        ? never
        : undefined extends F[K]
          ? never
          : K;
}[keyof F];

type NonIdIncludeKeys<F> = {
  [K in keyof F]-?: K extends '_id' ? never : [F[K]] extends [1] ? K & string : never;
}[keyof F];

type NonIdExcludeKeys<F> = {
  [K in keyof F]-?: K extends '_id' ? never : [F[K]] extends [0] ? K & string : never;
}[keyof F];

type ArrayElement<T> = NonNullable<T> extends readonly (infer E)[] ? E : NonNullable<T>;

type ContinuePick<V, Rest extends string> = [Rest] extends [never]
  ? V
  : NonNullable<V> extends readonly (infer E)[]
    ? ArrayAwarePick<NonNullable<E>, Rest>[]
    : ArrayAwarePick<NonNullable<V>, Rest>;

type PickProp<V, Paths extends string, Key extends string> = [PathRest<Paths, Key>] extends [never]
  ? V
  : [Extract<Paths, Key>] extends [never]
    ? ContinuePick<V, PathRest<Paths, Key>>
    : V & ContinuePick<NonNullable<V>, PathRest<Paths, Key>>;

type ArrayAwarePick<T, Paths extends string> = Prettify<
  {
    [K in Extract<PathHead<Paths>, keyof T> as undefined extends T[K] ? never : K]: PickProp<
      T[K],
      Paths,
      Extract<K, string>
    >;
  } & {
    [K in Extract<PathHead<Paths>, keyof T> as undefined extends T[K] ? K : never]?: PickProp<
      Exclude<T[K], undefined>,
      Paths,
      Extract<K, string>
    >;
  }
>;

type OmitContinue<V, Rest extends string> = [Rest] extends [never]
  ? V
  : NonNullable<V> extends readonly (infer E)[]
    ? DeepOmit<NonNullable<E>, Rest>[]
    : DeepOmit<NonNullable<V>, Rest>;

export type DeepOmit<T, Paths extends string> = Prettify<{
  [K in keyof T as K extends PathHead<Paths>
    ? [PathRest<Paths, Extract<K & string, string>>] extends [never]
      ? never
      : K
    : K]: K extends PathHead<Paths>
    ? OmitContinue<T[K], PathRest<Paths, Extract<K & string, string>>>
    : T[K];
}>;

type IncludeResult<T, Keys extends string, WithId extends boolean> = WithId extends false
  ? ArrayAwarePick<T, NormalizeKeyUnion<Exclude<Keys, '_id'>>>
  : '_id' extends NormalizeKeyUnion<Keys>
    ? ArrayAwarePick<T, NormalizeKeyUnion<Keys>>
    : ArrayAwarePick<T, NormalizeKeyUnion<Keys | '_id'>>;

type ProjectionPolarity<T, F> = [IncludeKeys<F>] extends [never]
  ? [ExcludeKeys<F>] extends [never]
    ? T
    : DeepOmit<T, NormalizeKeyUnion<ExcludeKeys<F>>>
  : [ExcludeKeys<F>] extends [never]
    ? IncludeResult<T, IncludeKeys<F>, true>
    : [ExcludeKeys<F>] extends ['_id']
      ? IncludeResult<T, IncludeKeys<F>, false>
      : IllegalProjection<'mixed inclusion and exclusion'>;

/**
 * The shape a projection produces: inclusion keeps the listed fields
 * plus `_id` (unless `_id: 0`), exclusion keeps everything else, deep
 * paths pick/omit inside subdocuments and array elements, and an
 * operator-only projection leaves the document whole.
 */
export type Projected<T, F> = [keyof F] extends [never]
  ? IllegalProjection<'fields: {} is illegal; omit fields for a full document'>
  : [BadValueKeys<F>] extends [never]
    ? ProjectionPolarity<T, F>
    : IllegalProjection<'projection values must be literal 0 or 1'>;

type IllegalSelectGuard<F> = [keyof F] extends [never]
  ? { readonly __illegalProjection: 'select: {} is illegal; omit select for a full document' }
  : [NonIdIncludeKeys<F>] extends [never]
    ? unknown
    : [NonIdExcludeKeys<F>] extends [never]
      ? unknown
      : { readonly __illegalProjection: 'select: mixed inclusion and exclusion (except _id: 0)' };

type ExcessKeysGuard<T, F> =
  IsUnknownType<T> extends true
    ? {}
    : {
        [K in Exclude<keyof F, ProjectionPaths<T>>]?: never;
      };

/**
 * Parameter type for `select`: `Projection<T>` supplies autocomplete;
 * inferred `F` stays the literal so `Projected` can narrow. `F` appears
 * naked in the intersection (no conditional) so inference actually
 * captures the literal — through a conditional it silently falls back to
 * `undefined`, which would defeat the guards below. Mixed
 * inclusion/exclusion, empty projections, and unknown keys are rejected
 * at the call site, on top of being illegal result types.
 */
export type SelectInput<T, F> = F & Projection<T> & IllegalSelectGuard<F> & ExcessKeysGuard<T, F>;

/** Root-level operators Mongoose's `QueryFilter` accepts alongside document paths. */
type FilterRootOperator =
  '$and' | '$or' | '$nor' | '$expr' | '$where' | '$text' | '$comment' | '$jsonSchema';

/**
 * Excess-key guard for filters: keys of the written filter `F` that are
 * neither document paths of `T` (dotted paths included, via the same
 * `ProjectionPaths` the select side uses) nor root operators map to
 * `never`, so unknown top-level filter keys are rejected at the call
 * site. Value typing stays Mongoose `QueryFilter`'s job, and keys nested
 * inside `$and`/`$or` elements follow `QueryFilter`'s own strictness.
 */
export type FilterKeysGuard<T, F> =
  IsUnknownType<T> extends true
    ? {}
    : {
        [K in Exclude<keyof F, ProjectionPaths<T> | FilterRootOperator>]?: never;
      };

// ---------- populate ----------

type RefNameOf<T> =
  NonNullable<T> extends { readonly __ref?: infer N } ? (string extends N ? never : N) : never;

/**
 * The document type a ref field populates to. A branded ref whose target
 * type is unknown (the string form of `f.ref`) yields `unknown`: the path
 * is populatable shallowly, but nothing deeper can be typed through it.
 */
type RefDoc<T> =
  NonNullable<T> extends { readonly __targetDoc?: infer D }
    ? unknown extends D
      ? [RefNameOf<T>] extends [never]
        ? never
        : unknown
      : [D] extends [undefined]
        ? never
        : NonNullable<D>
    : never;

type IsRefLike<T> = [RefDoc<T>] extends [never] ? false : true;

type IsRefArray<T> = NonNullable<T> extends readonly (infer E)[] ? IsRefLike<E> : false;

type Prefixed<Prefix extends string, Key extends string> = Prefix extends ''
  ? Key
  : `${Prefix}.${Key}`;

type RefPathUnion<T, Prefix extends string, Depth extends number[]> = Depth['length'] extends 3
  ? never
  : {
      [K in keyof T & string]: NonNullable<T[K]> extends infer U
        ? IsRefLike<U> extends true
          ? Prefixed<Prefix, K>
          : IsRefArray<U> extends true
            ? Prefixed<Prefix, K>
            : U extends ProjectionLeaf
              ? never
              : U extends readonly (infer E)[]
                ? RefPathUnion<NonNullable<E>, Prefixed<Prefix, K>, [...Depth, 1]>
                : U extends object
                  ? RefPathUnion<U, Prefixed<Prefix, K>, [...Depth, 1]>
                  : never
        : never;
    }[keyof T & string];

type GetPath<T, Path extends string> =
  NonNullable<T> extends readonly (infer E)[]
    ? GetPath<E, Path>
    : Path extends `${infer Head}.${infer Rest}`
      ? Head extends keyof NonNullable<T>
        ? GetPath<NonNullable<T>[Head], Rest>
        : never
      : Path extends keyof NonNullable<T>
        ? NonNullable<T>[Path]
        : never;

/** The value type at a dotted path of `T` (array elements unwrapped). */
export type PathValue<T, Path extends string> = GetPath<T, Path>;

/**
 * Element type `distinct(path)` returns for `T`: MongoDB flattens array
 * fields, so `distinct('tags')` yields the element type, while a scalar
 * or subdocument path yields the value type at the path.
 */
export type DistinctValues<T, Path extends string> =
  NonNullable<GetPath<T, Path>> extends readonly (infer E)[] ? E : NonNullable<GetPath<T, Path>>;

export type PopulateMapFrom<T> = {
  [P in RefPathUnion<T, '', []>]: RefDoc<ArrayElement<GetPath<T, P>>>;
};

type PopulatePathKeys<T> = keyof PopulateMapFrom<T> & string;

type PopulateItem<T, Used extends readonly unknown[]> = {
  [Path in PopulatePathKeys<T>]: {
    path: Path;
    select?: Projection<PopulateMapFrom<T>[Path]>;
    populate?: TypedPopulateInternal<PopulateMapFrom<T>[Path], [...Used, 1]>;
    model?: string;
    match?: Record<string, unknown>;
    justOne?: boolean;
    options?: object;
    perDocumentLimit?: number;
    strictPopulate?: boolean;
    skip?: number;
    limit?: number;
    transform?: (...args: never[]) => unknown;
  };
}[PopulatePathKeys<T>];

/**
 * Reverse populate: attach target documents whose `foreignField` points
 * back at this document's `localField` (default `_id`). The `path` is
 * virtual — it need not be a ref (or a field at all) on `T`.
 */
type ReversePopulateItem<Used extends readonly unknown[]> = {
  path: string;
  foreignField: string;
  localField?: string;
  model: string | { readonly name: string; readonly __doc: any };
  justOne?: boolean;
  select?: Projection<any>;
  populate?: TypedPopulateInternal<any, [...Used, 1]>;
  match?: Record<string, unknown>;
  options?: object;
  transform?: (...args: never[]) => unknown;
};

type TypedPopulateInternal<T, Used extends readonly unknown[]> = Used['length'] extends 4
  ? never
  :
      | PopulateItem<T, Used>
      | ReversePopulateItem<Used>
      | readonly (PopulateItem<T, Used> | ReversePopulateItem<Used>)[];

/** Mongoose-native populate items for `T`, typed to four levels by default. */
export type TypedPopulate<T> = TypedPopulateInternal<T, []>;

type PopulateItemPaths<P> = P extends readonly (infer I)[]
  ? I extends { foreignField: string }
    ? never
    : I extends { path: infer Path extends string }
      ? Path
      : never
  : P extends { foreignField: string }
    ? never
    : P extends { path: infer Path extends string }
      ? Path
      : never;

type SelectOf<Item> = Item extends { select: infer S } ? S : undefined;

type NestedPopulateOf<Item> = Item extends { populate: infer N }
  ? [N] extends [undefined]
    ? undefined
    : [N] extends [never]
      ? undefined
      : N
  : undefined;

type IsUnknownType<T> = unknown extends T ? ([T] extends [unknown] ? true : false) : false;

type DocFromRef<Field, Select> =
  RefDoc<Field> extends infer U
    ? [U] extends [never]
      ? Field
      : IsUnknownType<U> extends true
        ? unknown
        : [Select] extends [undefined]
          ? U
          : Projected<U, Select>
    : Field;

type PopulatedShape<Field, Select> =
  NonNullable<Field> extends readonly (infer E)[]
    ? DocFromRef<E, Select>[]
    : DocFromRef<Field, Select>;

type PopulatedFieldValue<Field, Select> =
  PopulatedShape<Field, Select> extends infer Shape
    ? ([NonNullable<Field>] extends [readonly unknown[]] ? Shape : Shape | null) extends infer Base
      ? undefined extends Field
        ? Base | undefined
        : Base
      : never
    : never;

type ReverseDocOf<Item> = Item extends { model: infer M }
  ? M extends { readonly __doc: infer Doc }
    ? IsUnknownType<Doc> extends true
      ? unknown
      : [SelectOf<Item>] extends [undefined]
        ? Doc
        : Projected<Doc, SelectOf<Item>>
    : unknown
  : unknown;

type ApplyNestedPopulate<Shape, Nested> = [Nested] extends [undefined]
  ? Shape
  : [Nested] extends [never]
    ? Shape
    : Shape extends null | undefined
      ? Shape
      : Shape extends readonly (infer E)[]
        ? ApplyNestedPopulate<E, Nested>[]
        : ApplyPopulateList<Shape, Nested>;

type SetPath<T, Path extends string, Val> = [T] extends [readonly (infer E)[]]
  ? SetPath<E, Path, Val>[]
  : Path extends `${infer Head}.${infer Rest}`
    ? Head extends keyof T
      ? Prettify<
          Omit<T, Head> & {
            [K in Head]: SetPath<NonNullable<T[Head]>, Rest, Val>;
          }
        >
      : T
    : Path extends keyof T
      ? Prettify<
          Omit<T, Path> & {
            [K in Path]: Val;
          }
        >
      : T;

type ApplyOnePopulate<Doc, Item> = Item extends { foreignField: string }
  ? Item extends { path: infer Path extends string }
    ? Doc &
        Record<
          Path,
          Item extends { justOne: true } ? ReverseDocOf<Item> | null : ReverseDocOf<Item>[]
        >
    : Doc
  : Item extends { path: infer Path extends string }
    ? SetPath<
        Doc,
        Path,
        ApplyNestedPopulate<
          PopulatedFieldValue<GetPath<Doc, Path>, SelectOf<Item>>,
          NestedPopulateOf<Item>
        >
      >
    : Doc;

type ApplyPopulateList<Doc, Items> = Items extends readonly [infer Head, ...infer Rest]
  ? ApplyPopulateList<ApplyOnePopulate<Doc, Head>, Rest>
  : Items extends readonly []
    ? Doc
    : Items extends readonly (infer I)[]
      ? ApplyOnePopulate<Doc, I>
      : ApplyOnePopulate<Doc, Items>;

/** `T` with the refs named by a populate spec replaced by their populated shapes. */
export type Populated<T, Pop> = [Pop] extends [undefined] ? T : ApplyPopulateList<T, Pop>;

type InclusionKeysOf<F> = NormalizeKeyUnion<IncludeKeys<F>>;
type ExclusionKeysOf<F> = NormalizeKeyUnion<ExcludeKeys<F>>;

/** `comments` covers `comments` and `comments.author`; `comments.body` does not. */
type KeyCoversPath<Key extends string, Path extends string> = Path extends Key
  ? true
  : Path extends `${Key}.${string}`
    ? true
    : false;

type KeysCoveringPath<Keys extends string, Path extends string> = Keys extends infer K
  ? K extends string
    ? KeyCoversPath<K, Path> extends true
      ? K
      : never
    : never
  : never;

type PathIsCovered<Path extends string, Keys extends string> = [
  KeysCoveringPath<Keys, Path>,
] extends [never]
  ? false
  : true;

type UncoveredPaths<Paths extends string, Keys extends string> = Paths extends infer P
  ? P extends string
    ? PathIsCovered<P, Keys> extends true
      ? never
      : P
    : never
  : never;

type EveryPathCovered<Paths extends string, Keys extends string> = [
  UncoveredPaths<Paths, Keys>,
] extends [never]
  ? true
  : false;

type CoveredPaths<Paths extends string, Keys extends string> = Paths extends infer P
  ? P extends string
    ? PathIsCovered<P, Keys> extends true
      ? P
      : never
    : never
  : never;

type AnyPathCovered<Paths extends string, Keys extends string> = [
  CoveredPaths<Paths, Keys>,
] extends [never]
  ? false
  : true;

type ValidateNestedItem<T, Item> = Item extends { path: infer Path extends string }
  ? [NestedPopulateOf<Item>] extends [undefined]
    ? unknown
    : Path extends PopulatePathKeys<T>
      ? ValidatePopulate<PopulateMapFrom<T>[Path], SelectOf<Item>, NestedPopulateOf<Item>>
      : unknown
  : unknown;

type ValidateNestedList<T, P> = P extends readonly (infer I)[]
  ? ValidateNestedItem<T, I>
  : ValidateNestedItem<T, P>;

type PopulateInclusionCheck<F, Paths extends string> = [IncludeKeys<F>] extends [never]
  ? [ExcludeKeys<F>] extends [never]
    ? unknown
    : AnyPathCovered<Paths, ExclusionKeysOf<F>> extends true
      ? IllegalProjection<'populate path is excluded by fields'>
      : unknown
  : EveryPathCovered<Paths, InclusionKeysOf<F>> extends true
    ? unknown
    : IllegalProjection<'populate path must be included in fields'>;

/**
 * Cross-checks a populate spec against the document and the top-level
 * projection: every path must be a ref, included by an inclusion
 * projection, and not excluded by an exclusion projection — recursively
 * for nested populate against its item's select. Violations surface as
 * `IllegalProjection` brands in the parameter intersection.
 */
export type ValidatePopulate<T, F, P> = [P] extends [undefined]
  ? unknown
  : ([F] extends [undefined]
      ? PopulateItemPaths<P> extends PopulatePathKeys<T>
        ? unknown
        : IllegalProjection<'populate path is not a Ref on this document'>
      : PopulateInclusionCheck<F, PopulateItemPaths<P>> &
          (PopulateItemPaths<P> extends PopulatePathKeys<T>
            ? unknown
            : IllegalProjection<'populate path is not a Ref on this document'>)) &
      ValidateNestedList<T, P>;

/** The composed read result: project first, then populate. */
export type ReadResult<T, F, P = undefined> = [P] extends [undefined]
  ? [F] extends [undefined]
    ? T
    : Projected<T, F>
  : [F] extends [undefined]
    ? Populated<T, P>
    : Populated<Projected<T, F>, P>;

/**
 * Parameter type for `populate`: `TypedPopulate<T>` supplies autocomplete;
 * inferred `P` stays the literal so `Populated` can narrow.
 */
export type PopulateInput<T, F, P> = ([P] extends [undefined]
  ? TypedPopulate<T>
  : P & TypedPopulate<T>) &
  ValidatePopulate<T, F, P>;
