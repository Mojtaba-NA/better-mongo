// Scratch file: experiment against the database seeded by main.ts.
//
// Run `pnpm run playground` once to seed, then edit this file freely and
// run `pnpm run playground:scratch`. Nothing here drops data.
//
// Ideas to try (uncomment and tweak):
//   await User.find({ age: { $gte: 30 } })
//   await User.findOne({}, { select: { _id: 0, name: 1, orgId: 1 }, populate: [{ path: 'orgId' }] })
//   await User.updateOne({ email: 'ada@x.dev' }, { $inc: { age: 1 } })
//   await Org.find({}, { populate: [{ path: 'ownerId' }] })
//   User.collection // escape hatch: the raw driver collection
//
// Watch your editor: completion offers ref paths (including dotted ones
// like 'address.orgId') and select keys as you type, and the compiler
// rejects mistyped creates, non-ref populate paths, excluded-field
// reads, and populate paths missing from your select — try breaking
// something on purpose.

import { inspect } from 'node:util';
import { MongoClient } from 'mongodb';
import { createPlaygroundModels } from './models.ts';

const uri =
  process.env.STRICT_MONGO_PLAYGROUND_URI ??
  'mongodb://127.0.0.1:27028/strict-mongo-playground?directConnection=true';

const client = new MongoClient(uri);
await client.connect();

try {
  const { Org, User } = createPlaygroundModels(client.db());
  console.log('users:', await User.countDocuments(), ' orgs:', await Org.countDocuments());

  const grouped = await User.aggregate([
    { $match: { age: { $gte: 18 } } },
    { $group: { _id: '$role', n: { $sum: 1 }, avgAge: { $avg: '$age' } } },
    { $sort: { n: -1 } },
  ]);

  console.log(inspect(grouped, { depth: 4, colors: true }));

  const first = grouped[0];
  if (first !== undefined) {
    const role: typeof first._id = first._id; // 'admin' | 'member'
    const count: number = first.n;
    void role;
    void count;
  }

  const everyone = await User.find({}, { select: { _id: 0, name: 1, email: 1 } });
  console.log(inspect(everyone, { depth: 4, colors: true }));
} finally {
  await client.close();
}
