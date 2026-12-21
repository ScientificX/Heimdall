/**
 * @module shared/presets
 * OWNS: Shared image-generation and Vision VLM model preset lists shown in Settings and `/admin`.
 * COLLABORATORS: `AdminGatewayPoliciesPanel`, `GatewayAndLocationSection`, `tests/shared/`
 * INVARIANTS & TRAPS: Pure isomorphic constants; keep deduplicated and synced with config defaults.
 * DEBUG TRIAGE: Preset button missing in Settings or Admin -> `IMAGE_MODEL_PRESETS` / `VLM_MODEL_PRESETS`.
 */

export const IMAGE_MODEL_PRESETS = [
  "gemini-3.1-flash-image",
  "gemini-3-pro-image-preview",
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview",
] as const;

export const MODEL_PRESETS = IMAGE_MODEL_PRESETS;

export const VLM_MODEL_PRESETS = [
  "gemini-3-flash",
  "gemini-3.8-flash-tiered",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
] as const;
