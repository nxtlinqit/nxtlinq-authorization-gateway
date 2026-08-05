import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createEd25519PrivateKeySigner,
  signAttestation,
} from '@nxtlinq/attest';
import {
  AcpPolicyRouter,
  AuthorizationGateway,
  PolicyEvaluator,
  ReceiptWriter,
  SessionManager,
  matchGlob,
  parseJsonRpcMessage,
  verifyDecisionReceipt,
} from '../dist/runtime.js';

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

async function fixture() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-project-'));
  const configRoot = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-config-'));
  const receiptDirectory = join(configRoot, 'receipts');
  mkdirSync(join(projectRoot, 'nxtlinq'));
  mkdirSync(join(projectRoot, 'src'));
  writeFileSync(join(projectRoot, 'src', 'main.ts'), 'export const value = 1;\n');
  writeFileSync(join(projectRoot, '.env'), 'SECRET=not-for-receipts\n');
  const keys = keyPair();
  writeFileSync(join(projectRoot, 'nxtlinq', 'public.key'), keys.publicKeyPem);
  writeFileSync(join(projectRoot, 'nxtlinq', 'private.key'), keys.privateKeyPem, { mode: 0o600 });
  writeFileSync(
    join(projectRoot, 'nxtlinq', 'agent.manifest.json'),
    JSON.stringify({
      name: 'proxy-test-agent',
      version: '1.0.0',
      scope: ['tool:Search'],
      capabilities: [
        { type: 'filesystem:read', include: ['src/**'], exclude: ['src/secret/**'] },
        { type: 'filesystem:write', include: ['src/**'], exclude: ['src/protected/**'] },
        { type: 'terminal:execute', commands: ['npm test'] },
        { type: 'mcp:connect', servers: ['github'] },
      ],
      aud: ['nxtlinq-authorization-gateway'],
      signerKeyId: 'project-owner',
      issuedAt: 1,
      publicKey: keys.publicKeyPem.trim(),
      contentHash: 'pending',
      artifactHash: 'pending',
    }),
  );
  await signAttestation({
    projectRoot,
    signer: createEd25519PrivateKeySigner(keys.privateKeyPem, 'project-owner'),
  });
  const trustStorePath = join(configRoot, 'trust.json');
  writeFileSync(
    trustStorePath,
    JSON.stringify({
      trustedSigners: [{ keyId: 'project-owner', publicKey: keys.publicKeyPem }],
    }),
  );
  return { projectRoot, configRoot, receiptDirectory, trustStorePath, keys };
}

function createRouter(data, mode = 'acp-enforce') {
  const sessions = new SessionManager({
    projectRoot: data.projectRoot,
    trustStorePath: data.trustStorePath,
    expectedAudience: 'nxtlinq-authorization-gateway',
  });
  return new AcpPolicyRouter(
    mode,
    sessions,
    new PolicyEvaluator(mode),
    new ReceiptWriter({ directory: data.receiptDirectory }),
  );
}

function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, params };
}

function permissionRequest(id, sessionId, action, options = [
  { optionId: `allow-${id}`, name: 'Allow once', kind: 'allow_once' },
  { optionId: `reject-${id}`, name: 'Reject once', kind: 'reject_once' },
]) {
  return request(id, 'session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: `tool-${id}`,
      title: action.type,
      kind: 'other',
      status: 'pending',
      rawInput: {},
      _meta: { nxtlinq: { action } },
    },
    options,
  });
}

function bindSession(router, projectRoot) {
  const outgoing = router.routeClient(request(1, 'session/new', {
    cwd: projectRoot,
    mcpServers: [],
  }));
  assert.equal(outgoing.target, 'agent');
  const response = router.routeAgent({
    jsonrpc: '2.0',
    id: 1,
    result: { sessionId: 'session-1' },
  });
  assert.equal(response.target, 'client');
}

test('glob matching supports relative workspace policy patterns', () => {
  assert.equal(matchGlob('src/main.ts', 'src/**'), true);
  assert.equal(matchGlob('src/nested/main.ts', 'src/**'), true);
  assert.equal(matchGlob('package.json', 'src/**'), false);
  assert.throws(() => matchGlob('src/main.ts', '../src/**'), /parent traversal/);
});

test('JSON-RPC parsing validates envelopes fail closed', () => {
  assert.deepEqual(
    parseJsonRpcMessage('{"jsonrpc":"2.0","id":1,"method":"initialize"}'),
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
  );
  assert.throws(() => parseJsonRpcMessage('{'), /malformed JSON/);
  assert.throws(
    () => parseJsonRpcMessage('{"jsonrpc":"2.0","id":1,"result":{},"error":{}}'),
    /exactly one/,
  );
  assert.throws(
    () => parseJsonRpcMessage('{"jsonrpc":"2.0","id":1.5,"method":"initialize"}'),
    /request id/,
  );
});

test('trusted session enforces filesystem and terminal capabilities', async () => {
  const data = await fixture();
  const router = createRouter(data);
  bindSession(router, data.projectRoot);

  const allowedRead = router.routeAgent(request('read-1', 'fs/read_text_file', {
    sessionId: 'session-1',
    path: join(data.projectRoot, 'src', 'main.ts'),
  }));
  assert.equal(allowedRead.target, 'client');

  const deniedRead = router.routeAgent(request('read-2', 'fs/read_text_file', {
    sessionId: 'session-1',
    path: join(data.projectRoot, '.env'),
  }));
  assert.equal(deniedRead.target, 'agent');
  assert.equal(deniedRead.message.error.code, -32041);
  assert.equal(deniedRead.message.error.data.reason, 'outside_scope');

  const allowedWrite = router.routeAgent(request('write-1', 'fs/write_text_file', {
    sessionId: 'session-1',
    path: join(data.projectRoot, 'src', 'new.ts'),
    content: 'not recorded',
  }));
  assert.equal(allowedWrite.target, 'client');

  const outsideWrite = router.routeAgent(request('write-2', 'fs/write_text_file', {
    sessionId: 'session-1',
    path: join(data.configRoot, 'outside.ts'),
    content: 'outside',
  }));
  assert.equal(outsideWrite.target, 'agent');
  assert.equal(outsideWrite.message.error.data.reason, 'outside_workspace');

  const allowedTerminal = router.routeAgent(request('terminal-1', 'terminal/create', {
    sessionId: 'session-1',
    command: 'npm',
    args: ['test'],
  }));
  assert.equal(allowedTerminal.target, 'client');

  const deniedEnvironment = router.routeAgent(request('terminal-env', 'terminal/create', {
    sessionId: 'session-1',
    command: 'npm',
    args: ['test'],
    env: [{ name: 'TOKEN', value: 'must-not-be-receipted' }],
  }));
  assert.equal(deniedEnvironment.target, 'agent');
  assert.equal(deniedEnvironment.message.error.data.reason, 'outside_scope');

  const deniedTerminal = router.routeAgent(request('terminal-2', 'terminal/create', {
    sessionId: 'session-1',
    command: 'npm',
    args: ['publish'],
  }));
  assert.equal(deniedTerminal.target, 'agent');

  const unknown = request('extension-1', '_vendor/custom', { sessionId: 'session-1' });
  assert.deepEqual(router.routeAgent(unknown), { target: 'client', message: unknown });

  const receipts = readdirSync(data.receiptDirectory).map((name) =>
    readFileSync(join(data.receiptDirectory, name), 'utf8'));
  assert.equal(receipts.length, 7);
  assert.equal(receipts.some((value) => value.includes('must-not-be-receipted')), false);
  assert.equal(receipts.some((value) => value.includes('SECRET=not-for-receipts')), false);
});

test('protocol-neutral gateway binds a signed project and guards real handlers', async () => {
  const data = await fixture();
  const gateway = new AuthorizationGateway({
    mode: 'enforce',
    projectRoot: data.projectRoot,
    trustStorePath: data.trustStorePath,
    expectedAudience: 'nxtlinq-authorization-gateway',
    receipts: { directory: data.receiptDirectory },
  });
  gateway.bindProjectSession('host-session', { cwd: data.projectRoot, mcpServers: [] });

  let calls = 0;
  const allowed = await gateway.authorizeActionAndExecute(
    'host-session',
    { type: 'filesystem:read', resource: join(data.projectRoot, 'src', 'main.ts') },
    () => {
      calls += 1;
      return 'safe content';
    },
  );
  const denied = await gateway.authorizeActionAndExecute(
    'host-session',
    { type: 'filesystem:read', resource: join(data.projectRoot, '.env') },
    () => {
      calls += 1;
      return 'secret content';
    },
  );

  assert.equal(allowed.executed, true);
  assert.equal(allowed.value, 'safe content');
  assert.equal(denied.executed, false);
  assert.equal(denied.decision.reason, 'outside_scope');
  assert.equal(calls, 1);
});

test('gateway trust-store verification does not require project public.key', async () => {
  const data = await fixture();
  unlinkSync(join(data.projectRoot, 'nxtlinq', 'public.key'));

  const sessions = new SessionManager({
    projectRoot: data.projectRoot,
    trustStorePath: data.trustStorePath,
    expectedAudience: 'nxtlinq-authorization-gateway',
  });
  const pending = sessions.prepareProject({ cwd: data.projectRoot, mcpServers: [] });
  const policy = sessions.bind('external-trust-session', pending);

  assert.equal(policy.signerKeyId, 'project-owner');
});

test('ACP permission requests use canonical actions and dynamic option IDs', async () => {
  const data = await fixture();
  const router = createRouter(data);
  bindSession(router, data.projectRoot);

  const denied = router.routeAgent(permissionRequest('permission-deny', 'session-1', {
    type: 'filesystem:read',
    resource: join(data.projectRoot, '.env'),
  }, [
    { optionId: 'non-obvious-allow-91', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'non-obvious-reject-37', name: 'Reject once', kind: 'reject_once' },
  ]));
  assert.equal(denied.target, 'agent');
  assert.equal(denied.message.result.outcome.optionId, 'non-obvious-reject-37');
  assert.equal(denied.message.result._meta.nxtlinq.decision, 'deny');
  assert.equal(denied.message.result._meta.nxtlinq.reason, 'outside_scope');
  assert.match(denied.message.result._meta.nxtlinq.receiptId, /^[0-9a-f-]+$/u);

  const allowedRequest = permissionRequest('permission-allow', 'session-1', {
    type: 'filesystem:read',
    resource: join(data.projectRoot, 'src', 'main.ts'),
  });
  const allowed = router.routeAgent(allowedRequest);
  assert.deepEqual(allowed, { target: 'client', message: allowedRequest });

  const fromBuzz = router.routeClient({
    jsonrpc: '2.0',
    id: 'permission-allow',
    result: { outcome: { outcome: 'selected', optionId: 'allow-permission-allow' } },
  });
  assert.equal(fromBuzz.target, 'agent');
  assert.equal(fromBuzz.message.result._meta.nxtlinq.decision, 'allow');
  assert.equal(fromBuzz.message.result._meta.nxtlinq.reason, 'in_scope');
  assert.match(fromBuzz.message.result._meta.nxtlinq.policyDigest, /^[a-f0-9]{64}$/u);
  assert.match(fromBuzz.message.result._meta.nxtlinq.actionDigest, /^[a-f0-9]{64}$/u);
});

test('malformed permission actions and requests without reject choices fail closed', async () => {
  const data = await fixture();
  const router = createRouter(data);
  bindSession(router, data.projectRoot);

  const malformed = router.routeAgent(request('malformed-permission', 'session/request_permission', {
    sessionId: 'session-1',
    toolCall: { toolCallId: 'tool-malformed' },
    options: [{ optionId: 'allow-only', name: 'Allow', kind: 'allow_once' }],
  }));
  assert.equal(malformed.target, 'agent');
  assert.equal(malformed.message.error.code, -32041);
  assert.equal(malformed.message.error.data.reason, 'invalid_request');

  const noReject = router.routeAgent(permissionRequest('no-reject', 'session-1', {
    type: 'filesystem:read', resource: join(data.projectRoot, '.env'),
  }, [{ optionId: 'allow-only', name: 'Allow', kind: 'allow_once' }]));
  assert.equal(noReject.target, 'agent');
  assert.equal(noReject.message.error.code, -32041);
});

test('session creation and protected-state changes fail closed', async () => {
  const data = await fixture();
  const router = createRouter(data);

  const extraRoot = router.routeClient(request(1, 'session/new', {
    cwd: data.projectRoot,
    additionalDirectories: [data.configRoot],
    mcpServers: [],
  }));
  assert.equal(extraRoot.target, 'client');
  assert.equal(extraRoot.message.error.code, -32041);

  const unapprovedMcp = router.routeClient(request(2, 'session/new', {
    cwd: data.projectRoot,
    mcpServers: [{ name: 'production-database' }],
  }));
  assert.equal(unapprovedMcp.target, 'client');

  bindSession(router, data.projectRoot);
  const manifestPath = join(data.projectRoot, 'nxtlinq', 'agent.manifest.json');
  writeFileSync(manifestPath, `${readFileSync(manifestPath, 'utf8')}\n`);
  const denied = router.routeAgent(request('read-after-change', 'fs/read_text_file', {
    sessionId: 'session-1',
    path: join(data.projectRoot, 'src', 'main.ts'),
  }));
  assert.equal(denied.target, 'agent');
  assert.equal(denied.message.error.data.reason, 'attestation_changed');
});

test('missing, invalid, and untrusted attestations reject session creation', async () => {
  const cases = [
    {
      name: 'missing manifest',
      mutate(data) {
        unlinkSync(join(data.projectRoot, 'nxtlinq', 'agent.manifest.json'));
      },
    },
    {
      name: 'invalid signature',
      mutate(data) {
        writeFileSync(join(data.projectRoot, 'nxtlinq', 'agent.manifest.sig'), 'invalid');
      },
    },
    {
      name: 'untrusted signer',
      mutate(data) {
        const replacement = keyPair();
        writeFileSync(data.trustStorePath, JSON.stringify({
          trustedSigners: [{ keyId: 'other-owner', publicKey: replacement.publicKeyPem }],
        }));
      },
    },
  ];

  for (const scenario of cases) {
    const data = await fixture();
    scenario.mutate(data);
    const router = createRouter(data);
    const denied = router.routeClient(request(1, 'session/new', {
      cwd: data.projectRoot,
      mcpServers: [],
    }));
    assert.equal(denied.target, 'client', scenario.name);
    assert.equal(denied.message.error.code, -32041, scenario.name);
    assert.equal(denied.message.error.data.reason, 'invalid_request', scenario.name);
  }
});

test('filesystem policy rejects symlink escapes', async () => {
  const data = await fixture();
  const router = createRouter(data);
  bindSession(router, data.projectRoot);
  writeFileSync(join(data.configRoot, 'outside.ts'), 'outside\n');
  symlinkSync(data.configRoot, join(data.projectRoot, 'src', 'linked-outside'));
  const denied = router.routeAgent(request('symlink-read', 'fs/read_text_file', {
    sessionId: 'session-1',
    path: join(data.projectRoot, 'src', 'linked-outside', 'outside.ts'),
  }));
  assert.equal(denied.target, 'agent');
  assert.equal(denied.message.error.data.reason, 'outside_workspace');
});

test('observe mode records but does not block out-of-scope actions', async () => {
  const data = await fixture();
  const router = createRouter(data, 'observe');
  const action = request('observe-1', 'fs/read_text_file', {
    sessionId: 'missing-session',
    path: '/outside/workspace',
  });
  assert.deepEqual(router.routeAgent(action), { target: 'client', message: action });
  const receipt = JSON.parse(
    readFileSync(join(data.receiptDirectory, readdirSync(data.receiptDirectory)[0]), 'utf8'),
  );
  assert.equal(receipt.reason, 'observe_only');
  assert.equal(receipt.decision, 'allow');
});

test('observe mode never permits an invalid session trust binding', async () => {
  const data = await fixture();
  const router = createRouter(data, 'observe');
  const denied = router.routeClient(request('invalid-observe-session', 'session/new', {
    cwd: data.configRoot,
    mcpServers: [],
  }));
  assert.equal(denied.target, 'client');
  assert.equal(denied.message.error.code, -32041);
  assert.equal(denied.message.error.data.reason, 'invalid_request');
});

test('router correlates request IDs independently in both directions', async () => {
  const data = await fixture();
  const router = createRouter(data);
  const initialize = request(44, 'initialize', {});
  assert.equal(router.routeClient(initialize).target, 'agent');
  assert.throws(() => router.routeClient(initialize), /duplicate pending client request id/);
  assert.throws(
    () => router.routeAgent({ jsonrpc: '2.0', id: 999, result: {} }),
    /unknown agent response id/,
  );

  const extensionRequest = request('agent-extension', '_vendor/query', {});
  assert.equal(router.routeAgent(extensionRequest).target, 'client');
  assert.equal(router.routeClient({
    jsonrpc: '2.0',
    id: 'agent-extension',
    result: {},
  }).target, 'agent');
});

test('decision receipts support an independent Ed25519 signer and hash chain', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nxtlinq-acp-signed-receipts-'));
  const keys = keyPair();
  const writer = new ReceiptWriter({
    directory,
    signer: { keyId: 'proxy-receipt-key-1', privateKeyPem: keys.privateKeyPem },
    requireSignature: true,
  });
  const action = {
    capability: 'filesystem:read',
    sessionId: 'receipt-session',
    resource: '/not-stored-in-cleartext',
  };
  const first = writer.write(action, {
    allowed: false,
    reason: 'outside_scope',
    capability: action.capability,
  });
  const second = writer.write(action, {
    allowed: true,
    reason: 'in_scope',
    capability: action.capability,
  });

  assert.equal(verifyDecisionReceipt(first, keys.publicKeyPem), true);
  assert.equal(verifyDecisionReceipt({ ...first, reason: 'in_scope' }, keys.publicKeyPem), false);
  assert.equal(typeof second.previousReceiptDigest, 'string');
  assert.equal(JSON.stringify(first).includes('/not-stored-in-cleartext'), false);
});
