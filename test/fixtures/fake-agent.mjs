import { createInterface } from 'node:readline';
import { join } from 'node:path';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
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
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'cli-session' } });
  } else if (message.method === 'session/prompt') {
    promptRequestId = message.id;
    send({
      jsonrpc: '2.0',
      id: 'agent-read',
      method: 'fs/read_text_file',
      params: {
        sessionId: 'cli-session',
        path: join(process.cwd(), 'src', 'main.ts'),
      },
    });
  } else if (message.id === 'agent-read' && 'result' in message) {
    send({
      jsonrpc: '2.0',
      id: 'agent-denied',
      method: 'fs/read_text_file',
      params: {
        sessionId: 'cli-session',
        path: join(process.cwd(), '.env'),
      },
    });
  } else if (message.id === 'agent-denied' && 'error' in message) {
    send({
      jsonrpc: '2.0',
      id: promptRequestId,
      result: { stopReason: 'end_turn', denialCode: message.error.code },
    });
  }
}
