#!/usr/bin/env node
// Audits the local web app in Chrome at required sizes and themes. It reads public job data
// through the local proxy, stays on localhost, and never opens an application page.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, ".tmp_web_quality"));
const PORT = 18781;
const CDP = 9345;
const PROFILE = path.join(ROOT, ".tmp_chrome_web_quality");
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find((p) => fs.existsSync(p));
const ROUTES = ["overview", "today", "jobs", "review", "tracker", "resume", "profile", "sources", "settings"];
const SIZES = [[360, 780], [768, 1024], [1440, 900], [1920, 1080]];
const THEMES = ["light", "dark"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const AUDIT = `(() => {
  const issues = [];
  const add = (rule, el, detail = "") => issues.push({ rule, node: (el.id ? "#" + el.id : el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0]).slice(0, 50), detail: String(detail).slice(0, 90) });
  const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.05 && r.width > 0 && r.height > 0; };
  const nameOf = (el) => (el.getAttribute("aria-label") || el.innerText || el.value || el.title || (el.labels && [...el.labels].map((l) => l.innerText).join(" ")) || "").trim();
  for (const el of document.querySelectorAll("a[href], button, input, select, textarea, [role=tab], [role=option]")) if (visible(el) && !nameOf(el) && el.type !== "hidden") add("name", el);
  const seen = new Set();
  for (const el of document.querySelectorAll("[id]")) { if (seen.has(el.id)) add("duplicate-id", el, el.id); seen.add(el.id); }
  for (const img of document.images) if (!img.hasAttribute("alt")) add("image-alt", img);
  if (document.querySelectorAll("main").length !== 1) add("landmark", document.body, "main");
  if (document.querySelectorAll("main h1").length !== 1) add("heading", document.body, "h1 count " + document.querySelectorAll("main h1").length);
  if (!document.documentElement.lang) add("lang", document.documentElement);
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; } const s = c.match(/color\\(srgb ([^)]+)\\)/); if (s) { const p = s[1].split(/[ /]+/).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; } return null; };
  const blend = (a, b) => { const t = a[3]; return [a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t), 1]; };
  const bgOf = (el) => { const stack = []; for (let n = el; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; } } let out = [255, 255, 255, 1]; for (const c of stack.reverse()) out = blend(c, out); return out; };
  const lum = (c) => { const v = c.slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); const checked = new Set();
  while (walker.nextNode()) { const el = walker.currentNode.parentElement; if (!walker.currentNode.textContent.trim() || checked.has(el) || !visible(el) || el.closest(".sr-only, .skip-link, :disabled, script, style")) continue; checked.add(el); const s = getComputedStyle(el); const fgRaw = parse(s.color); if (!fgRaw) continue; const bg = bgOf(el); const fg = blend(fgRaw, bg); const a = lum(fg), b = lum(bg); const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); const size = parseFloat(s.fontSize); const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700); if (ratio < (large ? 3 : 4.5)) add("contrast", el, ratio.toFixed(2) + " " + walker.currentNode.textContent.trim()); }
  const doc = document.documentElement;
  return { issues: issues.slice(0, 30), overflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - innerWidth, h1: document.querySelector("main h1")?.innerText || "" };
})()`;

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
  for (let i = 0; i < 180 && !jobs; i++) { await sleep(500); jobs = await page.eval(`document.querySelector(".progress") ? 0 : document.querySelectorAll(".job-card").length`).catch(() => 0); }
  if (!jobs) throw new Error("Web app loaded no live jobs");
  for (const theme of THEMES) {
    await page.eval(`localStorage.setItem("jobify.theme", ${JSON.stringify(theme)}); document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const [width, height] of SIZES) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      for (const route of ROUTES) {
        await page.eval(`location.hash = "#/${route}"`);
        await sleep(180);
        if (route === "jobs" && width >= 1100) { await page.eval(`document.querySelector("[data-open]")?.click()`); await sleep(900); }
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
