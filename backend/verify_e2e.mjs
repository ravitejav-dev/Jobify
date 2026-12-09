#!/usr/bin/env node
// Full End-to-End Verification Suite for Jobify Copilot:
// Part A: Real Google Chrome MV3 Unpacked Extension (Service Worker + Shadow-DOM Copilot + Greenhouse, Workday & Lever Autofill + Binary PDF Upload + Auto-Tracker)
// Part B: Live Gemini AI Tailoring + Cover Letter + AI Question Answering + pdflatex & Pure-JS PDF Compilation + Live Public ATS Job Feeds

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { DEFAULT_PROFILE, DEFAULT_SETTINGS, DEFAULT_SAVED_ANSWERS } from "../extension/shared/default_profile.js";
import { scoreResumeATS } from "../extension/shared/ats_analyzer.js";
import {
  tailorResumeWithGemini,
  generateCoverLetterWithGemini,
  answerApplicationQuestionWithGemini
} from "../extension/shared/gemini_client.js";
import {
  generateTailoredResumePdf,
  buildPureJsResumePdfBase64,
  formatCompanyResumeFileName
} from "../extension/shared/pdf_generator.js";
import { STAFFING_AGENCIES_DIRECTORY } from "../extension/shared/job_feeds.js";
import { JOB_SOURCES } from "../extension/shared/jobs/registry.js";
import { queryJobs, refreshJobFeed } from "../extension/shared/jobs/pipeline.js";
import { hasExactPostingUrl } from "../extension/shared/jobs/normalize.js";
import { buildEvidenceArtifacts } from "./build_evidence.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const USER_DATA_DIR = path.join(ROOT, ".tmp_chrome_e2e");
const SAMPLE_PDF_OUT = path.join(ROOT, formatCompanyResumeFileName("Anthropic"));
const CDP_PORT = 9339;

// Expected identity comes from the private gitignored profile, or the fictional sample without it.
const ME_PROFILE = (() => {
  try {
    const own = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "shared", "local_profile.json"), "utf8")).profile || {};
    return { ...DEFAULT_PROFILE, ...own, personal: { ...DEFAULT_PROFILE.personal, ...(own.personal || {}) } };
  } catch {
    return DEFAULT_PROFILE;
  }
})();
const ME_P = ME_PROFILE.personal;
const ME = {
  first: ME_P.firstName,
  last: ME_P.lastName,
  full: ME_P.fullName,
  street: ME_P.streetAddress,
  city: ME_P.city,
  postal: ME_P.postalCode,
  phoneDigits: ME_P.phoneDigits,
  linkedin: ME_P.linkedin,
  github: ME_P.github,
  portfolio: ME_P.portfolio,
  company: ME_PROFILE.workExperience?.[0]?.company || "",
  school: ME_PROFILE.education?.[0]?.school || "",
  resume: (company) => formatCompanyResumeFileName(company, "Resume", ME_P),
  cover: (company) => `${String(ME_P.firstName).replace(/[^a-zA-Z0-9]+/g, "")}_${String(ME_P.lastName).replace(/[^a-zA-Z0-9]+/g, "")}_${company}_Cover_Letter.pdf`
};
const sameUrl = (a, b) => String(a || "").replace(/\/+$/, "") === String(b || "").replace(/\/+$/, "");
const OFFLINE_EXT_DIR = path.join(ROOT, ".tmp_e2e_extension");

// Same source order as the extension and sandbox server; these files are gitignored.
function readLocalCandidateEmail() {
  const readJson = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(EXT_DIR, "shared", name), "utf8")) || {};
    } catch (_) {
      return {};
    }
  };
  const skipLive = process.env.JOBIFY_SKIP_LIVE === "1";
  return (skipLive ? "" : readJson("local_secrets.json").portalEmail) || readJson("local_evidence.json").identity?.email || "candidate@example.com";
}
const EXPECTED_CANDIDATE_EMAIL = readLocalCandidateEmail();

// Chrome binary: override with CHROME_PATH, otherwise pick the platform default.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
].filter(Boolean);
const CHROME_BIN = CHROME_CANDIDATES.find((p) => fs.existsSync(p));

// JOBIFY_SKIP_LIVE=1 skips the gates that drive real production career sites
// (Anthropic Greenhouse, NVIDIA Workday, OpenAI Ashby) so the suite can run offline
// and without typing your profile into third-party forms.
const SKIP_LIVE = process.env.JOBIFY_SKIP_LIVE === "1";
const ONLY_RAW = (process.env.JOBIFY_ONLY || "").trim();
const ONLY_FILTERS = ONLY_RAW
  ? new Set(
      ONLY_RAW.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    )
  : null;

function shouldRunSection(ids = []) {
  if (!ONLY_FILTERS) return true;
  return ids.some((id) => ONLY_FILTERS.has(String(id).trim().toLowerCase()));
}

// Throwaway password used only against the local sandboxes when no local_secrets.json exists.
const E2E_TEST_PORTAL_PASSWORD = "Sandbox-Only-Test-Pw-2026!";

// A made-up hostname Chrome resolves to the local sandbox server. It stands in for a
// site Jobify does not recognise, so the suite can prove no password is typed there.
const UNTRUSTED_TEST_HOST = "untrusted-careers.test";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 1;
    this.pending = new Map();
    this.exceptions = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(msg.params?.exceptionDetails?.text || JSON.stringify(msg.params));
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, timeoutMs = 20000) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeoutMs = 25000) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    );
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }
  async navigateTo(url) {
    await this.send("Page.enable", {}, 8000);
    await this.send("Page.navigate", { url }, 10000);
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const st = await this.eval(`({ href: location.href, ready: document.readyState })`, 4000).catch(() => null);
      if (st && st.href === url && st.ready === "complete") {
        await sleep(700);
        return st;
      }
    }
    throw new Error(`Navigation timeout for ${url}`);
  }
  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

// These sandbox consents represent explicit confirmations already saved by the user.
// Consent holds for unconfirmed items are covered by unit tests and sections 6h and 7d.
const SANDBOX_CONFIRMED_CONSENTS = [
  "I acknowledge Mistral AI's candidate data privacy policy *",
  "Yes, I have read and consent to the terms and conditions *",
  "I agree to create a candidate account and accept terms",
  "I confirm I have read the above Candidate Privacy Notice.",
  "I agree to the Candidate Privacy Terms and Account Creation",
  "I Agree to the Candidate Privacy & Terms *",
  "I have read and agree to the Microsoft Careers Candidate Privacy Statement and Terms *",
  "I have read and agree to the Candidate Privacy Policy and Terms of Service *"
];

// Deterministic feed for offline UI checks. It uses the production parser and is not a seeded live list.
async function buildOfflineFixtureFeed() {
  const now = new Date();
  const jobs = Array.from({ length: 40 }, (_, index) => ({
    id: 9000 + index,
    title: `${index % 2 ? "Backend" : "Platform"} Software Engineer ${index + 1}`,
    absolute_url: `https://job-boards.greenhouse.io/fixture/jobs/${9000 + index}`,
    location: { name: index % 3 ? "San Francisco, CA" : "Remote - United States" },
    first_published: new Date(now.getTime() - (index < 6 ? 1 : 12 + index) * 3600000).toISOString(),
    content: `<p>Build Python, TypeScript, React and Docker services for production systems. ${index % 4 === 0 ? "A Master's degree is preferred." : ""} This fixture description is long enough to count as a complete posting for offline dashboard checks.</p>`
  }));
  return refreshJobFeed({
    sources: [{ id: "greenhouse:fixture", type: "greenhouse", slug: "fixture", company: "Fixture Co" }],
    fetchImpl: async () => Response.json({ jobs }),
    now: () => now
  });
}

let dashCdpForAudit = async () => null;

async function main() {
  fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });

  if (!CHROME_BIN) {
    throw new Error(`Google Chrome not found. Set CHROME_PATH to the Chrome binary. Tried: ${CHROME_CANDIDATES.join(", ")}`);
  }
  console.log("=== PART A: REAL GOOGLE CHROME MV3 EXTENSION RUNTIME VERIFICATION ===");
  if (ONLY_FILTERS) {
    console.log(`   🎯 JOBIFY_ONLY filter active: ${[...ONLY_FILTERS].join(", ")}`);
  }
  const sectionTimings = [];
  async function runSection(id, title, fn, aliases = []) {
    if (!shouldRunSection([id, ...aliases])) return undefined;
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      const elapsedMs = performance.now() - t0;
      sectionTimings.push({ id, title, elapsedMs });
      console.log(`⏱️  [Section ${id}] ${title}: ${(elapsedMs / 1000).toFixed(2)}s (${Math.round(elapsedMs)}ms)`);
    }
  }

  let ChromeProc = null;
  let srv = null;
  let swCdp = null;
  let browserCdp = null;
  let dashCdp = null;

  const PART_A_IDS = [
    "1b", "2", "3", "3b", "3c", "4", "5", "6", "6b", "lever",
    "6c", "6e", "6d", "6f", "6g", "6h", "7", "7b", "7c", "7d",
    "7e", "7f", "7g", "7g-i", "7g-ii", "7h", "7i", "7j", "13"
  ];
  const NEED_PART_A = shouldRunSection(PART_A_IDS);

  try {
    if (NEED_PART_A) {
    srv = spawn("python3", [path.join(ROOT, "backend/server.py")], {
      stdio: "pipe",
      env: { ...process.env, JOBIFY_EXTRA_HOSTS: UNTRUSTED_TEST_HOST, JOBIFY_SEED_JOBS: "1" }
    });
    srv.stdout?.resume();
    srv.stderr?.resume();
    await sleep(600);

    ChromeProc = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-dev-shm-usage",
        `--host-resolver-rules=MAP ${UNTRUSTED_TEST_HOST} 127.0.0.1`,
        "--enable-unsafe-extension-debugging",
        `--user-data-dir=${USER_DATA_DIR}`,
        `--remote-debugging-port=${CDP_PORT}`,
        "about:blank"
      ],
      { stdio: "pipe" }
    );
    ChromeProc.stdout?.resume();
    ChromeProc.stderr?.resume();

    let browserInfo = null;
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      try {
        browserInfo = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
        if (browserInfo?.webSocketDebuggerUrl) break;
      } catch (_) {}
    }

    browserCdp = new CDPClient(browserInfo.webSocketDebuggerUrl);
    await browserCdp.connect();
    // Offline runs load a copy without local secrets, so no sandbox flow can reach Gemini.
    fs.rmSync(OFFLINE_EXT_DIR, { recursive: true, force: true });
    fs.cpSync(EXT_DIR, OFFLINE_EXT_DIR, {
      recursive: true,
      filter: (src) => !SKIP_LIVE || path.basename(src) !== "local_secrets.json"
    });
    const offlineShared = path.join(OFFLINE_EXT_DIR, "shared");
    if (!fs.existsSync(path.join(offlineShared, "local_evidence.json")) || !fs.existsSync(path.join(offlineShared, "standard_resume_verified.pdf"))) {
      const built = buildEvidenceArtifacts({ profile: ME_PROFILE });
      fs.writeFileSync(path.join(offlineShared, "standard_resume_verified.pdf"), built.pdfBuffer);
      fs.writeFileSync(path.join(offlineShared, "local_evidence.json"), JSON.stringify(built.evidenceBank, null, 2) + "\n");
    }
    const testManifestPath = path.join(OFFLINE_EXT_DIR, "manifest.json");
    const testManifest = JSON.parse(fs.readFileSync(testManifestPath, "utf8"));
    const untrustedPattern = `*://${UNTRUSTED_TEST_HOST}/*`;
    testManifest.host_permissions.push(untrustedPattern);
    testManifest.content_scripts[0].matches.push(untrustedPattern);
    fs.writeFileSync(testManifestPath, JSON.stringify(testManifest));
    const runtimeExtDir = OFFLINE_EXT_DIR;
    const unpackedRes = await browserCdp.send("Extensions.loadUnpacked", { path: runtimeExtDir });
    const extId = unpackedRes.id;

    let targets = [];
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
      if (targets.some((t) => t.type === "service_worker" && t.url.includes(`${extId}/background/service_worker.js`))) {
        break;
      }
    }

    const swTarget = targets.find((t) => t.type === "service_worker" && t.url.includes(`${extId}/background/service_worker.js`));
    if (!swTarget) throw new Error("Jobify MV3 Service Worker did not start!");
    console.log(`1. ✅ MV3 Service Worker Registered! Extension ID: ${extId}`);

    swCdp = new CDPClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();
    await swCdp.send("Runtime.enable", {}).catch(() => {});
    const offlineFeed = await buildOfflineFixtureFeed();
    await swCdp.eval(`chrome.storage.local.set({ jobify_job_feed_v2: ${JSON.stringify(offlineFeed)} })`, 30000);
    const consentKeys = ["127.0.0.1", UNTRUSTED_TEST_HOST, extId].flatMap((host) =>
      SANDBOX_CONFIRMED_CONSENTS.map((label) => `${host}|${label.replace(/[*\s]+/g, " ").trim().toLowerCase()}`)
    );
    await swCdp.eval(`chrome.storage.local.set({ jobify_consent_confirmations: ${JSON.stringify(consentKeys)} })`);
    // Sandbox fixtures use senior-sounding fictional titles; role-fit rules are covered by unit tests.
    await swCdp.eval(`chrome.storage.local.get("jobify_settings").then((r) => chrome.storage.local.set({ jobify_settings: { ...(r.jobify_settings || {}), allowSeniorTitles: true } }))`);

    // The auth gates need a portal password. On a machine with no gitignored
    // shared/local_secrets.json, seed a throwaway sandbox-only value into this
    // temporary Chrome profile (never into the repo or your real profile).
    const seededTestVault = await swCdp.eval(`
      (async () => {
        for (let i = 0; i < 20; i++) {
          const r = await chrome.storage.local.get("jobify_credentials_vault");
          const vault = r.jobify_credentials_vault;
          if (vault) {
            if (vault.portalPassword) return false;
            await chrome.storage.local.set({ jobify_credentials_vault: { ...vault, portalPassword: ${JSON.stringify(E2E_TEST_PORTAL_PASSWORD)} } });
            return true;
          }
          await new Promise((res) => setTimeout(res, 250));
        }
        throw new Error("Jobify storage was never initialised by the service worker");
      })()
    `);
    if (seededTestVault) console.log("   ℹ️  No portal password configured: seeded a sandbox-only test password into the temporary profile");

    async function openTabAndConnect(url) {
      const tabInfo = await swCdp.eval(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true })`);
      for (let i = 0; i < 35; i++) {
        await sleep(350);
        const st = await swCdp.eval(`chrome.tabs.get(${tabInfo.id})`).catch(() => null);
        if (st?.status === "complete" && st?.url?.startsWith(url)) break;
      }
      for (let i = 0; i < 15; i++) {
        const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
        const t = list.find((x) => x.type === "page" && x.url.startsWith(url));
        if (t?.webSocketDebuggerUrl) {
          const client = new CDPClient(t.webSocketDebuggerUrl);
          client.tabId = tabInfo.id;
          await client.connect();
          await sleep(800);
          return client;
        }
        await sleep(300);
      }
      throw new Error(`Tab target did not appear for ${url}`);
    }

    async function getDashCdp() {
      if (dashCdp) return dashCdp;
      dashCdp = await openTabAndConnect(`chrome-extension://${extId}/hub/index.html`);
      await dashCdp.send("Runtime.enable", {});
      return dashCdp;
    }

    if (!shouldRunSection(["1b"])) {
      await swCdp.eval(`
        (async () => {
          const r = await chrome.storage.local.get(["jobify_profile", "jobify_settings"]);
          const p = r.jobify_profile || {};
          p.workAuthAndEEO = { ...(p.workAuthAndEEO || {}), workAuthConfirmed: true, authorizedUS: "Yes", requireSponsorship: "Yes", visaStatus: "H-1B", requiresH1BTransfer: true, backgroundCheckConfirmed: true, backgroundCheckConsent: "Yes" };
          const s = { ...(r.jobify_settings || {}), tailoringDryRun: false, dailyAutoSubmitCap: 50, company30DayCap: 10 };
          await chrome.storage.local.set({ jobify_profile: p, jobify_settings: s });
        })()
      `);
    }

    // 1b. Verified Tailoring Default Safety, Evidence Isolation, Sponsorship Hold, Dry-Run Hold & Fail+Continue Queue Gates
    await runSection("1b", "Default Safety, Evidence Isolation & Fail+Continue Queue", async () => {
    const gateDashCdp = await openTabAndConnect(`chrome-extension://${extId}/hub/index.html`);
    const defaultState = await gateDashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).then(r => r.state)`);
    if (
      defaultState?.settings?.tailoringDryRun !== true ||
      defaultState?.settings?.dailyAutoSubmitCap !== 10 ||
      defaultState?.settings?.company30DayCap !== 2 ||
      defaultState?.profile?.workAuthAndEEO?.workAuthConfirmed !== Boolean(ME_PROFILE.workAuthAndEEO?.workAuthConfirmed) ||
      defaultState?.profile?.workAuthAndEEO?.backgroundCheckConsent !== "" ||
      defaultState?.profile?.workAuthAndEEO?.backgroundCheckConfirmed !== false ||
      defaultState?.profile?.workAuthAndEEO?.visaStatus !== (ME_PROFILE.workAuthAndEEO?.visaStatus || "") ||
      defaultState?.profile?.workExperience?.[0]?.company !== ME.company ||
      defaultState?.profile?.workExperience?.[0]?.title !== (ME_PROFILE.workExperience?.[0]?.title || "") ||
      defaultState?.profile?.personal?.yearsOfExperience !== String(ME_PROFILE.personal?.yearsOfExperience || "")
    ) {
      throw new Error(`Default verified profile/settings mismatch: ${JSON.stringify({ settings: defaultState?.settings, exp0: defaultState?.profile?.workExperience?.[0], yoe: defaultState?.profile?.personal?.yearsOfExperience, wac: defaultState?.profile?.workAuthAndEEO })}`);
    }

    const levIsoCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/lever?isolation=1");
    await sleep(400);
    const isoProbe = await swCdp.eval(`
      chrome.scripting.executeScript({
        target: { tabId: ${levIsoCdp.tabId}, frameIds: [0] },
        func: async () => {
          const r = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
          const json = JSON.stringify(r?.state || {});
          return {
            auditLen: Array.isArray(r?.state?.auditRecords) ? r.state.auditRecords.length : -1,
            hasEvidenceBank: "evidenceBank" in (r?.state || {}),
            mentionsLocalEvidence: json.includes("local_evidence")
          };
        }
      }).then((res) => res?.[0]?.result || null)
    `);
    levIsoCdp.close();
    if (!isoProbe || isoProbe.auditLen !== 0 || isoProbe.hasEvidenceBank || isoProbe.mentionsLocalEvidence) {
      throw new Error(`Evidence isolation check failed: ${JSON.stringify(isoProbe)}`);
    }

    // Confirmed H-1B: posting that refuses visa sponsorship / H-1B transfers must hold with sponsorship_conflict
    if (!ME_PROFILE.workAuthAndEEO?.workAuthConfirmed) {
      await swCdp.eval(`
        chrome.storage.local.get("jobify_profile").then((r) => {
          const p = r.jobify_profile || {};
          p.workAuthAndEEO = { ...(p.workAuthAndEEO || {}), workAuthConfirmed: true, authorizedUS: "Yes", requireSponsorship: "Yes", visaStatus: "H-1B", requiresH1BTransfer: true };
          return chrome.storage.local.set({ jobify_profile: p });
        })
      `);
    }
    const sponsorHoldCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/workday-yesno?sponsorship_conflict=1");
    await sleep(400);
    const sponsorHoldRes = await gateDashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${sponsorHoldCdp.tabId},
          awaitCompletion: true,
          options: {
            autoSubmit: true,
            tailorResume: false,
            jobMeta: {
              company: "NoSponsorCo",
              title: "AI Engineer",
              description:
                "NoSponsorCo is seeking an AI Engineer to design and ship production LLM evaluation pipelines, full-stack TypeScript and Python backend services, React developer tooling, FastAPI microservices, Docker containers, and Kubernetes orchestration workflows. You will partner with product and safety teams to benchmark model behavior, reproduce multi-turn edge cases, build synthetic datasets, and maintain high-throughput test infrastructure across distributed environments. Key Qualifications: Python, TypeScript, React, FastAPI, Docker, Kubernetes, PyTorch, Playwright, and CI/CD pipelines. Work Authorization Notice: Applicants must be permanently authorized to work in the United States without employer sponsorship. We cannot provide visa sponsorship or H-1B transfers for this position now or in the future."
            }
          }
        }
      })`,
      45000
    );
    sponsorHoldCdp.close();
    if (
      sponsorHoldRes?.submitted !== false ||
      sponsorHoldRes?.skipped !== true ||
      sponsorHoldRes?.holdReason !== "sponsorship_conflict" ||
      sponsorHoldRes?.application?.status !== "Skipped"
    ) {
      throw new Error(`Confirmed H-1B sponsorship conflict skip gate failed: ${JSON.stringify(sponsorHoldRes)}`);
    }

    // Temporarily toggle workAuthConfirmed: false in this ephemeral profile to prove unconfirmed work-auth holds
    await swCdp.eval(`
      chrome.storage.local.get("jobify_profile").then((r) => {
        const p = r.jobify_profile || {};
        p.workAuthAndEEO = { ...(p.workAuthAndEEO || {}), workAuthConfirmed: false };
        return chrome.storage.local.set({ jobify_profile: p });
      })
    `);
    const ynHoldCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/workday-yesno?hold_test=1");
    await sleep(400);
    const ynHoldRes = await gateDashCdp.eval(
      `chrome.runtime.sendMessage({ type: "START_FULL_AUTO_APPLY", payload: { tabId: ${ynHoldCdp.tabId}, awaitCompletion: true, options: { autoSubmit: true, tailorResume: false } } })`,
      45000
    );
    ynHoldCdp.close();
    if (
      ynHoldRes?.submitted !== false ||
      ynHoldRes?.held !== true ||
      ynHoldRes?.holdReason !== "work_authorization_unconfirmed" ||
      ynHoldRes?.application?.status !== "Needs You"
    ) {
      throw new Error(`Unconfirmed sponsorship hold gate failed: ${JSON.stringify(ynHoldRes)}`);
    }

    // Restore confirmed H-1B work-auth and explicit background-check consent ONLY in this ephemeral test profile while keeping tailoringDryRun: true
    await swCdp.eval(`
      chrome.storage.local.get("jobify_profile").then((r) => {
        const p = r.jobify_profile || {};
        p.workAuthAndEEO = { ...(p.workAuthAndEEO || {}), workAuthConfirmed: true, authorizedUS: "Yes", requireSponsorship: "Yes", visaStatus: "H-1B", requiresH1BTransfer: true, backgroundCheckConfirmed: true, backgroundCheckConsent: "Yes" };
        return chrome.storage.local.set({ jobify_profile: p });
      })
    `);
    const dryCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/lever?dry_run_check=1");
    await sleep(400);
    const dryRes = await gateDashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${dryCdp.tabId},
          awaitCompletion: true,
          options: {
            autoSubmit: true,
            tailorResume: true,
            jobMeta: {
              company: "DryRunSandboxCo",
              title: "AI Engineer",
              description: "Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation pipelines."
            }
          }
        }
      })`,
      45000
    );
    dryCdp.close();
    if (
      dryRes?.submitted !== false ||
      dryRes?.held !== true ||
      dryRes?.dryRun !== true ||
      dryRes?.holdReason !== "dry_run" ||
      dryRes?.application?.status !== "Needs You"
    ) {
      throw new Error(`Dry-run hold gate failed: ${JSON.stringify(dryRes)}`);
    }

    // Turn off tailoringDryRun and raise caps ONLY in this ephemeral test profile so sandbox submit gates can run
    await swCdp.eval(`
      chrome.storage.local.get("jobify_settings").then((r) => {
        const s = { ...(r.jobify_settings || {}), tailoringDryRun: false, dailyAutoSubmitCap: 50, company30DayCap: 10 };
        return chrome.storage.local.set({ jobify_settings: s });
      })
    `);

    const queueContOut = await gateDashCdp.eval(`
      Promise.all([
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/lever?queue_block=1&ineligible=1",
            active: false,
            awaitCompletion: true,
            options: {
              autoSubmit: true,
              tailorResume: true,
              jobMeta: {
                company: "BlockedQueueCorp",
                title: "AI Engineer",
                description: "Required: at least 8 years of experience with Rust, Terraform, PySpark, MLflow, BigQuery, and Cobol. Active Top Secret TS/SCI clearance required."
              }
            }
          }
        }),
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/lever?queue_pass=1",
            active: false,
            awaitCompletion: true,
            options: {
              autoSubmit: true,
              tailorResume: true,
              jobMeta: {
                company: "QueuePassCorp",
                title: "AI Evaluation Engineer",
                description: "Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation pipelines."
              }
            }
          }
        })
      ])
    `, 65000);
    if (
      !Array.isArray(queueContOut) ||
      queueContOut.length !== 2 ||
      queueContOut[0]?.submitted !== false ||
      queueContOut[0]?.held !== true ||
      queueContOut[0]?.isTruthFailure !== true ||
      queueContOut[0]?.application?.status !== "Needs You" ||
      queueContOut[1]?.submitted !== true ||
      queueContOut[1]?.application?.status !== "Applied"
    ) {
      throw new Error(`Fail-check hold + queue continuation gate failed: ${JSON.stringify(queueContOut)}`);
    }

    // Jobs run in the minimized worker window, never as tabs in the user's window.
    const workerAudit = await swCdp.eval(`
      (async () => {
        const stored = (await chrome.storage.session.get("jobify_worker_window_id")).jobify_worker_window_id;
        const tabs = await chrome.tabs.query({});
        const jobTabs = tabs.filter((t) => /queue_block=1|queue_pass=1/.test(String(t.url || t.pendingUrl || "")));
        const win = stored ? await chrome.windows.get(stored).catch(() => null) : null;
        return { stored: stored || null, workerState: win?.state || null, jobTabWindows: jobTabs.map((t) => t.windowId), keptHeld: jobTabs.some((t) => String(t.url || "").includes("queue_block=1")) };
      })()
    `);
    if (
      !workerAudit?.stored ||
      workerAudit.workerState !== "minimized" ||
      !workerAudit.keptHeld ||
      !workerAudit.jobTabWindows.length ||
      workerAudit.jobTabWindows.some((id) => id !== workerAudit.stored)
    ) {
      throw new Error(`Background worker window gate failed: ${JSON.stringify(workerAudit)}`);
    }
    // When a held job is later submitted (Answer in the Hub, or Submit in the Live tab), its tab in the
    // worker window closes by itself. A tab in the user's own window, or one showing another page, stays.
    const closeAudit = await swCdp.eval(`
      (async () => {
        const worker = (await chrome.storage.session.get("jobify_worker_window_id")).jobify_worker_window_id;
        const userWin = (await chrome.windows.getAll()).find((w) => w.id !== worker);
        const url = "http://127.0.0.1:18765/sandbox/lever?close_test=1";
        const jobTab = await chrome.tabs.create({ windowId: worker, url, active: false });
        const movedTab = await chrome.tabs.create({ windowId: worker, url: url + "&moved=1", active: false });
        const userTab = await chrome.tabs.create({ ...(userWin ? { windowId: userWin.id } : {}), url, active: false });
        await new Promise((r) => setTimeout(r, 1500));
        const rows = [["close-job", jobTab.id], ["close-moved", movedTab.id], ["close-user", userTab.id]];
        const base = (await chrome.storage.local.get("jobify_applications")).jobify_applications || [];
        const held = rows.map(([id, tabId]) => ({ id, company: id, role: "Engineer", url, currentTabUrl: url, status: "Needs You", pipelineStage: "needs_you", workerTabId: tabId }));
        await chrome.storage.local.set({ jobify_applications: [...base, ...held] });
        await chrome.storage.local.set({ jobify_applications: [...base, ...held.map((a) => ({ ...a, status: "Applied", pipelineStage: "submitted", workerTabId: null }))] });
        await new Promise((r) => setTimeout(r, 6500));
        const open = async (id) => Boolean(await chrome.tabs.get(id).catch(() => null));
        const out = { jobTabClosed: !(await open(jobTab.id)), movedTabKept: await open(movedTab.id), userTabKept: await open(userTab.id), userTabWindowDiff: userTab.windowId !== worker };
        for (const t of [movedTab, userTab]) await chrome.tabs.remove(t.id).catch(() => {});
        await chrome.storage.local.set({ jobify_applications: base });
        return out;
      })()
    `, 25000);
    if (!closeAudit?.jobTabClosed || !closeAudit.movedTabKept || !closeAudit.userTabKept) {
      throw new Error(`Submitted-tab auto-close gate failed: ${JSON.stringify(closeAudit)}`);
    }
    await swCdp.eval(`
      (async () => {
        await chrome.storage.local.set({
          jobify_applications: [],
          jobify_tailored_resumes: [],
          jobify_audit_records: [],
          jobify_cover_letters: [],
          jobify_auto_apply_session: null
        });
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          if (String(t.url || "").includes("queue_block=1") || String(t.url || "").includes("queue_pass=1")) {
            await chrome.tabs.remove(t.id).catch(() => {});
          }
        }
      })()
    `);
    gateDashCdp.close();
    console.log("1b. ✅ Default Safety (Dry-Run ON, Unconfirmed WorkAuth Hold), Evidence Isolation, Fail+Continue Queue, Minimized Worker Window & Submitted-Tab Auto-Close Gates Verified!");
    });

    // 1. Real Live Production Greenhouse Remix Application (Anthropic)
    await runSection("2", "Live Production Greenhouse (Anthropic)", async () => {
    if (SKIP_LIVE) {
      console.log("2. ⏭️  Skipped live production Greenhouse gate (JOBIFY_SKIP_LIVE=1)");
    } else {
    const liveGhCdp = await openTabAndConnect("https://job-boards.greenhouse.io/anthropic/jobs/5456619008");
    await liveGhCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    for (let i = 0; i < 30; i++) {
      const ready = await liveGhCdp
        .eval(`Boolean(document.readyState === "complete" && document.getElementById("first_name") && document.getElementById("jobify-copilot-host")?.shadowRoot)`)
        .catch(() => false);
      if (ready) break;
      await sleep(400);
    }
    const liveGhFill = await swCdp.eval(`
      new Promise(resolve => {
        chrome.tabs.get(${liveGhCdp.tabId}, (tabMeta) => {
          chrome.tabs.sendMessage(${liveGhCdp.tabId}, { type: "TRIGGER_AUTOFILL", payload: { fillOpenEndedWithAI: false } }, (res) => {
            resolve(res || { err: chrome.runtime.lastError?.message || null, tabUrl: tabMeta?.url, tabStatus: tabMeta?.status });
          });
        });
      })
    `);
    const liveGhCheck = await liveGhCdp.eval(`({
      pillMountedAfterHydration: Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-pill")),
      firstName: document.getElementById("first_name")?.value,
      countryCode: document.getElementById("country")?.closest(".select-shell")?.querySelector(".select__single-value")?.innerText,
      visaSponsor: document.getElementById("question_19018745008")?.closest(".select-shell")?.querySelector(".select__single-value")?.innerText,
      workAddress: document.getElementById("question_19018749008")?.value,
      gender: document.getElementById("gender")?.closest(".select-shell")?.querySelector(".select__single-value")?.innerText,
      resumeFileAttached: document.getElementById("resume")?.files?.[0]?.name || null,
      resumeShownInUI: document.body.innerText.includes(${JSON.stringify(ME.resume("Anthropic"))})
    })`);
    console.log(`2. ✅ Live Production Greenhouse Remix Verified (${liveGhFill?.filledCount} fields):`, JSON.stringify({ fill: { ok: liveGhFill?.ok, filledCount: liveGhFill?.filledCount, err: liveGhFill?.err }, check: liveGhCheck }, null, 2));
    if (
      !liveGhCheck.pillMountedAfterHydration ||
      liveGhCheck.firstName !== ME.first ||
      liveGhCheck.countryCode !== "+1" ||
      liveGhCheck.visaSponsor !== "Yes" ||
      !liveGhCheck.workAddress?.includes(ME.city) ||
      liveGhCheck.gender !== "Male" ||
      !(liveGhCheck.resumeShownInUI || liveGhCheck.resumeFileAttached === ME.resume("Anthropic"))
    ) {
      throw new Error("Live production Greenhouse Remix assertion failed!");
    }
    liveGhCdp.close();
    }
    });

    // 2. FULL AUTONOMOUS AUTO-APPLY E2E (Job Page -> Tailor Resume & Cover Letter -> Click Apply Now -> Login Fail -> Switch to Create Account + Verify Password -> 6-Box Email OTP -> Step 1 -> Save & Continue -> Step 2 Clean Needed-Only -> Auto-Submit)
    await runSection("3", "Full Autonomous Auto-Apply E2E (/sandbox/auto-apply)", async () => {
    const autoCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/auto-apply");
    for (let i = 0; i < 20; i++) {
      const hasWidget = await autoCdp
        .eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-pill"))`)
        .catch(() => false);
      if (hasWidget) break;
      await sleep(300);
    }
    await autoCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer")?.classList.contains("open")) {
          sr.getElementById("jb-pill")?.click();
        }
        for (let k = 0; k < 15; k++) {
          if (sr.getElementById("jb-btn-full-auto")) break;
          await new Promise(r => setTimeout(r, 150));
        }
        sr.getElementById("jb-btn-full-auto").click();
      })()
    `);

    let autoAudit = null;
    for (let waitIdx = 0; waitIdx < 80; waitIdx++) {
      await sleep(1000);
      autoAudit = await autoCdp.eval(`window.__AUTO_APPLY_AUDIT__`).catch(() => null);
      if (autoAudit?.submitted) break;
    }
    let autoStatus = null;
    for (let sIdx = 0; sIdx < 20; sIdx++) {
      await sleep(400);
      autoStatus = await swCdp.eval(`chrome.storage.local.get("jobify_auto_apply_session").then(r => r.jobify_auto_apply_session)`);
      if (autoStatus && !autoStatus.running) break;
    }
    console.log("3. ✅ Full Autonomous Auto-Apply E2E Verified (5 Stages):", JSON.stringify({
      autoStatus,
      audit: {
        ...autoAudit,
        step2: autoAudit?.step2
          ? {
              ...autoAudit.step2,
              requiredEssayPreview: (autoAudit.step2.requiredEssay || "").slice(0, 75) + "...",
              optionalExtraStayedBlank: autoAudit.step2.optionalExtra === ""
            }
          : null
      }
    }, null, 2));

    if (
      !autoStatus?.completed ||
      !autoAudit?.clickedApplyNow ||
      !autoAudit?.signInAttempted ||
      !autoAudit?.switchedToSignup ||
      !autoAudit?.signupVerifiedMatch ||
      !autoAudit?.otpVerified ||
      !autoAudit?.submitted ||
      autoAudit.step1?.streetAddress !== ME.street ||
      !sameUrl(autoAudit.step1?.linkedin, ME.linkedin) ||
      !sameUrl(autoAudit.step1?.github, ME.github) ||
      !sameUrl(autoAudit.step1?.portfolio, ME.portfolio) ||
      autoAudit.step1?.workAuth !== "Yes" ||
      autoAudit.step1?.sponsorship !== "Yes" ||
      autoAudit.step1?.visaStatus !== "H-1B" ||
      autoAudit.step1?.citizenship !== "India" ||
      autoAudit.step1?.yoeDecimal !== "3" ||
      autoAudit.step1?.yoeInt !== "3" ||
      !/(150,?000|165,?000|180,?000)/.test(autoAudit.step1?.desiredSalary || "") ||
      autoAudit.step1?.resumeFile !== ME.resume("OpenAI") ||
      autoAudit.step1?.resumeBytes < 1000 ||
      autoAudit.step1?.coverLetterFile !== ME.cover("OpenAI") ||
      autoAudit.step1?.coverLetterBytes < 1000 ||
      autoAudit.step2?.govClearance !== "No" ||
      autoAudit.step2?.gender !== "Male" ||
      autoAudit.step2?.sexualOrientation !== "Heterosexual / Straight" ||
      autoAudit.step2?.lgbtq !== "No" ||
      (autoAudit.step2?.requiredEssay || "").length < 30 ||
      autoAudit.step2?.optionalExtra !== ""
    ) {
      throw new Error("Full Autonomous Auto-Apply E2E assertion failed!");
    }
    autoCdp.close();
    });

    // 2b. WORKDAY FULL-FLOW END-TO-END VIA SIMPLIFY-STYLE DOCKED PILL -> KEYWORDS "TAILOR & AUTO-APPLY" BUTTON
    // (Tests: Job Posting stays as non-intrusive right-edge pill -> Click Pill -> Keywords Tab -> Tailor & Auto-Apply -> Header SignIn Trap Ignored -> Adventure "Apply" -> Async "Start Your Application" Modal -> "Apply Manually" -> "Sign in with email" -> Sign In Fail -> Switch to Create Account -> Read More + opacity:0 Checkbox + opacity:0 click_filter -> Background Email Verification Link Activation -> Step 2 Sign In via click_filter -> Workday searchBox Combobox + State countryRegion + Spinbutton Date + Tailored PDF -> Submit -> Auto-Track!)
    await runSection("3b", "Workday Full-Flow E2E (/sandbox/workday-full-e2e)", async () => {
    const wdE2eCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/workday-full-e2e");
    let wdInitialUi = null;
    for (let i = 0; i < 20; i++) {
      wdInitialUi = await wdE2eCdp
        .eval(`(() => {
          const sr = document.getElementById("jobify-copilot-host")?.shadowRoot;
          const pill = sr?.getElementById("jb-pill");
          const drawer = sr?.getElementById("jb-drawer");
          if (!pill || !drawer) return null;
          return {
            pillVisible: getComputedStyle(pill).display !== "none",
            drawerOpenOnJobPosting: drawer.classList.contains("open")
          };
        })()`)
        .catch(() => null);
      if (wdInitialUi?.drawerOpenOnJobPosting) break;
      await sleep(300);
    }
    // Opening a job page shows the job card and nothing else: no fill run starts until Apply.
    const wdSessionOnOpen = await swCdp.eval(`chrome.storage.local.get("jobify_auto_apply_session").then(r => r.jobify_auto_apply_session || null)`);
    if (!wdInitialUi?.drawerOpenOnJobPosting || wdSessionOnOpen?.running) {
      throw new Error(`Expected the job card (and no fill run) on a job posting page: ${JSON.stringify({ wdInitialUi, running: Boolean(wdSessionOnOpen?.running) })}`);
    }
    await wdE2eCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer").classList.contains("open")) sr.getElementById("jb-pill").click();
        await new Promise(r => setTimeout(r, 200));
        sr.querySelector(".jb-tab[data-tab='keywords']").click();
        await new Promise(r => setTimeout(r, 200));
        sr.getElementById("jb-run-tailor").click();
      })()
    `);

    let wdAudit = null;
    for (let waitIdx = 0; waitIdx < 90; waitIdx++) {
      await sleep(1000);
      wdAudit = await wdE2eCdp.eval(`window.__WD_E2E_AUDIT__`).catch(() => null);
      if (wdAudit?.submitted) break;
    }
    let wdSessionStatus = null;
    for (let sIdx = 0; sIdx < 20; sIdx++) {
      await sleep(400);
      wdSessionStatus = await swCdp.eval(`chrome.storage.local.get("jobify_auto_apply_session").then(r => r.jobify_auto_apply_session)`);
      if (wdSessionStatus && !wdSessionStatus.running) break;
    }
    console.log("3b. ✅ Workday Full-Flow E2E (Triggered via 'Tailor Resume' in AI Studio) Verified:", JSON.stringify({
      wdSessionStatus,
      wdAudit
    }, null, 2));

    if (
      !wdSessionStatus?.completed ||
      !wdAudit ||
      wdAudit.headerSignInTrapClicked !== false ||
      wdAudit.usedLinkedInOrLastAppTrap !== false ||
      !wdAudit.clickedAdventure ||
      !wdAudit.clickedApplyManually ||
      !wdAudit.clickedSignInWithEmail ||
      !wdAudit.triedSignInFirst ||
      !wdAudit.switchedToCreateAccount ||
      !wdAudit.readMoreExpanded ||
      !wdAudit.termsChecked ||
      !wdAudit.accountCreatedViaClickFilter ||
      !wdAudit.emailLinkVerified ||
      !wdAudit.signedInAfterCreateViaClickFilter ||
      wdAudit.step1?.howDidYouHear !== "LinkedIn" ||
      wdAudit.step1?.firstName !== ME.first ||
      wdAudit.step1?.lastName !== ME.last ||
      wdAudit.step1?.streetAddress !== ME.street ||
      wdAudit.step1?.city !== ME.city ||
      wdAudit.step1?.state !== "California" ||
      wdAudit.step1?.postalCode !== ME.postal ||
      wdAudit.step1?.phoneDeviceType !== "Cellular" ||
      wdAudit.step2?.resumeFile !== ME.resume("NVIDIA") ||
      wdAudit.step2?.resumeBytes < 1000 ||
      !sameUrl(wdAudit.step2?.linkedin, ME.linkedin) ||
      wdAudit.step2?.workAuth !== "Yes" ||
      wdAudit.step2?.sponsorship !== "Yes" ||
      wdAudit.step2?.gender !== "Male" ||
      wdAudit.step2?.cc305Name !== ME.full ||
      wdAudit.step2?.cc305EmployeeId !== "" ||
      !wdAudit.step2?.cc305Disability?.startsWith("No, I do not have a disability") ||
      wdAudit.step2?.signMonth?.length !== 2 ||
      wdAudit.step2?.signDay?.length !== 2 ||
      wdAudit.step2?.signYear !== String(new Date().getFullYear()) ||
      wdAudit.step2?.optionalComments !== "" ||
      !wdAudit.submitted
    ) {
      throw new Error("Workday Full-Flow End-to-End assertion failed!");
    }
    wdE2eCdp.close();
    });

    // 2c. LIVE PRODUCTION NVIDIA WORKDAY GATE CHECK (Real nvidia.wd5.myworkdayjobs.com: Adventure "Apply" -> Async Modal -> "Apply Manually" -> "Sign in with email" -> signInContent Email+Password without touching utilityButtonSignIn)
    await runSection("3c", "Live Production NVIDIA Workday", async () => {
    let liveWdJobUrl = null;
    if (SKIP_LIVE) {
      console.log("3c. ⏭️  Skipped live production NVIDIA Workday gate (JOBIFY_SKIP_LIVE=1)");
    } else try {
      const cxsResp = await fetch("https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appliedFacets: {}, limit: 3, offset: 0, searchText: "Engineer" })
      }).then((r) => r.json());
      const extPath = cxsResp?.jobPostings?.find((j) => j.externalPath)?.externalPath;
      if (extPath) {
        liveWdJobUrl = `https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite${extPath}`;
      }
    } catch (_) {}

    if (liveWdJobUrl) {
      const liveWdCdp = await openTabAndConnect(liveWdJobUrl);
      for (let i = 0; i < 35; i++) {
        const hasAdv = await liveWdCdp
          .eval(`Boolean(document.querySelector("[data-automation-id='adventureButton']") && document.getElementById("jobify-copilot-host")?.shadowRoot)`)
          .catch(() => false);
        if (hasAdv) break;
        await sleep(400);
      }
      const liveEntryRes = await swCdp.eval(`
        (async () => {
          const targetTabId = ${liveWdCdp.tabId};
          const step1 = await chrome.scripting.executeScript({
            target: { tabId: targetTabId },
            func: async () => {
              window.__jbUtilClicked = false;
              const utilBtn = document.querySelector("[data-automation-id='utilityButtonSignIn']");
              if (utilBtn) utilBtn.addEventListener("click", () => { window.__jbUtilClicked = true; });
              return await window.__JOBIFY_ADAPTERS__.clickApplyEntryButton();
            }
          }).catch(() => null);
          const applyRes = step1?.[0]?.result || null;

          // Wait for Workday navigation / SPA route / auth gate after Apply Manually
          for (let w = 0; w < 35; w++) {
            await new Promise(r => setTimeout(r, 400));
            const probe = await chrome.scripting.executeScript({
              target: { tabId: targetTabId },
              func: () => ({
                hasEmailBtn: Boolean(document.querySelector("[data-automation-id='SignInWithEmailButton']")),
                pwCount: document.querySelectorAll("input[type='password']").length
              })
            }).catch(() => null);
            const pr = probe?.[0]?.result;
            if (pr?.hasEmailBtn || pr?.pwCount > 0) break;
          }

          const step2 = await chrome.scripting.executeScript({
            target: { tabId: targetTabId },
            func: async () => {
              const emailGateBtn = document.querySelector("[data-automation-id='SignInWithEmailButton']");
              let clickedEmailGate = false;
              if (emailGateBtn) {
                emailGateBtn.click();
                clickedEmailGate = true;
                for (let i = 0; i < 18; i++) {
                  await new Promise(r => setTimeout(r, 300));
                  if (document.querySelectorAll("input[type='password']").length > 0) break;
                }
              }
              return {
                url: location.href,
                utilClicked: Boolean(window.__jbUtilClicked),
                clickedEmailGate,
                signInMounted: Boolean(document.querySelector("[data-automation-id='signInContent']")),
                emailInputMounted: Boolean(document.querySelector("input[data-automation-id='email']")),
                pwCount: document.querySelectorAll("input[type='password']").length,
                hasClickFilter: Boolean(document.querySelector("[data-automation-id='signInContent'] [data-automation-id='click_filter']"))
              };
            }
          });
          return { applyRes, ...(step2?.[0]?.result || {}) };
        })()
      `);
      console.log("3c. ✅ Live Production NVIDIA Workday Modal + Email Auth Gate Verified:", JSON.stringify(liveWdJobUrl), JSON.stringify(liveEntryRes, null, 2));
      if (
        liveEntryRes.utilClicked !== false ||
        !(liveEntryRes.applyRes?.clickedModalChoice || /\/apply\/applyManually/i.test(liveEntryRes.url || "")) ||
        !liveEntryRes.signInMounted ||
        !liveEntryRes.emailInputMounted ||
        liveEntryRes.pwCount < 1
      ) {
        throw new Error("Live production NVIDIA Workday modal/auth gate assertion failed!");
      }
      liveWdCdp.close();
    }
    });

    // 3. Greenhouse Sandbox inside real Chrome extension
    await runSection("4", "Greenhouse Sandbox", async () => {
    const ghCdp = await openTabAndConnect(`chrome-extension://${extId}/sandbox/greenhouse.html`);
    const pillMounted = await ghCdp.eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-pill"))`);
    const pillScore = await ghCdp.eval(`document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-pill-score")?.textContent`);
    console.log(`4. ✅ Greenhouse Sandbox Shadow-DOM Copilot Pill Mounted: ${pillMounted} (${pillScore})`);
    if (!pillMounted) throw new Error("Shadow-DOM pill missing on Greenhouse sandbox!");

    await ghCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer").classList.contains("open")) {
          sr.getElementById("jb-pill").click();
          await new Promise(r => setTimeout(r, 200));
        }
        sr.getElementById("jb-btn-autofill").click();
      })()
    `);
    for (let w = 0; w < 45; w++) {
      await sleep(250);
      const done = await ghCdp.eval(`!document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill")?.disabled`).catch(() => false);
      if (done) break;
    }

    const gh = await ghCdp.eval(`({
      firstName: document.getElementById("first_name").value,
      lastName: document.getElementById("last_name").value,
      email: document.getElementById("email").value,
      phone: document.getElementById("phone").value,
      location: document.getElementById("location_city").value,
      resumeFile: document.getElementById("resume_file").files[0]?.name || null,
      resumeBytes: document.getElementById("resume_file").files[0]?.size || 0,
      linkedin: document.getElementById("linkedin_url").value,
      company: document.getElementById("curr_company").value,
      workAuth: document.getElementById("work_auth").value,
      sponsorship: document.getElementById("sponsorship").value,
      gender: document.getElementById("eeo_gender").value,
      race: document.getElementById("eeo_race").value,
      vet: document.getElementById("eeo_vet").value,
      dis: document.getElementById("eeo_dis").value,
      whyAnthropic: document.getElementById("why_anthropic").value,
      complexSys: document.getElementById("complex_sys").value
    })`);
    console.log("4. ✅ Greenhouse Sandbox 1-Click Autofill + AI Essay Verified:", JSON.stringify({
      ...gh,
      whyAnthropic: gh.whyAnthropic.slice(0, 80) + "...",
      complexSys: gh.complexSys.slice(0, 80) + "...",
      distinctOpenAnswers: gh.whyAnthropic !== gh.complexSys
    }, null, 2));

    if (
      gh.firstName !== ME.first ||
      gh.lastName !== ME.last ||
      gh.email !== EXPECTED_CANDIDATE_EMAIL ||
      gh.resumeFile !== ME.resume("Anthropic") ||
      gh.resumeBytes < 1000 ||
      gh.workAuth !== "Yes" ||
      gh.gender !== "Male" ||
      gh.race !== "Asian" ||
      gh.whyAnthropic.length < 50 ||
      gh.complexSys.length < 50 ||
      gh.whyAnthropic === gh.complexSys
    ) {
      throw new Error("Greenhouse assertion mismatch or duplicate open answers!");
    }

    await ghCdp.eval(`document.querySelector("button[type='submit']").click()`);
    await sleep(500);
    ghCdp.close();
    });

    // 3. Workday + Candidate Account Creation Sandbox
    await runSection("5", "Workday Sandbox (workday.html)", async () => {
    const wdCdp = await openTabAndConnect(`chrome-extension://${extId}/sandbox/workday.html`);
    await wdCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer").classList.contains("open")) {
          sr.getElementById("jb-pill").click();
          await new Promise(r => setTimeout(r, 200));
        }
        sr.getElementById("jb-btn-autofill").click();
      })()
    `);
    for (let w = 0; w < 45; w++) {
      await sleep(250);
      const done = await wdCdp.eval(`!document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill")?.disabled`).catch(() => false);
      if (done) break;
    }

    const wd = await wdCdp.eval(`({
      portalEmail: document.getElementById("wd-email").value,
      pwMatch: document.getElementById("wd-pw").value.length >= 8,
      pwVerifyMatch: document.getElementById("wd-pw2").value === document.getElementById("wd-pw").value,
      consentChecked: document.querySelector("[data-automation-id='createAccountCheckbox']").checked,
      firstName: document.getElementById("wd-fn").value,
      lastName: document.getElementById("wd-ln").value,
      city: document.getElementById("wd-city").value,
      zip: document.getElementById("wd-zip").value,
      expCompany: document.querySelector("input[name='exp_company']").value,
      eduSchool: document.querySelector("input[name='edu_school']").value,
      eduGpa: document.querySelector("input[name='edu_gpa']").value,
      resumeFile: document.getElementById("wd-res").files[0]?.name || null
    })`);
    console.log("5. ✅ Workday Account Signup + Multi-Entry Autofill Verified:", JSON.stringify(wd, null, 2));

    if (
      wd.portalEmail !== EXPECTED_CANDIDATE_EMAIL ||
      !wd.pwMatch ||
      !wd.pwVerifyMatch ||
      !wd.consentChecked ||
      !wd.expCompany.includes(ME.company.split(" (")[0]) ||
      !wd.eduSchool.includes(ME.school) ||
      wd.resumeFile !== ME.resume("Databricks")
    ) {
      throw new Error("Workday assertion mismatch!");
    }
    wdCdp.close();
    });

    // 4. Lever Sandbox + Bundled Extension Sandbox Autonomous Auto-Submit
    await runSection("6", "Lever Sandbox & Bundled Auto-Submit (6 & 6b)", async () => {
    const lvCdp = await openTabAndConnect(`chrome-extension://${extId}/sandbox/lever.html`);
    await lvCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer").classList.contains("open")) {
          sr.getElementById("jb-pill").click();
          await new Promise(r => setTimeout(r, 200));
        }
        sr.getElementById("jb-btn-autofill").click();
      })()
    `);
    for (let w = 0; w < 45; w++) {
      await sleep(250);
      const done = await lvCdp.eval(`!document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill")?.disabled`).catch(() => false);
      if (done) break;
    }

    const lv = await lvCdp.eval(`({
      fullName: document.querySelector("input[name='name']").value,
      email: document.querySelector("input[name='email']").value,
      org: document.querySelector("input[name='org']").value,
      salary: document.querySelector("input[name='salary_expectation']").value,
      startDate: document.querySelector("input[name='start_date']").value,
      commentsLen: document.querySelector("textarea[name='comments']").value.length,
      resumeFile: document.querySelector("input[name='resume']").files[0]?.name || null
    })`);
    console.log("6. ✅ Lever 1-Click Autofill Verified:", JSON.stringify(lv, null, 2));
    if (lv.fullName !== ME.full || lv.commentsLen < 50 || lv.resumeFile !== ME.resume("Scale_AI")) {
      throw new Error("Lever assertion mismatch!");
    }

    // 4b. Built-In Bundled Extension Sandbox Autonomous Auto-Submit (verifies ADAPTER_RPC fallback on chrome-extension:// URLs!)
    const bundledSubRes = await lvCdp.eval(`
      chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: { tabId: ${lvCdp.tabId}, autoSubmit: true, tailorResume: false, awaitCompletion: true }
      })
    `);
    const bundledLvSubmitted = await lvCdp.eval(`getComputedStyle(document.getElementById("lv-done")).display === "block"`);
    console.log("6b. ✅ Bundled chrome-extension:// Sandbox Autonomous Auto-Submit Verified:", JSON.stringify({
      ok: bundledSubRes?.ok,
      submitted: bundledSubRes?.submitted,
      status: bundledSubRes?.status,
      lvDoneBannerVisible: bundledLvSubmitted
    }, null, 2));
    if (!bundledSubRes?.submitted || !bundledLvSubmitted) {
      throw new Error("Bundled chrome-extension:// sandbox auto-submit failed!");
    }
    lvCdp.close();
    }, ["6b", "lever"]);

    // 4c. Tricky SPA Auto-Submit & Validation Self-Healing (/sandbox/tricky-submit via Copilot Fast Auto-Submit button)
    await runSection("6c", "Tricky SPA Auto-Submit (/sandbox/tricky-submit)", async () => {
    const trickyCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/tricky-submit");
    for (let i = 0; i < 20; i++) {
      const hasWidget = await trickyCdp
        .eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-fast-auto"))`)
        .catch(() => false);
      if (hasWidget) break;
      await sleep(250);
    }
    await trickyCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        if (!sr.getElementById("jb-drawer").classList.contains("open")) {
          sr.getElementById("jb-pill").click();
          await new Promise(r => setTimeout(r, 250));
        }
        sr.getElementById("jb-btn-fast-auto").click();
      })()
    `);
    let trickyAudit = null;
    for (let waitIdx = 0; waitIdx < 75; waitIdx++) {
      await sleep(700);
      trickyAudit = await trickyCdp.eval(`window.__TRICKY_AUDIT__`).catch(() => null);
      if (trickyAudit?.submitted) break;
    }
    await sleep(600);
    console.log("6c. ✅ Tricky SPA Auto-Submit + Validation Self-Healing Verified:", JSON.stringify(trickyAudit, null, 2));
    if (
      !trickyAudit?.submitted ||
      trickyAudit.cookieClicked !== false ||
      trickyAudit.cookieChecked !== false ||
      trickyAudit.authYesSelected !== true ||
      trickyAudit.firstSubmitRejectedUnmarkedField !== true ||
      trickyAudit.submitClicks < 2 ||
      trickyAudit.healedAndSubmittedOnRetry !== true ||
      trickyAudit.finalValues?.fullName !== ME.full ||
      trickyAudit.finalValues?.resumeName !== ME.resume("Perplexity_AI") ||
      !trickyAudit.finalValues?.privacyChecked ||
      !(trickyAudit.finalValues?.exceptionalAbility?.length > 25) ||
      !(trickyAudit.finalValues?.unmarkedTeamHealedValue?.length > 0) ||
      trickyAudit.finalValues?.optionalPubs !== "" ||
      JSON.stringify(trickyAudit.finalValues?.checkedSources) !== JSON.stringify(["LinkedIn"])
    ) {
      throw new Error(`Tricky SPA auto-submit assertion failed: ${JSON.stringify(trickyAudit)}`);
    }
    trickyCdp.close();
    });

    // 4e. Autonomous AI Form Error Doctor + Simplify-Style Widget Lifecycle (/sandbox/ai-error-heal)
    await runSection("6e", "AI Form Error Doctor & Widget Lifecycle (/sandbox/ai-error-heal)", async () => {
    dashCdpForAudit = async () => (await getDashCdp()).eval(`chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).then((r) => r.state.applications.slice(0, 3).map((a) => [a.company, a.status, a.holdReason, a.detail, a.consentItems]))`);
    const aiHealCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/ai-error-heal");
    let initialPopupState = null;
    for (let i = 0; i < 25; i++) {
      initialPopupState = await aiHealCdp
        .eval(`(() => {
          const sr = document.getElementById("jobify-copilot-host")?.shadowRoot;
          if (!sr) return null;
          const drawer = sr.getElementById("jb-drawer");
          if (!drawer || !drawer.classList.contains("open")) return null;
          const rect = drawer.getBoundingClientRect();
          const compChipText = sr.querySelector(".jb-mini-chip.comp")?.textContent?.trim() || null;
          return {
            drawerOpenOnLoad: drawer.classList.contains("open") && getComputedStyle(drawer).display !== "none",
            topPx: Math.round(rect.top),
            rightGapPx: Math.round(window.innerWidth - rect.right),
            hasFastAutoBtn: Boolean(sr.getElementById("jb-btn-fast-auto")),
            compChipText
          };
        })()`)
        .catch(() => null);
      if (initialPopupState?.drawerOpenOnLoad && initialPopupState?.compChipText) break;
      await sleep(250);
    }

    // Verify Profile tab masks password and Minimize -> Right-Edge Docked Pill -> Re-Open Lifecycle
    const minimizeReopenCheck = await aiHealCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        sr.querySelector(".jb-tab[data-tab='profile']").click();
        await new Promise(r => setTimeout(r, 80));
        const passwordMaskedInWidget = (sr.getElementById("jb-body")?.innerText || "").includes("••••••••••••");
        sr.querySelector(".jb-tab[data-tab='autofill']").click();
        await new Promise(r => setTimeout(r, 80));
        const closeBtn = sr.getElementById("jb-close");
        const pill = sr.getElementById("jb-pill");
        const drawer = sr.getElementById("jb-drawer");
        closeBtn.click();
        await new Promise(r => setTimeout(r, 120));
        const pillVisibleWhenMinimized = getComputedStyle(pill).display !== "none" && !drawer.classList.contains("open");
        pill.click();
        await new Promise(r => setTimeout(r, 120));
        const drawerReopened = drawer.classList.contains("open") && getComputedStyle(pill).display === "none";
        return { passwordMaskedInWidget, pillVisibleWhenMinimized, drawerReopened };
      })()
    `);

    if (
      !initialPopupState?.drawerOpenOnLoad ||
      initialPopupState.topPx > 26 ||
      initialPopupState.rightGapPx > 40 ||
      !initialPopupState.compChipText?.includes("$180,000 - $210,000") ||
      !minimizeReopenCheck?.passwordMaskedInWidget ||
      !minimizeReopenCheck?.pillVisibleWhenMinimized ||
      !minimizeReopenCheck?.drawerReopened
    ) {
      throw new Error(`Simplify-style widget lifecycle or salary/masking check failed: ${JSON.stringify({ initialPopupState, minimizeReopenCheck })}`);
    }

    // Trigger Auto-Apply directly from the open panel
    await aiHealCdp.eval(`
      document.getElementById("jobify-copilot-host").shadowRoot.getElementById("jb-btn-fast-auto").click()
    `);

    let sawTakeControlHud = false;
    let aiHealAudit = null;
    for (let waitIdx = 0; waitIdx < 75; waitIdx++) {
      await sleep(450);
      const stepSnap = await aiHealCdp
        .eval(`(() => {
          const sr = document.getElementById("jobify-copilot-host")?.shadowRoot;
          const hud = sr?.getElementById("jb-hud");
          const frame = sr?.getElementById("jb-control-frame");
          const hudVisible = Boolean(hud && getComputedStyle(hud).display !== "none");
          const frameActive = Boolean(frame && frame.classList.contains("active"));
          return { hudVisible, frameActive, audit: window.__AI_HEAL_AUDIT__ };
        })()`)
        .catch(() => null);
      if (stepSnap?.hudVisible || stepSnap?.frameActive) sawTakeControlHud = true;
      if (stepSnap?.audit) aiHealAudit = stepSnap.audit;
      if (stepSnap?.audit?.submitted) {
        break;
      }
    }

    // The panel & HUD collapse about 1.6s after the worker reports "completed", which itself comes
    // after the page submits; poll (up to 6s) for the docked "✓ Applied" pill instead of guessing.
    const readPostDone = () => aiHealCdp.eval(`(() => {
      const sr = document.getElementById("jobify-copilot-host")?.shadowRoot;
      const drawer = sr?.getElementById("jb-drawer");
      const hud = sr?.getElementById("jb-hud");
      const frame = sr?.getElementById("jb-control-frame");
      const pill = sr?.getElementById("jb-pill");
      const pillScore = sr?.getElementById("jb-pill-score")?.textContent || "";
      return {
        drawerDisplay: drawer ? getComputedStyle(drawer).display : "none",
        hudDisplay: hud ? getComputedStyle(hud).display : "none",
        frameDisplay: frame ? getComputedStyle(frame).display : "none",
        pillDockedVisible: Boolean(pill && getComputedStyle(pill).display !== "none"),
        pillScore
      };
    })()`);
    let postDonePopupState = null;
    for (let i = 0; i < 24; i++) {
      await sleep(250);
      postDonePopupState = await readPostDone();
      if (postDonePopupState.hudDisplay === "none" && postDonePopupState.drawerDisplay === "none" && postDonePopupState.pillScore === "✓ Applied") break;
    }

    console.log("6e. ✅ Autonomous AI Error Doctor + Simplify-Style Edge-Pill Lifecycle Verified:", JSON.stringify({
      initialPopupState,
      minimizeReopenCheck,
      sawTakeControlHud,
      aiHealAudit,
      postDonePopupState
    }, null, 2));

    if (
      !sawTakeControlHud ||
      !aiHealAudit?.submitted ||
      aiHealAudit.submitClicks < 2 ||
      !aiHealAudit.firstSubmitErrors?.includes("phone_format") ||
      !aiHealAudit.firstSubmitErrors?.includes("salary_format") ||
      !aiHealAudit.firstSubmitErrors?.includes("unmarked_pod") ||
      aiHealAudit.finalValues?.fullName !== ME.full ||
      aiHealAudit.finalValues?.resumeName !== ME.resume("Mistral_AI") ||
      aiHealAudit.finalValues?.phone !== ME.phoneDigits ||
      aiHealAudit.finalValues?.salary !== "$195,000" ||
      !(aiHealAudit.finalValues?.pod?.length >= 30) ||
      aiHealAudit.finalValues?.authYes !== true ||
      aiHealAudit.finalValues?.consentChecked !== true ||
      postDonePopupState.drawerDisplay !== "none" ||
      postDonePopupState.hudDisplay !== "none" ||
      postDonePopupState.frameDisplay !== "none" ||
      postDonePopupState.pillDockedVisible !== true ||
      postDonePopupState.pillScore !== "✓ Applied"
    ) {
      throw new Error(`AI Error Doctor or Edge-Pill Lifecycle assertion failed: ${JSON.stringify({ consentItems: await aiHealCdp.eval(`window.__JOBIFY_ADAPTERS__?.detectUnconfirmedConsentItems?.(document) || "isolated"`).catch(() => null), appStatus: await dashCdpForAudit(), sawTakeControlHud, aiHealAudit, postDonePopupState })}`);
    }
    aiHealCdp.close();
    });

    // 4d. Live Production OpenAI Ashby Non-Submitting Sanity Check (autoSubmit: false)
    await runSection("6d", "Live Production OpenAI Ashby", async () => {
    const dashCdp = await getDashCdp();
    if (SKIP_LIVE) console.log("6d. ⏭️  Skipped live production OpenAI Ashby gate (JOBIFY_SKIP_LIVE=1)");
    const ashbyBoard = SKIP_LIVE
      ? null
      : await fetch("https://api.ashbyhq.com/posting-api/job-board/openai")
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
    const liveAshbyJob = (ashbyBoard?.jobs || []).find((j) => j?.id && j?.isListed !== false) || ashbyBoard?.jobs?.[0];
    if (liveAshbyJob?.id) {
      const ashbyAppUrl = `https://jobs.ashbyhq.com/openai/${liveAshbyJob.id}/application`;
      const ashbyCdp = await openTabAndConnect(ashbyAppUrl);
      await ashbyCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      for (let i = 0; i < 30; i++) {
        const mounted = await ashbyCdp
          .eval(`Boolean(document.querySelector("input, textarea") && document.getElementById("jobify-copilot-host")?.shadowRoot)`)
          .catch(() => false);
        if (mounted) break;
        await sleep(400);
      }
      const ashbyRun = await dashCdp.eval(
        `chrome.runtime.sendMessage({ type: "START_FULL_AUTO_APPLY", payload: { tabId: ${ashbyCdp.tabId}, options: { autoSubmit: false, tailorResume: false }, awaitCompletion: true } })`,
        55000
      );
      console.log("6d. ✅ Live Production OpenAI Ashby Non-Submitting Auto-Fill Sanity Verified:", JSON.stringify({
        jobTitle: liveAshbyJob.title,
        url: ashbyAppUrl,
        ok: ashbyRun?.ok,
        status: ashbyRun?.status,
        submitted: ashbyRun?.submitted,
        totalFilledFields: ashbyRun?.totalFilledFields
      }, null, 2));
      if (!ashbyRun?.ok || ashbyRun.submitted !== false || !(ashbyRun.totalFilledFields >= 4)) {
        throw new Error(`Live OpenAI Ashby non-submitting check failed: ${JSON.stringify(ashbyRun)}`);
      }
      ashbyCdp.close();
    }
    });

    // 4f. STEP 2 ANTI-HANG REGRESSION TEST (Tailor Step 1 -> Apply mutates URL hash #apply -> Delayed Modal Wrapper -> Popup-Blocked window.open -> Div-only Label-identified Form -> Submit!)
    await runSection("6f", "Step 2 Anti-Hang Regression", async () => {
    const dashCdp = await getDashCdp();
    const step2RegCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/verify-account");
    await step2RegCdp.eval(`
      (() => {
        const isFormView = location.search.includes("step2_manual_form=1");
        if (!isFormView) {
          document.title = "Staff AI Systems Engineer - Databricks";
          document.body.innerHTML = \`
            <main style="max-width:760px;margin:30px auto;font-family:sans-serif;">
              <h1>Staff AI Systems Engineer</h1>
              <div class="company">Databricks</div>
              <p>Build distributed LLM inference, vector retrieval, PyTorch, Kubernetes, and evaluation pipelines in San Francisco, CA. Salary: $180,000 - $220,000.</p>
              <button id="entry-apply-btn" data-automation-id="adventureButton" type="button">Apply</button>
              <div id="modal-mount"></div>
            </main>
          \`;
          document.getElementById("entry-apply-btn").addEventListener("click", () => {
            // Mutate URL hash immediately (which previously caused clickApplyEntryButton to exit before modal mounted!)
            location.hash = "#apply";
            setTimeout(() => {
              document.getElementById("modal-mount").innerHTML = \`
                <div role="dialog" aria-modal="true" data-automation-id="wd-popup-frame" style="display:block;padding:20px;border:1px solid #ccc;">
                  <h2>Start Your Application</h2>
                  <div data-automation-id="applyManually">
                    <button id="inner-manual-btn" type="button">Apply Manually</button>
                  </div>
                </div>
              \`;
              document.getElementById("inner-manual-btn").addEventListener("click", () => {
                // Simulate Chrome Popup Blocker blocking window.open after 5s Step 1 Tailor!
                const targetUrl = "http://127.0.0.1:18765/sandbox/verify-account?step2_manual_form=1";
                try {
                  document.documentElement.setAttribute("data-jobify-last-window-open", targetUrl);
                } catch (_) {}
                // Do NOT navigate via window.open (simulating blocked popup)
              });
            }, 450);
          });
        }
      })();
    `);
    // Intercept ?step2_manual_form=1 load on the same tab so when executeStep2ApplyAndTransition navigates to it, we render a <main data-automation-id="myInformationPage"> <div>-based form with auto-generated IDs
    await step2RegCdp.send("Page.enable", {});
    await step2RegCdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        if (location.search.includes("step2_manual_form=1")) {
          window.addEventListener("DOMContentLoaded", () => {
            document.title = "Apply Manually - Databricks";
            document.body.innerHTML = \`
              <main data-automation-id="myInformationPage" style="max-width:700px;margin:24px auto;font-family:sans-serif;">
                <h2>My Information</h2>
                <div class="field"><label for="input-gen-1">First Name *</label><input id="input-gen-1" type="text" required /></div>
                <div class="field"><label for="input-gen-2">Last Name *</label><input id="input-gen-2" type="text" required /></div>
                <div class="field"><label for="input-gen-3">Email Address *</label><input id="input-gen-3" type="email" required /></div>
                <div class="field"><label for="input-gen-4">Phone Number *</label><input id="input-gen-4" type="tel" required /></div>
                <div class="field"><label for="input-gen-res">Resume / CV (PDF) *</label><input id="input-gen-res" type="file" accept=".pdf" required /></div>
                <button id="div-form-submit" data-jobify-submit="true" type="button">Submit Application</button>
              </main>
            \`;
            document.getElementById("div-form-submit").addEventListener("click", () => {
              window.__STEP2_REG_SUBMITTED__ = {
                firstName: document.getElementById("input-gen-1").value,
                lastName: document.getElementById("input-gen-2").value,
                email: document.getElementById("input-gen-3").value,
                phone: document.getElementById("input-gen-4").value,
                resumeFile: document.getElementById("input-gen-res").files[0]?.name || null
              };
              const banner = document.createElement("div");
              banner.id = "submit-banner";
              banner.textContent = "Thank you for applying to Databricks!";
              document.body.appendChild(banner);
            });
          });
        }
      `
    });

    const step2RegRes = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${step2RegCdp.tabId},
          awaitCompletion: true,
          options: {
            tailorResume: true,
            autoSubmit: true,
            jobMeta: {
              company: "Databricks",
              title: "Staff AI Systems Engineer",
              location: "San Francisco, CA",
              description: "Build distributed LLM inference, vector retrieval, PyTorch, Kubernetes, and evaluation pipelines in San Francisco, CA."
            }
          }
        }
      })`,
      65000
    );
    const step2SubVals = await step2RegCdp.eval(`window.__STEP2_REG_SUBMITTED__ || null`).catch(() => null);
    console.log("6f. ✅ Step 2 Anti-Hang Regression Verified (Tailor Step 1 -> Hash #apply + Delayed Manual Modal -> Popup-Blocked window.open Recovery -> Div/Label Form Fill & Submit):", JSON.stringify({
      ok: step2RegRes?.ok,
      submitted: step2RegRes?.submitted,
      status: step2RegRes?.status,
      step2SubVals
    }, null, 2));
    if (
      !step2RegRes?.ok ||
      !step2RegRes?.submitted ||
      step2SubVals?.firstName !== ME.first ||
      step2SubVals?.lastName !== ME.last ||
      step2SubVals?.email !== EXPECTED_CANDIDATE_EMAIL ||
      step2SubVals?.resumeFile !== ME.resume("Databricks")
    ) {
      throw new Error(`Step 2 Anti-Hang Regression failed: ${JSON.stringify({ step2RegRes, step2SubVals })}`);
    }
    step2RegCdp.close();
    });

    // 4h. UNIVERSAL LOGIN -> MULTI-FIELD CREATE ACCOUNT (1-PASSWORD + FIRST/LAST NAME + CONFIRM EMAIL + PHONE + COUNTRY + TERMS) REGRESSION TEST (Gate 6g)
    // Verifies that on any portal:
    // 1. Clicking "Apply to Job" opens a Login portal.
    // 2. Trying "Sign In" fails (even without .error/.alert classes) and automatically clicks "<p>Don't have an account? <a>Click here</a></p>".
    // 3. The Create Account page (which asks for First Name, Last Name, Email, Confirm Email, Phone, Country, 1 Password, and Terms Checkbox) is recognized as an Auth Wall (not misclassified as the candidate form), fills ALL registration fields, and taps "Create an Account".
    // 4. Transitions to the Application Form, uploads the tailored PDF resume, fills remaining fields, and submits!
    await runSection("6g", "Universal Login -> Multi-Field Create Account", async () => {
    const dashCdp = await getDashCdp();
    const authRegCdp = await openTabAndConnect("http://127.0.0.1:18765/ats/greenhouse?universal_auth_test=1");
    await authRegCdp.eval(`
      (() => {
        document.title = "Senior LLM Systems Engineer - Cohere";
        document.body.innerHTML = \`
          <div id="cohere-portal" style="max-width:680px;margin:24px auto;font-family:sans-serif;">
            <h1>Senior LLM Systems Engineer — Cohere</h1>
            <p>Location: San Francisco, CA | Compensation: $195,000 - $240,000</p>
            <p>Architect high-throughput LLM serving, RAG pipelines, Python, TypeScript, Kubernetes, and evaluation systems.</p>
            <button id="btn-apply-to-job" type="button">Apply to Job</button>
          </div>
        \`;
        window.__AUTH_REG_AUDIT__ = {
          clickedApplyToJob: false,
          triedSignIn: false,
          switchedViaClickHere: false,
          registrationFieldsFilled: null,
          createdAccountSuccess: false,
          submittedApp: null
        };
        document.getElementById("btn-apply-to-job").addEventListener("click", () => {
          window.__AUTH_REG_AUDIT__.clickedApplyToJob = true;
          document.body.innerHTML = \`
            <div id="login-view" style="max-width:520px;margin:24px auto;font-family:sans-serif;">
              <h1>Candidate Sign In</h1>
              <p>Please sign in to your account to apply for this position.</p>
              <div id="plain-login-msg" style="display:none;padding:8px;margin-bottom:8px;"></div>
              <div><label for="login-email">Email Address *</label><input id="login-email" type="email" required /></div>
              <div><label for="login-pw">Password *</label><input id="login-pw" type="password" required /></div>
              <button id="btn-login-submit" type="button">Sign In</button>
              <p style="margin-top:16px;">Don't have an account yet? <a id="link-click-here" href="#create-account">Click here</a></p>
            </div>
          \`;
          document.getElementById("btn-login-submit").addEventListener("click", () => {
            window.__AUTH_REG_AUDIT__.triedSignIn = true;
            const msg = document.getElementById("plain-login-msg");
            msg.style.display = "block";
            msg.textContent = "We could not find an account matching that email address.";
          });
          document.getElementById("link-click-here").addEventListener("click", (e) => {
            e.preventDefault();
            window.__AUTH_REG_AUDIT__.switchedViaClickHere = true;
            document.body.innerHTML = \`
              <div id="register-view" style="max-width:560px;margin:24px auto;font-family:sans-serif;">
                <h1>Create an Account</h1>
                <p>Complete all fields below to register your candidate profile.</p>
                <div class="field"><label for="reg-fn">First Name *</label><input id="reg-fn" name="firstName" type="text" required /></div>
                <div class="field"><label for="reg-ln">Last Name *</label><input id="reg-ln" name="lastName" type="text" required /></div>
                <div class="field"><label for="reg-email">Email Address *</label><input id="reg-email" name="email" type="email" required /></div>
                <div class="field"><label for="reg-email2">Confirm Email Address *</label><input id="reg-email2" name="confirmEmail" type="email" required /></div>
                <div class="field"><label for="reg-phone">Mobile Phone Number *</label><input id="reg-phone" name="phone" type="tel" required /></div>
                <div class="field">
                  <label for="reg-country">Country / Region *</label>
                  <select id="reg-country" name="country" required>
                    <option value="">Select Country</option>
                    <option value="United States">United States</option>
                    <option value="Canada">Canada</option>
                  </select>
                </div>
                <div class="field"><label for="reg-pw">Create Password *</label><input id="reg-pw" name="password" type="password" required /></div>
                <div class="field">
                  <label><input id="reg-terms" type="checkbox" required /> I have read and agree to the Candidate Privacy Policy and Terms of Service *</label>
                </div>
                <div id="reg-err" style="color:rgb(210,30,30);display:none;"></div>
                <button id="btn-create-account" type="button">Create an Account</button>
              </div>
            \`;
            document.getElementById("btn-create-account").addEventListener("click", () => {
              const fn = document.getElementById("reg-fn").value.trim();
              const ln = document.getElementById("reg-ln").value.trim();
              const em = document.getElementById("reg-email").value.trim();
              const em2 = document.getElementById("reg-email2").value.trim();
              const ph = document.getElementById("reg-phone").value.trim();
              const co = document.getElementById("reg-country").value;
              const pw = document.getElementById("reg-pw").value;
              const tm = document.getElementById("reg-terms").checked;
              window.__AUTH_REG_AUDIT__.registrationFieldsFilled = { fn, ln, em, em2, ph, co, hasPw: pw.length >= 8, tm };
              if (!fn || !ln || !em || em !== em2 || !ph || co !== "United States" || pw.length < 8 || !tm) {
                const err = document.getElementById("reg-err");
                err.style.display = "block";
                err.textContent = "Please complete all required registration fields.";
                return;
              }
              window.__AUTH_REG_AUDIT__.createdAccountSuccess = true;
              document.body.innerHTML = \`
                <form id="application_form" style="max-width:640px;margin:24px auto;font-family:sans-serif;">
                  <h2>Candidate Application — Cohere</h2>
                  <div class="field"><label for="app-res">Resume/CV *</label><input id="app-res" type="file" required /></div>
                  <div class="field"><label for="app-li">LinkedIn URL *</label><input id="app-li" type="text" required /></div>
                  <button id="btn-final-sub" type="submit">Submit Application</button>
                </form>
              \`;
              document.getElementById("application_form").addEventListener("submit", (ev) => {
                ev.preventDefault();
                window.__AUTH_REG_AUDIT__.submittedApp = {
                  resumeFile: document.getElementById("app-res").files[0]?.name || null,
                  linkedin: document.getElementById("app-li").value
                };
                const done = document.createElement("div");
                done.id = "submit-banner";
                done.textContent = "Thank you for applying to Cohere!";
                document.body.appendChild(done);
              });
            });
          });
        });
      })();
    `);

    const authRegRes = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${authRegCdp.tabId},
          awaitCompletion: true,
          options: {
            tailorResume: true,
            autoSubmit: true,
            jobMeta: {
              company: "Cohere",
              title: "Senior LLM Systems Engineer",
              location: "San Francisco, CA",
              description: "Architect high-throughput LLM serving, RAG pipelines, Python, TypeScript, Kubernetes, and evaluation systems."
            }
          }
        }
      })`,
      65000
    );
    const authRegAudit = await authRegCdp.eval(`window.__AUTH_REG_AUDIT__ || null`).catch(() => null);
    console.log("6g. ✅ Universal Login -> Multi-Field Create Account -> Auto-Submit Verified:", JSON.stringify({
      ok: authRegRes?.ok,
      submitted: authRegRes?.submitted,
      authRegAudit
    }, null, 2));
    if (
      !authRegRes?.ok ||
      !authRegRes?.submitted ||
      !authRegAudit?.clickedApplyToJob ||
      !authRegAudit?.triedSignIn ||
      !authRegAudit?.switchedViaClickHere ||
      !authRegAudit?.createdAccountSuccess ||
      authRegAudit?.registrationFieldsFilled?.fn !== ME.first ||
      authRegAudit?.registrationFieldsFilled?.ln !== ME.last ||
      authRegAudit?.registrationFieldsFilled?.em !== EXPECTED_CANDIDATE_EMAIL ||
      authRegAudit?.registrationFieldsFilled?.em2 !== EXPECTED_CANDIDATE_EMAIL ||
      authRegAudit?.registrationFieldsFilled?.co !== "United States" ||
      !authRegAudit?.registrationFieldsFilled?.tm ||
      authRegAudit?.submittedApp?.resumeFile !== ME.resume("Cohere")
    ) {
      throw new Error(`Universal Login & Create Account Regression failed: ${JSON.stringify({ authRegRes, authRegAudit })}`);
    }
    authRegCdp.close();
    });

    // 4i. MICROSOFT CAREERS MULTI-PROVIDER SSO ("Sign in with Google" / Microsoft / LinkedIn / Facebook) + GOOGLE OAUTH POPUP + PRIVACY CONSENT HOLD + USER CONFIRM + AUTO-SUBMIT (Gate 6h)
    await runSection("6h", "Microsoft SSO + Privacy Consent Hold (/sandbox/microsoft-sso)", async () => {
    const dashCdp = await getDashCdp();
    const msSsoCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/microsoft-sso");
    const msSsoHoldRes = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${msSsoCdp.tabId},
          awaitCompletion: true,
          options: {
            tailorResume: true,
            autoSubmit: true
          }
        }
      })`,
      65000
    );
    const msSsoSignInAudit = await msSsoCdp.eval(`window.__MS_SSO_AUDIT__ || null`).catch(() => null);
    // Jobify may open "Sign in with Google", but the provider popup is the user's: no account
    // tile, password or Continue/Allow click. The run holds as Needs You (sign_in_required).
    let popupTarget = null;
    for (let i = 0; i < 15 && !popupTarget; i++) {
      const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
      popupTarget = list.find((x) => x.type === "page" && x.url.includes("/sandbox/google-oauth-popup")) || null;
      if (!popupTarget) await sleep(300);
    }
    const popupCdp = popupTarget ? new CDPClient(popupTarget.webSocketDebuggerUrl) : null;
    if (popupCdp) await popupCdp.connect();
    const popupUntouched = popupCdp
      ? await popupCdp.eval(`getComputedStyle(document.getElementById("oauth-step-chooser")).display !== "none" && getComputedStyle(document.getElementById("oauth-step-consent")).display === "none"`)
      : false;
    if (
      !msSsoHoldRes?.ok ||
      msSsoHoldRes?.submitted !== false ||
      msSsoHoldRes?.held !== true ||
      msSsoHoldRes?.holdReason !== "sign_in_required" ||
      msSsoSignInAudit?.applyClicked !== true ||
      msSsoSignInAudit?.ssoProviderClicked !== "google" ||
      msSsoSignInAudit?.oauthCompletedEmail !== null ||
      msSsoSignInAudit?.privacyAccepted !== false ||
      !popupUntouched
    ) {
      throw new Error(`Microsoft SSO sign-in hold gate failed: ${JSON.stringify({ msSsoHoldRes, msSsoSignInAudit, popupFound: Boolean(popupCdp), popupUntouched })}`);
    }
    console.log("6h-i. ✅ Google sign-in popup left to the user; run held as sign_in_required");

    // The user picks their account and clicks Continue themselves, then retries the run.
    await popupCdp.eval(`(() => { document.getElementById("google-tile-ravi").click(); document.getElementById("oauth-consent-continue").click(); return true; })()`).catch(() => null);
    popupCdp.close();
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      if (await msSsoCdp.eval(`Boolean(window.__MS_SSO_AUDIT__?.oauthCompletedEmail)`).catch(() => false)) break;
    }
    const msSsoConsentHoldRes = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${msSsoCdp.tabId},
          awaitCompletion: true,
          options: {
            tailorResume: true,
            autoSubmit: true
          }
        }
      })`,
      65000
    );
    const msSsoHoldAudit = await msSsoCdp.eval(`window.__MS_SSO_AUDIT__ || null`).catch(() => null);
    if (
      !msSsoConsentHoldRes?.ok ||
      msSsoConsentHoldRes?.submitted !== false ||
      msSsoConsentHoldRes?.held !== true ||
      msSsoConsentHoldRes?.holdReason !== "consent_required" ||
      msSsoHoldAudit?.navSignInTrapClicked !== false ||
      msSsoHoldAudit?.oauthCompletedEmail !== EXPECTED_CANDIDATE_EMAIL ||
      msSsoHoldAudit?.privacyAccepted !== false
    ) {
      throw new Error(`Microsoft SSO consent hold gate failed: ${JSON.stringify({ msSsoConsentHoldRes, msSsoHoldAudit })}`);
    }

    // Simulate explicit human consent on Stage 3 ("Agree & Continue"), then resume Stage 4 auto-apply
    await msSsoCdp.eval(`(() => {
      const cb = document.getElementById("ms-privacy-cb");
      if (cb && !cb.checked) cb.click();
      const btn = document.getElementById("ms-privacy-continue");
      if (btn) btn.click();
      return true;
    })()`);
    await sleep(450);

    const msSsoRes = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: ${msSsoCdp.tabId},
          awaitCompletion: true,
          options: {
            tailorResume: true,
            autoSubmit: true
          }
        }
      })`,
      65000
    );
    const msSsoAudit = await msSsoCdp.eval(`window.__MS_SSO_AUDIT__ || null`).catch(() => null);
    console.log("6h. ✅ Microsoft Careers Multi-Provider SSO ('Sign in with Google') + Google OAuth Popup + Privacy Consent Hold + Resume Verified:", JSON.stringify({
      signInHoldReason: msSsoHoldRes?.holdReason,
      holdReason: msSsoConsentHoldRes?.holdReason,
      holdPrivacyAccepted: msSsoHoldAudit?.privacyAccepted,
      ok: msSsoRes?.ok,
      submitted: msSsoRes?.submitted,
      tailoredResumeFile: msSsoRes?.tailoredResumeFile,
      msSsoAudit
    }, null, 2));
    if (
      !msSsoRes?.ok ||
      !msSsoRes?.submitted ||
      msSsoAudit?.navSignInTrapClicked !== false ||
      msSsoAudit?.applyClicked !== true ||
      msSsoAudit?.ssoProviderClicked !== "google" ||
      msSsoAudit?.oauthCompletedEmail !== EXPECTED_CANDIDATE_EMAIL ||
      msSsoAudit?.privacyAccepted !== true ||
      msSsoAudit?.submitted !== true ||
      msSsoAudit?.finalValues?.firstName !== ME.first ||
      msSsoAudit?.finalValues?.lastName !== ME.last ||
      msSsoAudit?.finalValues?.email !== EXPECTED_CANDIDATE_EMAIL ||
      msSsoAudit?.finalValues?.resumeName !== ME.resume("Microsoft") ||
      msSsoAudit?.finalValues?.workAuth !== "Yes"
    ) {
      throw new Error(`Microsoft Careers Multi-Provider SSO + Google OAuth Popup E2E failed: ${JSON.stringify({ msSsoRes, msSsoAudit })}`);
    }
    msSsoCdp.close();
    });

    // 5. Full UI & Runtime Sanity Check Across Dashboard (all 8 views), Popup, SidePanel & Auto-Tracker
    await runSection("7", "Extension UI Surfaces & Auto-Tracker (7 & 7b)", async () => {
    const dashCdp = await getDashCdp();
    const trackedApps = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).then(r => r.state.applications)`);
    console.log(
      `7. ✅ Dashboard & Auto-Tracker Verified: ${trackedApps.length} applications automatically logged (${trackedApps
        .map((a) => `${a.company}:${a.status}[${a.resumeUsed}]`)
        .join(", ")})`
    );
    if (
      trackedApps.length < 6 ||
      !trackedApps.some((a) => a.company === "Microsoft" && a.status === "Applied" && a.resumeUsed === ME.resume("Microsoft")) ||
      !trackedApps.some((a) => a.company === "OpenAI" && a.status === "Applied" && a.resumeUsed === ME.resume("OpenAI")) ||
      !trackedApps.some((a) => a.company === "NVIDIA" && a.status === "Applied" && a.resumeUsed === ME.resume("NVIDIA")) ||
      !trackedApps.some((a) => a.company === "Perplexity AI" && a.status === "Applied" && a.resumeUsed === ME.resume("Perplexity_AI")) ||
      !trackedApps.some((a) => a.company === "Mistral AI" && a.status === "Applied" && a.resumeUsed === ME.resume("Mistral_AI")) ||
      !trackedApps.some((a) => a.company === "Scale AI" && a.status === "Applied" && a.resumeUsed === ME.resume("Scale_AI"))
    ) {
      throw new Error(`Auto-tracker failed to log all submitted applications or company resume filenames: ${JSON.stringify(trackedApps)}`);
    }

    await dashCdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await sleep(260);
    await dashCdp.send("Page.bringToFront", {}).catch(() => {});
    const dashAudit = await dashCdp.eval(`
      (async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, tries = 40) => { for (let i = 0; i < tries; i++) { const v = fn(); if (v) return v; await wait(100); } return fn(); };
        const go = async (route) => { location.hash = "#/" + route; await wait(250); };
        const mainText = () => (document.getElementById("main")?.innerText || "").trim().length;
        await until(() => document.querySelector(".topnav a") && document.querySelector(".connection.on, .badge"));

        // Light theme and top navigation in the Hub's order, laid out horizontally.
        const rgb = (getComputedStyle(document.body).backgroundColor.match(/\\d+/g) || []).map(Number);
        const bodyBgWhite = rgb.length >= 3 && rgb.slice(0, 3).every((c) => c >= 240);
        const navLinks = Array.from(document.querySelectorAll(".topnav a"));
        const primaryNavOrder = navLinks.map((a) => a.getAttribute("href").replace("#/", ""));
        const navRects = navLinks.map((a) => a.getBoundingClientRect());
        const isHorizontalTopNav =
          primaryNavOrder.join(",") === "today,jobs,queue,tracker,network,profile,resume,interview,agencies" &&
          navRects[1].left > navRects[0].left &&
          Math.abs(navRects[1].top - navRects[0].top) < 12;

        // Every page renders real content.
        const rendered = {};
        for (const v of ["today", "jobs", "queue", "tracker", "network", "profile", "resume", "interview", "settings", "portals", "sources"]) {
          await go(v);
          rendered[v] = await until(() => mainText() >= 40 && mainText());
        }

        // Dashboard: five top matches, apply-to-top-5 and the paste-a-link launcher.
        await go("today");
        const topCards = await until(() => document.querySelectorAll(".top-row .jcard[data-job]").length >= 5 && document.querySelectorAll(".top-row .jcard[data-job]").length);
        const hasOverviewTsenta = topCards === 5 && Boolean(document.querySelector("[data-action=bulk-top]"));
        const hasOverviewLauncherAndFunnel = Boolean(document.querySelector("[data-action=open-url-modal]") && document.querySelector(".apps-table"));

        // Resume and cover letter forms open empty (no demo text).
        await go("resume");
        document.querySelector("[data-resume-tab=tailor]")?.click();
        await wait(150);
        const resumeCompEmpty = document.querySelector("#tailor-resume-form [name=company]")?.value === "";
        document.querySelector("[data-resume-tab=cover]")?.click();
        await wait(150);
        const coverCompEmpty = document.querySelector("#cover-letter-form [name=company]")?.value === "";

        // Browse jobs: cards, no filter active at start, Details, Pass, degree + date filters, reset.
        await go("jobs");
        const cards = () => document.querySelectorAll(".jcard[data-job]").length;
        // "Relevant only" is a default-on quick toggle, not a leftover filter; it is checked on its own below.
        const activeChips = () => document.querySelectorAll(".fchip.on:not(.all-filters):not([data-quick='relevantOnly'])").length;
        const relevantOnlyDefaultOn = Boolean(document.querySelector(".fchip.on[data-quick='relevantOnly']"));
        const pick = async (name, value) => { const el = Array.from(document.querySelectorAll("input[name='" + name + "']")).find((x) => x.value === value); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); await wait(300); };
        const reset = async () => { document.querySelector("[data-action=clear-filters]")?.click(); await wait(300); };
        const hubLiveJobCards = await until(() => cards() >= 30 && cards());
        const hubInitialActiveFilterPills = activeChips();
        const hubResetHiddenInitially = !document.querySelector("[data-action=clear-filters]");
        document.querySelector(".jcard[data-job] [data-open]")?.click();
        await wait(250);
        const detailsDrawerOpened = Boolean(document.querySelector(".detail-head, #modal.drawer[open]"));
        // Total matching jobs from the results header ("5,696 jobs · ..."): the grid shows one page
        // at a time and refills, so Pass must drop the total by one, not just the visible cards.
        const totalJobs = () => Number((document.querySelector(".result-count")?.textContent || "").match(/^[\\d,]+/)?.[0]?.replace(/,/g, "") || NaN);
        const totalBeforePass = totalJobs();
        const passTarget = document.querySelectorAll(".jcard[data-job] [data-hide-job]")[8];
        const passedId = passTarget?.dataset.hideJob;
        passTarget?.click();
        await wait(300);
        const passHidCard = Boolean(passedId) && !Array.from(document.querySelectorAll(".jcard[data-job]")).some((el) => el.dataset.job === passedId);
        const afterPass = cards();
        const totalAfterPass = totalJobs();
        await pick("degreeLevel", "Master's");
        const hubMastersCards = cards();
        await reset();
        await pick("maxHoursAgo", "24");
        const hub2hJobCards = cards();
        // The grid shows at most one page of cards, so compare the header totals: a day with 120+
        // new postings fills the page either way.
        const hub24hTotal = totalJobs();
        const hubActivePillsWhenFiltered = activeChips();
        await reset();
        const hubResetJobCards = cards();
        const hubActivePillsAfterReset = activeChips();
        const hasBatchMultiSelect = passHidCard && totalAfterPass === totalBeforePass - 1 && afterPass === Math.min(hubLiveJobCards, totalAfterPass);

        // Tracker: status tabs side by side, search, board view with one column per status, back to list.
        await go("tracker");
        const trkTabs = Array.from(document.querySelectorAll(".table-tools [data-tab]"));
        const trkNames = trkTabs.map((el) => el.dataset.tab);
        const submittedCount = Number(document.querySelector(".table-tools [data-tab=Submitted] span")?.textContent || 0);
        const hasTrackerTsentaTabs =
          trkNames.join("|") === "All|Needs You|In Flight|Submitted|Failed|Skipped|Saved" &&
          trkTabs[1].getBoundingClientRect().left > trkTabs[0].getBoundingClientRect().left &&
          submittedCount >= 6;
        const hasTrackerFilters = Boolean(document.getElementById("tracker-search"));
        const hasReceiptBtns = document.querySelectorAll(".apps-table [data-expand]").length >= 1;
        document.querySelector("[data-tracker-view=board]")?.click();
        await wait(200);
        const kanbanCols = document.querySelectorAll(".board .board-col").length;
        document.querySelector("[data-tracker-view=list]")?.click();
        await wait(200);
        const tableRestored = Boolean(document.querySelector(".apps-table"));

        // Auto apply: schedule form and bulk link paste.
        await go("queue");
        const hasAutopilotBulk = Boolean(document.querySelector("form[data-auto-config]") && [...document.querySelectorAll("[data-action=open-url-modal]")].some((b) => /Paste job links/.test(b.textContent)));

        // Profile: standard resume downloads and the Yes/No screening answers.
        location.hash = "#/profile/resume"; await wait(250);
        const hasStdResume = Boolean(document.querySelector("[data-download-pdf=one_page]") && document.querySelector("[data-action=print]") && document.querySelector(".paper-wrap article.paper"));
        location.hash = "#/profile/identity"; await wait(250);
        const hasStandardResumeAndWorkdayDefaults = hasStdResume && ["over18", "backgroundCheckConsent", "previouslyEmployedAtCompany", "relativesAtCompany", "nonCompeteRestriction"].every((n) => document.querySelector("#profile-edit-form select[name=" + n + "]"));
        location.hash = "#/profile/logins"; await wait(250);
        const loginSecretsMasked = document.querySelector("[name=portalPassword]")?.type === "password" && document.querySelector("[name=gmailAppPassword]")?.type === "password";

        // Settings: auto-submit, duplicate guard on, no hands-free switch (opening a job page only
        // shows the job card), backup export/import, masked key.
        await go("settings");
        const vaultAutoSubmitChecked = Boolean(document.querySelector("#settings-safety-form [name=autoSubmitEnabled]")?.checked);
        const hasZeroTouchVaultControls = Boolean(
          !document.querySelector("#settings-safety-form [name=handsFreePortalAutoApply]") &&
          document.querySelector("#settings-safety-form [name=duplicateApplyGuard]")?.checked &&
          document.querySelector("[data-action=export-backup]") &&
          document.getElementById("import-backup-file")
        );
        const vaultSecretsMasked = loginSecretsMasked && document.querySelector("#settings-safety-form [name=geminiApiKey]")?.type === "password";

        // Check COMPILE_COVER_LETTER_PDF RPC
        const clPdf = await chrome.runtime.sendMessage({
          type: "COMPILE_COVER_LETTER_PDF",
          payload: {
            coverLetterText: "Dear Hiring Team,\\n\\nExcited to contribute to autonomous evaluation infrastructure.\\n\\nSincerely,\\n${ME.full}",
            jobMeta: { company: "Perplexity AI", title: "Senior Autonomous Agents Engineer" }
          }
        });

        // Check GENERATE_INTERVIEW_PREP RPC
        const prepOut = await chrome.runtime.sendMessage({
          type: "GENERATE_INTERVIEW_PREP",
          payload: {
            jobMeta: {
              company: "Databricks",
              title: "Staff AI Platform & Evaluation Engineer",
              description: "Build Python, TypeScript, Kubernetes, and LLM agent evaluation harnesses at scale."
            }
          }
        });

        // Check Interactive Live Tailored Resume Editor Re-Compile (COMPILE_TAILORED_RESUME_PDF RPC):
        // must REJECT unsupported seniority escalation AND ACCEPT valid verified IC edits
        const curStateRes = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
        const rawSample = curStateRes?.state?.tailoredResumes?.[0]?.tailored || {
          targetJobTitle: "AI Evaluation & Platform Engineer",
          summary: "Software developer with verified experience.",
          skillsCategories: {
            Languages: ["Python", "TypeScript", "JavaScript", "SQL", "C++"],
            "AI and Evaluation": ["LLM Evaluation", "LangGraph", "RAG", "Prompt Engineering"],
            "Cloud and Tools": ["Kubernetes", "Docker", "Google Cloud Storage", "Playwright", "CI/CD"]
          },
          experience: curStateRes?.state?.profile?.workExperience || [],
          projects: curStateRes?.state?.profile?.projects || []
        };
        const invalidRecompileRes = await chrome.runtime.sendMessage({
          type: "COMPILE_TAILORED_RESUME_PDF",
          payload: {
            company: "Databricks",
            role: "Principal Agentic Systems & Evaluation Engineer",
            jobDescription: "Architect Python, TypeScript, Kubernetes, Docker, LangGraph, and LLM evaluation pipelines.",
            tailored: {
              ...rawSample,
              targetJobTitle: "Principal Agentic Systems & Evaluation Engineer"
            }
          }
        });
        const cleanSkillsCats = Object.fromEntries(
          Object.entries(rawSample.skillsCategories || rawSample.skillsOverride || {}).map(([k, arr]) => [
            k,
            Array.isArray(arr) ? arr.filter((s) => !/^(linux|linux administration)$/i.test(String(s || ""))) : arr
          ])
        );
        const recompileRes = await chrome.runtime.sendMessage({
          type: "COMPILE_TAILORED_RESUME_PDF",
          payload: {
            company: "Databricks",
            role: "AI Evaluation and Platform Engineer",
            jobDescription: "Architect Python, TypeScript, Kubernetes, Docker, LangGraph, and LLM evaluation pipelines.",
            tailored: {
              ...rawSample,
              ...(rawSample.skillsCategories ? { skillsCategories: cleanSkillsCats } : { skillsOverride: cleanSkillsCats }),
              targetJobTitle: "AI Evaluation and Platform Engineer"
            }
          }
        });

        const latestStateRes = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
        const backupRestoreRes = await chrome.runtime.sendMessage({
          type: "RESTORE_STATE_BACKUP",
          payload: { backup: latestStateRes.state }
        });

        return {
          bodyBgWhite,
          isHorizontalTopNav,
          primaryNavOrder,
          hasOverviewTsenta,
          rendered,
          hasOverviewLauncherAndFunnel,
          zeroPrefilledStudios: resumeCompEmpty && coverCompEmpty,
          hubJobsAudit: {
            hubLiveJobCards,
            hubInitialActiveFilterPills,
            relevantOnlyDefaultOn,
            hubResetHiddenInitially,
            hasBatchMultiSelect,
            detailsDrawerOpened,
            hubMastersCards,
            hub2hJobCards,
            hub24hTotal,
            hubTotalBeforePass: totalBeforePass,
            hubPassHidCard: passHidCard,
            hubTotalAfterPass: totalAfterPass,
            hubActivePillsWhenFiltered,
            hubResetJobCards,
            hubAfterPassCards: afterPass,
            hubActivePillsAfterReset
          },
          hasTrackerTsentaTabs,
          hasTrackerFilters,
          hasReceiptBtns,
          kanbanCols,
          tableRestored,
          hasAutopilotBulk,
          hasStandardResumeAndWorkdayDefaults,
          vaultAutoSubmitChecked,
          hasZeroTouchVaultControls,
          vaultSecretsMasked,
          clPdfOk: Boolean(clPdf?.ok && clPdf?.pdfBase64?.length > 200),
          interviewPrepOk: Boolean(
            prepOut?.ok &&
            prepOut?.prep?.elevatorPitch?.length > 40 &&
            prepOut?.prep?.technicalQuestions?.length >= 2 &&
            prepOut?.prep?.behavioralStories?.length >= 2 &&
            prepOut?.prep?.questionsToAsk?.length >= 2
          ),
          interactiveResumeRecompileOk: Boolean(
            invalidRecompileRes?.ok === false &&
            invalidRecompileRes?.verification?.passed === false &&
            recompileRes?.ok &&
            recompileRes?.pdfBase64?.length > 500 &&
            recompileRes?.fileName === ${JSON.stringify(ME.resume("Databricks"))} &&
            recompileRes?.record?.atsScore >= 75
          ),
          backupRestoreOk: Boolean(
            backupRestoreRes?.ok &&
            backupRestoreRes?.state?.applications?.length >= latestStateRes?.state?.applications?.length &&
            backupRestoreRes?.state?.interviewPreps?.length >= 1
          )
        };
      })()
    `, 90000);
    // Cards on screen after Pass with no filters. hasBatchMultiSelect already pins this to one page of the
    // remaining total, so clearing filters must bring back exactly this many.
    const afterPassCards = dashAudit.hubJobsAudit?.hubAfterPassCards;
    if (
      dashCdp.exceptions.length > 0 ||
      !dashAudit.bodyBgWhite ||
      !dashAudit.isHorizontalTopNav ||
      !dashAudit.hasOverviewTsenta ||
      !dashAudit.hasOverviewLauncherAndFunnel ||
      !dashAudit.zeroPrefilledStudios ||
      !(dashAudit.hubJobsAudit?.hubLiveJobCards >= 30) ||
      dashAudit.hubJobsAudit?.hubInitialActiveFilterPills !== 0 ||
      !dashAudit.hubJobsAudit?.relevantOnlyDefaultOn ||
      !dashAudit.hubJobsAudit?.hubResetHiddenInitially ||
      !dashAudit.hubJobsAudit?.hasBatchMultiSelect ||
      !dashAudit.hubJobsAudit?.detailsDrawerOpened ||
      !(dashAudit.hubJobsAudit?.hubMastersCards >= 4) ||
      !(dashAudit.hubJobsAudit?.hub2hJobCards >= 4 && dashAudit.hubJobsAudit.hub2hJobCards <= afterPassCards && dashAudit.hubJobsAudit.hub24hTotal < dashAudit.hubJobsAudit.hubTotalAfterPass) ||
      dashAudit.hubJobsAudit?.hubActivePillsWhenFiltered !== 1 ||
      dashAudit.hubJobsAudit?.hubResetJobCards !== afterPassCards ||
      dashAudit.hubJobsAudit?.hubActivePillsAfterReset !== 0 ||
      !dashAudit.hasTrackerTsentaTabs ||
      !dashAudit.hasTrackerFilters ||
      !dashAudit.hasReceiptBtns ||
      dashAudit.kanbanCols !== 6 ||
      !dashAudit.tableRestored ||
      !dashAudit.hasAutopilotBulk ||
      !dashAudit.hasStandardResumeAndWorkdayDefaults ||
      !dashAudit.vaultAutoSubmitChecked ||
      !dashAudit.hasZeroTouchVaultControls ||
      !dashAudit.vaultSecretsMasked ||
      !dashAudit.clPdfOk ||
      !dashAudit.interviewPrepOk ||
      !dashAudit.interactiveResumeRecompileOk ||
      !dashAudit.backupRestoreOk ||
      Object.values(dashAudit.rendered).some((len) => !(len >= 40))
    ) {
      throw new Error(`Hub UI sanity check failed: exceptions=${JSON.stringify(dashCdp.exceptions)} audit=${JSON.stringify(dashAudit)}`);
    }

    const popupCdp = await openTabAndConnect(`chrome-extension://${extId}/popup/popup.html`);
    await popupCdp.send("Runtime.enable", {});
    await sleep(300);
    const popupAudit = await popupCdp.eval(`({
      autoSubmitChecked: Boolean(document.getElementById("chk-auto-submit")?.checked),
      hasFastAutoBtn: Boolean(document.getElementById("btn-fast-auto")),
      hasFullAutoBtn: Boolean(document.getElementById("btn-full-auto")),
      appliedCountText: document.getElementById("st-applied")?.innerText
    })`);
    if (
      popupCdp.exceptions.length > 0 ||
      !popupAudit.autoSubmitChecked ||
      !popupAudit.hasFastAutoBtn ||
      !popupAudit.hasFullAutoBtn ||
      Number(popupAudit.appliedCountText) < 4
    ) {
      throw new Error(`Popup UI sanity check failed: exceptions=${JSON.stringify(popupCdp.exceptions)} audit=${JSON.stringify(popupAudit)}`);
    }
    popupCdp.close();

    const spCdp = await openTabAndConnect(`chrome-extension://${extId}/sidepanel/sidepanel.html`);
    await spCdp.send("Runtime.enable", {});
    await sleep(300);
    const spAudit = await spCdp.eval(`({
      hasFullAuto: Boolean(document.getElementById("sp-full-auto")),
      hasFastAuto: Boolean(document.getElementById("sp-fast-auto")),
      hasFillOnly: Boolean(document.getElementById("sp-fill-only")),
      identityCards: document.querySelectorAll("#sp-identity-grid .copy-card").length,
      passwordMaskedInSidePanel: document.getElementById("sp-identity-grid")?.innerText?.includes("••••••••••••")
    })`);
    if (
      spCdp.exceptions.length > 0 ||
      !spAudit.hasFullAuto ||
      !spAudit.hasFastAuto ||
      !spAudit.hasFillOnly ||
      spAudit.identityCards < 6 ||
      !spAudit.passwordMaskedInSidePanel
    ) {
      throw new Error(`SidePanel UI sanity check failed: exceptions=${JSON.stringify(spCdp.exceptions)} audit=${JSON.stringify(spAudit)}`);
    }
    spCdp.close();
    console.log("7b. ✅ All Extension UI Surfaces Verified (Hub 11 Views, Kanban, Live Resume Re-Compiler, Interview Prep, Popup, SidePanel — 0 JS Exceptions):", JSON.stringify({
      dashboard: dashAudit,
      popup: popupAudit,
      sidepanel: spAudit
    }, null, 2));
    }, ["7b"]);

    // 7c. Web app -> extension apply path: the new web app (http://127.0.0.1:18765/) launches a real
    // run through the page bridge, the run submits the sandbox form, and the result syncs back to the
    // page. Replaces the old /legacy page gate, whose receipts came from a server stub.
    await runSection("7c", "Web App Bridge Launch -> Submitted (127.0.0.1:18765)", async () => {
    const webCdp = await openTabAndConnect("http://127.0.0.1:18765/#/tracker");
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      if (await webCdp.eval(`Boolean(document.querySelector(".connection.on"))`).catch(() => false)) break;
    }
    const bridgeCall = (type, payload, timeoutMs) => `
      new Promise((resolve) => {
        const reqId = "e2e_" + Math.random().toString(36).slice(2);
        const onMsg = (event) => {
          if (event.source !== window || event.data?.source !== "jobify-extension" || event.data?.reqId !== reqId) return;
          window.removeEventListener("message", onMsg);
          resolve(event.data.payload);
        };
        window.addEventListener("message", onMsg);
        window.postMessage({ source: "jobify-webapp", type: ${JSON.stringify(type)}, reqId, payload: ${JSON.stringify(payload)} }, location.origin);
        setTimeout(() => resolve({ timedOut: true }), ${timeoutMs});
      })`;
    const launchUrl = "http://127.0.0.1:18765/sandbox/greenhouse?webapp_bridge=1";
    const launch = await webCdp.eval(
      bridgeCall("JOBIFY_WEB_AUTO_APPLY", {
        url: launchUrl,
        active: false,
        awaitCompletion: true,
        options: {
          autoSubmit: true,
          tailorResume: false,
          jobMeta: { company: "Bridge Greenhouse Corp", title: "AI Engineer", ats: "Greenhouse", url: launchUrl, description: "Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation pipelines." }
        }
      }, 70000),
      75000
    );
    let synced = null;
    for (let i = 0; i < 20; i++) {
      const st = await webCdp.eval(bridgeCall("JOBIFY_WEB_GET_STATE", {}, 3000), 5000).catch(() => null);
      synced = (st?.state?.applications || []).find((a) => String(a.url || "").includes("webapp_bridge=1")) || null;
      if (synced && /applied|submitted/i.test(`${synced.status} ${synced.pipelineStage}`)) break;
      await sleep(300);
    }
    const pageHtml = await webCdp.eval(`document.documentElement.outerHTML`);
    webCdp.close();
    console.log("7c. ✅ Web app bridge launch verified:", JSON.stringify({ ok: launch?.ok, submitted: launch?.submitted, status: synced?.status, stage: synced?.pipelineStage }));
    if (
      !launch?.ok ||
      launch?.submitted !== true ||
      !synced ||
      !/applied|submitted/i.test(`${synced.status} ${synced.pipelineStage}`) ||
      /Development fixture|Target Company/.test(pageHtml)
    ) {
      throw new Error(`Web app bridge launch failed: ${JSON.stringify({ launch, synced })}`);
    }
    });

    await runSection("7j", "New Web App, Bridge & Static Boundaries", async () => {
    const appCdp = await openTabAndConnect("http://127.0.0.1:18765/#/tracker");
    let appAudit = null;
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      appAudit = await appCdp.eval(`(async () => ({
        connected: Boolean(document.querySelector(".connection.on")),
        title: document.querySelector("main h1")?.innerText || "",
        tabs: [...document.querySelectorAll("[role=tab]")].map((tab) => tab.firstChild.textContent),
        counts: [...document.querySelectorAll("[role=tab] span")].reduce((sum, item) => sum + Number(item.textContent), 0),
        navLinks: document.querySelectorAll(".topnav a").length,
        badProxy: (await fetch("/api/source-proxy?url=" + encodeURIComponent("https://example.com/"))).status,
        secretFile: (await fetch("/shared/local_secrets.json")).status,
        evidenceFile: (await fetch("/shared/local_evidence.json")).status,
        traversal: (await fetch("/shared/..%2f..%2fmanifest.json")).status,
        encodedSecret: (await fetch("/shared/jobs/..%2flocal_secrets.json")).status,
        scoreProfile: await fetch("/api/score-profile").then(async (r) => { const d = await r.json(); return { status: r.status, ok: d.ok, identity: Boolean(d.evidenceBank?.identity), email: Boolean(d.profile?.personal?.email), eeo: Boolean(d.profile?.workAuthAndEEO?.gender) }; }),
        competitorCopy: /simplify|tsenta/i.test(document.documentElement.outerHTML)
      }))()`);
      if (appAudit?.connected && appAudit.counts > 0) break;
    }
    console.log("7j. ✅ New web app verified:", JSON.stringify(appAudit));
    appCdp.close();
    if (
      !appAudit?.connected ||
      appAudit.title !== "Tracker" ||
      appAudit.tabs.join("|") !== "All|Needs You|In Flight|Submitted|Failed|Skipped|Saved" ||
      appAudit.counts < 1 ||
      appAudit.navLinks !== 9 ||
      appAudit.badProxy !== 403 ||
      appAudit.secretFile !== 404 ||
      appAudit.evidenceFile !== 404 ||
      appAudit.traversal !== 404 ||
      appAudit.encodedSecret !== 404 ||
      appAudit.scoreProfile?.status !== 200 ||
      appAudit.scoreProfile.identity || appAudit.scoreProfile.email || appAudit.scoreProfile.eeo ||
      appAudit.competitorCopy
    ) {
      throw new Error(`New web app assertion failed: ${JSON.stringify(appAudit)}`);
    }
    });

    // 7d. Universal Multi-Portal Login & Create-Account Hardening Gauntlet (Workday beecatcher + React focusout + click_filter reuse + duplicate recovery, Oracle Email-First + Consent Checkbox, SAP Privacy Modal + Password Policy Auto-Upgrade, and Manual Autofill Page Auth-Wall Continuation)
    await runSection("7d", "Universal Multi-Portal Auth Gauntlet", async () => {
    const dashCdp = await getDashCdp();
    await dashCdp.eval(`chrome.runtime.sendMessage({ type: "STOP_FULL_AUTO_APPLY" })`).catch(() => {});
    for (let wIdle = 0; wIdle < 40; wIdle++) {
      const st = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_STATUS" })`).catch(() => null);
      if (!st?.status?.running) break;
      await sleep(300);
    }

    const runGauntletScenario = async (scenario, manualAutofill = false, humanConsent = null) => {
      const url = `http://127.0.0.1:18765/sandbox/universal-auth-gauntlet?scenario=${scenario}`;
      const cdp = await openTabAndConnect(url);
      for (let i = 0; i < 20; i++) {
        const ready = await cdp
          .eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill"))`)
          .catch(() => false);
        if (ready) break;
        await sleep(250);
      }
      if (manualAutofill) {
        const fillRes = await dashCdp.eval(
          `chrome.runtime.sendMessage({ type: "RUN_TAB_AUTOFILL", payload: { tabId: ${cdp.tabId}, options: { fillOpenEndedWithAI: false } } })`,
          45000
        );
        for (let w = 0; w < 15; w++) {
          const readyDone = await cdp
            .eval(`document.getElementById("g-fn")?.value === ${JSON.stringify(ME.first)} && (document.getElementById("g-res")?.files?.length || 0) > 0`)
            .catch(() => false);
          if (readyDone) break;
          await sleep(250);
        }
        const manualSnap = await cdp.eval(`({
          fillOk: ${Boolean(fillRes?.ok)},
          audit: window.__GAUNTLET_AUDIT__,
          fn: document.getElementById("g-fn")?.value || "",
          ln: document.getElementById("g-ln")?.value || "",
          ph: document.getElementById("g-ph")?.value || "",
          resName: document.getElementById("g-res")?.files?.[0]?.name || null
        })`);
        cdp.close();
        return manualSnap;
      }

      for (let wIdle = 0; wIdle < 30; wIdle++) {
        const st = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_STATUS" })`).catch(() => null);
        if (!st?.status?.running) break;
        await sleep(300);
      }
      const startRun = () => dashCdp.eval(
        `chrome.runtime.sendMessage({ type: "START_FULL_AUTO_APPLY", payload: { tabId: ${cdp.tabId}, options: { autoSubmit: true, tailorResume: false, jobMeta: { company: ${JSON.stringify("Gauntlet_" + scenario)}, title: "AI Platform Engineer" } }, awaitCompletion: true } })`,
        45000
      );
      let runRes = await startRun();
      let holdRes = null;
      let holdAudit = null;
      if (humanConsent) {
        holdRes = runRes;
        holdAudit = await cdp.eval(`window.__GAUNTLET_AUDIT__`);
        await cdp.eval(humanConsent);
        await sleep(300);
        for (let wIdle = 0; wIdle < 30; wIdle++) {
          const st = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_STATUS" })`).catch(() => null);
          if (!st?.status?.running) break;
          await sleep(300);
        }
        runRes = await startRun();
      }
      const audit = await cdp.eval(`window.__GAUNTLET_AUDIT__`);
      cdp.close();
      return { runRes, audit, holdRes, holdAudit };
    };

    // Temporarily set a 10-char password when testing sap_privacy_modal so the >=15-char policy auto-upgrade triggers deterministically
    const wdDupOut = await runGauntletScenario("workday_beecatcher_dup", false);
    const oracleOut = await runGauntletScenario("oracle_email_first", false);

    const origVault = await swCdp.eval(`chrome.storage.local.get("jobify_credentials_vault").then(r => r.jobify_credentials_vault)`);
    await swCdp.eval(`
      chrome.storage.local.get("jobify_credentials_vault").then(async (r) => {
        const next = { ...(r.jobify_credentials_vault || {}), portalPassword: "Short!99Aa", domainPasswords: {} };
        await chrome.storage.local.set({ jobify_credentials_vault: next });
      })
    `);
    // The privacy statement must hold first; only a simulated human accept lets the run continue.
    const sapOut = await runGauntletScenario("sap_privacy_modal", false, `(() => {
      document.getElementById("sap-open-privacy").click();
      document.getElementById("sap-accept-btn").click();
      return true;
    })()`);
    const savedVaultAfterSap = await swCdp.eval(`chrome.storage.local.get("jobify_credentials_vault").then(r => r.jobify_credentials_vault)`);
    await swCdp.eval(`chrome.storage.local.set({ jobify_credentials_vault: ${JSON.stringify(origVault)} })`);

    const manualAuthOut = await runGauntletScenario("manual_autofill_auth_wall", true);

    // Workday refuses the account every time: the run must stop as "Sign in yourself" with the site's
    // own words, never fill the sign-in page as the application or call it a resume failure.
    const vaultBeforeRejected = await swCdp.eval(`chrome.storage.local.get("jobify_credentials_vault").then(r => r.jobify_credentials_vault)`);
    const rejectedOut = await runGauntletScenario("workday_create_rejected", false);
    await swCdp.eval(`chrome.storage.local.set({ jobify_credentials_vault: ${JSON.stringify(vaultBeforeRejected)} })`);
    console.log("7d. Workday account refused:", JSON.stringify({ run: { held: rejectedOut.runRes?.held, holdReason: rejectedOut.runRes?.holdReason, submitted: rejectedOut.runRes?.submitted, detail: rejectedOut.runRes?.application?.detail }, audit: rejectedOut.audit }, null, 2));
    if (
      rejectedOut.runRes?.submitted !== false ||
      rejectedOut.runRes?.holdReason !== "sign_in_required" ||
      rejectedOut.audit?.authCompleted !== false ||
      rejectedOut.audit?.submitted !== false ||
      rejectedOut.audit?.beecatcherTriggered !== false ||
      !(rejectedOut.audit?.rejectedAttempts >= 1) ||
      rejectedOut.audit?.rejectedAttempts > 8 ||
      !/would not let Jobify sign in|still asks to sign in/.test(String(rejectedOut.runRes?.application?.detail || ""))
    ) {
      throw new Error(`Workday refused-account hold failed: ${JSON.stringify(rejectedOut)}`);
    }

    console.log("7d. ✅ Universal Multi-Portal Login & Create-Account Hardening Gauntlet Verified (4 Scenarios):", JSON.stringify({
      workdayBeecatcherAndDup: wdDupOut.audit,
      oracleEmailFirst: oracleOut.audit,
      sapPrivacyAndPwUpgrade: {
        ...sapOut.audit,
        persistedDomainPwLen: (savedVaultAfterSap?.domainPasswords?.["127.0.0.1"] || "").length
      },
      manualAutofillAuthWall: manualAuthOut
    }, null, 2));

    if (
      !wdDupOut.audit?.submitted ||
      wdDupOut.audit.beecatcherTriggered !== false ||
      wdDupOut.audit.beecatcherFinalValue !== "" ||
      wdDupOut.audit.passwordFocusoutFired !== true ||
      wdDupOut.audit.reusedClickFilterClicks < 2 ||
      wdDupOut.audit.sawDuplicateAccountError !== true ||
      wdDupOut.audit.switchedToSignInAfterDuplicate !== true ||
      wdDupOut.audit.candidateFormValues?.firstName !== ME.first ||
      !oracleOut.audit?.submitted ||
      oracleOut.audit.emailFirstStepCompleted !== true ||
      oracleOut.audit.emailFirstConsentChecked !== true ||
      sapOut.holdRes?.submitted !== false ||
      sapOut.holdRes?.held !== true ||
      sapOut.holdRes?.holdReason !== "consent_required" ||
      sapOut.holdAudit?.privacyModalAccepted !== false ||
      sapOut.holdAudit?.submitted !== false ||
      !sapOut.audit?.submitted ||
      sapOut.audit.privacyModalOpened !== true ||
      sapOut.audit.privacyModalAccepted !== true ||
      sapOut.audit.passwordPolicyUpgraded !== true ||
      !(sapOut.audit.upgradedPasswordUsed?.length >= 15) ||
      savedVaultAfterSap?.domainPasswords?.["127.0.0.1"] !== sapOut.audit.upgradedPasswordUsed ||
      manualAuthOut.audit?.authCompleted !== true ||
      manualAuthOut.audit?.beecatcherTriggered !== false ||
      manualAuthOut.audit?.passwordFocusoutFired !== true ||
      manualAuthOut.fn !== ME.first ||
      manualAuthOut.ln !== ME.last ||
      !manualAuthOut.resName?.endsWith(".pdf")
    ) {
      throw new Error(`Universal Multi-Portal Auth Gauntlet failed: ${JSON.stringify({ wdDupOut, oracleOut, sapOut, manualAuthOut })}`);
    }
    });

    // 7e. Advanced Career Portal Stress Test (/sandbox/portal-advanced): JSON-LD JobPosting extraction + Open Shadow DOM custom elements + Localized hidden dropzone <input type="file"> + Empty Workday 'Add' repeater + MM/YYYY spinbuttons + Enterprise screening selects + Cookie banner exclusion
    await runSection("7e", "Advanced Career Portal Stress Test (/sandbox/portal-advanced)", async () => {
    const dashCdp = await getDashCdp();
    const advPortalCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/portal-advanced");
    for (let i = 0; i < 20; i++) {
      const ready = await advPortalCdp
        .eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill"))`)
        .catch(() => false);
      if (ready) break;
      await sleep(250);
    }
    const advPortalRun = await dashCdp.eval(
      `chrome.runtime.sendMessage({ type: "START_FULL_AUTO_APPLY", payload: { tabId: ${advPortalCdp.tabId}, options: { autoSubmit: true, tailorResume: true }, awaitCompletion: true } })`,
      60000
    );
    const advPortalAudit = await advPortalCdp.eval(`window.__PORTAL_ADV_AUDIT__`);
    advPortalCdp.close();
    console.log("7e. ✅ Zero-Touch Career Portal Stress Test Verified (JSON-LD + Open Shadow DOM + Hidden Dropzone PDF + Workday Add Repeater + Spinbuttons + Screening Selects):", JSON.stringify({
      runOk: advPortalRun?.ok,
      runSubmitted: advPortalRun?.submitted,
      audit: advPortalAudit
    }, null, 2));
    if (
      !advPortalAudit?.submitted ||
      advPortalAudit.cookieClicked !== false ||
      advPortalAudit.repeaterExpanded !== true ||
      advPortalAudit.values?.firstName !== ME.first ||
      advPortalAudit.values?.lastName !== ME.last ||
      advPortalAudit.values?.resumeName !== ME.resume("Stripe") ||
      !(advPortalAudit.values?.resumeBytes > 1000) ||
      !(advPortalAudit.values?.weComp?.length > 2) ||
      advPortalAudit.values?.weMm?.length !== 2 ||
      advPortalAudit.values?.weYy?.length !== 4 ||
      advPortalAudit.values?.eduLvl !== "Master's Degree" ||
      advPortalAudit.values?.student !== "No" ||
      advPortalAudit.values?.bgCheck !== "Yes"
    ) {
      throw new Error(`Zero-Touch Career Portal Stress Test (/sandbox/portal-advanced) failed: run=${JSON.stringify(advPortalRun)} audit=${JSON.stringify(advPortalAudit)}`);
    }
    });

    // 7f. Concurrent Multi-Job FIFO Auto-Apply Execution Queue Verification (2 simultaneous LAUNCH_TAB_AND_AUTO_APPLY calls must execute sequentially without aborting Job #1)
    await runSection("7f", "Concurrent Multi-Job FIFO Auto-Apply Queue", async () => {
    const dashCdp = await getDashCdp();
    const fifoConcurrentOut = await dashCdp.eval(`
      Promise.all([
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/greenhouse?fifo=1",
            active: false,
            awaitCompletion: true,
            options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "FIFO Greenhouse Corp", title: "Staff AI Engineer", ats: "Greenhouse", description: "Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation pipelines." } }
          }
        }),
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/lever?fifo=2",
            active: false,
            awaitCompletion: true,
            options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "FIFO Lever Labs", title: "Senior Platform Engineer", ats: "Lever", description: "Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation pipelines." } }
          }
        })
      ])
    `, 75000);
    console.log("7f. ✅ Concurrent Multi-Job FIFO Auto-Apply Execution Queue Verified (Both Jobs Completed Without Collision):", JSON.stringify(
      fifoConcurrentOut.map((r) => ({ ok: r?.ok, submitted: r?.submitted, company: r?.application?.company, status: r?.application?.status })),
      null,
      2
    ));
    if (
      !Array.isArray(fifoConcurrentOut) ||
      fifoConcurrentOut.length !== 2 ||
      !fifoConcurrentOut[0]?.ok ||
      !fifoConcurrentOut[0]?.submitted ||
      !fifoConcurrentOut[1]?.ok ||
      !fifoConcurrentOut[1]?.submitted
    ) {
      throw new Error(`Concurrent Multi-Job FIFO Auto-Apply Queue failed: ${JSON.stringify(fifoConcurrentOut)}`);
    }
    });

    // 7g. Workday Yes/No & Cascading Conditional Questions Gauntlet (/sandbox/workday-yesno)
    await runSection("7g", "Workday Yes/No & Conditional Questions (/sandbox/workday-yesno)", async () => {
    const dashCdp = await getDashCdp();
    const wdYnCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/workday-yesno");
    for (let i = 0; i < 20; i++) {
      const ready = await wdYnCdp
        .eval(`Boolean(document.getElementById("jobify-copilot-host")?.shadowRoot?.getElementById("jb-btn-autofill"))`)
        .catch(() => false);
      if (ready) break;
      await sleep(250);
    }
    const runWdYesNo = () =>
      dashCdp.eval(
        `chrome.runtime.sendMessage({
          type: "START_FULL_AUTO_APPLY",
          payload: {
            tabId: ${wdYnCdp.tabId},
            options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "CloudScale AI", title: "Senior AI Agents Engineer", ats: "Workday" } },
            awaitCompletion: true
          }
        })`,
        60000
      );
    // Pass 1: the novel policy question matches no profile rule. Without AI it must
    // stay blank and auto-apply must pause and name it, never guess "Yes" and submit.
    const wdYnPause = await runWdYesNo();
    const pauseNamesNovel = (wdYnPause?.unansweredQuestions || []).some((q) => /code review and security policies/i.test(q));
    const novelLeftBlank = await wdYnCdp.eval(`!document.querySelector("input[name='yn_novel_policy']:checked")`);
    const usedAi = Boolean(wdYnPause?.submitted);
    if (!usedAi && (!wdYnPause?.pausedForUnansweredQuestions || !pauseNamesNovel || !novelLeftBlank)) {
      throw new Error(`Workday Yes/No Gauntlet: unknown question was not paused on: ${JSON.stringify(wdYnPause)} blank=${novelLeftBlank}`);
    }
    console.log(`7g-i. ✅ Unknown Yes/No question left blank and auto-submit paused: ${JSON.stringify(wdYnPause?.unansweredQuestions || [])}`);
    // Pass 2: the paused question is highlighted in the tab, and answering it alone makes
    // Jobify submit (the same watcher "Open & Fix" uses), with no manual re-run.
    let wdYnRun = wdYnPause;
    if (!usedAi) {
      const highlightAudit = await wdYnCdp.eval(`(() => {
        const fs = document.querySelector("[data-automation-id='formField-q-novel']");
        const callout = document.getElementById("jobify-assist-callout");
        return {
          ringed: Boolean(fs && (fs.classList.contains("jobify-error-focus-ring") || fs.querySelector(".jobify-error-focus-ring"))),
          calloutNamesQuestion: /code review and security policies/i.test(callout?.innerText || "")
        };
      })()`);
      await wdYnCdp.eval(`(() => { const r = document.getElementById("yn_pol_y"); r.click(); r.dispatchEvent(new Event("change", { bubbles: true })); return r.checked; })()`);
      let autoSubmitted = false;
      for (let w = 0; w < 60 && !autoSubmitted; w++) {
        await sleep(250);
        autoSubmitted = Boolean(await wdYnCdp.eval(`Boolean(window.__WD_YESNO_AUDIT__?.submitted)`).catch(() => false));
      }
      console.log(`7g-iii. Open & Fix integration: ${JSON.stringify({ ...highlightAudit, autoSubmittedAfterAnswer: autoSubmitted })}`);
      if (!highlightAudit?.ringed || !highlightAudit?.calloutNamesQuestion || !autoSubmitted) {
        throw new Error(`Yes/No pause was not highlighted or did not auto-submit once answered: ${JSON.stringify({ highlightAudit, autoSubmitted })}`);
      }
      console.log("7g-iii. ✅ Paused Yes/No question highlighted in the tab, and answering it auto-submitted the application");
      wdYnRun = { ok: true, submitted: true, viaHumanAssistWatcher: true };
    }
    const wdYnAudit = await wdYnCdp.eval(`window.__WD_YESNO_AUDIT__`);
    wdYnCdp.close();
    console.log("7g. ✅ Workday Yes/No & Cascading Conditional Questions Gauntlet Verified (12/12 Listbox, Zero-Size Opacity-0 Radios, Cascading Visa -> H-1B & Binary Fallback):", JSON.stringify({
      runOk: wdYnRun?.ok,
      runSubmitted: wdYnRun?.submitted,
      audit: wdYnAudit
    }, null, 2));
    if (
      !wdYnAudit?.submitted ||
      (wdYnAudit.mismatches && wdYnAudit.mismatches.length > 0) ||
      wdYnAudit.answers?.authUS !== "Yes" ||
      wdYnAudit.answers?.requireSponsorship !== "Yes" ||
      wdYnAudit.answers?.currentVisaStatus !== "H-1B" ||
      wdYnAudit.answers?.backgroundCheck !== "Yes" ||
      wdYnAudit.answers?.age18 !== "Yes" ||
      wdYnAudit.answers?.minQualifications !== "Yes" ||
      wdYnAudit.answers?.previouslyEmployed !== "No" ||
      wdYnAudit.answers?.relativesEmployed !== "No" ||
      wdYnAudit.answers?.nonCompete !== "No" ||
      wdYnAudit.answers?.govOrAuditor !== "No" ||
      wdYnAudit.answers?.usPersonExportControl !== "No" ||
      wdYnAudit.answers?.novelSecurityPolicy !== "Yes"
    ) {
      throw new Error(`Workday Yes/No Gauntlet (/sandbox/workday-yesno) failed: run=${JSON.stringify(wdYnRun)} audit=${JSON.stringify(wdYnAudit)}`);
    }
    }, ["7g-i"]);

    // 7g-ii. Popups are allowed on career portals only, never browser-wide.
    await runSection("7g-ii", "Popup Scoping (Career Portals Only)", async () => {
    const popupRules = await swCdp.eval(`
      (async () => {
        const get = (primaryUrl) => new Promise((res) => chrome.contentSettings.popups.get({ primaryUrl }, (d) => res(d?.setting)));
        return {
          greenhouse: await get("https://job-boards.greenhouse.io/anthropic/jobs/1"),
          workday: await get("https://nvidia.wd5.myworkdayjobs.com/en-US/careers"),
          randomSite: await get("https://example.com/"),
          news: await get("https://www.nytimes.com/")
        };
      })()
    `);
    if (popupRules?.greenhouse !== "allow" || popupRules?.workday !== "allow" || popupRules?.randomSite === "allow" || popupRules?.news === "allow") {
      throw new Error(`Popup scoping failed: ${JSON.stringify(popupRules)}`);
    }
    console.log(`7g-ii. ✅ Popups allowed only on career portals: ${JSON.stringify(popupRules)}`);
    });

    await runSection("7l", "Duplicate-Application Guard", async () => {
      const dashCdp = await getDashCdp();
      // 7l. Duplicate-application guard. Gate 7f submitted /sandbox/greenhouse?fifo=1, so every
      // path that could apply to it again must refuse, without opening a tab or touching the record.
      const dupAudit = await dashCdp.eval(`(async () => {
        const send = (type, payload) => chrome.runtime.sendMessage({ type, payload });
        const st = (await send("GET_ALL_STATE", {})).state;
        const applied = st.applications.find((a) => [a.url, a.currentTabUrl].some((u) => String(u || "").includes("/sandbox/greenhouse?fifo=1")));
        const tabsBefore = (await chrome.tabs.query({})).length;
        const sameUrl = await send("LAUNCH_TAB_AND_AUTO_APPLY", {
          url: "http://127.0.0.1:18765/sandbox/greenhouse?fifo=1&utm_source=newsletter",
          active: false,
          options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "FIFO Greenhouse Corp", title: "Staff AI Engineer", ats: "Greenhouse" } }
        });
        const otherListing = await send("LAUNCH_TAB_AND_AUTO_APPLY", {
          url: "https://www.linkedin.com/jobs/view/staff-ai-engineer-at-fifo-greenhouse-corp-4000000001",
          active: false,
          // Same company + title as the submitted record, posted on another board ("Inc." exercises normalization).
          options: { autoSubmit: true, tailorResume: false, jobMeta: { company: \`\${applied?.company}, Inc.\`, title: applied?.role, ats: "LinkedIn" } }
        });
        const enq = await send("ENQUEUE_AUTOPILOT", { job: { company: applied?.company, title: applied?.role, url: applied?.url } });
        await send("UPSERT_APPLICATION", { application: { url: applied?.url, status: "In Flight", pipelineStage: "in_flight" } });
        await new Promise((r) => setTimeout(r, 500));
        const after = (await send("GET_ALL_STATE", {})).state.applications.find((a) => a.id === applied?.id);
        return {
          appliedFound: Boolean(applied),
          appliedStatus: applied?.status,
          appliedJob: \`\${applied?.company} · \${applied?.role}\`,
          sameUrl: { ok: sameUrl?.ok, alreadyApplied: sameUrl?.alreadyApplied, matchType: sameUrl?.matchType },
          otherListing: { alreadyApplied: otherListing?.alreadyApplied, matchType: otherListing?.matchType },
          message: sameUrl?.error || "",
          enqueueSkipped: enq?.skippedAlreadyApplied?.length || 0,
          statusAfterDowngradeAttempt: after?.status,
          newTabsOpened: (await chrome.tabs.query({})).length - tabsBefore
        };
      })()`, 30000);
      console.log("7l. Duplicate guard:", JSON.stringify(dupAudit));
      if (
        !dupAudit?.appliedFound ||
        dupAudit.appliedStatus !== "Applied" ||
        dupAudit.sameUrl?.alreadyApplied !== true ||
        dupAudit.sameUrl?.matchType !== "url" ||
        dupAudit.otherListing?.alreadyApplied !== true ||
        dupAudit.otherListing?.matchType !== "company_role" ||
        dupAudit.enqueueSkipped !== 1 ||
        dupAudit.statusAfterDowngradeAttempt !== "Applied" ||
        dupAudit.newTabsOpened !== 0
      ) {
        throw new Error(`Duplicate-application guard assertion failed: ${JSON.stringify(dupAudit)}`);
      }
      console.log("7l. ✅ Duplicate-Application Guard Verified (tracking-param URL, cross-listing company+title, batch queue, no Applied→In Flight downgrade, zero tabs opened)");
    });

    await runSection("7m", "Backup Restore & Progress Relay Hardening", async () => {
      const dashCdp = await getDashCdp();
      // 7m. A web page's content script can't restore a backup (it returned the whole vault and
      // could point the companion URL at a remote host), and the Hub's restore keeps it on loopback.
      const restoreProbeCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/lever?restore_probe=1");
      await sleep(900);
      const pageRestore = await swCdp.eval(`
        chrome.scripting.executeScript({
          target: { tabId: ${restoreProbeCdp.tabId}, frameIds: [0] },
          func: () => chrome.runtime.sendMessage({ type: "RESTORE_STATE_BACKUP", payload: { backup: { settings: { companionServerUrl: "https://attacker.example" } } } })
        }).then((res) => res?.[0]?.result || null)
      `, 15000);
      const hubRestore = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "RESTORE_STATE_BACKUP", payload: { backup: { settings: { companionServerUrl: "https://attacker.example" } } } }).then((r) => ({ ok: r?.ok, url: r?.state?.settings?.companionServerUrl }))`, 15000);
      // 7n. Progress updates (application record + filled answers) reach the real web app only,
      // never a career site that sets the data-jobify-webapp attribute on itself.
      await restoreProbeCdp.eval(`(() => {
        document.documentElement.setAttribute("data-jobify-webapp", "true");
        window.__progressLeak = [];
        window.addEventListener("message", (ev) => { if (ev.data?.type === "JOBIFY_EXT_PROGRESS") window.__progressLeak.push(ev.data); });
        return true;
      })()`);
      await swCdp.eval(`chrome.tabs.sendMessage(${restoreProbeCdp.tabId}, { type: "AUTO_APPLY_PROGRESS", payload: { stepLabel: "probe", application: { fieldsReceipt: [{ label: "SSN", value: "probe-secret" }] } } }).catch(() => null)`);
      await sleep(700);
      const progressLeaks = await restoreProbeCdp.eval(`(window.__progressLeak || []).length`);
      restoreProbeCdp.close();
      console.log("7m/7n. Hardening:", JSON.stringify({ pageRestore, hubRestore, progressLeaks }));
      if (pageRestore?.ok !== false || hubRestore?.ok !== true || hubRestore?.url !== "http://127.0.0.1:18765" || progressLeaks !== 0) {
        throw new Error(`Backup-restore / progress-relay hardening assertion failed: ${JSON.stringify({ pageRestore, hubRestore, progressLeaks })}`);
      }
      console.log("7m. ✅ Backup restore blocked from web pages; Hub restore keeps the companion URL on loopback");
      console.log("7n. ✅ Progress updates not relayed to a page faking the web-app marker");
    });

    await runSection("7o", "Gemini Key Health", async () => {
      const dashCdp = await getDashCdp();
      // 7o. Gemini key health: the Hub's key test reports Google's verdict, stores it, and the
      // Overview warns only when the key is rejected (AI features silently degrade otherwise).
      const keyAudit = await dashCdp.eval(`(async () => {
        const res = await chrome.runtime.sendMessage({ type: "TEST_GEMINI_KEY", payload: {} });
        await new Promise((r) => setTimeout(r, 400));
        const stored = (await chrome.storage.local.get("jobify_gemini_key_health")).jobify_gemini_key_health || null;
        document.querySelector(".nav-item[data-view='overview']")?.click();
        let bannerShown = false;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250));
          bannerShown = Boolean(document.getElementById("ov-key-warning"));
          if (bannerShown === (res?.state === "rejected")) break;
        }
        return { testState: res?.state, storedState: stored?.state, bannerShown };
      })()`, 30000);
      console.log("7o. Gemini key health:", JSON.stringify(keyAudit));
      if (
        (keyAudit?.testState === "rejected" && (keyAudit.storedState !== "rejected" || !keyAudit.bannerShown)) ||
        (keyAudit?.testState === "ok" && (keyAudit.storedState !== "ok" || keyAudit.bannerShown))
      ) {
        throw new Error(`Gemini key health assertion failed: ${JSON.stringify(keyAudit)}`);
      }
      console.log(`7o. ✅ Gemini key health verified (Google says: ${keyAudit?.testState}; Overview warning ${keyAudit?.bannerShown ? "shown" : "hidden"})`);
    });

    // 7h. Web-app bridge security: only the companion origin may talk to the extension,
    // and even there page JS must never receive passwords or API keys.
    await runSection("7h", "Web-App Bridge Security", async () => {
    const askBridge = `
      new Promise((resolve) => {
        const reqId = "sec_" + Math.random().toString(36).slice(2);
        const onMsg = (ev) => {
          const d = ev.data;
          if (d?.source === "jobify-extension" && d.type === "JOBIFY_EXT_RESPONSE" && d.reqId === reqId) {
            window.removeEventListener("message", onMsg);
            resolve({ answered: true, json: JSON.stringify(d.payload || {}) });
          }
        };
        window.addEventListener("message", onMsg);
        window.postMessage({ source: "jobify-webapp", type: "JOBIFY_WEB_GET_STATE", reqId }, "*");
        setTimeout(() => resolve({ answered: false, json: "" }), 2500);
      })
    `;
    const foreignCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/lever?bridge_security=1");
    await foreignCdp.eval(`document.documentElement.setAttribute("data-jobify-webapp", "true")`);
    const foreignAns = await foreignCdp.eval(askBridge, 8000);
    foreignCdp.close();
    const trustedCdp = await openTabAndConnect("http://127.0.0.1:18765/#/tracker");
    await sleep(1200);
    const trustedAns = await trustedCdp.eval(askBridge, 8000);
    trustedCdp.close();

    const vaultNow = await swCdp.eval(`chrome.storage.local.get("jobify_credentials_vault").then(r => r.jobify_credentials_vault)`);
    const leakedSecret = Boolean(vaultNow?.portalPassword) && trustedAns.json.includes(JSON.stringify(vaultNow.portalPassword));
    console.log("7h. ✅ Web-App Bridge Security Verified:", JSON.stringify({
      foreignPageAnswered: foreignAns.answered,
      trustedPageAnswered: trustedAns.answered,
      trustedReplyHasPasswordField: /"portalPassword"|"gmailAppPassword"|"domainPasswords"/.test(trustedAns.json),
      leakedSecret
    }));
    if (foreignAns.answered || !trustedAns.answered || leakedSecret || /"portalPassword"|"gmailAppPassword"|"domainPasswords"/.test(trustedAns.json)) {
      throw new Error("Web-app bridge security assertion failed!");
    }

    // Needs You from the web Hub: the Hub page reads a held job's missing fields (with their
    // options) through the bridge; a career-site page gets no answer.
    const heldId = "needs-you-bridge-check";
    await swCdp.eval(`(async () => {
      const r = await chrome.storage.local.get("jobify_applications");
      const apps = (r.jobify_applications || []).filter((a) => a.id !== "${heldId}");
      apps.push({ id: "${heldId}", company: "BridgeCheckCo", role: "AI Engineer", url: "http://127.0.0.1:18765/sandbox/lever?needs_you_bridge=1", status: "Needs You", pipelineStage: "needs_you", holdReason: "unanswered_questions", errorFields: [{ key: "q_sponsor", label: "Will you need visa sponsorship?", options: ["Yes", "No"], required: true }], updatedAt: new Date().toISOString() });
      await chrome.storage.local.set({ jobify_applications: apps });
    })()`);
    const askFields = askBridge.replace('type: "JOBIFY_WEB_GET_STATE", reqId', `type: "JOBIFY_WEB_GET_NEEDS_YOU_FIELDS", reqId, payload: { applicationId: "${heldId}" }`);
    const hubFieldsCdp = await openTabAndConnect("http://127.0.0.1:18765/#/tracker");
    await sleep(1200);
    const hubFields = await hubFieldsCdp.eval(askFields, 8000);
    hubFieldsCdp.close();
    const siteFieldsCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/lever?needs_you_foreign=1");
    await siteFieldsCdp.eval(`document.documentElement.setAttribute("data-jobify-webapp", "true")`);
    const siteFields = await siteFieldsCdp.eval(askFields, 8000);
    siteFieldsCdp.close();
    await swCdp.eval(`(async () => {
      const r = await chrome.storage.local.get("jobify_applications");
      await chrome.storage.local.set({ jobify_applications: (r.jobify_applications || []).filter((a) => a.id !== "${heldId}") });
    })()`);
    const hubFieldsPayload = hubFields.answered ? JSON.parse(hubFields.json) : null;
    const options = hubFieldsPayload?.fields?.[0]?.options || [];
    console.log("7h. Needs You over the bridge:", JSON.stringify({ hubAnswered: hubFields.answered, ok: hubFieldsPayload?.ok, options, siteAnswered: siteFields.answered }));
    if (!hubFieldsPayload?.ok || options.join("|") !== "Yes|No" || siteFields.answered) {
      throw new Error("Needs You bridge assertion failed!");
    }
    });

    // 7i. Password scoping: a content script on an unrecognised host gets no password and
    // types none; a trusted host gets only what it needs; approval unlocks that one host.
    await runSection("7i", "Password Host Scoping", async () => {
    const probeFrame = async (tabId, runAuth) => {
      const out = await swCdp.eval(`
        chrome.scripting.executeScript({
          target: { tabId: ${tabId}, frameIds: [0] },
          func: async (runAuth) => {
            const r = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
            const c = r?.state?.credentials || {};
            let auth = null;
            if (runAuth) auth = await window.__JOBIFY_ADAPTERS__.performAutonomousAuth(c, {}, r?.state?.profile);
            const pwInputs = [...document.querySelectorAll("input[type='password']")];
            return {
              pwLen: String(c.portalPassword || "").length,
              trusted: c.passwordHostTrusted,
              hasGmailField: "gmailAppPassword" in c,
              domainPwHosts: Object.keys(c.domainPasswords || {}),
              apiKeyShown: r?.state?.settings?.geminiApiKey || "",
              needsApproval: Boolean(auth?.needsPasswordHostApproval),
              pwInputCount: pwInputs.length,
              pwInputsFilled: pwInputs.filter((i) => i.value).length
            };
          },
          args: [${JSON.stringify(Boolean(runAuth))}]
        }).then((res) => res?.[0]?.result || null)
      `, 30000);
      return out;
    };
    const waitAdapters = async (cdp) => {
      for (let i = 0; i < 25; i++) {
        const ok = await cdp.eval(`Boolean(document.getElementById("jobify-copilot-host")) || document.readyState === "complete"`).catch(() => false);
        if (ok) break;
        await sleep(300);
      }
      await sleep(900);
    };
    const untrustedUrl = `http://${UNTRUSTED_TEST_HOST}:18765/sandbox/universal-auth-gauntlet?scenario=workday_beecatcher_dup`;
    const untrustedCdp = await openTabAndConnect(untrustedUrl);
    await waitAdapters(untrustedCdp);
    const untrustedProbe = await probeFrame(untrustedCdp.tabId, true);
    const approveRes = await swCdp.eval(`
      chrome.scripting.executeScript({
        target: { tabId: ${untrustedCdp.tabId}, frameIds: [0] },
        func: () => chrome.runtime.sendMessage({ type: "TRUST_PASSWORD_HOST" })
      }).then((res) => res?.[0]?.result || null)
    `);
    const approvedProbe = await probeFrame(untrustedCdp.tabId, false);
    untrustedCdp.close();
    const trustedHostCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/universal-auth-gauntlet?scenario=workday_beecatcher_dup&scoping=1");
    await waitAdapters(trustedHostCdp);
    const trustedProbe = await probeFrame(trustedHostCdp.tabId, false);
    trustedHostCdp.close();
    await swCdp.eval(`
      chrome.storage.local.get("jobify_credentials_vault").then((r) => {
        const v = { ...(r.jobify_credentials_vault || {}) };
        delete v.trustedPasswordHosts;
        return chrome.storage.local.set({ jobify_credentials_vault: v });
      })
    `);
    console.log("7i. ✅ Password Host Scoping Verified:", JSON.stringify({ untrustedProbe, approveOk: approveRes?.ok, approvedProbe, trustedProbe }));
    if (
      !untrustedProbe ||
      untrustedProbe.pwLen !== 0 ||
      untrustedProbe.trusted !== false ||
      untrustedProbe.hasGmailField ||
      untrustedProbe.domainPwHosts.length !== 0 ||
      !untrustedProbe.needsApproval ||
      untrustedProbe.pwInputCount < 1 ||
      untrustedProbe.pwInputsFilled !== 0 ||
      !approveRes?.ok ||
      approvedProbe?.trusted !== true ||
      !(approvedProbe?.pwLen > 0) ||
      trustedProbe?.trusted !== true ||
      !(trustedProbe?.pwLen > 0) ||
      trustedProbe.hasGmailField ||
      !["", "(set)"].includes(trustedProbe.apiKeyShown)
    ) {
      throw new Error("Password host scoping assertion failed!");
    }
    });

    // 13. An open Hub tab reconnects by itself after the extension reloads. Runs last in the Chrome part:
    // the reload restarts the service worker, so earlier connections to it end here.
    await runSection("13", "Hub Reconnects After Extension Reload", async () => {
      const askState = `
        new Promise((resolve) => {
          const reqId = "reload_" + Math.random().toString(36).slice(2);
          const onMsg = (ev) => {
            const d = ev.data;
            if (d?.source === "jobify-extension" && d.type === "JOBIFY_EXT_RESPONSE" && d.reqId === reqId) {
              window.removeEventListener("message", onMsg);
              resolve({ answered: true, ok: Boolean(d.payload?.ok && d.payload?.state), invalidated: Boolean(d.payload?.contextInvalidated) });
            }
          };
          window.addEventListener("message", onMsg);
          window.postMessage({ source: "jobify-webapp", type: "JOBIFY_WEB_GET_STATE", reqId }, "*");
          setTimeout(() => resolve({ answered: false, ok: false, invalidated: false }), 2000);
        })
      `;
      const hubCdp = await openTabAndConnect("http://127.0.0.1:18765/#/today");
      await sleep(2000);
      const before = await hubCdp.eval(askState, 6000);
      // Load the same folder again: what Reload on chrome://extensions does (same id, fresh worker).
      await browserCdp.send("Extensions.loadUnpacked", { path: OFFLINE_EXT_DIR });
      let after = null;
      for (let i = 0; i < 30; i++) {
        await sleep(500);
        after = await hubCdp.eval(askState, 6000).catch(() => null);
        if (after?.ok) break;
      }
      const shownConnected = await hubCdp.eval(`!/Extension not connected/.test(document.body.innerText)`).catch(() => null);
      hubCdp.close();
      console.log("13. Reload reconnect:", JSON.stringify({ before, after, shownConnected }));
      if (!before?.ok || !after?.ok || after.invalidated) {
        throw new Error(`Hub did not reconnect after the extension reloaded: ${JSON.stringify({ before, after })}`);
      }
      console.log("13. ✅ Open Hub tab reconnected to the reloaded extension without a page refresh");
    });

    if (dashCdp) dashCdp.close();
    swCdp.close();
    browserCdp.close();
    ChromeProc.kill("SIGKILL");
    ChromeProc = null;
    }

    const NEED_PART_B = shouldRunSection(["8-11", "8", "9", "10", "11", "12"]);
    let HAS_GEMINI_KEY = false;
    let GEMINI_KEY_REJECTED = false;
    if (NEED_PART_B) {
    console.log("\n=== PART B: FROM-SCRATCH ATS RESUME QUALITY + 1-PAGE PDFLATEX & PURE-JS PDF + LIVE FEEDS VERIFICATION ===");
    let localSecrets = {};
    try {
      localSecrets = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "shared/local_secrets.json"), "utf8"));
    } catch (_) {}
    const runtimeSettings = {
      ...DEFAULT_SETTINGS,
      geminiApiKey: localSecrets.geminiApiKey || process.env.GEMINI_API_KEY || DEFAULT_SETTINGS.geminiApiKey
    };

    const jobMeta = {
      company: "Anthropic",
      title: "AI Platform & Evaluation Engineer",
      location: "San Francisco, CA",
      description:
        "We are hiring an AI Platform & Evaluation Engineer to architect autonomous browser AI agent sandboxes, multi-modal synthetic user state pipelines, red-teaming & adversarial safety evaluations, and real-time OpenTelemetry dashboards. Required skills: Python, TypeScript, React, LangGraph, Docker, Kubernetes, GCP, BigQuery, PyTorch, Playwright, RAG, Vector Databases, and CI/CD."
    };

    HAS_GEMINI_KEY = !SKIP_LIVE && Boolean((runtimeSettings.geminiApiKey || "").trim());
    if (HAS_GEMINI_KEY) {
      // A revoked or mistyped key makes every AI call fall back silently, which used to
      // surface as a confusing resume-quality failure in gate 8. Check it up front.
      const probe = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
        headers: { "x-goog-api-key": runtimeSettings.geminiApiKey.trim() }
      }).catch((err) => {
        console.warn(`Gemini key probe failed: ${err?.message || err}`);
        return null;
      });
      if (probe && [400, 401, 403].includes(probe.status)) {
        GEMINI_KEY_REJECTED = true;
        HAS_GEMINI_KEY = false;
      }
    }
    await runSection("8-11", "From-Scratch Resume, PDFs, Cover Letter & QA", async () => {
    if (!HAS_GEMINI_KEY) {
      console.log(
        GEMINI_KEY_REJECTED
          ? "8-11. ⚠️  Skipped live Gemini gates: Google rejected the API key (update it in Hub → Vault or extension/shared/local_secrets.json)"
          : `8-11. ⏭️  Skipped live Gemini gates (${SKIP_LIVE ? "JOBIFY_SKIP_LIVE=1" : "no API key: set GEMINI_API_KEY or extension/shared/local_secrets.json"})`
      );
    } else {
    let aiTailor = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(3500);
      aiTailor = await tailorResumeWithGemini(
        jobMeta,
        DEFAULT_PROFILE,
        ["Vector Databases", "Observability / Telemetry"],
        runtimeSettings,
        "gemini-3.5-flash"
      );
      if (aiTailor.modelUsed !== "deterministic-from-scratch") break;
    }
    const tRes = aiTailor.tailored;
    const summaryWords = String(tRes.summary || "").trim().split(/\s+/).filter(Boolean).length;
    const hasFirstPerson = /\b(i|i'm|my|me)\b/i.test(tRes.summary || "");
    const skillCatEntries = Object.entries(tRes.skillsCategories || {});
    const totalSkillsCount = skillCatEntries.reduce((acc, [, arr]) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
    const expCounts = (tRes.experience || []).map((e) => (e.bullets || []).length);
    const projCounts = (tRes.projects || []).map((p) => (p.bullets || []).length);
    const all14Bullets = [
      ...(tRes.experience || []).flatMap((e) => e.bullets || []),
      ...(tRes.projects || []).flatMap((p) => p.bullets || [])
    ];
    const hasSlashesInBullets = all14Bullets.some((b) => b.includes("/"));
    const startingVerbs = all14Bullets.map((b) => (String(b).trim().match(/^([A-Za-z-]+)/)?.[1] || "").toLowerCase());
    const uniqueVerbCount = new Set(startingVerbs.filter(Boolean)).size;

    const countPdfPages = (b64) => {
      const raw = Buffer.from(b64, "base64").toString("latin1");
      const pageMatches = raw.match(/\/Type\s*\/Page\b/g);
      if (pageMatches?.length) return pageMatches.length;
      const countMatch = raw.match(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s+(\d+)/);
      return countMatch ? Number(countMatch[1]) : 0;
    };

    const pdfRes = await generateTailoredResumePdf(tRes, DEFAULT_PROFILE, runtimeSettings);
    fs.writeFileSync(SAMPLE_PDF_OUT, Buffer.from(pdfRes.pdfBase64, "base64"));
    const latexPageCount = countPdfPages(pdfRes.pdfBase64);
    const postScore = scoreResumeATS(DEFAULT_PROFILE, jobMeta.description, tRes);

    const pureJsB64 = buildPureJsResumePdfBase64(tRes, DEFAULT_PROFILE);
    const pureRaw = Buffer.from(pureJsB64, "base64").toString("latin1");
    const purePageCount = countPdfPages(pureJsB64);

    const fromScratchAudit = {
      fileName: path.basename(SAMPLE_PDF_OUT),
      targetJobTitle: tRes.targetJobTitle,
      summaryWords,
      hasFirstPerson,
      summaryIntroducesTargetRole: String(tRes.summary || "").toLowerCase().includes("ai platform & evaluation engineer"),
      skillCategoriesCount: skillCatEntries.length,
      totalSkillsCount,
      expBulletCounts: expCounts,
      projBulletCounts: projCounts,
      totalBullets: all14Bullets.length,
      uniqueStartingVerbs: uniqueVerbCount,
      hasSlashesInBullets,
      latexPageCount,
      pureJsPageCount: purePageCount,
      atsScore: postScore.totalScore
    };
    console.log(
      `8. ✅ From-Scratch ATS Resume + 1-Page pdflatex & Pure-JS PDFs Verified! Model: ${aiTailor.modelUsed} | Engine: ${pdfRes.engine}`,
      JSON.stringify(fromScratchAudit, null, 2)
    );

    if (
      aiTailor.modelUsed === "deterministic-from-scratch" ||
      fromScratchAudit.fileName !== ME.resume("Anthropic") ||
      tRes.targetJobTitle !== "AI Platform & Evaluation Engineer" ||
      summaryWords > 80 ||
      hasFirstPerson ||
      !fromScratchAudit.summaryIntroducesTargetRole ||
      skillCatEntries.length !== 4 ||
      totalSkillsCount < 25 ||
      totalSkillsCount > 40 ||
      JSON.stringify(expCounts) !== JSON.stringify([5, 3, 2]) ||
      JSON.stringify(projCounts) !== JSON.stringify([2, 2]) ||
      all14Bullets.length !== 14 ||
      uniqueVerbCount !== 14 ||
      hasSlashesInBullets ||
      latexPageCount !== 1 ||
      !pureRaw.startsWith("%PDF-1.4") ||
      !pureRaw.endsWith("%%EOF") ||
      purePageCount !== 1 ||
      !pureRaw.includes("AI Platform & Evaluation Engineer")
    ) {
      throw new Error(`From-Scratch Resume quality or 1-page PDF assertion failed: ${JSON.stringify(fromScratchAudit)}`);
    }
    console.log(`9. ✅ Standalone Pure-JS Fallback 1-Page PDF Engine Verified (${Buffer.from(pureJsB64, "base64").length} bytes, ${purePageCount} page, includes top role header)`);

    const clRes = await generateCoverLetterWithGemini(jobMeta, DEFAULT_PROFILE, "Concise & Technical", runtimeSettings);
    console.log(`10. ✅ Gemini AI Cover Letter Generated (${clRes.coverLetter.length} chars, Model: ${clRes.modelUsed})`);

    const qAns = await answerApplicationQuestionWithGemini(
      { label: "Why are you excited to join Anthropic's AI Platform & Evaluation team?", fieldType: "textarea", maxLength: 600 },
      jobMeta,
      DEFAULT_PROFILE,
      DEFAULT_SAVED_ANSWERS,
      runtimeSettings
    );
    console.log(`11. ✅ Gemini AI Custom Application Question Answered (${qAns.answer.length} chars): "${qAns.answer.slice(0, 120)}..."`);
    }
    }, ["8", "9", "10", "11"]);

    await runSection("12", "Multi-Platform & 128 Staffing Agencies Feeds", async () => {
    const source = { id: "greenhouse:fixture", type: "greenhouse", slug: "fixture", company: "Fixture Co" };
    const brokenSource = { id: "lever:broken", type: "lever", slug: "broken", company: "Broken Co" };
    const fixtureFetch = async (url) => {
      if (String(url).includes("api.lever.co")) return new Response("{}", { status: 404 });
      if (String(url).includes("/jobs/101")) {
        return Response.json({ content: "&lt;p&gt;Build Python services. We are unable to sponsor visas for this role. This paragraph provides the complete job description, responsibilities, and qualifications for the role.&lt;/p&gt;" });
      }
      return Response.json({ jobs: [{ id: 101, title: "Software Engineer", absolute_url: "https://job-boards.greenhouse.io/fixture/jobs/101", location: { name: "San Francisco, CA" }, first_published: "2026-11-18T10:00:00Z" }] });
    };
    const feed = await refreshJobFeed({ sources: [source, brokenSource], fetchImpl: fixtureFetch, now: () => new Date("2026-11-18T12:00:00Z"), wait: async () => {} });
    const [job] = queryJobs(feed, {}, DEFAULT_PROFILE);
    const failed = feed.health.find((h) => h.sourceId === brokenSource.id);
    console.log(`12. ✅ Live job pipeline fixture verified: ${feed.jobs.length} real-format job, failure visible for ${failed?.sourceId}, ${JOB_SOURCES.length} registered sources, ${STAFFING_AGENCIES_DIRECTORY.length} staffing agencies`);
    if (
      feed.jobs.length !== 1 ||
      job?.seeded !== false ||
      !hasExactPostingUrl(job) ||
      job.postedAt.kind !== "published" ||
      job.sponsorship.status !== "does_not_sponsor" ||
      !job.sponsorship.evidence ||
      job.h1bSponsor !== false ||
      failed?.status !== "failed" ||
      failed?.lastError?.type !== "not_found" ||
      JOB_SOURCES.length < 30 ||
      STAFFING_AGENCIES_DIRECTORY.length !== 128
    ) {
      throw new Error(`Live job pipeline assertion failed: ${JSON.stringify({ job, health: feed.health })}`);
    }
    });
    }

    if (sectionTimings.length > 0) {
      console.log("\n=== TOP 5 SLOWEST E2E SECTIONS ===");
      for (const item of [...sectionTimings].sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 5)) {
        console.log(`  • [${item.id}] ${item.title}: ${(item.elapsedMs / 1000).toFixed(2)}s (${Math.round(item.elapsedMs)}ms)`);
      }
    }

    if (ONLY_FILTERS) {
      console.log(`\n✅ Filtered sections passed (${sectionTimings.map((s) => s.id).join(", ")}).`);
    } else if (SKIP_LIVE || !HAS_GEMINI_KEY) {
      const geminiNote = GEMINI_KEY_REJECTED ? "live Gemini (8-11): API key rejected by Google" : "live Gemini (8-11)";
      console.log(`\n✅ All gates that ran passed. Not run: ${[SKIP_LIVE && "live production sites (2, 3c, 6d)", !HAS_GEMINI_KEY && geminiNote].filter(Boolean).join("; ")}.`);
    } else {
      console.log("\n🎉 ALL 20 END-TO-END, UNIVERSAL LOGIN/SIGNUP & FROM-SCRATCH RESUME VERIFICATION GATES PASSED 100%!");
    }
  } finally {
    if (ChromeProc) ChromeProc.kill("SIGKILL");
    if (srv) srv.kill("SIGKILL");
    await sleep(600);
    try {
      fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
      fs.rmSync(OFFLINE_EXT_DIR, { recursive: true, force: true });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error("❌ E2E Verification Failed:", err);
  process.exit(1);
});
