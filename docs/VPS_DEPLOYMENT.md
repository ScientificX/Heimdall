# Heimdall Production VPS Deployment Runbook (`heimdall.toesk.uk`)

This runbook deploys multi-tenant Heimdall (`v2.2`) to a **4 GB RAM Linux VPS** exposed publicly at **`https://heimdall.toesk.uk`** via **Cloudflare Tunnel (`cloudflared`)**, backed by private **Cloudflare R2 (`r2:heimdall`)** and **`CLIProxyAPI`** (with live **`gemini_direct`** failover).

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
   - Built-in Runtime Failover (`"gemini_direct"`): flip **Shared Image Provider** to `gemini_direct` in `/admin` (or edit `global_config.json`) to talk directly to `https://generativelanguage.googleapis.com` using `geminiApiKey` — **zero container rebuild or restart required**. Invited users can also supply personal BYOK keys in **Settings** (`policies.allowUserByok: true`) while shared usage is governed by the idempotent TCC render-credit ledger in `users.db:render_credit_reservations` and `render_usage` counters (`users.daily_render_quota`).

---

## 2. Zero-`.env` Control-Plane File Tree (`/opt/heimdall/data/`)

```text
/opt/heimdall/data/
├── system/                                  # chmod 700
│   ├── global_config.json                   # Seeded from infra/templates/global_config.prod.json
│   ├── secrets.local.json                   # chmod 600 — sessionSecret, R2 keys, cliProxyApiKey, optional geminiApiKey
│   ├── users.db                             # Hydrated from r2:heimdall/live/system/users.db (WAL mode)
│   ├── jobs.db                              # Hydrated from r2:heimdall/live/system/jobs.db (WAL mode; jobs + refund_state)
│   └── cloudflared/                         # chown -R $USER:65532, chmod 750 (distroless cloudflared nonroot UID)
│       ├── config.yml                       # chmod 640 — seeded from infra/templates/cloudflared.config.example.yml
│       └── credentials.json                 # chmod 640 — Cloudflare Tunnel credentials file
├── users/
│   └── magio/                               # Hydrated from r2:heimdall/live/users/magio/{db,state}/ (<2 MB)
│       ├── wardrobe.db                      # WAL mode; bake_queue, enrichment_batches, enrichment_draft_items,
│       │                                    #   retag_queue, retag_queue_meta, committed_reservations
│       ├── config.json                      # Tenant settings and taste profile
│       ├── secrets.local.json               # Optional tenant BYOK secrets (chmod 600)
│       └── seed_catalog.json                # Tenant catalog snapshot; legacy *.json queues migrate once to *.migrated
├── cache/
│   ├── media/                               # Populated lazily on demand from private R2 bucket `heimdall`
│   ├── uploads/                             # Transient upload job spool (cleaned by the job scheduler)
│   └── jobs/                                # Transient render/triptych job spool (cleaned by the job scheduler)
├── models/
│   └── isnet-general-use.onnx               # Pre-warmed once (~170 MB) so internal-only worker never needs internet
└── logs/                                    # Structured JSONL app logs (14-day retention)
```

---

## 3. Pre-Cutover Checklist (On Your Mac)

1. **Snapshot latest multi-tenant DBs & state to R2 (`live/` + dated `backups/daily/`):**
   ```bash
   ./scripts/ops/sync-state-to-r2.sh --daily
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
4. **Upload Body Limit Alignment:** Cloudflare Free/Pro plans cap single HTTP request bodies at `100 MB`. `infra/templates/global_config.prod.json` sets `"enrichment.maxZipMb": 95` so batch wardrobe ZIP uploads validate cleanly below Cloudflare's proxy cap.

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

### 5.3 Install & Configure `CLIProxyAPI` (`systemd` Service on `:8317`)
Install `router-for-me/CLIProxyAPI` (`v8.0.79`) on the VPS host, bind `:8317` (protected externally by `ufw` in Step 5.1 while reachable by Docker via `host.docker.internal:8317`), and generate a dedicated shared bearer key (`$CLIPROXY_KEY`) reused in `secrets.local.json`:

```bash
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)  CPA_ARCH="amd64" ;;
  aarch64|arm64) CPA_ARCH="arm64" ;;
  *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac

CPA_VER="8.0.79"
TMP_CPA="$(mktemp -d)"
curl -fL "https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CPA_VER}/CLIProxyAPI_${CPA_VER}_linux_${CPA_ARCH}.tar.gz" \
  -o "${TMP_CPA}/cliproxyapi.tar.gz"
tar -xzf "${TMP_CPA}/cliproxyapi.tar.gz" -C "$TMP_CPA"
CPA_BIN="$(find "$TMP_CPA" -maxdepth 2 -type f \( -name 'cli-proxy-api' -o -name 'cliproxyapi' \) | head -n 1)"
sudo install -m 0755 "$CPA_BIN" /usr/local/bin/cliproxyapi
rm -rf "$TMP_CPA"

# Generate a shared local gateway bearer key (saved for Step 5.6 secrets.local.json)
CLIPROXY_KEY="$(openssl rand -hex 24)"
mkdir -p ~/.cli-proxy-api && chmod 700 ~/.cli-proxy-api
cat > ~/.cli-proxy-api/config.yaml <<EOF
config-version: 8
server:
  host: ""
  port: 8317
management:
  allow-remote: false
access:
  api-keys:
    - "${CLIPROXY_KEY}"
oauth:
  auth-dir: "${HOME}/.cli-proxy-api"
  providers:
    antigravity:
      antigravity-credits: true
EOF
chmod 600 ~/.cli-proxy-api/config.yaml

# Copy your authenticated OAuth token JSON from your Mac (or run `cliproxyapi -config ~/.cli-proxy-api/config.yaml -antigravity-login -no-browser`)
# From your Mac:
#   scp ~/.cli-proxy-api/antigravity-*.json <VPS_USER>@<VPS_IP>:~/.cli-proxy-api/

sudo tee /etc/systemd/system/cliproxyapi.service >/dev/null <<EOF
[Unit]
Description=CLIProxyAPI AI Gateway (:8317)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${USER}
WorkingDirectory=${HOME}/.cli-proxy-api
ExecStart=/usr/local/bin/cliproxyapi -config ${HOME}/.cli-proxy-api/config.yaml
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now cliproxyapi.service
systemctl status cliproxyapi.service --no-pager
```

### 5.4 Clone Private Repo into `/opt/heimdall`
```bash
sudo mkdir -p /opt/heimdall
sudo chown "$USER:$USER" /opt/heimdall
git clone git@github.com:ScientificX/Heimdall.git /opt/heimdall
cd /opt/heimdall
```

### 5.5 Configure `rclone` Remote `r2` (For R2 State Hydrate & Nightly Backups)
```bash
mkdir -p ~/.config/rclone
chmod 700 ~/.config/rclone
cat > ~/.config/rclone/rclone.conf <<'EOF'
[r2]
type = s3
provider = Cloudflare
access_key_id = <YOUR_R2_ACCESS_KEY_ID>
secret_access_key = <YOUR_R2_SECRET_ACCESS_KEY>
endpoint = https://<ACCOUNT_ID>.r2.cloudflarestorage.com
acl = private
no_check_bucket = true
EOF
chmod 600 ~/.config/rclone/rclone.conf

# Smoke-check R2 connectivity
rclone lsd r2:heimdall/live
```

### 5.6 Populate Zero-`.env` Config & Secrets Under `/opt/heimdall/data/system/`
*(Uses Tunnel UUID `6bfc3809-2890-4902-8044-d9edb9ce280b` and `$CLIPROXY_KEY` from Step 5.3)*
```bash
mkdir -p /opt/heimdall/data/system/cloudflared \
         /opt/heimdall/data/users \
         /opt/heimdall/data/cache/media \
         /opt/heimdall/data/models \
         /opt/heimdall/data/logs
chmod 700 /opt/heimdall/data/system

# 1. Production runtime config (workerUrl, forceSecureCookies: true, 120s ONNX idle unload, 95 MB ZIP cap)
cp /opt/heimdall/infra/templates/global_config.prod.json /opt/heimdall/data/system/global_config.json

# 2. Server secrets (generate a fresh 64-hex sessionSecret via `openssl rand -hex 32`)
cp /opt/heimdall/infra/templates/secrets.local.example.json /opt/heimdall/data/system/secrets.local.json
chmod 600 /opt/heimdall/data/system/secrets.local.json
nano /opt/heimdall/data/system/secrets.local.json

# 3. Cloudflare Tunnel config + credentials (tunnel 6bfc3809-2890-4902-8044-d9edb9ce280b; group 65532 = distroless cloudflared)
cp /opt/heimdall/infra/templates/cloudflared.config.example.yml /opt/heimdall/data/system/cloudflared/config.yml
# scp ~/.cloudflared/6bfc3809-2890-4902-8044-d9edb9ce280b.json from Mac -> /opt/heimdall/data/system/cloudflared/credentials.json
sudo chown -R "$USER:65532" /opt/heimdall/data/system/cloudflared
chmod 750 /opt/heimdall/data/system/cloudflared
chmod 640 /opt/heimdall/data/system/cloudflared/config.yml \
          /opt/heimdall/data/system/cloudflared/credentials.json
```

### 5.7 Hydrate Multi-Tenant DBs & Pre-Warm ONNX Model
```bash
cd /opt/heimdall

# Pulls users.db + magio/wardrobe.db + tenant state files (<2 MB) while preserving your VPS global_config.json!
./scripts/ops/hydrate-state-from-r2.sh --yes

# Pre-download isnet-general-use.onnx (~170 MB) once onto the host bind-mount
# (because enrichment-worker runs on an `internal: true` network with no outbound internet access!)
curl -fL "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx" \
  -o /opt/heimdall/data/models/isnet-general-use.onnx
ls -lh /opt/heimdall/data/models/isnet-general-use.onnx
```

### 5.8 Launch the Production Stack & Verify
> **Non-Root UID/GID Note:** `heimdall` defaults to non-root `1000:1000`. If your manual Linux deploy user has a different numeric UID/GID, prefix `HEIMDALL_UID="$(id -u)" HEIMDALL_GID="$(id -g)"` before `docker compose` so SQLite WAL sidecars (`-wal`/`-shm`) remain readable/writable by the host user's `sync-state-to-r2.sh` jobs (Ansible's `heimdall_app` role pins this automatically in `docker-compose.release.yml`).

```bash
cd /opt/heimdall
HEIMDALL_UID="$(id -u)" HEIMDALL_GID="$(id -g)" docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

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
ExecStart=/opt/heimdall/scripts/ops/sync-state-to-r2.sh --daily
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
./scripts/ops/sync-state-to-r2.sh
git pull --ff-only origin main
HEIMDALL_UID="$(id -u)" HEIMDALL_GID="$(id -g)" docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```
*(When deploying via Ansible/`ci-cd.yml`, `docker-compose.release.yml` automatically pins the resolved host `deploy` UID:GID.)*

### Live Failover Between `CLIProxyAPI` and `gemini_direct`
1. Ensure `"geminiApiKey"` is populated in `/opt/heimdall/data/system/secrets.local.json`.
2. Open `https://heimdall.toesk.uk/admin` -> **Shared Image & VLM Gateway** -> switch **Provider** from `cli_proxy_api` to `gemini_direct` -> **Save Global Config**.
3. Takes effect on the very next enrichment tag, lookbook render, or triptych bake with zero container restart.

---

## 8. Automated IaC & GitHub Actions Continuous Delivery (`infra/` + `.github/workflows/`)

Sections 4–7 above are fully automated by **OpenTofu `>= 1.9`**, **Ansible + Ansible Vault**, and **GitHub Actions** (`Makefile` shortcuts at the repo root):

| Layer | Path | What It Manages |
| :--- | :--- | :--- |
| **Cloudflare Edge & R2 (OpenTofu)** | `infra/terraform/` + `.github/workflows/infra-cloudflare.yml` | Client-side `AES-GCM` encrypted state + native `.tflock` locking on `r2:heimdall/infra/tfstate/prod/terraform.tfstate`; Tunnel (`cloudflare_zero_trust_tunnel_cloudflared`, `ignore_changes = [tunnel_secret]` for safe import of `6bfc3809-2890-4902-8044-d9edb9ce280b`), DNS `CNAME` (`heimdall.toesk.uk`), `/api/*` Cache Bypass ruleset, `/api/auth/*` Rate-Limit ruleset, and 60-day R2 `backups/daily/` lifecycle rule |
| **VPS OS & Firewall (Ansible)** | `infra/ansible/roles/host_base/` | `2 GB` `/swapfile`, `vm.swappiness=10`, Ed25519 key-only SSH hardening, `ufw` (`limit` SSH + `172.16.0.0/12 -> 8317`), Docker Engine + Compose v2, `sqlite3`, `rclone`, `nodejs` |
| **CLIProxyAPI Gateway (Ansible)** | `infra/ansible/roles/cliproxy/` | Downloads `router-for-me/CLIProxyAPI` `v8.0.79` to `/usr/local/bin/cliproxyapi`, renders `~/.cli-proxy-api/config.yaml` (`0600`) + optional Vault OAuth JSON, manages `cliproxyapi.service` (`MemoryMax=256M`) |
| **Zero-`.env` Secrets (Ansible Vault)** | `infra/ansible/roles/heimdall_config/` | Renders `global_config.json`, `secrets.local.json` (`0600`), `cloudflared/{config.yml,credentials.json}` (`$USER:65532`, `0750`/`0640`), and `~/.config/rclone/rclone.conf` (`0600`) with `no_log: true` and JSON syntax validation |
| **App Rollout & CI/CD (GitHub Actions -> Ansible)** | `.github/workflows/ci-cd.yml` + `infra/ansible/roles/heimdall_app/` | On every green `main` push: verifies Web + Python Worker + IaC, compiles SHA-tagged images to private `ghcr.io/scientificx/*` (zero build RAM spike on the `4 GB` VPS), runs pre-deploy R2 `VACUUM INTO` sync, swaps containers via `docker-compose.release.yml`, enforces 3-point health gates, and auto-rolls back on failure |

### 8.1 Activating Automated IaC & `main -> prod` Continuous Deployment

1. **Adopt or Provision Cloudflare Edge via OpenTofu:**
   ```bash
   cp infra/terraform/backend.hcl.example infra/terraform/backend.local.hcl
   cp infra/terraform/terraform.tfvars.example infra/terraform/prod.auto.tfvars
   # Fill in Cloudflare account_id, zone_id, R2 keys, API token, and 16+ char state_passphrase
   make tf-init

   # If tunnel 6bfc3809-2890-4902-8044-d9edb9ce280b already exists, import it so OpenTofu adopts it cleanly:
   # tofu -chdir=infra/terraform import cloudflare_zero_trust_tunnel_cloudflared.heimdall <ACCOUNT_ID>/6bfc3809-2890-4902-8044-d9edb9ce280b
   make tf-apply
   ```

2. **Initialize & Encrypt Ansible Vault (`vault.yml` is safe to commit once encrypted):**
   ```bash
   make ansible-deps
   make vault-init
   # Edit infra/ansible/inventory/prod/group_vars/all/vault.yml with secrets + tunnel credentials.json + read:packages GHCR token
   make vault-encrypt
   ```

3. **Run One-Time VPS Convergence (`bootstrap`) if Not Already Bootstrapped:**
   ```bash
   VPS_HOST=<VPS_IP> VPS_USER=<VPS_USER> make bootstrap
   ```

4. **Configure the 5 GitHub `production` Environment Secrets (`Settings -> Environments -> production`):**
   - `VPS_HOST` — VPS IPv4 address
   - `VPS_USER` — Deploy SSH user on the VPS
   - `VPS_SSH_PRIVATE_KEY` — Dedicated Ed25519 private key authorized on the VPS
   - `VPS_SSH_KNOWN_HOSTS` — Output of `ssh-keyscan -t ed25519 <VPS_IP>` (`StrictHostKeyChecking=yes`)
   - `ANSIBLE_VAULT_PASSWORD` — Passphrase used in `make vault-encrypt`

   Once encrypted `vault.yml` is committed and those 5 secrets are saved, **every commit pushed or merged to `main` that passes CI automatically builds to private GHCR and deploys to `https://heimdall.toesk.uk`**.
   For instant rollbacks: `make rollback TAG=sha-<7char>` (or add `FROM_DAILY=YYYY-MM-DD` to also roll back SQLite state from R2).

---

## 9. UAT environment

Heimdall includes a first-class **`uat`** environment (`https://uat-heimdall.toesk.uk`) symmetrical with `prod`, backed locally by a Lima (`vz`) Ubuntu 26.04 arm64 VM (`deploy@127.0.0.1:2222`), a local OCI registry (`localhost:5050` / `host.lima.internal:5050`), and `nektos/act` so the exact `.github/workflows/ci-cd.yml` pipeline can be proved locally before pushing to `main`.

### 9.1 `uat` vs. `prod` Environment Matrix

| Dimension | `prod` | `uat` |
| :--- | :--- | :--- |
| **Public URL** | `https://heimdall.toesk.uk` | `https://uat-heimdall.toesk.uk` |
| **Cloudflare Tunnel** | `heimdall-vps` | `heimdall-uat` |
| **R2 Prefix (`mediaStore.r2Prefix`)** | `r2:heimdall/live/` | `r2:heimdall/uat/` |
| **OpenTofu State Key** | `infra/tfstate/prod/terraform.tfstate` | `infra/tfstate/uat/terraform.tfstate` |
| **Host (`ansible_host:port`)** | `deploy@57.129.204.127:22` | `deploy@127.0.0.1:2222` (Lima VM `heimdall-uat`) |
| **VM Arch & RAM** | `linux/amd64` (`4 GiB` VPS) | Native `linux/arm64` (`4 GiB` Lima `vz` VM) |
| **Container Registry** | `ghcr.io/scientificx/*` | `localhost:5050/heimdall-uat/*` (`host.lima.internal:5050` in VM) |
| **Local Port Forwards** | — | App `http://127.0.0.1:3100`, OpenSearch Dashboards `http://127.0.0.1:5602` |

### 9.2 UAT Commands & First-Run Order

Ensure `infra/ansible/.vault_pass` exists locally (gitignored) and Docker Desktop is running, then run:

```bash
make uat           # Auto-starts Lima VM + :5050 registry, checks R2 live, and runs full bare-machine ci-cd.yml via act
```

Standalone & day-to-day targets:
- `make uat-up` — start/refresh the local `:5050` registry (with `REGISTRY_STORAGE_DELETE_ENABLED=true`), Lima VM, and `infra/uat/.act.secrets` standalone. Pass `SEED_LOCAL_MODELS=1` only if you intentionally want to pre-copy `./data/models/isnet-general-use.onnx` (verified by SHA-256) into the VM; default `0` keeps `make uat-clean` exercising the real ONNX download.
- `make uat-seed-r2` — manually re-clone `r2:heimdall/live/` → `r2:heimdall/uat/` (excluding `/backups/**`) to refresh UAT data.
- `make uat-fast` — fast inner-loop deploy (`scripts/tools/image-context-hash.mjs` content-addressed tags, exact-tag `:5050` reuse, parallel BuildKit builds, isolated OpenTofu `init` + `output`, and `deploy.yml` with SSH multiplexing + timing receipt). Supports `FORCE_BUILD=1`, `NO_CACHE=1`, `ONLY=web|worker`, `VERIFY=1` (`typecheck` + `test:all`), `SYNC_R2=1` (default `0`), `VERIFY_WAL=1` (default `0`), `VERIFY_TUNNEL=0` (default `1`), `PROFILE=1`, and `TF_PLUGIN_CACHE_DIR`.
- `make uat` — bare-machine `nektos/act` CI/CD run (fresh ephemeral job containers, live R2 check, OpenTofu + Ansible end-to-end; reuses local `catthehacker/ubuntu:act-24.04` with `--pull=false` unless `ACT_PULL=1`, runs up to `ACT_JOBS=3` concurrent jobs, and reuses exact content-addressed `:5050` images unless `FORCE_BUILD=1`).
- `make uat-logs` — stream container logs inside the VM (`SVC=heimdall|enrichment-worker|cloudflared`, `TAIL=100`).
- `make uat-ssh` — open an interactive multiplexed SSH shell to `deploy@127.0.0.1:2222`.
- `make uat-prune` — prune unused VM images (keeping active + `docker-compose.release.prev.yml` refs) and stale `:5050` registry manifests + run `registry garbage-collect` (pass `PRUNE_ACT=1` to also clean exited `act-*` containers and `~/.cache/act{,cache}`).
- `make uat-rollback TAG=<tag>` — run `playbooks/rollback.yml` against `inventory/uat/hosts.yml` (optional `FROM_DAILY=YYYY-MM-DD`, safely prefixed with `--prefix uat`).
- `make uat-clean` — delete and recreate a virgin Lima UAT VM (clearing local `.last-green-act` / `.last-deploy` stamps), then run `make uat` (`site.yml` convergence from scratch, including the real ONNX model download).
- `make uat-status` — print VM status, `:5050` registry status, active container tags, internal `enrichment-worker:8090/health` mesh check, VM disk usage, and HTTP checks for `:3100/login`, `:5602`, and `https://uat-heimdall.toesk.uk/login`.
- `make uat-down` — stop the Lima VM and local OCI registry container (`0 MB` VM RAM while stopped).
- **Environment-scoped Ansible targets:** `make vault-encrypt ENV=uat`, `make vault-edit ENV=uat`, `make config-sync ENV=uat`, and `make rollback ENV=uat TAG=<tag>` target `inventory/$(ENV)/` (`ENV ?= prod`; `make vault-check` always audits both `prod` and `uat`).

### 9.3 Isolation & Security Notes

- **R2 Namespace Isolation:** `uat` uses the shared R2 S3 credentials, strictly prefixed under `r2:heimdall/uat/` (`mediaStore.r2Prefix: "uat"`, `--prefix uat` in state/rollback scripts, and `--exclude "/backups/**"` in `hydrate-state-from-r2.sh`) so UAT reads, uploads, rollbacks, and `sync-state-to-r2.sh` checkpoints never touch `r2:heimdall/live/`.
- **Singleton Bucket, Zone & State Isolation:** `prod` alone owns bucket-wide R2 lifecycle rules (`manage_r2_lifecycle: true`) and Cloudflare zone rulesets (`enable_cache_bypass_ruleset`, `enable_auth_ratelimit`), enforced via `var.env_name == "prod"` OpenTofu `lifecycle` preconditions. `uat-fast` keeps OpenTofu state in gitignored `infra/uat/.terraform-uat/` (`TF_DATA_DIR`), and both CI and `uat-fast` pass `-var-file` / `backend-config` from private `0600` temp dirs without writing `env.auto.tfvars.json` into `infra/terraform/`.
- **Shared Auth / Separate Secrets:** `inventory/uat/group_vars/all/vault.yml` rotates `vault_session_secret` and `vault_cliproxy_api_key` independently from `prod` while reusing the shared CLIProxyAPI OAuth material.

### 9.4 Opt-In Pre-Push Hook

To automatically run `make uat` before pushes targeting `main` (feature branches and ref deletions are skipped):

```bash
make uat-hook-install
```

This installs `scripts/git-hooks/pre-push` to `.git/hooks/pre-push`. A clean, full `make uat` run records a commit- and tree-locked stamp at `infra/uat/.last-green-act` (`0600`); subsequent pushes of that exact `push_sha` + tree to `main` skip re-running `make uat` unless `FORCE_UAT=1 git push` is passed (amended commits, branch pushes not matching `HEAD`, or missing stamps still run `make uat`). In an emergency, bypass once with `SKIP_UAT=1 git push` or `git push --no-verify`, or remove it anytime with `rm -f .git/hooks/pre-push`.
