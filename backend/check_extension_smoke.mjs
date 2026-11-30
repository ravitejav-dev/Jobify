#!/usr/bin/env node
// Loads the unpacked extension in a clean Chrome profile and checks every surface against
// local pages only. It never opens a live career site and never submits anything.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AUDIT } from "./ui_audit.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_EXT = path.join(ROOT, "extension");
const EXT_COPY = path.join(ROOT, ".tmp_smoke_extension");
const PROFILE = path.join(ROOT, ".tmp_chrome_smoke");
const CDP_PORT = 9343;
const PAGE_PORT = 18779;
const SERVER_PORT = 18778;
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"]
  .filter(Boolean)
  .find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) { this.url = url; this.id = 1; this.pending = new Map(); this.problems = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = no; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method === "Runtime.executionContextCreated" && m.params.context?.name === "Jobify") this.contentScripts = true;
      if (m.method === "Runtime.exceptionThrown") {
        const d = m.params.exceptionDetails;
        this.problems.push(`exception: ${d.exception?.description || d.text}`.slice(0, 300));
      }
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        this.problems.push(`console.error: ${m.params.args.map((a) => a.value || a.description || "").join(" ")}`.slice(0, 300));
      }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? p.no(new Error(JSON.stringify(m.error))) : p.ok(m.result);
      }
    };
    return this;
  }
  send(method, params = {}, ms = 20000) {
    const id = this.id++;
    return new Promise((ok, no) => {
      const t = setTimeout(() => { this.pending.delete(id); no(new Error(`timeout ${method}`)); }, ms);
      this.pending.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, no: (e) => { clearTimeout(t); no(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, ms = 25000) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* socket already closed */ } }
}

const targets = () => fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
async function openTab(url) {
  const t = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" }).then((r) => r.json());
  const c = await new Cdp(t.webSocketDebuggerUrl).connect();
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  c.targetId = t.id;
  return c;
}
const closeTab = async (c) => { c.close(); await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${c.targetId}`).catch(() => null); };

async function main() {
  if (!CHROME) throw new Error("Chrome not found. Set CHROME_PATH.");
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.rmSync(EXT_COPY, { recursive: true, force: true });
  fs.cpSync(SOURCE_EXT, EXT_COPY, { recursive: true, filter: (s) => path.basename(s) !== "local_secrets.json" });
  const plain = http.createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Plain page</title><h1>Not a job site</h1><p>Plain page.</p>");
  }).listen(PAGE_PORT, "127.0.0.1");
  const server = spawn("python3", [path.join(ROOT, "backend/server.py")], { stdio: "ignore", env: { ...process.env, JOBIFY_PORT: String(SERVER_PORT) } });
  const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--host-resolver-rules=MAP jobify-plain.test 127.0.0.1", "--enable-unsafe-extension-debugging", `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${CDP_PORT}`, "about:blank"], { stdio: "ignore" });
  const report = { surfaces: {}, plainPage: {}, atsPage: {}, serviceWorkerRestart: {}, jobs: {}, problems: [] };
  try {
    let version;
    for (let i = 0; i < 30 && !version; i++) {
      await sleep(300);
      version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json()).catch(() => null);
    }
    const browser = await new Cdp(version.webSocketDebuggerUrl).connect();
    const { id: extId } = await browser.send("Extensions.loadUnpacked", { path: EXT_COPY });
    const swUrl = `chrome-extension://${extId}/background/service_worker.js`;
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      if ((await targets()).some((t) => t.type === "service_worker" && t.url === swUrl)) break;
    }
    for (const [name, rel] of [["popup", "popup/popup.html"], ["sidepanel", "sidepanel/sidepanel.html"], ["hub", "hub/index.html"]]) {
      const c = await openTab(`chrome-extension://${extId}/${rel}`);
      await sleep(2500);
      const info = await c.eval(`({ title: document.title, textLength: document.body.innerText.length, overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
      report.surfaces[name] = { ...info, problems: c.problems };
      await closeTab(c);
    }
    report.ui = [];
    const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
    if (shots) fs.mkdirSync(shots, { recursive: true });
    for (const [name, rel, sizes, views] of [
      ["popup", "popup/popup.html", [[360, 620]], [null]],
      ["sidepanel", "sidepanel/sidepanel.html", [[360, 780], [768, 1024]], [null]],
      ["hub", "hub/index.html", [[360, 780], [768, 1024], [1440, 900], [1920, 1080]], ["today", "jobs", "queue", "tracker", "review", "resume", "interview", "network", "profile", "portals", "sources", "settings"]]
    ]) {
      const c = await openTab(`chrome-extension://${extId}/${rel}`);
      await sleep(1200);
      if (name === "hub") {
        // Throwaway test profile: seed sample portal rows so the Connected portals table is audited, not just its empty state.
        const at = new Date().toISOString();
        await c.eval(`chrome.storage.local.set({ jobify_portal_accounts_v1: {
          "sample.wd1.myworkdayjobs.com": { host: "sample.wd1.myworkdayjobs.com", ats: "Workday", status: "captcha", hasAccount: false, companies: ["Sample Co"], lastUrl: "https://sample.wd1.myworkdayjobs.com/External", lastEventAt: ${JSON.stringify(at)} },
          "job-boards.greenhouse.io": { host: "job-boards.greenhouse.io", ats: "Greenhouse", status: "guest", hasAccount: false, companies: ["Example Labs"], lastUrl: "https://job-boards.greenhouse.io/example", lastEventAt: ${JSON.stringify(at)} }
        } }).then(() => location.reload())`);
        await sleep(1800);
      }
      for (const theme of ["light", "dark"]) {
        await c.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
        await sleep(300);
        for (const [width, height] of sizes) {
          await c.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
          for (const view of views) {
            if (view && name === "hub") { await c.eval(`location.hash = "#/${view}"`); await sleep(view === "jobs" ? 700 : 300); }
            else if (view) { await c.eval(`document.querySelector('#main-nav [data-view="${view}"]')?.click()`); await sleep(view === "jobs" ? 500 : 260); } else await sleep(250);
            const audit = await c.eval(AUDIT);
            report.ui.push({ surface: name, view, width, theme, overflow: audit.overflow, issues: audit.issues });
            if (shots && (!view || ["overview", "jobs", "tracker", "today", "portals"].includes(view)) && [360, 1440].includes(width)) {
              const shot = await c.send("Page.captureScreenshot", { format: "png" });
              fs.writeFileSync(path.join(shots, `${name}-${view || "main"}-${width}-${theme}.png`), Buffer.from(shot.data, "base64"));
            }
          }
        }
      }
      report.problems.push(...c.problems.slice(0, 2).map((item) => `${name}: ${item}`));
      await closeTab(c);
    }
    const page = await openTab(`http://jobify-plain.test:${PAGE_PORT}/plain`);
    await page.send("Performance.enable");
    await sleep(2500);
    const metrics = Object.fromEntries((await page.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    report.plainPage = {
      widgetInjected: await page.eval(`Boolean(document.getElementById("jobify-copilot-host"))`),
      contentScriptsLoaded: Boolean(page.contentScripts),
      scriptMs: Math.round((metrics.ScriptDuration || 0) * 1000),
      heapMb: Number(((metrics.JSHeapUsedSize || 0) / 1048576).toFixed(1)),
      problems: page.problems
    };
    await closeTab(page);
    const ats = await openTab(`http://127.0.0.1:${SERVER_PORT}/sandbox/greenhouse`);
    await sleep(3000);
    report.atsPage = { widgetInjected: await ats.eval(`Boolean(document.getElementById("jobify-copilot-host"))`), problems: ats.problems };
    await closeTab(ats);
    const ctl = await openTab(`chrome-extension://${extId}/popup/popup.html`);
    await sleep(800);
    await ctl.send("ServiceWorker.enable");
    await ctl.send("ServiceWorker.stopAllWorkers");
    await sleep(1200);
    const stopped = !(await targets()).some((t) => t.type === "service_worker" && t.url === swUrl);
    const wake = await ctl.eval(`chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_STATUS" }).then((r) => ({ ok: true, hasStatus: Boolean(r?.status) }), (e) => ({ ok: false, error: e.message }))`);
    report.serviceWorkerRestart = { stopped, wake };
    const jobs = await ctl.eval(`chrome.runtime.sendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: { forceRefresh: true, limit: 1000 } }).then((r) => {
      const list = r?.jobs || [];
      return { total: list.length, h1bTrue: list.filter((j) => j.h1bSponsor === true).length, seeded: list.filter((j) => j.seeded).length, error: r?.error || null };
    })`, 60000);
    report.jobs = jobs;
    // The common visa filter set on the Hub's Browse jobs: either matching jobs or an explanation
    // with one-click ways to widen the search.
    const hub = await openTab(`chrome-extension://${extId}/hub/index.html#/jobs`);
    await sleep(1500);
    report.hubFilters = await hub.eval(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !document.querySelector(".jcard[data-job], .empty"); i++) await wait(150);
      const pick = async (name, value) => {
        const el = document.querySelector("input[name='" + name + "'][value='" + value + "']");
        if (!el) return false;
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        await wait(900);
        return true;
      };
      const applied = [await pick("maxHoursAgo", "24"), await pick("experienceRange", "2-3"), await pick("workMode", "ALL")];
      const visa = document.querySelector("[data-toggle-visa]");
      if (visa && visa.getAttribute("aria-pressed") !== "true") { visa.click(); await wait(900); }
      return {
        filtersApplied: applied.slice(0, 2).every(Boolean) && document.querySelector("[data-toggle-visa]")?.getAttribute("aria-pressed") === "true",
        activeChips: document.querySelectorAll(".fchip.on").length,
        cards: document.querySelectorAll(".jcard[data-job]").length,
        explained: Boolean(document.querySelector(".empty")),
        dropButtons: document.querySelectorAll("[data-drop-filter]").length
      };
    })()`, 30000);
    await hub.eval(`localStorage.removeItem("jobify.filters")`).catch(() => null);
    if (!report.hubFilters.filtersApplied || report.hubFilters.activeChips < 2) report.problems.push(`Hub filters: could not apply the visa filter set ${JSON.stringify(report.hubFilters)}`);
    if (!report.hubFilters.cards && !report.hubFilters.dropButtons) report.problems.push("Hub filters: no jobs and no explanation for the common visa filter set");
    await closeTab(hub);
    report.sources = await ctl.eval(`chrome.runtime.sendMessage({ type: "GET_JOB_FEED_HEALTH" }).then((r) => r.summary)`, 30000);
    if (report.sources.sources && report.sources.healthy / report.sources.sources < 0.8) report.problems.push(`job sources: ${JSON.stringify(report.sources.failed.slice(0, 3))}`);
    if (jobs.h1bTrue > 0 && !jobs.total) report.problems.push("job feed returned invalid sponsorship data");
    ctl.close();
    browser.close();
  } finally {
    chrome.kill("SIGKILL");
    server.kill("SIGKILL");
    plain.close();
  }
  for (const [name, s] of Object.entries(report.surfaces)) {
    if (s.problems.length) report.problems.push(`${name}: ${s.problems[0]}`);
    if (!s.textLength) report.problems.push(`${name}: rendered no text`);
  }
  if (report.plainPage.problems.length) report.problems.push(`plain page: ${report.plainPage.problems[0]}`);
  if (report.atsPage.problems.length) report.problems.push(`ATS page: ${report.atsPage.problems[0]}`);
  if (!report.atsPage.widgetInjected) report.problems.push("ATS page: widget missing");
  if (report.plainPage.contentScriptsLoaded) report.problems.push("plain page: content scripts were injected");
  if (!report.serviceWorkerRestart.stopped) report.problems.push("service worker did not stop");
  if (!report.serviceWorkerRestart.wake?.ok) report.problems.push("service worker did not answer after restart");
  const failingUi = report.ui.filter((item) => item.overflow > 1 || item.issues.length);
  for (const item of failingUi.slice(0, 40)) report.problems.push(`${item.surface}/${item.view || "main"}@${item.width}/${item.theme}: overflow ${item.overflow}; ${item.issues.slice(0, 3).map((i) => `${i.rule} ${i.node} ${i.detail}`).join(" | ")}`);
  report.uiChecks = report.ui.length;
  report.uiFailing = failingUi.length;
  delete report.ui;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.problems.length ? 1 : 0);
}
main().catch((err) => { console.error(err); process.exit(2); });
