"use client";

import React from "react";
import { ArchivedQueuePanel } from "@/components/queues/ArchivedQueuePanel";
import { FeatureFlagsSection } from "@/components/settings/FeatureFlagsSection";
import {
  GatewayAndLocationSection,
  type GatewayProbeResult,
} from "@/components/settings/GatewayAndLocationSection";
import { ProfileAndSecuritySection } from "@/components/settings/ProfileAndSecuritySection";
import { TasteAndAuditSection } from "@/components/settings/TasteAndAuditSection";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { useMobileViewport } from "@/hooks/useMobileViewport";
import {
  MOBILE_CONFIG_ARCHIVES_UNIT,
  MOBILE_CONFIG_FEATURES_UNIT,
  MOBILE_CONFIG_GATEWAY_UNIT,
  MOBILE_CONFIG_PROFILE_UNIT,
  MOBILE_CONFIG_TASTE_UNIT,
  resolveFoldDisposition,
} from "@/shared/foldability";
import type {
  AppConfig,
  ArchivedCombination,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  CurrentUserPayload,
  FormalityCombinationAudit,
  Garment,
  InstancePolicySummary,
  NightlySchedulerStatus,
} from "@/types";

export type { GatewayProbeResult };

/**
 * @module components/settings/ControlPlaneView
 *
 * OWNS:
 *   Settings / `config.json` coordinator composing profile/security, feature
 *   flags, BYOK gateway + location, taste calibration, and archived queue panels.
 *
 * COLLABORATORS:
 *   - Upstream: `ConfigTabPanel.tsx`
 *   - Siblings: `./ProfileAndSecuritySection.tsx`, `./FeatureFlagsSection.tsx`, `./GatewayAndLocationSection.tsx`, `./TasteAndAuditSection.tsx`, `FoldRegion`
 *
 * INVARIANTS & TRAPS:
 *   - On `<768px` (`useMobileViewport()`), wraps sections in `FoldRegion` governed by `"mobile.config"` (`profile` open; other 4 folded).
 *   - On `>=768px`, renders the full expanded Atelier layout unchanged.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Persona / likeness photo / password -> `./ProfileAndSecuritySection.tsx`
 *   - Feature toggle or nightly time -> `./FeatureFlagsSection.tsx`
 *   - BYOK key / model preset / city coords -> `./GatewayAndLocationSection.tsx`
 *   - Lane weight slider / reset / formality audit -> `./TasteAndAuditSection.tsx`
 */

const PROFILE_FOLD = resolveFoldDisposition("mobile.config", MOBILE_CONFIG_PROFILE_UNIT);
const FEATURES_FOLD = resolveFoldDisposition("mobile.config", MOBILE_CONFIG_FEATURES_UNIT);
const GATEWAY_FOLD = resolveFoldDisposition("mobile.config", MOBILE_CONFIG_GATEWAY_UNIT);
const TASTE_FOLD = resolveFoldDisposition("mobile.config", MOBILE_CONFIG_TASTE_UNIT);
const ARCHIVES_FOLD = resolveFoldDisposition("mobile.config", MOBILE_CONFIG_ARCHIVES_UNIT);

interface ControlPlaneViewProps {
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  profileRefUrl?: string | null;
  onProfilePhotoChanged?: () => Promise<void>;
  config: AppConfig;
  theme?: "dark" | "light";
  onToggleTheme?: () => void;
  hasGeminiKey: boolean;
  todayLiveRendersCount: number;
  nightlyScheduler?: NightlySchedulerStatus;
  archivedCombinations: ArchivedCombination[];
  garmentsById: Map<string, Garment>;
  studioCutoutDefault: boolean;
  lookbooksCount: number;
  garmentsCount: number;
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onResetTasteCalibration?: (lane?: CalibrationLaneId) => Promise<void>;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSaveApiKey: (key: string) => Promise<void>;
  onProbeGateway: () => Promise<GatewayProbeResult>;
  onRestoreArchived: (signatureHash: string) => Promise<void>;
  onRestoreAllArchived: () => Promise<void>;
  onUpdateArchivedReason: (signatureHash: string, reason: string) => Promise<void>;
  onOpenQueuesHub?: (view: "all" | "archived" | "bake" | "calibration") => void;
}

export function ControlPlaneView({
  currentUser,
  instancePolicy,
  profileRefUrl = null,
  onProfilePhotoChanged,
  config,
  theme = "dark",
  onToggleTheme,
  hasGeminiKey,
  todayLiveRendersCount,
  nightlyScheduler,
  archivedCombinations,
  garmentsById,
  studioCutoutDefault,
  formalityAudit,
  calibrationOverview,
  onOpenCalibrator,
  onResetTasteCalibration,
  onUpdateConfig,
  onSaveApiKey,
  onProbeGateway,
  onRestoreArchived,
  onRestoreAllArchived,
  onUpdateArchivedReason,
  onOpenQueuesHub,
}: ControlPlaneViewProps) {
  const isMobile = useMobileViewport();
  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const isMultiUser = Boolean(currentUser);
  const hasPersonalGemini = Boolean(
    currentUser?.hasByokGeminiKey && instancePolicy?.allowUserByok !== false
  );

  const profileNode = isMultiUser && currentUser ? (
    <ProfileAndSecuritySection
      currentUser={currentUser}
      profileRefUrl={profileRefUrl}
      onProfilePhotoChanged={onProfilePhotoChanged}
      config={config}
      onUpdateConfig={onUpdateConfig}
      embedded={isMobile}
    />
  ) : null;

  const flagsNode = (
    <FeatureFlagsSection
      config={config}
      cityShort={cityShort}
      isMultiUser={isMultiUser}
      hasPersonalGemini={hasPersonalGemini}
      instancePolicy={instancePolicy}
      nightlyScheduler={nightlyScheduler}
      theme={theme}
      onToggleTheme={onToggleTheme}
      onUpdateConfig={onUpdateConfig}
      embedded={isMobile}
    />
  );

  const gatewayNode = (
    <GatewayAndLocationSection
      currentUser={currentUser}
      instancePolicy={instancePolicy}
      config={config}
      cityShort={cityShort}
      isMultiUser={isMultiUser}
      hasPersonalGemini={hasPersonalGemini}
      hasGeminiKey={hasGeminiKey}
      todayLiveRendersCount={todayLiveRendersCount}
      onUpdateConfig={onUpdateConfig}
      onSaveApiKey={onSaveApiKey}
      onProbeGateway={onProbeGateway}
      embedded={isMobile}
    />
  );

  const tasteNode = (
    <TasteAndAuditSection
      config={config}
      archivedCombinations={archivedCombinations}
      formalityAudit={formalityAudit}
      calibrationOverview={calibrationOverview}
      onOpenCalibrator={onOpenCalibrator}
      onResetTasteCalibration={onResetTasteCalibration}
      onOpenQueuesHub={onOpenQueuesHub}
      onUpdateConfig={onUpdateConfig}
      embedded={isMobile}
    />
  );

  const archivesNode = (
    <ArchivedQueuePanel
      items={archivedCombinations}
      garmentsById={garmentsById}
      studioCutoutDefault={studioCutoutDefault}
      variant="panel"
      onOpenFullHub={onOpenQueuesHub ? () => onOpenQueuesHub("archived") : undefined}
      onRestore={onRestoreArchived}
      onRestoreAll={onRestoreAllArchived}
      onUpdateReason={onUpdateArchivedReason}
    />
  );

  if (isMobile) {
    return (
      <div className="space-y-2.5">
        {profileNode && PROFILE_FOLD.presence === "present" && (
          <FoldRegion
            unitId={MOBILE_CONFIG_PROFILE_UNIT}
            label="Account, persona and style pack"
            defaultOpen={PROFILE_FOLD.defaultOpen}
            className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
            title="USER.TENANT // PERSONA & SECURITY"
            bodyClassName="border-t border-[var(--border-grid)]"
          >
            {profileNode}
          </FoldRegion>
        )}

        {FEATURES_FOLD.presence === "present" && (
          <FoldRegion
            unitId={MOBILE_CONFIG_FEATURES_UNIT}
            label="Personal feature flags"
            defaultOpen={FEATURES_FOLD.defaultOpen}
            className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
            title="USER.FLAGS // PREFERENCES & OPT-INS"
            bodyClassName="border-t border-[var(--border-grid)]"
          >
            {flagsNode}
          </FoldRegion>
        )}

        {GATEWAY_FOLD.presence === "present" && (
          <FoldRegion
            unitId={MOBILE_CONFIG_GATEWAY_UNIT}
            label="Image gateway and location calibration"
            defaultOpen={GATEWAY_FOLD.defaultOpen}
            className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
            title={`USER.IMGEN // BYOK & ${cityShort.toUpperCase()} WEATHER`}
            bodyClassName="border-t border-[var(--border-grid)]"
          >
            {gatewayNode}
          </FoldRegion>
        )}

        {TASTE_FOLD.presence === "present" && (
          <FoldRegion
            unitId={MOBILE_CONFIG_TASTE_UNIT}
            label="Per-lane taste weights and formality audit"
            defaultOpen={TASTE_FOLD.defaultOpen}
            className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
            title="SYS.TASTE // WEIGHTS & AUDIT"
            bodyClassName="border-t border-[var(--border-grid)]"
          >
            {tasteNode}
          </FoldRegion>
        )}

        {ARCHIVES_FOLD.presence === "present" && (
          <FoldRegion
            unitId={MOBILE_CONFIG_ARCHIVES_UNIT}
            label="Archived outfit queue"
            defaultOpen={ARCHIVES_FOLD.defaultOpen}
            className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
            title={`SYS.ARCHIVES // ${archivedCombinations.length} SUPPRESSED`}
            bodyClassName="border-t border-[var(--border-grid)] p-2"
          >
            {archivesNode}
          </FoldRegion>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {profileNode}
      {flagsNode}
      {gatewayNode}
      {tasteNode}
      {archivesNode}
    </div>
  );
}
