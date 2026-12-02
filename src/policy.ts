import type { Freeze, Violation } from './repository.ts';

export interface GateRequest {
  service: string;
  environment: string;
  version: string;
  /** Git ref from the verified OIDC token (e.g. refs/heads/main). */
  ref: string;
}

export interface PolicyContext {
  activeFreezes: Freeze[];
  protectedEnvironments: string[];
  protectedRefs: string[];
  promotionSource: string;
  /** Whether `version` already succeeded in the promotion source environment. */
  promotedFromSource: boolean;
}

export interface GateResult {
  allowed: boolean;
  violations: Violation[];
}

export function refMatches(ref: string, pattern: string): boolean {
  return pattern.endsWith('*') ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern;
}

/**
 * Pure policy evaluation: no I/O, fully deterministic, trivially unit-testable.
 * Every rule is evaluated (no short-circuit) so the caller gets the complete
 * list of reasons a deployment is blocked.
 */
export function evaluateGate(req: GateRequest, ctx: PolicyContext): GateResult {
  const violations: Violation[] = [];

  for (const freeze of ctx.activeFreezes) {
    violations.push({
      rule: 'change-freeze',
      message: `"${freeze.environment}" is frozen until ${freeze.endsAt}: ${freeze.reason}`,
    });
  }

  const isProtected = ctx.protectedEnvironments.includes(req.environment);

  if (isProtected && !ctx.protectedRefs.some((p) => refMatches(req.ref, p))) {
    violations.push({
      rule: 'protected-ref',
      message: `${req.environment} only accepts deployments from ${ctx.protectedRefs.join(', ')} (got ${req.ref})`,
    });
  }

  if (isProtected && req.environment !== ctx.promotionSource && !ctx.promotedFromSource) {
    violations.push({
      rule: 'promotion',
      message: `${req.service}@${req.version} has no successful deployment in ${ctx.promotionSource}; promote it there first`,
    });
  }

  return { allowed: violations.length === 0, violations };
}
