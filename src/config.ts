/**
 * Runtime configuration, parsed once from environment variables and validated
 * up front so a misconfigured container fails fast at boot instead of at the
 * first request.
 */

export interface Config {
  port: number;
  host: string;
  logLevel: string;
  databasePath: string;
  trustProxy: boolean;
  /** Build metadata injected at image build time for traceability. */
  version: string;
  gitSha: string;
  oidc: {
    issuer: string;
    jwksUrl: string;
    audience: string;
    /** owner/repo values allowed to call mutating endpoints. Empty = deny all. */
    trustedRepositories: string[];
  };
  policy: {
    protectedEnvironments: string[];
    promotionSource: string;
    /** Refs allowed to deploy to protected environments. `*` suffix = prefix match. */
    protectedRefs: string[];
  };
  /** Bearer token for admin endpoints (change freezes). Undefined disables them. */
  adminToken: string | undefined;
  rateLimitPerMinute: number;
}

export class ConfigError extends Error {}

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function int(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer, got "${value}"`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const issuer = (env.OIDC_ISSUER ?? 'https://token.actions.githubusercontent.com').replace(/\/$/, '');

  const adminToken = env.ADMIN_TOKEN?.trim() || undefined;
  if (adminToken !== undefined && adminToken.length < 32) {
    throw new ConfigError('ADMIN_TOKEN must be at least 32 characters (use `openssl rand -hex 32`)');
  }

  const trustedRepositories = list(env.TRUSTED_REPOSITORIES).map((r) => r.toLowerCase());
  for (const repo of trustedRepositories) {
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) {
      throw new ConfigError(`TRUSTED_REPOSITORIES entry "${repo}" must look like owner/repo`);
    }
  }

  const port = int('PORT', env.PORT, 8080);
  if (port > 65535) throw new ConfigError('PORT must be <= 65535');

  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    logLevel: env.LOG_LEVEL ?? 'info',
    databasePath: env.DATABASE_PATH ?? './data/aegis.db',
    trustProxy: (env.TRUST_PROXY ?? 'true') === 'true',
    version: env.APP_VERSION ?? 'dev',
    gitSha: env.GIT_SHA ?? 'unknown',
    oidc: {
      issuer,
      jwksUrl: env.OIDC_JWKS_URL ?? `${issuer}/.well-known/jwks`,
      audience: env.OIDC_AUDIENCE ?? 'aegis',
      trustedRepositories,
    },
    policy: {
      protectedEnvironments: list(env.PROTECTED_ENVIRONMENTS ?? 'production'),
      promotionSource: env.PROMOTION_SOURCE ?? 'staging',
      protectedRefs: list(env.PROTECTED_REFS ?? 'refs/heads/main,refs/tags/v*'),
    },
    adminToken,
    rateLimitPerMinute: int('RATE_LIMIT_PER_MINUTE', env.RATE_LIMIT_PER_MINUTE, 300),
  };
}
