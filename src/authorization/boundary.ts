import type {
  NormalizedAction,
  PolicyDecision,
  AuthorizationMode,
  ProxyMode,
  SessionPolicy,
} from '../types.js';
import type { DecisionReceipt } from '../receipt/writer.js';
import { ReceiptWriter } from '../receipt/writer.js';
import { PolicyEvaluator } from '../policy/evaluator.js';
import {
  parseAuthorizationRequestV1,
  toNormalizedAction,
  type AuthorizationRequestV1,
} from './contract.js';

export interface AuthorizationBoundaryResult {
  readonly action: NormalizedAction;
  readonly decision: PolicyDecision;
  readonly receipt: DecisionReceipt;
  readonly policy?: SessionPolicy;
}

export type AuthorizationExecutionResult<T> =
  | (AuthorizationBoundaryResult & { readonly executed: false })
  | (AuthorizationBoundaryResult & { readonly executed: true; readonly value: T });

/** Host-provided session binding. It may be backed by ACP, HTTP, a worker, or tests. */
export interface AuthorizationSessionStore {
  get(sessionId: string): SessionPolicy | undefined;
  assertFresh(policy: SessionPolicy): void;
}

/**
 * The protocol-independent enforcement point: verify session freshness,
 * evaluate signed policy, and emit exactly one redacted decision receipt.
 */
export class AuthorizationBoundary {
  constructor(
    private readonly mode: ProxyMode | AuthorizationMode,
    private readonly sessions: AuthorizationSessionStore,
    private readonly evaluator: PolicyEvaluator,
    private readonly receipts: ReceiptWriter,
  ) {}

  authorize(request: AuthorizationRequestV1): AuthorizationBoundaryResult {
    const action = toNormalizedAction(parseAuthorizationRequestV1(request));
    const policy = this.sessions.get(action.sessionId);
    if (policy) {
      try {
        this.sessions.assertFresh(policy);
      } catch {
        return this.record(action, this.mode === 'observe'
          ? { allowed: true, reason: 'observe_only', capability: action.capability }
          : { allowed: false, reason: 'attestation_changed', capability: action.capability }, policy);
      }
    }
    return this.record(action, this.evaluator.evaluate(policy, action), policy);
  }

  /** The safe in-process integration: a denied action cannot invoke the handler. */
  async authorizeAndExecute<T>(
    request: AuthorizationRequestV1,
    handler: () => T | Promise<T>,
  ): Promise<AuthorizationExecutionResult<Awaited<T>>> {
    const result = this.authorize(request);
    if (!result.decision.allowed) return Object.freeze({ ...result, executed: false });
    const value = await handler();
    return Object.freeze({ ...result, executed: true, value });
  }

  invalid(
    action: NormalizedAction,
    options: { readonly allowInObserve?: boolean } = {},
  ): AuthorizationBoundaryResult {
    const decision: PolicyDecision = this.mode === 'observe' && options.allowInObserve !== false
      ? { allowed: true, reason: 'observe_only', capability: action.capability }
      : { allowed: false, reason: 'invalid_request', capability: action.capability };
    return this.record(action, decision);
  }

  private record(
    action: NormalizedAction,
    decision: PolicyDecision,
    policy?: SessionPolicy,
  ): AuthorizationBoundaryResult {
    return Object.freeze({
      action,
      decision,
      receipt: this.receipts.write(action, decision, policy),
      ...(policy ? { policy } : {}),
    });
  }
}
