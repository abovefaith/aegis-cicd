import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateGate, refMatches, type PolicyContext } from '../src/policy.ts';

const base: PolicyContext = {
  activeFreezes: [],
  protectedEnvironments: ['production'],
  protectedRefs: ['refs/heads/main', 'refs/tags/v*'],
  promotionSource: 'staging',
  promotedFromSource: true,
};
const req = { service: 'api', environment: 'production', version: '1.2.3', ref: 'refs/heads/main' };

describe('refMatches', () => {
  it('matches exact refs and prefix wildcards', () => {
    assert.equal(refMatches('refs/heads/main', 'refs/heads/main'), true);
    assert.equal(refMatches('refs/heads/main-hotfix', 'refs/heads/main'), false);
    assert.equal(refMatches('refs/tags/v1.0.0', 'refs/tags/v*'), true);
    assert.equal(refMatches('refs/heads/v1', 'refs/tags/v*'), false);
  });
});

describe('evaluateGate', () => {
  it('allows a promoted version from main into production', () => {
    assert.deepEqual(evaluateGate(req, base), { allowed: true, violations: [] });
  });

  it('allows anything into an unprotected environment', () => {
    const result = evaluateGate(
      { ...req, environment: 'staging', ref: 'refs/heads/feature' },
      { ...base, promotedFromSource: false },
    );
    assert.equal(result.allowed, true);
  });

  it('blocks production deploys from non-protected refs', () => {
    const result = evaluateGate({ ...req, ref: 'refs/heads/feature/x' }, base);
    assert.equal(result.allowed, false);
    assert.deepEqual(result.violations.map((v) => v.rule), ['protected-ref']);
  });

  it('allows release tags into production', () => {
    assert.equal(evaluateGate({ ...req, ref: 'refs/tags/v2.0.0' }, base).allowed, true);
  });

  it('blocks versions that never succeeded in the promotion source', () => {
    const result = evaluateGate(req, { ...base, promotedFromSource: false });
    assert.deepEqual(result.violations.map((v) => v.rule), ['promotion']);
    assert.match(result.violations[0]!.message, /api@1\.2\.3 has no successful deployment in staging/);
  });

  it('blocks during a change freeze and reports every violation at once', () => {
    const result = evaluateGate(
      { ...req, ref: 'refs/pull/7/merge' },
      {
        ...base,
        promotedFromSource: false,
        activeFreezes: [
          { id: 1, environment: '*', reason: 'Black Friday', startsAt: 'a', endsAt: 'b', createdAt: 'a' },
        ],
      },
    );
    assert.equal(result.allowed, false);
    assert.deepEqual(result.violations.map((v) => v.rule), ['change-freeze', 'protected-ref', 'promotion']);
  });
});
