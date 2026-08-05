#!/usr/bin/env node

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { AcpPolicyRouter } from './proxy/router.js';
import { SessionManager } from './proxy/session.js';
import { runProxyTransport } from './proxy/transport.js';
import { PolicyEvaluator } from './policy/evaluator.js';
import { ReceiptWriter, type ReceiptSigner } from './receipt/writer.js';
import { AcpAuthorizationAdapter } from './adapters/acp/adapter.js';
import type { ProxyMode } from './types.js';

interface CliOptions {
  adapter: 'acp';
  projectRoot?: string;
  trustStorePath?: string;
  expectedAudience: string;
  mode: ProxyMode;
  receiptDirectory?: string;
  receiptPrivateKeyPath?: string;
  receiptKeyId?: string;
  requireSignedReceipts: boolean;
  maxMessageBytes: number;
  forwardAgentStderr: boolean;
  passEnvironment: string[];
  downstream: string[];
}

function usage(): string {
  return `nxtlinq-authorization-gateway - attestation-backed authorization boundary

Usage:
  nxtlinq-authorization-gateway [options] -- downstream-runtime [args...]

Required options:
  --project <path>             Attested project root.
  --trust-store <path>         External Nxtlinq trusted-signer store.
  --receipt-dir <path>         Decision receipt output directory.

Options:
  --adapter <value>            Protocol adapter (currently: acp; default: acp).
  --audience <value>           Signed audience (default: nxtlinq-authorization-gateway).
  --mode <value>               observe or enforce; acp-enforce is an alias.
  --receipt-private-key <path> Ed25519 key for independently signed receipts.
  --receipt-key-id <value>     Receipt signer identity.
  --require-signed-receipts    Fail startup unless a receipt signer is set.
  --max-message-bytes <number> Per-line JSON-RPC limit (default: 1048576).
  --forward-agent-stderr       Forward downstream stderr; may expose its logs.
  --pass-env <name>            Pass one named environment variable to the agent.
  -h, --help                   Show this help.
`;
}

function parseArgs(args: string[]): CliOptions | undefined {
  const options: CliOptions = {
    adapter: 'acp',
    expectedAudience: 'nxtlinq-authorization-gateway',
    mode: 'acp-enforce',
    requireSignedReceipts: false,
    maxMessageBytes: 1024 * 1024,
    forwardAgentStderr: false,
    passEnvironment: [],
    downstream: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      options.downstream = args.slice(index + 1);
      break;
    }
    if (arg === '-h' || arg === '--help') return undefined;
    if (arg === '--require-signed-receipts') {
      options.requireSignedReceipts = true;
      continue;
    }
    if (arg === '--forward-agent-stderr') {
      options.forwardAgentStderr = true;
      continue;
    }
    const value = args[index + 1];
    if (!value) throw new Error(`${arg} requires a value`);
    index += 1;
    switch (arg) {
      case '--adapter':
        if (value !== 'acp') throw new Error('--adapter currently supports only acp');
        options.adapter = value;
        break;
      case '--project': options.projectRoot = value; break;
      case '--trust-store': options.trustStorePath = value; break;
      case '--audience': options.expectedAudience = value; break;
      case '--receipt-dir': options.receiptDirectory = value; break;
      case '--receipt-private-key': options.receiptPrivateKeyPath = value; break;
      case '--receipt-key-id': options.receiptKeyId = value; break;
      case '--pass-env':
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
          throw new Error('--pass-env requires a valid environment variable name');
        }
        options.passEnvironment.push(value);
        break;
      case '--mode':
        if (value !== 'observe' && value !== 'enforce' && value !== 'acp-enforce') {
          throw new Error('--mode must be observe or enforce');
        }
        options.mode = value === 'enforce' ? 'acp-enforce' : value;
        break;
      case '--max-message-bytes':
        options.maxMessageBytes = Number(value);
        break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    process.stdout.write(usage());
    return;
  }
  if (!options.projectRoot) throw new Error('--project is required');
  if (!options.trustStorePath) throw new Error('--trust-store is required');
  if (!options.receiptDirectory) throw new Error('--receipt-dir is required');
  if (options.downstream.length === 0) throw new Error('downstream command is required after --');
  if ((options.receiptPrivateKeyPath === undefined) !== (options.receiptKeyId === undefined)) {
    throw new Error('--receipt-private-key and --receipt-key-id must be provided together');
  }

  let receiptSigner: ReceiptSigner | undefined;
  if (options.receiptPrivateKeyPath && options.receiptKeyId) {
    const receiptKeyPath = resolve(options.receiptPrivateKeyPath);
    if (process.platform !== 'win32' && (statSync(receiptKeyPath).mode & 0o077) !== 0) {
      throw new Error('receipt private key must not be accessible by group or other users');
    }
    receiptSigner = {
      keyId: options.receiptKeyId,
      privateKeyPem: readFileSync(receiptKeyPath, 'utf8'),
    };
  }
  const sessions = new SessionManager({
    projectRoot: resolve(options.projectRoot),
    trustStorePath: resolve(options.trustStorePath),
    expectedAudience: options.expectedAudience,
  });
  const receipts = new ReceiptWriter({
    directory: resolve(options.receiptDirectory),
    signer: receiptSigner,
    requireSignature: options.requireSignedReceipts,
  });
  const router = new AcpPolicyRouter(
    options.mode,
    sessions,
    new PolicyEvaluator(options.mode),
    receipts,
    new AcpAuthorizationAdapter(),
  );

  const [command, ...commandArgs] = options.downstream;
  const safeEnvironmentNames = new Set([
    'HOME',
    'LANG',
    'LC_ALL',
    'PATH',
    'SHELL',
    'TERM',
    'TMPDIR',
    ...options.passEnvironment,
  ]);
  const childEnvironment: NodeJS.ProcessEnv = {};
  for (const name of safeEnvironmentNames) {
    if (process.env[name] !== undefined) childEnvironment[name] = process.env[name];
  }
  const child = spawn(command, commandArgs, {
    cwd: resolve(options.projectRoot),
    env: childEnvironment,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  const childStartup = new Promise<void>((resolveStartup, rejectStartup) => {
    child.once('spawn', resolveStartup);
    child.once('error', rejectStartup);
  });
  const childCompletion = new Promise<{ exitCode: number; error?: Error }>((complete) => {
    child.once('error', (error) => complete({ exitCode: 1, error }));
    child.once('exit', (code, signal) => complete({
      exitCode: code ?? (signal ? 1 : 0),
    }));
  });
  if (options.forwardAgentStderr) child.stderr.pipe(process.stderr);
  else child.stderr.resume();

  const terminate = (): void => {
    if (!child.killed) child.kill('SIGTERM');
  };
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);

  try {
    try {
      await childStartup;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`ACP downstream failed to start: ${detail}`, { cause: error });
    }
    await runProxyTransport({
      clientInput: process.stdin,
      clientOutput: process.stdout,
      agentInput: child.stdin,
      agentOutput: child.stdout,
      router,
      maxMessageBytes: options.maxMessageBytes,
    });
    child.stdin.end();
    const completion = await childCompletion;
    if (completion.error) {
      throw new Error(`ACP downstream failed to start: ${completion.error.message}`, {
        cause: completion.error,
      });
    }
    if (completion.exitCode !== 0) process.exitCode = completion.exitCode;
  } catch (error) {
    terminate();
    throw error;
  } finally {
    process.removeListener('SIGINT', terminate);
    process.removeListener('SIGTERM', terminate);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
