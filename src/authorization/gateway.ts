import type {
  AuthorizationMode,
  SessionPolicy,
} from '../types.js';
import { PolicyEvaluator } from '../policy/evaluator.js';
import {
  ReceiptWriter,
  type ReceiptWriterOptions,
} from '../receipt/writer.js';
import {
  SessionManager,
  type ProjectSessionRequest,
} from '../proxy/session.js';
import {
  AuthorizationBoundary,
  type AuthorizationBoundaryResult,
  type AuthorizationExecutionResult,
} from './boundary.js';
import {
  createAuthorizationRequestV1,
  type AuthorizationRequestV1,
} from './contract.js';

export interface AuthorizationGatewayOptions {
  readonly projectRoot: string;
  readonly trustStorePath: string;
  /** Required so a policy signed for another runtime cannot be replayed here. */
  readonly expectedAudience: string;
  readonly mode?: AuthorizationMode;
  readonly receipts: ReceiptWriterOptions;
}

/**
 * Recommended protocol-neutral integration facade. Host code owns translation
 * and response delivery; this object owns trusted session binding and guards.
 */
export class AuthorizationGateway {
  readonly sessions: SessionManager;
  readonly boundary: AuthorizationBoundary;

  constructor(options: AuthorizationGatewayOptions) {
    if (typeof options.expectedAudience !== 'string' || options.expectedAudience.length === 0) {
      throw new Error('expectedAudience must be a non-empty string');
    }
    const mode = options.mode ?? 'enforce';
    this.sessions = new SessionManager({
      projectRoot: options.projectRoot,
      trustStorePath: options.trustStorePath,
      expectedAudience: options.expectedAudience,
    });
    this.boundary = new AuthorizationBoundary(
      mode,
      this.sessions,
      new PolicyEvaluator(mode),
      new ReceiptWriter(options.receipts),
    );
  }

  bindProjectSession(sessionId: string, request: ProjectSessionRequest): SessionPolicy {
    return this.sessions.bind(sessionId, this.sessions.prepareProject(request));
  }

  closeSession(sessionId: string): void {
    this.sessions.close(sessionId);
  }

  authorize(request: AuthorizationRequestV1): AuthorizationBoundaryResult {
    return this.boundary.authorize(request);
  }

  authorizeAction(sessionId: string, action: unknown): AuthorizationBoundaryResult {
    return this.authorize(createAuthorizationRequestV1(sessionId, action));
  }

  authorizeAndExecute<T>(
    request: AuthorizationRequestV1,
    handler: () => T | Promise<T>,
  ): Promise<AuthorizationExecutionResult<Awaited<T>>> {
    return this.boundary.authorizeAndExecute(request, handler);
  }

  authorizeActionAndExecute<T>(
    sessionId: string,
    action: unknown,
    handler: () => T | Promise<T>,
  ): Promise<AuthorizationExecutionResult<Awaited<T>>> {
    return this.authorizeAndExecute(createAuthorizationRequestV1(sessionId, action), handler);
  }
}
