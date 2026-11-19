import { explainEmptyQuery, feedSummary, hydrateJob, queryJobs, refreshJobFeed, FEED_FRESH_MS } from "/shared/jobs/pipeline.js";
import { JOB_SOURCES } from "/shared/jobs/registry.js";

const DB_NAME = "jobify-web";
const STORE = "feed";

export const proxyFetch = (url, init = {}) => {
  const target = `/api/source-proxy?url=${encodeURIComponent(url)}`;
  return fetch(target, { method: init.method || "GET", body: init.body, signal: init.signal, headers: init.body ? { "Content-Type": "application/json" } : undefined });
};

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeValue(mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = action(tx.objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).finally(() => db.close());
}

export const readCachedFeed = () => storeValue("readonly", (store) => store.get("latest")).catch((err) => {
  console.warn("Job cache could not be read", err);
  return null;
});
export const writeCachedFeed = (feed) => storeValue("readwrite", (store) => store.put(feed, "latest")).catch((err) => console.warn("Job cache could not be saved", err));
export const clearCachedFeed = () => storeValue("readwrite", (store) => store.delete("latest"));
export const isFeedFresh = (feed) => Boolean(feed?.fetchedAt) && Date.now() - new Date(feed.fetchedAt).getTime() < FEED_FRESH_MS;
export const loadLiveFeed = (previous, onProgress) => refreshJobFeed({ fetchImpl: proxyFetch, previous, onProgress, concurrency: 6, timeoutMs: 12000 });
export const loadJobDetail = (job) => hydrateJob(job, { fetchImpl: proxyFetch });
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

const pending = new Map();
const listeners = new Set();
let sequence = 0;

window.addEventListener("message", (event) => {
  if (event.source !== window || event.data?.source !== "jobify-extension") return;
  const { type, reqId, payload } = event.data;
  if (type === "JOBIFY_EXT_RESPONSE" && pending.has(reqId)) {
    pending.get(reqId)(payload);
    pending.delete(reqId);
    return;
  }
  listeners.forEach((listener) => listener(type, payload));
});

export const onExtensionEvent = (listener) => listeners.add(listener);

export function extensionRequest(type, payload = {}, timeoutMs = 3500) {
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
