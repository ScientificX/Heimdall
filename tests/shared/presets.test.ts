import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IMAGE_MODEL_PRESETS, MODEL_PRESETS, VLM_MODEL_PRESETS } from "@/shared/presets";

describe("shared model presets", () => {
  it("exports non-empty, deduplicated image and VLM model presets matching defaults", () => {
    assert.equal(MODEL_PRESETS, IMAGE_MODEL_PRESETS);
    assert.ok(MODEL_PRESETS.length > 0);
    assert.ok(VLM_MODEL_PRESETS.length > 0);
    assert.equal(new Set(MODEL_PRESETS).size, MODEL_PRESETS.length);
    assert.equal(new Set(VLM_MODEL_PRESETS).size, VLM_MODEL_PRESETS.length);
    assert.ok(MODEL_PRESETS.includes("gemini-3-pro-image-preview"));
    assert.ok(VLM_MODEL_PRESETS.includes("gemini-3-flash"));
  });
});
