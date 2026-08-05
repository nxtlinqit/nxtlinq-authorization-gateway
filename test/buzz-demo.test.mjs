import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const launcher = join(packageRoot, 'examples', 'buzz-demo-launcher.mjs');

test('Buzz-shaped ACP Client sees deny-zero-execution and allow-once execution', async () => {
  const fakeCliDirectory = mkdtempSync(join(tmpdir(), 'nxtlinq-fake-buzz-cli-'));
  const replyCapture = join(fakeCliDirectory, 'replies.ndjson');
  const fakeBuzzCli = join(fakeCliDirectory, 'buzz');
  writeFileSync(
    fakeBuzzCli,
    '#!/usr/bin/env node\n'
      + "const { appendFileSync } = require('node:fs');\n"
      + "appendFileSync(process.env.BUZZ_REPLY_CAPTURE, `${JSON.stringify(process.argv.slice(2))}\\n`);\n",
  );
  chmodSync(fakeBuzzCli, 0o755);
  const child = spawn(process.execPath, [launcher], {
    cwd: packageRoot,
    env: {
      ...process.env,
      BUZZ_CLI_COMMAND: fakeBuzzCli,
      BUZZ_REPLY_CAPTURE: replyCapture,
      FORCE_COLOR: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const next = async () => {
    let timer;
    try {
      const result = await Promise.race([
        messages.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Buzz demo timed out')), 8_000);
        }),
      ]);
      assert.equal(result.done, false, stderr);
      return JSON.parse(result.value);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 2, clientCapabilities: {}, clientInfo: { name: 'buzz-acp' } },
    });
    assert.equal((await next()).result.agentInfo.name, 'nxtlinq-reference-agent');

    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: packageRoot, mcpServers: [] },
    });
    const sessionResponse = await next();
    assert.ok(sessionResponse.result, JSON.stringify(sessionResponse));
    const sessionId = sessionResponse.result.sessionId;
    assert.match(sessionId, /^nxtlinq-reference-/u);
    const modelConfig = sessionResponse.result.configOptions.find(
      (option) => option.category === 'model',
    );
    assert.equal(modelConfig.configId, 'model');
    assert.equal(modelConfig.currentValue, 'nxtlinq-reference');
    assert.deepEqual(modelConfig.options, [
      { value: 'nxtlinq-reference', displayName: 'Nxtlinq Reference Demo' },
    ]);

    send({
      jsonrpc: '2.0',
      id: 21,
      method: 'session/set_config_option',
      params: { sessionId, configId: 'model', value: 'nxtlinq-reference' },
    });
    const modelResponse = await next();
    assert.equal(modelResponse.id, 21);
    assert.equal(modelResponse.result.configOptions[0].currentValue, 'nxtlinq-reference');

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [{ type: 'text', text: '請幫我讀取 .env' }],
      },
    });
    const update = await next();
    assert.equal(update.method, 'session/update');
    assert.match(update.params.update.content.text, /Nxtlinq Gateway denied/u);
    assert.match(update.params.update.content.text, /handler executions for this request: 0/u);
    assert.match(update.params.update.content.text, /receipt/u);
    const response = await next();
    assert.equal(response.id, 3);
    assert.equal(response.result.stopReason, 'end_turn');

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Context]\nScope: channel\nChannel: acp-proxy-demo '
              + '(#7cba7e39-ed6a-4cc9-97fc-69b4322f5c4f)\n'
              + 'IMPORTANT: For ordinary replies, use `--reply-to '
              + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.',
          },
          {
            type: 'text',
            text: '[Conversation Context]\n[1] Wings.H: 請幫我讀取 .env',
          },
          {
            type: 'text',
            text: '[Buzz event: @mention]\nEvent ID: '
              + 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n'
              + 'Content: 請幫我讀取 README.md\nTags: []',
          },
        ],
      },
    });
    const permission = await next();
    assert.equal(permission.method, 'session/request_permission');
    const allow = permission.params.options.find((option) => option.kind === 'allow_once');
    assert.ok(allow, 'Buzz must select by kind instead of hardcoding optionId');
    send({
      jsonrpc: '2.0',
      id: permission.id,
      result: { outcome: { outcome: 'selected', optionId: allow.optionId } },
    });
    const allowedUpdate = await next();
    assert.equal(allowedUpdate.method, 'session/update');
    assert.match(allowedUpdate.params.update.content.text, /protected handler ran successfully/u);
    assert.match(allowedUpdate.params.update.content.text, /total protected handler executions: 1/u);
    assert.match(allowedUpdate.params.update.content.text, /Buzz × Nxtlinq verified demo/u);
    assert.equal((await next()).id, 4);
    const [publishedReply] = readFileSync(replyCapture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(publishedReply.slice(0, 4), [
      'messages',
      'send',
      '--channel',
      '7cba7e39-ed6a-4cc9-97fc-69b4322f5c4f',
    ]);
    assert.equal(publishedReply.at(-2), '--reply-to');
    assert.equal(
      publishedReply.at(-1),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
    assert.match(publishedReply[publishedReply.indexOf('--content') + 1], /Policy allowed/u);
    assert.match(stderr, /decision receipts:/u);
  } finally {
    child.stdin.end();
    rmSync(fakeCliDirectory, { recursive: true, force: true });
  }
});
