import { resolve } from 'node:path';
import { API } from 'typescript/sync';
import {
  checkInlineAggregates,
  completeInlineAggregate,
  hoverInlineAggregate,
  type CheckInlineResult,
  type CompletionInfo,
  type HoverInfo,
} from './inline-check.ts';

export interface CheckProjectOptions {
  tsconfigPath: string;
  files?: readonly string[];
}

export async function checkProject(opts: CheckProjectOptions): Promise<CheckInlineResult> {
  const tsconfigPath = resolve(opts.tsconfigPath);
  const api = new API();
  try {
    const parsed = api.parseConfigFile(tsconfigPath);
    if (parsed.errors.length > 0) {
      return {
        diagnostics: parsed.errors.map((error) => ({
          file: error.fileName ?? tsconfigPath,
          start: error.pos,
          length: Math.max(1, error.end - error.pos),
          line: (error.startPosition?.line ?? 0) + 1,
          column: (error.startPosition?.character ?? 0) + 1,
          message: error.text,
        })),
        calls: [],
      };
    }
    const program = api.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
    try {
      return await checkInlineAggregates(program, program.getProject().checker, opts.files);
    } finally {
      program.dispose();
    }
  } finally {
    api.close();
  }
}

async function withProgram<T>(
  tsconfigPath: string,
  run: (program: object, checker: object) => Promise<T>,
): Promise<T> {
  const api = new API();
  try {
    const parsed = api.parseConfigFile(resolve(tsconfigPath));
    const program = api.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
    try {
      return await run(program, program.getProject().checker);
    } finally {
      program.dispose();
    }
  } finally {
    api.close();
  }
}

export async function hoverProject(
  tsconfigPath: string,
  fileName: string,
  position: number,
): Promise<HoverInfo | undefined> {
  return withProgram(tsconfigPath, (program, checker) =>
    hoverInlineAggregate(program, checker, fileName, position),
  );
}

export async function completeProject(
  tsconfigPath: string,
  fileName: string,
  position: number,
): Promise<CompletionInfo[]> {
  return withProgram(tsconfigPath, (program, checker) =>
    completeInlineAggregate(program, checker, fileName, position),
  );
}
