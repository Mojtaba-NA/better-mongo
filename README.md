# strict-mongo

Typesafe, schema-first layer over MongoDB. Define your schema once as values — documents, inserts, updates, filters, and reads are all derived from that single definition.

The core is driver-agnostic: `defineModel` works against any object with the official driver's `Collection` shape, and depends on no driver package itself. Pass `db.collection(name)` and you're done.

No decorators. No tsconfig flags. No codegen.

## Install

```bash
npm install strict-mongo mongodb
```

`mongodb` is an optional peer — you need it for a real connection, but the core itself only depends on `bson` (for `ObjectId`) and will happily run against any collection-shaped object, including test fakes. Already on Mongoose? The `typedModel` facade lives at `strict-mongo/mongoose` (see below). TypeScript 7.1 is an optional peer for `.agg` files, `strict-mongo-check`, and the editor extension.

```bash
npm install -D typescript@7.1
```

## Quick start

```ts
import { MongoClient } from 'mongodb';
import { defineModel, f } from 'strict-mongo';

const client = new MongoClient(process.env.MONGODB_URI!);
await client.connect();
const db = client.db('app');

const Org = defineModel(
  'Org',
  {
    name: f.string({ required: true }),
    ownerId: f.ref('User'), // string ref: closes a cycle (see "Refs")
  },
  { collection: db.collection('orgs') },
);

const User = defineModel(
  'User',
  {
    name: f.string({ required: true, trim: true }),
    email: f.string({ required: true, unique: true }),
    age: f.number(),
    role: f.enum(['admin', 'member'], { default: 'member' }),
    tags: f.array(f.string()),
    orgId: f.ref(Org, { required: true }),
    address: f.subdoc({
      street: f.string({ required: true }),
      zip: f.string(),
    }),
  },
  { collection: db.collection('users'), timestamps: true },
);

await User.ensureIndexes(); // creates the unique email index; call once at startup

// `role` has a default and `age` is optional, so neither is needed here.
// Ref fields accept an ObjectId or a string; strings are parsed for you.
await User.create({
  name: 'Ada',
  email: 'ada@x.dev',
  orgId: '507f1f77bcf86cd799439011',
});
```

The compiler catches the usual mistakes for you: missing required fields, wrong primitive types (including in subdocuments and filters), invalid enum values, unknown fields, `$inc` on a string, `$push` on a non-array, and assigning one model's ref to another model's field. Inserts are also validated, defaulted, and trimmed at runtime from the same definition — invalid writes never reach the database.

## Reads, projections, and updates

```ts
// Reads return plain objects, never hydrated documents.
const users = await User.find({}, { select: { _id: 0, name: 1, email: 1 } });
// users[0].name -> string | undefined
// users[0].age  -> compile error (not selected)

const ada = await User.findOne({ email: 'ada@x.dev' });

await User.updateOne({ email: 'ada@x.dev' }, { $inc: { age: 1 }, $push: { tags: 'new' } });

await User.countDocuments({ role: 'admin' });

// `find`/`findOne` also accept `sort` (dotted paths, `1`/`-1`/`'asc'`/`'desc'`),
// `skip`, and `limit`.
await User.find({}, { sort: { age: -1 }, skip: 10, limit: 10 });
```

`select` accepts Mongoose-style projections over dotted paths (`{ 'address.street': 1 }`, `{ tags: { $slice: 2 } }`) and the result type is narrowed to match — reading an excluded or unselected field is a compile error. Updates support `$set`, `$setOnInsert`, `$unset`, `$inc`, `$mul`, `$min`, `$max`, `$currentDate`, `$pop`, `$push`, `$pull`, and `$addToSet` (including `$each`), each typed against your schema. `insertMany`, `updateMany`, `deleteMany`, `exists`, and `estimatedDocumentCount` follow the same typing; `updateOne`/`updateMany` accept `{ upsert: true }`. `findOneAndUpdate` returns the plain document snapshot (prior by default, updated with `{ returnDocument: 'after' }`) or `null`, with the same `select`/`populate` typing as the reads; `findOneAndDelete` likewise returns the deleted plain document or `null`; `distinct('role')` returns typed values. `upsert(filter, { create, update })` inserts `create` when nothing matches and otherwise applies `update`, returning the after-image; `firstOrThrow` is `findOne` that throws on a miss. `aggregate(stages)` infers the result row type from the common stages (see [Aggregation](#aggregation)); pass `aggregate<R>(stages)` to assert the row type and skip stage checking. On variants a discriminator `$match` is prepended. `findCursor(filter, opts)` streams matching plain documents as an async iterable with the same `select`/`populate`/`sort` typing as `find` — breaking out of the loop or calling `cursor.close()` releases the cursor. Every method accepts `{ session }` for transactions.

All methods return plain objects — `create` and `insertMany` included. There are no hydrated documents; when you need the raw driver surface beyond `aggregate()` (bulk operations, the collection itself), use `User.collection`.

## Populate

Populate items are plain Mongoose-shaped objects — `{ path, select, populate, match, ... }` — with editor completion at every level. Because `f.ref(Org)` declared the target in the schema, items name no model:

```ts
const user = await User.findOne(
  { email: 'ada@x.dev' },
  {
    populate: [
      {
        path: 'orgId',
        select: { _id: 0, name: 1, ownerId: 1 },
        populate: [{ path: 'ownerId' }],
      },
    ],
  },
);

user?.orgId?.name; // string
```

Populate is implemented by strict-mongo itself: ids are collected across the result set and fetched from the target collection in one query per path and level.

- `path` completes over every ref path in the document, including dotted paths into subdocuments (`address.orgId`). Populating a non-ref field is a compile error.
- `select` and nested `populate` are cross-checked: populating a path your `select` excludes is a compile error.
- A populated single ref is the target document or `null` if missing; array refs populate to arrays.
- Nesting is capped at four levels by design.
- Reverse populate goes the other way: `{ path: 'posts', foreignField: 'authorId', model: Post }` attaches the target documents whose `foreignField` equals this document's `localField` (default `_id`) at a virtual `path` that isn't stored — so a `User` can populate its `posts` even though the ids live on the posts. `justOne: true` attaches a single document or `null`; `select` and `match` work as usual, and the attached type derives from `model`.

## Refs

- `f.ref(Model)` — carries the target type; populate through it is fully typed.
- `f.ref(() => Model)` — lazy thunk for a one-directional forward reference; still fully typed.
- `f.ref('ModelName')` — string form, for the edge that closes a cycle. Populate through it works (resolved by name at runtime), but the target type is `unknown`.

On reads, ref fields are branded (`Ref<'Org'>`), so a ref for one model can't be assigned to another model's field.

## Field types, schema sync, and variants

Beyond `string`/`number`/`boolean`/`date`/`enum`/`array`/`subdoc`/`objectId`/`ref`, the `f` namespace covers the rest of the BSON set, with boundary conversion on write and decode on read:

- `f.bigint()` — BSON int64. Writes accept `bigint` or an integer `number`; reads decode back to `bigint`.
- `f.decimal()` — BSON decimal128 for exact money-like values. Writes accept `Decimal128` (re-exported from the package) or decimal text.
- `f.binary()` — writes accept `Uint8Array`, `ArrayBuffer`, or `Binary`; reads decode to `Uint8Array`.
- `f.json()` — plain JSON values, validated deeply on write (no `Date`s, ObjectIds, or class instances at any depth). `f.bson()` — any BSON value, passthrough.
- `f.vector(n)` — fixed-length `number[]` (e.g. embeddings); the length rides in the type and is checked on write.

Any field can take `onUpdate: true` to refresh on every update — to its `default` when it has one, otherwise (date fields) to the current time; such date fields are also stamped on insert. Model-level `timestamps: true` remains the simple all-in-one switch.

Indexes and validation can be pushed to the server, not just enforced in your process. `defineModel` accepts an `indexes` option — `{ keys, options }` entries with compound/descending keys, TTL (`expireAfterSeconds`), partial filters, collation, text weights, wildcard `'$**'`, and names — and `unique` fields accept `{ name }`. `ensureIndexes()` creates them all. `toJsonSchema()` (also exported standalone) generates the `$jsonSchema` validator for the schema, and `syncSchema()` applies the indexes plus that validator via `collMod` (creating the collection with the validator when it doesn't exist yet), so even raw-driver writes are checked. It needs a command runner: a real driver collection's `db.command` is used automatically, or pass `{ command }` yourself.

For single-collection polymorphism, pass `discriminator: 'kind'` to `defineModel` and derive variants with `Post.variant('article', { summary: f.string({ required: true }) })`. Variant models share the collection, stamp the discriminator on create (it's optional on insert), and scope every read, write, and count to their variant; the base model sees all documents (`Post.variant(...)` on a model without a discriminator is a type error).

## Existing Mongoose models

`typedModel` adds the same typed helpers to a Mongoose model you already have — no schema rewrite. It lives in its own entry point so the core stays Mongoose-free:

```ts
import { model, Schema, type Types } from 'mongoose';
import { typedModel, type Ref } from 'strict-mongo/mongoose';

interface OrgDoc {
  _id: Types.ObjectId;
  name: string;
}

interface UserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  orgId?: Ref<'Org', OrgDoc>; // brand refs to enable typed populate
}

const UserModel = model<UserDoc>('User', new Schema<UserDoc>({ name: String, email: String }));
const User = typedModel(UserModel);

await User.create({ name: 'Ada', email: 'ada@x.dev' });
```

Note the trade-off: with `typedModel` your interface and schema are two definitions that can drift. `defineModel` removes the drift; use the facade as a ramp.

## Aggregation

One walker owns pipeline types. It starts from the model schema and applies each stage left to right: `$match` and `$sort` keep the shape, `$group` / `$project` / `$lookup` / `$unwind` rewrite it, and unknown fields become errors. Inline `aggregate([...])` and `.agg` files are two front ends over that walker.

### Inline pipelines

```ts
const rows = await User.aggregate([
  { $match: { age: { $gte: 18 } } },
  { $group: { _id: '$role', n: { $sum: 1 }, avgAge: { $avg: '$age' } } },
  { $sort: { n: -1 } },
]);
// { _id: 'admin' | 'member'; n: number; avgAge: number }[]
```

`tsc` infers `$match`, `$sort`, `$limit`, `$skip`, `$count`, `$project`, `$group`, `$unwind`, `$lookup`, `$set` / `$addFields`, and `$unset`. Unknown `$match` / `$sort` / `$project` / `$group` fields fail at the call site. Use `aggregate<R>(stages)` when you want to assert the row type yourself.

Walker-depth checking of the same inline calls — `$cond`, `$map`, `$facet`, `$lookup` result shapes — uses the TypeScript 7.1 API:

```bash
npx strict-mongo-check --project tsconfig.json
```

The unpacked editor extension lives in `plugin/vscode`. After `pnpm run build` (or installing the package), load that folder with **Extensions: Install from Location…**, then **Developer: Restart Extension Host**. It reports diagnostics, hover result types, and completions inside `model.aggregate([...])`. TypeScript 7.1 is required. Details are in `plugin/README.md`.

### `.agg` files

When the result type depends on expressions or nested pipelines, put the pipeline in a `.agg` file. The TypeScript 7.1 content mapper runs the walker and emits a typed module.

```json
{
  "model": "User",
  "pipeline": [
    { "$match": { "age": { "$gte": 18 } } },
    {
      "$lookup": {
        "from": "orgs",
        "localField": "orgId",
        "foreignField": "_id",
        "as": "org"
      }
    },
    { "$unwind": "$org" },
    {
      "$project": {
        "name": 1,
        "orgName": "$org.name",
        "label": { "$cond": [{ "$gte": ["$age", 18] }, "adult", "minor"] }
      }
    }
  ]
}
```

Point `contentMappers` at the package and a module that exports your `defineModel` models. Paths are resolved from the tsconfig directory. Stub collections are enough for typecheck.

```json
{
  "contentMappers": [
    {
      "package": "strict-mongo",
      "options": { "modelsModule": "./models.ts" }
    }
  ]
}
```

```bash
tsc --noEmit --runExternalCode
node --import strict-mongo/register main.ts
```

```ts
import adults from './adults.agg';

const rows = await adults.run(User);
const first = rows[0];
first?.orgName; // string
first?.label; // 'adult' | 'minor'
```

`$lookup.from` accepts the MongoDB collection name (`orgs`) or the model name (`Org`). `aggregate()` rewrites model names to collection names before the driver runs.

Use inline pipelines for ordinary application code. Use a `.agg` file when `tsc` should type `$cond`, `$map`, `$facet`, or a full `$lookup` result.

## Escape hatches

- `User.collection` — the exact collection object you passed in (the real driver `Collection` in most setups).
- `User.schemaDef` — your original definition.
- `strict-mongo/mongoose` — the `typedModel` facade for existing Mongoose models.

## Limitations

- Filter keys are strict at the top level; dotted filter paths are capped at three segments.
- `$pull` on subdocument arrays takes equality criteria, not operator expressions.
- Validation runs on `create`/`insertMany` (required, types, enums, trim, defaults). Updates are enforced by the types, not re-validated at runtime. `unique: true` fields become indexes only after `ensureIndexes()` (or `syncSchema()`).
- Returns are plain objects, so there are no hydrated-document helpers (`doc.save()`, instance methods, virtuals, middleware) — by design. Use `User.collection` for raw driver operations beyond the typed surface.
- Populate through a string-form ref (`f.ref('User')`) is shallow-typed (`unknown` target).
- `aggregate()` results are raw driver values — no schema decode, so `bigint`/`binary` fields stay `Long`/`Binary` there. `tsc` infers the common inline stages; the walker, the CLI, the editor extension, and `.agg` files go further (`$cond`, `$map`, `$facet`, `$lookup` result shapes). `aggregate<R>()` remains the escape hatch. On the Mongoose facade, reverse populate is post-processed at the top level only.
- `syncSchema()` belongs on the base model; it throws when called on a variant.
- `_id` is always an `ObjectId`.

## Development

Tests and the playground run against a local MongoDB Atlas Local deployment from `docker-compose.yml`:

```bash
pnpm db:up                      # Atlas Local 8.3 on 127.0.0.1:27028 (waits for healthy)
pnpm test                       # unit + type tests (no database needed)
pnpm run test:integration       # against the compose MongoDB
pnpm run playground             # guided tour, reseeds its own database
pnpm db:down                    # stop the container (data kept in a volume)
```

Defaults point at `mongodb://127.0.0.1:27028/?directConnection=true`; override with `STRICT_MONGO_TEST_URI` / `STRICT_MONGO_PLAYGROUND_URI`. Atlas Local is a single-node replica set, so transactions work on that same port.

## License

MIT
