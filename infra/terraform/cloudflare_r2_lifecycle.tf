# Scoped strictly to `backups/daily/` so rolling daily state backups expire after 60 days,
# while `live/` (active tenant media & DB checkpoints), `snapshots/` (immutable v1.5 baseline),
# and `infra/tfstate/` remain permanently protected.
resource "cloudflare_r2_bucket_lifecycle" "heimdall_daily_backups" {
  provider     = cloudflare.r2
  account_id   = var.cloudflare_account_id
  bucket_name  = var.r2_bucket_name
  jurisdiction = var.r2_jurisdiction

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
    }
  ]
}
