import { classifyEmail, matchApplication, trackerUpdateFor } from "../shared/email_classify.js";
import { normalizeAutoConfig, nextRunAt, pickAcrossLanes } from "../shared/auto_lanes.js";
import { noteIgnoredError } from "../shared/diagnostics.js";
// Jobify MV3 Background Service Worker — Autonomous Full Auto-Apply, Dual-Engine Gmail OTP & Multi-Frame Autofill
import {
  STORAGE_KEYS,
  ensureInitialized,
  getAllState,
  updateProfile,
  updateSettings,
  updateCredentials,
  upsertApplication,
  mergeDuplicateApplicationRows,
  deleteApplication,
  upsertSavedAnswer,
  deleteSavedAnswer,
  saveTailoredResume,
  saveCoverLetter,
  saveAuditRecord,
  saveInterviewPrep,
  restoreStateBackup,
  updateAutopilotQueue,
  appendAutopilotLog,
  clearWorkerTabReferences
} from "../shared/storage.js";
import { analyzeJobKeywords, scoreResumeATS, evaluateJobMatch } from "../shared/ats_analyzer.js";
import {
  callGemini,
  generateInterviewPrepWithGemini,
  generateNetworkOutreachWithGemini,
  diagnoseFormErrorsWithGemini,
  onGeminiKeyHealthChange,
  parseJsonResponse,
  testGeminiApiKey
} from "../shared/gemini_client.js";
import { RESUME_PARSE_SYSTEM, buildResumeParsePrompt, parseResumeText, verifyDraftAgainstText } from "../shared/resume_import.js";
import { countPdfPages, verifyTailoredResume } from "../shared/resume_verifier.js";
import {
  loadLocalEvidenceBank,
  resolveRuntimeEvidenceBank,
  loadVerifiedStandardResumePdfBase64,
  runVerifiedTailoringPipeline,
  generateVerifiedCoverLetter,
  answerVerifiedApplicationQuestion,
  evaluateFinalSubmitGate,
  sha256HexFromBase64,
  sha256HexFromText,
  analyzeJobPosting,
  mapRequirementsToEvidence,
  evaluateEligibility,
  isPageTitleNotRole
} from "../shared/verified_tailor.js";
import {
  generateTailoredResumePdf,
  generateCoverLetterPdf,
  formatCompanyResumeFileName,
  buildPureJsResumePdfBase64,
  resumeStyleFrom
} from "../shared/pdf_generator.js";
import { getIgnoredErrors, redactDiagnosticText } from "../shared/diagnostics.js";
import { labelFromJobUrl } from "../shared/job_links.js";
import { answerQuestionsLabel, applicationPatchAfterAnswers } from "./needs_you.js";
import { createRunLedger, jobKeyFromUrl, RUN_LEDGER_KEY } from "../shared/run_ledger.js";
import { DEFAULT_PARALLEL_RUNS, ORPHAN_RUN_MS, RECOVERY_HOLD_TEXT, STALLED_RUN_MS, findStalledRuns, parallelRunsFrom, planRestartRecovery } from "../shared/run_recovery.js";
import { isNonJobPageUrl } from "../shared/page_kind.js";
import { needsYouCount } from "../shared/app_stats.js";
import { answerScope, isLegalQuestion } from "../shared/answer_match.js";
import { buildNetworkCopilotPathways } from "../shared/job_feeds.js";
import { customSourcesFrom, getJobFeed, getRankedJobs, readCachedJobFeed } from "../shared/jobs/store.js";
import { feedSummary, hydrateJob } from "../shared/jobs/pipeline.js";
import { JOB_SOURCES, isAggregatorJob, needsOwnSignIn } from "../shared/jobs/registry.js";
import { canonicalJobUrl, isJobExcluded } from "../shared/jobs/applied_match.js";
import { PORTAL_ACCOUNTS_KEY, applyPortalEvent, forgetPortal, listPortals } from "../shared/portal_accounts.js";
import {
  TRUSTED_ATS_HOST_SUFFIXES,
  hostFromUrl,
  isIdentityProviderUrl,
  isAllowedVerificationLink,
  isPasswordTrustedHost,
  normalizeApprovedHosts,
  scopeCredentialsForHost,
  credentialsForInjection
} from "../shared/trusted_hosts.js";
import { findSubmittedApplication, describeDuplicate, isSubmittedApplication } from "../shared/application_dedupe.js";
import { AI_ANSWER_LOG_KEY, appendAiAnswerEntry, buildAiAnswerEntry, summarizeAiAnswerLog } from "../shared/ai_answer_log.js";

// Keep the last known Gemini key health in storage so the Hub can warn when Google
// rejects the key (AI features otherwise fall back to templates without saying so).
function saveGeminiKeyHealth(state, message = "") {
  return chrome.storage.local
    .set({ [STORAGE_KEYS.GEMINI_KEY_HEALTH]: { state, message, checkedAt: Date.now() } })
    .catch((err) => noteIgnoredError("worker:merged", err));
}
onGeminiKeyHealthChange((health) => saveGeminiKeyHealth(health.state, health.message));

// Explicit key checks always write their verdict; the listener above only fires on changes.
async function checkAndSaveGeminiKey(apiKey, { recordHealth = true } = {}) {
  const res = await testGeminiApiKey(apiKey, { recordHealth });
  if (recordHealth && (res.state === "ok" || res.state === "rejected" || res.state === "missing")) {
    await saveGeminiKeyHealth(res.state === "missing" ? "unknown" : res.state, res.state === "rejected" ? res.message : "");
  }
  return res;
}

// True for the popup, side panel, dashboard and other extension pages; false for
// content scripts running inside web pages (which must never see the full vault).
function isExtensionPageSender(sender) {
  if (!sender?.tab) return true;
  return String(sender.url || "").startsWith(chrome.runtime.getURL(""));
}

// True only for the Jobify Hub web page served by the local companion server (top frame of
// http://127.0.0.1:18765/ or localhost:18765, the same pages the page bridge serves). Chrome sets
// sender.url, so a page can't claim it. Career sites never pass this check.
function isHubWebAppSender(sender) {
  if (!sender?.tab || sender.frameId !== 0) return false;
  try {
    const u = new URL(String(sender.url || ""));
    const onAppPath = u.pathname === "/" || u.pathname.startsWith("/app");
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.port === "18765" && onAppPath;
  } catch {
    return false;
  }
}

let autopilotRunning = false;
// Runs in progress, by run id: { runId, tabId, abort, released }. Up to the "parallel
// applications" setting run at once, each in its own tab of Jobify's background window.
const activeRuns = new Map();
const isAutoApplyRunning = () => activeRuns.size > 0;
const runOnTab = (tabId) => (tabId ? [...activeRuns.values()].find((run) => run.tabId === tabId) || null : null);

// The record a content script's tab belongs to. From a web page the application id is
// only a hint: it must belong to that tab.
function findApplicationForTab(applications, { tabId, tabUrl, applicationId, trustId = false }) {
  const normUrl = (u) => String(u || "").split("#")[0].replace(/\/+$/, "");
  const belongsToTab = (a) =>
    Number(a.workerTabId) === Number(tabId) ||
    Boolean(tabUrl && (normUrl(a.currentTabUrl) === normUrl(tabUrl) || normUrl(a.url) === normUrl(tabUrl)));
  const list = applications || [];
  return (
    list.find((a) => applicationId && a.id === applicationId && (trustId || belongsToTab(a))) ||
    list.find(belongsToTab) ||
    null
  );
}

// Questions are answered in parallel; appends go one at a time so none is lost.
let aiAnswerLogWrites = Promise.resolve();
function recordAiAnswer(entry) {
  aiAnswerLogWrites = aiAnswerLogWrites
    .then(async () => {
      const list = (await chrome.storage.local.get(AI_ANSWER_LOG_KEY))[AI_ANSWER_LOG_KEY] || [];
      await chrome.storage.local.set({ [AI_ANSWER_LOG_KEY]: appendAiAnswerEntry(list, entry) });
    })
    .catch((err) => noteIgnoredError("worker:aiAnswerLog", err));
  return aiAnswerLogWrites;
}

const abortAllRuns = () => activeRuns.forEach((run) => { run.abort = true; });
// Tabs Jobify opened itself for a job. A run looking for the tab its Apply click opened must
// never take one of these (another run's job tab).
const jobifyOpenedTabIds = new Set();
let pendingAutoApplyCount = 0;
let autoApplyQueueGeneration = 0;
// Tabs where RESUME_AUTO_APPLY_AFTER_HUMAN_FIX is clicking Submit right now. A new
// auto-apply run on the same tab waits for it, so the form is never submitted twice.
const humanFixResumeTabs = new Set();
let currentAutoApplyStatus = {
  running: false,
  stage: "idle",
  stepLabel: "Idle",
  detail: "",
  completed: false,
  error: null,
  queuedCount: 0,
  updatedAt: 0
};

const runLedger = createRunLedger();
const CONSENT_CONFIRMATIONS_KEY = "jobify_consent_confirmations";
const recoveryReady = recoverInterruptedAutoApply();
recoveryReady.then(async () => {
  await mergeDuplicateApplicationRows().catch((err) => noteIgnoredError("worker:mergeDuplicateRows", err));
  await releaseStalledRuns();
});

async function getConsentConfirmations() {
  const stored = await chrome.storage.local.get(CONSENT_CONFIRMATIONS_KEY);
  return Array.isArray(stored?.[CONSENT_CONFIRMATIONS_KEY]) ? stored[CONSENT_CONFIRMATIONS_KEY] : [];
}

async function syncConsentConfirmations(tabId) {
  await executeAdapterAcrossTab(tabId, "setConsentConfirmations", [await getConsentConfirmations()], { timeoutMs: 2500 });
}

// Applications run in one minimized "Jobify worker" window, not as tabs in the user's window.
// The window is reused across jobs; Chrome closes it once its last job tab is removed.
// A tab is brought forward only when the user asks (Live tab) or a job needs them.
const WORKER_WINDOW_KEY = "jobify_worker_window_id";

async function workerWindowId() {
  const stored = (await chrome.storage.session.get(WORKER_WINDOW_KEY))?.[WORKER_WINDOW_KEY];
  if (!stored) return null;
  const win = await chrome.windows.get(Number(stored)).catch(() => null);
  return win?.id ?? null;
}

async function openWorkerWindowTab(url) {
  const existing = await workerWindowId();
  if (existing) {
    const tab = await chrome.tabs.create({ windowId: existing, url, active: true }).catch(() => null);
    if (tab) return tab;
  }
  const win = await chrome.windows.create({ url, focused: false, state: "minimized", type: "normal" });
  const tab = win?.tabs?.[0];
  if (tab) await chrome.storage.session.set({ [WORKER_WINDOW_KEY]: win.id });
  return tab || null;
}

async function openJobTab(url, { focus = false } = {}) {
  let tab = null;
  if (focus) tab = await chrome.tabs.create({ url, active: true });
  // Without a window API (or if Chrome refuses the window), fall back to a background tab.
  else tab = (await openWorkerWindowTab(url).catch((err) => noteIgnoredError("worker:openJobTab", err))) || (await chrome.tabs.create({ url, active: false }));
  if (tab?.id) jobifyOpenedTabIds.add(tab.id);
  await rememberJobTab(tab?.id);
  return tab;
}

// Tabs Jobify opened for a job. Only these are ever closed automatically, never tabs the user opened.
const JOB_TABS_KEY = "jobify_job_tab_ids";
async function jobTabIds() {
  const got = await chrome.storage.session?.get(JOB_TABS_KEY).catch(() => ({}));
  return Array.isArray(got?.[JOB_TABS_KEY]) ? got[JOB_TABS_KEY] : [];
}
async function rememberJobTab(id) {
  if (!id || !chrome.storage.session) return;
  const ids = (await jobTabIds()).filter((x) => x !== id).slice(-200);
  await chrome.storage.session.set({ [JOB_TABS_KEY]: [...ids, id] }).catch((err) => noteIgnoredError("worker:rememberJobTab", err));
}

// Once an application is Applied, close the tab Jobify opened for it, wherever the submit happened
// (background run, Answer in the Hub, or the user clicking Submit in a Live tab). Tabs in the
// worker window count as Jobify's too, since that is where portals open their child tabs.
// The short delay lets the confirmation page be read first. Chrome closes the worker window
// by itself once its last tab is gone.
const SUBMITTED_TAB_CLOSE_DELAY_MS = 4000;
async function closeSubmittedJobTabs(oldApps, newApps) {
  const before = new Map((Array.isArray(oldApps) ? oldApps : []).map((a) => [a?.id, a]));
  const isApplied = (a) => a?.status === "Applied" || String(a?.pipelineStage || "").toLowerCase() === "submitted";
  const candidates = new Map();
  for (const app of Array.isArray(newApps) ? newApps : []) {
    const prev = before.get(app?.id);
    if (!isApplied(app) || isApplied(prev)) continue;
    for (const id of [prev?.workerTabId, app?.workerTabId]) if (Number(id)) candidates.set(Number(id), app);
  }
  if (!candidates.size) return;
  // The tab must still show this job's page (or its confirmation), so a tab that moved on, or one
  // holding a different job, is never closed.
  const bare = (u) => String(u || "").split("#")[0].replace(/\/+$/, "");
  const owned = new Set(await jobTabIds());
  const worker = chrome.windows ? await workerWindowId().catch(() => null) : null;
  await new Promise((r) => setTimeout(r, SUBMITTED_TAB_CLOSE_DELAY_MS));
  for (const [id, app] of candidates) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab || (!owned.has(id) && (!worker || tab.windowId !== worker))) continue;
    if (![app.currentTabUrl, app.url].some((u) => u && bare(u) === bare(tab.url))) continue;
    await chrome.tabs.remove(id).catch((err) => noteIgnoredError("worker:closeSubmittedJobTabs", err));
  }
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEYS.APPLICATIONS]) return;
  const { oldValue, newValue } = changes[STORAGE_KEYS.APPLICATIONS];
  closeSubmittedJobTabs(oldValue, newValue).catch((err) => noteIgnoredError("worker:closeSubmittedJobTabs", err));
});

// Bring a tab forward for the user, restoring the worker window if it is minimized.
async function showJobTab(tab) {
  if (!tab?.id) return;
  if (tab.windowId && chrome.windows) {
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    const update = win?.state === "minimized" ? { focused: true, state: "normal" } : { focused: true };
    await chrome.windows.update(tab.windowId, update).catch((err) => noteIgnoredError("worker:showJobTab", err));
  }
  await chrome.tabs.update(tab.id, { active: true }).catch((err) => noteIgnoredError("worker:showJobTab", err));
}

// Jobs from a queue that Chrome cut short (see shared/run_recovery.js).
function runQueuedJob(item) {
  return enqueueAutoApplyTask(async (queueGen) => {
    await runLedger.dequeue(item.id);
    const tab = await openJobTab(item.url, { focus: Boolean(item.active) });
    await waitForTabComplete(tab.id, 18000);
    await ensureTabScripts(tab.id);
    return runFullAutoApplyWorkflow(tab.id, { ...item.options, _fromQueue: true, _queueGen: queueGen, applicationId: item.id, jobMeta: item.jobMeta });
  }, { key: item.url ? `job:${jobKeyFromUrl(item.url)}` : `app:${item.id}` });
}

async function recoverInterruptedAutoApply() {
  try {
    const recovery = await runLedger.recoverAfterRestart();
    const applications = (await getAllState()).applications || [];
    const plan = planRestartRecovery({ applications, ...recovery });
    for (const { app, reason } of plan.hold) {
      await runLedger.dequeue(app.id);
      await upsertApplication({
        id: app.id,
        status: "Needs You",
        pipelineStage: "needs_you",
        stepLabel: `Held: ${reason}`,
        holdReason: reason,
        detail: RECOVERY_HOLD_TEXT[reason]
      });
    }
    for (const { app, item } of plan.resume) {
      await upsertApplication({
        id: app.id,
        status: "In Flight",
        pipelineStage: "in_flight",
        autoResumeCount: (Number(app.autoResumeCount) || 0) + 1,
        stepLabel: "Resumed after browser restart",
        detail: "The browser stopped Jobify before this job was submitted, so it is queued again."
      });
      await runLedger.enqueue(item);
      runQueuedJob(item).catch((err) => noteIgnoredError("worker:autoResume", err));
    }
    const interrupted = recovery.interruptedRuns?.length ? recovery.interruptedRuns : recovery.interruptedRun ? [recovery.interruptedRun] : [];
    for (const run of interrupted) {
      const runKey = run?.url ? jobKeyFromUrl(run.url) : "";
      const planned = [...plan.resume, ...plan.hold].some(({ app }) => app.url && jobKeyFromUrl(app.url) === runKey);
      if (run && !planned) {
        const unconfirmed = recovery.unresolvedSubmissions.some((item) => item.runId === run.runId);
        const detail = unconfirmed
          ? RECOVERY_HOLD_TEXT.submission_unconfirmed
          : "The browser stopped Jobify before this run finished. Review the page, then start it again.";
        if (run.url) await upsertApplication({
          url: run.url,
          company: run.company,
          role: run.title,
          status: "Needs You",
          pipelineStage: "needs_you",
          stepLabel: unconfirmed ? "Held: submission_unconfirmed" : "Held: interrupted_by_restart",
          holdReason: unconfirmed ? "submission_unconfirmed" : "interrupted_by_restart",
          detail
        });
        currentAutoApplyStatus = { ...currentAutoApplyStatus, running: false, stage: "needs_review", stepLabel: "Run interrupted", detail, updatedAt: Date.now() };
        await chrome.storage.local.set({ [STORAGE_KEYS.AUTO_APPLY_SESSION]: currentAutoApplyStatus });
      }
    }
    return recovery;
  } catch (err) {
    noteIgnoredError("worker:recoverInterruptedAutoApply", err);
    return null;
  }
}

// The Jobify icon shows how many applications are waiting on the user, so a stop is never silent
// even with the Hub closed. (The Hub adds a browser notification while it is open.)
function showNeedsYouBadge(applications) {
  const count = needsYouCount(applications);
  Promise.resolve(chrome.action?.setBadgeText?.({ text: count ? String(Math.min(count, 99)) : "" }))
    .then(() => count && chrome.action?.setBadgeBackgroundColor?.({ color: "#d97706" }))
    .catch((err) => noteIgnoredError("worker:needsYouBadge", err));
}
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEYS.APPLICATIONS]) showNeedsYouBadge(changes[STORAGE_KEYS.APPLICATIONS].newValue || []);
});
getAllState().then((all) => showNeedsYouBadge(all.applications || [])).catch((err) => noteIgnoredError("worker:needsYouBadge", err));

// Seconds Jobify worked on a run. A run that spanned longer than a run may take (it sat waiting
// for the user, or the browser slept) has no meaningful work time, so none is recorded.
function activeRunSeconds(startedAtMs) {
  const ms = Date.now() - (startedAtMs || Date.now());
  return ms > STALLED_RUN_MS ? null : Math.max(1, Math.round(ms / 1000));
}

const NOT_A_JOB_PAGE = "This page isn't a job posting. Open the job's application page, then start Jobify there.";

// Rows stuck "applying" whose run died without a browser restart (see findStalledRuns).
async function releaseStalledRuns() {
  try {
    await recoveryReady;
    const ledger = await runLedger.read();
    const applications = (await getAllState()).applications || [];
    const workerIdle = !isAutoApplyRunning() && runPool.running === 0 && !autopilotRunning && pendingAutoApplyCount === 0 && queuedTaskCount === 0 && humanFixResumeTabs.size === 0;
    const maxIdleMs = workerIdle ? ORPHAN_RUN_MS : STALLED_RUN_MS;
    for (const { app, reason } of findStalledRuns({ applications, ...ledger, maxIdleMs })) {
      await upsertApplication({
        id: app.id,
        status: "Needs You",
        pipelineStage: "needs_you",
        stepLabel: `Held: ${reason}`,
        holdReason: reason,
        detail: RECOVERY_HOLD_TEXT[reason]
      });
    }
  } catch (err) {
    noteIgnoredError("worker:releaseStalledRuns", err);
  }
}

// Chrome stops an idle service worker after about 30 seconds, which drops every job still
// waiting in the in-memory chain. A light extension API call keeps it awake until the queue empties.
let queuedTaskCount = 0;
let queueKeepAliveTimer = null;
function holdWorkerAwake(delta) {
  queuedTaskCount = Math.max(0, queuedTaskCount + delta);
  if (queuedTaskCount > 0 && !queueKeepAliveTimer) {
    queueKeepAliveTimer = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo(() => {});
      } catch (err) {
        noteIgnoredError("worker:queueKeepAlive", err);
      }
    }, 20000);
  } else if (queuedTaskCount === 0 && queueKeepAliveTimer) {
    clearInterval(queueKeepAliveTimer);
    queueKeepAliveTimer = null;
  }
}

// The run pool: up to parallelRunLimit applications run at once, the rest wait in order. Two
// tasks with the same key (the same job, or the same tab) never run at the same time.
const runPool = { running: 0, keys: new Set(), waiting: [] };
let parallelRunLimit = DEFAULT_PARALLEL_RUNS;
const runPoolFull = () => runPool.running >= parallelRunLimit;

function pumpRunPool() {
  for (let i = 0; i < runPool.waiting.length && runPool.running < parallelRunLimit; ) {
    const item = runPool.waiting[i];
    if (item.key && runPool.keys.has(item.key)) {
      i++;
      continue;
    }
    runPool.waiting.splice(i, 1);
    runPool.running++;
    if (item.key) runPool.keys.add(item.key);
    Promise.resolve()
      .then(item.run)
      .then(item.resolve, item.reject)
      .finally(() => {
        runPool.running = Math.max(0, runPool.running - 1);
        if (item.key) runPool.keys.delete(item.key);
        pumpRunPool();
      })
      .finally(() => holdWorkerAwake(-1));
  }
  pendingAutoApplyCount = runPool.waiting.length;
}

function enqueueAutoApplyTask(taskFn, { key = "" } = {}) {
  holdWorkerAwake(1);
  const scheduledGen = autoApplyQueueGeneration;
  return new Promise((resolve, reject) => {
    runPool.waiting.push({
      key,
      resolve,
      reject,
      // The task gets the generation it was queued in: a Stop while it is still opening its tab
      // (before the run registers as active) still stops it.
      run: async () => (scheduledGen !== autoApplyQueueGeneration ? { ok: false, aborted: true, error: "Queued Auto-Apply cancelled." } : taskFn(scheduledGen))
    });
    pumpRunPool();
  });
}

// Stop: every waiting job is dropped at once instead of starting and cancelling one by one.
function cancelWaitingRuns() {
  autoApplyQueueGeneration++;
  const dropped = runPool.waiting.splice(0);
  for (const item of dropped) {
    item.resolve({ ok: false, aborted: true, error: "Queued Auto-Apply cancelled." });
    holdWorkerAwake(-1);
  }
  pendingAutoApplyCount = 0;
}

function applyParallelRunSetting(settings) {
  parallelRunLimit = parallelRunsFrom(settings);
  pumpRunPool();
}
getAllState().then((all) => applyParallelRunSetting(all.settings)).catch((err) => noteIgnoredError("worker:parallelRuns", err));
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEYS.SETTINGS]) applyParallelRunSetting(changes[STORAGE_KEYS.SETTINGS].newValue);
});

const recentSpawnedTabs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isLinkedInCompanyOrNonJobUrl(rawUrl = "") {
  const u = String(rawUrl || "").trim();
  if (!u) return false;
  if (/linkedin\.com\/(company|school|in|showcase|feed|pulse|groups|events|learning)\b/i.test(u)) {
    return true;
  }
  // LinkedIn job search, collections and the jobs home are lists, not postings. A posting is
  // /jobs/view/<id or title-slug-id>, or a list with a selected job (currentJobId).
  if (/^https?:\/\/([a-z]+\.)?linkedin\.com\/jobs(\/|\?|$)/i.test(u) && !/\/jobs\/view\/[^/?#]+/i.test(u) && !/currentJobId=\d+/i.test(u)) {
    return true;
  }
  return false;
}

// A LinkedIn company, feed or search page is not a job posting. Jobify does not search LinkedIn
// for one (no LinkedIn scraping) and never guesses a title: the caller reports "not a job link".
// Where "open the Hub" lands for each place the popup, side panel or page widget asks for.
// Unknown names open the Hub's Dashboard.
const HUB_ROUTES = {
  overview: "today",
  today: "today",
  jobs: "jobs",
  autopilot: "queue",
  queue: "queue",
  tracker: "tracker",
  interview: "interview",
  resume: "resume",
  cover: "resume",
  network: "network",
  profile: "profile",
  vault: "profile/logins",
  logins: "profile/logins",
  answers: "profile/answers",
  settings: "settings",
  portals: "portals",
  sources: "sources"
};
function hubRouteFor(tab = "") {
  return HUB_ROUTES[String(tab || "").toLowerCase()] || "today";
}

function resolveSafeLaunchJobUrl(rawUrl = "") {
  const u = String(rawUrl || "").trim();
  return isLinkedInCompanyOrNonJobUrl(u) ? "" : u;
}

chrome.tabs.onCreated.addListener((tab) => {
  const createdUrl = tab.pendingUrl || tab.url || "";
  if (runOnTab(tab.openerTabId) && isLinkedInCompanyOrNonJobUrl(createdUrl)) {
    chrome.tabs.remove(tab.id).catch((err) => noteIgnoredError("worker:merged", err));
    return;
  }
  recentSpawnedTabs.push({
    id: tab.id,
    openerTabId: tab.openerTabId || null,
    url: createdUrl,
    createdAt: Date.now()
  });
  if (recentSpawnedTabs.length > 25) recentSpawnedTabs.shift();
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  jobifyOpenedTabIds.delete(closedTabId);
  const idx = recentSpawnedTabs.findIndex((t) => t.id === closedTabId);
  if (idx >= 0) recentSpawnedTabs.splice(idx, 1);
  clearWorkerTabReferences(closedTabId).catch((err) => noteIgnoredError("worker:merged", err));
});

// Career portals open SSO / "Apply" windows as popups. Allow popups only on known
// ATS hosts, user-approved career sites and the local sandboxes, never browser-wide.
function popupPatternsForHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\*\./, "");
  if (!/^[a-z0-9.-]+$/.test(h)) return [];
  return [`https://*.${h}/*`, `http://*.${h}/*`];
}

async function allowCareerPortalPopups() {
  const popups = chrome.contentSettings?.popups;
  if (!popups) return;
  try {
    let approved = [];
    try {
      const st = await getAllState();
      approved = normalizeApprovedHosts(st?.credentials?.trustedPasswordHosts);
    } catch (err) {
  noteIgnoredError("worker:allowCareerPortalPopups", err);
}
    // Drops every rule this extension set before, including the old browser-wide <all_urls> allow.
    await new Promise((resolve) => popups.clear({}, () => { void chrome.runtime.lastError; resolve(); }));
    const patterns = [
      ...[...TRUSTED_ATS_HOST_SUFFIXES, ...approved].flatMap(popupPatternsForHost),
      "http://127.0.0.1/*",
      "http://localhost/*"
    ];
    for (const primaryPattern of new Set(patterns)) {
      popups.set({ primaryPattern, setting: "allow" }, () => { void chrome.runtime.lastError; });
    }
  } catch (err) {
  noteIgnoredError("worker:allowCareerPortalPopups", err);
}
}
allowCareerPortalPopups();

chrome.runtime.onInstalled.addListener(async () => {
  await ensureInitialized();
  ensureFeedSyncAlarm();
  setTimeout(() => {
    getJobFeed({ forceRefresh: false }).catch((err) => noteIgnoredError("worker:installFeed", err));
  }, 1500);
  allowCareerPortalPopups();
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((err) => noteIgnoredError("worker:allowCareerPortalPopups", err));
  }
  try {
    const tabs = await chrome.tabs.query({ url: chrome.runtime.getManifest().content_scripts[0].matches });
    for (const t of tabs) {
      if (t.id && !/^https:\/\/mail\.google\.com/i.test(t.url || "")) {
        chrome.scripting
          .executeScript({
            target: { tabId: t.id, allFrames: true },
            files: ["content/ats_adapters.js", "content/copilot_widget.js"]
          })
          .catch((err) => noteIgnoredError("worker:allowCareerPortalPopups", err));
      }
    }
  } catch (err) {
  noteIgnoredError("worker:allowCareerPortalPopups", err);
}
});

// ===== Auto Apply: picks fitting jobs from the live feed on a schedule =====
const AUTO_APPLY_CONFIG_KEY = "jobify_auto_apply_config";
const HUB_LISTS_KEY = "jobify_hub_user_lists_v1";

// Applications plus jobs remembered as applied (marked by hand, or kept when the tracker was
// cleared). The duplicate guard checks both, so starting fresh never re-applies to the same job.
async function appliedHistory(applications = []) {
  const lists = (await chrome.storage.local.get(HUB_LISTS_KEY))[HUB_LISTS_KEY] || {};
  const remembered = (lists.manualApplied || [])
    .filter((item) => item && (item.url || item.company) && !(item.fromClear && item.submitted === false))
    .map((item) => ({ id: item.id, url: item.url || "", company: item.company || "", role: item.title || "", status: "Applied", appliedAt: item.appliedAt || item.markedAt || "" }));
  return [...(applications || []), ...remembered];
}
const AUTO_APPLY_ALARM = "jobify_auto_discovery";
const FEED_SYNC_ALARM = "jobify_feed_sync";
const FEED_SYNC_MINUTES = 5;
const DEFAULT_AUTO_APPLY_CONFIG = { enabled: false, minScore: 70, dailyCap: 10, intervalMinutes: 60, filters: {}, lastRun: null };

async function ensureFeedSyncAlarm() {
  try {
    const existing = await chrome.alarms?.get?.(FEED_SYNC_ALARM);
    // Older installs had a 12-minute alarm; replace it with the current period.
    if (existing && existing.periodInMinutes !== FEED_SYNC_MINUTES) await chrome.alarms.clear(FEED_SYNC_ALARM);
    if (!existing || existing.periodInMinutes !== FEED_SYNC_MINUTES) {
      await chrome.alarms?.create?.(FEED_SYNC_ALARM, { delayInMinutes: 1, periodInMinutes: FEED_SYNC_MINUTES });
    }
  } catch (err) {
    noteIgnoredError("worker:ensureFeedSyncAlarm", err);
  }
}
ensureFeedSyncAlarm();

chrome.runtime.onStartup?.addListener(() => {
  ensureFeedSyncAlarm();
  getJobFeed().catch((err) => noteIgnoredError("worker:startupFeed", err));
});

// New postings: after each background sync, Auto Apply runs at once when the feed gained jobs
// (if it's on and "apply to new matches" is set), instead of waiting for its next run time.
// Stop means stop: flag every run, drop the queue, halt fills already running inside pages
// (the worker only checks between steps), and turn off scheduled Auto Apply and Autopilot so
// nothing starts again a minute later. The user turns Auto Apply back on in the Hub.
async function stopEverything() {
  autopilotRunning = false;
  abortAllRuns();
  cancelWaitingRuns();
  await runLedger.clearQueue();
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(
    tabs.map((tab) => (tab.id ? chrome.tabs.sendMessage(tab.id, { type: "JOBIFY_STOP_NOW" }).catch(() => null) : null))
  );
  await chrome.alarms.clear("jobify_autopilot_schedule");
  await chrome.alarms.clear(AUTO_APPLY_ALARM);
  const config = await getAutoApplyConfig();
  const autoApplyPaused = Boolean(config.enabled);
  if (autoApplyPaused) {
    await chrome.storage.local.set({ [AUTO_APPLY_CONFIG_KEY]: { ...config, enabled: false, nextRunAt: null } });
  }
  if (currentAutoApplyStatus?.running) {
    currentAutoApplyStatus = { ...currentAutoApplyStatus, running: false, stage: "idle", stepLabel: "Stopped by you", detail: "", updatedAt: Date.now() };
  }
  return { ok: true, stopping: true, autoApplyPaused };
}

async function syncFeedAndApplyNewMatches() {
  const before = new Set(((await readCachedJobFeed())?.jobs || []).map((j) => j.id));
  const { feed } = await getJobFeed({ forceRefresh: true });
  const fresh = (feed?.jobs || []).filter((j) => before.size && !before.has(j.id));
  if (!fresh.length) return { newJobs: 0 };
  await chrome.storage.local.set({ jobify_new_job_ids: { at: new Date().toISOString(), ids: fresh.map((j) => j.id).slice(0, 500) } });
  const config = await getAutoApplyConfig();
  if (config.enabled && config.applyOnNewMatches) await runAutoApplyDiscovery();
  return { newJobs: fresh.length };
}

// ===== Inbox: recent job-search email from Gmail (read-only, via the local companion server) =====
const INBOX_KEY = "jobify_inbox_v1";
const INBOX_SYNC_MINUTES = 60;

async function syncInbox({ days = 45 } = {}) {
  const state = await getAllState();
  const email = state.credentials?.portalEmail;
  const appPassword = state.credentials?.gmailAppPassword;
  if (!email || !appPassword) return { ok: false, error: "Add your Gmail address and app password in Profile → Portal logins to read your inbox." };
  const companionUrl = state.settings?.companionServerUrl || "http://127.0.0.1:18765";
  let data;
  try {
    const resp = await fetch(`${companionUrl}/api/imap-inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, appPassword, days, limit: 200 }),
      signal: AbortSignal.timeout(90000)
    });
    data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok) return { ok: false, error: data?.error || `The local server could not read Gmail (HTTP ${resp.status}).` };
  } catch (err) {
    return { ok: false, error: "The local Jobify server isn't running, so Gmail can't be read. Start backend/server.py." };
  }
  const stored = (await chrome.storage.local.get(INBOX_KEY))[INBOX_KEY] || {};
  const readIds = new Set(stored.readIds || []);
  const applications = state.applications || [];
  const messages = [];
  let moved = 0;
  for (const m of data.messages || []) {
    const category = classifyEmail(m);
    if (!category) continue;
    const app = matchApplication(m, applications);
    const update = app ? trackerUpdateFor(category, app, m.date) : null;
    if (update) {
      await upsertApplication({ id: app.id, ...update, stepLabel: `${category} email: ${String(m.subject || "").slice(0, 80)}` });
      Object.assign(app, update);
      moved += 1;
    }
    const alertJobs = (Array.isArray(m.alertJobs) ? m.alertJobs : []).filter((j) => /^\d{6,12}$/.test(String(j?.jobId || "")) && j.title).slice(0, 40)
      .map((j) => ({ jobId: String(j.jobId), title: String(j.title).slice(0, 160), company: String(j.company || "").slice(0, 120), location: String(j.location || "").slice(0, 120), url: `https://www.linkedin.com/jobs/view/${j.jobId}/`, receivedAt: m.date || null }));
    messages.push({ id: m.id, from: m.from, subject: m.subject, date: m.date, snippet: String(m.snippet || "").slice(0, 280), body: String(m.body || "").slice(0, 3000), category, appId: app?.id || null, company: app?.company || "", alertJobs });
  }
  messages.sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0));
  // Jobs from LinkedIn job-alert emails, newest first, one entry per LinkedIn job id. Earlier ones
  // are kept so a job doesn't vanish when its email ages out of the read window.
  const alertById = new Map();
  for (const job of [...messages.flatMap((m) => m.alertJobs || []), ...(stored.alertJobs || [])]) {
    if (!alertById.has(job.jobId)) alertById.set(job.jobId, job);
  }
  const alertJobs = [...alertById.values()].sort((a, b) => Date.parse(b.receivedAt || 0) - Date.parse(a.receivedAt || 0)).slice(0, 300);
  const inbox = { syncedAt: new Date().toISOString(), messages: messages.slice(0, 300), readIds: [...readIds].filter((id) => messages.some((m) => m.id === id)), alertJobs };
  await chrome.storage.local.set({ [INBOX_KEY]: inbox });
  return { ok: true, inbox, moved };
}

async function getAutoApplyConfig() {
  const stored = (await chrome.storage.local.get(AUTO_APPLY_CONFIG_KEY))[AUTO_APPLY_CONFIG_KEY];
  return normalizeAutoConfig({ ...DEFAULT_AUTO_APPLY_CONFIG, ...(stored || {}) });
}

// With run times set, one alarm fires at the next run time and is set again after each run.
// Without them, Auto Apply checks on its interval.
async function scheduleAutoApply(config) {
  await chrome.alarms.clear(AUTO_APPLY_ALARM);
  if (!config.enabled) return null;
  const next = nextRunAt(config.runHours || []);
  if (next) {
    await chrome.alarms.create(AUTO_APPLY_ALARM, { when: next.getTime() });
    return next.toISOString();
  }
  await chrome.alarms.create(AUTO_APPLY_ALARM, { delayInMinutes: 1, periodInMinutes: Math.max(15, Number(config.intervalMinutes) || 60) });
  return null;
}

function launchJobInBackground(job, appId, resumeFocus = "") {
  return enqueueAutoApplyTask(async (queueGen) => {
    await runLedger.dequeue(appId);
    const latest = await getAllState();
    const tab = await openJobTab(job.url);
    try {
      await waitForTabComplete(tab.id, 18000);
      await ensureTabScripts(tab.id);
      const out = await runFullAutoApplyWorkflow(tab.id, {
        _fromQueue: true,
        _queueGen: queueGen,
        silentBackground: true,
        manualApply: false,
        applicationId: appId,
        resumeFocus,
        autoSubmit: latest.settings?.tailoringDryRun === false && latest.settings?.autoSubmitEnabled !== false,
        tailorResume: true,
        jobMeta: { company: job.company, title: job.title, location: job.location, ats: job.ats, url: job.url, description: job.description, matchScore: job.matchScore ?? null }
      });
      if (!out?.blockedByCaptcha && !out?.pausedForOtp) chrome.tabs.remove(out?.tabId || tab.id).catch((err) => noteIgnoredError("worker:launchJobInBackground", err));
      return out;
    } catch (err) {
      await upsertApplication({ id: appId, status: "Failed", pipelineStage: "failed", stepLabel: "Failed", detail: err?.message || "The job page could not be opened." });
      chrome.tabs.remove(tab.id).catch((closeErr) => noteIgnoredError("worker:launchJobInBackground", closeErr));
      return { ok: false, error: err?.message };
    }
  }, { key: `job:${jobKeyFromUrl(job.url)}` });
}

async function runAutoApplyDiscovery({ manual = false } = {}) {
  const config = await getAutoApplyConfig();
  if (!config.enabled && !manual) return { queued: 0, reason: "Auto Apply is off." };
  const state = await getAllState();
  const lists = (await chrome.storage.local.get(HUB_LISTS_KEY))[HUB_LISTS_KEY] || {};
  const evidenceBank = resolveRuntimeEvidenceBank(await loadLocalEvidenceBank(), state);
  // Interview hold: no new auto applications at a company where an application is in interviews or has an offer.
  const companyKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const interviewing = new Set((state.applications || []).filter((app) => /interview|screen|final round|assessment|offer/i.test(`${app.status || ""} ${app.pipelineStage || ""}`)).map((app) => companyKey(app.company)).filter(Boolean));
  const usable = (job) =>
    !interviewing.has(companyKey(job.company)) &&
    !isAggregatorJob(job) && !needsOwnSignIn(job) && !job.match?.blockers?.length &&
    !isJobExcluded(job, { applications: state.applications || [], manualApplied: lists.manualApplied || [], hiddenIds: lists.hiddenIds || [], hiddenCompanies: lists.hiddenCompanies || [] }).excluded;
  const jobsByLane = [];
  let considered = 0;
  for (const lane of config.lanes.filter((l) => l.enabled)) {
    const { jobs } = await getRankedJobs(state.profile, { ...(lane.filters || {}), limit: 400 }, evidenceBank);
    considered += jobs.length;
    jobsByLane.push({ lane, jobs: jobs.filter(usable) });
  }
  const today = new Date().toDateString();
  const usedToday = (state.applications || []).filter((app) => app.autoDiscovered && new Date(app.createdAt || 0).toDateString() === today).length;
  const room = Math.max(0, Number(config.dailyCap) - usedToday);
  const picked = pickAcrossLanes(jobsByLane, room);
  const picks = picked.map((p) => p.job);
  for (const { job, lane } of picked) {
    const app = await upsertApplication({ company: job.company, role: job.title, location: job.location, ats: job.ats, url: job.url, status: "In Flight", pipelineStage: "in_flight", stepLabel: "Queued by Auto Apply", detail: `Picked automatically by the ${lane.name} lane: ${job.matchScore}% evidence match.`, matchScore: job.matchScore, autoDiscovered: true, autoLane: lane.name });
    await runLedger.enqueue({ id: app.id, url: job.url, jobMeta: { company: job.company, title: job.title, url: job.url }, options: lane.resumeFocus ? { resumeFocus: lane.resumeFocus } : {} });
    launchJobInBackground(job, app.id, lane.resumeFocus || "").catch((err) => noteIgnoredError("worker:runAutoApplyDiscovery", err));
  }
  const lastRun = { at: new Date().toISOString(), considered, queued: picks.length, lanes: Object.fromEntries(config.lanes.map((l) => [l.name, picked.filter((p) => p.lane.id === l.id).length])), usedToday: usedToday + picks.length, reason: picks.length ? "" : room ? "No unapplied jobs met the match threshold." : "Daily limit reached." };
  const nextRun = !manual && config.runHours?.length ? await scheduleAutoApply(config) : config.nextRunAt || null;
  await chrome.storage.local.set({ [AUTO_APPLY_CONFIG_KEY]: { ...config, lastRun, nextRunAt: nextRun } });
  return lastRun;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === FEED_SYNC_ALARM) {
    releaseStalledRuns();
    syncFeedAndApplyNewMatches().catch((err) => noteIgnoredError("worker:feedSyncAlarm", err));
    // The inbox follows the same alarm, at most once an hour, and only once Gmail is connected.
    chrome.storage.local.get(INBOX_KEY).then(async (got) => {
      const last = Date.parse(got?.[INBOX_KEY]?.syncedAt || "") || 0;
      const creds = (await getAllState()).credentials || {};
      if (creds.gmailAppPassword && Date.now() - last > INBOX_SYNC_MINUTES * 60000) await syncInbox();
    }).catch((err) => noteIgnoredError("worker:inboxSync", err));
    return;
  }
  if (alarm.name === AUTO_APPLY_ALARM) {
    runAutoApplyDiscovery().catch((err) => noteIgnoredError("worker:autoApplyAlarm", err));
    return;
  }
  if (alarm.name === "jobify_autopilot_schedule") {
    await appendAutopilotLog("Scheduled Autopilot alarm triggered — processing queue.", "info");
    runAutopilotQueue().catch((err) => appendAutopilotLog(`Autopilot error: ${err.message}`, "error"));
  }
});

async function broadcastAutoApplyProgress(tabId, patch) {
  currentAutoApplyStatus = {
    ...currentAutoApplyStatus,
    ...patch,
    // One run finishing doesn't mean Jobify stopped while others are still going.
    ...(patch?.running === false && activeRuns.size > 1 ? { running: true } : {}),
    activeRunCount: activeRuns.size,
    queuedCount: pendingAutoApplyCount,
    tabId: tabId || currentAutoApplyStatus.tabId || null,
    updatedAt: Date.now()
  };
  try {
    await chrome.storage.local.set({ [STORAGE_KEYS.AUTO_APPLY_SESSION]: currentAutoApplyStatus });
  } catch (err) {
  noteIgnoredError("worker:broadcastAutoApplyProgress", err);
}
  if (tabId) {
    chrome.tabs
      .sendMessage(tabId, { type: "AUTO_APPLY_PROGRESS", payload: currentAutoApplyStatus })
      .catch((err) => noteIgnoredError("worker:broadcastAutoApplyProgress", err));
  }
  try {
    const webTabs = await chrome.tabs.query({
      url: ["http://127.0.0.1:18765/*", "http://localhost:18765/*"]
    });
    for (const wt of webTabs || []) {
      if (wt.id && wt.id !== tabId) {
        chrome.tabs
          .sendMessage(wt.id, { type: "AUTO_APPLY_PROGRESS", payload: currentAutoApplyStatus })
          .catch((err) => noteIgnoredError("worker:broadcastAutoApplyProgress", err));
      }
    }
  } catch (err) {
  noteIgnoredError("worker:broadcastAutoApplyProgress", err);
}
}

async function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function getResumePdfPayload(variantOrId, state, companyName = "") {
  const personal = state?.profile?.personal || null;
  if (variantOrId && variantOrId.startsWith("tr_")) {
    const tr = (state.tailoredResumes || []).find((r) => r.id === variantOrId);
    if (!tr?.pdfBase64 || tr?.verification?.passed !== true || countPdfPages(tr.pdfBase64) !== 1) {
      throw new Error("Refusing unverified or multi-page tailored resume PDF.");
    }
    return {
      fileName: formatCompanyResumeFileName(companyName || tr.company, "Resume", personal),
      mimeType: "application/pdf",
      base64: tr.pdfBase64
    };
  }

  // Standard resume is the ONLY allowed non-tailored PDF, strictly gated by SHA-256 hash.
  const evidenceBank = await loadLocalEvidenceBank();
  const expectedSha = evidenceBank?.standardResume?.sha256;
  const base64 = await loadVerifiedStandardResumePdfBase64(evidenceBank);
  if (!base64 || !expectedSha) {
    throw new Error("Verified standard resume or expected SHA-256 missing.");
  }
  const actualSha = await sha256HexFromBase64(base64);
  if (actualSha !== expectedSha || countPdfPages(base64) !== 1) {
    throw new Error("Verified standard resume integrity check (SHA-256 / 1-page) failed.");
  }
  return {
    fileName: formatCompanyResumeFileName(companyName, "AI_Engineer_Resume", personal),
    mimeType: "application/pdf",
    base64
  };
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === "complete") {
        setTimeout(done, 900);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t?.status === "complete") {
          setTimeout(done, 700);
        }
      })
      .catch(() => done());
    setTimeout(done, timeoutMs);
  });
}

function withTimeout(promise, timeoutMs, fallbackValue = null) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function waitForTabSettle(tabId, minWaitMs = 380, maxWaitMs = 5000) {
  await sleep(Math.min(minWaitMs, 420));
  try {
    const t = await chrome.tabs.get(tabId);
    if (t?.status === "loading") {
      await waitForTabComplete(tabId, maxWaitMs);
    } else if (minWaitMs > 500) {
      await sleep(Math.min(220, minWaitMs - 420));
    }
  } catch (err) {
  noteIgnoredError("worker:waitForTabSettle", err);
}
}

async function ensureTabScripts(tabId) {
  if (!tabId) return false;
  // Fast path: if top frame already has __JOBIFY_ADAPTERS__ and no embedded ATS iframes exist, skip redundant script re-injection
  const quickCheck = await withTimeout(
    chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [0] },
        func: () =>
          Boolean(
            window.__JOBIFY_ADAPTERS__ &&
              !document.querySelector(
                "iframe[src*='greenhouse'], iframe[src*='ashby'], iframe[src*='lever'], iframe[src*='workday'], iframe[src*='icims'], iframe[src*='smartrecruiters'], #grnhse_iframe"
              )
          )
      })
      .then((r) => Boolean(r?.[0]?.result)),
    900,
    false
  );
  if (quickCheck) return true;

  const allOk = await withTimeout(
    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        files: ["content/ats_adapters.js", "content/copilot_widget.js"]
      })
      .then(() => true),
    2600,
    false
  );
  if (allOk) return true;
  const topOk = await withTimeout(
    chrome.scripting
      .executeScript({
        target: { tabId },
        files: ["content/ats_adapters.js", "content/copilot_widget.js"]
      })
      .then(() => true),
    2000,
    false
  );
  return Boolean(topOk);
}

async function installWindowOpenCaptureHook(tabId) {
  if (!tabId) return;
  await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: () => {
        try {
          document.documentElement.removeAttribute("data-jobify-last-window-open");
          if (!window.__jobifyWindowOpenHooked) {
            window.__jobifyWindowOpenHooked = true;
            const origOpen = window.open;
            window.open = function (url, ...rest) {
              try {
                if (url) {
                  const abs = new URL(String(url), location.href).href;
                  document.documentElement.setAttribute("data-jobify-last-window-open", abs);
                }
              } catch (err) {
  noteIgnoredError("worker:installWindowOpenCaptureHook", err);
}
              return typeof origOpen === "function" ? origOpen.call(this, url, ...rest) : null;
            };
          }
        } catch (err) {
  noteIgnoredError("worker:installWindowOpenCaptureHook", err);
}
      }
    }),
    900,
    null
  );
}

async function buildAndSaveTailoredResume(jobMeta, state, preferredModel = null, extraOpts = {}) {
  const rawBank = extraOpts.evidenceBank || (await loadLocalEvidenceBank());
  const evidenceBank = resolveRuntimeEvidenceBank(rawBank, state);
  const result = await runVerifiedTailoringPipeline(jobMeta, state, {
    evidenceBank,
    preferredModel,
    callGeminiFn: extraOpts.callGeminiFn || callGemini,
    resumeFocus: extraOpts.resumeFocus || "",
    url: jobMeta.url || "",
    applicationId: extraOpts.applicationId || null,
    manualApply: Boolean(extraOpts.manualApply)
  });

  const savedAudit = await saveAuditRecord(result.auditRecord).catch(() => result.auditRecord);

  if (!result.ok || result.decision !== "ready") {
    const err = new Error(result.detail || `Tailoring held (${result.holdReason || "verification_failed"})`);
    err.holdReason = result.holdReason || "verification_failed";
    err.isTruthFailure = result.isTruthFailure !== false;
    err.auditRecord = savedAudit;
    err.verificationResult = result;
    throw err;
  }

  if (result.usedStandardResumeFallback) {
    await appendAutopilotLog(
      `Used SHA-256 verified standard resume fallback for ${jobMeta.company || "Target Company"}`,
      "info"
    );
  }

  const postScore = scoreResumeATS(state.profile, jobMeta.description || "", result.tailored, evidenceBank);
  const fileName = formatCompanyResumeFileName(jobMeta.company, "Resume", state.profile?.personal);

  const saved = await saveTailoredResume({
    company: jobMeta.company || "Target Company",
    role: jobMeta.title || "AI Engineer",
    url: jobMeta.url || "",
    fileName,
    modelUsed: result.modelUsed,
    requestedModel: preferredModel || state.settings?.primaryModel || "gemini-3.5-flash",
    fellBack: Boolean(result.usedStandardResumeFallback),
    usedStandardResumeFallback: Boolean(result.usedStandardResumeFallback),
    pdfEngine: result.pdfEngine,
    atsScore: postScore.mustHaveCoveragePct,
    mustHaveCoveragePct: result.requirementMap?.mustHaveCoveragePct ?? postScore.mustHaveCoveragePct,
    keywordCoveragePct: result.requirementMap?.keywordCoveragePct ?? postScore.keywordCoveragePct,
    gaps: result.requirementMap?.gaps || [],
    verification: result.verification,
    auditRecordId: savedAudit?.id || null,
    tailored: result.tailored,
    pdfBase64: result.pdfBase64
  });

  return { record: saved, postScore, verificationResult: result, auditRecord: savedAudit };
}

async function prepareVerifiedStandardResumeRecord(jobMeta, state, evidenceBank, extraOpts = {}) {
  const analysis = analyzeJobPosting(jobMeta, evidenceBank, state.settings || {});
  const requirementMap = mapRequirementsToEvidence(analysis, evidenceBank);
  const eligibility = evaluateEligibility(analysis, requirementMap, state, {
    url: jobMeta.url || "",
    applicationId: extraOpts.applicationId || null,
    manualApply: Boolean(extraOpts.manualApply)
  });

  const baseAudit = {
    url: jobMeta.url || "",
    company: analysis.company,
    title: analysis.title,
    jdSha256: await sha256HexFromText(analysis.description),
    descriptionSnapshot: analysis.description.slice(0, 12000),
    requirementMap,
    mustHaveCoveragePct: requirementMap.mustHaveCoveragePct,
    keywordCoveragePct: requirementMap.keywordCoveragePct,
    gaps: requirementMap.gaps,
    eligibility,
    evidenceBankVersion: evidenceBank.version || 1,
    modelUsed: "verified-standard-resume",
    repairs: [],
    usedStandardResumeFallback: true,
    decision: "hold",
    holdReason: null
  };

  if (!eligibility.eligible) {
    const savedAudit = await saveAuditRecord({
      ...baseAudit,
      decision: eligibility.decision,
      holdReason: eligibility.holdReason
    }).catch(() => baseAudit);
    return {
      ok: false,
      decision: eligibility.decision,
      holdReason: eligibility.holdReason,
      detail: eligibility.detail,
      isTruthFailure: eligibility.isTruthFailure,
      requirementMap,
      eligibility,
      auditRecord: savedAudit
    };
  }

  const stdBase64 = await loadVerifiedStandardResumePdfBase64(evidenceBank);
  const expectedSha = evidenceBank?.standardResume?.sha256;
  const actualSha = stdBase64 ? await sha256HexFromBase64(stdBase64) : "";
  const pages = stdBase64 ? countPdfPages(stdBase64) : 0;

  if (!stdBase64 || !expectedSha || actualSha !== expectedSha || pages !== 1) {
    const savedAudit = await saveAuditRecord({
      ...baseAudit,
      decision: "hold",
      holdReason: "standard_resume_hash_mismatch"
    }).catch(() => baseAudit);
    return {
      ok: false,
      decision: "hold",
      holdReason: "standard_resume_hash_mismatch",
      detail: "Verified standard resume failed SHA-256 or 1-page check.",
      isTruthFailure: true,
      requirementMap,
      eligibility,
      auditRecord: savedAudit
    };
  }

  const verification = {
    passed: true,
    blockers: [],
    warnings: [],
    verifiedStandardResumeSha256: actualSha
  };
  const savedAudit = await saveAuditRecord({
    ...baseAudit,
    verification,
    pdfSha256: actualSha,
    decision: "ready"
  }).catch(() => baseAudit);

  const fileName = formatCompanyResumeFileName(jobMeta.company, "AI_Engineer_Resume", state.profile?.personal);
  const saved = await saveTailoredResume({
    company: jobMeta.company || "Target Company",
    role: jobMeta.title || "AI Engineer",
    url: jobMeta.url || "",
    fileName,
    modelUsed: "verified-standard-resume",
    requestedModel: "verified-standard-resume",
    fellBack: true,
    usedStandardResumeFallback: true,
    pdfEngine: "verified-standard-resume",
    atsScore: requirementMap.mustHaveCoveragePct,
    mustHaveCoveragePct: requirementMap.mustHaveCoveragePct,
    keywordCoveragePct: requirementMap.keywordCoveragePct,
    gaps: requirementMap.gaps,
    verification,
    auditRecordId: savedAudit?.id || null,
    tailored: evidenceBank.standardResume?.tailored || null,
    pdfBase64: stdBase64
  });

  await appendAutopilotLog(
    `Verified standard resume attached for ${jobMeta.company || "Target Company"} (SHA-256 confirmed)`,
    "info"
  );

  return {
    ok: true,
    decision: "ready",
    usedStandardResumeFallback: true,
    record: saved,
    verification,
    requirementMap,
    eligibility,
    auditRecord: savedAudit
  };
}

async function buildAndSaveCoverLetter(jobMeta, state, tone = "Concise & Technical", extraOpts = {}) {
  const rawBank = extraOpts.evidenceBank || (await loadLocalEvidenceBank());
  const evidenceBank = resolveRuntimeEvidenceBank(rawBank, state);
  const clRes = await generateVerifiedCoverLetter({
    jobMeta,
    evidenceBank,
    settings: state.settings,
    tone,
    callGeminiFn: extraOpts.callGeminiFn || callGemini
  });

  if (!clRes.ok) {
    const err = new Error(clRes.detail || "Cover letter failed verification");
    err.holdReason = clRes.holdReason || "cover_letter_verification_failed";
    err.isTruthFailure = clRes.isTruthFailure !== false;
    err.verification = clRes.verification;
    throw err;
  }

  const safeComp = String(jobMeta.company || "Target")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
  const first = String(state.profile?.personal?.firstName || "Candidate").replace(/[^a-zA-Z0-9]+/g, "");
  const last = String(state.profile?.personal?.lastName || "").replace(/[^a-zA-Z0-9]+/g, "");
  const prefix = last ? `${first}_${last}` : first;
  const fileName = `${prefix}_${safeComp || "Cover"}_Cover_Letter.pdf`;
  const saved = await saveCoverLetter({
    company: jobMeta.company || "Target Company",
    role: jobMeta.title || "AI Engineer",
    url: jobMeta.url || "",
    fileName,
    coverLetter: clRes.coverLetter,
    modelUsed: clRes.modelUsed,
    fellBack: false,
    pdfEngine: clRes.pdfEngine,
    evidenceIds: clRes.evidenceIds || [],
    verification: clRes.verification,
    pdfBase64: clRes.pdfBase64
  });
  return saved;
}

function buildResumeDiffForJob(state, tailoredObj) {
  const prof = state?.profile || {};
  const t = tailoredObj?.tailored || tailoredObj || {};
  const diffs = [];

  const origSummary = String(prof.summaryShort || prof.summary || "").trim();
  const newSummary = String(t.summary || "").trim();
  if (origSummary && newSummary && origSummary !== newSummary) {
    diffs.push({
      section: "Executive Summary",
      role: t.targetJobTitle || "Target Role Header",
      company: "Profile Summary",
      before: origSummary,
      after: newSummary
    });
  }

  const extractBulletStrings = (expEntry) => {
    if (!expEntry) return [];
    if (Array.isArray(expEntry.subProjects) && expEntry.subProjects.length > 0) {
      return expEntry.subProjects.flatMap((sp) => (sp.bullets || []).map((b) => (typeof b === "string" ? b : b?.text || "")));
    }
    return (expEntry.bullets || expEntry.highlights || []).map((b) => (typeof b === "string" ? b : b?.text || ""));
  };

  const baseExp = Array.isArray(prof.workExperience) ? prof.workExperience : [];
  const tailExp = Array.isArray(t.experience) ? t.experience : [];
  for (let i = 0; i < Math.min(baseExp.length, tailExp.length, 3); i++) {
    const bList = extractBulletStrings(baseExp[i]);
    const aList = extractBulletStrings(tailExp[i]);
    for (let j = 0; j < Math.min(bList.length, aList.length, 2); j++) {
      if (bList[j] && aList[j]) {
        diffs.push({
          section: "Experience",
          role: tailExp[i].title || baseExp[i].title || "Software Developer",
          company: tailExp[i].company || baseExp[i].company || "Company",
          before: String(bList[j]),
          after: String(aList[j])
        });
      }
    }
  }
  return diffs.slice(0, 6);
}

function buildSubmissionReceipt(
  jobMeta,
  state,
  tailoredResume,
  tailoredCoverLetter,
  collectedFieldsLog = [],
  totalFilledFields = 0,
  startedAtMs = Date.now()
) {
  const p = state?.profile?.personal || {};
  const w = state?.profile?.workAuthAndEEO || {};
  const resumeName = tailoredResume?.fileName || formatCompanyResumeFileName(jobMeta?.company, "Resume", p);
  const seenLabels = new Set();
  const fields = [];

  const pushField = (label, value) => {
    const cleanLbl = String(label || "").trim();
    const cleanVal = String(value ?? "").trim();
    if (!cleanLbl || !cleanVal) return;
    const key = cleanLbl.toLowerCase();
    if (seenLabels.has(key)) return;
    seenLabels.add(key);
    fields.push({ label: cleanLbl, value: cleanVal });
  };

  for (const item of collectedFieldsLog || []) {
    if (item && typeof item === "object") {
      pushField(item.label || item.name || item.field, item.value || item.summary || "Filled");
    } else if (typeof item === "string" && item.includes(":")) {
      const [k, ...rest] = item.split(":");
      pushField(k, rest.join(":"));
    }
  }

  if (p.fullName) pushField("Full name", p.fullName);
  if (state?.credentials?.portalEmail || p.email) pushField("Email", state?.credentials?.portalEmail || p.email);
  if (p.phone) pushField("Phone", p.phone);
  if (p.locationDisplay) pushField("Location", p.locationDisplay);
  if (p.linkedin) pushField("LinkedIn", p.linkedin);
  if (p.github) pushField("GitHub", p.github);
  pushField("Résumé", resumeName);
  if (tailoredCoverLetter?.fileName) {
    pushField("Cover letter", tailoredCoverLetter.fileName);
  }
  if (w.workAuthConfirmed === true) {
    if (w.authorizedUS) pushField("Authorized to work in US", w.authorizedUS);
    if (w.requireSponsorship) pushField("Requires visa sponsorship", w.requireSponsorship);
  }

  const elapsedSeconds = activeRunSeconds(startedAtMs);
  return {
    fields,
    totalFields: Math.max(fields.length, Number(totalFilledFields || 0)),
    skippedCount: 0,
    genericAnswersCount: 0,
    elapsedSeconds
  };
}


// Extract 6-8 digit numeric OTP OR Greenhouse 8-char alphanumeric security code from email text
function extractOtpCodeFromRawText(subj, bodyText, ignoredCodes = []) {
  const combined = `${subj || ""}\n${bodyText || ""}`;
  const ghMatch = combined.match(
    /(?:security\s*code|verification\s*code|paste\s*this\s*code[^:]*:|passcode\s*(?:is|:))\s*([A-Za-z0-9]{6,8})\b/i
  );
  if (ghMatch && /\d/.test(ghMatch[1]) && !ignoredCodes.includes(ghMatch[1])) {
    return ghMatch[1];
  }
  const ctxNum = combined.match(/(?:code|otp|passcode|verify|verification|pin)[^0-9]{0,40}\b(\d{6,8})\b/i);
  if (ctxNum) {
    return ctxNum[1];
  }
  if (/verify|verification|security\s*code|passcode|one-time|otp|confirm\s*your\s*email/i.test(combined)) {
    const allSix = [...combined.matchAll(/\b(\d{6})\b/g)].map((m) => m[1]);
    const filtered = allSix.find(
      (v) => !["120000", "140000", "115000", "150000", "180000", "000000"].includes(v)
    );
    if (filtered) return filtered;
  }
  return null;
}

// Engine 1: Zero-Backend Signed-In Chrome Gmail Reader (reads Atom feed / basic inbox using existing Chrome session cookies)
async function fetchOtpFromSignedInChromeGmail({ targetEmail = "", sinceEpochMs = 0, senderFilter = "" } = {}) {
  // The user's own postal code can look like a code in emails, so it is never treated as one.
  const ignoredCodes = await getAllState().then((s) => [s.profile?.personal?.postalCode].filter(Boolean)).catch(() => []);
  let gmailTabId = null;
  let createdTempTab = false;
  try {
    const existingTabs = await chrome.tabs.query({ url: "https://mail.google.com/*" });
    if (existingTabs.length > 0 && existingTabs[0].id) {
      gmailTabId = existingTabs[0].id;
    } else {
      const tempTab = await chrome.tabs.create({
        url: "https://mail.google.com/mail/u/0/feed/atom",
        active: false
      });
      gmailTabId = tempTab.id;
      createdTempTab = true;
      await waitForTabComplete(gmailTabId, 6500);
    }

    const scriptRes = await chrome.scripting.executeScript({
      target: { tabId: gmailTabId },
      func: async () => {
        const feeds = [
          "https://mail.google.com/mail/u/0/feed/atom",
          "https://mail.google.com/mail/u/1/feed/atom",
          "https://mail.google.com/mail/u/2/feed/atom"
        ];
        const xmlPayloads = [];
        for (const url of feeds) {
          try {
            const r = await fetch(url, { credentials: "include", cache: "no-store" });
            if (r.ok) {
              const txt = await r.text();
              if (txt && txt.includes("<feed")) xmlPayloads.push(txt);
            }
          } catch (err) {
  noteIgnoredError("worker:fetchOtpFromSignedInChromeGmail", err);
}
        }
        const domPreview = (document.body?.innerText || "").slice(0, 8000);
        return { xmlPayloads, domPreview };
      }
    });

    const { xmlPayloads = [], domPreview = "" } = scriptRes?.[0]?.result || {};
    const minTs = sinceEpochMs > 0 ? sinceEpochMs - 120000 : 0;

    for (const xml of xmlPayloads) {
      if (targetEmail && xml.includes("<title>Gmail - Inbox for ") && !xml.toLowerCase().includes(targetEmail.toLowerCase())) {
        // Still inspect if single account, otherwise prefer matching account feed
      }
      const entryBlocks = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].map((m) => m[1]);
      for (const block of entryBlocks) {
        const title = (block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
        const summary = (block.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || "")
          .replace(/<!\[CDATA\[|\]\]>/g, "")
          .trim();
        const author = (block.match(/<email>([\s\S]*?)<\/email>/i)?.[1] || "").trim();
        const issued = (block.match(/<issued>([\s\S]*?)<\/issued>/i)?.[1] || "").trim();
        if (minTs > 0 && issued) {
          const parsed = Date.parse(issued);
          if (!Number.isNaN(parsed) && parsed < minTs) continue;
        }
        if (senderFilter && !`${author} ${title} ${summary}`.toLowerCase().includes(senderFilter.toLowerCase())) {
          continue;
        }
        const otp = extractOtpCodeFromRawText(title, summary, ignoredCodes);
        if (otp) {
          return { ok: true, otp, subject: title, from: author, source: "chrome_gmail_session" };
        }
      }
    }

    if (domPreview) {
      const domOtp = extractOtpCodeFromRawText("Gmail Inbox", domPreview, ignoredCodes);
      if (domOtp) {
        return { ok: true, otp: domOtp, subject: "Gmail Web Session", from: "Gmail", source: "chrome_gmail_dom" };
      }
    }
    return { ok: false, otp: null };
  } catch (_) {
    return { ok: false, otp: null };
  } finally {
    if (createdTempTab && gmailTabId) {
      chrome.tabs.remove(gmailTabId).catch((err) => noteIgnoredError("worker:issued", err));
    }
  }
}

async function fetchOtpDualEngine(state, { tabUrl = "", sinceEpochMs = 0, senderFilter = "" } = {}) {
  const companionUrl = state.settings?.companionServerUrl || "http://127.0.0.1:18765";

  // 1. Local E2E Sandbox OTP Inbox (when testing on localhost / 127.0.0.1)
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(tabUrl)) {
    try {
      const sResp = await fetch(`${companionUrl}/api/sandbox-otp`);
      if (sResp.ok) {
        const sData = await sResp.json();
        if (sData?.otp && (!sinceEpochMs || (sData.timestampMs || 0) >= sinceEpochMs - 30000)) {
          return { ok: true, otp: sData.otp, subject: sData.subject, from: sData.from, source: "sandbox" };
        }
      }
    } catch (err) {
  noteIgnoredError("worker:fetchOtpDualEngine", err);
}
  }

  // 2. Companion Python IMAP OTP Endpoint (when Gmail App Password is active)
  if (state.credentials?.portalEmail && state.credentials?.gmailAppPassword) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const resp = await fetch(`${companionUrl}/api/imap-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: state.credentials.portalEmail,
          appPassword: state.credentials.gmailAppPassword,
          senderFilter,
          sinceEpochMs
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (resp.ok) {
        const data = await resp.json();
        if (data?.otp) {
          return { ok: true, otp: data.otp, subject: data.subject, from: data.from, source: "imap" };
        }
      }
    } catch (err) {
  noteIgnoredError("worker:fetchOtpDualEngine", err);
}
  }

  // 3. Zero-Backend Signed-In Chrome Gmail Session Reader
  return await fetchOtpFromSignedInChromeGmail({
    targetEmail: state.credentials?.portalEmail || "",
    sinceEpochMs,
    senderFilter
  });
}

function extractVerificationLinkFromRawText(subj, bodyText) {
  const combined = `${subj || ""}\n${bodyText || ""}`
    .replace(/&amp;/gi, "&")
    .replace(/&#38;/g, "&")
    .replace(/=\r?\n/g, "");
  if (!/verify|activate|confirm|workday|candidate|account|welcome|registration|sign[-\s]?in|portal/i.test(combined)) {
    return null;
  }
  const urls = [...combined.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)].map((m) =>
    m[0].replace(/[.,;!?]+$/, "")
  );
  const filtered = urls.filter(
    (u) =>
      !/unsubscribe|privacy|terms|support\.google|accounts\.google|mail\.google|linkedin\.com|twitter\.com|facebook\.com|instagram\.com|fonts\.googleapis|\.(png|jpg|jpeg|gif|svg|css|ico)(\?|$)/i.test(
        u
      )
  );
  return (
    filtered.find((u) =>
      /verify|activate|confirm|validation|token=|code=|key=|auth|magic|myworkdayjobs\.com|myworkdaysite\.com|wd\d+\.myworkday|icims\.com|smartrecruiters\.com|successfactors|oraclecloud|greenhouse\.io|ashbyhq\.com|lever\.co/i.test(
        u
      )
    ) || null
  );
}

async function fetchVerificationLinkDualEngine(state, { tabUrl = "", sinceEpochMs = 0, senderFilter = "" } = {}) {
  const companionUrl = state.settings?.companionServerUrl || "http://127.0.0.1:18765";

  // 1. Local E2E Sandbox Verification Link Inbox
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(tabUrl)) {
    try {
      const sResp = await fetch(`${companionUrl}/api/sandbox-otp`);
      if (sResp.ok) {
        const sData = await sResp.json();
        if (
          sData?.verificationUrl &&
          (!sinceEpochMs || (sData.timestampMs || 0) >= sinceEpochMs - 30000)
        ) {
          return {
            ok: true,
            verificationUrl: sData.verificationUrl,
            subject: sData.subject,
            from: sData.from,
            source: "sandbox"
          };
        }
      }
    } catch (err) {
  noteIgnoredError("worker:fetchVerificationLinkDualEngine", err);
}
  }

  // 2. Companion Python IMAP Endpoint
  if (state.credentials?.portalEmail && state.credentials?.gmailAppPassword) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7500);
      const resp = await fetch(`${companionUrl}/api/imap-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: state.credentials.portalEmail,
          appPassword: state.credentials.gmailAppPassword,
          senderFilter,
          sinceEpochMs
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (resp.ok) {
        const data = await resp.json();
        if (data?.verificationUrl) {
          return {
            ok: true,
            verificationUrl: data.verificationUrl,
            subject: data.subject,
            from: data.from,
            source: "imap"
          };
        }
      }
    } catch (err) {
  noteIgnoredError("worker:fetchVerificationLinkDualEngine", err);
}
  }

  // 3. Zero-Backend Signed-In Chrome Gmail Session Reader
  let gmailTabId = null;
  let createdTempTab = false;
  try {
    const existingTabs = await chrome.tabs.query({ url: "https://mail.google.com/*" });
    if (existingTabs.length > 0 && existingTabs[0].id) {
      gmailTabId = existingTabs[0].id;
    } else {
      const tempTab = await chrome.tabs.create({
        url: "https://mail.google.com/mail/u/0/feed/atom",
        active: false
      });
      gmailTabId = tempTab.id;
      createdTempTab = true;
      await waitForTabComplete(gmailTabId, 6500);
    }
    const scriptRes = await chrome.scripting.executeScript({
      target: { tabId: gmailTabId },
      func: async () => {
        const feeds = ["https://mail.google.com/mail/u/0/feed/atom", "https://mail.google.com/mail/u/1/feed/atom"];
        const xmlPayloads = [];
        for (const u of feeds) {
          try {
            const r = await fetch(u, { credentials: "include", cache: "no-store" });
            if (r.ok) {
              const t = await r.text();
              if (t && t.includes("<feed")) xmlPayloads.push(t);
            }
          } catch (err) {
  noteIgnoredError("worker:fetchVerificationLinkDualEngine", err);
}
        }
        const domHrefs = Array.from(document.querySelectorAll("a[href^='http']"))
          .map((a) => a.href)
          .slice(0, 120);
        return { xmlPayloads, domHrefs, domText: (document.body?.innerText || "").slice(0, 8000) };
      }
    });
    const minTs = sinceEpochMs > 0 ? sinceEpochMs - 120000 : 0;
    const { xmlPayloads = [], domHrefs = [], domText = "" } = scriptRes?.[0]?.result || {};
    for (const xml of xmlPayloads) {
      const entryBlocks = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].map((m) => m[1]);
      for (const block of entryBlocks) {
        const title = (block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
        const summary = (block.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || "").trim();
        const issued = (block.match(/<issued>([\s\S]*?)<\/issued>/i)?.[1] || "").trim();
        if (minTs > 0 && issued) {
          const parsed = Date.parse(issued);
          if (!Number.isNaN(parsed) && parsed < minTs) continue;
        }
        const vUrl = extractVerificationLinkFromRawText(title, summary);
        if (vUrl) {
          return { ok: true, verificationUrl: vUrl, subject: title, source: "chrome_gmail_session" };
        }
      }
    }
    if (domHrefs.length > 0) {
      const domUrl = extractVerificationLinkFromRawText("Verify your account", `${domText}\n${domHrefs.join("\n")}`);
      if (domUrl) {
        return { ok: true, verificationUrl: domUrl, subject: "Gmail Session", source: "chrome_gmail_dom" };
      }
    }
  } catch (err) {
  noteIgnoredError("worker:issued", err);
} finally {
    if (createdTempTab && gmailTabId) {
      chrome.tabs.remove(gmailTabId).catch((err) => noteIgnoredError("worker:issued", err));
    }
  }

  return { ok: false, verificationUrl: null };
}

async function activateEmailVerificationLink(verificationUrl, portalUrl = "", credentials = {}) {
  if (!verificationUrl) return false;
  if (!isAllowedVerificationLink(verificationUrl, portalUrl, credentials)) {
    noteIgnoredError("worker:activateEmailVerificationLink", new Error(`Skipped an email link on ${hostFromUrl(verificationUrl) || "an unknown host"}: not this portal or a known ATS.`));
    return false;
  }
  let tempTabId = null;
  try {
    const t = await chrome.tabs.create({ url: verificationUrl, active: false });
    tempTabId = t.id;
    await waitForTabComplete(tempTabId, 9000);
    await sleep(1400);
    return true;
  } catch (_) {
    return false;
  } finally {
    if (tempTabId) {
      chrome.tabs.remove(tempTabId).catch((err) => noteIgnoredError("worker:activateEmailVerificationLink", err));
    }
  }
}

async function runAutofillPassAcrossFrames(tabId, opts) {
  const execFn = async (frameOpts) => {
    if (!window.__JOBIFY_ADAPTERS__?.runFrameAutofill) {
      return { filledCount: 0, filledFieldsLog: [] };
    }
    return await window.__JOBIFY_ADAPTERS__.runFrameAutofill(frameOpts);
  };
  let results = await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: execFn,
      args: [opts]
    }),
    45000,
    null
  );
  if (!results) {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        func: execFn,
        args: [opts]
      }),
      30000,
      []
    );
  }

  let filledCount = 0;
  let openQuestionsCount = 0;
  let clickedApplyGate = false;
  let submittedAuthWall = false;
  let requiresCoverLetter = false;
  let attachedResume = false;
  let resumeAttachFailed = false;
  let hasResumeInput = false;
  let resumeUploaded = false;
  let bestMeta = null;
  const filledFieldsLog = [];
  const fieldResults = [];
  let adapter = null;
  const savedDomainPasswords = [];

  for (const entry of results || []) {
    const r = entry?.result;
    if (!r) continue;
    filledCount += Number(r.filledCount || 0);
    openQuestionsCount += Number(r.openQuestionsCount || 0);
    if (r.clickedApplyGate) clickedApplyGate = true;
    if (r.submittedAuthWall) submittedAuthWall = true;
    if (r.requiresCoverLetter) requiresCoverLetter = true;
    if (r.attachedResume) attachedResume = true;
    if (r.resumeAttachFailed) resumeAttachFailed = true;
    if (r.hasResumeInput) hasResumeInput = true;
    if (r.resumeUploaded) resumeUploaded = true;
    if (r.savedDomainPassword?.host && r.savedDomainPassword?.password) {
      savedDomainPasswords.push(r.savedDomainPassword);
    }
    if (Array.isArray(r.filledFieldsLog)) filledFieldsLog.push(...r.filledFieldsLog);
    if (Array.isArray(r.fieldResults)) fieldResults.push(...r.fieldResults);
    if (r.adapter && !adapter) adapter = r.adapter;
    if (r.jobMeta && (!bestMeta || r.filledCount > 0)) bestMeta = r.jobMeta;
  }

  if (savedDomainPasswords.length > 0) {
    try {
      const curState = await getAllState();
      const nextMap = { ...(curState.credentials?.domainPasswords || {}) };
      for (const item of savedDomainPasswords) {
        nextMap[item.host] = item.password;
      }
      await updateCredentials({ domainPasswords: nextMap });
    } catch (err) {
  noteIgnoredError("worker:execFn", err);
}
  }

  return {
    filledCount,
    filledFieldsLog,
    fieldResults,
    adapter,
    openQuestionsCount,
    clickedApplyGate,
    submittedAuthWall,
    requiresCoverLetter,
    attachedResume,
    resumeAttachFailed: Boolean(resumeAttachFailed && !attachedResume && !resumeUploaded),
    hasResumeInput,
    resumeUploaded,
    jobMeta: bestMeta
  };
}

async function executeMultiFrameAutofill(tabId, opts = {}) {
  if (!tabId) return { ok: false, error: "Missing target tabId." };

  const injected = await ensureTabScripts(tabId);
  if (!injected) {
    const localResp = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "TRIGGER_LOCAL_AUTOFILL", payload: opts }),
      12000,
      null
    );
    if (localResp?.ok) return localResp;
    return { ok: false, error: "Cannot inject into restricted browser tab." };
  }

  let pass = await runAutofillPassAcrossFrames(tabId, opts);

  for (let followup = 0; followup < 2; followup++) {
    const shouldFollowUp = pass.submittedAuthWall || (pass.filledCount === 0 && pass.clickedApplyGate);
    if (!shouldFollowUp) break;
    await waitForTabSettle(tabId, 1400, 6500);
    await ensureTabScripts(tabId);
    const nextPass = await runAutofillPassAcrossFrames(tabId, opts);
    pass = {
      filledCount: pass.filledCount + nextPass.filledCount,
      filledFieldsLog: [...pass.filledFieldsLog, ...nextPass.filledFieldsLog],
      openQuestionsCount: nextPass.openQuestionsCount,
      clickedApplyGate: pass.clickedApplyGate || nextPass.clickedApplyGate,
      submittedAuthWall: nextPass.submittedAuthWall,
      requiresCoverLetter: pass.requiresCoverLetter || nextPass.requiresCoverLetter,
      attachedResume: Boolean(pass.attachedResume || nextPass.attachedResume),
      resumeAttachFailed: Boolean(
        (pass.resumeAttachFailed || nextPass.resumeAttachFailed) &&
          !pass.attachedResume &&
          !nextPass.attachedResume &&
          !pass.resumeUploaded &&
          !nextPass.resumeUploaded
      ),
      hasResumeInput: Boolean(pass.hasResumeInput || nextPass.hasResumeInput),
      resumeUploaded: Boolean(pass.resumeUploaded || nextPass.resumeUploaded),
      jobMeta: nextPass.jobMeta || pass.jobMeta
    };
  }

  return { ok: true, ...pass };
}

// Runs one adapter method inside a page frame (passed to chrome.scripting.executeScript).
async function runAdapterInPage(fnName, fnArgs) {
  const fn = window.__JOBIFY_ADAPTERS__?.[fnName];
  if (typeof fn !== "function") return null;
  return await fn(...(fnArgs || []));
}

// Short stable id for a saved answer, so answering the same question again updates it.
function labelHash(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  return h.toString(36);
}

// The tab still showing this application's form, if the user hasn't closed it.
async function liveApplicationTab(app) {
  const tab = app?.workerTabId ? await chrome.tabs.get(Number(app.workerTabId)).catch(() => null) : null;
  if (!tab?.id || !/^https?:/i.test(tab.url || "")) return null;
  return tab;
}

async function executeAdapterAcrossTab(tabId, method, args = [], opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || 10000);
  const runnerFn = async (fnName, fnArgs) => {
    const fn = window.__JOBIFY_ADAPTERS__?.[fnName];
    if (typeof fn !== "function") return null;
    return await fn(...(fnArgs || []));
  };

  if (opts.topFrameFirst) {
    const startTs = Date.now();
    const topRes = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: runnerFn,
        args: [method, args]
      }),
      Math.min(timeoutMs, 4800),
      null
    );
    if (topRes?.[0]?.result?.clicked || opts.topFrameOnly || findSpawnedChildTab(tabId, startTs)) {
      return topRes || [];
    }
  }

  let frameResults = await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: runnerFn,
      args: [method, args]
    }),
    timeoutMs,
    null
  );

  if (!frameResults) {
    frameResults = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        func: runnerFn,
        args: [method, args]
      }),
      Math.min(timeoutMs, 5500),
      null
    );
  }

  if (!frameResults) {
    const rpcResp = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "ADAPTER_RPC", payload: { method, args } }),
      4000,
      null
    );
    if (rpcResp?.ok && rpcResp.result !== undefined) {
      frameResults = [{ frameId: 0, result: rpcResp.result }];
    }
  }

  return frameResults || [];
}

async function executeMultiFrameValidationHeal(tabId, opts = {}) {
  if (!tabId) return { healedCount: 0, aiRepairsApplied: 0, analysisSummary: "", remainingErrors: [], resumeUploaded: false };
  await ensureTabScripts(tabId);
  const frameResults = await executeAdapterAcrossTab(tabId, "healFormValidationErrors", [opts], { timeoutMs: 25000 });

  let healedCount = 0;
  let aiRepairsApplied = 0;
  let resumeUploaded = false;
  const summaries = [];
  const remainingErrors = [];
  let hardBlocker = { blocked: false, reason: null };
  for (const entry of frameResults || []) {
    const r = entry?.result;
    if (!r) continue;
    healedCount += Number(r.healedCount || 0);
    aiRepairsApplied += Number(r.aiRepairsApplied || 0);
    if (r.resumeUploaded) resumeUploaded = true;
    if (r.analysisSummary) summaries.push(r.analysisSummary);
    if (Array.isArray(r.remainingErrors?.messages)) {
      remainingErrors.push(...r.remainingErrors.messages);
    }
    if (r.hardBlocker?.blocked) {
      hardBlocker = r.hardBlocker;
    }
  }
  return {
    healedCount,
    aiRepairsApplied,
    analysisSummary: summaries[0] || "",
    remainingErrors,
    hardBlocker,
    resumeUploaded
  };
}

async function waitForActionableJobScreen(tabId, topJobMeta = null, maxWaitMs = 5500) {
  const start = Date.now();
  let last = await inspectTabFrames(tabId, topJobMeta);
  while (Date.now() - start < maxWaitMs) {
    if (
      last.isSubmittedConfirmation ||
      last.hasCandidateForm ||
      last.hasApplyChoiceModal ||
      last.hasApplyButton ||
      last.isStandaloneAuthWall ||
      last.otpChallenge?.detected ||
      (last.inventory?.totalFields || 0) > 0
    ) {
      return last;
    }
    await sleep(220);
    await ensureTabScripts(tabId);
    last = await inspectTabFrames(tabId, topJobMeta);
  }
  return last;
}

async function inspectTabFrames(tabId, topJobMeta = null) {
  const state = await getAllState();
  await syncConsentConfirmations(tabId);
  const frameResults = await executeAdapterAcrossTab(
    tabId,
    "inspectAutonomousScreenState",
    [state.profile, topJobMeta],
    { timeoutMs: 5500 }
  );

  const valid = (frameResults || [])
    .map((entry) => (entry?.result ? { frameId: entry.frameId ?? 0, ...entry.result } : null))
    .filter(Boolean);

  if (valid.length === 0) {
    return {
      url: "",
      stepSignature: "",
      isSubmittedConfirmation: false,
      otpChallenge: { detected: false },
      isStandaloneAuthWall: false,
      hasApplyChoiceModal: false,
      needsEmailVerificationBanner: false,
      hasCandidateForm: false,
      hasValidationErrors: false,
      validationErrors: [],
      hardBlocker: { blocked: false, reason: null },
      isStandaloneAuthWall: false,
      hasGuestAuthBypass: false,
      hasSsoAuthGate: false,
      isOAuthProviderPage: false,
      hasEmailAuthGate: false,
      authMode: null,
      inventory: { totalFields: 0, emptyFieldsCount: 0, emptyRequiredCount: 0, requiresCoverLetter: false, fields: [] },
      hasApplyButton: false,
      hasNextButton: false,
      hasSubmitButton: false,
      hasDisabledSubmit: false,
      consentRequired: false,
      consentButtonText: null,
      hasResumeInput: false,
      resumeUploaded: false,
      jobMeta: topJobMeta || {}
    };
  }

  // Merge across top + embedded ATS iframes (e.g. Greenhouse / Ashby / Workday iframe)
  const topFrame = valid.find((v) => v.frameId === 0) || valid[0];
  const submittedFrame = valid.find((v) => v.isSubmittedConfirmation);
  const otpFrame = valid.find((v) => v.otpChallenge?.detected);
  const authFrame = valid.find((v) => v.isStandaloneAuthWall);
  const hasApplyChoiceModal = valid.some((v) => v.hasApplyChoiceModal);
  const needsEmailVerificationBanner = valid.some((v) => v.needsEmailVerificationBanner);
  const hasCandidateForm = valid.some((v) => v.hasCandidateForm);
  const richestFormFrame = [...valid].sort((a, b) => (b.inventory?.totalFields || 0) - (a.inventory?.totalFields || 0))[0];
  const richestMetaFrame = [...valid].sort(
    (a, b) => (b.jobMeta?.description?.length || 0) - (a.jobMeta?.description?.length || 0)
  )[0];

  const totalFields = valid.reduce((acc, v) => acc + (v.inventory?.totalFields || 0), 0);
  const emptyFieldsCount = valid.reduce((acc, v) => acc + (v.inventory?.emptyFieldsCount || 0), 0);
  const emptyRequiredCount = valid.reduce((acc, v) => acc + (v.inventory?.emptyRequiredCount || 0), 0);
  const requiresCoverLetter = valid.some((v) => v.inventory?.requiresCoverLetter);
  const validationErrors = valid.flatMap((v) => v.validationErrors || []).slice(0, 8);
  const hardBlockerFrame = valid.find((v) => v.hardBlocker?.blocked);
  const stepSignature = valid.map((v) => `${v.frameId}:${v.stepSignature || ""}`).join("||");

  return {
    url: topFrame.url,
    stepSignature,
    activeFormFrameId: richestFormFrame?.frameId ?? 0,
    authFrameId: authFrame?.frameId ?? 0,
    otpFrameId: otpFrame?.frameId ?? 0,
    isSubmittedConfirmation: Boolean(submittedFrame),
    otpChallenge: otpFrame?.otpChallenge || { detected: false },
    hasApplyChoiceModal,
    needsEmailVerificationBanner,
    hasCandidateForm,
    hasValidationErrors: validationErrors.length > 0,
    validationErrors,
    hardBlocker: hardBlockerFrame?.hardBlocker || { blocked: false, reason: null },
    consentRequired: valid.some((v) => Boolean(v.consentRequired)),
    consentButtonText: valid.find((v) => v.consentButtonText)?.consentButtonText || null,
    captchaPresent: valid.some((v) => Boolean(v.captchaPresent || v.hardBlocker?.blocked)),
    isStandaloneAuthWall:
      Boolean(authFrame) &&
      !hasApplyChoiceModal &&
      !valid.some(
        (v) =>
          v.frameId !== authFrame.frameId &&
          v.hasCandidateForm &&
          (authFrame.frameId === 0 || v.frameId !== 0)
      ),
    hasGuestAuthBypass: Boolean(authFrame?.hasGuestAuthBypass || valid.some((v) => v.hasGuestAuthBypass)),
    hasSsoAuthGate: Boolean(authFrame?.hasSsoAuthGate || valid.some((v) => v.hasSsoAuthGate)),
    isOAuthProviderPage: Boolean(authFrame?.isOAuthProviderPage || valid.some((v) => v.isOAuthProviderPage)),
    hasEmailAuthGate: Boolean(authFrame?.hasEmailAuthGate || valid.some((v) => v.hasEmailAuthGate)),
    authMode: authFrame?.authMode || null,
    // Each frame measures these; dropping them here hid a still-showing sign-in page (and the site's
    // sign-in error) from the run, which then filled it as the application.
    passwordCount: valid.reduce((acc, v) => acc + Number(v.passwordCount || 0), 0),
    authErrorText: String(authFrame?.authErrorText || valid.find((v) => v.authErrorText)?.authErrorText || ""),
    inventory: {
      totalFields,
      emptyFieldsCount,
      emptyRequiredCount,
      requiresCoverLetter,
      fields: richestFormFrame?.inventory?.fields || []
    },
    hasApplyButton:
      (hasApplyChoiceModal || valid.some((v) => v.hasApplyButton)) &&
      !hasCandidateForm &&
      !authFrame &&
      !otpFrame,
    hasNextButton: valid.some((v) => v.hasNextButton),
    hasSubmitButton: valid.some((v) => v.hasSubmitButton),
    hasDisabledSubmit: valid.some((v) => v.hasDisabledSubmit),
    hasResumeInput: valid.some((v) => Boolean(v.hasResumeInput)),
    resumeUploaded: valid.some((v) => Boolean(v.resumeUploaded)),
    resumeUploading: valid.some((v) => Boolean(v.resumeUploading)),
    resumeOnAshby: valid.some((v) => Boolean(v.resumeOnAshby)),
    jobMeta: richestMetaFrame?.jobMeta || topFrame.jobMeta || topJobMeta || {}
  };
}

// Accurately verify whether a Submit click succeeded, triggered OTP, or was blocked by form validation
async function waitForPostSubmitOutcome(tabId, preSubmitScreen, jobMeta, hadHtml5Invalid = false) {
  await waitForTabSettle(tabId, 260, 2800);
  let formGoneStreak = 0;
  let lastScreen = null;

  for (let tick = 0; tick < 12; tick++) {
    await ensureTabScripts(tabId);
    const s = await inspectTabFrames(tabId, jobMeta);
    lastScreen = s;

    if (s.isSubmittedConfirmation) {
      return { outcome: "confirmed", screen: s };
    }
    if (s.otpChallenge?.detected) {
      return { outcome: "otp", screen: s };
    }

    const hadFormBefore = Boolean(preSubmitScreen?.hasCandidateForm || (preSubmitScreen?.inventory?.totalFields || 0) > 0);
    if (hadFormBefore && !s.hasSubmitButton && !s.hasCandidateForm && !s.hasValidationErrors && !s.isStandaloneAuthWall) {
      formGoneStreak++;
      if (formGoneStreak >= 2) {
        return { outcome: "confirmed", screen: s };
      }
    } else {
      formGoneStreak = 0;
    }

    if (tick >= 1 && s.hasSubmitButton && (s.hasValidationErrors || hadHtml5Invalid || s.hardBlocker?.blocked)) {
      return { outcome: "validation_blocked", screen: s };
    }

    await sleep(240);
  }

  if (lastScreen && !lastScreen.hasSubmitButton && !lastScreen.hasCandidateForm && !lastScreen.hasValidationErrors) {
    return { outcome: "confirmed", screen: lastScreen };
  }
  return { outcome: "still_on_form", screen: lastScreen };
}

function findSpawnedChildTab(openerTabId, sinceMs) {
  const matched = [];
  for (let i = recentSpawnedTabs.length - 1; i >= 0; i--) {
    const item = recentSpawnedTabs[i];
    if (isLinkedInCompanyOrNonJobUrl(item.url || "")) continue;
    // With several runs going, a tab with no opener may be another run's job tab: never take it.
    if (jobifyOpenedTabIds.has(item.id) || runOnTab(item.id)) continue;
    if (item.createdAt >= sinceMs - 300 && item.id !== openerTabId) {
      if (!item.openerTabId || item.openerTabId === openerTabId) {
        matched.push(item);
      }
    }
  }
  if (matched.length === 0) return null;
  const primary = matched[0];
  if (matched.length > 1) {
    for (let j = 1; j < matched.length; j++) {
      const dup = matched[j];
      if (dup.id && dup.id !== primary.id) {
        chrome.tabs.remove(dup.id).catch((err) => noteIgnoredError("worker:findSpawnedChildTab", err));
        const idx = recentSpawnedTabs.findIndex((t) => t.id === dup.id);
        if (idx >= 0) recentSpawnedTabs.splice(idx, 1);
      }
    }
  }
  return primary;
}

async function notifyOpenerTabHandoff(prevTabId, newTabId, silentBackground = false) {
  if (!prevTabId || prevTabId === newTabId) return;
  chrome.tabs
    .sendMessage(prevTabId, {
      type: "AUTO_APPLY_PROGRESS",
      payload: {
        running: false,
        completed: true,
        stage: "completed",
        stepLabel: "↗ Continued in Application Tab",
        detail: "Auto-Apply switched to the newly opened application tab.",
        tabId: prevTabId,
        updatedAt: Date.now()
      }
    })
    .catch((err) => noteIgnoredError("worker:notifyOpenerTabHandoff", err));
  if (!silentBackground) {
    try {
      await chrome.tabs.update(newTabId, { active: true });
    } catch (err) {
  noteIgnoredError("worker:notifyOpenerTabHandoff", err);
}
  }
}

// Reliable Step 2 Executor: Clicks Apply / Modal Apply Manually, handles child tabs, popup-blocked target="_blank" / window.open URLs, and waits for Auth Wall or Form!
async function executeStep2ApplyAndTransition(initialTabId, jobMeta, silentBackground = false, stopRequested = () => false) {
  let tabId = initialTabId;
  const clickTs = Date.now();
  const preTab = await chrome.tabs.get(tabId).catch(() => null);
  const preUrl = preTab?.url || "";

  await installWindowOpenCaptureHook(tabId);
  const applyExec = await executeAdapterAcrossTab(tabId, "clickApplyEntryButton", [], {
    topFrameFirst: true,
    timeoutMs: 4200
  });

  const bestApply =
    (applyExec || []).map((e) => e?.result).find((r) => r?.clicked) ||
    (applyExec || [])[0]?.result ||
    {};
  let candidateHref = bestApply?.windowOpenUrl || bestApply?.href || null;
  let navigatedFallback = false;
  let switchedToChildTab = false;
  let modalClicksInTransition = bestApply?.clickedModalChoice ? 1 : 0;
  let lastScreen = null;

  for (let iter = 0; iter < 16; iter++) {
    if (stopRequested()) break;

    const childTab = findSpawnedChildTab(initialTabId, clickTs);
    if (childTab?.id && childTab.id !== tabId) {
      const prevTabId = tabId;
      tabId = childTab.id;
      switchedToChildTab = true;
      await notifyOpenerTabHandoff(prevTabId, tabId, silentBackground);
      await waitForTabComplete(tabId, 8000);
      await ensureTabScripts(tabId);
      await broadcastAutoApplyProgress(tabId, {
        stage: "clicking_apply",
        stepLabel: "↗ Switched to Application Portal Tab",
        detail: "Scanning candidate form & portal controls..."
      });
    }

    await sleep(210);

    try {
      const tInfo = await chrome.tabs.get(tabId);
      if (tInfo?.status === "loading") {
        await waitForTabComplete(tabId, 5500);
      }
    } catch (err) {
  noteIgnoredError("worker:bestApply", err);
}

    await ensureTabScripts(tabId);
    const screen = await inspectTabFrames(tabId, jobMeta);
    lastScreen = screen;

    if (
      screen.hasCandidateForm ||
      (screen.inventory?.totalFields || 0) > 0 ||
      screen.isStandaloneAuthWall ||
      screen.otpChallenge?.detected ||
      screen.needsEmailVerificationBanner ||
      screen.isSubmittedConfirmation
    ) {
      return { tabId, screen, transitioned: true };
    }

    if (screen.hasApplyChoiceModal && modalClicksInTransition < 2) {
      modalClicksInTransition++;
      await broadcastAutoApplyProgress(tabId, {
        stage: "clicking_apply",
        stepLabel: "Step 2: Selecting 'Apply Manually' in Modal",
        detail: "Choosing manual application workflow..."
      });
      const modalExec = await executeAdapterAcrossTab(tabId, "clickApplyEntryButton", [], {
        topFrameFirst: true,
        timeoutMs: 4200
      });
      const mRes = (modalExec || []).map((e) => e?.result).find((r) => r?.clicked);
      if (mRes?.windowOpenUrl || mRes?.href) {
        candidateHref = mRes.windowOpenUrl || mRes.href;
      }
      continue;
    }

    // If Chrome popup blocker blocked <a target="_blank"> or window.open(url) after Step 1 tailoring expired user activation, navigate directly!
    if (
      !navigatedFallback &&
      !switchedToChildTab &&
      !findSpawnedChildTab(initialTabId, clickTs) &&
      ((iter >= 1 && modalClicksInTransition >= 1) || (iter >= 2 && !screen.hasApplyChoiceModal))
    ) {
      if (!candidateHref) {
        const capturedRes = await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            func: () => document.documentElement.getAttribute("data-jobify-last-window-open") || ""
          }),
          1200,
          null
        );
        const capUrl = capturedRes?.[0]?.result || "";
        if (/^https?:\/\//i.test(capUrl)) candidateHref = capUrl;
      }
      if (
        candidateHref &&
        /^https?:\/\//i.test(candidateHref) &&
        candidateHref !== preUrl &&
        (!screen.url || screen.url !== candidateHref)
      ) {
        navigatedFallback = true;
        await broadcastAutoApplyProgress(tabId, {
          stage: "clicking_apply",
          stepLabel: "↗ Opening Application Portal Link",
          detail: "Navigating directly to application form..."
        });
        try {
          await chrome.tabs.update(tabId, { url: candidateHref });
          await waitForTabComplete(tabId, 9500);
        } catch (err) {
  noteIgnoredError("worker:mRes", err);
}
      }
    }
  }

  return {
    tabId,
    screen: lastScreen || (await inspectTabFrames(tabId, jobMeta)),
    transitioned: false
  };
}

// End-to-End Autonomous Full Auto-Apply Workflow:
// Pull Job Details -> Tailor Resume (+ Cover Letter if needed) -> Click Apply / Modal Apply Manually -> SSO Email Gate -> Create Account / Login (+ Verify Password + Email Link/OTP) -> Extract & Cleanly Fill 1-by-1 -> Next -> Auto-Submit
const RUN_TIMEOUT_MS = 8 * 60 * 1000;
// How long a run asked to stop may take before the next run takes the slot over.
const RUN_STOP_GRACE_MS = 15000;
// Longest Jobify waits before Submit for a resume upload the site is still working on.
const ASHBY_UPLOAD_WAIT_MS = 30000;
const APPLICATION_FORM_NOT_REACHED_TEXT =
  "Jobify couldn't reach this job's application form (the page showed no form to fill). Nothing was sent. Open the job, click Apply, then choose Retry.";
// A row is mid-run only while In Flight; Needs You, Filled for review and Applied are endings.
const isRowMidRun = (app) => app?.status === "In Flight";

// Remember how signing in went on this company's career site (status only, no secrets).
async function recordPortalEvent(url, event, company = "") {
  try {
    const current = (await chrome.storage.local.get(PORTAL_ACCOUNTS_KEY))[PORTAL_ACCOUNTS_KEY] || {};
    const next = applyPortalEvent(current, { url, event, company });
    if (next !== current) await chrome.storage.local.set({ [PORTAL_ACCOUNTS_KEY]: next });
  } catch (err) {
    noteIgnoredError("worker:recordPortalEvent", err);
  }
}

async function runFullAutoApplyWorkflow(initialTabId, options = {}) {
  await recoveryReady;
  // Every run goes through the one-at-a-time queue. A run started outside it could hold the run
  // slot while a queued job started anyway; that job then gave up as "already running" and its
  // row stayed In Flight with nothing behind it. A re-trigger on the running tab restarts it.
  if (!options._fromQueue) {
    const running = runOnTab(initialTabId);
    if (running) running.abort = true;
    return enqueueAutoApplyTask((queueGen) => runFullAutoApplyWorkflow(initialTabId, { ...options, _fromQueue: true, _queueGen: queueGen }), { key: `tab:${initialTabId}` });
  }
  // This run's own state: other runs going at the same time never see or stop it.
  const ctx = { runId: "", tabId: initialTabId, abort: false, released: false, queueGen: Number.isInteger(options._queueGen) ? options._queueGen : autoApplyQueueGeneration };
  let timer = null;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      ctx.abort = true;
      resolve({ ok: false, timedOut: true });
    }, RUN_TIMEOUT_MS);
  });
  const inner = runFullAutoApplyWorkflowInner(initialTabId, options, ctx);
  const result = await Promise.race([inner, timedOut]).finally(() => clearTimeout(timer));
  if (result?.timedOut) {
    // A run waiting on a tab that never answers would keep its run slot forever. Give it a short
    // grace to stop on its own, then take the slot back; its stop checks see it was released.
    const settled = await Promise.race([inner.then(() => true, () => true), sleep(RUN_STOP_GRACE_MS).then(() => false)]);
    const ledger = await runLedger.read();
    if (!settled) {
      noteIgnoredError("worker:runTimedOut", new Error("A timed-out run did not stop; releasing the run slot"));
      ctx.released = true;
      if (ctx.runId) {
        if (activeRuns.get(ctx.runId) === ctx) activeRuns.delete(ctx.runId);
        await runLedger.finishRun(ctx.runId);
      }
    }
    const url = options.jobMeta?.url || "";
    const key = url ? jobKeyFromUrl(url) : "";
    const reason = key && ledger.submitIntents?.[key] ? "submission_unconfirmed" : "run_timed_out";
    if (url || options.applicationId) {
      await upsertApplication({
        ...(options.applicationId ? { id: options.applicationId } : {}),
        url,
        status: "Needs You",
        pipelineStage: "needs_you",
        stepLabel: `Held: ${reason}`,
        holdReason: reason,
        detail:
          reason === "submission_unconfirmed"
            ? RECOVERY_HOLD_TEXT.submission_unconfirmed
            : "This run took longer than 8 minutes and was stopped. Nothing was sent. Open the page to check its state."
      });
    }
    return { ok: false, held: true, holdReason: reason, submitted: false };
  }
  if (result?.submitted) await runLedger.confirmRun(ctx.runId);
  else await holdRowLeftInFlight(options, result);
  return result;
}

// A run can end without submitting and without holding (an error, a page that isn't a job, a
// stop). Its row must not stay In Flight with no run behind it: show why and what to do.
async function holdRowLeftInFlight(options = {}, result = null) {
  if (!options.applicationId || result?.held) return;
  try {
    const app = ((await getAllState()).applications || []).find((a) => a.id === options.applicationId);
    if (!app || !isRowMidRun(app)) return;
    await upsertApplication({
      id: app.id,
      status: "Needs You",
      pipelineStage: "needs_you",
      stepLabel: "Held: run_stopped",
      holdReason: "run_stopped",
      detail: result?.error ? `${RECOVERY_HOLD_TEXT.run_stopped} (${String(result.error).slice(0, 160)})` : RECOVERY_HOLD_TEXT.run_stopped
    });
  } catch (err) {
    noteIgnoredError("worker:holdRowLeftInFlight", err);
  }
}

async function runFullAutoApplyWorkflowInner(initialTabId, options = {}, ctx = { runId: "", tabId: initialTabId, abort: false, released: false }) {
  if (!initialTabId) {
    return { ok: false, error: "No active job tab provided." };
  }
  // A chat assistant, mail or the Hub is never a job: don't start a run or add a tracker row for it.
  const startTab = await chrome.tabs.get(initialTabId).catch(() => null);
  if (isNonJobPageUrl(options.jobMeta?.url || startTab?.url || "")) return { ok: false, error: NOT_A_JOB_PAGE };
  const earlier = runOnTab(initialTabId);
  if (earlier && earlier !== ctx) {
    // A run still working on this same tab is one being restarted, or a timed-out run that never
    // stopped. Ask it to stop; if it doesn't, release it (its stop checks see that) instead of
    // giving up and leaving this job In Flight. Runs on other tabs carry on untouched.
    earlier.abort = true;
    for (let w = 0; w < RUN_STOP_GRACE_MS / 100 && activeRuns.has(earlier.runId); w++) {
      await sleep(100);
    }
    if (activeRuns.has(earlier.runId)) {
      noteIgnoredError("worker:takeOverRunSlot", new Error("An earlier run on this tab did not stop; starting this one anyway"));
      earlier.released = true;
      activeRuns.delete(earlier.runId);
    }
  }

  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  ctx.runId = runId;
  ctx.tabId = initialTabId;
  if (!ctx.released) activeRuns.set(runId, ctx);
  // Stop bumps the queue generation: a run queued before it stops even if it had not registered yet.
  const stopRequested = () => ctx.abort || ctx.released || (Number.isInteger(ctx.queueGen) && ctx.queueGen !== autoApplyQueueGeneration);
  await runLedger.beginRun({
    runId,
    tabId: initialTabId,
    url: options.jobMeta?.url || "",
    company: options.jobMeta?.company || "",
    title: options.jobMeta?.title || ""
  });
  const silentBackground = Boolean(options.silentBackground);
  const startedAtMs = Date.now();
  let tabId = initialTabId;
  let totalFilledFields = 0;
  const collectedFieldsLog = [];
  let latestFieldResults = [];
  let latestAdapter = null;
  let state = null;
  let tailoredResume = null;
  let tailoredCoverLetter = null;
  let verificationRecord = null;
  let eligibility = null;
  let evidenceBank = null;
  let resumeDiffItems = [];
  let resumeUploadedInSession = false;
  let resumeUploadFailedInSession = false;
  let authOrSubmitTriggerMs = Date.now();
  let activeJobMeta = options.jobMeta || {};
  const authHistory = { triedSignIn: false, createdAccount: false, verifiedEmailLink: false };
  const swKeepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch (err) {
  noteIgnoredError("worker:runFullAutoApplyWorkflow", err);
}
  }, 12000);

  const syncInFlightApplication = async (appPatch = {}, progressPatch = null) => {
    const linkUrl = appPatch.url || activeJobMeta.url || options.jobMeta?.url || "";
    const comp = appPatch.company || activeJobMeta.company || options.jobMeta?.company || labelFromJobUrl(linkUrl) || "Job posting";
    const role = appPatch.role || activeJobMeta.title || options.jobMeta?.title || "Job posting";
    const loc = appPatch.location || activeJobMeta.location || options.jobMeta?.location || "";
    const ats = appPatch.ats || activeJobMeta.ats || options.jobMeta?.ats || "Career Portal";
    const url = appPatch.url || activeJobMeta.url || options.jobMeta?.url || "";
    const resumeFile =
      appPatch.resumeUsed ||
      tailoredResume?.fileName ||
      formatCompanyResumeFileName(comp, "Resume", state?.profile?.personal);

    const liveTab = tabId ? await chrome.tabs.get(tabId).catch(() => null) : null;
    const isSubmittedState =
      appPatch.status === "Applied" || String(appPatch.pipelineStage || "").toLowerCase() === "submitted";

    const savedApp = await upsertApplication({
      ...(options.applicationId ? { id: options.applicationId } : {}),
      ...(options.allowReapply ? { allowReapply: true } : {}),
      company: comp,
      role,
      location: loc,
      ats,
      url,
      currentTabUrl: liveTab?.url || url,
      workerTabId: isSubmittedState && silentBackground ? null : liveTab?.id || tabId || null,
      workerWindowId: isSubmittedState && silentBackground ? null : liveTab?.windowId || null,
      matchScore: appPatch.matchScore ?? activeJobMeta.matchScore ?? options.jobMeta?.matchScore ?? null,
      resumeUsed: resumeFile,
      tailoredResumeId: tailoredResume?.id || null,
      coverLetterId: tailoredCoverLetter?.id || null,
      resumeDiff: resumeDiffItems,
      filledCount: totalFilledFields,
      elapsedSeconds: activeRunSeconds(startedAtMs),
      ...appPatch
    });
    if (savedApp?.id && !options.applicationId) {
      options.applicationId = savedApp.id;
    }
    if (progressPatch) {
      await broadcastAutoApplyProgress(tabId, {
        ...progressPatch,
        applicationId: savedApp?.id || null,
        company: comp,
        role,
        ats,
        url,
        workerTabId: savedApp?.workerTabId || null,
        pipelineStage: savedApp?.pipelineStage || progressPatch.stage,
        application: savedApp
      });
    }
    return savedApp;
  };

  const emitWorkflowProgress = (patch = {}, targetTabId = tabId) =>
    broadcastAutoApplyProgress(targetTabId, {
      applicationId: options.applicationId || null,
      company: activeJobMeta.company || options.jobMeta?.company || "",
      role: activeJobMeta.title || options.jobMeta?.title || "",
      ats: activeJobMeta.ats || options.jobMeta?.ats || "Career Portal",
      url: activeJobMeta.url || options.jobMeta?.url || "",
      ...patch
    });

  const pollAndActivateVerificationLink = async (currentState, screenUrl) => {
    for (let poll = 1; poll <= 10; poll++) {
      if (stopRequested()) throw new Error("Stopped by user.");
      await emitWorkflowProgress({
        stage: "verifying_email_link",
        stepLabel: `Checking Email for Verification Link (${poll}/10)`,
        detail: `Looking for account activation email in ${currentState.credentials.portalEmail}...`
      });
      const linkRes = await fetchVerificationLinkDualEngine(currentState, {
        tabUrl: screenUrl,
        sinceEpochMs: authOrSubmitTriggerMs
      });
      if (linkRes?.ok && linkRes.verificationUrl) {
        await emitWorkflowProgress({
          stage: "activating_email_link",
          stepLabel: "Activating Candidate Account via Email Link",
          detail: `Verified via ${linkRes.source} — completing portal sign-in...`
        });
        const opened = await activateEmailVerificationLink(linkRes.verificationUrl, screenUrl, currentState.credentials);
        if (!opened) return false;
        authHistory.verifiedEmailLink = true;
        await sleep(700);
        return true;
      }
      await sleep(2400);
    }
    return false;
  };

  try {
    state = await getAllState();
    if (!silentBackground) {
      try {
        await chrome.tabs.update(tabId, { active: true });
      } catch (err) {
  noteIgnoredError("worker:pollAndActivateVerificationLink", err);
}
    }
    await ensureTabScripts(tabId);
    // The human-fix watcher may be clicking Submit on this tab right now. Let it finish
    // (the loop below then sees the confirmation page), and disarm it so it can't fire mid-run.
    for (let w = 0; w < 80 && humanFixResumeTabs.has(tabId); w++) {
      await sleep(250);
    }
    await executeAdapterAcrossTab(tabId, "clearHumanAssistHighlights", [], { timeoutMs: 3000 }).catch(() => null);

    await syncInFlightApplication(
      {
        status: "In Flight",
        pipelineStage: "in_flight",
        stepLabel: "Reading job description...",
        detail: "Scanning job description, posted salary & application portal controls...",
        resumeStatus: "Analyzing JD",
        coverLetterStatus: "Checking"
      },
      {
        running: true,
        completed: false,
        error: null,
        stage: "extracting_job",
        stepLabel: "Taking Control — Pulling Job Details & Requirements",
        detail: "Scanning job description, posted salary & application portal controls..."
      }
    );

    const initialScreen = await waitForActionableJobScreen(tabId, options.jobMeta || null, 6500);
    const screenMeta = initialScreen.jobMeta || {};
    const optMeta = options.jobMeta || {};
    const optDesc = String(optMeta.description || "").trim();
    const screenDesc = String(screenMeta.description || "").trim();
    const useOptDesc =
      optDesc.length >= 60 && (!screenDesc || !screenDesc.includes(optDesc.slice(0, 50)));
    const jobMeta = {
      ...screenMeta,
      ...optMeta,
      description: useOptDesc
        ? optDesc
        : screenDesc.length >= optDesc.length
          ? screenDesc
          : optDesc,
      company: optMeta.company || screenMeta.company || "",
      title: optMeta.title || screenMeta.title || "",
      location: optMeta.location || screenMeta.location || "",
      url: optMeta.url || screenMeta.url || ""
    };
    activeJobMeta = jobMeta;

    // Avature's application steps (Login, Register, CompleteApplication) show no job details; the
    // job's own page on the same site does. A portal page title ("Koch Home Page") is replaced too.
    const pageUrlForDetail = String(initialScreen.url || jobMeta.url || "");
    if (
      /\.avature\.net\//i.test(pageUrlForDetail) &&
      (String(jobMeta.description || "").trim().length < 140 || !jobMeta.title || isPageTitleNotRole(jobMeta.title))
    ) {
      const detailRes = await executeAdapterAcrossTab(tabId, "fetchAvatureJobDetail", [], { topFrameFirst: true, topFrameOnly: true, timeoutMs: 8000 }).catch(() => null);
      const detail = (detailRes || []).map((r) => r?.result).find(Boolean);
      if (detail) {
        if (detail.title && (!jobMeta.title || isPageTitleNotRole(jobMeta.title))) jobMeta.title = detail.title;
        if (String(detail.description || "").trim().length > String(jobMeta.description || "").trim().length) jobMeta.description = detail.description.trim();
        if (!jobMeta.company && detail.company) jobMeta.company = detail.company;
        if (!jobMeta.location && detail.location) jobMeta.location = detail.location;
      }
    }

    if (String(jobMeta.description || "").trim().length < 140 && (jobMeta.url || initialScreen.url)) {
      try {
        const cachedJobs = (await readCachedJobFeed())?.jobs || [];
        const targetCanon = canonicalJobUrl(jobMeta.url || initialScreen.url || "");
        const matchedFeedJob = targetCanon
          ? cachedJobs.find((j) => canonicalJobUrl(j?.url) === targetCanon)
          : null;
        if (matchedFeedJob) {
          let hydrated = matchedFeedJob;
          if ((!hydrated.description || hydrated.description.trim().length < 140) && hydrated.descriptionStatus !== "full") {
            hydrated = await withTimeout(hydrateJob(hydrated), 4500, hydrated);
          }
          if (hydrated?.description && hydrated.description.trim().length > String(jobMeta.description || "").trim().length) {
            jobMeta.description = hydrated.description.trim();
            if (!jobMeta.company && hydrated.company) jobMeta.company = hydrated.company;
            if (!jobMeta.title && hydrated.title) jobMeta.title = hydrated.title;
            if (!jobMeta.location && hydrated.location) jobMeta.location = hydrated.location;
            if (!jobMeta.ats && hydrated.ats) jobMeta.ats = hydrated.ats;
            activeJobMeta = jobMeta;
          }
        }
      } catch (err) {
        noteIgnoredError("worker:hydrateFeedJob", err);
      }
    }

    const holdCurrentJob = async ({
      decision = "hold",
      holdReason = "verification_failed",
      detail = "Held for review.",
      isTruthFailure = true,
      requirementMap = null,
      auditRecord = null,
      stage = "needs_review",
      extraReturn = {}
    }) => {
      const isSkip = decision === "skip";
      const stepLabel = isSkip
        ? `Skipped (${holdReason})`
        : holdReason === "dry_run"
          ? "Dry-Run Ready (Review before submit)"
          : `Held: ${holdReason}`;
      const savedApp = await syncInFlightApplication(
        {
          url: jobMeta.url || initialScreen.url || "",
          status: isSkip ? "Skipped" : "Needs You",
          pipelineStage: isSkip ? "skipped" : "needs_you",
          stepLabel,
          detail,
          holdReason,
          fieldResults: latestFieldResults,
          adapter: latestAdapter,
          consentItems: extraReturn.consentItems || [],
          isTruthFailure: Boolean(isTruthFailure),
          mustHaveCoveragePct: requirementMap?.mustHaveCoveragePct ?? auditRecord?.mustHaveCoveragePct ?? null,
          keywordCoveragePct: requirementMap?.keywordCoveragePct ?? auditRecord?.keywordCoveragePct ?? null,
          gaps: requirementMap?.gaps || auditRecord?.gaps || [],
          auditRecordId: auditRecord?.id || null,
          resumeStatus: tailoredResume ? "Verified" : "Held",
          coverLetterStatus: tailoredCoverLetter ? "Verified" : "Optional",
          notes: detail
        },
        {
          running: false,
          completed: false,
          stage,
          stepLabel: isSkip ? `${stepLabel}` : holdReason === "dry_run" ? `${stepLabel}` : `${stepLabel}`,
          detail,
          holdReason,
          isTruthFailure: Boolean(isTruthFailure)
        }
      );
      return {
        ok: true,
        submitted: false,
        held: !isSkip,
        skipped: isSkip,
        decision,
        holdReason,
        isTruthFailure: Boolean(isTruthFailure),
        dryRun: holdReason === "dry_run",
        tabId,
        totalFilledFields,
        tailoredResumeFile: tailoredResume?.fileName || null,
        coverLetterFile: tailoredCoverLetter?.fileName || null,
        auditRecord,
        application: savedApp,
        ...extraReturn
      };
    };

    try {
      evidenceBank = resolveRuntimeEvidenceBank(await loadLocalEvidenceBank(), state);
    } catch (evErr) {
      return await holdCurrentJob({
        holdReason: "missing_evidence_bank",
        detail: evErr?.message || "Local evidence bank could not be loaded.",
        isTruthFailure: true
      });
    }

    // Step 1: Verified Eligibility + Tailor ATS Resume (or Verified Standard Resume when tailorResume === false)
    const needResumeTailor = options.tailorResume !== false;
    const needCoverLetter = Boolean(jobMeta.mentionsCoverLetter || initialScreen.inventory?.requiresCoverLetter);

    await syncInFlightApplication(
      {
        status: "In Flight",
        pipelineStage: "in_flight",
        stepLabel: needResumeTailor
          ? `Tailoring & verifying résumé (${formatCompanyResumeFileName(jobMeta.company, "Resume", state.profile?.personal)})...`
          : "Verifying job eligibility & standard résumé...",
        detail: "Mapping requirements to evidence bank and verifying facts...",
        resumeStatus: needResumeTailor ? "Tailoring..." : "Verifying...",
        coverLetterStatus: needCoverLetter ? "Tailoring..." : "Optional"
      },
      {
        stage: needResumeTailor ? "tailoring_resume" : "verifying_eligibility",
        stepLabel: needResumeTailor
          ? `Step 1: Verified Tailoring for ${jobMeta.company || "Role"}`
          : `Step 1: Verifying Eligibility & Standard Resume`,
        detail: "Checking knockouts, evidence coverage & factual claims..."
      }
    );

    if (needResumeTailor) {
      try {
        const trOut = await buildAndSaveTailoredResume(jobMeta, state, options.preferredModel || null, {
          applicationId: options.applicationId,
          resumeFocus: options.resumeFocus || "",
          evidenceBank,
          manualApply: Boolean(options.manualApply)
        });
        tailoredResume = trOut.record;
        verificationRecord = { ...trOut.verificationResult, auditRecord: trOut.auditRecord || trOut.verificationResult?.auditRecord };
        eligibility = trOut.verificationResult?.eligibility;
        resumeDiffItems = buildResumeDiffForJob(state, tailoredResume);
      } catch (tailorErr) {
        const softCoverageHolds = new Set(["insufficient_must_have_coverage", "requirements_unreadable", "extraction_failed"]);
        const isHardSkipOrKnockout = tailorErr?.auditRecord?.decision === "skip" || !softCoverageHolds.has(tailorErr?.holdReason);
        let fallbackStdBase64 = null;
        if (!isHardSkipOrKnockout) {
          const expectedHash = evidenceBank?.standardResume?.sha256;
          const stdB64 = await loadVerifiedStandardResumePdfBase64(evidenceBank).catch(() => null);
          const actualHash = stdB64 ? await sha256HexFromBase64(stdB64) : null;
          if (stdB64 && expectedHash && actualHash === expectedHash && countPdfPages(stdB64) === 1) {
            fallbackStdBase64 = stdB64;
          }
        }
        if (isHardSkipOrKnockout || !fallbackStdBase64) {
          return await holdCurrentJob({
            decision: tailorErr?.auditRecord?.decision || "hold",
            holdReason: tailorErr?.holdReason || "verification_failed",
            detail: tailorErr?.message || "Verified resume tailoring failed.",
            isTruthFailure: tailorErr?.isTruthFailure !== false,
            requirementMap: tailorErr?.auditRecord?.requirementMap || null,
            auditRecord: tailorErr?.auditRecord || null
          });
        }
        const stdFileName = formatCompanyResumeFileName(jobMeta.company, "Resume", state.profile?.personal);
        tailoredResume = await saveTailoredResume({
          company: jobMeta.company || "Target Company",
          role: jobMeta.title || "Software Engineer",
          url: jobMeta.url || "",
          fileName: stdFileName,
          modelUsed: "verified-standard-resume",
          fellBack: true,
          usedStandardResumeFallback: true,
          pdfEngine: "verified-standard-resume",
          verification: {
            passed: true,
            blockers: [],
            warnings: [],
            verifiedStandardResumeSha256: evidenceBank.standardResume.sha256
          },
          auditRecordId: tailorErr?.auditRecord?.id || null,
          tailored: evidenceBank.standardResume?.tailored || null,
          pdfBase64: fallbackStdBase64
        });
        verificationRecord = tailorErr?.verificationResult || {
          ok: false,
          decision: "hold",
          holdReason: tailorErr?.holdReason || "verification_failed",
          detail: tailorErr?.message || "Held for review before final submit.",
          isTruthFailure: tailorErr?.isTruthFailure !== false,
          requirementMap: tailorErr?.auditRecord?.requirementMap || null,
          auditRecord: tailorErr?.auditRecord || null
        };
        eligibility = tailorErr?.auditRecord?.eligibility || {
          eligible: false,
          decision: "hold",
          holdReason: tailorErr?.holdReason || "verification_failed",
          detail: tailorErr?.message || "Held for review before final submit.",
          isTruthFailure: tailorErr?.isTruthFailure !== false
        };
      }
    } else {
      const stdOut = await prepareVerifiedStandardResumeRecord(jobMeta, state, evidenceBank, {
        applicationId: options.applicationId,
        manualApply: Boolean(options.manualApply)
      });
      if (!stdOut.ok || stdOut.decision !== "ready") {
        return await holdCurrentJob({
          decision: stdOut.decision || "hold",
          holdReason: stdOut.holdReason || "verification_failed",
          detail: stdOut.detail || "Job did not pass eligibility or standard resume verification.",
          isTruthFailure: stdOut.isTruthFailure !== false,
          requirementMap: stdOut.requirementMap || null,
          auditRecord: stdOut.auditRecord || null
        });
      }
      tailoredResume = stdOut.record;
      verificationRecord = stdOut;
      eligibility = stdOut.eligibility;
      resumeDiffItems = buildResumeDiffForJob(state, tailoredResume);
    }

    if (needCoverLetter) {
      try {
        tailoredCoverLetter = await buildAndSaveCoverLetter(jobMeta, state, "Concise & Technical", { evidenceBank });
      } catch (clErr) {
        return await holdCurrentJob({
          holdReason: clErr?.holdReason || "cover_letter_verification_failed",
          detail: clErr?.message || "Cover letter failed factual verification.",
          isTruthFailure: clErr?.isTruthFailure !== false,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }
    }

    state = await getAllState();
    await syncInFlightApplication({
      status: "In Flight",
      pipelineStage: "in_flight",
      stepLabel: "Verified résumé ready · Opening application form...",
      matchScore: verificationRecord?.requirementMap?.mustHaveCoveragePct ?? 90,
      mustHaveCoveragePct: verificationRecord?.requirementMap?.mustHaveCoveragePct ?? null,
      keywordCoveragePct: verificationRecord?.requirementMap?.keywordCoveragePct ?? null,
      gaps: verificationRecord?.requirementMap?.gaps || [],
      auditRecordId: verificationRecord?.auditRecord?.id || null,
      resumeStatus: "Verified",
      coverLetterStatus: tailoredCoverLetter ? "Verified" : "Optional",
      resumeDiff: resumeDiffItems
    });

    if (stopRequested()) throw new Error("Stopped by user.");

    // Step 2: Click "Apply Now" / Workday "Apply" -> "Apply Manually" modal if on the job posting gate
    const preApplyCheck = await waitForActionableJobScreen(tabId, jobMeta, 4000);
    let applyGateClicks = 0;
    let lastApplyGateUrl = "";
    if (
      preApplyCheck.hasApplyChoiceModal ||
      (preApplyCheck.hasApplyButton &&
        !preApplyCheck.hasCandidateForm &&
        !preApplyCheck.isStandaloneAuthWall &&
        !preApplyCheck.otpChallenge?.detected)
    ) {
      applyGateClicks++;
      lastApplyGateUrl = (preApplyCheck.url || "").split("#")[0];
      await syncInFlightApplication(
        {
          status: "In Flight",
          pipelineStage: "in_flight",
          stepLabel: "Opening application portal...",
          detail: "Clicking Apply & advancing to candidate portal..."
        },
        {
          stage: "clicking_apply",
          stepLabel: preApplyCheck.hasApplyChoiceModal
            ? "Step 2: Selecting 'Apply Manually' in Modal"
            : "Step 2: Clicking Apply & Selecting Manual Flow",
          detail: "Opening candidate application portal..."
        }
      );
      authOrSubmitTriggerMs = Date.now();
      const step2Out = await executeStep2ApplyAndTransition(tabId, jobMeta, silentBackground, stopRequested);
      tabId = step2Out.tabId;
      ctx.tabId = tabId;
    }

    // Step 3..6: Autonomous Modal/Apply Gate + Multi-Stage Auth + Email OTP/Link + Clean 1-by-1 Fill + Next + Self-Healing Auto-Submit Loop
    let authAttempts = 0;
    // The site's own sign-in error, and how many times in a row it said the same thing.
    let lastAuthError = "";
    let sameAuthErrorCount = 0;
    let portalAuthKind = "";
    let portalFormRecorded = false;
    let nextHealAttempts = 0;
    let submitHealAttempts = 0;
    let skipNextCleanFillOnce = false;
    let formReachRetried = false;
    let resumeRetryStepSig = "";

    const expectedResumeFileName = () =>
      tailoredResume?.fileName || formatCompanyResumeFileName(jobMeta.company, "Resume", state?.profile?.personal);
    const inspectMeta = () => ({ ...jobMeta, expectedResumeFileName: expectedResumeFileName() });

    const buildHealOptions = (currentState) => {
      const fileName = expectedResumeFileName();
      return {
        resumeChoice: tailoredResume?.id || currentState.settings?.defaultResumeVariant || "one_page",
        resumePdfPayload:
          tailoredResume?.pdfBase64 && tailoredResume?.verification?.passed === true
            ? { fileName, mimeType: "application/pdf", base64: tailoredResume.pdfBase64 }
            : null,
        topJobMeta: { ...jobMeta, eligible: Boolean(eligibility?.eligible), expectedResumeFileName: fileName },
        coverLetterRecord: tailoredCoverLetter,
        coverLetterText: tailoredCoverLetter?.coverLetter || "",
        coverLetterPdfPayload: tailoredCoverLetter?.pdfBase64
          ? { fileName: tailoredCoverLetter.fileName, base64: tailoredCoverLetter.pdfBase64 }
          : null
      };
    };

    // Google / Microsoft / Apple / Okta sign-in, account choice and "Allow" screens are the user's own
    // step. Jobify never drives them: the run holds as Needs You and resumes when the user retries.
    const holdForIdentityProviderSignIn = async (providerUrl = "") => {
      const host = hostFromUrl(providerUrl) || "the sign-in provider";
      await recordPortalEvent(initialScreen?.url || jobMeta?.url || providerUrl, "needs_sign_in", jobMeta?.company);
      return await holdCurrentJob({
        holdReason: "sign_in_required",
        detail: `This portal asks you to sign in with ${host}. Jobify never types your password, picks an account or clicks Allow there. Finish signing in yourself in the open tab, then choose Retry.`,
        isTruthFailure: false,
        requirementMap: verificationRecord?.requirementMap || null,
        auditRecord: verificationRecord?.auditRecord || null,
        extraReturn: { signInHost: host }
      });
    };

    const driveChildOAuthOrPortalTab = async (childTabId, openerTabId, currentState) => {
      if (!childTabId) return { targetTabId: openerTabId, closedPopup: false };
      await waitForTabComplete(childTabId, 10000);

      for (let oauthStep = 1; oauthStep <= 6; oauthStep++) {
        if (stopRequested()) break;
        const childInfo = await chrome.tabs.get(childTabId).catch(() => null);
        if (!childInfo) {
          // OAuth popup completed and closed itself via window.close() — return control to opener job tab!
          await waitForTabSettle(openerTabId, 900, 4500);
          return { targetTabId: openerTabId, closedPopup: true };
        }

        if (isIdentityProviderUrl(childInfo.url || childInfo.pendingUrl || "")) {
          return { targetTabId: childTabId, closedPopup: false, needsIdentityProviderSignIn: true };
        }
        await ensureTabScripts(childTabId);
        const childScreen = await inspectTabFrames(childTabId, jobMeta);

        if (
          childScreen.hasCandidateForm ||
          (childScreen.inventory?.totalFields || 0) > 0 ||
          childScreen.isSubmittedConfirmation
        ) {
          await notifyOpenerTabHandoff(openerTabId, childTabId, silentBackground);
          return { targetTabId: childTabId, closedPopup: false };
        }

        if (childScreen.isOAuthProviderPage) {
          return { targetTabId: childTabId, closedPopup: false, needsIdentityProviderSignIn: true };
        }

        if (childScreen.isStandaloneAuthWall) {
          await emitWorkflowProgress({
            stage: "portal_auth",
            stepLabel: `Completing OAuth Sign-In Window (Step ${oauthStep})`,
            detail: `Selecting ${currentState.credentials.portalEmail} & authorizing portal access...`
          }, openerTabId);
          await executeAdapterAcrossTab(
            childTabId,
            "performAutonomousAuth",
            [credentialsForInjection(currentState.credentials), authHistory, currentState.profile],
            { timeoutMs: 14000 }
          );
          await sleep(750);
          const stillOpen = await chrome.tabs.get(childTabId).catch(() => null);
          if (!stillOpen) {
            await waitForTabSettle(openerTabId, 900, 4500);
            return { targetTabId: openerTabId, closedPopup: true };
          }
          await waitForTabSettle(childTabId, 900, 4000);
          continue;
        }

        await sleep(500);
      }

      const finalCheck = await chrome.tabs.get(childTabId).catch(() => null);
      if (!finalCheck) {
        await waitForTabSettle(openerTabId, 900, 4500);
        return { targetTabId: openerTabId, closedPopup: true };
      }
      await notifyOpenerTabHandoff(openerTabId, childTabId, silentBackground);
      return { targetTabId: childTabId, closedPopup: false };
    };

    for (let stepIdx = 1; stepIdx <= 20; stepIdx++) {
      if (stopRequested()) throw new Error("Stopped by user.");

      // If current tabId was an OAuth popup that closed itself, recover back to initialTabId
      const activeTabCheck = await chrome.tabs.get(tabId).catch(() => null);
      if (!activeTabCheck && tabId !== initialTabId) {
        const initCheck = await chrome.tabs.get(initialTabId).catch(() => null);
        if (initCheck) {
          tabId = initialTabId;
          ctx.tabId = tabId;
        }
      }

      const currentTabInfo = await chrome.tabs.get(tabId).catch(() => null);
      const currentTabUrl = currentTabInfo?.url || currentTabInfo?.pendingUrl || "";
      if (isIdentityProviderUrl(currentTabUrl)) {
        return await holdForIdentityProviderSignIn(currentTabUrl);
      }

      await ensureTabScripts(tabId);
      state = await getAllState();
      let screen = await inspectTabFrames(tabId, inspectMeta());
      if (screen.isOAuthProviderPage) {
        return await holdForIdentityProviderSignIn(currentTabUrl);
      }

      // If page just navigated/transitioned and SPA form controls haven't hydrated yet, wait & scroll for hydration
      if (
        !screen.isSubmittedConfirmation &&
        !screen.hasApplyChoiceModal &&
        !screen.hasApplyButton &&
        !screen.otpChallenge?.detected &&
        !screen.needsEmailVerificationBanner &&
        !screen.isStandaloneAuthWall &&
        (screen.inventory?.totalFields || 0) === 0
      ) {
        await emitWorkflowProgress({
          stage: "loading_form",
          stepLabel: "Step 3: Loading Application Form Controls...",
          detail: "Waiting for portal fields & embedded form sections to hydrate..."
        });
        for (let h = 0; h < 9; h++) {
          await sleep(420);
          await ensureTabScripts(tabId);
          screen = await inspectTabFrames(tabId, inspectMeta());
          if (
            screen.isSubmittedConfirmation ||
            screen.hasApplyChoiceModal ||
            screen.otpChallenge?.detected ||
            screen.needsEmailVerificationBanner ||
            screen.isStandaloneAuthWall ||
            (screen.inventory?.totalFields || 0) > 0
          ) {
            break;
          }
        }
      }

      // Check A: Submission Confirmation Banner Reached!
      if (screen.isSubmittedConfirmation) {
        const receipt = buildSubmissionReceipt(
          jobMeta,
          state,
          tailoredResume,
          tailoredCoverLetter,
          collectedFieldsLog,
          totalFilledFields,
          startedAtMs
        );
        const finalApp = await syncInFlightApplication(
          {
            url: screen.url || jobMeta.url || "",
            status: "Applied",
            pipelineStage: "submitted",
            stepLabel: "Submitted",
            holdReason: null,
            isTruthFailure: false,
            detail: `Submitted via ${jobMeta.ats || "Career Portal"} · ${receipt.totalFields} fields filled · 0 skipped`,
            resumeStatus: "Attached",
            coverLetterStatus: tailoredCoverLetter ? "Attached" : "Not Required",
            fieldsReceipt: receipt.fields,
            resumeDiff: resumeDiffItems,
            filledCount: receipt.totalFields,
            elapsedSeconds: receipt.elapsedSeconds,
            notes: `Full Auto-Apply submitted (${receipt.totalFields} fields filled cleanly${receipt.elapsedSeconds ? ` in ${receipt.elapsedSeconds}s` : ""}).`
          },
          {
            running: false,
            completed: true,
            stage: "completed",
            stepLabel: "Application Submitted!",
            detail: `Logged ${jobMeta.company || "Role"} as Applied (${receipt.totalFields} fields filled).`
          }
        );
        chrome.action.setBadgeText({ text: "✓", tabId }).catch((err) => noteIgnoredError("worker:driveChildOAuthOrPortalTab", err));
        chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId }).catch((err) => noteIgnoredError("worker:driveChildOAuthOrPortalTab", err));
        return {
          ok: true,
          submitted: true,
          tabId,
          totalFilledFields: receipt.totalFields,
          tailoredResumeFile: tailoredResume?.fileName || null,
          coverLetterFile: tailoredCoverLetter?.fileName || null,
          fieldsReceipt: receipt.fields,
          resumeDiff: resumeDiffItems,
          application: finalApp
        };
      }

      // Check A2: Open "Start Your Application" Choice Modal ("Apply Manually") OR Secondary Tab Apply Gate!
      const cleanScreenUrl = (screen.url || "").split("#")[0];
      if (
        (screen.hasApplyChoiceModal ||
          (screen.hasApplyButton &&
            !screen.hasCandidateForm &&
            (screen.inventory?.totalFields || 0) === 0 &&
            cleanScreenUrl !== lastApplyGateUrl)) &&
        applyGateClicks < 3
      ) {
        applyGateClicks++;
        lastApplyGateUrl = cleanScreenUrl;
        await emitWorkflowProgress({
          stage: "clicking_apply",
          stepLabel: screen.hasApplyChoiceModal
            ? "Selecting 'Apply Manually' in Modal"
            : "Clicking Apply Entry Button",
          detail: "Advancing past portal entry gate..."
        });
        authOrSubmitTriggerMs = Date.now();
        const gateOut = await executeStep2ApplyAndTransition(tabId, jobMeta, silentBackground, stopRequested);
        tabId = gateOut.tabId;
        ctx.tabId = tabId;
        continue;
      }

      // Check B: Email OTP / Security Code Challenge Detected!
      const hasUnfilledCandidateForm =
        screen.hasCandidateForm && (screen.inventory?.emptyRequiredCount || 0) >= 3 && totalFilledFields === 0;
      if (screen.otpChallenge?.detected && !hasUnfilledCandidateForm) {
        let otpCode = null;
        let otpSource = "";
        for (let poll = 1; poll <= 14; poll++) {
          if (stopRequested()) throw new Error("Stopped by user.");
          await syncInFlightApplication(
            {
              status: "In Flight",
              pipelineStage: "in_flight",
              stepLabel: `Reading Email OTP (${poll}/14)...`,
              detail: `Checking ${state.credentials.portalEmail} for verification code...`
            },
            {
              stage: "waiting_otp",
              stepLabel: `Reading Email OTP (Attempt ${poll}/14)`,
              detail: `Checking ${state.credentials.portalEmail} for verification code...`
            }
          );
          const otpRes = await fetchOtpDualEngine(state, {
            tabUrl: screen.url,
            sinceEpochMs: authOrSubmitTriggerMs
          });
          if (otpRes?.ok && otpRes.otp) {
            otpCode = otpRes.otp;
            otpSource = otpRes.source || "gmail";
            break;
          }
          await sleep(2800);
        }

        if (!otpCode) {
          await syncInFlightApplication(
            {
              status: "Needs You",
              pipelineStage: "needs_you",
              stepLabel: "Waiting for OTP verification code",
              detail: `No recent OTP found in ${state.credentials.portalEmail} yet.`
            },
            {
              running: false,
              completed: false,
              stage: "paused_otp",
              stepLabel: "Waiting for Verification Code",
              detail: `No recent OTP found in ${state.credentials.portalEmail} yet — enter code to finish.`
            }
          );
          return { ok: true, submitted: false, pausedForOtp: true, tabId, totalFilledFields };
        }

        await emitWorkflowProgress({
          stage: "filling_otp",
          stepLabel: `Filling OTP Code (${otpCode})`,
          detail: `Retrieved via ${otpSource} — verifying code & continuing...`
        });

        await executeAdapterAcrossTab(tabId, "fillOtpChallengeAndSubmit", [otpCode]);

        await waitForTabSettle(tabId, 1500, 7000);
        continue;
      }

      // Check B2: Email Verification / Activation Link Banner Detected!
      if (screen.needsEmailVerificationBanner && !authHistory.verifiedEmailLink) {
        const activated = await pollAndActivateVerificationLink(state, screen.url);
        if (activated) {
          await waitForTabSettle(tabId, 900, 5000);
          continue;
        }
      }

      // Hold immediately on CAPTCHA or explicit GDPR consent gates before attempting auth or submission
      if (screen.hardBlocker?.blocked) {
        return await holdCurrentJob({
          holdReason: "captcha_blocked",
          detail: screen.hardBlocker.reason || "CAPTCHA challenge requires manual verification.",
          isTruthFailure: false,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }

      if (screen.consentRequired && !screen.isSubmittedConfirmation) {
        return await holdCurrentJob({
          holdReason: "consent_required",
          detail: `Explicit GDPR / data-privacy consent${screen.consentButtonText ? ` ('${screen.consentButtonText}')` : ""} is required before proceeding.`,
          isTruthFailure: false,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }

      // Check C: Standalone Portal Auth (Guest Bypass -> Multi-Provider SSO "Sign in with Google" -> OAuth Account Chooser -> Email Gate -> Create Account <-> Sign In!)
      if (screen.isStandaloneAuthWall && authAttempts < 8) {
        const hasPortalPassword = Boolean(String(state.credentials?.portalPassword || "").trim());
        const canProceedWithoutPassword = Boolean(
          screen.hasGuestAuthBypass ||
            screen.hasSsoAuthGate ||
            screen.isOAuthProviderPage ||
            screen.hasEmailAuthGate
        );
        if (!hasPortalPassword && !canProceedWithoutPassword) {
          await recordPortalEvent(screen.url, "needs_password", jobMeta?.company);
          const vaultDetail = "Open Hub → Vault once to save your portal password for automatic login & signup.";
          await syncInFlightApplication(
            {
              status: "Needs You",
              pipelineStage: "needs_you",
              stepLabel: "Save your portal password in Hub → Vault",
              detail: vaultDetail,
              notes: vaultDetail,
              workerTabId: tabId,
              needsYouReason: "missing_portal_password",
              errorFields: [],
              validationErrors: []
            },
            {
              running: false,
              completed: false,
              stage: "needs_review",
              stepLabel: "Set Portal Password in Vault",
              detail: vaultDetail
            }
          );
          return {
            ok: true,
            submitted: false,
            pausedForCredentials: true,
            tabId,
            totalFilledFields,
            tailoredResumeFile: tailoredResume?.fileName || null
          };
        }

        // The same sign-in error twice in a row means retrying won't help, and repeated failed
        // sign-ins can lock the account. Stop and show the site's own words.
        const authErrorNow = String(screen.authErrorText || "").replace(/\s+/g, " ").trim().slice(0, 240);
        if (authErrorNow) {
          sameAuthErrorCount = authErrorNow === lastAuthError ? sameAuthErrorCount + 1 : 1;
          lastAuthError = authErrorNow;
        } else {
          sameAuthErrorCount = 0;
        }
        if (sameAuthErrorCount >= 2) {
          await recordPortalEvent(screen.url || jobMeta?.url || "", "needs_sign_in", jobMeta?.company);
          const site = hostFromUrl(screen.url || jobMeta?.url || "") || "This site";
          return await holdCurrentJob({
            holdReason: "sign_in_required",
            detail: `${site} would not let Jobify sign in or create the account. It said: "${authErrorNow}". Fix it in the tab (or in Hub → Portal logins), then run the job again. Nothing was sent.`,
            isTruthFailure: false,
            requirementMap: verificationRecord?.requirementMap || null,
            auditRecord: verificationRecord?.auditRecord || null
          });
        }

        authAttempts++;
        authOrSubmitTriggerMs = Date.now();
        if (!portalAuthKind || portalAuthKind === "guest") portalAuthKind = screen.hasGuestAuthBypass ? "guest" : "account";
        const authStepLbl = screen.hasGuestAuthBypass
          ? "Bypassing Login Gate ('Apply as Guest')"
          : screen.isOAuthProviderPage
          ? `Completing OAuth Account Selection (${state.credentials.portalEmail})`
          : screen.hasSsoAuthGate
          ? "Selecting 'Sign in with Google' on SSO Portal"
          : screen.hasEmailAuthGate
          ? "Selecting 'Sign in with Email' & Authenticating"
          : authHistory.createdAccount
          ? "Completing Post-Signup Portal Sign In"
          : screen.authMode === "create"
          ? "Creating Candidate Account (Filling All Registration Fields)"
          : "Portal Sign In / Create Account";

        await syncInFlightApplication(
          {
            status: "In Flight",
            pipelineStage: "in_flight",
            stepLabel: authStepLbl.replace(/^[^\w]+/, "").trim(),
            detail: `Authenticating with ${state.credentials.portalEmail}...`
          },
          {
            stage: "portal_auth",
            stepLabel: authStepLbl,
            detail: `Using ${state.credentials.portalEmail} (handling SSO/OAuth, Login, Registration & Terms)...`
          }
        );

        await installWindowOpenCaptureHook(tabId);
        const authExec = await executeAdapterAcrossTab(
          tabId,
          "performAutonomousAuth",
          [credentialsForInjection(state.credentials), authHistory, state.profile],
          { timeoutMs: 18000 }
        );

        let needsVerifyLinkNow = false;
        let clickedSsoGate = false;
        let ssoPopupUrl = "";
        const domainPwUpdates = {};
        let unapprovedPasswordHost = "";
        let needsGdprConsentApproval = false;
        let captchaBlockedAuth = false;
        let identityProviderUrl = "";
        for (const entry of authExec || []) {
          const r = entry?.result;
          if (!r) continue;
          if (r.needsIdentityProviderSignIn && !identityProviderUrl) identityProviderUrl = `https://${r.host || ""}/`;
          if (r.captchaBlocked) captchaBlockedAuth = true;
          if (r.needsGdprConsentApproval) needsGdprConsentApproval = true;
          if (r.needsPasswordHostApproval && !unapprovedPasswordHost) unapprovedPasswordHost = r.host || "this site";
          if (r.savedDomainPassword?.host && r.savedDomainPassword?.password) {
            domainPwUpdates[r.savedDomainPassword.host] = r.savedDomainPassword.password;
          }
          if (!r.handled) continue;
          if (r.createdAccount) authHistory.createdAccount = true;
          if (r.triedSignIn) authHistory.triedSignIn = true;
          if (r.needsEmailVerification) needsVerifyLinkNow = true;
          if (r.clickedSsoGate || r.action === "sso_provider_gate") {
            clickedSsoGate = true;
            if (!ssoPopupUrl && /^https?:\/\//i.test(r.windowOpenUrl || r.href || "")) {
              ssoPopupUrl = r.windowOpenUrl || r.href;
            }
          }
        }

        if (identityProviderUrl) {
          return await holdForIdentityProviderSignIn(identityProviderUrl);
        }

        if (captchaBlockedAuth || needsGdprConsentApproval) {
          await recordPortalEvent(screen.url, captchaBlockedAuth ? "captcha" : "needs_consent", jobMeta?.company);
          return await holdCurrentJob({
            holdReason: captchaBlockedAuth ? "captcha_blocked" : "consent_required",
            detail: captchaBlockedAuth
              ? "CAPTCHA challenge detected on portal login/auth screen."
              : "This sign-in step needs your explicit consent.",
            isTruthFailure: false,
            extraReturn: { consentItems: (authExec || []).flatMap((e) => e?.result?.consentItems || []) },
            requirementMap: verificationRecord?.requirementMap || null,
            auditRecord: verificationRecord?.auditRecord || null
          });
        }

        if (unapprovedPasswordHost && !(authExec || []).some((e) => e?.result?.handled)) {
          await recordPortalEvent(screen.url, "needs_approval", jobMeta?.company);
          const approvalDetail = `Jobify does not recognise ${unapprovedPasswordHost} as a known careers portal, so it did not type your password. Open the Jobify drawer on that tab and click Login to approve it.`;
          await syncInFlightApplication(
            {
              status: "Needs You",
              pipelineStage: "needs_you",
              stepLabel: `Approve ${unapprovedPasswordHost} for password entry`,
              detail: approvalDetail,
              notes: approvalDetail,
              workerTabId: tabId,
              needsYouReason: "password_host_approval",
              needsYouHost: unapprovedPasswordHost,
              errorFields: [],
              validationErrors: []
            },
            {
              running: false,
              completed: false,
              stage: "needs_review",
              stepLabel: "Approve this site for password entry",
              detail: approvalDetail
            }
          );
          return {
            ok: true,
            submitted: false,
            pausedForCredentials: true,
            pausedForPasswordHostApproval: unapprovedPasswordHost,
            tabId,
            totalFilledFields,
            tailoredResumeFile: tailoredResume?.fileName || null
          };
        }

        if (Object.keys(domainPwUpdates).length > 0) {
          try {
            const nextDomainPasswords = {
              ...(state.credentials?.domainPasswords || {}),
              ...domainPwUpdates
            };
            state.credentials = await updateCredentials({ domainPasswords: nextDomainPasswords });
          } catch (err) {
  noteIgnoredError("worker:module", err);
}
        }

        if (portalAuthKind === "account") {
          await recordPortalEvent(
            screen.url,
            needsVerifyLinkNow ? "verify_email" : authHistory.createdAccount ? "account_created" : "sign_in_attempted",
            jobMeta?.company
          );
        }

        // Wait briefly in case clicking "Sign in with Google" spawns an OAuth popup window/tab
        if (clickedSsoGate) {
          await sleep(450);
        }

        let childTabAfterAuth = findSpawnedChildTab(tabId, authOrSubmitTriggerMs);
        if (!childTabAfterAuth?.id && clickedSsoGate) {
          const capturedRes = await withTimeout(
            chrome.scripting.executeScript({
              target: { tabId, frameIds: [0] },
              func: () => document.documentElement.getAttribute("data-jobify-last-window-open") || ""
            }),
            1200,
            null
          );
          const capUrl = capturedRes?.[0]?.result || ssoPopupUrl || "";
          if (/^https?:\/\//i.test(capUrl)) {
            try {
              const openedPopup = await chrome.tabs.create({
                url: capUrl,
                openerTabId: tabId,
                active: !silentBackground
              });
              childTabAfterAuth = { id: openedPopup.id, openerTabId: tabId, createdAt: Date.now() };
            } catch (err) {
  noteIgnoredError("worker:module", err);
}
          }
        }

        if (childTabAfterAuth?.id) {
          const prevTabId = tabId;
          const childOut = await driveChildOAuthOrPortalTab(childTabAfterAuth.id, prevTabId, state);
          tabId = childOut.targetTabId || prevTabId;
          ctx.tabId = tabId;
          if (childOut.needsIdentityProviderSignIn) {
            const childTab = await chrome.tabs.get(tabId).catch(() => null);
            return await holdForIdentityProviderSignIn(childTab?.url || "");
          }
        } else {
          await waitForTabSettle(tabId, 1500, 7500);
        }

        if (needsVerifyLinkNow && !authHistory.verifiedEmailLink) {
          await pollAndActivateVerificationLink(state, screen.url);
        }
        continue;
      }

      // A page still asking for a password is a sign-in or create-account page, not the application.
      // Filling it as a form ended Salesforce's Workday run as "Resume upload failed" on Create Account.
      if (Number(screen.passwordCount || 0) > 0 && !screen.hasResumeInput) {
        await recordPortalEvent(screen.url || jobMeta?.url || "", "needs_sign_in", jobMeta?.company);
        const site = hostFromUrl(screen.url || jobMeta?.url || "") || "This site";
        return await holdCurrentJob({
          holdReason: "sign_in_required",
          detail: authAttempts > 0
            ? `${site} still asks to sign in after ${authAttempts} tries by Jobify${lastAuthError || screen.authErrorText ? `. It said: "${String(screen.authErrorText || lastAuthError).replace(/\s+/g, " ").trim().slice(0, 240)}"` : ""}. Sign in yourself in the tab, then run the job again. Nothing was sent.`
            : `${site} wants you to sign in or create an account before the application. Sign in yourself in the tab, then run the job again. Nothing was sent.`,
          isTruthFailure: false,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }

      // Check D: Application Form Step — Extract Inventory -> On-Demand Cover Letter if Required -> Fill 1-by-1 Cleanly
      let didFillInStep = false;
      if (screen.inventory.totalFields > 0 && !skipNextCleanFillOnce) {
        didFillInStep = true;
        if (!portalFormRecorded) {
          portalFormRecorded = true;
          await recordPortalEvent(screen.url, portalAuthKind === "account" ? "signed_in" : "guest", jobMeta?.company);
        }
        if (screen.inventory.requiresCoverLetter && !tailoredCoverLetter) {
          await emitWorkflowProgress({
            stage: "tailoring_cover_letter",
            stepLabel: "Required Cover Letter Detected",
            detail: "Tailoring verified cover letter PDF for this form..."
          });
          try {
            tailoredCoverLetter = await buildAndSaveCoverLetter(jobMeta, state, "Concise & Technical", { evidenceBank });
          } catch (clErr) {
            return await holdCurrentJob({
              holdReason: clErr?.holdReason || "cover_letter_verification_failed",
              detail: clErr?.message || "Required cover letter failed factual verification.",
              isTruthFailure: clErr?.isTruthFailure !== false,
              auditRecord: verificationRecord?.auditRecord || null
            });
          }
        }

        await syncInFlightApplication(
          {
            status: "In Flight",
            pipelineStage: "in_flight",
            stepLabel: `Filling ${screen.inventory.totalFields} fields...`,
            detail: `Step ${stepIdx}: Filling candidate fields, resume upload & custom questions...`
          },
          {
            stage: "filling_fields",
            stepLabel: `Filling ${screen.inventory.totalFields} Fields Cleanly (1 by 1)`,
            detail: `Step ${stepIdx}: Filling needed fields, checkboxes & required questions...`
          }
        );

        await executeAdapterAcrossTab(tabId, "clearUnresolvedYesNoQuestions", [], { timeoutMs: 3000 }).catch(() => null);
        const fillPass = await executeMultiFrameAutofill(tabId, {
          ...buildHealOptions(state),
          sequentialOneByOne: true,
          onlyNeededCleanMode: true,
          forceOverwrite: false,
          fillOpenEndedWithAI: true,
          skipApplyGate: true
        });

        totalFilledFields += Number(fillPass?.filledCount || 0);
        if (fillPass?.attachedResume || fillPass?.resumeUploaded) {
          resumeUploadedInSession = true;
          resumeUploadFailedInSession = false;
        } else if (fillPass?.resumeAttachFailed) {
          resumeUploadFailedInSession = true;
        }
        if (Array.isArray(fillPass?.filledFieldsLog)) {
          collectedFieldsLog.push(...fillPass.filledFieldsLog);
        }
        if (Array.isArray(fillPass?.fieldResults)) latestFieldResults = fillPass.fieldResults;
        if (fillPass?.adapter) latestAdapter = fillPass.adapter;
        const partialReceipt = buildSubmissionReceipt(
          jobMeta,
          state,
          tailoredResume,
          tailoredCoverLetter,
          collectedFieldsLog,
          totalFilledFields,
          startedAtMs
        );
        await syncInFlightApplication({
          status: "Filled",
          pipelineStage: "filled",
          stepLabel: `Filled ${totalFilledFields} of ${Math.max(totalFilledFields, screen.inventory.totalFields)} fields`,
          detail: "All required fields & tailored résumé populated — preparing submission...",
          resumeStatus:
            (resumeUploadedInSession || screen.resumeUploaded) && !resumeUploadFailedInSession ? "Attached" : "Pending",
          coverLetterStatus: tailoredCoverLetter ? "Attached" : "Optional",
          fieldsReceipt: partialReceipt.fields,
          filledCount: totalFilledFields
        });
      }
      skipNextCleanFillOnce = false;

      if (stopRequested()) throw new Error("Stopped by user.");

      // Advance Wizard ("Next / Continue") OR Final "Submit Application"
      const requestedAutoSubmit =
        options.autoSubmit !== undefined
          ? Boolean(options.autoSubmit)
          : state.settings?.autoSubmitEnabled !== false;

      // Yes/No questions neither the profile nor AI could answer are left blank on
      // purpose. Pause here so the user answers them instead of guessing.
      const unresolvedExec = await executeAdapterAcrossTab(tabId, "getUnresolvedYesNoQuestions", [], {
        timeoutMs: 3000
      }).catch(() => []);
      const unresolvedQuestions = [
        ...new Set((unresolvedExec || []).flatMap((e) => (Array.isArray(e?.result) ? e.result : [])))
      ];

      // Nothing filled and no form on the page: the run never reached the application (a job
      // list, the posting itself, or a form that hadn't loaded). Wait and read the page once
      // more, then hold with that reason instead of a misleading "resume upload failed".
      const formNotReached =
        totalFilledFields === 0 &&
        !screen.hasCandidateForm &&
        !screen.hasResumeInput &&
        (screen.inventory?.totalFields || 0) === 0;
      if (formNotReached) {
        if (!formReachRetried) {
          formReachRetried = true;
          await waitForTabSettle(tabId, 1500, 8000);
          continue;
        }
        return await holdCurrentJob({
          holdReason: "application_form_not_reached",
          detail: APPLICATION_FORM_NOT_REACHED_TEXT,
          isTruthFailure: false,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }

      if (didFillInStep) {
        screen = await inspectTabFrames(tabId, inspectMeta());
      }

      // Ashby may still be uploading the resume: wait for it, so Submit never goes out before the
      // site has the file ("Missing entry for required field: Resume").
      for (let waited = 0; screen.resumeUploading && waited < ASHBY_UPLOAD_WAIT_MS && !stopRequested(); waited += 1000) {
        await sleep(1000);
        screen = await inspectTabFrames(tabId, inspectMeta());
      }

      // If an upload input exists on this step and the resume still didn't register cleanly
      // (late-mounted dropzone or ignored first change event), wait briefly and retry attachment once.
      const stepKeyForRetry = screen.stepSignature || `__step_${stepIdx}__`;
      const needResumeCheck = Boolean(screen.hasResumeInput || screen.hasSubmitButton || !screen.hasNextButton);
      const resumeReadyBeforeRetry = Boolean(
        !resumeUploadFailedInSession &&
          !screen.resumeUploading &&
          (screen.resumeOnAshby ? screen.resumeUploaded : resumeUploadedInSession || screen.resumeUploaded || !needResumeCheck)
      );
      if (
        !resumeReadyBeforeRetry &&
        resumeRetryStepSig !== stepKeyForRetry &&
        !stopRequested() &&
        (screen.hasResumeInput || resumeUploadFailedInSession || screen.resumeOnAshby)
      ) {
        resumeRetryStepSig = stepKeyForRetry;
        await sleep(1200);
        const retryPass = await executeMultiFrameAutofill(tabId, {
          ...buildHealOptions(state),
          onlyNeededCleanMode: true,
          forceOverwrite: true,
          fillOpenEndedWithAI: false,
          skipApplyGate: true
        });
        totalFilledFields += Number(retryPass?.filledCount || 0);
        if (retryPass?.attachedResume || retryPass?.resumeUploaded) {
          resumeUploadedInSession = true;
          resumeUploadFailedInSession = false;
        } else if (retryPass?.resumeAttachFailed) {
          resumeUploadFailedInSession = true;
        }
        screen = await inspectTabFrames(tabId, inspectMeta());
        for (let waited = 0; screen.resumeUploading && waited < ASHBY_UPLOAD_WAIT_MS && !stopRequested(); waited += 1000) {
          await sleep(1000);
          screen = await inspectTabFrames(tabId, inspectMeta());
        }
      }

      // Enforce mandatory final submit gate immediately before any Submit/Next action
      state = await getAllState();
      const realAtsSupported = Boolean(
        screen.hasCandidateForm ||
          (screen.inventory?.totalFields || 0) > 0 ||
          screen.hasNextButton ||
          screen.hasSubmitButton
      );
      const needResumeHere = Boolean(screen.hasResumeInput || screen.hasSubmitButton || !screen.hasNextButton);
      // On Ashby only the site's own "file stored" state counts (the input keeps a file whose upload failed).
      const realResumeUploaded = Boolean(
        !resumeUploadFailedInSession &&
          !screen.resumeUploading &&
          (screen.resumeOnAshby ? screen.resumeUploaded : resumeUploadedInSession || screen.resumeUploaded || !needResumeHere)
      );
      const submitGateInput = {
        jobMeta,
        state,
        evidenceBank,
        verificationRecord,
        coverLetterRequired: Boolean(needCoverLetter || screen.inventory.requiresCoverLetter),
        coverLetterRecord: tailoredCoverLetter,
        eligibility,
        unresolvedQuestions,
        captchaBlocked: Boolean(screen.hardBlocker?.blocked),
        atsSupported: realAtsSupported,
        resumeUploaded: realResumeUploaded,
        options: { autoSubmit: requestedAutoSubmit }
      };
      const submitGate = evaluateFinalSubmitGate(submitGateInput);

      if (unresolvedQuestions.length) {
        // Arm "submit once answered" only if the same gate would allow submitting once these
        // questions are answered; the resume path relies on this stored verdict.
        const gateOnceAnswered = evaluateFinalSubmitGate({ ...submitGateInput, unresolvedQuestions: [] });
        const allowFinalSubmit = Boolean(gateOnceAnswered.allowSubmit);
        const qList = unresolvedQuestions.slice(0, 3).map((q) => `“${q}”`).join(", ");
        const more = unresolvedQuestions.length > 3 ? ` +${unresolvedQuestions.length - 3} more` : "";
        const detail = allowFinalSubmit
          ? `Please answer: ${qList}${more}. Jobify submits automatically once they're answered.`
          : `Please answer: ${qList}${more}, then click Next/Submit.`;
        const stepLabel = answerQuestionsLabel(unresolvedQuestions.length);
        // Highlight the questions now and arm the same watcher "Open & Fix" uses. It only
        // auto-submits if this run was allowed to submit; otherwise it just points at them.
        const armQuestions = (applicationId, focusNow) =>
          executeAdapterAcrossTab(tabId, "armHumanAssistAutoSubmitWatcher", [
            { applicationId, focusNow, autoSubmitOnResolve: allowFinalSubmit }
          ]).catch(() => null);
        const armedExec = await armQuestions(options.applicationId || "", !silentBackground);
        const armedFields = (armedExec || []).flatMap((e) => (e?.result?.fields || []).map((f) => ({ ...f, frameId: e.frameId })));
        const reviewApp = await syncInFlightApplication(
          {
            status: "Needs You",
            pipelineStage: "needs_you",
            stepLabel,
            detail,
            notes: detail,
            workerTabId: tabId,
            needsYouReason: "unanswered_questions",
            holdReason: "unanswered_questions",
            isTruthFailure: false,
            autoSubmitArmed: allowFinalSubmit,
            // What still holds this job once the questions are answered (null = nothing).
            holdAfterAnswers: allowFinalSubmit ? null : gateOnceAnswered.holdReason || null,
            holdAfterAnswersTruthFailure: Boolean(gateOnceAnswered.isTruthFailure),
            errorFields: armedFields.length
              ? armedFields
              : unresolvedQuestions.map((q) => ({
                  label: q,
                  errorMessage: "Jobify won't guess this answer",
                  kind: "yesno",
                  id: ""
                })),
            validationErrors: []
          },
          { running: false, completed: false, stage: "needs_review", stepLabel: `${stepLabel}`, detail }
        );
        if (reviewApp?.id && !options.applicationId) {
          await armQuestions(reviewApp.id, false);
        }
        return {
          ok: true,
          submitted: false,
          held: true,
          holdReason: "unanswered_questions",
          isTruthFailure: false,
          pausedForUnansweredQuestions: true,
          unansweredQuestions: unresolvedQuestions,
          tabId,
          totalFilledFields,
          tailoredResumeFile: tailoredResume?.fileName || null,
          coverLetterFile: tailoredCoverLetter?.fileName || null,
          application: reviewApp
        };
      }

      if (!submitGate.allowSubmit && !["dry_run", "safe_review_mode"].includes(submitGate.holdReason)) {
        if (tabId && totalFilledFields > 0) {
          await executeAdapterAcrossTab(tabId, "armHumanAssistAutoSubmitWatcher", [
            { applicationId: options.applicationId || "", focusNow: false, autoSubmitOnResolve: false }
          ]).catch(() => null);
        }
        return await holdCurrentJob({
          decision: submitGate.decision,
          holdReason: submitGate.holdReason,
          detail: submitGate.detail,
          isTruthFailure: submitGate.isTruthFailure,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }

      const allowFinalSubmit = Boolean(submitGate.allowSubmit);

      const submitJobKey = allowFinalSubmit ? jobKeyFromUrl(jobMeta.url || screen.url || "") : "";
      if (submitJobKey) {
        const intent = await runLedger.markSubmitIntent(runId, submitJobKey, jobMeta.url || screen.url || "");
        if (!intent.allowed) {
          return await holdCurrentJob({
            holdReason: "submission_unconfirmed",
            detail: "An earlier run may already have submitted this application. Check the site before trying again.",
            isTruthFailure: false,
            requirementMap: verificationRecord?.requirementMap || null,
            auditRecord: verificationRecord?.auditRecord || null
          });
        }
      }

      const navExec = await executeAdapterAcrossTab(tabId, "clickWizardNextOrSubmit", [
        { allowFinalSubmit, gateDecision: submitGate }
      ]);

      const actions = (navExec || []).map((e) => e?.result).filter(Boolean);
      if (submitJobKey) {
        if (actions.some((a) => a.action === "submit")) await runLedger.markSubmitClicked(runId, submitJobKey);
        else await runLedger.clearPendingIntent(runId, submitJobKey);
      }
      const consentBlockedAct = actions.find((a) => a.action === "blocked_consent");
      if (consentBlockedAct) {
        return await holdCurrentJob({
          decision: "hold",
          holdReason: consentBlockedAct.holdReason || "consent_required",
          detail: `Your consent is required for "${consentBlockedAct.buttonText || "this agreement"}".`,
          isTruthFailure: false,
          extraReturn: { consentItems: consentBlockedAct.consentItems || [] },
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null
        });
      }
      const nextAct = actions.find((a) => a.action === "next");
      const submitAct = actions.find((a) => a.action === "submit");
      const hasDisabledSubmit = actions.some((a) => a.hasDisabledSubmit);

      if (nextAct) {
        await emitWorkflowProgress({
          stage: "advancing_step",
          stepLabel: `Advancing Wizard ('${nextAct.buttonText}')`,
          detail: `Filled ${totalFilledFields} fields so far — checking next step...`
        });
        await waitForTabSettle(tabId, 1100, 6500);

        const afterNext = await inspectTabFrames(tabId, jobMeta);
        if (
          !afterNext.isSubmittedConfirmation &&
          !afterNext.otpChallenge?.detected &&
          !afterNext.isStandaloneAuthWall &&
          (afterNext.stepSignature === screen.stepSignature || afterNext.hasValidationErrors || nextAct.hadHtml5Invalid) &&
          nextHealAttempts < 4
        ) {
          nextHealAttempts++;
          await emitWorkflowProgress({
            stage: "healing_validation",
            stepLabel: `AI Analyzing Wizard Error (${nextHealAttempts}/4)`,
            detail:
              afterNext.validationErrors?.[0] ||
              "Scanning form errors & missing fields with Gemini AI to advance step..."
          });
          const healRes = await executeMultiFrameValidationHeal(tabId, buildHealOptions(state));
          totalFilledFields += Number(healRes.healedCount || 0);
          if (healRes.resumeUploaded) {
            resumeUploadedInSession = true;
            resumeUploadFailedInSession = false;
          }
          if (healRes.analysisSummary) {
            await emitWorkflowProgress({
              stage: "healing_validation",
              stepLabel: `AI Repaired ${healRes.healedCount || 1} Field(s) — Retrying Step`,
              detail: healRes.analysisSummary
            });
          }
          skipNextCleanFillOnce = true;
        } else {
          nextHealAttempts = 0;
        }
        continue;
      }

      if (submitAct) {
        authOrSubmitTriggerMs = Date.now();
        await syncInFlightApplication(
          {
            status: "Filled",
            pipelineStage: "filled",
            stepLabel: `Submitting application ('${submitAct.buttonText}')...`,
            detail: "Verifying submission confirmation..."
          },
          {
            stage: "submitting",
            stepLabel: `Submitting Application ('${submitAct.buttonText}')`,
            detail: "Verifying submission confirmation or post-submit security code..."
          }
        );

        const postRes = await waitForPostSubmitOutcome(
          tabId,
          screen,
          jobMeta,
          Boolean(submitAct.hadHtml5Invalid)
        );
        const postSubmit = postRes.screen || (await inspectTabFrames(tabId, jobMeta));
        // The site turned the Submit down: the form is still there with its Submit button and shows
        // what is missing (or the browser refused it as invalid). Nothing was sent, so this click
        // must not lock the job as "may have been submitted" for later runs.
        if (submitJobKey && postRes.outcome === "validation_blocked" && (postSubmit?.hasValidationErrors || submitAct.hadHtml5Invalid) && !postSubmit?.hardBlocker?.blocked) {
          await runLedger.clearSubmitIntent(submitJobKey);
        }

        if (postRes.outcome === "otp" || postSubmit.otpChallenge?.detected) {
          // Loop continues so Check B reads & enters Greenhouse/ATS post-submit security code!
          continue;
        }

        if (postRes.outcome === "confirmed" || postSubmit.isSubmittedConfirmation) {
          const receipt = buildSubmissionReceipt(
            jobMeta,
            state,
            tailoredResume,
            tailoredCoverLetter,
            collectedFieldsLog,
            totalFilledFields,
            startedAtMs
          );
          const finalApp = await syncInFlightApplication(
            {
              url: postSubmit.url || jobMeta.url || "",
              status: "Applied",
              pipelineStage: "submitted",
              stepLabel: "Submitted",
              holdReason: null,
              isTruthFailure: false,
              detail: `Submitted via ${jobMeta.ats || "Career Portal"} · ${receipt.totalFields} fields filled · 0 skipped`,
              resumeStatus: "Attached",
              coverLetterStatus: tailoredCoverLetter ? "Attached" : "Not Required",
              fieldsReceipt: receipt.fields,
              resumeDiff: resumeDiffItems,
              filledCount: receipt.totalFields,
              elapsedSeconds: receipt.elapsedSeconds,
              notes: `Full Auto-Apply submitted (${receipt.totalFields} fields filled cleanly${receipt.elapsedSeconds ? ` in ${receipt.elapsedSeconds}s` : ""}).`
            },
            {
              running: false,
              completed: true,
              stage: "completed",
              stepLabel: "Application Submitted!",
              detail: `Logged ${jobMeta.company || "Role"} as Applied (${receipt.totalFields} fields filled).`
            }
          );

          chrome.action.setBadgeText({ text: "✓", tabId }).catch((err) => noteIgnoredError("worker:actions", err));
          chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId }).catch((err) => noteIgnoredError("worker:actions", err));

          return {
            ok: true,
            submitted: true,
            tabId,
            totalFilledFields: receipt.totalFields,
            tailoredResumeFile: tailoredResume?.fileName || null,
            coverLetterFile: tailoredCoverLetter?.fileName || null,
            fieldsReceipt: receipt.fields,
            resumeDiff: resumeDiffItems,
            application: finalApp
          };
        }

        // Submit did NOT confirm yet — check for CAPTCHA or run AI Error Diagnosis & Self-Heal up to 4 rounds!
        if (postSubmit.hardBlocker?.blocked) {
          const receipt = buildSubmissionReceipt(
            jobMeta,
            state,
            tailoredResume,
            tailoredCoverLetter,
            collectedFieldsLog,
            totalFilledFields,
            startedAtMs
          );
          const capApp = await syncInFlightApplication(
            {
              url: postSubmit.url || jobMeta.url || "",
              status: "Needs You",
              pipelineStage: "needs_you",
              stepLabel: "Complete CAPTCHA to finish submit",
              detail: `Autofilled ${totalFilledFields} fields — paused on CAPTCHA challenge.`,
              fieldsReceipt: receipt.fields,
              resumeDiff: resumeDiffItems,
              notes: `Autofilled ${totalFilledFields} fields — paused on CAPTCHA challenge.`
            },
            {
              running: false,
              completed: false,
              stage: "paused_captcha",
              stepLabel: "Complete CAPTCHA to Finish Submit",
              detail: "All fields are filled — solve the CAPTCHA checkbox and click Submit."
            }
          );
          return {
            ok: true,
            submitted: false,
            blockedByCaptcha: true,
            tabId,
            totalFilledFields,
            tailoredResumeFile: tailoredResume?.fileName || null,
            coverLetterFile: tailoredCoverLetter?.fileName || null,
            application: capApp
          };
        }

        if (submitHealAttempts < 4) {
          submitHealAttempts++;
          if (
            !tailoredCoverLetter &&
            (postSubmit.inventory?.fields?.some((f) => f.isCoverLetter) ||
              (postSubmit.validationErrors || []).some((m) => /cover\s*letter/i.test(m)))
          ) {
            try {
              tailoredCoverLetter = await buildAndSaveCoverLetter(jobMeta, state, "Concise & Technical");
            } catch (err) {
  noteIgnoredError("worker:module", err);
}
          }

          await emitWorkflowProgress({
            stage: "healing_validation",
            stepLabel: `AI Analyzing Form Error (${submitHealAttempts}/4)`,
            detail:
              postSubmit.validationErrors?.[0] ||
              "Diagnosing missing/rejected fields with Gemini AI & repairing automatically..."
          });

          const healRes = await executeMultiFrameValidationHeal(tabId, buildHealOptions(state));
          const healedNow = Number(healRes.healedCount || 0);
          totalFilledFields += healedNow;
          if (healRes.resumeUploaded) {
            resumeUploadedInSession = true;
            resumeUploadFailedInSession = false;
          }
          if (healedNow > 0) {
            if (healRes.analysisSummary) {
              await emitWorkflowProgress({
                stage: "healing_validation",
                stepLabel: `AI Fixed ${healedNow} Field(s) — Re-Submitting`,
                detail: healRes.analysisSummary
              });
            }
            skipNextCleanFillOnce = true;
            await sleep(280);
            continue;
          }
          // Zero fields changed during heal (e.g. human-only verification PIN/ID or unfillable custom field) -> hand off cleanly right away!
        }

        // Honest handoff: keep filled tab open, highlight exact error field(s), and arm auto-submit watcher!
        const assistExec = await executeAdapterAcrossTab(tabId, "armHumanAssistAutoSubmitWatcher", [
          {
            applicationId: options.applicationId || "",
            focusNow: !silentBackground,
            autoSubmitOnResolve: true
          }
        ]);
        const assistResults = (assistExec || []).map((e) => e?.result).filter((r) => r?.armed && r?.count > 0);
        const primaryAssist = assistResults[0] || null;
        const allErrorFields = (assistExec || [])
          .filter((e) => e?.result?.armed && e.result.count > 0)
          .flatMap((e) => (e.result.fields || []).map((f) => ({ ...f, frameId: e.frameId })));
        const fieldCount = allErrorFields.length || 1;
        const primaryFieldName = primaryAssist?.primaryLabel || "";
        const blockerMsg =
          primaryAssist?.primaryError ||
          postSubmit.validationErrors?.[0] ||
          "Click Open to fill the highlighted field — Jobify will auto-click Submit once finished.";
        const stepSummary = primaryFieldName
          ? `Needs input: ${primaryFieldName}`
          : `${fieldCount} field${fieldCount === 1 ? "" : "s"} need quick check`;

        const needsYouApp = await syncInFlightApplication(
          {
            status: "Needs You",
            pipelineStage: "needs_you",
            stepLabel: stepSummary,
            detail: blockerMsg,
            workerTabId: tabId,
            needsYouReason: "validation_error",
            autoSubmitArmed: allowFinalSubmit,
            errorFields: allErrorFields,
            validationErrors: postSubmit.validationErrors || (blockerMsg ? [blockerMsg] : [])
          },
          {
            running: false,
            completed: false,
            stage: "needs_review",
            stepLabel: `${stepSummary}`,
            detail: allowFinalSubmit ? `${blockerMsg} (Auto-Submit armed)` : blockerMsg
          }
        );

        //Ensure applicationId is passed into the armed watcher if it was newly minted during sync
        if (needsYouApp?.id && !options.applicationId) {
          await executeAdapterAcrossTab(tabId, "armHumanAssistAutoSubmitWatcher", [
            {
              applicationId: needsYouApp.id,
              focusNow: false,
              autoSubmitOnResolve: true
            }
          ]).catch((err) => noteIgnoredError("worker:merged", err));
        }

        return {
          ok: true,
          submitted: false,
          needsHumanInput: true,
          errorFields: allErrorFields,
          validationErrors: postSubmit.validationErrors || [],
          tabId,
          totalFilledFields,
          tailoredResumeFile: tailoredResume?.fileName || null,
          coverLetterFile: tailoredCoverLetter?.fileName || null,
          application: needsYouApp
        };
      }

      // If Submit button exists in DOM but is still disabled because of an unmarked required field, heal & unlock it!
      if (allowFinalSubmit && hasDisabledSubmit && submitHealAttempts < 3) {
        submitHealAttempts++;
        await emitWorkflowProgress({
          stage: "healing_validation",
          stepLabel: `AI Unlocking Disabled Submit (${submitHealAttempts}/3)`,
          detail: "Analyzing & fulfilling remaining unmarked fields to enable Submit..."
        });
        const healRes = await executeMultiFrameValidationHeal(tabId, buildHealOptions(state));
        totalFilledFields += Number(healRes.healedCount || 0);
        if (healRes.resumeUploaded) {
          resumeUploadedInSession = true;
          resumeUploadFailedInSession = false;
        }
        skipNextCleanFillOnce = true;
        await sleep(300);
        continue;
      }

      // Neither Next nor Submit clicked (includes Dry-Run and Safe Review holds before final submit)
      const receipt = buildSubmissionReceipt(
        jobMeta,
        state,
        tailoredResume,
        tailoredCoverLetter,
        collectedFieldsLog,
        totalFilledFields,
        startedAtMs
      );
      if (submitGate.holdReason === "dry_run") {
        return await holdCurrentJob({
          holdReason: "dry_run",
          detail: submitGate.detail,
          isTruthFailure: false,
          requirementMap: verificationRecord?.requirementMap || null,
          auditRecord: verificationRecord?.auditRecord || null,
          extraReturn: {
            fieldsReceipt: receipt.fields,
            resumeDiff: resumeDiffItems
          }
        });
      }
      await syncInFlightApplication(
        {
          status: "Filled",
          pipelineStage: "filled",
          holdReason: submitGate.holdReason || null,
          isTruthFailure: Boolean(submitGate.isTruthFailure),
          stepLabel: totalFilledFields ? `Filled ${totalFilledFields} fields` : "No fields filled",
          detail: !totalFilledFields
            ? "Jobify found no fields it could fill. The page may need sign-in or may not be an application form."
            : allowFinalSubmit
            ? "Filled every field Jobify could verify. Review it in the tracker."
            : "Paused before final submit (Safe Review Mode).",
          workerTabId: tabId,
          fieldsReceipt: receipt.fields,
          resumeDiff: resumeDiffItems
        },
        {
          running: false,
          completed: true,
          stage: "ready_for_review",
          stepLabel: `Autofilled ${totalFilledFields} Fields Cleanly`,
          detail: allowFinalSubmit
            ? "All visible fields filled — review final screen if custom submit control is present."
            : "Paused before final submit (Auto-Submit toggle is OFF)."
        }
      );
      return {
        ok: true,
        submitted: false,
        held: Boolean(submitGate.holdReason),
        holdReason: submitGate.holdReason || null,
        tabId,
        totalFilledFields,
        tailoredResumeFile: tailoredResume?.fileName || null,
        coverLetterFile: tailoredCoverLetter?.fileName || null,
        fieldsReceipt: receipt.fields,
        resumeDiff: resumeDiffItems
      };
    }

    return { ok: true, submitted: false, tabId, totalFilledFields };
  } catch (err) {
    await emitWorkflowProgress({
      running: false,
      completed: false,
      error: err?.message || String(err),
      stage: "error",
      stepLabel: "Auto-Apply Paused",
      detail: err?.message || String(err)
    });
    return { ok: false, error: err?.message || String(err), totalFilledFields };
  } finally {
    clearInterval(swKeepAliveTimer);
    await runLedger.finishRun(runId);
    // A run that was released must not remove a newer run's entry when it finally ends.
    if (activeRuns.get(runId) === ctx) activeRuns.delete(runId);
  }
}

async function runAutopilotQueue() {
  if (autopilotRunning) {
    return { started: false, reason: "Autopilot is already running." };
  }
  autopilotRunning = true;
  try {
    let state = await getAllState();
    const queue = [...(state.autopilotQueue || [])];
    const pending = queue.filter((q) => q.status === "Queued");
    if (pending.length === 0) {
      await appendAutopilotLog("No queued jobs remaining in Autopilot queue.", "info");
      autopilotRunning = false;
      return { started: false, reason: "No queued jobs." };
    }

    await appendAutopilotLog(
      `Starting Autopilot batch across ${pending.length} job(s) [Mode: ${state.settings.autopilotMode}].`,
      "info"
    );

    for (const item of pending) {
      state = await getAllState();
      if (!autopilotRunning) break;

      const latestQueue = [...(state.autopilotQueue || [])];
      const idx = latestQueue.findIndex((q) => q.id === item.id);
      if (idx < 0) continue;

      // Runs unattended, so re-check right before opening the portal: the job may have been
      // applied to by hand, or through another listing, since it was queued.
      const dupNow =
        state.settings?.duplicateApplyGuard === false ? null : findSubmittedApplication(await appliedHistory(state.applications), item);
      if (dupNow) {
        latestQueue[idx].status = "Skipped (Already Applied)";
        latestQueue[idx].error = describeDuplicate(dupNow);
        await updateAutopilotQueue(latestQueue);
        await appendAutopilotLog(`Skipped ${item.company} — ${item.title}: ${describeDuplicate(dupNow)}`, "info");
        continue;
      }

      latestQueue[idx].status = "Running";
      await updateAutopilotQueue(latestQueue);
      await appendAutopilotLog(`Running silent background Auto-Apply for ${item.company} — ${item.title}`, "info");

      let workerTabId = null;
      try {
        const safeUrl = resolveSafeLaunchJobUrl(item.url);
        if (!safeUrl) throw new Error("This link is a LinkedIn company or search page, not a job posting. Add the job's own link.");
        const tab = await openJobTab(safeUrl);
        workerTabId = tab.id;
        await waitForTabComplete(tab.id, 18000);
        await ensureTabScripts(tab.id);

        const execResp = await runFullAutoApplyWorkflow(tab.id, {
          silentBackground: true,
          manualApply: Boolean(item.manualApply),
          autoSubmit: state.settings.autopilotMode === "full_auto",
          tailorResume: item.tailorFirst !== false,
          jobMeta: {
            company: item.company,
            title: item.title,
            location: item.location,
            ats: item.ats,
            url: safeUrl,
            matchScore: item.matchScore ?? null
          }
        });

        if (execResp?.submitted || execResp?.skipped) {
          if (execResp?.tabId && execResp.tabId !== workerTabId) {
            chrome.tabs.remove(execResp.tabId).catch((err) => noteIgnoredError("worker:merged", err));
          }
          if (workerTabId) {
            chrome.tabs.remove(workerTabId).catch((err) => noteIgnoredError("worker:merged", err));
          }
        } else if (execResp?.tabId && execResp.tabId !== workerTabId && workerTabId) {
          // Close only the initial launcher tab if it spawned a child portal tab, keeping the filled child portal tab open!
          chrome.tabs.remove(workerTabId).catch((err) => noteIgnoredError("worker:merged", err));
        }

        const updatedState = await getAllState();
        const q2 = [...updatedState.autopilotQueue];
        const i2 = q2.findIndex((q) => q.id === item.id);
        if (i2 >= 0) {
          const waitsOnUser = Boolean(
            execResp?.needsHumanInput ||
              execResp?.pausedForUnansweredQuestions ||
              execResp?.pausedForCredentials ||
              execResp?.pausedForOtp ||
              execResp?.blockedByCaptcha
          );
          q2[i2].status = execResp?.submitted
            ? "Submitted"
            : execResp?.skipped
              ? `Skipped (${execResp.holdReason || "ineligible"})`
              : waitsOnUser
                ? "Needs Your Input"
                : execResp?.held
                  ? `Held (${execResp.holdReason || "needs_review"})`
                  : execResp?.totalFilledFields > 0
                    ? "Autofilled (Ready)"
                    : "Opened / Needs Review";
          q2[i2].holdReason = execResp?.holdReason || null;
          q2[i2].isTruthFailure = Boolean(execResp?.isTruthFailure);
          q2[i2].filledCount = execResp?.totalFilledFields || 0;
          q2[i2].completedAt = new Date().toISOString();
          await updateAutopilotQueue(q2);
        }

        await appendAutopilotLog(
          execResp?.submitted
            ? `Completed ${item.company} — ${execResp?.totalFilledFields || 0} fields autofilled & submitted!`
            : execResp?.skipped
              ? `Skipped ${item.company} (${execResp?.holdReason || "ineligible"}) — continuing queue.`
              : `Held ${item.company} (${execResp?.holdReason || "review"}) — tab kept open for Open & Fix; continuing queue.`,
          execResp?.submitted ? "success" : "warn"
        );
      } catch (stepErr) {
        if (workerTabId) {
          chrome.tabs.remove(workerTabId).catch((err) => noteIgnoredError("worker:runAutopilotQueue", err));
        }
        const updatedState = await getAllState();
        const q2 = [...updatedState.autopilotQueue];
        const i2 = q2.findIndex((q) => q.id === item.id);
        if (i2 >= 0) {
          q2[i2].status = "Needs Manual Check";
          q2[i2].error = stepErr.message;
          await updateAutopilotQueue(q2);
        }
        await appendAutopilotLog(`Step warning on ${item.company}: ${stepErr.message}`, "warn");
      }
    }
    return { started: true };
  } finally {
    autopilotRunning = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const { type, payload = {} } = message || {};
    const state = await getAllState();

    switch (type) {
      case "GET_ALL_STATE": {
        const scopedStatus =
          sender?.tab?.id && currentAutoApplyStatus?.tabId && sender.tab.id !== currentAutoApplyStatus.tabId
            ? null
            : currentAutoApplyStatus;
        const visibleState = isExtensionPageSender(sender)
          ? state
          : {
              ...state,
              auditRecords: [],
              credentials: scopeCredentialsForHost(state.credentials, hostFromUrl(sender.url || sender.tab?.url || "")),
              settings: { ...state.settings, geminiApiKey: state.settings?.geminiApiKey ? "(set)" : "", usajobsApiKey: state.settings?.usajobsApiKey ? "(set)" : "", usajobsEmail: "" }
            };
        return { ok: true, state: visibleState, autoApplyStatus: scopedStatus, queueLength: pendingAutoApplyCount };
      }

      case "RESTORE_STATE_BACKUP": {
        // Restoring overwrites the vault and settings, and the reply carries the full state
        // (passwords, API key). Only the Hub may do this, never a content script in a web page.
        if (!isExtensionPageSender(sender)) {
          return { ok: false, error: "Not allowed from this page." };
        }
        const nextState = await restoreStateBackup(payload.backup || payload);
        return { ok: true, state: nextState };
      }

      case "UPDATE_PROFILE": {
        const profile = await updateProfile(payload.profile);
        return { ok: true, profile };
      }

      case "UPDATE_SETTINGS": {
        let nextSettings = payload.settings;
        if (!isExtensionPageSender(sender)) {
          // Web pages may toggle preferences, never secrets or where secrets are sent.
          const { geminiApiKey: _k, companionServerUrl: _u, usajobsApiKey: _j, usajobsEmail: _e, ...safeSettings } = nextSettings || {};
          nextSettings = safeSettings;
        }
        const keyChanged =
          typeof nextSettings?.geminiApiKey === "string" &&
          nextSettings.geminiApiKey.trim() !== String(state.settings?.geminiApiKey || "").trim();
        if (nextSettings && typeof nextSettings === "object") {
          nextSettings = { ...nextSettings };
          if (nextSettings.dailyAutoSubmitCap !== undefined) {
            nextSettings.dailyAutoSubmitCap = Math.min(200, Math.max(1, Number(nextSettings.dailyAutoSubmitCap) || 10));
          }
          if (nextSettings.company30DayCap !== undefined) {
            nextSettings.company30DayCap = Math.min(25, Math.max(1, Number(nextSettings.company30DayCap) || 2));
          }
        }
        const settings = await updateSettings(nextSettings);
        if (keyChanged) {
          // A new key gets checked right away so the Hub's warning clears (or appears) without
          // waiting for the next AI call.
          await saveGeminiKeyHealth("unknown");
          checkAndSaveGeminiKey(settings.geminiApiKey).catch((err) => noteIgnoredError("worker:merged", err));
        }
        return { ok: true, settings };
      }

      case "TEST_GEMINI_KEY": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed from this page." };
        const savedKey = String(state.settings?.geminiApiKey || "").trim();
        const keyToTest = typeof payload.apiKey === "string" ? payload.apiKey.trim() : savedKey;
        return await checkAndSaveGeminiKey(keyToTest, { recordHealth: keyToTest === savedKey });
      }

      case "UPDATE_CREDENTIALS": {
        const incoming = payload?.credentials || payload || {};
        if (!isExtensionPageSender(sender)) {
          // A content script may only remember the per-site password it just created for its own host.
          const senderHost = hostFromUrl(sender.url || "");
          const ownPw = incoming?.domainPasswords?.[senderHost];
          if (!senderHost || !ownPw || !isPasswordTrustedHost(senderHost, state.credentials)) {
            return { ok: false, error: "Not allowed from this page." };
          }
          await updateCredentials({
            domainPasswords: { ...(state.credentials?.domainPasswords || {}), [senderHost]: String(ownPw) }
          });
          return { ok: true };
        }
        const credentials = await updateCredentials(incoming);
        return { ok: true, credentials };
      }

      case "TRUST_PASSWORD_HOST": {
        // Sent by the drawer's Login button after the user confirms. A frame can only approve its own top-level host.
        const senderHost = hostFromUrl(sender?.tab?.url || sender?.url || "");
        if (!senderHost || sender?.frameId !== 0 || hostFromUrl(sender.url || "") !== senderHost) {
          return { ok: false, error: "Only the page you are on can be approved." };
        }
        if (isIdentityProviderUrl(sender?.tab?.url || "")) {
          return { ok: false, error: "Jobify never types your password on a Google, Microsoft, Apple or other sign-in provider page. Sign in there yourself." };
        }
        await updateCredentials({
          trustedPasswordHosts: normalizeApprovedHosts([...(state.credentials?.trustedPasswordHosts || []), senderHost])
        });
        allowCareerPortalPopups();
        return { ok: true, host: senderHost };
      }

      case "ANALYZE_JOB_PAGE": {
        const jobMeta = payload.jobMeta || {};
        const rawBank = await loadLocalEvidenceBank().catch(() => null);
        const evidenceBank = rawBank ? resolveRuntimeEvidenceBank(rawBank, state) : null;
        const match = evaluateJobMatch(jobMeta, state.profile, evidenceBank);
        const atsScore = scoreResumeATS(state.profile, jobMeta.description || "", null, evidenceBank);
        const referrals = buildNetworkCopilotPathways(jobMeta.company, jobMeta.title, state.profile);
        if (sender?.tab?.id) {
          if (jobMeta.pageType === "job_board" || jobMeta.pageType === "other") {
            chrome.action.setBadgeText({ text: "", tabId: sender.tab.id }).catch((err) => noteIgnoredError("worker:ANALYZE_JOB_PAGE", err));
          } else {
            chrome.action
              .setBadgeText({ text: match.holdReason ? "HOLD" : `${match.matchScore}%`, tabId: sender.tab.id })
              .catch((err) => noteIgnoredError("worker:ANALYZE_JOB_PAGE", err));
            chrome.action
              .setBadgeBackgroundColor({
                color: match.holdReason ? "#ef4444" : match.matchScore >= 80 ? "#10b981" : match.matchScore >= 60 ? "#f59e0b" : "#ef4444",
                tabId: sender.tab.id
              })
              .catch((err) => noteIgnoredError("worker:ANALYZE_JOB_PAGE", err));
          }
        }
        return { ok: true, match, atsScore, referrals };
      }

      case "GET_RESUME_PDF_BYTES": {
        const pdfPayload = await getResumePdfPayload(payload.variantOrId, state, payload.company || "");
        return { ok: true, ...pdfPayload };
      }

      case "TAILOR_RESUME": {
        try {
          const out = await buildAndSaveTailoredResume(
            payload.jobMeta || {},
            state,
            payload.preferredModel || null,
            { manualApply: true }
          );
          return { ok: true, ...out };
        } catch (err) {
          if (err?.holdReason) {
            return {
              ok: false,
              held: true,
              holdReason: err.holdReason,
              isTruthFailure: Boolean(err.isTruthFailure),
              error: err.message,
              auditRecord: err.auditRecord || null
            };
          }
          throw err;
        }
      }

      // Your verified standard resume drawn in a chosen template, to preview a look before saving it.
      case "PREVIEW_RESUME_TEMPLATE": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const rawBank = await loadLocalEvidenceBank().catch(() => null);
        const bank = rawBank ? resolveRuntimeEvidenceBank(rawBank, state) : null;
        const sample = bank?.standardResume?.tailored;
        if (!sample) return { ok: false, error: "No verified standard resume to preview yet." };
        const style = resumeStyleFrom({ resumeTemplate: payload?.template, resumeTextSize: payload?.size });
        const profileForPdf = { ...(state.profile || {}), personal: { ...(state.profile?.personal || {}), ...(bank.identity || {}) }, education: bank.education || state.profile?.education || [] };
        return { ok: true, pdfBase64: buildPureJsResumePdfBase64(sample, profileForPdf, style), style };
      }

      case "COMPILE_TAILORED_RESUME_PDF": {
        const tailored = payload.tailored;
        if (!tailored || typeof tailored !== "object") {
          return { ok: false, error: "Tailored resume payload is required." };
        }
        const rawBank = await loadLocalEvidenceBank().catch(() => null);
        const evidenceBank = rawBank ? resolveRuntimeEvidenceBank(rawBank, state) : null;
        if (!evidenceBank) {
          return { ok: false, error: "Local evidence bank unavailable for verification." };
        }
        const comp = payload.company || payload.jobMeta?.company || "Target Company";
        const role = payload.role || payload.jobMeta?.title || tailored.targetJobTitle || "AI Engineer";
        const jobDesc = payload.jobDescription || payload.jobMeta?.description || "";
        const pdfOut = await generateTailoredResumePdf(tailored, state.profile, state.settings);
        const verification = verifyTailoredResume(tailored, evidenceBank, {
          jobDescription: jobDesc,
          pdfBase64: pdfOut.pdfBase64
        });
        if (!verification.passed) {
          return {
            ok: false,
            error: `Resume failed verification: ${verification.blockers.map((b) => b.message).join("; ")}`,
            verification
          };
        }
        const postScore = scoreResumeATS(state.profile, jobDesc, tailored, evidenceBank);
        const fileName = formatCompanyResumeFileName(comp, "Resume", state.profile?.personal);
        const saved = await saveTailoredResume({
          ...(payload.recordId ? { id: payload.recordId } : {}),
          company: comp,
          role,
          url: payload.url || payload.jobMeta?.url || "",
          fileName,
          modelUsed: payload.modelUsed || "interactive-studio",
          fellBack: false,
          pdfEngine: pdfOut.engine,
          atsScore: postScore.mustHaveCoveragePct,
          mustHaveCoveragePct: postScore.mustHaveCoveragePct,
          keywordCoveragePct: postScore.keywordCoveragePct,
          verification,
          tailored,
          pdfBase64: pdfOut.pdfBase64
        });
        return {
          ok: true,
          record: saved,
          postScore,
          verification,
          pdfBase64: pdfOut.pdfBase64,
          fileName,
          engine: pdfOut.engine
        };
      }

      case "GENERATE_INTERVIEW_PREP": {
        const jobMeta = payload.jobMeta || {};
        const prepRes = await generateInterviewPrepWithGemini(jobMeta, state.profile, state.settings);
        const saved = await saveInterviewPrep({
          ...(payload.recordId ? { id: payload.recordId } : {}),
          company: jobMeta.company || "Target Company",
          role: jobMeta.title || "AI / Software Engineer",
          location: jobMeta.location || "",
          url: jobMeta.url || "",
          modelUsed: prepRes.modelUsed,
          fellBack: Boolean(prepRes.fellBack),
          prep: prepRes.prep
        });
        return {
          ok: true,
          record: saved,
          prep: prepRes.prep,
          modelUsed: prepRes.modelUsed,
          fellBack: Boolean(prepRes.fellBack)
        };
      }

      case "GENERATE_COVER_LETTER": {
        const saved = await buildAndSaveCoverLetter(
          payload.jobMeta || {},
          state,
          payload.tone || "Concise & Technical"
        );
        return { ok: true, record: saved };
      }

      case "COMPILE_COVER_LETTER_PDF": {
        const coverText = String(payload.coverLetter || payload.coverLetterText || "").trim();
        if (!coverText) return { ok: false, error: "Cover letter text is empty." };
        const comp = payload.company || payload.jobMeta?.company || "Target Company";
        const role = payload.role || payload.jobMeta?.title || "AI / Software Engineer";
        const pdfOut = await generateCoverLetterPdf(
          coverText,
          { company: comp, role },
          state.profile,
          state.settings
        );
        const safeComp = String(comp)
          .replace(/[^a-zA-Z0-9]+/g, "_")
          .replace(/^_|_$/g, "")
          .slice(0, 24);
        const firstCl = String(state.profile?.personal?.firstName || "Candidate").replace(/[^a-zA-Z0-9]+/g, "");
        const lastCl = String(state.profile?.personal?.lastName || "").replace(/[^a-zA-Z0-9]+/g, "");
        const prefixCl = lastCl ? `${firstCl}_${lastCl}` : firstCl;
        const fileName = `${prefixCl}_${safeComp || "Cover"}_Cover_Letter.pdf`;
        const saved = await saveCoverLetter({
          ...(payload.recordId ? { id: payload.recordId } : {}),
          company: comp,
          role,
          url: payload.url || payload.jobMeta?.url || "",
          fileName,
          modelUsed: payload.modelUsed || "edited",
          fellBack: false,
          pdfEngine: pdfOut.engine,
          coverLetter: coverText,
          pdfBase64: pdfOut.pdfBase64
        });
        return {
          ok: true,
          pdfBase64: pdfOut.pdfBase64,
          fileName,
          engine: pdfOut.engine,
          record: saved
        };
      }

      case "ANSWER_APPLICATION_QUESTION": {
        const { questionCtx, jobMeta } = payload;
        const rawBank = await loadLocalEvidenceBank().catch(() => null);
        const evidenceBank = rawBank ? resolveRuntimeEvidenceBank(rawBank, state) : null;
        if (!evidenceBank) {
          return { ok: false, held: true, holdReason: "missing_evidence_bank", error: "Evidence bank unavailable." };
        }
        // Record what each question needed (and every Gemini call: time, model, errors) so the
        // choice of model can rest on real numbers. Local only; see shared/ai_answer_log.js.
        const askedAt = Date.now();
        const aiCalls = [];
        const timedCallGemini = async (args) => {
          const t0 = Date.now();
          try {
            const out = await callGemini(args);
            aiCalls.push({ ms: Date.now() - t0, model: out?.modelUsed || null, unsupported: /^\s*["']?UNSUPPORTED\b/i.test(String(out?.text || "")) });
            return out;
          } catch (err) {
            aiCalls.push({ ms: Date.now() - t0, model: null, error: err?.message || String(err) });
            throw err;
          }
        };
        const res = await answerVerifiedApplicationQuestion({
          questionCtx,
          jobMeta: jobMeta || {},
          eligibility: payload.eligibility || null,
          evidenceBank,
          savedAnswers: payload.forceAi ? [] : state.savedAnswers || [],
          settings: state.settings,
          callGeminiFn: timedCallGemini
        });
        recordAiAnswer(buildAiAnswerEntry({ questionCtx, jobMeta: jobMeta || {}, result: res, calls: aiCalls, startedAt: askedAt, endedAt: Date.now() }));
        if (!res.ok) {
          return {
            ok: false,
            held: true,
            holdReason: res.holdReason,
            isTruthFailure: Boolean(res.isTruthFailure),
            error: res.detail || "Screening answer could not be verified."
          };
        }
        return {
          ok: true,
          answer: res.answer,
          source: res.source,
          matchedLabel: res.matchedLabel || null,
          modelUsed: res.modelUsed || null,
          verification: res.verification
        };
      }

      case "DIAGNOSE_FORM_ERRORS": {
        const res = await diagnoseFormErrorsWithGemini(
          payload.diagnostics || {},
          payload.jobMeta || {},
          state.profile,
          state.savedAnswers || [],
          state.settings
        );
        return { ok: true, ...res };
      }

      case "GENERATE_NETWORK_OUTREACH": {
        const res = await generateNetworkOutreachWithGemini(
          payload.company,
          payload.role,
          payload.url,
          state.profile,
          state.settings
        );
        return { ok: true, ...res };
      }

      case "UPSERT_APPLICATION": {
        const app = await upsertApplication(payload?.application || payload);
        return { ok: true, application: app };
      }

      case "DELETE_APPLICATION": {
        const applications = await deleteApplication(payload.id);
        return { ok: true, applications };
      }

      case "PARSE_RESUME_TEXT": {
        // Resume import: only Jobify's own pages. Nothing is saved here; the Hub shows the draft
        // for review. With useAi the text goes to Gemini with the user's own key, and every value
        // that comes back must appear in the resume text or it is dropped.
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const text = String(payload.text || "").slice(0, 60000);
        if (text.trim().length < 40) return { ok: false, error: "There isn't enough text to read. Paste your resume text instead." };
        const ruleDraft = parseResumeText(text);
        if (!payload.useAi) return { ok: true, source: "rules", draft: ruleDraft, dropped: [] };
        if (!String(state.settings?.geminiApiKey || "").trim()) {
          return { ok: true, source: "rules", draft: ruleDraft, dropped: [], note: "No Gemini key saved, so the resume was read without AI." };
        }
        try {
          const res = await callGemini({
            prompt: buildResumeParsePrompt(text),
            systemInstruction: RESUME_PARSE_SYSTEM,
            jsonMode: true,
            temperature: 0,
            maxOutputTokens: 8192,
            timeoutMs: 45000,
            settings: state.settings
          });
          const { draft, dropped } = verifyDraftAgainstText(parseJsonResponse(res.text), text);
          return { ok: true, source: "gemini", modelUsed: res.modelUsed || null, draft, dropped };
        } catch (err) {
          return { ok: true, source: "rules", draft: ruleDraft, dropped: [], note: `Gemini could not read it (${String(err?.message || err).slice(0, 120)}), so the resume was read without AI.` };
        }
      }

      case "UPSERT_SAVED_ANSWER": {
        // Hub forms, the page widget and the Needs-you panel all send `savedAnswer`.
        const entry = payload?.savedAnswer || payload?.entry;
        if (!entry || !String(entry.questionLabel || "").trim() || !String(entry.answer || "").trim()) {
          return { ok: false, error: "A saved answer needs a question and an answer." };
        }
        const item = await upsertSavedAnswer(entry);
        return { ok: true, item };
      }

      case "DELETE_SAVED_ANSWER": {
        const savedAnswers = await deleteSavedAnswer(payload.id);
        return { ok: true, savedAnswers };
      }

      case "FETCH_RECOMMENDED_JOBS": {
        const rawBank = await loadLocalEvidenceBank().catch(() => null);
        const evidenceBank = rawBank ? resolveRuntimeEvidenceBank(rawBank, state) : null;
        const result = await getRankedJobs(state.profile, payload, evidenceBank);
        return { ok: true, ...result };
      }

      case "GET_JOB_FEED_HEALTH": {
        const { feed, stale, refreshing } = await getJobFeed({ forceRefresh: Boolean(payload?.forceRefresh) });
        return { ok: true, stale, refreshing, summary: feedSummary(feed), health: feed.health };
      }

      case "REFRESH_JOB_FEED": {
        const extra = customSourcesFrom(payload?.customSources);
        const existingIds = new Set(JOB_SOURCES.map((s) => s.id));
        const mergedSources = [...JOB_SOURCES, ...extra.filter((s) => !existingIds.has(s.id))];
        let lastWrittenAt = 0;
        const { feed } = await getJobFeed({
          forceRefresh: true,
          sources: mergedSources,
          onProgress: (progress) => {
            const now = Date.now();
            if (now - lastWrittenAt > 250 || progress.completed === progress.total) {
              lastWrittenAt = now;
              chrome.storage.local.set({ jobify_feed_progress: progress }).catch((err) => noteIgnoredError("worker:feedProgress", err));
            }
          }
        });
        return { ok: true, feed, summary: feedSummary(feed) };
      }

      // The web Hub's bridge (a content script) cannot open the extension's feed store, so it asks here.
      case "GET_CACHED_JOB_FEED": {
        const feed = await readCachedJobFeed();
        return { ok: Boolean(feed && Array.isArray(feed.jobs)), feed: feed || null };
      }

      case "GET_AI_ANSWER_LOG": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Only available in extension pages." };
        const entries = (await chrome.storage.local.get(AI_ANSWER_LOG_KEY))[AI_ANSWER_LOG_KEY] || [];
        return { ok: true, entries, summary: summarizeAiAnswerLog(entries) };
      }

      case "CLEAR_AI_ANSWER_LOG": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Only available in extension pages." };
        await aiAnswerLogWrites;
        await chrome.storage.local.remove(AI_ANSWER_LOG_KEY);
        return { ok: true };
      }

      case "GET_DIAGNOSTICS_LOG": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Diagnostics are only available in extension pages." };
        return { ok: true, entries: getIgnoredErrors() };
      }

      case "ENQUEUE_AUTOPILOT": {
        const q = [...(state.autopilotQueue || [])];
        const items = Array.isArray(payload.jobs) ? payload.jobs : [payload.job];
        const skippedAlreadyApplied = [];
        for (const jb of items) {
          if (!jb?.url) continue;
          const dup =
            payload.allowReapply || state.settings?.duplicateApplyGuard === false
              ? null
              : findSubmittedApplication(await appliedHistory(state.applications), jb);
          if (dup) {
            skippedAlreadyApplied.push({ company: jb.company, title: jb.title, url: jb.url, reason: describeDuplicate(dup) });
            continue;
          }
          if (!q.some((existing) => existing.url === jb.url && existing.status === "Queued")) {
            q.push({
              id: `ap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              company: jb.company || "Company",
              title: jb.title || "Engineer",
              location: jb.location || "",
              ats: jb.ats || "ATS",
              url: jb.url,
              matchScore: jb.matchScore ?? null,
              tailorFirst: jb.tailorFirst !== false,
              status: "Queued",
              addedAt: new Date().toISOString()
            });
          }
        }
        await updateAutopilotQueue(q);
        return { ok: true, queue: q, skippedAlreadyApplied };
      }

      case "UPDATE_AUTOPILOT_QUEUE": {
        const queue = await updateAutopilotQueue(payload.queue || []);
        return { ok: true, queue };
      }

      case "RUN_AUTOPILOT_NOW": {
        if (payload?.awaitCompletion) {
          const out = await runAutopilotQueue();
          return { ok: true, message: "Autopilot finished.", ...(out || {}) };
        }
        runAutopilotQueue().catch((err) => appendAutopilotLog(`Autopilot error: ${err?.message || err}`, "error"));
        return { ok: true, message: "Autopilot started." };
      }

      case "STOP_AUTOPILOT": {
        await stopEverything();
        await appendAutopilotLog("Autopilot stopped by user.", "warn");
        return { ok: true };
      }

      case "SCHEDULE_AUTOPILOT": {
        const intervalMinutes = Math.max(5, Number(payload.intervalMinutes || 60));
        await chrome.alarms.create("jobify_autopilot_schedule", {
          delayInMinutes: intervalMinutes,
          periodInMinutes: intervalMinutes
        });
        await appendAutopilotLog(`Autopilot scheduled every ${intervalMinutes} minutes.`, "info");
        return { ok: true, intervalMinutes };
      }

      case "START_FULL_AUTO_APPLY": {
        const targetTabId = payload.tabId || sender?.tab?.id;
        if (!targetTabId) return { ok: false, error: "No active tab found." };
        const mergedOptions = {
          ...payload,
          ...(payload.options || {}),
          manualApply: (payload.options?.manualApply ?? payload.manualApply) !== false && !payload.autoDiscovered && !payload.options?.autoDiscovered
        };
        if (payload.awaitCompletion) {
          return await runFullAutoApplyWorkflow(targetTabId, mergedOptions);
        }
        runFullAutoApplyWorkflow(targetTabId, mergedOptions).catch((err) =>
          console.error("[Jobify] Auto-apply workflow failed:", err?.message || err)
        );
        return {
          ok: true,
          started: true,
          queued: pendingAutoApplyCount > 0,
          queueLength: pendingAutoApplyCount,
          tabId: targetTabId
        };
      }

      case "LAUNCH_TAB_AND_AUTO_APPLY": {
        const rawJobUrl = String(payload.url || "").trim();
        if (!rawJobUrl) return { ok: false, error: "Missing job URL." };
        // By default the job runs in the minimized worker window (see openJobTab), never in the user's window.
        const shouldFocusTab = payload.active === true;
        const silentBackground = !shouldFocusTab;
        const jbMeta = payload.options?.jobMeta || payload.jobMeta || {};
        const jobUrl = resolveSafeLaunchJobUrl(rawJobUrl);
        if (!jobUrl) {
          return { ok: false, error: "This link is a LinkedIn company or search page, not a job posting. Add the job's own link." };
        }
        if (isNonJobPageUrl(jobUrl)) return { ok: false, error: NOT_A_JOB_PAGE };
        if (needsOwnSignIn({ url: jobUrl })) return { ok: false, error: "Amazon applications need your own amazon.jobs sign-in with a code sent by email. Open the posting and apply there." };
        // Hub → Vault "Duplicate-Application Guard" (on by default) can turn this off.
        const allowReapply = Boolean(payload.allowReapply) || state.settings?.duplicateApplyGuard === false;
        if (!allowReapply) {
          const dup = findSubmittedApplication(await appliedHistory(state.applications), {
            url: jobUrl,
            altUrls: [rawJobUrl, jbMeta.url],
            company: jbMeta.company,
            title: jbMeta.title
          });
          if (dup) {
            return {
              ok: false,
              alreadyApplied: true,
              matchType: dup.matchType,
              application: dup.application,
              error: describeDuplicate(dup)
            };
          }
        }
        // A job already prepared and waiting in an open tab (your answers may be in it) is not
        // run a second time from a pasted link or Apply. "Run again" in the Tracker (rerun) closes
        // that tab first, so one job never has two tabs.
        const sameJobKey = jobKeyFromUrl(jobUrl);
        const openPrepared = [];
        for (const a of state.applications || []) {
          if (!a.workerTabId || jobKeyFromUrl(a.url || "") !== sameJobKey) continue;
          // The same link for a different company (shared or reused pages) is a different job.
          const coKey = (c) => String(c || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          const askedCo = coKey(jbMeta.company);
          if (askedCo && coKey(a.company) && coKey(a.company) !== askedCo) continue;
          if (!["Needs You", "Filled", "In Flight"].includes(a.status)) continue;
          const tab = await chrome.tabs.get(Number(a.workerTabId)).catch(() => null);
          // Still on the job's site (a later page of the form counts); a tab you took elsewhere does not.
          const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
          if (tab && [hostOf(jobUrl), hostOf(a.currentTabUrl || "")].includes(hostOf(tab.url || tab.pendingUrl || ""))) openPrepared.push({ app: a, tab });
        }
        if (openPrepared.length && !payload.rerun) {
          const { app: prepared } = openPrepared[0];
          return {
            ok: false,
            alreadyPrepared: true,
            application: prepared,
            tabId: openPrepared[0].tab.id,
            error: prepared.status === "In Flight"
              ? "Jobify is already working on this job."
              : `Already prepared and waiting for you (${prepared.stepLabel || prepared.status}). Open it from the Tracker, or use Run again there to start over.`
          };
        }
        if (payload.rerun) {
          if (openPrepared.some(({ app }) => app.status === "In Flight") || runPool.keys.has(`job:${sameJobKey}`)) {
            return { ok: false, alreadyPrepared: true, error: "Jobify is already working on this job." };
          }
          for (const { app, tab } of openPrepared) {
            await chrome.tabs.remove(tab.id).catch((err) => noteIgnoredError("worker:rerun-close", err));
            await upsertApplication({ id: app.id, workerTabId: null, workerWindowId: null }).catch((err) => noteIgnoredError("worker:rerun-close", err));
          }
        }

        // Waits only when every parallel slot is taken (or jobs are already waiting).
        const isCurrentlyBusy = Boolean(runPoolFull() || pendingAutoApplyCount > 0);

        const queuedApp = await upsertApplication({
          ...(payload.applicationId ? { id: payload.applicationId } : {}),
          ...(allowReapply ? { allowReapply: true } : {}),
          // Until the page is read, show only what the link says (no placeholder company or role).
          company: jbMeta.company || labelFromJobUrl(jobUrl) || "Job posting",
          role: jbMeta.title || "Job posting",
          location: jbMeta.location || "",
          ats: jbMeta.ats || "Career Portal",
          url: jobUrl,
          status: "In Flight",
          pipelineStage: "in_flight",
          stepLabel: isCurrentlyBusy
            ? `Application Started · Queued (#${pendingAutoApplyCount + 1})`
            : "Application Started",
          detail: isCurrentlyBusy
            ? "Application started — waiting for a free run slot."
            : "Application started in Jobify's background window, reading the job description.",
          matchScore: jbMeta.matchScore ?? null,
          resumeStatus: "Queued",
          coverLetterStatus: "Optional"
        });

        // If user explicitly requested foreground tab focus, create tab immediately; otherwise create when FIFO slot starts so background tabs never pile up!
        let preCreatedTab = shouldFocusTab ? await openJobTab(jobUrl, { focus: true }) : null;

        const isManualApply = payload.options?.manualApply !== false && !payload.autoDiscovered;
        const queueId = queuedApp?.id || `queue_${Date.now()}`;
        await runLedger.enqueue({ id: queueId, url: jobUrl, jobMeta: jbMeta, options: { ...(payload.options || {}), manualApply: isManualApply }, active: shouldFocusTab });
        const runTask = async (queueGen) => {
          await runLedger.dequeue(queueId);
          const latestState = await getAllState();
          const createdTab = preCreatedTab || (await openJobTab(jobUrl, { focus: shouldFocusTab }));
          try {
            await waitForTabComplete(createdTab.id, 18000);
            await ensureTabScripts(createdTab.id);
            const out = await runFullAutoApplyWorkflow(createdTab.id, {
              _fromQueue: true,
              _queueGen: queueGen,
              silentBackground,
              allowReapply,
              manualApply: isManualApply,
              applicationId: queuedApp?.id || null,
              autoSubmit:
                payload.options?.autoSubmit !== undefined
                  ? Boolean(payload.options.autoSubmit)
                  : latestState.settings?.autoSubmitEnabled !== false,
              tailorResume: payload.options?.tailorResume !== false,
              jobMeta: { ...jbMeta, url: jobUrl }
            });
            const finalWorkerTabId = out?.tabId || createdTab.id;
            if (silentBackground && payload.keepTabOpen !== true && out?.submitted === true) {
              if (out?.tabId && out.tabId !== createdTab.id) {
                chrome.tabs.remove(out.tabId).catch((err) => noteIgnoredError("worker:runTask", err));
              }
              chrome.tabs.remove(createdTab.id).catch((err) => noteIgnoredError("worker:merged", err));
            } else {
              // Keep the already-filled worker tab open whenever Needs You / OTP / CAPTCHA / Review occurs!
              if (out?.tabId && out.tabId !== createdTab.id) {
                chrome.tabs.remove(createdTab.id).catch((err) => noteIgnoredError("worker:merged", err));
              }
              const keptTab = await chrome.tabs.get(finalWorkerTabId).catch(() => null);
              if (queuedApp?.id && keptTab?.id) {
                await upsertApplication({
                  id: queuedApp.id,
                  workerTabId: keptTab.id,
                  workerWindowId: keptTab.windowId || null,
                  currentTabUrl: keptTab.url || jobUrl
                }).catch((err) => noteIgnoredError("worker:merged", err));
              }
            }
            return { ...out, tabId: finalWorkerTabId };
          } catch (err) {
            if (queuedApp?.id) {
              await upsertApplication({
                id: queuedApp.id,
                status: "Failed",
                pipelineStage: "failed",
                stepLabel: "Failed",
                detail: err?.message || "Portal navigation failed"
              }).catch((err) => noteIgnoredError("worker:runTask", err));
            }
            if (silentBackground && payload.keepTabOpen !== true) {
              chrome.tabs.remove(createdTab.id).catch((err) => noteIgnoredError("worker:runTask", err));
            }
            throw err;
          }
        };

        const launchKey = { key: `job:${jobKeyFromUrl(jobUrl)}` };
        if (payload.awaitCompletion) {
          const out = await enqueueAutoApplyTask(runTask, launchKey);
          return { ...out, tabId: out?.tabId || preCreatedTab?.id || null, application: out?.application || queuedApp };
        }
        enqueueAutoApplyTask(runTask, launchKey).catch((err) => noteIgnoredError("worker:runTask", err));
        return {
          ok: true,
          started: true,
          queued: isCurrentlyBusy,
          queueLength: pendingAutoApplyCount,
          silentBackground,
          tabId: preCreatedTab?.id || null,
          application: queuedApp
        };
      }

      case "OPEN_APPLICATION_TAB": {
        const appId = payload.applicationId || payload.id || "";
        const rawUrl = String(payload.url || "").trim();
        const normUrl = (u) => String(u || "").split("#")[0].replace(/\/+$/, "");

        const app =
          (state.applications || []).find(
            (a) =>
              (appId && a.id === appId) ||
              (rawUrl && (normUrl(a.url) === normUrl(rawUrl) || normUrl(a.currentTabUrl) === normUrl(rawUrl)))
          ) || null;

        let existingTab = null;
        if (app?.workerTabId) {
          existingTab = await chrome.tabs.get(Number(app.workerTabId)).catch(() => null);
        }
        if (!existingTab) {
          const candidateUrls = [app?.currentTabUrl, app?.url, rawUrl].map(normUrl).filter(Boolean);
          if (candidateUrls.length > 0) {
            const allTabs = await chrome.tabs.query({});
            existingTab =
              allTabs.find((t) => t.id && candidateUrls.includes(normUrl(t.url || t.pendingUrl || ""))) || null;
          }
        }

        if (existingTab?.id) {
          await showJobTab(existingTab);
          await ensureTabScripts(existingTab.id);

          const needsYouReason = app?.status === "Needs You" ? app?.needsYouReason || "" : "";
          let focusedFields = [];
          if (needsYouReason === "password_host_approval" || needsYouReason === "missing_portal_password") {
            // Nothing on the form to fix. Arming the field watcher here would treat the empty
            // password box as a form field and click Sign In by itself.
            if (needsYouReason === "password_host_approval") {
              await chrome.tabs
                .sendMessage(existingTab.id, { type: "TOGGLE_COPILOT_DRAWER", payload: { open: true, tab: "autofill" } })
                .catch(() => null);
            } else {
              await chrome.tabs.create({ url: chrome.runtime.getURL(`hub/index.html#/${hubRouteFor("logins")}`) }).catch(() => null);
            }
            await broadcastAutoApplyProgress(existingTab.id, {
              running: false,
              completed: false,
              stage: "needs_review",
              applicationId: app?.id || null,
              stepLabel:
                needsYouReason === "password_host_approval"
                  ? `Click Login in the drawer to approve ${app?.needsYouHost || "this site"}`
                  : "Save your portal password in Hub → Vault",
              detail:
                needsYouReason === "password_host_approval"
                  ? "Jobify only types your password on sites you approve. Then click Tailor & Apply to continue."
                  : "Once it's saved, come back to this tab and click Tailor & Apply."
            });
          } else {
            const assistExec = await executeAdapterAcrossTab(existingTab.id, "armHumanAssistAutoSubmitWatcher", [
              {
                applicationId: app?.id || appId || "",
                focusNow: true,
                // Keep the run's choice: a review-mode application is highlighted, never auto-submitted.
                autoSubmitOnResolve: app?.autoSubmitArmed === true
              }
            ]);
            const assistResults = (assistExec || []).map((e) => e?.result).filter((r) => r?.count > 0);
            focusedFields = assistResults.flatMap((r) => r.fields || []);
            const primaryField = assistResults[0]?.primaryLabel || app?.errorFields?.[0]?.label || "";

            if (app?.status === "Needs You" || focusedFields.length > 0) {
              await broadcastAutoApplyProgress(existingTab.id, {
                running: false,
                completed: false,
                stage: "needs_review",
                applicationId: app?.id || null,
                stepLabel: primaryField ? `Fill "${primaryField}"` : "Fill Highlighted Field",
                detail:
                  app?.autoSubmitArmed !== true
                    ? "Jobify focused the exact field. Auto-submit is off, so review and submit when ready."
                    : "Jobify focused the exact field — once you finish, Submit clicks automatically!"
              });
            }
          }

          if (app?.id) {
            await upsertApplication({
              id: app.id,
              workerTabId: existingTab.id,
              workerWindowId: existingTab.windowId || null,
              currentTabUrl: existingTab.url || app.currentTabUrl || app.url
            }).catch((err) => noteIgnoredError("worker:merged", err));
          }

          return {
            ok: true,
            reusedExistingTab: true,
            tabId: existingTab.id,
            windowId: existingTab.windowId || null,
            errorFields: focusedFields
          };
        }

        // Tab was previously closed manually -> re-open and automatically re-fill up to the blocker if not already Applied!
        const fallbackUrl = resolveSafeLaunchJobUrl(app?.currentTabUrl || app?.url || rawUrl);
        if (!fallbackUrl) return { ok: false, error: "No URL available for this application." };

        const newTab = await chrome.tabs.create({ url: fallbackUrl, active: true });
        if (newTab.windowId) {
          await chrome.windows.update(newTab.windowId, { focused: true }).catch((err) => noteIgnoredError("worker:merged", err));
        }
        const shouldRefill =
          app &&
          app.status !== "Applied" &&
          String(app.pipelineStage || "").toLowerCase() !== "submitted";

        if (shouldRefill) {
          (async () => {
            await waitForTabComplete(newTab.id, 18000);
            await ensureTabScripts(newTab.id);
            await runFullAutoApplyWorkflow(newTab.id, {
              silentBackground: false,
              manualApply: true,
              applicationId: app.id,
              autoSubmit: true,
              tailorResume: true,
              jobMeta: {
                company: app.company,
                title: app.role,
                location: app.location,
                ats: app.ats,
                url: fallbackUrl,
                matchScore: app.matchScore || 92
              }
            });
          })().catch((err) => noteIgnoredError("worker:merged", err));
        }

        return {
          ok: true,
          reusedExistingTab: false,
          refilledClosedTab: Boolean(shouldRefill),
          tabId: newTab.id
        };
      }

      case "RESUME_AUTO_APPLY_AFTER_HUMAN_FIX": {
        const fromExtensionPage = isExtensionPageSender(sender);
        // A content script can only resume (and so submit) the tab it is running in.
        const targetTabId = fromExtensionPage ? payload.tabId || sender?.tab?.id : sender?.tab?.id;
        if (!targetTabId) return { ok: false, error: "No target tab found to submit." };
        // A full auto-apply run (or another resume) already owns this tab and will submit it.
        if (runOnTab(targetTabId) || humanFixResumeTabs.has(targetTabId)) {
          return { ok: false, submitted: false, busy: true, error: "Auto-apply is already working on this tab." };
        }

        const liveTab = await chrome.tabs.get(targetTabId).catch(() => null);
        const tabUrl = liveTab?.url || (fromExtensionPage ? payload.url : "") || sender?.tab?.url || "";
        const app = findApplicationForTab(state.applications, {
          tabId: targetTabId,
          tabUrl,
          applicationId: payload.applicationId,
          trustId: fromExtensionPage
        });

        const jobMeta = {
          company: app?.company || labelFromJobUrl(app?.url || tabUrl) || "Job posting",
          title: app?.role || "Job posting",
          location: app?.location || "",
          ats: app?.ats || "Career Portal",
          url: app?.url || tabUrl,
          matchScore: app?.matchScore ?? null
        };
        // "Submit Now" is an explicit click; otherwise submit only if this run was allowed to.
        // Only a run whose submit gate allowed it records autoSubmitArmed: true. Records without
        // the flag (password, approval and other pauses) never auto-submit on resume.
        const allowFinalSubmit = Boolean(payload.manualOverride) || app?.autoSubmitArmed === true;

        humanFixResumeTabs.add(targetTabId);
        try {
          await ensureTabScripts(targetTabId);

          // Never submit while a Yes/No question Jobify refused to guess is still blank.
          const yesNoExec = await executeAdapterAcrossTab(targetTabId, "getUnresolvedYesNoQuestions", [], {
            timeoutMs: 3000
          }).catch(() => []);
          const stillUnanswered = [
            ...new Set((yesNoExec || []).flatMap((e) => (Array.isArray(e?.result) ? e.result : [])))
          ];
          if (stillUnanswered.length) {
            const more = stillUnanswered.length > 3 ? ` +${stillUnanswered.length - 3} more` : "";
            const detail = `Please answer: ${stillUnanswered.slice(0, 3).map((q) => `“${q}”`).join(", ")}${more}.`;
            await broadcastAutoApplyProgress(targetTabId, {
              running: false,
              completed: false,
              stage: "needs_review",
              applicationId: app?.id || null,
              stepLabel: answerQuestionsLabel(stillUnanswered.length),
              detail
            });
            return {
              ok: false,
              submitted: false,
              stillHasErrors: true,
              unansweredQuestions: stillUnanswered,
              validationErrors: [detail]
            };
          }

          await broadcastAutoApplyProgress(targetTabId, {
            running: true,
            completed: false,
            stage: "submitting",
            applicationId: app?.id || null,
            stepLabel: allowFinalSubmit ? "Field Fixed — Auto-Clicking Submit..." : "Field Fixed — Continuing...",
            detail: allowFinalSubmit
              ? "Submitting your completed application & verifying confirmation..."
              : "Moving to the next step. Auto-submit is off, so Jobify stops before the final Submit."
          });

          const preScreen = await inspectTabFrames(targetTabId, jobMeta);
          const navExec = await executeAdapterAcrossTab(targetTabId, "clickWizardNextOrSubmit", [
            { allowFinalSubmit }
          ]);
          const actions = (navExec || []).map((e) => e?.result).filter(Boolean);
          const submitAct = actions.find((a) => a.action === "submit");
          const nextAct = actions.find((a) => a.action === "next");

          if (submitAct) {
            const postRes = await waitForPostSubmitOutcome(
              targetTabId,
              preScreen,
              jobMeta,
              Boolean(submitAct.hadHtml5Invalid)
            );
            const postSubmit = postRes.screen || (await inspectTabFrames(targetTabId, jobMeta));

            if (postRes.outcome === "confirmed" || postSubmit.isSubmittedConfirmation) {
              await executeAdapterAcrossTab(targetTabId, "clearHumanAssistHighlights", []).catch((err) => noteIgnoredError("worker:merged", err));
              const nowIso = new Date().toISOString();
              const submittedApp = await upsertApplication({
                ...(app?.id ? { id: app.id } : {}),
                company: jobMeta.company,
                role: jobMeta.title,
                location: jobMeta.location,
                ats: jobMeta.ats,
                url: app?.url || postSubmit.url || tabUrl,
                currentTabUrl: postSubmit.url || tabUrl,
                status: "Applied",
                pipelineStage: "submitted",
                stepLabel: "Submitted",
                detail: `Submitted via ${jobMeta.ats} · Auto-submitted right after your quick field input`,
                appliedAt: nowIso,
                workerTabId: null,
                errorFields: [],
                validationErrors: []
              });

              await broadcastAutoApplyProgress(targetTabId, {
                running: false,
                completed: true,
                stage: "completed",
                applicationId: submittedApp?.id || null,
                application: submittedApp,
                stepLabel: "Application Submitted!",
                detail: `Auto-clicked Submit for ${jobMeta.company} — logged as Applied just now.`
              });

              chrome.action.setBadgeText({ text: "✓", tabId: targetTabId }).catch((err) => noteIgnoredError("worker:merged", err));
              chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId: targetTabId }).catch((err) => noteIgnoredError("worker:merged", err));

              return { ok: true, submitted: true, application: submittedApp };
            }

            if (postRes.outcome === "otp" || postSubmit.otpChallenge?.detected) {
              runFullAutoApplyWorkflow(targetTabId, {
                silentBackground: false,
                manualApply: true,
                applicationId: app?.id || null,
                autoSubmit: true,
                tailorResume: false,
                jobMeta
              }).catch((err) => noteIgnoredError("worker:merged", err));
              return { ok: true, submitted: false, resumedOtp: true };
            }

            const remErr = postSubmit.validationErrors?.[0] || "Portal still shows a validation message — check highlighted field.";
            await broadcastAutoApplyProgress(targetTabId, {
              running: false,
              completed: false,
              stage: "needs_review",
              applicationId: app?.id || null,
              stepLabel: "Portal Requested Additional Check",
              detail: remErr
            });
            return {
              ok: false,
              submitted: false,
              stillHasErrors: true,
              validationErrors: postSubmit.validationErrors || [remErr]
            };
          }

          if (nextAct) {
            await executeAdapterAcrossTab(targetTabId, "clearHumanAssistHighlights", []).catch((err) => noteIgnoredError("worker:merged", err));
            await waitForTabSettle(targetTabId, 900, 5000);
            runFullAutoApplyWorkflow(targetTabId, {
              silentBackground: false,
              applicationId: app?.id || null,
              autoSubmit: allowFinalSubmit,
              tailorResume: false,
              jobMeta
            }).catch((err) => noteIgnoredError("worker:merged", err));
            return { ok: true, submitted: false, advancedStep: true };
          }

          await broadcastAutoApplyProgress(targetTabId, {
            running: false,
            completed: false,
            stage: "needs_review",
            applicationId: app?.id || null,
            stepLabel: "Ready to Submit",
            detail: "Click the portal's Submit button if visible."
          });
          return { ok: false, submitted: false, error: "No active Submit button detected on page." };
        } finally {
          humanFixResumeTabs.delete(targetTabId);
        }
      }

      case "HUMAN_ASSIST_PROGRESS": {
        // The job tab reports that the user answered held questions. Re-check the tab here
        // rather than trusting the count, and only ever move the record out of Needs You.
        const targetTabId = sender?.tab?.id;
        if (!targetTabId) return { ok: false, error: "Only a job tab can report answers." };
        if (runOnTab(targetTabId) || humanFixResumeTabs.has(targetTabId)) return { ok: true, busy: true };
        const liveTab = await chrome.tabs.get(targetTabId).catch(() => null);
        const app = findApplicationForTab(state.applications, {
          tabId: targetTabId,
          tabUrl: liveTab?.url || sender?.tab?.url || "",
          applicationId: payload.applicationId
        });
        if (!app?.id || app.status !== "Needs You" || app.needsYouReason !== "unanswered_questions") {
          return { ok: true, changed: false };
        }
        const qExec = await executeAdapterAcrossTab(targetTabId, "getUnresolvedYesNoQuestions", [], {
          timeoutMs: 3000
        }).catch(() => []);
        const openQuestions = [...new Set((qExec || []).flatMap((e) => (Array.isArray(e?.result) ? e.result : [])))];
        const remaining = Math.max(openQuestions.length, Math.max(0, Number(payload.remaining) || 0));
        if (remaining > 0) {
          const stepLabel = answerQuestionsLabel(remaining);
          if (app.stepLabel === stepLabel) return { ok: true, changed: false, remaining };
          const more = openQuestions.length > 3 ? ` +${openQuestions.length - 3} more` : "";
          const detail = openQuestions.length
            ? `Please answer: ${openQuestions.slice(0, 3).map((q) => `“${q}”`).join(", ")}${more}.`
            : app.detail;
          const updated = await upsertApplication({ id: app.id, stepLabel, detail, notes: detail });
          await broadcastAutoApplyProgress(targetTabId, {
            running: false, completed: false, stage: "needs_review", applicationId: app.id, stepLabel, detail
          });
          return { ok: true, changed: true, remaining, application: updated };
        }
        const patch = applicationPatchAfterAnswers(app);
        const updated = await upsertApplication({ id: app.id, ...patch, notes: patch.detail });
        await broadcastAutoApplyProgress(targetTabId, {
          running: false,
          completed: patch.status === "Filled",
          stage: patch.status === "Filled" ? "ready_for_review" : "needs_review",
          applicationId: app.id,
          stepLabel: patch.stepLabel,
          detail: patch.detail
        });
        return { ok: true, changed: true, remaining: 0, application: updated };
      }

      case "STOP_FULL_AUTO_APPLY": {
        abortAllRuns();
        cancelWaitingRuns();
        return await stopEverything();
      }

      case "GET_PORTAL_ACCOUNTS": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const registry = (await chrome.storage.local.get(PORTAL_ACCOUNTS_KEY))[PORTAL_ACCOUNTS_KEY] || {};
        const creds = (await getAllState())?.credentials || {};
        return {
          ok: true,
          portals: listPortals(registry, {
            passwordHosts: Object.keys(creds.domainPasswords || {}).map((h) => String(h).toLowerCase().replace(/^www\./, "")),
            isTrusted: (host) => isPasswordTrustedHost(host, creds)
          }),
          hasPortalPassword: Boolean(String(creds.portalPassword || "").trim())
        };
      }

      case "FORGET_PORTAL_ACCOUNT": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const registry = (await chrome.storage.local.get(PORTAL_ACCOUNTS_KEY))[PORTAL_ACCOUNTS_KEY] || {};
        await chrome.storage.local.set({ [PORTAL_ACCOUNTS_KEY]: forgetPortal(registry, String(payload?.host || "")) });
        return { ok: true };
      }

      case "GET_INBOX": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const inbox = (await chrome.storage.local.get(INBOX_KEY))[INBOX_KEY] || { syncedAt: null, messages: [], readIds: [] };
        return { ok: true, inbox, connected: Boolean(state.credentials?.gmailAppPassword) };
      }

      case "SYNC_INBOX": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        return await syncInbox({ days: Number(payload?.days) || 45 });
      }

      case "MARK_INBOX_READ": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const inbox = (await chrome.storage.local.get(INBOX_KEY))[INBOX_KEY] || { messages: [], readIds: [] };
        const ids = payload?.all ? inbox.messages.map((m) => m.id) : (Array.isArray(payload?.ids) ? payload.ids : []).map(String);
        inbox.readIds = [...new Set([...(inbox.readIds || []), ...ids])];
        await chrome.storage.local.set({ [INBOX_KEY]: inbox });
        return { ok: true, inbox };
      }

      case "GET_AUTO_APPLY_CONFIG": {
        return { ok: true, config: await getAutoApplyConfig() };
      }

      case "SET_AUTO_APPLY_CONFIG": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const current = await getAutoApplyConfig();
        const next = normalizeAutoConfig({
          ...current,
          enabled: Boolean(payload.enabled),
          minScore: Math.min(100, Math.max(0, Number(payload.minScore ?? current.minScore))),
          dailyCap: Math.min(200, Math.max(1, Number(payload.dailyCap ?? current.dailyCap))),
          intervalMinutes: Math.min(1440, Math.max(15, Number(payload.intervalMinutes ?? current.intervalMinutes))),
          filters: payload.filters && typeof payload.filters === "object" ? payload.filters : current.filters,
          lanes: Array.isArray(payload.lanes) ? payload.lanes : current.lanes,
          runHours: Array.isArray(payload.runHours) ? payload.runHours : current.runHours,
          applyOnNewMatches: payload.applyOnNewMatches === undefined ? Boolean(current.applyOnNewMatches) : Boolean(payload.applyOnNewMatches)
        });
        const nextRun = await scheduleAutoApply(next);
        const saved = { ...next, nextRunAt: nextRun };
        await chrome.storage.local.set({ [AUTO_APPLY_CONFIG_KEY]: saved });
        await updateSettings({ dailyAutoSubmitCap: saved.dailyCap });
        return { ok: true, config: saved };
      }

      case "RUN_AUTO_APPLY_NOW": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        return { ok: true, result: await runAutoApplyDiscovery({ manual: true }) };
      }

      case "CLEAR_APPLICATIONS": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const current = await getAllState();
        const lists = (await chrome.storage.local.get(HUB_LISTS_KEY))[HUB_LISTS_KEY] || {};
        // Cleared jobs stay hidden from Browse so nothing already applied to comes back.
        const remembered = [...(lists.manualApplied || [])];
        for (const app of current.applications || []) {
          if (app.url || app.company) remembered.push({ id: app.id, url: app.url || "", company: app.company || "", title: app.role || "", markedAt: new Date().toISOString(), appliedAt: app.appliedAt || "", fromClear: true, submitted: isSubmittedApplication(app) });
        }
        await chrome.storage.local.set({ [HUB_LISTS_KEY]: { ...lists, manualApplied: remembered }, [STORAGE_KEYS.APPLICATIONS]: [] });
        return { ok: true, cleared: (current.applications || []).length };
      }

      case "RESET_ACTIVITY": {
        // Settings → Start fresh. Clears run history and the tracker; keeps profile, settings,
        // logins, saved answers and the job feed. The Hub downloads a backup first.
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const ledger = await runLedger.read();
        if (ledger.activeRun) return { ok: false, error: "An Auto Apply run is in progress. Stop it, then start fresh." };
        const current = await getAllState();
        const lists = (await chrome.storage.local.get(HUB_LISTS_KEY))[HUB_LISTS_KEY] || {};
        const now = new Date().toISOString();
        const remembered = [...(lists.manualApplied || [])];
        // Jobs already sent to employers stay hidden in Browse and blocked by the duplicate guard.
        for (const app of current.applications || []) {
          if (isSubmittedApplication(app) && (app.url || app.company)) {
            remembered.push({ id: app.id, url: app.url || "", company: app.company || "", title: app.role || "", markedAt: now, appliedAt: app.appliedAt || "", fromClear: true, submitted: true });
          }
        }
        // A submit that never confirmed may still have reached the employer: treat it as applied.
        for (const intent of Object.values(ledger.submitIntents || {})) {
          if (intent?.url) remembered.push({ id: `intent-${intent.runId || ""}-${intent.url}`, url: intent.url, company: "", title: "", markedAt: now, fromClear: true, submitted: true });
        }
        const counts = {
          applications: (current.applications || []).length,
          tailoredResumes: (current.tailoredResumes || []).length,
          logs: (current.autopilotLogs || []).length,
          queue: (current.autopilotQueue || []).length
        };
        await chrome.storage.local.remove([
          STORAGE_KEYS.TAILORED_RESUMES,
          STORAGE_KEYS.COVER_LETTERS,
          STORAGE_KEYS.AUDIT_RECORDS,
          STORAGE_KEYS.AUTOPILOT_LOGS,
          STORAGE_KEYS.INTERVIEW_PREPS,
          STORAGE_KEYS.AUTO_APPLY_SESSION,
          RUN_LEDGER_KEY,
          INBOX_KEY
        ]);
        await chrome.storage.local.set({
          [HUB_LISTS_KEY]: { ...lists, manualApplied: remembered },
          [STORAGE_KEYS.APPLICATIONS]: [],
          [STORAGE_KEYS.AUTOPILOT_QUEUE]: []
        });
        return { ok: true, cleared: counts, remembered: remembered.length };
      }

      case "GET_RUN_RECOVERY": {
        await recoveryReady;
        const ledger = await runLedger.read();
        return { ok: true, activeRun: ledger.activeRun, queue: ledger.queue, unresolvedSubmissions: Object.entries(ledger.submitIntents).map(([jobKey, item]) => ({ jobKey, ...item })) };
      }

      case "RESUME_PAUSED_QUEUE": {
        await recoveryReady;
        const items = await runLedger.takePausedQueue();
        for (const item of items) {
          await runLedger.enqueue(item);
          runQueuedJob(item).catch((err) => noteIgnoredError("worker:RESUME_PAUSED_QUEUE", err));
        }
        return { ok: true, resumed: items.length };
      }

      case "RESOLVE_SUBMISSION_UNCERTAINTY": {
        // The user checked the site and says whether the job was sent. Only Jobify's own pages,
        // from the user's click there, may answer this.
        if (!isExtensionPageSender(sender) && !isHubWebAppSender(sender)) return { ok: false, error: "Not allowed." };
        if (!payload.applicationId) {
          await runLedger.clearSubmitIntent(String(payload.jobKey || ""));
          return { ok: true };
        }
        const app = (state.applications || []).find((a) => a.id === payload.applicationId);
        if (!app) return { ok: false, error: "Application not found." };
        const outcome = payload.outcome === "submitted" ? "submitted" : payload.outcome === "not_submitted" ? "not_submitted" : "";
        if (!outcome) return { ok: false, error: "Say whether it was submitted." };
        const keys = [...new Set([app.url, app.currentTabUrl, app.applyUrl].filter(Boolean).map((u) => jobKeyFromUrl(u)))];
        for (const key of keys) await runLedger.clearSubmitIntent(key);
        if (outcome === "submitted") {
          await upsertApplication({ id: app.id, status: "Applied", pipelineStage: "submitted", holdReason: null, stepLabel: "Submitted (you checked the site)", detail: "You checked the site and confirmed this application was sent." });
        } else {
          await upsertApplication({ id: app.id, holdReason: null, stepLabel: "Not sent (you checked the site)", detail: "You checked the site: this application was not sent. It can run again." });
        }
        return { ok: true, outcome, cleared: keys.length };
      }

      case "GET_NEEDS_YOU_FIELDS": {
        if (!isExtensionPageSender(sender) && !isHubWebAppSender(sender)) return { ok: false, error: "Not allowed." };
        const app = (state.applications || []).find((a) => a.id === payload.applicationId);
        if (!app) return { ok: false, error: "Application not found." };
        const tab = await liveApplicationTab(app);
        const stored = { ok: true, live: false, fields: app.errorFields || [], consentItems: app.consentItems || [] };
        if (!tab) return stored;
        await ensureTabScripts(tab.id).catch((err) => noteIgnoredError("worker:needsYouFields", err));
        const frames = await withTimeout(
          chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: runAdapterInPage, args: ["describeAssistTargets", []] }),
          6000,
          null
        );
        const fields = (frames || []).flatMap((f) => (f?.result?.fields || []).map((field) => ({ ...field, frameId: f.frameId })));
        if (!frames) return stored;
        return { ok: true, live: true, tabId: tab.id, fields, consentItems: app.consentItems || [] };
      }

      case "ANSWER_NEEDS_YOU": {
        if (!isExtensionPageSender(sender) && !isHubWebAppSender(sender)) return { ok: false, error: "Answers can only be sent from Jobify." };
        const app = (state.applications || []).find((a) => a.id === payload.applicationId);
        if (!app) return { ok: false, error: "Application not found." };
        const answers = (Array.isArray(payload.answers) ? payload.answers : [])
          .map((a) => ({
            key: String(a?.key || "").slice(0, 40),
            frameId: Number.isInteger(a?.frameId) ? a.frameId : 0,
            label: String(a?.label || "").replace(/\s+/g, " ").replace(/\s*\*+\s*$/, "").trim().slice(0, 300),
            values: (Array.isArray(a?.values) ? a.values : []).map((v) => String(v).slice(0, 300)).slice(0, 40),
            text: String(a?.text ?? "").slice(0, 4000)
          }))
          .filter((a) => a.key && (a.values.length || a.text.trim()));
        if (!answers.length) return { ok: false, error: "Answer at least one question." };
        // saveOnly: keep the answers for a fresh run (used after a consent, which a fresh run ticks).
        const saveOnly = payload.saveOnly === true;

        // Single answers are saved so the same question is filled next time without asking.
        if (payload.remember !== false || saveOnly) {
          // Legal answers (agreements, consents) belong to this company only: one entry per company.
          const scopes = [...new Set([app.url, app.currentTabUrl, app.applyUrl].map(answerScope).filter(Boolean))];
          for (const a of answers) {
            const answer = a.text.trim() || (a.values.length === 1 ? a.values[0] : "");
            if (!a.label || !answer || a.label.length < 8) continue;
            const legal = isLegalQuestion(a.label);
            if (legal && !scopes.length) continue;
            await upsertSavedAnswer({
              id: `ua_${labelHash(`${legal ? `${scopes.join(",")}|` : ""}${a.label.toLowerCase()}`)}`,
              scopes,
              questionPattern: a.label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
              questionLabel: a.label,
              answer,
              tags: ["needs-you"],
              userConfirmed: true
            }).catch((err) => noteIgnoredError("worker:answerNeedsYou", err));
          }
        }

        const tab = saveOnly ? null : await liveApplicationTab(app);
        if (!tab) return { ok: true, applied: 0, live: false, rerun: Boolean(app.url) };

        await ensureTabScripts(tab.id).catch((err) => noteIgnoredError("worker:answerNeedsYou", err));
        const byFrame = new Map();
        for (const a of answers) byFrame.set(a.frameId, [...(byFrame.get(a.frameId) || []), a]);
        const results = [];
        for (const [frameId, list] of byFrame) {
          const out = await withTimeout(
            chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: runAdapterInPage, args: ["applyAssistAnswers", [list]] }),
            15000,
            null
          );
          results.push(...(out?.[0]?.result?.results || list.map((a) => ({ key: a.key, ok: false }))));
        }
        const failed = results.filter((r) => !r.ok).map((r) => answers.find((a) => a.key === r.key)?.label || r.key);
        if (failed.length) return { ok: false, live: true, applied: results.length - failed.length, failed, error: `Couldn't fill: ${failed.join(", ")}. Open the live tab to finish it.` };

        // Submit the way the on-page "Submit now" button does, unless the user keeps runs in dry run.
        const canSubmit = state.settings?.tailoringDryRun === false && state.settings?.autoSubmitEnabled !== false;
        if (!canSubmit) return { ok: true, live: true, applied: results.length, submitting: false };
        const submitFrame = [...byFrame.keys()][0] ?? 0;
        chrome.scripting
          .executeScript({ target: { tabId: tab.id, frameIds: [submitFrame] }, func: runAdapterInPage, args: ["submitAssistNow", [app.id]] })
          .catch((err) => noteIgnoredError("worker:answerNeedsYouSubmit", err));
        await upsertApplication({ id: app.id, stepLabel: "Answers filled · submitting", detail: "Your answers were filled in. Jobify is checking the page and submitting." });
        return { ok: true, live: true, applied: results.length, submitting: true };
      }

      case "CONFIRM_CONSENT": {
        // Only Jobify's own pages (the extension Hub or the trusted local web Hub) may record a consent,
        // and only from the user's click there; consent boxes on job pages are never ticked unconfirmed.
        if (!isExtensionPageSender(sender) && !isHubWebAppSender(sender)) return { ok: false, error: "Consent can only be confirmed in Jobify." };
        const key = String(payload.key || "");
        if (!/^[a-z0-9.:-]+\|.{3,}$/.test(key)) return { ok: false, error: "Invalid consent item." };
        const next = [...new Set([...(await getConsentConfirmations()), key])];
        await chrome.storage.local.set({ [CONSENT_CONFIRMATIONS_KEY]: next });
        return { ok: true, confirmations: next.length };
      }

      case "GET_DIAGNOSTICS": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const ledger = await runLedger.read();
        const { feed } = await getJobFeed();
        return {
          ok: true,
          version: chrome.runtime.getManifest().version,
          status: { running: currentAutoApplyStatus.running, stage: currentAutoApplyStatus.stage, detail: redactDiagnosticText(currentAutoApplyStatus.detail || "") },
          recovery: { active: Boolean(ledger.activeRun), queued: ledger.queue.length, unresolvedSubmissions: Object.keys(ledger.submitIntents).length },
          feed: feedSummary(feed),
          ignoredErrors: getIgnoredErrors()
        };
      }

      case "ENABLE_SITE_ACCESS": {
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const origin = new URL(String(payload.url || "")).origin;
        if (isIdentityProviderUrl(`${origin}/`)) {
          return { ok: false, error: "Jobify does not run on Google, Microsoft, Apple or other sign-in provider pages." };
        }
        const id = `jobify_${origin.replace(/[^a-z0-9]/gi, "_")}`;
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
        if (!existing.length) {
          await chrome.scripting.registerContentScripts([{ id, matches: [`${origin}/*`], js: ["content/ats_adapters.js", "content/copilot_widget.js"], allFrames: true, runAt: "document_idle", persistAcrossSessions: true }]);
        }
        return { ok: true, origin };
      }

      case "GET_AUTO_APPLY_STATUS": {
        return { ok: true, status: currentAutoApplyStatus, queueLength: pendingAutoApplyCount };
      }

      case "TEST_GMAIL_READER": {
        // Hub "Test Gmail reader": signs in to Gmail over IMAP through the local server and says
        // only whether that worked. No code, subject or sender comes back to the page.
        if (!isExtensionPageSender(sender)) return { ok: false, error: "Not allowed." };
        const email = String(state.credentials?.portalEmail || "").trim();
        const appPassword = String(state.credentials?.gmailAppPassword || "");
        if (!email || !appPassword) return { ok: false, error: "Save your portal email and a Gmail app password first." };
        if (!/@(gmail|googlemail)\.com$/i.test(email)) {
          return { ok: false, error: "The Gmail reader signs in with your portal email, and that isn't a Gmail address. Use a Gmail address as your portal email, or leave this empty and Jobify reads codes from Gmail open in Chrome." };
        }
        const companionUrl = state.settings?.companionServerUrl || "http://127.0.0.1:18765";
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 20000);
          const resp = await fetch(`${companionUrl}/api/imap-otp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, appPassword, senderFilter: "", sinceEpochMs: Date.now() }),
            signal: controller.signal
          }).finally(() => clearTimeout(timer));
          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data?.ok) return { ok: true, connected: true };
          const raw = String(data?.error || `HTTP ${resp.status}`);
          const refused = /auth|credential|password|login/i.test(raw);
          return {
            ok: false,
            error: refused
              ? "Gmail refused the app password. Check it's a 16-letter app password for this Gmail account (2-Step Verification must be on)."
              : `Gmail could not be reached: ${redactDiagnosticText(raw).slice(0, 160)}`
          };
        } catch (_) {
          return { ok: false, error: "The local Jobify server isn't running. Start it with python3 backend/server.py, then test again." };
        }
      }

      case "FETCH_IMAP_OTP": {
        const res = await fetchOtpDualEngine(state, {
          tabUrl: sender?.tab?.url || payload.tabUrl || "",
          sinceEpochMs: payload.sinceEpochMs || 0,
          senderFilter: payload.senderFilter || ""
        });
        return res;
      }

      case "OPEN_DASHBOARD": {
        await chrome.tabs.create({ url: chrome.runtime.getURL(`hub/index.html#/${hubRouteFor(payload.tab)}`) });
        return { ok: true };
      }

      case "ENSURE_CONTENT_SCRIPTS": {
        const targetTabId = payload.tabId || sender?.tab?.id;
        const ok = await ensureTabScripts(targetTabId);
        return { ok };
      }

      case "RUN_TAB_AUTOFILL": {
        const targetTabId = payload.tabId || sender?.tab?.id;
        return await executeMultiFrameAutofill(targetTabId, payload.options || {});
      }

      case "ATTACH_PDF_ALL_FRAMES": {
        const targetTabId = payload.tabId || sender?.tab?.id;
        if (!targetTabId || !payload.pdfBase64) return { ok: false, attached: 0 };
        await ensureTabScripts(targetTabId);
        const results = await chrome.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          func: async (base64, fileName) => {
            const adapters = window.__JOBIFY_ADAPTERS__;
            if (!adapters) return 0;
            const rawFileInputs = adapters.queryAllDeep
              ? adapters.queryAllDeep(document, "input[type='file']")
              : Array.from(document.querySelectorAll("input[type='file']"));
            const fileInputs = rawFileInputs.filter((f) => !f.disabled);
            if (!fileInputs.length) return 0;
            const target =
              document.getElementById("_systemfield_resume") ||
              fileInputs.find((f) => !/cover/i.test(adapters.getFieldLabelText(f))) ||
              fileInputs[0];
            if (!target) return 0;
            await adapters.attachBase64PdfToInput(target, base64, fileName);
            return 1;
          },
          args: [payload.pdfBase64, payload.fileName || formatCompanyResumeFileName(payload.company, "Resume", state.profile?.personal)]
        });
        const attached = (results || []).reduce((acc, r) => acc + Number(r?.result || 0), 0);
        return { ok: attached > 0, attached };
      }

      case "OPEN_SIDEPANEL": {
        if (sender?.tab?.windowId && chrome.sidePanel?.open) {
          await chrome.sidePanel.open({ windowId: sender.tab.windowId });
        }
        return { ok: true };
      }

      case "RELOAD_EXTENSION": {
        setTimeout(() => chrome.runtime.reload(), 60);
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unknown message type: ${type}` };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
