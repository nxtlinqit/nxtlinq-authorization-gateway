import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AUTHORIZATION_CONTRACT_VERSION,
  AcpAuthorizationAdapter,
  AuthorizationBoundary,
  PolicyEvaluator,
  ReceiptWriter,
  createAuthorizationRequestV1,
  parseAuthorizationRequestV1,
  toNormalizedAction,
} from '../dist/runtime.js';

test('authorization contract v1 is protocol-neutral, immutable, and explicit', () => {
  const request = createAuthorizationRequestV1('rest-session-1', {
    type: 'mcp:invoke',
    server: 'company-tools',
    tool: 'search',
    args: ['public'],
  });

  assert.equal(request.version, AUTHORIZATION_CONTRACT_VERSION);
  assert.equal(request.context.sessionId, 'rest-session-1');
  assert.deepEqual(request.action, {
    type: 'mcp:invoke',
    server: 'company-tools',
    tool: 'search',
    args: ['public'],
  });
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.action), true);
  assert.equal(Object.isFrozen(request.action.args), true);

  const normalized = toNormalizedAction(request);
  assert.equal(normalized.capability, 'mcp:invoke');
  assert.equal(normalized.metadata.server, 'company-tools');
  assert.equal(normalized.metadata.tool, 'search');
});

test('authorization contract v1 rejects ambiguous or unsupported input', () => {
  assert.throws(
    () => createAuthorizationRequestV1('session-1', {
      type: 'filesystem:read', resource: 'README.md',
    }),
    /absolute path/u,
  );
  assert.throws(
    () => createAuthorizationRequestV1('session-1', {
      type: 'filesystem:read', resource: '/tmp/readme', magicAllow: true,
    }),
    /unknown authorization action field/u,
  );
  assert.throws(
    () => parseAuthorizationRequestV1({
      version: 'nxtlinq.authorization/v2',
      context: { sessionId: 'session-1' },
      action: { type: 'filesystem:read', resource: '/tmp/readme' },
    }),
    /unsupported authorization contract version/u,
  );
  assert.throws(
    () => parseAuthorizationRequestV1({
      version: AUTHORIZATION_CONTRACT_VERSION,
      context: { sessionId: 'session-1', tenant: 'silently-ignored' },
      action: { type: 'filesystem:read', resource: '/tmp/readme' },
    }),
    /unknown authorization context field/u,
  );
});

test('a non-ACP host can adapt its request and denied handlers execute zero times', async () => {
  const restAdapter = {
    id: 'example-rest/v1',
    supports(input) {
      return input.method === 'POST' && input.route === '/tools/search';
    },
    adapt(input) {
      if (!this.supports(input)) throw new Error('unsupported REST operation');
      return {
        authorization: createAuthorizationRequestV1(input.sessionId, {
          type: 'mcp:invoke',
          server: 'company-tools',
          tool: 'search',
        }),
        protocolContext: { requestId: input.requestId },
      };
    },
  };
  const adapted = restAdapter.adapt({
    method: 'POST',
    route: '/tools/search',
    sessionId: 'rest-session-1',
    requestId: 'http-42',
  });
  const receiptDirectory = mkdtempSync(join(tmpdir(), 'nxtlinq-contract-receipts-'));
  const noSessions = { get: () => undefined, assertFresh: () => undefined };
  const boundary = new AuthorizationBoundary(
    'enforce',
    noSessions,
    new PolicyEvaluator('acp-enforce'),
    new ReceiptWriter({ directory: receiptDirectory }),
  );
  let handlerCalls = 0;
  const result = await boundary.authorizeAndExecute(adapted.authorization, () => {
    handlerCalls += 1;
    return 'should not execute';
  });

  assert.equal(adapted.protocolContext.requestId, 'http-42');
  assert.equal(result.action.capability, 'mcp:invoke');
  assert.equal(result.decision.allowed, false);
  assert.equal(result.decision.reason, 'no_session');
  assert.equal(result.executed, false);
  assert.equal(handlerCalls, 0);
  assert.equal(result.receipt.sessionId, 'rest-session-1');
});

test('authorizeAndExecute invokes an allowed handler exactly once', async () => {
  const receiptDirectory = mkdtempSync(join(tmpdir(), 'nxtlinq-contract-observe-'));
  const noSessions = { get: () => undefined, assertFresh: () => undefined };
  const boundary = new AuthorizationBoundary(
    'observe',
    noSessions,
    new PolicyEvaluator('observe'),
    new ReceiptWriter({ directory: receiptDirectory }),
  );
  let handlerCalls = 0;
  const result = await boundary.authorizeAndExecute(
    createAuthorizationRequestV1('observe-session', {
      type: 'terminal:execute', command: 'node', args: ['--version'],
    }),
    () => {
      handlerCalls += 1;
      return 'v22.0.0';
    },
  );
  assert.equal(result.executed, true);
  assert.equal(result.value, 'v22.0.0');
  assert.equal(handlerCalls, 1);
});

test('ACP adapter conforms to contract and owns ACP-native denial responses', () => {
  const adapter = new AcpAuthorizationAdapter();
  const direct = {
    jsonrpc: '2.0', id: 1, method: 'terminal/create',
    params: { sessionId: 's1', command: 'node', args: ['--version'], env: [] },
  };
  const adapted = adapter.adapt(direct);
  assert.equal(adapted.authorization.version, AUTHORIZATION_CONTRACT_VERSION);
  assert.equal(adapted.authorization.action.type, 'terminal:execute');
  assert.equal(adapted.protocolContext.kind, 'direct');

  const permission = {
    jsonrpc: '2.0', id: 2, method: 'session/request_permission',
    params: {
      sessionId: 's1',
      toolCall: {
        _meta: {
          nxtlinq: {
            contractVersion: 'nxtlinq.authorization/v1',
            action: { type: 'filesystem:read', resource: '/tmp/README.md' },
          },
        },
      },
      options: [
        { optionId: 'yes', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    },
  };
  const permissionAdapted = adapter.adapt(permission);
  assert.equal(permissionAdapted.protocolContext.kind, 'permission');
  const denied = adapter.denial(permission, permissionAdapted.protocolContext, {
    decision: { allowed: false, reason: 'outside_scope', capability: 'filesystem:read' },
    receiptId: 'receipt-1',
  });
  assert.equal(denied.result.outcome.optionId, 'no');
  assert.equal(denied.result._meta.nxtlinq.reason, 'outside_scope');
  assert.equal(denied.result._meta.nxtlinq.receiptId, 'receipt-1');
});
