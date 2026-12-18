export interface WeatherSlice {
  label: string;
  tempC: number;
  feelsLikeC: number;
  rainProbPct: number;
  rainMm: number;
  windKmh: number;
  summary: string;
}

export interface DailyForecastSummary {
  date: string;
  dayName: string;
  morningCommute: WeatherSlice;
  officeIndoor: WeatherSlice;
  eveningReturn: WeatherSlice;
  commuteRainRisk: boolean;
  effectiveTempC: number;
}
