# Security

Aegis sits on the path to production, so it has to be harder to abuse than the pipelines it protects. This document covers the threat model, the controls in the application and the pipeline, and known limitations.

## Reporting a vulnerability

Please **don't open a public issue**. Use GitHub's [private vulnerability reporting](../../security/advisories/new) for this repository. You'll get an acknowledgement within 72 hours.

## Threat model

| # | Threat | Mitigation | Verified by |
| --- | --- | --- | --- |
| T1 | Attacker calls the API with a forged or replayed token | RS256 signature checked against GitHub's JWKS; `iss`, `aud`, `exp`, `nbf` enforced (30 s skew); tokens live ~5 min | `oidc.test.ts`: rogue key, wrong issuer/audience, expired, garbage |
| T2 | Another repository (or a fork) presents a *genuine* GitHub token | `repository` claim must be on `TRUSTED_REPOSITORIES`; an empty list **denies everything** | `oidc.test.ts`, `api.test.ts`, demo step 4 |
| T3 | A job that skipped approvals writes to production | Token's `environment` claim must equal the target environment, so only jobs that passed that GitHub Environment's protection rules can gate or record it | `api.test.ts` "environment binding", demo step 4 |
| T4 | Deploy an unreviewed branch to production | `protected-ref` rule plus GitHub Environment deployment-branch rules (defence in depth) | `policy.test.ts` |
| T5 | Ship a version that never ran in staging | `promotion` rule requires a **successful** staging record for the exact version | `api.test.ts` |
| T6 | Forge audit history (wrong actor or commit) | Provenance columns come only from verified claims; the request body can't set them | `api.test.ts` "provenance from the token" |
| T7 | CI token used to manage freezes | Separate admin bearer token, ≥ 32 chars, constant-time comparison; admin API disabled when unset | `api.test.ts` |
| T8 | Stored XSS via data written by CI | Dashboard only uses `textContent`; strict CSP (`script-src 'self'`, no inline); strict input schemas | Code review, `security headers` test |
| T9 | SQL injection | Every query uses bound parameters; inputs validated by JSON schema with tight patterns | CodeQL `security-extended` |
| T10 | Brute force / resource exhaustion | Per-IP rate limit (300/min), 16 KB body limit, `limit ≤ 200` on lists, probes exempt so the platform never kills healthy instances | `@fastify/rate-limit` |
| T11 | Token leakage via logs | `authorization` and `cookie` headers are redacted by pino; the composite action masks the OIDC token with `::add-mask::` | Config in `app.ts`, `aegis.sh` |

## Pipeline hardening

**Credentials**
- **No long-lived cloud credentials exist.** Google Cloud access uses Workload Identity Federation: GitHub OIDC tokens are exchanged for 1-hour credentials.
- The WIF provider's `attribute_condition` rejects other repositories at the STS exchange.
- **Split identities by duty.** `aegis-publisher` can only be impersonated by runs on `refs/heads/main` and can only write images. `aegis-deployer` can only be impersonated by jobs in the `staging`/`production` Environments and can only update the two Cloud Run services.
- The app's admin token lives in **Secret Manager**. Its value is added out-of-band, never in Terraform state or GitHub.

**Least privilege**
- `permissions: {}` or `contents: read` at workflow level; each job requests only what it needs (`id-token: write` only where OIDC is used, `packages: write` only for publishing).
- `actions/checkout` runs with `persist-credentials: false`, so the token is not left in `.git/config` for later steps.

**Supply chain**
- Every third-party action is **pinned to a full commit SHA** (tags are mutable), and Dependabot keeps the pins current, including inside composite actions.
- Trivy scans the image (vulnerabilities and embedded secrets) **before** it is pushed; fixable HIGH/CRITICAL findings fail the build.
- Images are deployed **by digest**, never by tag.
- **SLSA build provenance** is attached to every image and signed via Sigstore. Verify it with:
  ```bash
  gh attestation verify oci://ghcr.io/your-username/aegis-cicd@sha256:... --repo your-username/aegis-cicd
  ```
- A CycloneDX SBOM is published as a workflow artifact.
- `npm ci` uses the lockfile; `npm audit signatures` verifies registry signatures; dependency review blocks PRs that add HIGH-severity or GPL/AGPL dependencies.
- CodeQL scans both the TypeScript code and the **workflow files themselves** (`languages: actions`).

**Injection resistance**
- Untrusted values (inputs, PR titles, branch names) never appear inside `run:` scripts via `${{ }}`. They are passed through `env:` and quoted, the pattern GitHub recommends against script injection.
- `pull_request` (not `pull_request_target`) is used, so fork PRs never get secrets or write tokens.
- actionlint and shellcheck lint every workflow and composite-action script in CI.

**Change control** (configured in GitHub, see [docs/SETUP.md](docs/SETUP.md))
- Ruleset on `main`: PR required, status checks required, linear history, no force-push.
- The `production` environment requires reviewer approval and only accepts deployments from `main`.
- CODEyour-usernameS requires owner review for `.github/`, `infra/` and `src/auth/`.

## Runtime hardening

- Runs as non-root `node`. App files are root-owned and therefore read-only to the process.
- `docker-compose.yml` and the CI smoke test run with `--read-only`, `--cap-drop ALL` and `no-new-privileges`.
- `npm`, `npx`, `corepack` and `yarn` are removed from the runtime image (smaller attack surface, fewer scanner findings).
- Security headers on every response: CSP, HSTS, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, COOP. API responses are `Cache-Control: no-store`.
- 5xx responses never leak internals; the full error is logged server-side with a request ID that is also returned in `x-request-id`.

## Known limitations

- **Read endpoints and the dashboard are public.** They expose service names, versions, actors and commit SHAs. For sensitive environments, put Cloud Run behind IAP or add a read token.
- **SQLite on Cloud Run is ephemeral** and capped at one instance; the audit log does not survive instance replacement. Use Cloud SQL for a durable ledger (see [ARCHITECTURE.md](docs/ARCHITECTURE.md#4-scaling-path)).
- The ledger is append-only by API design but not cryptographically chained. A database administrator could alter rows.
- A repository admin can bypass the gate by removing the `AEGIS_URL` variable. This is intentional break-glass, and GitHub's audit log records the change.
- OIDC tokens are bearer tokens. Within their ~5-minute lifetime a leaked token could be replayed against the same environment. `jti` tracking would close this.
