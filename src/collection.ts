import type { FindCursor } from './projected.ts';

/**
 * An opaque transaction/session handle, passed straight through to the
 * underlying driver. The official driver's `ClientSession` satisfies it.
 */
export type SessionLike = object;

export interface FindOptionsLike {
  projection?: Record<string, unknown> | undefined;
  sort?: string | Record<string, 1 | -1 | string> | [string, 1 | -1 | string][] | undefined;
  skip?: number | undefined;
  limit?: number | undefined;
  session?: SessionLike | undefined;
}

export interface UpdateOptionsLike {
  upsert?: boolean | undefined;
  session?: SessionLike | undefined;
}

export interface UpdateResultLike {
  acknowledged?: boolean;
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
  upsertedId: unknown;
}

export interface DeleteResultLike {
  acknowledged?: boolean;
  deletedCount: number;
}

/**
 * The slice of a driver `Db` handle `syncSchema` relies on to run
 * `collMod`/`create` commands. The official driver's `Collection` exposes
 * it as `collection.db`.
 */
export interface DbLike {
  command(cmd: Record<string, unknown>, opts?: { session?: SessionLike }): Promise<unknown>;
}

/**
 * The structural surface `defineModel` needs from a MongoDB collection.
 * The official driver's `Collection` satisfies this directly, so users
 * pass `db.collection(name)` with no adapter; tests or alternative
 * drivers can supply any object with the same shape.
 */
export interface CollectionLike<Doc = any> {
  readonly collectionName: string;
  insertOne(doc: Doc, opts?: { session?: SessionLike }): Promise<{ insertedId: unknown }>;
  insertMany(
    docs: Doc[],
    opts?: { session?: SessionLike },
  ): Promise<{ insertedIds: Record<number, unknown> }>;
  // `AsyncIterable<any>` (not `AsyncIterable<Doc>`): an untyped driver
  // collection's cursor is not assignable to `AsyncIterable<Doc>` under
  // `exactOptionalPropertyTypes`; results are cast at the model layer.
  find(filter?: Record<string, unknown>, opts?: FindOptionsLike): AsyncIterable<any>;
  findOne(filter?: Record<string, unknown>, opts?: FindOptionsLike): Promise<Doc | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    opts?: UpdateOptionsLike,
  ): Promise<UpdateResultLike>;
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    opts?: UpdateOptionsLike,
  ): Promise<UpdateResultLike>;
  /**
   * The findOneAnd* pair is typed loosely (record params, `any` result)
   * because the official driver's overload families — including
   * `includeResultMetadata` variants returning metadata wrappers — do not
   * structurally assign to narrower signatures for untyped collections.
   * `defineModel` casts results at its boundary, so the looseness here
   * costs no safety at the model surface.
   */
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ): Promise<any>;
  findOneAndDelete(filter: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
  deleteOne(
    filter: Record<string, unknown>,
    opts?: { session?: SessionLike },
  ): Promise<DeleteResultLike>;
  deleteMany(
    filter: Record<string, unknown>,
    opts?: { session?: SessionLike },
  ): Promise<DeleteResultLike>;
  countDocuments(
    filter?: Record<string, unknown>,
    opts?: { session?: SessionLike },
  ): Promise<number>;
  estimatedDocumentCount(opts?: { session?: SessionLike }): Promise<number>;
  distinct(
    path: string,
    filter?: Record<string, unknown>,
    opts?: { session?: SessionLike },
  ): Promise<unknown[]>;
  createIndex?(spec: Record<string, any>, opts?: Record<string, unknown>): Promise<unknown>;
  aggregate?(
    pipeline: Record<string, unknown>[],
    opts?: { session?: SessionLike },
  ): AsyncIterable<any>;
  readonly db?: DbLike | undefined;
}

/** The slice of a driver cursor `toFindCursor` relies on. */
export type CursorLike = AsyncIterable<unknown> & { close(): Promise<void> };

/**
 * Wrap a driver cursor as a FindCursor of plain documents. The underlying
 * cursor is closed when iteration finishes, breaks early, or `close()` is
 * called. Documents a hydrated driver would return are flattened via
 * `toObject()` when present, so results are always plain objects.
 */
export function toFindCursor<T>(cursor: CursorLike): FindCursor<T> {
  let closed = false;
  const close = async (): Promise<void> => {
    closed = true;
    try {
      await cursor.close();
    } catch {
      // A driver cursor may have no native cursor to close before iteration starts.
    }
  };
  return {
    [Symbol.asyncIterator]() {
      return (async function* () {
        try {
          if (closed) return;
          for await (const doc of cursor) {
            yield (
              doc !== null &&
              typeof doc === 'object' &&
              typeof (doc as { toObject?: unknown }).toObject === 'function'
                ? (doc as { toObject(): unknown }).toObject()
                : doc
            ) as T;
          }
        } finally {
          await close();
        }
      })();
    },
    close,
  };
}
