import { defineModel, f, type CollectionLike } from 'strict-mongo';

const stub = (collectionName: string) => ({ collectionName }) as unknown as CollectionLike<never>;

export const Org = defineModel(
  'InlineOrg',
  { name: f.string({ required: true }) },
  { collection: stub('inlineorgs') },
);

export const User = defineModel(
  'InlineUser',
  {
    name: f.string({ required: true }),
    age: f.number(),
    role: f.enum(['admin', 'member'], { default: 'member' }),
    tags: f.array(f.string()),
    orgId: f.ref(Org, { required: true }),
  },
  { collection: stub('inlineusers'), timestamps: true },
);
