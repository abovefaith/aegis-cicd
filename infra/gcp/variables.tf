variable "project_id" {
  description = "Google Cloud project ID."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run and Artifact Registry."
  type        = string
  default     = "us-central1"
}

variable "github_repository" {
  description = "GitHub repository allowed to federate, as owner/repo."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must look like owner/repo."
  }
}

variable "environments" {
  description = "GitHub Environments that deploy to Cloud Run. Each gets its own service."
  type        = list(string)
  default     = ["staging", "production"]
}

variable "min_instances" {
  description = "Minimum Cloud Run instances per environment (missing = 0, scale to zero)."
  type        = map(number)
  default     = {}
}

variable "publish_ref" {
  description = "Git ref whose workflow runs may push images."
  type        = string
  default     = "refs/heads/main"
}
