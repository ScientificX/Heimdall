variable "cloudflare_api_token" {
  description = "Scoped Cloudflare API token (Zone:DNS:Edit, Zone:Cache Rules:Edit, Zone:WAF:Edit, Account:Cloudflare Tunnel:Edit, Account:Workers R2 Storage:Edit). May also be supplied via CLOUDFLARE_API_TOKEN."
  type        = string
  default     = ""
  sensitive   = true
}

variable "cloudflare_r2_api_token" {
  description = "Optional separate R2-scoped Cloudflare API token when Tunnel/DNS and R2 tokens are split. Defaults to cloudflare_api_token."
  type        = string
  default     = ""
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "Cloudflare Account ID owning the R2 bucket and Zero Trust Tunnel."
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Cloudflare Zone ID for toesk.uk."
  type        = string
}

variable "env_name" {
  description = "Deployment environment name ('prod' or 'uat')."
  type        = string
  default     = "prod"

  validation {
    condition     = contains(["prod", "uat"], var.env_name)
    error_message = "env_name must be 'prod' or 'uat'."
  }
}

variable "hostname" {
  description = "Public FQDN routed through the Cloudflare Tunnel to Heimdall."
  type        = string
  default     = "heimdall.toesk.uk"
}

variable "tunnel_name" {
  description = "Logical name of the locally-managed Cloudflare Tunnel."
  type        = string
  default     = "heimdall-vps"
}

variable "r2_bucket_name" {
  description = "Existing private Cloudflare R2 bucket storing Heimdall media, live DB backups, and tfstate."
  type        = string
  default     = "heimdall"
}

variable "r2_jurisdiction" {
  description = "Cloudflare R2 bucket jurisdiction ('default', 'eu', or 'fedramp')."
  type        = string
  default     = "default"
}

variable "manage_r2_lifecycle" {
  description = "Whether this OpenTofu state owns the bucket-wide R2 lifecycle rules (MUST be true ONLY in prod; UAT sets false because R2 PUT replaces all rules on the bucket)."
  type        = bool
  default     = true
}

variable "daily_backup_retention_days" {
  description = "Retention window (in days) for rolling daily state snapshots under backups/daily/."
  type        = number
  default     = 60

  validation {
    condition     = var.daily_backup_retention_days >= 7 && var.daily_backup_retention_days <= 365
    error_message = "daily_backup_retention_days must be between 7 and 365 days."
  }
}

variable "uat_daily_backup_retention_days" {
  description = "Retention window (in days) for rolling UAT daily snapshots under uat/backups/daily/."
  type        = number
  default     = 14

  validation {
    condition     = var.uat_daily_backup_retention_days >= 1 && var.uat_daily_backup_retention_days <= 90
    error_message = "uat_daily_backup_retention_days must be between 1 and 90 days."
  }
}

variable "enable_cache_bypass_ruleset" {
  description = "Provision a zone-level Cache Bypass ruleset on /api/* (requires Zone:Cache Rules:Edit token scope)."
  type        = bool
  default     = true
}

variable "enable_auth_ratelimit" {
  description = "Provision a zone-level HTTP rate-limiting ruleset protecting /api/auth/login and /api/auth/redeem-invite."
  type        = bool
  default     = true
}

variable "auth_ratelimit_requests" {
  description = "Maximum auth requests allowed per period per IP + Cloudflare PoP before blocking."
  type        = number
  default     = 15
}

variable "auth_ratelimit_period_sec" {
  description = "Rate-limit evaluation window in seconds (10s is supported on Cloudflare Free, Pro, and Business plans)."
  type        = number
  default     = 10
}

variable "auth_ratelimit_mitigation_sec" {
  description = "Mitigation block duration in seconds (10s works across Cloudflare Free and paid plans)."
  type        = number
  default     = 10
}

variable "state_passphrase" {
  description = "Passphrase (16+ characters) used by OpenTofu PBKDF2 + AES-GCM client-side state & plan encryption."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.state_passphrase) >= 16
    error_message = "state_passphrase must be at least 16 characters long."
  }
}
