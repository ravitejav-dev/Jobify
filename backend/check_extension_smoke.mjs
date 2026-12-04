#!/usr/bin/env node
// Loads the unpacked extension in a clean Chrome profile and checks every surface against
// local pages only. It never opens a live career site and never submits anything.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AUDIT } from "./ui_audit.mjs";


// Sample job mail for the Hub's Inbox checks (example.com addresses only).
const SAMPLE_INBOX = () => {
  const at = (h) => new Date(Date.now() - h * 3600000).toISOString();
  return {
    syncedAt: at(0),
    readIds: [],
    messages: [
      { id: "smoke-alert", from: "LinkedIn Job Alerts <alerts@example.com>", subject: "software engineer: 2 new jobs", date: at(1), snippet: "Your job alert for software engineer", body: "Your job alert for software engineer\n\nSoftware Engineer, Backend\nExample Co\nAustin, TX", category: "Job alerts", appId: null, company: "",
        alertJobs: [
          { jobId: "3900000001", title: "Software Engineer, Backend", company: "Example Co", location: "Austin, TX", url: "https://www.linkedin.com/jobs/view/3900000001/", receivedAt: at(1) },
          { jobId: "3900000002", title: "Machine Learning Engineer", company: "Sample Labs", location: "Remote", url: "https://www.linkedin.com/jobs/view/3900000002/", receivedAt: at(1) }
        ] },
      { id: "smoke-interview", from: "Recruiting <talent@example.com>", subject: "Interview availability for Software Engineer", date: at(3), snippet: "We'd like to schedule a phone screen.", body: "Hi,\n\nWe'd like to schedule a phone screen. Please share your availability.", category: "Interview", appId: null, company: "", alertJobs: [] }
    ],
    alertJobs: [
      { jobId: "3900000001", title: "Software Engineer, Backend", company: "Example Co", location: "Austin, TX", url: "https://www.linkedin.com/jobs/view/3900000001/", receivedAt: at(1) },
      { jobId: "3900000002", title: "Machine Learning Engineer", company: "Sample Labs", location: "Remote", url: "https://www.linkedin.com/jobs/view/3900000002/", receivedAt: at(1) }
    ]
  };
};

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

// A local form with two questions Jobify holds for the user: a "select all that apply" group
// and a Yes/No radio. Submitting it only records the values on the page.
const NEEDS_YOU_FORM = `<!doctype html><title>Engineer - Sandbox Co</title><h1>Apply: Engineer</h1>
<form id="f" onsubmit="event.preventDefault(); if (!document.querySelector('[name=office]:checked') || !document.querySelector('[name=reloc]:checked')) return; document.body.dataset.submitted = JSON.stringify({ office: [...document.querySelectorAll('[name=office]:checked')].map((c) => c.value), reloc: document.querySelector('[name=reloc]:checked').value }); this.outerHTML = '<h2>Thank you for applying! Your application has been submitted.</h2>';">
<fieldset class="application-question"><legend>Which office are you applying to? (Select both if appropriate) *</legend>
<label><input type="checkbox" name="office" value="sf"> San Francisco HQ</label><label><input type="checkbox" name="office" value="nyc"> New York City</label></fieldset>
<fieldset class="application-question"><legend>Are you open to relocating for this role? *</legend>
<label><input type="radio" name="reloc" value="yes" required> Yes</label><label><input type="radio" name="reloc" value="no" required> No</label></fieldset>
<button type="submit">Submit application</button></form>`;

// A required field that shows a value the form's own state never took (it was typed before the
// page was ready, or the page redrew), as seen on Greenhouse forms that rejected First Name and
// Email although both showed values. Only an input event updates the state here.
const STALE_VALUE_FORM = `<!doctype html><title>Engineer - Stale Co</title><h1>Apply: Engineer</h1>
<form id="f" onsubmit="event.preventDefault()"><label for="first_name">First Name<span>*</span></label>
<input id="first_name" type="text" aria-required="true" required aria-errormessage="first_name-error" aria-describedby="first_name-error">
<p id="first_name-error" class="error">First Name is required</p><button type="submit">Submit application</button></form>
<script>
  window.formState = { first_name: "" };
  const field = document.getElementById("first_name");
  field.addEventListener("input", () => { window.formState.first_name = field.value; });
  field.value = "Example";
  field.setAttribute("aria-invalid", "true");
</script>`;

// Repairs a field the page says is empty although it shows a value, without touching what it shows.
async function staleValueHeal(ctl) {
  const page = await openTab(`http://127.0.0.1:${PAGE_PORT}/stale-value`);
  await sleep(2500);
  const out = await ctl.eval(`(async () => {
    const tab = (await chrome.tabs.query({})).find((t) => (t.url || "").includes("/stale-value"));
    const read = async () => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: () => ({ shown: document.getElementById("first_name").value, state: window.formState.first_name }) }))[0].result;
    const before = await read();
    const [healed] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: async () => {
      const r = await window.__JOBIFY_ADAPTERS__.healFormValidationErrors({});
      return { healedCount: r.healedCount };
    } });
    const after = await read();
    return { before, healed: healed.result, after };
  })()`);
  await closeTab(page);
  return out;
}

// Holds the local form as Needs You, answers it from the Hub panel and reports what happened.
async function answerFromHub(extId, ctl, { dryRun, shots = null }) {
  const form = await openTab(`http://127.0.0.1:${PAGE_PORT}/needs-you?dry=${dryRun ? 1 : 0}`);
  await sleep(2500);
  const out = await ctl.eval(`(async () => {
    await chrome.storage.local.get("jobify_settings").then((r) => chrome.storage.local.set({ jobify_settings: { ...(r.jobify_settings || {}), tailoringDryRun: ${dryRun}, autoSubmitEnabled: true } }));
    const tab = (await chrome.tabs.query({})).find((t) => (t.url || "").includes("/needs-you?dry=${dryRun ? 1 : 0}"));
    const [armed] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.__JOBIFY_ADAPTERS__.armHumanAssistAutoSubmitWatcher({ applicationId: "ny1", autoSubmitOnResolve: true }) });
    const now = new Date().toISOString();
    await chrome.storage.local.set({ jobify_applications: [{ id: "ny1", company: "Sandbox Co", role: "Engineer", status: "Needs You", pipelineStage: "needs_you", holdReason: "unanswered_questions", url: tab.url, workerTabId: tab.id, autoSubmitArmed: ${!dryRun}, errorFields: armed.result.fields, createdAt: now, updatedAt: now }] });
    return { fields: armed.result.fields.map((f) => [f.kind, f.options.length, f.multi]) };
  })()`);
  const hub = await openTab(`chrome-extension://${extId}/hub/index.html#/tracker`);
  await sleep(2000);
  // With a screenshot folder, keep pictures of the Needs you panel and the answer window.
  if (shots && dryRun) {
    await hub.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    fs.writeFileSync(path.join(shots, "hub-needs-you-tracker-1440.png"), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await hub.eval(`document.querySelector("[data-answer-app=ny1]")?.click()`);
    for (let i = 0; i < 20 && !(await hub.eval(`Boolean(document.querySelector("form[data-answer-needs-you]"))`)); i++) await sleep(200);
    await sleep(400);
    fs.writeFileSync(path.join(shots, "hub-needs-you-answer-1440.png"), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await hub.eval(`document.querySelector("#modal")?.close()`);
    await sleep(300);
  }
  const modal = await hub.eval(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector("[data-answer-app=ny1]")?.click();
    for (let i = 0; i < 30 && !document.querySelector("form[data-answer-needs-you]"); i++) await wait(200);
    const form = document.querySelector("form[data-answer-needs-you]");
    if (!form) return { opened: false };
    const questions = form.querySelectorAll("fieldset[data-answer-index]").length;
    form.querySelectorAll("fieldset.answer-q input[type=checkbox]").forEach((b) => { b.checked = true; });
    [...form.querySelectorAll("input[type=radio]")].find((r) => r.value === "No").checked = true;
    form.querySelector("button[type=submit]").click();
    for (let i = 0; i < 30 && document.querySelector("#modal").open; i++) await wait(200);
    return { opened: true, questions, closed: !document.querySelector("#modal").open, error: form.querySelector(".answer-error")?.textContent || "" };
  })()`, 30000);
  let page = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    page = await form.eval(`({ submitted: document.body.dataset.submitted || "", office: [...document.querySelectorAll("[name=office]:checked")].map((c) => c.value), reloc: document.querySelector("[name=reloc]:checked")?.value || "" })`).catch(() => page);
    if (page?.submitted || (dryRun && i > 6)) break;
  }
  let app = "";
  for (let i = 0; i < 16 && app !== "Applied"; i++) {
    app = await ctl.eval(`chrome.storage.local.get("jobify_applications").then((r) => r.jobify_applications.find((a) => a.id === "ny1")?.status)`);
    if (dryRun) break;
    await sleep(500);
  }
  await closeTab(hub);
  await closeTab(form);
  return { ...out, modal, page, app, problems: hub.problems };
}

// The answer window for a job held only on a consent statement: the statement shows once and in
// full, nothing spills out at phone or desktop width, and "I consent" saves the exact key.
async function consentFromHub(extId, ctl, shots = null) {
  const statement = "By submitting my application, I certify that the information provided (including in my resume/CV) is true and correct. I understand that any misrepresentations or false statements made in connection with the recruitment process may be grounds for disqualification from further consideration for employment or, if employed, separation of employment.";
  const key = "careers.example.com|" + statement.toLowerCase().slice(0, 220);
  await ctl.eval(`(async () => {
    const now = new Date().toISOString();
    await chrome.storage.local.set({ jobify_consent_confirmations: [], jobify_applications: [{ id: "cs1", company: "Example Consent Co", role: "Machine Learning Engineer", status: "Needs You", pipelineStage: "needs_you", holdReason: "consent_required", url: "https://careers.example.com/jobs/1", consentItems: [{ key: ${JSON.stringify(key)}, label: ${JSON.stringify(statement.slice(0, 220))} }], errorFields: [{ key: "c1", label: ${JSON.stringify(statement + " (required)")}, input: "consent", required: true }], createdAt: now, updatedAt: now }] });
  })()`);
  const hub = await openTab(`chrome-extension://${extId}/hub/index.html#/tracker`);
  await sleep(1800);
  const results = [];
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      await hub.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await hub.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.querySelector("#modal")?.open && document.querySelector("#modal").close()`);
      await sleep(300);
      await hub.eval(`document.querySelector("[data-answer-app=cs1]")?.click()`);
      for (let i = 0; i < 20 && !(await hub.eval(`Boolean(document.querySelector("form[data-answer-needs-you] [data-consent-inline]"))`)); i++) await sleep(200);
      await sleep(300);
      const audit = await hub.eval(AUDIT);
      const view = await hub.eval(`(() => {
        const form = document.querySelector("form[data-answer-needs-you]");
        const text = form?.innerText || "";
        return { heading: document.querySelector(".answer-card h2")?.innerText || "", times: text.split("separation of employment").length - 1, rows: form?.querySelectorAll("[data-consent-row]").length || 0, submitDisabled: form?.querySelector("button[type=submit]")?.disabled ?? null };
      })()`);
      results.push({ width, theme, ...view, issues: audit.issues.filter((i) => i.rule === "clipped" || i.rule === "contrast"), overflow: audit.overflow });
      if (shots && theme === "light") fs.writeFileSync(path.join(shots, `hub-consent-${width}.png`), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
  }
  await hub.eval(`document.querySelector("[data-consent-inline]")?.click()`);
  await sleep(800);
  const after = await hub.eval(`({ done: Boolean(document.querySelector(".consent-done")), submitEnabled: document.querySelector("form[data-answer-needs-you] button[type=submit]")?.disabled === false })`);
  if (shots) fs.writeFileSync(path.join(shots, "hub-consent-done-390.png"), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  const saved = await ctl.eval(`chrome.storage.local.get("jobify_consent_confirmations").then((r) => (r.jobify_consent_confirmations || []).includes(${JSON.stringify(key)}))`);
  await hub.eval(`document.querySelector("#modal")?.close()`);
  await ctl.eval(`chrome.storage.local.set({ jobify_applications: [], jobify_consent_confirmations: [] })`);
  await closeTab(hub);
  return { results, after, saved, problems: hub.problems };
}

// Tracker → Answer all: each question once across held jobs, written answers kept per company,
// answers saved to the bank, and a job only restarts once nothing else is left for it.
// Dashboard "Today" numbers from a seeded tracker, at desktop and phone widths, plus the count on
// the Jobify icon. Tiles must show the tracker's own numbers and nothing may be clipped.
async function todayNumbers(extId, ctl, shots = null) {
  const badge = await ctl.eval(`(async () => {
    const now = Date.now();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const at = (min) => new Date(Math.max(startOfToday.getTime() + 1000, now - min * 60000)).toISOString();
    await chrome.storage.local.set({ jobify_applications: [
      { id: "t1", company: "Example One", role: "Engineer", status: "Applied", appliedAt: at(30), updatedAt: at(30), elapsedSeconds: 180 },
      { id: "t2", company: "Example Two", role: "Engineer", status: "Applied", appliedAt: at(20), updatedAt: at(20), elapsedSeconds: 300 },
      { id: "t3", company: "Example Three", role: "Engineer", status: "Needs You", holdReason: "consent_required", consentItems: [{ label: "I agree" }], updatedAt: at(10) },
      { id: "t4", company: "Example Four", role: "Engineer", status: "In Flight", createdAt: at(1), updatedAt: at(1) }
    ] });
    await new Promise((r) => setTimeout(r, 500));
    return chrome.action.getBadgeText({});
  })()`);
  const hub = await openTab(`chrome-extension://${extId}/hub/index.html#/today`);
  await sleep(2500);
  const results = [];
  for (const width of [1440, 390]) {
    await hub.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    await sleep(500);
    results.push(await hub.eval(`(() => {
      const panel = document.querySelector(".today-kpis");
      const tiles = panel ? [...panel.querySelectorAll(".kpi")] : [];
      const clipped = tiles.filter((t) => t.scrollWidth > t.clientWidth + 1 || t.getBoundingClientRect().right > innerWidth + 1).length;
      return { width: ${width}, tiles: tiles.length, values: tiles.map((t) => t.querySelector("strong")?.textContent.trim()), text: panel?.textContent.replace(/\\s+/g, " ").trim() || "", clipped, pageOverflow: document.documentElement.scrollWidth - innerWidth };
    })()`));
    if (shots) fs.writeFileSync(path.join(shots, `hub-today-numbers-${width}.png`), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  }
  await closeTab(hub);
  await ctl.eval(`chrome.storage.local.set({ jobify_applications: [] }).then(() => new Promise((r) => setTimeout(r, 300))).then(() => chrome.action.getBadgeText({}))`).then((after) => results.push({ badgeAfterClear: after }));
  return { badge, results };
}

async function answerAllFromHub(extId, ctl, shots = null) {
  await ctl.eval(`(async () => {
    const now = new Date().toISOString();
    const reloc = (key) => ({ key, label: "Are you willing to relocate for this role?*", options: ["Yes", "No"], required: true });
    await chrome.storage.local.set({ jobify_saved_answers: [], jobify_applications: [
      { id: "aa1", company: "Example Alpha Co", role: "ML Engineer", status: "Needs You", pipelineStage: "needs_you", holdReason: "unanswered_questions", url: "https://careers.example.com/alpha/1", errorFields: [reloc("r1"), { key: "w1", label: "Why do you want to work at Example Alpha Co? Tell us what draws you to our mission.", kind: "textarea", required: true }], createdAt: now, updatedAt: now },
      { id: "aa2", company: "Example Beta Co", role: "Backend Engineer", status: "Needs You", pipelineStage: "needs_you", holdReason: "unanswered_questions", url: "https://careers.example.com/beta/2", errorFields: [reloc("r2"), { key: "s2", label: "Earliest start date", required: true }], createdAt: now, updatedAt: now },
      { id: "aa3", company: "Example Gamma Co", role: "Data Engineer", status: "Needs You", pipelineStage: "needs_you", holdReason: "consent_required", url: "https://careers.example.com/gamma/3", consentItems: [{ key: "careers.example.com|i agree", label: "I agree" }], errorFields: [], createdAt: now, updatedAt: now }
    ] });
  })()`);
  const hub = await openTab(`chrome-extension://${extId}/hub/index.html#/tracker`);
  await sleep(1800);
  const results = [];
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      await hub.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await hub.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.querySelector("#modal")?.open && document.querySelector("#modal").close()`);
      await sleep(300);
      await hub.eval(`document.querySelector("[data-action=answer-all]")?.click()`);
      for (let i = 0; i < 15 && !(await hub.eval(`Boolean(document.querySelector("form[data-answer-needs-you]"))`)); i++) await sleep(200);
      await sleep(200);
      const audit = await hub.eval(AUDIT);
      const view = await hub.eval(`(() => {
        const form = document.querySelector("form[data-answer-needs-you]");
        const text = form?.closest(".answer-card")?.innerText || "";
        return { heading: document.querySelector(".answer-card h2")?.innerText || "", questions: form?.querySelectorAll("fieldset[data-answer-index]").length || 0, relocTimes: text.split("willing to relocate").length - 1, sharedFor: text.includes("For Example Alpha Co, Example Beta Co"), drafts: form?.querySelectorAll("[data-draft-answer]").length || 0, consentNote: text.includes("Example Gamma Co") };
      })()`);
      results.push({ width, theme, ...view, issues: audit.issues.filter((i) => i.rule === "clipped" || i.rule === "contrast"), overflow: audit.overflow });
      if (shots && theme === "light") fs.writeFileSync(path.join(shots, `hub-answer-all-${width}.png`), Buffer.from((await hub.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
  }
  // Answer only the shared question: both jobs still need something else, so neither restarts.
  await hub.eval(`(() => { const set = [...document.querySelectorAll("form[data-answer-needs-you] fieldset[data-answer-index]")].find((f) => /relocate/.test(f.innerText)); set.querySelector("input[value=No]").click(); document.querySelector("form[data-answer-needs-you] button[type=submit]").click(); })()`);
  await sleep(1500);
  const after = await ctl.eval(`chrome.storage.local.get(["jobify_saved_answers", "jobify_applications"]).then((r) => ({ saved: (r.jobify_saved_answers || []).filter((a) => /relocate/i.test(a.questionLabel) && a.answer === "No" && a.userConfirmed === true).length, statuses: (r.jobify_applications || []).map((a) => a.status) }))`);
  const closed = await hub.eval(`!document.querySelector("#modal")?.open`);
  await ctl.eval(`chrome.storage.local.set({ jobify_applications: [], jobify_saved_answers: [] })`);
  await closeTab(hub);
  return { results, after, closed, problems: hub.problems };
}

async function main() {
  if (!CHROME) throw new Error("Chrome not found. Set CHROME_PATH.");
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.rmSync(EXT_COPY, { recursive: true, force: true });
  fs.cpSync(SOURCE_EXT, EXT_COPY, { recursive: true, filter: (s) => path.basename(s) !== "local_secrets.json" });
  const plain = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url.startsWith("/needs-you")) return res.end(NEEDS_YOU_FORM);
    if (req.url.startsWith("/stale-value")) return res.end(STALE_VALUE_FORM);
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
      ["hub", "hub/index.html", [[360, 780], [768, 1024], [1440, 900], [1920, 1080]], ["today", "jobs", "queue", "tracker", "tracker/pipeline", "inbox", "review", "resume", "interview", "network", "profile", "portals", "sources", "settings"]]
    ]) {
      const c = await openTab(`chrome-extension://${extId}/${rel}`);
      await sleep(1200);
      if (name === "hub") {
        // Throwaway test profile: seed sample portal rows so the Connected portals table is audited, not just its empty state.
        const at = new Date().toISOString();
        await c.eval(`chrome.storage.local.set({ jobify_portal_accounts_v1: {
          "sample.wd1.myworkdayjobs.com": { host: "sample.wd1.myworkdayjobs.com", ats: "Workday", status: "captcha", hasAccount: false, companies: ["Sample Co"], lastUrl: "https://sample.wd1.myworkdayjobs.com/External", lastEventAt: ${JSON.stringify(at)} },
          "job-boards.greenhouse.io": { host: "job-boards.greenhouse.io", ats: "Greenhouse", status: "guest", hasAccount: false, companies: ["Example Labs"], lastUrl: "https://job-boards.greenhouse.io/example", lastEventAt: ${JSON.stringify(at)} }
        }, jobify_inbox_v1: ${JSON.stringify(SAMPLE_INBOX())} }).then(() => location.reload())`);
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
            if (shots && (!view || ["overview", "jobs", "tracker", "today", "queue", "portals"].includes(view)) && [360, 1440].includes(width)) {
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
    // A forced fill from a fresh profile reads every board (649 sources, rate-limited per host),
    // so leave enough headroom without relaxing what the result must contain.
    const jobs = await ctl.eval(`chrome.runtime.sendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: { forceRefresh: true, limit: 1000 } }).then((r) => {
      const list = r?.jobs || [];
      return { total: list.length, h1bTrue: list.filter((j) => j.h1bSponsor === true).length, seeded: list.filter((j) => j.seeded).length, error: r?.error || null };
    })`, 420000);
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
        activeChips: document.querySelectorAll(".fchip.on:not(.all-filters)").length,
        allFiltersBadge: Number(document.querySelector("[data-action=all-filters] b")?.textContent || 0),
        drawer: await (async () => {
          document.querySelector("[data-action=all-filters]")?.click();
          await wait(400);
          const d = document.getElementById("modal");
          const showCount = () => Number((d.querySelector(".fd-foot .btn.primary")?.textContent || "").replace(/[^0-9]/g, ""));
          const total = () => Number((document.querySelector(".result-count")?.textContent || "").match(/^[\\d,]+/)?.[0]?.replace(/,/g, "") || 0);
          const out = { open: d.open && d.classList.contains("filters-drawer"), groups: d.querySelectorAll(".fd-group").length, countMatches: showCount() === total() };
          d.querySelector("input[name=sortBy][value=pay]")?.click();
          await wait(700);
          out.staysOpen = d.open;
          out.sortedByPay = /highest pay/.test(document.querySelector(".result-count")?.textContent || "");
          d.querySelector(".fd-foot .btn.primary")?.click();
          await wait(200);
          out.closed = !d.open;
          return out;
        })(),
        cards: document.querySelectorAll(".jcard[data-job]").length,
        explained: Boolean(document.querySelector(".empty")),
        dropButtons: document.querySelectorAll("[data-drop-filter]").length
      };
    })()`, 30000);
    await hub.eval(`localStorage.removeItem("jobify.filters")`).catch(() => null);
    {
      const dr = report.hubFilters.drawer || {};
      if (!dr.open || dr.groups < 10 || !dr.countMatches || !dr.staysOpen || !dr.sortedByPay || !dr.closed || report.hubFilters.allFiltersBadge < 3) report.problems.push(`Hub All filters panel: ${JSON.stringify({ ...dr, badge: report.hubFilters.allFiltersBadge })}`);
    }
    if (!report.hubFilters.filtersApplied || report.hubFilters.activeChips < 2) report.problems.push(`Hub filters: could not apply the visa filter set ${JSON.stringify(report.hubFilters)}`);
    if (!report.hubFilters.cards && !report.hubFilters.dropButtons) report.problems.push("Hub filters: no jobs and no explanation for the common visa filter set");
    await closeTab(hub);
    // Inbox: the seeded sample mail lists, opens in the reading pane with its alert jobs, and the
    // LinkedIn alert jobs show on Browse jobs.
    {
      const box = await openTab(`chrome-extension://${extId}/hub/index.html#/inbox`);
      await sleep(1500);
      report.inboxUi = await box.eval(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 40 && !document.querySelector(".mail-item"); i++) await wait(150);
        const items = document.querySelectorAll(".mail-item").length;
        document.querySelector(".mail-item")?.click();
        await wait(500);
        const body = (document.querySelector(".mail-read .mail-body")?.textContent || "").length;
        const alertRows = document.querySelectorAll(".mail-read .alert-job").length;
        const subnav = [...document.querySelectorAll(".subnav a")].map((a) => a.textContent.replace(/\\d+/g, "").trim()).join("|");
        location.hash = "#/jobs";
        for (let i = 0; i < 40 && !document.querySelector(".alerts-strip .alert-job"); i++) await wait(150);
        return { items, body, alertRows, subnav, strip: document.querySelectorAll(".alerts-strip .alert-job").length };
      })()`, 30000);
      if (report.inboxUi.items < 2 || report.inboxUi.body < 20 || report.inboxUi.alertRows < 2 || report.inboxUi.strip < 1 || report.inboxUi.subnav !== "Applications|Pipeline|Inbox") report.problems.push(`Inbox: ${JSON.stringify(report.inboxUi)}`);
      await closeTab(box);
    }
    // The Hub's Saved answers form sends { savedAnswer }; a saved answer stays user-confirmed after an edit.
    // Dashboard applications card: 30 seeded applications show 12 per page with page buttons,
    // page 2 shows the next 12, and a status tab filters and starts again at page 1.
    {
      const before = await ctl.eval(`chrome.storage.local.get("jobify_applications").then((r) => r.jobify_applications || [])`);
      await ctl.eval(`chrome.storage.local.set({ jobify_applications: Array.from({ length: 30 }, (_, i) => ({ id: "dash_" + i, company: "Example Co " + i, role: "Engineer " + i, url: "https://boards.greenhouse.io/example/jobs/" + (1000 + i), status: i < 4 ? "Failed" : "Applied", appliedAt: new Date(Date.now() - i * 60000).toISOString(), updatedAt: new Date(Date.now() - i * 60000).toISOString() })) })`);
      const dash = await openTab(`chrome-extension://${extId}/hub/index.html#/today`);
      await sleep(1500);
      report.dashTable = await dash.eval(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 40 && document.querySelectorAll(".apps-card .tr:not(.th)").length < 12; i++) await wait(150);
        const rows = () => document.querySelectorAll(".apps-card .tr:not(.th)").length;
        const showing = () => (document.querySelector(".pager-bar .caption")?.textContent || "").replace(/\\s+/g, " ").trim();
        const first = { rows: rows(), showing: showing(), pages: [...document.querySelectorAll(".pages .pg")].map((b) => b.textContent).join(" ") };
        document.querySelector('.pages .pg[data-page="2"]')?.click();
        await wait(300);
        const second = { rows: rows(), showing: showing(), firstCompany: document.querySelector(".apps-card .tr:not(.th) strong")?.textContent };
        document.querySelector('.seg-tabs [data-tab="Failed"]')?.click();
        await wait(300);
        const failed = { rows: rows(), showing: showing() };
        document.querySelector('.seg-tabs [data-tab="All"]')?.click();
        await wait(200);
        return { first, second, failed, topCards: document.querySelectorAll(".top-row .topcard").length, wall: Boolean(document.querySelector("#jobs-dynamic-area")) };
      })()`, 30000);
      await closeTab(dash);
      await ctl.eval(`chrome.storage.local.set({ jobify_applications: ${JSON.stringify(before)} })`);
      const t = report.dashTable;
      if (t.first.rows !== 12 || t.first.showing !== "Showing 1–12 of 30" || !/« ‹ 1 2 3 › »/.test(t.first.pages) || t.second.rows !== 12 || t.second.showing !== "Showing 13–24 of 30" || t.second.firstCompany !== "Example Co 12" || t.failed.rows !== 4 || t.failed.showing !== "Showing 1–4 of 4" || t.wall) report.problems.push(`Dashboard applications table: ${JSON.stringify(t)}`);
    }
    report.savedAnswer = await ctl.eval(`(async () => {
      const send = (payload) => chrome.runtime.sendMessage({ type: "UPSERT_SAVED_ANSWER", payload });
      const first = await send({ savedAnswer: { questionLabel: "Smoke test saved question", answer: "first", userConfirmed: true } });
      const edit = await send({ savedAnswer: { id: first?.item?.id, questionLabel: "Smoke test saved question", answer: "second" } });
      const empty = await send({});
      const all = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
      const item = (all?.state?.savedAnswers || []).find((x) => x.id === first?.item?.id);
      if (item) await chrome.runtime.sendMessage({ type: "DELETE_SAVED_ANSWER", payload: { id: item.id } });
      return { saved: Boolean(first?.ok), edited: Boolean(edit?.ok), answer: item?.answer, confirmed: item?.userConfirmed === true, emptyRejected: empty?.ok === false };
    })()`);
    if (!report.savedAnswer.saved || !report.savedAnswer.edited || report.savedAnswer.answer !== "second" || !report.savedAnswer.confirmed || !report.savedAnswer.emptyRejected) report.problems.push(`Saved answers: ${JSON.stringify(report.savedAnswer)}`);
    report.needsYou = { dryRun: await answerFromHub(extId, ctl, { dryRun: true, shots }), submit: await answerFromHub(extId, ctl, { dryRun: false }) };
    {
      const { dryRun: d, submit: n } = report.needsYou;
      const asked = (r) => r.modal?.opened && r.modal.closed && r.modal.questions === 2 && r.fields?.some(([kind, count, multi]) => kind === "checkbox_group" && count === 2 && multi);
      if (!asked(d) || d.page?.submitted || d.page?.reloc !== "no" || d.page?.office?.length !== 2) report.problems.push(`Needs You answers (dry run): ${JSON.stringify(d)}`);
      if (!asked(n) || n.page?.submitted !== JSON.stringify({ office: ["sf", "nyc"], reloc: "no" }) || n.app !== "Applied") report.problems.push(`Needs You answers (submit): ${JSON.stringify(n)}`);
      if (d.problems?.length || n.problems?.length) report.problems.push(`Needs You panel: ${(d.problems || []).concat(n.problems || [])[0]}`);
    }
    report.consent = await consentFromHub(extId, ctl, shots);
    {
      const c = report.consent;
      const bad = c.results.filter((r) => r.heading !== "1 consent needed" || r.times !== 1 || r.rows !== 1 || r.submitDisabled !== true || r.issues.length || r.overflow > 1);
      if (bad.length || !c.after.done || !c.after.submitEnabled || !c.saved || c.problems?.length) report.problems.push(`Consent window: ${JSON.stringify({ bad: bad.slice(0, 2), after: c.after, saved: c.saved, problems: (c.problems || []).slice(0, 2) })}`);
    }
    report.answerAll = await answerAllFromHub(extId, ctl, shots);
    {
      const a = report.answerAll;
      const bad = a.results.filter((r) => r.heading !== "3 questions across 2 jobs" || r.questions !== 3 || r.relocTimes !== 1 || !r.sharedFor || r.drafts !== 1 || !r.consentNote || r.issues.length || r.overflow > 1);
      if (bad.length || a.after.saved !== 1 || a.after.statuses.some((s) => s !== "Needs You") || !a.closed || a.problems?.length) report.problems.push(`Answer all: ${JSON.stringify({ bad: bad.slice(0, 2), after: a.after, closed: a.closed, problems: (a.problems || []).slice(0, 2) })}`);
    }
    report.staleValue = await staleValueHeal(ctl);
    {
      const v = report.staleValue;
      if (v.before?.state !== "" || v.after?.shown !== "Example" || v.after?.state !== "Example" || !(v.healed?.healedCount >= 1)) report.problems.push(`Stale value repair: ${JSON.stringify(v)}`);
    }
    report.today = await todayNumbers(extId, ctl, shots);
    {
      const t = report.today;
      const views = t.results.filter((r) => r.width);
      const bad = views.filter((r) => r.tiles !== 4 || r.values.join("|") !== "2|1|1|3 min" || !/Consent needed 1/.test(r.text) || r.clipped || r.pageOverflow > 1);
      if (t.badge !== "1" || bad.length || t.results.at(-1)?.badgeAfterClear !== "") report.problems.push(`Today numbers: ${JSON.stringify({ badge: t.badge, bad, after: t.results.at(-1) })}`);
    }
    // Settings → Start fresh: clears activity, keeps the profile, and still blocks jobs already sent.
    report.startFresh = await ctl.eval(`(async () => {
      const now = new Date().toISOString();
      const sent = { id: "fresh_sent", company: "Example Sent Co", role: "Platform Engineer", url: "https://boards.greenhouse.io/examplesent/jobs/111", status: "Applied", appliedAt: now, updatedAt: now };
      const failed = { id: "fresh_failed", company: "Example Failed Co", role: "Data Engineer", url: "https://jobs.lever.co/examplefailed/222", status: "Failed", updatedAt: now };
      await chrome.storage.local.set({ jobify_applications: [sent, failed], jobify_tailored_resumes: [{ id: "fresh_resume", company: "Example Sent Co" }], jobify_autopilot_logs: [{ at: now, message: "smoke" }] });
      const before = await chrome.storage.local.get(["jobify_profile", "jobify_settings"]);
      const reset = await chrome.runtime.sendMessage({ type: "RESET_ACTIVITY" });
      const after = await chrome.storage.local.get(["jobify_profile", "jobify_settings", "jobify_applications", "jobify_tailored_resumes", "jobify_autopilot_logs", "jobify_hub_user_lists_v1"]);
      const remembered = (after.jobify_hub_user_lists_v1?.manualApplied || []).map((x) => x.id);
      const enqueue = await chrome.runtime.sendMessage({ type: "ENQUEUE_AUTOPILOT", payload: { jobs: [{ url: sent.url, company: sent.company, title: sent.role }, { url: failed.url, company: failed.company, title: failed.role }] } });
      await chrome.runtime.sendMessage({ type: "UPDATE_AUTOPILOT_QUEUE", payload: { queue: [] } });
      return {
        ok: reset?.ok === true,
        appsLeft: (after.jobify_applications || []).length,
        resumesLeft: (after.jobify_tailored_resumes || []).length,
        logsLeft: (after.jobify_autopilot_logs || []).length,
        profileKept: JSON.stringify(before.jobify_profile) === JSON.stringify(after.jobify_profile),
        settingsKept: JSON.stringify(before.jobify_settings) === JSON.stringify(after.jobify_settings),
        rememberedSent: remembered.includes("fresh_sent"),
        rememberedFailed: remembered.includes("fresh_failed"),
        skipped: (enqueue?.skippedAlreadyApplied || []).map((x) => x.url),
        queued: (enqueue?.queue || []).map((x) => x.url)
      };
    })()`, 30000);
    {
      const f = report.startFresh;
      if (!f.ok || f.appsLeft || f.resumesLeft || f.logsLeft || !f.profileKept || !f.settingsKept || !f.rememberedSent || f.rememberedFailed || f.skipped.join() !== "https://boards.greenhouse.io/examplesent/jobs/111" || !f.queued.includes("https://jobs.lever.co/examplefailed/222")) report.problems.push(`Start fresh: ${JSON.stringify(f)}`);
    }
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
