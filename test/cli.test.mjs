import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  createEd25519PrivateKeySigner,
  signAttestation,
} from '@nxtlinq/attest';

function gatewayBinPath() {
  return process.env.NXTLINQ_AUTHORIZATION_GATEWAY_BIN ??
    join(process.cwd(), 'bin', 'nxtlinq-authorization-gateway.mjs');
}

async function cliFixture() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-cli-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-cli-config-'));
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(join(projectRoot, 'src'));
  writeFileSync(join(projectRoot, 'src', 'main.ts'), 'export const cli = true;\n');
  writeFileSync(join(projectRoot, '.env'), 'CLI_SECRET=hidden\n');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), publicKey);
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      name: 'cli-agent',
      version: '1.0.0',
      scope: ['tool:Search'],
      capabilities: [{ type: 'filesystem:read', include: ['src/**'] }],
      aud: ['nxtlinq-authorization-gateway'],
      signerKeyId: 'cli-owner',
      issuedAt: 1,
      publicKey: publicKey.trim(),
      contentHash: 'pending',
      artifactHash: 'pending',
    }),
  );
  await signAttestation({
    projectRoot,
    signer: createEd25519PrivateKeySigner(privateKey, 'cli-owner'),
  });
  const trustStorePath = join(configRoot, 'trust.json');
  writeFileSync(
    trustStorePath,
    JSON.stringify({ trustedSigners: [{ keyId: 'cli-owner', publicKey }] }),
  );
  return {
    projectRoot,
    trustStorePath,
    receiptDirectory: join(configRoot, 'receipts'),
  };
}

function lineQueue(stream) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  return async () => {
    const result = await iterator.next();
    if (result.done) throw new Error('stream ended before the next JSON-RPC message');
    return JSON.parse(result.value);
  };
}

test('CLI proxies an ACP child and returns blocked requests directly to the agent', {
  timeout: 10_000,
}, async () => {
  const data = await cliFixture();
  const binPath = gatewayBinPath();
  const fakeAgentPath = join(process.cwd(), 'test', 'fixtures', 'fake-agent.mjs');
  const child = spawn(process.execPath, [
    binPath,
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--receipt-dir', data.receiptDirectory,
    '--', process.execPath, fakeAgentPath,
  ], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const nextMessage = lineQueue(child.stdout);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  assert.equal((await nextMessage()).result.protocolVersion, 1);

  send({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: data.projectRoot, mcpServers: [] },
  });
  assert.equal((await nextMessage()).result.sessionId, 'cli-session');

  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: 'cli-session', prompt: [{ type: 'text', text: 'read files' }] },
  });
  const readRequest = await nextMessage();
  assert.equal(readRequest.method, 'fs/read_text_file');
  assert.match(readRequest.params.path, /src\/main\.ts$/);
  send({ jsonrpc: '2.0', id: readRequest.id, result: { content: 'ok' } });

  const promptResponse = await nextMessage();
  assert.equal(promptResponse.id, 3);
  assert.equal(promptResponse.result.denialCode, -32041);
  child.stdin.end();
  const exitCode = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(exitCode, 0, stderr);
  assert.equal(readdirSync(data.receiptDirectory).length, 2);
});

test('CLI reports downstream startup failure without hanging', { timeout: 10_000 }, async () => {
  const data = await cliFixture();
  const binPath = gatewayBinPath();
  const result = spawnSync(process.execPath, [
    binPath,
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--receipt-dir', data.receiptDirectory,
    '--', '/definitely/not/a/real/acp-agent',
  ], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ACP downstream failed to start/);
});

test('CLI check verifies signed project and reports receipt readiness without starting an Agent', async () => {
  const data = await cliFixture();
  const result = spawnSync(process.execPath, [
    gatewayBinPath(),
    '--check',
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--receipt-dir', data.receiptDirectory,
  ], { encoding: 'utf8', timeout: 5_000 });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.projectRoot, realpathSync(data.projectRoot));
  assert.equal(report.signerKeyId, 'cli-owner');
  assert.match(report.manifestDigest, /^[0-9a-f]{64}$/);
  assert.equal(
    report.receiptDirectory.path,
    join(realpathSync(dirname(data.receiptDirectory)), basename(data.receiptDirectory)),
  );
  assert.equal(report.receiptDirectory.state, 'will_create');
  assert.equal(existsSync(data.receiptDirectory), false, 'check must not create receipt state');
});

test('CLI check rejects an invalid manifest signature', async () => {
  const data = await cliFixture();
  writeFileSync(join(data.projectRoot, 'nxtlinq', 'agent.manifest.sig'), 'invalid');
  const result = spawnSync(process.execPath, [
    gatewayBinPath(),
    '--check',
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--receipt-dir', data.receiptDirectory,
  ], { encoding: 'utf8', timeout: 5_000 });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /signature|attestation/i);
});
