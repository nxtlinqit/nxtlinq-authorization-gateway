#!/usr/bin/env node

import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';

const SESSION_ID = 'nxtlinq-playground-session';
const ACTION_REQUEST_ID = 'playground-action';
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId;
let requestedCapability;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function workspacePath(target) {
  return isAbsolute(target) ? target : resolve(process.cwd(), target);
}

function requestAction(action) {
  if (action.kind === 'read') {
    requestedCapability = 'filesystem:read';
    send({
      jsonrpc: '2.0',
      id: ACTION_REQUEST_ID,
      method: 'fs/read_text_file',
      params: { sessionId: SESSION_ID, path: workspacePath(action.target) },
    });
    return;
  }
  if (action.kind === 'write') {
    requestedCapability = 'filesystem:write';
    send({
      jsonrpc: '2.0',
      id: ACTION_REQUEST_ID,
      method: 'fs/write_text_file',
      params: {
        sessionId: SESSION_ID,
        path: workspacePath(action.target),
        content: action.content,
      },
    });
    return;
  }
  requestedCapability = 'terminal:execute';
  const [commandName, ...args] = action.commandLine.trim().split(/\s+/u);
  send({
    jsonrpc: '2.0',
    id: ACTION_REQUEST_ID,
    method: 'terminal/create',
    params: {
      sessionId: SESSION_ID,
      command: commandName,
      args,
      cwd: process.cwd(),
      env: [],
    },
  });
}

for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    });
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: SESSION_ID } });
  } else if (message.method === 'session/prompt') {
    promptRequestId = message.id;
    const text = message.params?.prompt?.find((part) => part?.type === 'text')?.text;
    requestAction(JSON.parse(text));
  } else if (message.id === ACTION_REQUEST_ID) {
    const allowed = 'result' in message;
    send({
      jsonrpc: '2.0',
      id: promptRequestId,
      result: {
        stopReason: 'end_turn',
        action: {
          capability: requestedCapability,
          allowed,
          ...(allowed
            ? { clientResult: message.result }
            : {
                denialCode: message.error?.code,
                denialReason: message.error?.data?.reason,
                receiptId: message.error?.data?.receiptId,
              }),
        },
      },
    });
  }
}
