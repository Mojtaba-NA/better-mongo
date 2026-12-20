import { Binary, Decimal128, Long, ObjectId } from 'bson';
import { describe, expect, it } from 'vitest';
import { defineModel, f, toJsonSchema, type CollectionLike } from '../src/index.js';
import { populateDocs } from '../src/populate.js';
import {
  decodeDocs,
  parseBoundaryRefs,
  parseUpdateRefs,
  prepareInsert,
  prepareUpdate,
} from '../src/validate.js';

const stubCollection = { collectionName: 'stub' } as unknown as CollectionLike<any>;

const User = defineModel(
  'SmokeUser',
  {
    name: f.string({ required: true, trim: true }),
    email: f.string({ required: true, unique: true }),
    age: f.number(),
    role: f.enum(['admin', 'member'], { default: 'member' }),
    tags: f.array(f.string()),
    orgId: f.ref('Org', { required: true }),
    address: f.subdoc({
      street: f.string({ required: true }),
      zip: f.string(),
    }),
  },
  { collection: stubCollection, timestamps: true },
);

// One-directional forward reference through a lazy thunk: ThunkUser does
// not exist while ThunkOrg is being defined, so the ref must defer
// instead of reading a name eagerly. The back edge stays string-form;
// typing both directions at once is a circular inference TypeScript
// rejects, so a cycle always has exactly one string-form edge.
const ThunkOrg = defineModel(
  'ThunkOrg',
  {
    name: f.string({ required: true }),
    ownerId: f.ref(() => ThunkUser),
  },
  { collection: stubCollection },
);
const ThunkUser = defineModel(
  'ThunkUser',
  {
    name: f.string({ required: true }),
    orgId: f.ref('ThunkOrg', { required: true }),
  },
  { collection: stubCollection },
);

const prepare = (input: Record<string, unknown>) =>
  prepareInsert(
    parseBoundaryRefs(input, User.schemaDef) as Record<string, unknown>,
    User.schemaDef,
    {
      modelName: 'SmokeUser',
      timestamps: true,
    },
  );

describe('descriptor-driven insert preparation', () => {
  it('applies defaults, trim, timestamps, generated ids, and string-ref parsing', async () => {
    const prepared = await prepare({
      name: '  Ada  ',
      email: 'ada@x.dev',
      orgId: '507f1f77bcf86cd799439011',
      address: { street: 'Main' },
    });
    expect(prepared.role).toBe('member');
    expect(prepared.name).toBe('Ada');
    expect(prepared.orgId).toBeInstanceOf(ObjectId);
    expect(prepared._id).toBeInstanceOf(ObjectId);
    expect(prepared.createdAt).toBeInstanceOf(Date);
    expect(prepared.updatedAt).toBeInstanceOf(Date);
  });

  it('rejects missing required fields, bad enum values, and incomplete subdocuments', async () => {
    const withOrg = { orgId: '507f1f77bcf86cd799439011' };
    await expect(prepare({ email: 'ada@x.dev', ...withOrg })).rejects.toThrow(/name is required/);
    await expect(
      prepare({ name: 'Ada', email: 'ada@x.dev', role: 'superadmin', ...withOrg }),
    ).rejects.toThrow(/role must be one of/);
    await expect(
      prepare({ name: 'Ada', email: 'ada@x.dev', address: {}, ...withOrg }),
    ).rejects.toThrow(/address\.street is required/);
  });

  it('drops unknown keys and omits absent optionals', async () => {
    const prepared = await prepare({
      name: 'Ada',
      email: 'ada@x.dev',
      orgId: '507f1f77bcf86cd799439011',
      nickname: 'ada',
    });
    expect('nickname' in prepared).toBe(false);
    expect('age' in prepared).toBe(false);
  });

  it('resolves thunked refs to target names after both models exist', () => {
    expect(ThunkOrg.schemaDef.ownerId?.refTarget?.().name).toBe('ThunkUser');
    expect(ThunkUser.schemaDef.orgId?.refName).toBe('ThunkOrg');
  });
});

describe('ref boundary parsing', () => {
  it('converts string refs to ObjectIds without mutating the input', () => {
    const raw = { orgId: '507f1f77bcf86cd799439011', age: 36 };
    const parsed = parseBoundaryRefs(raw, User.schemaDef) as { orgId: unknown; age: unknown };
    expect(parsed.orgId).toBeInstanceOf(ObjectId);
    expect(raw.orgId).toBe('507f1f77bcf86cd799439011');
    expect(parsed.age).toBe(36);
  });

  it('returns values without refs by reference', () => {
    const untouched = { age: 36 };
    expect(parseBoundaryRefs(untouched, User.schemaDef)).toBe(untouched);
  });
});

describe('toJsonSchema', () => {
  const schema = toJsonSchema(User.schemaDef, { timestamps: true }).$jsonSchema;

  it('requires _id, required fields and timestamps, and types properties', () => {
    expect(schema['required']).toEqual(
      expect.arrayContaining(['_id', 'name', 'email', 'orgId', 'createdAt', 'updatedAt']),
    );
    const properties = schema['properties'] as Record<string, Record<string, unknown>>;
    expect(properties['name']).toEqual({ bsonType: 'string' });
    expect(properties['age']).toEqual({ bsonType: ['number', 'null'] });
    expect(properties['role']).toEqual({ enum: ['admin', 'member', null] });
    expect(properties['orgId']).toEqual({ bsonType: 'objectId' });
    expect(properties['tags']).toMatchObject({ bsonType: ['array', 'null'] });
    expect(properties['address']).toMatchObject({ bsonType: ['object', 'null'] });
    const addressItems = properties['address']?.['properties'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties['address']?.['required']).toEqual(['street']);
    expect(addressItems['zip']).toEqual({ bsonType: ['string', 'null'] });
    expect(schema['additionalProperties']).toBe(false);
  });
});

describe('ensureIndexes and syncSchema', () => {
  it('creates named-unique, compound and TTL indexes from the definition', async () => {
    const calls: unknown[][] = [];
    const recording = {
      collectionName: 'recorded',
      createIndex: async (...args: unknown[]) => {
        calls.push(args);
        return 'ok';
      },
      db: { command: async () => ({ ok: 1 }) },
    } as unknown as CollectionLike<any>;
    const IdxModel = defineModel(
      'IdxModel',
      {
        email: f.string({ required: true, unique: { name: 'email_uq' } }),
        orgId: f.ref('Org'),
        expires: f.date(),
      },
      {
        collection: recording,
        indexes: [
          { keys: { orgId: 1, email: -1 } },
          { keys: { expires: 1 }, options: { expireAfterSeconds: 60, name: 'ttl_idx' } },
        ],
      },
    );
    await IdxModel.ensureIndexes();
    expect(calls).toEqual([
      [{ email: 1 }, { unique: true, name: 'email_uq' }],
      [{ orgId: 1, email: -1 }, {}],
      [{ expires: 1 }, { expireAfterSeconds: 60, name: 'ttl_idx' }],
    ]);
  });

  it('applies the validator via collMod and falls back to create', async () => {
    const commands: Record<string, unknown>[] = [];
    let collModFails = true;
    const recording = {
      collectionName: 'recorded2',
      createIndex: async () => 'ok',
      db: {
        command: async (cmd: Record<string, unknown>) => {
          commands.push(cmd);
          if ('collMod' in cmd && collModFails) {
            collModFails = false;
            throw new Error('NamespaceNotFound');
          }
          return { ok: 1 };
        },
      },
    } as unknown as CollectionLike<any>;
    const SyncModel = defineModel(
      'SyncModel',
      { name: f.string({ required: true }) },
      { collection: recording, timestamps: true },
    );
    await SyncModel.syncSchema();
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatchObject({ collMod: 'recorded2', validationLevel: 'strict' });
    expect(commands[0]?.['validator']).toEqual(SyncModel.toJsonSchema());
    expect(commands[1]).toMatchObject({ create: 'recorded2' });
  });

  it('throws a helpful error without a command runner', async () => {
    const bare = {
      collectionName: 'bare',
      createIndex: async () => 'ok',
    } as unknown as CollectionLike<any>;
    const BareModel = defineModel('BareModel', { name: f.string() }, { collection: bare });
    await expect(BareModel.syncSchema()).rejects.toThrow(/command runner/);
  });
});

const BsonSmoke = defineModel(
  'BsonSmoke',
  {
    count: f.bigint({ required: true }),
    price: f.decimal(),
    blob: f.binary(),
    meta: f.json(),
    anything: f.bson(),
    embedding: f.vector(3),
  },
  { collection: stubCollection },
);

const prepareBson = (input: Record<string, unknown>) =>
  prepareInsert(
    parseBoundaryRefs(input, BsonSmoke.schemaDef) as Record<string, unknown>,
    BsonSmoke.schemaDef,
    {
      modelName: 'BsonSmoke',
      timestamps: false,
    },
  );

describe('BSON field kinds', () => {
  it('stores bigint as int64 and decimal text as Decimal128', async () => {
    const prepared = await prepareBson({ count: 41, price: '12.50' });
    expect((prepared['count'] as Long)._bsontype).toBe('Long');
    expect(String(prepared['count'])).toBe('41');
    expect(prepared['price']).toBeInstanceOf(Decimal128);
    expect(String(prepared['price'])).toBe('12.50');

    const precise = await prepareBson({
      count: 9007199254740993n,
      price: Decimal128.fromString('1.00'),
    });
    expect(String(precise['count'])).toBe('9007199254740993');
  });

  it('rejects non-integers, out-of-range ints, and non-decimals', async () => {
    await expect(prepareBson({ count: 1.5 })).rejects.toThrow(/count must be an integer/);
    await expect(prepareBson({ count: 2n ** 70n })).rejects.toThrow(/outside the int64 range/);
    await expect(prepareBson({ count: 1n, price: 'abc' })).rejects.toThrow(
      /price must be a decimal/,
    );
    await expect(prepareBson({ count: 1n, price: 12.5 })).rejects.toThrow(
      /price must be a decimal/,
    );
  });

  it('accepts binary inputs and rejects non-binary values', async () => {
    const prepared = await prepareBson({ count: 1n, blob: new Uint8Array([9, 8]).buffer });
    expect(prepared['blob']).toBeInstanceOf(Uint8Array);
    expect([...(prepared['blob'] as Uint8Array)]).toEqual([9, 8]);
    await expect(prepareBson({ count: 1n, blob: 'bytes!' })).rejects.toThrow(
      /blob must be binary data/,
    );
  });

  it('validates JSON deeply and BSON values by kind', async () => {
    const prepared = await prepareBson({
      count: 1n,
      meta: { nested: [1, 'two', { three: true }] },
      anything: { at: new Date(), id: new ObjectId() },
    });
    expect(prepared['meta']).toEqual({ nested: [1, 'two', { three: true }] });
    await expect(prepareBson({ count: 1n, meta: { at: new Date() } })).rejects.toThrow(
      /meta must be a JSON value/,
    );
    await expect(prepareBson({ count: 1n, meta: { bad: undefined } })).rejects.toThrow(
      /meta must be a JSON value/,
    );
    await expect(prepareBson({ count: 1n, anything: new Map() })).rejects.toThrow(
      /anything must be a BSON value/,
    );
  });

  it('checks vector length and elements', async () => {
    const prepared = await prepareBson({ count: 1n, embedding: [0.1, 0.2, 0.3] });
    expect(prepared['embedding']).toEqual([0.1, 0.2, 0.3]);
    await expect(prepareBson({ count: 1n, embedding: [0.1, 0.2] })).rejects.toThrow(
      /embedding must have length 3/,
    );
    await expect(prepareBson({ count: 1n, embedding: [0.1, 'x', 0.3] })).rejects.toThrow(
      /finite numbers/,
    );
  });

  it('converts operator operands at the boundary ($gte, $in, $inc)', () => {
    const parsedFilter = parseBoundaryRefs(
      { count: { $gte: 5 }, price: { $in: ['1.50', '2.50'] } },
      BsonSmoke.schemaDef,
    ) as { count: { $gte: unknown }; price: { $in: unknown[] } };
    expect((parsedFilter.count.$gte as Long)._bsontype).toBe('Long');
    expect(String(parsedFilter.count.$gte)).toBe('5');
    expect(String(parsedFilter.price.$in[0])).toBe('1.50');
    expect(parsedFilter.price.$in[0]).toBeInstanceOf(Decimal128);

    const parsedUpdate = parseUpdateRefs({ $inc: { count: 7n } }, BsonSmoke.schemaDef) as {
      $inc: { count: unknown };
    };
    expect(String(parsedUpdate.$inc.count)).toBe('7');
  });

  it('decodes stored Long/Binary back to bigint/Uint8Array', () => {
    const stored = {
      count: Long.fromString('9007199254740993'),
      blob: new Binary(new Uint8Array([4, 5, 6])),
      price: Decimal128.fromString('3.25'),
    };
    const [decoded] = decodeDocs([stored], BsonSmoke.schemaDef);
    expect(decoded?.['count']).toBe(9007199254740993n);
    expect(decoded?.['blob']).toBeInstanceOf(Uint8Array);
    expect([...(decoded?.['blob'] as Uint8Array)]).toEqual([4, 5, 6]);
    expect(decoded?.['price']).toBeInstanceOf(Decimal128);
  });
});

describe('per-field onUpdate and operator update parsing', () => {
  const OnUpdateSmoke = defineModel(
    'OnUpdateSmoke',
    {
      name: f.string({ required: true }),
      editedAt: f.date({ onUpdate: true }),
      status: f.string({ default: 'active', onUpdate: true }),
    },
    { collection: stubCollection },
  );

  it('stamps onUpdate date fields on insert', async () => {
    const prepared = await prepareInsert(
      parseBoundaryRefs({ name: 'Ada' }, OnUpdateSmoke.schemaDef) as Record<string, unknown>,
      OnUpdateSmoke.schemaDef,
      { modelName: 'OnUpdateSmoke', timestamps: false },
    );
    expect(prepared['editedAt']).toBeInstanceOf(Date);
    expect(prepared['status']).toBe('active');
  });

  it('refreshes onUpdate fields on update, with user values winning', async () => {
    const refreshed = await prepareUpdate(
      { $set: { name: 'Grace' } },
      { timestamps: false, def: OnUpdateSmoke.schemaDef },
    );
    const set = refreshed['$set'] as Record<string, unknown>;
    expect(set['editedAt']).toBeInstanceOf(Date);
    expect(set['status']).toBe('active');

    const overridden = await prepareUpdate(
      { $set: { status: 'archived' } },
      { timestamps: false, def: OnUpdateSmoke.schemaDef },
    );
    expect((overridden['$set'] as Record<string, unknown>)['status']).toBe('archived');
  });

  it('does not fight $currentDate for updatedAt when timestamps are on', async () => {
    const prepared = await prepareUpdate(
      { $currentDate: { updatedAt: true } },
      { timestamps: true },
    );
    expect((prepared['$set'] as Record<string, unknown>)['updatedAt']).toBeUndefined();
  });

  it('parses $min/$max ref operands to ObjectIds', () => {
    const parsed = parseUpdateRefs(
      { $min: { orgId: '507f1f77bcf86cd799439011' } },
      User.schemaDef,
    ) as { $min: { orgId: unknown } };
    expect(parsed.$min.orgId).toBeInstanceOf(ObjectId);
  });
});

describe('reverse populate (runtime)', () => {
  it('groups target docs by foreignField, with empty arrays for misses', async () => {
    const postDocs = [
      { _id: 'p1', title: 'One', authorId: 'u1' },
      { _id: 'p2', title: 'Two', authorId: 'u1' },
      { _id: 'p3', title: 'Three', authorId: 'u2' },
    ];
    const fakeCollection = {
      collectionName: 'revposts',
      find: async function* (filter: Record<string, unknown>) {
        const ids = (filter['authorId'] as { $in: unknown[] }).$in.map(String);
        for (const d of postDocs) {
          if (ids.includes(String(d.authorId))) yield { ...d };
        }
      },
    };
    const users: Record<string, unknown>[] = [
      { _id: 'u1', name: 'Ada' },
      { _id: 'u2', name: 'Grace' },
      { _id: 'u3', name: 'Nobody' },
    ];
    await populateDocs(
      users,
      {
        path: 'posts',
        foreignField: 'authorId',
        model: { name: 'RevPostFake', collection: fakeCollection, schemaDef: {} },
      },
      {},
    );
    expect(users[0]?.['posts']).toEqual([postDocs[0], postDocs[1]]);
    expect(users[1]?.['posts']).toEqual([postDocs[2]]);
    expect(users[2]?.['posts']).toEqual([]);
  });
});

describe('variants (runtime)', () => {
  const makeRecording = () => {
    const calls: { op: string; args: unknown[] }[] = [];
    const collection = {
      collectionName: 'variantposts',
      insertOne: async (doc: unknown) => {
        calls.push({ op: 'insertOne', args: [doc] });
        return { insertedId: (doc as { _id: unknown })._id };
      },
      findOne: async (filter: unknown) => {
        calls.push({ op: 'findOne', args: [filter] });
        return null;
      },
    } as unknown as CollectionLike<any>;
    return { calls, collection };
  };

  it('stamps the discriminator on variant create and requires it on the base', async () => {
    const { calls, collection } = makeRecording();
    const Post = defineModel(
      'VarPost',
      {
        kind: f.enum(['article', 'tutorial'], { required: true }),
        title: f.string({ required: true }),
      },
      { collection, discriminator: 'kind' },
    );
    const Article = Post.variant('article', { summary: f.string({ required: true }) });
    const created = await Article.create({ title: 'Deep dive', summary: 's' });
    expect(created.kind).toBe('article');
    const inserted = calls.find((c) => c.op === 'insertOne')?.args[0] as Record<string, unknown>;
    expect(inserted?.['kind']).toBe('article');
    await expect(Post.create({ title: 'No kind' } as never)).rejects.toThrow(/kind is required/);
    await expect(Article.syncSchema()).rejects.toThrow(/not available on variants/);
  });

  it('scopes variant filters to the discriminator (AND on conflict)', async () => {
    const { calls, collection } = makeRecording();
    const Post = defineModel(
      'VarPost2',
      {
        kind: f.enum(['article', 'tutorial'], { required: true }),
        title: f.string({ required: true }),
      },
      { collection, discriminator: 'kind' },
    );
    const Article = Post.variant('article', { summary: f.string() });
    await Article.findOne({ title: 'Deep dive' });
    expect(calls[0]?.args[0]).toEqual({ title: 'Deep dive', kind: 'article' });
    await Article.findOne({ kind: 'tutorial' } as never);
    expect(calls[1]?.args[0]).toEqual({ $and: [{ kind: 'tutorial' }, { kind: 'article' }] });
  });

  it('throws for variant() without a discriminator and on variants themselves', () => {
    const { collection } = makeRecording();
    const Plain = defineModel('VarPlain', { title: f.string() }, { collection });
    expect(() => Plain.variant('x', {})).toThrow(/no discriminator/);
    const Post = defineModel(
      'VarPost3',
      { kind: f.enum(['article'], { required: true }) },
      { collection, discriminator: 'kind' },
    );
    const Article = Post.variant('article', {});
    expect(() => Article.variant('article', {})).toThrow(/already-variant/);
  });
});

describe('aggregate (runtime)', () => {
  it('passes stages through and collects raw results', async () => {
    const seen: unknown[] = [];
    const collection = {
      collectionName: 'aggstub',
      aggregate: async function* (pipeline: unknown) {
        seen.push(pipeline);
        yield { _id: 'a', n: 2 };
        yield { _id: 'b', n: 3 };
      },
    } as unknown as CollectionLike<any>;
    const AggModel = defineModel('AggModel', { name: f.string() }, { collection });
    const rows = await AggModel.aggregate<{ _id: string; n: number }>([
      { $group: { _id: '$name', n: { $sum: 1 } } },
    ]);
    expect(rows).toEqual([
      { _id: 'a', n: 2 },
      { _id: 'b', n: 3 },
    ]);
    expect(seen[0]).toEqual([{ $group: { _id: '$name', n: { $sum: 1 } } }]);
  });

  it('rewrites $lookup.from model names to collection names', async () => {
    const seen: unknown[] = [];
    const Org = defineModel(
      'AggLookupOrg',
      { name: f.string({ required: true }) },
      { collection: { collectionName: 'agglookuporgs' } as unknown as CollectionLike<any> },
    );
    const collection = {
      collectionName: 'agglookupusers',
      aggregate: async function* (pipeline: unknown) {
        seen.push(pipeline);
      },
    } as unknown as CollectionLike<any>;
    const UserModel = defineModel(
      'AggLookupUser',
      { orgId: f.ref(Org, { required: true }) },
      { collection },
    );
    const pipeline = [
      {
        $lookup: {
          from: 'AggLookupOrg',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
    ];
    await UserModel.aggregate(pipeline);
    expect(pipeline[0]).toEqual({
      $lookup: {
        from: 'AggLookupOrg',
        localField: 'orgId',
        foreignField: '_id',
        as: 'org',
      },
    });
    expect(seen[0]).toEqual([
      {
        $lookup: {
          from: 'agglookuporgs',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
    ]);
  });

  it('throws a helpful error when the collection has no aggregate', async () => {
    const AggModel2 = defineModel(
      'AggModel2',
      { name: f.string() },
      { collection: stubCollection },
    );
    await expect(AggModel2.aggregate([])).rejects.toThrow(/does not expose aggregate/);
  });
});
