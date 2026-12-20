import adults from './adults.agg';
import { User } from './models.mjs';

const rows = await adults.run(User);
const first = rows[0];
if (first !== undefined) {
  const orgName: string = first.orgName;
  const label: 'adult' | 'minor' = first.label;
  void orgName;
  void label;
}
