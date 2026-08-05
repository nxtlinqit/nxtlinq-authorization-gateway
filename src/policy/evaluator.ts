import {
  evaluateAuthorization,
  type AuthorizationAction,
  type AuthorizationReason,
} from '@nxtlinq/attest';
import type {
  NormalizedAction,
  PolicyDecision,
  AuthorizationMode,
  ProxyMode,
  SessionPolicy,
} from '../types.js';

const REASONS: Readonly<Record<AuthorizationReason, PolicyDecision['reason']>> = {
  authorized: 'in_scope',
  invalid_action: 'invalid_request',
  capability_missing: 'outside_scope',
  constraint_mismatch: 'outside_scope',
  outside_workspace: 'outside_workspace',
  approval_required: 'approval_required',
  unknown_constraint: 'unknown_constraint',
};

function toAuthorizationAction(action: NormalizedAction): AuthorizationAction {
  const cwd = action.metadata?.cwd;
  const environmentNames = action.metadata?.environmentNames;
  const server = action.metadata?.server;
  const tool = action.metadata?.tool;
  return {
    type: action.capability,
    ...(action.resource !== undefined ? { resource: action.resource } : {}),
    ...(action.command !== undefined ? { command: action.command } : {}),
    ...(action.args !== undefined ? { args: action.args } : {}),
    ...(typeof cwd === 'string' ? { cwd } : {}),
    ...(Array.isArray(environmentNames) && environmentNames.every((item) => typeof item === 'string')
      ? { environmentNames: environmentNames as string[] }
      : {}),
    ...(typeof server === 'string' ? { server } : {}),
    ...(typeof tool === 'string' ? { tool } : {}),
  };
}

/** Protocol-neutral adapter over the shared attest authorization evaluator. */
export class PolicyEvaluator {
  constructor(private readonly mode: ProxyMode | AuthorizationMode) {}

  evaluate(policy: SessionPolicy | undefined, action: NormalizedAction): PolicyDecision {
    if (this.mode === 'observe') {
      return { allowed: true, reason: 'observe_only', capability: action.capability };
    }
    if (!policy) return { allowed: false, reason: 'no_session', capability: action.capability };

    const result = evaluateAuthorization(
      policy.authorizationContext,
      toAuthorizationAction(action),
    );
    return {
      allowed: result.outcome === 'allow',
      reason: REASONS[result.reason],
      capability: result.capability,
      policyDigest: result.policyDigest,
      actionDigest: result.actionDigest,
      signerKeyId: result.signerKeyId,
    };
  }
}
