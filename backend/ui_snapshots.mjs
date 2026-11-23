#!/usr/bin/env node
// Captures screenshots of every Jobify surface (web app views, Hub views, popup, side panel and
// the on-page drawer) with realistic demo data, and records console errors per page.
//
//   node backend/ui_snapshots.mjs [--out DIR] [--port 18765] [--cdp 9341] [--only web,hub,popup,sidepanel,drawer]
//
// Use a different --port/--cdp to run next to the E2E suite. The web app only connects to the
// extension on port 18765, so other ports show its disconnected state.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const OUT = path.resolve(args.out || path.join(ROOT, ".tmp_ui_snapshots"));
const PORT = Number(args.port || 18765);
const CDP_PORT = Number(args.cdp || 9341);
const ONLY = new Set(String(args.only || "web,hub,popup,sidepanel,drawer").split(","));
const PROFILE_DIR = path.join(ROOT, `.tmp_ui_snapshots_profile_${CDP_PORT}`);
const CHROME_BIN = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium"
].find((p) => p && fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WEB_VIEWS = ["dashboard", "jobs", "autopilot", "tracker", "profile", "resume", "interview", "insider", "staffing", "inbox"];
const HUB_VIEWS = ["overview", "tracker", "jobs", "autopilot", "resume", "cover", "interview", "network", "vault"];

class Page {
  constructor(wsUrl, name) {
    this.wsUrl = wsUrl;
    this.name = name;
    this.seq = 1;
    this.pending = new Map();
    this.errors = [];
  }
  async connect({ page = true } = {}) {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails || {};
        this.errors.push(`exception: ${d.exception?.description || d.text || "unknown"}`.slice(0, 400));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.errors.push(`console.error: ${(msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ")}`.slice(0, 400));
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    await this.send("Runtime.enable");
    if (page) await this.send("Page.enable");
  }
  send(method, params = {}, timeoutMs = 20000) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e))
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeoutMs = 20000) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result?.value;
  }
  async viewport(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }
  async shot(file, { fullPage = false, maxHeight = 2800 } = {}) {
    if (fullPage) {
      const m = await this.send("Page.getLayoutMetrics");
      const h = Math.min(Math.ceil(m.cssContentSize?.height || m.contentSize.height), maxHeight);
      const w = Math.ceil(m.cssLayoutViewport?.clientWidth || 1440);
      await this.viewport(w, Math.max(h, 400));
      await sleep(250);
    }
    const r = await this.send("Page.captureScreenshot", { format: "png" }, 30000);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  }
  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

function demoApplications() {
  const now = Date.now();
  const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
  const base = (o) => ({
    location: "San Francisco, CA",
    ats: "Greenhouse",
    matchScore: 92,
    resumeUsed: `Raviteja_velanati_${o.company.replace(/\W+/g, "_")}.pdf`,
    filledCount: 18,
    elapsedSeconds: 74,
    timeline: [],
    errorFields: [],
    validationErrors: [],
    fieldsReceipt: [],
    resumeDiff: [],
    createdAt: iso(o.mins + 5),
    updatedAt: iso(o.mins),
    ...o
  });
  return [
    base({ id: "demo_1", company: "Anthropic", role: "Software Engineer, Agent Infrastructure", status: "Applied", pipelineStage: "submitted", stepLabel: "Submitted", appliedAt: iso(3), mins: 3, url: "https://job-boards.greenhouse.io/anthropic/jobs/1" }),
    base({ id: "demo_2", company: "Databricks", role: "Senior AI Platform Engineer", status: "Needs You", pipelineStage: "needs_you", stepLabel: "Answer 1 Yes/No question(s)", detail: "Please answer: “Are you open to relocating to Amsterdam?”", needsYouReason: "unanswered_questions", errorFields: [{ label: "Are you open to relocating to Amsterdam?", errorMessage: "Jobify won't guess this answer", kind: "yesno" }], ats: "Workday", mins: 12, url: "https://databricks.wd1.myworkdayjobs.com/x/job/1" }),
    base({ id: "demo_3", company: "Stripe", role: "Backend Engineer, Payments Infra", status: "In Flight", pipelineStage: "in_flight", stepLabel: "Filling 22 fields cleanly", mins: 1, ats: "Lever", url: "https://jobs.lever.co/stripe/1" }),
    base({ id: "demo_4", company: "OpenAI", role: "Research Engineer, Evaluations", status: "Technical Interview", pipelineStage: "submitted", stepLabel: "Interview", appliedAt: iso(60 * 72), mins: 60 * 30, ats: "Ashby", url: "https://jobs.ashbyhq.com/openai/1" }),
    base({ id: "demo_5", company: "Scale AI", role: "ML Infrastructure Engineer", status: "Offer", pipelineStage: "submitted", appliedAt: iso(60 * 24 * 9), mins: 60 * 24 * 2, url: "https://job-boards.greenhouse.io/scaleai/jobs/2" }),
    base({ id: "demo_6", company: "Figma", role: "Software Engineer, AI Features", status: "Failed", pipelineStage: "failed", stepLabel: "Failed", detail: "Portal navigation failed", mins: 45, url: "https://boards.greenhouse.io/figma/jobs/3" }),
    base({ id: "demo_7", company: "Perplexity", role: "Full-Stack Engineer", status: "Bookmarked", pipelineStage: "saved", stepLabel: "Bookmarked", mins: 90, ats: "Ashby", url: "https://jobs.ashbyhq.com/perplexity/2" }),
    base({ id: "demo_8", company: "Cohere", role: "Applied ML Engineer", status: "Rejected", pipelineStage: "submitted", appliedAt: iso(60 * 24 * 15), mins: 60 * 24 * 4, url: "https://jobs.lever.co/cohere/9" })
  ];
}

async function main() {
  if (!CHROME_BIN) throw new Error("Chrome not found; set CHROME_PATH");
  fs.mkdirSync(OUT, { recursive: true });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  const report = { out: OUT, pages: [] };
  const srv = spawn("python3", [path.join(ROOT, "backend/server.py")], { stdio: "ignore", env: { ...process.env, JOBIFY_PORT: String(PORT) } });
  const chrome = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--enable-unsafe-extension-debugging",
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "about:blank"
    ],
    { stdio: "ignore" }
  );
  const cdpJson = (p) => fetch(`http://127.0.0.1:${CDP_PORT}${p}`).then((r) => r.json());
  try {
    let version = null;
    for (let i = 0; i < 30 && !version?.webSocketDebuggerUrl; i++) {
      await sleep(300);
      version = await cdpJson("/json/version").catch(() => null);
    }
    const browser = new Page(version.webSocketDebuggerUrl, "browser");
    browser.ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((r) => browser.ws.addEventListener("open", r, { once: true }));
    browser.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      const p = browser.pending.get(msg.id);
      if (p) (browser.pending.delete(msg.id), msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result));
    });
    const { id: extId } = await browser.send("Extensions.loadUnpacked", { path: EXT_DIR });
    let sw = null;
    for (let i = 0; i < 30 && !sw; i++) {
      await sleep(300);
      sw = (await cdpJson("/json/list")).find((t) => t.type === "service_worker" && t.url.includes(`${extId}/background/`));
    }
    const swPage = new Page(sw.webSocketDebuggerUrl, "sw");
    await swPage.connect({ page: false });
    await swPage.eval(`(async () => {
      for (let i = 0; i < 30; i++) {
        const r = await chrome.storage.local.get("jobify_settings");
        if (r.jobify_settings) break;
        await new Promise((res) => setTimeout(res, 200));
      }
      await chrome.storage.local.set({ jobify_applications: ${JSON.stringify(demoApplications())} });
      return true;
    })()`);

    const open = async (url, name, width = 1440, height = 900) => {
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      let t = null;
      for (let i = 0; i < 20 && !t; i++) {
        await sleep(200);
        t = (await cdpJson("/json/list")).find((x) => x.id === targetId);
      }
      const page = new Page(t.webSocketDebuggerUrl, name);
      await page.connect();
      await page.viewport(width, height);
      await page.send("Page.navigate", { url });
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if ((await page.eval("document.readyState").catch(() => "")) === "complete") break;
      }
      await sleep(900);
      page.targetId = targetId;
      return page;
    };
    const record = async (page, file, opts) => {
      await page.shot(path.join(OUT, file), opts);
      report.pages.push({ file, errors: [...page.errors] });
      page.errors.length = 0;
    };
    const done = async (page) => {
      page.close();
      await browser.send("Target.closeTarget", { targetId: page.targetId }).catch(() => null);
    };

    if (ONLY.has("web")) {
      const page = await open(`http://127.0.0.1:${PORT}/`, "web");
      // The "Loading live jobs…" placeholder is also a .job-card; wait for real cards.
      for (let i = 0; i < 60; i++) {
        if (await page.eval(`document.querySelectorAll(".job-card[data-job-id]").length > 0`).catch(() => false)) break;
        await sleep(500);
      }
      for (const v of WEB_VIEWS) {
        await page.eval(`(() => { document.querySelector(".web-nav-btn[data-web-view='${v}']")?.click(); window.scrollTo(0, 0); return true; })()`);
        await sleep(1300);
        await page.viewport(1440, 900);
        await record(page, `web_${v}.png`);
        await record(page, `web_${v}_full.png`, { fullPage: true });
      }
      await page.viewport(390, 844);
      await page.eval(`(() => { document.querySelector(".web-nav-btn[data-web-view='dashboard']")?.click(); window.scrollTo(0, 0); return true; })()`);
      await sleep(1000);
      await record(page, "web_mobile_dashboard.png");
      await done(page);
    }
    if (ONLY.has("hub")) {
      for (const v of HUB_VIEWS) {
        const page = await open(`chrome-extension://${extId}/dashboard/dashboard.html#${v}`, `hub_${v}`);
        await sleep(1500);
        await record(page, `hub_${v}.png`);
        await record(page, `hub_${v}_full.png`, { fullPage: true });
        await done(page);
      }
    }
    if (ONLY.has("popup")) {
      const page = await open(`chrome-extension://${extId}/popup/popup.html`, "popup", 400, 640);
      await sleep(800);
      await record(page, "popup.png", { fullPage: true });
      await done(page);
    }
    if (ONLY.has("sidepanel")) {
      const page = await open(`chrome-extension://${extId}/sidepanel/sidepanel.html`, "sidepanel", 420, 860);
      await sleep(800);
      await record(page, "sidepanel.png", { fullPage: true });
      await done(page);
    }
    if (ONLY.has("drawer")) {
      const page = await open(`http://127.0.0.1:${PORT}/sandbox/greenhouse`, "drawer");
      await sleep(1500);
      await record(page, "drawer_pill.png");
      const tabs = await swPage.eval(`chrome.tabs.query({}).then((ts) => ts.filter((t) => (t.url || "").includes("/sandbox/greenhouse")).map((t) => t.id))`);
      if (tabs?.[0]) {
        await swPage.eval(`chrome.tabs.sendMessage(${tabs[0]}, { type: "TOGGLE_COPILOT_DRAWER", payload: { open: true, tab: "autofill" } }).catch(() => null)`);
        await sleep(1500);
        await record(page, "drawer_open.png");
      }
      await done(page);
    }
    swPage.close();
  } finally {
    chrome.kill("SIGKILL");
    srv.kill("SIGKILL");
    await sleep(300);
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  const withErrors = report.pages.filter((p) => p.errors.length);
  console.log(`Saved ${report.pages.length} screenshots to ${OUT}`);
  console.log(withErrors.length ? `Pages with console errors:\n${withErrors.map((p) => `  ${p.file}: ${p.errors.join(" | ")}`).join("\n")}` : "No console errors.");
}

main().catch((err) => {
  console.error("ui_snapshots failed:", err);
  process.exit(1);
});
