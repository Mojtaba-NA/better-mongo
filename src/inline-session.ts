import { API } from 'typescript/async';
import {
  checkInlineAggregates,
  completeInlineAggregate,
  hoverInlineAggregate,
  sourceFileFor,
  type CheckInlineResult,
  type CompletionInfo,
  type HoverInfo,
} from './inline-check.ts';

export interface LanguageServerSession {
  check(fileName: string): Promise<(CheckInlineResult & { text: string }) | undefined>;
  hover(fileName: string, position: number): Promise<HoverInfo | undefined>;
  complete(fileName: string, position: number): Promise<CompletionInfo[]>;
  dispose(): Promise<void>;
}

type SessionApi = Awaited<ReturnType<typeof API.fromLSPConnection>>;
type SessionSnapshot = Awaited<ReturnType<SessionApi['getCurrentLanguageServerSnapshot']>>;

function isMissingSnapshot(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /snapshot \d+ not found/i.test(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function disposeSnapshot(snapshot: SessionSnapshot): Promise<void> {
  try {
    await snapshot.dispose();
  } catch {
    // The language server may already have discarded this snapshot.
  }
}

async function withSnapshot<T>(
  api: SessionApi,
  run: (snapshot: SessionSnapshot) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    let snapshot: SessionSnapshot | undefined;
    try {
      snapshot = await api.getCurrentLanguageServerSnapshot();
      return await run(snapshot);
    } catch (error) {
      lastError = error;
      if (!isMissingSnapshot(error) || attempt === 4) throw error;
      await delay(40);
    } finally {
      if (snapshot !== undefined) await disposeSnapshot(snapshot);
    }
  }
  throw lastError;
}

export async function createLanguageServerSession(opts: {
  pipe: string;
}): Promise<LanguageServerSession> {
  const api = await API.fromLSPConnection({ pipe: opts.pipe });
  let chain = Promise.resolve();
  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    check(fileName) {
      return enqueue(() =>
        withSnapshot(api, async (snapshot) => {
          const project = await snapshot.getDefaultProjectForFile(fileName);
          if (project === undefined) return undefined;
          const source = await sourceFileFor(project.program, fileName);
          if (source === undefined) return undefined;
          const result = await checkInlineAggregates(project.program, project.checker, [fileName]);
          return { ...result, text: source.text };
        }),
      );
    },
    hover(fileName, position) {
      return enqueue(() =>
        withSnapshot(api, async (snapshot) => {
          const project = await snapshot.getDefaultProjectForFile(fileName);
          if (project === undefined) return undefined;
          return hoverInlineAggregate(project.program, project.checker, fileName, position);
        }),
      );
    },
    complete(fileName, position) {
      return enqueue(() =>
        withSnapshot(api, async (snapshot) => {
          const project = await snapshot.getDefaultProjectForFile(fileName);
          if (project === undefined) return [];
          return completeInlineAggregate(project.program, project.checker, fileName, position);
        }),
      );
    },
    async dispose() {
      await api.close();
    },
  };
}
