// Data access for the Hub. The same code runs as the extension Hub page and as the local web app.
import { explainEmptyQuery, feedSummary, hydrateJob, matchesLocation, queryJobs, refreshJobFeed } from "/shared/jobs/pipeline.js";
import { JOB_SOURCES } from "/shared/jobs/registry.js";
import { FEED_META_KEY, clearFeed, readFeed, writeFeed } from "/shared/jobs/feed_db.js";

export const IN_EXTENSION = location.protocol === "chrome-extension:";
export const HUB_FRESH_MS = 5 * 60 * 1000;
const PREFS_KEY = "jobify_hub_user_lists_v1";
const DB_NAME = "jobify-web";
const STORE = "feed";

// Extension pages have host access to the job APIs; the web app goes through the local allowlisted proxy.
const sourceFetch = (url, init = {}) => {
  if (IN_EXTENSION) return fetch(url, { ...init, cache: "no-store" });
  return fetch(`/api/source-proxy?url=${encodeURIComponent(url)}`, {
    method: init.method || "GET",
    body: init.body,
    signal: init.signal,
    cache: "no-store",
    headers: init.body ? { "Content-Type": "application/json" } : undefined
  });
};

function idb(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => { db.close(); resolve(request.result); };
      request.onerror = () => { db.close(); reject(request.error); };
    };
  });
}

export async function readCachedFeed() {
  try {
    if (IN_EXTENSION) return await readFeed();
    return await idb("readonly", (store) => store.get("latest"));
  } catch (err) {
    console.warn("Job cache could not be read", err);
    return null;
  }
}

export async function writeCachedFeed(feed) {
  try {
    if (IN_EXTENSION) await writeFeed(feed);
    else await idb("readwrite", (store) => store.put(feed, "latest"));
  } catch (err) {
    console.warn("Job cache could not be saved", err);
  }
}

export const clearCachedFeed = () => (IN_EXTENSION ? clearFeed() : idb("readwrite", (store) => store.delete("latest")));
export const isFeedFresh = (feed, extraCount = 0) => {
  if (!feed?.fetchedAt || feed.partial) return false;
  const isFixture = feed.health?.length === 1 && feed.health[0]?.sourceId === "greenhouse:fixture";
  if (!isFixture && (feed.health?.length || 0) < JOB_SOURCES.length + extraCount) return false;
  return Date.now() - new Date(feed.fetchedAt).getTime() < HUB_FRESH_MS;
};

export async function readUserLists() {
  const fallback = { manualApplied: [], hiddenIds: [], customSources: [] };
  try {
    if (IN_EXTENSION) {
      const stored = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
      return { ...fallback, ...(stored || {}) };
    }
    return { ...fallback, ...(local.get("userLists", fallback) || {}) };
  } catch (err) {
    console.warn("User job lists could not be read", err);
    return fallback;
  }
}

export async function writeUserLists(lists) {
  const payload = {
    manualApplied: lists?.manualApplied || [],
    hiddenIds: lists?.hiddenIds || [],
    // Companies hidden from Browse and Auto Apply (Hide company in job details).
    hiddenCompanies: lists?.hiddenCompanies || [],
    customSources: lists?.customSources || []
  };
  try {
    if (IN_EXTENSION) await chrome.storage.local.set({ [PREFS_KEY]: payload });
    else local.set("userLists", payload);
  } catch (err) {
    console.warn("User job lists could not be saved", err);
  }
}

export async function loadLiveFeed(previous, onProgress, customSources = [], onPartial = null) {
  const extra = IN_EXTENSION
    ? (customSources || []).filter((s) => ["greenhouse", "ashby", "lever", "smartrecruiters", "workable", "rippling"].includes(s?.type) && s?.slug)
    : [];
  if (IN_EXTENSION) {
    let listener = null;
    try {
      if (onProgress && chrome.storage?.onChanged) {
        listener = (changes, area) => {
          if (area === "local" && changes.jobify_feed_progress?.newValue) {
            onProgress(changes.jobify_feed_progress.newValue);
          }
          if (area === "local" && changes[FEED_META_KEY]?.newValue?.partial && onPartial) {
            readFeed().then((feed) => { if (feed?.partial) onPartial(feed); }).catch(() => null);
          }
        };
        chrome.storage.onChanged.addListener(listener);
      }
      const resp = await chrome.runtime.sendMessage({ type: "REFRESH_JOB_FEED", payload: { customSources: extra } });
      if (resp?.ok && resp?.feed) return resp.feed;
    } catch (err) {
      console.warn("Worker feed refresh fallback to direct fetch:", err);
    } finally {
      if (listener) chrome.storage.onChanged.removeListener(listener);
    }
  }
  const existingIds = new Set(JOB_SOURCES.map((s) => s.id));
  const mergedSources = [...JOB_SOURCES, ...extra.filter((s) => !existingIds.has(s.id))];
  const prevCount = previous?.jobs?.length || 0;
  const firstFill = !prevCount || previous.partial === true || (previous.health?.length || 0) < mergedSources.length;
  const partialHandler = firstFill && onPartial
    ? (partial) => {
        if (!prevCount || previous?.partial === true || (partial?.jobs?.length || 0) > prevCount) onPartial(partial);
      }
    : null;
  return refreshJobFeed({ fetchImpl: sourceFetch, sources: mergedSources, previous, onProgress, onPartial: partialHandler, concurrency: 12, timeoutMs: 12000 });
}

export const loadJobDetail = (job) => hydrateJob(job, { fetchImpl: sourceFetch });
export { explainEmptyQuery, feedSummary, JOB_SOURCES, matchesLocation, queryJobs };

// Opens each site's own job search in the user's browser, pre-filled from the Hub filters.
// LinkedIn and Dice have no public job API, so Jobify links to them instead of reading them.
export function externalSearchLinks(query = "", { workMode = "ALL", maxHoursAgo = "0", location = "" } = {}) {
  const q = String(query || "").trim() || "Software Engineer";
  const place = { "Bay Area": "San Francisco Bay Area", "New York": "New York, NY", "Los Angeles": "Los Angeles, CA" }[location] || String(location || "").trim();
  const where = place && !/^remote$/i.test(place) ? place : "United States";
  const remote = workMode === "Remote" || /^remote$/i.test(location);
  const hours = Number(maxHoursAgo) || 0;
  const linkedin = new URLSearchParams({ keywords: q, location: where });
  if (hours) linkedin.set("f_TPR", `r${hours * 3600}`);
  const workplace = { Remote: "2", Hybrid: "3", "On-site": "1" }[workMode];
  if (workplace) linkedin.set("f_WT", workplace);
  const dice = new URLSearchParams({ q, location: where, countryCode: "US" });
  if (hours) dice.set("filters.postedDate", hours <= 24 ? "ONE" : hours <= 72 ? "THREE" : hours <= 168 ? "SEVEN" : "THIRTY");
  if (remote) dice.set("filters.workplaceTypes", "Remote");
  const indeed = new URLSearchParams({ q: remote ? `${q} remote` : q, l: remote ? "Remote" : where });
  if (hours) indeed.set("fromage", String(Math.max(1, Math.ceil(hours / 24))));
  const zip = new URLSearchParams({ search: q, location: remote ? "Remote" : where });
  if (hours) zip.set("days", String(Math.max(1, Math.ceil(hours / 24))));
  return [
    { label: "LinkedIn", url: `https://www.linkedin.com/jobs/search/?${linkedin}` },
    { label: "Indeed", url: `https://www.indeed.com/jobs?${indeed}` },
    { label: "Glassdoor", url: `https://www.glassdoor.com/Job/jobs.htm?${new URLSearchParams({ sc: "0kf", occ: "", locKeyword: remote ? "Remote" : where, "typedKeyword": q })}` },
    { label: "Wellfound", url: `https://wellfound.com/jobs?${new URLSearchParams({ q, l: remote ? "Remote" : where })}` },
    { label: "Built In", url: `https://builtin.com/jobs${remote ? "/remote" : ""}?${new URLSearchParams({ search: q })}` },
    { label: "YC Startup Jobs", url: `https://www.workatastartup.com/jobs?${new URLSearchParams({ query: q })}` },
    { label: "Levels.fyi Jobs", url: `https://www.levels.fyi/jobs?${new URLSearchParams({ searchText: q })}` },
    { label: "Dice", url: `https://www.dice.com/jobs?${dice}` },
    { label: "ZipRecruiter", url: `https://www.ziprecruiter.com/jobs-search?${zip}` },
    { label: "SimplyHired", url: `https://www.simplyhired.com/search?${new URLSearchParams({ q, l: remote ? "Remote" : where })}` },
    { label: "Monster", url: `https://www.monster.com/jobs/search?${new URLSearchParams({ q, where: remote ? "Remote" : where })}` },
    { label: "Google Jobs", url: `https://www.google.com/search?${new URLSearchParams({ q: `${q} jobs ${remote ? "remote" : where}`, ibp: "htl;jobs" })}` }
  ];
}

export const local = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`jobify.${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`jobify.${key}`, JSON.stringify(value));
    } catch (err) {
      console.warn("Preference could not be saved", err);
    }
  }
};

const listeners = new Set();
export const onExtensionEvent = (listener) => listeners.add(listener);
const emit = (type, payload) => listeners.forEach((listener) => listener(type, payload));

// Inside the extension the Hub talks to the service worker directly.
const RUNTIME_MAP = {
  JOBIFY_WEB_PING: async () => ({ ok: true, connected: true }),
  JOBIFY_WEB_GET_STATE: () => chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }),
  JOBIFY_WEB_GET_SCORES: async () => {
    const res = await chrome.runtime.sendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: { limit: 25000 } });
    return { ok: Boolean(res?.ok), scores: (res?.jobs || []).filter((j) => j?.match).map((j) => [j.id, j.match]) };
  },
  JOBIFY_WEB_GET_FEED: async (payload = {}) => {
    if (payload?.force) return chrome.runtime.sendMessage({ type: "REFRESH_JOB_FEED", payload });
    const feed = await readFeed();
    return { ok: Boolean(feed && Array.isArray(feed.jobs)), feed };
  },
  JOBIFY_WEB_AUTO_APPLY: (payload) => chrome.runtime.sendMessage({ type: "LAUNCH_TAB_AND_AUTO_APPLY", payload: { active: false, ...payload } }),
  JOBIFY_WEB_UPSERT_APPLICATION: (payload) => chrome.runtime.sendMessage({ type: "UPSERT_APPLICATION", payload }),
  JOBIFY_WEB_DELETE_APPLICATION: (payload) => chrome.runtime.sendMessage({ type: "DELETE_APPLICATION", payload }),
  JOBIFY_WEB_STOP_AUTO_APPLY: () => chrome.runtime.sendMessage({ type: "STOP_FULL_AUTO_APPLY" }),
  JOBIFY_WEB_OPEN_HUB: () => chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "overview" } }),
  JOBIFY_WEB_OPEN_APP_TAB: (payload) => chrome.runtime.sendMessage({ type: "OPEN_APPLICATION_TAB", payload }),
  JOBIFY_WEB_UPDATE_PROFILE: (payload) => chrome.runtime.sendMessage({ type: "UPDATE_PROFILE", payload }),
  JOBIFY_WEB_UPDATE_SETTINGS: (payload) => chrome.runtime.sendMessage({ type: "UPDATE_SETTINGS", payload }),
  JOBIFY_WEB_GET_RESUME_PDF: (payload) => chrome.runtime.sendMessage({ type: "GET_RESUME_PDF_BYTES", payload }),
  JOBIFY_WEB_TAILOR_RESUME: (payload) => chrome.runtime.sendMessage({ type: "TAILOR_RESUME", payload }),
  JOBIFY_WEB_GENERATE_COVER_LETTER: (payload) => chrome.runtime.sendMessage({ type: "GENERATE_COVER_LETTER", payload }),
  JOBIFY_WEB_COMPILE_COVER_LETTER_PDF: (payload) => chrome.runtime.sendMessage({ type: "COMPILE_COVER_LETTER_PDF", payload }),
  JOBIFY_WEB_GENERATE_INTERVIEW_PREP: (payload) => chrome.runtime.sendMessage({ type: "GENERATE_INTERVIEW_PREP", payload }),
  PARSE_RESUME_TEXT: (payload) => chrome.runtime.sendMessage({ type: "PARSE_RESUME_TEXT", payload }),
  UPSERT_SAVED_ANSWER: (payload) => chrome.runtime.sendMessage({ type: "UPSERT_SAVED_ANSWER", payload }),
  DELETE_SAVED_ANSWER: (payload) => chrome.runtime.sendMessage({ type: "DELETE_SAVED_ANSWER", payload }),
  JOBIFY_WEB_UPSERT_SAVED_ANSWER: (payload) => chrome.runtime.sendMessage({ type: "UPSERT_SAVED_ANSWER", payload }),
  JOBIFY_WEB_DELETE_SAVED_ANSWER: (payload) => chrome.runtime.sendMessage({ type: "DELETE_SAVED_ANSWER", payload }),
  JOBIFY_WEB_CONFIRM_CONSENT: (payload) => chrome.runtime.sendMessage({ type: "CONFIRM_CONSENT", payload }),
  UPDATE_CREDENTIALS: (payload) => chrome.runtime.sendMessage({ type: "UPDATE_CREDENTIALS", payload }),
  TEST_GMAIL_READER: () => chrome.runtime.sendMessage({ type: "TEST_GMAIL_READER" }),
  RESTORE_STATE_BACKUP: (payload) => chrome.runtime.sendMessage({ type: "RESTORE_STATE_BACKUP", payload }),
  GET_DIAGNOSTICS_LOG: () => chrome.runtime.sendMessage({ type: "GET_DIAGNOSTICS_LOG" }),
  GET_AI_ANSWER_LOG: () => chrome.runtime.sendMessage({ type: "GET_AI_ANSWER_LOG" }),
  CLEAR_AI_ANSWER_LOG: () => chrome.runtime.sendMessage({ type: "CLEAR_AI_ANSWER_LOG" }),
  CONFIRM_CONSENT: (payload) => chrome.runtime.sendMessage({ type: "CONFIRM_CONSENT", payload }),
  RESUME_PAUSED_QUEUE: () => chrome.runtime.sendMessage({ type: "RESUME_PAUSED_QUEUE" }),
  GET_AUTO_APPLY_CONFIG: () => chrome.runtime.sendMessage({ type: "GET_AUTO_APPLY_CONFIG" }),
  SET_AUTO_APPLY_CONFIG: (payload) => chrome.runtime.sendMessage({ type: "SET_AUTO_APPLY_CONFIG", payload }),
  RUN_AUTO_APPLY_NOW: () => chrome.runtime.sendMessage({ type: "RUN_AUTO_APPLY_NOW" }),
  GET_INBOX: () => chrome.runtime.sendMessage({ type: "GET_INBOX" }),
  PREVIEW_RESUME_TEMPLATE: (payload) => chrome.runtime.sendMessage({ type: "PREVIEW_RESUME_TEMPLATE", payload }),
  SYNC_INBOX: (payload) => chrome.runtime.sendMessage({ type: "SYNC_INBOX", payload }),
  MARK_INBOX_READ: (payload) => chrome.runtime.sendMessage({ type: "MARK_INBOX_READ", payload }),
  CLEAR_APPLICATIONS: () => chrome.runtime.sendMessage({ type: "CLEAR_APPLICATIONS" }),
  RESET_ACTIVITY: () => chrome.runtime.sendMessage({ type: "RESET_ACTIVITY" }),
  JOBIFY_WEB_GET_NEEDS_YOU_FIELDS: (payload) => chrome.runtime.sendMessage({ type: "GET_NEEDS_YOU_FIELDS", payload }),
  JOBIFY_WEB_ANSWER_NEEDS_YOU: (payload) => chrome.runtime.sendMessage({ type: "ANSWER_NEEDS_YOU", payload }),
  JOBIFY_WEB_RESOLVE_SUBMISSION: (payload) => chrome.runtime.sendMessage({ type: "RESOLVE_SUBMISSION_UNCERTAINTY", payload }),
  JOBIFY_WEB_ANSWER_QUESTION: (payload) => chrome.runtime.sendMessage({ type: "ANSWER_APPLICATION_QUESTION", payload }),
  GET_PORTAL_ACCOUNTS: () => chrome.runtime.sendMessage({ type: "GET_PORTAL_ACCOUNTS" }),
  FORGET_PORTAL_ACCOUNT: (payload) => chrome.runtime.sendMessage({ type: "FORGET_PORTAL_ACCOUNT", payload })
};

if (IN_EXTENSION) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.jobify_auto_apply_session?.newValue) emit("JOBIFY_EXT_PROGRESS", changes.jobify_auto_apply_session.newValue);
    if (changes[FEED_META_KEY]?.newValue) {
      readFeed().then((feed) => { if (feed) emit("JOBIFY_EXT_FEED_UPDATED", feed); }).catch(() => null);
    }
    if (changes.jobify_applications?.newValue || changes.jobify_tailored_resumes?.newValue || changes.jobify_profile?.newValue || changes.jobify_settings?.newValue) {
      emit("JOBIFY_EXT_STATE_CHANGED", {
        applications: changes.jobify_applications?.newValue || null,
        tailoredResumes: changes.jobify_tailored_resumes?.newValue || null,
        profile: changes.jobify_profile?.newValue || null,
        settings: changes.jobify_settings?.newValue || null
      });
    }
  });
} else {
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "jobify-extension") return;
    const { type, reqId, payload } = event.data;
    if (type === "JOBIFY_EXT_RESPONSE" && pending.has(reqId)) {
      pending.get(reqId)(payload);
      pending.delete(reqId);
      return;
    }
    emit(type, payload);
  });
}

export const canUse = (type) => (!IN_EXTENSION ? type.startsWith("JOBIFY_WEB_") : Boolean(RUNTIME_MAP[type]));

const pending = new Map();
let sequence = 0;

export function extensionRequest(type, payload = {}, timeoutMs = 3500) {
  if (IN_EXTENSION) {
    const handler = RUNTIME_MAP[type];
    return handler ? handler(payload) : Promise.reject(new Error(`${type} is not available here.`));
  }
  return new Promise((resolve, reject) => {
    const reqId = `web_${Date.now()}_${sequence++}`;
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error("The Jobify extension did not respond."));
    }, timeoutMs);
    pending.set(reqId, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    window.postMessage({ source: "jobify-webapp", type, reqId, payload }, location.origin);
  });
}
