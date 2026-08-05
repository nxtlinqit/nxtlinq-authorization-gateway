import { isAbsolute } from 'node:path';
import type { NormalizedAction } from '../types.js';
import { isRecord } from '../types.js';

export const AUTHORIZATION_CONTRACT_VERSION = 'nxtlinq.authorization/v1' as const;

/**
 * Protocol-neutral operation presented to the Nxtlinq authorization boundary.
 * Version 1 deliberately contains only fields understood by the policy engine.
 */
export interface CanonicalActionV1 {
  readonly type: string;
  readonly resource?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly environmentNames?: readonly string[];
  readonly server?: string;
  readonly tool?: string;
}

export interface AuthorizationRequestV1 {
  readonly version: typeof AUTHORIZATION_CONTRACT_VERSION;
  readonly action: CanonicalActionV1;
  readonly context: {
    readonly sessionId: string;
  };
}

export interface AdaptedAuthorizationRequest<TContext = unknown> {
  readonly authorization: AuthorizationRequestV1;
  /** Adapter-owned data used only to produce a protocol-native response. */
  readonly protocolContext: TContext;
}

/** Minimal seam implemented by ACP, MCP, HTTP, or an in-process host adapter. */
export interface AuthorizationAdapter<TInput, TContext = unknown> {
  readonly id: string;
  supports(input: TInput): boolean;
  adapt(input: TInput): AdaptedAuthorizationRequest<TContext>;
}

const ACTION_FIELDS = new Set([
  'type',
  'resource',
  'command',
  'args',
  'cwd',
  'environmentNames',
  'server',
  'tool',
]);
const REQUEST_FIELDS = new Set(['version', 'action', 'context']);
const CONTEXT_FIELDS = new Set(['sessionId']);

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return nonEmptyString(value, name);
}

function optionalStringArray(value: unknown, name: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} must be a string array`);
  }
  return Object.freeze([...value]);
}

export function parseCanonicalActionV1(value: unknown): CanonicalActionV1 {
  if (!isRecord(value)) throw new Error('authorization action must be an object');
  for (const name of Object.keys(value)) {
    if (!ACTION_FIELDS.has(name)) throw new Error(`unknown authorization action field: ${name}`);
  }

  const type = nonEmptyString(value.type, 'authorization action type');
  const resource = optionalString(value.resource, 'authorization action resource');
  const cwd = optionalString(value.cwd, 'authorization action cwd');
  if (resource !== undefined && !isAbsolute(resource)) {
    throw new Error('authorization action resource must be an absolute path');
  }
  if (cwd !== undefined && !isAbsolute(cwd)) {
    throw new Error('authorization action cwd must be an absolute path');
  }
  const command = optionalString(value.command, 'authorization action command');
  const server = optionalString(value.server, 'authorization action server');
  const tool = optionalString(value.tool, 'authorization action tool');
  const args = optionalStringArray(value.args, 'authorization action args');
  const environmentNames = optionalStringArray(
    value.environmentNames,
    'authorization action environmentNames',
  );

  return Object.freeze({
    type,
    ...(resource !== undefined ? { resource } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(environmentNames !== undefined ? { environmentNames } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(tool !== undefined ? { tool } : {}),
  });
}

export function parseAuthorizationRequestV1(value: unknown): AuthorizationRequestV1 {
  if (!isRecord(value)) throw new Error('authorization request must be an object');
  for (const name of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(name)) throw new Error(`unknown authorization request field: ${name}`);
  }
  if (value.version !== AUTHORIZATION_CONTRACT_VERSION) {
    throw new Error(`unsupported authorization contract version: ${String(value.version)}`);
  }
  if (!isRecord(value.context)) throw new Error('authorization context must be an object');
  for (const name of Object.keys(value.context)) {
    if (!CONTEXT_FIELDS.has(name)) throw new Error(`unknown authorization context field: ${name}`);
  }
  const sessionId = nonEmptyString(value.context.sessionId, 'authorization context sessionId');
  return Object.freeze({
    version: AUTHORIZATION_CONTRACT_VERSION,
    action: parseCanonicalActionV1(value.action),
    context: Object.freeze({ sessionId }),
  });
}

export function createAuthorizationRequestV1(
  sessionId: string,
  action: unknown,
): AuthorizationRequestV1 {
  return parseAuthorizationRequestV1({
    version: AUTHORIZATION_CONTRACT_VERSION,
    action,
    context: { sessionId },
  });
}

export function toNormalizedAction(request: AuthorizationRequestV1): NormalizedAction {
  const parsed = parseAuthorizationRequestV1(request);
  const action = parsed.action;
  return Object.freeze({
    capability: action.type,
    sessionId: parsed.context.sessionId,
    ...(action.resource !== undefined ? { resource: action.resource } : {}),
    ...(action.command !== undefined ? { command: action.command } : {}),
    ...(action.args !== undefined ? { args: action.args } : {}),
    metadata: Object.freeze({
      ...(action.cwd !== undefined ? { cwd: action.cwd } : {}),
      ...(action.environmentNames !== undefined
        ? { environmentNames: action.environmentNames }
        : {}),
      ...(action.server !== undefined ? { server: action.server } : {}),
      ...(action.tool !== undefined ? { tool: action.tool } : {}),
    }),
  });
}
