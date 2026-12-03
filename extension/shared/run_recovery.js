// What to do with unfinished auto-apply jobs after Chrome stops and restarts the service worker.
// A job that never reached a submit click is safe to run again, so it is queued again
// (at most MAX_AUTO_RESUMES times). Anything that may have been submitted is held for the user.
import { jobKeyFromUrl } from "./run_ledger.js";
import { isAggregatorJob } from "./jobs/registry.js";

export const MAX_AUTO_RESUMES = 2;

export const RECOVERY_HOLD_TEXT = {
  interrupted_by_restart: "This run stopped when the browser restarted Jobify and was already retried. Start it again when ready.",
  submission_unconfirmed: "The browser stopped Jobify after a submit attempt. Check the site before trying again.",
  aggregator_listing: "This link is a job-board listing, not the employer's application. Open it and use the employer's apply link.",
  run_timed_out: "This run stopped making progress and nothing was sent. Start it again when ready.",
  run_stopped: "This run ended before it could finish, and nothing was sent. Start it again when ready."
};

// A row still marked as applying with no update for this long has no live run behind it.
export const STALLED_RUN_MS = 30 * 60 * 1000;
// While no run is active and nothing is queued, an In Flight row has nothing behind it, so it is
// released much sooner (a short wait covers a run that is just starting).
export const ORPHAN_RUN_MS = 3 * 60 * 1000;

// How many applications run at once, each in its own background tab. Each run still passes every
// check on its own; more than three slows the browser and trips sites' rate limits.
export const DEFAULT_PARALLEL_RUNS = 2;
export const MAX_PARALLEL_RUNS = 3;
export function parallelRunsFrom(settings = {}) {
  const n = Math.round(Number(settings?.parallelRuns));
  return Number.isFinite(n) && n >= 1 ? Math.min(MAX_PARALLEL_RUNS, n) : DEFAULT_PARALLEL_RUNS;
}
const MID_RUN_FILLED = /^(Filled \d+ of \d+ fields|Submitting\b)/;

// Rows left "In Flight" (or "Filled" mid-run) after their run died without a restart to catch it.
// They are only moved to Needs You, never run again here. Anything that reached Submit is
// held as submission_unconfirmed so the user checks the site first.
export function findStalledRuns({ applications = [], activeRun = null, activeRuns = {}, queue = [], submitIntents = {}, now = Date.now(), maxIdleMs = STALLED_RUN_MS } = {}) {
  const activeKeys = new Set([activeRun, ...Object.values(activeRuns || {})].filter((run) => run?.url).map((run) => jobKeyFromUrl(run.url)));
  const queuedIds = new Set(queue.map((item) => item.id));
  const out = [];
  for (const app of applications) {
    const stepLabel = String(app.stepLabel || "");
    const midRun = app.status === "In Flight" || (app.status === "Filled" && MID_RUN_FILLED.test(stepLabel));
    if (!midRun || queuedIds.has(app.id)) continue;
    const key = app.url ? jobKeyFromUrl(app.url) : "";
    if (key && activeKeys.has(key)) continue;
    const last = Date.parse(app.updatedAt || app.createdAt || "");
    if (!Number.isFinite(last) || now - last < maxIdleMs) continue;
    const submitted = /^Submitting\b/.test(stepLabel) || (key && submitIntents[key]);
    out.push({ app, reason: submitted ? "submission_unconfirmed" : "run_timed_out" });
  }
  return out;
}

// Returns { resume: [{ app, item }], hold: [{ app, reason }] }. `item` is a run-ledger queue entry.
export function planRestartRecovery({ applications = [], pausedQueue = [], unresolvedSubmissions = [], interruptedRun = null, interruptedRuns = [] } = {}) {
  const submitKeys = new Set(unresolvedSubmissions.map((item) => item.jobKey));
  const resume = [];
  const hold = [];
  const seen = new Set();
  const byId = new Map(applications.map((app) => [app.id, app]));

  const consider = (app, queueItem = null) => {
    if (!app?.id || seen.has(app.id)) return;
    seen.add(app.id);
    const url = queueItem?.url || app.url || "";
    const tries = Number(app.autoResumeCount) || 0;
    if (!url) return hold.push({ app, reason: "interrupted_by_restart" });
    if (submitKeys.has(jobKeyFromUrl(url))) return hold.push({ app, reason: "submission_unconfirmed" });
    if (isAggregatorJob({ url, ats: app.ats })) return hold.push({ app, reason: "aggregator_listing" });
    if (tries >= MAX_AUTO_RESUMES) return hold.push({ app, reason: "interrupted_by_restart" });
    resume.push({
      app,
      item: queueItem || {
        id: app.id,
        url,
        jobMeta: { company: app.company || "", title: app.role || "", location: app.location || "", ats: app.ats || "", url },
        options: {}
      }
    });
  };

  // The runs that were active first, then jobs waiting in the queue, then rows still marked In Flight.
  const runs = interruptedRuns.length ? interruptedRuns : interruptedRun ? [interruptedRun] : [];
  for (const run of runs) {
    if (!run?.url) continue;
    const key = jobKeyFromUrl(run.url);
    const app = applications.find((a) => a.url && jobKeyFromUrl(a.url) === key && !/^(Applied|Submitted)$/.test(a.status));
    if (app) consider(app);
  }
  for (const item of pausedQueue) consider(byId.get(item.id) || { id: item.id, url: item.url }, item);
  for (const app of applications) if (app.status === "In Flight") consider(app);
  return { resume, hold };
}
