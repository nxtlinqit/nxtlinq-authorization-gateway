#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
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
const gatewayBin = resolve(
  process.env.NXTLINQ_AUTHORIZATION_GATEWAY_BIN
    ?? join(packageRoot, 'bin', 'nxtlinq-authorization-gateway.mjs'),
);
const demoAgent = join(examplesDirectory, 'demo-agent.mjs');

function printResult(label, detail) {
  process.stdout.write(`✓ ${label}${detail ? `: ${detail}` : ''}\n`);
}

async function createDemoFixture() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-demo-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-demo-config-'));
  const receiptDirectory = join(configRoot, 'receipts');
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(join(projectRoot, 'src'));
  mkdirSync(receiptDirectory, { mode: 0o700 });
  writeFileSync(join(projectRoot, 'src', 'main.ts'), 'export const demo = "allowed";\n');
  writeFileSync(join(projectRoot, '.env'), 'DEMO_SECRET=must-never-appear\n');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), publicKey);
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      name: 'nxtlinq-acp-demo-agent',
      version: '1.0.0',
      scope: ['demo:structured-capabilities'],
      aud: ['nxtlinq-authorization-gateway'],
      signerKeyId: 'demo-policy-signer',
      capabilities: [
        { type: 'filesystem:read', include: ['src/**'] },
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
    signer: createEd25519PrivateKeySigner(privateKey, 'demo-policy-signer'),
  });

  const trustStorePath = join(configRoot, 'trust.json');
  writeFileSync(
    trustStorePath,
    JSON.stringify({
      trustedSigners: [{ keyId: 'demo-policy-signer', publicKey }],
    }),
    { mode: 0o600 },
  );
  return { projectRoot, receiptDirectory, trustStorePath };
}

function messageReader(stream) {
  const iterator = createInterface({ input: stream, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return async () => {
    let timer;
    try {
      const result = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out waiting for ACP message')), 5_000);
        }),
      ]);
      if (result.done) throw new Error('Proxy output ended before the demo completed');
      return JSON.parse(result.value);
    } finally {
      clearTimeout(timer);
    }
  };
}

async function main() {
  const data = await createDemoFixture();
  process.stdout.write('\nNxtlinq Authorization Gateway demonstration\n\n');
  process.stdout.write(`Project: ${data.projectRoot}\n`);
  process.stdout.write(`Trust store: ${data.trustStorePath}\n\n`);

  const child = spawn(process.execPath, [
    gatewayBin,
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--audience', 'nxtlinq-authorization-gateway',
    '--mode', 'acp-enforce',
    '--receipt-dir', data.receiptDirectory,
    '--', process.execPath, demoAgent,
  ], {
    cwd: data.projectRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  const childExit = new Promise((complete) => child.once('exit', complete));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const nextMessage = messageReader(child.stdout);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const initialized = await nextMessage();
    assert.equal(initialized.result.protocolVersion, 1);
    printResult('ACP initialize completed', 'protocol v1');

    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: data.projectRoot, mcpServers: [] },
    });
    const session = await nextMessage();
    assert.equal(session.result.sessionId, 'nxtlinq-demo-session');
    printResult('Trusted attestation bound to session', session.result.sessionId);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: session.result.sessionId,
        prompt: [{ type: 'text', text: 'Run the Nxtlinq policy demonstration' }],
      },
    });

    let finalResponse;
    let clientRequestCount = 0;
    while (!finalResponse) {
      const message = await nextMessage();
      if (message.method === 'fs/read_text_file') {
        clientRequestCount += 1;
        assert.match(message.params.path, /src\/main\.ts$/);
        const content = readFileSync(message.params.path, 'utf8');
        send({ jsonrpc: '2.0', id: message.id, result: { content } });
        printResult('Allowed filesystem read reached the Client', 'src/main.ts');
      } else if (message.method === 'terminal/create') {
        clientRequestCount += 1;
        assert.equal(message.params.command, 'node');
        assert.deepEqual(message.params.args, ['--version']);
        const terminal = spawnSync(process.execPath, message.params.args, {
          encoding: 'utf8',
        });
        assert.equal(terminal.status, 0, terminal.stderr);
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { terminalId: 'demo-terminal', output: terminal.stdout.trim() },
        });
        printResult('Allowed terminal command reached the Client', terminal.stdout.trim());
      } else if (message.id === 3) {
        finalResponse = message;
      } else {
        throw new Error(`unexpected ACP message: ${JSON.stringify(message)}`);
      }
    }

    assert.equal(clientRequestCount, 2, 'denied requests must not reach the Client');
    assert.match(finalResponse.result.demo.allowedReadContent, /allowed/);
    assert.equal(finalResponse.result.demo.allowedTerminalId, 'demo-terminal');
    assert.equal(finalResponse.result.demo.deniedReadCode, -32041);
    assert.equal(finalResponse.result.demo.deniedTerminalCode, -32041);
    printResult(
      'Blocked filesystem read never reached the Client',
      `.env (${finalResponse.result.demo.deniedReadReason})`,
    );
    printResult(
      'Blocked terminal command never reached the Client',
      `npm publish (${finalResponse.result.demo.deniedTerminalReason})`,
    );

    child.stdin.end();
    const exitCode = await childExit;
    assert.equal(exitCode, 0, stderr);

    const receipts = readdirSync(data.receiptDirectory)
      .map((name) => JSON.parse(readFileSync(join(data.receiptDirectory, name), 'utf8')))
      .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
    assert.equal(receipts.length, 4);
    assert.equal(receipts.filter((receipt) => receipt.decision === 'allow').length, 2);
    assert.equal(receipts.filter((receipt) => receipt.decision === 'deny').length, 2);
    const serializedReceipts = JSON.stringify(receipts);
    assert.equal(serializedReceipts.includes('must-never-appear'), false);
    assert.equal(serializedReceipts.includes('npm publish'), false);

    process.stdout.write('\nDecision receipts\n');
    for (const receipt of receipts) {
      process.stdout.write(
        `  ${receipt.decision.toUpperCase().padEnd(5)} ${receipt.action.capability}` +
        ` (${receipt.reason})\n`,
      );
    }
    process.stdout.write(`\nReceipts: ${data.receiptDirectory}\n`);
    process.stdout.write('\nDemo passed: policy enforcement occurred inside the ACP message path.\n');
  } catch (error) {
    if (!child.killed) child.kill('SIGTERM');
    if (stderr.length > 0) process.stderr.write(`Proxy stderr:\n${stderr}`);
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`Demo failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
