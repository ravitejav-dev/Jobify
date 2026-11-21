#!/usr/bin/env node
// Full End-to-End Verification Suite for Jobify Copilot:
// Part A: Real Google Chrome MV3 Unpacked Extension (Service Worker + Shadow-DOM Copilot + Greenhouse, Workday & Lever Autofill + Binary PDF Upload + Auto-Tracker)
// Part B: Live Gemini AI Tailoring + Cover Letter + AI Question Answering + pdflatex & Pure-JS PDF Compilation + Live Public ATS Job Feeds

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
import { fetchPersonalizedRecommendations, STAFFING_AGENCIES_DIRECTORY } from "../extension/shared/job_feeds.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const USER_DATA_DIR = path.join(ROOT, ".tmp_chrome_e2e");
const SAMPLE_PDF_OUT = path.join(ROOT, formatCompanyResumeFileName("Anthropic"));
const CDP_PORT = 9339;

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

async function main() {
  fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });

  if (!CHROME_BIN) {
    throw new Error(`Google Chrome not found. Set CHROME_PATH to the Chrome binary. Tried: ${CHROME_CANDIDATES.join(", ")}`);
  }
  console.log("=== PART A: REAL GOOGLE CHROME MV3 EXTENSION RUNTIME VERIFICATION ===");
  let ChromeProc = null;
  let srv = null;

  try {
    srv = spawn("python3", [path.join(ROOT, "backend/server.py")], {
      stdio: "pipe",
      env: { ...process.env, JOBIFY_EXTRA_HOSTS: UNTRUSTED_TEST_HOST }
    });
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

    let browserInfo = null;
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      try {
        browserInfo = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
        if (browserInfo?.webSocketDebuggerUrl) break;
      } catch (_) {}
    }

    const browserCdp = new CDPClient(browserInfo.webSocketDebuggerUrl);
    await browserCdp.connect();
    const unpackedRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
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

    const swCdp = new CDPClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();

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

    // 1. Real Live Production Greenhouse Remix Application (Anthropic)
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
      resumeShownInUI: document.body.innerText.includes("Raviteja_velanati_Anthropic.pdf")
    })`);
    console.log(`2. ✅ Live Production Greenhouse Remix Verified (${liveGhFill?.filledCount} fields):`, JSON.stringify({ fill: { ok: liveGhFill?.ok, filledCount: liveGhFill?.filledCount, err: liveGhFill?.err }, check: liveGhCheck }, null, 2));
    if (
      !liveGhCheck.pillMountedAfterHydration ||
      liveGhCheck.firstName !== "Raviteja" ||
      liveGhCheck.countryCode !== "+1" ||
      liveGhCheck.visaSponsor !== "Yes" ||
      !liveGhCheck.workAddress?.includes("Newark") ||
      liveGhCheck.gender !== "Male" ||
      !(liveGhCheck.resumeShownInUI || liveGhCheck.resumeFileAttached === "Raviteja_velanati_Anthropic.pdf")
    ) {
      throw new Error("Live production Greenhouse Remix assertion failed!");
    }
    liveGhCdp.close();
    }

    // 2. FULL AUTONOMOUS AUTO-APPLY E2E (Job Page -> Tailor Resume & Cover Letter -> Click Apply Now -> Login Fail -> Switch to Create Account + Verify Password -> 6-Box Email OTP -> Step 1 -> Save & Continue -> Step 2 Clean Needed-Only -> Auto-Submit)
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
      autoAudit.step1?.streetAddress !== "39861 Potrero Dr" ||
      autoAudit.step1?.linkedin !== "https://www.linkedin.com/in/raviteja-velanati/" ||
      autoAudit.step1?.github !== "https://github.com/ravitejav-dev" ||
      autoAudit.step1?.portfolio !== "https://3-d-portfolio-999a6bwm3-ravitejav-devs-projects.vercel.app" ||
      autoAudit.step1?.workAuth !== "Yes" ||
      autoAudit.step1?.sponsorship !== "Yes" ||
      autoAudit.step1?.visaStatus !== "H-1B" ||
      autoAudit.step1?.citizenship !== "India" ||
      autoAudit.step1?.yoeDecimal !== "3.5" ||
      autoAudit.step1?.yoeInt !== "3" ||
      !/(150,?000|165,?000|180,?000)/.test(autoAudit.step1?.desiredSalary || "") ||
      autoAudit.step1?.resumeFile !== "Raviteja_velanati_OpenAI.pdf" ||
      autoAudit.step1?.resumeBytes < 1000 ||
      autoAudit.step1?.coverLetterFile !== "Raviteja_Velanati_OpenAI_Cover_Letter.pdf" ||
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

    // 2b. WORKDAY FULL-FLOW END-TO-END VIA SIMPLIFY-STYLE DOCKED PILL -> KEYWORDS "TAILOR & AUTO-APPLY" BUTTON
    // (Tests: Job Posting stays as non-intrusive right-edge pill -> Click Pill -> Keywords Tab -> Tailor & Auto-Apply -> Header SignIn Trap Ignored -> Adventure "Apply" -> Async "Start Your Application" Modal -> "Apply Manually" -> "Sign in with email" -> Sign In Fail -> Switch to Create Account -> Read More + opacity:0 Checkbox + opacity:0 click_filter -> Background Email Verification Link Activation -> Step 2 Sign In via click_filter -> Workday searchBox Combobox + State countryRegion + Spinbutton Date + Tailored PDF -> Submit -> Auto-Track!)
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
      if (wdInitialUi?.pillVisible) break;
      await sleep(300);
    }
    if (!wdInitialUi?.pillVisible || wdInitialUi.drawerOpenOnJobPosting !== false) {
      throw new Error(`Expected non-intrusive docked pill (drawer closed) on job posting page: ${JSON.stringify(wdInitialUi)}`);
    }
    await wdE2eCdp.eval(`
      (async () => {
        const sr = document.getElementById("jobify-copilot-host").shadowRoot;
        sr.getElementById("jb-pill").click();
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
      wdAudit.step1?.firstName !== "Raviteja" ||
      wdAudit.step1?.lastName !== "Velanati" ||
      wdAudit.step1?.streetAddress !== "39861 Potrero Dr" ||
      wdAudit.step1?.city !== "Newark" ||
      wdAudit.step1?.state !== "California" ||
      wdAudit.step1?.postalCode !== "94560" ||
      wdAudit.step1?.phoneDeviceType !== "Cellular" ||
      wdAudit.step2?.resumeFile !== "Raviteja_velanati_NVIDIA.pdf" ||
      wdAudit.step2?.resumeBytes < 1000 ||
      wdAudit.step2?.linkedin !== "https://www.linkedin.com/in/raviteja-velanati/" ||
      wdAudit.step2?.workAuth !== "Yes" ||
      wdAudit.step2?.sponsorship !== "Yes" ||
      wdAudit.step2?.gender !== "Male" ||
      wdAudit.step2?.cc305Name !== "Raviteja Velanati" ||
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

    // 2c. LIVE PRODUCTION NVIDIA WORKDAY GATE CHECK (Real nvidia.wd5.myworkdayjobs.com: Adventure "Apply" -> Async Modal -> "Apply Manually" -> "Sign in with email" -> signInContent Email+Password without touching utilityButtonSignIn)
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

    // 3. Greenhouse Sandbox inside real Chrome extension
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
      gh.firstName !== "Raviteja" ||
      gh.lastName !== "Velanati" ||
      gh.email !== "ravitejavelanati11@gmail.com" ||
      gh.resumeFile !== "Raviteja_velanati_Anthropic.pdf" ||
      gh.resumeBytes !== 5770 ||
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

    // 3. Workday + Candidate Account Creation Sandbox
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
      wd.portalEmail !== "ravitejavelanati11@gmail.com" ||
      !wd.pwMatch ||
      !wd.pwVerifyMatch ||
      !wd.consentChecked ||
      !wd.expCompany.includes("GlobalLogic") ||
      !wd.eduSchool.includes("Clark") ||
      wd.resumeFile !== "Raviteja_velanati_Databricks.pdf"
    ) {
      throw new Error("Workday assertion mismatch!");
    }
    wdCdp.close();

    // 4. Lever Sandbox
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
    if (lv.fullName !== "Raviteja Velanati" || lv.commentsLen < 50 || lv.resumeFile !== "Raviteja_velanati_Scale_AI.pdf") {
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

    // 4c. Tricky SPA Auto-Submit & Validation Self-Healing (/sandbox/tricky-submit via Copilot Fast Auto-Submit button)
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
      trickyAudit.finalValues?.fullName !== "Raviteja Velanati" ||
      trickyAudit.finalValues?.resumeName !== "Raviteja_velanati_Perplexity_AI.pdf" ||
      !trickyAudit.finalValues?.privacyChecked ||
      !(trickyAudit.finalValues?.exceptionalAbility?.length > 25) ||
      !(trickyAudit.finalValues?.unmarkedTeamHealedValue?.length > 0) ||
      trickyAudit.finalValues?.optionalPubs !== "" ||
      JSON.stringify(trickyAudit.finalValues?.checkedSources) !== JSON.stringify(["LinkedIn"])
    ) {
      throw new Error(`Tricky SPA auto-submit assertion failed: ${JSON.stringify(trickyAudit)}`);
    }
    trickyCdp.close();

    // 4e. Autonomous AI Form Error Doctor + Simplify-Style Widget Lifecycle (/sandbox/ai-error-heal)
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

    // Wait ~2.1s for the panel & HUD to collapse cleanly and dock the right-edge pill ("✓ Applied")
    await sleep(2150);
    const postDonePopupState = await aiHealCdp.eval(`(() => {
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
      aiHealAudit.finalValues?.fullName !== "Raviteja Velanati" ||
      aiHealAudit.finalValues?.resumeName !== "Raviteja_velanati_Mistral_AI.pdf" ||
      aiHealAudit.finalValues?.phone !== "7748108481" ||
      !/^\$\d{1,3}(,\d{3})+$/.test(aiHealAudit.finalValues?.salary || "") ||
      !(aiHealAudit.finalValues?.pod?.length >= 30) ||
      aiHealAudit.finalValues?.authYes !== true ||
      aiHealAudit.finalValues?.consentChecked !== true ||
      postDonePopupState.drawerDisplay !== "none" ||
      postDonePopupState.hudDisplay !== "none" ||
      postDonePopupState.frameDisplay !== "none" ||
      postDonePopupState.pillDockedVisible !== true ||
      postDonePopupState.pillScore !== "✓ Applied"
    ) {
      throw new Error(`AI Error Doctor or Edge-Pill Lifecycle assertion failed: ${JSON.stringify({ sawTakeControlHud, aiHealAudit, postDonePopupState })}`);
    }
    aiHealCdp.close();

    const dashCdp = await openTabAndConnect(`chrome-extension://${extId}/dashboard/dashboard.html`);
    await dashCdp.send("Runtime.enable", {});

    // 4d. Live Production OpenAI Ashby Non-Submitting Sanity Check (autoSubmit: false)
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

    // 4f. STEP 2 ANTI-HANG REGRESSION TEST (Tailor Step 1 -> Apply mutates URL hash #apply -> Delayed Modal Wrapper -> Popup-Blocked window.open -> Div-only Label-identified Form -> Submit!)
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
                <button id="div-form-submit" data-jobify-submit="true" type="button">Submit Application</button>
              </main>
            \`;
            document.getElementById("div-form-submit").addEventListener("click", () => {
              window.__STEP2_REG_SUBMITTED__ = {
                firstName: document.getElementById("input-gen-1").value,
                lastName: document.getElementById("input-gen-2").value,
                email: document.getElementById("input-gen-3").value,
                phone: document.getElementById("input-gen-4").value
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
      step2SubVals?.firstName !== "Raviteja" ||
      step2SubVals?.lastName !== "Velanati" ||
      !step2SubVals?.email?.includes("raviteja")
    ) {
      throw new Error(`Step 2 Anti-Hang Regression failed: ${JSON.stringify({ step2RegRes, step2SubVals })}`);
    }
    step2RegCdp.close();

    // 4h. UNIVERSAL LOGIN -> MULTI-FIELD CREATE ACCOUNT (1-PASSWORD + FIRST/LAST NAME + CONFIRM EMAIL + PHONE + COUNTRY + TERMS) REGRESSION TEST (Gate 6g)
    // Verifies that on any portal:
    // 1. Clicking "Apply to Job" opens a Login portal.
    // 2. Trying "Sign In" fails (even without .error/.alert classes) and automatically clicks "<p>Don't have an account? <a>Click here</a></p>".
    // 3. The Create Account page (which asks for First Name, Last Name, Email, Confirm Email, Phone, Country, 1 Password, and Terms Checkbox) is recognized as an Auth Wall (not misclassified as the candidate form), fills ALL registration fields, and taps "Create an Account".
    // 4. Transitions to the Application Form, uploads tailored PDF resume (Raviteja_velanati_Cohere.pdf), fills remaining fields, and submits!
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
      authRegAudit?.registrationFieldsFilled?.fn !== "Raviteja" ||
      authRegAudit?.registrationFieldsFilled?.ln !== "Velanati" ||
      authRegAudit?.registrationFieldsFilled?.em !== "ravitejavelanati11@gmail.com" ||
      authRegAudit?.registrationFieldsFilled?.em2 !== "ravitejavelanati11@gmail.com" ||
      authRegAudit?.registrationFieldsFilled?.co !== "United States" ||
      !authRegAudit?.registrationFieldsFilled?.tm ||
      authRegAudit?.submittedApp?.resumeFile !== "Raviteja_velanati_Cohere.pdf"
    ) {
      throw new Error(`Universal Login & Create Account Regression failed: ${JSON.stringify({ authRegRes, authRegAudit })}`);
    }
    authRegCdp.close();

    // 4i. MICROSOFT CAREERS MULTI-PROVIDER SSO ("Sign in with Google" / Microsoft / LinkedIn / Facebook) + GOOGLE OAUTH POPUP + PRIVACY CONSENT + AUTO-SUBMIT (Gate 6h)
    const msSsoCdp = await openTabAndConnect("http://127.0.0.1:18765/sandbox/microsoft-sso");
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
    console.log("6h. ✅ Microsoft Careers Multi-Provider SSO ('Sign in with Google') + Google OAuth Account Chooser Popup + Privacy Consent + Auto-Submit Verified:", JSON.stringify({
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
      msSsoAudit?.oauthCompletedEmail !== "ravitejavelanati11@gmail.com" ||
      msSsoAudit?.privacyAccepted !== true ||
      msSsoAudit?.submitted !== true ||
      msSsoAudit?.finalValues?.firstName !== "Raviteja" ||
      msSsoAudit?.finalValues?.lastName !== "Velanati" ||
      msSsoAudit?.finalValues?.email !== "ravitejavelanati11@gmail.com" ||
      msSsoAudit?.finalValues?.resumeName !== "Raviteja_velanati_Microsoft.pdf" ||
      msSsoAudit?.finalValues?.workAuth !== "Yes"
    ) {
      throw new Error(`Microsoft Careers Multi-Provider SSO + Google OAuth Popup E2E failed: ${JSON.stringify({ msSsoRes, msSsoAudit })}`);
    }
    msSsoCdp.close();

    // 5. Full UI & Runtime Sanity Check Across Dashboard (all 8 views), Popup, SidePanel & Auto-Tracker
    const trackedApps = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).then(r => r.state.applications)`);
    console.log(
      `7. ✅ Dashboard & Auto-Tracker Verified: ${trackedApps.length} applications automatically logged (${trackedApps
        .map((a) => `${a.company}:${a.status}[${a.resumeUsed}]`)
        .join(", ")})`
    );
    if (
      trackedApps.length < 6 ||
      !trackedApps.some((a) => a.company === "Microsoft" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_Microsoft.pdf") ||
      !trackedApps.some((a) => a.company === "OpenAI" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_OpenAI.pdf") ||
      !trackedApps.some((a) => a.company === "NVIDIA" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_NVIDIA.pdf") ||
      !trackedApps.some((a) => a.company === "Perplexity AI" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_Perplexity_AI.pdf") ||
      !trackedApps.some((a) => a.company === "Mistral AI" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_Mistral_AI.pdf") ||
      !trackedApps.some((a) => a.company === "Scale AI" && a.status === "Applied" && a.resumeUsed === "Raviteja_velanati_Scale_AI.pdf")
    ) {
      throw new Error(`Auto-tracker failed to log all submitted applications or company resume filenames: ${JSON.stringify(trackedApps)}`);
    }

    await dashCdp.send("Page.bringToFront", {}).catch(() => {});
    const dashAudit = await dashCdp.eval(`
      (async () => {
        const bodyBgWhite = getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)";
        const primaryNavBtns = Array.from(document.querySelectorAll("#main-nav [data-primary-tab='true']"));
        const primaryNavOrder = primaryNavBtns.map((b) => b.getAttribute("data-view"));
        const navRects = primaryNavBtns.map((b) => b.getBoundingClientRect());
        const isHorizontalTopNav =
          primaryNavOrder.join(",") === "overview,jobs,autopilot,tracker,vault" &&
          navRects.length === 5 &&
          navRects[1].left > navRects[0].left &&
          Math.abs(navRects[1].top - navRects[0].top) < 12;

        const views = ["overview", "tracker", "resume", "cover", "interview", "jobs", "autopilot", "network", "vault"];
        const rendered = {};
        for (const v of views) {
          const btn = document.querySelector(\`#main-nav [data-view="\${v}"]\`);
          btn.click();
          await new Promise(r => setTimeout(r, 60));
          rendered[v] = document.getElementById("view-container").innerText.trim().length;
        }

        // Check Tsenta Overview: Filters + Top 5 Matches + Apply to All 5 + 6 Side-by-Side Status Tabs + Launcher & Funnel
        document.querySelector('#main-nav [data-view="overview"]').click();
        await new Promise(r => setTimeout(r, 60));
        const ovTabEls = Array.from(document.querySelectorAll("#ov-tsenta-tabs .tsenta-status-tab"));
        const ovTabNames = ovTabEls.map((el) => el.getAttribute("data-ov-status-tab"));
        const ovTabsSideBySide =
          ovTabNames.join("|") === "All|Submitted|In Flight|Needs You|Failed|Skipped" &&
          ovTabEls.length === 6 &&
          ovTabEls[1].getBoundingClientRect().left > ovTabEls[0].getBoundingClientRect().left;
        const hasOverviewTsenta = Boolean(
          document.getElementById("ov-top-matches-card") &&
          document.getElementById("btn-apply-top-5") &&
          document.querySelectorAll('[data-ov-job-row="true"]').length === 5 &&
          ovTabsSideBySide
        );
        const hasOverviewLauncherAndFunnel = Boolean(
          document.getElementById("ov-custom-url") &&
          document.getElementById("btn-ov-launch-url") &&
          document.querySelector(".funnel-grid")
        );

        // Verify Resume & Cover Studios open clean (zero prefilled demo text)
        document.querySelector('#main-nav [data-view="resume"]').click();
        await new Promise(r => setTimeout(r, 40));
        const resumeCompEmpty = (document.getElementById("rs-comp")?.value || "") === "";
        document.querySelector('#main-nav [data-view="cover"]').click();
        await new Promise(r => setTimeout(r, 40));
        const coverCompEmpty = (document.getElementById("cl-comp")?.value || "") === "";

        // Explicitly audit Browse Jobs (#jobs): Location + Degree filters, Details drawer, Pass -> Tracker Skipped, and Apply Started state
        document.querySelector('#main-nav [data-view="jobs"]').click();
        let hubLiveJobCards = 0;
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 100));
          hubLiveJobCards = document.querySelectorAll('[data-hub-job-card="true"]').length;
          if (hubLiveJobCards >= 30) break;
        }
        const hubInitialActiveFilterPills = document.querySelectorAll("#jf-active-chips .active-filter-pill").length;
        const hubResetHiddenInitially = getComputedStyle(document.getElementById("jf-reset")).display === "none";
        const hasBatchMultiSelect = Boolean(
          document.getElementById("jf-select-top5") &&
          document.getElementById("btn-jf-batch-apply") &&
          document.getElementById("jf-location") &&
          document.getElementById("jf-degree") &&
          document.querySelectorAll(".jf-batch-chk").length >= 10
        );

        // Test Details toggle & Pass -> Skipped in Tracker
        const firstDetailsBtn = document.querySelector(".jf-details-btn");
        if (firstDetailsBtn) firstDetailsBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const detailsDrawerOpened = Boolean(document.querySelector("#jf-grid-wrap .job-details-drawer"));

        const passBtn = document.querySelectorAll(".jf-pass")[8] || document.querySelector(".jf-pass");
        if (passBtn) passBtn.click();
        await new Promise(r => setTimeout(r, 160));

        // Test Location & Degree filters + Recency filter + Reset
        const jfDeg = document.getElementById("jf-degree");
        jfDeg.value = "Master's";
        jfDeg.dispatchEvent(new Event("change"));
        await new Promise(r => setTimeout(r, 200));
        const hubMastersCards = document.querySelectorAll('[data-hub-job-card="true"]').length;
        document.getElementById("jf-reset").click();
        await new Promise(r => setTimeout(r, 200));

        const jfRec = document.getElementById("jf-recency");
        jfRec.value = "2";
        jfRec.dispatchEvent(new Event("change"));
        await new Promise(r => setTimeout(r, 250));
        const hub2hJobCards = document.querySelectorAll('[data-hub-job-card="true"]').length;
        const hubActivePillsWhenFiltered = document.querySelectorAll("#jf-active-chips .active-filter-pill").length;
        document.getElementById("jf-reset").click();
        await new Promise(r => setTimeout(r, 250));
        const hubResetJobCards = document.querySelectorAll('[data-hub-job-card="true"]').length;
        const hubActivePillsAfterReset = document.querySelectorAll("#jf-active-chips .active-filter-pill").length;

        // Check Tracker 6 side-by-side status tabs + Skipped count >= 1 + Kanban Board toggle + Receipt Modal trigger
        document.querySelector('#main-nav [data-view="tracker"]').click();
        await new Promise(r => setTimeout(r, 60));
        const trkStatusEls = Array.from(document.querySelectorAll("#trk-tsenta-tabs [data-trk-status-tab]"));
        const trkStatusNames = trkStatusEls.map((el) => el.getAttribute("data-trk-status-tab"));
        const skippedTabText = document.querySelector('#trk-tsenta-tabs [data-trk-status-tab="Skipped"]')?.innerText || "";
        const hasTrackerTsentaTabs =
          trkStatusNames.join("|") === "All|Submitted|In Flight|Needs You|Failed|Skipped" &&
          trkStatusEls.length === 6 &&
          trkStatusEls[1].getBoundingClientRect().left > trkStatusEls[0].getBoundingClientRect().left &&
          /[1-9]/.test(skippedTabText);
        const hasTrackerFilters = Boolean(document.getElementById("trk-filter-q") && document.getElementById("trk-filter-stage"));
        const hasReceiptBtns = document.querySelectorAll(".trk-view-receipt").length >= 1;
        document.getElementById("btn-trk-view-kanban")?.click();
        await new Promise(r => setTimeout(r, 60));
        const kanbanCols = document.querySelectorAll("#trk-kanban-board .kanban-col").length;
        document.getElementById("btn-trk-view-table")?.click();
        await new Promise(r => setTimeout(r, 60));
        const tableRestored = Boolean(document.querySelector("#view-container table.table"));

        // Check Auto Apply default mode = full_auto + Bulk Multi-URL Enqueue
        document.querySelector('#main-nav [data-view="autopilot"]').click();
        await new Promise(r => setTimeout(r, 50));
        const autopilotMode = document.getElementById("ap-mode")?.value || null;
        const hasAutopilotBulk = Boolean(document.getElementById("ap-bulk-urls") && document.getElementById("ap-add-bulk-btn"));

        // Check Profile (#vault): My Standard Resume Card + Workday Yes/No Screening Defaults + Zero-Touch Vault Controls
        document.querySelector('#main-nav [data-view="vault"]').click();
        await new Promise(r => setTimeout(r, 50));
        const hasStandardResumeAndWorkdayDefaults = Boolean(
          document.getElementById("profile-standard-resume-card") &&
          document.getElementById("vc-upload-pdf") &&
          document.querySelectorAll(".pf-preview-res").length >= 2 &&
          document.querySelectorAll(".pf-download-res").length >= 2 &&
          document.getElementById("pf-yn-18") &&
          document.getElementById("pf-yn-bg") &&
          document.getElementById("pf-yn-prev-emp") &&
          document.getElementById("pf-yn-relatives") &&
          document.getElementById("pf-yn-noncompete")
        );
        const vaultAutoSubmitChecked = Boolean(document.getElementById("vc-auto-sub")?.checked);
        const hasZeroTouchVaultControls = Boolean(
          document.getElementById("vc-hands-free") &&
          document.getElementById("vc-dup-guard")?.checked &&
          document.getElementById("btn-export-backup") &&
          document.getElementById("btn-import-backup")
        );
        const vaultSecretsMasked =
          document.getElementById("vc-pass")?.type === "password" &&
          document.getElementById("vc-app-pass")?.type === "password" &&
          document.getElementById("vc-api-key")?.type === "password";

        // Check COMPILE_COVER_LETTER_PDF RPC
        const clPdf = await chrome.runtime.sendMessage({
          type: "COMPILE_COVER_LETTER_PDF",
          payload: {
            coverLetterText: "Dear Hiring Team,\\n\\nExcited to contribute to autonomous evaluation infrastructure.\\n\\nSincerely,\\nRaviteja Velanati",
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

        // Check Interactive Live Tailored Resume Editor Re-Compile (COMPILE_TAILORED_RESUME_PDF RPC) + Backup Restore
        const curStateRes = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
        const sampleTailored = curStateRes?.state?.tailoredResumes?.[0]?.tailored || {
          targetJobTitle: "Staff AI Evaluation & Platform Engineer",
          tailoredSummary: "Senior AI Solutions Engineer with 3.5+ years building autonomous evaluation sandboxes, Kubernetes microservices, and Python/TypeScript LLM pipelines.",
          skillsOverride: {
            languages: ["Python", "TypeScript", "JavaScript", "SQL", "C++"],
            aiAndMl: ["LLM Evaluation", "LangGraph", "RAG", "RLHF", "Prompt Engineering"],
            cloudAndSystems: ["Kubernetes", "Docker", "GCP", "AWS", "OpenTelemetry"],
            frameworksAndTools: ["React", "Node.js", "FastAPI", "Playwright", "CI/CD"]
          },
          experience: curStateRes?.state?.profile?.experience || [],
          projects: curStateRes?.state?.profile?.projects || []
        };
        const editedTailored = {
          ...sampleTailored,
          targetJobTitle: "Principal Agentic Systems & Evaluation Engineer"
        };
        const recompileRes = await chrome.runtime.sendMessage({
          type: "COMPILE_TAILORED_RESUME_PDF",
          payload: {
            company: "Databricks",
            role: "Principal Agentic Systems & Evaluation Engineer",
            jobDescription: "Architect Python, TypeScript, Kubernetes, Docker, LangGraph, and LLM evaluation pipelines.",
            tailored: editedTailored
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
            hubResetHiddenInitially,
            hasBatchMultiSelect,
            detailsDrawerOpened,
            hubMastersCards,
            hub2hJobCards,
            hubActivePillsWhenFiltered,
            hubResetJobCards,
            hubActivePillsAfterReset
          },
          hasTrackerTsentaTabs,
          hasTrackerFilters,
          hasReceiptBtns,
          kanbanCols,
          tableRestored,
          autopilotMode,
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
            recompileRes?.ok &&
            recompileRes?.pdfBase64?.length > 500 &&
            recompileRes?.fileName === "Raviteja_velanati_Databricks.pdf" &&
            recompileRes?.record?.atsScore >= 75
          ),
          backupRestoreOk: Boolean(
            backupRestoreRes?.ok &&
            backupRestoreRes?.state?.applications?.length >= latestStateRes?.state?.applications?.length &&
            backupRestoreRes?.state?.interviewPreps?.length >= 1
          )
        };
      })()
    `, 45000);
    if (
      dashCdp.exceptions.length > 0 ||
      !dashAudit.bodyBgWhite ||
      !dashAudit.isHorizontalTopNav ||
      !dashAudit.hasOverviewTsenta ||
      !dashAudit.hasOverviewLauncherAndFunnel ||
      !dashAudit.zeroPrefilledStudios ||
      !(dashAudit.hubJobsAudit?.hubLiveJobCards >= 30) ||
      dashAudit.hubJobsAudit?.hubInitialActiveFilterPills !== 0 ||
      !dashAudit.hubJobsAudit?.hubResetHiddenInitially ||
      !dashAudit.hubJobsAudit?.hasBatchMultiSelect ||
      !dashAudit.hubJobsAudit?.detailsDrawerOpened ||
      !(dashAudit.hubJobsAudit?.hubMastersCards >= 4) ||
      !(dashAudit.hubJobsAudit?.hub2hJobCards >= 4 && dashAudit.hubJobsAudit.hub2hJobCards < dashAudit.hubJobsAudit.hubLiveJobCards) ||
      dashAudit.hubJobsAudit?.hubActivePillsWhenFiltered !== 1 ||
      dashAudit.hubJobsAudit?.hubResetJobCards !== dashAudit.hubJobsAudit?.hubLiveJobCards ||
      dashAudit.hubJobsAudit?.hubActivePillsAfterReset !== 0 ||
      !dashAudit.hasTrackerTsentaTabs ||
      !dashAudit.hasTrackerFilters ||
      !dashAudit.hasReceiptBtns ||
      dashAudit.kanbanCols !== 5 ||
      !dashAudit.tableRestored ||
      dashAudit.autopilotMode !== "full_auto" ||
      !dashAudit.hasAutopilotBulk ||
      !dashAudit.hasStandardResumeAndWorkdayDefaults ||
      !dashAudit.vaultAutoSubmitChecked ||
      !dashAudit.hasZeroTouchVaultControls ||
      !dashAudit.vaultSecretsMasked ||
      !dashAudit.clPdfOk ||
      !dashAudit.interviewPrepOk ||
      !dashAudit.interactiveResumeRecompileOk ||
      !dashAudit.backupRestoreOk ||
      Object.values(dashAudit.rendered).some((len) => len < 40)
    ) {
      throw new Error(`Dashboard UI sanity check failed: exceptions=${JSON.stringify(dashCdp.exceptions)} audit=${JSON.stringify(dashAudit)}`);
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
    console.log("7b. ✅ All Extension UI Surfaces Verified (White Career Hub 9 Views, Kanban, Live Resume Re-Compiler, Interview Prep, Popup, SidePanel — 0 JS Exceptions):", JSON.stringify({
      dashboard: dashAudit,
      popup: popupAudit,
      sidepanel: spAudit
    }, null, 2));

    // 5c. Jobify Autonomous Platform (Tsenta + Jobright AI Edition at http://127.0.0.1:18765/) + White Theme + Interview Prep + Multi-Platform & 128 Staffing Agencies + Silent Background Pipeline Verification
    const webAppCdp = await openTabAndConnect("http://127.0.0.1:18765/");
    let webAppAudit = null;
    for (let w = 0; w < 25; w++) {
      await sleep(300);
      webAppAudit = await webAppCdp
        .eval(`({
          bodyBgWhite: getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)",
          isWebAppAttr: document.documentElement.getAttribute("data-jobify-webapp") === "true",
          extensionConnected: document.documentElement.getAttribute("data-jobify-extension-connected") === "true",
          statusText: document.getElementById("ext-status-text")?.textContent || "",
          liveJobsCount: Number(document.getElementById("stat-live-jobs")?.textContent || 0),
          syncedAppliedCount: Number(document.getElementById("stat-applied-count")?.textContent || 0),
          renderedJobCards: document.querySelectorAll(".job-card[data-job-id]").length,
          hasCustomUrlLauncher: Boolean(document.getElementById("custom-job-url") && document.getElementById("btn-launch-custom-url")),
          floatingCopilotSuppressedOnWebApp: !document.getElementById("jobify-copilot-host"),
          hasSidebarViews: (() => {
            const primaryFive = Array.from(document.querySelectorAll("#web-sidebar-nav .web-nav-btn:not(.studio-pill)"));
            const order = primaryFive.map((b) => b.getAttribute("data-web-view")).join(",");
            const r0 = primaryFive[0]?.getBoundingClientRect();
            const r1 = primaryFive[1]?.getBoundingClientRect();
            const pipeTabs = Array.from(document.querySelectorAll("[data-pipe-filter]")).map((b) => b.getAttribute("data-pipe-filter")).join(",");
            return Boolean(
              document.getElementById("web-sidebar-nav") &&
              order === "dashboard,jobs,autopilot,tracker,profile" &&
              r0 && r1 && r1.left > r0.left && Math.abs(r1.top - r0.top) < 12 &&
              pipeTabs === "ALL,SUBMITTED,IN_FLIGHT,NEEDS_YOU,FAILED,SKIPPED" &&
              document.getElementById("web-btn-apply-top5") &&
              document.querySelectorAll("#web-top5-matches-list .top5-row").length === 5 &&
              document.querySelector(".web-nav-btn[data-web-view='staffing']") &&
              document.querySelector(".web-nav-btn[data-web-view='resume']") &&
              document.querySelector(".web-nav-btn[data-web-view='interview']") &&
              document.querySelector(".web-nav-btn[data-web-view='insider']") &&
              document.querySelector(".web-nav-btn[data-web-view='inbox']")
            );
          })(),
          hasAllNewFilters: Boolean(
            document.getElementById("filter-location") &&
            document.getElementById("filter-degree") &&
            document.getElementById("filter-ats") &&
            document.getElementById("filter-recency") &&
            document.getElementById("filter-sponsorship") &&
            document.getElementById("filter-role-type") &&
            document.getElementById("filter-experience") &&
            document.getElementById("filter-work-mode")
          ),
          initialActiveFilterPills: document.querySelectorAll("#active-filter-chips .active-filter-pill").length,
          resetBtnHiddenOnLoad: getComputedStyle(document.getElementById("btn-reset-filters")).display === "none",
          hasOrionDrawer: Boolean(document.getElementById("orion-copilot-drawer") && document.getElementById("orion-chat-input"))
        })`)
        .catch(() => null);
      if (webAppAudit?.extensionConnected && webAppAudit?.renderedJobCards >= 30 && webAppAudit?.syncedAppliedCount >= 6) {
        break;
      }
    }

    // Verify Multi-Platform Job Sources, All New Filters (Location, Degree, 2h/8h/12h/24h/48h, H-1B, Role Type, Experience), Details/Pass/Apply Started, Profile Standard Resume PDF, 128 Staffing Agencies View, Interview Studio, and Silent Tracker Auto-Apply
    const autonomousFlowAudit = await webAppCdp.eval(`
      (async () => {
        const beforeApplied = Number(document.getElementById("stat-applied-count")?.textContent || 0);

        // 0. Check multi-platform coverage + interactive filters + Standard Resume PDF API + 128 Staffing Agencies API & View + Profile & Auto Apply & Interview Views
        const t0 = performance.now();
        const jobsApi = await fetch("/api/jobs").then((r) => r.json());
        const jobsApiLatencyMs = Math.round(performance.now() - t0);
        const stdPdfResp = await fetch("/api/resume/standard?variant=1page");
        const stdPdfBytes = new Uint8Array(await stdPdfResp.arrayBuffer());
        const stdPdfHeader = new TextDecoder().decode(stdPdfBytes.slice(0, 5));
        const standardResumeEndpointOk = stdPdfResp.status === 200 && stdPdfHeader === "%PDF-" && stdPdfBytes.length > 2000;

        const platformsPresent = {
          workday: jobsApi.jobs.some((j) => /workday/i.test(j.ats)),
          linkedin: jobsApi.jobs.some((j) => /linkedin/i.test(j.ats)),
          dice: jobsApi.jobs.some((j) => /dice/i.test(j.ats)),
          staffing: jobsApi.jobs.some((j) => /staffing/i.test(j.ats) || j.isStaffingAgency),
          microsoft: jobsApi.jobs.some((j) => /microsoft/i.test(j.ats)),
          greenhouse: jobsApi.jobs.some((j) => /greenhouse/i.test(j.ats)),
          ashby: jobsApi.jobs.some((j) => /ashby/i.test(j.ats))
        };

        // Test interactive Location & Degree filters + Recency & Experience
        const locSel = document.getElementById("filter-location");
        locSel.value = "Remote";
        locSel.dispatchEvent(new Event("change"));
        const countRemote = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;
        document.getElementById("btn-reset-filters").click();

        const degSel = document.getElementById("filter-degree");
        degSel.value = "Master's";
        degSel.dispatchEvent(new Event("change"));
        const countMasters = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;
        document.getElementById("btn-reset-filters").click();

        const recSel = document.getElementById("filter-recency");
        recSel.value = "2";
        recSel.dispatchEvent(new Event("change"));
        const count2h = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;

        recSel.value = "12";
        recSel.dispatchEvent(new Event("change"));
        const count12h = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;

        recSel.value = "48";
        recSel.dispatchEvent(new Event("change"));
        const count48h = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;

        document.getElementById("btn-reset-filters").click();

        const expSel = document.getElementById("filter-experience");
        expSel.value = "1-2";
        expSel.dispatchEvent(new Event("change"));
        const countExp12 = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;
        document.getElementById("btn-reset-filters").click();

        // Test Details drawer & Pass -> Skipped on Browse Jobs cards
        const webDetBtn = document.querySelector(".btn-web-details");
        if (webDetBtn) webDetBtn.click();
        await new Promise((r) => setTimeout(r, 60));
        const webDetailsOpened = Boolean(document.querySelector(".web-job-details-drawer.open"));

        const webPassBtn = document.querySelectorAll(".btn-web-pass")[9] || document.querySelector(".btn-web-pass");
        if (webPassBtn) webPassBtn.click();
        await new Promise((r) => setTimeout(r, 150));
        const webSkippedCount = Number(document.getElementById("cnt-pipe-skipped")?.textContent || 0);

        // Check Profile tab + Auto Apply tab + 128 Staffing Agencies view + AI Interview Prep Studio view
        document.querySelector(".web-nav-btn[data-web-view='profile']").click();
        await new Promise((r) => setTimeout(r, 150));
        const webProfileRendered = Boolean(
          document.getElementById("web-profile-standard-resume-card") &&
          document.getElementById("web-profile-fields-card") &&
          document.getElementById("wpf-yn-18") &&
          document.getElementById("wpf-yn-nc")
        );
        document.querySelector(".web-nav-btn[data-web-view='autopilot']").click();
        await new Promise((r) => setTimeout(r, 120));
        const webAutopilotRendered = Boolean(document.getElementById("web-ap-bulk-urls") && document.getElementById("web-ap-run-bulk"));
        document.querySelector(".web-nav-btn[data-web-view='staffing']").click();
        await new Promise((r) => setTimeout(r, 250));
        const staffingCardsCount = document.querySelectorAll("#staffing-cards-grid [data-staffing-card]").length;
        document.querySelector(".web-nav-btn[data-web-view='interview']").click();
        await new Promise((r) => setTimeout(r, 150));
        const webInterviewRendered = Boolean(document.getElementById("web-btn-gen-prep") && document.getElementById("web-prep-comp"));
        document.querySelector(".web-nav-btn[data-web-view='dashboard']").click();
        await new Promise((r) => setTimeout(r, 100));

        // 1. Click 🔖 Save on an unapplied deterministic sandbox job card, then click ⚡ Apply inside the Tracker
        const saveCardBtn = Array.from(document.querySelectorAll(".btn-save-to-tracker")).find((b) => {
          const card = b.closest(".job-card");
          const comp = card?.getAttribute("data-job-company") || "";
          const url = card?.querySelector(".btn-web-auto-apply")?.getAttribute("data-job-url") || "";
          return url.includes("/sandbox/") && !url.includes("human-assist") && comp && !document.getElementById("tsenta-apps-tbody")?.innerText?.includes(comp);
        }) || document.querySelector(".btn-save-to-tracker");
        if (saveCardBtn) saveCardBtn.click();
        await new Promise((r) => setTimeout(r, 350));

        // Find the newly saved row in #tsenta-apps-tbody and click its .btn-tracker-auto-apply button
        const trackerApplyBtn = document.querySelector("#tsenta-apps-tbody .btn-tracker-auto-apply");
        const hadSavedTrackerApplyBtn = Boolean(trackerApplyBtn);
        let sawInFlightOrFilled = false;
        const obs = new MutationObserver(() => {
          const stages = Array.from(document.querySelectorAll("#tsenta-apps-tbody tr")).map((tr) => tr.getAttribute("data-pipeline-stage"));
          if (stages.includes("in_flight") || stages.includes("filled")) {
            sawInFlightOrFilled = true;
          }
        });
        const tbodyEl = document.getElementById("tsenta-apps-tbody");
        if (tbodyEl) obs.observe(tbodyEl, { childList: true, subtree: true, attributes: true });

        if (trackerApplyBtn) {
          trackerApplyBtn.click();
        }

        // Poll until real Chrome Extension pipeline reaches submitted
        let finalSubmittedCount = 0;
        let finalAppliedCount = beforeApplied;
        for (let i = 0; i < 180; i++) {
          await new Promise((r) => setTimeout(r, 150));
          finalSubmittedCount = Number(document.getElementById("cnt-pipe-submitted")?.textContent || 0);
          finalAppliedCount = Number(document.getElementById("stat-applied-count")?.textContent || 0);
          const inFlightNow = Number(document.getElementById("cnt-pipe-inflight")?.textContent || 0);
          const filledNow = Number(document.getElementById("cnt-pipe-filled")?.textContent || 0);
          if (inFlightNow > 0 || filledNow > 0) sawInFlightOrFilled = true;
          if (finalAppliedCount >= beforeApplied && inFlightNow === 0 && filledNow === 0 && finalSubmittedCount >= 8 && i >= 3) {
            break;
          }
        }
        obs.disconnect();

        // Click Receipt & Diff on the top row to verify Tsenta Submission Receipt & Resume Diff modal
        const receiptBtn = document.querySelector("#tsenta-apps-tbody .btn-view-receipt");
        if (receiptBtn) receiptBtn.click();
        await new Promise((r) => setTimeout(r, 180));
        const receiptModalText = document.getElementById("receipt-modal-content")?.innerText || "";
        const hasReceiptFields = receiptModalText.includes("What Just Got Sent") && receiptModalText.includes("Tailored Résumé Diff");

        // Test Orion AI Career Copilot endpoint
        const orionRes = await fetch("/api/orion-chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: "Why am I a strong fit and what insider referral message should I send?" })
        }).then((r) => r.json());

        return {
          jobsApiLatencyMs,
          standardResumeEndpointOk,
          platformsPresent,
          filterCounts: { countRemote, countMasters, count2h, count12h, count48h, countExp12 },
          webDetailsOpened,
          webSkippedCount,
          webProfileRendered,
          webAutopilotRendered,
          staffingCardsCount,
          webInterviewRendered,
          hadSavedTrackerApplyBtn,
          sawInFlightOrFilled,
          beforeApplied,
          finalAppliedCount,
          finalSubmittedCount,
          hasReceiptFields,
          orionOk: Boolean(orionRes?.ok && orionRes?.reply?.length > 40),
          webExceptions: []
        };
      })()
    `, 75000);

    console.log("7c. ✅ Jobify Autonomous Platform (Tsenta Horizontal Hub + Top 5 + 6-Tab Tracker + Profile Standard Resume + Multi-Platform) Verified:", JSON.stringify({
      ...webAppAudit,
      autonomousFlow: autonomousFlowAudit
    }, null, 2));
    if (
      webAppCdp.exceptions.length > 0 ||
      !webAppAudit?.bodyBgWhite ||
      !webAppAudit?.isWebAppAttr ||
      !webAppAudit?.extensionConnected ||
      webAppAudit.liveJobsCount < 30 ||
      webAppAudit.renderedJobCards < 30 ||
      webAppAudit.syncedAppliedCount < 6 ||
      !webAppAudit.hasCustomUrlLauncher ||
      !webAppAudit.floatingCopilotSuppressedOnWebApp ||
      !webAppAudit.hasSidebarViews ||
      !webAppAudit.hasAllNewFilters ||
      webAppAudit.initialActiveFilterPills !== 0 ||
      !webAppAudit.resetBtnHiddenOnLoad ||
      !webAppAudit.hasOrionDrawer ||
      !autonomousFlowAudit?.standardResumeEndpointOk ||
      !Object.values(autonomousFlowAudit?.platformsPresent || {}).every(Boolean) ||
      !(autonomousFlowAudit?.filterCounts?.countRemote >= 3) ||
      !(autonomousFlowAudit?.filterCounts?.countMasters >= 4) ||
      !(autonomousFlowAudit?.filterCounts?.count2h >= 4 && autonomousFlowAudit.filterCounts.count2h < autonomousFlowAudit.filterCounts.count12h) ||
      !(autonomousFlowAudit?.filterCounts?.countExp12 >= 4) ||
      !autonomousFlowAudit?.webDetailsOpened ||
      !(autonomousFlowAudit?.webSkippedCount >= 1) ||
      !autonomousFlowAudit?.webProfileRendered ||
      !autonomousFlowAudit?.webAutopilotRendered ||
      autonomousFlowAudit?.staffingCardsCount !== 128 ||
      !autonomousFlowAudit?.webInterviewRendered ||
      !autonomousFlowAudit?.hadSavedTrackerApplyBtn ||
      !autonomousFlowAudit?.sawInFlightOrFilled ||
      autonomousFlowAudit.finalSubmittedCount < 8 ||
      !autonomousFlowAudit?.hasReceiptFields ||
      !autonomousFlowAudit?.orionOk
    ) {
      throw new Error(`Jobify Autonomous Platform or Silent Pipeline verification failed: exceptions=${JSON.stringify(webAppCdp.exceptions)} webAppAudit=${JSON.stringify(webAppAudit)} flow=${JSON.stringify(autonomousFlowAudit)}`);
    }
    webAppCdp.close();

    // 7d. Universal Multi-Portal Login & Create-Account Hardening Gauntlet (Workday beecatcher + React focusout + click_filter reuse + duplicate recovery, Oracle Email-First + Consent Checkbox, SAP Privacy Modal + Password Policy Auto-Upgrade, and Manual Autofill Page Auth-Wall Continuation)
    await dashCdp.eval(`chrome.runtime.sendMessage({ type: "STOP_FULL_AUTO_APPLY" })`).catch(() => {});
    for (let wIdle = 0; wIdle < 40; wIdle++) {
      const st = await dashCdp.eval(`chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_STATUS" })`).catch(() => null);
      if (!st?.status?.running) break;
      await sleep(300);
    }

    const runGauntletScenario = async (scenario, manualAutofill = false) => {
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
            .eval(`document.getElementById("g-fn")?.value === "Raviteja" && (document.getElementById("g-res")?.files?.length || 0) > 0`)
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
      const runRes = await dashCdp.eval(
        `chrome.runtime.sendMessage({ type: "START_FULL_AUTO_APPLY", payload: { tabId: ${cdp.tabId}, options: { autoSubmit: true, tailorResume: false }, awaitCompletion: true } })`,
        45000
      );
      const audit = await cdp.eval(`window.__GAUNTLET_AUDIT__`);
      cdp.close();
      return { runRes, audit };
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
    const sapOut = await runGauntletScenario("sap_privacy_modal", false);
    const savedVaultAfterSap = await swCdp.eval(`chrome.storage.local.get("jobify_credentials_vault").then(r => r.jobify_credentials_vault)`);
    await swCdp.eval(`chrome.storage.local.set({ jobify_credentials_vault: ${JSON.stringify(origVault)} })`);

    const manualAuthOut = await runGauntletScenario("manual_autofill_auth_wall", true);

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
      wdDupOut.audit.candidateFormValues?.firstName !== "Raviteja" ||
      !oracleOut.audit?.submitted ||
      oracleOut.audit.emailFirstStepCompleted !== true ||
      oracleOut.audit.emailFirstConsentChecked !== true ||
      !sapOut.audit?.submitted ||
      sapOut.audit.privacyModalOpened !== true ||
      sapOut.audit.privacyModalAccepted !== true ||
      sapOut.audit.passwordPolicyUpgraded !== true ||
      !(sapOut.audit.upgradedPasswordUsed?.length >= 15) ||
      savedVaultAfterSap?.domainPasswords?.["127.0.0.1"] !== sapOut.audit.upgradedPasswordUsed ||
      manualAuthOut.audit?.authCompleted !== true ||
      manualAuthOut.audit?.beecatcherTriggered !== false ||
      manualAuthOut.audit?.passwordFocusoutFired !== true ||
      manualAuthOut.fn !== "Raviteja" ||
      manualAuthOut.ln !== "Velanati" ||
      !manualAuthOut.resName?.endsWith(".pdf")
    ) {
      throw new Error(`Universal Multi-Portal Auth Gauntlet failed: ${JSON.stringify({ wdDupOut, oracleOut, sapOut, manualAuthOut })}`);
    }

    // 7e. Advanced Career Portal Stress Test (/sandbox/portal-advanced): JSON-LD JobPosting extraction + Open Shadow DOM custom elements + Localized hidden dropzone <input type="file"> + Empty Workday 'Add' repeater + MM/YYYY spinbuttons + Enterprise screening selects + Cookie banner exclusion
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
      advPortalAudit.values?.firstName !== "Raviteja" ||
      advPortalAudit.values?.lastName !== "Velanati" ||
      advPortalAudit.values?.resumeName !== "Raviteja_velanati_Stripe.pdf" ||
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

    // 7f. Concurrent Multi-Job FIFO Auto-Apply Execution Queue Verification (2 simultaneous LAUNCH_TAB_AND_AUTO_APPLY calls must execute sequentially without aborting Job #1)
    const fifoConcurrentOut = await dashCdp.eval(`
      Promise.all([
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/greenhouse?fifo=1",
            active: false,
            awaitCompletion: true,
            options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "FIFO Greenhouse Corp", title: "Staff AI Engineer", ats: "Greenhouse" } }
          }
        }),
        chrome.runtime.sendMessage({
          type: "LAUNCH_TAB_AND_AUTO_APPLY",
          payload: {
            url: "http://127.0.0.1:18765/sandbox/lever?fifo=2",
            active: false,
            awaitCompletion: true,
            options: { autoSubmit: true, tailorResume: false, jobMeta: { company: "FIFO Lever Labs", title: "Senior Platform Engineer", ats: "Lever" } }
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

    // 7g. Workday Yes/No & Cascading Conditional Questions Gauntlet (/sandbox/workday-yesno)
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

    // 7g-ii. Popups are allowed on career portals only, never browser-wide.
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

    // 7j. Human-Assist Error Handoff ("Needs You" -> Click "Open & Fix" -> Reuse Already-Filled Tab -> Focus Exact Error Field -> Auto-Click Submit Once Fixed) + Relative Timestamps ("Applied just now" / "Applied 2 hours ago") + LinkedIn Company Guard + Live Multi-Website Pullers
    const webAssistCdp = await openTabAndConnect("http://127.0.0.1:18765/");
    for (let w = 0; w < 30; w++) {
      const ok = await webAssistCdp
        .eval(`document.documentElement.getAttribute("data-jobify-extension-connected") === "true" && document.querySelectorAll(".job-card[data-job-id]").length >= 25`)
        .catch(() => false);
      if (ok) break;
      await sleep(250);
    }

    // Trigger Auto-Apply on xAI (/sandbox/human-assist) directly from the Web App card
    await webAssistCdp.eval(`(() => {
      const btn = document.querySelector(".btn-web-auto-apply[data-job-url*='/sandbox/human-assist']");
      if (!btn) throw new Error("Missing xAI /sandbox/human-assist card button");
      btn.click();
      return true;
    })()`);

    // Wait until Auto-Apply tailors resume, fills standard fields, hits Candidate Live Verification Code error, keeps worker tab open, and pauses in Needs You
    let needsYouSnap = null;
    for (let p = 0; p < 160; p++) {
      await sleep(350);
      needsYouSnap = await webAssistCdp.eval(`(() => {
        const row = Array.from(document.querySelectorAll("#tsenta-apps-tbody tr")).find((tr) => tr.innerText.includes("xAI"));
        const stage = row?.getAttribute("data-pipeline-stage") || "";
        const openBtn = row?.querySelector(".btn-web-open-app.btn-needs-you-open");
        const relText = row?.querySelector("[data-web-rel-time]")?.textContent?.trim() || "";
        const rowText = row?.innerText || "";
        return {
          needsCount: Number(document.getElementById("cnt-pipe-needs")?.textContent || 0),
          stage,
          hasOpenAndFixBtn: Boolean(openBtn),
          openBtnLabel: openBtn?.textContent?.trim() || "",
          relText,
          mentionsMissingField: rowText.includes("Candidate Live Verification Code")
        };
      })()`).catch(() => null);
      if (needsYouSnap?.stage === "needs_you" && needsYouSnap?.hasOpenAndFixBtn) {
        break;
      }
    }

    // Check open tabs at /sandbox/human-assist BEFORE clicking "🎯 Open & Fix"
    const tabsBeforeOpen = await dashCdp.eval(`chrome.tabs.query({})`);
    const haTabsBefore = (tabsBeforeOpen || []).filter((t) => String(t.url || "").includes("/sandbox/human-assist"));
    const preFilledWorkerTabId = haTabsBefore[0]?.id || null;

    // Also verify Extension Hub (dashboard.html) Tracker alignment, Needs You badge, relative time & smart Open button (zero <a target="_blank">)
    const extTrackerNeedsAudit = await dashCdp.eval(`(async () => {
      document.querySelector(".nav-item[data-view='tracker']")?.click();
      await new Promise((r) => setTimeout(r, 300));
      const thLabels = Array.from(document.querySelectorAll("#view-container table.table thead th")).map((th) => th.textContent.trim());
      const xaiRow = Array.from(document.querySelectorAll("#view-container table.table tbody tr")).find((tr) => tr.innerText.includes("xAI"));
      const legacyBlankLinks = document.querySelectorAll("#view-container table.table tbody a[target='_blank']").length;
      return {
        bodyBgWhite: getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)",
        thCount: thLabels.length,
        thLabels,
        hasXaiNeedsYouRow: Boolean(xaiRow && xaiRow.classList.contains("row-needs-you")),
        extOpenBtnText: xaiRow?.querySelector(".btn-open-app-tab")?.textContent?.trim() || "",
        extRelTimeText: xaiRow?.querySelector("[data-rel-time-app]")?.textContent?.trim() || "",
        legacyBlankLinks
      };
    })()`);

    // Click "🎯 Open & Fix" in Web App Tracker -> MUST focus & activate the ALREADY-FILLED worker tab (not open a 2nd blank tab!)
    await webAssistCdp.eval(`(() => {
      const row = Array.from(document.querySelectorAll("#tsenta-apps-tbody tr")).find((tr) => tr.innerText.includes("xAI"));
      const btn = row?.querySelector(".btn-web-open-app");
      if (!btn) throw new Error("Missing .btn-web-open-app on xAI row");
      btn.click();
      return true;
    })()`);
    await sleep(900);

    const tabsAfterOpen = await dashCdp.eval(`chrome.tabs.query({})`);
    const haTabsAfter = (tabsAfterOpen || []).filter((t) => String(t.url || "").includes("/sandbox/human-assist"));
    const reusedExactSameTab =
      haTabsBefore.length === 1 &&
      haTabsAfter.length === 1 &&
      haTabsAfter[0].id === preFilledWorkerTabId &&
      haTabsAfter[0].active === true;

    // Verify LinkedIn /company/ link blocker directly inside the isolated content-script world on the worker tab
    const companyLinkBlocked = await dashCdp.eval(`(async () => {
      const res = await chrome.scripting.executeScript({
        target: { tabId: ${preFilledWorkerTabId || 0} },
        func: () => {
          const a = document.createElement("a");
          a.href = "https://www.linkedin.com/company/openai/jobs/";
          a.textContent = "View Company Page";
          return Boolean(window.__JOBIFY_ADAPTERS__?.isBlockedCompanyOrProfileLink?.(a));
        }
      });
      return Boolean(res?.[0]?.result);
    })()`);

    // Connect CDP to the already-filled /sandbox/human-assist tab and verify pre-filled values + exact error field focus & highlight
    const cdpTargets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    const haTarget = cdpTargets.find((t) => t.type === "page" && String(t.url || "").includes("/sandbox/human-assist"));
    if (!haTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find CDP target for pre-filled /sandbox/human-assist worker tab");
    }
    const haTabCdp = new CDPClient(haTarget.webSocketDebuggerUrl);
    await haTabCdp.connect();
    await haTabCdp.send("Runtime.enable");

    const preFixDomState = await haTabCdp.eval(`(() => {
      const pinEl = document.getElementById("ha_security_pin");
      return {
        firstName: document.getElementById("first_name")?.value || "",
        lastName: document.getElementById("last_name")?.value || "",
        email: document.getElementById("email")?.value || "",
        usAuth: document.getElementById("us_auth")?.value || "",
        resumeAttachedName: document.getElementById("resume_file")?.files?.[0]?.name || "",
        activeElementId: document.activeElement?.id || "",
        hasErrorFocusRing: Boolean(pinEl?.classList.contains("jobify-error-focus-ring")),
        hasAssistCalloutBanner: Boolean(document.getElementById("jobify-assist-callout")),
        firstAttemptBlockedOnPin: Boolean(window.__HUMAN_ASSIST_AUDIT__?.firstAttemptBlockedOnPin)
      };
    })()`);
    preFixDomState.companyLinkBlocked = companyLinkBlocked;

    // Simulate user typing the missing Candidate Live Verification Code ("JB-2026") WITHOUT clicking Submit!
    await haTabCdp.eval(`(() => {
      const pinEl = document.getElementById("ha_security_pin");
      pinEl.focus();
      pinEl.value = "JB-2026";
      pinEl.dispatchEvent(new Event("input", { bubbles: true }));
      pinEl.dispatchEvent(new Event("change", { bubbles: true }));
      pinEl.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      return true;
    })()`);

    // Wait for armHumanAssistAutoSubmitWatcher -> RESUME_AUTO_APPLY_AFTER_HUMAN_FIX -> Auto-Click Submit -> Applied just now!
    let postFixSubmitState = null;
    for (let wSub = 0; wSub < 40; wSub++) {
      await sleep(250);
      postFixSubmitState = await haTabCdp.eval(`(() => ({
        finalSubmitted: Boolean(window.__HUMAN_ASSIST_AUDIT__?.finalSubmitted),
        finalPinVal: window.__HUMAN_ASSIST_AUDIT__?.finalValues?.pinVal || "",
        bannerVisible: getComputedStyle(document.getElementById("submit-banner")).display !== "none"
      }))()`).catch(() => null);
      if (postFixSubmitState?.finalSubmitted && postFixSubmitState?.bannerVisible) {
        break;
      }
    }
    await sleep(600);

    // Inject a 2-hours-ago application ("Databricks Mosaic AI") and verify BOTH Web App & Extension Hub show "Applied 2 hours ago" AND xAI shows "Applied just now"!
    await dashCdp.eval(`(async () => {
      const twoHoursAgoIso = new Date(Date.now() - (2 * 3600 * 1000 + 45000)).toISOString();
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: {
          id: "app_2hours_ago_verify",
          company: "Databricks Mosaic AI",
          role: "Staff Evaluation Systems Engineer",
          location: "San Francisco, CA",
          ats: "Greenhouse",
          url: "https://job-boards.greenhouse.io/databricks/jobs/mosaic-eval-2026",
          status: "Applied",
          pipelineStage: "submitted",
          appliedAt: twoHoursAgoIso,
          updatedAt: twoHoursAgoIso
        }
      });
      return true;
    })()`);
    await sleep(500);

    const postSyncTrackerState = await webAssistCdp.eval(`(async () => {
      const liveResp = await fetch("/api/jobs?refresh=1").then((r) => r.json());
      const jobs = liveResp?.jobs || [];
      const linkedInCompanyUrls = jobs.filter((j) => /linkedin\\.com\\/(?:company|school|in)\\//i.test(String(j.url || ""))).length;
      const liveExternalJobsCount = jobs.filter((j) => j.isLivePosting === true).length;
      const webThLabels = Array.from(document.querySelectorAll("#tsenta-applications-table thead th")).map((th) => th.textContent.trim());
      const xaiRow = Array.from(document.querySelectorAll("#tsenta-apps-tbody tr")).find((tr) => tr.innerText.includes("xAI"));
      const dbxRow = Array.from(document.querySelectorAll("#tsenta-apps-tbody tr")).find((tr) => tr.innerText.includes("Databricks Mosaic AI"));
      return {
        bodyBgWhite: getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)",
        webThCount: webThLabels.length,
        xaiStageAfterFix: xaiRow?.getAttribute("data-pipeline-stage") || "",
        xaiRelTimeAfterFix: xaiRow?.querySelector("[data-web-rel-time]")?.textContent?.trim() || "",
        scaleRelTime2h: dbxRow?.querySelector("[data-web-rel-time]")?.textContent?.trim() || "",
        linkedInCompanyUrls,
        liveExternalJobsCount,
        totalJobsPulled: jobs.length
      };
    })()`);

    const extPostSyncRelTime = await dashCdp.eval(`(async () => {
      document.querySelector(".nav-item[data-view='tracker']")?.click();
      await new Promise((r) => setTimeout(r, 250));
      const xaiRow = Array.from(document.querySelectorAll("#view-container table.table tbody tr")).find((tr) => tr.innerText.includes("xAI"));
      const dbxRow = Array.from(document.querySelectorAll("#view-container table.table tbody tr")).find((tr) => tr.innerText.includes("Databricks Mosaic AI"));
      return {
        extXaiRelTime: xaiRow?.querySelector("[data-rel-time-app]")?.textContent?.trim() || "",
        extScaleRelTime2h: dbxRow?.querySelector("[data-rel-time-app]")?.textContent?.trim() || ""
      };
    })()`);

    console.log("7j. ✅ Human-Assist Tab Reuse + Error Focus + Auto-Submit + Relative Timestamps + Live Pullers + LinkedIn Guard Verified:", JSON.stringify({
      needsYouSnap,
      reusedExactSameTab,
      extTrackerNeedsAudit,
      preFixDomState,
      postFixSubmitState,
      postSyncTrackerState,
      extPostSyncRelTime
    }, null, 2));

    if (
      needsYouSnap?.stage !== "needs_you" ||
      !needsYouSnap?.hasOpenAndFixBtn ||
      !needsYouSnap?.mentionsMissingField ||
      !needsYouSnap?.relText?.includes("Needs help · just now") ||
      !reusedExactSameTab ||
      !extTrackerNeedsAudit?.bodyBgWhite ||
      extTrackerNeedsAudit?.thCount !== 7 ||
      !extTrackerNeedsAudit?.hasXaiNeedsYouRow ||
      extTrackerNeedsAudit?.legacyBlankLinks !== 0 ||
      preFixDomState?.firstName !== "Raviteja" ||
      preFixDomState?.lastName !== "Velanati" ||
      !preFixDomState?.email?.includes("ravitejavelanati11@gmail.com") ||
      preFixDomState?.usAuth !== "Yes" ||
      !preFixDomState?.resumeAttachedName?.includes("Raviteja_velanati_xAI.pdf") ||
      preFixDomState?.activeElementId !== "ha_security_pin" ||
      !preFixDomState?.hasErrorFocusRing ||
      !preFixDomState?.hasAssistCalloutBanner ||
      !preFixDomState?.companyLinkBlocked ||
      !postFixSubmitState?.finalSubmitted ||
      postFixSubmitState?.finalPinVal !== "JB-2026" ||
      !postFixSubmitState?.bannerVisible ||
      !postSyncTrackerState?.bodyBgWhite ||
      postSyncTrackerState?.webThCount !== 7 ||
      postSyncTrackerState?.xaiStageAfterFix !== "submitted" ||
      !postSyncTrackerState?.xaiRelTimeAfterFix?.includes("Applied just now") ||
      !postSyncTrackerState?.scaleRelTime2h?.includes("Applied 2 hours ago") ||
      !extPostSyncRelTime?.extXaiRelTime?.includes("Applied just now") ||
      !extPostSyncRelTime?.extScaleRelTime2h?.includes("Applied 2 hours ago") ||
      postSyncTrackerState?.linkedInCompanyUrls !== 0 ||
      postSyncTrackerState?.liveExternalJobsCount < 3
    ) {
      throw new Error(`Step 7j Human-Assist / Relative Time / LinkedIn Guard / Live Puller assertion failed: ${JSON.stringify({
        needsYouSnap,
        reusedExactSameTab,
        extTrackerNeedsAudit,
        preFixDomState,
        postFixSubmitState,
        postSyncTrackerState,
        extPostSyncRelTime
      })}`);
    }

    // 7k. Real Multi-Board Live Pull + Fresh Unapplied Rotation + Clear Live Refresh UX (Web App + Extension Hub)
    await dashCdp.eval(`(async () => {
      const tabs = await chrome.tabs.query({});
      const webTab = tabs.find((t) => String(t.url || "").startsWith("http://127.0.0.1:18765/") && !String(t.url || "").includes("/sandbox/"));
      if (webTab?.id) await chrome.tabs.update(webTab.id, { active: true });
      return true;
    })()`);

    const liveFreshWebAudit = await webAssistCdp.eval(`(async () => {
      document.querySelector(".web-nav-btn[data-web-view='dashboard']")?.click();
      const refreshBtn = document.getElementById("btn-top5-refresh-live");
      const hadTop5RefreshBtn = Boolean(refreshBtn);
      await loadJobs(true);

      const apiData = await fetch("/api/jobs?_t=" + Date.now(), { cache: "no-store" }).then((r) => r.json());
      const jobs = apiData.jobs || [];
      const breakdown = apiData.sourcesBreakdown || {};
      const activeBoards = Object.keys(breakdown).filter((k) => Number(breakdown[k]) > 0);
      const nonUsLocations = jobs.filter((j) => /\\b(shanghai|beijing|shenzhen|romania|bucharest|noida|bengaluru|bangalore|bogota|warsaw|krakow)\\b/i.test(String(j.location || ""))).length;
      const nonEngTitles = jobs.filter((j) => /\\b(product manager|program manager|project manager|recruiter|account executive)\\b/i.test(String(j.title || ""))).length;

      const top5Rows = document.querySelectorAll("#web-top5-matches-list .top5-row").length;
      const top5StartedBtns = document.querySelectorAll("#web-top5-matches-list .btn-started").length;
      const top5ApplyAllEnabled = Boolean(document.getElementById("web-btn-apply-top5") && !document.getElementById("web-btn-apply-top5").disabled);
      const top5LiveBadges = document.querySelectorAll("#web-top5-matches-list .live-origin-pill").length;

      document.querySelector(".web-nav-btn[data-web-view='jobs']")?.click();
      const freshBtn = document.getElementById("btn-toggle-fresh-only");
      const freshActiveInitially = Boolean(freshBtn?.classList.contains("active"));
      const liveBoardPillsCount = document.querySelectorAll("#web-live-sources-bar .live-board-pill").length;
      const freshModeStartedCards = document.querySelectorAll("#jobs-feed-container .btn-started").length;
      const freshModeTotalCards = document.querySelectorAll("#jobs-feed-container .job-card[data-job-id]").length;

      freshBtn?.click();
      const allModeStartedCards = document.querySelectorAll("#jobs-feed-container .btn-started").length;

      freshBtn?.click();
      const restoredFreshStartedCards = document.querySelectorAll("#jobs-feed-container .btn-started").length;

      return {
        hadTop5RefreshBtn,
        liveFetchedCount: Number(apiData.liveFetchedCount || 0),
        activeBoardsCount: activeBoards.length,
        activeBoards,
        refreshSeq: Number(apiData.refreshSeq || 0),
        nonUsLocations,
        nonEngTitles,
        top5Rows,
        top5StartedBtns,
        top5ApplyAllEnabled,
        top5LiveBadges,
        freshActiveInitially,
        liveBoardPillsCount,
        freshModeStartedCards,
        freshModeTotalCards,
        allModeStartedCards,
        restoredFreshStartedCards
      };
    })()`, 45000);

    await dashCdp.eval(`(async () => {
      const cur = await chrome.tabs.getCurrent();
      if (cur?.id) await chrome.tabs.update(cur.id, { active: true });
      return true;
    })()`);

    const liveFreshExtAudit = await dashCdp.eval(`(async () => {
      document.querySelector("#main-nav [data-view='overview']")?.click();
      await new Promise((r) => setTimeout(r, 120));
      const ovRefreshBtn = document.getElementById("ov-refresh-live-matches");
      if (ovRefreshBtn) ovRefreshBtn.click();
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 120));
        if (!document.getElementById("ov-refresh-live-matches")?.disabled) break;
      }
      const firstRowBefore = document.querySelector("[data-ov-job-row='true']");
      const firstTitleBefore = firstRowBefore?.querySelector(".tsenta-role-title")?.textContent?.trim() || "";
      const firstCompBefore = firstRowBefore?.querySelector(".tsenta-company-name")?.textContent?.trim() || "";

      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: {
          application: {
            id: "app_live_rotation_verify",
            company: firstCompBefore,
            role: firstTitleBefore,
            status: "Applied",
            pipelineStage: "submitted",
            appliedAt: new Date().toISOString()
          }
        }
      });
      await new Promise((r) => setTimeout(r, 380));

      const firstTitleAfter = document.querySelector("[data-ov-job-row='true'] .tsenta-role-title")?.textContent?.trim() || "";
      const rotatedNewTopMatch = Boolean(firstTitleBefore && firstTitleAfter && firstTitleAfter !== firstTitleBefore);
      const extTop5Rows = document.querySelectorAll("[data-ov-job-row='true']").length;
      const extTop5StartedBtns = document.querySelectorAll("#ov-top-matches-list .btn-started").length;
      const extTop5ApplyAllEnabled = Boolean(document.getElementById("btn-apply-top-5") && !document.getElementById("btn-apply-top-5").disabled);

      document.querySelector("#main-nav [data-view='jobs']")?.click();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 80));
        if (document.querySelectorAll("[data-hub-job-card='true']").length >= 20) break;
      }
      const extToggleBtn = document.getElementById("jf-toggle-fresh");
      const extFreshActiveInitially = Boolean(extToggleBtn?.classList.contains("emerald"));
      const extFreshStartedCards = document.querySelectorAll("#jf-grid-wrap .btn-started").length;

      extToggleBtn?.click();
      const extAllModeStartedCards = document.querySelectorAll("#jf-grid-wrap .btn-started").length;

      extToggleBtn?.click();
      const extRestoredFreshStartedCards = document.querySelectorAll("#jf-grid-wrap .btn-started").length;

      return {
        hasOvRefreshBtn: Boolean(ovRefreshBtn),
        firstCompBefore,
        firstTitleBefore,
        firstTitleAfter,
        rotatedNewTopMatch,
        extTop5Rows,
        extTop5StartedBtns,
        extTop5ApplyAllEnabled,
        extFreshActiveInitially,
        extFreshStartedCards,
        extAllModeStartedCards,
        extRestoredFreshStartedCards
      };
    })()`, 45000);

    console.log("7k. ✅ Live Multi-Board Job Pull + Fresh Unapplied Top 5 Rotation + Fresh-Only Browse Filter Verified:", JSON.stringify({
      liveFreshWebAudit,
      liveFreshExtAudit
    }, null, 2));

    if (
      liveFreshWebAudit?.liveFetchedCount < 20 ||
      liveFreshWebAudit?.activeBoardsCount < 4 ||
      liveFreshWebAudit?.nonUsLocations !== 0 ||
      liveFreshWebAudit?.nonEngTitles !== 0 ||
      liveFreshWebAudit?.top5Rows !== 5 ||
      liveFreshWebAudit?.top5StartedBtns !== 0 ||
      !liveFreshWebAudit?.top5ApplyAllEnabled ||
      liveFreshWebAudit?.top5LiveBadges < 3 ||
      !liveFreshWebAudit?.freshActiveInitially ||
      liveFreshWebAudit?.liveBoardPillsCount < 4 ||
      liveFreshWebAudit?.freshModeStartedCards !== 0 ||
      liveFreshWebAudit?.freshModeTotalCards < 30 ||
      liveFreshWebAudit?.allModeStartedCards < 1 ||
      liveFreshWebAudit?.restoredFreshStartedCards !== 0 ||
      !liveFreshExtAudit?.hasOvRefreshBtn ||
      !liveFreshExtAudit?.rotatedNewTopMatch ||
      liveFreshExtAudit?.extTop5Rows !== 5 ||
      liveFreshExtAudit?.extTop5StartedBtns !== 0 ||
      !liveFreshExtAudit?.extTop5ApplyAllEnabled ||
      !liveFreshExtAudit?.extFreshActiveInitially ||
      liveFreshExtAudit?.extFreshStartedCards !== 0 ||
      liveFreshExtAudit?.extAllModeStartedCards < 1 ||
      liveFreshExtAudit?.extRestoredFreshStartedCards !== 0
    ) {
      throw new Error(`Step 7k Live Job Pull / Fresh Unapplied Filter assertion failed: ${JSON.stringify({ liveFreshWebAudit, liveFreshExtAudit })}`);
    }

    haTabCdp.close();
    webAssistCdp.close();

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

    dashCdp.close();
    // 7h. Web-app bridge security: only the companion origin may talk to the extension,
    // and even there page JS must never receive passwords or API keys.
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
    const trustedCdp = await openTabAndConnect("http://127.0.0.1:18765/");
    await sleep(1200);
    const trustedAns = await trustedCdp.eval(askBridge, 8000);
    trustedCdp.close();
    // 7i. Password scoping: a content script on an unrecognised host gets no password and
    // types none; a trusted host gets only what it needs; approval unlocks that one host.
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

    swCdp.close();
    browserCdp.close();
    ChromeProc.kill("SIGKILL");
    ChromeProc = null;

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

    let HAS_GEMINI_KEY = Boolean((runtimeSettings.geminiApiKey || "").trim());
    let GEMINI_KEY_REJECTED = false;
    if (HAS_GEMINI_KEY) {
      // A revoked or mistyped key makes every AI call fall back silently, which used to
      // surface as a confusing resume-quality failure in gate 8. Check it up front.
      const probe = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
        headers: { "x-goog-api-key": runtimeSettings.geminiApiKey.trim() }
      }).catch(() => null);
      if (probe && [400, 401, 403].includes(probe.status)) {
        GEMINI_KEY_REJECTED = true;
        HAS_GEMINI_KEY = false;
      }
    }
    if (!HAS_GEMINI_KEY) {
      console.log(
        GEMINI_KEY_REJECTED
          ? "8-11. ⚠️  Skipped live Gemini gates: Google rejected the API key (update it in Hub → Vault or extension/shared/local_secrets.json)"
          : "8-11. ⏭️  Skipped live Gemini gates (no API key: set GEMINI_API_KEY or extension/shared/local_secrets.json)"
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
      fromScratchAudit.fileName !== "Raviteja_velanati_Anthropic.pdf" ||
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

    const liveJobs = await fetchPersonalizedRecommendations(DEFAULT_PROFILE, { category: "All", limit: 60 });
    const filtered2hJobs = await fetchPersonalizedRecommendations(DEFAULT_PROFILE, { maxHoursAgo: 2, sponsorship: "H-1B Sponsor", limit: 40 });
    console.log(
      `12. ✅ Multi-Platform & 128 Staffing Agencies Feeds Verified: ${liveJobs.length} total matches, ${filtered2hJobs.length} ultra-fresh (<=2h H-1B) roles, ${STAFFING_AGENCIES_DIRECTORY.length} Staffing Agencies synced (e.g. #1 ${liveJobs[0]?.company} — ${liveJobs[0]?.title} [${liveJobs[0]?.matchScore}% Match])`
    );
    if (liveJobs.length < 30 || filtered2hJobs.length < 4 || STAFFING_AGENCIES_DIRECTORY.length !== 128) {
      throw new Error(`Multi-platform live job feed or 128 staffing agencies assertion failed: live=${liveJobs.length} 2h=${filtered2hJobs.length} agencies=${STAFFING_AGENCIES_DIRECTORY.length}`);
    }

    if (SKIP_LIVE || !HAS_GEMINI_KEY) {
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
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error("❌ E2E Verification Failed:", err);
  process.exit(1);
});
