"use client";

import React from "react";
import { LogViewerPanel } from "@/components/admin/LogViewerPanel";
import type { AdminPayload, RunAdminActionFn } from "@/components/admin/admin-types";
import type { AppConfig, PublicJobSummary } from "@/types";

/**
 * @module components/admin/AdminObservabilityPanel
 *
 * OWNS:
 *   Admin Tab `03`: Structured log & OpenSearch viewer mount, server portability
 *   diagnostics, and readonly `global_config.json` live snapshot.
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/admin/page.tsx`
 *   - Siblings: `./LogViewerPanel.tsx`, `./admin-types.ts`
 *
 * INVARIANTS & TRAPS:
 *   - `onBackfillQueued` feeds `admin/page.tsx`'s job tracker so completion tickets survive switching tabs away from Observability.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Backfill job finishes silently -> `onBackfillQueued` wiring in `src/app/admin/page.tsx`
 *   - Logging config update ignored -> `onUpdateConfig` calling `update_global_logging`
 */

export interface AdminObservabilityPanelProps {
  data: AdminPayload;
  traceIdFilter: string | null;
  onClearTraceId: () => void;
  onBackfillQueued: (job: PublicJobSummary, deduplicated: boolean, date?: string) => void;
  runAdminAction: RunAdminActionFn;
}

export function AdminObservabilityPanel({
  data,
  traceIdFilter,
  onClearTraceId,
  onBackfillQueued,
  runAdminAction,
}: AdminObservabilityPanelProps) {
  const globalCfg = data.globalConfig;

  return (
    <div className="space-y-5">
      {/* === [1] Structured Logs & OpenSearch Sink Console === */}
      <LogViewerPanel
        config={{ logging: globalCfg.logging } as AppConfig}
        hasOpenSearchSecret={data.hasOpenSearchSecret}
        initialSinkStats={data.openSearchSinkStats}
        initialTraceId={traceIdFilter}
        onClearInitialTraceId={onClearTraceId}
        onBackfillQueued={onBackfillQueued}
        onUpdateConfig={async (patch) => {
          if (patch.logging) {
            await runAdminAction(
              { action: "update_global_logging", logging: patch.logging },
              "update_logging"
            );
          }
        }}
      />

      {/* === [2] Host Portability & Live Config Snapshot === */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">SYS.HOST // ALWAYS-ON SERVER PORTABILITY</span>
              <span className="dymo-punch">[{data.users.length} TENANTS]</span>
            </div>
            <div className="p-4 sm:p-5 space-y-2.5 text-xs">
              <p className="text-[var(--ink-secondary)]">
                SYSTEM DB, SECRETS &amp; MEDIA CACHE LIVE UNDER{" "}
                <code className="text-[var(--ink-primary)]">./data/system</code> &amp;{" "}
                <code className="text-[var(--ink-primary)]">./data/users</code>; PRIVATE ASSETS LIVE
                IN R2 BUCKET <code className="text-[var(--ink-primary)]">{data.mediaStore.r2Bucket}</code>.
              </p>
              <pre className="telemetry-input p-3 text-xs overflow-x-auto max-w-full">
{`# Docker Compose / Production
docker compose up -d --build

# Native Node 22+ behind Cloudflare Tunnel
npm install && npm run build
npm run start`}
              </pre>
            </div>
          </div>
        </section>

        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">LIVE ./DATA/SYSTEM/GLOBAL_CONFIG.JSON SNAPSHOT</span>
              <span className="dymo-punch">[READONLY]</span>
            </div>
            <div className="p-4 sm:p-5">
              <pre className="telemetry-input p-3 text-[0.6875rem] max-h-52 overflow-auto max-w-full">
                {JSON.stringify(globalCfg, null, 2)}
              </pre>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
