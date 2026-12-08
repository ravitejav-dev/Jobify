#!/usr/bin/env node
// Workflow lab: the real Jobify extension and the real Hub, running end to end against saved
// copies of real application forms, with nothing reaching a live site.
//
//   node backend/workflow_lab/run_lab.mjs                 run every scenario
//   node backend/workflow_lab/run_lab.mjs --only prepare  run scenarios whose name starts with this
//   node backend/workflow_lab/run_lab.mjs --keep          leave Chrome and the servers running (Ctrl+C to stop)
//   node backend/workflow_lab/run_lab.mjs --only click --surface popup,web-hub
//                                                          click-everything robot on some surfaces only
//
// Isolation:
// - A throwaway headless Chrome whose every request goes through this lab's proxy. The proxy
//   lets through only the lab Hub (localhost:18777) and the saved forms (served under their real
//   ATS hostnames from port 18798). Everything else, including your live Hub on port 18765 and
//   the internet, gets a 403 and is listed in the report.
// - A copy of the extension and of server.py with none of your local_*.json files. The candidate
//   is the fictional Jordan Example (form_bench/bench_profile.json) with a placeholder resume.
// - The forms server refuses every POST, so nothing can be submitted; dry run stays on.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { CDP, CHROME_BIN, PAGE_PROBE, ROOT, deepMerge, prepareExtensionCopy, sleep } from "../form_bench/harness.mjs";
import { scoreForm } from "../form_bench/score.mjs";
import { refreshJobFeed } from "../../extension/shared/jobs/pipeline.js";
import { clickEverything } from "./click_all.mjs";
import { parallelRunsFrom } from "../../extension/shared/run_recovery.js";
import { AI_ANSWER_LOG_KEY, summarizeAiAnswerLog } from "../../extension/shared/ai_answer_log.js";

// "Filled N of N fields" and "Submitting" are labels a run shows while it is still going (between pages),
// the same ones the extension's own recovery treats as mid-run. A run is finished only past those.
const MID_RUN_LABEL = /^(Filled \d+ of \d+ fields|Submitting\b)/;
const runFinished = (app) => app.status !== "In Flight" && !(app.status === "Filled" && MID_RUN_LABEL.test(app.stepLabel || ""));

const HERE = import.meta.dirname;
const TMP = path.join(ROOT, ".tmp_workflow_lab");
const EXT_COPY = path.join(TMP, "extension");
const FORMS_DIR = path.join(ROOT, "backend/form_bench/forms");
const REPORTS_DIR = path.join(HERE, "reports");
const HUB_PORT = 18777;
const FORMS_PORT = 18798;
const PROXY_PORT = 18776;
const CDP_PORT = 9351;
const HUB = `http://localhost:${HUB_PORT}`;
const ATS_HOSTS = ["job-boards.greenhouse.io", "boards.greenhouse.io", "jobs.lever.co"];
const LIVE_HUB_PORT = 18765;

const args = process.argv.slice(2);
const ONLY = args.includes("--only") ? args[args.indexOf("--only") + 1] : "";
const KEEP = args.includes("--keep");
const ROUTES = args.includes("--route") ? args[args.indexOf("--route") + 1].split(",") : null;
const SURFACE = args.includes("--surface") ? args[args.indexOf("--surface") + 1].split(",") : null;

const report = { generatedAt: new Date().toISOString(), commit: "", scenarios: [], blockedRequests: {}, consoleErrors: [] };
try {
  report.commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim();
} catch {}

// ---------- the saved forms, as job postings ----------
function loadForms() {
  return fs
    .readdirSync(FORMS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(FORMS_DIR, f), "utf8")))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// The lab's job list: Affirm first (the single-job scenarios use it), then the saved forms whose
// titles fit the fictional candidate (a backend / data / AI engineer), so "Prepare all" on the
// Dashboard has strong matches. Both Greenhouse and Lever, with and without consent questions.
const LAB_FIT = /\b(backend|software engineer|data engineer|ai engineer)\b/i;
function pickLabJobs(forms, count) {
  const junior = forms.filter((f) => !/\b(senior|sr\.?|staff|principal|lead|manager|director|head|phd)\b/i.test(f.job?.title || ""));
  const first = junior.find((f) => f.id.startsWith("gh-affirm")) || junior[0];
  const fit = junior.filter((f) => f !== first && LAB_FIT.test(f.job?.title || ""));
  const gh = fit.filter((f) => f.ats === "greenhouse");
  const lv = fit.filter((f) => f.ats === "lever");
  const out = [first];
  while (out.length < count && (gh.length || lv.length)) {
    if (lv.length) out.push(lv.shift());
    if (out.length < count && gh.length) out.push(gh.shift());
  }
  return out;
}

function labDescription(fx) {
  return `<p>Lab fixture for ${fx.job.title} at ${fx.job.company}. You will build and ship Python, TypeScript, React, FastAPI, Docker and Kubernetes services, ` +
    `work on LLM evaluation and machine learning pipelines, and partner with product and safety teams. This text is written by the Jobify lab, ` +
    `not copied from the posting, and is long enough to count as a complete description.</p>`;
}

async function buildLabFeed(jobsFx) {
  const now = new Date();
  const ghJobs = jobsFx.map((fx, i) => ({
    id: 7000 + i,
    title: fx.job.title,
    absolute_url: `https://${fx.host}${fx.path}`,
    location: { name: "San Francisco, CA" },
    first_published: new Date(now.getTime() - (i + 1) * 3600000).toISOString(),
    content: labDescription(fx)
  }));
  const feed = await refreshJobFeed({
    sources: [{ id: "greenhouse:fixture", type: "greenhouse", slug: "fixture", company: "Lab Co" }],
    fetchImpl: async () => Response.json({ jobs: ghJobs }),
    now: () => now
  });
  // One fixture source keeps the feed "fresh"; each job then gets its real company and ATS.
  for (const job of feed.jobs) {
    const fx = jobsFx.find((f) => job.url === `https://${f.host}${f.path}` || job.applyUrl === `https://${f.host}${f.path}`);
    if (!fx) continue;
    job.company = fx.job.company;
    job.ats = fx.ats;
    job.labFormId = fx.id;
  }
  return feed;
}

// ---------- servers ----------
function makeCert() {
  const key = path.join(TMP, "lab.key");
  const crt = path.join(TMP, "lab.crt");
  if (!fs.existsSync(key) || !fs.existsSync(crt)) {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=workflow-lab",
      "-addext", `subjectAltName=${ATS_HOSTS.map((h) => `DNS:${h}`).join(",")}`,
      "-keyout", key, "-out", crt
    ], { stdio: "ignore" });
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

function startFormsServer(forms) {
  const byRoute = new Map(forms.map((f) => [`${f.host}${f.path}`, f]));
  const posts = [];
  const server = https.createServer(makeCert(), (req, res) => {
    const host = String(req.headers.host || "").replace(/:\d+$/, "");
    const url = new URL(req.url, "https://x");
    if (req.method !== "GET" && req.method !== "HEAD") {
      posts.push({ host, path: url.pathname, at: new Date().toISOString() });
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("Workflow lab: submitting is disabled.");
    }
    const asset = url.pathname.match(/^\/__bench\/assets\/([a-f0-9]{12}\.css)$/);
    if (asset && fs.existsSync(path.join(FORMS_DIR, "assets", asset[1]))) {
      res.writeHead(200, { "content-type": "text/css" });
      return res.end(fs.readFileSync(path.join(FORMS_DIR, "assets", asset[1])));
    }
    // A posting page (Lever's job page without /apply) links to its form.
    const fx = byRoute.get(`${host}${url.pathname}`) || byRoute.get(`${host}${url.pathname.replace(/\/$/, "")}/apply`);
    if (!fx) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not a lab form");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(path.join(FORMS_DIR, `${fx.id}.html`)));
  });
  return new Promise((resolve) => server.listen(FORMS_PORT, "127.0.0.1", () => resolve({ server, posts })));
}

// Every request from the lab Chrome comes here. Only the lab Hub and the saved forms pass.
function startProxy() {
  const blocked = report.blockedRequests;
  const block = (what) => (blocked[what] = (blocked[what] || 0) + 1);
  const server = http.createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const port = Number(url.port || 80);
    if (["localhost", "127.0.0.1"].includes(url.hostname) && port === HUB_PORT) {
      const up = http.request({ host: "127.0.0.1", port: HUB_PORT, method: req.method, path: url.pathname + url.search, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      return req.pipe(up);
    }
    block(`${url.hostname}:${port}`);
    res.writeHead(403, { "content-type": "text/plain", "x-lab-blocked": "1" });
    res.end("Blocked by the Jobify workflow lab.");
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  server.on("connect", (req, socket) => {
    socket.on("error", () => socket.destroy());
    const [host, portText] = String(req.url).split(":");
    if (ATS_HOSTS.includes(host) && Number(portText || 443) === 443) {
      const up = net.connect(FORMS_PORT, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
      socket.on("close", () => up.destroy());
      return;
    }
    block(`${host}:${portText || 443}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nx-lab-blocked: 1\r\n\r\n");
  });
  return new Promise((resolve) => server.listen(PROXY_PORT, "127.0.0.1", () => resolve(server)));
}

// The extension trusts the web Hub only on port 18765 (a security rule). The lab copy, and only
// the lab copy, trusts the lab Hub's port instead, so the lab never needs your live port.
// The lab candidate's fictional evidence (lab_evidence.json) replaces the two-item sample bank in
// the lab copy only. Identity and the standard resume fingerprint stay as the harness set them.
function useLabEvidence() {
  const file = path.join(EXT_COPY, "shared/local_evidence.json");
  const base = JSON.parse(fs.readFileSync(file, "utf8"));
  const { _note, ...lab } = JSON.parse(fs.readFileSync(path.join(HERE, "lab_evidence.json"), "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...base, ...lab, identity: base.identity, standardResume: base.standardResume }));
}

function trustLabHub() {
  const file = path.join(EXT_COPY, "content/copilot_widget.js");
  const src = fs.readFileSync(file, "utf8");
  const rule = `location.port === "${LIVE_HUB_PORT}"`;
  if (!src.includes(rule)) throw new Error("The web Hub port rule moved; update trustLabHub() in run_lab.mjs.");
  fs.writeFileSync(file, src.replace(rule, `location.port === "${HUB_PORT}"`));
}

// server.py runs from a copy next to the extension copy, so it can only see fictional data.
async function startHubServer() {
  const backendCopy = path.join(TMP, "backend");
  fs.rmSync(backendCopy, { recursive: true, force: true });
  fs.mkdirSync(backendCopy, { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, "backend"))) {
    if (f === "server.py" || f.endsWith(".json")) fs.copyFileSync(path.join(ROOT, "backend", f), path.join(backendCopy, f));
  }
  const proc = spawn("python3", [path.join(backendCopy, "server.py")], {
    stdio: ["ignore", "pipe", "pipe"],
    // The server's own outbound requests go through the lab proxy too, so it can't fetch live jobs.
    env: {
      ...process.env,
      JOBIFY_PORT: String(HUB_PORT),
      JOBIFY_SKIP_LIVE: "1",
      JOBIFY_SEED_JOBS: "",
      HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      http_proxy: `http://127.0.0.1:${PROXY_PORT}`,
      https_proxy: `http://127.0.0.1:${PROXY_PORT}`,
      NO_PROXY: "",
      no_proxy: ""
    }
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const up = await fetch(`http://127.0.0.1:${HUB_PORT}/`).then((r) => r.ok, () => false);
    if (up) return { proc, log: () => log };
  }
  throw new Error(`Lab Hub server did not start on ${HUB_PORT}.\n${log.slice(-2000)}`);
}

async function startChrome() {
  const userDir = path.join(TMP, "chrome");
  fs.rmSync(userDir, { recursive: true, force: true });
  const proc = spawn(
    CHROME_BIN,
    [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage",
      "--ignore-certificate-errors", `--proxy-server=http://127.0.0.1:${PROXY_PORT}`, "--proxy-bypass-list=<-loopback>",
      "--enable-unsafe-extension-debugging", "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--window-size=1440,960", `--user-data-dir=${userDir}`, `--remote-debugging-port=${CDP_PORT}`, "about:blank"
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

async function setupStorage(sw, feed, labJobs = []) {
  const overrides = JSON.parse(fs.readFileSync(path.join(ROOT, "backend/form_bench/bench_profile.json"), "utf8"));
  let stored = null;
  for (let i = 0; i < 40 && !stored?.jobify_profile; i++) {
    await sleep(250);
    stored = await sw.eval(`chrome.storage.local.get(["jobify_profile", "jobify_settings"])`);
  }
  if (!stored?.jobify_profile) throw new Error("Extension storage was never initialised");
  const profile = deepMerge(stored.jobify_profile, overrides);
  // The lab candidate targets the lab jobs, as a real user sets target roles, so the Dashboard
  // has strong matches to offer under "Prepare all".
  profile.preferences = { ...(profile.preferences || {}), targetRoles: [...new Set(labJobs.map((fx) => fx.job.title))] };
  const settings = {
    ...stored.jobify_settings,
    companionServerUrl: HUB,
    tailoringDryRun: true,
    autoSubmitEnabled: false,
    autopilotMode: "safe_review"
  };
  await sw.eval(`chrome.storage.local.set(${JSON.stringify({ jobify_profile: profile, jobify_settings: settings, jobify_saved_answers: [], jobify_consent_confirmations: [], jobify_job_feed_v2: feed })})`, 30000);
}

async function assertIsolated(sw) {
  const leaks = [];
  for (const url of [`http://127.0.0.1:${LIVE_HUB_PORT}/`, `http://localhost:${LIVE_HUB_PORT}/`, "https://example.com/", "https://generativelanguage.googleapis.com/"]) {
    const r = await sw.eval(
      `fetch(${JSON.stringify(url)}, { cache: "no-store" }).then((r) => ({ status: r.status, blocked: r.headers.get("x-lab-blocked") === "1" }), () => ({ failed: true }))`,
      15000
    );
    if (!r.failed && !r.blocked) leaks.push(url);
  }
  if (leaks.length) throw new Error(`Isolation check failed: the lab Chrome reached ${leaks.join(", ")}. Stopping.`);
  const hubOk = await sw.eval(`fetch(${JSON.stringify(HUB + "/")}).then((r) => r.ok, () => false)`);
  if (!hubOk) throw new Error("The lab Chrome cannot reach the lab Hub.");
}

// ---------- page helpers ----------
async function pageTarget(urlPrefix, tries = 60) {
  for (let i = 0; i < tries; i++) {
    const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    const t = list.find((x) => x.type === "page" && x.url.startsWith(urlPrefix));
    if (t) return t;
    await sleep(250);
  }
  return null;
}

async function attach(target) {
  const page = await new CDP(target.webSocketDebuggerUrl).connect();
  await page.send("Runtime.enable").catch(() => {});
  page.ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method === "Runtime.exceptionThrown") {
      report.consoleErrors.push({ page: target.url.slice(0, 120), text: String(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text).slice(0, 300) });
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      report.consoleErrors.push({ page: target.url.slice(0, 120), text: (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300) });
    }
  });
  return page;
}

async function openHub(sw, hash = "#/") {
  await sw.eval(`chrome.tabs.create({ url: ${JSON.stringify(`${HUB}/${hash}`)}, active: true })`);
  const t = await pageTarget(`${HUB}/`);
  if (!t) throw new Error("Hub tab did not open");
  const page = await attach(t);
  for (let i = 0; i < 60; i++) {
    const ready = await page.eval(`document.readyState === "complete" && Boolean(document.querySelector("main, #app"))`).catch(() => false);
    if (ready) break;
    await sleep(250);
  }
  return page;
}

async function waitFor(fn, { timeoutMs = 30000, everyMs = 500 } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await fn().catch((e) => ({ error: e.message }));
    if (last && !last.error && last.done !== false) return last;
    await sleep(everyMs);
  }
  return { timedOut: true, last };
}

const getApps = (sw) => sw.eval(`chrome.storage.local.get("jobify_applications").then((r) => r.jobify_applications || [])`);

// ---------- Step C helpers ----------
const listTabs = () => fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json()).then((l) => l.filter((t) => t.type === "page"));
const isFormTab = (t) => ATS_HOSTS.some((h) => t.url.includes(`//${h}/`)) || t.url.includes("/sandbox/");
// A clean slate between workflows: no applications, no form tabs, safe settings, the Hub reloaded.
async function resetWorkflow(ctx, hash = "#/today") {
  const { sw } = ctx;
  const formTabs = (await listTabs()).filter(isFormTab);
  for (const t of formTabs) await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${t.id}`).catch(() => {});
  // Closing a tab makes the extension clear that tab from its tracker row (a queued read-then-write).
  // Let those finish first, or they write the old rows back over the cleared list.
  if (formTabs.length) await sleep(2000);
  for (let attempt = 0; attempt < 3; attempt++) {
    await sw.eval(`chrome.storage.local.get("jobify_settings").then(async ({ jobify_settings: s }) => {
      await chrome.storage.local.set({ jobify_applications: [], jobify_settings: { ...s, enabled: true, autoSubmitEnabled: false, tailoringDryRun: true } });
      return true;
    })`);
    await sleep(1500);
    const left = await sw.eval(`chrome.storage.local.get("jobify_applications").then((r) => (r.jobify_applications || []).length)`);
    if (!left) break;
  }
  if (!ctx.hub) ctx.hub = await openHub(sw, hash);
  await ctx.hub.eval(`location.hash = ${JSON.stringify(hash)}; location.reload()`).catch(() => {});
  await sleep(3500);
  return ctx.hub;
}
async function scoreOpenForms(ctx) {
  const out = [];
  for (const t of (await listTabs()).filter((x) => ATS_HOSTS.some((h) => x.url.includes(`//${h}/`)))) {
    const fx = ctx.forms.find((f) => t.url.startsWith(`https://${f.host}${f.path}`));
    if (!fx) continue;
    const page = await attach(t);
    const readback = await page.eval(`${PAGE_PROBE}.readback()`).catch(() => null);
    page.close();
    if (!readback) continue;
    const s = scoreForm(fx, readback);
    const c = s.results.reduce((a, r) => ((a[r.outcome] = (a[r.outcome] || 0) + 1), a), {});
    const consent = s.results.filter((r) => /consent/i.test(r.category || "") || r.expect?.hold);
    out.push({
      form: fx.id,
      company: fx.job.company,
      correct: (c.correct || 0) + (c.held_ok || 0),
      wrong: c.wrong || 0,
      wrongFields: s.results.filter((r) => r.outcome === "wrong").map((r) => `${r.label}: ${JSON.stringify(r.actual)}`),
      consentFields: consent.length,
      consentHeld: consent.filter((r) => r.outcome === "held_ok").length,
      readbackHash: JSON.stringify(readback).length + ":" + JSON.stringify(readback).split("").reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 0)
    });
  }
  return out;
}
async function clickPrepareAll(hub) {
  const ready = await waitFor(() => hub.eval(`(() => { const b = document.querySelector('[data-action="bulk-top"]'); return { done: Boolean(b && !b.disabled), label: b ? b.innerText.trim() : "" }; })()`), { timeoutMs: 30000 });
  if (ready.timedOut) {
    await hub.eval(`location.hash = "#/jobs"`);
    await sleep(4000);
    const cards = await hub.eval(`[...document.querySelectorAll(".jcard[data-job]")].slice(0, 8).map((c) => c.innerText.replace(/\\s+/g, " ").slice(0, 160))`).catch(() => []);
    return { error: `"Prepare all" never became clickable: ${JSON.stringify(ready.last)}. Jobs page: ${JSON.stringify(cards)}` };
  }
  const label = ready.label;
  await hub.eval(`document.querySelector('[data-action="bulk-top"]').click()`);
  return { label, count: Number((label.match(/\d+/) || [0])[0]) };
}

// ---------- scenarios ----------
const SCENARIOS = [
  {
    name: "prepare-one",
    title: "Prepare one job from the Hub: the form fills, the Hub shows where it stands",
    async run(ctx) {
      const { sw, labJobs } = ctx;
      const fx = labJobs[0];
      const hub = await openHub(sw, "#/jobs");
      ctx.hub = hub;
      const feedJob = ctx.feed.jobs.find((j) => j.labFormId === fx.id);
      const connected = await waitFor(() => hub.eval(`({ done: Boolean(document.querySelector("[data-prepare]")) })`), { timeoutMs: 20000 });
      if (connected.timedOut) return { ok: false, problem: "The Hub never showed a Prepare button on the Jobs page.", hubText: await hub.eval(`document.body.innerText.slice(0, 600)`) };
      const clicked = await hub.eval(`(() => { const b = document.querySelector('[data-prepare="${feedJob.id}"]') || [...document.querySelectorAll("[data-prepare]")].find((x) => x.closest("article, .job-card, li, tr")?.innerText.includes(${JSON.stringify(fx.job.title)})); if (!b) return "missing"; if (b.disabled) return "disabled"; b.click(); return "clicked"; })()`);
      if (clicked !== "clicked") {
        const seen = await hub.eval(`[...document.querySelectorAll("[data-prepare]")].slice(0, 12).map((b) => ({ id: b.dataset.prepare, disabled: b.disabled, card: (b.closest("article, .job-card, li, tr, section")?.innerText || "").replace(/\\s+/g, " ").slice(0, 90) }))`);
        return { ok: false, problem: `Prepare button for "${fx.job.title}" was ${clicked}.`, feedJobId: feedJob?.id, feedJobUrl: feedJob?.url, seen };
      }

      const settled = await waitFor(async () => {
        const app = (await getApps(sw)).find((a) => a.url === feedJob.url || a.company === fx.job.company);
        if (!app) return { done: false };
        return { done: app.status !== "In Flight" || /ready|review|needs|hold/i.test(`${app.pipelineStage} ${app.stage || ""}`), app };
      }, { timeoutMs: 180000, everyMs: 1000 });
      const app = settled.app || settled.last?.app;
      const formTarget = await pageTarget(`https://${fx.host}${fx.path}`, 8);
      let score = null;
      if (formTarget) {
        const page = await attach(formTarget);
        await sleep(500);
        const readback = await page.eval(`${PAGE_PROBE}.readback()`);
        const s = scoreForm(fx, readback);
        const t = s.results.reduce((a, r) => ((a[r.outcome] = (a[r.outcome] || 0) + 1), a), {});
        score = { correct: (t.correct || 0) + (t.held_ok || 0), wrong: t.wrong || 0, missed: t.missed || 0, scored: s.results.filter((r) => r.outcome !== "unscored").length, wrongFields: s.results.filter((r) => r.outcome === "wrong").map((r) => `${r.label}: ${JSON.stringify(r.actual)}`) };
        ctx.formPage = page;
      }
      ctx.app = app;
      ctx.fx = fx;
      await hub.eval(`location.hash = "#/tracker"`);
      await sleep(1500);
      const hubRow = await hub.eval(`(() => { const row = [...document.querySelectorAll("[data-app-id], .app-row, tr, article")].find((r) => r.innerText.includes(${JSON.stringify(fx.job.company)})); return row ? row.innerText.replace(/\\s+/g, " ").slice(0, 300) : ""; })()`);
      const ok = Boolean(app && !settled.timedOut && formTarget && score && score.wrong === 0);
      return {
        ok,
        problem: !app ? "No application record was created." : settled.timedOut ? `The run never settled (still "${app.status}" / "${app.pipelineStage}").` : !formTarget ? "The form tab was not found." : score?.wrong ? `${score.wrong} field(s) filled wrong.` : "",
        app: app && { status: app.status, stage: app.pipelineStage, stepLabel: app.stepLabel, holdReason: app.holdReason || "", unanswered: (app.unansweredQuestions || app.errorFields || []).length },
        score,
        hubRow
      };
    }
  },
  {
    name: "needs-you-sync",
    title: "Answering a held question yourself in the job tab clears it in the Hub",
    async run(ctx) {
      const { sw, formPage, app, fx, hub } = ctx;
      if (!formPage || !app) return { ok: false, skipped: true, problem: "Needs a prepared job (run prepare-one first)." };
      const before = (await getApps(sw)).find((a) => a.id === app.id);
      const heldLabels = (before.errorFields || before.unansweredQuestions || []).map((f) => (typeof f === "string" ? f : f.label)).filter(Boolean);
      // Fill every empty required field the way a person would: focus it and type, or pick an option.
      const typed = await formPage.eval(`(async () => {
        const done = [];
        for (const el of document.querySelectorAll("form input, form select, form textarea")) {
          const type = el.tagName === "SELECT" ? "select" : (el.type || "text").toLowerCase();
          if (["hidden", "submit", "button", "file"].includes(type) || el.offsetParent === null) continue;
          const holder = el.closest("li.application-question, .field, fieldset") || el.parentElement;
          const required = el.required || el.getAttribute("aria-required") === "true" || Boolean(holder?.querySelector(".required, .asterisk"));
          if (!required) continue;
          if (type === "select" && !el.value) { const o = [...el.options].find((x) => x.value); if (o) { el.focus(); el.value = o.value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); done.push(el.name || el.id); } continue; }
          if ((type === "radio" || type === "checkbox")) { const group = el.name ? [...document.getElementsByName(el.name)] : [el]; if (group.some((x) => x.checked)) continue; group[0].click(); done.push(el.name || el.id); continue; }
          if (!el.value) { el.focus(); el.value = "Answered by me in the tab"; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); el.blur(); done.push(el.name || el.id); }
        }
        return done;
      })()`);
      await sleep(8000);
      const after = (await getApps(sw)).find((a) => a.id === app.id);
      await hub.eval(`location.hash = "#/review"`);
      await sleep(1500);
      const hubText = await hub.eval(`document.body.innerText`);
      // The questions hold must clear. The job may stay in Needs You only for a different,
      // real hold the submit gate found (it was hidden behind the questions before).
      const stillAsks = /questions? need answers|answers? needed|answer \d+ (?:yes\/no )?question/i.test(hubText) && hubText.includes(fx.job.company);
      const questionsCleared = typed.length > 0 && after.needsYouReason !== "unanswered_questions" && after.holdReason !== "unanswered_questions";
      const honestStatus = after.status === "Filled" || (after.status === "Needs You" && Boolean(after.holdReason));
      const ok = questionsCleared && honestStatus && !stillAsks;
      return {
        ok,
        problem: ok ? "" : `After the fields were filled in the tab, the Hub still shows "${after.status}" (${after.holdReason || "no hold"}) with ${(after.errorFields || after.unansweredQuestions || []).length} open question(s)${stillAsks ? " and still asks for answers" : ""}.`,
        heldBefore: heldLabels.slice(0, 8),
        filledInTab: typed,
        statusBefore: before.status,
        statusAfter: after.status,
        after: { holdReason: after.holdReason, needsYouReason: after.needsYouReason, stepLabel: after.stepLabel, detail: after.detail, holdAfterAnswers: after.holdAfterAnswers }
      };
    }
  },
  {
    name: "profile-roundtrip",
    title: "Saving the Profile without edits changes nothing; edited fields are saved and survive a reload",
    async run(ctx) {
      const { sw } = ctx;
      const getProfile = () => sw.eval(`chrome.storage.local.get("jobify_profile").then((r) => r.jobify_profile)`);
      const diff = (a, b, at = "") => {
        if (JSON.stringify(a) === JSON.stringify(b)) return [];
        if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
          return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], at ? `${at}.${k}` : k));
        }
        return [`${at}: ${JSON.stringify(a)?.slice(0, 60)} -> ${JSON.stringify(b)?.slice(0, 60)}`];
      };
      // Timestamps and fingerprints are allowed to move on save.
      const meaningful = (lines) => lines.filter((l) => !/^(updatedAt|lastUpdated|savedAt|profileUpdatedAt|_meta|localProfileFingerprint)\b/.test(l));
      const hub = await openHub(sw, "#/profile");
      const openTab = async (tab) => {
        // The Hub renders the Profile once it has the extension's data.
        await waitFor(async () => ({ done: await hub.eval(`Boolean(document.querySelector('[data-profile-tab="${tab}"]'))`) }), { timeoutMs: 20000 });
        await hub.eval(`document.querySelector('[data-profile-tab="${tab}"]')?.click()`);
        await sleep(800);
        const ready = await waitFor(async () => ({ done: await hub.eval(tab === "identity" ? `Boolean(document.querySelector("#profile-edit-form button[type=submit]"))` : `Boolean(document.querySelector('[aria-selected="true"][data-profile-tab="${tab}"]'))`) }), { timeoutMs: 15000 });
        if (ready.timedOut) throw new Error(`Profile tab ${tab} did not open: ${(await hub.eval("document.querySelector('main')?.innerText || ''")).slice(0, 300)}`);
      };
      const clickSave = async (selector) => {
        await hub.eval(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); b.scrollIntoView({ block: "center" }); b.click(); return true; })()`);
        await sleep(2500);
      };
      const problems = [];

      // 1. Identity form: save with no edits.
      await openTab("identity");
      const p0 = await getProfile();
      await clickSave("#profile-edit-form button[type=submit]");
      const p1 = await getProfile();
      const noopIdentity = meaningful(diff(p0, p1));
      if (noopIdentity.length) problems.push(`Saving Identity without edits changed ${noopIdentity.length} field(s): ${noopIdentity.slice(0, 6).join("; ")}`);

      // 2. Experience editor: save with no edits.
      await openTab("experience");
      const hasEditorSave = await hub.eval(`Boolean(document.querySelector('[data-action="save-profile-editor"]'))`);
      let noopExperience = [];
      if (hasEditorSave) {
        await clickSave('[data-action="save-profile-editor"]');
        const p2 = await getProfile();
        noopExperience = meaningful(diff(p1, p2));
        if (noopExperience.length) problems.push(`Saving Experience without edits changed ${noopExperience.length} field(s): ${noopExperience.slice(0, 6).join("; ")}`);
      } else problems.push("Experience tab has no Save button");

      // 3. Edit a few Identity fields like a person would, save, reload, read back.
      const edits = { headline: "Lab Headline Edited", city: "Lab City", pronouns: "they/them", earliestStartDate: "3 weeks notice", phone: "(555) 010-0199" };
      await hub.eval(`location.hash = "#/profile"`);
      await openTab("identity");
      await hub.eval(`(() => {
        const f = document.getElementById("profile-edit-form");
        for (const [k, v] of Object.entries(${JSON.stringify(edits)})) {
          const el = f.elements[k];
          el.focus(); el.value = v;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const sel = f.elements.willingToRelocate; sel.value = "Yes"; sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      const p3before = await getProfile();
      await clickSave("#profile-edit-form button[type=submit]");
      const p3 = await getProfile();
      const stored = { headline: p3.personal?.headline, city: p3.personal?.city, pronouns: p3.personal?.pronouns, earliestStartDate: p3.workAuthAndEEO?.earliestStartDate, phone: p3.personal?.phone };
      for (const [k, v] of Object.entries(edits)) if (stored[k] !== v) problems.push(`Edited ${k} was stored as ${JSON.stringify(stored[k])}`);
      if (p3.workAuthAndEEO?.willingToRelocate !== "Yes") problems.push(`Edited willingToRelocate was stored as ${JSON.stringify(p3.workAuthAndEEO?.willingToRelocate)}`);
      // locationDisplay is derived from city, so it must follow the city edit.
      const touched = new Set([...Object.keys(edits), "willingToRelocate", "locationDisplay"]);
      if (!String(p3.personal?.locationDisplay || "").startsWith("Lab City")) problems.push(`Location line did not follow the city edit: ${JSON.stringify(p3.personal?.locationDisplay)}`);
      const collateral = meaningful(diff(p3before, p3)).filter((l) => !touched.has(l.split(":")[0].split(".").pop()));
      if (collateral.length) problems.push(`Saving 6 edits also changed: ${collateral.slice(0, 6).join("; ")}`);
      await hub.eval(`location.reload()`);
      await sleep(3000);
      await openTab("identity");
      const shown = await hub.eval(`(() => { const f = document.getElementById("profile-edit-form"); return f ? Object.fromEntries(${JSON.stringify(Object.keys(edits))}.map((k) => [k, f.elements[k]?.value])) : null; })()`);
      for (const [k, v] of Object.entries(edits)) if (shown?.[k] !== v) problems.push(`After reload the form shows ${k} = ${JSON.stringify(shown?.[k])}`);
      hub.close();
      return { ok: problems.length === 0, problem: problems.join(" | "), noopIdentity, noopExperience, collateral };
    }
  },
  {
    name: "prepare-all",
    title: "Prepare all from the Dashboard: every job is prepared, no more at once than the setting allows, nothing is sent",
    async run(ctx) {
      const { sw } = ctx;
      const hub = await resetWorkflow(ctx, "#/today");
      // Read the limit the way the extension does, so the check uses the real default (not a guess).
      const parallel = parallelRunsFrom((await sw.eval(`chrome.storage.local.get("jobify_settings").then((r) => r.jobify_settings || {})`)) || {});
      const started = await clickPrepareAll(hub);
      if (started.error) return { ok: false, problem: started.error };
      let maxAtOnce = 0;
      let maxTabs = 0;
      const t0 = Date.now();
      const settled = await waitFor(async () => {
        const apps = await getApps(sw);
        // Waiting jobs are also "In Flight" ("Queued (#n)"); only the ones actually working count against the limit.
        const working = apps.filter((a) => a.status === "In Flight" && !/queued/i.test(a.stepLabel || "")).length;
        maxAtOnce = Math.max(maxAtOnce, working);
        maxTabs = Math.max(maxTabs, (await listTabs()).filter(isFormTab).length);
        return { done: apps.length >= started.count && apps.every(runFinished), apps };
      }, { timeoutMs: 300000, everyMs: 1000 });
      const apps = settled.apps || settled.last?.apps || [];
      const forms = await scoreOpenForms(ctx);
      ctx.preparedAll = { apps, forms };
      const wrong = forms.reduce((n, f) => n + f.wrong, 0);
      const sent = apps.filter((a) => a.status === "Applied" || a.pipelineStage === "submitted");
      const problems = [];
      if (settled.timedOut) problems.push(`Runs did not all finish in 5 minutes (${apps.length} of ${started.count} recorded)`);
      if (apps.length !== started.count) problems.push(`"${started.label}" made ${apps.length} tracker rows`);
      if (maxAtOnce > parallel) problems.push(`${maxAtOnce} ran at once with the setting at ${parallel}`);
      if (sent.length) problems.push(`${sent.length} marked as sent in dry run`);
      if (wrong) problems.push(`${wrong} field(s) filled wrong`);
      const failed = apps.filter((a) => a.status === "Failed");
      if (failed.length) problems.push(`${failed.length} failed: ${failed.map((a) => `${a.company}: ${a.stepLabel || a.detail}`).join("; ").slice(0, 300)}`);
      return {
        ok: problems.length === 0,
        problem: problems.join(" | "),
        button: started.label,
        seconds: Math.round((Date.now() - t0) / 1000),
        parallelSetting: parallel,
        maxAtOnce,
        maxFormTabs: maxTabs,
        apps: apps.map((a) => `${a.company}: ${a.status} / ${a.holdReason || "-"} / ${a.stepLabel || ""}`),
        forms: forms.map((f) => `${f.company}: ${f.correct} right, ${f.wrong} wrong${f.consentFields ? `, consent ${f.consentHeld}/${f.consentFields} left for you` : ""}`),
        wrongFields: forms.flatMap((f) => f.wrongFields.map((w) => `${f.company} ${w}`))
      };
    }
  },
  {
    name: "consent-holds",
    title: "Consent boxes are never ticked for you, and those jobs wait for you",
    async run(ctx) {
      const prep = ctx.preparedAll;
      if (!prep) return { ok: false, skipped: true, problem: "Needs prepare-all first." };
      const withConsent = prep.forms.filter((f) => f.consentFields > 0);
      if (!withConsent.length) return { ok: false, skipped: true, problem: "None of the lab jobs has a consent question." };
      const problems = [];
      for (const f of withConsent) {
        if (f.consentHeld !== f.consentFields) problems.push(`${f.company}: ${f.consentFields - f.consentHeld} consent answer(s) were filled in`);
        const app = prep.apps.find((a) => a.company === f.company);
        if (!app) problems.push(`${f.company}: no tracker row`);
        else if (app.status !== "Needs You" && app.status !== "Filled") problems.push(`${f.company}: status ${app.status}`);
        else if (app.status === "Filled" && !app.holdReason) problems.push(`${f.company}: shows ready with no hold although consent is unanswered`);
      }
      return {
        ok: problems.length === 0,
        problem: problems.join(" | "),
        jobs: withConsent.map((f) => {
          const app = prep.apps.find((a) => a.company === f.company);
          return `${f.company}: ${f.consentHeld}/${f.consentFields} consent left blank; tracker ${app?.status} / ${app?.holdReason || "-"} / ${app?.stepLabel || ""}`;
        })
      };
    }
  },
  {
    name: "duplicate-guard",
    title: "Preparing a job that is already in the tracker does not make a second row or a second form tab",
    async run(ctx) {
      const { sw } = ctx;
      const prep = ctx.preparedAll;
      if (!prep?.apps?.length) return { ok: false, skipped: true, problem: "Needs prepare-all first." };
      const hub = ctx.hub;
      const target = prep.apps[0];
      const tabsBefore = (await listTabs()).filter(isFormTab).length;
      const keyOf = (u) => String(u || "").split(/[?#]/)[0].replace(/\/+$/, "");
      // Paste the same job link into "Add your own" like a person would.
      await hub.eval(`location.hash = "#/today"`);
      await sleep(1500);
      const opened = await hub.eval(`(() => { const b = document.querySelector('[data-action="open-url-modal"]'); if (!b) return false; b.click(); return true; })()`);
      if (!opened) return { ok: false, problem: "No \"Add your own\" button on the Dashboard." };
      await sleep(600);
      await hub.eval(`(() => { const t = document.getElementById("modal-job-url"); t.value = ${JSON.stringify(target.url)}; t.dispatchEvent(new Event("input", { bubbles: true })); t.form.requestSubmit(); return true; })()`);
      await sleep(12000);
      const apps = await getApps(sw);
      const rows = apps.filter((a) => keyOf(a.url) === keyOf(target.url));
      const tabsAfter = (await listTabs()).filter(isFormTab);
      const sameJobTabs = tabsAfter.filter((t) => keyOf(t.url) === keyOf(target.url) || t.url.startsWith(keyOf(target.url))).length;
      const toast = await hub.eval(`[...document.querySelectorAll(".toast, [role=status], [role=alert]")].map((x) => x.innerText.trim()).filter(Boolean).join(" | ").slice(0, 300)`);
      const problems = [];
      if (rows.length !== 1) problems.push(`${rows.length} tracker rows for the same job`);
      if (sameJobTabs > 1) problems.push(`${sameJobTabs} tabs open on the same job`);
      if (rows[0] && (rows[0].status === "Applied" || rows[0].pipelineStage === "submitted")) problems.push("the job was sent");
      return {
        ok: problems.length === 0,
        problem: problems.join(" | "),
        job: `${target.company}: ${target.url}`,
        rowStatus: rows.map((r) => `${r.status} / ${r.stepLabel || ""}`),
        formTabs: `${tabsBefore} -> ${tabsAfter.length}`,
        hubSaid: toast
      };
    }
  },
  {
    name: "stop-mid-run",
    title: "Stop during Prepare all: everything stops, nothing new starts, nothing keeps typing",
    async run(ctx) {
      const { sw } = ctx;
      const hub = await resetWorkflow(ctx, "#/today");
      const started = await clickPrepareAll(hub);
      if (started.error) return { ok: false, problem: started.error };
      // Lab runs take seconds, so press the Hub's own Stop button the moment it shows.
      const stopBtn = await waitFor(() => hub.eval(`(() => { const b = [...document.querySelectorAll('[data-action="stop"]')].find((x) => x.getClientRects().length && !x.disabled); if (!b) return { done: false }; b.click(); return { done: true, label: b.innerText.trim() }; })()`), { timeoutMs: 20000, everyMs: 150 });
      if (stopBtn.timedOut) return { ok: false, problem: "No Stop button showed on the Dashboard after Prepare all.", hubText: (await hub.eval("document.querySelector('main')?.innerText || ''")).slice(0, 400) };
      const atStop = await getApps(sw);
      const runningAtStop = atStop.filter((a) => !runFinished(a)).length;
      const stoppedAt = Date.now();
      await sleep(10000);
      const apps1 = await getApps(sw);
      const session1 = await sw.eval(`chrome.storage.local.get("jobify_auto_apply_session").then((r) => r.jobify_auto_apply_session || null)`);
      const forms1 = await scoreOpenForms(ctx);
      const tabs1 = (await listTabs()).filter(isFormTab).length;
      await sleep(15000);
      const apps2 = await getApps(sw);
      const forms2 = await scoreOpenForms(ctx);
      const tabs2 = (await listTabs()).filter(isFormTab).length;
      const changedForms = forms2.filter((f) => { const before = forms1.find((x) => x.form === f.form); return before && before.readbackHash !== f.readbackHash; }).map((f) => f.company);
      const problems = [];
      if (!runningAtStop && atStop.length >= started.count) problems.push("every job had already finished when Stop was pressed, so this run proved nothing");
      const stillRunning = apps1.filter((a) => !runFinished(a));
      if (stillRunning.length) problems.push(`10 s after Stop, ${stillRunning.length} still running: ${stillRunning.map((a) => `${a.company} (${a.stepLabel})`).join(", ")}`);
      if (session1?.running) problems.push("the run session still says running 10 s after Stop");
      if (apps2.length > apps1.length) problems.push(`${apps2.length - apps1.length} new job(s) started after Stop`);
      if (tabs2 > tabs1) problems.push(`${tabs2 - tabs1} new form tab(s) opened after Stop`);
      if (changedForms.length) problems.push(`form fields kept changing after Stop on ${changedForms.join(", ")}`);
      if (apps2.some((a) => a.status === "Applied")) problems.push("a job was sent");
      return {
        ok: problems.length === 0,
        problem: problems.join(" | "),
        stopButton: stopBtn.label,
        startedBeforeStop: apps1.length,
        runningAtStop,
        of: started.count,
        statusesAfterStop: apps2.map((a) => `${a.company}: ${a.status} / ${a.stepLabel || ""}`),
        enabledAfterStop: await sw.eval(`chrome.storage.local.get("jobify_settings").then((r) => r.jobify_settings?.enabled)`)
      };
    }
  },
  {
    name: "multi-page",
    title: "A multi-page form with sign-up: Jobify moves through the pages and stops before the final Submit in dry run",
    async run(ctx) {
      const { sw } = ctx;
      const hub = await resetWorkflow(ctx, "#/today");
      // A throwaway portal password, made up for this run only, for the practice page's sign-up step.
      const labPassword = `Lab-${Math.random().toString(36).slice(2, 10)}A9!`;
      await sw.eval(`chrome.storage.local.get("jobify_credentials_vault").then(async (r) => { await chrome.storage.local.set({ jobify_credentials_vault: { ...(r.jobify_credentials_vault || {}), portalPassword: ${JSON.stringify(labPassword)} } }); return true; })`);
      const url = `http://127.0.0.1:${HUB_PORT}/sandbox/auto-apply`;
      const runOnce = async () => {
        await hub.eval(`document.querySelector('[data-action="open-url-modal"]')?.click()`);
        await sleep(600);
        const pasted = await hub.eval(`(() => { const t = document.getElementById("modal-job-url"); if (!t) return false; t.value = ${JSON.stringify(url)}; t.form.requestSubmit(); return true; })()`);
        if (!pasted) return { error: "Could not paste the link into \"Add your own\"." };
        const settled = await waitFor(async () => {
          const app = (await getApps(sw)).find((a) => String(a.url || "").includes("/sandbox/auto-apply"));
          return { done: Boolean(app && runFinished(app)), app };
        }, { timeoutMs: 240000, everyMs: 1500 });
        const app = settled.app || settled.last?.app;
        const tab = (await listTabs()).find((t) => t.url.includes("/sandbox/auto-apply"));
        let audit = null;
        let page2 = null;
        let consentTicked = null;
        if (tab) {
          const page = await attach(tab);
          audit = await page.eval(`window.__AUTO_APPLY_AUDIT__ || null`).catch(() => null);
          page2 = await page.eval(`(() => { const f = document.getElementById("stage-step2"); if (!f) return null; const shown = f.getClientRects().length > 0; const filled = [...f.querySelectorAll("input, select, textarea")].filter((el) => el.type !== "hidden" && (el.type === "checkbox" || el.type === "radio" ? el.checked : String(el.value || "").trim())).length; return { shown, filled }; })()`).catch(() => null);
          consentTicked = await page.eval(`[...document.querySelectorAll("label")].filter((l) => /agree|terms|consent/i.test(l.innerText) && l.querySelector("input[type=checkbox]")?.checked).map((l) => l.innerText.trim().slice(0, 60))`).catch(() => null);
          page.close();
        }
        return { app, timedOut: settled.timedOut, audit, page2, consentTicked };
      };

      // 1. You have not confirmed the sign-up terms on this site: Jobify must stop and ask.
      const first = await runOnce();
      if (first.error) return { ok: false, problem: first.error };
      const problems = [];
      if (!first.app) problems.push("run 1: no tracker row");
      else if (first.app.status !== "Needs You" || !/consent/.test(first.app.holdReason || "")) problems.push(`run 1 (terms not confirmed): expected a consent hold, got ${first.app.status} / ${first.app.holdReason || "-"}`);
      if (first.consentTicked?.length) problems.push(`run 1 ticked consent boxes: ${first.consentTicked.join("; ")}`);
      if (first.audit?.step1) problems.push("run 1 went past sign-up without your confirmation");

      // The practice job is a fit check of its own; for this page-flow test the fictional candidate
      // has its listed qualifications. Put back afterwards.
      const savedProfile = await sw.eval(`chrome.storage.local.get("jobify_profile").then((r) => r.jobify_profile)`);
      const fitSkills = ["Python", "TypeScript", "React", "LangGraph", "Docker", "Kubernetes", "PyTorch", "Playwright", "RAG", "OpenTelemetry", "CI/CD"];
      await sw.eval(`chrome.storage.local.get("jobify_profile").then(async ({ jobify_profile: p }) => {
        const skills = ${JSON.stringify(fitSkills)};
        p.skillsCategories = { ...(p.skillsCategories || {}), "Lab fit": skills };
        p.allSkillsFlat = [...new Set([...(p.allSkillsFlat || []), ...skills])];
        await chrome.storage.local.set({ jobify_profile: p });
        return true;
      })`);
      // 2. You confirmed those two boxes for this site (as Jobify records when you approve them).
      const labels = ["I agree to create a candidate account and accept terms", "I agree to the Candidate Privacy Terms and Account Creation"];
      const keys = ["127.0.0.1"].flatMap((host) => labels.map((l) => `${host}|${l.replace(/[*\s]+/g, " ").trim().toLowerCase()}`));
      await resetWorkflow(ctx, "#/today");
      await sw.eval(`chrome.storage.local.set({ jobify_consent_confirmations: ${JSON.stringify(keys)} }).then(() => true)`);
      const second = await runOnce();
      await sw.eval(`chrome.storage.local.set({ jobify_consent_confirmations: [] }).then(() => true)`);
      await sw.eval(`chrome.storage.local.set({ jobify_profile: ${JSON.stringify(savedProfile)} }).then(() => true)`);
      const { app, audit, page2 } = second;
      if (!app) problems.push("run 2: no tracker row");
      else if (second.timedOut) problems.push(`run 2: still "${app.status}" after 4 minutes (${app.stepLabel})`);
      if (!audit?.step1) problems.push(`run 2 never got past page 1 (${app?.status} / ${app?.holdReason || "-"} / ${app?.stepLabel || ""})`);
      if (audit?.submitted) problems.push("run 2 pressed the final Submit in dry run");
      if (audit?.step1 && !page2?.shown) problems.push("run 2: page 2 is not showing");
      if (page2?.shown && !page2.filled) problems.push("run 2: page 2 was reached but left empty");
      return {
        ok: problems.length === 0,
        problem: problems.join(" | "),
        withoutConfirmation: first.app && `${first.app.status} / ${first.app.holdReason || "-"} / ${first.app.stepLabel || ""}`,
        withConfirmation: app && `${app.status} / ${app.holdReason || "-"} / ${app.stepLabel || ""}`,
        pagesSeen: audit && { applyNow: audit.clickedApplyNow, signUp: audit.signupVerifiedMatch, codeVerified: audit.otpVerified, page1: Boolean(audit.step1), submitted: audit.submitted },
        page2
      };
    }
  },
  {
    name: "ai-log-panel",
    title: "Settings in the extension Hub shows every question Jobify answered and how Gemini did",
    async run(ctx) {
      const { sw, extId } = ctx;
      const log = (await sw.eval(`chrome.storage.local.get("${AI_ANSWER_LOG_KEY}").then((r) => r["${AI_ANSWER_LOG_KEY}"] || [])`)) || [];
      const url = `chrome-extension://${extId}/hub/index.html#/settings`;
      await sw.eval(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true })`);
      const t = await pageTarget(`chrome-extension://${extId}/hub/index.html`);
      if (!t) return { ok: false, problem: "The extension Hub did not open." };
      const page = await attach(t);
      const seen = await waitFor(async () => {
        const text = await page.eval(`document.body.innerText`).catch(() => "");
        return { done: /AI answers \(local log\)/.test(text) && (/question/.test(text.split("AI answers (local log)")[1] || "")), text };
      }, { timeoutMs: 15000, everyMs: 500 });
      const panel = String(seen.text || seen.last?.text || "").split("AI answers (local log)")[1]?.split("Local Diagnostics")[0] || "";
      page.close();
      const problems = [];
      if (!panel) problems.push("No \"AI answers\" section in Settings");
      else if (log.length && !panel.includes(`${log.length} question`)) problems.push(`the panel does not show the ${log.length} logged question(s)`);
      if (log.length && log.some((e) => e.question) && !panel.includes(log.at(-1).question.slice(0, 30))) problems.push("the latest question is not listed");
      return { ok: problems.length === 0, problem: problems.join(" | "), logged: log.length, panel: panel.trim().slice(0, 600) };
    }
  },
  {
    name: "click-everything",
    title: "Every button, link, tab and toggle on every Jobify surface reacts and throws no error",
    async run(ctx) {
      const rows = await clickEverything(
        ctx,
        { cdpPort: CDP_PORT, attach, report, hubUrl: HUB },
        {
          surfaces: SURFACE,
          routes: ROUTES,
          log: (line) => console.log(line),
          // Save as it goes, so a long run that is cut short still leaves its results.
          onRow: (row) => {
            (report.clicks ||= []).push(row);
            if (report.clicks.length % 25 === 0) {
              fs.mkdirSync(REPORTS_DIR, { recursive: true });
              fs.writeFileSync(path.join(REPORTS_DIR, "latest.json"), JSON.stringify(report, null, 2) + "\n");
            }
          }
        }
      );
      report.clicks = rows;
      const bad = rows.filter((r) => r.problem);
      const notRetested = rows.filter((r) => String(r.note || "").startsWith("not re-tested")).length;
      const bySurface = {};
      for (const r of rows) {
        const b = (bySurface[r.surface] ||= { clicked: 0, problems: 0 });
        b.clicked++;
        if (r.problem) b.problems++;
      }
      return {
        ok: bad.length === 0,
        problem: bad.length ? `${bad.length} of ${rows.length} controls failed (see report.clicks)` : "",
        bySurface,
        notRetested,
        failures: bad.slice(0, 60).map((r) => `${r.surface} ${r.route} [${r.via ? r.via + " › " : ""}${r.label}] ${r.problem}`)
      };
    }
  }
];

async function main() {
  if (!CHROME_BIN) throw new Error("Google Chrome not found (set CHROME_PATH)");
  fs.mkdirSync(TMP, { recursive: true });
  const forms = loadForms();
  const labJobs = pickLabJobs(forms, 6);
  prepareExtensionCopy(EXT_COPY);
  useLabEvidence();
  trustLabHub();
  const feed = await buildLabFeed(labJobs);

  const { server: formsServer, posts } = await startFormsServer(forms);
  const proxy = await startProxy();
  const hubServer = await startHubServer();
  const { proc, browser, sw, extId } = await startChrome();
  const ctx = { sw, browser, extId, feed, labJobs, forms };
  // A timeout or Ctrl+C must not leave the lab Chrome holding its profile for the next run.
  const killAll = () => {
    try { proc.kill("SIGKILL"); } catch {}
    try { hubServer.proc.kill("SIGKILL"); } catch {}
    process.exit(130);
  };
  process.once("SIGINT", killAll);
  process.once("SIGTERM", killAll);
  try {
    await setupStorage(sw, feed, labJobs);
    await assertIsolated(sw);
    console.log(`Workflow lab: isolated Chrome, lab Hub on ${HUB}, ${labJobs.length} lab jobs\n`);
    for (const sc of SCENARIOS.filter((s) => !ONLY || ONLY.split(",").some((o) => s.name.startsWith(o)))) {
      const t0 = Date.now();
      let out;
      try {
        out = await sc.run(ctx);
      } catch (err) {
        out = { ok: false, problem: `Crashed: ${err.message}` };
      }
      out = { name: sc.name, title: sc.title, seconds: Math.round((Date.now() - t0) / 100) / 10, ...out };
      report.scenarios.push(out);
      console.log(`${out.ok ? "PASS" : out.skipped ? "SKIP" : "FAIL"}  ${sc.name}  (${out.seconds}s)  ${out.problem || ""}`);
    }
    report.submitAttempts = posts;
    // Every application question this run answered, and how Gemini did (see shared/ai_answer_log.js).
    const aiLog = (await sw.eval(`chrome.storage.local.get("${AI_ANSWER_LOG_KEY}").then((r) => r["${AI_ANSWER_LOG_KEY}"] || [])`).catch(() => [])) || [];
    report.aiAnswers = { summary: summarizeAiAnswerLog(aiLog), entries: aiLog };
    if (aiLog.length) {
      const sum = report.aiAnswers.summary;
      const secs = (ms) => (ms == null ? "-" : `${(ms / 1000).toFixed(1)}s`);
      console.log(`\nAI answers: ${sum.questions} question(s), ${sum.askedAi} sent to Gemini; ${Object.entries(sum.byOutcome).map(([k, n]) => `${k} ${n}`).join(", ")}. Gemini median ${secs(sum.medianMs)}, p90 ${secs(sum.p90Ms)}, max ${secs(sum.maxMs)}; too slow for the form ${sum.tooSlowForForm}, rate-limited ${sum.rateLimited}, timed out ${sum.timedOut}.`);
    }
    if (KEEP) {
      console.log(`\n--keep: Chrome DevTools at http://127.0.0.1:${CDP_PORT}, Hub at ${HUB}. Ctrl+C to stop.`);
      await new Promise(() => {});
    }
  } finally {
    sw.close();
    browser.close();
    proc.kill("SIGKILL");
    hubServer.proc.kill("SIGKILL");
    proxy.close();
    formsServer.close();
  }
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, "latest.json"), JSON.stringify(report, null, 2) + "\n");
  const failed = report.scenarios.filter((s) => !s.ok && !s.skipped).length;
  const passed = report.scenarios.filter((s) => s.ok).length;
  console.log(`\n${passed} passed, ${failed} failed, ${report.scenarios.length - passed - failed} skipped. Blocked requests: ${Object.keys(report.blockedRequests).length} host(s). Submit attempts: ${posts.length}.`);
  console.log(`Report: ${path.relative(ROOT, path.join(REPORTS_DIR, "latest.json"))}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
