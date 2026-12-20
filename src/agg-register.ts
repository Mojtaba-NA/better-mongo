import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { aggModuleSource, parseAggSource } from './agg-file.ts';

function loadAgg(url: string): { format: 'module'; shortCircuit: true; source: string } {
  const filePath = fileURLToPath(url);
  const source = readFileSync(filePath, 'utf8');
  const parsed = parseAggSource(source);
  if (!parsed.ok) {
    throw new Error(`strict-mongo: ${filePath}: ${parsed.message}`);
  }
  return {
    format: 'module',
    shortCircuit: true,
    source: aggModuleSource(parsed.file.pipeline),
  };
}

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !url.endsWith('.agg')) {
        return nextLoad(url, context);
      }
      return loadAgg(url);
    },
  });
} else {
  nodeModule.register('./agg-loader.js', import.meta.url);
}
