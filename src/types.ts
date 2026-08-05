import type {
  AuthorizationContext,
  VerifiedAttestation,
  VerifiedCapability,
} from '@nxtlinq/attest';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export type ProxyMode = 'observe' | 'acp-enforce';
export type AuthorizationMode = 'observe' | 'enforce';

export interface NormalizedAction {
  readonly capability: string;
  readonly sessionId: string;
  readonly resource?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SessionPolicy {
  readonly sessionId: string;
  readonly projectRoot: string;
  readonly manifestDigest: string;
  readonly baselineArtifactDigest: string;
  readonly signerKeyId: string;
  readonly scope: readonly string[];
  readonly capabilities: readonly VerifiedCapability[];
  readonly attestation: VerifiedAttestation;
  readonly authorizationContext: AuthorizationContext;
  readonly protectedStateDigest: string;
  readonly trustStateDigest: string;
}

export type DecisionReason =
  | 'in_scope'
  | 'observe_only'
  | 'no_session'
  | 'invalid_request'
  | 'attestation_changed'
  | 'outside_workspace'
  | 'outside_scope'
  | 'approval_required'
  | 'unknown_constraint';

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reason: DecisionReason;
  readonly capability?: string;
  readonly policyDigest?: string;
  readonly actionDigest?: string;
  readonly signerKeyId?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'method' in message && 'id' in message;
}

export function isNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return 'method' in message && !('id' in message);
}

export function isResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return !('method' in message) && 'id' in message;
}

export function parseJsonRpcMessage(line: string): JsonRpcMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (cause) {
    throw new Error('malformed JSON', { cause });
  }
  if (!isRecord(value) || value.jsonrpc !== '2.0') {
    throw new Error('message must be a JSON-RPC 2.0 object');
  }
  if ('method' in value) {
    if (typeof value.method !== 'string' || value.method.length === 0) {
      throw new Error('JSON-RPC method must be a non-empty string');
    }
    if ('id' in value && !isJsonRpcId(value.id)) {
      throw new Error('JSON-RPC request id must be a string, number, or null');
    }
    return value as unknown as JsonRpcRequest | JsonRpcNotification;
  }
  if (!('id' in value) || !isJsonRpcId(value.id)) {
    throw new Error('JSON-RPC response must contain a valid id');
  }
  const hasResult = 'result' in value;
  const hasError = 'error' in value;
  if (hasResult === hasError) {
    throw new Error('JSON-RPC response must contain exactly one of result or error');
  }
  if (hasError) {
    if (
      !isRecord(value.error) ||
      typeof value.error.code !== 'number' ||
      typeof value.error.message !== 'string'
    ) {
      throw new Error('JSON-RPC error is invalid');
    }
  }
  return value as unknown as JsonRpcResponse;
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' ||
    (typeof value === 'number' && Number.isSafeInteger(value));
}
