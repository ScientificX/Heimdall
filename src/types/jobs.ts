import type { LookbookRenderMeta } from "./lookbook";

export type JobPoolName =
  | "cv_sidecar"
  | "imgen_gateway"
  | "vlm_tagger"
  | "io_local"
  | "antigravity_rpc";

export type JobStatus =
  | "queued"
  | "running"
  | "waiting_external"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type JobRefundState = "none" | "pending" | "done";

export type JobRefundOutcome = "refunded" | "refunded_stale" | "confirmed" | "noop";

export interface JobPoolLimitConfig {
  maxGlobal: number;
  maxPerTenant: number;
}

export interface GlobalQueueConfig {
  pools: Record<JobPoolName, JobPoolLimitConfig>;
  maxActivePerTenant: number;
  maxActiveImportsPerTenant: number;
  maxGlobalDepth: number;
  maxSpoolMb: number;
  retentionDays: number;
}

export interface JobRecord<
  TPayload = Record<string, unknown>,
  TCheckpoint = Record<string, unknown>,
  TResult = Record<string, unknown>,
> {
  id: string;
  userId: string;
  userSlug: string;
  type: string;
  pool: JobPoolName;
  stage: string;
  priority: number;
  status: JobStatus;
  idempotencyKey: string | null;
  payload: TPayload;
  checkpoint: TCheckpoint;
  result: TResult | null;
  progressDone: number;
  progressTotal: number;
  progressLabel: string;
  attempts: number;
  maxAttempts: number;
  runAfterMs: number;
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
  externalRef: string | null;
  nextPollAtMs: number | null;
  cancelRequested: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  traceId: string;
  createdAtMs: number;
  updatedAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  reservationKey: string | null;
  reservationSource: "shared" | "byok" | null;
  refundState: JobRefundState;
  refundOutcome: JobRefundOutcome | null;
  refundAttempts: number;
  refundError: string | null;
}

export type PublicJobSummary<TResult = Record<string, unknown>> = Omit<
  JobRecord<Record<string, unknown>, Record<string, unknown>, TResult>,
  | "payload"
  | "checkpoint"
  | "leaseOwner"
  | "externalRef"
  | "reservationKey"
  | "reservationSource"
  | "refundError"
> & { refundError?: string | null };

export interface JobPoolStats {
  pool: JobPoolName;
  maxGlobal: number;
  maxPerTenant: number;
  running: number;
  queued: number;
  waitingExternal: number;
  paused: number;
}

export interface TenantJobPoolSummary {
  pool: JobPoolName;
  maxPerTenant: number;
  running: number;
  queued: number;
  waitingExternal: number;
  paused: number;
}

export type RenderJobType =
  | "lookbook.render"
  | "bake_queue.flush"
  | "triptych.run"
  | "antigravity.bake";

/** Optional group provenance stored with rendered references (internal job JSON). */
export interface RenderGroupRef {
  id: string;
  kind: "triptych";
  expectedCount: number;
}

export interface RenderBatchGroup extends RenderGroupRef {
  /** 1-based group order among groups that actually have rendered items. */
  ordinal: number;
}

export interface RenderBatchItem {
  signatureHash: string;
  lookbookId: string | null;
  title: string;
  filePath: string | null;
  createdAt: string | null;
  renderMeta: LookbookRenderMeta | null;
  unavailable: boolean;
  /** Present only when the item belongs to a server-declared render group. */
  groupId?: string;
}

export interface RenderBatch {
  jobId: string;
  jobType: RenderJobType;
  status: JobStatus;
  completedAtMs: number | null;
  requestedCount: number;
  renderedCount: number;
  items: RenderBatchItem[];
  /** Present only when at least one item has usable group provenance. */
  groups?: RenderBatchGroup[];
}
