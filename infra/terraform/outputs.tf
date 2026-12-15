output "hostname" {
  description = "Public HTTPS hostname served through Cloudflare Tunnel."
  value       = var.hostname
}

output "tunnel_id" {
  description = "UUID of the Cloudflare Tunnel (place into infra/ansible/inventory/prod/group_vars/all/vars.yml -> cloudflared_tunnel_id)."
  value       = cloudflare_zero_trust_tunnel_cloudflared.heimdall.id
}

output "tunnel_cname" {
  description = "Cloudflare Argo Tunnel CNAME target."
  value       = "${cloudflare_zero_trust_tunnel_cloudflared.heimdall.id}.cfargotunnel.com"
}

output "tunnel_credentials_json" {
  description = "Synthesized cloudflared credentials.json payload (encrypt into infra/ansible/inventory/prod/group_vars/all/vault.yml -> vault_tunnel_credentials_json)."
  sensitive   = true
  value = jsonencode({
    AccountTag   = var.cloudflare_account_id
    TunnelID     = cloudflare_zero_trust_tunnel_cloudflared.heimdall.id
    TunnelName   = cloudflare_zero_trust_tunnel_cloudflared.heimdall.name
    TunnelSecret = random_id.tunnel_secret.b64_std
  })
}
