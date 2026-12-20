import { pathToFileURL } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';
import { locateNeedle, parseAggSource } from './agg-file.ts';
import {
  schemaFromDef,
  schemaToTs,
  schemaUsesDecimal,
  schemaUsesObjectId,
} from './pipeline-schema.ts';
import { checkPipeline } from './pipeline-walk.ts';
import { listRegisteredModels, type RegistryEntry } from './registry.ts';

interface ProjectState {
  modelsModule?: string;
  defaultModel?: string;
  models: Record<string, ReturnType<typeof schemaFromDef>>;
  collections: Record<string, string>;
}

interface LoadedModels {
  models: Record<string, ReturnType<typeof schemaFromDef>>;
  collections: Record<string, string>;
}

const projects = new Map<string, ProjectState>();

function send(msg: unknown): void {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function isDefinedModel(value: unknown): value is {
  name: string;
  schemaDef: Record<string, unknown>;
  timestamps?: boolean;
  collection?: { collectionName?: unknown };
} {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { schemaDef?: unknown }).schemaDef === 'object' &&
    (value as { schemaDef?: unknown }).schemaDef !== null
  );
}

function collectionNameOf(value: {
  collection?: { collectionName?: unknown };
}): string | undefined {
  return typeof value.collection?.collectionName === 'string'
    ? value.collection.collectionName
    : undefined;
}

async function loadModels(modelsModule: string | undefined): Promise<LoadedModels> {
  const models: Record<string, ReturnType<typeof schemaFromDef>> = {};
  const collections: Record<string, string> = {};
  if (modelsModule !== undefined) {
    const mod = (await import(pathToFileURL(modelsModule).href)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      if (!isDefinedModel(value)) continue;
      models[value.name] = schemaFromDef(value.schemaDef as never, {
        timestamps: value.timestamps === true,
      });
      const collectionName = collectionNameOf(value);
      if (collectionName !== undefined) collections[collectionName] = value.name;
    }
  }
  for (const entry of listRegisteredModels()) {
    if (models[entry.name] === undefined) {
      models[entry.name] = schemaFromDef(entry.def, { timestamps: entry.timestamps === true });
    }
    collections[entry.collection.collectionName] = entry.name;
  }
  return { models, collections };
}

function emitModule(
  resultType: string,
  pipeline: unknown[],
  schema: ReturnType<typeof schemaFromDef>,
): string {
  const imports: string[] = [];
  const names: string[] = [];
  if (schemaUsesObjectId(schema)) names.push('ObjectId');
  if (schemaUsesDecimal(schema)) names.push('Decimal128');
  if (names.length > 0) imports.push(`import type { ${names.join(', ')} } from 'strict-mongo';`);
  return [
    ...imports,
    `export type Result = ${resultType};`,
    `export const pipeline = ${JSON.stringify(pipeline)} as const;`,
    'export async function run(',
    '  model: { aggregate: (...args: never[]) => Promise<unknown> },',
    '  opts?: unknown,',
    '): Promise<Result[]> {',
    '  return model.aggregate(pipeline as never, opts as never) as Promise<Result[]>;',
    '}',
    'const query = { pipeline, run };',
    'export default query;',
    '',
  ].join('\n');
}

async function transform(fileName: string, content: string, projectHandle: string) {
  const project = projects.get(projectHandle) ?? { models: {}, collections: {} };
  const parsed = parseAggSource(content, project.defaultModel);
  if (!parsed.ok) {
    return {
      text: 'export type Result = unknown;\nexport default {};\n',
      extension: '.ts' as const,
      diagnostics: [{ messageText: parsed.message, start: parsed.start, length: parsed.length }],
    };
  }
  const schema = project.models[parsed.file.model];
  if (schema === undefined) {
    const loc = locateNeedle(content, parsed.file.model);
    return {
      text: 'export type Result = unknown;\nexport default {};\n',
      extension: '.ts' as const,
      diagnostics: [
        {
          messageText: `Unknown model '${parsed.file.model}' — export it from modelsModule or call defineModel before typecheck`,
          start: loc.start,
          length: loc.length,
        },
      ],
    };
  }
  const checked = checkPipeline(schema, parsed.file.pipeline, {
    models: project.models,
    collections: project.collections,
  });
  if (!checked.ok) {
    return {
      text: emitModule('unknown', parsed.file.pipeline, schema),
      extension: '.ts' as const,
      diagnostics: checked.errors.map((error) => {
        const loc = locateNeedle(content, error.needle);
        return { messageText: error.message, start: loc.start, length: loc.length };
      }),
    };
  }
  return {
    text: emitModule(schemaToTs(checked.schema), parsed.file.pipeline, checked.schema),
    extension: '.ts' as const,
  };
}

async function handle(msg: {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
}): Promise<void> {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: { positionEncoding: 'utf-16', diagnosticSource: 'strict-mongo' },
    });
    return;
  }
  if (method === 'openProject') {
    const handleId = String(params?.['projectHandle'] ?? '');
    const options = (params?.['options'] ?? {}) as Record<string, unknown>;
    const configFileName = String(params?.['configFileName'] ?? '');
    const configDir = configFileName.length > 0 ? dirname(configFileName) : process.cwd();
    const rawModule =
      typeof options['modelsModule'] === 'string' ? options['modelsModule'] : undefined;
    const modelsModule =
      rawModule === undefined
        ? undefined
        : isAbsolute(rawModule)
          ? rawModule
          : resolve(configDir, rawModule);
    const defaultModel =
      typeof options['defaultModel'] === 'string' ? options['defaultModel'] : undefined;
    let loaded: LoadedModels = { models: {}, collections: {} };
    const optionDiagnostics: { path: (string | number)[]; messageText: string; code: number }[] =
      [];
    try {
      loaded = await loadModels(modelsModule);
    } catch (err) {
      optionDiagnostics.push({
        path: ['modelsModule'],
        messageText: `Failed to load modelsModule: ${err instanceof Error ? err.message : String(err)}`,
        code: 1,
      });
    }
    projects.set(handleId, {
      models: loaded.models,
      collections: loaded.collections,
      ...(modelsModule !== undefined ? { modelsModule } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configIdentity: `${modelsModule ?? ''}:${Object.keys(loaded.models).sort().join(',')}`,
        watchedFiles: modelsModule !== undefined ? [modelsModule] : [],
        optionDiagnostics,
      },
    });
    return;
  }
  if (method === 'closeProject') {
    projects.delete(String(params?.['projectHandle'] ?? ''));
    send({ jsonrpc: '2.0', id, result: null });
    return;
  }
  if (method === 'transform') {
    const result = await transform(
      String(params?.['fileName'] ?? ''),
      String(params?.['content'] ?? ''),
      String(params?.['projectHandle'] ?? ''),
    );
    send({ jsonrpc: '2.0', id, result });
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
}

let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const header = buffer.slice(0, headerEnd).toString('utf8');
    const match = /Content-Length: (\d+)/i.exec(header);
    if (match === null) return;
    const len = Number(match[1]);
    const start = headerEnd + 4;
    if (buffer.length < start + len) return;
    const body = buffer.slice(start, start + len).toString('utf8');
    buffer = buffer.slice(start + len);
    void handle(
      JSON.parse(body) as { id?: unknown; method?: string; params?: Record<string, unknown> },
    );
  }
});

// Keep RegistryEntry referenced for declaration emit of model-like exports.
export type MapperRegistryEntry = RegistryEntry;
