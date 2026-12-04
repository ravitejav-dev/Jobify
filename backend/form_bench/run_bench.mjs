#!/usr/bin/env node
// Form accuracy bench: runs Jobify's real fill engine on saved application forms and
// scores every field against hand-written expected answers.
//
//   node backend/form_bench/run_bench.mjs               fill + score all forms (rules only, no AI)
//   node backend/form_bench/run_bench.mjs --inventory   list each form's fields into its .json
//   node backend/form_bench/run_bench.mjs --only gh-stripe   run forms whose id starts with this
//   node backend/form_bench/run_bench.mjs --save-baseline     also write reports/baseline.json
//   node backend/form_bench/run_bench.mjs --holdout           the unseen set (holdout/), totals only
//
// Isolation: a throwaway headless Chrome profile, a copy of the extension without any
// local_*.json (no real profile, no API keys), the fictional bench_profile.json, and a
// resolver that sends the ATS hosts to this bench's own HTTPS server (port 18799) and
// every other hostname nowhere. It never touches port 18765 or the user's Chrome, and
// the saved forms post to a route that refuses everything.

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { scoreForm, summarize } from "./score.mjs";

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, "../..");
const HOLDOUT = process.argv.includes("--holdout");
// --holdout runs the unseen set. Its report shows totals only: look at its details to
// understand a regression, never to tune the engine to its questions.
const FORMS_DIR = path.join(HERE, HOLDOUT ? "holdout/forms" : "forms");
const REPORT_PREFIX = HOLDOUT ? "holdout-" : "";
const REPORTS_DIR = path.join(HERE, "reports");
const TMP = path.join(ROOT, ".tmp_form_bench");
const EXT_COPY = path.join(TMP, "extension");
const PORT = 18799;
const CDP_PORT = 9349;
const BENCH_HOSTS = ["job-boards.greenhouse.io", "boards.greenhouse.io", "jobs.lever.co"];
const PRIVATE_FILES = new Set(["local_profile.json", "local_secrets.json", "local_evidence.json", "local_secrets.js"]);

const args = process.argv.slice(2);
const INVENTORY = args.includes("--inventory");
const SAVE_BASELINE = args.includes("--save-baseline");
const ONLY = args.includes("--only") ? args[args.indexOf("--only") + 1] : "";
const FILL_TIMEOUT_MS = 90000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME_BIN = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium"
].find((p) => p && fs.existsSync(p));

class CDP {
  constructor(url) {
    this.url = url;
    this.seq = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
    });
    return this;
  }
  send(method, params = {}, timeoutMs = 20000) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e))
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeoutMs = 25000) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ---------- in-page probes (run in the form page's main world) ----------
// Groups controls by name, finds the question text a person would read, and reads values back.
const PAGE_PROBE = String.raw`
(() => {
  const SKIP_NAMES = /^(h-captcha-response|g-recaptcha-response|authenticity_token|utf8)$/i;
  const clean = (s) => String(s || "").replace(/[✱*]/g, " ").replace(/\s+/g, " ").trim();
  const shown = (el) => {
    if (el.type === "hidden") return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === "none" || (n !== el && cs.visibility === "hidden")) return false;
    }
    return true;
  };
  const textWithout = (node, dropSel) => {
    if (!node) return "";
    const c = node.cloneNode(true);
    c.querySelectorAll(dropSel).forEach((x) => x.remove());
    return clean(c.textContent);
  };
  const optionLabel = (el) => clean((el.closest("label") || document.querySelector('label[for="' + CSS.escape(el.id || "_") + '"]') || {}).textContent || el.value);
  const questionText = (el) => {
    const lq = el.closest("li.application-question, .application-question");
    if (lq) {
      const t = lq.querySelector(".application-label .text") || lq.querySelector(".application-label");
      if (t) return textWithout(t, ".required");
    }
    const field = el.closest(".field");
    if (field) {
      const lab = field.querySelector(":scope > label");
      if (lab) return textWithout(lab, "input,select,textarea,.asterisk");
    }
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab && !["radio", "checkbox"].includes(el.type)) return clean(lab.textContent);
    }
    const fs = el.closest("fieldset");
    if (fs && fs.querySelector("legend")) return clean(fs.querySelector("legend").textContent);
    return clean(el.getAttribute("aria-label") || el.placeholder || el.name || el.id);
  };
  const groups = () => {
    const map = new Map();
    for (const el of document.querySelectorAll("form input, form select, form textarea")) {
      const type = el.tagName === "SELECT" ? "select" : el.tagName === "TEXTAREA" ? "textarea" : (el.type || "text").toLowerCase();
      if (["hidden", "submit", "button", "image", "reset"].includes(type)) continue;
      const key = el.name || el.id;
      if (!key || SKIP_NAMES.test(key)) continue;
      if (type !== "file" && !shown(el)) continue;
      if (type === "file" && el.closest("[style*='display:none'], [style*='display: none']")) continue;
      if (!map.has(key)) map.set(key, { key, type, els: [] });
      map.get(key).els.push(el);
    }
    return [...map.values()];
  };
  const readValue = (g) => {
    const el = g.els[0];
    if (g.type === "file") return { files: [...el.files].map((f) => f.name) };
    if (g.type === "select") return { value: el.value === "" ? "" : clean(el.selectedOptions[0]?.textContent) };
    if (g.type === "radio") {
      const on = g.els.find((e) => e.checked);
      return { value: on ? optionLabel(on) : "" };
    }
    if (g.type === "checkbox") {
      if (g.els.length === 1) return { value: el.checked ? "checked" : "" };
      return { value: g.els.filter((e) => e.checked).map(optionLabel) };
    }
    return { value: el.value };
  };
  return {
    inventory() {
      return groups().map((g) => {
        const el = g.els[0];
        const container = el.closest("li.application-question, .field, fieldset") || el.parentElement;
        const required =
          g.els.some((e) => e.required || e.getAttribute("aria-required") === "true") ||
          Boolean(container && (container.querySelector(".required, .asterisk") || container.querySelector(".required-field")));
        let options = [];
        if (g.type === "select") options = [...el.options].filter((o) => o.value !== "").map((o) => clean(o.textContent));
        else if (g.type === "radio" || (g.type === "checkbox" && g.els.length > 1)) options = g.els.map(optionLabel);
        else if (g.type === "checkbox") options = [optionLabel(el)];
        return { key: g.key, type: g.type, label: questionText(el), required, options };
      });
    },
    readback() {
      const out = {};
      for (const g of groups()) out[g.key] = readValue(g);
      return out;
    }
  };
})()`;

// ---------- local HTTPS server for the saved forms ----------
function makeCert() {
  const key = path.join(TMP, "bench.key");
  const crt = path.join(TMP, "bench.crt");
  if (!fs.existsSync(key) || !fs.existsSync(crt)) {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=form-bench",
      "-addext", `subjectAltName=${BENCH_HOSTS.map((h) => `DNS:${h}`).join(",")}`,
      "-keyout", key, "-out", crt
    ], { stdio: "ignore" });
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

function startServer(fixtures) {
  const byRoute = new Map(fixtures.map((f) => [`${f.host}${f.path}`, f]));
  const server = https.createServer(makeCert(), (req, res) => {
    const host = String(req.headers.host || "").replace(/:\d+$/, "");
    const url = new URL(req.url, "https://x");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("Form bench: submitting is disabled.");
    }
    const asset = url.pathname.match(/^\/__bench\/assets\/([a-f0-9]{12}\.css)$/);
    if (asset) {
      const file = path.join(FORMS_DIR, "assets", asset[1]);
      if (fs.existsSync(file)) {
        res.writeHead(200, { "content-type": "text/css" });
        return res.end(fs.readFileSync(file));
      }
    }
    const fx = byRoute.get(`${host}${url.pathname}`);
    if (!fx) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not a bench form");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(path.join(FORMS_DIR, `${fx.id}.html`)));
  });
  return new Promise((resolve) => server.listen(PORT, "127.0.0.1", () => resolve(server)));
}

// ---------- Chrome with an isolated copy of the extension ----------
// A one-page placeholder PDF for the fictional candidate. Jobify attaches only a resume whose
// SHA-256 matches the evidence bank, so the bench writes both into its own extension copy.
const BENCH_RESUME_PDF = [
  "%PDF-1.4",
  "1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj",
  "2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj",
  "3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>> endobj",
  "4 0 obj <</Length 58>> stream",
  "BT /F1 18 Tf 72 720 Td (Jordan Example - bench resume) Tj ET",
  "endstream endobj",
  "5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj",
  "trailer <</Root 1 0 R>>",
  "%%EOF",
  ""
].join("\n");

function prepareExtensionCopy() {
  fs.rmSync(EXT_COPY, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, "extension"), EXT_COPY, {
    recursive: true,
    filter: (src) => !PRIVATE_FILES.has(path.basename(src)) && path.basename(src) !== "standard_resume_verified.pdf"
  });
  const shared = path.join(EXT_COPY, "shared");
  fs.writeFileSync(path.join(shared, "standard_resume_verified.pdf"), BENCH_RESUME_PDF, "latin1");
  const bank = JSON.parse(fs.readFileSync(path.join(shared, "local_evidence.example.json"), "utf8"));
  // The evidence bank's identity outranks the profile for contact fields, so it must be the same person.
  const me = JSON.parse(fs.readFileSync(path.join(HERE, "bench_profile.json"), "utf8")).personal;
  bank.identity = {
    ...(bank.identity || {}),
    fullName: me.fullName,
    location: `${me.city}, ${me.stateCode}`,
    phone: me.phone,
    email: me.email,
    linkedin: me.linkedin.replace(/^https?:\/\/(www\.)?/, "")
  };
  bank.standardResume = {
    ...(bank.standardResume || {}),
    pdfPath: "shared/standard_resume_verified.pdf",
    sha256: crypto.createHash("sha256").update(Buffer.from(BENCH_RESUME_PDF, "latin1")).digest("hex")
  };
  fs.writeFileSync(path.join(shared, "local_evidence.json"), JSON.stringify(bank));
}

async function startChrome() {
  const userDir = path.join(TMP, "chrome");
  fs.rmSync(userDir, { recursive: true, force: true });
  const catchAll = process.platform === "linux" ? "MAP * 127.0.0.2" : "MAP * ~NOTFOUND";
  const rules = [...BENCH_HOSTS.map((h) => `MAP ${h} 127.0.0.1`), catchAll].join(", ");
  const proc = spawn(
    CHROME_BIN,
    [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage",
      "--ignore-certificate-errors", `--host-resolver-rules=${rules}`, "--enable-unsafe-extension-debugging",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      `--user-data-dir=${userDir}`, `--remote-debugging-port=${CDP_PORT}`, "about:blank"
    ],
    { stdio: "ignore" }
  );
  let info = null;
  for (let i = 0; i < 40 && !info?.webSocketDebuggerUrl; i++) {
    await sleep(250);
    info = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json()).catch(() => null);
  }
  if (!info) throw new Error("Chrome did not start");
  const browser = await new CDP(info.webSocketDebuggerUrl).connect();
  const { id: extId } = await browser.send("Extensions.loadUnpacked", { path: EXT_COPY });
  let sw = null;
  for (let i = 0; i < 40 && !sw; i++) {
    await sleep(250);
    const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    sw = list.find((t) => t.type === "service_worker" && t.url.includes(`${extId}/background/service_worker.js`));
  }
  if (!sw) throw new Error("Extension service worker did not start");
  return { proc, browser, extId, sw: await new CDP(sw.webSocketDebuggerUrl).connect() };
}

function deepMerge(base, over) {
  if (Array.isArray(over) || typeof over !== "object" || over === null) return over;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(over)) if (!k.startsWith("_")) out[k] = deepMerge(base?.[k], v);
  return out;
}

async function setupStorage(sw) {
  const overrides = JSON.parse(fs.readFileSync(path.join(HERE, "bench_profile.json"), "utf8"));
  let stored = null;
  for (let i = 0; i < 40 && !stored?.jobify_profile; i++) {
    await sleep(250);
    stored = await sw.eval(`chrome.storage.local.get(["jobify_profile", "jobify_settings"])`);
  }
  if (!stored?.jobify_profile) throw new Error("Extension storage was never initialised");
  const profile = deepMerge(stored.jobify_profile, overrides);
  // An empty answer vault: the bench measures what the engine does from the profile alone.
  await sw.eval(`chrome.storage.local.set(${JSON.stringify({ jobify_profile: profile, jobify_saved_answers: [], jobify_consent_confirmations: [] })})`);
  return sw.eval(`chrome.storage.local.get(null)`);
}

async function assertIsolated(sw) {
  // The bench Chrome must not be able to reach the user's live Hub server or the internet.
  for (const url of ["http://127.0.0.1:18765/", "http://localhost:18765/", "https://example.com/"]) {
    const reached = await sw.eval(`fetch(${JSON.stringify(url)}, { cache: "no-store" }).then(() => true, () => false)`, 15000);
    if (reached) throw new Error(`Isolation check failed: bench Chrome reached ${url}. Stopping.`);
  }
}

async function openForm(sw, fx) {
  const url = `https://${fx.host}:${PORT}${fx.path}`;
  const tab = await sw.eval(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true })`);
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    const st = await sw.eval(`chrome.tabs.get(${tab.id}).then((t) => t.status, () => "gone")`);
    if (st === "complete") break;
  }
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    target = list.find((t) => t.type === "page" && t.url.startsWith(`https://${fx.host}:${PORT}${fx.path}`));
    if (!target) await sleep(250);
  }
  if (!target) throw new Error(`Tab did not open for ${url}`);
  const page = await new CDP(target.webSocketDebuggerUrl).connect();
  for (let i = 0; i < 40; i++) {
    if (await page.eval(`document.readyState === "complete" && Boolean(document.querySelector("form"))`).catch(() => false)) break;
    await sleep(250);
  }
  return { tabId: tab.id, page };
}

function mergeInventory(fx, fields) {
  const next = {};
  const seen = new Set();
  for (const f of fields) {
    seen.add(f.key);
    const old = fx.fields?.[f.key] || {};
    next[f.key] = {
      label: f.label,
      type: f.type,
      required: f.required,
      ...(f.options.length ? { options: f.options } : {}),
      category: old.category || "",
      ...(old.expect ? { expect: old.expect } : { needsLabel: true }),
      ...(old.expect && old.needsLabel ? { needsLabel: true } : {}),
      ...(old.note ? { note: old.note } : {})
    };
  }
  const dropped = Object.keys(fx.fields || {}).filter((k) => !seen.has(k));
  return { fields: next, dropped };
}

async function main() {
  if (!CHROME_BIN) throw new Error("Google Chrome not found (set CHROME_PATH)");
  const fixtures = fs
    .readdirSync(FORMS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(FORMS_DIR, f), "utf8")))
    .filter((f) => !ONLY || f.id.startsWith(ONLY))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!fixtures.length) throw new Error("No fixtures found. Run capture_forms.mjs first.");

  fs.mkdirSync(TMP, { recursive: true });
  prepareExtensionCopy();
  const server = await startServer(fixtures);
  const { proc, browser, sw } = await startChrome();
  const scores = [];
  try {
    const snapshot = await setupStorage(sw);
    await assertIsolated(sw);
    console.log(`${INVENTORY ? "Inventory" : "Filling"} ${fixtures.length} form(s) in an isolated Chrome\n`);

    for (const fx of fixtures) {
      // Every form starts from the same storage, so one form's answers can't leak into the next.
      await sw.eval(`chrome.storage.local.clear().then(() => chrome.storage.local.set(${JSON.stringify(snapshot)}))`);
      const started = Date.now();
      let tabId = null;
      let page = null;
      try {
        ({ tabId, page } = await openForm(sw, fx));
        if (INVENTORY) {
          const fields = await page.eval(`${PAGE_PROBE}.inventory()`);
          const { fields: merged, dropped } = mergeInventory(fx, fields);
          fx.fields = merged;
          fs.writeFileSync(path.join(FORMS_DIR, `${fx.id}.json`), JSON.stringify(fx, null, 2) + "\n");
          console.log(`  ${fx.id}: ${fields.length} fields${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
          continue;
        }
        await sleep(800);
        const resp = await sw.eval(
          `(async () => {
            const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => Boolean(window.__JOBIFY_ADAPTERS__) });
            if (!result) return { ok: false, error: "content script not loaded on this page" };
            return await new Promise((resolve) => {
              const t = setTimeout(() => resolve({ ok: false, error: "fill timed out" }), ${FILL_TIMEOUT_MS});
              chrome.scripting.executeScript({
                target: { tabId: ${tabId} },
                func: (opts) => window.__JOBIFY_ADAPTERS__.runFrameAutofill(opts),
                args: [{ fillOpenEndedWithAI: true, skipApplyGate: true }]
              }).then((r) => { clearTimeout(t); resolve({ ok: true, filledCount: r?.[0]?.result?.filledCount ?? 0 }); },
                     (e) => { clearTimeout(t); resolve({ ok: false, error: String(e?.message || e) }); });
            });
          })()`,
          FILL_TIMEOUT_MS + 10000
        );
        await sleep(600);
        const readback = await page.eval(`${PAGE_PROBE}.readback()`);
        const s = scoreForm(fx, readback);
        s.fillError = resp?.ok ? "" : resp?.error || "unknown";
        s.seconds = Math.round((Date.now() - started) / 100) / 10;
        scores.push(s);
        const t = s.results.reduce((a, r) => ((a[r.outcome] = (a[r.outcome] || 0) + 1), a), {});
        console.log(
          `  ${fx.id.padEnd(34)} correct ${String((t.correct || 0) + (t.held_ok || 0)).padStart(2)}  wrong ${String(t.wrong || 0).padStart(2)}  missed ${String(t.missed || 0).padStart(2)}  text ${t.text_filled || 0}/${(t.text_filled || 0) + (t.text_empty || 0)}  ${s.seconds}s${s.fillError ? `  ERROR: ${s.fillError}` : ""}`
        );
      } catch (err) {
        console.log(`  ${fx.id}: ERROR ${err.message}`);
        if (!INVENTORY) scores.push({ id: fx.id, ats: fx.ats, company: fx.job?.company, results: [], fillError: err.message });
      } finally {
        page?.close();
        if (tabId) await sw.eval(`chrome.tabs.remove(${tabId}).catch(() => {})`).catch(() => {});
      }
    }
  } finally {
    sw.close();
    browser.close();
    proc.kill("SIGKILL");
    server.close();
  }

  if (INVENTORY) return;
  const unlabeled = fixtures.reduce((n, f) => n + Object.values(f.fields || {}).filter((x) => x.needsLabel).length, 0);
  const summary = summarize(scores);
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "rules-only (no AI key in the bench extension)",
    commit: (() => {
      try {
        return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim();
      } catch {
        return "";
      }
    })(),
    unlabeledFields: unlabeled,
    summary,
    forms: scores
  };
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, `${REPORT_PREFIX}latest.json`), JSON.stringify(report, null, 2) + "\n");
  if (SAVE_BASELINE) fs.writeFileSync(path.join(REPORTS_DIR, `${REPORT_PREFIX}baseline.json`), JSON.stringify(report, null, 2) + "\n");

  const o = summary.overall;
  const pct = (x) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);
  console.log(`\nForms: ${summary.forms}   fully correct: ${summary.formsFullyCorrect}`);
  console.log(`Field accuracy: ${pct(o.accuracy)}  (${o.correct + o.held_ok}/${o.scored})   required fields right: ${pct(summary.requiredCorrect)}`);
  console.log(`Wrong fills: ${o.wrong} (sensitive: ${o.wrongSensitive})   missed: ${o.missed}   free text filled: ${o.text_filled}/${o.text_filled + o.text_empty}`);
  for (const [ats, t] of Object.entries(summary.byAts)) console.log(`  ${ats.padEnd(11)} ${pct(t.accuracy)}  wrong ${t.wrong}  missed ${t.missed}`);
  console.log("By category:");
  for (const [cat, t] of Object.entries(summary.byCategory)) if (t.scored) console.log(`  ${cat.padEnd(11)} ${pct(t.accuracy).padStart(6)}  wrong ${t.wrong}  missed ${t.missed}  (of ${t.scored})`);
  if (unlabeled) console.log(`\n${unlabeled} field(s) still have no expected answer and were not scored.`);
  console.log(`\nReport: ${path.relative(ROOT, path.join(REPORTS_DIR, `${REPORT_PREFIX}latest.json`))}`);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
