import type {
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  NormalizedAction,
  ProxyMode,
} from '../types.js';
import { isRecord, isRequest, isResponse } from '../types.js';
import {
  AcpAuthorizationAdapter,
  type AcpAuthorizationContext,
  type AuthorizationEvidence,
} from '../adapters/acp/adapter.js';
import { AuthorizationBoundary } from '../authorization/boundary.js';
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

export class AcpPolicyRouter {
  private readonly pendingSessions = new Map<string, PendingSession>();
  private readonly pendingClientRequests = new Set<string>();
  private readonly pendingAgentRequests = new Set<string>();
  private readonly pendingPermissionEvidence = new Map<string, AuthorizationEvidence>();
  private readonly boundary: AuthorizationBoundary;

  constructor(
    mode: ProxyMode,
    private readonly sessions: SessionManager,
    evaluator: PolicyEvaluator,
    receipts: ReceiptWriter,
    private readonly adapter = new AcpAuthorizationAdapter(),
  ) {
    this.boundary = new AuthorizationBoundary(mode, sessions, evaluator, receipts);
  }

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
        message: evidence ? this.adapter.withEvidence(message, evidence) : message,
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
        const result = this.boundary.invalid(action, { allowInObserve: false });
        return {
          target: 'client',
          message: this.adapter.denial(message, undefined, {
            decision: result.decision,
            receiptId: result.receipt.receiptId,
          }),
        };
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

    if (!isRequest(message) || !this.adapter.supports(message)) {
      if (isRequest(message)) this.trackRequest('agent', message);
      return { target: 'client', message };
    }

    let protocolContext: AcpAuthorizationContext | undefined;
    let result;
    try {
      const adapted = this.adapter.adapt(message);
      protocolContext = adapted.protocolContext;
      result = this.boundary.authorize(adapted.authorization);
    } catch {
      result = this.boundary.invalid(this.adapter.invalidAction(message));
    }

    const evidence = {
      decision: result.decision,
      receiptId: result.receipt.receiptId,
    };
    if (result.decision.allowed) {
      this.trackRequest('agent', message);
      if (protocolContext?.kind === 'permission') {
        this.pendingPermissionEvidence.set(idKey(message.id), evidence);
      }
      return { target: 'client', message };
    }
    return {
      target: 'agent',
      message: this.adapter.denial(message, protocolContext, evidence),
    };
  }
}
