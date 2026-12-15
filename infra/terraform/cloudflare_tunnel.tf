# 32-byte random secret so OpenTofu deterministically synthesizes cloudflared credentials.json
# without ever needing an interactive `cloudflared tunnel login` browser session.
resource "random_id" "tunnel_secret" {
  byte_length = 32
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "heimdall" {
  account_id    = var.cloudflare_account_id
  name          = var.tunnel_name
  config_src    = "local"
  tunnel_secret = random_id.tunnel_secret.b64_std

  # Safe for `tofu import` of an already-running tunnel (e.g. 6bfc3809-2890-4902-8044-d9edb9ce280b):
  # prevents OpenTofu from rotating and invalidating an imported tunnel's live credentials.json.
  lifecycle {
    ignore_changes = [tunnel_secret]
  }
}

resource "cloudflare_dns_record" "heimdall" {
  zone_id = var.cloudflare_zone_id
  name    = var.hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.heimdall.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
  comment = "Managed by OpenTofu — Heimdall Cloudflare Tunnel (${var.tunnel_name})"
}
