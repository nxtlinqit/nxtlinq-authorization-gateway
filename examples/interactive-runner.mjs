import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  assertCapabilities,
  createEd25519PrivateKeySigner,
  publicKeyFingerprint,
  signAttestation,
} from '@nxtlinq/attest';

const examplesDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(examplesDirectory, '..');
const gatewayBin = resolve(
  process.env.NXTLINQ_AUTHORIZATION_GATEWAY_BIN
    ?? join(packageRoot, 'bin', 'nxtlinq-authorization-gateway.mjs'),
);
const interactiveAgent = join(examplesDirectory, 'interactive-agent.mjs');

export const DEFAULT_PLAYGROUND_MANIFEST = Object.freeze({
  name: 'nxtlinq-interactive-demo-agent',
  version: '1.0.0',
  scope: ['demo:structured-capabilities'],
  aud: ['nxtlinq-authorization-gateway'],
  capabilities: [
    {
      type: 'filesystem:read',
      include: ['README.md', 'src/**'],
      exclude: ['src/secret/**'],
    },
    { type: 'filesystem:write', include: ['sandbox/**'] },
    { type: 'terminal:execute', commands: ['node --version'] },
  ],
});

export function createDemoAuthority() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return Object.freeze({
    keyId: 'playground-policy-signer',
    privateKey,
    publicKey,
    fingerprint: publicKeyFingerprint(publicKey),
  });
}

export function validatePlaygroundManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('manifest must be a JSON object');
  }
  const allowedFields = new Set(['name', 'version', 'scope', 'aud', 'capabilities', 'exp']);
  for (const field of Object.keys(value)) {
    if (!allowedFields.has(field)) {
      throw new Error(`demo manifest field is server-managed or unsupported: ${field}`);
    }
  }
  assertShortString(value.name, 'manifest name', 128);
  assertShortString(value.version, 'manifest version', 64);
  if (
    !Array.isArray(value.scope) || value.scope.length === 0 ||
    value.scope.some((item) => typeof item !== 'string' || item.length === 0)
  ) {
    throw new Error('manifest scope must be a non-empty string array');
  }
  if (value.aud !== undefined) {
    const audiences = typeof value.aud === 'string' ? [value.aud] : value.aud;
    if (
      !Array.isArray(audiences) || audiences.length === 0 ||
      audiences.some((item) => typeof item !== 'string' || item.length === 0)
    ) {
      throw new Error('manifest aud must be a non-empty string or string array');
    }
  }
  if (value.exp !== undefined && (!Number.isFinite(value.exp) || value.exp <= 0)) {
    throw new Error('manifest exp must be a positive finite number');
  }
  if (value.capabilities !== undefined) assertCapabilities(value.capabilities);
  return JSON.parse(JSON.stringify({
    name: value.name,
    version: value.version,
    scope: value.scope,
    ...(value.aud !== undefined ? { aud: value.aud } : {}),
    ...(value.capabilities !== undefined ? { capabilities: value.capabilities } : {}),
    ...(value.exp !== undefined ? { exp: value.exp } : {}),
  }));
}

function assertShortString(value, label, maximum = 512) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new Error(`${label} must be a non-empty string up to ${maximum} characters`);
  }
  if (value.includes('\0')) throw new Error(`${label} must not contain a null byte`);
}

export function validateInteractiveAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('action must be an object');
  }
  if (value.kind === 'read') {
    assertShortString(value.target, 'read target');
    return { kind: 'read', target: value.target };
  }
  if (value.kind === 'write') {
    assertShortString(value.target, 'write target');
    if (typeof value.content !== 'string' || value.content.length > 2_048) {
      throw new Error('write content must be a string up to 2048 characters');
    }
    return { kind: 'write', target: value.target, content: value.content };
  }
  if (value.kind === 'terminal') {
    assertShortString(value.commandLine, 'command line');
    return { kind: 'terminal', commandLine: value.commandLine.trim() };
  }
  throw new Error('action kind must be read, write, or terminal');
}

async function createFixture(
  manifestInput = DEFAULT_PLAYGROUND_MANIFEST,
  authority = createDemoAuthority(),
) {
  const authorization = validatePlaygroundManifest(manifestInput);
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-playground-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-playground-config-'));
  const receiptDirectory = join(configRoot, 'receipts');
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(join(projectRoot, 'src'));
  mkdirSync(join(projectRoot, 'src', 'secret'));
  mkdirSync(join(projectRoot, 'sandbox'));
  mkdirSync(receiptDirectory, { mode: 0o700 });
  writeFileSync(join(projectRoot, 'README.md'), '# Interactive ACP playground\n');
  writeFileSync(join(projectRoot, 'src', 'main.ts'), 'export const status = "trusted";\n');
  writeFileSync(join(projectRoot, 'src', 'secret', 'token.txt'), 'never-visible\n');
  writeFileSync(join(projectRoot, '.env'), 'PLAYGROUND_SECRET=never-visible\n');

  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), authority.publicKey);
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      ...authorization,
      signerKeyId: authority.keyId,
      issuedAt: 1,
      publicKey: authority.publicKey.trim(),
      contentHash: 'pending',
      artifactHash: 'pending',
    }),
  );
  await signAttestation({
    projectRoot,
    signer: createEd25519PrivateKeySigner(authority.privateKey, authority.keyId),
  });
  const trustStorePath = join(configRoot, 'trust.json');
  writeFileSync(
    trustStorePath,
    JSON.stringify({
      trustedSigners: [{ keyId: authority.keyId, publicKey: authority.publicKey }],
    }),
    { mode: 0o600 },
  );
  return { projectRoot, receiptDirectory, trustStorePath, authorization, authority };
}

export async function signPlaygroundManifest(input, authority = createDemoAuthority()) {
  const data = await createFixture(input, authority);
  const signedManifest = JSON.parse(
    readFileSync(join(data.projectRoot, 'nxtlinq', 'agent.manifest.json'), 'utf8'),
  );
  const signature = readFileSync(
    join(data.projectRoot, 'nxtlinq', 'agent.manifest.sig'),
    'utf8',
  ).trim();
  return {
    manifest: data.authorization,
    signer: { keyId: authority.keyId, fingerprint: authority.fingerprint },
    evidence: {
      contentHash: signedManifest.contentHash,
      artifactHash: signedManifest.artifactHash,
      signature: `${signature.slice(0, 24)}…`,
    },
  };
}

function messageReader(stream) {
  const iterator = createInterface({ input: stream, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return async () => {
    let timer;
    try {
      const result = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out waiting for ACP response')), 5_000);
        }),
      ]);
      if (result.done) throw new Error('Proxy output ended before action completed');
      return JSON.parse(result.value);
    } finally {
      clearTimeout(timer);
    }
  };
}

function insideProject(projectRoot, target) {
  const projectReal = realpathSync(projectRoot);
  const targetReal = realpathSync(target);
  const value = relative(projectReal, targetReal);
  return value === '' || (value !== '..' && !value.startsWith(`..${sep}`));
}

function clientHandles(request, data) {
  if (request.method === 'fs/read_text_file') {
    assert.equal(insideProject(data.projectRoot, request.params.path), true);
    return { content: readFileSync(request.params.path, 'utf8') };
  }
  if (request.method === 'fs/write_text_file') {
    const target = isAbsolute(request.params.path)
      ? request.params.path
      : resolve(data.projectRoot, request.params.path);
    const parent = realpathSync(dirname(target));
    assert.equal(insideProject(data.projectRoot, parent), true);
    writeFileSync(target, request.params.content, 'utf8');
    return { written: true, relativePath: relative(data.projectRoot, target) };
  }
  if (request.method === 'terminal/create') {
    const commandLine = [request.params.command, ...request.params.args].join(' ');
    if (request.params.command === 'node' &&
        request.params.args.length === 1 && request.params.args[0] === '--version') {
      const command = spawnSync(process.execPath, request.params.args, { encoding: 'utf8' });
      assert.equal(command.status, 0, command.stderr);
      return {
        terminalId: 'playground-terminal',
        output: command.stdout.trim(),
        simulated: false,
      };
    }
    return {
      terminalId: 'playground-terminal-simulated',
      commandLine,
      simulated: true,
      notice: 'Allowed by signed policy; execution is intentionally simulated by the Demo Client.',
    };
  }
  throw new Error(`Client received unexpected method: ${request.method}`);
}

function readSingleReceipt(data) {
  const receiptFiles = readdirSync(data.receiptDirectory);
  assert.equal(receiptFiles.length, 1);
  return JSON.parse(readFileSync(join(data.receiptDirectory, receiptFiles[0]), 'utf8'));
}

function publicReceipt(receipt) {
  return {
    receiptId: receipt.receiptId,
    capability: receipt.action.capability,
    inputDigest: receipt.action.inputDigest,
    decision: receipt.decision,
    reason: receipt.reason,
    policySignerKeyId: receipt.policySignerKeyId,
  };
}

export async function runInteractiveAction(input, options = {}) {
  const action = validateInteractiveAction(input);
  const data = await createFixture(options.manifest, options.authority);
  const child = spawn(process.execPath, [
    gatewayBin,
    '--project', data.projectRoot,
    '--trust-store', data.trustStorePath,
    '--audience', 'nxtlinq-authorization-gateway',
    '--mode', 'acp-enforce',
    '--receipt-dir', data.receiptDirectory,
    '--', process.execPath, interactiveAgent,
  ], {
    cwd: data.projectRoot,
    env: { ...process.env, FORCE_COLOR: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const childExit = new Promise((complete) => child.once('exit', complete));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const nextMessage = messageReader(child.stdout);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let reachedClient = false;
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    assert.equal((await nextMessage()).result.protocolVersion, 1);
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: data.projectRoot, mcpServers: [] },
    });
    const sessionResponse = await nextMessage();
    if (sessionResponse.error) {
      child.stdin.end();
      assert.equal(await childExit, 0, stderr);
      const receipt = readSingleReceipt(data);
      return {
        trustedSession: false,
        stage: 'session',
        input: action,
        capability: 'session:create',
        decision: 'deny',
        reason: sessionResponse.error.data?.reason ?? 'invalid_request',
        reachedClient: false,
        receipt: publicReceipt(receipt),
      };
    }
    assert.equal(sessionResponse.result.sessionId, 'nxtlinq-playground-session');
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: 'nxtlinq-playground-session',
        prompt: [{ type: 'text', text: JSON.stringify(action) }],
      },
    });

    let finalResponse;
    while (!finalResponse) {
      const message = await nextMessage();
      if (message.id === 3) {
        finalResponse = message;
      } else if ('method' in message) {
        reachedClient = true;
        const result = clientHandles(message, data);
        send({ jsonrpc: '2.0', id: message.id, result });
      } else {
        throw new Error(`unexpected ACP message: ${JSON.stringify(message)}`);
      }
    }
    child.stdin.end();
    assert.equal(await childExit, 0, stderr);

    const receipt = readSingleReceipt(data);
    const agentResult = finalResponse.result.action;
    assert.equal(agentResult.allowed, reachedClient);
    return {
      trustedSession: true,
      stage: 'action',
      input: action,
      capability: agentResult.capability,
      decision: agentResult.allowed ? 'allow' : 'deny',
      reason: agentResult.allowed ? receipt.reason : agentResult.denialReason,
      reachedClient,
      clientResult: agentResult.clientResult,
      receipt: publicReceipt(receipt),
    };
  } catch (error) {
    if (!child.killed) child.kill('SIGTERM');
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ''}`,
      { cause: error },
    );
  }
}
