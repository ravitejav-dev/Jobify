#!/usr/bin/env node
// Audits the local web app in Chrome at required sizes and themes. It reads public job data
// through the local proxy, stays on localhost, and never opens an application page.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AUDIT } from "./ui_audit.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, ".tmp_web_quality"));
const PORT = 18781;
const CDP = 9345;
const PROFILE = path.join(ROOT, ".tmp_chrome_web_quality");
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find((p) => fs.existsSync(p));
const ROUTES = ["overview", "today", "jobs", "queue", "tracker", "network", "profile", "resume", "interview", "agencies", "review", "sources", "settings"];
const SIZES = [[360, 780], [768, 1024], [1440, 900], [1920, 1080]];
const THEMES = ["light", "dark"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) { this.url = url; this.id = 1; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = no; });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === "Runtime.exceptionThrown") this.errors.push((msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text).slice(0, 240));
      if (msg.id && this.pending.has(msg.id)) { const p = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? p.no(new Error(msg.error.message)) : p.ok(msg.result); }
    };
    return this;
  }
  send(method, params = {}, timeout = 30000) { const id = this.id++; return new Promise((ok, no) => { const t = setTimeout(() => no(new Error(`timeout ${method}`)), timeout); this.pending.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, no }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression, timeout = 30000) { const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeout); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; }
}

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const server = spawn("python3", [path.join(ROOT, "backend/server.py")], { stdio: "ignore", env: { ...process.env, JOBIFY_PORT: String(PORT) } });
const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${CDP}`, "about:blank"], { stdio: "ignore" });
const results = [];
let code = 0;
try {
  await sleep(1200);
  let target;
  for (let i = 0; i < 30 && !target; i++) { await sleep(250); target = (await fetch(`http://127.0.0.1:${CDP}/json/list`).then((r) => r.json()).catch(() => [])).find((t) => t.type === "page"); }
  const page = await new Cdp(target.webSocketDebuggerUrl).connect();
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await page.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/jobs` });
  let jobs = 0;
  // Wait for initial live feed to finish, or proceed once >= 40 live cards have streamed in after 25s across 600+ boards.
  for (let i = 0; i < 360 && !jobs; i++) {
    await sleep(500);
    jobs = await page.eval(`(() => { const n = document.querySelectorAll(".jcard[data-job]").length; return (!document.querySelector(".progress") || (${i} >= 50 && n >= 40)) ? n : 0; })()`).catch(() => 0);
  }
  if (!jobs) throw new Error("Web app loaded no live jobs");
  for (const theme of THEMES) {
    await page.eval(`localStorage.setItem("jobify.theme", ${JSON.stringify(theme)}); document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const [width, height] of SIZES) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      for (const route of ROUTES) {
        await page.eval(`location.hash = "#/${route}"`);
        await sleep(180);
        if (route === "jobs" && width >= 1100) { await page.eval(`document.querySelector("[data-open]")?.click()`); await sleep(900); const drawerAudit = await page.eval(AUDIT); results.push({ route: "job-drawer", width, theme, overflow: drawerAudit.overflow, issues: drawerAudit.issues }); await page.eval(`document.getElementById("modal")?.close()`); }
        const audit = await page.eval(AUDIT);
        results.push({ route, width, theme, overflow: audit.overflow, issues: audit.issues });
        if (route === "overview" || route === "jobs" || route === "sources" || width === 1440) {
          const shot = await page.send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(path.join(OUT, `${route}-${width}-${theme}.png`), Buffer.from(shot.data, "base64"));
        }
      }
    }
  }
  const bad = results.filter((item) => item.overflow > 1 || item.issues.length);
  const rules = {};
  for (const item of results) for (const issue of item.issues) rules[issue.rule] = (rules[issue.rule] || 0) + 1;
  console.log(JSON.stringify({ checks: results.length, failingChecks: bad.length, overflow: results.filter((r) => r.overflow > 1).map((r) => `${r.route}@${r.width}:${r.overflow}`), rules, exceptions: page.errors.slice(0, 5), samples: bad.flatMap((b) => b.issues.map((i) => ({ at: `${b.route}@${b.width}/${b.theme}`, ...i }))).slice(0, 12), screenshots: OUT }, null, 2));
  code = bad.length || page.errors.length ? 1 : 0;
} catch (err) {
  console.error(err);
  code = 2;
} finally {
  chrome.kill("SIGKILL");
  server.kill("SIGKILL");
}
process.exit(code);
