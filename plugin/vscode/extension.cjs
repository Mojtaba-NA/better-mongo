const vscode = require('vscode');
const { existsSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const SELECTOR = [
  { language: 'typescript', scheme: 'file' },
  { language: 'typescriptreact', scheme: 'file' },
];

const SESSION_TIMEOUT_MS = 1500;

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function typescriptExtension() {
  return (
    vscode.extensions.getExtension('TypeScriptTeam.native-preview') ??
    vscode.extensions.getExtension('TypeScriptTeam.vscode-typescript-nightly') ??
    vscode.extensions.getExtension('vscode.typescript-language-features')
  );
}

async function loadSessionApi() {
  const dist = resolve(__dirname, '../../dist/inline-session.js');
  return import(pathToFileURL(dist).href);
}

async function loadProjectApi() {
  const dist = resolve(__dirname, '../../dist/inline-project.js');
  return import(pathToFileURL(dist).href);
}

function toRange(document, start, length) {
  const from = document.positionAt(start);
  const to = document.positionAt(start + Math.max(1, length));
  return new vscode.Range(from, to);
}

function tsconfigFor(document) {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  const stop = folder === undefined ? undefined : folder.uri.fsPath;
  let dir = dirname(document.uri.fsPath);
  while (true) {
    const candidate = resolve(dir, 'tsconfig.json');
    if (existsSync(candidate)) return candidate;
    if (stop !== undefined && dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (stop === undefined) return undefined;
  const root = resolve(stop, 'tsconfig.json');
  return existsSync(root) ? root : undefined;
}

function toDiagnostics(document, items) {
  return items.map((item) => {
    const diagnostic = new vscode.Diagnostic(
      toRange(document, item.start, item.length),
      item.message,
      vscode.DiagnosticSeverity.Error,
    );
    diagnostic.source = 'strict-mongo';
    return diagnostic;
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function completionRange(document, position) {
  const before = document.lineAt(position).text.slice(0, position.character);
  const word = before.match(/\$?[A-Za-z_][\w$]*$|\$/);
  if (word !== null) {
    return new vscode.Range(position.translate(0, -word[0].length), position);
  }
  const quoted = before.match(/(['"])([^'"]*)$/);
  if (quoted !== null) {
    return new vscode.Range(position.translate(0, -quoted[2].length), position);
  }
  return new vscode.Range(position, position);
}

function toCompletionItem(item, range) {
  const kind =
    item.kind === 'field' ? vscode.CompletionItemKind.Field : vscode.CompletionItemKind.Keyword;
  const completion = new vscode.CompletionItem(item.label, kind);
  completion.range = range;
  completion.filterText = item.label;
  completion.insertText = item.label;
  completion.sortText = `0-${item.label}`;
  completion.detail = 'strict-mongo';
  return completion;
}

function activate(context) {
  const diagnostics = vscode.languages.createDiagnosticCollection('strict-mongo');
  const output = vscode.window.createOutputChannel('strict-mongo');
  context.subscriptions.push(diagnostics, output);
  output.appendLine('strict-mongo activated');

  const logError = (message, error) => {
    output.appendLine(`${message}: ${String(error)}`);
    console.error(`strict-mongo ${message}`, error);
  };

  let session;
  const timers = new Map();

  const checkWithProject = async (document) => {
    const tsconfig = tsconfigFor(document);
    if (tsconfig === undefined) return undefined;
    const project = await loadProjectApi();
    return project.checkProject({
      tsconfigPath: tsconfig,
      files: [document.uri.fsPath],
    });
  };

  const hoverWithProject = async (document, offset) => {
    const tsconfig = tsconfigFor(document);
    if (tsconfig === undefined) return undefined;
    const project = await loadProjectApi();
    return project.hoverProject(tsconfig, document.uri.fsPath, offset);
  };

  const completeWithProject = async (document, offset) => {
    const tsconfig = tsconfigFor(document);
    if (tsconfig === undefined) return [];
    const project = await loadProjectApi();
    return project.completeProject(tsconfig, document.uri.fsPath, offset);
  };

  const refreshDocument = async (document) => {
    if (document.languageId !== 'typescript' && document.languageId !== 'typescriptreact') return;
    if (document.uri.scheme !== 'file') return;
    try {
      if (session !== undefined) {
        try {
          const result = await withTimeout(
            session.check(document.uri.fsPath),
            SESSION_TIMEOUT_MS,
            'session.check',
          );
          if (result !== undefined) {
            if (result.text !== document.getText()) {
              schedule(document);
              return;
            }
            diagnostics.set(document.uri, toDiagnostics(document, result.diagnostics));
            return;
          }
        } catch (error) {
          logError('session.check failed', error);
        }
      }

      const result = await checkWithProject(document);
      if (result === undefined) {
        diagnostics.delete(document.uri);
        return;
      }
      diagnostics.set(document.uri, toDiagnostics(document, result.diagnostics));
    } catch (error) {
      logError('checker failed', error);
    }
  };

  const schedule = (document) => {
    const key = document.uri.toString();
    const previous = timers.get(key);
    if (previous !== undefined) clearTimeout(previous);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void refreshDocument(document);
      }, 200),
    );
  };

  const scheduleAll = () => {
    for (const document of vscode.workspace.textDocuments) schedule(document);
  };

  let connectChain = Promise.resolve();
  const connect = (sdk) => {
    connectChain = connectChain.then(
      () => openSession(sdk),
      () => openSession(sdk),
    );
    return connectChain;
  };

  const openSession = async (sdk) => {
    if (session !== undefined) {
      await session.dispose();
      session = undefined;
    }
    if (sdk === undefined || typeof sdk.initializeAPIConnection !== 'function') {
      scheduleAll();
      return;
    }
    try {
      const connection = await sdk.initializeAPIConnection();
      const pipe = typeof connection === 'string' ? connection : connection?.pipe;
      if (typeof pipe !== 'string' || pipe.length === 0) {
        throw new Error(`initializeAPIConnection returned ${safeJson(connection)}`);
      }
      const api = await loadSessionApi();
      session = await api.createLanguageServerSession({ pipe });
    } catch (error) {
      session = undefined;
      logError('could not open a TypeScript 7.1 API session', error);
    }
    scheduleAll();
  };

  const sdkFrom = (api, maybeSdk) => {
    if (maybeSdk !== undefined && typeof maybeSdk.initializeAPIConnection === 'function') {
      return maybeSdk;
    }
    if (api !== undefined && typeof api.initializeAPIConnection === 'function') {
      return api;
    }
    return undefined;
  };

  scheduleAll();

  const extension = typescriptExtension();
  if (extension !== undefined) {
    void extension.activate().then((exports) => {
      const api = exports;
      if (api !== undefined && typeof api.onLanguageServerInitialized === 'function') {
        context.subscriptions.push(
          api.onLanguageServerInitialized((sdk) => {
            void connect(sdkFrom(api, sdk));
          }),
        );
      } else {
        const sdk = sdkFrom(api, undefined);
        if (sdk !== undefined) {
          void connect(sdk);
        } else {
          scheduleAll();
        }
      }
    });
  }

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((document) => schedule(document)),
    vscode.workspace.onDidChangeTextDocument((event) => schedule(event.document)),
    vscode.workspace.onDidSaveTextDocument((document) => schedule(document)),
    vscode.workspace.onDidCloseTextDocument((document) => diagnostics.delete(document.uri)),
    vscode.languages.registerHoverProvider(SELECTOR, {
      async provideHover(document, position) {
        const offset = document.offsetAt(position);
        try {
          if (session !== undefined) {
            try {
              const hover = await withTimeout(
                session.hover(document.uri.fsPath, offset),
                SESSION_TIMEOUT_MS,
                'session.hover',
              );
              if (hover !== undefined) {
                return new vscode.Hover(
                  new vscode.MarkdownString(hover.markdown),
                  toRange(document, hover.start, hover.length),
                );
              }
            } catch (error) {
              logError('session.hover failed', error);
            }
          }
          const hover = await hoverWithProject(document, offset);
          if (hover === undefined) return undefined;
          return new vscode.Hover(
            new vscode.MarkdownString(hover.markdown),
            toRange(document, hover.start, hover.length),
          );
        } catch (error) {
          logError('hover failed', error);
          return undefined;
        }
      },
    }),
    vscode.languages.registerCompletionItemProvider(
      SELECTOR,
      {
        async provideCompletionItems(document, position) {
          const offset = document.offsetAt(position);
          try {
            let items;
            if (session !== undefined) {
              try {
                items = await withTimeout(
                  session.complete(document.uri.fsPath, offset),
                  SESSION_TIMEOUT_MS,
                  'session.complete',
                );
              } catch (error) {
                logError('session.complete failed', error);
              }
            }
            if (items === undefined) {
              items = await completeWithProject(document, offset);
            }
            const range = completionRange(document, position);
            return items.map((item) => toCompletionItem(item, range));
          } catch (error) {
            logError('complete failed', error);
            return undefined;
          }
        },
      },
      '$',
      '{',
      ' ',
      "'",
      '"',
    ),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
