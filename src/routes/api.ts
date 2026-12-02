import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isValidAdminToken } from '../auth/admin.ts';
import { AuthError, type CiIdentity, type OidcVerifier } from '../auth/oidc.ts';
import type { Config } from '../config.ts';
import type { Metrics } from '../metrics.ts';
import { evaluateGate } from '../policy.ts';
import type { DeploymentStatus, Repository } from '../repository.ts';

const NAME = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' } as const;
const VERSION = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._+-]*$' } as const;
const LIMIT = { type: 'integer', minimum: 1, maximum: 200, default: 50 } as const;

interface Deps {
  repo: Repository;
  metrics: Metrics;
  config: Config;
  verifier: OidcVerifier;
  now: () => Date;
}

/**
 * A token is minted for one job; GitHub stamps the job's deployment environment
 * into the `environment` claim. Requiring it to match the target environment
 * means a deployment can only be gated/recorded by a job that passed that
 * GitHub Environment's protection rules (required reviewers, wait timers, ...).
 */
function assertEnvironmentBinding(identity: CiIdentity, environment: string): void {
  if (identity.environment !== environment) {
    throw new AuthError(
      403,
      'environment_mismatch',
      `token was issued for environment "${identity.environment ?? '(none)'}" but the request targets "${environment}"; ` +
        'run the job with `environment: ' + environment + '`',
    );
  }
}

export function registerApiRoutes(app: FastifyInstance, { repo, metrics, config, verifier, now }: Deps): void {
  const requireCi = async (req: FastifyRequest): Promise<void> => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new AuthError(401, 'missing_token', 'Authorization: Bearer <GitHub OIDC token> is required');
    }
    req.identity = await verifier.verify(header.slice('Bearer '.length));
  };

  const requireAdmin = async (req: FastifyRequest): Promise<void> => {
    if (!config.adminToken) throw new AuthError(403, 'admin_disabled', 'admin API is disabled (ADMIN_TOKEN not set)');
    if (!isValidAdminToken(config.adminToken, req.headers.authorization)) {
      throw new AuthError(401, 'invalid_admin_token', 'invalid admin token');
    }
  };

  // ---------------------------------------------------------------- deployments
  app.get<{ Querystring: { service?: string; environment?: string; limit: number } }>(
    '/api/v1/deployments',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { service: NAME, environment: NAME, limit: LIMIT },
          additionalProperties: false,
        },
      },
    },
    async (req) => ({ deployments: repo.listDeployments(req.query) }),
  );

  app.get('/api/v1/state', async () => ({ state: repo.currentState() }));

  app.post<{
    Body: { service: string; environment: string; version: string; status: DeploymentStatus; url?: string };
  }>(
    '/api/v1/deployments',
    {
      preHandler: requireCi,
      schema: {
        body: {
          type: 'object',
          required: ['service', 'environment', 'version', 'status'],
          properties: {
            service: NAME,
            environment: NAME,
            version: VERSION,
            status: { type: 'string', enum: ['in_progress', 'success', 'failure', 'rolled_back'] },
            url: { type: 'string', format: 'uri', pattern: '^https?://', maxLength: 2048 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const identity = req.identity!;
      assertEnvironmentBinding(identity, req.body.environment);
      // Provenance (repo, sha, actor, run) comes from the signed token, never the body.
      const deployment = repo.insertDeployment({ ...req.body, url: req.body.url ?? null }, identity);
      metrics.deployments.inc({ environment: deployment.environment, status: deployment.status });
      req.log.info({ deployment }, 'deployment recorded');
      return reply.code(201).send({ deployment });
    },
  );

  // ----------------------------------------------------------------------- gate
  app.post<{ Body: { service: string; environment: string; version: string } }>(
    '/api/v1/gate/check',
    {
      preHandler: requireCi,
      schema: {
        body: {
          type: 'object',
          required: ['service', 'environment', 'version'],
          properties: { service: NAME, environment: NAME, version: VERSION },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const identity = req.identity!;
      const { service, environment, version } = req.body;
      assertEnvironmentBinding(identity, environment);

      const result = evaluateGate(
        { service, environment, version, ref: identity.ref },
        {
          activeFreezes: repo.activeFreezes(environment),
          protectedEnvironments: config.policy.protectedEnvironments,
          protectedRefs: config.policy.protectedRefs,
          promotionSource: config.policy.promotionSource,
          promotedFromSource: repo.hasSuccessfulDeployment(service, config.policy.promotionSource, version),
        },
      );

      const decision = repo.insertGateDecision({ service, environment, version, ...result }, identity);
      metrics.gateDecisions.inc({ environment, result: result.allowed ? 'allowed' : 'denied' });
      req.log.info({ decisionId: decision.id, allowed: result.allowed, violations: result.violations }, 'gate decision');
      return { decision };
    },
  );

  app.get<{ Querystring: { limit: number } }>(
    '/api/v1/gate/decisions',
    { schema: { querystring: { type: 'object', properties: { limit: LIMIT }, additionalProperties: false } } },
    async (req) => ({ decisions: repo.listGateDecisions(req.query.limit) }),
  );

  // -------------------------------------------------------------------- freezes
  app.get('/api/v1/freezes', async () => ({ freezes: repo.listFreezes() }));

  app.post<{ Body: { environment: string; reason: string; startsAt?: string; endsAt: string } }>(
    '/api/v1/freezes',
    {
      preHandler: requireAdmin,
      schema: {
        body: {
          type: 'object',
          required: ['environment', 'reason', 'endsAt'],
          properties: {
            environment: { anyOf: [NAME, { const: '*' }] },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            startsAt: { type: 'string', format: 'date-time' },
            endsAt: { type: 'string', format: 'date-time' },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const startsAt = req.body.startsAt ? new Date(req.body.startsAt) : now();
      const endsAt = new Date(req.body.endsAt);
      if (endsAt <= startsAt) {
        return reply.code(400).send({ error: 'validation_error', message: 'endsAt must be after startsAt' });
      }
      const freeze = repo.insertFreeze({
        environment: req.body.environment,
        reason: req.body.reason,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      });
      req.log.info({ freeze }, 'change freeze created');
      return reply.code(201).send({ freeze });
    },
  );

  app.delete<{ Params: { id: number } }>(
    '/api/v1/freezes/:id',
    {
      preHandler: requireAdmin,
      schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] } },
    },
    async (req, reply) => {
      if (!repo.deleteFreeze(req.params.id)) {
        return reply.code(404).send({ error: 'not_found', message: `freeze ${req.params.id} not found` });
      }
      req.log.info({ freezeId: req.params.id }, 'change freeze lifted');
      return reply.code(204).send();
    },
  );
}
