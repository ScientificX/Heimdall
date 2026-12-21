"use client";

import { useCallback, useState } from "react";
import type { DayMode, TripCapsulePlan, TripDayRequest } from "@/types";

/**
 * @module hooks/useTripPlanner
 *
 * OWNS:
 *   Client state and `/api/actions` (`action: "pack_trip"`) solver lifecycle
 *   shared by desktop `WeekAndTripView` and mobile `MobileTripCapsulePanel`.
 *
 * COLLABORATORS:
 *   - Upstream: `POST /api/actions` (`pack_trip`)
 *   - Siblings: `WeekAndTripView.tsx`, `MobileTripCapsulePanel.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Enforces a minimum of 2 trip days (`removeTripDay` no-ops at `<= 2`).
 *   - Never imports `src/lib/**`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Solve button hangs or fails to display API error -> `solveTrip()`
 *   - Day labels/temps desync on edit -> `updateTripDay()`
 */

export const DEFAULT_TRIP_DAYS_DESKTOP: TripDayRequest[] = [
  { dayLabel: "DAY 01 // ARRIVAL & CLIENT", mode: "office_smart", tempC: 11, rainRisk: false },
  { dayLabel: "DAY 02 // BOARDROOM", mode: "sharp_tailoring", tempC: 9, rainRisk: true },
  { dayLabel: "DAY 03 // EVENING & TRAVEL", mode: "evening_drinks", tempC: 10, rainRisk: false },
];

export const DEFAULT_TRIP_DAYS_MOBILE: TripDayRequest[] = [
  { dayLabel: "DAY 01 // ARRIVAL", mode: "office_smart", tempC: 11, rainRisk: false },
  { dayLabel: "DAY 02 // MEETINGS", mode: "sharp_tailoring", tempC: 9, rainRisk: true },
  { dayLabel: "DAY 03 // RETURN", mode: "evening_drinks", tempC: 10, rainRisk: false },
];

export function useTripPlanner(initialDays: TripDayRequest[] = DEFAULT_TRIP_DAYS_DESKTOP) {
  const [tripDays, setTripDays] = useState<TripDayRequest[]>(initialDays);
  const [tripPlan, setTripPlan] = useState<TripCapsulePlan | null>(null);
  const [loadingTrip, setLoadingTrip] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);

  const solveTrip = useCallback(async () => {
    setLoadingTrip(true);
    setTripError(null);
    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pack_trip", days: tripDays }),
      });
      const data = await res.json();
      if (!res.ok || !data?.plan) {
        setTripError(data?.error || "FAILED TO SOLVE TRIP CAPSULE");
      } else {
        setTripPlan(data.plan);
      }
    } catch {
      setTripError("NETWORK ERROR SOLVING TRIP CAPSULE");
    } finally {
      setLoadingTrip(false);
    }
  }, [tripDays]);

  const addTripDay = useCallback(() => {
    setTripDays((prev) => {
      const nextIdx = prev.length + 1;
      return [
        ...prev,
        {
          dayLabel: `DAY ${String(nextIdx).padStart(2, "0")} // WORKDAY`,
          mode: "office_smart" as DayMode,
          tempC: 10,
          rainRisk: false,
        },
      ];
    });
  }, []);

  const removeTripDay = useCallback((idx: number) => {
    setTripDays((prev) => (prev.length <= 2 ? prev : prev.filter((_, i) => i !== idx)));
  }, []);

  const updateTripDay = useCallback((idx: number, patch: Partial<TripDayRequest>) => {
    setTripDays((prev) => prev.map((d, i) => (i === idx ? { ...d, ...patch } : d)));
  }, []);

  return {
    tripDays,
    tripPlan,
    loadingTrip,
    tripError,
    solveTrip,
    addTripDay,
    removeTripDay,
    updateTripDay,
  };
}
