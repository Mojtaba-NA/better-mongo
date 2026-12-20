import adults from './adults.agg';

const seen = [];
const model = {
  async aggregate(pipeline) {
    seen.push(pipeline);
    return [{ _id: '1', name: 'Ada', orgName: 'Acme', label: 'adult' }];
  },
};

const rows = await adults.run(model);
if (rows[0]?.orgName !== 'Acme') {
  throw new Error(`unexpected rows: ${JSON.stringify(rows)}`);
}
if (!Array.isArray(seen[0]) || seen[0].length !== 4) {
  throw new Error(`pipeline not loaded: ${JSON.stringify(seen)}`);
}
console.log('loader smoke ok');
