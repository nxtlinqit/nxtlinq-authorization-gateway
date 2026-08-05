#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDemoAuthority,
  DEFAULT_PLAYGROUND_MANIFEST,
  runInteractiveAction,
  signPlaygroundManifest,
} from './interactive-runner.mjs';

const examplesDirectory = dirname(fileURLToPath(import.meta.url));
const webDirectory = join(examplesDirectory, 'web');
const demoClient = join(examplesDirectory, 'demo-client.mjs');
const host = '127.0.0.1';
const configuredPort = Number(process.env.NXTLINQ_DEMO_PORT ?? 4173);

if (!Number.isSafeInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
  throw new Error('NXTLINQ_DEMO_PORT must be an integer between 0 and 65535');
}

const staticFiles = new Map([
  ['/', { path: join(webDirectory, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/app.js', { path: join(webDirectory, 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/styles.css', { path: join(webDirectory, 'styles.css'), type: 'text/css; charset=utf-8' }],
]);

let activeRun;
let activeEvaluation;
const demoAuthority = createDemoAuthority();
let appliedManifest = await signPlaygroundManifest(
  DEFAULT_PLAYGROUND_MANIFEST,
  demoAuthority,
);
let manifestRevision = 1;

function readJsonBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024) oversized = true;
      else chunks.push(chunk);
    });
    request.once('error', rejectBody);
    request.once('end', () => {
      if (oversized) {
        rejectBody(new Error('request body exceeds 16 KiB'));
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('request body must be valid JSON'));
      }
    });
  });
}

function evaluateAction(action) {
  if (activeEvaluation) throw new Error('another interactive action is still running');
  activeEvaluation = runInteractiveAction(action, {
    manifest: appliedManifest.manifest,
    authority: demoAuthority,
  }).then((result) => ({ ...result, manifestRevision })).finally(() => {
    activeEvaluation = undefined;
  });
  return activeEvaluation;
}

function parseDemoOutput(output) {
  const checks = [
    ['initialize', 'ACP handshake', /ACP initialize completed/],
    ['session', 'Trusted session', /Trusted attestation bound to session/],
    ['read-allow', 'Read src/main.ts', /Allowed filesystem read reached the Client/],
    ['terminal-allow', 'Run node --version', /Allowed terminal command reached the Client/],
    ['read-deny', 'Block .env read', /Blocked filesystem read never reached the Client/],
    ['terminal-deny', 'Block npm publish', /Blocked terminal command never reached the Client/],
  ];
  const receipts = [...output.matchAll(/^\s+(ALLOW|DENY)\s+(\S+)\s+\(([^)]+)\)$/gm)]
    .map((match) => ({ decision: match[1].toLowerCase(), capability: match[2], reason: match[3] }));
  return {
    passed: /Demo passed:/.test(output),
    steps: checks.map(([id, label, pattern]) => ({ id, label, passed: pattern.test(output) })),
    receipts,
    output,
  };
}

function runDemo() {
  if (activeRun) return activeRun;
  activeRun = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [demoClient], {
      cwd: join(examplesDirectory, '..'),
      env: { ...process.env, FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('demo timed out after 15 seconds'));
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 1024 * 1024) child.kill('SIGTERM');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 1024 * 1024) child.kill('SIGTERM');
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(stderr || `demo exited with status ${String(code)}`));
        return;
      }
      resolve(parseDemoOutput(stdout));
    });
  }).finally(() => {
    activeRun = undefined;
  });
  return activeRun;
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}`);
  if (request.method === 'GET' && url.pathname === '/api/health') {
    sendJson(response, 200, { status: 'ok' });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/manifest') {
    sendJson(response, 200, { ...appliedManifest, revision: manifestRevision });
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/run-demo') {
    try {
      sendJson(response, 200, await runDemo());
    } catch (error) {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/evaluate') {
    if (request.headers['content-type'] !== 'application/json') {
      sendJson(response, 415, { error: 'Content-Type must be application/json' });
      return;
    }
    try {
      const action = await readJsonBody(request);
      sendJson(response, 200, await evaluateAction(action));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message.includes('still running') ? 409 : 400, { error: message });
    }
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/manifest') {
    if (request.headers['content-type'] !== 'application/json') {
      sendJson(response, 415, { error: 'Content-Type must be application/json' });
      return;
    }
    if (activeEvaluation) {
      sendJson(response, 409, { error: 'cannot replace manifest during an action' });
      return;
    }
    try {
      const body = await readJsonBody(request);
      appliedManifest = await signPlaygroundManifest(body.manifest, demoAuthority);
      manifestRevision += 1;
      sendJson(response, 200, { ...appliedManifest, revision: manifestRevision });
    } catch (error) {
      sendJson(response, 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (request.method === 'GET' && staticFiles.has(url.pathname)) {
    const file = staticFiles.get(url.pathname);
    response.writeHead(200, {
      'Content-Type': file.type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    response.end(readFileSync(file.path));
    return;
  }
  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

server.on('error', (error) => {
  if (error && typeof error === 'object' && error.code === 'EADDRINUSE') {
    process.stderr.write(
      `Port ${configuredPort} is already in use. ` +
      `Try: NXTLINQ_DEMO_PORT=${configuredPort + 1} yarn demo:web\n`,
    );
  } else {
    process.stderr.write(
      `Web Demo server failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  process.exitCode = 1;
});

server.listen(configuredPort, host, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : configuredPort;
  process.stdout.write(`Nxtlinq Authorization Gateway Web Demo: http://${host}:${port}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
