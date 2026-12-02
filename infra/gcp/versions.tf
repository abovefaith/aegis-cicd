terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.0"
    }
  }

  # Recommended: keep state in a versioned GCS bucket.
  # backend "gcs" {
  #   bucket = "your-tf-state-bucket"
  #   prefix = "aegis-cicd"
  # }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
