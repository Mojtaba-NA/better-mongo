#!/usr/bin/env node
import { resolve } from 'node:path';

function usage(): never {
  console.error('Usage: strict-mongo-check [--project tsconfig.json] [files...]');
  process.exit(2);
}

const args = process.argv.slice(2);
let tsconfigPath = 'tsconfig.json';
const files: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === undefined) usage();
  if (arg === '--help' || arg === '-h') usage();
  if (arg === '--project' || arg === '-p') {
    const next = args[i + 1];
    if (next === undefined) usage();
    tsconfigPath = next;
    i += 1;
    continue;
  }
  if (arg.startsWith('-')) usage();
  files.push(arg);
}

let checkProject: typeof import('./inline-project.ts').checkProject;
try {
  ({ checkProject } = await import('./inline-project.ts'));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("Cannot find package 'typescript'") || message.includes('typescript')) {
    console.error(
      'strict-mongo-check needs TypeScript 7.1. Install it with: npm install -D typescript',
    );
    process.exit(1);
  }
  throw err;
}

const result = await checkProject({
  tsconfigPath: resolve(tsconfigPath),
  ...(files.length > 0 ? { files } : {}),
});

for (const diagnostic of result.diagnostics) {
  console.error(
    `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} - ${diagnostic.message}`,
  );
}

if (result.diagnostics.length > 0) process.exit(1);
