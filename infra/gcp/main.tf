locals {
  # GitHub OIDC `sub` claims. Jobs bound to an Environment get
  # repo:your-username/REPO:environment:NAME; other jobs get repo:your-username/REPO:ref:REF.
  publisher_subject = "repo:${var.github_repository}:ref:${var.publish_ref}"
  deployer_subjects = { for env in var.environments : env => "repo:${var.github_repository}:environment:${env}" }
  pool_principal    = "principal://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/subject"
}

resource "google_project_service" "apis" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "sts.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ----------------------------------------------------------------------------
# Workload Identity Federation: GitHub OIDC tokens -> short-lived GCP creds.
# No service account keys exist anywhere.
# ----------------------------------------------------------------------------
resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-actions"
  display_name              = "GitHub Actions"
  description               = "OIDC federation for ${var.github_repository}"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }

  # Hard gate: tokens from any other repository are rejected at the STS
  # exchange, before any IAM binding is even evaluated.
  attribute_condition = "assertion.repository == \"${var.github_repository}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# ----------------------------------------------------------------------------
# Service accounts: one per duty, each with the minimum role it needs.
# ----------------------------------------------------------------------------
resource "google_service_account" "publisher" {
  account_id   = "aegis-publisher"
  display_name = "Aegis image publisher (CI on ${var.publish_ref})"
}

resource "google_service_account" "deployer" {
  account_id   = "aegis-deployer"
  display_name = "Aegis Cloud Run deployer (GitHub Environments)"
}

resource "google_service_account" "runtime" {
  account_id   = "aegis-runtime"
  display_name = "Aegis Cloud Run runtime identity"
}

# Only workflow runs on the publish ref can impersonate the publisher...
resource "google_service_account_iam_member" "publisher_wif" {
  service_account_id = google_service_account.publisher.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.pool_principal}/${local.publisher_subject}"
}

# ...and only jobs running inside an approved GitHub Environment can deploy.
resource "google_service_account_iam_member" "deployer_wif" {
  for_each           = local.deployer_subjects
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.pool_principal}/${each.value}"
}

# The deployer must be able to "act as" the runtime SA to attach it to revisions.
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deployer.member
}

# ----------------------------------------------------------------------------
# Artifact Registry
# ----------------------------------------------------------------------------
resource "google_artifact_registry_repository" "images" {
  repository_id = "aegis"
  location      = var.region
  format        = "DOCKER"
  description   = "Aegis container images (mirrored from GHCR by CI)"

  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 20
    }
  }

  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      older_than = "2592000s" # 30 days
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_artifact_registry_repository_iam_member" "publisher_writes" {
  repository = google_artifact_registry_repository.images.name
  location   = var.region
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.publisher.member
}

resource "google_artifact_registry_repository_iam_member" "runtime_reads" {
  repository = google_artifact_registry_repository.images.name
  location   = var.region
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.runtime.member
}

# ----------------------------------------------------------------------------
# Admin token secrets (values are added out-of-band so they never touch state)
# ----------------------------------------------------------------------------
resource "google_secret_manager_secret" "admin_token" {
  for_each  = toset(var.environments)
  secret_id = "aegis-${each.key}-admin-token"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "runtime_reads_admin_token" {
  for_each  = google_secret_manager_secret.admin_token
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime.member
}

# ----------------------------------------------------------------------------
# Cloud Run services. Terraform owns the service shell (scaling, identity,
# IAM); the pipeline owns the image and env vars (see ignore_changes).
# ----------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "aegis" {
  for_each            = toset(var.environments)
  name                = "aegis-${each.key}"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = each.key == "production"

  template {
    service_account = google_service_account.runtime.email

    scaling {
      # 0 = scale to zero (free). Set production to 1 when self-gating is on,
      # otherwise an idle instance loses its SQLite ledger (see docs/SETUP.md).
      min_instance_count = lookup(var.min_instances, each.key, 0)
      # SQLite is a single-writer store; see docs/ARCHITECTURE.md for scaling out.
      max_instance_count = 1
    }

    containers {
      # Placeholder until the first pipeline run deploys the real image.
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }
    }
  }

  lifecycle {
    # Only ignore what the pipeline sets on each deploy, so Terraform still
    # manages scaling, resources and the runtime identity.
    ignore_changes = [
      client,
      client_version,
      labels,
      template[0].labels,
      template[0].containers[0].image,
      template[0].containers[0].env,
    ]
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service_iam_member" "deployer_develops" {
  for_each = google_cloud_run_v2_service.aegis
  name     = each.value.name
  location = each.value.location
  role     = "roles/run.developer"
  member   = google_service_account.deployer.member
}

# The dashboard and read APIs are public; mutating APIs authenticate in-app
# with GitHub OIDC / admin token (see SECURITY.md).
resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  for_each = google_cloud_run_v2_service.aegis
  name     = each.value.name
  location = each.value.location
  role     = "roles/run.invoker"
  member   = "allUsers"
}
