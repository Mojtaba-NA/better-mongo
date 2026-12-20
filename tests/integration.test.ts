import mongoose, { Schema, Types, model, type Model } from 'mongoose';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineModel, f, type Ref } from '../src/index.js';
import { typedModel } from '../src/mongoose.js';

const uri =
  process.env.STRICT_MONGO_TEST_URI ??
  'mongodb://127.0.0.1:27028/strict-mongo-test?directConnection=true';

const client = new MongoClient(uri);
const db = client.db();

const Org = defineModel(
  'IntOrg',
  {
    name: f.string({ required: true }),
    // String-form back-reference closes the cycle. Populate through it is
    // shallow-typed (target unknown at the definition site).
    ownerId: f.ref('IntUser'),
  },
  { collection: db.collection('intorgs') },
);

const User = defineModel(
  'IntUser',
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
      orgId: f.ref(Org),
    }),
  },
  { timestamps: true, collection: db.collection('intusers') },
);

// One-directional forward reference: Parent is defined before Child
// exists, so its ref is a lazy thunk; Child's back edge stays string-form.
const Parent = defineModel(
  'IntParent',
  {
    name: f.string({ required: true }),
    childId: f.ref(() => Child),
  },
  { collection: db.collection('intparents') },
);
const Child = defineModel(
  'IntChild',
  {
    name: f.string({ required: true }),
    parentId: f.ref('IntParent'),
  },
  { collection: db.collection('intchildren') },
);

// Array-of-subdocuments model for `$pull` criteria runtime coverage.
const Post = defineModel(
  'IntPost',
  {
    title: f.string({ required: true }),
    comments: f.array(
      f.subdoc({
        body: f.string({ required: true }),
        authorId: f.ref(User),
      }),
    ),
  },
  { collection: db.collection('intposts') },
);

interface LegacyOrgDoc {
  _id: Types.ObjectId;
  name: string;
  ownerId?: Ref<'IntUser', LegacyUserDoc>;
}

interface LegacyUserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  orgId?: Ref<'IntOrg', LegacyOrgDoc>;
}

const LegacyUserModel: Model<LegacyUserDoc> = model<LegacyUserDoc>(
  'IntLegacyUser',
  new Schema<LegacyUserDoc>({
    name: { type: String, required: true },
    email: { type: String, required: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'IntOrg' },
  }),
);
// Mongoose-side registrations over the same collections the driver-based
// models write to, so facade populate can resolve refs by model name.
model(
  'IntOrg',
  new Schema({ name: String, ownerId: { type: Schema.Types.ObjectId, ref: 'IntUser' } }),
  'intorgs',
);
model(
  'IntUser',
  new Schema({
    name: String,
    email: String,
    orgId: { type: Schema.Types.ObjectId, ref: 'IntOrg' },
  }),
  'intusers',
);
const LegacyUser = typedModel(LegacyUserModel);

let orgIdStr = '';
let org2IdStr = '';

describe('strict-mongo against real MongoDB', () => {
  beforeAll(async () => {
    await client.connect();
    await mongoose.connect(uri);
    await db.dropDatabase();
    await Promise.all([
      Org.ensureIndexes(),
      User.ensureIndexes(),
      Post.ensureIndexes(),
      Parent.ensureIndexes(),
      Child.ensureIndexes(),
      LegacyUserModel.init(),
    ]);

    const org = await Org.create({ name: 'Acme' });
    const org2 = await Org.create({ name: 'Globex' });
    orgIdStr = org._id.toString();
    org2IdStr = org2._id.toString();

    const adaDoc = await User.create({
      name: '  Ada  ',
      email: 'ada@x.dev',
      age: 36,
      tags: ['a'],
      orgId: orgIdStr,
      address: { street: 'Main', zip: '12345' },
    });
    const graceDoc = await User.create({
      name: 'Grace',
      email: 'grace@x.dev',
      orgId: org2._id.toString(),
      role: 'admin',
    });
    // Cyclic graph for populate: Acme is owned by Grace, Globex by Ada.
    await Org.updateOne(
      { _id: org._id.toString() },
      { $set: { ownerId: graceDoc._id.toString() } },
    );
    await Org.updateOne({ _id: org2._id.toString() }, { $set: { ownerId: adaDoc._id.toString() } });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await client.close();
  });

  it('rejects invalid writes through Mongoose validation underneath', async () => {
    await expect(
      User.create({ name: 'Ada2', email: 'ada@x.dev', orgId: orgIdStr }),
    ).rejects.toThrow(/E11000/);
    await expect(User.create({ email: 'x@x.dev', orgId: orgIdStr } as never)).rejects.toThrow();
    await expect(
      User.create({ name: 'X', email: 'x@x.dev', orgId: orgIdStr, role: 'superadmin' } as never),
    ).rejects.toThrow();
    await expect(
      User.create({ name: 'X', email: 'x@x.dev', orgId: orgIdStr, age: 'old' } as never),
    ).rejects.toThrow();
    await expect(
      User.create({ name: 'X', email: 'x@x.dev', orgId: orgIdStr, address: {} } as never),
    ).rejects.toThrow();
    await expect(User.countDocuments()).resolves.toBe(2);
  });

  it('findOne returns a plain object with defaults, timestamps, and ObjectId refs', async () => {
    const ada = await User.findOne({ email: 'ada@x.dev' });
    expect(ada).not.toBeNull();
    expect(ada?.name).toBe('Ada');
    expect(ada?.role).toBe('member');
    expect(ada?.tags).toEqual(['a']);
    expect(ada?.address?.street).toBe('Main');
    expect(ada?.createdAt).toBeInstanceOf(Date);
    expect(ada?.orgId).toBeInstanceOf(Types.ObjectId);
    expect(ada?.orgId.toString()).toBe(orgIdStr);
    expect(Object.getPrototypeOf(ada)).toBe(Object.prototype);
    expect(typeof (ada as { save?: unknown } | null)?.save).toBe('undefined');
  });

  it('findOne parses string ref filters and reports misses as null', async () => {
    const byOrg = await User.findOne({ orgId: orgIdStr });
    expect(byOrg?.email).toBe('ada@x.dev');
    await expect(User.findOne({ email: 'nobody@x.dev' })).resolves.toBeNull();
  });

  it('find projection returns only selected fields', async () => {
    const projected = await User.find({}, { select: { name: 1 } });
    expect(projected).toHaveLength(2);
    // Inclusion keeps _id by default, matching Mongoose behavior.
    expect(Object.keys(projected[0] ?? {}).sort()).toEqual(['_id', 'name']);
    // Compile-time proof lives in types.test-d.ts. Reading .age here is a type error by design.
    expect((projected[0] as unknown as { age?: number })?.age).toBeUndefined();

    const noId = await User.find({}, { select: { _id: 0, name: 1 } });
    expect(Object.keys(noId[0] ?? {})).toEqual(['name']);

    const excluded = await User.findOne({}, { select: { _id: 0, age: 0 } });
    expect(excluded?.name).toBe('Ada');
    expect((excluded as unknown as { age?: number })?.age).toBeUndefined();
  });

  it('find applies typed operator filters', async () => {
    await expect(User.find({ age: { $gte: 30 } })).resolves.toHaveLength(1);
    await expect(User.find({ age: { $gte: 40 } })).resolves.toHaveLength(0);
  });

  it('findCursor streams matches in sort order as plain objects', async () => {
    const names: string[] = [];
    for await (const user of User.findCursor({}, { sort: { name: 1 } })) {
      names.push(user.name);
      expect(Object.getPrototypeOf(user)).toBe(Object.prototype);
      expect(typeof (user as unknown as { save?: unknown }).save).toBe('undefined');
    }
    expect(names).toEqual(['Ada', 'Grace']);
  });

  it('findCursor applies select projections and populate', async () => {
    const picked: string[] = [];
    for await (const user of User.findCursor(
      {},
      { select: { _id: 0, name: 1 }, sort: { name: 1 } },
    )) {
      picked.push(user.name ?? 'missing');
      expect(Object.keys(user)).toEqual(['name']);
    }
    expect(picked).toEqual(['Ada', 'Grace']);

    const orgs: unknown[] = [];
    for await (const user of User.findCursor(
      { email: 'ada@x.dev' },
      { populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }] },
    )) {
      orgs.push(user.orgId);
    }
    expect(orgs).toHaveLength(1);
    expect((orgs[0] as { name?: string } | null)?.name).toBe('Acme');
  });

  it('findCursor stops cleanly on early break and on close()', async () => {
    const seen: string[] = [];
    for await (const user of User.findCursor({}, { sort: { name: 1 } })) {
      seen.push(user.name);
      break;
    }
    expect(seen).toEqual(['Ada']);

    const cursor = User.findCursor({});
    await cursor.close();
    const afterClose: string[] = [];
    for await (const user of cursor) {
      afterClose.push(user.name);
    }
    expect(afterClose).toEqual([]);
  });

  it('updateOne persists $set, $inc, and $push, and parses string refs in $set', async () => {
    const upd = await User.updateOne(
      { email: 'ada@x.dev' },
      { $inc: { age: 1 }, $set: { name: 'Ada Lovelace' }, $push: { tags: 'b' } },
    );
    expect((upd as { modifiedCount?: number }).modifiedCount).toBe(1);

    const afterUpd = await User.findOne({ email: 'ada@x.dev' });
    expect(afterUpd?.age).toBe(37);
    expect(afterUpd?.name).toBe('Ada Lovelace');
    expect(afterUpd?.tags).toEqual(['a', 'b']);

    await User.updateOne({ email: 'ada@x.dev' }, { $set: { orgId: org2IdStr } });
    const afterRefUpd = await User.findOne({ email: 'ada@x.dev' });
    expect(afterRefUpd?.orgId.toString()).toBe(org2IdStr);

    // $addToSet deduplicates, $push accepts $each, $pull removes by value, $unset clears.
    await User.updateOne({ email: 'ada@x.dev' }, { $addToSet: { tags: 'b' } });
    await User.updateOne({ email: 'ada@x.dev' }, { $addToSet: { tags: 'c' } });
    await User.updateOne({ email: 'ada@x.dev' }, { $push: { tags: { $each: ['d', 'e'] } } });
    await User.updateOne({ email: 'ada@x.dev' }, { $pull: { tags: 'a' } });
    await User.updateOne({ email: 'ada@x.dev' }, { $unset: { age: 1 } });
    const afterOps = await User.findOne({ email: 'ada@x.dev' });
    expect(afterOps?.tags).toEqual(['b', 'c', 'd', 'e']);
    expect(afterOps?.age).toBeUndefined();
  });

  it('$pull matches subdocument criteria and parses string refs in array operators', async () => {
    const ada = await User.findOne({ email: 'ada@x.dev' });
    const grace = await User.findOne({ email: 'grace@x.dev' });
    if (ada === null || grace === null) throw new Error('seeded users missing');
    const post = await Post.create({
      title: 'Hello',
      comments: [
        { body: 'keep', authorId: grace._id.toString() },
        { body: 'drop-1', authorId: ada._id.toString() },
        { body: 'drop-2', authorId: ada._id.toString() },
      ],
    });

    await Post.updateOne(
      { _id: post._id },
      { $pull: { comments: { authorId: ada._id.toString() } } },
    );
    const after = await Post.findOne({ _id: post._id });
    expect(after?.comments?.map((c) => c.body)).toEqual(['keep']);

    await Post.updateOne({ _id: post._id }, { $pull: { comments: { body: 'keep' } } });
    const emptied = await Post.findOne({ _id: post._id });
    expect(emptied?.comments).toEqual([]);
  });

  it('populate resolves typed relations and dotted subdoc paths', async () => {
    // Native Mongoose items. orgId's target is declared in the schema via
    // f.ref(Org); ownerId crosses the string-form edge, so its populated
    // type is unknown beyond this level (asserted through a cast).
    const deep = await User.findOne(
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
    expect(deep?.orgId?.name).toBe('Globex');
    const level2 = deep?.orgId?.ownerId as { name: string } | null | undefined;
    expect(level2?.name).toBe('Ada Lovelace');

    // The full four-level chain still resolves at runtime through the
    // schema refs; types stop at the string-form edge, hence the cast.
    const runtimeDeep = await User.findOne(
      { email: 'ada@x.dev' },
      {
        populate: [
          {
            path: 'orgId',
            select: { _id: 0, name: 1, ownerId: 1 },
            populate: [
              {
                path: 'ownerId',
                select: { _id: 0, name: 1, orgId: 1 },
                populate: [
                  {
                    path: 'orgId',
                    select: { _id: 0, name: 1, ownerId: 1 },
                    populate: [{ path: 'ownerId', select: { _id: 0, name: 1 } }],
                  },
                ],
              },
            ],
          },
        ] as never,
      },
    );
    const rd = runtimeDeep as unknown as {
      orgId?: { ownerId?: { orgId?: { ownerId?: { name?: string } | null } | null } | null } | null;
    } | null;
    expect(rd?.orgId?.ownerId?.orgId?.ownerId?.name).toBe('Ada Lovelace');

    const combined = await User.findOne(
      { email: 'ada@x.dev' },
      {
        select: { _id: 0, name: 1, orgId: 1 },
        populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }],
      },
    );
    expect(Object.keys(combined ?? {}).sort()).toEqual(['name', 'orgId']);
    expect(combined?.orgId?.name).toBe('Globex');

    // Dotted path into a subdocument ref.
    await User.updateOne(
      { email: 'ada@x.dev' },
      { $set: { address: { street: 'Main', zip: '12345', orgId: orgIdStr } } },
    );
    const subdoc = await User.findOne(
      { email: 'ada@x.dev' },
      { populate: [{ path: 'address.orgId', select: { _id: 0, name: 1 } }] },
    );
    expect(subdoc?.address?.orgId?.name).toBe('Acme');

    // Both refs are declared in the schema definitions, which is what
    // populate resolves through when an item names no model.
    expect(Org.schemaDef.ownerId?.refName).toBe('IntUser');
    expect(User.schemaDef.orgId?.refName).toBe('IntOrg');
  });

  it('populate yields null for missing targets and accepts shorthand entries', async () => {
    const emptyOrg = await Org.create({ name: 'Empty' });
    await User.create({ name: 'NoOwner', email: 'noowner@x.dev', orgId: emptyOrg._id.toString() });
    const found = await User.findOne({ email: 'noowner@x.dev' }, { populate: [{ path: 'orgId' }] });
    expect(found?.orgId?.name).toBe('Empty');
    // Absent optional ref stays undefined under populate.
    expect(found?.orgId?.ownerId).toBeUndefined();
    await User.deleteOne({ email: 'noowner@x.dev' });

    // A populated ref pointing at a missing document becomes null.
    const danglingOrg = await Org.create({
      name: 'Dangling',
      ownerId: new Types.ObjectId().toString(),
    });
    await User.create({
      name: 'Dangler',
      email: 'dangler@x.dev',
      orgId: danglingOrg._id.toString(),
    });
    try {
      const dangling = await User.findOne(
        { email: 'dangler@x.dev' },
        { populate: [{ path: 'orgId', populate: [{ path: 'ownerId' }] }] },
      );
      expect(dangling?.orgId?.ownerId).toBeNull();
    } finally {
      await User.deleteOne({ email: 'dangler@x.dev' });
    }
  });

  it('collection escape hatch exposes the raw driver collection', async () => {
    const grace = await User.collection.findOne({ email: 'grace@x.dev' });
    expect(grace?.role).toBe('admin');
    await User.collection.updateOne({ email: 'grace@x.dev' }, { $set: { age: 40 } });
    expect((await User.findOne({ email: 'grace@x.dev' }))?.age).toBe(40);
    expect((await User.findOne({ email: 'grace@x.dev' }))?.role).toBe('admin');

    const populated = await User.findOne({ email: 'ada@x.dev' }, { populate: [{ path: 'orgId' }] });
    const populatedOrg = populated?.orgId as unknown as { name: string };
    expect(populatedOrg.name).toBe('Globex');
  });

  it('populates through a thunked forward ref via the Mongoose function ref', async () => {
    const child = await Child.create({ name: 'Kid' });
    await Parent.create({ name: 'Dad', childId: child._id.toString() });
    const found = await Parent.findOne({ name: 'Dad' }, { populate: [{ path: 'childId' }] });
    expect(found?.childId?.name).toBe('Kid');
  });

  it('deleteOne removes documents and countDocuments tracks the rest', async () => {
    const del = await User.deleteOne({ email: 'grace@x.dev' });
    expect((del as { deletedCount?: number }).deletedCount).toBe(1);
    await expect(User.countDocuments()).resolves.toBe(1);
    await expect(User.findOne({ email: 'grace@x.dev' })).resolves.toBeNull();
  });

  it('typedModel facade runs a full create, find, update, count, delete cycle', async () => {
    await LegacyUser.create({ name: 'Lin', email: 'lin@x.dev' });
    await expect(LegacyUser.find({ name: 'Lin' })).resolves.toHaveLength(1);
    const projected = await LegacyUser.find({}, { select: { _id: 0, name: 1 } });
    expect(Object.keys(projected[0] ?? {})).toEqual(['name']);
    await LegacyUser.create({
      name: 'Lin Org',
      email: 'linorg@x.dev',
      orgId: new Types.ObjectId(orgIdStr),
    });
    const facadePopulated = await LegacyUser.findOne(
      { email: 'linorg@x.dev' },
      { populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }] },
    );
    expect(facadePopulated?.orgId?.name).toBe('Acme');
    await LegacyUser.updateOne({ email: 'lin@x.dev' }, { $set: { name: 'Lin T.' } });
    expect((await LegacyUser.findOne({ email: 'lin@x.dev' }))?.name).toBe('Lin T.');
    await expect(LegacyUser.countDocuments()).resolves.toBe(2);
    await LegacyUser.deleteOne({ email: 'lin@x.dev' });
    await LegacyUser.deleteOne({ email: 'linorg@x.dev' });
    await expect(LegacyUser.countDocuments()).resolves.toBe(0);
    await expect(LegacyUser.findOne({ email: 'lin@x.dev' })).resolves.toBeNull();
  });

  it('insertMany, findOne by _id, exists, estimatedDocumentCount, and deleteMany', async () => {
    const docs = await User.insertMany([
      { name: 'Ins One', email: 'ins1@x.dev', orgId: orgIdStr },
      { name: 'Ins Two', email: 'ins2@x.dev', orgId: orgIdStr, age: 22 },
    ]);
    expect(docs).toHaveLength(2);
    expect(docs[0]?.role).toBe('member');
    expect(typeof (docs[0] as unknown as { save?: unknown } | undefined)?.save).toBe('undefined');
    expect(Object.getPrototypeOf(docs[0])).toBe(Object.prototype);
    const first = docs[0];
    if (first === undefined) throw new Error('insertMany returned no documents');

    const byId = await User.findOne(
      { _id: first._id.toString() },
      {
        select: { _id: 0, name: 1, orgId: 1 },
        populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }],
      },
    );
    expect(byId?.name).toBe('Ins One');
    expect(byId?.orgId?.name).toBe('Acme');
    await expect(User.findOne({ _id: new Types.ObjectId() })).resolves.toBeNull();

    await expect(User.exists({ email: 'ins1@x.dev' })).resolves.toBe(true);
    await expect(User.exists({ email: 'nobody@x.dev' })).resolves.toBe(false);

    const estimated = await User.estimatedDocumentCount();
    expect(typeof estimated).toBe('number');
    expect(estimated).toBeGreaterThan(0);

    const del = await User.deleteMany({ email: { $in: ['ins1@x.dev', 'ins2@x.dev'] } });
    expect((del as { deletedCount?: number }).deletedCount).toBe(2);
    await expect(User.exists({ email: 'ins1@x.dev' })).resolves.toBe(false);
  });

  it('sort/skip/limit, updateMany, and upsert', async () => {
    const sortEmails = ['sort1@x.dev', 'sort2@x.dev', 'sort3@x.dev'];
    await User.insertMany([
      { name: 'Sort One', email: 'sort1@x.dev', age: 10, orgId: orgIdStr },
      { name: 'Sort Two', email: 'sort2@x.dev', age: 20, orgId: orgIdStr },
      { name: 'Sort Three', email: 'sort3@x.dev', age: 30, orgId: orgIdStr },
    ]);
    try {
      const desc = await User.find(
        { email: { $in: sortEmails } },
        { select: { _id: 0, email: 1, age: 1 }, sort: { age: -1 } },
      );
      expect(desc.map((u) => u.age)).toEqual([30, 20, 10]);

      const page = await User.find(
        { email: { $in: sortEmails } },
        { select: { _id: 0, email: 1, age: 1 }, sort: { age: -1 }, skip: 1, limit: 1 },
      );
      expect(page.map((u) => u.age)).toEqual([20]);

      const asc = await User.find(
        { email: { $in: sortEmails } },
        { select: { _id: 0, email: 1, age: 1 }, sort: 'age' },
      );
      expect(asc.map((u) => u.age)).toEqual([10, 20, 30]);

      const first = await User.findOne(
        { email: { $in: sortEmails } },
        { select: { _id: 0, age: 1 }, sort: { age: -1 } },
      );
      expect(first?.age).toBe(30);

      const upd = await User.updateMany({ email: { $in: sortEmails } }, { $inc: { age: 1 } });
      expect((upd as { modifiedCount?: number }).modifiedCount).toBe(3);
      const after = await User.find(
        { email: { $in: sortEmails } },
        { select: { _id: 0, email: 1, age: 1 }, sort: { age: 1 } },
      );
      expect(after.map((u) => u.age)).toEqual([11, 21, 31]);

      const upserted = await User.updateOne(
        { email: 'upsert@x.dev' },
        { $set: { name: 'Up Serted', email: 'upsert@x.dev', orgId: orgIdStr } },
        { upsert: true },
      );
      expect((upserted as { upsertedCount?: number }).upsertedCount).toBe(1);
      const upsertDoc = await User.findOne({ email: 'upsert@x.dev' });
      expect(upsertDoc?.name).toBe('Up Serted');
      expect(upsertDoc?.orgId.toString()).toBe(orgIdStr);

      await User.updateOne(
        { email: 'upsert@x.dev' },
        { $set: { name: 'Up Dated' } },
        { upsert: true },
      );
      await expect(User.countDocuments({ email: 'upsert@x.dev' })).resolves.toBe(1);
      expect((await User.findOne({ email: 'upsert@x.dev' }))?.name).toBe('Up Dated');
    } finally {
      await User.deleteMany({ email: { $in: [...sortEmails, 'upsert@x.dev'] } });
    }
  });

  it('facade insertMany, findOne by _id, exists, updateMany, deleteMany, and sort', async () => {
    const docs = await LegacyUser.insertMany([
      { name: 'Fac One', email: 'fac1@x.dev' },
      { name: 'Fac Two', email: 'fac2@x.dev' },
    ]);
    expect(docs).toHaveLength(2);
    const first = docs[0];
    if (first === undefined) throw new Error('facade insertMany returned no documents');

    const byId = await LegacyUser.findOne(
      { _id: first._id.toString() },
      {
        select: { _id: 0, name: 1 },
      },
    );
    expect(byId?.name).toBe('Fac One');

    await expect(LegacyUser.exists({ email: 'fac2@x.dev' })).resolves.toBe(true);
    expect(typeof (await LegacyUser.estimatedDocumentCount())).toBe('number');

    const sorted = await LegacyUser.find(
      { email: { $in: ['fac1@x.dev', 'fac2@x.dev'] } },
      { select: { _id: 0, name: 1 }, sort: { name: -1 } },
    );
    expect(sorted.map((u) => u.name)).toEqual(['Fac Two', 'Fac One']);

    await LegacyUser.updateMany(
      { email: { $in: ['fac1@x.dev', 'fac2@x.dev'] } },
      { $set: { name: 'Fac Renamed' } },
    );
    expect((await LegacyUser.find({ email: 'fac1@x.dev' }))[0]?.name).toBe('Fac Renamed');

    const del = await LegacyUser.deleteMany({ email: { $in: ['fac1@x.dev', 'fac2@x.dev'] } });
    expect((del as { deletedCount?: number }).deletedCount).toBe(2);
    await expect(LegacyUser.countDocuments()).resolves.toBe(0);
  });

  it('findOneAndUpdate returns pre/post snapshots and upserts via _id filter', async () => {
    const before = await User.findOneAndUpdate(
      { email: 'ada@x.dev' },
      { $set: { name: 'Ada Updated' } },
    );
    expect(before?.name).toBe('Ada Lovelace');
    expect(typeof (before as unknown as { save?: unknown } | null)?.save).toBe('undefined');
    expect(Object.getPrototypeOf(before)).toBe(Object.prototype);
    expect((await User.findOne({ email: 'ada@x.dev' }))?.name).toBe('Ada Updated');

    // Age was $unset earlier; $inc with { new: true } returns the incremented doc.
    const after = await User.findOneAndUpdate(
      { email: 'ada@x.dev' },
      { $inc: { age: 1 } },
      { new: true },
    );
    expect(after?.age).toBe(1);
    await expect(
      User.findOneAndUpdate({ email: 'nobody@x.dev' }, { $set: { name: 'X' } }),
    ).resolves.toBeNull();

    const ada = await User.findOne({ email: 'ada@x.dev' });
    if (ada === null) throw new Error('ada missing');
    const byId = await User.findOneAndUpdate(
      { _id: ada._id.toString() },
      { $set: { name: 'Ada ViaFilter' } },
      { new: true },
    );
    expect(byId?.name).toBe('Ada ViaFilter');
    expect(byId?.orgId.toString()).toBe(org2IdStr);

    const upserted = await User.findOneAndUpdate(
      { email: 'fou-upsert@x.dev' },
      { $set: { name: 'Fou Upsert', email: 'fou-upsert@x.dev', orgId: orgIdStr } },
      { new: true, upsert: true },
    );
    expect(upserted?.name).toBe('Fou Upsert');
    expect(upserted?._id).toBeInstanceOf(Types.ObjectId);
    await User.deleteOne({ email: 'fou-upsert@x.dev' });
  });

  it('findOneAndDelete returns the deleted doc or null (by email and by _id)', async () => {
    await User.create({ name: 'Del One', email: 'del1@x.dev', orgId: orgIdStr });
    const two = await User.create({ name: 'Del Two', email: 'del2@x.dev', orgId: orgIdStr });

    const deletedOne = await User.findOneAndDelete({ email: 'del1@x.dev' });
    expect(deletedOne?.name).toBe('Del One');
    expect(typeof (deletedOne as unknown as { save?: unknown } | null)?.save).toBe('undefined');
    await expect(User.findOne({ email: 'del1@x.dev' })).resolves.toBeNull();
    await expect(User.findOneAndDelete({ email: 'del1@x.dev' })).resolves.toBeNull();

    const deletedTwo = await User.findOneAndDelete({ _id: two._id.toString() });
    expect(deletedTwo?.name).toBe('Del Two');
    await expect(User.findOneAndDelete({ _id: two._id })).resolves.toBeNull();
    await expect(User.exists({ email: 'del2@x.dev' })).resolves.toBe(false);
  });

  it('distinct returns flattened values and session threads through methods', async () => {
    await User.insertMany([
      { name: 'Dist One', email: 'dist1@x.dev', role: 'admin', tags: ['a', 'b'], orgId: orgIdStr },
      { name: 'Dist Two', email: 'dist2@x.dev', tags: ['b', 'c'], orgId: orgIdStr },
    ]);
    try {
      const filter = { email: { $in: ['dist1@x.dev', 'dist2@x.dev'] } };
      const roles = await User.distinct('role', filter);
      expect([...roles].sort()).toEqual(['admin', 'member']);
      const tags = await User.distinct('tags', filter);
      expect([...tags].sort()).toEqual(['a', 'b', 'c']);
      await expect(User.distinct('address.zip', filter)).resolves.toEqual([]);

      // A session without an active transaction still threads through
      // create/read/update/count/delete.
      const session = client.startSession();
      try {
        const inSession = await User.create(
          { name: 'Sess User', email: 'sess@x.dev', orgId: orgIdStr },
          { session },
        );
        expect(inSession.name).toBe('Sess User');
        expect((await User.findOne({ email: 'sess@x.dev' }, { session }))?.name).toBe('Sess User');
        await User.updateOne(
          { email: 'sess@x.dev' },
          { $set: { name: 'Sess Updated' } },
          { session },
        );
        await expect(User.countDocuments({ email: 'sess@x.dev' }, { session })).resolves.toBe(1);
        await User.deleteOne({ email: 'sess@x.dev' }, { session });
        await expect(User.exists({ email: 'sess@x.dev' }, { session })).resolves.toBe(false);
      } finally {
        await session.endSession();
      }
    } finally {
      await User.deleteMany({
        email: { $in: ['dist1@x.dev', 'dist2@x.dev', 'sess@x.dev'] },
      });
    }
  });

  it('facade findOneAndUpdate, findOneAndDelete, distinct, and session', async () => {
    const docs = await LegacyUser.insertMany([
      { name: 'FacUpd', email: 'facupd@x.dev' },
      { name: 'FacDel', email: 'facdel@x.dev' },
    ]);
    const first = docs[0];
    if (first === undefined) throw new Error('facade insertMany returned no documents');

    const updated = await LegacyUser.findOneAndUpdate(
      { email: 'facupd@x.dev' },
      { $set: { name: 'Fac Updated' } },
      { new: true },
    );
    expect(updated?.name).toBe('Fac Updated');
    expect(typeof (updated as unknown as { save?: unknown } | null)?.save).toBe('undefined');

    const names = await LegacyUser.distinct('name', {
      email: { $in: ['facupd@x.dev', 'facdel@x.dev'] },
    });
    expect([...names].sort()).toEqual(['Fac Updated', 'FacDel']);

    const deleted = await LegacyUser.findOneAndDelete({ _id: first._id.toString() });
    expect(deleted?.name).toBe('Fac Updated');
    const deleted2 = await LegacyUser.findOneAndDelete({ email: 'facdel@x.dev' });
    expect(deleted2?.name).toBe('FacDel');
    await expect(LegacyUser.countDocuments()).resolves.toBe(0);

    const session = await mongoose.startSession();
    try {
      await LegacyUser.create({ name: 'FacSess', email: 'facsess@x.dev' }, { session });
      expect((await LegacyUser.findOne({ email: 'facsess@x.dev' }, { session }))?.name).toBe(
        'FacSess',
      );
      await LegacyUser.deleteMany({ email: 'facsess@x.dev' }, { session });
    } finally {
      await session.endSession();
    }
    await expect(LegacyUser.countDocuments()).resolves.toBe(0);
  });

  it('findOneAndUpdate returns plain narrowed snapshots with select/populate', async () => {
    const before = await User.findOneAndUpdate(
      { email: 'ada@x.dev' },
      { $set: { name: 'Ada Plain' } },
      {
        select: { _id: 0, name: 1, orgId: 1 },
        populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }],
      },
    );
    expect(before?.name).toBe('Ada ViaFilter');
    expect(before?.orgId?.name).toBe('Globex');
    expect(Object.keys(before ?? {}).sort()).toEqual(['name', 'orgId']);
    expect(Object.getPrototypeOf(before)).toBe(Object.prototype);
    expect(typeof (before as unknown as { save?: unknown } | null)?.save).toBe('undefined');
    expect((await User.findOne({ email: 'ada@x.dev' }))?.name).toBe('Ada Plain');

    const after = await User.findOneAndUpdate(
      { email: 'ada@x.dev' },
      { $inc: { age: 1 } },
      { returnDocument: 'after' },
    );
    expect(after?.age).toBe(2);
    await expect(
      User.findOneAndUpdate({ email: 'nobody@x.dev' }, { $set: { name: 'X' } }),
    ).resolves.toBeNull();

    const upserted = await User.findOneAndUpdate(
      { _id: new Types.ObjectId() },
      { $set: { name: 'Plain Upsert', email: 'plain-upsert@x.dev', orgId: orgIdStr } },
      { new: true, upsert: true },
    );
    expect(upserted?.name).toBe('Plain Upsert');
    if (upserted === null) throw new Error('plain upsert returned null');
    const deletedUpsert = await User.findOneAndDelete(
      { _id: upserted._id.toString() },
      {
        select: { _id: 0, name: 1 },
      },
    );
    expect(deletedUpsert?.name).toBe('Plain Upsert');
    expect(Object.keys(deletedUpsert ?? {}).sort()).toEqual(['name']);
    await expect(User.exists({ email: 'plain-upsert@x.dev' })).resolves.toBe(false);

    await User.create({ name: 'Del Plain', email: 'del-plain@x.dev', orgId: orgIdStr });
    const deleted = await User.findOneAndDelete(
      { email: 'del-plain@x.dev' },
      { select: { _id: 0, name: 1 } },
    );
    expect(deleted?.name).toBe('Del Plain');
    expect(typeof (deleted as unknown as { save?: unknown } | null)?.save).toBe('undefined');
    await expect(User.findOne({ email: 'del-plain@x.dev' })).resolves.toBeNull();
  });

  it('facade find-and-modify methods return plain docs', async () => {
    const created = await LegacyUser.create({ name: 'FacPlain', email: 'facplain@x.dev' });
    const before = await LegacyUser.findOneAndUpdate(
      { email: 'facplain@x.dev' },
      { $set: { name: 'Fac Plain Updated' } },
      { select: { _id: 0, name: 1 } },
    );
    expect(before?.name).toBe('FacPlain');
    expect(Object.keys(before ?? {}).sort()).toEqual(['name']);

    const after = await LegacyUser.findOneAndUpdate(
      { _id: created._id.toString() },
      { $set: { name: 'Fac Plain ViaFilter' } },
      { new: true },
    );
    expect(after?.name).toBe('Fac Plain ViaFilter');
    expect(Object.getPrototypeOf(after)).toBe(Object.prototype);

    const deleted = await LegacyUser.findOneAndDelete(
      { email: 'facplain@x.dev' },
      { select: { _id: 0, name: 1 } },
    );
    expect(deleted?.name).toBe('Fac Plain ViaFilter');
    await expect(LegacyUser.countDocuments()).resolves.toBe(0);
    await expect(LegacyUser.findOneAndDelete({ _id: created._id.toString() })).resolves.toBeNull();
  });

  it('facade findCursor streams plain docs with projections', async () => {
    await LegacyUser.create({ name: 'Cur One', email: 'cur1@x.dev' });
    await LegacyUser.create({ name: 'Cur Two', email: 'cur2@x.dev' });

    const emails: string[] = [];
    for await (const user of LegacyUser.findCursor(
      {},
      { select: { _id: 0, email: 1 }, sort: { email: 1 } },
    )) {
      emails.push(user.email ?? 'missing');
      expect(Object.getPrototypeOf(user)).toBe(Object.prototype);
    }
    expect(emails).toEqual(['cur1@x.dev', 'cur2@x.dev']);

    await LegacyUser.deleteMany({});
  });

  it('syncSchema applies indexes and a $jsonSchema validator the server enforces', async () => {
    await db.dropCollection('syncusers').catch(() => undefined);
    const SyncUser = defineModel(
      'SyncUser',
      {
        name: f.string({ required: true }),
        email: f.string({ required: true, unique: { name: 'sync_email_uq' } }),
        age: f.number(),
        orgId: f.ref('IntOrg'),
        expiresAt: f.date(),
      },
      {
        collection: db.collection('syncusers'),
        timestamps: true,
        indexes: [
          { keys: { orgId: 1, email: -1 }, options: { name: 'sync_org_email_idx' } },
          { keys: { expiresAt: 1 }, options: { expireAfterSeconds: 3600, name: 'sync_ttl_idx' } },
        ],
      },
    );

    await SyncUser.syncSchema();

    const indexNames = (await db.collection('syncusers').indexes()).map((i) => i.name);
    expect(indexNames).toContain('sync_email_uq');
    expect(indexNames).toContain('sync_org_email_idx');
    expect(indexNames).toContain('sync_ttl_idx');

    // Writes through the model validate as before.
    const created = await SyncUser.create({ name: 'Synced', email: 'sync@x.dev', age: 41 });
    expect(created._id).toBeDefined();

    // Raw driver writes are now refused by the server-side validator:
    // wrong type, undeclared field, and missing required field.
    const raw = db.collection('syncusers');
    await expect(
      raw.insertOne({ name: 'Bad', email: 'bad1@x.dev', age: 'old' } as never),
    ).rejects.toThrow(/Document failed validation/);
    await expect(
      raw.insertOne({ name: 'Bad', email: 'bad2@x.dev', surprise: 1 } as never),
    ).rejects.toThrow(/Document failed validation/);
    await expect(raw.insertOne({ email: 'bad3@x.dev' } as never)).rejects.toThrow(
      /Document failed validation/,
    );
    // A conforming raw write (with the model's timestamp fields) passes.
    const now = new Date();
    await expect(
      raw.insertOne({
        name: 'Raw Ok',
        email: 'raw@x.dev',
        createdAt: now,
        updatedAt: now,
      } as never),
    ).resolves.toBeDefined();

    await db.dropCollection('syncusers').catch(() => undefined);
  });

  it('round-trips BSON kinds (bigint, decimal, binary, json, bson, vector) with decode', async () => {
    await db.dropCollection('bsonkinds').catch(() => undefined);
    const BsonDoc = defineModel(
      'IntBsonDoc',
      {
        count: f.bigint({ required: true }),
        price: f.decimal(),
        blob: f.binary(),
        meta: f.json(),
        anything: f.bson(),
        embedding: f.vector(3),
      },
      { collection: db.collection('bsonkinds'), timestamps: true },
    );

    const created = await BsonDoc.create({
      count: 9007199254740993n,
      price: '129.99',
      blob: new Uint8Array([1, 2, 3]),
      meta: { nested: [1, 'two', { three: true }] },
      anything: { note: 'hi', at: new Date(0) },
      embedding: [0.1, 0.2, 0.3],
    });
    expect(created.count).toBe(9007199254740993n);
    expect(String(created.price)).toBe('129.99');
    expect(created.blob).toBeInstanceOf(Uint8Array);
    expect([...(created.blob ?? [])]).toEqual([1, 2, 3]);
    expect(created.meta).toEqual({ nested: [1, 'two', { three: true }] });
    expect(created.embedding).toEqual([0.1, 0.2, 0.3]);

    const byCount = await BsonDoc.findOne({ count: { $gte: 9007199254740992n } });
    expect(byCount?.count).toBe(9007199254740993n);
    const byPrice = await BsonDoc.findOne({ price: { $gte: '100.00' } });
    expect(byPrice?._id.toString()).toBe(created._id.toString());

    await expect(BsonDoc.create({ count: 1n, embedding: [1, 2] })).rejects.toThrow(/length 3/);
    await expect(BsonDoc.create({ count: 1n, meta: { at: new Date() } as never })).rejects.toThrow(
      /JSON value/,
    );

    await BsonDoc.updateOne({ _id: created._id }, { $inc: { count: 7n } });
    const afterInc = await BsonDoc.findOne({ _id: created._id });
    expect(afterInc?.count).toBe(9007199254741000n);

    await db.dropCollection('bsonkinds').catch(() => undefined);
  });

  it('applies $mul/$pop/$min/$max/$currentDate and per-field onUpdate', async () => {
    await db.dropCollection('intopsdocs').catch(() => undefined);
    const Ops = defineModel(
      'IntOpsDoc',
      {
        name: f.string({ required: true }),
        count: f.number({ default: 10 }),
        score: f.number(),
        tags: f.array(f.string()),
        touchedAt: f.date(),
        editedAt: f.date({ onUpdate: true }),
        status: f.string({ default: 'active', onUpdate: true }),
      },
      { collection: db.collection('intopsdocs') },
    );

    const created = await Ops.create({ name: 'Ops', score: 50, tags: ['a', 'b', 'c'] });
    expect(created.editedAt).toBeInstanceOf(Date);
    expect(created.status).toBe('active');

    await Ops.updateOne(
      { _id: created._id },
      {
        $mul: { count: 3 },
        $min: { score: 80 },
        $pop: { tags: -1 },
        $currentDate: { touchedAt: true },
        $set: { status: 'archived' },
      },
    );
    const afterOps = await Ops.findOne({ _id: created._id });
    expect(afterOps?.count).toBe(30);
    expect(afterOps?.score).toBe(50);
    expect(afterOps?.tags).toEqual(['b', 'c']);
    expect(afterOps?.touchedAt).toBeInstanceOf(Date);
    expect(afterOps?.status).toBe('archived');

    await Ops.updateOne({ _id: created._id }, { $max: { score: 90 } });
    await Ops.updateOne({ _id: created._id }, { $min: { score: 70 }, $set: { name: 'Ops2' } });
    const afterMinMax = await Ops.findOne({ _id: created._id });
    expect(afterMinMax?.score).toBe(70);
    // The plain $set update refreshed the onUpdate fields.
    expect(afterMinMax?.status).toBe('active');
    expect(afterMinMax?.editedAt?.getTime() ?? 0).toBeGreaterThanOrEqual(
      created.editedAt?.getTime() ?? 0,
    );

    await db.dropCollection('intopsdocs').catch(() => undefined);
  });

  it('upsert inserts via create then updates; firstOrThrow throws on miss', async () => {
    await db.dropCollection('upsertdocs').catch(() => undefined);
    const Up = defineModel(
      'IntUpsertDoc',
      {
        email: f.string({ required: true, unique: true }),
        name: f.string({ required: true }),
        visits: f.number({ default: 0 }),
        orgId: f.ref('IntOrg'),
      },
      { collection: db.collection('upsertdocs'), timestamps: true },
    );
    await Up.ensureIndexes();

    const inserted = await Up.upsert(
      { email: 'up@x.dev' },
      {
        create: { email: 'up@x.dev', name: 'First', visits: 5 },
        update: { $set: { orgId: orgIdStr } },
      },
    );
    expect(inserted.name).toBe('First');
    expect(inserted.visits).toBe(5);
    expect(inserted.orgId?.toString()).toBe(orgIdStr);

    const updated = await Up.upsert(
      { email: 'up@x.dev' },
      {
        create: { email: 'up@x.dev', name: 'Nope', visits: 99 },
        update: { $inc: { visits: 1 }, $set: { name: 'Second' } },
      },
    );
    expect(updated.name).toBe('Second');
    expect(updated.visits).toBe(6);
    expect(updated._id.toString()).toBe(inserted._id.toString());

    const found = await Up.firstOrThrow({ email: 'up@x.dev' });
    expect(found.name).toBe('Second');
    await expect(Up.firstOrThrow({ email: 'ghost@x.dev' })).rejects.toThrow(
      /no "IntUpsertDoc" document matches/,
    );

    // Facade parity for the same helpers.
    const facadeInserted = await LegacyUser.upsert(
      { email: 'fac-up@x.dev' },
      {
        create: { name: 'FacUp', email: 'fac-up@x.dev' },
        update: { $set: { orgId: orgIdStr } },
      },
    );
    expect(facadeInserted.name).toBe('FacUp');
    const facadeUpdated = await LegacyUser.upsert(
      { email: 'fac-up@x.dev' },
      {
        create: { name: 'Nope', email: 'fac-up@x.dev' },
        update: { $set: { name: 'FacUp2' } },
      },
    );
    expect(facadeUpdated.name).toBe('FacUp2');
    await expect(LegacyUser.firstOrThrow({ email: 'ghost@x.dev' })).rejects.toThrow(
      /no "IntLegacyUser" document matches/,
    );
    await LegacyUser.deleteMany({ email: 'fac-up@x.dev' });

    await db.dropCollection('upsertdocs').catch(() => undefined);
  });

  it('reverse populate attaches children by foreignField (core and facade)', async () => {
    await db.dropCollection('revusers').catch(() => undefined);
    await db.dropCollection('revposts').catch(() => undefined);
    const RevUser = defineModel(
      'IntRevUser',
      { name: f.string({ required: true }) },
      { collection: db.collection('revusers') },
    );
    const RevPost = defineModel(
      'IntRevPost',
      {
        title: f.string({ required: true }),
        authorId: f.ref(RevUser, { required: true }),
      },
      { collection: db.collection('revposts') },
    );

    const ada = await RevUser.create({ name: 'Ada' });
    const grace = await RevUser.create({ name: 'Grace' });
    await RevPost.create({ title: 'Ada post 1', authorId: ada._id });
    await RevPost.create({ title: 'Ada post 2', authorId: ada._id.toString() });
    await RevPost.create({ title: 'Grace post', authorId: grace._id });

    const users = await RevUser.find(
      {},
      {
        populate: { path: 'posts', foreignField: 'authorId', model: RevPost },
        sort: { name: 1 },
      },
    );
    expect(users.map((u) => u.name)).toEqual(['Ada', 'Grace']);
    expect(users[0]?.posts.map((p) => p.title)).toEqual(['Ada post 1', 'Ada post 2']);
    expect(users[1]?.posts.map((p) => p.title)).toEqual(['Grace post']);

    const posts = await RevPost.find(
      {},
      {
        populate: {
          path: 'author',
          foreignField: '_id',
          localField: 'authorId',
          justOne: true,
          model: RevUser,
        },
        sort: { title: 1 },
      },
    );
    expect(posts[0]?.author?.name).toBe('Ada');

    const slim = await RevUser.find(
      { name: 'Ada' },
      {
        populate: {
          path: 'posts',
          foreignField: 'authorId',
          model: RevPost,
          select: { _id: 0, title: 1 },
        },
      },
    );
    expect(slim[0]?.posts).toEqual([{ title: 'Ada post 1' }, { title: 'Ada post 2' }]);

    // Facade: Mongoose-native foreignField populate over the same collections.
    const RevUserModel =
      mongoose.models.IntRevUser ?? model('IntRevUser', new Schema({ name: String }), 'revusers');
    mongoose.models.IntRevPost ??
      model(
        'IntRevPost',
        new Schema({
          title: String,
          authorId: { type: Schema.Types.ObjectId, ref: 'IntRevUser' },
        }),
        'revposts',
      );
    const RevLegacyUser = typedModel(RevUserModel as never);
    const facadeUsers = (await RevLegacyUser.find(
      {},
      { populate: { path: 'posts', foreignField: 'authorId', model: 'IntRevPost' } },
    )) as unknown as { name: string; posts: { title: string }[] }[];
    const facadeAda = facadeUsers.find((u) => u.name === 'Ada');
    expect(facadeAda?.posts.map((p) => p.title).sort()).toEqual(['Ada post 1', 'Ada post 2']);

    await db.dropCollection('revusers').catch(() => undefined);
    await db.dropCollection('revposts').catch(() => undefined);
  });

  it('discriminated variants share a collection with scoped reads and stamped creates', async () => {
    await db.dropCollection('variantposts').catch(() => undefined);
    const VariantPost = defineModel(
      'IntVariantPost',
      {
        kind: f.enum(['article', 'tutorial'], { required: true }),
        title: f.string({ required: true }),
        views: f.number({ default: 0 }),
      },
      { collection: db.collection('variantposts'), discriminator: 'kind', timestamps: true },
    );
    const Article = VariantPost.variant('article', { summary: f.string({ required: true }) });
    const Tutorial = VariantPost.variant('tutorial', { minutes: f.number({ required: true }) });

    const article = await Article.create({ title: 'Deep dive', summary: 'Long form' });
    expect(article.kind).toBe('article');
    await Tutorial.create({ title: 'Intro', minutes: 12 });
    await VariantPost.create({ kind: 'tutorial', title: 'Screencast' });

    const articles = await Article.find({});
    expect(articles.map((a) => a.title)).toEqual(['Deep dive']);
    expect(articles[0]?.summary).toBe('Long form');

    const all = await VariantPost.find({}, { sort: { title: 1 } });
    expect(all.map((p) => p.title)).toEqual(['Deep dive', 'Intro', 'Screencast']);

    expect(await Article.countDocuments()).toBe(1);
    expect(await Article.estimatedDocumentCount()).toBe(1);

    await Tutorial.updateOne({ title: 'Intro' }, { $set: { minutes: 15 } });
    const tutorial = await Tutorial.findOne({ title: 'Intro' });
    expect(tutorial?.minutes).toBe(15);

    // A conflicting filter ANDs with the lock and matches nothing.
    expect(await Article.find({ kind: 'tutorial' } as never)).toEqual([]);

    await expect(VariantPost.create({ title: 'No kind' } as never)).rejects.toThrow(
      /kind is required/,
    );

    await db.dropCollection('variantposts').catch(() => undefined);
  });

  it('aggregate runs pipelines raw (core group, variant-scoped, facade)', async () => {
    await db.dropCollection('aggdocs').catch(() => undefined);
    const AggDoc = defineModel(
      'IntAggDoc',
      {
        kind: f.enum(['a', 'b'], { required: true }),
        amount: f.number({ required: true }),
      },
      { collection: db.collection('aggdocs'), discriminator: 'kind' },
    );
    await AggDoc.insertMany([
      { kind: 'a', amount: 10 },
      { kind: 'a', amount: 5 },
      { kind: 'b', amount: 7 },
    ]);

    const grouped = await AggDoc.aggregate<{ _id: string; total: number; n: number }>([
      { $group: { _id: '$kind', total: { $sum: '$amount' }, n: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    expect(grouped).toEqual([
      { _id: 'a', total: 15, n: 2 },
      { _id: 'b', total: 7, n: 1 },
    ]);

    // Variants scope aggregate() with a discriminator $match.
    const AggA = AggDoc.variant('a', {});
    const scoped = await AggA.aggregate<{ _id: null; total: number }>([
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);
    expect(scoped).toEqual([{ _id: null, total: 15 }]);

    await LegacyUser.create({ name: 'Agg Facade', email: 'facagg@x.dev' });
    const facadeRows = await LegacyUser.aggregate<{ _id: null; n: number }>([
      { $match: { email: 'facagg@x.dev' } },
      { $group: { _id: null, n: { $sum: 1 } } },
    ]);
    expect(facadeRows).toEqual([{ _id: null, n: 1 }]);
    await LegacyUser.deleteMany({ email: 'facagg@x.dev' });

    await db.dropCollection('aggdocs').catch(() => undefined);
  });

  it('rewrites $lookup.from model names so MongoDB joins the target collection', async () => {
    await Org.deleteMany({});
    await User.deleteMany({});
    const org = await Org.create({ name: 'Acme' });
    await User.create({
      name: 'Ada',
      email: 'lookup-ada@x.dev',
      orgId: org._id,
    });

    const byModel = await User.aggregate<{ name: string; org: { name: string }[] }>([
      { $match: { email: 'lookup-ada@x.dev' } },
      {
        $lookup: {
          from: 'IntOrg',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
    ]);
    const byCollection = await User.aggregate<{ name: string; org: { name: string }[] }>([
      { $match: { email: 'lookup-ada@x.dev' } },
      {
        $lookup: {
          from: 'intorgs',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
    ]);

    expect(byModel[0]?.org[0]?.name).toBe('Acme');
    expect(byCollection[0]?.org[0]?.name).toBe('Acme');

    await User.deleteMany({ email: 'lookup-ada@x.dev' });
    await Org.deleteMany({ name: 'Acme' });
  });
});
