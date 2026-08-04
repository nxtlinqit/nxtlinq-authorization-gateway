import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import { runProxyTransport } from '../dist/runtime.js';

function capture(stream) {
  let value = '';
  stream.on('data', (chunk) => { value += chunk.toString('utf8'); });
  return () => value;
}

test('transport preserves bidirectional newline-delimited JSON-RPC', async () => {
  const clientOutput = new PassThrough();
  const agentInput = new PassThrough();
  const clientValue = capture(clientOutput);
  const agentValue = capture(agentInput);
  const clientMessage = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const agentMessage = { jsonrpc: '2.0', method: 'session/update', params: {} };
  const router = {
    routeClient(message) { return { target: 'agent', message }; },
    routeAgent(message) { return { target: 'client', message }; },
  };

  await runProxyTransport({
    clientInput: Readable.from([`${JSON.stringify(clientMessage)}\n`]),
    clientOutput,
    agentInput,
    agentOutput: Readable.from([`${JSON.stringify(agentMessage)}\n`]),
    router,
  });

  assert.equal(agentValue(), `${JSON.stringify(clientMessage)}\n`);
  assert.equal(clientValue(), `${JSON.stringify(agentMessage)}\n`);
});

test('transport rejects malformed and oversized messages', async () => {
  const passthroughRouter = {
    routeClient(message) { return { target: 'agent', message }; },
    routeAgent(message) { return { target: 'client', message }; },
  };
  await assert.rejects(
    runProxyTransport({
      clientInput: Readable.from(['{\n']),
      clientOutput: new PassThrough(),
      agentInput: new PassThrough(),
      agentOutput: Readable.from([]),
      router: passthroughRouter,
    }),
    /malformed JSON/,
  );
  await assert.rejects(
    runProxyTransport({
      clientInput: Readable.from([
        '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
      ]),
      clientOutput: new PassThrough(),
      agentInput: new PassThrough(),
      agentOutput: Readable.from([]),
      router: passthroughRouter,
      maxMessageBytes: 10,
    }),
    /exceeds 10 bytes/,
  );
});
