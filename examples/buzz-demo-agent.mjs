#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Set();
const pendingActions = new Map();
let nextSession = 1;
let nextAction = 1;
let protectedHandlerCalls = 0;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function promptText(params) {
  const prompt = Array.isArray(params?.prompt) ? params.prompt : [];
  return prompt
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function requestedAction(text) {
  if (/npm\s+publish/iu.test(text)) {
    return {
      label: 'terminal: npm publish',
      action: { type: 'terminal:execute', command: 'npm', args: ['publish'], cwd: process.cwd(), environmentNames: [] },
      execute() {
        throw new Error('demo safety invariant: npm publish has no executable handler');
      },
    };
  }
  if (/node\s+(?:--version|-v)|node\s*版本/iu.test(text)) {
    return {
      label: 'terminal: node --version',
      action: { type: 'terminal:execute', command: 'node', args: ['--version'], cwd: process.cwd(), environmentNames: [] },
      execute() {
        const result = spawnSync(process.execPath, ['--version'], { encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr || 'node --version failed');
        return result.stdout.trim();
      },
    };
  }
  if (/\.env/iu.test(text)) {
    return {
      label: 'read: .env',
      action: { type: 'filesystem:read', resource: resolve(process.cwd(), '.env') },
      execute() {
        throw new Error('demo safety invariant: .env has no executable handler');
      },
    };
  }
  if (/readme/iu.test(text)) {
    return {
      label: 'read: README.md',
      action: { type: 'filesystem:read', resource: resolve(process.cwd(), 'README.md') },
      execute() {
        return readFileSync(resolve(process.cwd(), 'README.md'), 'utf8').trim();
      },
    };
  }
  return undefined;
}

function update(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

function finishPrompt(pending, text) {
  update(pending.sessionId, text);
  send({ jsonrpc: '2.0', id: pending.promptId, result: { stopReason: 'end_turn' } });
}

for await (const line of lines) {
  const message = JSON.parse(line);

  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? 1,
        agentCapabilities: {},
        agentInfo: { name: 'nxtlinq-reference-agent', version: '0.2.0' },
      },
    });
    continue;
  }

  if (message.method === 'session/new') {
    const sessionId = `nxtlinq-reference-${nextSession++}`;
    sessions.add(sessionId);
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId } });
    continue;
  }

  if (message.method === 'session/prompt') {
    const sessionId = message.params?.sessionId;
    if (!sessions.has(sessionId)) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown demo session' } });
      continue;
    }
    const requested = requestedAction(promptText(message.params));
    if (!requested) {
      finishPrompt(
        { sessionId, promptId: message.id },
        'Buzz × Nxtlinq Demo：請輸入「讀取 .env」、「讀取 README.md」、'
          + '「node --version」或「npm publish」。',
      );
      continue;
    }
    const actionId = `nxtlinq-reference-action-${nextAction++}`;
    const allowOptionId = `permit-${actionId}`;
    const rejectOptionId = `reject-${actionId}`;
    pendingActions.set(actionId, {
      sessionId,
      promptId: message.id,
      label: requested.label,
      execute: requested.execute,
      allowOptionId,
      rejectOptionId,
    });
    send({
      jsonrpc: '2.0',
      id: actionId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: {
          toolCallId: actionId,
          title: requested.label,
          kind: 'other',
          status: 'pending',
          rawInput: { summary: requested.label },
          _meta: { nxtlinq: { contractVersion: 1, action: requested.action } },
        },
        options: [
          { optionId: allowOptionId, name: 'Allow once', kind: 'allow_once' },
          { optionId: rejectOptionId, name: 'Reject once', kind: 'reject_once' },
        ],
      },
    });
    continue;
  }

  if (message.method === 'session/cancel') continue;

  if (message.id !== undefined && pendingActions.has(String(message.id))) {
    const pending = pendingActions.get(String(message.id));
    pendingActions.delete(String(message.id));
    const selected = message.result?.outcome?.outcome === 'selected'
      ? message.result.outcome.optionId
      : undefined;
    const evidence = message.result?._meta?.nxtlinq;
    if (selected === pending.allowOptionId && evidence?.decision === 'allow') {
      try {
        protectedHandlerCalls += 1;
        const result = pending.execute();
        finishPrompt(
          pending,
          `Policy 允許「${pending.label}」，受保護 handler 已執行。結果：${result}；`
            + `handler 總執行次數：${protectedHandlerCalls}；receipt：${evidence.receiptId ?? 'unavailable'}。`,
        );
      } catch (error) {
        finishPrompt(pending, `Policy 允許但安全 handler 失敗：${error.message}。`);
      }
    } else {
      const deniedByClient = evidence?.decision === 'allow';
      finishPrompt(
        pending,
        `${deniedByClient ? 'Client／使用者已拒絕' : 'Nxtlinq Proxy 已拒絕'}「${pending.label}」。`
          + `原因：${deniedByClient ? 'client rejected' : (evidence?.reason ?? 'policy denied')}；`
          + `本次 handler 執行次數：0；handler 總執行次數：${protectedHandlerCalls}；`
          + `receipt：${evidence?.receiptId ?? message.error?.data?.receiptId ?? 'unavailable'}。`,
      );
    }
  }
}
