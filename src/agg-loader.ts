import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { aggModuleSource, parseAggSource } from './agg-file.ts';

interface LoadResult {
  format: 'module';
  shortCircuit: true;
  source: string;
}

/**
 * Node loader hook: turn a `.agg` file into a module that exports
 * `pipeline`, `run(model)`, and a default query object. Types come from
 * the content mapper at compile time; this loader is runtime-only.
 */
export async function load(
  url: string,
  context: unknown,
  nextLoad: (url: string, context: unknown) => Promise<unknown>,
): Promise<unknown> {
  if (!url.startsWith('file:') || !url.endsWith('.agg')) {
    return nextLoad(url, context);
  }
  const filePath = fileURLToPath(url);
  const source = await readFile(filePath, 'utf8');
  const parsed = parseAggSource(source);
  if (!parsed.ok) {
    throw new Error(`strict-mongo: ${filePath}: ${parsed.message}`);
  }
  const result: LoadResult = {
    format: 'module',
    shortCircuit: true,
    source: aggModuleSource(parsed.file.pipeline),
  };
  return result;
}
