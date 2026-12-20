import { User } from './models';

// biome-ignore format: trailing space after the comma is the completion fixture
await User.aggregate([{ $match: { name: 'Ada',  } }]);
