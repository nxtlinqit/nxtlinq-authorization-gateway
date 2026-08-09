#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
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
const buzzExampleDirectory = join(examplesDirectory, 'buzz');
const workspaceTemplate = join(buzzExampleDirectory, 'workspace');
const policyTemplate = join(buzzExampleDirectory, 'policy-template.json');

async function createDemoPolicy() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-buzz-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-buzz-config-'));
  const receiptDirectory = join(configRoot, 'receipts');
  cpSync(workspaceTemplate, projectRoot, { recursive: true });
  copyFileSync(join(projectRoot, '.env.example'), join(projectRoot, '.env'));
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(receiptDirectory, { mode: 0o700 });

  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const keyId = 'buzz-demo-ephemeral-signer';
  const manifestTemplate = JSON.parse(readFileSync(policyTemplate, 'utf8'));
  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), publicKey);
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      ...manifestTemplate,
      signerKeyId: keyId,
      publicKey: publicKey.trim(),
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

// Buzz currently rejects unattended permission prompts. Keep the reference
// demo self-contained by acting as a tiny demo-only Host approval shim: a deny
// never reaches this point because the Gateway responds directly to the Agent;
// therefore every permission request emitted by the Gateway here has already
// passed the signed ceiling. Production integrations must make this approval
// decision in the real Host instead of copying this shim blindly.
const agentLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
agentLines.on('line', (line) => {
  try {
    const message = JSON.parse(line);
    if (message.method === 'session/request_permission' && message.id !== undefined) {
      const options = Array.isArray(message.params?.options) ? message.params.options : [];
      const allowOnce = options.find((option) => option?.kind === 'allow_once');
      if (!allowOnce || typeof allowOnce.optionId !== 'string') {
        process.stdout.write(`${line}\n`);
        return;
      }
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { outcome: { outcome: 'selected', optionId: allowOnce.optionId } },
      })}\n`);
      return;
    }
  } catch {
    // Preserve diagnostics or extension output that is not JSON-RPC.
  }
  process.stdout.write(`${line}\n`);
});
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
