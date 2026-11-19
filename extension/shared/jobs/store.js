// Stale-while-revalidate cache for the live feed. Extension pages and the service worker use
// chrome.storage; other runtimes keep the feed in memory.
import { explainEmptyQuery, FEED_FRESH_MS, queryJobs, refreshJobFeed } from "./pipeline.js";

export const JOB_FEED_STORAGE_KEY = "jobify_job_feed_v2";
let memoryFeed = null;
let refreshPromise = null;

const hasStorage = () => typeof chrome !== "undefined" && Boolean(chrome.storage?.local);

if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[JOB_FEED_STORAGE_KEY]) {
      memoryFeed = changes[JOB_FEED_STORAGE_KEY].newValue || null;
    }
  });
}

export function invalidateFeedMemoryCache() {
  memoryFeed = null;
}

async function readStoredFeed() {
  if (memoryFeed || !hasStorage()) return memoryFeed;
  const stored = await chrome.storage.local.get(JOB_FEED_STORAGE_KEY);
  memoryFeed = stored?.[JOB_FEED_STORAGE_KEY] || null;
  return memoryFeed;
}

async function storeFeed(feed) {
  memoryFeed = feed;
  if (hasStorage()) await chrome.storage.local.set({ [JOB_FEED_STORAGE_KEY]: feed });
}

function startRefresh(options) {
  refreshPromise ||= (async () => {
    const previous = await readStoredFeed();
    const feed = await refreshJobFeed({ ...options, previous });
    await storeFeed(feed);
    return feed;
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

export async function getJobFeed({ forceRefresh = false, now = Date.now, ...options } = {}) {
  const cached = await readStoredFeed();
  const age = cached?.fetchedAt ? now() - new Date(cached.fetchedAt).getTime() : Infinity;
  if (forceRefresh || !cached) return { feed: await startRefresh(options), stale: false, refreshing: false };
  if (age <= FEED_FRESH_MS) return { feed: cached, stale: false, refreshing: Boolean(refreshPromise) };
  startRefresh(options).catch((err) => console.warn("[Jobify] Background job refresh failed:", err));
  return { feed: cached, stale: true, refreshing: true };
}

export async function getRankedJobs(profile = {}, filters = {}, evidenceBank = null) {
  const { feed, stale, refreshing } = await getJobFeed({ forceRefresh: Boolean(filters.forceRefresh) });
  const jobs = queryJobs(feed, filters, profile, evidenceBank);
  return { jobs, total: feed.jobs.length, emptyReasons: jobs.length ? [] : explainEmptyQuery(feed, filters), health: feed.health, fetchedAt: feed.fetchedAt, stale, refreshing };
}

export function resetJobFeedForTests() {
  memoryFeed = null;
  refreshPromise = null;
}
