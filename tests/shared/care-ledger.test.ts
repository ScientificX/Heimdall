import test from "node:test";
import assert from "node:assert/strict";
import {
  LAUNDRY_STATE_META,
  buildMobileCareLedger,
  isWhiteWashLoad,
  isWoolWashLoad,
  partitionLaundryBuckets,
} from "@/shared/care-ledger";
import { makeGarment } from "@/../tests/helpers/fixtures";

test("LAUNDRY_STATE_META defines all 6 states with numeric codes", () => {
  assert.deepEqual(
    LAUNDRY_STATE_META.map((m) => m.key),
    ["clean_ready", "airing_rest", "in_hamper", "hang_drying", "needs_ironing", "dry_clean_queue"]
  );
});

test("whites beat wool classification for cream merino knitwear", () => {
  const creamMerino = makeGarment({
    id: "g_cream",
    colorFamily: "cream_stone",
    primaryColor: "ecru",
    fabric: "merino wool",
    laundryState: "in_hamper",
  });
  assert.equal(isWhiteWashLoad(creamMerino), true);
  assert.equal(isWoolWashLoad(creamMerino), false);

  const navyWool = makeGarment({
    id: "g_navy_wool",
    colorFamily: "navy",
    primaryColor: "navy",
    fabric: "flannel wool",
    laundryState: "in_hamper",
  });
  assert.equal(isWhiteWashLoad(navyWool), false);
  assert.equal(isWoolWashLoad(navyWool), true);
});

test("partitionLaundryBuckets and buildMobileCareLedger exclude wishlist and prune empty loads", () => {
  const garments = [
    makeGarment({ id: "wish", status: "wishlist", laundryState: "in_hamper" }),
    makeGarment({ id: "clean", laundryState: "clean_ready" }),
    makeGarment({ id: "white_h", colorFamily: "white", primaryColor: "white", laundryState: "in_hamper" }),
    makeGarment({ id: "dry", laundryState: "hang_drying" }),
  ];

  const partitioned = partitionLaundryBuckets(garments);
  assert.equal(partitioned.active.length, 3);
  assert.equal(partitioned.hamperGroups.whites.length, 1);
  assert.equal(partitioned.hamperGroups.wool.length, 0);
  assert.equal(partitioned.hamperGroups.colours.length, 0);
  assert.deepEqual(partitioned.pendingIds.sort(), ["dry", "white_h"]);

  const ledger = buildMobileCareLedger(garments);
  assert.equal(ledger.activeGarmentsCount, 3);
  assert.equal(ledger.hamperLoads.length, 1);
  assert.equal(ledger.hamperLoads[0].key, "whites");
  assert.equal(ledger.otherSections.length, 1);
  assert.equal(ledger.otherSections[0].state, "hang_drying");
  assert.deepEqual(
    ledger.summaryPills.map((p) => p.key),
    ["in_hamper", "hang_drying"]
  );
});
