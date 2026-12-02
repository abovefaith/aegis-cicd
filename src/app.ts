import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { AuthError, type CiIdentity, type OidcVerifier } from './auth/oidc.ts';
import type { Config } from './config.ts';
import { createMetrics } from './metrics.ts';
import { Repository } from './repository.ts';
import { registerApiRoutes } from './routes/api.ts';
import { registerOpsRoutes } from './routes/ops.ts';
import { registerUiRoutes } from './routes/ui.ts';

declare module 'fastify' {
  interface FastifyRequest {
    identity: CiIdentity | null;
  }
}

export interface AppDeps {
  config: Config;
  db: DatabaseSync;
  verifier: OidcVerifier;
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    logger: deps.logger ?? {
      level: config.logLevel,
      // Never write bearer tokens to logs.
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    },
    trustProxy: config.trustProxy,
    bodyLimit: 16 * 1024,
    requestIdHeader: 'x-request-id',
  });

  const now = deps.now ?? (() => new Date());
  const repo = new Repository(deps.db, now);
  const metrics = createMetrics();

  app.decorateRequest('identity', null);

  await app.register(rateLimit, {
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    // Probes must never be throttled or the platform will restart healthy instances.
    allowList: (req) => req.url === '/healthz' || req.url === '/readyz',
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('strict-transport-security', 'max-age=63072000; includeSubDomains');
    reply.header('content-security-policy', CSP);
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  app.addHook('onResponse', async (req, reply) => {
    metrics.httpDuration.observe(
      { method: req.method, route: req.routeOptions.url ?? 'unmatched', status: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AuthError) {
      metrics.authFailures.inc({ reason: err.code });
      req.log.warn({ reason: err.code }, err.message);
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    if (err.validation) {
      return reply.code(400).send({ error: 'validation_error', message: err.message });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error', message: 'Internal server error' });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: 'not_found', message: `Route ${req.method} ${req.url} not found` }),
  );

  registerOpsRoutes(app, { repo, metrics, config });
  registerApiRoutes(app, { repo, metrics, config, verifier: deps.verifier, now });
  await registerUiRoutes(app);

  return app;
}
