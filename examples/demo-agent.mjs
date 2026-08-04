#!/usr/bin/env node

import { createInterface } from 'node:readline';
import { join } from 'node:path';

const SESSION_ID = 'nxtlinq-demo-session';
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId;
let allowedReadContent;
let allowedTerminalId;
let readDenial;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function requestAllowedRead() {
  send({
    jsonrpc: '2.0',
    id: 'demo-read-allowed',
    method: 'fs/read_text_file',
    params: {
      sessionId: SESSION_ID,
      path: join(process.cwd(), 'src', 'main.ts'),
    },
  });
}

function requestDeniedRead() {
  send({
    jsonrpc: '2.0',
    id: 'demo-read-denied',
    method: 'fs/read_text_file',
    params: {
      sessionId: SESSION_ID,
      path: join(process.cwd(), '.env'),
    },
  });
}

function requestAllowedTerminal() {
  send({
    jsonrpc: '2.0',
    id: 'demo-terminal-allowed',
    method: 'terminal/create',
    params: {
      sessionId: SESSION_ID,
      command: 'node',
      args: ['--version'],
      cwd: process.cwd(),
      env: [],
    },
  });
}

function requestDeniedTerminal() {
  send({
    jsonrpc: '2.0',
    id: 'demo-terminal-denied',
    method: 'terminal/create',
    params: {
      sessionId: SESSION_ID,
      command: 'npm',
      args: ['publish'],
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
    requestAllowedRead();
  } else if (message.id === 'demo-read-allowed' && 'result' in message) {
    allowedReadContent = message.result.content;
    requestDeniedRead();
  } else if (message.id === 'demo-read-denied' && 'error' in message) {
    readDenial = message.error;
    requestAllowedTerminal();
  } else if (message.id === 'demo-terminal-allowed' && 'result' in message) {
    allowedTerminalId = message.result.terminalId;
    requestDeniedTerminal();
  } else if (message.id === 'demo-terminal-denied' && 'error' in message) {
    send({
      jsonrpc: '2.0',
      id: promptRequestId,
      result: {
        stopReason: 'end_turn',
        demo: {
          allowedReadContent,
          allowedTerminalId,
          deniedReadCode: readDenial?.code,
          deniedReadReason: readDenial?.data?.reason,
          deniedTerminalCode: message.error.code,
          deniedTerminalReason: message.error.data?.reason,
        },
      },
    });
  }
}
