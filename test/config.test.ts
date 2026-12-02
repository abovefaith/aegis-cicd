import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('has secure, GitHub-flavoured defaults', () => {
    const c = loadConfig({});
    assert.equal(c.oidc.issuer, 'https://token.actions.githubusercontent.com');
    assert.equal(c.oidc.jwksUrl, 'https://token.actions.githubusercontent.com/.well-known/jwks');
    assert.equal(c.oidc.audience, 'aegis');
    assert.deepEqual(c.oidc.trustedRepositories, []); // fail closed
    assert.equal(c.adminToken, undefined); // admin API off
    assert.deepEqual(c.policy.protectedEnvironments, ['production']);
  });

  it('parses lists and normalises repository case', () => {
    const c = loadConfig({ TRUSTED_REPOSITORIES: ' Octo/Aegis , octo/other ', PROTECTED_ENVIRONMENTS: 'prod,dr' });
    assert.deepEqual(c.oidc.trustedRepositories, ['octo/aegis', 'octo/other']);
    assert.deepEqual(c.policy.protectedEnvironments, ['prod', 'dr']);
  });

  it('rejects weak admin tokens', () => {
    assert.throws(() => loadConfig({ ADMIN_TOKEN: 'short' }), ConfigError);
  });

  it('rejects malformed repositories', () => {
    assert.throws(() => loadConfig({ TRUSTED_REPOSITORIES: 'not-a-repo' }), ConfigError);
  });

  it('rejects invalid ports and limits', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), ConfigError);
    assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
    assert.throws(() => loadConfig({ RATE_LIMIT_PER_MINUTE: '-1' }), ConfigError);
  });
});
