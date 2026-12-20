import type { FilterKeysGuard, PathValue, Projected, ProjectionPaths } from './projected.ts';

type Prettify<T> = { [K in keyof T]: T[K] } & {};

type DocKey<T> = Extract<keyof T, string>;

type AggPath<T> = ProjectionPaths<T>;

type FieldRef<T> = `$${AggPath<T>}`;

type NumericPathValue<T, P extends string> =
  NonNullable<PathValue<T, P>> extends number | bigint ? number : never;

/**
 * `$match` over the current pipeline document. Keys are checked against
 * the document's paths; values stay intentionally wide so operator
 * objects (`{ $gte: 18 }`) remain writable.
 */
export type MatchStage<T, M> = M & FilterKeysGuard<T, M>;

type AccValue<T, A> = A extends { $sum: infer S }
  ? S extends 1 | number
    ? number
    : S extends FieldRef<T>
      ? S extends `$${infer P}`
        ? [NumericPathValue<T, P>] extends [never]
          ? never
          : number
        : number
      : number
  : A extends { $avg: infer S }
    ? S extends FieldRef<T>
      ? S extends `$${infer P}`
        ? [NumericPathValue<T, P>] extends [never]
          ? never
          : number
        : number
      : number
    : A extends { $min: infer S }
      ? S extends `$${infer P}`
        ? PathValue<T, P>
        : unknown
      : A extends { $max: infer S }
        ? S extends `$${infer P}`
          ? PathValue<T, P>
          : unknown
        : A extends { $first: infer S }
          ? S extends `$${infer P}`
            ? PathValue<T, P>
            : unknown
          : A extends { $last: infer S }
            ? S extends `$${infer P}`
              ? PathValue<T, P>
              : unknown
            : A extends { $push: infer S }
              ? S extends `$${infer P}`
                ? PathValue<T, P>[]
                : unknown[]
              : A extends { $addToSet: infer S }
                ? S extends `$${infer P}`
                  ? PathValue<T, P>[]
                  : unknown[]
                : unknown;

type GroupId<T, Id> = [Id] extends [null]
  ? null
  : Id extends `$${infer P}`
    ? PathValue<T, P>
    : Id extends Record<string, `$${string}`>
      ? { [K in keyof Id]: Id[K] extends `$${infer P}` ? PathValue<T, P> : unknown }
      : unknown;

export type GroupStage<T, G> = G extends { _id: infer Id }
  ? Prettify<
      { _id: GroupId<T, Id> } & {
        [K in Exclude<keyof G, '_id'>]: AccValue<T, G[K]>;
      }
    >
  : never;

type ProjectExpr<T, V> = V extends 1 | true
  ? never
  : V extends 0 | false
    ? never
    : V extends `$${infer P}`
      ? PathValue<T, P>
      : unknown;

type ComputedProject<T, P> = Prettify<
  {
    [K in keyof P as P[K] extends 0 | false ? never : K]: P[K] extends 1 | true
      ? K extends keyof T
        ? T[K]
        : unknown
      : ProjectExpr<T, P[K]>;
  } & (P extends { _id: 0 | false } ? {} : '_id' extends keyof T ? { _id: T['_id'] } : {})
>;

type IsInclusionValue<V> = [V] extends [0 | 1 | true | false] ? true : false;

type ProjectIsPlain<P> = false extends {
  [K in keyof P]: IsInclusionValue<P[K]>;
}[keyof P]
  ? false
  : true;

export type ProjectStage<T, P> =
  ProjectIsPlain<P> extends true ? Projected<T, P> : ComputedProject<T, P>;

type UnwindPath<T, Path extends string> = Path extends keyof T
  ? Prettify<Omit<T, Path> & { [K in Path]: ArrayElem<T[Path]> }>
  : T;

type ArrayElem<V> = NonNullable<V> extends readonly (infer E)[] ? E : V;

type SetStage<T, S> = Prettify<
  T & {
    [K in keyof S]: S[K] extends `$${infer P}` ? PathValue<T, P> : unknown;
  }
>;

type LookupStage<T, L> = L extends { as: infer As }
  ? As extends string
    ? Prettify<T & { [K in As]: unknown[] }>
    : T
  : T;

type KnownStage =
  | '$match'
  | '$sort'
  | '$limit'
  | '$skip'
  | '$count'
  | '$project'
  | '$group'
  | '$unwind'
  | '$lookup'
  | '$set'
  | '$addFields'
  | '$unset';

type StageOp<S> = Extract<keyof S, string>;

/**
 * Apply one aggregation stage to document type `T`. Unsupported stages
 * keep `T`; use `aggregate<R>()` or a `.agg` file when the walker should
 * own those stages.
 */
export type ApplyStage<T, S> = S extends { $match: unknown }
  ? T
  : S extends { $sort: unknown }
    ? T
    : S extends { $limit: unknown }
      ? T
      : S extends { $skip: unknown }
        ? T
        : S extends { $count: infer Name }
          ? Name extends string
            ? { [K in Name]: number }
            : { count: number }
          : S extends { $project: infer P }
            ? ProjectStage<T, P>
            : S extends { $group: infer G }
              ? GroupStage<T, G>
              : S extends { $unwind: infer U }
                ? U extends `$${infer Path}`
                  ? UnwindPath<T, Path>
                  : U extends { path: `$${infer Path}` }
                    ? UnwindPath<T, Path>
                    : T
                : S extends { $lookup: infer L }
                  ? LookupStage<T, L>
                  : S extends { $set: infer Fields }
                    ? SetStage<T, Fields>
                    : S extends { $addFields: infer Fields }
                      ? SetStage<T, Fields>
                      : S extends { $unset: infer Keys }
                        ? Keys extends string
                          ? Omit<T, Keys>
                          : Keys extends readonly string[]
                            ? Omit<T, Keys[number]>
                            : T
                        : T;

/** Fold `ApplyStage` across a pipeline tuple. */
export type ApplyPipeline<T, P extends readonly unknown[]> = P extends readonly [
  infer S,
  ...infer Rest,
]
  ? ApplyPipeline<ApplyStage<T, S>, Rest>
  : T;

type SortCheck<T, S> =
  S extends Record<string, unknown>
    ? {
        [K in keyof S]: K extends AggPath<T> ? unknown : never;
      }
    : unknown;

type MatchCheck<T, M> = MatchStage<T, M>;

type GroupCheck<T, G> = G extends { _id: unknown }
  ? {
      [K in keyof G]: K extends '_id' ? unknown : AccValue<T, G[K]> extends never ? never : unknown;
    }
  : { _id: never };

type UnwindCheck<T, U> = U extends `$${infer Path}`
  ? Path extends DocKey<T>
    ? unknown
    : never
  : U extends { path: `$${infer Path}` }
    ? Path extends DocKey<T>
      ? unknown
      : never
    : never;

type ProjectCheck<T, P> = {
  [K in keyof P]: P[K] extends 0 | 1 | true | false
    ? K extends AggPath<T> | '_id'
      ? unknown
      : never
    : unknown;
};

type SetCheck<T, S> = {
  [K in keyof S]: S[K] extends `$${infer P}` ? (P extends AggPath<T> ? unknown : never) : unknown;
};

type StageCheck<T, S> = S extends { $match: infer M }
  ? { $match: MatchCheck<T, M> }
  : S extends { $sort: infer Sort }
    ? { $sort: SortCheck<T, Sort> }
    : S extends { $limit: number }
      ? unknown
      : S extends { $skip: number }
        ? unknown
        : S extends { $count: string }
          ? unknown
          : S extends { $project: infer P }
            ? { $project: ProjectCheck<T, P> }
            : S extends { $group: infer G }
              ? { $group: GroupCheck<T, G> }
              : S extends { $unwind: infer U }
                ? { $unwind: UnwindCheck<T, U> }
                : S extends { $lookup: { from: string; as: string } }
                  ? unknown
                  : S extends { $set: infer Fields }
                    ? { $set: SetCheck<T, Fields> }
                    : S extends { $addFields: infer Fields }
                      ? { $addFields: SetCheck<T, Fields> }
                      : S extends { $unset: string | readonly string[] }
                        ? unknown
                        : StageOp<S> extends KnownStage
                          ? unknown
                          : unknown;

/**
 * Call-site guard for an inferred pipeline. Each stage is intersected
 * with its check so unknown `$match` / `$sort` / `$project` / `$group`
 * fields become `never` and the argument is rejected.
 */
export type PipelineCheck<T, P extends readonly unknown[]> = P extends readonly [
  infer S,
  ...infer Rest,
]
  ? readonly [S & StageCheck<T, S>, ...PipelineCheck<ApplyStage<T, S>, Rest>]
  : P;

export type AggregateResult<T, R, P extends readonly unknown[]> = [R] extends [never]
  ? ApplyPipeline<T, P>
  : R;

export type AggregatePipeline<T, R, P extends readonly unknown[]> = [R] extends [never]
  ? P & PipelineCheck<T, P>
  : readonly Record<string, unknown>[];
