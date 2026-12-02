/**
 * End-to-end local demo: no cloud account, no Docker, no secrets needed.
 *
 *   npm run demo            # run the scenario, keep the dashboard up on :8080
 *   npm run demo -- --once  # run the scenario and exit (used as a CI smoke test)
 *
 * It starts a mock GitHub OIDC issuer (real RS256 keys, real JWKS over HTTP),
 * boots Aegis pointed at it, then plays the requests a CD pipeline would make,
 * including several that are *supposed* to be rejected.
 */
import { rmSync } from 'node:fs';
import { buildApp } from '../src/app.ts';
import { createGitHubVerifier } from '../src/auth/oidc.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { MockIssuer, type GitHubClaims } from './lib/mock-issuer.ts';

const once = process.argv.includes('--once');
const REPO = 'octo-org/aegis-cicd';
const ADMIN_TOKEN = 'demo-admin-token-not-for-production-use-0001';
const DB_PATH = './data/demo.db';

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

const issuer = await MockIssuer.create();
await issuer.listen();

for (const suffix of ['', '-wal', '-shm']) rmSync(DB_PATH + suffix, { force: true });
const config = loadConfig({
  ...process.env,
  PORT: process.env.PORT ?? '8080',
  HOST: '127.0.0.1',
  DATABASE_PATH: DB_PATH,
  OIDC_ISSUER: issuer.issuer,
  TRUSTED_REPOSITORIES: REPO,
  ADMIN_TOKEN,
  APP_VERSION: 'demo',
  GIT_SHA: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  LOG_LEVEL: 'error',
});
const db = openDatabase(config.databasePath);
const app = await buildApp({ config, db, verifier: createGitHubVerifier(config.oidc) });
const base = await app.listen({ port: config.port, host: config.host });

let failures = 0;
async function step(
  title: string,
  expect: 'allow' | 'deny' | number,
  req: { method?: string; path: string; claims?: Partial<GitHubClaims>; admin?: boolean; body?: unknown },
): Promise<unknown> {
  const headers: Record<string, string> = req.body ? { 'content-type': 'application/json' } : {};
  if (req.admin) headers.authorization = `Bearer ${ADMIN_TOKEN}`;
  else if (req.claims) headers.authorization = `Bearer ${await issuer.mint(req.claims)}`;

  const res = await fetch(base + req.path, {
    method: req.method ?? 'POST',
    headers,
    body: req.body ? JSON.stringify(req.body) : undefined,
  });
  const json = res.status === 204 ? {} : ((await res.json()) as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any

  let ok: boolean;
  let detail: string;
  if (typeof expect === 'number') {
    ok = res.status === expect;
    detail = `HTTP ${res.status}${json.error ? ` ${json.error}: ${json.message}` : ''}`;
  } else {
    const decision = json.decision as { allowed: boolean; violations: { rule: string; message: string }[] };
    ok = decision.allowed === (expect === 'allow');
    detail = decision.allowed
      ? 'ALLOWED'
      : `DENIED ${decision.violations.map((v) => `[${v.rule}] ${v.message}`).join('; ')}`;
  }
  if (!ok) failures++;
  console.log(`${ok ? c.green('✔') : c.red('✖')} ${title}\n    ${c.dim(detail)}`);
  return json;
}

const staging = { environment: 'staging' };
const production = { environment: 'production' };
const svc = (environment: string, version: string) => ({ service: 'checkout', environment, version });

console.log(c.bold(`\nAegis demo — mock GitHub OIDC issuer at ${issuer.issuer}\n`));

console.log(c.cyan('1. Normal promotion flow: staging → production'));
await step('Gate: checkout@1.4.0 → staging', 'allow', { path: '/api/v1/gate/check', claims: staging, body: svc('staging', '1.4.0') });
await step('Record: checkout@1.4.0 succeeded in staging', 201, {
  path: '/api/v1/deployments',
  claims: { ...staging, actor: 'alice' },
  body: { ...svc('staging', '1.4.0'), status: 'success', url: 'https://staging.example.com' },
});
await step('Gate: checkout@1.4.0 → production', 'allow', { path: '/api/v1/gate/check', claims: production, body: svc('production', '1.4.0') });
await step('Record: checkout@1.4.0 succeeded in production', 201, {
  path: '/api/v1/deployments',
  claims: { ...production, actor: 'alice' },
  body: { ...svc('production', '1.4.0'), status: 'success' },
});

console.log(c.cyan('\n2. Policies that block unsafe deployments'));
await step('Gate: skip staging and ship checkout@1.5.0 straight to production', 'deny', {
  path: '/api/v1/gate/check',
  claims: production,
  body: svc('production', '1.5.0'),
});
await step('Gate: deploy production from a feature branch', 'deny', {
  path: '/api/v1/gate/check',
  claims: { ...production, ref: 'refs/heads/feature/risky' },
  body: svc('production', '1.4.0'),
});
await step('Record: a failed staging rollout of checkout@1.5.0', 201, {
  path: '/api/v1/deployments',
  claims: { ...staging, actor: 'bob' },
  body: { ...svc('staging', '1.5.0'), status: 'failure' },
});
await step('Gate: a version that failed in staging is still not promotable', 'deny', {
  path: '/api/v1/gate/check',
  claims: production,
  body: svc('production', '1.5.0'),
});

console.log(c.cyan('\n3. Change freeze'));
const frozen = (await step('Admin: freeze production for 2 hours', 201, {
  path: '/api/v1/freezes',
  admin: true,
  body: { environment: 'production', reason: 'End-of-quarter close', endsAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
})) as { freeze: { id: number } };
await step('Gate: promote checkout@1.4.0 during the freeze', 'deny', { path: '/api/v1/gate/check', claims: production, body: svc('production', '1.4.0') });
await step('Admin: lift the freeze', 204, { method: 'DELETE', path: `/api/v1/freezes/${frozen.freeze.id}`, admin: true });
await step('Gate: promote again after the freeze is lifted', 'allow', { path: '/api/v1/gate/check', claims: production, body: svc('production', '1.4.0') });

console.log(c.cyan('\n4. Attacks that must fail'));
await step('A staging job tries to write a production record (environment binding)', 403, {
  path: '/api/v1/deployments',
  claims: staging,
  body: { ...svc('production', '9.9.9'), status: 'success' },
});
await step('A fork / other repository presents a valid GitHub token', 403, {
  path: '/api/v1/gate/check',
  claims: { ...production, repository: 'attacker/aegis-cicd' },
  body: svc('production', '1.4.0'),
});
await step('No token at all', 401, { path: '/api/v1/gate/check', body: svc('production', '1.4.0') });
await step('A CI token is not an admin token', 401, {
  path: '/api/v1/freezes',
  claims: production,
  body: { environment: '*', reason: 'nope', endsAt: new Date(Date.now() + 60_000).toISOString() },
});

console.log(
  failures === 0
    ? c.green(c.bold('\nAll demo expectations met.'))
    : c.red(c.bold(`\n${failures} demo expectation(s) failed.`)),
);

if (once || failures > 0) {
  await app.close();
  db.close();
  await issuer.close();
  process.exit(failures === 0 ? 0 : 1);
}

const sample = await issuer.mint({ environment: 'staging', actor: 'you' }, { expiresIn: '1h' });
console.log(`
${c.bold('Dashboard:')} ${base}
${c.bold('Try it yourself')} ${c.dim('(token valid for 1 hour, bound to the "staging" environment)')}:

  curl -s -X POST ${base}/api/v1/gate/check \\
    -H "authorization: Bearer ${sample}" \\
    -H "content-type: application/json" \\
    -d '{"service":"checkout","environment":"staging","version":"2.0.0"}'

Press Ctrl+C to stop.`);

process.on('SIGINT', async () => {
  await app.close();
  db.close();
  await issuer.close();
  process.exit(0);
});
