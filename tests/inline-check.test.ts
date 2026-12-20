import { readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkProject, completeProject, hoverProject } from '../src/inline-project.js';

const fixture = resolve('tests/inline-fixture');
const tsconfigPath = resolve(fixture, 'tsconfig.json');

describe('inline aggregate checker', () => {
  it('accepts literal and const pipelines, including $lookup and $cond', async () => {
    const result = await checkProject({
      tsconfigPath,
      files: [resolve(fixture, 'good.ts')],
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.calls.length).toBeGreaterThanOrEqual(3);
    expect(result.calls.some((call) => call.resultType?.includes('"orgName"'))).toBe(true);
  });

  it('reports unknown fields and invalid accumulators', async () => {
    const result = await checkProject({
      tsconfigPath,
      files: [resolve(fixture, 'bad.ts')],
    });
    expect(result.diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(result.diagnostics.some((item) => item.message.includes('nmae'))).toBe(true);
    expect(result.diagnostics.some((item) => /sum|name/i.test(item.message))).toBe(true);
  });

  it('matches editor paths whose drive letter case differs', async () => {
    const file = resolve(fixture, 'bad.ts').replace(/^([A-Za-z]):/, (_, drive: string) => {
      return `${drive.toLowerCase()}:`;
    });
    const result = await checkProject({
      tsconfigPath,
      files: [file],
    });
    expect(result.diagnostics.some((item) => item.message.includes('nmae'))).toBe(true);
  });

  it('hovers the walker result type', async () => {
    const file = resolve(fixture, 'good.ts');
    const source = await readFile(file, 'utf8');
    const position = source.indexOf('User.aggregate');
    const hover = await hoverProject(tsconfigPath, file, position);
    expect(hover?.markdown).toContain('orgName');
    expect(hover?.markdown).toContain('"adult" | "minor"');
  });

  it('completes model fields inside a $match filter', async () => {
    const file = resolve(fixture, 'good.ts');
    const source = await readFile(file, 'utf8');
    const call = source.indexOf('await User.aggregate([');
    const position = source.indexOf('$match: {', call) + '$match: {'.length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.some((item) => item.label === 'age')).toBe(true);
    expect(items.some((item) => item.label === 'role')).toBe(true);
    expect(items.some((item) => item.label === '$gte')).toBe(false);
  });

  it('completes match operators inside a field predicate', async () => {
    const file = resolve(fixture, 'good.ts');
    const source = await readFile(file, 'utf8');
    const call = source.indexOf('await User.aggregate([');
    const position = source.indexOf('age: {', call) + 'age: {'.length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.some((item) => item.label === '$gte')).toBe(true);
    expect(items.some((item) => item.label === '$gt')).toBe(true);
    expect(items.some((item) => item.label === 'age')).toBe(false);
  });

  it('completes $match fields on a one-line pipeline after a quoted import', async () => {
    const file = resolve(fixture, 'bad.ts');
    const source = await readFile(file, 'utf8');
    const position = source.indexOf('$match: {') + '$match: {'.length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.some((item) => item.label === 'age')).toBe(true);
    expect(items.some((item) => item.label === 'role')).toBe(true);
  });

  it('completes $match fields after a closed string on the same line', async () => {
    const file = resolve(fixture, 'quoted.ts');
    const source = await readFile(file, 'utf8');
    const position = source.indexOf("'Ada', ") + "'Ada', ".length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.some((item) => item.label === 'age')).toBe(true);
    expect(items.some((item) => item.label === 'role')).toBe(true);
  });

  it('completes $lookup localField with refs to the chosen model', async () => {
    const file = resolve(fixture, 'good.ts');
    const source = await readFile(file, 'utf8');
    const call = source.indexOf('await User.aggregate([');
    const position = source.indexOf("localField: '", call) + "localField: '".length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.map((item) => item.label)).toEqual(['orgId']);
  });

  it('accepts $lookup.from as a collection name', async () => {
    const file = resolve(fixture, 'lookup-coll.ts');
    await writeFile(
      file,
      `import { User } from './models';

await User.aggregate([
  {
    $lookup: {
      from: 'inlineorgs',
      localField: 'orgId',
      foreignField: '_id',
      as: 'org',
    },
  },
]);
`,
    );
    try {
      const result = await checkProject({ tsconfigPath, files: [file] });
      expect(result.diagnostics).toEqual([]);
      expect(result.calls[0]?.resultType).toContain('"org"');
    } finally {
      await unlink(file);
    }
  });

  it('completes $lookup foreignField from the chosen model', async () => {
    const file = resolve(fixture, 'good.ts');
    const source = await readFile(file, 'utf8');
    const call = source.indexOf('await User.aggregate([');
    const position = source.indexOf("foreignField: '", call) + "foreignField: '".length;
    const items = await completeProject(tsconfigPath, file, position);
    expect(items.some((item) => item.label === '_id')).toBe(true);
    expect(items.some((item) => item.label === 'name')).toBe(true);
    expect(items.some((item) => item.label === 'age')).toBe(false);
    expect(items.some((item) => item.label === 'orgId')).toBe(false);
  });
});
