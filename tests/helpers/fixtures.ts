import zlib from "node:zlib";
import type { AuthUser, DailyForecastSummary, Garment } from "@/lib/types";

export function makeAuthUser(overrides?: Partial<AuthUser>): AuthUser {
  return {
    id: overrides?.id ?? "usr_test_1",
    slug: overrides?.slug ?? "magio",
    displayName: overrides?.displayName ?? "Magio",
    role: overrides?.role ?? "admin",
    dailyRenderQuota: overrides?.dailyRenderQuota ?? 5,
    status: overrides?.status ?? "active",
  };
}

export function makeGarment(overrides: Partial<Garment> & { id: string }): Garment {
  const category = overrides.category ?? "shirt";
  const subcategory =
    overrides.subcategory ??
    (category === "trousers"
      ? "wool_flannel"
      : category === "footwear"
        ? "leather_derby"
        : category === "blazer_suit"
          ? "structured_blazer"
          : category === "outerwear"
            ? "overcoat"
            : category === "knitwear"
              ? "merino_crewneck"
              : category === "polo_tee"
                ? "pique_polo"
                : category === "dress_jumpsuit"
                  ? "midi_dress"
                  : category === "skirt"
                    ? "midi_skirt"
                    : "dress_shirt");

  return {
    id: overrides.id,
    name: overrides.name ?? `Garment ${overrides.id}`,
    brand: overrides.brand !== undefined ? overrides.brand : "Atelier",
    category,
    subcategory,
    primaryColor: overrides.primaryColor ?? "crisp white",
    colorFamily: overrides.colorFamily ?? "white",
    dominantHex: overrides.dominantHex ?? "#f3f4f6",
    oklch: overrides.oklch ?? { L: 0.92, C: 0.01, H: 220 },
    undertone: overrides.undertone ?? "neutral",
    value: overrides.value ?? "light",
    swatches: overrides.swatches ?? [],
    pattern: overrides.pattern ?? "solid",
    fabric: overrides.fabric ?? "cotton_twill",
    fitSilhouette: overrides.fitSilhouette ?? "regular_tailored",
    sleeveType: overrides.sleeveType ?? (category === "trousers" || category === "footwear" || category === "skirt" ? "na" : "long"),
    collarType: overrides.collarType ?? (category === "shirt" ? "classic_spread" : "na"),
    careLevel: overrides.careLevel ?? "low_crease",
    careTrack: overrides.careTrack ?? category,
    formality: overrides.formality ?? 3,
    warmth: overrides.warmth ?? 2,
    rainSafe: overrides.rainSafe ?? true,
    suede: overrides.suede ?? false,
    officeFriendly: overrides.officeFriendly ?? true,
    status: overrides.status ?? "owned",
    laundryState: overrides.laundryState ?? "clean_ready",
    wearsSinceWash: overrides.wearsSinceWash ?? 0,
    maxWearsOverride: overrides.maxWearsOverride !== undefined ? overrides.maxWearsOverride : null,
    totalWears: overrides.totalWears ?? 0,
    costEur: overrides.costEur !== undefined ? overrides.costEur : 120,
    lastWornAt: overrides.lastWornAt !== undefined ? overrides.lastWornAt : null,
    stateChangedAt: overrides.stateChangedAt !== undefined ? overrides.stateChangedAt : null,
    readyAt: overrides.readyAt !== undefined ? overrides.readyAt : null,
    cardImage: overrides.cardImage ?? `/api/media/garments/cards/${overrides.id}.webp`,
    cutoutImage: overrides.cutoutImage ?? `/api/media/garments/cutouts/${overrides.id}.webp`,
    segmented: overrides.segmented ?? true,
    notes: overrides.notes ?? "",
    ...(overrides.twinGroup !== undefined ? { twinGroup: overrides.twinGroup } : {}),
    ...(overrides.suitGroup !== undefined ? { suitGroup: overrides.suitGroup } : {}),
  };
}

export function makeWeather(overrides?: {
  tempC?: number;
  rain?: boolean;
  date?: string;
  dayName?: string;
  eveningTempC?: number;
  eveningRain?: boolean;
}): DailyForecastSummary {
  const tempC = overrides?.tempC ?? 11;
  const rain = overrides?.rain ?? false;
  const eveTempC = overrides?.eveningTempC ?? tempC - 1;
  const eveRain = overrides?.eveningRain ?? rain;
  return {
    date: overrides?.date ?? "2026-12-14",
    dayName: overrides?.dayName ?? "Today",
    morningCommute: {
      label: "Morning Commute",
      tempC,
      feelsLikeC: tempC - 1,
      rainProbPct: rain ? 75 : 10,
      rainMm: rain ? 1.6 : 0,
      windKmh: 16,
      summary: `${tempC}°C`,
    },
    officeIndoor: {
      label: "Heated Office",
      tempC: 21,
      feelsLikeC: 21,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: "21°C Indoor",
    },
    eveningReturn: {
      label: "Evening Return",
      tempC: eveTempC,
      feelsLikeC: eveTempC - 1,
      rainProbPct: eveRain ? 70 : 10,
      rainMm: eveRain ? 1.2 : 0,
      windKmh: 16,
      summary: `${eveTempC}°C`,
    },
    commuteRainRisk: rain || eveRain,
    effectiveTempC: tempC,
  };
}

export function makeFiveDayForecast(startDate = "2026-12-14"): DailyForecastSummary[] {
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const startMs = Date.parse(`${startDate}T12:00:00Z`);
  return [0, 1, 2, 3, 4].map((offset) => {
    const d = new Date(startMs + offset * 86_400_000);
    const dateStr = d.toISOString().slice(0, 10);
    return makeWeather({
      date: dateStr,
      dayName: offset === 0 ? "Today" : dayNames[d.getUTCDay()],
      tempC: 10 + offset,
      rain: offset === 2,
    });
  });
}

export function makeMinimalPng(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
}

export function makeMinimalJpeg(): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  ]);
}

export function makeMinimalWebp(): Buffer {
  return Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

export function makeValidPng(width = 96, height = 96): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const idx = 1 + x * 3;
      row[idx] = (x * 7 + y * 13) & 0xff;
      row[idx + 1] = (x * 17 + y * 5 + 80) & 0xff;
      row[idx + 2] = (x * 29 + y * 3 + 160) & 0xff;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.concat(rows), { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function makeMinimalZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.content);
    const size = entry.content.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8); // store
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localRec = Buffer.concat([lfh, nameBuf, entry.content]);
    localParts.push(localRec);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localRec.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function makeMenswearWardrobe(): Garment[] {
  return [
    makeGarment({
      id: "m_shirt_white",
      name: "White Poplin Shirt",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      primaryColor: "crisp white",
      dominantHex: "#f4f5f7",
      oklch: { L: 0.94, C: 0.01, H: 220 },
      undertone: "neutral",
      value: "light",
      careLevel: "non_iron",
      formality: 4,
      warmth: 1,
    }),
    makeGarment({
      id: "m_shirt_blue",
      name: "Sky Blue Oxford",
      category: "shirt",
      subcategory: "ocbd",
      colorFamily: "light_blue",
      primaryColor: "light sky blue",
      dominantHex: "#9bc1e6",
      oklch: { L: 0.78, C: 0.06, H: 245 },
      undertone: "cool",
      value: "light",
      careLevel: "low_crease",
      formality: 3,
      warmth: 2,
    }),
    makeGarment({
      id: "m_shirt_needs_iron",
      name: "Linen Shirt",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "cream_stone",
      primaryColor: "ivory linen",
      dominantHex: "#e6dfd3",
      oklch: { L: 0.88, C: 0.02, H: 85 },
      undertone: "warm",
      value: "light",
      fabric: "linen",
      careLevel: "needs_iron",
      formality: 3,
      warmth: 1,
    }),
    makeGarment({
      id: "m_polo_navy",
      name: "Navy Pique Polo",
      category: "polo_tee",
      subcategory: "pique_polo",
      colorFamily: "navy",
      primaryColor: "deep navy",
      dominantHex: "#1d2b44",
      oklch: { L: 0.27, C: 0.05, H: 255 },
      undertone: "cool",
      value: "dark",
      sleeveType: "short",
      collarType: "polo",
      formality: 2,
      warmth: 1,
    }),
    makeGarment({
      id: "m_tee_white",
      name: "White Heavyweight Tee",
      category: "polo_tee",
      subcategory: "t_shirt",
      colorFamily: "white",
      primaryColor: "white",
      dominantHex: "#f2f2f2",
      oklch: { L: 0.93, C: 0.01, H: 220 },
      sleeveType: "short",
      collarType: "crew",
      formality: 1,
      warmth: 1,
      officeFriendly: false,
    }),
    makeGarment({
      id: "m_knit_camel",
      name: "Camel Merino Crewneck",
      category: "knitwear",
      subcategory: "merino_crewneck",
      colorFamily: "tan_camel",
      primaryColor: "camel",
      dominantHex: "#b68c60",
      oklch: { L: 0.63, C: 0.08, H: 70 },
      undertone: "warm",
      value: "mid",
      fabric: "merino_wool",
      collarType: "crew",
      formality: 3,
      warmth: 3,
    }),
    makeGarment({
      id: "m_blazer_navy",
      name: "Navy Hopsack Blazer",
      category: "blazer_suit",
      subcategory: "structured_blazer",
      colorFamily: "navy",
      primaryColor: "navy",
      dominantHex: "#1c283d",
      oklch: { L: 0.26, C: 0.04, H: 255 },
      undertone: "cool",
      value: "dark",
      fabric: "wool_hopsack",
      careLevel: "dry_clean_only",
      formality: 4,
      warmth: 3,
    }),
    makeGarment({
      id: "m_overcoat_charcoal",
      name: "Charcoal Wool Overcoat",
      category: "outerwear",
      subcategory: "overcoat",
      colorFamily: "charcoal",
      primaryColor: "charcoal",
      dominantHex: "#30333a",
      oklch: { L: 0.30, C: 0.01, H: 250 },
      undertone: "neutral",
      value: "dark",
      fabric: "melton_wool",
      careLevel: "dry_clean_only",
      formality: 4,
      warmth: 5,
      rainSafe: true,
    }),
    makeGarment({
      id: "m_trousers_grey",
      name: "Mid Grey Flannel Trousers",
      category: "trousers",
      subcategory: "wool_flannel",
      colorFamily: "grey",
      primaryColor: "mid grey",
      dominantHex: "#6e737b",
      oklch: { L: 0.52, C: 0.01, H: 250 },
      undertone: "neutral",
      value: "mid",
      fabric: "wool_flannel",
      sleeveType: "na",
      collarType: "na",
      careLevel: "dry_clean_only",
      careTrack: "wool_trousers",
      formality: 4,
      warmth: 3,
    }),
    makeGarment({
      id: "m_trousers_chino",
      name: "Stone Cotton Chinos",
      category: "trousers",
      subcategory: "chinos",
      colorFamily: "cream_stone",
      primaryColor: "stone",
      dominantHex: "#c9bfa9",
      oklch: { L: 0.76, C: 0.03, H: 85 },
      undertone: "warm",
      value: "light",
      fabric: "cotton_twill",
      sleeveType: "na",
      collarType: "na",
      careLevel: "low_crease",
      careTrack: "chinos",
      formality: 3,
      warmth: 2,
    }),
    makeGarment({
      id: "m_trousers_denim",
      name: "Dark Indigo Selvedge Denim",
      category: "trousers",
      subcategory: "jeans",
      colorFamily: "navy",
      primaryColor: "dark indigo",
      dominantHex: "#1b2436",
      oklch: { L: 0.24, C: 0.04, H: 260 },
      undertone: "cool",
      value: "dark",
      fabric: "denim",
      sleeveType: "na",
      collarType: "na",
      careTrack: "denim",
      formality: 2,
      warmth: 3,
    }),
    makeGarment({
      id: "m_shoe_derby",
      name: "Black Calfskin Derbies",
      category: "footwear",
      subcategory: "leather_derby",
      colorFamily: "black",
      primaryColor: "black",
      dominantHex: "#161719",
      oklch: { L: 0.16, C: 0.005, H: 240 },
      undertone: "neutral",
      value: "dark",
      fabric: "leather",
      fitSilhouette: "na",
      sleeveType: "na",
      collarType: "na",
      careLevel: "wipe_brush",
      formality: 4,
      warmth: 2,
      rainSafe: true,
      suede: false,
    }),
    makeGarment({
      id: "m_shoe_suede",
      name: "Snuff Suede Loafers",
      category: "footwear",
      subcategory: "suede_loafer",
      colorFamily: "brown",
      primaryColor: "snuff brown",
      dominantHex: "#6f4b32",
      oklch: { L: 0.43, C: 0.07, H: 55 },
      undertone: "warm",
      value: "mid",
      fabric: "suede",
      fitSilhouette: "na",
      sleeveType: "na",
      collarType: "na",
      careLevel: "wipe_brush",
      formality: 3,
      warmth: 2,
      rainSafe: false,
      suede: true,
    }),
    makeGarment({
      id: "m_shoe_sneaker",
      name: "White Leather Sneakers",
      category: "footwear",
      subcategory: "minimal_sneaker",
      colorFamily: "white",
      primaryColor: "white",
      dominantHex: "#f1f2f0",
      oklch: { L: 0.93, C: 0.01, H: 120 },
      undertone: "neutral",
      value: "light",
      fabric: "leather",
      fitSilhouette: "na",
      sleeveType: "na",
      collarType: "na",
      careLevel: "wipe_brush",
      formality: 1,
      warmth: 2,
      rainSafe: true,
      suede: false,
      officeFriendly: false,
    }),
  ];
}

export function makeWomenswearWardrobe(): Garment[] {
  return [
    makeGarment({
      id: "w_blouse_ivory",
      name: "Ivory Silk Blouse",
      category: "shirt",
      subcategory: "silk_blouse",
      colorFamily: "cream_stone",
      primaryColor: "ivory",
      dominantHex: "#ece5d8",
      oklch: { L: 0.90, C: 0.02, H: 82 },
      undertone: "warm",
      value: "light",
      fabric: "silk",
      formality: 4,
      warmth: 1,
    }),
    makeGarment({
      id: "w_dress_black",
      name: "Black Tailored Midi Dress",
      category: "dress_jumpsuit",
      subcategory: "midi_dress",
      colorFamily: "black",
      primaryColor: "black",
      dominantHex: "#18191c",
      oklch: { L: 0.18, C: 0.005, H: 240 },
      fabric: "wool_crepe",
      sleeveType: "long",
      formality: 4,
      warmth: 3,
    }),
    makeGarment({
      id: "w_skirt_navy",
      name: "Navy Satin Midi Skirt",
      category: "skirt",
      subcategory: "midi_skirt",
      colorFamily: "navy",
      primaryColor: "navy",
      dominantHex: "#1d273b",
      oklch: { L: 0.25, C: 0.04, H: 255 },
      fabric: "satin",
      sleeveType: "na",
      collarType: "na",
      careTrack: "skirt",
      formality: 4,
      warmth: 2,
    }),
    makeGarment({
      id: "w_trousers_ecru",
      name: "Ecru Wide Wool Trousers",
      category: "trousers",
      subcategory: "wide_leg_trousers",
      colorFamily: "cream_stone",
      primaryColor: "ecru",
      dominantHex: "#e5dec9",
      oklch: { L: 0.88, C: 0.03, H: 90 },
      fabric: "wool_crepe",
      fitSilhouette: "boot_friendly_straight_wide",
      sleeveType: "na",
      collarType: "na",
      formality: 4,
      warmth: 3,
    }),
    makeGarment({
      id: "w_blazer_camel",
      name: "Camel Tailored Blazer",
      category: "blazer_suit",
      subcategory: "structured_blazer",
      colorFamily: "tan_camel",
      primaryColor: "camel",
      dominantHex: "#bd9568",
      oklch: { L: 0.66, C: 0.07, H: 72 },
      fabric: "wool_crepe",
      formality: 4,
      warmth: 3,
    }),
    makeGarment({
      id: "w_coat_black",
      name: "Black Cashmere Coat",
      category: "outerwear",
      subcategory: "overcoat",
      colorFamily: "black",
      primaryColor: "black",
      dominantHex: "#16171a",
      oklch: { L: 0.16, C: 0.005, H: 240 },
      fabric: "melton_wool",
      formality: 4,
      warmth: 5,
      rainSafe: true,
    }),
    makeGarment({
      id: "w_shoe_boot",
      name: "Black Leather Ankle Boots",
      category: "footwear",
      subcategory: "chelsea_boots",
      colorFamily: "black",
      primaryColor: "black",
      dominantHex: "#17181b",
      oklch: { L: 0.17, C: 0.005, H: 240 },
      fabric: "leather",
      fitSilhouette: "na",
      sleeveType: "na",
      collarType: "na",
      formality: 4,
      warmth: 3,
      rainSafe: true,
      suede: false,
    }),
  ];
}
