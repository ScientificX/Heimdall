# Heimdall Production VPS Deployment Runbook (`heimdall.toesk.uk`)

This runbook deploys multi-tenant Heimdall (`v2.0` / Phase 4) to a **4 GB RAM Linux VPS** exposed publicly at **`https://heimdall.toesk.uk`** via **Cloudflare Tunnel (`cloudflared`)**, backed by private **Cloudflare R2 (`r2:heimdall`)** and **`CLIProxyAPI`** (with live **`gemini_direct`** failover).

## 1. Core Architectural Guarantees

1. **Strict Zero-`.env` Configuration Policy:** No `.env`, `.env.prod`, or `.env.example` files exist anywhere, and zero secrets are passed through Docker `environment:` blocks (preventing leaks via `docker inspect` or `/proc/*/environ`). Every runtime setting and credential lives in structured files under `/opt/heimdall/data/system/`.
2. **Zero Open Inbound Web Ports:** `ufw` exposes **only SSH**. `heimdall` binds strictly to host loopback (`127.0.0.1:3000`), `enrichment-worker` runs on an `internal: true` Docker bridge (`heimdall_internal`) with no host port, and `cloudflared` connects outbound to Cloudflare Edge over `heimdall_edge`.
3. **4 GB RAM Budget (+ 2 GB Swapfile):**

| Component | Memory Cap / Footprint | Idle Footprint | Notes |
| :--- | :--- | :--- | :--- |
| `heimdall` (Next.js standalone + SQLite WAL) | `1024m` hard cap | `~260–380 MB` | Includes `128 MB` `R2MediaStore` RAM LRU + local disk cache (`./data/cache/media/`) |
| `enrichment-worker` (FastAPI + `isnet-general-use` ONNX) | `1792m` hard cap (`cpu_shares: 256`) | `~85 MB` | Auto-evicts ONNX weights after `onnxIdleUnloadSec: 120` (`2` OMP/ORT threads) |
| `cloudflared` (Cloudflare Tunnel daemon) | `192m` hard cap | `~35–55 MB` | Outbound QUIC/HTTP2 tunnel to Cloudflare Edge |
| Linux Kernel + Docker + Host `CLIProxyAPI` | Host remaining (`~1 GB` + `2 GB` swap) | `~450 MB` | `vm.swappiness=10` absorbs rare concurrent ONNX + VLM bursts |

4. **Shared Image / VLM Gateway (`CLIProxyAPI` + `gemini_direct` Failover):**
   - Primary (`global_config.json -> integrations.imageGen.provider = "cli_proxy_api"`): reaches host `CLIProxyAPI` via `http://host.docker.internal:8317` using `cliProxyApiKey` from `secrets.local.json`.
   - Built-in Runtime Failover (`"gemini_direct"`): flip **Shared Image Provider** to `gemini_direct` in `/admin` (or edit `global_config.json`) to talk directly to `https://generativelanguage.googleapis.com` using `geminiApiKey` — **zero container rebuild or restart required**. Invited users can also supply personal BYOK keys in **Settings** (`policies.allowUserByok: true`) while shared usage is governed by the atomic SQLite CAS quota ledger (`users.daily_render_quota`).

---

## 2. Zero-`.env` Control-Plane File Tree (`/opt/heimdall/data/`)

```text
/opt/heimdall/data/
├── system/                                  # chmod 700
│   ├── global_config.json                   # Seeded from deploy/templates/global_config.prod.json
│   ├── secrets.local.json                   # chmod 600 — sessionSecret, R2 keys, cliProxyApiKey, optional geminiApiKey
│   ├── users.db                             # Hydrated from r2:heimdall/live/system/users.db (WAL mode)
│   └── cloudflared/                         # chown -R 65532:65532, chmod 700 (distroless cloudflared nonroot UID)
│       ├── config.yml                       # chmod 644 — seeded from deploy/templates/cloudflared.config.example.yml
│       └── credentials.json                 # chmod 600 — Cloudflare Tunnel credentials file
├── users/
│   └── magio/                               # Hydrated from r2:heimdall/live/users/magio/{db,state}/ (<2 MB)
│       ├── wardrobe.db                      # WAL mode
│       └── config.json, seed_catalog.json, bake_queue.json, enrichment_jobs.json, triptych_jobs.json
├── cache/
│   └── media/                               # Populated lazily on demand from private R2 bucket `heimdall`
├── models/
│   └── isnet-general-use.onnx               # Pre-warmed once (~170 MB) so internal-only worker never needs internet
└── logs/                                    # Structured JSONL app logs (14-day retention)
```

---

## 3. Pre-Cutover Checklist (On Your Mac)

1. **Snapshot latest multi-tenant DBs & state to R2 (`live/` + dated `backups/daily/`):**
   ```bash
   ./scripts/sync-state-to-r2.sh --daily
   ```
   *(All 432+ WebP/JPEG media files are already stored in `r2:heimdall/live/users/magio/media/` via `R2MediaStore`.)*

2. **Push the repository to your private Git remote:**
   ```bash
   git remote add origin <YOUR_PRIVATE_GIT_REPO_SSH_OR_HTTPS_URL>
   git push -u origin main
   ```

---

## 4. Cloudflare Edge Configuration (`heimdall.toesk.uk`)

### 4.1 Create the Tunnel Credentials File & DNS Route
From any workstation authenticated with `cloudflared tunnel login` against `toesk.uk`:
```bash
cloudflared tunnel create heimdall-vps
# Note the emitted <TUNNEL_UUID> and generated ~/.cloudflared/<TUNNEL_UUID>.json file.

cloudflared tunnel route dns heimdall-vps heimdall.toesk.uk
```
Copy `<TUNNEL_UUID>.json` securely to the VPS at `/opt/heimdall/data/system/cloudflared/credentials.json` (Step 5.5 below).

### 4.2 Required Cloudflare Dashboard Rules (`toesk.uk` Zone)
1. **SSL/TLS Mode:** `Full (strict)`.
2. **Cache Rule — Bypass API & Private Session Media (CRITICAL):**
   - **Rule name:** `Heimdall Bypass API Cache`
   - **When incoming requests match:** `Hostname equals heimdall.toesk.uk` **AND** `URI Path starts with /api/`
   - **Then:** **Cache eligibility -> Bypass cache**
   - *Why:* Prevents Cloudflare Edge PoPs from ever caching private `/api/media/*` or `/api/state` responses across tenants while preserving instant browser-local `Cache-Control: private, max-age=604800` + `ETag` (`304`) caching on mobile/desktop.
3. **WAF Rate Limiting Rule — Protect Auth Endpoints:**
   - **Rule name:** `Heimdall Auth Rate Limit`
   - **When incoming requests match:** `Hostname equals heimdall.toesk.uk` **AND** (`URI Path starts with /api/auth/login` **OR** `URI Path starts with /api/auth/redeem-invite`)
   - **Then:** Block or Managed Challenge above `15 requests / 1 minute` per client IP (complements Heimdall's in-app rate limiter).
4. **Upload Body Limit Alignment:** Cloudflare Free/Pro plans cap single HTTP request bodies at `100 MB`. `deploy/templates/global_config.prod.json` sets `"enrichment.maxZipMb": 95` so batch wardrobe ZIP uploads validate cleanly below Cloudflare's proxy cap.

---

## 5. VPS Bootstrap (`4 GB` Ubuntu 24.04 / Debian 12)

### 5.1 Create `2 GB` Swapfile & Lock Down Firewall (`ufw`)
```bash
# 1. 2 GB swapfile with conservative swappiness
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-heimdall-swap.conf
sudo sysctl --system

# 2. Firewall: deny all public inbound traffic except SSH;
#    allow local Docker bridge containers (172.16.0.0/12) to reach host CLIProxyAPI on :8317
sudo apt-get update && sudo apt-get install -y ufw sqlite3 rclone nodejs curl git ca-certificates
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow in from 172.16.0.0/12 to any port 8317 proto tcp comment 'Docker -> host CLIProxyAPI'
sudo ufw --force enable
```

> **Linux `host.docker.internal` Note:** On Linux Docker Engine, `host.docker.internal` (`host-gateway`) resolves to the Docker bridge gateway (`172.17.0.1` / `172.18.0.1`), not `127.0.0.1`. Ensure `CLIProxyAPI` on the VPS listens on `0.0.0.0:8317` (protected from the public internet by `ufw default deny incoming` above) or explicitly binds `127.0.0.1` + the Docker bridge gateway IP.

### 5.2 Install Docker Engine & Compose v2
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
# Re-login (or run `newgrp docker`) so docker works without sudo.
```

### 5.3 Clone Private Repo into `/opt/heimdall`
```bash
sudo mkdir -p /opt/heimdall
sudo chown "$USER:$USER" /opt/heimdall
git clone <YOUR_PRIVATE_GIT_REPO_URL> /opt/heimdall
cd /opt/heimdall
```

### 5.4 Configure `rclone` Remote `r2` (For R2 State Hydrate & Nightly Backups)
```bash
mkdir -p ~/.config/rclone
chmod 700 ~/.config/rclone
cat > ~/.config/rclone/rclone.conf <<'EOF'
[r2]
type = s3
provider = Cloudflare
access_key_id = <YOUR_R2_ACCESS_KEY_ID>
secret_access_key = <YOUR_R2_SECRET_ACCESS_KEY>
endpoint = https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com
acl = private
no_check_bucket = true
EOF
chmod 600 ~/.config/rclone/rclone.conf

# Smoke-check R2 connectivity
rclone lsd r2:heimdall/live
```

### 5.5 Populate Zero-`.env` Config & Secrets Under `/opt/heimdall/data/system/`
```bash
mkdir -p /opt/heimdall/data/system/cloudflared \
         /opt/heimdall/data/users \
         /opt/heimdall/data/cache/media \
         /opt/heimdall/data/models \
         /opt/heimdall/data/logs
chmod 700 /opt/heimdall/data/system /opt/heimdall/data/system/cloudflared

# 1. Production runtime config (workerUrl, forceSecureCookies: true, 120s ONNX idle unload, 95 MB ZIP cap)
cp /opt/heimdall/deploy/templates/global_config.prod.json /opt/heimdall/data/system/global_config.json

# 2. Server secrets (generate a fresh 64-hex sessionSecret via `openssl rand -hex 32`)
cp /opt/heimdall/deploy/templates/secrets.local.example.json /opt/heimdall/data/system/secrets.local.json
chmod 600 /opt/heimdall/data/system/secrets.local.json
nano /opt/heimdall/data/system/secrets.local.json

# 3. Cloudflare Tunnel config + credentials (owned by distroless cloudflared UID 65532)
cp /opt/heimdall/deploy/templates/cloudflared.config.example.yml /opt/heimdall/data/system/cloudflared/config.yml
nano /opt/heimdall/data/system/cloudflared/config.yml   # set tunnel: "<TUNNEL_UUID>"
# Paste/scp your <TUNNEL_UUID>.json to /opt/heimdall/data/system/cloudflared/credentials.json
chmod 644 /opt/heimdall/data/system/cloudflared/config.yml
chmod 600 /opt/heimdall/data/system/cloudflared/credentials.json
sudo chown -R 65532:65532 /opt/heimdall/data/system/cloudflared
```

### 5.6 Hydrate Multi-Tenant DBs & Pre-Warm ONNX Model
```bash
cd /opt/heimdall

# Pulls users.db + magio/wardrobe.db + state JSONs (<2 MB) while preserving your VPS global_config.json!
./scripts/hydrate-state-from-r2.sh --yes

# Pre-download isnet-general-use.onnx (~170 MB) once onto the host bind-mount
# (because enrichment-worker runs on an `internal: true` network with no outbound internet access!)
curl -fL "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx" \
  -o /opt/heimdall/data/models/isnet-general-use.onnx
ls -lh /opt/heimdall/data/models/isnet-general-use.onnx
```

### 5.7 Launch the Production Stack & Verify
```bash
cd /opt/heimdall
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

# Check container health & memory limits
docker ps
docker stats --no-stream

# Local loopback smoke check
curl -sS -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/login
# Expected: 200

# Public Cloudflare Tunnel smoke check
curl -sSI https://heimdall.toesk.uk/login | head -n 10
```

Log in as **`magio`** at `https://heimdall.toesk.uk/login`, immediately rotate your admin password in **Settings**, and verify lookbooks, outfit ranking, and `/admin` health.

---

## 6. Nightly R2 State Backups & Lifecycle Policy

### 6.1 `systemd` Timer (`03:30 UTC` Daily Atomic `VACUUM INTO` Sync)
`sync-state-to-r2.sh` uses SQLite `VACUUM INTO` with a `10s` busy timeout, so it runs safely online **without stopping Heimdall**:

```bash
sudo tee /etc/systemd/system/heimdall-r2-sync.service >/dev/null <<EOF
[Unit]
Description=Heimdall Multi-Tenant SQLite & State Sync to Cloudflare R2
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=${USER}
WorkingDirectory=/opt/heimdall
ExecStart=/opt/heimdall/scripts/sync-state-to-r2.sh --daily
EOF

sudo tee /etc/systemd/system/heimdall-r2-sync.timer >/dev/null <<'EOF'
[Unit]
Description=Run Heimdall R2 State Backup Daily at 03:30 UTC

[Timer]
OnCalendar=*-*-* 03:30:00 UTC
Persistent=true
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now heimdall-r2-sync.timer
systemctl list-timers heimdall-r2-sync.timer
```

### 6.2 R2 Lifecycle Rule (Bucket `heimdall`)
In Cloudflare Dashboard -> **R2 -> `heimdall` -> Settings -> Object lifecycle rules**:
- Add rule **`Expire rolling daily backups`**: Prefix `backups/daily/` -> Delete objects after **`60 days`** (leaves `snapshots/pre-multitenant-v1.5-38e6b04/` and `live/` permanently intact).

---

## 7. Day-2 Operations

### Redeploying Code Updates
```bash
cd /opt/heimdall
./scripts/sync-state-to-r2.sh
git pull --ff-only origin main
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

### Live Failover Between `CLIProxyAPI` and `gemini_direct`
1. Ensure `"geminiApiKey"` is populated in `/opt/heimdall/data/system/secrets.local.json`.
2. Open `https://heimdall.toesk.uk/admin` -> **Shared Image & VLM Gateway** -> switch **Provider** from `cli_proxy_api` to `gemini_direct` -> **Save Global Config**.
3. Takes effect on the very next enrichment tag, lookbook render, or triptych bake with zero container restart.

---

## 8. Next Phase Blueprint: Terraform + Ansible Mapping

Because all configuration is cleanly isolated into declarative JSON/YAML files under `/opt/heimdall/data/system/`, automating this stack after your first push requires **zero application or Docker Compose changes**:

| Layer | Future IaC Module | Resources / Files Managed |
| :--- | :--- | :--- |
| **Cloudflare Edge (Terraform)** | `infra/terraform/cloudflare/` (`cloudflare` provider v5) | `cloudflare_zero_trust_tunnel_cloudflared` (`heimdall-vps`), `cloudflare_dns_record` (`heimdall.toesk.uk` CNAME), `cloudflare_ruleset` (`http_request_cache_settings` bypass on `/api/*` + `http_ratelimit` on `/api/auth/*`), `cloudflare_r2_bucket_lifecycle` (`backups/daily/` 60d expiry) |
| **VPS Host Baseline (Ansible)** | `infra/ansible/roles/base/` | `2 GB` `/swapfile`, `sysctl` (`vm.swappiness=10`), `ufw` (`OpenSSH` + `172.16.0.0/12 -> 8317`), Docker Engine + Compose v2, `sqlite3`, `rclone`, `nodejs` |
| **Secrets & Config (Ansible Vault)** | `infra/ansible/roles/heimdall/` | Templates `global_config.json`, Vault-encrypted `secrets.local.json` (`0600`), `cloudflared/config.yml` (`65532:65532`, `0644`), Vault-encrypted `cloudflared/credentials.json` (`65532:65532`, `0600`), `~/.config/rclone/rclone.conf` (`0600`) |
| **App Lifecycle (Ansible)** | `infra/ansible/roles/heimdall/` | Git checkout `/opt/heimdall`, downloads `isnet-general-use.onnx` (`creates:` guard), runs `hydrate-state-from-r2.sh --yes` only when `data/system/users.db` is absent, runs `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`, enables `heimdall-r2-sync.timer` |
