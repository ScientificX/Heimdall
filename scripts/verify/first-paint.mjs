#!/usr/bin/env node
/**
 * HD-041 opt-in first-paint audit.
 *
 * Requires a running Heimdall server backed by an isolated HEIMDALL_DATA_DIR
 * and a session cookie for a test tenant. Optionally launches Chrome/Chromium
 * and talks to it over CDP. No npm dependency and no live ./data access.
 *
 * Usage:
 *   node scripts/verify/first-paint.mjs \
 *     --base-url http://localhost:3000 \
 *     --cookie heimdall_session=<token>
 *
 * Optional: --out <report.json>, --chrome <path>, --port <debug-port>,
 *           --outfit <signatureHash> (also checks a deep-link deck route)
 *
 * Gates:
 *  1. With /api/state held in CDP the real header/nav/Today frame paints and
 *     the in-frame skeleton is present (not the full-screen boot chassis).
 *  2. A normal top-5 load requests view=boot + view=today only; no Board,
 *     Week, full snapshot or legacy slim request before the head is ready.
 *  3. Board arrives only after the view asks for it; Week after the Week tab;
 *     the full snapshot after another tab.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
}

const BASE_URL = (arg("base-url") || process.env.HEIMDALL_FIRST_PAINT_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const COOKIE = arg("cookie") || process.env.HEIMDALL_FIRST_PAINT_COOKIE || "";
const PORT = Number(arg("port") || process.env.HEIMDALL_FIRST_PAINT_PORT || 9334);
const OUT = arg("out") || "";
const CHROME = arg("chrome") || process.env.HEIMDALL_CHROME_PATH || "";
const OUTFIT = arg("outfit") || "";

if (!COOKIE) {
  console.error("first-paint: pass --cookie heimdall_session=<token> (or HEIMDALL_FIRST_PAINT_COOKIE).");
  console.error("Use an isolated HEIMDALL_DATA_DIR copy; never mint this against live ./data.");
  process.exit(2);
}

const cookieValue = COOKIE.includes("=") ? COOKIE.slice(COOKIE.indexOf("=") + 1) : COOKIE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

function findChrome() {
  const candidates = [
    CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function ensureChrome() {
  try {
    return await fetchJson(`http://127.0.0.1:${PORT}/json/version`);
  } catch {
    const chrome = findChrome();
    if (!chrome) {
      throw new Error("No Chrome found. Pass --chrome <path> or start Chrome with --remote-debugging-port.");
    }
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-first-paint-chrome-"));
    const child = spawn(
      chrome,
      [
        "--headless=new",
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "about:blank",
      ],
      { stdio: "ignore", detached: true }
    );
    child.unref();
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try {
        return await fetchJson(`http://127.0.0.1:${PORT}/json/version`);
      } catch {
        // keep waiting
      }
    }
    throw new Error("Chrome did not start listening on the debugging port.");
  }
}

async function openPage(width, height, mobile = width < 800) {
  const target = await fetchJson(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      if (!pending.has(message.id)) return;
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    for (const cb of listeners.get(message.method) || []) cb(message.params);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const on = (method, cb) => {
    const list = listeners.get(method) || [];
    list.push(cb);
    listeners.set(method, list);
  };
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 800));
    }
    return result.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setCookie", {
    name: "heimdall_session",
    value: cookieValue,
    url: BASE_URL,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
  });
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
  if (mobile) {
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  }
  return { send, evaluate, on, ws, close: () => ws.close() };
}

async function waitFor(page, expression, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await page.evaluate(expression)) return true;
    } catch {
      // navigation in flight
    }
    await sleep(100);
  }
  return false;
}

const READ_MARKS = `(() => {
  const names = [
    "heimdall:shell-painted",
    "heimdall:today-head-ready",
    "heimdall:today-board-ready",
    "heimdall:week-ready",
    "heimdall:full-ready",
  ];
  const marks = {};
  for (const name of names) {
    const entry = performance.getEntriesByName(name)[0];
    marks[name] = entry ? Math.round(entry.startTime) : null;
  }
  const fcp = performance.getEntriesByName("first-contentful-paint")[0];
  const resources = performance.getEntriesByType("resource").map((r) => ({
    name: r.name,
    initiatorType: r.initiatorType,
    startTime: r.startTime,
    encodedBodySize: r.encodedBodySize || 0,
    transferSize: r.transferSize || 0,
  }));
  return {
    marks,
    fcpMs: fcp ? Math.round(fcp.startTime) : null,
    navStart: Math.round(performance.timeOrigin),
    resources,
  };
})()`;

const HELD_SHELL = `(() => {
  const text = document.body.innerText || "";
  return {
    header: Boolean(document.querySelector("header")),
    appShell: Boolean(document.getElementById("heimdall-app-shell")),
    modeTabs: document.querySelectorAll("[data-mode-tab]").length,
    mobileOccasionTrigger: Boolean(document.querySelector("[data-mobile-occasion-trigger]")),
    skeleton: Boolean(document.querySelector("[data-today-boot-skeleton]")),
    bootChassis: text.includes("SYS.BOOT // HEIMDALL // WARDROBE ENGINE"),
    bottomNav: Boolean(document.querySelector('nav[aria-label="Primary"]')),
    shellPainted: performance.getEntriesByName("heimdall:shell-painted").length > 0,
    headReady: performance.getEntriesByName("heimdall:today-head-ready").length > 0,
    fcpMs: (() => {
      const e = performance.getEntriesByName("first-contentful-paint")[0];
      return e ? Math.round(e.startTime) : null;
    })(),
  };
})()`;

function stateRequests(resources) {
  return resources
    .map((r) => {
      try {
        const url = new URL(r.name);
        return url.pathname === "/api/state" ? url : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .map((url) => ({
      view: url.searchParams.get("view"),
      raw: url.search,
      mode: url.searchParams.get("mode"),
      outfit: url.searchParams.get("outfit"),
    }));
}

const fail = (failures, message) => {
  failures.push(message);
};

const failures = [];
const report = { baseUrl: BASE_URL, date: new Date().toISOString(), scenarios: [] };

await ensureChrome();

/* ------------------------------------------------------------------ *
 * 1) State APIs held: the real shell and in-frame skeleton must paint.
 * ------------------------------------------------------------------ */
{
  const page = await openPage(390, 844, true);
  const paused = [];
  page.on("Fetch.requestPaused", (p) => paused.push(p));
  try {
    await page.send("Fetch.enable", {
      patterns: [{ urlPattern: "*api/state*", requestStage: "Request" }],
    });
    await page.send("Page.navigate", { url: `${BASE_URL}/` });
    for (let i = 0; i < 80 && paused.length === 0; i++) await sleep(100);
    const painted = await waitFor(
      page,
      'Boolean(document.querySelector("[data-today-boot-skeleton]")) && performance.getEntriesByName("heimdall:shell-painted").length > 0',
      10000
    );
    await sleep(250);
    const shell = await page.evaluate(HELD_SHELL);
    report.scenarios.push({ name: "held-state-shell", pausedStateRequests: paused.length, ...shell });
    if (!painted) fail(failures, "held state: shell/skeleton did not paint while /api/state was paused");
    if (!shell.header) fail(failures, "held state: real header missing");
    if (!shell.appShell) fail(failures, "held state: app shell missing");
    if (shell.modeTabs !== 5 && !shell.mobileOccasionTrigger)
      fail(
        failures,
        `held state: expected 5 mode tabs or mobile occasion trigger, got modeTabs=${shell.modeTabs}`
      );
    if (!shell.skeleton) fail(failures, "held state: in-frame boot skeleton missing");
    if (shell.bootChassis) fail(failures, "held state: full-screen boot chassis is still the page gate");
    if (!shell.bottomNav) fail(failures, "held state: bottom nav missing");
    if (shell.fcpMs === null) fail(failures, "held state: no first-contentful-paint entry");
    if (shell.headReady) fail(failures, "held state: Today head became ready while state APIs were paused");
    if (paused.length < 1) fail(failures, "held state: expected at least one paused /api/state request");

    // Release the held requests and verify the skeleton hands off.
    for (const p of paused) {
      await page.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
    }
    await page.send("Fetch.disable").catch(() => {});
    const released = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:today-head-ready").length > 0',
      20000
    );
    if (!released) fail(failures, "held state: Today head did not resolve after releasing /api/state");
    await sleep(200);
    const after = await page.evaluate(READ_MARKS);
    report.scenarios.push({
      name: "held-state-released",
      marks: after.marks,
      stateRequests: stateRequests(after.resources),
    });
  } finally {
    page.close();
  }
}

/* ------------------------------------------------------------------ *
 * 2) Normal top-5 load: boot + today only, then board/week/full on intent.
 * ------------------------------------------------------------------ */
const VIEWPORTS = [
  { name: "mobile-390x844", width: 390, height: 844, mobile: true },
  { name: "desktop-1440x900", width: 1440, height: 900, mobile: false },
];

for (const viewport of VIEWPORTS) {
  const page = await openPage(viewport.width, viewport.height, viewport.mobile);
  try {
    await page.send("Page.navigate", { url: `${BASE_URL}/` });
    const headReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:today-head-ready").length > 0',
      25000
    );
    await sleep(250);
    const timing = await page.evaluate(READ_MARKS);
    const beforeHeadRequests = stateRequests(timing.resources);
    const headMark = timing.marks["heimdall:today-head-ready"];
    const jsBeforeHead = timing.resources
      .filter((r) => /\/_next\/static\/.*\.js(\?|$)/.test(r.name) && r.startTime <= (headMark ?? 0))
      .reduce((sum, r) => sum + r.encodedBodySize, 0);

    report.scenarios.push({
      name: `top5-${viewport.name}`,
      marks: timing.marks,
      fcpMs: timing.fcpMs,
      jsEncodedBytesBeforeHead: jsBeforeHead,
      stateRequests: beforeHeadRequests,
    });

    if (!headReady) fail(failures, `${viewport.name}: today-head mark not reached`);
    const views = beforeHeadRequests.map((r) => r.view);
    if (!views.includes("boot")) fail(failures, `${viewport.name}: boot view not requested`);
    if (!views.includes("today")) fail(failures, `${viewport.name}: today view not requested`);
    if (views.includes("board")) fail(failures, `${viewport.name}: Board requested on Top-5 boot`);
    if (views.includes("week")) fail(failures, `${viewport.name}: Week requested on Top-5 boot`);
    if (views.includes("full")) fail(failures, `${viewport.name}: full snapshot requested on Top-5 boot`);
    if (beforeHeadRequests.some((r) => r.raw.includes("slim=1")))
      fail(failures, `${viewport.name}: legacy slim request used on initial boot`);
    if (timing.fcpMs === null) fail(failures, `${viewport.name}: no first-contentful-paint entry`);

    // Deck / Board: board request is allowed only after explicit board intent
    // (CYCLE tab on desktop, or Occasion & Board Filter trigger on HD-047 mobile).
    const clickedDeck = await page.evaluate(`(() => {
      const mobileOccasion = document.querySelector("button[data-mobile-occasion-trigger]");
      if (mobileOccasion) {
        mobileOccasion.click();
        return "mobile-occasion";
      }
      const btns = [...document.querySelectorAll("button[role=tab]")];
      const b = btns.find((el) => /CYCLE/i.test(el.textContent || ""));
      if (!b) return "";
      b.click();
      return "desktop-cycle";
    })()`);
    if (!clickedDeck)
      fail(failures, `${viewport.name}: could not find CYCLE view tab or mobile occasion trigger`);
    const boardReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:today-board-ready").length > 0',
      20000
    );
    if (!boardReady) fail(failures, `${viewport.name}: board did not resolve after board intent`);
    if (clickedDeck === "mobile-occasion") {
      await sleep(150);
      await page.evaluate(`(() => {
        document.querySelector('button[aria-label="Close occasion and filter sheet"]')?.click();
      })()`);
      await sleep(250);
    }
    await sleep(200);
    const afterBoard = await page.evaluate(READ_MARKS);
    const boardViews = stateRequests(afterBoard.resources).map((r) => r.view);
    if (!boardViews.includes("board")) fail(failures, `${viewport.name}: no board request after Deck`);
    if (!afterBoard.marks["heimdall:today-head-ready"])
      fail(failures, `${viewport.name}: Today head mark disappeared`);

    // Week tab: week request only after opening 5-DAY (desktop) or PLAN (mobile).
    const clickedWeek = await page.evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) =>
        /5-DAY|\\bPLAN\\b/i.test(el.textContent || "")
      );
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!clickedWeek) fail(failures, `${viewport.name}: could not find 5-DAY / PLAN tab`);
    const weekReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:week-ready").length > 0',
      25000
    );
    if (!weekReady) fail(failures, `${viewport.name}: week did not resolve after opening 5-DAY`);
    await sleep(200);
    const afterWeek = await page.evaluate(READ_MARKS);
    const weekViews = stateRequests(afterWeek.resources).map((r) => r.view);
    if (!weekViews.includes("week")) fail(failures, `${viewport.name}: no week request after 5-DAY`);
    if (stateRequests(afterBoard.resources).some((r) => r.view === "week"))
      fail(failures, `${viewport.name}: week requested before the Week tab was opened`);

    // Closet tab: full snapshot only after opening it.
    const clickedCloset = await page.evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => /CLOSET/i.test(el.textContent || ""));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!clickedCloset) fail(failures, `${viewport.name}: could not find CLOSET tab`);
    const fullReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:full-ready").length > 0',
      20000
    );
    if (!fullReady) fail(failures, `${viewport.name}: full snapshot did not resolve after opening CLOSET`);
    const afterFull = await page.evaluate(READ_MARKS);
    const fullViews = stateRequests(afterFull.resources).map((r) => r.view);
    if (!fullViews.includes("full")) fail(failures, `${viewport.name}: no full request after CLOSET`);
    if (stateRequests(afterWeek.resources).some((r) => r.view === "full"))
      fail(failures, `${viewport.name}: full snapshot requested before a non-Today tab opened`);
    report.scenarios.push({
      name: `navigation-${viewport.name}`,
      marks: afterFull.marks,
      finalStateViews: fullViews,
    });
  } finally {
    page.close();
  }
}

/* ------------------------------------------------------------------ *
 * 3) Explicit Deck route: Board only (never a Top-5 head request).
 * ------------------------------------------------------------------ */
{
  const page = await openPage(390, 844, true);
  try {
    await page.send("Page.navigate", { url: `${BASE_URL}/?view=deck` });
    const boardReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:today-board-ready").length > 0',
      25000
    );
    await sleep(200);
    const timing = await page.evaluate(READ_MARKS);
    const requests = stateRequests(timing.resources);
    report.scenarios.push({
      name: "explicit-deck",
      marks: timing.marks,
      stateRequests: requests,
    });
    if (!boardReady) fail(failures, "explicit deck: board did not resolve");
    if (!requests.some((r) => r.view === "board")) fail(failures, "explicit deck: no board request");
    if (requests.some((r) => r.view === "week")) fail(failures, "explicit deck: week requested");
    if (requests.some((r) => r.view === "full")) fail(failures, "explicit deck: full requested");
  } finally {
    page.close();
  }
}

if (OUTFIT) {
  const page = await openPage(390, 844, true);
  try {
    await page.send("Page.navigate", {
      url: `${BASE_URL}/?outfit=${encodeURIComponent(OUTFIT)}`,
    });
    const boardReady = await waitFor(
      page,
      'performance.getEntriesByName("heimdall:today-board-ready").length > 0',
      25000
    );
    await sleep(200);
    const timing = await page.evaluate(READ_MARKS);
    const requests = stateRequests(timing.resources);
    const deck = await page.evaluate(`({
      text: document.body.innerText.slice(0, 4000),
      hasNotFound: /NOT FOUND|not_found/i.test(document.body.innerText || ""),
    })`);
    report.scenarios.push({ name: "deep-link", marks: timing.marks, stateRequests: requests, deck });
    if (!boardReady) fail(failures, "deep link: board did not resolve");
    if (!requests.some((r) => r.view === "board" && r.outfit === OUTFIT))
      fail(failures, "deep link: board request did not carry the outfit hash");
    if (deck.hasNotFound) fail(failures, "deep link: reported not found from a five-item head");
  } finally {
    page.close();
  }
}

if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify({ ...report, failures }, null, 2));
}
console.log(
  JSON.stringify(
    {
      baseUrl: BASE_URL,
      scenarios: report.scenarios.map((s) => s.name),
      failures,
    },
    null,
    2
  )
);
if (failures.length) {
  console.error(`\nfirst-paint: ${failures.length} failure(s).`);
  process.exit(1);
}
console.log(
  "first-paint: PASS (shell paints with state held; boot+today only on Top-5; Board/Week/full on intent)."
);
