// Stale-while-revalidate cache for the live feed. Extension pages and the service worker use
// chrome.storage; other runtimes keep the feed in memory.
import { noteIgnoredError } from "../diagnostics.js";
import { explainEmptyQuery, FEED_FRESH_MS, queryJobsAsync, refreshJobFeed } from "./pipeline.js";
import { JOB_SOURCES } from "./registry.js";
import { FEED_META_KEY, LEGACY_FEED_KEY, feedStoreAvailable, readFeed, writeFeed } from "./feed_db.js";

// Boards the user added in the Hub (Sources page). Every refresh includes them, so a background
// refresh doesn't drop their jobs from the stored feed.
const HUB_LISTS_KEY = "jobify_hub_user_lists_v1";
export function customSourcesFrom(list) {
  return (Array.isArray(list) ? list : [])
    .filter((s) => ["greenhouse", "ashby", "lever", "smartrecruiters", "workable", "rippling"].includes(s?.type) && /^[a-zA-Z0-9._-]+$/.test(String(s?.slug || "")))
    .map((s) => ({ id: `${s.type}:${s.slug}`, type: s.type, slug: String(s.slug), company: String(s.company || s.slug).slice(0, 60) }));
}

async function defaultSources() {
  let custom = [];
  try {
    if (hasStorage()) custom = customSourcesFrom((await chrome.storage.local.get(HUB_LISTS_KEY))?.[HUB_LISTS_KEY]?.customSources);
  } catch (err) {
    console.warn("[Jobify] Custom job sources unavailable:", err?.message || err);
  }
  const known = new Set(JOB_SOURCES.map((s) => s.id));
  return [...JOB_SOURCES, ...custom.filter((s) => !known.has(s.id))];
}

export const PARTIAL_STORE_EVERY_MS = 20000;
let memoryFeed = null;
let refreshPromise = null;
let activeRefreshSourceKey = "";

const hasStorage = () => typeof chrome !== "undefined" && Boolean(chrome.storage?.local);
let ownFeedRev = "";

// Another page (the extension Hub) stored a feed: read it again from the feed store next time.
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && ((changes[FEED_META_KEY] && changes[FEED_META_KEY].newValue?.rev !== ownFeedRev) || changes[LEGACY_FEED_KEY]?.newValue)) {
      memoryFeed = null;
    }
  });
}

export function invalidateFeedMemoryCache() {
  memoryFeed = null;
}

async function readStoredFeed() {
  if (memoryFeed || !feedStoreAvailable()) return memoryFeed;
  memoryFeed = (await readFeed()) || null;
  return memoryFeed;
}

// For callers outside this module (the worker): the stored feed, without refreshing it.
export const readCachedJobFeed = () => readStoredFeed();

async function storeFeed(feed) {
  memoryFeed = feed;
  if (feedStoreAvailable()) ownFeedRev = (await writeFeed(feed))?.rev || "";
}

// Keys for sources that need one (USAJobs) come from Hub Settings (chrome.storage) or, for
// development, the gitignored shared/local_secrets.json.
async function readFeedCredentials() {
  const pick = (from = {}) => ({ usajobsApiKey: String(from.usajobsApiKey || "").trim(), usajobsEmail: String(from.usajobsEmail || "").trim() });
  let found = pick();
  try {
    if (hasStorage()) found = pick((await chrome.storage.local.get("jobify_settings"))?.jobify_settings);
    if ((!found.usajobsApiKey || !found.usajobsEmail) && typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      try {
        const res = await fetch(chrome.runtime.getURL("shared/local_secrets.json"));
        if (res.ok) found = pick((await res.json()) || {});
      } catch (err) {
        noteIgnoredError("jobs:readFeedCredentials:local_secrets", err);
      }
    }
  } catch (err) {
    console.warn("[Jobify] Feed credentials unavailable:", err?.message || err);
  }
  await applyUsaJobsHeader(found.usajobsEmail);
  return found;
}

// USAJobs asks for the registered email in User-Agent, which fetch() cannot set in Chrome.
// Workday CXS POST endpoints reject extension Origin headers with 429 bot_check, so a narrow
// session rule strips Origin only on myworkdayjobs.com CXS job API requests.
const USAJOBS_RULE_ID = 9101;
const WORKDAY_RULE_ID = 9102;
async function applyUsaJobsHeader(email) {
  const dnr = typeof chrome !== "undefined" ? chrome.declarativeNetRequest : null;
  if (!dnr?.updateSessionRules) return;
  try {
    const addRules = [
      {
        id: WORKDAY_RULE_ID,
        priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "Origin", operation: "remove" }] },
        condition: { requestDomains: ["myworkdayjobs.com"], urlFilter: "*/wday/cxs/*", resourceTypes: ["xmlhttprequest", "other"] }
      }
    ];
    if (email) {
      addRules.push({
        id: USAJOBS_RULE_ID,
        priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "User-Agent", operation: "set", value: email }] },
        condition: { requestDomains: ["data.usajobs.gov"], resourceTypes: ["xmlhttprequest", "other"] }
      });
    }
    await dnr.updateSessionRules({
      removeRuleIds: [USAJOBS_RULE_ID, WORKDAY_RULE_ID],
      addRules
    });
  } catch (err) {
    console.warn("[Jobify] Feed session header rules not set:", err?.message || err);
  }
}

function startRefresh(options) {
  const incomingKey = options.sources ? options.sources.map((s) => s.id).join(",") : "";
  // Only chain a new refresh if a custom source list differs from the active one.
  if (refreshPromise && incomingKey && activeRefreshSourceKey && incomingKey !== activeRefreshSourceKey) {
    return refreshPromise.catch(() => null).then(() => startRefresh(options));
  }
  activeRefreshSourceKey = incomingKey;
  refreshPromise ||= (async () => {
    const keepAlive =
      typeof chrome !== "undefined" && typeof chrome.runtime?.getPlatformInfo === "function"
        ? setInterval(() => {
            try {
              chrome.runtime.getPlatformInfo(() => {});
            } catch (err) {
              noteIgnoredError("jobs:refreshKeepAlive", err);
            }
          }, 15000)
        : null;
    try {
      const previous = await readStoredFeed();
      const credentials = options.credentials || (await readFeedCredentials());
      const sources = options.sources || (await defaultSources());
      activeRefreshSourceKey = sources.map((s) => s.id).join(",");
      // On a first fill or when expanding source coverage, store partial feeds so pages show
      // jobs as boards answer instead of waiting for all of them.
      const prevCount = previous?.jobs?.length || 0;
      const firstFill = !prevCount || previous.partial === true || (previous.health?.length || 0) < sources.length;
      // A full feed runs to tens of MB, and every write is copied to each open tab's storage
      // listener, so partial feeds are stored at most once per PARTIAL_STORE_EVERY_MS, never two
      // at once, and the final write waits for the last partial one.
      let lastPartialStoredAt = 0;
      let partialWrite = null;
      const onPartial = firstFill
        ? (partial) => {
            options.onPartial?.(partial);
            if (prevCount && previous?.partial !== true && (partial?.jobs?.length || 0) <= prevCount) return;
            const nowMs = Date.now();
            if (partialWrite || (lastPartialStoredAt && nowMs - lastPartialStoredAt < PARTIAL_STORE_EVERY_MS)) return;
            lastPartialStoredAt = nowMs;
            partialWrite = storeFeed(partial)
              .catch((err) => console.warn("[Jobify] Partial feed not stored:", err?.message || err))
              .finally(() => {
                partialWrite = null;
              });
          }
        : options.onPartial || null;
      const feed = await refreshJobFeed({ ...options, sources, previous, credentials, onPartial });
      if (partialWrite) await partialWrite;
      await storeFeed(feed);
      return feed;
    } finally {
      if (keepAlive) clearInterval(keepAlive);
    }
  })().finally(() => {
    refreshPromise = null;
    activeRefreshSourceKey = "";
  });
  return refreshPromise;
}

export async function getJobFeed({ forceRefresh = false, now = Date.now, ...options } = {}) {
  const cached = await readStoredFeed();
  // A partial feed or a real cached feed missing newly registered sources is never treated as fresh.
  const isFixture = !options.sources && cached?.health?.length === 1 && cached.health[0]?.sourceId === "greenhouse:fixture";
  const expectedCount = options.sources ? options.sources.length : JOB_SOURCES.length;
  const hasAllSources = isFixture || (cached?.health?.length || 0) >= expectedCount;
  const age = cached?.fetchedAt && !cached.partial && hasAllSources ? now() - new Date(cached.fetchedAt).getTime() : Infinity;
  if (forceRefresh || !cached) return { feed: await startRefresh(options), stale: false, refreshing: false };
  if (age <= FEED_FRESH_MS) return { feed: cached, stale: false, refreshing: Boolean(refreshPromise) };
  startRefresh(options).catch((err) => console.warn("[Jobify] Background job refresh failed:", err));
  return { feed: cached, stale: true, refreshing: true };
}

export async function getRankedJobs(profile = {}, filters = {}, evidenceBank = null) {
  const { feed, stale, refreshing } = await getJobFeed({ forceRefresh: Boolean(filters.forceRefresh) });
  const jobs = await queryJobsAsync(feed, filters, profile, evidenceBank);
  return { jobs, total: feed.jobs.length, emptyReasons: jobs.length ? [] : explainEmptyQuery(feed, filters), health: feed.health, fetchedAt: feed.fetchedAt, stale, refreshing };
}

export function resetJobFeedForTests() {
  memoryFeed = null;
  refreshPromise = null;
  activeRefreshSourceKey = "";
}
