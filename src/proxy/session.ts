import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  authorizationContextFromVerified,
  loadTrustStore,
  verifyAttestation,
  type AuthorizationContext,
  type VerifiedAttestation,
} from '@nxtlinq/attest';
import type { SessionPolicy } from '../types.js';
import { isRecord } from '../types.js';

const PROTECTED_FILES = [
  'agent.manifest.json',
  'agent.manifest.sig',
] as const;

interface PendingSessionPolicy {
  readonly projectRoot: string;
  readonly attestation: VerifiedAttestation;
  readonly authorizationContext: AuthorizationContext;
  readonly protectedStateDigest: string;
  readonly trustStateDigest: string;
}

export interface SessionManagerOptions {
  projectRoot: string;
  trustStorePath: string;
  expectedAudience?: string;
}

export interface ProjectSessionRequest {
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServers?: unknown;
}

function digest(parts: readonly (string | Buffer)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const value = typeof part === 'string' ? Buffer.from(part, 'utf8') : part;
    hash.update(String(value.length));
    hash.update(Buffer.from([0]));
    hash.update(value);
  }
  return hash.digest('hex');
}

function protectedStateDigest(projectRoot: string): string {
  return digest(PROTECTED_FILES.flatMap((name) => [
    name,
    readFileSync(join(projectRoot, 'nxtlinq', name)),
  ]));
}

function trustStateDigest(trustStorePath: string): string {
  return digest([JSON.stringify(loadTrustStore(trustStorePath))]);
}

function capabilityStrings(
  value: string | number | boolean | readonly string[] | undefined,
): readonly string[] | undefined {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

function assertMcpServersAllowed(attestation: VerifiedAttestation, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('mcpServers must be an array');
  if (value.length === 0) return;

  const allowed = new Set<string>();
  for (const capability of attestation.capabilities) {
    if (capability.type !== 'mcp:connect') continue;
    if (capability.approvalRequired === true) continue;
    for (const server of capabilityStrings(capability.server) ?? []) allowed.add(server);
    for (const server of capabilityStrings(capability.servers) ?? []) allowed.add(server);
  }
  for (const [index, server] of value.entries()) {
    if (!isRecord(server) || typeof server.name !== 'string' || server.name.length === 0) {
      throw new Error(`mcpServers[${index}] must contain a non-empty name`);
    }
    if (!allowed.has(server.name)) {
      throw new Error(`MCP server is outside signed scope: ${server.name}`);
    }
  }
}

export class SessionManager {
  private readonly configuredProjectRoot: string;
  private readonly trustStorePath: string;
  private readonly expectedAudience?: string;
  private readonly sessions = new Map<string, SessionPolicy>();

  constructor(options: SessionManagerOptions) {
    this.configuredProjectRoot = realpathSync(resolve(options.projectRoot));
    this.trustStorePath = resolve(options.trustStorePath);
    if (
      process.platform !== 'win32' &&
      (statSync(this.trustStorePath).mode & 0o022) !== 0
    ) {
      throw new Error('trust store must not be writable by group or other users');
    }
    this.expectedAudience = options.expectedAudience;
  }

  prepare(params: unknown): PendingSessionPolicy {
    if (!isRecord(params)) throw new Error('session params must be an object');
    if (typeof params.cwd !== 'string' || params.cwd.length === 0) {
      throw new Error('session cwd must be a non-empty string');
    }
    if (!isAbsolute(params.cwd)) {
      throw new Error('session cwd must be absolute');
    }
    return this.prepareProject({
      cwd: params.cwd,
      ...(params.additionalDirectories !== undefined
        ? { additionalDirectories: params.additionalDirectories as unknown as readonly string[] }
        : {}),
      ...(params.mcpServers !== undefined ? { mcpServers: params.mcpServers } : {}),
    });
  }

  /** Protocol-neutral host API for verifying a project before binding a session. */
  prepareProject(request: ProjectSessionRequest): PendingSessionPolicy {
    if (typeof request.cwd !== 'string' || request.cwd.length === 0 || !isAbsolute(request.cwd)) {
      throw new Error('session cwd must be an absolute non-empty string');
    }
    const projectRoot = realpathSync(resolve(request.cwd));
    if (projectRoot !== this.configuredProjectRoot) {
      throw new Error('session cwd does not match the configured attested project');
    }
    if (request.additionalDirectories !== undefined) {
      if (!Array.isArray(request.additionalDirectories)) {
        throw new Error('additionalDirectories must be an array');
      }
      if (request.additionalDirectories.length > 0) {
        throw new Error('additionalDirectories require separately attested roots');
      }
    }

    const attestation = verifyAttestation({
      projectRoot,
      trustStore: loadTrustStore(this.trustStorePath),
      expectedAudience: this.expectedAudience,
    });
    assertMcpServersAllowed(attestation, request.mcpServers);
    return Object.freeze({
      projectRoot,
      attestation,
      authorizationContext: authorizationContextFromVerified(attestation),
      protectedStateDigest: protectedStateDigest(projectRoot),
      trustStateDigest: trustStateDigest(this.trustStorePath),
    });
  }

  bind(sessionId: string, pending: PendingSessionPolicy): SessionPolicy {
    if (sessionId.length === 0) throw new Error('sessionId must be non-empty');
    const policy: SessionPolicy = Object.freeze({
      sessionId,
      projectRoot: pending.projectRoot,
      manifestDigest: pending.attestation.manifestDigest,
      baselineArtifactDigest: pending.attestation.artifactDigest,
      signerKeyId: pending.attestation.signer.keyId,
      scope: pending.attestation.scope,
      capabilities: pending.attestation.capabilities,
      attestation: pending.attestation,
      authorizationContext: pending.authorizationContext,
      protectedStateDigest: pending.protectedStateDigest,
      trustStateDigest: pending.trustStateDigest,
    });
    this.sessions.set(sessionId, policy);
    return policy;
  }

  get(sessionId: string): SessionPolicy | undefined {
    return this.sessions.get(sessionId);
  }

  close(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  assertFresh(policy: SessionPolicy): void {
    if (protectedStateDigest(policy.projectRoot) !== policy.protectedStateDigest) {
      throw new Error('protected attestation files changed during the session');
    }
    if (trustStateDigest(this.trustStorePath) !== policy.trustStateDigest) {
      throw new Error('trust store changed during the session');
    }
  }
}

export type { PendingSessionPolicy };
