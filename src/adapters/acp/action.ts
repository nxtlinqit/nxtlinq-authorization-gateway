import { isAbsolute } from 'node:path';
import {
  createAuthorizationRequestV1,
  parseCanonicalActionV1,
  toNormalizedAction,
  type AuthorizationRequestV1,
} from '../../authorization/contract.js';
import type { JsonRpcRequest, NormalizedAction } from '../../types.js';
import { isRecord } from '../../types.js';

const SENSITIVE_METHODS = new Set([
  'fs/read_text_file',
  'fs/write_text_file',
  'terminal/create',
  'session/request_permission',
]);

export interface PermissionOption {
  readonly optionId: string;
  readonly kind: string;
}

export interface NormalizedPermissionRequest {
  readonly authorization: AuthorizationRequestV1;
  readonly action: NormalizedAction;
  readonly options: readonly PermissionOption[];
}

export function isSensitiveAgentMethod(method: string): boolean {
  return SENSITIVE_METHODS.has(method);
}

function sessionId(request: JsonRpcRequest): string {
  if (!isRecord(request.params)) throw new Error('request params must be an object');
  const value = request.params.sessionId;
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('request params.sessionId must be a non-empty string');
  }
  return value;
}

export function authorizationRequestFromAcp(request: JsonRpcRequest): AuthorizationRequestV1 {
  const currentSessionId = sessionId(request);

  if (request.method === 'fs/read_text_file' || request.method === 'fs/write_text_file') {
    if (!isRecord(request.params)) throw new Error('request params must be an object');
    const path = request.params.path;
    if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
      throw new Error('filesystem request path must be an absolute path');
    }
    if (request.method === 'fs/write_text_file' && typeof request.params.content !== 'string') {
      throw new Error('filesystem write content must be a string');
    }
    for (const name of ['line', 'limit'] as const) {
      const value = request.params[name];
      if (value !== undefined && value !== null &&
        (!Number.isSafeInteger(value) || (value as number) < 0)) {
        throw new Error(`filesystem request ${name} must be a non-negative integer`);
      }
    }
    return createAuthorizationRequestV1(currentSessionId, {
      type: request.method === 'fs/read_text_file' ? 'filesystem:read' : 'filesystem:write',
      resource: path,
    });
  }

  if (request.method === 'terminal/create') {
    if (!isRecord(request.params)) throw new Error('request params must be an object');
    const command = request.params.command;
    const args = request.params.args ?? [];
    const env = request.params.env ?? [];
    if (typeof command !== 'string' || command.length === 0) {
      throw new Error('terminal request command must be a non-empty string');
    }
    if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) {
      throw new Error('terminal request args must be a string array');
    }
    if (!Array.isArray(env) || env.some((value) => !isRecord(value) ||
      typeof value.name !== 'string' || value.name.length === 0 ||
      typeof value.value !== 'string')) {
      throw new Error('terminal request env must contain name/value strings');
    }
    if (request.params.cwd !== undefined && request.params.cwd !== null &&
      (typeof request.params.cwd !== 'string' || !isAbsolute(request.params.cwd))) {
      throw new Error('terminal request cwd must be an absolute path');
    }
    return createAuthorizationRequestV1(currentSessionId, {
      type: 'terminal:execute',
      command,
      args,
      ...(typeof request.params.cwd === 'string' ? { cwd: request.params.cwd } : {}),
      environmentNames: (env as Array<{ name: string }>).map((value) => value.name),
    });
  }

  if (request.method === 'session/request_permission') {
    return normalizePermissionRequest(request).authorization;
  }
  throw new Error(`unsupported sensitive method: ${request.method}`);
}

export function normalizeAgentAction(request: JsonRpcRequest): NormalizedAction {
  return toNormalizedAction(authorizationRequestFromAcp(request));
}

/**
 * ACP adapter contract. A protocol-neutral v1 action is carried in the ACP
 * extension field `params.toolCall._meta.nxtlinq.action`.
 */
export function normalizePermissionRequest(
  request: JsonRpcRequest,
): NormalizedPermissionRequest {
  if (request.method !== 'session/request_permission') {
    throw new Error('request is not session/request_permission');
  }
  const currentSessionId = sessionId(request);
  if (!isRecord(request.params) || !isRecord(request.params.toolCall)) {
    throw new Error('permission toolCall must be an object');
  }
  const toolMeta = request.params.toolCall._meta;
  if (!isRecord(toolMeta) || !isRecord(toolMeta.nxtlinq) ||
    !isRecord(toolMeta.nxtlinq.action)) {
    throw new Error('permission request is missing toolCall._meta.nxtlinq.action');
  }
  const declaredVersion = toolMeta.nxtlinq.contractVersion;
  if (declaredVersion !== undefined && declaredVersion !== 1 &&
    declaredVersion !== 'nxtlinq.authorization/v1') {
    throw new Error('unsupported ACP Nxtlinq contract version');
  }
  if (!Array.isArray(request.params.options) || request.params.options.length === 0) {
    throw new Error('permission options must be a non-empty array');
  }
  const options = request.params.options.map((option, index) => {
    if (!isRecord(option) || typeof option.optionId !== 'string' || option.optionId.length === 0 ||
      typeof option.kind !== 'string' || option.kind.length === 0) {
      throw new Error(`permission option ${index} is invalid`);
    }
    return Object.freeze({ optionId: option.optionId, kind: option.kind });
  });
  if (new Set(options.map((option) => option.optionId)).size !== options.length) {
    throw new Error('permission option IDs must be unique');
  }

  const authorization = createAuthorizationRequestV1(
    currentSessionId,
    parseCanonicalActionV1(toolMeta.nxtlinq.action),
  );
  return Object.freeze({
    authorization,
    action: toNormalizedAction(authorization),
    options: Object.freeze(options),
  });
}

