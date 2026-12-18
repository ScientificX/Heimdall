# NOTE: Cloudflare zone entrypoint rulesets (http_request_cache_settings, http_ratelimit) are
# singleton per zone+phase. UAT MUST keep enable_cache_bypass_ruleset = false and
# enable_auth_ratelimit = false; if enabled in prod, expressions here should match both
# heimdall.toesk.uk and uat-heimdall.toesk.uk in the single zone-level ruleset.
#
# 1. CRITICAL PRIVACY GUARD: Bypass Cloudflare CDN edge caching on all /api/* routes
# so session-authenticated /api/media/* and /api/state responses never cache at public PoPs,
# while keeping browser-local Cache-Control: private + ETag (304) fast.
resource "cloudflare_ruleset" "heimdall_cache_bypass" {
  count       = var.enable_cache_bypass_ruleset ? 1 : 0
  zone_id     = var.cloudflare_zone_id
  name        = "Heimdall API & Private Media Cache Bypass"
  description = "Bypass Cloudflare edge caching on ${var.hostname}/api/* while respecting browser ETag/private cache"
  kind        = "zone"
  phase       = "http_request_cache_settings"

  lifecycle {
    precondition {
      condition     = var.env_name == "prod"
      error_message = "Zone-singleton Cloudflare cache rulesets are owned exclusively by prod; UAT must keep enable_cache_bypass_ruleset = false."
    }
  }

  rules = [
    {
      ref         = "heimdall_bypass_api_cache"
      description = "Bypass edge cache for all Heimdall API & authenticated media endpoints"
      expression  = "(http.host eq \"${var.hostname}\" and starts_with(http.request.uri.path, \"/api/\"))"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = false
      }
    }
  ]
}

# 2. Edge brute-force shield on login & invite redemption endpoints before traffic hits the 4 GB VPS.
resource "cloudflare_ruleset" "heimdall_auth_ratelimit" {
  count       = var.enable_auth_ratelimit ? 1 : 0
  zone_id     = var.cloudflare_zone_id
  name        = "Heimdall Auth Endpoint Rate Limit"
  description = "Rate-limit brute-force attempts on ${var.hostname}/api/auth/*"
  kind        = "zone"
  phase       = "http_ratelimit"

  lifecycle {
    precondition {
      condition     = var.env_name == "prod"
      error_message = "Zone-singleton Cloudflare auth rate-limit rulesets are owned exclusively by prod; UAT must keep enable_auth_ratelimit = false."
    }
  }

  rules = [
    {
      ref         = "heimdall_auth_login_invite_rl"
      description = "Throttle excessive POSTs to /api/auth/login and /api/auth/redeem-invite"
      expression  = "(http.host eq \"${var.hostname}\" and http.request.method eq \"POST\" and (starts_with(http.request.uri.path, \"/api/auth/login\") or starts_with(http.request.uri.path, \"/api/auth/redeem-invite\")))"
      action      = "block"
      enabled     = true
      ratelimit = {
        characteristics     = ["cf.colo.id", "ip.src"]
        period              = var.auth_ratelimit_period_sec
        requests_per_period = var.auth_ratelimit_requests
        mitigation_timeout  = var.auth_ratelimit_mitigation_sec
      }
    }
  ]
}
