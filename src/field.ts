import type { Binary, Decimal128, Double, Int32, Long, ObjectId } from 'bson';

declare const $t: unique symbol;
declare const $r: unique symbol;
declare const $d: unique symbol;
declare const $s: unique symbol;
declare const $i: unique symbol;
declare const $e: unique symbol;
declare const $u: unique symbol;

export type FieldKind =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'enum'
  | 'array'
  | 'ref'
  | 'subdoc'
  | 'objectId'
  | 'bigint'
  | 'decimal'
  | 'binary'
  | 'json'
  | 'bson'
  | 'vector';

/**
 * A field descriptor. The phantom type parameters carry everything the
 * inference layer needs — output value type, requiredness, presence of a
 * default, subdocument shape, accepted input type, and array element input
 * type — so the runtime object stays a plain, inspectable record.
 */
export interface Field<
  T,
  Req extends boolean = false,
  Def extends boolean = false,
  Sub extends Record<string, AnyField> | never = never,
  Input = T,
  ElemInput = never,
  OnUpd extends boolean = false,
> {
  readonly [$t]: T;
  readonly [$r]: Req;
  readonly [$d]: Def;
  readonly [$s]: Sub;
  readonly [$i]: Input;
  readonly [$e]: ElemInput;
  readonly [$u]: OnUpd;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly unique?: boolean | { name?: string };
  readonly trim?: boolean;
  readonly onUpdate?: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly enumValues?: readonly string[];
  readonly elem?: AnyField;
  readonly refName?: string;
  readonly refTarget?: () => RefSource<string, unknown, Record<string, AnyField>>;
  readonly subDef?: Record<string, AnyField>;
  readonly vectorLength?: number;
}

export type AnyField = Field<any, boolean, boolean, any, any, any, boolean>;

/** A plain JSON value: no Dates, ObjectIds, or class instances, at any depth. */
export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** Any value BSON can store, as the driver hands it back. */
export type BsonValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | ObjectId
  | Decimal128
  | Long
  | Double
  | Int32
  | Binary
  | Uint8Array
  | RegExp
  | null
  | readonly BsonValue[]
  | { readonly [key: string]: BsonValue };

/** A fixed-length numeric vector (e.g. an embedding); length rides in the type. */
export type VectorValue<N extends number = number> = readonly number[] & {
  readonly __vectorLength?: N;
};

/**
 * An ObjectId branded with the name of the model it references, carrying
 * that model's document and schema types for populate inference. The
 * targets default to `unknown` / `never` for the string form of `f.ref`,
 * where the target model is known only by name. The phantom properties
 * are optional so a plain ObjectId is assignable to a `Ref` — hand-written
 * interfaces can brand fields without losing assignability from values
 * the driver hands back.
 */
export type Ref<Name extends string, Target = unknown, TargetSchema = never> = ObjectId & {
  readonly __ref?: Name;
  readonly __targetDoc?: Target;
  readonly __targetSchema?: TargetSchema;
};

/** Anything `f.ref` accepts in its model and thunk forms. `DefinedModel` satisfies this structurally. */
export interface RefSource<Name extends string, Doc, SchemaDef = never> {
  readonly name: Name;
  readonly __doc: Doc;
  readonly schemaDef: SchemaDef;
}

export interface FieldOptions<T> {
  required?: boolean;
  unique?: boolean | { name?: string };
  trim?: boolean;
  default?: T;
  /**
   * Refresh this field on every update: to its `default` when one is
   * declared, otherwise (date fields) to the current time. Date fields
   * are also stamped on insert. Makes the field optional on insert.
   */
  onUpdate?: boolean;
}

type ReqOf<O> = O extends { required: true } ? true : false;
type DefOf<O> = O extends { default: unknown } ? true : false;
type OnUpdOf<O> = O extends { onUpdate: true } ? true : false;

function makeField<
  T,
  const O = {},
  Sub extends Record<string, AnyField> | never = never,
  Input = T,
  ElemInput = never,
>(
  kind: FieldKind,
  opts?: {
    required?: boolean;
    unique?: boolean | { name?: string };
    trim?: boolean;
    default?: unknown;
    onUpdate?: boolean;
  } & O,
  extra?: Partial<Field<T, boolean, boolean, Sub, Input, ElemInput, boolean>>,
): Field<T, ReqOf<O>, DefOf<O>, Sub, Input, ElemInput, OnUpdOf<O>> {
  return {
    kind,
    required: opts?.required ?? false,
    unique: opts?.unique,
    trim: opts?.trim,
    onUpdate: opts?.onUpdate ?? false,
    hasDefault: opts !== undefined && 'default' in opts,
    defaultValue: opts?.default,
    ...extra,
  } as unknown as Field<T, ReqOf<O>, DefOf<O>, Sub, Input, ElemInput, OnUpdOf<O>>;
}

function ref<
  const Name extends string,
  Target = unknown,
  TargetSchema = never,
  const O extends FieldOptions<ObjectId> = {},
>(
  name: Name,
  opts?: O,
): Field<Ref<Name, Target, TargetSchema>, ReqOf<O>, DefOf<O>, never, ObjectId | string>;
function ref<
  const M extends RefSource<string, any, any>,
  const O extends FieldOptions<ObjectId> = {},
>(
  target: M,
  opts?: O,
): Field<Ref<M['name'], M['__doc'], M['schemaDef']>, ReqOf<O>, DefOf<O>, never, ObjectId | string>;
function ref<
  const M extends RefSource<string, any, any>,
  const O extends FieldOptions<ObjectId> = {},
>(
  target: () => M,
  opts?: O,
): Field<Ref<M['name'], M['__doc'], M['schemaDef']>, ReqOf<O>, DefOf<O>, never, ObjectId | string>;
function ref(
  target: string | RefSource<string, unknown, any> | (() => RefSource<string, unknown, any>),
  opts?: {
    required?: boolean;
    unique?: boolean | { name?: string };
    trim?: boolean;
    default?: unknown;
  },
): Field<Ref<string, unknown, never>, boolean, boolean, never, ObjectId | string> {
  if (typeof target === 'function') {
    return makeField<Ref<string, unknown, never>, {}>('ref', opts, {
      refTarget: target as () => RefSource<string, unknown, Record<string, AnyField>>,
    }) as unknown as Field<Ref<string, unknown, never>, boolean, boolean, never, ObjectId | string>;
  }
  const refName = typeof target === 'string' ? target : target.name;
  return makeField<Ref<string, unknown, never>, {}>('ref', opts, { refName }) as unknown as Field<
    Ref<string, unknown, never>,
    boolean,
    boolean,
    never,
    ObjectId | string
  >;
}

export const f = {
  string<const O extends FieldOptions<string> = {}>(opts?: O) {
    return makeField<string, O>('string', opts);
  },
  number<const O extends FieldOptions<number> = {}>(opts?: O) {
    return makeField<number, O>('number', opts);
  },
  boolean<const O extends FieldOptions<boolean> = {}>(opts?: O) {
    return makeField<boolean, O>('boolean', opts);
  },
  date<const O extends FieldOptions<Date> = {}>(opts?: O) {
    return makeField<Date, O>('date', opts);
  },
  enum<const V extends readonly string[], const O extends FieldOptions<V[number]> = {}>(
    values: V,
    opts?: O,
  ) {
    return makeField<V[number], O>('enum', opts, { enumValues: values });
  },
  array<E extends AnyField, const O extends FieldOptions<ValueOf<E>[]> = {}>(elem: E, opts?: O) {
    return makeField<ValueOf<E>[], O, never, InputOf<E>[], InputOf<E>>('array', opts, { elem });
  },
  ref,
  objectId<const O extends FieldOptions<ObjectId> = {}>(opts?: O) {
    return makeField<ObjectId, O, never, ObjectId | string>('objectId', opts);
  },
  subdoc<const S extends Record<string, AnyField>, const O extends FieldOptions<ShapeOf<S>> = {}>(
    def: S,
    opts?: O,
  ) {
    return makeField<ShapeOf<S>, O, S, InsertShape<S>>('subdoc', opts, { subDef: def });
  },
  /** BSON int64. Writes accept `bigint` or a safe-integer `number`; reads decode to `bigint`. */
  bigint<const O extends FieldOptions<bigint> = {}>(opts?: O) {
    return makeField<bigint, O, never, bigint | number>('bigint', opts);
  },
  /** BSON decimal128 for exact money-like values. Writes accept `Decimal128` or decimal text. */
  decimal<const O extends FieldOptions<Decimal128> = {}>(opts?: O) {
    return makeField<Decimal128, O, never, Decimal128 | string>('decimal', opts);
  },
  /** BSON binary data. Writes accept `Uint8Array`, `ArrayBuffer`, or `Binary`; reads decode to `Uint8Array`. */
  binary<const O extends FieldOptions<Uint8Array> = {}>(opts?: O) {
    return makeField<Uint8Array, O, never, Uint8Array | ArrayBuffer | Binary>('binary', opts);
  },
  /** A plain JSON value, validated deeply on write (no Dates/ObjectIds/class instances). */
  json<const O extends FieldOptions<JsonValue> = {}>(opts?: O) {
    return makeField<JsonValue, O>('json', opts);
  },
  /** Any BSON value, stored and read back as the driver hands it over. */
  bson<const O extends FieldOptions<BsonValue> = {}>(opts?: O) {
    return makeField<BsonValue, O>('bson', opts);
  },
  /** A fixed-length numeric vector, e.g. an embedding. Length is checked on write. */
  vector<const N extends number, const O extends FieldOptions<readonly number[]> = {}>(
    length: N,
    opts?: O,
  ) {
    return makeField<VectorValue<N>, O, never, readonly number[]>('vector', opts, {
      vectorLength: length,
    });
  },
};

// ---------- inference: one definition derives every shape ----------

export type ValueOf<F> = F extends Field<infer T, boolean, boolean, any, any, any, any> ? T : never;

export type InputOf<F> =
  F extends Field<any, boolean, boolean, infer Sub, infer I, any, any>
    ? [Sub] extends [never]
      ? I
      : InsertShape<Sub>
    : never;

type ElemInputOf<F> = F extends Field<any, boolean, boolean, any, any, infer E, any> ? E : never;

type OutReq<F> =
  F extends Field<unknown, infer R, infer D, any, any, any, any>
    ? R extends true
      ? true
      : D extends true
        ? true
        : false
    : false;

type InReq<F> =
  F extends Field<unknown, infer R, infer D, any, any, any, infer U>
    ? R extends true
      ? D extends true
        ? false
        : U extends true
          ? false
          : true
      : false
    : false;

/** The stored shape of a schema definition, without `_id`. `-readonly` strips the modifiers `const` inference adds to the definition object. */
export type ShapeOf<S extends Record<string, AnyField>> = {
  -readonly [K in keyof S as OutReq<S[K]> extends true ? K : never]: ValueOf<S[K]>;
} & {
  -readonly [K in keyof S as OutReq<S[K]> extends true ? never : K]?: ValueOf<S[K]>;
};

/** The accepted input shape of a schema definition, without `_id`. */
export type InsertShape<S extends Record<string, AnyField>> = {
  -readonly [K in keyof S as InReq<S[K]> extends true ? K : never]: InputOf<S[K]>;
} & {
  -readonly [K in keyof S as InReq<S[K]> extends true ? never : K]?: InputOf<S[K]>;
};

type WithTimestamps<T, TS extends boolean> = TS extends true
  ? T & { createdAt: Date; updatedAt: Date }
  : T;

/** The document type for a schema definition. */
export type DocOf<S extends Record<string, AnyField>, TS extends boolean = false> = WithTimestamps<
  { _id: ObjectId } & ShapeOf<S>,
  TS
>;

/** What `create` accepts. Defaults and optionals may be omitted. Ref inputs accept `ObjectId | string`. */
export type InsertOf<S extends Record<string, AnyField>> = {
  _id?: ObjectId | string;
} & InsertShape<S>;

type ArrayElemValue<F> = ValueOf<F> extends (infer E)[] ? E : never;

type WidenedInput<V> = V extends ObjectId ? ObjectId | string : V;

/**
 * `$pull` operand: the element input itself (equality pull), or — for
 * subdocument elements — a partial criteria object over the element's
 * fields, with ref fields widened to `ObjectId | string` like filters.
 */
type PullOperand<F> =
  | ElemInputOf<F>
  | (ArrayElemValue<F> extends infer E
      ? E extends object
        ? E extends ObjectId | Date | RegExp | Uint8Array | Decimal128
          ? never
          : { [K in keyof E]?: WidenedInput<E[K]> }
        : never
      : never);

/** Operand accepted by `$inc`/`$mul` for a field: numeric fields only, in the field's own numeric type. */
type NumericOperand<F> =
  ValueOf<F> extends bigint
    ? bigint | number
    : ValueOf<F> extends Decimal128
      ? Decimal128 | string | number
      : ValueOf<F> extends number
        ? number
        : never;

/** `$push` / `$addToSet` operand: one element, or `{$each: [...elements]}`. */
type EachOperand<F> = ElemInputOf<F> | { $each: ElemInputOf<F>[] };

/**
 * Typed update operators. `$inc` exists only on numeric fields;
 * `$push`/`$pull`/`$addToSet` only on arrays.
 */
export type UpdateOf<S extends Record<string, AnyField>> = {
  $set?: { [K in keyof S]?: InputOf<S[K]> };
  $setOnInsert?: { [K in keyof S]?: InputOf<S[K]> };
  $unset?: { [K in keyof S]?: 1 | '' | true };
  $inc?: {
    [K in keyof S as [NumericOperand<S[K]>] extends [never] ? never : K]?: NumericOperand<S[K]>;
  };
  $mul?: {
    [K in keyof S as [NumericOperand<S[K]>] extends [never] ? never : K]?: NumericOperand<S[K]>;
  };
  $min?: { [K in keyof S]?: InputOf<S[K]> };
  $max?: { [K in keyof S]?: InputOf<S[K]> };
  $currentDate?: {
    [K in keyof S as ValueOf<S[K]> extends Date ? K : never]?: boolean | 'date' | 'timestamp';
  };
  $pop?: { [K in keyof S as [ElemInputOf<S[K]>] extends [never] ? never : K]?: 1 | -1 };
  $push?: { [K in keyof S as [ElemInputOf<S[K]>] extends [never] ? never : K]?: EachOperand<S[K]> };
  $addToSet?: {
    [K in keyof S as [ElemInputOf<S[K]>] extends [never] ? never : K]?: EachOperand<S[K]>;
  };
  $pull?: { [K in keyof S as [ElemInputOf<S[K]>] extends [never] ? never : K]?: PullOperand<S[K]> };
};

type DocInputShape<S extends Record<string, AnyField>, TS extends boolean> = WithTimestamps<
  { _id: ObjectId | string } & { [K in keyof S]: InputOf<S[K]> },
  TS
>;

// ---------- filters: typed conditions over dotted paths ----------

type FilterLeaf =
  | Date
  | ObjectId
  | Decimal128
  | RegExp
  | Uint8Array
  | ArrayBuffer
  | ((...args: never[]) => unknown);

type UnwrapArray<V> = V extends readonly (infer E)[] ? E : V;

type FilterOperators<V> = {
  $eq?: V;
  $ne?: V;
  $gt?: V;
  $gte?: V;
  $lt?: V;
  $lte?: V;
  $in?: readonly V[];
  $nin?: readonly V[];
  $exists?: boolean;
  $regex?: RegExp | string;
  $options?: string;
  $not?: FilterCondition<V>;
  $size?: number;
};

type FilterCondition<V> =
  | V
  | RegExp
  | FilterOperators<V>
  | (V extends readonly (infer E)[]
      ?
          | E
          | (FilterOperators<E> & {
              $elemMatch?: E extends object ? FilterOfShape<E> : FilterCondition<E>;
              $all?: readonly E[];
            })
      : never);

type DottedKeysInner<T, Depth extends readonly unknown[]> = Depth['length'] extends 3
  ? never
  : T extends FilterLeaf
    ? never
    : T extends readonly (infer E)[]
      ? DottedKeysInner<E, [...Depth, 1]>
      : T extends object
        ? {
            [K in Extract<keyof T, string>]: K | `${K}.${DottedKeysInner<T[K], [...Depth, 1]>}`;
          }[Extract<keyof T, string>]
        : never;

type DottedValue<T, P extends string> = P extends `${infer H}.${infer R}`
  ? H extends keyof T
    ? DottedValue<UnwrapArray<T[H]>, R>
    : never
  : P extends keyof T
    ? T[P]
    : never;

type RootFilterOperators<T> = {
  $and?: FilterOfShape<T>[];
  $or?: FilterOfShape<T>[];
  $nor?: FilterOfShape<T>[];
  $expr?: unknown;
  $where?: unknown;
  $text?: {
    $search: string;
    $language?: string;
    $caseSensitive?: boolean;
    $diacriticSensitive?: boolean;
  };
  $comment?: string;
  $jsonSchema?: unknown;
};

type FilterOfShape<T> = {
  [K in keyof T]?: FilterCondition<T[K]>;
} & {
  [P in DottedKeysInner<T, []>]?: FilterCondition<DottedValue<T, P>>;
} & RootFilterOperators<T>;

/** A type-safe MongoDB filter over the document input shape: dotted paths up to three segments, typed operators, root operators. Ref and `_id` inputs accept `ObjectId | string`. Top-level keys are additionally guarded by `FilterKeysGuard` at call sites. */
export type FilterOf<
  S extends Record<string, AnyField>,
  TS extends boolean = false,
> = FilterOfShape<DocInputShape<S, TS>>;
