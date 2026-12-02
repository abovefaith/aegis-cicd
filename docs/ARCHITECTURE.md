# Architecture

Aegis has two halves that reinforce each other:

1. **The service**: a small HTTP API that decides whether a deployment may proceed and keeps a tamper-evident record of what was deployed where, by whom, from which commit.
2. **The delivery system**: GitHub Actions workflows that build, verify, publish and deploy the service, calling the service as their own deployment gate.

## 1. Service components

```mermaid
flowchart TB
  subgraph Fastify app
    hooks[Hooks<br/>rate limit · security headers · request metrics · error mapping]
    ops[ops routes<br/>/healthz /readyz /metrics /api/v1/info]
    api[api routes<br/>gate · deployments · freezes]
    ui[ui routes<br/>static dashboard]
  end
  api --> oidc[OidcVerifier<br/>jose · remote JWKS cache]
  api --> admin[Admin token check<br/>constant-time]
  api --> policy[evaluateGate<br/>pure function]
  api --> repo[Repository<br/>parameterised SQL]
  repo --> db[(SQLite · WAL<br/>node:sqlite)]
  oidc -. fetch + cache keys .-> jwks[(token.actions.githubusercontent.com<br/>/.well-known/jwks)]
```

| Module | Responsibility | Why it's shaped this way |
| --- | --- | --- |
| `config.ts` | Parse and validate env vars once | Misconfiguration crashes at boot with exit code 78 rather than at the first request |
| `auth/oidc.ts` | Verify GitHub JWTs and the repository trust list | Injected key resolver lets tests use local keys while production uses the remote JWKS |
| `policy.ts` | Gate rules | No I/O, so it's deterministic and exhaustively unit-tested; returns *all* violations |
| `repository.ts` | All SQL | Single seam for swapping SQLite for Postgres |
| `app.ts` | Composition root | Dependencies (db, verifier, clock) are injected, so tests run in-process with `app.inject` and no network |
| `server.ts` | Process lifecycle | Graceful SIGTERM drain for Cloud Run and Kubernetes |

### Gate request lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant Job as GitHub Actions job<br/>(environment: production)
  participant GH as GitHub OIDC provider
  participant A as Aegis
  participant DB as SQLite

  Job->>GH: request ID token (audience=aegis)
  GH-->>Job: JWT {repository, ref, sha, actor, run_id, environment: production}
  Job->>A: POST /api/v1/gate/check {service, environment, version}<br/>Authorization: Bearer JWT
  A->>A: verify signature (JWKS, RS256), iss, aud, exp
  A->>A: repository ∈ TRUSTED_REPOSITORIES ?
  A->>A: token.environment == body.environment ?
  A->>DB: active freezes? version succeeded in staging?
  A->>A: evaluateGate(...) → violations[]
  A->>DB: INSERT gate_decisions (with provenance from token)
  A-->>Job: {decision: {allowed, violations}}
  Note over Job: denied → ::error:: annotations + step summary, job fails
```

### Data model

```text
deployments     id · service · environment · version · status · url
                repository · ref · sha · actor · run_id · workflow · created_at
freezes         id · environment ('*' = all) · reason · starts_at · ends_at · created_at
gate_decisions  id · service · environment · version · allowed · violations(JSON)
                repository · ref · sha · actor · run_id · created_at
```

- All provenance columns come from verified token claims, so clients can't set them.
- Timestamps are ISO-8601 UTC strings produced by one injectable clock, which keeps range queries correct and tests deterministic.
- Migrations are forward-only, transactional and tracked in `PRAGMA user_version`.

### Policy rules

| Rule | Applies to | Denies when |
| --- | --- | --- |
| `change-freeze` | any environment | A freeze for that environment (or `*`) is active now |
| `protected-ref` | `PROTECTED_ENVIRONMENTS` | The token's `ref` doesn't match `PROTECTED_REFS` |
| `promotion` | `PROTECTED_ENVIRONMENTS` | `service@version` has no **successful** deployment in `PROMOTION_SOURCE` |

## 2. Delivery system

```mermaid
flowchart LR
  subgraph cd.yml [cd.yml on push to main]
    direction LR
    ci[ci.yml<br/>workflow_call] --> c[_container.yml]
    c --> s[_deploy.yml<br/>environment=staging]
    s --> p[_deploy.yml<br/>environment=production]
  end
```

| Stage | Key steps | Guarantees |
| --- | --- | --- |
| **CI** (PRs + main) | ESLint, `tsc`, tests on Node 22 & 24 with an 85% coverage gate, compiled-server boot, e2e demo, container build + smoke + Trivy, actionlint + shellcheck, Terraform validate | Nothing merges or ships unless the code, image, workflows and IaC are all valid |
| **Container** | Build (layer-cached) → run hardened container and verify `/readyz` + SHA + non-root → Trivy (fail on fixable HIGH/CRITICAL) → push to GHCR by digest → SLSA provenance attestation → SBOM → mirror to Artifact Registry via WIF | A vulnerable image is never published, and every image is traceable to a commit and workflow run |
| **Deploy** (×2) | Aegis gate → record `in_progress` → WIF auth → capture current revision → deploy by digest → smoke test (live SHA must equal `GITHUB_SHA`) → rollback on failure → record outcome | Promotion order, approvals, freezes and post-deploy verification are enforced; the ledger reflects reality, including rollbacks |

### Identity boundaries

```mermaid
flowchart LR
  subgraph tokens [GitHub OIDC subject claim]
    t1["repo:your-username/aegis-cicd:ref:refs/heads/main"]
    t2["repo:your-username/aegis-cicd:environment:staging"]
    t3["repo:your-username/aegis-cicd:environment:production"]
  end
  t1 --> pub[aegis-publisher SA<br/>artifactregistry.writer]
  t2 --> dep[aegis-deployer SA<br/>run.developer on aegis-* services]
  t3 --> dep
  dep -->|actAs| rt[aegis-runtime SA<br/>AR reader · secret accessor]
```

- The build job can push images but can't deploy.
- Deploy jobs can deploy but can't push images, and they only get credentials *after* passing the GitHub Environment's protection rules.
- Tokens from any other repository are rejected at Google's STS by the provider's `attribute_condition`.

## 3. Failure modes

| Failure | Behaviour |
| --- | --- |
| Aegis unreachable during a deploy | Gate step fails → deployment **does not proceed** (fail closed). Break-glass: a repo admin clears the `AEGIS_URL` variable, which is an auditable settings change. |
| GitHub JWKS unreachable | Cached keys continue to work (10 min). Unknown `kid` → 401 → deploy fails closed. |
| New revision unhealthy | Smoke test fails → traffic returns to the previous revision → ledger records `rolled_back`. |
| Two pushes in quick succession | `cd` concurrency queues runs; per-environment concurrency prevents overlapping deploys to one environment. |
| Instance restart (Cloud Run) | SQLite lives on the instance's filesystem, so data is lost. Acceptable for a demo; see scaling below. |

## 4. Scaling path

The demo deployment runs one Cloud Run instance (`max_instance_count = 1`) because SQLite is a single-writer, instance-local store. To run it for real:

1. Implement `Repository` against **Cloud SQL for PostgreSQL** (same SQL, `RETURNING` is supported). Connect via the Cloud SQL connector and IAM database auth (no passwords).
2. Remove the instance cap. The service is otherwise stateless; the JWKS cache is per instance by design.
3. Put the read-only dashboard behind **IAP** if deployment history is sensitive.
4. Export logs (structured JSON from pino) and metrics (`/metrics`) to Cloud Logging / Managed Prometheus, and alert on `aegis_auth_failures_total` and `aegis_gate_decisions_total{result="denied"}`.
