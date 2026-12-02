import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ADMIN_TOKEN, bearer, setup, type TestContext } from './helpers.ts';

let t: TestContext;
beforeEach(async () => {
  t = await setup();
});
afterEach(() => t.app.close());

const record = async (environment: string, version: string, status = 'success', claims = {}) =>
  t.app.inject({
    method: 'POST',
    url: '/api/v1/deployments',
    headers: bearer(await t.token(environment, claims)),
    payload: { service: 'aegis', environment, version, status },
  });

const gate = async (environment: string, version: string, claims = {}) =>
  t.app.inject({
    method: 'POST',
    url: '/api/v1/gate/check',
    headers: bearer(await t.token(environment, claims)),
    payload: { service: 'aegis', environment, version },
  });

describe('ops endpoints', () => {
  it('GET /healthz and /readyz report healthy', async () => {
    assert.equal((await t.app.inject('/healthz')).statusCode, 200);
    assert.deepEqual((await t.app.inject('/readyz')).json(), { status: 'ready' });
  });

  it('GET /metrics exposes Prometheus metrics', async () => {
    await t.app.inject('/healthz');
    const res = await t.app.inject('/metrics');
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /aegis_http_request_duration_seconds_bucket/);
    assert.match(res.body, /aegis_process_cpu_user_seconds_total/);
  });

  it('GET /api/v1/info exposes build metadata', async () => {
    const t2 = await setup({ GIT_SHA: 'abc123', APP_VERSION: '9.9.9' });
    const info = (await t2.app.inject('/api/v1/info')).json();
    assert.equal(info.gitSha, 'abc123');
    assert.equal(info.version, '9.9.9');
    await t2.app.close();
  });

  it('sets security headers on every response', async () => {
    const res = await t.app.inject('/');
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-security-policy']), /default-src 'self'/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.ok(res.headers['x-request-id']);
  });

  it('returns JSON 404s', async () => {
    const res = await t.app.inject('/nope');
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, 'not_found');
  });
});

describe('POST /api/v1/deployments', () => {
  it('records a deployment with provenance from the token, not the body', async () => {
    const res = await record('staging', '1.0.0', 'success', { actor: 'alice', sha: 'deadbeef', run_id: '77' });
    assert.equal(res.statusCode, 201);
    const { deployment } = res.json();
    assert.equal(deployment.actor, 'alice');
    assert.equal(deployment.sha, 'deadbeef');
    assert.equal(deployment.runId, '77');
    assert.equal(deployment.repository, 'octo-org/aegis-cicd');
    assert.equal(deployment.createdAt, '2026-06-01T12:00:00.000Z');

    const list = (await t.app.inject('/api/v1/deployments?environment=staging')).json();
    assert.equal(list.deployments.length, 1);
  });

  it('requires a bearer token', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      payload: { service: 'aegis', environment: 'staging', version: '1', status: 'success' },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'missing_token');
  });

  it('rejects a staging-scoped token writing to production (environment binding)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: bearer(await t.token('staging')),
      payload: { service: 'aegis', environment: 'production', version: '1.0.0', status: 'success' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'environment_mismatch');
  });

  it('rejects tokens from untrusted repositories (e.g. forks)', async () => {
    const res = await record('staging', '1.0.0', 'success', { repository: 'attacker/aegis-cicd' });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'untrusted_repository');
  });

  it('rejects invalid input with a 400', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: bearer(await t.token('staging')),
      payload: { service: 'Bad Name!', environment: 'staging', version: '1.0.0', status: 'success' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'validation_error');
  });

  it('counts auth failures in metrics', async () => {
    await record('staging', '1.0.0', 'success', { repository: 'attacker/x' });
    const metrics = (await t.app.inject('/metrics')).body;
    assert.match(metrics, /aegis_auth_failures_total\{reason="untrusted_repository"\} 1/);
  });
});

describe('GET /api/v1/state', () => {
  it('returns the latest successful version per service and environment', async () => {
    await record('staging', '1.0.0');
    await record('staging', '1.1.0');
    await record('staging', '1.2.0', 'failure');
    const { state } = (await t.app.inject('/api/v1/state')).json();
    assert.equal(state.length, 1);
    assert.equal(state[0].version, '1.1.0');
  });
});

describe('POST /api/v1/gate/check', () => {
  it('allows staging deploys and audits the decision', async () => {
    const res = await gate('staging', '1.0.0');
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().decision.allowed, true);

    const { decisions } = (await t.app.inject('/api/v1/gate/decisions')).json();
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].actor, 'octocat');
  });

  it('enforces promotion: production requires prior success in staging', async () => {
    const denied = (await gate('production', '2.0.0')).json().decision;
    assert.equal(denied.allowed, false);
    assert.deepEqual(denied.violations.map((v: { rule: string }) => v.rule), ['promotion']);

    await record('staging', '2.0.0', 'success');
    assert.equal((await gate('production', '2.0.0')).json().decision.allowed, true);
  });

  it('does not count failed staging deployments as promoted', async () => {
    await record('staging', '3.0.0', 'failure');
    assert.equal((await gate('production', '3.0.0')).json().decision.allowed, false);
  });

  it('blocks production deploys from feature branches', async () => {
    await record('staging', '1.0.0');
    const { decision } = (await gate('production', '1.0.0', { ref: 'refs/heads/feature/yolo' })).json();
    assert.equal(decision.allowed, false);
    assert.equal(decision.violations[0].rule, 'protected-ref');
  });

  it('requires the token environment to match the gated environment', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/gate/check',
      headers: bearer(await t.token(undefined)),
      payload: { service: 'aegis', environment: 'production', version: '1.0.0' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'environment_mismatch');
  });
});

describe('change freezes', () => {
  const admin = bearer(ADMIN_TOKEN);
  const createFreeze = (payload: Record<string, unknown>, headers: Record<string, string> = admin) =>
    t.app.inject({ method: 'POST', url: '/api/v1/freezes', headers, payload });

  it('requires the admin token', async () => {
    const payload = { environment: 'production', reason: 'release', endsAt: '2026-06-02T00:00:00Z' };
    assert.equal((await createFreeze(payload, {})).statusCode, 401);
    assert.equal((await createFreeze(payload, bearer('wrong-token'))).statusCode, 401);
    // A valid CI token is not an admin token.
    assert.equal((await createFreeze(payload, bearer(await t.token('production')))).statusCode, 401);
  });

  it('is disabled entirely when ADMIN_TOKEN is unset', async () => {
    const t2 = await setup({ ADMIN_TOKEN: '' });
    const res = await t2.app.inject({
      method: 'POST',
      url: '/api/v1/freezes',
      headers: admin,
      payload: { environment: 'production', reason: 'release', endsAt: '2026-06-02T00:00:00Z' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'admin_disabled');
    await t2.app.close();
  });

  it('blocks the gate while active and unblocks when lifted', async () => {
    await record('staging', '1.0.0');
    const created = await createFreeze({ environment: 'production', reason: 'Quarter close', endsAt: '2026-06-01T18:00:00Z' });
    assert.equal(created.statusCode, 201);
    const { freeze } = created.json();

    const blocked = (await gate('production', '1.0.0')).json().decision;
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.violations[0].rule, 'change-freeze');
    // Staging is unaffected by a production freeze.
    assert.equal((await gate('staging', '1.0.1')).json().decision.allowed, true);

    const del = await t.app.inject({ method: 'DELETE', url: `/api/v1/freezes/${freeze.id}`, headers: admin });
    assert.equal(del.statusCode, 204);
    assert.equal((await gate('production', '1.0.0')).json().decision.allowed, true);
  });

  it('a wildcard freeze applies to every environment', async () => {
    await createFreeze({ environment: '*', reason: 'Incident in progress', endsAt: '2026-06-01T13:00:00Z' });
    assert.equal((await gate('staging', '1.0.0')).json().decision.allowed, false);
  });

  it('expires automatically', async () => {
    await createFreeze({ environment: 'staging', reason: 'Short freeze', endsAt: '2026-06-01T12:30:00Z' });
    assert.equal((await gate('staging', '1.0.0')).json().decision.allowed, false);
    t.clock.now = new Date('2026-06-01T12:31:00Z');
    assert.equal((await gate('staging', '1.0.0')).json().decision.allowed, true);
    assert.equal((await t.app.inject('/api/v1/freezes')).json().freezes.length, 0);
  });

  it('upcoming freezes are listed but not yet enforced', async () => {
    await createFreeze({
      environment: 'staging',
      reason: 'Planned maintenance',
      startsAt: '2026-06-02T00:00:00Z',
      endsAt: '2026-06-02T06:00:00Z',
    });
    assert.equal((await t.app.inject('/api/v1/freezes')).json().freezes.length, 1);
    assert.equal((await gate('staging', '1.0.0')).json().decision.allowed, true);
  });

  it('rejects inverted windows', async () => {
    const res = await createFreeze({
      environment: 'staging',
      reason: 'Backwards',
      startsAt: '2026-06-02T00:00:00Z',
      endsAt: '2026-06-01T00:00:00Z',
    });
    assert.equal(res.statusCode, 400);
  });

  it('returns 404 when deleting an unknown freeze', async () => {
    const res = await t.app.inject({ method: 'DELETE', url: '/api/v1/freezes/999', headers: admin });
    assert.equal(res.statusCode, 404);
  });
});
