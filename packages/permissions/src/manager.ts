import { ZestError, throwIfAborted } from '@zest/core';
import {
  SessionGrants,
  evaluatePermission,
  type Decision,
  type GrantScope,
  type PermissionCheck,
  type PermissionMode,
  type PermissionPolicy,
} from './policy.js';

export type UserAnswer = 'allow_once' | 'allow_session' | 'deny';

export interface PermissionPrompt {
  check: PermissionCheck;
  reason: string;
  /** Present when "allow for this session" is offered. */
  grant?: GrantScope;
}

/**
 * Asks the user. The interactive front end shows a prompt; non-interactive
 * runs use `refuseAll`, which never blocks.
 */
export type Prompter = (prompt: PermissionPrompt, signal?: AbortSignal) => Promise<UserAnswer>;

/** For non-interactive runs: every `ask` becomes a refusal (pair with `nonInteractiveHint`). */
export const refuseAll: Prompter = async () => 'deny';

export interface AuthorizationResult {
  allowed: boolean;
  /** How it was decided, for the transcript and the session record. */
  via: 'policy' | 'user';
  reason: string;
}

export interface PermissionLogEntry {
  at: number;
  check: PermissionCheck;
  decision: Decision['kind'];
  result: AuthorizationResult;
}

/**
 * Applies the policy and, when it says `ask`, asks the prompter. Session
 * grants live here, so "allow for this session" covers later checks.
 */
export class PermissionManager {
  #policy: PermissionPolicy;
  readonly grants: SessionGrants;
  readonly #prompter: Prompter;
  readonly #nonInteractiveHint: string | (() => string | undefined) | undefined;
  readonly log: PermissionLogEntry[] = [];

  /**
   * `nonInteractiveHint` is appended to every refusal of an `ask` (how to allow it without a prompt). A function is asked at
   * refusal time and may return nothing, for a front end that only sometimes can prompt (an MCP client with or without elicitation).
   */
  constructor(options: { policy: PermissionPolicy; prompter: Prompter; caseInsensitivePaths?: boolean; nonInteractiveHint?: string | (() => string | undefined) }) {
    this.#policy = options.policy;
    this.#prompter = options.prompter;
    this.#nonInteractiveHint = options.nonInteractiveHint;
    this.grants = new SessionGrants({ caseInsensitivePaths: options.caseInsensitivePaths ?? false });
  }

  get policy(): PermissionPolicy {
    return this.#policy;
  }

  /**
   * Changes the mode for the rest of the session. Only the user's own
   * command calls this (the interactive `/permissions`); nothing a model,
   * file or server says reaches it.
   */
  setMode(mode: PermissionMode): void {
    this.#policy = { ...this.#policy, mode };
  }

  evaluate(check: PermissionCheck): Decision {
    return evaluatePermission(check, this.policy, this.grants);
  }

  async authorize(check: PermissionCheck, signal?: AbortSignal): Promise<AuthorizationResult> {
    throwIfAborted(signal);
    const decision = this.evaluate(check);
    let result: AuthorizationResult;
    if (decision.kind === 'allow' || decision.kind === 'deny') {
      result = { allowed: decision.kind === 'allow', via: 'policy', reason: decision.reason };
    } else {
      const answer = await this.#prompter(
        { check, reason: decision.reason, ...(decision.grant ? { grant: decision.grant } : {}) },
        signal,
      );
      throwIfAborted(signal);
      if (answer === 'allow_session' && decision.grant) this.grants.add(decision.grant);
      const hint = typeof this.#nonInteractiveHint === 'function' ? this.#nonInteractiveHint() : this.#nonInteractiveHint;
      result =
        answer === 'deny'
          ? { allowed: false, via: 'user', reason: hint ? `${decision.reason} ${hint}` : `Declined: ${decision.reason}` }
          : { allowed: true, via: 'user', reason: answer === 'allow_session' ? 'Allowed for this session.' : 'Allowed once.' };
    }
    this.log.push({ at: Date.now(), check, decision: decision.kind, result });
    return result;
  }

  /** Like `authorize`, but throws `permission_denied` when not allowed. */
  async require(check: PermissionCheck, signal?: AbortSignal): Promise<AuthorizationResult> {
    const result = await this.authorize(check, signal);
    if (!result.allowed) {
      throw new ZestError('permission_denied', `Permission denied for ${check.tool}: ${result.reason}`, {
        details: { tool: check.tool, effect: check.effect },
      });
    }
    return result;
  }
}
