import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDemoAuthority,
  DEFAULT_PLAYGROUND_MANIFEST,
  runInteractiveAction,
  signPlaygroundManifest,
} from '../examples/interactive-runner.mjs';

test('interactive playground evaluates user-selected ACP actions', { timeout: 30_000 }, async () => {
  const scenarios = [
    {
      input: { kind: 'read', target: 'src/main.ts' },
      decision: 'allow',
      capability: 'filesystem:read',
      reachedClient: true,
    },
    {
      input: { kind: 'read', target: '.env' },
      decision: 'deny',
      capability: 'filesystem:read',
      reachedClient: false,
    },
    {
      input: { kind: 'write', target: 'sandbox/note.txt', content: 'demo note' },
      decision: 'allow',
      capability: 'filesystem:write',
      reachedClient: true,
    },
    {
      input: { kind: 'write', target: 'src/main.ts', content: 'blocked overwrite' },
      decision: 'deny',
      capability: 'filesystem:write',
      reachedClient: false,
    },
    {
      input: { kind: 'terminal', commandLine: 'node --version' },
      decision: 'allow',
      capability: 'terminal:execute',
      reachedClient: true,
    },
    {
      input: { kind: 'terminal', commandLine: 'npm publish' },
      decision: 'deny',
      capability: 'terminal:execute',
      reachedClient: false,
    },
  ];

  for (const scenario of scenarios) {
    const result = await runInteractiveAction(scenario.input);
    assert.equal(result.trustedSession, true);
    assert.equal(result.decision, scenario.decision, JSON.stringify(scenario.input));
    assert.equal(result.capability, scenario.capability, JSON.stringify(scenario.input));
    assert.equal(result.reachedClient, scenario.reachedClient, JSON.stringify(scenario.input));
    assert.equal(result.receipt.decision, scenario.decision);
    assert.equal(result.receipt.capability, scenario.capability);
    assert.match(result.receipt.inputDigest, /^[0-9a-f]{64}$/);
  }
});

test('interactive enforcement changes only after an edited manifest is signed', {
  timeout: 20_000,
}, async () => {
  const authority = createDemoAuthority();
  const edited = structuredClone(DEFAULT_PLAYGROUND_MANIFEST);
  edited.capabilities[0] = {
    type: 'filesystem:read',
    include: ['README.md', 'src/**', '.env'],
    exclude: ['src/secret/**'],
  };
  const signed = await signPlaygroundManifest(edited, authority);
  assert.equal(signed.signer.keyId, 'playground-policy-signer');
  assert.match(signed.signer.fingerprint, /^sha256:[0-9a-f]{64}$/);
  const terminalCapability = signed.manifest.capabilities.find(
    (capability) => capability.type === 'terminal:execute',
  );
  assert.deepEqual(terminalCapability.commands, ['node --version']);
  assert.equal(JSON.stringify(signed.manifest).includes(process.execPath), false);

  const allowed = await runInteractiveAction(
    { kind: 'read', target: '.env' },
    { manifest: signed.manifest, authority },
  );
  assert.equal(allowed.trustedSession, true);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.reachedClient, true);

  const terminalEdited = structuredClone(DEFAULT_PLAYGROUND_MANIFEST);
  terminalEdited.capabilities.find(
    (capability) => capability.type === 'terminal:execute',
  ).commands.push('npm publish');
  const publish = await runInteractiveAction(
    { kind: 'terminal', commandLine: 'npm publish' },
    { manifest: terminalEdited, authority },
  );
  assert.equal(publish.trustedSession, true);
  assert.equal(publish.decision, 'allow');
  assert.equal(publish.reachedClient, true);
  assert.equal(publish.clientResult.simulated, true);
  assert.equal(publish.clientResult.commandLine, 'npm publish');

  const wrongAudience = structuredClone(edited);
  wrongAudience.aud = ['some-other-consumer'];
  const sessionDenied = await runInteractiveAction(
    { kind: 'read', target: 'src/main.ts' },
    { manifest: wrongAudience, authority },
  );
  assert.equal(sessionDenied.trustedSession, false);
  assert.equal(sessionDenied.stage, 'session');
  assert.equal(sessionDenied.decision, 'deny');
  assert.equal(sessionDenied.reachedClient, false);
});
