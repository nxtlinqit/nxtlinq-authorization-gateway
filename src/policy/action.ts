import type { JsonRpcRequest, NormalizedAction } from '../types.js';
import { isRecord } from '../types.js';
import { isAbsolute } from 'node:path';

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
  readonly action: NormalizedAction;
  readonly options: readonly PermissionOption[];
}

export function isSensitiveAgentMethod(method: string): boolean {
  return SENSITIVE_METHODS.has(method);
}

export function normalizeAgentAction(request: JsonRpcRequest): NormalizedAction {
  if (!isRecord(request.params)) throw new Error('request params must be an object');
  const sessionId = request.params.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('request params.sessionId must be a non-empty string');
  }

  if (request.method === 'fs/read_text_file' || request.method === 'fs/write_text_file') {
    const path = request.params.path;
    if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
      throw new Error('filesystem request path must be an absolute path');
    }
    if (request.method === 'fs/write_text_file' && typeof request.params.content !== 'string') {
      throw new Error('filesystem write content must be a string');
    }
    for (const name of ['line', 'limit'] as const) {
      const value = request.params[name];
      if (value !== undefined && value !== null && (!Number.isSafeInteger(value) || (value as number) < 0)) {
        throw new Error(`filesystem request ${name} must be a non-negative integer`);
      }
    }
    return {
      capability: request.method === 'fs/read_text_file'
        ? 'filesystem:read'
        : 'filesystem:write',
      sessionId,
      resource: path,
    };
  }

  if (request.method === 'terminal/create') {
    const command = request.params.command;
    const args = request.params.args ?? [];
    const env = request.params.env ?? [];
    if (typeof command !== 'string' || command.length === 0) {
      throw new Error('terminal request command must be a non-empty string');
    }
    if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) {
      throw new Error('terminal request args must be a string array');
    }
    if (
      !Array.isArray(env) ||
      env.some((value) => !isRecord(value) ||
        typeof value.name !== 'string' || value.name.length === 0 ||
        typeof value.value !== 'string')
    ) {
      throw new Error('terminal request env must contain name/value strings');
    }
    if (
      request.params.cwd !== undefined &&
      request.params.cwd !== null &&
      (typeof request.params.cwd !== 'string' || !isAbsolute(request.params.cwd))
    ) {
      throw new Error('terminal request cwd must be an absolute path');
    }
    return {
      capability: 'terminal:execute',
      sessionId,
      command,
      args: args as string[],
      metadata: {
        ...(typeof request.params.cwd === 'string' ? { cwd: request.params.cwd } : {}),
        environmentNames: (env as Array<{ name: string }>).map((value) => value.name),
      },
    };
  }

  if (request.method === 'session/request_permission') {
    return normalizePermissionRequest(request).action;
  }

  throw new Error(`unsupported sensitive method: ${request.method}`);
}

/**
 * Nxtlinq ACP adapter contract. The protocol-neutral action is carried in the
 * standard ACP extension field: params.toolCall._meta.nxtlinq.action.
 */
export function normalizePermissionRequest(
  request: JsonRpcRequest,
): NormalizedPermissionRequest {
  if (request.method !== 'session/request_permission') {
    throw new Error('request is not session/request_permission');
  }
  if (!isRecord(request.params)) throw new Error('request params must be an object');
  const sessionId = request.params.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('request params.sessionId must be a non-empty string');
  }
  if (!isRecord(request.params.toolCall)) throw new Error('permission toolCall must be an object');
  const toolMeta = request.params.toolCall._meta;
  if (!isRecord(toolMeta) || !isRecord(toolMeta.nxtlinq) || !isRecord(toolMeta.nxtlinq.action)) {
    throw new Error('permission request is missing toolCall._meta.nxtlinq.action');
  }
  const value = toolMeta.nxtlinq.action;
  if (typeof value.type !== 'string' || value.type.length === 0) {
    throw new Error('canonical action type must be non-empty');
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

  const strings = (field: unknown, name: string): readonly string[] | undefined => {
    if (field === undefined) return undefined;
    if (!Array.isArray(field) || field.some((item) => typeof item !== 'string')) {
      throw new Error(`canonical action ${name} must be a string array`);
    }
    return field as string[];
  };
  if (value.resource !== undefined &&
    (typeof value.resource !== 'string' || !isAbsolute(value.resource))) {
    throw new Error('canonical filesystem resource must be an absolute path');
  }
  if (value.cwd !== undefined && (typeof value.cwd !== 'string' || !isAbsolute(value.cwd))) {
    throw new Error('canonical terminal cwd must be an absolute path');
  }
  for (const name of ['command', 'server', 'tool'] as const) {
    if (value[name] !== undefined && typeof value[name] !== 'string') {
      throw new Error(`canonical action ${name} must be a string`);
    }
  }

  const args = strings(value.args, 'args');
  const environmentNames = strings(value.environmentNames, 'environmentNames');
  return Object.freeze({
    action: Object.freeze({
      capability: value.type,
      sessionId,
      ...(typeof value.resource === 'string' ? { resource: value.resource } : {}),
      ...(typeof value.command === 'string' ? { command: value.command } : {}),
      ...(args ? { args } : {}),
      metadata: Object.freeze({
        ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
        ...(environmentNames ? { environmentNames } : {}),
        ...(typeof value.server === 'string' ? { server: value.server } : {}),
        ...(typeof value.tool === 'string' ? { tool: value.tool } : {}),
      }),
    }),
    options: Object.freeze(options),
  });
}
