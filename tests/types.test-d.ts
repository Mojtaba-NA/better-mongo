import { Decimal128 } from 'bson';
import { Schema, Types, model, type ClientSession, type Model } from 'mongoose';
import { describe, expectTypeOf, it } from 'vitest';
import { typedModel } from '../src/mongoose.js';
import {
  defineModel,
  f,
  type CollectionLike,
  type DocOf,
  type IllegalProjection,
  type PopulateInput,
  type PopulateMapFrom,
  type ReadResult,
  type Ref,
  type TypedPopulate,
  type ValidatePopulate,
} from '../src/index.js';

const stubCollection = { collectionName: 'stub' } as unknown as CollectionLike<any>;

export const Org = defineModel(
  'Org',
  {
    name: f.string({ required: true }),
    // Back-reference by name: User does not exist yet at this point in the
    // module. One direction of a cycle can carry the target type at
    // definition time (User.orgId below, via the model form); the closing
    // edge stays string-form. Its target type is unknown here, so populate
    // through it is shallow — the path works, nothing deeper is typed.
    ownerId: f.ref('User'),
  },
  { collection: stubCollection },
);

export type OrgDoc = DocOf<typeof Org.schemaDef>;

const orgId = new Types.ObjectId() as Ref<'Org', OrgDoc>;
const plainId = new Types.ObjectId();

export const User = defineModel(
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
      orgId: f.ref(Org),
    }),
  },
  { timestamps: true, collection: stubCollection },
);

export type UserDoc = DocOf<typeof User.schemaDef, true>;

// Array-of-subdocuments model for `$pull` criteria typing below.
export const PostLike = defineModel(
  'PostLike',
  {
    title: f.string({ required: true }),
    comments: f.array(
      f.subdoc({
        body: f.string({ required: true }),
        authorId: f.ref(User),
      }),
    ),
  },
  { collection: stubCollection },
);

describe('derived document shapes', () => {
  it('match the schema definition', () => {
    expectTypeOf<UserDoc['role']>().toEqualTypeOf<'admin' | 'member'>();
    expectTypeOf<UserDoc['name']>().toEqualTypeOf<string>();
    expectTypeOf<UserDoc['age']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<UserDoc['orgId']>().toExtend<Ref<'Org', OrgDoc, typeof Org.schemaDef>>();
    expectTypeOf<NonNullable<UserDoc['orgId']['__targetDoc']>>().toEqualTypeOf<OrgDoc>();
    expectTypeOf<UserDoc['createdAt']>().toEqualTypeOf<Date>();
    expectTypeOf<NonNullable<UserDoc['address']>['street']>().toEqualTypeOf<string>();
    expectTypeOf<NonNullable<UserDoc['address']>['zip']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<NonNullable<NonNullable<UserDoc['address']>['orgId']>>().toExtend<
      Ref<'Org', OrgDoc, typeof Org.schemaDef>
    >();
  });
});

export async function demoDefineModel(): Promise<void> {
  const created = await User.create({ name: 'Ada', email: 'ada@x.dev', orgId });
  const hydratedName: string = created.name;
  created.name = 'Ada Lovelace'; // plain results stay writable
  created.age = 37;
  const refOut: Ref<'Org', OrgDoc, typeof Org.schemaDef> = created.orgId;
  // @ts-expect-error orgId is branded to Org, not to another model
  const wrongRef: Ref<'Other'> = created.orgId;
  void hydratedName;
  void refOut;
  void wrongRef;

  // Boundary parsing: plain ObjectId and string inputs are accepted for refs.
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId: plainId });
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId: '507f1f77bcf86cd799439011' });
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, address: { street: 'Main' } });

  // @ts-expect-error age must be a number
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, age: 'old' });
  // @ts-expect-error role must be one of the enum values
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, role: 'superadmin' });
  // @ts-expect-error email is required on insert
  await User.create({ name: 'Ada', orgId });
  // @ts-expect-error unknown fields are rejected
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, nickname: 'ada' });
  // @ts-expect-error subdocument required fields are enforced on insert
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, address: {} });
  // @ts-expect-error subdocument field types are enforced on insert
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId, address: { street: 42 } });

  await User.updateOne(
    { email: 'ada@x.dev' },
    { $inc: { age: 1 }, $set: { name: 'Grace' }, $push: { tags: 'new' } },
  );
  // @ts-expect-error $inc on a string field
  await User.updateOne({ email: 'ada@x.dev' }, { $inc: { name: 1 } });
  // @ts-expect-error $set with a wrong value type
  await User.updateOne({ email: 'ada@x.dev' }, { $set: { age: 'old' } });
  // @ts-expect-error $push on a non-array field
  await User.updateOne({ email: 'ada@x.dev' }, { $push: { name: 'x' } });
  // @ts-expect-error $push element type is checked
  await User.updateOne({ email: 'ada@x.dev' }, { $push: { tags: 42 } });

  await User.updateOne(
    { email: 'ada@x.dev' },
    {
      $unset: { age: 1, tags: '' },
      $pull: { tags: 'new' },
      $addToSet: { tags: 'vip' },
      $push: { tags: { $each: ['a', 'b'] } },
      $setOnInsert: { name: 'Ada', orgId },
    },
  );
  // @ts-expect-error $pull on a non-array field
  await User.updateOne({ email: 'ada@x.dev' }, { $pull: { name: 'x' } });
  // @ts-expect-error $pull element type is checked
  await User.updateOne({ email: 'ada@x.dev' }, { $pull: { tags: 42 } });
  // @ts-expect-error $addToSet on a non-array field
  await User.updateOne({ email: 'ada@x.dev' }, { $addToSet: { name: 'x' } });
  // @ts-expect-error $addToSet element type is checked
  await User.updateOne({ email: 'ada@x.dev' }, { $addToSet: { tags: 42 } });
  // @ts-expect-error $each elements are checked
  await User.updateOne({ email: 'ada@x.dev' }, { $push: { tags: { $each: [42] } } });
  // @ts-expect-error $unset values are 1, '' or true
  await User.updateOne({ email: 'ada@x.dev' }, { $unset: { age: 'yes' } });
  // @ts-expect-error $setOnInsert value types are checked
  await User.updateOne({ email: 'ada@x.dev' }, { $setOnInsert: { age: 'old' } });

  // $pull over subdocument elements accepts partial criteria objects, with
  // ref criteria widened to ObjectId | string like filters.
  await PostLike.updateOne({}, { $pull: { comments: { body: 'spam' } } });
  await PostLike.updateOne({}, { $pull: { comments: { authorId: orgId } } });
  await PostLike.updateOne({}, { $pull: { comments: { authorId: '507f1f77bcf86cd799439011' } } });
  // @ts-expect-error $pull criteria fields are checked against the element shape
  await PostLike.updateOne({}, { $pull: { comments: { bogus: 1 } } });
  // @ts-expect-error $pull criteria value types are checked
  await PostLike.updateOne({}, { $pull: { comments: { body: 42 } } });

  // Inclusion projection: listed fields plus _id, which Mongoose always returns.
  const rows = await User.find({}, { select: { name: 1 } });
  const selectedName: string | undefined = rows[0]?.name;
  const selectedId: Types.ObjectId | undefined = rows[0]?._id;
  // @ts-expect-error email was not selected, so it does not exist on the result
  const notSelected = rows[0]?.email;
  void selectedName;
  void selectedId;
  void notSelected;

  // _id: 0 removes _id from the result type as well as the result.
  const noIdRows = await User.find({}, { select: { _id: 0, name: 1 } });
  const nameOnly: string | undefined = noIdRows[0]?.name;
  // @ts-expect-error _id was excluded with _id: 0
  const excludedId = noIdRows[0]?._id;
  void nameOnly;
  void excludedId;

  // Exclusion-only projection keeps everything except the listed fields.
  const excluded = await User.findOne({}, { select: { _id: 0, age: 0 } });
  const keptName: string | undefined = excluded?.name;
  // @ts-expect-error age was excluded from the result
  const excludedAge = excluded?.age;
  void keptName;
  void excludedAge;

  // @ts-expect-error inclusion and exclusion cannot be mixed except for _id
  await User.find({}, { select: { name: 1, age: 0 } });
  // @ts-expect-error projection values must be 0 or 1
  await User.find({}, { select: { name: 2 } });
  // @ts-expect-error unknown projection fields are rejected
  await User.find({}, { select: { nickname: 1 } });
  // @ts-expect-error an empty projection is illegal; omit select instead
  await User.find({}, { select: {} });

  // Dotted projection paths pick inside subdocuments.
  const dotted = await User.find({}, { select: { _id: 0, name: 1, 'address.street': 1 } });
  const dottedStreet: string | undefined = dotted[0]?.address?.street;
  // @ts-expect-error zip was not picked by the dotted projection
  const dottedZip = dotted[0]?.address?.zip;
  void dottedStreet;
  void dottedZip;

  // Populate with Mongoose-native items. orgId's target is declared in
  // the schema via f.ref(Org), so the item needs no model. ownerId crosses
  // the string-form edge: populatable, but its target type is unknown at
  // the definition site, so the populated value is `unknown` and nothing
  // deeper can be typed through it.
  const populated = await User.findOne(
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
  const level1Name: string | undefined = populated?.orgId?.name;
  // @ts-expect-error level 1 is an Org projection, which has no email field
  const level1Email = populated?.orgId?.email;
  const level2Owner: unknown = populated?.orgId?.ownerId;
  void level1Name;
  void level1Email;
  void level2Owner;

  // The closing edge of the cycle is string-form (Org.ownerId): its target
  // type is unknown, so a select is accepted permissively (any keys) while
  // the populated value stays `unknown` — projecting loses no safety.
  const shallowOwner = await Org.findOne(
    {},
    { populate: [{ path: 'ownerId', select: { name: 1, email: 1 } }] },
  );
  const shallowOwnerValue: unknown = shallowOwner?.ownerId;
  void shallowOwnerValue;

  // Single-item form populates the full target document.
  const shorthand = await User.findOne({ email: 'ada@x.dev' }, { populate: { path: 'orgId' } });
  const shorthandName: string | undefined = shorthand?.orgId?.name;
  void shorthandName;
  expectTypeOf<NonNullable<typeof shorthand>['orgId']>().toEqualTypeOf<OrgDoc | null>();
  expectTypeOf<NonNullable<typeof shorthand>['email']>().toEqualTypeOf<string>();

  // Dotted paths populate refs inside subdocuments.
  const subdocPopulated = await User.findOne(
    {},
    { populate: [{ path: 'address.orgId', select: { _id: 0, name: 1 } }] },
  );
  const subdocOrgName: string | undefined = subdocPopulated?.address?.orgId?.name;
  void subdocOrgName;

  // @ts-expect-error only ref fields can be populated; name is a string field
  await User.findOne({}, { populate: [{ path: 'name' }] });
  // @ts-expect-error nested paths are gated by the target doc; Org.name is not a ref
  await User.findOne({}, { populate: [{ path: 'orgId', populate: [{ path: 'name' }] }] });
  // @ts-expect-error address.zip is not a ref and cannot be populated
  await User.findOne({}, { populate: [{ path: 'address.zip' }] });
  // @ts-expect-error the top-level select must include the populate path
  await User.findOne({}, { select: { name: 1 }, populate: [{ path: 'orgId' }] });
  await User.findOne(
    {},
    {
      // @ts-expect-error the item select must include the nested populate path
      populate: [{ path: 'orgId', select: { _id: 0, name: 1 }, populate: [{ path: 'ownerId' }] }],
    },
  );

  const one = await User.findOne({ orgId: '507f1f77bcf86cd799439011' });
  void one;
  await User.find({ age: { $gte: 18 } });
  // @ts-expect-error filter value types are checked
  await User.find({ age: { $gte: 'old' } });
  // Unknown filter keys are rejected at the top level (value types above
  // are checked by QueryFilter itself). Dotted paths and root operators
  // remain allowed; keys nested inside $and/$or elements follow
  // QueryFilter's own strictness.
  // @ts-expect-error unknown filter keys are rejected
  await User.find({ nickname: 'ada' });
  // @ts-expect-error unknown dotted filter paths are rejected
  await User.find({ 'address.bogus': 'x' });
  await User.find({ 'address.zip': '12345' });
  await User.find({ $or: [{ name: 'Ada' }] });
  await User.find({ $expr: { $eq: ['$age', 36] } });

  // insertMany: elements are checked exactly like create.
  const inserted = await User.insertMany([
    { name: 'Ada', email: 'ada@x.dev', orgId },
    { name: 'Grace', email: 'grace@x.dev', orgId: '507f1f77bcf86cd799439011', role: 'admin' },
  ]);
  const insertedName: string | undefined = inserted[0]?.name;
  void insertedName;
  // @ts-expect-error insertMany element value types are checked
  await User.insertMany([{ name: 'Ada', email: 'ada@x.dev', orgId, age: 'old' }]);
  // @ts-expect-error insertMany elements still require required fields
  await User.insertMany([{ name: 'Ada', orgId }]);

  // _id filters accept ObjectId | string; select/populate narrow like any findOne.
  const byId = await User.findOne({ _id: orgId }, { select: { _id: 0, name: 1 } });
  const byIdName: string | undefined = byId?.name;
  // @ts-expect-error email was not selected by this read
  const byIdEmail = byId?.email;
  void byIdName;
  void byIdEmail;
  const byIdPopulated = await User.findOne(
    { _id: '507f1f77bcf86cd799439011' },
    {
      populate: [{ path: 'orgId' }],
    },
  );
  const byIdOrgName: string | undefined = byIdPopulated?.orgId?.name;
  void byIdOrgName;
  // @ts-expect-error only ref fields can be populated on findOne either
  await User.findOne({ _id: orgId }, { populate: [{ path: 'name' }] });

  const existsFlag: boolean = await User.exists({ email: 'ada@x.dev' });
  void existsFlag;
  // @ts-expect-error unknown filter keys are rejected on exists too
  await User.exists({ nickname: 'ada' });

  const estimated: number = await User.estimatedDocumentCount();
  void estimated;

  // sort/skip/limit on reads: dotted sort paths complete, directions are checked.
  await User.find({}, { sort: { age: -1 } });
  await User.find({}, { sort: '-age' });
  await User.find({}, { sort: { 'address.zip': 'asc' }, skip: 1, limit: 10 });
  await User.findOne({}, { sort: { createdAt: -1 } });
  // @ts-expect-error unknown sort keys are rejected
  await User.find({}, { sort: { nickname: 1 } });
  // @ts-expect-error sort directions must be Mongoose spellings
  await User.find({}, { sort: { age: 'up' } });
  // @ts-expect-error skip must be a number
  await User.find({}, { skip: 'many' });

  // findCursor streams the same narrowed reads as find, one doc at a time.
  type CursorEl<T> = T extends AsyncIterable<infer E> ? E : never;
  const allCursor = User.findCursor({});
  const allEl = null as unknown as CursorEl<typeof allCursor>;
  const cursorName: string | undefined = allEl.name;
  const cursorClose: () => Promise<void> = allCursor.close;
  const pickedCursor = User.findCursor({}, { select: { _id: 0, name: 1 } });
  const pickedEl = null as unknown as CursorEl<typeof pickedCursor>;
  const pickedName: string | undefined = pickedEl.name;
  // @ts-expect-error email was not selected on the cursor either
  const pickedEmail = pickedEl.email;
  void cursorName;
  void cursorClose;
  void pickedName;
  void pickedEmail;
  // @ts-expect-error unknown projection fields are rejected on findCursor too
  User.findCursor({}, { select: { nickname: 1 } });
  // @ts-expect-error unknown sort keys are rejected on findCursor too
  User.findCursor({}, { sort: { nickname: 1 } });
  // @ts-expect-error unknown filter keys are rejected on findCursor too
  User.findCursor({ nickname: 'ada' });
  // @ts-expect-error name is not a ref and cannot be populated via findCursor
  User.findCursor({}, { populate: [{ path: 'name' }] });

  // updateMany mirrors updateOne's typing; both accept an upsert option.
  await User.updateMany({ role: 'member' }, { $inc: { age: 1 } });
  // @ts-expect-error updateMany checks $inc targets like updateOne
  await User.updateMany({}, { $inc: { name: 1 } });
  await User.updateOne({ email: 'ada@x.dev' }, { $set: { name: 'Ada' } }, { upsert: true });
  await User.updateMany({ role: 'member' }, { $set: { name: 'Ada' } }, { upsert: false });
  // @ts-expect-error upsert must be a boolean
  await User.updateOne({}, { $set: { name: 'Ada' } }, { upsert: 'yes' });

  await User.deleteMany({ role: 'member' });
  // @ts-expect-error unknown filter keys are rejected on deleteMany too
  await User.deleteMany({ nickname: 'ada' });

  // findOneAndUpdate returns plain docs: the pre-update
  // snapshot unless { returnDocument: 'after' }, the post-update snapshot with it.
  const session = null as unknown as ClientSession;
  const updated = await User.findOneAndUpdate(
    { email: 'ada@x.dev' },
    { $inc: { age: 1 } },
    { returnDocument: 'after', session },
  );
  expectTypeOf(updated).toEqualTypeOf<UserDoc | null>();
  const updatedName: string | undefined = updated?.name;
  void updatedName;
  const byIdUpdated = await User.findOneAndUpdate(
    { _id: '507f1f77bcf86cd799439011' },
    { $set: { name: 'Ada' } },
    { upsert: true },
  );
  expectTypeOf(byIdUpdated).toEqualTypeOf<UserDoc | null>();
  // @ts-expect-error findOneAndUpdate checks $inc targets like updateOne
  await User.findOneAndUpdate({}, { $inc: { name: 1 } });
  // @ts-expect-error filter keys are guarded on findOneAndUpdate too
  await User.findOneAndUpdate({ nickname: 'ada' }, { $set: { name: 'Ada' } });
  // @ts-expect-error new must be a boolean
  await User.findOneAndUpdate({}, { $set: { name: 'Ada' } }, { new: 'yes' });
  // @ts-expect-error returnDocument must be 'before' or 'after'
  await User.findOneAndUpdate({}, { $set: { name: 'Ada' } }, { returnDocument: 'later' });
  // @ts-expect-error sort keys are checked on findOneAndUpdate too
  await User.findOneAndUpdate({}, { $set: { name: 'Ada' } }, { sort: { nickname: 1 } });

  const deletedByQuery = await User.findOneAndDelete({ email: 'ada@x.dev' }, { session });
  expectTypeOf(deletedByQuery).toEqualTypeOf<UserDoc | null>();
  const deletedById = await User.findOneAndDelete({ _id: orgId });
  expectTypeOf(deletedById).toEqualTypeOf<UserDoc | null>();
  // @ts-expect-error unknown filter keys are rejected on findOneAndDelete too
  await User.findOneAndDelete({ nickname: 'ada' });

  // distinct returns the value type at the path (array fields flattened to elements).
  const roles = await User.distinct('role');
  expectTypeOf(roles).toEqualTypeOf<('admin' | 'member')[]>();
  const ages = await User.distinct('age', { role: 'admin' }, { session });
  expectTypeOf(ages).toEqualTypeOf<number[]>();
  const zips = await User.distinct('address.zip');
  expectTypeOf(zips).toEqualTypeOf<string[]>();
  const tagValues = await User.distinct('tags');
  expectTypeOf(tagValues).toEqualTypeOf<string[]>();
  // @ts-expect-error unknown distinct paths are rejected
  await User.distinct('nickname');
  // @ts-expect-error distinct filter value types are checked
  await User.distinct('role', { age: 'old' });

  // The session option threads through the existing methods for transactions.
  await User.create({ name: 'Ada', email: 'ada@x.dev', orgId }, { session });
  await User.find({}, { session });
  User.findCursor({}, { session });
  await User.updateOne({}, { $set: { name: 'Ada' } }, { session, upsert: true });
  await User.countDocuments({}, { session });
  await User.deleteOne({ email: 'ada@x.dev' }, { session });
  // @ts-expect-error session must be a ClientSession
  await User.find({}, { session: 'abc' });
  // @ts-expect-error session must be a ClientSession on findCursor too
  User.findCursor({}, { session: 'abc' });

  // findOneAndUpdate returns plain narrowed snapshots like the reads.
  const plainUpdated = await User.findOneAndUpdate(
    { email: 'ada@x.dev' },
    { $inc: { age: 1 } },
    {
      returnDocument: 'after',
      select: { _id: 0, name: 1, orgId: 1 },
      populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }],
      session,
    },
  );
  const plainName: string | undefined = plainUpdated?.name;
  const plainOrgName: string | undefined = plainUpdated?.orgId?.name;
  // @ts-expect-error email was not selected by findOneAndUpdate
  const plainEmail = plainUpdated?.email;
  // @ts-expect-error plain results have no document save()
  const plainSave = plainUpdated?.save;
  void plainName;
  void plainOrgName;
  void plainEmail;
  void plainSave;

  const plainByIdUpdated = await User.findOneAndUpdate(
    { _id: '507f1f77bcf86cd799439011' },
    { $set: { name: 'Ada' } },
    { new: true },
  );
  const plainByIdName: string | undefined = plainByIdUpdated?.name;
  void plainByIdName;
  // @ts-expect-error findOneAndUpdate checks $inc targets here too
  await User.findOneAndUpdate({}, { $inc: { name: 1 } });

  const plainDeleted = await User.findOneAndDelete(
    { email: 'ada@x.dev' },
    { select: { _id: 0, name: 1 }, session },
  );
  const plainDeletedName: string | undefined = plainDeleted?.name;
  void plainDeletedName;
  const plainDeletedById = await User.findOneAndDelete(
    { _id: orgId },
    {
      populate: [{ path: 'orgId' }],
    },
  );
  const plainDeletedOrgName: string | undefined = plainDeletedById?.orgId?.name;
  void plainDeletedOrgName;
  // @ts-expect-error plain delete results have no document save() either
  const plainDeletedSave = plainDeletedById?.save;
  void plainDeletedSave;
}

// ---------- typedModel facade over an existing model (prototype B path) ----------

interface LegacyUserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  orgId?: Types.ObjectId;
}

const legacySchema = new Schema<LegacyUserDoc>({
  name: { type: String, required: true },
  email: { type: String, required: true },
  orgId: { type: Schema.Types.ObjectId, ref: 'Org' },
});

const LegacyUserModel: Model<LegacyUserDoc> = model<LegacyUserDoc>('TestLegacyUser', legacySchema);
export const LegacyUser = typedModel(LegacyUserModel);

export async function demoFacade(): Promise<void> {
  await LegacyUser.create({ name: 'Ada', email: 'ada@x.dev' });
  // @ts-expect-error unknown filter keys are rejected on the facade too
  await LegacyUser.find({ nickname: 'ada' });
  const rows = await LegacyUser.find({ name: 'Ada' });
  const firstName: string | undefined = rows[0]?.name;
  void firstName;

  const projected = await LegacyUser.find({}, { select: { _id: 0, name: 1 } });
  const projectedName: string | undefined = projected[0]?.name;
  // @ts-expect-error _id was excluded with _id: 0
  const projectedId = projected[0]?._id;
  void projectedName;
  void projectedId;

  // The legacy interface does not brand orgId, so the engine cannot know
  // its target and the path is not populatable through the facade.
  // @ts-expect-error orgId is a plain ObjectId here; brand it Ref<...> to populate
  await LegacyUser.findOne({}, { populate: [{ path: 'orgId' }] });
  // @ts-expect-error name is a string field and cannot be populated either
  await LegacyUser.findOne({}, { populate: [{ path: 'name' }] });

  // The tier-1 additions exist on the facade with the same typing rules.
  await LegacyUser.insertMany([{ name: 'Ada', email: 'ada@x.dev' }]);
  // @ts-expect-error facade insertMany elements still require required fields
  await LegacyUser.insertMany([{ name: 'Ada' }]);

  const facadeById = await LegacyUser.findOne(
    { _id: '507f1f77bcf86cd799439011' },
    {
      select: { _id: 0, name: 1 },
    },
  );
  const facadeByIdName: string | undefined = facadeById?.name;
  void facadeByIdName;

  const facadeExists: boolean = await LegacyUser.exists({ email: 'ada@x.dev' });
  void facadeExists;
  const facadeEstimated: number = await LegacyUser.estimatedDocumentCount();
  void facadeEstimated;

  await LegacyUser.find({}, { sort: { name: 1 }, skip: 0, limit: 5 });
  // @ts-expect-error unknown sort keys are rejected on the facade too
  await LegacyUser.find({}, { sort: { nickname: 1 } });

  // findCursor exists on the facade with the same narrowing.
  type FacadeCursorEl<T> = T extends AsyncIterable<infer E> ? E : never;
  const facadeCursor = LegacyUser.findCursor({}, { select: { _id: 0, name: 1 } });
  const facadeCursorEl = null as unknown as FacadeCursorEl<typeof facadeCursor>;
  const facadeCursorName: string | undefined = facadeCursorEl.name;
  // @ts-expect-error _id was excluded on the facade cursor too
  const facadeCursorId = facadeCursorEl._id;
  void facadeCursorName;
  void facadeCursorId;
  // @ts-expect-error unknown sort keys are rejected on the facade cursor too
  LegacyUser.findCursor({}, { sort: { nickname: 1 } });

  await LegacyUser.updateMany({ name: 'Ada' }, { $set: { name: 'Grace' } }, { upsert: true });
  await LegacyUser.deleteMany({ name: 'Grace' });

  // Tier-2 additions on the facade: same plain-doc and distinct typing.
  const facadeSession = null as unknown as ClientSession;
  const facadeUpdated = await LegacyUser.findOneAndUpdate(
    { email: 'ada@x.dev' },
    { $set: { name: 'Grace' } },
    { new: true, session: facadeSession },
  );
  expectTypeOf(facadeUpdated).toEqualTypeOf<LegacyUserDoc | null>();
  const facadeDeleted = await LegacyUser.findOneAndDelete(
    { _id: '507f1f77bcf86cd799439011' },
    {
      session: facadeSession,
    },
  );
  expectTypeOf(facadeDeleted).toEqualTypeOf<LegacyUserDoc | null>();
  await LegacyUser.findOneAndDelete({}, { session: facadeSession });

  const facadeNames = await LegacyUser.distinct('name');
  expectTypeOf(facadeNames).toEqualTypeOf<string[]>();
  const facadeOrgIds = await LegacyUser.distinct('orgId', {}, { session: facadeSession });
  expectTypeOf(facadeOrgIds).toEqualTypeOf<Types.ObjectId[]>();
  // @ts-expect-error unknown distinct paths are rejected on the facade too
  await LegacyUser.distinct('nickname');
  // @ts-expect-error session must be a ClientSession on the facade too
  await LegacyUser.find({}, { session: 'abc' });

  // The find-and-modify methods narrow the same way on the facade.
  const facadePlainUpdated = await LegacyUser.findOneAndUpdate(
    { email: 'ada@x.dev' },
    { $set: { name: 'Grace' } },
    { returnDocument: 'after', select: { _id: 0, name: 1 }, session: facadeSession },
  );
  const facadePlainName: string | undefined = facadePlainUpdated?.name;
  void facadePlainName;
  // @ts-expect-error email was not selected by the facade findOneAndUpdate
  const facadePlainEmail = facadePlainUpdated?.email;
  void facadePlainEmail;
  await LegacyUser.findOneAndUpdate(
    { _id: '507f1f77bcf86cd799439011' },
    {
      $set: { name: 'Grace' },
    },
  );

  const facadePlainDeleted = await LegacyUser.findOneAndDelete(
    { email: 'ada@x.dev' },
    { select: { _id: 0, name: 1 }, session: facadeSession },
  );
  const facadePlainDeletedName: string | undefined = facadePlainDeleted?.name;
  void facadePlainDeletedName;
  await LegacyUser.findOneAndDelete(
    { _id: '507f1f77bcf86cd799439011' },
    {
      select: { _id: 0, name: 1 },
    },
  );
}

// A facade document whose ref fields are branded populates exactly like
// a defineModel document — including cycles, which hand-written mutually
// recursive interfaces express directly.
interface CycleOrgDoc {
  _id: Types.ObjectId;
  name: string;
  ownerId?: Ref<'CycleUser', CycleUserDoc>;
}

interface CycleUserDoc {
  _id: Types.ObjectId;
  name: string;
  orgId?: Ref<'CycleOrg', CycleOrgDoc>;
}

const cycleUserSchema = new Schema<CycleUserDoc>({
  name: { type: String, required: true },
  orgId: { type: Schema.Types.ObjectId, ref: 'CycleOrg' },
});

const CycleUserModel: Model<CycleUserDoc> = model<CycleUserDoc>('TestCycleUser', cycleUserSchema);
export const CycleUser = typedModel(CycleUserModel);

export async function demoBrandedFacade(): Promise<void> {
  const deep = await CycleUser.findOne(
    {},
    {
      populate: [
        {
          path: 'orgId',
          select: { _id: 0, name: 1, ownerId: 1 },
          populate: [
            {
              path: 'ownerId',
              select: { _id: 0, name: 1, orgId: 1 },
              populate: [{ path: 'orgId', select: { _id: 0, name: 1 } }],
            },
          ],
        },
      ],
    },
  );
  const level1Name: string | undefined = deep?.orgId?.name;
  const level2Name: string | undefined = deep?.orgId?.ownerId?.name;
  const level3Name: string | undefined = deep?.orgId?.ownerId?.orgId?.name;
  void level1Name;
  void level2Name;
  void level3Name;

  // @ts-expect-error name is not a ref on CycleOrgDoc either
  await CycleUser.findOne({}, { populate: [{ path: 'orgId', populate: [{ path: 'name' }] }] });
}

// ---------- engine-level assertions (manual interfaces) ----------

interface ManualStudio {
  _id: Types.ObjectId;
  name: string;
}

interface ManualGame {
  _id: Types.ObjectId;
  title: string;
  studio?: Ref<'ManualStudio', ManualStudio>;
}

interface ManualProfile {
  _id: Types.ObjectId;
  game?: Ref<'ManualGame', ManualGame>;
}

interface ManualTemplate {
  _id: Types.ObjectId;
  profile?: Ref<'ManualProfile', ManualProfile>;
}

interface ChainF {
  _id: Types.ObjectId;
  name: string;
}
interface ChainE {
  _id: Types.ObjectId;
  f?: Ref<'ChainF', ChainF>;
}
interface ChainD {
  _id: Types.ObjectId;
  e?: Ref<'ChainE', ChainE>;
}
interface ChainC {
  _id: Types.ObjectId;
  d?: Ref<'ChainD', ChainD>;
}
interface ChainB {
  _id: Types.ObjectId;
  c?: Ref<'ChainC', ChainC>;
}
interface ChainA {
  _id: Types.ObjectId;
  b?: Ref<'ChainB', ChainB>;
}

describe('populate engine', () => {
  it('offers exactly the ref paths for autocomplete, including dot-paths', () => {
    expectTypeOf<keyof PopulateMapFrom<UserDoc>>().toEqualTypeOf<'orgId' | 'address.orgId'>();
    // Reverse-populate items accept any virtual path, widening the input
    // union's `path` to string; forward items stay exact (asserted above).
    type Pop = Exclude<PopulateInput<UserDoc, undefined, undefined>, readonly unknown[]>;
    expectTypeOf<Pop['path']>().toEqualTypeOf<string>();
  });

  it('allows four populate levels and rejects a fifth', () => {
    type FourLevels = {
      path: 'b';
      populate: [{ path: 'c'; populate: [{ path: 'd'; populate: [{ path: 'e' }] }] }];
    };
    expectTypeOf<FourLevels extends TypedPopulate<ChainA> ? true : false>().toEqualTypeOf<true>();

    type FiveLevels = {
      path: 'b';
      populate: [
        {
          path: 'c';
          populate: [{ path: 'd'; populate: [{ path: 'e'; populate: [{ path: 'f' }] }] }];
        },
      ];
    };
    expectTypeOf<FiveLevels extends TypedPopulate<ChainA> ? true : false>().toEqualTypeOf<false>();
  });

  it('rejects a nested populate omitted by the nested select', () => {
    expectTypeOf<
      ValidatePopulate<
        ManualTemplate,
        undefined,
        {
          path: 'profile';
          select: { _id: 1 };
          populate: { path: 'game' };
        }
      >
    >().toEqualTypeOf<IllegalProjection<'populate path must be included in fields'>>();
  });

  it('composes projection then populate into the read result', () => {
    expectTypeOf<
      ReadResult<
        ManualTemplate,
        undefined,
        { path: 'profile'; populate: { path: 'game'; select: { title: 1 } } }
      >
    >().toEqualTypeOf<{
      _id: Types.ObjectId;
      profile:
        | { _id: Types.ObjectId; game: { _id: Types.ObjectId; title: string } | null | undefined }
        | null
        | undefined;
    }>();
  });
});

describe('schema sync surface', () => {
  it('accepts declarative indexes and a named unique option', () => {
    const Indexed = defineModel(
      'Indexed',
      {
        email: f.string({ required: true, unique: { name: 'email_uq' } }),
        orgId: f.ref(Org),
        expiresAt: f.date(),
      },
      {
        collection: stubCollection,
        indexes: [
          { keys: { orgId: 1, email: -1 }, options: { name: 'org_email_idx' } },
          { keys: { expiresAt: 1 }, options: { expireAfterSeconds: 60 } },
          { keys: { email: 'text' }, options: { weights: { email: 10 } } },
        ],
      },
    );
    expectTypeOf(Indexed.toJsonSchema).toEqualTypeOf<
      () => {
        $jsonSchema: Record<string, unknown>;
      }
    >();
    void defineModel(
      'BadIndex',
      { name: f.string() },
      {
        collection: stubCollection,
        // @ts-expect-error index directions are 1, -1, or a named index kind
        indexes: [{ keys: { name: 2 } }],
      },
    );
  });
});

describe('BSON field kinds', () => {
  const BsonTypes = defineModel(
    'BsonTypes',
    {
      count: f.bigint({ required: true }),
      price: f.decimal(),
      blob: f.binary(),
      meta: f.json(),
      anything: f.bson(),
      embedding: f.vector(3),
      label: f.string(),
    },
    { collection: stubCollection },
  );
  type BsonDoc = DocOf<typeof BsonTypes.schemaDef>;

  it('derives document shapes for the new kinds', () => {
    expectTypeOf<BsonDoc['count']>().toEqualTypeOf<bigint>();
    expectTypeOf<BsonDoc['price']>().toEqualTypeOf<Decimal128 | undefined>();
    expectTypeOf<BsonDoc['blob']>().toEqualTypeOf<Uint8Array | undefined>();
    expectTypeOf<BsonDoc['embedding']>().toExtend<readonly number[] | undefined>();
  });

  it('accepts boundary-friendly insert, filter, and $inc inputs', async () => {
    await BsonTypes.create({ count: 5, price: '12.50', embedding: [0.1, 0.2, 0.3] });
    await BsonTypes.create({
      count: 5n,
      price: Decimal128.fromString('1.00'),
      meta: { nested: [1, true] },
    });
    await BsonTypes.find({ count: { $gte: 5n }, price: { $gte: '10.00' } });
    await BsonTypes.updateOne({ label: 'x' }, { $inc: { count: 1n } });
    await BsonTypes.updateOne({ label: 'x' }, { $inc: { count: 1, price: '0.50' } });
    // @ts-expect-error decimal filters take decimal text or Decimal128, not numbers
    await BsonTypes.find({ price: { $gte: 10.5 } });
    // @ts-expect-error bigint filters take bigint or number, not strings
    await BsonTypes.find({ count: '5' });
    // @ts-expect-error $inc exists only on numeric fields
    await BsonTypes.updateOne({ label: 'x' }, { $inc: { label: 1 } });
  });
});

describe('update operators, onUpdate, upsert and firstOrThrow', () => {
  const OpsTypes = defineModel(
    'OpsTypes',
    {
      label: f.string({ required: true }),
      count: f.bigint(),
      ratio: f.number(),
      tags: f.array(f.string()),
      touchedAt: f.date(),
    },
    { collection: stubCollection },
  );

  it('types $mul/$pop/$min/$max/$currentDate by field kind', async () => {
    await OpsTypes.updateOne(
      { label: 'x' },
      { $mul: { count: 2n, ratio: 2 }, $pop: { tags: -1 }, $currentDate: { touchedAt: true } },
    );
    await OpsTypes.updateOne({ label: 'x' }, { $min: { count: 5n }, $max: { label: 'm' } });
    // @ts-expect-error $mul exists only on numeric fields
    await OpsTypes.updateOne({ label: 'x' }, { $mul: { label: 2 } });
    // @ts-expect-error $pop exists only on array fields
    await OpsTypes.updateOne({ label: 'x' }, { $pop: { label: 1 } });
    // @ts-expect-error $pop takes only 1 or -1
    await OpsTypes.updateOne({ label: 'x' }, { $pop: { tags: 2 } });
    // @ts-expect-error $currentDate exists only on date fields
    await OpsTypes.updateOne({ label: 'x' }, { $currentDate: { label: true } });
  });

  it('makes onUpdate fields optional on insert', async () => {
    const OnUpd = defineModel(
      'OnUpdTypes',
      {
        name: f.string({ required: true }),
        editedAt: f.date({ onUpdate: true }),
      },
      { collection: stubCollection },
    );
    await OnUpd.create({ name: 'x' });
    expectTypeOf<DocOf<typeof OnUpd.schemaDef>['editedAt']>().toEqualTypeOf<Date | undefined>();
  });

  it('types upsert args and firstOrThrow results', async () => {
    await User.upsert(
      { email: 'a@x.dev' },
      {
        create: { name: 'A', email: 'a@x.dev', orgId: orgId },
        update: { $set: { name: 'B' } },
      },
    );
    const thrown = await User.firstOrThrow({ email: 'a@x.dev' });
    expectTypeOf<typeof thrown>().toEqualTypeOf<UserDoc>();
    const upserted = await User.upsert(
      { email: 'a@x.dev' },
      {
        create: { name: 'A', email: 'a@x.dev', orgId: orgId },
        update: { $set: { name: 'B' } },
      },
      { select: { name: 1 } },
    );
    expectTypeOf<typeof upserted>().toEqualTypeOf<{ _id: Types.ObjectId; name: string }>();
  });
});

describe('reverse populate', () => {
  it('attaches the target doc array at the virtual path', () => {
    type Result = ReadResult<
      UserDoc,
      undefined,
      { path: 'posts'; foreignField: 'authorId'; model: typeof PostLike }
    >;
    expectTypeOf<Result>().toEqualTypeOf<UserDoc & { posts: DocOf<typeof PostLike.schemaDef>[] }>();
  });

  it('uses justOne for a single attached doc', () => {
    type Result = ReadResult<
      UserDoc,
      undefined,
      {
        path: 'post';
        foreignField: 'authorId';
        localField: '_id';
        justOne: true;
        model: typeof PostLike;
      }
    >;
    expectTypeOf<Result>().toEqualTypeOf<
      UserDoc & { post: DocOf<typeof PostLike.schemaDef> | null }
    >();
  });

  it('narrows attached docs by the item select and requires a model', async () => {
    type Result = ReadResult<
      UserDoc,
      undefined,
      { path: 'posts'; foreignField: 'authorId'; model: typeof PostLike; select: { title: 1 } }
    >;
    expectTypeOf<Result>().toEqualTypeOf<
      UserDoc & { posts: { _id: Types.ObjectId; title: string }[] }
    >();
    await User.find({}, { populate: { path: 'posts', foreignField: 'authorId', model: PostLike } });
    // @ts-expect-error reverse items still require a model to resolve the target
    await User.find({}, { populate: { path: 'posts', foreignField: 'authorId' } });
  });
});

describe('discriminated variants', () => {
  const VariantPost = defineModel(
    'VariantPost',
    {
      kind: f.enum(['article', 'tutorial'], { required: true }),
      title: f.string({ required: true }),
      views: f.number({ default: 0 }),
    },
    { collection: stubCollection, discriminator: 'kind', timestamps: true },
  );
  const Article = VariantPost.variant('article', { summary: f.string({ required: true }) });
  type ArticleDoc = (typeof Article)['__doc'];

  it('narrows the discriminator and merges variant fields', () => {
    expectTypeOf<ArticleDoc['kind']>().toEqualTypeOf<'article'>();
    expectTypeOf<ArticleDoc['summary']>().toEqualTypeOf<string>();
    expectTypeOf<ArticleDoc['title']>().toEqualTypeOf<string>();
    expectTypeOf<ArticleDoc['createdAt']>().toEqualTypeOf<Date>();
  });

  it('stamps the discriminator instead of requiring it on insert', async () => {
    await Article.create({ title: 'T', summary: 'S' });
    // @ts-expect-error variant fields are required on the variant's own inserts
    await Article.create({ title: 'T' });
    // @ts-expect-error the discriminator is fixed to the variant literal
    await Article.create({ title: 'T', summary: 'S', kind: 'tutorial' });
  });

  it('is a type error to call variant() without a discriminator', () => {
    const bad = User.variant('x', {});
    expectTypeOf<typeof bad>().toEqualTypeOf<never>();
  });
});

describe('aggregate', () => {
  it('types the result rows by the given type parameter', async () => {
    const rows = await User.aggregate<{ _id: Types.ObjectId; posts: number }>([
      { $group: { _id: '$_id', posts: { $sum: 1 } } },
    ]);
    expectTypeOf<typeof rows>().toEqualTypeOf<{ _id: Types.ObjectId; posts: number }[]>();
  });

  it('infers result rows from the pipeline stages', async () => {
    const limited = await User.aggregate([{ $limit: 1 }]);
    expectTypeOf<typeof limited>().toEqualTypeOf<UserDoc[]>();

    const grouped = await User.aggregate([
      { $match: { age: { $gte: 18 } } },
      { $group: { _id: '$role', n: { $sum: 1 }, avgAge: { $avg: '$age' } } },
      { $sort: { n: -1 } },
    ]);
    expectTypeOf<(typeof grouped)[number]['n']>().toEqualTypeOf<number>();
    expectTypeOf<(typeof grouped)[number]['avgAge']>().toEqualTypeOf<number>();
    expectTypeOf<(typeof grouped)[number]['_id']>().toEqualTypeOf<UserDoc['role']>();

    const counted = await User.aggregate([{ $count: 'n' }]);
    expectTypeOf<(typeof counted)[number]>().toEqualTypeOf<{ n: number }>();

    const projected = await User.aggregate([{ $project: { name: 1, email: 1 } }]);
    expectTypeOf<(typeof projected)[number]['name']>().toEqualTypeOf<string>();
    expectTypeOf<(typeof projected)[number]>().not.toHaveProperty('age');
  });

  it('rejects unknown fields in inferred pipelines', async () => {
    // @ts-expect-error unknown $match field
    await User.aggregate([{ $match: { nmae: 'Ada' } }]);
    // @ts-expect-error $sum of a string field
    await User.aggregate([{ $group: { _id: '$role', n: { $sum: '$name' } } }]);
    await User.aggregate([
      { $group: { _id: '$role', n: { $sum: 1 } } },
      // @ts-expect-error unknown $sort field after $group
      { $sort: { name: -1 } },
    ]);
  });
});
