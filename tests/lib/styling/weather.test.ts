import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "@/lib/core/config";
import { runWithTenant } from "@/lib/core/tenant-context";
import { getFiveDayCommuteForecast, peekCachedTodayForecast } from "@/lib/styling/weather";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser } from "@/../tests/helpers/fixtures";

describe("weather", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("parses live Open-Meteo commute windows, caches within TTL, handles inverted windows, and falls back on error", async () => {
    const alice = makeAuthUser({ slug: "alice" });
    const hourlyTimes: string[] = [];
    const temps: number[] = [];
    const feels: number[] = [];
    const probs: number[] = [];
    const rains: number[] = [];
    const winds: number[] = [];

    for (let day = 0; day < 6; day++) {
      const dateStr = `2026-12-${String(14 + day).padStart(2, "0")}`;
      for (let h = 0; h < 24; h++) {
        hourlyTimes.push(`${dateStr}T${String(h).padStart(2, "0")}:00`);
        temps.push(h >= 17 ? 8 + day : 11 + day);
        feels.push(h >= 17 ? 6 + day : 9 + day);
        probs.push(day === 1 && h === 8 ? 60 : 10);
        rains.push(day === 1 && h === 8 ? 0.8 : 0);
        winds.push(day === 2 && h >= 8 && h <= 10 ? 32 : 14);
      }
    }

    let mode: "ok" | "http500" | "empty" = "ok";
    const fetchStub = stubFetch((url) => {
      assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast/);
      if (mode === "http500") return jsonResponse({ error: true }, 500);
      if (mode === "empty") return jsonResponse({ hourly: { time: [] } });
      return jsonResponse({
        hourly: {
          time: hourlyTimes,
          temperature_2m: temps,
          apparent_temperature: feels,
          precipitation_probability: probs,
          precipitation: rains,
          wind_speed_10m: winds,
        },
      });
    });

    try {
      await runWithTenant(alice, async () => {
        saveConfig({
          location: { ...DEFAULT_CONFIG.location, city: "Dublin, Ireland", lat: 53.35, lon: -6.26, officeTempC: 21 },
          commuteWindows: { morningStartHour: 8, morningEndHour: 10, eveningStartHour: 17, eveningEndHour: 20 },
        });

        // Cold cache returns null without invoking fetch
        assert.equal(peekCachedTodayForecast(), null);
        assert.equal(fetchStub.calls.length, 0);

        const days = await getFiveDayCommuteForecast();
        assert.equal(days.length, 5);
        assert.equal(days[0].dayName, "Today");
        assert.equal(days[0].commuteRainRisk, false);
        assert.equal(days[1].commuteRainRisk, true);
        assert.match(days[1].morningCommute.summary, /Rain likely/);
        assert.match(days[2].morningCommute.summary, /Breezy & dry/);
        assert.equal(days[0].officeIndoor.tempC, 21);
        assert.equal(peekCachedTodayForecast()?.date, days[0].date);
        assert.equal(fetchStub.calls.length, 1);

        // Cache hit avoids second fetch
        const daysCached = await getFiveDayCommuteForecast();
        assert.equal(daysCached.length, 5);
        assert.equal(fetchStub.calls.length, 1);

        // Changing commuteWindows to inverted range triggers fresh fetch and summarizeSlice defaults
        saveConfig({
          commuteWindows: { morningStartHour: 12, morningEndHour: 8, eveningStartHour: 21, eveningEndHour: 17 },
        });
        const inverted = await getFiveDayCommuteForecast();
        assert.equal(inverted[0].morningCommute.tempC, 9.5);
        assert.equal(inverted[0].morningCommute.feelsLikeC, 7.5);
        assert.equal(fetchStub.calls.length, 2);

        // HTTP error falls back to 5-day synthetic forecast (60s TTL) & is ignored by peekCachedTodayForecast
        mode = "http500";
        saveConfig({ location: { ...DEFAULT_CONFIG.location, officeTempC: 22.5 } });
        const fb1 = await getFiveDayCommuteForecast();
        assert.equal(fb1.length, 5);
        assert.equal(fb1[0].officeIndoor.tempC, 22.5);
        assert.equal(fb1[0].commuteRainRisk, true);
        assert.equal(peekCachedTodayForecast(), null);

        mode = "empty";
        saveConfig({ location: { ...DEFAULT_CONFIG.location, officeTempC: 23.0 } });
        const fb2 = await getFiveDayCommuteForecast();
        assert.equal(fb2.length, 5);
        assert.equal(fb2[0].officeIndoor.tempC, 23.0);
      });
    } finally {
      fetchStub.restore();
    }
  });
});
