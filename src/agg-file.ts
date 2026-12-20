export interface AggFile {
  model: string;
  pipeline: unknown[];
}

export interface AggParseOk {
  ok: true;
  file: AggFile;
}

export interface AggParseFail {
  ok: false;
  message: string;
  start: number;
  length: number;
}

export type AggParseResult = AggParseOk | AggParseFail;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => ' '.repeat(block.length))
    .replace(
      /(^|[^:])\/\/.*$/gm,
      (line, prefix: string) => prefix + ' '.repeat(line.length - prefix.length),
    );
}

/**
 * Parse a `.agg` file. The file is JSON (comments allowed) and is either
 * a pipeline array plus a default model, or `{ "model", "pipeline" }`.
 */
export function parseAggSource(source: string, defaultModel?: string): AggParseResult {
  const stripped = stripComments(source);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON';
    return { ok: false, message: `Invalid .agg JSON: ${message}`, start: 0, length: 1 };
  }
  if (Array.isArray(parsed)) {
    if (defaultModel === undefined || defaultModel.length === 0) {
      return {
        ok: false,
        message: 'Pipeline array needs a "model" — use { "model", "pipeline" } or set defaultModel',
        start: 0,
        length: 1,
      };
    }
    return { ok: true, file: { model: defaultModel, pipeline: parsed } };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return {
      ok: false,
      message: '.agg file must be an object or a pipeline array',
      start: 0,
      length: 1,
    };
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec['model'] !== 'string' || rec['model'].length === 0) {
    const start = source.indexOf('"model"');
    return {
      ok: false,
      message: '.agg file requires a string "model"',
      start: start < 0 ? 0 : start,
      length: 7,
    };
  }
  if (!Array.isArray(rec['pipeline'])) {
    const start = source.indexOf('"pipeline"');
    return {
      ok: false,
      message: '.agg file requires a "pipeline" array',
      start: start < 0 ? 0 : start,
      length: 10,
    };
  }
  return { ok: true, file: { model: rec['model'], pipeline: rec['pipeline'] } };
}

/** JavaScript module text for a parsed `.agg` pipeline. */
export function aggModuleSource(pipeline: unknown[]): string {
  return [
    `const pipeline = ${JSON.stringify(pipeline)};`,
    'async function run(model, opts) {',
    '  return model.aggregate(pipeline, opts);',
    '}',
    'const query = { pipeline, run };',
    'export { pipeline, run };',
    'export default query;',
    '',
  ].join('\n');
}

export function locateNeedle(
  source: string,
  needle: string | undefined,
): { start: number; length: number } {
  if (needle === undefined || needle.length === 0)
    return { start: 0, length: Math.min(1, source.length) };
  const quoted = `"${needle}"`;
  const quotedAt = source.indexOf(quoted);
  if (quotedAt >= 0) return { start: quotedAt, length: quoted.length };
  const at = source.indexOf(needle);
  if (at >= 0) return { start: at, length: needle.length };
  return { start: 0, length: Math.min(1, source.length) };
}
