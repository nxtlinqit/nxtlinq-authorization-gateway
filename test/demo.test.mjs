import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

test('human-readable demo exercises allow, deny, trust, and receipts', { timeout: 15_000 }, () => {
  const result = spawnSync(process.execPath, [join('examples', 'demo-client.mjs')], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Trusted attestation bound to session/);
  assert.match(result.stdout, /Allowed filesystem read reached the Client/);
  assert.match(result.stdout, /Blocked filesystem read never reached the Client/);
  assert.match(result.stdout, /Blocked terminal command never reached the Client/);
  assert.match(result.stdout, /Demo passed/);
});
