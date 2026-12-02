<div align="center">

# 🛡️ Aegis CI/CD

**A deployment gate and audit ledger for GitHub Actions, shipped by the production-grade pipeline it protects.**

[![CI](https://github.com/your-username/aegis-cicd/actions/workflows/cd.yml/badge.svg)](https://github.com/your-username/aegis-cicd/actions/workflows/cd.yml)
[![Security](https://github.com/your-username/aegis-cicd/actions/workflows/security.yml/badge.svg)](https://github.com/your-username/aegis-cicd/actions/workflows/security.yml)
![Node](https://img.shields.io/badge/node-22%20%7C%2024-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Auth](https://img.shields.io/badge/auth-GitHub%20OIDC%20(keyless)-black?logo=github)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

---

Most teams' CD pipelines answer *"did the build pass?"* but not *"**should** this ship right now?"*.
Aegis is a small backend service that pipelines call before and after every deployment. It:

- **Authenticates pipelines with GitHub's OIDC tokens.** No API keys or shared secrets: each job proves *which repo, branch, commit, workflow run and GitHub Environment* it is.
- **Enforces deployment policy.** It applies change freezes, protected refs (only `main` or `v*` tags reach production) and **promotion rules**: a version can't reach production unless it already succeeded in staging.
- **Records an append-only ledger** of every gate decision and deployment. Provenance comes from the signed token, not the request body, so it can't be forged.
- Serves a live **dashboard** and **Prometheus metrics**.

The repo is also a **reference CI/CD implementation**. Aegis is built, scanned, attested and deployed to Google Cloud Run with GitHub Actions, and it **gates its own production deployment**.

## ⚡ 60-second demo (no cloud, Docker or secrets)

```bash
git clone https://github.com/your-username/aegis-cicd && cd aegis-cicd
npm ci
npm run demo          # then open http://localhost:8080
```

The demo starts a **mock GitHub OIDC issuer** with real RS256 keys and a JWKS endpoint served over HTTP, then boots Aegis against it. It then plays the requests a CD pipeline makes, including attacks that are *supposed* to fail:

```text
1. Normal promotion flow: staging → production
✔ Gate: checkout@1.4.0 → staging                                     ALLOWED
✔ Record: checkout@1.4.0 succeeded in staging                        HTTP 201
✔ Gate: checkout@1.4.0 → production                                  ALLOWED
✔ Record: checkout@1.4.0 succeeded in production                     HTTP 201

2. Policies that block unsafe deployments
✔ Gate: skip staging and ship checkout@1.5.0 straight to production
    DENIED [promotion] checkout@1.5.0 has no successful deployment in staging; promote it there first
✔ Gate: deploy production from a feature branch
    DENIED [protected-ref] production only accepts deployments from refs/heads/main, refs/tags/v* (got refs/heads/feature/risky)
✔ Gate: a version that failed in staging is still not promotable      DENIED [promotion]

3. Change freeze
✔ Admin: freeze production for 2 hours                               HTTP 201
✔ Gate: promote checkout@1.4.0 during the freeze
    DENIED [change-freeze] "production" is frozen until …: End-of-quarter close
✔ Admin: lift the freeze                                             HTTP 204
✔ Gate: promote again after the freeze is lifted                     ALLOWED

4. Attacks that must fail
✔ A staging job tries to write a production record     HTTP 403 environment_mismatch
✔ A fork / other repository presents a valid GitHub token   HTTP 403 untrusted_repository
✔ No token at all                                       HTTP 401 missing_token
✔ A CI token is not an admin token                      HTTP 401 invalid_admin_token

All demo expectations met.
```

The demo leaves the server running and prints a ready-to-paste `curl` with a freshly minted token so you can try the API yourself. `npm run demo -- --once` runs the same scenario as an end-to-end test in CI.

## 🏗️ Architecture

```mermaid
flowchart LR
  dev([Developer]) -->|PR| ci
  subgraph GH[GitHub Actions]
    ci[CI<br/>lint · test matrix · build<br/>container scan · actionlint · terraform]
    sec[Security<br/>CodeQL · dependency review<br/>npm audit signatures]
    cd[CD on main] --> ctr[Container<br/>build → smoke → Trivy → push<br/>SLSA attestation · SBOM]
    ctr --> stg[Deploy: staging]
    stg --> appr{{Required reviewers}}
    appr --> prd[Deploy: production]
  end
  stg & prd -- "OIDC token<br/>(environment-scoped)" --> aegis[(Aegis API<br/>gate + ledger)]
  stg & prd -- "OIDC → Workload Identity<br/>Federation (no keys)" --> gcp[Cloud Run<br/>staging / production]
  ctr -- "OIDC → WIF" --> ar[(Artifact Registry)]
  ctr --> ghcr[(GHCR)]
```

Each deployment job runs **gate → deploy → smoke test (verifies the live commit SHA) → automatic rollback on failure → record outcome**.

**Deep dive:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers components, sequence diagrams, data model, failure modes and scaling path.

## 🎓 What this demonstrates

| Capability | Where |
| --- | --- |
| First workflows, triggers, matrices, concurrency | [`ci.yml`](.github/workflows/ci.yml): Node 22/24 matrix, PR cancel-in-progress |
| **Caching** | npm cache via `setup-node`; Docker layer cache (`type=gha`) shared by CI and CD |
| **Composite actions** | [`setup-node-project`](.github/actions/setup-node-project), [`build-and-scan`](.github/actions/build-and-scan), [`aegis`](.github/actions/aegis) (reusable by other repos) |
| **Reusable workflows** | [`_container.yml`](.github/workflows/_container.yml), [`_deploy.yml`](.github/workflows/_deploy.yml) (one job definition for every environment), `ci.yml` via `workflow_call` |
| **Protected environments** | `staging` → `production` with required reviewers and branch rules; job-scoped `concurrency` per environment |
| **OIDC cloud auth** | Google Workload Identity Federation with **separate identities** for publishing (`ref:main`) and deploying (`environment:*`). See [`infra/gcp`](infra/gcp/main.tf) |
| OIDC for your *own* APIs | Aegis verifies GitHub OIDC JWTs itself ([`src/auth/oidc.ts`](src/auth/oidc.ts)) |
| **Hardening** | SHA-pinned actions, `permissions: {}` defaults, `persist-credentials: false`, env-var indirection against script injection, actionlint + shellcheck |
| Supply chain | Trivy scan *before* push, SLSA build provenance (`gh attestation verify`), CycloneDX SBOM, `npm audit signatures`, Dependabot for npm/actions/docker/terraform |
| **Debugging & reliability** | Step summaries, `::error::` annotations, post-deploy smoke test that checks the live SHA, automatic Cloud Run rollback, ledger records `rolled_back` |
| Infrastructure as code | Terraform for WIF, IAM, Artifact Registry, Secret Manager, Cloud Run, validated in CI |

## 🔐 Security

Security notes and threat model: **[SECURITY.md](SECURITY.md)**. Highlights:

- **Zero long-lived credentials.** GitHub → Aegis and GitHub → Google Cloud both use short-lived OIDC tokens.
- **Environment binding.** A token minted for the `staging` environment can't gate or record `production`, so production writes require passing the GitHub Environment's approval rules.
- **Fail closed.** An empty trust list rejects everyone, an unreachable gate fails the deploy, and the admin API is off unless configured.
- Hardened runtime: non-root, read-only filesystem, all capabilities dropped, package managers removed from the image, strict CSP, rate limiting, constant-time token comparison, log redaction.

## 🔌 API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/v1/gate/check` | GitHub OIDC | Evaluate policy for `{service, environment, version}`; decision is audited |
| `POST` | `/api/v1/deployments` | GitHub OIDC | Record `in_progress` / `success` / `failure` / `rolled_back` |
| `GET` | `/api/v1/deployments` | public | Ledger (`?service=&environment=&limit=`) |
| `GET` | `/api/v1/state` | public | Latest successful version per service × environment |
| `GET` | `/api/v1/gate/decisions` | public | Gate audit log |
| `GET` | `/api/v1/freezes` | public | Active and upcoming change freezes |
| `POST` / `DELETE` | `/api/v1/freezes[/:id]` | admin token | Create or lift a freeze (`environment: "*"` freezes everything) |
| `GET` | `/api/v1/info` | public | Version, commit SHA, policy (used by the smoke test) |
| `GET` | `/healthz`, `/readyz`, `/metrics` | public | Liveness, readiness, Prometheus |

### Use the gate from any repository

```yaml
jobs:
  deploy:
    environment: production          # must match the gated environment
    permissions:
      id-token: write                # lets the job request an OIDC token
      contents: read
    steps:
      - uses: your-username/aegis-cicd/.github/actions/aegis@main
        with:
          command: gate
          aegis-url: https://aegis.example.com
          service: checkout
          environment: production
          version: ${{ github.sha }}
      # ... deploy ...
```

## 🧑‍💻 Local development

Requires **Node.js ≥ 22.18** (TypeScript runs natively via type stripping, so there's no build step in dev).

```bash
npm ci
npm run check          # eslint + tsc --noEmit + 49 tests
npm run test:coverage  # with an 85% line-coverage gate (currently ~98%)
npm run dev            # watch mode on :8080
docker compose up --build   # production image, hardened runtime
```

| Variable | Default | Description |
| --- | --- | --- |
| `TRUSTED_REPOSITORIES` | *(empty: deny all)* | Comma-separated `owner/repo` allowed to call mutating endpoints |
| `OIDC_ISSUER` / `OIDC_AUDIENCE` | GitHub / `aegis` | Token issuer and expected audience |
| `PROTECTED_ENVIRONMENTS` | `production` | Environments subject to ref + promotion rules |
| `PROMOTION_SOURCE` | `staging` | Where a version must succeed first |
| `PROTECTED_REFS` | `refs/heads/main,refs/tags/v*` | Refs allowed into protected environments |
| `ADMIN_TOKEN` | *(unset: admin API off)* | ≥ 32 chars; for change-freeze management |
| `DATABASE_PATH` | `./data/aegis.db` | SQLite file (`:memory:` for ephemeral) |
| `RATE_LIMIT_PER_MINUTE` | `300` | Per-IP limit (probes exempt) |

## ☁️ Deploy it yourself

Pushing to GitHub works out of the box: CI runs and the CD pipeline does a **dry run**. To deploy for real to Google Cloud Run, follow **[docs/SETUP.md](docs/SETUP.md)**. It takes about 15 minutes: `terraform apply`, set six repository variables, and configure the two environments.

## 📁 Project layout

```text
src/                    Fastify API (TypeScript, strict)
  auth/oidc.ts          GitHub OIDC JWT verification + trust policy
  policy.ts             Pure, deterministic gate rules
  repository.ts         SQLite data access (parameterised SQL)
  routes/               ops · api · ui
public/                 Dashboard (vanilla JS, CSP-safe)
test/                   node:test suites: unit, API, attack scenarios
scripts/demo.ts         End-to-end demo with a mock OIDC issuer
.github/actions/        3 composite actions
.github/workflows/      ci · cd · security · reusable _container / _deploy
infra/gcp/              Terraform: WIF, IAM, Artifact Registry, Cloud Run
docs/                   Architecture, setup guide
```

## ⚖️ Design decisions

- **Fastify + SQLite (built into Node)** keeps the service small and lets it run with zero infrastructure. SQLite sits behind a `Repository` class, so moving to Cloud SQL/Postgres touches one file.
- **Policy is a pure function.** It is fully unit-tested, returns *every* violation rather than just the first, and is easy to extend (e.g. "no Friday deploys", "require N hours in staging").
- **Provenance from the token, never the body.** That makes the ledger trustworthy as an audit record.
- **One deploy workflow for every environment.** Differences live in GitHub Environment settings, not copy-pasted YAML.

## License

[MIT](LICENSE)
