# Eavesbard's R2 bucket for its own unmodified copies of Tabletop Audio's
# ten-minute ambiences (CC BY-NC-ND 4.0), served at audio.eavesbard.com.
# Tabletop Audio's host (sounds.tabletopaudio.com) refuses requests not in
# Cloudflare's cache unless Referer is tabletopaudio.com, so a track played
# from eavesbard.com only works while it happens to be cached. The bucket is
# empty and unused for now. A later change copies the tracks and switches the
# app. Cloudflare creates the DNS record for an R2 custom domain itself, so
# audio.eavesbard.com isn't in records.tf.

locals {
  # Not secret: it's in the state bucket's endpoint (main.tf).
  account_id = "5154cc96c06ec81c712d8fd51a642c9c"
}

resource "cloudflare_r2_bucket" "audio" {
  account_id = local.account_id
  name       = "eavesbard-audio"
}

resource "cloudflare_r2_custom_domain" "audio" {
  account_id  = local.account_id
  bucket_name = cloudflare_r2_bucket.audio.name
  domain      = "audio.eavesbard.com"
  zone_id     = local.zone_ids["eavesbard.com"]
  enabled     = true
  min_tls     = "1.2"
}

# localhost:8080 is the dev server (`bazel run //tools:serve`).
resource "cloudflare_r2_bucket_cors" "audio" {
  account_id  = local.account_id
  bucket_name = cloudflare_r2_bucket.audio.name

  rules = [
    {
      allowed = {
        methods = ["GET", "HEAD"]
        origins = ["https://eavesbard.com", "http://localhost:8080"]
        headers = ["range"]
      }
      expose_headers  = ["Content-Length", "Content-Range", "ETag"]
      max_age_seconds = 86400
    },
  ]
}
