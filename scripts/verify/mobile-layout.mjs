#!/usr/bin/env node
/**
 * HD-040 opt-in mobile layout audit.
 *
 * Needs a running Heimdall server backed by an isolated HEIMDALL_DATA_DIR copy
 * and a session cookie for a test tenant. It optionally launches the system
 * Chrome/Chromium and talks to it over the DevTools Protocol. No npm dependency
 * and no live ./data access.
 *
 * Usage:
 *   node scripts/verify/mobile-layout.mjs \
 *     --base-url http://localhost:3000 \
 *     --cookie heimdall_session=<token>
 *
 * Optional: --chrome <path>, --port <debug-port>, --out <report.json>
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

const BASE_URL = (arg("base-url") || process.env.HEIMDALL_MOBILE_AUDIT_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const COOKIE = arg("cookie") || process.env.HEIMDALL_MOBILE_AUDIT_COOKIE || "";
const PORT = Number(arg("port") || process.env.HEIMDALL_MOBILE_AUDIT_PORT || 9333);
const OUT = arg("out") || "";
const CHROME = arg("chrome") || process.env.HEIMDALL_CHROME_PATH || "";

if (!COOKIE) {
  console.error("mobile-layout: pass --cookie heimdall_session=<token> (or HEIMDALL_MOBILE_AUDIT_COOKIE).");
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
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-mobile-chrome-"));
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

async function openPage(width, height) {
  const target = await fetchJson(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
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
    deviceScaleFactor: 2,
    mobile: true,
    screenWidth: width,
    screenHeight: height,
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  return { send, evaluate, ws };
}

async function load(page, width, height, url) {
  await page.send("Page.navigate", { url });
  await sleep(500);
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    try {
      const ready = await page.evaluate(
        'Boolean(document.querySelector("main")) && !document.body.innerText.includes("BOOT SEQ //") && !document.body.innerText.includes("SYS.BOOT // HEIMDALL // WARDROBE ENGINE")'
      );
      if (ready) break;
    } catch {
      // navigation in flight
    }
  }
  await sleep(800);
  await page.evaluate(
    'document.querySelectorAll("nextjs-portal").forEach((el) => el.remove()); document.querySelectorAll("button[aria-label=\\"Dismiss notification\\"]").forEach((b) => b.click());'
  );
  await sleep(250);
}

const AUDIT_EXPRESSION = `(() => {
  const vw = window.innerWidth;
  const visible = (el) => el.getClientRects().length > 0;
  const inScroller = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (["auto", "scroll"].includes(cs.overflowX)) return true;
    }
    return false;
  };
  const interactive = [...document.querySelectorAll("button, a, select, input, textarea, [role='button']")].filter(visible);
  const overflow = interactive
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return !inScroller(el) && (r.right > vw + 1 || r.left < -1);
    })
    .slice(0, 20)
    .map((el) => ({ tag: el.tagName, text: (el.textContent || "").trim().slice(0, 50), right: Math.round(el.getBoundingClientRect().right) }));
  const tiny = interactive
    .filter((el) => !["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName))
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width < 24 || r.height < 24;
    })
    .slice(0, 20)
    .map((el) => ({ tag: el.tagName, text: (el.textContent || "").trim().slice(0, 40), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) }));
  const zoomInputs = [...document.querySelectorAll("input, select, textarea")]
    .filter((el) => {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (["range", "checkbox", "radio"].includes(type)) return false;
      return visible(el) && parseFloat(getComputedStyle(el).fontSize) < 16;
    })
    .slice(0, 20)
    .map((el) => ({ tag: el.tagName, fontSize: getComputedStyle(el).fontSize }));
  const main = document.querySelector("main");
  const activeNav = document.querySelector('nav[aria-label="Primary"] [aria-current="page"]');
  const navButtons = [...document.querySelectorAll('nav[aria-label="Primary"] button')].filter(visible);
  const wearButtons = [...document.querySelectorAll("button")]
    .filter(visible)
    .filter((el) => /WEAR TODAY/i.test(el.textContent || ""));
  return {
    title: document.title,
    width: vw,
    innerWidth: window.innerWidth,
    docWidth: document.documentElement.scrollWidth,
    mainWidth: main ? main.scrollWidth : 0,
    mainClientWidth: main ? main.clientWidth : 0,
    mainScrollHeight: main ? main.scrollHeight : 0,
    mainClientHeight: main ? main.clientHeight : 0,
    overflow,
    tiny,
    zoomInputs,
    navButtonsCount: navButtons.length,
    activeBottomNav: Boolean(activeNav),
    sysBreadcrumb: Boolean(document.querySelector("[data-mobile-sys-breadcrumb]")),
    sysTrigger: Boolean(document.querySelector("button[data-mobile-sys-trigger]")),
    occasionTrigger: Boolean(document.querySelector("button[data-mobile-occasion-trigger]")),
    dossierTrigger: Boolean(document.querySelector("button[data-mobile-dossier-trigger]")),
    visibleWearButtons: wearButtons.length,
  };
})()`;

const VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
];
const PRIMARY_TABS = new Set(["today", "week", "laundry", "closet"]);
const TABS = ["today", "week", "laundry", "closet", "queues", "config"];
const failures = [];
const report = [];

async function verifySheetContract(page, prefix, label, triggerSelector, dialogLabelId, extraCheck = null) {
  const clicked = await page.evaluate(
    `(() => { const b=document.querySelector(${JSON.stringify(triggerSelector)}); if(!b) return false; b.click(); return true; })()`
  );
  await sleep(450);
  const dialog = await page.evaluate(
    `(() => {
      const d = document.querySelector('[role="dialog"][aria-labelledby=${JSON.stringify(dialogLabelId)}]');
      return {
        open: !!d,
        inDialog: d ? d.contains(document.activeElement) : false,
        inert: !!document.getElementById("heimdall-app-shell")?.inert,
        mainLocked: document.querySelector("main")?.style.overflow === "hidden",
        modeTabs: d ? d.querySelectorAll("[data-mode-tab]").length : 0,
      };
    })()`
  );
  if (!clicked || !dialog.open || !dialog.inDialog || !dialog.inert || !dialog.mainLocked) {
    failures.push(`${prefix}: ${label} dialog contract failed ${JSON.stringify(dialog)}`);
  }
  if (extraCheck) extraCheck(dialog);
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await sleep(350);
  const closed = await page.evaluate(
    `!document.querySelector('[role="dialog"][aria-labelledby=${JSON.stringify(dialogLabelId)}]') && !document.getElementById("heimdall-app-shell")?.inert`
  );
  if (!closed) failures.push(`${prefix}: Escape did not close ${label} / restore inert`);
}

await ensureChrome();

for (const viewport of VIEWPORTS) {
  for (const tab of TABS) {
    const page = await openPage(viewport.width, viewport.height);
    try {
      await load(page, viewport.width, viewport.height, `${BASE_URL}/?tab=${tab}`);
      const result = await page.evaluate(AUDIT_EXPRESSION);
      report.push({ viewport, tab, ...result });
      const prefix = `${viewport.width}px ${tab}`;
      if (result.docWidth > result.innerWidth + 1)
        failures.push(`${prefix}: document scrollWidth ${result.docWidth} > ${result.innerWidth}`);
      if (result.mainWidth > result.mainClientWidth + 1)
        failures.push(`${prefix}: main scrollWidth ${result.mainWidth} > ${result.mainClientWidth}`);
      if (result.overflow.length)
        failures.push(`${prefix}: ${result.overflow.length} clipped interactive control(s)`);
      if (result.tiny.length)
        failures.push(`${prefix}: ${result.tiny.length} control(s) below 24x24`);
      if (result.zoomInputs.length)
        failures.push(`${prefix}: ${result.zoomInputs.length} input(s) below 16px`);
      if (result.navButtonsCount !== 4)
        failures.push(`${prefix}: expected 4 daily bottom-nav buttons, got ${result.navButtonsCount}`);
      if (PRIMARY_TABS.has(tab) && !result.activeBottomNav)
        failures.push(`${prefix}: no aria-current on 4-tab bottom nav`);
      if (!PRIMARY_TABS.has(tab) && !result.sysBreadcrumb)
        failures.push(`${prefix}: missing SYS // breadcrumb on secondary destination`);

      if (tab === "today") {
        if (result.mainScrollHeight > result.mainClientHeight + 1) {
          failures.push(
            `${prefix}: Today Contact-Sheet Stage must be zero-scroll (scrollHeight ${result.mainScrollHeight} > clientHeight ${result.mainClientHeight})`
          );
        }
        if (result.visibleWearButtons > 1) {
          failures.push(
            `${prefix}: expected at most 1 visible WEAR TODAY button, got ${result.visibleWearButtons}`
          );
        }
        if (!result.sysTrigger) failures.push(`${prefix}: SYS trigger missing`);
        if (!result.occasionTrigger) failures.push(`${prefix}: Occasion trigger missing`);

        await verifySheetContract(
          page,
          prefix,
          "SYS menu",
          "button[data-mobile-sys-trigger]",
          "mobile-menu-title"
        );
        await verifySheetContract(
          page,
          prefix,
          "Occasion sheet",
          "button[data-mobile-occasion-trigger]",
          "mobile-occasion-title",
          (dialog) => {
            if (dialog.modeTabs !== 5) {
              failures.push(`${prefix}: expected 5 occasion tabs in sheet, got ${dialog.modeTabs}`);
            }
          }
        );
        if (result.dossierTrigger) {
          await verifySheetContract(
            page,
            prefix,
            "Outfit Dossier sheet",
            "button[data-mobile-dossier-trigger]",
            "mobile-dossier-title"
          );
        }
      }
    } finally {
      page.ws.close();
    }
  }
}

if (OUT) fs.writeFileSync(OUT, JSON.stringify({ baseUrl: BASE_URL, report, failures }, null, 2));
console.log(JSON.stringify({ viewports: VIEWPORTS.length, tabs: TABS.length, failures }, null, 2));
if (failures.length) {
  console.error(`\nmobile-layout: ${failures.length} failure(s).`);
  process.exit(1);
}
console.log("mobile-layout: PASS (no overflow, clipped controls, sub-24px targets or <16px form fields).");
