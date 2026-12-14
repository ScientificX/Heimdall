# Shared Single-Node OpenSearch Stack (Always-On PC / Mac)

Run **one** lightweight OpenSearch + OpenSearch Dashboards stack independently of Heimdall (or any other personal apps). Each app writes to its own daily index prefix (`heimdall-logs-YYYY.MM.DD`) so indexes stay isolated without wasting JVM RAM per app.

## 1. Quick Start
Copy this folder to `~/infra/observability` on your always-on PC (or run directly from here on your Mac):

```bash
docker compose up -d
```

OpenSearch API: `http://127.0.0.1:9200`  
OpenSearch Dashboards: `http://127.0.0.1:5601`

> **Remote Tailscale access:** Replace `127.0.0.1:9200` / `127.0.0.1:5601` with your Tailscale IP (e.g. `100.x.y.z:9200:9200`) or keep firewall rules restricted to Tailscale (`tailscale0`) before exposing outside `localhost`.

## 2. Connect Heimdall
1. Open **Heimdall → Settings (`⚙`) → Observability & OpenSearch**.
2. Toggle **Enable OpenSearch Shipping** ON.
3. Set URL (`http://127.0.0.1:9200` or `http://<always-on-pc>.tail....ts.net:9200`).
4. Click **Test & Init Template** — this installs `heimdall-logs-template` with `number_of_replicas: 0` (keeping single-node clusters **GREEN**) and exact keyword/date/metric mappings.
5. Click **Backfill Local → OpenSearch** to sync any prior `./data/logs/heimdall-*.jsonl` history idempotently (`_id = eventId`).
