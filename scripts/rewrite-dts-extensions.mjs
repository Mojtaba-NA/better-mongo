import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RELATIVE_TS = /((?:from|import\()\s*['"])(\.\.?\/[^'"]*?)\.ts(['"])/g;

function rewriteDir(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteDir(path);
      continue;
    }
    if (!path.endsWith('.d.ts')) {
      continue;
    }
    const source = readFileSync(path, 'utf8');
    const next = source.replace(RELATIVE_TS, '$1$2.js$3');
    if (next !== source) {
      writeFileSync(path, next);
    }
  }
}

rewriteDir('dist');
