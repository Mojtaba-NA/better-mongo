// strict-mongo playground — a guided tour you can edit and rerun.
//
// Setup (once):
//   pnpm db:up
// Run:
//   pnpm run playground
//
// This script drops the `strict-mongo-playground` database and reseeds
// it on every run, so it is safe to rerun while you experiment. To poke
// at the seeded data interactively, edit scratch.ts instead
// (`pnpm run playground:scratch`) — it does not drop anything.
//
// Override the connection with STRICT_MONGO_PLAYGROUND_URI.

import { inspect } from 'node:util';
import mongoose, { Types } from 'mongoose';
import { MongoClient } from 'mongodb';
import { createPlaygroundModels } from './models.ts';

const uri =
  process.env.STRICT_MONGO_PLAYGROUND_URI ??
  'mongodb://127.0.0.1:27028/strict-mongo-playground?directConnection=true';

function show(title: string, value: unknown): void {
  console.log(`\n--- ${title} ---`);
  console.log(inspect(value, { depth: 6, colors: true, breakLength: 100 }));
}

async function attempt(title: string, fn: () => Promise<unknown>): Promise<void> {
  console.log(`\n--- ${title} ---`);
  try {
    console.log(inspect(await fn(), { depth: 6, colors: true, breakLength: 100 }));
  } catch (err) {
    console.log('rejected:', err instanceof Error ? err.message.split('\n')[0] : String(err));
  }
}

const client = new MongoClient(uri);
await client.connect();
await mongoose.connect(uri);

try {
  const db = client.db();
  const { Org, User, Parent, Child, LegacyUser } = createPlaygroundModels(db);
  await db.dropDatabase();
  await Promise.all([
    Org.ensureIndexes(),
    User.ensureIndexes(),
    Parent.ensureIndexes(),
    Child.ensureIndexes(),
  ]);

  // -- Seed -------------------------------------------------------------
  // Cyclic graph for populate: Acme is owned by Grace, Globex by Ada.
  // Note the string refs in create/$set — boundary parsing turns them
  // into ObjectIds for you.
  const acme = await Org.create({ name: 'Acme' });
  const globex = await Org.create({ name: 'Globex' });
  const ada = await User.create({
    name: '  Ada  ',
    email: 'ada@x.dev',
    age: 36,
    tags: ['a'],
    orgId: acme._id.toString(),
    address: { street: 'Main', zip: '12345', orgId: globex._id.toString() },
  });
  const grace = await User.create({
    name: 'Grace',
    email: 'grace@x.dev',
    orgId: globex._id.toString(),
    role: 'admin',
  });
  await Org.updateOne({ _id: acme._id.toString() }, { $set: { ownerId: grace._id.toString() } });
  await Org.updateOne({ _id: globex._id.toString() }, { $set: { ownerId: ada._id.toString() } });
  show('seeded', { acme: acme._id.toString(), globex: globex._id.toString() });

  // -- 1. create + read ---------------------------------------------
  // Defaults applied (role), name trimmed, timestamps present, string ref
  // stored as ObjectId. findOne returns a plain object, not a document.
  show('1. findOne (defaults, trim, timestamps)', await User.findOne({ email: 'ada@x.dev' }));

  // -- 2. validation underneath -------------------------------------------
  await attempt('2a. duplicate email (unique)', () =>
    User.create({ name: 'Ada2', email: 'ada@x.dev', orgId: acme._id.toString() }),
  );
  await attempt(
    '2b. invalid enum value (runtime cast; the compiler rejects this in your editor)',
    () =>
      User.create({
        name: 'X',
        email: 'x@x.dev',
        orgId: acme._id.toString(),
        role: 'superadmin',
      } as never),
  );

  // -- 3. projections ------------------------------------------------------
  show(
    '3a. select inclusion { _id: 0, name: 1 }',
    await User.find({}, { select: { _id: 0, name: 1 } }),
  );
  show(
    '3b. select exclusion { _id: 0, age: 0 } (keys only)',
    (await User.find({}, { select: { _id: 0, age: 0 } })).map((u) => Object.keys(u)),
  );

  // -- 4. typed updates -----------------------------------------------------
  await User.updateOne(
    { email: 'ada@x.dev' },
    { $inc: { age: 1 }, $set: { name: 'Ada Lovelace' }, $push: { tags: 'b' } },
  );
  show('4. after $inc/$set/$push', await User.findOne({ email: 'ada@x.dev' }));

  // -- 5. populate, schema-declared -----------------------------------------
  // Native Mongoose items. orgId names no model: the schema declared it
  // with f.ref(Org). ownerId crosses the string-form edge, so its target
  // type is unknown here — populated shallowly, nothing deeper is typed
  // (the facade in section 8 shows the fully-typed cycle via interfaces).
  show(
    '5. populate with nested select',
    await User.findOne(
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
    ),
  );
  show(
    '5b. single-item populate (full target document)',
    await User.findOne({ email: 'grace@x.dev' }, { populate: { path: 'orgId' } }),
  );
  show(
    '5c. dotted path into a subdocument ref',
    await User.findOne(
      { email: 'ada@x.dev' },
      { populate: [{ path: 'address.orgId', select: { _id: 0, name: 1 } }] },
    ),
  );

  // -- 6. missing populate target -> null -----------------------------------
  const dangling = await Org.create({ name: 'Dangling', ownerId: new Types.ObjectId().toString() });
  await User.create({ name: 'Dangler', email: 'dangler@x.dev', orgId: dangling._id.toString() });
  show(
    '6. dangling ownerId populates to null',
    await User.findOne(
      { email: 'dangler@x.dev' },
      { populate: [{ path: 'orgId', populate: [{ path: 'ownerId' }] }] },
    ),
  );

  // -- 7. thunked forward ref -------------------------------------------------
  const kid = await Child.create({ name: 'Kid' });
  await Parent.create({ name: 'Dad', childId: kid._id.toString() });
  show(
    '7. f.ref(() => Child) populated through the lazy thunk',
    await Parent.findOne({ name: 'Dad' }, { populate: [{ path: 'childId' }] }),
  );

  // -- 8. typedModel facade -----------------------------------------------------
  // Branded interface refs make facade populate fully typed — cycles too.
  await LegacyUser.create({ name: 'Lin', email: 'lin@x.dev', orgId: acme._id });
  show(
    '8. facade populate, two levels through branded interfaces',
    await LegacyUser.findOne(
      { email: 'lin@x.dev' },
      {
        populate: [
          {
            path: 'orgId',
            select: { _id: 0, name: 1, ownerId: 1 },
            populate: [{ path: 'ownerId', select: { _id: 0, name: 1 } }],
          },
        ],
      },
    ),
  );

  // -- 9. counts ------------------------------------------------------------------
  console.log(
    `\n--- 9. counts ---\nusers=${await User.countDocuments()} orgs=${await Org.countDocuments()}`,
  );

  // -- 10. streaming reads -------------------------------------------------------
  // findCursor takes the same opts as find but yields plain docs lazily,
  // one at a time. Breaking out of the loop releases the cursor.
  const streamed: string[] = [];
  for await (const user of User.findCursor(
    {},
    { select: { _id: 0, name: 1 }, sort: { name: 1 } },
  )) {
    streamed.push(user.name ?? 'missing');
  }
  show('10. findCursor', streamed);

  console.log('\nDone. Edit playground/scratch.ts to experiment against this same database.');
} finally {
  await mongoose.disconnect();
  await client.close();
}
