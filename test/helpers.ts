import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { OidcVerifier } from '../src/auth/oidc.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { MockIssuer } from '../scripts/lib/mock-issuer.ts';

export const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123456789';

export interface TestContext {
  app: FastifyInstance;
  issuer: MockIssuer;
  config: Config;
  clock: { now: Date };
  /** Mint a token for the trusted repo bound to `environment`. */
  token: (environment: string | undefined, claims?: Record<string, unknown>) => Promise<string>;
}

export async function setup(env: Record<string, string> = {}): Promise<TestContext> {
  const issuer = await MockIssuer.create();
  const config = loadConfig({
    TRUSTED_REPOSITORIES: 'octo-org/aegis-cicd',
    ADMIN_TOKEN,
    DATABASE_PATH: ':memory:',
    ...env,
  });
  const clock = { now: new Date('2026-06-01T12:00:00.000Z') };
  const app = await buildApp({
    config,
    db: openDatabase(':memory:'),
    verifier: new OidcVerifier({
      issuer: config.oidc.issuer,
      audience: config.oidc.audience,
      trustedRepositories: config.oidc.trustedRepositories,
      keys: issuer.keys(),
    }),
    now: () => clock.now,
    logger: false,
  });
  return {
    app,
    issuer,
    config,
    clock,
    token: (environment, claims = {}) => issuer.mint({ environment, ...claims }),
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
