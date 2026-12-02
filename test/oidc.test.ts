import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isValidAdminToken } from '../src/auth/admin.ts';
import { AuthError, createGitHubVerifier, OidcVerifier } from '../src/auth/oidc.ts';
import { MockIssuer } from '../scripts/lib/mock-issuer.ts';

const rejects = (promise: Promise<unknown>, status: number, code: string) =>
  assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof AuthError, `expected AuthError, got ${String(err)}`);
    assert.equal(err.statusCode, status);
    assert.equal(err.code, code);
    return true;
  });

describe('OidcVerifier', () => {
  let issuer: MockIssuer;
  let verifier: OidcVerifier;

  before(async () => {
    issuer = await MockIssuer.create();
    verifier = new OidcVerifier({
      issuer: issuer.issuer,
      audience: 'aegis',
      trustedRepositories: ['octo-org/aegis-cicd'],
      keys: issuer.keys(),
    });
  });

  it('accepts a valid token and maps claims to an identity', async () => {
    const identity = await verifier.verify(await issuer.mint({ environment: 'staging', run_id: '42' }));
    assert.equal(identity.repository, 'octo-org/aegis-cicd');
    assert.equal(identity.environment, 'staging');
    assert.equal(identity.subject, 'repo:octo-org/aegis-cicd:environment:staging');
    assert.equal(identity.runId, '42');
  });

  it('treats repository names case-insensitively', async () => {
    const identity = await verifier.verify(await issuer.mint({ repository: 'Octo-Org/Aegis-CICD' }));
    assert.equal(identity.repository, 'octo-org/aegis-cicd');
  });

  it('rejects tokens for another audience', async () => {
    await rejects(verifier.verify(await issuer.mint({}, { audience: 'sts.amazonaws.com' })), 401, 'invalid_token');
  });

  it('rejects tokens from another issuer', async () => {
    await rejects(verifier.verify(await issuer.mint({}, { issuer: 'https://evil.example' })), 401, 'invalid_token');
  });

  it('rejects forged tokens signed with an unknown key', async () => {
    await rejects(verifier.verify(await issuer.mint({}, { rogueKey: true })), 401, 'invalid_token');
  });

  it('rejects expired tokens (beyond clock tolerance)', async () => {
    await rejects(verifier.verify(await issuer.mint({}, { expiresIn: '-2m' })), 401, 'invalid_token');
  });

  it('rejects garbage', async () => {
    await rejects(verifier.verify('not.a.jwt'), 401, 'invalid_token');
  });

  it('rejects untrusted repositories with 403', async () => {
    await rejects(verifier.verify(await issuer.mint({ repository: 'attacker/fork' })), 403, 'untrusted_repository');
  });

  it('fails closed when no repositories are trusted', async () => {
    const closed = new OidcVerifier({ issuer: issuer.issuer, audience: 'aegis', trustedRepositories: [], keys: issuer.keys() });
    await rejects(closed.verify(await issuer.mint()), 403, 'untrusted_repository');
  });

  it('rejects tokens missing provenance claims', async () => {
    await rejects(verifier.verify(await issuer.mint({ sha: undefined })), 401, 'invalid_token');
  });
});

describe('createGitHubVerifier (remote JWKS over HTTP)', () => {
  let issuer: MockIssuer;
  before(async () => {
    issuer = await MockIssuer.create();
    await issuer.listen();
  });
  after(() => issuer.close());

  it('fetches the JWKS from the issuer and verifies tokens', async () => {
    const verifier = createGitHubVerifier({
      issuer: issuer.issuer,
      jwksUrl: `${issuer.issuer}/.well-known/jwks`,
      audience: 'aegis',
      trustedRepositories: ['octo-org/aegis-cicd'],
    });
    const identity = await verifier.verify(await issuer.mint());
    assert.equal(identity.actor, 'octocat');
  });
});

describe('isValidAdminToken', () => {
  const secret = 'x'.repeat(40);
  it('accepts the exact token only', () => {
    assert.equal(isValidAdminToken(secret, `Bearer ${secret}`), true);
    assert.equal(isValidAdminToken(secret, `Bearer ${secret}x`), false);
    assert.equal(isValidAdminToken(secret, secret), false);
    assert.equal(isValidAdminToken(secret, undefined), false);
    assert.equal(isValidAdminToken(undefined, `Bearer ${secret}`), false);
  });
});
