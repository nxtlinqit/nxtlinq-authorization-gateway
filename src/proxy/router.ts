import type {
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  NormalizedAction,
  PolicyDecision,
  ProxyMode,
} from '../types.js';
import { isRecord, isRequest, isResponse } from '../types.js';
import {
  isSensitiveAgentMethod,
  normalizeAgentAction,
  normalizePermissionRequest,
  type PermissionOption,
} from '../policy/action.js';
import { PolicyEvaluator } from '../policy/evaluator.js';
import { ReceiptWriter } from '../receipt/writer.js';
import { SessionManager, type PendingSessionPolicy } from './session.js';

export interface RoutedMessage {
  readonly target: 'client' | 'agent';
  readonly message: JsonRpcMessage;
}

interface PendingSession {
  readonly policy: PendingSessionPolicy;
  readonly requestedSessionId?: string;
}

interface PermissionEvidence {
  readonly decision: PolicyDecision;
  readonly receiptId: string;
}

const SESSION_BIND_METHODS = new Set([
  'session/new',
  'session/load',
  'session/resume',
  'session/fork',
]);

function idKey(id: string | number | null): string {
  return `${typeof id}:${String(id)}`;
}

function sessionIdFrom(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = value.sessionId ?? value.session_id;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined;
}

function denial(
  request: JsonRpcRequest,
  decision: PolicyDecision,
  receiptId: string,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id: request.id,
    error: {
      code: -32041,
      message: 'Blocked by Nxtlinq policy',
      data: {
        reason: decision.reason,
        capability: decision.capability,
        receiptId,
      },
    },
  };
}

function permissionOption(
  options: readonly PermissionOption[],
  kinds: readonly string[],
): PermissionOption | undefined {
  return kinds.map((kind) => options.find((option) => option.kind === kind))
    .find((option) => option !== undefined);
}

function permissionResult(
  request: JsonRpcRequest,
  option: PermissionOption,
  evidence: PermissionEvidence,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id: request.id,
    result: {
      outcome: { outcome: 'selected', optionId: option.optionId },
      _meta: {
        nxtlinq: {
          decision: evidence.decision.allowed ? 'allow' : 'deny',
          reason: evidence.decision.reason,
          capability: evidence.decision.capability,
          receiptId: evidence.receiptId,
          policyDigest: evidence.decision.policyDigest,
          actionDigest: evidence.decision.actionDigest,
        },
      },
    },
  };
}

function withPermissionEvidence(
  response: JsonRpcResponse,
  evidence: PermissionEvidence,
): JsonRpcResponse {
  if (response.error || !isRecord(response.result)) return response;
  return {
    ...response,
    result: {
      ...response.result,
      _meta: {
        ...(isRecord(response.result._meta) ? response.result._meta : {}),
        nxtlinq: {
          decision: evidence.decision.allowed ? 'allow' : 'deny',
          reason: evidence.decision.reason,
          capability: evidence.decision.capability,
          receiptId: evidence.receiptId,
          policyDigest: evidence.decision.policyDigest,
          actionDigest: evidence.decision.actionDigest,
        },
      },
    },
  };
}

export class AcpPolicyRouter {
  private readonly pendingSessions = new Map<string, PendingSession>();
  private readonly pendingClientRequests = new Set<string>();
  private readonly pendingAgentRequests = new Set<string>();
  private readonly pendingPermissionEvidence = new Map<string, PermissionEvidence>();

  constructor(
    private readonly mode: ProxyMode,
    private readonly sessions: SessionManager,
    private readonly evaluator: PolicyEvaluator,
    private readonly receipts: ReceiptWriter,
  ) {}

  private trackRequest(side: 'client' | 'agent', request: JsonRpcRequest): void {
    const pending = side === 'client'
      ? this.pendingClientRequests
      : this.pendingAgentRequests;
    const key = idKey(request.id);
    if (pending.has(key)) throw new Error(`duplicate pending ${side} request id`);
    pending.add(key);
  }

  private consumeResponse(side: 'client' | 'agent', response: JsonRpcResponse): void {
    const pending = side === 'client'
      ? this.pendingAgentRequests
      : this.pendingClientRequests;
    const key = idKey(response.id);
    if (!pending.delete(key)) throw new Error(`unknown ${side} response id`);
  }

  routeClient(message: JsonRpcMessage): RoutedMessage {
    if (isResponse(message)) {
      const key = idKey(message.id);
      const evidence = this.pendingPermissionEvidence.get(key);
      if (evidence) this.pendingPermissionEvidence.delete(key);
      this.consumeResponse('client', message);
      return {
        target: 'agent',
        message: evidence ? withPermissionEvidence(message, evidence) : message,
      };
    }
    if (isRequest(message) && SESSION_BIND_METHODS.has(message.method)) {
      try {
        const pending = this.sessions.prepare(message.params);
        const key = idKey(message.id);
        if (this.pendingSessions.has(key)) {
          throw new Error('duplicate pending session request id');
        }
        this.pendingSessions.set(key, {
          policy: pending,
          requestedSessionId: sessionIdFrom(message.params),
        });
      } catch {
        const action: NormalizedAction = {
          capability: 'session:create',
          sessionId: sessionIdFrom(message.params) ?? 'pending',
        };
        const decision: PolicyDecision = {
          allowed: false,
          reason: 'invalid_request',
          capability: action.capability,
        };
        const receipt = this.receipts.write(action, decision);
        return { target: 'client', message: denial(message, decision, receipt.receiptId) };
      }
    }

    if (isRequest(message) && message.method === 'session/close') {
      const sessionId = sessionIdFrom(message.params);
      if (sessionId) this.sessions.close(sessionId);
    }
    if (isRequest(message)) this.trackRequest('client', message);
    return { target: 'agent', message };
  }

  routeAgent(message: JsonRpcMessage): RoutedMessage {
    if (isResponse(message)) {
      this.consumeResponse('agent', message);
      const pending = this.pendingSessions.get(idKey(message.id));
      if (pending) {
        this.pendingSessions.delete(idKey(message.id));
        if (!message.error) {
          const sessionId = pending.requestedSessionId ?? sessionIdFrom(message.result);
          if (!sessionId) throw new Error('session response did not contain a sessionId');
          this.sessions.bind(sessionId, pending.policy);
        }
      }
      return { target: 'client', message };
    }

    if (!isRequest(message) || !isSensitiveAgentMethod(message.method)) {
      if (isRequest(message)) this.trackRequest('agent', message);
      return { target: 'client', message };
    }


    if (message.method === 'session/request_permission') {
      try {
        const permission = normalizePermissionRequest(message);
        const policy = this.sessions.get(permission.action.sessionId);
        if (policy) this.sessions.assertFresh(policy);
        const decision = this.evaluator.evaluate(policy, permission.action);
        const receipt = this.receipts.write(permission.action, decision, policy);
        const evidence = { decision, receiptId: receipt.receiptId };
        if (decision.allowed) {
          this.trackRequest('agent', message);
          this.pendingPermissionEvidence.set(idKey(message.id), evidence);
          return { target: 'client', message };
        }
        const reject = permissionOption(permission.options, ['reject_once', 'reject_always']);
        return reject
          ? { target: 'agent', message: permissionResult(message, reject, evidence) }
          : { target: 'agent', message: denial(message, decision, receipt.receiptId) };
      } catch {
        const action: NormalizedAction = {
          capability: 'permission:unknown',
          sessionId: sessionIdFrom(message.params) ?? 'unknown',
        };
        const decision: PolicyDecision = this.mode === 'observe'
          ? { allowed: true, reason: 'observe_only', capability: action.capability }
          : { allowed: false, reason: 'invalid_request', capability: action.capability };
        const receipt = this.receipts.write(action, decision);
        if (decision.allowed) {
          this.trackRequest('agent', message);
          return { target: 'client', message };
        }
        return { target: 'agent', message: denial(message, decision, receipt.receiptId) };
      }
    }

    let action: NormalizedAction;
    try {
      action = normalizeAgentAction(message);
    } catch {
      action = {
        capability: `acp:${message.method}`,
        sessionId: sessionIdFrom(message.params) ?? 'unknown',
      };
      const decision: PolicyDecision = this.mode === 'observe'
        ? { allowed: true, reason: 'observe_only', capability: action.capability }
        : { allowed: false, reason: 'invalid_request', capability: action.capability };
      const receipt = this.receipts.write(action, decision);
      if (decision.allowed) this.trackRequest('agent', message);
      return decision.allowed
        ? { target: 'client', message }
        : { target: 'agent', message: denial(message, decision, receipt.receiptId) };
    }

    const policy = this.sessions.get(action.sessionId);
    if (policy) {
      try {
        this.sessions.assertFresh(policy);
      } catch {
        const decision: PolicyDecision = this.mode === 'observe'
          ? { allowed: true, reason: 'observe_only', capability: action.capability }
          : { allowed: false, reason: 'attestation_changed', capability: action.capability };
        const receipt = this.receipts.write(action, decision, policy);
        if (decision.allowed) this.trackRequest('agent', message);
        return decision.allowed
          ? { target: 'client', message }
          : { target: 'agent', message: denial(message, decision, receipt.receiptId) };
      }
    }

    const decision = this.evaluator.evaluate(policy, action);
    const receipt = this.receipts.write(action, decision, policy);
    if (decision.allowed) this.trackRequest('agent', message);
    return decision.allowed
      ? { target: 'client', message }
      : { target: 'agent', message: denial(message, decision, receipt.receiptId) };
  }
}
