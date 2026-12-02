import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Provenance } from '../repository.ts';

/** The subset of GitHub Actions OIDC claims Aegis relies on. */
export interface CiIdentity extends Provenance {
  subject: string;
  /** GitHub deployment environment the job runs in, if any. */
  environment: string | null;
  eventName: string | null;
}

export class AuthError extends Error {
  readonly statusCode: 401 | 403;
  readonly code: string;
  constructor(statusCode: 401 | 403, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface OidcVerifierOptions {
  issuer: string;
  audience: string;
  trustedRepositories: string[];
  keys: JWTVerifyGetKey;
}

const str = (payload: JWTPayload, claim: string): string | null =>
  typeof payload[claim] === 'string' ? (payload[claim] as string) : null;

/**
 * Verifies GitHub Actions OIDC ID tokens. A token is accepted only if:
 *  1. its signature verifies against the issuer's JWKS (RS256 only),
 *  2. `iss`, `aud`, `exp`, `nbf` are valid (30s clock skew),
 *  3. the `repository` claim is on the trust list (fail closed when empty).
 * Workflows never hold a long-lived secret: the token lives ~5 minutes and is
 * scoped to one job.
 */
export class OidcVerifier {
  private readonly opts: OidcVerifierOptions;

  constructor(opts: OidcVerifierOptions) {
    this.opts = opts;
  }

  async verify(token: string): Promise<CiIdentity> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.opts.keys, {
        issuer: this.opts.issuer,
        audience: this.opts.audience,
        algorithms: ['RS256'],
        clockTolerance: 30,
        requiredClaims: ['sub', 'exp', 'iat'],
      }));
    } catch (err) {
      const reason = err instanceof errors.JOSEError ? err.code : 'ERR_UNKNOWN';
      throw new AuthError(401, 'invalid_token', `OIDC token rejected (${reason})`);
    }

    const repository = str(payload, 'repository')?.toLowerCase();
    if (!repository || !this.opts.trustedRepositories.includes(repository)) {
      throw new AuthError(403, 'untrusted_repository', `repository "${repository ?? '?'}" is not trusted`);
    }

    const ref = str(payload, 'ref');
    const sha = str(payload, 'sha');
    const actor = str(payload, 'actor');
    if (!ref || !sha || !actor) {
      throw new AuthError(401, 'invalid_token', 'OIDC token is missing ref, sha or actor claims');
    }

    return {
      subject: payload.sub!,
      repository,
      ref,
      sha,
      actor,
      runId: str(payload, 'run_id'),
      workflow: str(payload, 'workflow'),
      environment: str(payload, 'environment'),
      eventName: str(payload, 'event_name'),
    };
  }
}

export function createGitHubVerifier(cfg: {
  issuer: string;
  jwksUrl: string;
  audience: string;
  trustedRepositories: string[];
}): OidcVerifier {
  return new OidcVerifier({
    issuer: cfg.issuer,
    audience: cfg.audience,
    trustedRepositories: cfg.trustedRepositories,
    // jose caches keys and refetches (rate-limited) on unknown `kid`, which handles key rotation.
    keys: createRemoteJWKSet(new URL(cfg.jwksUrl), { cacheMaxAge: 10 * 60_000, timeoutDuration: 5_000 }),
  });
}
