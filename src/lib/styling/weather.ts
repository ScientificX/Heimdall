import { loadConfig } from "../core/config";
import { logInfo, logWarn } from "../observability/logger";
import type { AppConfig, DailyForecastSummary, WeatherSlice } from "../../types";

const WEATHER_CACHE_GLOBAL = "__heimdallWeatherCacheMap";
const MAX_WEATHER_CACHE_ENTRIES = 64;

const LIVE_WEATHER_TTL_MS = 15 * 60 * 1000;
const FALLBACK_WEATHER_TTL_MS = 60 * 1000;

interface CachedWeatherEntry {
  ts: number;
  ttlMs: number;
  isLive: boolean;
  days: DailyForecastSummary[];
}

function getWeatherCache(): Map<string, CachedWeatherEntry> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, CachedWeatherEntry> | undefined
  >;
  if (!g[WEATHER_CACHE_GLOBAL]) {
    g[WEATHER_CACHE_GLOBAL] = new Map();
  }
  return g[WEATHER_CACHE_GLOBAL]!;
}

function buildWeatherCacheKey(cfg: AppConfig): string {
  return `${cfg.location.lat.toFixed(2)},${cfg.location.lon.toFixed(2)},${cfg.location.timezone},${cfg.location.officeTempC},${cfg.commuteWindows.morningStartHour}-${cfg.commuteWindows.morningEndHour},${cfg.commuteWindows.eveningStartHour}-${cfg.commuteWindows.eveningEndHour}`;
}

function setWeatherCache(
  key: string,
  days: DailyForecastSummary[],
  ttlMs = LIVE_WEATHER_TTL_MS,
  isLive = true
): void {
  const cache = getWeatherCache();
  if (cache.size >= MAX_WEATHER_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { ts: Date.now(), ttlMs, isLive, days });
}

export function peekCachedTodayForecast(cfg?: AppConfig): DailyForecastSummary | null {
  const resolvedCfg = cfg ?? loadConfig();
  const hit = getWeatherCache().get(buildWeatherCacheKey(resolvedCfg));
  if (!hit || !hit.isLive || hit.days.length === 0) {
    return null;
  }
  if (Date.now() - hit.ts >= hit.ttlMs) {
    return null;
  }
  return hit.days[0];
}

function summarizeSlice(
  label: string,
  temps: number[],
  feels: number[],
  rainProbs: number[],
  rains: number[],
  winds: number[]
): WeatherSlice {
  const avg = (arr: number[], fb: number) =>
    arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : fb;
  const max = (arr: number[], fb: number) => (arr.length ? Math.round(Math.max(...arr)) : fb);
  const sum = (arr: number[]) => Math.round(arr.reduce((a, b) => a + b, 0) * 10) / 10;

  const tempC = avg(temps, 9.5);
  const feelsLikeC = avg(feels, 7.5);
  const rainProbPct = max(rainProbs, 25);
  const rainMm = sum(rains);
  const windKmh = avg(winds, 18);

  let summary = `${tempC}°C`;
  if (rainProbPct >= 50 || rainMm >= 0.6) summary += " · Rain likely";
  else if (rainProbPct >= 30) summary += " · Light shower risk";
  else if (windKmh >= 28) summary += " · Breezy & dry";
  else summary += " · Dry";

  return { label, tempC, feelsLikeC, rainProbPct, rainMm, windKmh, summary };
}

function buildFallbackForecast(officeTempC: number): DailyForecastSummary[] {
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const profiles = [
    { am: 6.5, pm: 7.5, rain: 65, mm: 1.4, wind: 24 },
    { am: 8.0, pm: 9.0, rain: 20, mm: 0.0, wind: 16 },
    { am: 5.0, pm: 6.0, rain: 15, mm: 0.0, wind: 14 },
    { am: 9.5, pm: 10.0, rain: 55, mm: 1.1, wind: 26 },
    { am: 7.5, pm: 8.5, rain: 25, mm: 0.1, wind: 18 },
  ];
  const base = new Date();
  return profiles.map((p, idx) => {
    const d = new Date(base);
    d.setDate(base.getDate() + idx);
    const dateStr = d.toISOString().slice(0, 10);
    const utcMidday = new Date(`${dateStr}T12:00:00Z`);
    const dayName = idx === 0 ? "Today" : dayNames[utcMidday.getUTCDay()];
    const morningCommute = summarizeSlice("Morning Commute", [p.am], [p.am - 2], [p.rain], [p.mm], [p.wind]);
    const eveningReturn = summarizeSlice("Evening Return", [p.pm], [p.pm - 1.5], [p.rain], [p.mm * 0.6], [p.wind]);
    const officeIndoor: WeatherSlice = {
      label: "Heated Office",
      tempC: officeTempC,
      feelsLikeC: officeTempC,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: `${officeTempC}°C Indoor`,
    };
    const commuteRainRisk = p.rain >= 45 || p.mm >= 0.5;
    const effectiveTempC = Math.round(((morningCommute.feelsLikeC + eveningReturn.feelsLikeC) / 2) * 10) / 10;
    return { date: dateStr, dayName, morningCommute, officeIndoor, eveningReturn, commuteRainRisk, effectiveTempC };
  });
}

export async function getFiveDayCommuteForecast(): Promise<DailyForecastSummary[]> {
  const cfg = loadConfig();
  const cacheKey = buildWeatherCacheKey(cfg);
  const cache = getWeatherCache();
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < hit.ttlMs) {
    return hit.days;
  }

  const started = Date.now();
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${cfg.location.lat}&longitude=${cfg.location.lon}` +
      `&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,wind_speed_10m` +
      `&timezone=${encodeURIComponent(cfg.location.timezone)}&forecast_days=5`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    let data: {
      hourly?: {
        time?: string[];
        temperature_2m?: number[];
        apparent_temperature?: number[];
        precipitation_probability?: number[];
        precipitation?: number[];
        wind_speed_10m?: number[];
      };
    };
    try {
      const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } finally {
      clearTimeout(timer);
    }

    const hourly = data?.hourly;
    const times: string[] = hourly?.time || [];
    if (!hourly || !times.length) throw new Error("Empty hourly array");

    const byDate = new Map<string, number[]>();
    times.forEach((t, idx) => {
      const d = t.slice(0, 10);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d)!.push(idx);
    });

    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days: DailyForecastSummary[] = [];
    let dayIdx = 0;

    for (const [dateStr, indices] of byDate.entries()) {
      if (dayIdx >= 5) break;
      const pickWindow = (startH: number, endH: number) =>
        indices.filter((i) => {
          const hour = Number(times[i].slice(11, 13));
          return hour >= startH && hour <= endH;
        });

      const amIdx = pickWindow(cfg.commuteWindows.morningStartHour, cfg.commuteWindows.morningEndHour);
      const pmIdx = pickWindow(cfg.commuteWindows.eveningStartHour, cfg.commuteWindows.eveningEndHour);

      const mapArr = (arr: number[] | undefined, idxs: number[]) => idxs.map((i) => Number(arr?.[i] ?? 0));
      const morningCommute = summarizeSlice(
        "Morning Commute",
        mapArr(hourly.temperature_2m, amIdx),
        mapArr(hourly.apparent_temperature, amIdx),
        mapArr(hourly.precipitation_probability, amIdx),
        mapArr(hourly.precipitation, amIdx),
        mapArr(hourly.wind_speed_10m, amIdx)
      );
      const eveningReturn = summarizeSlice(
        "Evening Return",
        mapArr(hourly.temperature_2m, pmIdx),
        mapArr(hourly.apparent_temperature, pmIdx),
        mapArr(hourly.precipitation_probability, pmIdx),
        mapArr(hourly.precipitation, pmIdx),
        mapArr(hourly.wind_speed_10m, pmIdx)
      );
      const officeIndoor: WeatherSlice = {
        label: "Heated Office",
        tempC: cfg.location.officeTempC,
        feelsLikeC: cfg.location.officeTempC,
        rainProbPct: 0,
        rainMm: 0,
        windKmh: 0,
        summary: `${cfg.location.officeTempC}°C Indoor`,
      };

      const commuteRainRisk =
        morningCommute.rainProbPct >= 45 ||
        eveningReturn.rainProbPct >= 45 ||
        morningCommute.rainMm >= 0.5 ||
        eveningReturn.rainMm >= 0.5;
      const effectiveTempC =
        Math.round(((morningCommute.feelsLikeC + eveningReturn.feelsLikeC) / 2) * 10) / 10;

      const parsedDate = new Date(`${dateStr}T12:00:00Z`);
      days.push({
        date: dateStr,
        dayName: dayIdx === 0 ? "Today" : dayNames[parsedDate.getUTCDay()],
        morningCommute,
        officeIndoor,
        eveningReturn,
        commuteRainRisk,
        effectiveTempC,
      });
      dayIdx++;
    }

    setWeatherCache(cacheKey, days, LIVE_WEATHER_TTL_MS, true);
    logInfo({
      category: "weather.sync",
      event: "forecast.live_fetched",
      ok: true,
      durationMs: Date.now() - started,
      meta: {
        city: cfg.location.city,
        todayTempC: days[0]?.effectiveTempC,
        commuteRainRisk: days[0]?.commuteRainRisk,
      },
    });
    return days;
  } catch (err) {
    const fb = buildFallbackForecast(cfg.location.officeTempC);
    setWeatherCache(cacheKey, fb, FALLBACK_WEATHER_TTL_MS, false);
    logWarn({
      category: "weather.sync",
      event: "forecast.fallback_used",
      ok: false,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : "Open-Meteo fetch failed",
      meta: { city: cfg.location.city, fallbackTempC: fb[0]?.effectiveTempC },
    });
    return fb;
  }
}
