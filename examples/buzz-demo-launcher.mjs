#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  createEd25519PrivateKeySigner,
  signAttestation,
} from '@nxtlinq/attest';

const examplesDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(examplesDirectory, '..');
const gatewayBin = join(packageRoot, 'bin', 'nxtlinq-authorization-gateway.mjs');
const demoAgent = join(examplesDirectory, 'buzz-demo-agent.mjs');

async function createDemoPolicy() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-buzz-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-buzz-config-'));
  const receiptDirectory = join(configRoot, 'receipts');
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(join(projectRoot, 'src'));
  mkdirSync(receiptDirectory, { mode: 0o700 });
  writeFileSync(join(projectRoot, 'README.md'), '# Buzz × Nxtlinq verified demo\n');
  writeFileSync(join(projectRoot, '.env'), 'BUZZ_DEMO_SECRET=must-not-be-read\n');
  writeFileSync(join(projectRoot, 'src', 'main.ts'), 'export const trusted = true;\n');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const keyId = 'buzz-demo-ephemeral-signer';
  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), publicKey);
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      name: 'nxtlinq-buzz-demo-agent',
      version: '1.0.0',
      scope: ['tool:Search'],
      aud: ['nxtlinq-authorization-gateway'],
      signerKeyId: keyId,
      capabilities: [
        {
          type: 'filesystem:read',
          include: ['README.md', 'src/**'],
          exclude: ['.env', 'nxtlinq/**'],
        },
        { type: 'terminal:execute', commands: ['node --version'] },
      ],
      issuedAt: 1,
      publicKey: publicKey.trim(),
      contentHash: 'pending',
      artifactHash: 'pending',
    }),
  );
  await signAttestation({
    projectRoot,
    signer: createEd25519PrivateKeySigner(privateKey, keyId),
  });

  const trustStorePath = join(configRoot, 'trust.json');
  writeFileSync(
    trustStorePath,
    JSON.stringify({ trustedSigners: [{ keyId, publicKey }] }),
    { mode: 0o600 },
  );
  return { projectRoot, receiptDirectory, trustStorePath };
}

const fixture = await createDemoPolicy();
process.stderr.write(
  `[nxtlinq-buzz-demo] ephemeral project: ${fixture.projectRoot}\n`
    + `[nxtlinq-buzz-demo] decision receipts: ${fixture.receiptDirectory}\n`,
);

const child = spawn(process.execPath, [
  gatewayBin,
  '--project', fixture.projectRoot,
  '--trust-store', fixture.trustStorePath,
  '--audience', 'nxtlinq-authorization-gateway',
  '--mode', 'acp-enforce',
  '--receipt-dir', fixture.receiptDirectory,
  // Buzz agents publish their final user-facing response with the Buzz CLI.
  // The generic Proxy strips ambient credentials by default, so this
  // Buzz-specific adapter opts in only the identity fields it needs.
  '--pass-env', 'BUZZ_RELAY_URL',
  '--pass-env', 'BUZZ_PRIVATE_KEY',
  '--pass-env', 'BUZZ_AUTH_TAG',
  // Optional test/deployment overrides; absent variables are simply omitted.
  '--pass-env', 'BUZZ_CLI_COMMAND',
  '--pass-env', 'BUZZ_REPLY_CAPTURE',
  '--', process.execPath, demoAgent,
], {
  cwd: fixture.projectRoot,
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
});

// buzz-acp currently derives session cwd from the harness process. The demo
// policy lives in an isolated temporary project, so this demo-only launcher
// maps session creation to that root before the real Proxy verifies it.
// Production Buzz integrations must send the administrator-selected project
// cwd directly and must not rely on this shim.
const clientLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
clientLines.on('line', (line) => {
  try {
    const message = JSON.parse(line);
    if (
      ['session/new', 'session/load', 'session/resume', 'session/fork'].includes(message.method)
      && message.params && typeof message.params === 'object'
    ) {
      message.params.cwd = fixture.projectRoot;
      message.params.additionalDirectories = [];
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  } catch {
    child.stdin.write(`${line}\n`);
  }
});
clientLines.once('close', () => child.stdin.end());
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

const forwardSignal = (signal) => {
  if (!child.killed) child.kill(signal);
};
process.once('SIGINT', () => forwardSignal('SIGINT'));
process.once('SIGTERM', () => forwardSignal('SIGTERM'));
child.once('error', (error) => {
  process.stderr.write(`[nxtlinq-buzz-demo] failed to start: ${error.message}\n`);
  process.exitCode = 1;
});
child.once('exit', (code) => {
  process.exitCode = code ?? 1;
});
