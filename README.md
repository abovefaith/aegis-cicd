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

## ☁️ Set up and deploy to Google Cloud

Pushing to GitHub works out of the box: CI runs and the CD pipeline does a **dry run** of each deployment. The steps below make it deploy for real to **Cloud Run**, using keyless OIDC authentication. It takes about 20 minutes. Repository rulesets, environment protection and debugging tips are in **[docs/SETUP.md](docs/SETUP.md)**.

```mermaid
flowchart LR
  A[1. GCP project] --> B[2. Install tools] --> C[3. Sign in] --> D[4. terraform apply]
  D --> E[5. Admin tokens] --> F[6. GitHub variables] --> G[7. Run CD + approve] --> H[8. Self-gating]
```

### Prerequisites

- A Google account with **billing enabled**. New accounts get a $300 free trial.
- This repository on GitHub, with the `staging` and `production` **environments** created (Settings → Environments). Add yourself as a required reviewer on `production`.

### 1. Create a Google Cloud project

In the [Cloud Console](https://console.cloud.google.com), open the project picker, choose **New project**, and name it `aegis-cicd`. Note the **Project ID** (e.g. `aegis-cicd-471209`) and make sure the project is linked to a billing account.

### 2. Install the tools

```powershell
# Windows (PowerShell). On macOS: brew install --cask google-cloud-sdk && brew install terraform
winget install -e --id Google.CloudSDK
winget install -e --id Hashicorp.Terraform
```

Restart your terminal afterwards so both are on `PATH`.

### 3. Sign in

```bash
export PROJECT_ID=your-project-id            # PowerShell: $env:PROJECT_ID="your-project-id"

gcloud auth login                            # CLI access
gcloud auth application-default login        # credentials Terraform uses
gcloud config set project "$PROJECT_ID"
gcloud auth application-default set-quota-project "$PROJECT_ID"
```

### 4. Provision the infrastructure

```bash
cd infra/gcp
cp terraform.tfvars.example terraform.tfvars
# edit terraform.tfvars: project_id = "<your project id>", github_repository = "<owner>/aegis-cicd"

terraform init
terraform plan     # review what will be created
terraform apply
```

This creates:

| Resource | Purpose |
| --- | --- |
| Workload Identity pool + GitHub OIDC provider | Exchanges GitHub tokens for short-lived Google credentials. Only this repository is accepted. |
| `aegis-publisher` service account | Pushes images. Usable only by workflow runs on `main`. |
| `aegis-deployer` service account | Deploys to Cloud Run. Usable only by jobs in the `staging` / `production` environments. |
| `aegis-runtime` service account | Identity the app runs as (pulls images, reads its secret). |
| Artifact Registry repo `aegis` | Container images, cleaned up after 30 days (latest 20 kept). |
| Secret Manager `aegis-<env>-admin-token` | Admin API token for each environment. |
| Cloud Run `aegis-staging`, `aegis-production` | The two environments. They start with a placeholder image. |

### 5. Store the admin tokens

Each token is generated and written straight into Secret Manager, so it never appears on screen, in Terraform state or in GitHub:

```bash
for env in staging production; do
  openssl rand -hex 32 | gcloud secrets versions add "aegis-${env}-admin-token" --data-file=-
done
```

### 6. Connect GitHub to Google Cloud

Print the values to copy:

```bash
terraform output github_repository_variables
terraform output github_environment_variables
```

Under **Settings → Secrets and variables → Actions → Variables**, add the six **repository variables**. They are identifiers, not secrets, which is why no GitHub *secrets* are needed at all:

| Variable | Example |
| --- | --- |
| `GCP_PROJECT_ID` | `aegis-cicd-471209` |
| `GCP_REGION` | `us-central1` |
| `GCP_ARTIFACT_REPO` | `aegis` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/123456789/locations/global/workloadIdentityPools/github-actions/providers/github-oidc` |
| `GCP_PUBLISHER_SA` | `aegis-publisher@<project>.iam.gserviceaccount.com` |
| `GCP_DEPLOYER_SA` | `aegis-deployer@<project>.iam.gserviceaccount.com` |

Then open **Settings → Environments** and add one **environment variable** to each environment:

| Environment | `CLOUD_RUN_SERVICE` |
| --- | --- |
| `staging` | `aegis-staging` |
| `production` | `aegis-production` |

### 7. Deploy

Go to **Actions → CD → Run workflow** on `main`, or merge any pull request. The pipeline:

1. runs CI, then builds, scans and attests the image and mirrors it to Artifact Registry;
2. **deploys to staging** and smoke-tests it, checking that `/readyz` responds and `/api/v1/info` reports the deployed commit SHA;
3. **pauses for your approval**. Click **Review deployments → production → Approve and deploy**;
4. deploys to production with the same checks, and **rolls back automatically** if the smoke test fails.

Get the live URLs:

```bash
terraform output service_urls
```

### 8. Turn on self-gating (optional)

Make Aegis gate its own releases:

1. **Keep production warm.** The ledger lives in SQLite inside the instance, so a scaled-to-zero instance would forget staging results while you wait to approve. Add `min_instances = { production = 1 }` to `terraform.tfvars` and run `terraform apply` (about US$8–10/month).
2. Add the repository variable **`AEGIS_URL`** = your production URL.

From then on, every deployment must pass the gate (freezes, protected refs, staging-before-production) and every outcome is recorded on the dashboard.

### Cost

| Item | Monthly cost at demo traffic |
| --- | --- |
| Cloud Run (scale to zero) | ~$0 (within free tier) |
| Artifact Registry, Secret Manager, Workload Identity Federation | a few cents / free |
| Production kept warm (step 8, optional) | ~$8–10 |

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Permission 'iam.serviceAccounts.getAccessToken' denied` | The job's OIDC subject doesn't match a binding. Images publish only from `main`, and deploy jobs must run with `environment:`. Check `github_repository` in `terraform.tfvars` matches `owner/repo` exactly. |
| Deploy fails with `secret ... not found` / no versions | Step 5 was skipped for that environment. |
| `denied: permission_denied: write_package` (GHCR) | An old `aegis-cicd` package is linked to another repo. Delete it under your profile → Packages, or grant this repo **Write** in its settings. |
| Smoke test fails, traffic rolled back | Open the Cloud Run service → **Logs**. The ledger records the deploy as `rolled_back`. |
| Gate denies with `promotion` after a long approval wait | Production scaled to zero and lost its ledger. Do step 8.1. |

### Tear down

```bash
cd infra/gcp
terraform destroy   # production has deletion_protection: set it to false first, or delete the service in the console
```

Then delete the repository variables (or just `GCP_WORKLOAD_IDENTITY_PROVIDER`). The pipeline goes back to dry runs automatically.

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
