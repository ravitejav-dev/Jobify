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

// The lab's job list: saved forms whose titles the fictional candidate can apply to.
function pickLabJobs(forms, count) {
  const ok = forms.filter((f) => !/\b(senior|sr\.?|staff|principal|lead|manager|director|head)\b/i.test(f.job?.title || ""));
  const gh = ok.filter((f) => f.ats === "greenhouse");
  const lv = ok.filter((f) => f.ats === "lever");
  const out = [];
  while (out.length < count && (gh.length || lv.length)) {
    if (gh.length) out.push(gh.shift());
    if (out.length < count && lv.length) out.push(lv.shift());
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

async function setupStorage(sw, feed) {
  const overrides = JSON.parse(fs.readFileSync(path.join(ROOT, "backend/form_bench/bench_profile.json"), "utf8"));
  let stored = null;
  for (let i = 0; i < 40 && !stored?.jobify_profile; i++) {
    await sleep(250);
    stored = await sw.eval(`chrome.storage.local.get(["jobify_profile", "jobify_settings"])`);
  }
  if (!stored?.jobify_profile) throw new Error("Extension storage was never initialised");
  const profile = deepMerge(stored.jobify_profile, overrides);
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
  const labJobs = pickLabJobs(forms, 5);
  prepareExtensionCopy(EXT_COPY);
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
    await setupStorage(sw, feed);
    await assertIsolated(sw);
    console.log(`Workflow lab: isolated Chrome, lab Hub on ${HUB}, ${labJobs.length} lab jobs\n`);
    for (const sc of SCENARIOS.filter((s) => !ONLY || s.name.startsWith(ONLY))) {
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
