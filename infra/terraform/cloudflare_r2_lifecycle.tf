# Scoped strictly to daily backup prefixes so rolling daily snapshots expire cleanly,
# while `live/` & `uat/` (active tenant media & DB checkpoints), `snapshots/` (immutable
# v1.5 baseline), and `infra/tfstate/` remain permanently protected.
#
# Owned EXCLUSIVELY by `prod` (`manage_r2_lifecycle = true`); `uat` sets `manage_r2_lifecycle = false`
# because Cloudflare's R2 lifecycle API PUTs the entire bucket's ruleset atomically.
moved {
  from = cloudflare_r2_bucket_lifecycle.heimdall_daily_backups
  to   = cloudflare_r2_bucket_lifecycle.heimdall_daily_backups[0]
}

resource "cloudflare_r2_bucket_lifecycle" "heimdall_daily_backups" {
  count        = var.manage_r2_lifecycle ? 1 : 0
  provider     = cloudflare.r2
  account_id   = var.cloudflare_account_id
  bucket_name  = var.r2_bucket_name
  jurisdiction = var.r2_jurisdiction

  lifecycle {
    precondition {
      condition     = var.env_name == "prod"
      error_message = "Bucket-wide R2 lifecycle rules are owned exclusively by prod; UAT must keep manage_r2_lifecycle = false."
    }
  }

  rules = [
    {
      id      = "heimdall-expire-rolling-daily-backups"
      enabled = true
      conditions = {
        prefix = "backups/daily/"
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 86400
          type    = "Age"
        }
      }
      delete_objects_transition = {
        condition = {
          max_age = var.daily_backup_retention_days * 86400
          type    = "Age"
        }
      }
    },
    {
      id      = "heimdall-expire-uat-daily-backups"
      enabled = true
      conditions = {
        prefix = "uat/backups/daily/"
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 86400
          type    = "Age"
        }
      }
      delete_objects_transition = {
        condition = {
          max_age = var.uat_daily_backup_retention_days * 86400
          type    = "Age"
        }
      }
    }
  ]
}
