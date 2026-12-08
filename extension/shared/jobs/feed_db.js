// The job feed (often 30+ MB) lives in the extension's own IndexedDB, not chrome.storage.local.
// Every chrome.storage.local write is copied, old and new value, to each open page that listens
// for storage changes: every job-site tab, every Hub tab and the worker. With a few dozen tabs open
// a feed write held up everything else for seconds and the Hub lost its connection. Storage now
// only carries a small note that the feed changed; pages that need the feed read it from here
// (extension pages and the worker) or ask the worker for it (the web Hub's bridge).

export const LEGACY_FEED_KEY = "jobify_job_feed_v2";
export const FEED_META_KEY = "jobify_job_feed_meta";

const DB_NAME = "jobify_job_feed";
const STORE = "feed";
const RECORD = "latest";

let testBackend = null;
const hasIdb = () => Boolean(testBackend) || typeof indexedDB !== "undefined";
export const feedStoreAvailable = hasIdb;
// Node tests have no IndexedDB: they pass { read, write } to watch what is stored.
export function setFeedBackendForTests(backend) { testBackend = backend || null; }
const hasStorage = () => typeof chrome !== "undefined" && Boolean(chrome.storage?.local);

function withStore(mode, action) {
  if (testBackend) {
    const fake = { get: () => ({ result: testBackend.read() }), put: (value) => ({ result: testBackend.write(value) }), delete: () => ({ result: testBackend.write(null) }) };
    const req = action(fake);
    return Promise.resolve(req.result);
  }
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const request = action(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export function feedMeta(feed) {
  if (!feed) return null;
  return {
    fetchedAt: feed.fetchedAt || null,
    partial: Boolean(feed.partial),
    jobs: Array.isArray(feed.jobs) ? feed.jobs.length : 0,
    rev: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  };
}

// Moves a feed stored by an older version out of chrome.storage.local (once).
async function migrateLegacyFeed() {
  if (!hasStorage() || testBackend) return null;
  const legacy = (await chrome.storage.local.get(LEGACY_FEED_KEY))?.[LEGACY_FEED_KEY] || null;
  if (!legacy) return null;
  await withStore("readwrite", (store) => store.put(legacy, RECORD));
  await chrome.storage.local.remove(LEGACY_FEED_KEY);
  await chrome.storage.local.set({ [FEED_META_KEY]: feedMeta(legacy) });
  return legacy;
}

export async function readFeed() {
  if (!hasIdb()) return null;
  // A feed written the old way (an older version, or a test seeding storage) wins and moves over.
  const legacy = await migrateLegacyFeed();
  if (legacy) return legacy;
  return (await withStore("readonly", (store) => store.get(RECORD))) || null;
}

// Returns the change note written to storage, so the writer can tell its own change apart.
export async function writeFeed(feed) {
  if (!hasIdb()) return null;
  await withStore("readwrite", (store) => store.put(feed, RECORD));
  const meta = feedMeta(feed);
  if (hasStorage()) await chrome.storage.local.set({ [FEED_META_KEY]: meta });
  return meta;
}

export async function clearFeed() {
  if (hasIdb()) await withStore("readwrite", (store) => store.delete(RECORD));
  if (hasStorage()) await chrome.storage.local.remove([FEED_META_KEY, LEGACY_FEED_KEY]);
}
