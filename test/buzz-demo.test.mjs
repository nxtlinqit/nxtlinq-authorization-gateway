import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const launcher = join(packageRoot, 'examples', 'buzz-demo-launcher.mjs');

test('Buzz-shaped ACP Client sees deny-zero-execution and allow-once execution', async () => {
  const child = spawn(process.execPath, [launcher], {
    cwd: packageRoot,
    env: { ...process.env, FORCE_COLOR: '0' },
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
    assert.match(update.params.update.content.text, /Nxtlinq Proxy 已拒絕/u);
    assert.match(update.params.update.content.text, /本次 handler 執行次數：0/u);
    assert.match(update.params.update.content.text, /receipt/u);
    const response = await next();
    assert.equal(response.id, 3);
    assert.equal(response.result.stopReason, 'end_turn');

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: '請幫我讀取 README.md' }] },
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
    assert.match(allowedUpdate.params.update.content.text, /受保護 handler 已執行/u);
    assert.match(allowedUpdate.params.update.content.text, /handler 總執行次數：1/u);
    assert.match(allowedUpdate.params.update.content.text, /Buzz × Nxtlinq verified demo/u);
    assert.equal((await next()).id, 4);
    assert.match(stderr, /decision receipts:/u);
  } finally {
    child.stdin.end();
  }
});
