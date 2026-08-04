import { createHash, randomUUID, sign, verify } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NormalizedAction, PolicyDecision, SessionPolicy } from '../types.js';

export interface ReceiptSigner {
  readonly keyId: string;
  readonly privateKeyPem: string;
}

export interface ReceiptWriterOptions {
  directory: string;
  signer?: ReceiptSigner;
  requireSignature?: boolean;
}

export interface DecisionReceipt {
  readonly version: 1;
  readonly receiptId: string;
  readonly timestamp: string;
  readonly sessionId: string;
  readonly project: string;
  readonly manifestDigest?: string;
  readonly baselineArtifactDigest?: string;
  readonly policySignerKeyId?: string;
  readonly action: {
    readonly capability: string;
    readonly inputDigest: string;
  };
  readonly decision: 'allow' | 'deny';
  readonly reason: string;
  readonly previousReceiptDigest?: string;
  readonly receiptSignerKeyId?: string;
  readonly signature?: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class ReceiptWriter {
  private readonly directory: string;
  private readonly signer?: ReceiptSigner;
  private previousReceiptDigest?: string;

  constructor(options: ReceiptWriterOptions) {
    if (options.requireSignature && !options.signer) {
      throw new Error('signed receipts are required but no receipt signer was configured');
    }
    if (options.signer && options.signer.keyId.length === 0) {
      throw new Error('receipt signer keyId must be non-empty');
    }
    this.directory = resolve(options.directory);
    this.signer = options.signer;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32' && (statSync(this.directory).mode & 0o077) !== 0) {
      throw new Error('receipt directory must not be accessible by group or other users');
    }
  }

  write(
    action: NormalizedAction,
    decision: PolicyDecision,
    policy?: SessionPolicy,
  ): DecisionReceipt {
    const unsigned: Omit<DecisionReceipt, 'signature'> = {
      version: 1,
      receiptId: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: action.sessionId,
      project: policy?.projectRoot ?? 'unbound',
      ...(policy ? {
        manifestDigest: policy.manifestDigest,
        baselineArtifactDigest: policy.baselineArtifactDigest,
        policySignerKeyId: policy.signerKeyId,
      } : {}),
      action: {
        capability: action.capability,
        inputDigest: sha256(canonical(action)),
      },
      decision: decision.allowed ? 'allow' : 'deny',
      reason: decision.reason,
      ...(this.previousReceiptDigest
        ? { previousReceiptDigest: this.previousReceiptDigest }
        : {}),
      ...(this.signer ? { receiptSignerKeyId: this.signer.keyId } : {}),
    };
    const signature = this.signer
      ? sign(null, Buffer.from(canonical(unsigned)), this.signer.privateKeyPem).toString('hex')
      : undefined;
    const receipt: DecisionReceipt = Object.freeze({
      ...unsigned,
      ...(signature ? { signature } : {}),
    });
    const serialized = JSON.stringify(receipt, null, 2);
    writeFileSync(join(this.directory, `${receipt.receiptId}.json`), serialized, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    this.previousReceiptDigest = sha256(canonical(receipt));
    return receipt;
  }
}

export function verifyDecisionReceipt(
  receipt: DecisionReceipt,
  publicKeyPem: string,
): boolean {
  if (typeof receipt.signature !== 'string' || !/^[0-9a-f]{128}$/.test(receipt.signature)) {
    return false;
  }
  const { signature, ...unsigned } = receipt;
  try {
    return verify(
      null,
      Buffer.from(canonical(unsigned)),
      publicKeyPem,
      Buffer.from(signature, 'hex'),
    );
  } catch {
    return false;
  }
}
