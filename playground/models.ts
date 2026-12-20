// Shared playground models. Edit freely — this file is yours to break.
//
// Org <-> User form a cycle. User.orgId uses the model form of f.ref, so
// its target type is declared in the schema and populate items for it
// name no model. Org.ownerId is the string-form edge that closes the
// cycle; populate through it is shallow (see main.ts, section 5).
//
// Models are built by createPlaygroundModels(db) so the caller owns the
// connection; each defineModel receives its driver collection directly.

import type { Db } from 'mongodb';
import { Schema, model, type Model, type Types } from 'mongoose';
import { defineModel, f, type Ref } from '../src/index.ts';
import { typedModel } from '../src/mongoose.ts';

export function createPlaygroundModels(db: Db) {
  const Org = defineModel(
    'PlayOrg',
    {
      name: f.string({ required: true }),
      ownerId: f.ref('PlayUser'),
    },
    { collection: db.collection('playorgs') },
  );

  const User = defineModel(
    'PlayUser',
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
    { collection: db.collection('playusers'), timestamps: true },
  );

  // One-directional forward reference: Parent is defined before Child
  // exists, so its ref is a lazy thunk resolved at populate time.
  // Child's back edge stays string-form.
  const Parent = defineModel(
    'PlayParent',
    {
      name: f.string({ required: true }),
      childId: f.ref(() => Child),
    },
    { collection: db.collection('playparents') },
  );

  const Child = defineModel(
    'PlayChild',
    {
      name: f.string({ required: true }),
      parentId: f.ref('PlayParent'),
    },
    { collection: db.collection('playchildren') },
  );

  return { Org, User, Parent, Child, LegacyUser };
}

export type PlaygroundModels = ReturnType<typeof createPlaygroundModels>;
export type OrgDoc = PlaygroundModels['Org']['__doc'];
export type UserDoc = PlaygroundModels['User']['__doc'];

// The typedModel facade over a hand-written interface and an existing
// Mongoose schema — the zero-migration ramp. Brand ref fields with
// Ref<Name, TargetDoc> and facade populate derives everything from the
// interface, cycles included (mutually recursive interfaces are legal
// TypeScript). Unbranded ObjectId fields are not populatable.
export interface LegacyOrgDoc {
  _id: Types.ObjectId;
  name: string;
  ownerId?: Ref<'PlayUser', LegacyUserDoc>;
}

export interface LegacyUserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  orgId?: Ref<'PlayOrg', LegacyOrgDoc>;
}

// Mongoose-side registrations over the same collections the driver-based
// models write to, so facade populate can resolve refs by model name.
model(
  'PlayOrg',
  new Schema({ name: String, ownerId: { type: Schema.Types.ObjectId, ref: 'PlayUser' } }),
  'playorgs',
);
model(
  'PlayUser',
  new Schema({
    name: String,
    email: String,
    orgId: { type: Schema.Types.ObjectId, ref: 'PlayOrg' },
  }),
  'playusers',
);

const legacySchema = new Schema<LegacyUserDoc>({
  name: { type: String, required: true },
  email: { type: String, required: true },
  orgId: { type: Schema.Types.ObjectId, ref: 'PlayOrg' },
});

const LegacyUserModel: Model<LegacyUserDoc> = model<LegacyUserDoc>('PlayLegacyUser', legacySchema);

export const LegacyUser = typedModel(LegacyUserModel);
