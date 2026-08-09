#!/usr/bin/env node

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createEd25519PrivateKeySigner,
  signAttestation,
} from '@nxtlinq/attest';

const buzzExampleDirectory = dirname(fileURLToPath(import.meta.url));
const defaultProjectRoot = join(buzzExampleDirectory, 'user-project');
const defaultPolicyPath = join(defaultProjectRoot, 'nxtlinq', 'policy-template.json');
const defaultOperatorDirectory = join(buzzExampleDirectory, '.user-project-operator');

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return resolve(value);
}

const projectRoot = option('--project', defaultProjectRoot);
const policyPath = option('--policy', defaultPolicyPath);
const operatorDirectory = option('--operator-dir', defaultOperatorDirectory);
const nxtlinqDirectory = join(projectRoot, 'nxtlinq');
const receiptsDirectory = join(operatorDirectory, 'receipts');

mkdirSync(nxtlinqDirectory, { recursive: true });
mkdirSync(receiptsDirectory, { recursive: true, mode: 0o700 });
const envTemplate = readFileSync(join(projectRoot, 'demo.env'), 'utf8').trimEnd();
writeFileSync(
  join(projectRoot, '.env'),
  `${envTemplate}\nNXTLINQ_DENY_CANARY=${randomUUID()}\n`,
  { mode: 0o600 },
);

const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const keyId = `buzz-user-project-${Date.now()}`;
const privateKeyPath = join(operatorDirectory, 'policy-private.pem');
const trustStorePath = join(operatorDirectory, 'trusted-signers.json');

writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
writeFileSync(join(nxtlinqDirectory, 'public.key'), publicKey);
writeFileSync(
  join(nxtlinqDirectory, 'agent.manifest.json'),
  JSON.stringify({
    ...policy,
    signerKeyId: keyId,
    issuedAt: Math.floor(Date.now() / 1000),
    publicKey: publicKey.trim(),
  }, null, 2),
);
await signAttestation({
  projectRoot,
  signer: createEd25519PrivateKeySigner(privateKey, keyId),
});
writeFileSync(
  trustStorePath,
  JSON.stringify({ trustedSigners: [{ keyId, publicKey }] }, null, 2),
  { mode: 0o600 },
);

process.stdout.write(`Buzz user-project example is ready.\n\n`);
process.stdout.write(`Agent workspace:\n${projectRoot}\n\n`);
process.stdout.write(`Trusted signers:\n${trustStorePath}\n\n`);
process.stdout.write(`Receipt root:\n${receiptsDirectory}\n\n`);
process.stdout.write(`Policy private key (operator-owned):\n${privateKeyPath}\n`);
process.stdout.write('\nIn Buzz: Settings → Agents → Nxtlinq authorization; select the trust store and receipt root. Then edit the Agent, browse to the workspace, Recheck, and Enable.\n');
