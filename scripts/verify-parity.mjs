#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const REAL_DATA_DIR = path.join(REPO_ROOT, "data");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");

const args = process.argv.slice(2);
let capturePath = null;
let comparePath = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--capture" && args[i + 1]) {
    capturePath = path.resolve(args[++i]);
  } else if (args[i] === "--compare" && args[i + 1]) {
    comparePath = path.resolve(args[++i]);
  } else if (args[i] === "-h" || args[i] === "--help") {
    console.log("Usage: node scripts/verify-parity.mjs (--capture <out.json> | --compare <baseline.json>)");
    process.exit(0);
  }
}

if ((!capturePath && !comparePath) || (capturePath && comparePath)) {
  console.error("Error: Specify exactly one of --capture <out.json> or --compare <baseline.json>");
  process.exit(2);
}

const DAY_MODES = [
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
];

const STYLE_LANES = [
  "sharp_tailoring",
  "office_smart",
  "evening_drinks",
  "casual_weekend",
];

const WEATHER_PROFILES = {
  cool_rainy: {
    date: "2026-12-14",
    dayName: "Mon",
    morningCommute: {
      label: "Morning",
      tempC: 8,
      feelsLikeC: 6,
      rainProbPct: 70,
      rainMm: 1.5,
      windKmh: 22,
      summary: "8°C Rain",
    },
    officeIndoor: {
      label: "Indoor",
      tempC: 21,
      feelsLikeC: 21,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: "21°C",
    },
    eveningReturn: {
      label: "Evening",
      tempC: 7,
      feelsLikeC: 5,
      rainProbPct: 60,
      rainMm: 1.0,
      windKmh: 20,
      summary: "7°C Rain",
    },
    commuteRainRisk: true,
    effectiveTempC: 8,
  },
  mild_dry: {
    date: "2026-12-15",
    dayName: "Tue",
    morningCommute: {
      label: "Morning",
      tempC: 11,
      feelsLikeC: 10,
      rainProbPct: 10,
      rainMm: 0,
      windKmh: 12,
      summary: "11°C",
    },
    officeIndoor: {
      label: "Indoor",
      tempC: 21,
      feelsLikeC: 21,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: "21°C",
    },
    eveningReturn: {
      label: "Evening",
      tempC: 11,
      feelsLikeC: 10,
      rainProbPct: 10,
      rainMm: 0,
      windKmh: 12,
      summary: "11°C",
    },
    commuteRainRisk: false,
    effectiveTempC: 11,
  },
  warm_dry: {
    date: "2026-12-16",
    dayName: "Wed",
    morningCommute: {
      label: "Morning",
      tempC: 20,
      feelsLikeC: 20,
      rainProbPct: 5,
      rainMm: 0,
      windKmh: 8,
      summary: "20°C",
    },
    officeIndoor: {
      label: "Indoor",
      tempC: 21,
      feelsLikeC: 21,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: "21°C",
    },
    eveningReturn: {
      label: "Evening",
      tempC: 19,
      feelsLikeC: 19,
      rainProbPct: 5,
      rainMm: 0,
      windKmh: 8,
      summary: "19°C",
    },
    commuteRainRisk: false,
    effectiveTempC: 20,
  },
};

const FIXED_NOW_MS = Date.parse("2026-12-14T15:30:00.000Z");

function buildEvaluationSnapshot() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-parity-"));
  const compileOut = path.join(tmpRoot, "dist");
  const fakeWorkspace = path.join(tmpRoot, "workspace");
  const fakeDataDir = path.join(fakeWorkspace, "data");
  fs.mkdirSync(compileOut, { recursive: true });
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRoot, "node_modules"), "dir");

  const isMultiUser = fs.existsSync(path.join(REAL_DATA_DIR, "system", "users.db"));
  const origCwd = process.cwd();
  const origDateNow = Date.now;
  let dbMod = null;

  try {
    if (isMultiUser) {
      const fakeSystemDir = path.join(fakeDataDir, "system");
      const fakeMagioDir = path.join(fakeDataDir, "users", "magio");
      fs.mkdirSync(fakeSystemDir, { recursive: true });
      fs.mkdirSync(fakeMagioDir, { recursive: true });

      for (const file of ["users.db", "users.db-wal", "users.db-shm", "global_config.json"]) {
        const src = path.join(REAL_DATA_DIR, "system", file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(fakeSystemDir, file));
        }
      }
      for (const file of [
        "wardrobe.db",
        "wardrobe.db-wal",
        "wardrobe.db-shm",
        "config.json",
        "seed_catalog.json",
      ]) {
        const src = path.join(REAL_DATA_DIR, "users", "magio", file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(fakeMagioDir, file));
        }
      }
      for (const dir of ["garments", "lookbooks", "reference"]) {
        const src = path.join(REAL_DATA_DIR, "users", "magio", dir);
        if (fs.existsSync(src)) {
          fs.symlinkSync(src, path.join(fakeMagioDir, dir), "dir");
        }
      }
    } else {
      // Copy DB + config + seed_catalog into isolated workspace/data so ./data is untouched
      for (const file of [
        "wardrobe.db",
        "wardrobe.db-wal",
        "wardrobe.db-shm",
        "config.json",
        "seed_catalog.json",
      ]) {
        const src = path.join(REAL_DATA_DIR, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(fakeDataDir, file));
        }
      }
      for (const dir of ["garments", "lookbooks", "reference"]) {
        const src = path.join(REAL_DATA_DIR, dir);
        if (fs.existsSync(src)) {
          fs.symlinkSync(src, path.join(fakeDataDir, dir), "dir");
        }
      }
    }

    const compileFiles = [
      path.join(REPO_ROOT, "src/lib/engine.ts"),
      path.join(REPO_ROOT, "src/lib/db.ts"),
      path.join(REPO_ROOT, "src/lib/taste-calibrator.ts"),
      path.join(REPO_ROOT, "src/lib/config.ts"),
      path.join(REPO_ROOT, "src/lib/tenant-context.ts"),
    ];
    execFileSync(
      TSC_BIN,
      [
        "--module",
        "commonjs",
        "--moduleResolution",
        "node",
        "--target",
        "ES2022",
        "--lib",
        "dom,dom.iterable,esnext",
        "--esModuleInterop",
        "--resolveJsonModule",
        "--skipLibCheck",
        "--strict",
        "--outDir",
        compileOut,
        ...compileFiles,
      ],
      { cwd: REPO_ROOT, stdio: "pipe" }
    );

    process.chdir(fakeWorkspace);
    Date.now = () => FIXED_NOW_MS;

    const require = createRequire(import.meta.url);

    const libDir = fs.existsSync(path.join(compileOut, "src/lib/engine.js"))
      ? path.join(compileOut, "src/lib")
      : compileOut;

    dbMod = require(path.join(libDir, "db.js"));
    const engineMod = require(path.join(libDir, "engine.js"));
    const calMod = require(path.join(libDir, "taste-calibrator.js"));
    const tenantMod = require(path.join(libDir, "tenant-context.js"));

    const evaluate = () => {
      const garments = dbMod.getAllGarments();
      const lookbooks = dbMod.getAllLookbooks();
      const affinity = dbMod.getPairwiseAffinityMap();
      const archivedFilter = dbMod.getArchivedCombinationFilter();
      const archivedList = dbMod.getAllArchivedCombinations();

      const ranked = {};
      for (const [wName, weather] of Object.entries(WEATHER_PROFILES)) {
        ranked[wName] = {};
        for (const mode of DAY_MODES) {
          const outfits = engineMod.generateRankedOutfits(
            garments,
            mode,
            weather,
            affinity,
            lookbooks,
            { limit: 75, archivedFilter }
          );
          ranked[wName][mode] = outfits.map((o) => ({
            signatureHash: o.signatureHash,
            garmentIds: o.garmentIds,
            totalScore: o.totalScore,
            peeledScore: o.peeledScore,
            breakdown: o.breakdown,
            lookbookImage: o.lookbookImage,
            lookbookMatchType: o.lookbookMatchType,
          }));
        }
      }

      const tripDays = [
        { dayLabel: "Day 1", mode: "office_smart", tempC: 9, rainRisk: true },
        { dayLabel: "Day 2", mode: "sharp_tailoring", tempC: 9, rainRisk: true },
        { dayLabel: "Day 3", mode: "office_smart", tempC: 9, rainRisk: true },
        { dayLabel: "Day 4", mode: "evening_drinks", tempC: 9, rainRisk: true },
        { dayLabel: "Day 5", mode: "casual_weekend", tempC: 9, rainRisk: true },
      ];
      const trip = engineMod.packTripCapsule(garments, tripDays, affinity, lookbooks, archivedFilter);
      const tripCapsule = {
        totalItemsCount: trip.totalItemsCount,
        capsuleIds: trip.capsuleItems.map((g) => g.id).sort(),
        dailyHashes: trip.dailyOutfits.map((d) => d.outfit.signatureHash),
        dailyScores: trip.dailyOutfits.map((d) => d.outfit.totalScore),
      };

      const analytics = engineMod.analyzeClosetUtilizationAndOrphans(
        garments,
        WEATHER_PROFILES.mild_dry,
        affinity,
        lookbooks,
        archivedFilter
      );
      const closetAnalytics = {
        summary: analytics.summary,
        topWorkhorseIds: analytics.topWorkhorses.map((w) => ({
          id: w.id,
          unlocked90Count: w.unlocked90Count,
          unlocked85Count: w.unlocked85Count,
          peakScore: w.peakScore,
        })),
        gapOpportunities: analytics.gapOpportunities,
        orphanIdsAndBadges: analytics.orphanDiagnostics.map((o) => ({
          id: o.id,
          reasonBadge: o.reasonBadge,
          severity: o.severity,
          explanation: o.explanation,
          rescueSuggestion: o.rescueSuggestion,
        })),
      };

      const byId = new Map(garments.map((g) => [g.id, g]));
      const candidates = calMod.buildLookbookStyleCandidates(garments, lookbooks, archivedList);
      const laneEligibility = {};
      for (const lane of STYLE_LANES) {
        laneEligibility[lane] = candidates
          .filter((c) => calMod.isPiecesEligibleForStyleLane(c.garmentIds, c.features, byId, lane))
          .map((c) => c.lookbookId)
          .sort();
      }

      return {
        schemaVersion: 1,
        garmentCount: garments.length,
        lookbookCount: lookbooks.length,
        ranked,
        tripCapsule,
        closetAnalytics,
        laneEligibility,
      };
    };

    if (isMultiUser) {
      return tenantMod.runWithTenant(
        {
          id: "usr_magio",
          slug: "magio",
          displayName: "Magio",
          role: "admin",
          dailyRenderQuota: 50,
          status: "active",
        },
        evaluate
      );
    }
    return evaluate();
  } finally {
    try {
      dbMod?.closeAllTenantDbs?.();
    } catch {
      // ignore
    }
    Date.now = origDateNow;
    process.chdir(origCwd);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function collectDiffs(expected, actual, pathStr, out, maxDiffs = 20) {
  if (out.length >= maxDiffs) return;
  if (Object.is(expected, actual)) return;

  if (
    typeof expected !== typeof actual ||
    expected === null ||
    actual === null ||
    typeof expected !== "object"
  ) {
    out.push(`${pathStr}: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
    return;
  }

  if (Array.isArray(expected) !== Array.isArray(actual)) {
    out.push(`${pathStr}: array mismatch`);
    return;
  }

  if (Array.isArray(expected)) {
    if (expected.length !== actual.length) {
      out.push(`${pathStr}.length: expected=${expected.length} actual=${actual.length}`);
    }
    const len = Math.min(expected.length, actual.length);
    for (let i = 0; i < len && out.length < maxDiffs; i++) {
      collectDiffs(expected[i], actual[i], `${pathStr}[${i}]`, out, maxDiffs);
    }
    return;
  }

  const keys = Array.from(new Set([...Object.keys(expected), ...Object.keys(actual)])).sort();
  for (const k of keys) {
    if (out.length >= maxDiffs) break;
    if (!(k in expected)) {
      out.push(`${pathStr}.${k}: unexpected key in actual`);
    } else if (!(k in actual)) {
      out.push(`${pathStr}.${k}: missing key in actual`);
    } else {
      collectDiffs(expected[k], actual[k], `${pathStr}.${k}`, out, maxDiffs);
    }
  }
}

const current = buildEvaluationSnapshot();

if (capturePath) {
  fs.mkdirSync(path.dirname(capturePath), { recursive: true });
  fs.writeFileSync(capturePath, JSON.stringify(current, null, 2), "utf8");
  const totalOutfits = Object.values(current.ranked).reduce(
    (sum, byMode) => sum + Object.values(byMode).reduce((s, list) => s + list.length, 0),
    0
  );
  console.log(
    `Captured parity baseline to ${capturePath}: ${current.garmentCount} garments, ${current.lookbookCount} lookbooks, ${totalOutfits} ranked entries across 15 mode×weather sweeps.`
  );
  process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(comparePath, "utf8"));
const diffs = [];
collectDiffs(baseline, current, "$", diffs, 20);

if (diffs.length > 0) {
  console.error(`PARITY FAILED (${diffs.length}${diffs.length === 20 ? "+" : ""} differences):`);
  for (const d of diffs) {
    console.error("  - " + d);
  }
  process.exit(1);
}

const totalOutfits = Object.values(current.ranked).reduce(
  (sum, byMode) => sum + Object.values(byMode).reduce((s, list) => s + list.length, 0),
  0
);
console.log(
  `PARITY OK: 0 differences across ${current.garmentCount} garments, ${current.lookbookCount} lookbooks, ${totalOutfits} ranked outfits, tripCapsule (${current.tripCapsule.totalItemsCount} items), closetAnalytics, and 4 style lanes.`
);
