import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import test from 'node:test';

test('Web Demo serves the UI and executes the real ACP flow', { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, [join('examples', 'web-demo-server.mjs')], {
    cwd: process.cwd(),
    env: { ...process.env, NXTLINQ_DEMO_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const childExit = new Promise((complete) => child.once('exit', complete));
  try {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const first = await lines[Symbol.asyncIterator]().next();
    assert.equal(first.done, false, stderr);
    const address = first.value.match(/(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    assert.ok(address, `missing Web Demo address: ${first.value}`);

    const page = await fetch(address);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Run verified demo/);
    const browserLogic = await fetch(`${address}/app.js`);
    assert.equal(browserLogic.status, 200);
    const browserSource = await browserLogic.text();
    assert.match(browserSource, /applyResultToLiveDecisions/);
    assert.match(browserSource, /resetLiveDecisions/);
    assert.doesNotMatch(browserSource, /fetch\('\/api\/run-demo'/);

    const run = await fetch(`${address}/api/run-demo`, { method: 'POST' });
    assert.equal(run.status, 200);
    const result = await run.json();
    assert.equal(result.passed, true);
    assert.equal(result.steps.length, 6);
    assert.equal(result.steps.every((step) => step.passed), true);
    assert.equal(result.receipts.length, 4);
    assert.deepEqual(
      result.receipts.map((receipt) => receipt.decision).sort(),
      ['allow', 'allow', 'deny', 'deny'],
    );

    const evaluate = await fetch(`${address}/api/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'read', target: '.env' }),
    });
    assert.equal(evaluate.status, 200);
    const evaluation = await evaluate.json();
    assert.equal(evaluation.trustedSession, true);
    assert.equal(evaluation.decision, 'deny');
    assert.equal(evaluation.capability, 'filesystem:read');
    assert.equal(evaluation.reachedClient, false);
    assert.equal(evaluation.receipt.decision, 'deny');

    const manifestResponse = await fetch(`${address}/api/manifest`);
    assert.equal(manifestResponse.status, 200);
    const current = await manifestResponse.json();
    current.manifest.capabilities[0].include.push('.env');
    const apply = await fetch(`${address}/api/manifest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: current.manifest }),
    });
    assert.equal(apply.status, 200);
    const applied = await apply.json();
    assert.equal(applied.revision, current.revision + 1);
    assert.match(applied.evidence.contentHash, /^[0-9a-f]{64}$/);

    const reevaluate = await fetch(`${address}/api/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'read', target: '.env' }),
    });
    assert.equal(reevaluate.status, 200);
    const changed = await reevaluate.json();
    assert.equal(changed.manifestRevision, applied.revision);
    assert.equal(changed.decision, 'allow');
    assert.equal(changed.reachedClient, true);
  } finally {
    child.kill('SIGTERM');
    const exitCode = await childExit;
    assert.equal(exitCode, 0, stderr);
  }
});
