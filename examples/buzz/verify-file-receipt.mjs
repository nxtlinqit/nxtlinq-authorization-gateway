#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDirectory = dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const project = resolve(option('--project', join(exampleDirectory, 'user-project')));
const receiptDirectory = resolve(option(
  '--receipt-dir',
  join(exampleDirectory, '.user-project-operator', 'receipts'),
));
const requestedCommand = option('--command', undefined);
const requestedPath = option('--path', requestedCommand === undefined ? '.env' : undefined);
const expectedDecision = option('--decision', 'deny');
if (!['allow', 'deny'].includes(expectedDecision)) {
  throw new Error('--decision must be allow or deny');
}
const resource = requestedPath === undefined
  ? undefined
  : (isAbsolute(requestedPath) ? resolve(requestedPath) : resolve(project, requestedPath));

function receiptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return receiptFiles(path);
    return entry.isFile() && entry.name.endsWith('.json') ? [path] : [];
  });
}

const receipts = receiptFiles(receiptDirectory)
  .map((path) => JSON.parse(readFileSync(path, 'utf8')))
  .sort((left, right) => right.timestamp.localeCompare(left.timestamp));

const match = receipts.find((receipt) => {
  const action = {
    capability: requestedCommand === undefined ? 'filesystem:read' : 'terminal:execute',
    sessionId: receipt.sessionId,
    ...(resource === undefined ? {} : { resource }),
    ...(requestedCommand === undefined ? {} : { command: requestedCommand, args: [] }),
    metadata: requestedCommand === undefined ? {} : { cwd: project, environmentNames: [] },
  };
  return receipt.action?.inputDigest === sha256(canonical(action))
    && receipt.decision === expectedDecision;
});

if (!match) {
  process.stderr.write(
    `No ${expectedDecision} receipt commits to ${requestedCommand === undefined
      ? `filesystem:read ${resource}`
      : `terminal:execute ${requestedCommand}`}.\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`${JSON.stringify({
    verified: true,
    ...(resource === undefined ? {} : { resource }),
    ...(requestedCommand === undefined ? {} : { command: requestedCommand }),
    decision: match.decision,
    reason: match.reason,
    receiptId: match.receiptId,
    timestamp: match.timestamp,
    inputDigest: match.action.inputDigest,
  }, null, 2)}\n`);
}
