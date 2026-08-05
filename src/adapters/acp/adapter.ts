import type {
  AdaptedAuthorizationRequest,
  AuthorizationAdapter,
} from '../../authorization/contract.js';
import type {
  JsonRpcRequest,
  JsonRpcResponse,
  NormalizedAction,
  PolicyDecision,
} from '../../types.js';
import { isRecord } from '../../types.js';
import {
  authorizationRequestFromAcp,
  isSensitiveAgentMethod,
  normalizePermissionRequest,
  type PermissionOption,
} from './action.js';

export interface AcpAuthorizationContext {
  readonly kind: 'direct' | 'permission';
  readonly options: readonly PermissionOption[];
}

export interface AuthorizationEvidence {
  readonly decision: PolicyDecision;
  readonly receiptId: string;
}

function permissionOption(
  options: readonly PermissionOption[],
  kinds: readonly string[],
): PermissionOption | undefined {
  return kinds.map((kind) => options.find((option) => option.kind === kind))
    .find((option) => option !== undefined);
}

function evidenceMetadata(evidence: AuthorizationEvidence): Record<string, unknown> {
  return {
    decision: evidence.decision.allowed ? 'allow' : 'deny',
    reason: evidence.decision.reason,
    capability: evidence.decision.capability,
    receiptId: evidence.receiptId,
    policyDigest: evidence.decision.policyDigest,
    actionDigest: evidence.decision.actionDigest,
  };
}

export class AcpAuthorizationAdapter implements
  AuthorizationAdapter<JsonRpcRequest, AcpAuthorizationContext> {
  readonly id = 'acp/v1';

  supports(request: JsonRpcRequest): boolean {
    return isSensitiveAgentMethod(request.method);
  }

  adapt(request: JsonRpcRequest): AdaptedAuthorizationRequest<AcpAuthorizationContext> {
    if (!this.supports(request)) throw new Error(`unsupported ACP method: ${request.method}`);
    if (request.method === 'session/request_permission') {
      const permission = normalizePermissionRequest(request);
      return Object.freeze({
        authorization: permission.authorization,
        protocolContext: Object.freeze({ kind: 'permission', options: permission.options }),
      });
    }
    return Object.freeze({
      authorization: authorizationRequestFromAcp(request),
      protocolContext: Object.freeze({ kind: 'direct', options: Object.freeze([]) }),
    });
  }

  invalidAction(request: JsonRpcRequest): NormalizedAction {
    const params = isRecord(request.params) ? request.params : {};
    const sessionId = typeof params.sessionId === 'string' && params.sessionId.length > 0
      ? params.sessionId
      : 'unknown';
    return Object.freeze({
      capability: request.method === 'session/request_permission'
        ? 'permission:unknown'
        : `acp:${request.method}`,
      sessionId,
    });
  }

  denial(
    request: JsonRpcRequest,
    context: AcpAuthorizationContext | undefined,
    evidence: AuthorizationEvidence,
  ): JsonRpcResponse {
    if (context?.kind === 'permission') {
      const reject = permissionOption(context.options, ['reject_once', 'reject_always']);
      if (reject) {
        return {
          jsonrpc: '2.0',
          id: request.id,
          result: {
            outcome: { outcome: 'selected', optionId: reject.optionId },
            _meta: { nxtlinq: evidenceMetadata(evidence) },
          },
        };
      }
    }
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: -32041,
        message: 'Blocked by Nxtlinq policy',
        data: {
          reason: evidence.decision.reason,
          capability: evidence.decision.capability,
          receiptId: evidence.receiptId,
        },
      },
    };
  }

  withEvidence(response: JsonRpcResponse, evidence: AuthorizationEvidence): JsonRpcResponse {
    if (response.error || !isRecord(response.result)) return response;
    return {
      ...response,
      result: {
        ...response.result,
        _meta: {
          ...(isRecord(response.result._meta) ? response.result._meta : {}),
          nxtlinq: evidenceMetadata(evidence),
        },
      },
    };
  }
}

