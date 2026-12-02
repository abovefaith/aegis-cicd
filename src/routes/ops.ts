import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Metrics } from '../metrics.ts';
import type { Repository } from '../repository.ts';

export function registerOpsRoutes(
  app: FastifyInstance,
  { repo, metrics, config }: { repo: Repository; metrics: Metrics; config: Config },
): void {
  // Liveness: the process is up. Deliberately does no I/O.
  app.get('/healthz', { logLevel: 'silent' }, async () => ({ status: 'ok' }));

  // Readiness: dependencies are usable. Used as the post-deploy smoke test.
  app.get('/readyz', { logLevel: 'silent' }, async (_req, reply) => {
    try {
      if (repo.ping()) return { status: 'ready' };
    } catch {
      /* fall through */
    }
    return reply.code(503).send({ status: 'unavailable' });
  });

  app.get('/metrics', { logLevel: 'silent' }, async (_req, reply) => {
    reply.type(metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  // Build metadata: the pipeline asserts `gitSha` equals the commit it just deployed.
  app.get('/api/v1/info', async () => ({
    name: 'aegis',
    version: config.version,
    gitSha: config.gitSha,
    oidc: { issuer: config.oidc.issuer, audience: config.oidc.audience },
    policy: config.policy,
  }));
}
