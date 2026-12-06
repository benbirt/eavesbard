# Eavesbard's DNS records, eavesbard.app's redirect and the audio R2 bucket in
# Cloudflare, so they're reviewed and changed here rather than in Cloudflare's
# dashboard. CI plans on pull requests and applies on pushes to main
# (.github/workflows/dns.yml).
#
# Credentials come from the environment:
#   CLOUDFLARE_API_TOKEN                       Eavesbard's Cloudflare token (DESIGN.md 8): DNS,
#                                              redirects and the state bucket
#   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY   the state bucket's S3 keys: that token's ID
#                                              and its SHA-256
# Locally (on termina, with the keys in KDE Wallet): dns/run.sh plan

# Shared Cloudflare values (config/BUILD.bazel). OpenTofu evaluates this local
# early enough for the backend below to use it.
locals {
  cloudflare = jsondecode(file("${path.module}/../config/cloudflare.json"))
}

terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # The exact version is in versions.tf, at the repository's root.
      version = ">= 5.0"
    }
  }

  # The same R2 bucket as posthog/, under its own key. See posthog/main.tf.
  backend "s3" {
    bucket                      = "eavesbard-tofu-state"
    key                         = "dns/terraform.tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://${local.cloudflare.account_id}.eu.r2.cloudflarestorage.com" }
    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}

provider "cloudflare" {}
