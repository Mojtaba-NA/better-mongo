import { describe, expect, it } from 'vitest';
import { parseAggSource } from '../src/agg-file.js';
import { defineModel, f, type CollectionLike } from '../src/index.js';
import { schemaFromDef, schemaToTs } from '../src/pipeline-schema.js';
import { checkPipeline } from '../src/pipeline-walk.js';

const stubCollection = { collectionName: 'users' } as unknown as CollectionLike<any>;

const Org = defineModel(
  'WalkOrg',
  { name: f.string({ required: true }) },
  { collection: { collectionName: 'walkorgs' } as unknown as CollectionLike<any> },
);

const User = defineModel(
  'WalkUser',
  {
    name: f.string({ required: true }),
    age: f.number(),
    role: f.enum(['admin', 'member'], { default: 'member' }),
    tags: f.array(f.string()),
    orgId: f.ref(Org, { required: true }),
  },
  { collection: stubCollection, timestamps: true },
);

const userSchema = schemaFromDef(User.schemaDef, { timestamps: true });

describe('schemaFromDef', () => {
  it('includes _id, defaults, and timestamps', () => {
    expect(userSchema['_id']).toEqual({ type: { kind: 'objectId' }, optional: false });
    expect(userSchema['role']?.optional).toBe(false);
    expect(userSchema['age']?.optional).toBe(true);
    expect(userSchema['createdAt']?.type).toEqual({ kind: 'date' });
  });
});

describe('checkPipeline', () => {
  it('infers a match → group → sort pipeline', () => {
    const result = checkPipeline(userSchema, [
      { $match: { age: { $gte: 18 } } },
      { $group: { _id: '$role', n: { $sum: 1 }, avgAge: { $avg: '$age' } } },
      { $sort: { n: -1 } },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema['n']).toEqual({ type: { kind: 'number' }, optional: false });
    expect(result.schema['avgAge']).toEqual({ type: { kind: 'number' }, optional: false });
    expect(schemaToTs(result.schema)).toContain('"n": number');
  });

  it('rejects unknown match fields', () => {
    const result = checkPipeline(userSchema, [{ $match: { nmae: 'Ada' } }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/nmae/);
  });

  it('rejects $sum of a string field', () => {
    const result = checkPipeline(userSchema, [{ $group: { _id: '$role', n: { $sum: '$name' } } }]);
    expect(result.ok).toBe(false);
  });

  it('unwinds arrays and looks up registered models', () => {
    const result = checkPipeline(userSchema, [
      { $unwind: '$tags' },
      {
        $lookup: {
          from: 'WalkOrg',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
      { $unwind: '$org' },
      {
        $project: {
          name: 1,
          tag: '$tags',
          orgName: '$org.name',
          label: { $cond: [{ $gte: ['$age', 18] }, 'adult', 'minor'] },
        },
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema['tag']?.type).toEqual({ kind: 'string' });
    expect(result.schema['orgName']?.type).toEqual({ kind: 'string' });
    expect(result.schema['label']?.type).toEqual({
      kind: 'union',
      members: [
        { kind: 'literal', value: 'adult' },
        { kind: 'literal', value: 'minor' },
      ],
    });
    expect(schemaToTs(result.schema)).toContain('"label": "adult" | "minor"');
  });

  it('looks up a registered model by collection name', () => {
    const result = checkPipeline(userSchema, [
      {
        $lookup: {
          from: 'walkorgs',
          localField: 'orgId',
          foreignField: '_id',
          as: 'org',
        },
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema['org']?.type).toEqual({
      kind: 'array',
      elem: { kind: 'object', fields: schemaFromDef(Org.schemaDef) },
    });
  });

  it('types $facet sub-pipelines', () => {
    const result = checkPipeline(userSchema, [
      {
        $facet: {
          byRole: [{ $group: { _id: '$role', n: { $sum: 1 } } }],
          total: [{ $count: 'n' }],
        },
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema['byRole']?.type.kind).toBe('array');
    expect(result.schema['total']?.type.kind).toBe('array');
  });
});

describe('parseAggSource', () => {
  it('reads model + pipeline and allows comments', () => {
    const parsed = parseAggSource(`{
      // adults by role
      "model": "WalkUser",
      "pipeline": [{ "$limit": 1 }]
    }`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.model).toBe('WalkUser');
    expect(parsed.file.pipeline).toEqual([{ $limit: 1 }]);
  });
});
