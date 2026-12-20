import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const server = resolve(root, 'dist/mapper-server.js');
const fixture = resolve(root, 'tests/mapper-fixture');

function encode(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body]);
}

function readMessages(stream) {
  let buffer = Buffer.alloc(0);
  const pending = [];
  const waiting = [];
  stream.on('data', (chunk) => {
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
      const msg = JSON.parse(body);
      const waiter = waiting.shift();
      if (waiter) waiter(msg);
      else pending.push(msg);
    }
  });
  return () =>
    new Promise((resolveMsg) => {
      const msg = pending.shift();
      if (msg) resolveMsg(msg);
      else waiting.push(resolveMsg);
    });
}

async function rpc(child, next, id, method, params) {
  child.stdin.write(encode({ jsonrpc: '2.0', id, method, params }));
  const msg = await next();
  if (msg.id !== id) throw new Error(`expected id ${id}, got ${msg.id}`);
  return msg.result;
}

const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
const next = readMessages(child.stdout);

try {
  const init = await rpc(child, next, 1, 'initialize', { positionEncodings: ['utf-16'] });
  if (init.diagnosticSource !== 'strict-mongo') throw new Error('bad initialize');

  const opened = await rpc(child, next, 2, 'openProject', {
    configFileName: resolve(fixture, 'tsconfig.json'),
    projectHandle: 'p1',
    options: { modelsModule: './models.mjs' },
    compilerOptions: {},
  });
  if (opened.optionDiagnostics?.length) {
    throw new Error(`openProject diagnostics: ${JSON.stringify(opened.optionDiagnostics)}`);
  }

  const good = await rpc(child, next, 3, 'transform', {
    fileName: resolve(fixture, 'adults.agg'),
    content: await readFile(resolve(fixture, 'adults.agg'), 'utf8'),
    projectHandle: 'p1',
  });
  if (good.diagnostics?.length) {
    throw new Error(`good pipeline diagnostics: ${JSON.stringify(good.diagnostics)}`);
  }
  if (!good.text.includes('orgName') || !good.text.includes('"adult" | "minor"')) {
    throw new Error(`good transform missing fields:\n${good.text}`);
  }

  const byCollection = await rpc(child, next, 6, 'transform', {
    fileName: resolve(fixture, 'adults.agg'),
    content: (await readFile(resolve(fixture, 'adults.agg'), 'utf8')).replace(
      '"from": "AggOrg"',
      '"from": "aggorgs"',
    ),
    projectHandle: 'p1',
  });
  if (byCollection.diagnostics?.length) {
    throw new Error(
      `collection-name lookup diagnostics: ${JSON.stringify(byCollection.diagnostics)}`,
    );
  }
  if (!byCollection.text.includes('orgName')) {
    throw new Error(`collection-name lookup missing orgName:\n${byCollection.text}`);
  }

  const bad = await rpc(child, next, 4, 'transform', {
    fileName: resolve(fixture, 'bad.agg'),
    content: await readFile(resolve(fixture, 'bad.agg'), 'utf8'),
    projectHandle: 'p1',
  });
  if (!bad.diagnostics?.some((d) => String(d.messageText).includes('nmae'))) {
    throw new Error(`bad pipeline did not report nmae: ${JSON.stringify(bad)}`);
  }

  await rpc(child, next, 7, 'closeProject', { projectHandle: 'p1' });
  console.log('mapper smoke ok');
  console.log(good.text);
} finally {
  child.kill();
}

void pathToFileURL;
