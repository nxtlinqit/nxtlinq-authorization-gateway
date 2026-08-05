#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  parseBuzzPromptContext,
  publishBuzzThreadReply,
} from './buzz/adapter.mjs';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Set();
const pendingActions = new Map();
let nextSession = 1;
let nextAction = 1;
let protectedHandlerCalls = 0;

const REFERENCE_MODEL_ID = 'nxtlinq-reference';

function modelConfigOptions() {
  return [
    {
      configId: 'model',
      category: 'model',
      displayName: 'Model',
      currentValue: REFERENCE_MODEL_ID,
      options: [
        {
          value: REFERENCE_MODEL_ID,
          displayName: 'Nxtlinq Reference Demo',
        },
      ],
    },
  ];
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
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
  const publishError = publishBuzzThreadReply(pending.replyTarget, text);
  if (publishError) {
    process.stderr.write(`[nxtlinq-buzz-demo] thread reply failed: ${publishError}\n`);
  }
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
        agentInfo: { name: 'nxtlinq-reference-agent', version: '0.2.2' },
      },
    });
    continue;
  }

  if (message.method === 'session/new') {
    const sessionId = `nxtlinq-reference-${nextSession++}`;
    sessions.add(sessionId);
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        sessionId,
        configOptions: modelConfigOptions(),
      },
    });
    continue;
  }

  if (message.method === 'session/set_config_option') {
    const sessionId = message.params?.sessionId;
    if (!sessions.has(sessionId)) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: 'Unknown demo session' },
      });
      continue;
    }
    if (
      message.params?.configId !== 'model'
      || message.params?.value !== REFERENCE_MODEL_ID
    ) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: 'Unsupported demo configuration option' },
      });
      continue;
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { configOptions: modelConfigOptions() },
    });
    continue;
  }

  if (message.method === 'session/prompt') {
    const sessionId = message.params?.sessionId;
    if (!sessions.has(sessionId)) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown demo session' } });
      continue;
    }
    const context = parseBuzzPromptContext(message.params);
    const requested = requestedAction(context.instruction);
    if (!requested) {
      finishPrompt(
        { sessionId, promptId: message.id, replyTarget: context.replyTarget },
        'Buzz × Nxtlinq Demo: ask me to "read .env", "read README.md", '
          + 'run "node --version", or run "npm publish".',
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
      replyTarget: context.replyTarget,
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
          _meta: {
            nxtlinq: {
              contractVersion: 'nxtlinq.authorization/v1',
              action: requested.action,
            },
          },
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
          `Policy allowed "${pending.label}". The protected handler ran successfully. `
            + `Result: ${result}; total protected handler executions: ${protectedHandlerCalls}; `
            + `receipt: ${evidence.receiptId ?? 'unavailable'}.`,
        );
      } catch (error) {
        finishPrompt(pending, `Policy allowed the action, but the safe handler failed: ${error.message}.`);
      }
    } else {
      const deniedByClient = evidence?.decision === 'allow';
      finishPrompt(
        pending,
        `${deniedByClient ? 'The client or user rejected' : 'Nxtlinq Gateway denied'} "${pending.label}". `
          + `Reason: ${deniedByClient ? 'client rejected' : (evidence?.reason ?? 'policy denied')}; `
          + `handler executions for this request: 0; total protected handler executions: ${protectedHandlerCalls}; `
          + `receipt: ${evidence?.receiptId ?? message.error?.data?.receiptId ?? 'unavailable'}.`,
      );
    }
  }
}
