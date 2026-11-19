// Data access for the Hub. The same code runs as the extension Hub page and as the local web app.
import { explainEmptyQuery, feedSummary, hydrateJob, queryJobs, refreshJobFeed, FEED_FRESH_MS } from "/shared/jobs/pipeline.js";
import { JOB_SOURCES } from "/shared/jobs/registry.js";

export const IN_EXTENSION = location.protocol === "chrome-extension:";
const FEED_KEY = "jobify_job_feed_v2";
const DB_NAME = "jobify-web";
const STORE = "feed";

// Extension pages have host access to the job APIs; the web app goes through the local allowlisted proxy.
const sourceFetch = (url, init = {}) => {
  if (IN_EXTENSION) return fetch(url, init);
  return fetch(`/api/source-proxy?url=${encodeURIComponent(url)}`, { method: init.method || "GET", body: init.body, signal: init.signal, headers: init.body ? { "Content-Type": "application/json" } : undefined });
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
    if (IN_EXTENSION) return (await chrome.storage.local.get(FEED_KEY))[FEED_KEY] || null;
    return await idb("readonly", (store) => store.get("latest"));
  } catch (err) {
    console.warn("Job cache could not be read", err);
    return null;
  }
}

export async function writeCachedFeed(feed) {
  try {
    if (IN_EXTENSION) await chrome.storage.local.set({ [FEED_KEY]: feed });
    else await idb("readwrite", (store) => store.put(feed, "latest"));
  } catch (err) {
    console.warn("Job cache could not be saved", err);
  }
}

export const clearCachedFeed = () => (IN_EXTENSION ? chrome.storage.local.remove(FEED_KEY) : idb("readwrite", (store) => store.delete("latest")));
export const isFeedFresh = (feed) => Boolean(feed?.fetchedAt) && Date.now() - new Date(feed.fetchedAt).getTime() < FEED_FRESH_MS;
export const loadLiveFeed = (previous, onProgress) => refreshJobFeed({ fetchImpl: sourceFetch, previous, onProgress, concurrency: 6, timeoutMs: 12000 });
export const loadJobDetail = (job) => hydrateJob(job, { fetchImpl: sourceFetch });
export { explainEmptyQuery, feedSummary, JOB_SOURCES, queryJobs };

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
  JOBIFY_WEB_AUTO_APPLY: (payload) => chrome.runtime.sendMessage({ type: "LAUNCH_TAB_AND_AUTO_APPLY", payload: { active: false, ...payload } }),
  JOBIFY_WEB_UPSERT_APPLICATION: (payload) => chrome.runtime.sendMessage({ type: "UPSERT_APPLICATION", payload }),
  JOBIFY_WEB_DELETE_APPLICATION: (payload) => chrome.runtime.sendMessage({ type: "DELETE_APPLICATION", payload }),
  JOBIFY_WEB_STOP_AUTO_APPLY: () => chrome.runtime.sendMessage({ type: "STOP_FULL_AUTO_APPLY" }),
  JOBIFY_WEB_OPEN_HUB: () => chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD", payload: { legacy: true, tab: "vault" } }),
  CONFIRM_CONSENT: (payload) => chrome.runtime.sendMessage({ type: "CONFIRM_CONSENT", payload }),
  RESUME_PAUSED_QUEUE: () => chrome.runtime.sendMessage({ type: "RESUME_PAUSED_QUEUE" })
};

if (IN_EXTENSION) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.jobify_auto_apply_session?.newValue) emit("JOBIFY_EXT_PROGRESS", changes.jobify_auto_apply_session.newValue);
    if (changes.jobify_applications?.newValue || changes.jobify_tailored_resumes?.newValue) {
      emit("JOBIFY_EXT_STATE_CHANGED", { applications: changes.jobify_applications?.newValue || null, tailoredResumes: changes.jobify_tailored_resumes?.newValue || null });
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

export const canUse = (type) => !IN_EXTENSION ? type.startsWith("JOBIFY_WEB_") : Boolean(RUNTIME_MAP[type]);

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
