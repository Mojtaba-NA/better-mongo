import { Org, User } from './models';

const stages = [
  { $match: { age: { $gte: 18 } } },
  { $group: { _id: '$role', n: { $sum: 1 }, avgAge: { $avg: '$age' } } },
  { $sort: { n: -1 } },
] as const;

await User.aggregate([
  { $match: { age: { $gte: 18 } } },
  {
    $lookup: {
      from: 'InlineOrg',
      localField: 'orgId',
      foreignField: '_id',
      as: 'org',
    },
  },
  { $unwind: '$org' },
  {
    $project: {
      name: 1,
      orgName: '$org.name',
      label: { $cond: [{ $gte: ['$age', 18] }, 'adult', 'minor'] },
    },
  },
]);

await User.aggregate(stages);
await Org.aggregate([{ $match: { name: 'Acme' } }]);
