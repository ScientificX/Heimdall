export type LogLevel = "debug" | "info" | "warn" | "error";

export type OpenSearchAuthType = "none" | "basic" | "api_key";

export interface OpenSearchConfig {
  enabled: boolean;
  url: string;
  indexPrefix: string;
  authType: OpenSearchAuthType;
  username: string;
  allowInsecureTls: boolean;
  flushIntervalMs: number;
  batchSize: number;
}

export interface LoggingConfig {
  level: LogLevel;
  retentionDays: number;
  logStdout: boolean;
  captureClientErrors: boolean;
  opensearch: OpenSearchConfig;
}

export interface StructuredLogEntry {
  "@timestamp": string;
  eventId: string;
  level: LogLevel;
  traceId: string;
  jobId?: string;
  service: string;
  category: string;
  event: string;
  userId?: string;
  userSlug?: string;
  ok?: boolean;
  durationMs?: number;
  signatureHash?: string;
  message?: string;
  error?: string;
  meta?: Record<string, unknown>;
}

export interface OpenSearchSinkStats {
  enabled: boolean;
  bufferedCount: number;
  shippedCount: number;
  failedCount: number;
  lastFlushAt: string | null;
  lastError: string | null;
  circuitOpenUntil: string | null;
}
