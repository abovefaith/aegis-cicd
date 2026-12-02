# Setup guide

This guide takes you from a fresh clone to a live, self-gating deployment on Google Cloud Run. Without Google Cloud, steps 1–3 still give you a green CI and a CD pipeline that does approval-gated **dry runs**.

## 1. Create the GitHub repository

```bash
# Replace your-username everywhere with your GitHub username (badges, CODEyour-usernameS, docs)
grep -rl your-username --exclude-dir={node_modules,.git} . | xargs sed -i 's/your-username/your-username/g'

git remote add origin https://github.com/your-username/aegis-cicd.git
git push -u origin main
```

## 2. Protect `main`

**Settings → Rules → Rulesets → New branch ruleset** targeting the default branch:

- ✅ Restrict deletions, ✅ Block force pushes, ✅ Require linear history
- ✅ Require a pull request before merging (1 approval if you have collaborators; code-owner review)
- ✅ Require status checks to pass:
  - `Lint & typecheck`
  - `Test (Node 22)`
  - `Test (Node 24)`
  - `Build & end-to-end demo`
  - `Container build, smoke test & scan`
  - `Lint workflows (actionlint + shellcheck)`
  - `Terraform fmt & validate`
  - `CodeQL (SAST)`

Also enable **Settings → Code security**: Dependabot alerts and security updates, secret scanning and push protection, and private vulnerability reporting.

## 3. Create the environments

**Settings → Environments**:

| Environment | Protection rules |
| --- | --- |
| `staging` | Deployment branches: `main` only |
| `production` | Deployment branches: `main` only · **Required reviewers**: you · optional wait timer (e.g. 5 min) · ✅ Prevent self-review if you have a co-maintainer |

Push a commit. CD now runs CI → container → staging (dry run), then **pauses for your approval** before production.

## 4. Provision Google Cloud (optional, ~10 min)

Requires `gcloud` and Terraform ≥ 1.9 and a project with billing enabled.

```bash
gcloud auth application-default login
cd infra/gcp
cp terraform.tfvars.example terraform.tfvars   # set project_id and github_repository
terraform init
terraform apply
```

Add an admin token to each environment's secret (the value never touches Terraform state):

```bash
for env in staging production; do
  openssl rand -hex 32 | gcloud secrets versions add "aegis-${env}-admin-token" --data-file=-
done
```

## 5. Wire GitHub to Google Cloud

From `terraform output github_repository_variables`, create these **repository variables** (Settings → Secrets and variables → Actions → *Variables*). They are not secrets: WIF identifiers are not credentials.

| Variable | Example |
| --- | --- |
| `GCP_PROJECT_ID` | `my-project` |
| `GCP_REGION` | `us-central1` |
| `GCP_ARTIFACT_REPO` | `aegis` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/123/locations/global/workloadIdentityPools/github-actions/providers/github-oidc` |
| `GCP_PUBLISHER_SA` | `aegis-publisher@my-project.iam.gserviceaccount.com` |
| `GCP_DEPLOYER_SA` | `aegis-deployer@my-project.iam.gserviceaccount.com` |

From `terraform output github_environment_variables`, add an **environment variable** `CLOUD_RUN_SERVICE` to each environment (`aegis-staging`, `aegis-production`).

Re-run the CD workflow. Both environments now deploy for real, are smoke-tested, and roll back automatically on failure.

## 6. Turn on self-gating

First keep the production instance warm. Aegis stores its ledger in SQLite inside the instance, so if production scales to zero while you wait to approve a release, it forgets that staging succeeded and the promotion rule blocks the deploy. Add this to `infra/gcp/terraform.tfvars` and re-apply (about US$8–10/month; new Google Cloud accounts get free credits):

```hcl
min_instances = { production = 1 }
```

```bash
terraform -chdir=infra/gcp apply
```

Then add one more **repository variable**:

| Variable | Value |
| --- | --- |
| `AEGIS_URL` | the production URL from `terraform output service_urls` |

From now on, every deployment (including Aegis's own) must pass the gate, and every outcome lands in the ledger. Open the production URL to watch the dashboard fill up.

Try it:

```bash
# Freeze production, push a commit, and watch the production job get denied
curl -X POST "$AEGIS_URL/api/v1/freezes" \
  -H "authorization: Bearer $(gcloud secrets versions access latest --secret aegis-production-admin-token)" \
  -H 'content-type: application/json' \
  -d '{"environment":"production","reason":"Testing the freeze","endsAt":"2030-01-01T00:00:00Z"}'
```

## Debugging workflows

- **Re-run with debug logging:** on a failed run, choose *Re-run jobs → Enable debug logging*. This sets `ACTIONS_STEP_DEBUG` / `ACTIONS_RUNNER_DEBUG` for that attempt only.
- **Permanent debug:** set repository variable `ACTIONS_STEP_DEBUG=true` (remove it afterwards).
- **Inspect an OIDC token's claims** (to debug WIF `attribute_condition` or subject bindings), in a temporary step with `id-token: write`:
  ```bash
  curl -sH "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=debug" \
    | jq -r .value | cut -d. -f2 | base64 -d 2>/dev/null | jq
  ```
- **Lint workflows locally:** `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12`
- **Gate denied?** The job summary lists every violated rule, and the dashboard's *Gate decisions* table shows the full history.
- **`Permission 'iam.serviceAccounts.getAccessToken' denied`** usually means the job's `sub` claim doesn't match the binding, e.g. a deploy job missing `environment:`, or a publish from a branch other than `main`.

## Teardown

```bash
cd infra/gcp
terraform destroy   # production has deletion_protection; set it false first if needed
```
