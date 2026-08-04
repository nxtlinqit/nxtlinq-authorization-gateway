import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { JsonRpcMessage } from '../types.js';
import { parseJsonRpcMessage } from '../types.js';
import type { AcpPolicyRouter, RoutedMessage } from './router.js';

export interface ProxyTransportOptions {
  clientInput: Readable;
  clientOutput: Writable;
  agentInput: Writable;
  agentOutput: Readable;
  router: AcpPolicyRouter;
  maxMessageBytes?: number;
}

class LineWriter {
  private queue = Promise.resolve();

  constructor(private readonly output: Writable) {}

  write(message: JsonRpcMessage): Promise<void> {
    this.queue = this.queue.then(async () => {
      const line = `${JSON.stringify(message)}\n`;
      if (!this.output.write(line)) await once(this.output, 'drain');
    });
    return this.queue;
  }
}

async function pump(
  input: Readable,
  direction: 'client' | 'agent',
  maxMessageBytes: number,
  route: (message: JsonRpcMessage) => RoutedMessage,
  clientWriter: LineWriter,
  agentWriter: LineWriter,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.length === 0) continue;
    if (Buffer.byteLength(line, 'utf8') > maxMessageBytes) {
      throw new Error(`${direction} JSON-RPC message exceeds ${maxMessageBytes} bytes`);
    }
    const routed = route(parseJsonRpcMessage(line));
    await (routed.target === 'client'
      ? clientWriter.write(routed.message)
      : agentWriter.write(routed.message));
  }
}

export async function runProxyTransport(options: ProxyTransportOptions): Promise<void> {
  const maxMessageBytes = options.maxMessageBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes <= 0) {
    throw new Error('maxMessageBytes must be a positive safe integer');
  }
  const clientWriter = new LineWriter(options.clientOutput);
  const agentWriter = new LineWriter(options.agentInput);
  const clientPump = pump(
      options.clientInput,
      'client',
      maxMessageBytes,
      (message) => options.router.routeClient(message),
      clientWriter,
      agentWriter,
    ).finally(() => {
      if (!options.agentInput.destroyed && !options.agentInput.writableEnded) {
        options.agentInput.end();
      }
    });
  const agentPump = pump(
      options.agentOutput,
      'agent',
      maxMessageBytes,
      (message) => options.router.routeAgent(message),
      clientWriter,
      agentWriter,
    ).finally(() => {
      if (!options.clientInput.destroyed) options.clientInput.destroy();
    });
  await Promise.all([
    clientPump,
    agentPump,
  ]);
}
