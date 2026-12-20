import { defineModel, f } from '../../dist/index.js';

const stub = (collectionName) => ({ collectionName });

export const Org = defineModel(
  'AggOrg',
  { name: f.string({ required: true }) },
  { collection: stub('aggorgs') },
);

export const User = defineModel(
  'AggUser',
  {
    name: f.string({ required: true }),
    age: f.number(),
    role: f.enum(['admin', 'member'], { default: 'member' }),
    orgId: f.ref(Org, { required: true }),
  },
  { collection: stub('aggusers'), timestamps: true },
);
