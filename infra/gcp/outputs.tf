output "service_urls" {
  description = "Cloud Run URL per environment."
  value       = { for env, svc in google_cloud_run_v2_service.aegis : env => svc.uri }
}

output "github_repository_variables" {
  description = "Set these as GitHub repository variables (Settings -> Secrets and variables -> Actions -> Variables)."
  value = {
    GCP_PROJECT_ID                 = var.project_id
    GCP_REGION                     = var.region
    GCP_ARTIFACT_REPO              = google_artifact_registry_repository.images.repository_id
    GCP_WORKLOAD_IDENTITY_PROVIDER = google_iam_workload_identity_pool_provider.github.name
    GCP_PUBLISHER_SA               = google_service_account.publisher.email
    GCP_DEPLOYER_SA                = google_service_account.deployer.email
  }
}

output "github_environment_variables" {
  description = "Set CLOUD_RUN_SERVICE on each GitHub Environment."
  value       = { for env, svc in google_cloud_run_v2_service.aegis : env => { CLOUD_RUN_SERVICE = svc.name } }
}

output "admin_token_secrets" {
  description = "Add a value to each: openssl rand -hex 32 | gcloud secrets versions add <name> --data-file=-"
  value       = [for s in google_secret_manager_secret.admin_token : s.secret_id]
}
