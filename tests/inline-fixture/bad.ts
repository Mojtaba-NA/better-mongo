import { User } from './models';

await User.aggregate([{ $match: { nmae: 'Ada' } }]);
await User.aggregate([{ $group: { _id: '$role', n: { $sum: '$name' } } }]);
