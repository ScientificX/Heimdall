"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OnboardingEnrichmentView } from "@/components/closet/OnboardingEnrichmentView";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import { extractGarmentProfileFromFile, type ExtractedScreenshotProfile } from "@/components/closet/extract-garment-profile";
import {
  BATCH_STEP,
  CATEGORY_SUB_OPTIONS,
  COLOR_HEX_DEFAULTS,
  INITIAL_BATCH,
  MODE_SHORT,
  SIM_PRESETS,
  type SimFormState,
} from "@/components/closet/simulator-presets";
import type {
  CalibrationLaneId,
  ClosetAnalyticsReport,
  ColorFamily,
  DayMode,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OrphanDiagnosisItem,
  PatternType,
  ScoredOutfit,
  StylePackId,
  VisionRetagQueueState,
  VisionRetagScope,
} from "@/types";

export function ClosetUploaderTab(props: { onOpenCalibrator: ((lane?: CalibrationLaneId) => void) | undefined; onUploaded: () => Promise<void>; setClosetSection: React.Dispatch<React.SetStateAction<"wardrobe" | "analytics" | "simulator" | "enrich">>; stylePack: StylePackId; }) {
  const { onOpenCalibrator, onUploaded, setClosetSection, stylePack } = props;
  return (
        <OnboardingEnrichmentView
          stylePack={stylePack}
          onCommitted={async () => {
            await onUploaded();
          }}
          onOpenCalibrator={onOpenCalibrator}
          onViewWardrobe={() => setClosetSection("wardrobe")}
        />
      );
}
