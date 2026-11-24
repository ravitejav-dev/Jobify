#!/usr/bin/env node
// Read-only live iCIMS verification check:
// - Launches Chrome with the unpacked extension in an isolated temp profile
// - Keeps autoSubmitEnabled: false and tailoringDryRun: true
// - Aborts every non-GET HTTP(S) request and any Gemini API request via CDP Fetch.enable
// - Never types into fields, never triggers autofill, and never clicks submit
// - Navigates via GET to the target iCIMS /job and /login pages, waits for #icims_content_iframe,
//   and records GET_PAGE_CONTEXT, ANALYZE_JOB_PAGE, TAILOR_RESUME, and inspectAutonomousScreenState.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const USER_DATA_DIR = path.join(ROOT, ".tmp_chrome_icims_ro");
const CDP_PORT = Number(process.env.JOBIFY_ICIMS_CDP_PORT || 9341);
const TARGET_JOB_URL =
  process.argv[2] || "https://careers-americas.icims.com/jobs/25561/full-stack-software-engineer/job";
const TARGET_LOGIN_URL = /\/job(?:\?.*)?$/i.test(TARGET_JOB_URL)
  ? TARGET_JOB_URL.replace(/\/job(?:\?.*)?$/i, "/login")
  : TARGET_JOB_URL;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium"
].filter(Boolean);
const CHROME_BIN = CHROME_CANDIDATES.find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method) {
        const fns = this.listeners.get(msg.method) || [];
        for (const fn of fns) {
          try {
            fn(msg.params || {}, msg.sessionId || null);
          } catch (_) {}
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}, timeoutMs = 20000, sessionId = null) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      const frame = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(frame));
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
  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

async function installReadOnlyFetchGuard(cdp, label, blockedLog, geminiLog, sessionId = null) {
  await cdp.send(
    "Fetch.enable",
    {
      patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }]
    },
    10000,
    sessionId
  );
  cdp.on("Fetch.requestPaused", (params, evtSessionId) => {
    const activeSid = evtSessionId || null;
    if ((sessionId || null) !== activeSid) return;
    const req = params.request || {};
    const method = String(req.method || "GET").toUpperCase();
    const url = String(req.url || "");
    const isGemini = /generativelanguage\.googleapis\.com/i.test(url);
    if (method !== "GET" || isGemini) {
      if (isGemini) geminiLog.push({ target: label, method, url });
      else blockedLog.push({ target: label, method, url });
      cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, 5000, activeSid).catch(() => {});
      return;
    }
    cdp.send("Fetch.continueRequest", { requestId: params.requestId }, 5000, activeSid).catch(() => {});
  });
}

async function waitForIcimsReady(pageCdp, expectedUrlPart, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await pageCdp
      .eval(`(() => {
        const iframe = document.querySelector('#icims_content_iframe, iframe[src*="icims" i]');
        let childReady = null;
        let childLen = 0;
        let childHref = "";
        if (iframe) {
          try {
            const cd = iframe.contentDocument;
            childReady = cd?.readyState || null;
            childLen = (cd?.body?.innerText || "").trim().length;
            childHref = cd?.location?.href || "";
          } catch (e) {
            childReady = "cross-origin";
          }
        }
        return {
          href: location.href,
          ready: document.readyState,
          hasIframe: Boolean(iframe),
          iframeSrc: iframe?.getAttribute("src") || "",
          childReady,
          childLen,
          childHref,
          topLen: (document.body?.innerText || "").trim().length
        };
      })()`)
      .catch(() => null);
    const iframeReady =
      !st?.hasIframe ||
      st.childReady === "cross-origin" ||
      (st.childReady === "complete" && st.childHref && st.childHref !== "about:blank" && st.childLen > 80);
    if (st && st.ready === "complete" && st.href.includes(expectedUrlPart) && iframeReady) {
      await sleep(900);
      return st;
    }
    await sleep(350);
  }
  return await pageCdp
    .eval(`(() => {
      const iframe = document.querySelector('#icims_content_iframe');
      let childHref = "";
      let childLen = 0;
      try {
        childHref = iframe?.contentDocument?.location?.href || "";
        childLen = (iframe?.contentDocument?.body?.innerText || "").trim().length;
      } catch (_) {}
      return { href: location.href, ready: document.readyState, hasIframe: Boolean(iframe), iframeSrc: iframe?.getAttribute("src") || "", childHref, childLen };
    })()`)
    .catch(() => ({}));
}

async function waitForPageContext(swCdp, tabId, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await swCdp
      .eval(`chrome.tabs.sendMessage(${tabId}, { type: "GET_PAGE_CONTEXT" }).catch(() => null)`)
      .catch(() => null);
    if (res?.ok && res.pageMeta) return res;
    await sleep(350);
  }
  return null;
}

async function main() {
  if (!CHROME_BIN) {
    throw new Error(`Google Chrome not found. Tried: ${CHROME_CANDIDATES.join(", ")}`);
  }
  fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });

  let chromeProc = null;
  const blockedNonGetRequests = [];
  const blockedGeminiRequests = [];

  try {
    chromeProc = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-dev-shm-usage",
        "--enable-unsafe-extension-debugging",
        `--user-data-dir=${USER_DATA_DIR}`,
        `--remote-debugging-port=${CDP_PORT}`,
        "--window-size=1440,960",
        "about:blank"
      ],
      { stdio: "pipe" }
    );

    let browserInfo = null;
    for (let i = 0; i < 25; i++) {
      await sleep(350);
      try {
        browserInfo = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
        if (browserInfo?.webSocketDebuggerUrl) break;
      } catch (_) {}
    }
    if (!browserInfo?.webSocketDebuggerUrl) {
      throw new Error("Chrome DevTools endpoint failed to start.");
    }

    const browserCdp = new CDPClient(browserInfo.webSocketDebuggerUrl);
    await browserCdp.connect();
    const unpackedRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
    const extId = unpackedRes.id;

    let swTarget = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
      swTarget = targets.find((t) => t.type === "service_worker" && t.url.includes(`${extId}/background/service_worker.js`));
      if (swTarget) break;
    }
    if (!swTarget) throw new Error("Jobify MV3 Service Worker did not start.");

    const swCdp = new CDPClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();
    await installReadOnlyFetchGuard(swCdp, "service_worker", blockedNonGetRequests, blockedGeminiRequests);

    // Wait for initial storage initialization, then lock read-only safety settings
    await swCdp.eval(`
      (async () => {
        for (let i = 0; i < 20; i++) {
          const r = await chrome.storage.local.get("jobify_settings");
          if (r.jobify_settings) {
            await chrome.storage.local.set({
              jobify_settings: {
                ...r.jobify_settings,
                autoSubmitEnabled: false,
                tailoringDryRun: true,
                autopilotMode: "assist"
              }
            });
            return true;
          }
          await new Promise((res) => setTimeout(res, 200));
        }
        throw new Error("jobify_settings failed to initialize");
      })()
    `);

    // Open extension dashboard for sending ANALYZE_JOB_PAGE / TAILOR_RESUME as trusted extension page
    const dashTab = await swCdp.eval(`chrome.tabs.create({ url: "chrome-extension://${extId}/dashboard/dashboard.html", active: false })`);
    let dashTarget = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
      dashTarget = list.find((t) => t.type === "page" && t.url.includes(`${extId}/dashboard/dashboard.html`));
      if (dashTarget?.webSocketDebuggerUrl) break;
    }
    if (!dashTarget) throw new Error("Dashboard tab did not open.");
    const dashCdp = new CDPClient(dashTarget.webSocketDebuggerUrl);
    await dashCdp.connect();
    await sleep(400);

    // Open a blank tab first so Fetch.enable is active BEFORE the first GET request leaves Chrome
    const targetTab = await swCdp.eval(`chrome.tabs.create({ url: "about:blank", active: true })`);
    let pageTarget = null;
    for (let i = 0; i < 20; i++) {
      await sleep(200);
      const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
      pageTarget = list.find((t) => t.type === "page" && t.url === "about:blank");
      if (pageTarget?.webSocketDebuggerUrl) break;
    }
    if (!pageTarget) throw new Error("Target page tab did not appear.");

    const pageCdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send("Page.enable");
    await installReadOnlyFetchGuard(pageCdp, "icims_page", blockedNonGetRequests, blockedGeminiRequests);

    // Also auto-attach Fetch guard to any OOPIF child frame target (e.g. third-party captcha iframe)
    await pageCdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true
    });
    pageCdp.on("Target.attachedToTarget", (p) => {
      if (p?.sessionId && p?.targetInfo?.type === "iframe") {
        installReadOnlyFetchGuard(pageCdp, `iframe:${p.targetInfo.url?.slice(0, 60)}`, blockedNonGetRequests, blockedGeminiRequests, p.sessionId).catch(() => {});
      }
    });

    // 1. Navigate via GET to /job
    await pageCdp.send("Page.navigate", { url: TARGET_JOB_URL });
    const jobDomState = await waitForIcimsReady(pageCdp, "/jobs/");
    const jobPageContext = await waitForPageContext(swCdp, targetTab.id);

    const jobMetaForEval = jobPageContext?.pageMeta || {};
    const analyzeResult = await dashCdp.eval(`
      chrome.runtime.sendMessage({
        type: "ANALYZE_JOB_PAGE",
        payload: { jobMeta: ${JSON.stringify(jobMetaForEval)} }
      })
    `);

    const tailorResultRaw = await dashCdp.eval(
      `chrome.runtime.sendMessage({
        type: "TAILOR_RESUME",
        payload: { jobMeta: ${JSON.stringify(jobMetaForEval)} }
      })`,
      30000
    );
    const tailorResult = tailorResultRaw
      ? {
          ...tailorResultRaw,
          auditRecord: tailorResultRaw.auditRecord
            ? {
                ...tailorResultRaw.auditRecord,
                descriptionSnapshot: `${String(tailorResultRaw.auditRecord.descriptionSnapshot || "").slice(0, 200)}...`
              }
            : undefined,
          record: tailorResultRaw.record
            ? {
                ...tailorResultRaw.record,
                pdfBase64: tailorResultRaw.record.pdfBase64 ? `[omitted ${tailorResultRaw.record.pdfBase64.length} base64 chars]` : null
              }
            : undefined
        }
      : null;

    // 2. Navigate via GET to /login
    await pageCdp.send("Page.navigate", { url: TARGET_LOGIN_URL });
    const loginDomState = await waitForIcimsReady(pageCdp, "/login");
    const loginPageContext = await waitForPageContext(swCdp, targetTab.id);

    const frameScreens = await swCdp.eval(`
      chrome.scripting.executeScript({
        target: { tabId: ${targetTab.id}, allFrames: true },
        func: () => {
          const a = window.__JOBIFY_ADAPTERS__;
          if (!a || typeof a.inspectAutonomousScreenState !== "function") return null;
          const s = a.inspectAutonomousScreenState({}, null);
          return {
            href: location.href,
            isTop: window === window.top,
            isStandaloneAuthWall: s.isStandaloneAuthWall,
            consentRequired: s.consentRequired,
            captchaPresent: s.captchaPresent,
            hardBlocker: s.hardBlocker,
            hasCandidateForm: s.hasCandidateForm,
            authMode: s.authMode,
            passwordCount: s.passwordCount,
            inventory: {
              totalFields: s.inventory?.totalFields || 0,
              emptyRequiredCount: s.inventory?.emptyRequiredCount || 0
            },
            jobMeta: {
              pageType: s.jobMeta?.pageType,
              company: s.jobMeta?.company,
              title: s.jobMeta?.title,
              location: s.jobMeta?.location,
              ats: s.jobMeta?.ats,
              isAuthWall: s.jobMeta?.isAuthWall,
              consentRequired: s.jobMeta?.consentRequired,
              captchaPresent: s.jobMeta?.captchaPresent
            }
          };
        }
      }).catch(() => [])
    `);

    const settingsAfter = await swCdp.eval(`chrome.storage.local.get("jobify_settings").then(r => ({
      autoSubmitEnabled: r.jobify_settings?.autoSubmitEnabled,
      tailoringDryRun: r.jobify_settings?.tailoringDryRun,
      autopilotMode: r.jobify_settings?.autopilotMode
    }))`);

    const report = {
      ok: true,
      mode: "read-only GET inspection (autofill never invoked, submit never clicked)",
      settingsSafety: settingsAfter,
      blockedNonGetRequestsCount: blockedNonGetRequests.length,
      blockedNonGetMethods: [...new Set(blockedNonGetRequests.map((r) => r.method))],
      blockedNonGetSample: blockedNonGetRequests.slice(0, 6).map((r) => ({ target: r.target, method: r.method, url: r.url.slice(0, 140) })),
      blockedGeminiRequestsCount: blockedGeminiRequests.length,
      jobPage: {
        url: TARGET_JOB_URL,
        domState: jobDomState,
        pageContext: jobPageContext
          ? {
              pageMeta: {
                pageType: jobPageContext.pageMeta?.pageType,
                isRelevantPage: jobPageContext.pageMeta?.isRelevantPage,
                hasCandidateForm: jobPageContext.pageMeta?.hasCandidateForm,
                hasEmbeddedAtsIframe: jobPageContext.pageMeta?.hasEmbeddedAtsIframe,
                ats: jobPageContext.pageMeta?.ats,
                company: jobPageContext.pageMeta?.company,
                title: jobPageContext.pageMeta?.title,
                location: jobPageContext.pageMeta?.location,
                descriptionLength: (jobPageContext.pageMeta?.description || "").length,
                descriptionPreview: (jobPageContext.pageMeta?.description || "").slice(0, 280)
              },
              analysis: jobPageContext.analysis
            }
          : null,
        analyzeResult,
        tailorResult
      },
      loginPage: {
        url: TARGET_LOGIN_URL,
        domState: loginDomState,
        pageContext: loginPageContext
          ? {
              pageMeta: {
                pageType: loginPageContext.pageMeta?.pageType,
                isAuthWall: loginPageContext.pageMeta?.isAuthWall,
                hasCandidateForm: loginPageContext.pageMeta?.hasCandidateForm,
                consentRequired: loginPageContext.pageMeta?.consentRequired,
                captchaPresent: loginPageContext.pageMeta?.captchaPresent,
                company: loginPageContext.pageMeta?.company,
                title: loginPageContext.pageMeta?.title,
                descriptionLength: (loginPageContext.pageMeta?.description || "").length
              },
              analysis: loginPageContext.analysis
            }
          : null,
        frameScreens: (frameScreens || []).map((f) => ({ frameId: f.frameId, result: f.result }))
      }
    };

    console.log(JSON.stringify(report, null, 2));

    pageCdp.close();
    dashCdp.close();
    swCdp.close();
    browserCdp.close();
  } finally {
    if (chromeProc) {
      try {
        chromeProc.kill("SIGTERM");
      } catch (_) {}
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2500);
        chromeProc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    try {
      fs.rmSync(USER_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
