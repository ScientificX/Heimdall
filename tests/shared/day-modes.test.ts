import test from "node:test";
import assert from "node:assert/strict";
import { DAY_MODE_CATALOG, DAY_MODE_MAP, getDayModeMeta } from "../../src/shared/day-modes";
import type { DayMode } from "../../src/types";

test("DAY_MODE_CATALOG covers all 5 DayModes with unique codes", () => {
  const expected: DayMode[] = [
    "office_smart",
    "zero_iron_rush",
    "sharp_tailoring",
    "casual_weekend",
    "evening_drinks",
  ];
  assert.deepEqual(
    DAY_MODE_CATALOG.map((m) => m.id),
    expected
  );
  assert.equal(new Set(DAY_MODE_CATALOG.map((m) => m.code)).size, 5);
  for (const id of expected) {
    const meta = getDayModeMeta(id);
    assert.equal(meta.id, id);
    assert.equal(DAY_MODE_MAP[id], meta);
    assert.ok(meta.label.length > 0);
    assert.ok(meta.shortLabel.length > 0);
    assert.ok(meta.mobileSub.length > 0);
    assert.ok(meta.desktopSub.length > 0);
    assert.ok(meta.plannerLabel.length > 0);
    assert.ok(meta.mobilePlanLabel.length > 0);
    assert.ok(meta.simShortLabel.length > 0);
  }
});

test("getDayModeMeta falls back cleanly to office_smart for unknown mode", () => {
  assert.equal(getDayModeMeta("invalid_mode" as DayMode).id, "office_smart");
});
