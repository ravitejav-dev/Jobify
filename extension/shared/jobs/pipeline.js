// Fetch, validate, merge and query live jobs. Network access is injected so the same code
// runs in the extension, the local web app, the live checker and offline tests.
import { JOB_SOURCES, sourceListUrl } from "./registry.js";
import { buildJob, withCompatibilityFields } from "./normalize.js";
import {
  FeedError,
  parseAshbyList,
  parseGreenhouseDetail,
  parseGreenhouseList,
  parseLeverList,
  parseSmartRecruitersDetail,
  parseSmartRecruitersList,
  parseWorkdayDetail,
  parseWorkdayList
} from "./parsers.js";
import { evaluateJobMatch } from "../ats_analyzer.js";
import { classifyRoleFit } from "../verified_tailor.js";

export const FEED_FRESH_MS = 15 * 60 * 1000;
const ENGINEERING_NOUN_RE = /\b(engineer|engineering|developer|scientist|swe|sde|mts|member of technical staff)\b/i;
const TITLE_RE = /\b(software|full[- ]?stack|back[- ]?end|front[- ]?end|platform|machine learning|ml|ai|llm|data engineer|data scientist|applied scientist|research engineer|forward deployed|site reliability|sre|devops|cloud engineer|infrastructure engineer|systems engineer|security engineer|member of technical staff|mts|swe|sde)\b/i;
const TITLE_EXCLUDE_RE = /(account executive|sales|business development|recruit|talent acquisition|marketing|counsel|attorney|finance|accountant|mechanical|electrical|civil|geotechnical|structural|construction|facilities|data center (?:operations|development)|hardware|manufacturing|developer relations|developer advocate|technician|solutions? consultant|\bit infrastructure\b|\bintern(?:ship)?\b|policy|student|part[- ]time|rf and technical surveillance|countermeasures|offensive security|physical security|firmware|silicon|\basic\b|\brtl\b|field response)/i;
const MAX_PER_SOURCE = 60;
const DETAILS_PER_SOURCE = 24;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchJson(url, { fetchImpl = fetch, init = {}, timeoutMs = 10000, retries = 2, wait = sleep } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await wait(Math.min(4000, 500 * 2 ** (attempt - 1)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { credentials: "omit", cache: "no-store", ...init, signal: controller.signal });
      if (!response.ok) {
        const type = response.status === 429 ? "rate_limited" : response.status === 404 ? "not_found" : "http";
        lastError = new FeedError(type, `HTTP ${response.status}`, response.status);
        if (response.status === 429 || response.status >= 500) continue;
        throw lastError;
      }
      try {
        return await response.json();
      } catch {
        throw new FeedError("invalid_response", "Response was not valid JSON");
      }
    } catch (err) {
      if (err instanceof FeedError && !["rate_limited", "http"].includes(err.type)) throw err;
      if (err instanceof FeedError && err.httpStatus && err.httpStatus < 500 && err.httpStatus !== 429) throw err;
      lastError = err instanceof FeedError ? err : new FeedError(err?.name === "AbortError" ? "timeout" : "network", err?.name === "AbortError" ? `Timed out after ${timeoutMs}ms` : String(err?.message || err));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    })
  );
  return results;
}

function isRelevant(raw) {
  return TITLE_RE.test(raw.title) && ENGINEERING_NOUN_RE.test(raw.title) && !TITLE_EXCLUDE_RE.test(raw.title) && raw.locationScope !== "non_us";
}

function postedSortValue(raw) {
  return new Date(raw.posted?.published || raw.posted?.updated || 0).getTime() || 0;
}

async function listRaw(source, http) {
  const url = sourceListUrl(source);
  if (source.type === "greenhouse") return parseGreenhouseList(await http(url));
  if (source.type === "ashby") return parseAshbyList(await http(url));
  if (source.type === "lever") return parseLeverList(await http(url));
  if (source.type === "smartrecruiters") return parseSmartRecruitersList(await http(url), source);
  const seen = new Map();
  for (const offset of [0, 20]) {
    const payload = await http(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: "Software Engineer" })
    });
    const page = parseWorkdayList(payload, source);
    for (const item of page) {
      if (!seen.has(item.sourceJobId)) seen.set(item.sourceJobId, item);
    }
    if (page.length < 20) break;
  }
  try {
    const aiPayload = await http(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: "AI Engineer" })
    });
    for (const item of parseWorkdayList(aiPayload, source)) {
      if (!seen.has(item.sourceJobId)) seen.set(item.sourceJobId, item);
    }
  } catch (err) {
    if (seen.size === 0) throw err;
    console.warn(`[Jobify] Secondary Workday query skipped for ${source.company}:`, err?.message || err);
  }
  return [...seen.values()];
}

async function addDetails(raw, source, http) {
  if (raw.descriptionText) return raw;
  try {
    let detail = null;
    if (source.type === "greenhouse") detail = parseGreenhouseDetail(await http(`https://boards-api.greenhouse.io/v1/boards/${source.slug}/jobs/${raw.sourceJobId}`));
    if (source.type === "smartrecruiters") detail = parseSmartRecruitersDetail(await http(raw.detailUrl));
    if (source.type === "workday") detail = parseWorkdayDetail(await http(raw.detailUrl, { headers: { Accept: "application/json" } }));
    if (!detail) return raw;
    const merged = { ...raw, ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== "" && value !== undefined)) };
    merged.posted = { ...raw.posted, ...detail.posted };
    return merged;
  } catch (err) {
    return { ...raw, detailError: err?.type || "network" };
  }
}

export async function fetchSource(source, { fetchImpl = fetch, now = () => new Date(), timeoutMs = 10000, wait = sleep } = {}) {
  const started = Date.now();
  const effectiveTimeout = source.type === "workday" ? Math.max(timeoutMs, 15000) : timeoutMs;
  const http = (url, init = {}) => fetchJson(url, { fetchImpl, init, timeoutMs: effectiveTimeout, wait });
  const fetchedAt = new Date(now()).toISOString();
  try {
    const all = await listRaw(source, http);
    const relevant = all.filter(isRelevant).sort((a, b) => postedSortValue(b) - postedSortValue(a)).slice(0, MAX_PER_SOURCE);
    const enriched = await mapLimit(relevant, source.type === "workday" ? 2 : 5, (raw, index) => (index < DETAILS_PER_SOURCE ? addDetails(raw, source, http) : raw));
    const jobs = enriched.filter((raw) => !raw.closed && raw.locationScope !== "non_us" && raw.url).map((raw) => buildJob(raw, source, fetchedAt));
    return {
      jobs,
      health: {
        sourceId: source.id,
        source: source.type,
        company: source.company,
        status: all.length ? "ok" : "empty",
        postingsSeen: all.length,
        jobCount: jobs.length,
        detailFailures: enriched.filter((raw) => raw.detailError).length,
        latencyMs: Date.now() - started,
        lastSuccessAt: fetchedAt,
        lastError: all.length ? null : { type: "empty_board", message: "The board returned no postings", httpStatus: null }
      }
    };
  } catch (err) {
    return {
      jobs: [],
      health: {
        sourceId: source.id,
        source: source.type,
        company: source.company,
        status: "failed",
        postingsSeen: 0,
        jobCount: 0,
        detailFailures: 0,
        latencyMs: Date.now() - started,
        lastSuccessAt: null,
        lastError: { type: err?.type || "unknown", message: String(err?.message || err).slice(0, 200), httpStatus: err?.httpStatus || null }
      }
    };
  }
}

function dedupeKey(job) {
  const clean = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `${clean(job.company)}|${clean(job.title)}|${clean(job.location)}`;
}

export function mergeJobs(results, previous = null, now = new Date()) {
  const previousHealth = new Map((previous?.health || []).map((h) => [h.sourceId, h]));
  const previousJobs = previous?.jobs || [];
  const jobs = [];
  const health = results.map(({ jobs: sourceJobs, health: item }) => {
    if (item.status !== "failed") {
      jobs.push(...sourceJobs);
      return item;
    }
    const retained = previousJobs.filter((job) => job.sourceId === item.sourceId);
    const stamp = new Date(now).toISOString();
    jobs.push(...retained.map((job) => ({ ...job, staleSince: job.staleSince || stamp })));
    return { ...item, lastSuccessAt: previousHealth.get(item.sourceId)?.lastSuccessAt || null, jobCount: retained.length, showingStaleJobs: retained.length > 0 };
  });
  const seen = new Set();
  const unique = jobs.filter((job) => {
    const keys = [`url:${job.url}`, `key:${dedupeKey(job)}`];
    if (keys.some((key) => seen.has(key))) return false;
    keys.forEach((key) => seen.add(key));
    return true;
  });
  return { version: 2, fetchedAt: new Date(now).toISOString(), jobs: unique.map(withCompatibilityFields), health };
}

export async function hydrateJob(job, { fetchImpl = fetch, now = () => new Date(), wait = sleep } = {}) {
  if (job.descriptionStatus === "full") return job;
  const source = JOB_SOURCES.find((item) => item.id === job.sourceId);
  if (!source) return job;
  const http = (url, init = {}) => fetchJson(url, { fetchImpl, init, wait });
  const path = source.type === "workday" ? new URL(job.url).pathname.replace(`/${source.site}`, "") : "";
  const raw = {
    sourceJobId: job.sourceJobId,
    title: job.title,
    url: job.url,
    location: job.location,
    locationScope: job.locationScope,
    workMode: job.workMode === "Unknown" ? "" : job.workMode,
    employmentType: job.employmentType,
    compensation: job.compensation?.text || "",
    posted: { published: job.postedAt.kind === "published" ? job.postedAt.value : null, updated: job.postedAt.kind === "updated" ? job.postedAt.value : null },
    detailUrl: source.type === "smartrecruiters" ? `https://api.smartrecruiters.com/v1/companies/${source.slug}/postings/${job.sourceJobId}` : `${source.host}/wday/cxs/${source.tenant}/${source.site}${path}`,
    descriptionText: ""
  };
  const detailed = await addDetails(raw, source, http);
  if (detailed.detailError) throw new FeedError(detailed.detailError, "The full job description could not be loaded");
  return withCompatibilityFields(buildJob(detailed, source, new Date(now()).toISOString()));
}

export async function refreshJobFeed({ fetchImpl = fetch, sources = JOB_SOURCES, previous = null, now = () => new Date(), concurrency = 5, timeoutMs = 10000, wait = sleep, onProgress = null } = {}) {
  let completed = 0;
  const results = await mapLimit(sources, concurrency, async (source) => {
    const result = await fetchSource(source, { fetchImpl, now, timeoutMs, wait });
    completed += 1;
    onProgress?.({ completed, total: sources.length, sourceId: source.id });
    return result;
  });
  return mergeJobs(results, previous, now());
}

export function feedSummary(feed) {
  const health = feed?.health || [];
  return {
    fetchedAt: feed?.fetchedAt || null,
    total: feed?.jobs?.length || 0,
    sources: health.length,
    healthy: health.filter((h) => h.status === "ok").length,
    failed: health.filter((h) => h.status !== "ok").map((h) => ({ sourceId: h.sourceId, company: h.company, error: h.lastError }))
  };
}

const isAll = (value) => value === undefined || value === null || ["", "all", "any", "0"].includes(String(value).trim().toLowerCase());

const METRO_PATTERNS = {
  remote: /\bremote\b|anywhere/i,
  "bay area": /san francisco|bay area|south san francisco|oakland|berkeley|palo alto|menlo park|mountain view|sunnyvale|santa clara|san jose|redwood city|san mateo|foster city|cupertino/i,
  seattle: /seattle|bellevue|redmond|kirkland|\bwa\b|washington(?!,? d\.?c)/i,
  "new york": /new york|nyc|\bny\b|brooklyn|manhattan|jersey city/i,
  austin: /austin|dallas|houston|\btx\b|texas/i,
  boston: /boston|cambridge|somerville|\bma\b|massachusetts/i,
  "los angeles": /los angeles|irvine|santa monica|pasadena|culver city|san diego/i,
  chicago: /chicago|\bil\b|illinois/i
};
const OTHER_EMPLOYMENT_RE = /part[- ]?time|contract|temporary|temp\b|intern|freelance|seasonal/i;
const FILTER_KEYS = ["platform", "maxHoursAgo", "sponsorship", "roleType", "experienceRange", "workMode", "location", "degreeLevel", "query"];
const FILTER_LABELS = { platform: "Platform", maxHoursAgo: "Date posted", sponsorship: "Visa / sponsorship", roleType: "Role type", experienceRange: "Experience", workMode: "Work mode", location: "Location", degreeLevel: "Degree", query: "Search" };

// Visa filters never require an explicit "we sponsor" sentence, because few postings state one.
// "Not blocked" removes only postings that rule out sponsorship or require citizenship or clearance.
function sponsorshipMode(value) {
  const wanted = String(value).toLowerCase();
  if (wanted === "sponsors" || wanted === "states sponsorship") return "sponsors";
  if (wanted === "unknown") return "unknown";
  return "not_blocked";
}

function maxYearsFor(value) {
  const text = String(value);
  if (/\+/.test(text)) return Infinity;
  const numbers = text.match(/\d+/g);
  return numbers ? Number(numbers[numbers.length - 1]) : Infinity;
}

function degreeAllowed(job, value) {
  const text = job.description || "";
  const needsPhd = /\b(ph\.?d|doctorate)\b[^.\n]{0,40}\b(required|must)\b|\b(required|must have)\b[^.\n]{0,40}\b(ph\.?d|doctorate)\b/i.test(text);
  const needsMasters = /\b(master'?s|m\.s\.)\b[^.\n]{0,40}\b(required|must)\b|\b(required|must have)\b[^.\n]{0,40}\b(master'?s|m\.s\.)\b/i.test(text);
  const wanted = String(value).toLowerCase();
  if (wanted.includes("phd")) return true;
  if (wanted.includes("master")) return !needsPhd;
  return !needsPhd && !needsMasters;
}

const FILTER_TESTS = {
  platform: (job, value) => `${job.ats} ${job.source}`.toLowerCase().includes(String(value).toLowerCase()),
  maxHoursAgo: (job, value) => !(Number(value) > 0) || (job.postedAt.ageHours !== null && job.postedAt.ageHours <= Number(value)),
  sponsorship: (job, value) => {
    const mode = sponsorshipMode(value);
    if (mode === "sponsors") return job.sponsorship.status === "sponsors";
    if (mode === "unknown") return job.sponsorship.status === "unknown";
    return ["sponsors", "unknown"].includes(job.sponsorship.status);
  },
  roleType: (job, value) => {
    const type = String(job.employmentType || "");
    if (!type) return true;
    if (/full/i.test(value)) return !OTHER_EMPLOYMENT_RE.test(type);
    return type.toLowerCase().includes(String(value).toLowerCase().split(/[ /]/)[0]);
  },
  experienceRange: (job, value) => {
    const limit = maxYearsFor(value);
    // Titles like Staff or Principal signal well above junior and mid-level experience even when years are unlisted.
    if (limit <= 4 && /\b(staff|principal|distinguished|director|head of)\b/i.test(job.title)) return false;
    return job.minimumYears === null || job.minimumYears <= limit;
  },
  workMode: (job, value) => {
    const wanted = String(value).toLowerCase().replace(/[^a-z]/g, "");
    const mode = String(job.workMode || "").toLowerCase().replace(/[^a-z]/g, "");
    return mode === "unknown" || mode === wanted || (wanted === "remote" && /remote/i.test(job.location));
  },
  location: (job, value) => {
    const pattern = METRO_PATTERNS[String(value).toLowerCase()];
    const where = `${job.location} ${job.workMode}`;
    return pattern ? pattern.test(where) : where.toLowerCase().includes(String(value).toLowerCase());
  },
  degreeLevel: (job, value) => degreeAllowed(job, value),
  query: (job, value) => `${job.company} ${job.title} ${job.location} ${job.ats}`.toLowerCase().includes(String(value).trim().toLowerCase())
};

function activeFilters(filters) {
  return FILTER_KEYS.filter((key) => (key === "query" ? String(filters.query || "").trim() : key === "maxHoursAgo" ? Number(filters.maxHoursAgo) > 0 : !isAll(filters[key])));
}

function matchesFilters(job, filters, skip = null) {
  return activeFilters(filters).every((key) => key === skip || FILTER_TESTS[key](job, filters[key]));
}

// When nothing matches, report how many jobs each single filter is hiding.
export function explainEmptyQuery(feed, filters = {}) {
  const jobs = feed?.jobs || [];
  return activeFilters(filters)
    .map((key) => ({ key, label: FILTER_LABELS[key], wouldShow: jobs.filter((job) => matchesFilters(job, filters, key)).length }))
    .sort((a, b) => b.wouldShow - a.wouldShow);
}

const scoreCache = new Map();
let scoreCacheOwner = "";
const MAX_SCORED_PER_QUERY = 2000;

function scoreOwner(profile, evidenceBank) {
  return JSON.stringify([profile?.skills, profile?.preferences, evidenceBank?.version, evidenceBank?.evidence?.length, evidenceBank?.skills]);
}

function cachedScore(job, profile, evidenceBank) {
  const key = `${job.id}:${job.description.length}:${job.sponsorship.status}`;
  if (!scoreCache.has(key)) scoreCache.set(key, scoreJob(job, profile, evidenceBank));
  return scoreCache.get(key);
}

function sponsorshipBlockers(job, evidenceBank = null) {
  const blockers = [];
  if (job.sponsorship.status === "does_not_sponsor") blockers.push("Posting says it does not sponsor.");
  if (job.sponsorship.status === "citizenship_or_clearance") blockers.push("Posting requires citizenship or clearance.");
  const fit = classifyRoleFit(job.title, evidenceBank || { experienceSummary: { totalYearsText: "about 3 years" } });
  if (fit) blockers.push(fit.message);
  return blockers;
}

export function scoreJob(job, profile = {}, evidenceBank = null) {
  const baseBlockers = sponsorshipBlockers(job, evidenceBank);
  if (job.descriptionStatus !== "full") {
    return { score: null, matched: [], gaps: [], blockers: baseBlockers, note: "Full job description is not loaded yet." };
  }
  const result = evaluateJobMatch({ title: job.title, company: job.company, location: job.location, description: job.description }, profile, evidenceBank);
  const blockers = [...baseBlockers, ...(result.dealbreakers || [])];
  const requirementCount = (result.keywords?.matched?.length || 0) + (result.keywords?.missing?.length || 0);
  const hasMeaningfulSignals = (result.keywords?.matched?.length || 0) > 0 || (result.gaps?.length || 0) > 0;
  const scorable = requirementCount >= 3 && hasMeaningfulSignals;
  return {
    score: scorable ? result.matchScore : null,
    ...(scorable ? {} : { note: "Too few checkable engineering requirements matched to score." }),
    matched: (result.keywords?.matched || []).slice(0, 10).map((item) => item.keyword),
    gaps: (result.gaps || []).slice(0, 8).map((gap) => gap.requirement || gap.canonical || String(gap)),
    blockers: [...new Set(blockers)].slice(0, 5)
  };
}

function parsePayNumber(job) {
  const text = String(job?.compensation?.text || "");
  if (!text) return -1;
  const nums = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(k)?/gi)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
  const annual = nums.filter((n) => n >= 40000);
  return annual.length ? Math.max(...annual) : -1;
}

export function queryJobs(feed, filters = {}, profile = {}, evidenceBank = null) {
  const limit = Number(filters.limit) || 140;
  const owner = scoreOwner(profile, evidenceBank);
  if (owner !== scoreCacheOwner) {
    scoreCache.clear();
    scoreCacheOwner = owner;
  }
  const newestFirst = (a, b) => (a.postedAt.ageHours ?? 1e9) - (b.postedAt.ageHours ?? 1e9);
  const filtered = (feed?.jobs || []).filter((job) => matchesFilters(job, filters)).sort(newestFirst);
  const scored = filtered.map((job, index) => {
    const match = filters.skipScoring
      ? { score: null, matched: [], gaps: [], blockers: sponsorshipBlockers(job, evidenceBank), note: "Connect the extension to score this job against your verified profile." }
      : index < MAX_SCORED_PER_QUERY
      ? cachedScore(job, profile, evidenceBank)
      : { score: null, matched: [], gaps: [], blockers: [], note: "Open this job to score it." };
    return { ...job, match, matchScore: match.score };
  });
  const sortBy = filters.sortBy || "match";
  if (sortBy === "newest") {
    scored.sort((a, b) => newestFirst(a, b) || Number(a.match.blockers.length > 0) - Number(b.match.blockers.length > 0) || (b.matchScore ?? -1) - (a.matchScore ?? -1));
  } else if (sortBy === "pay") {
    scored.sort((a, b) => parsePayNumber(b) - parsePayNumber(a) || newestFirst(a, b) || (b.matchScore ?? -1) - (a.matchScore ?? -1));
  } else {
    scored.sort((a, b) => Number(a.match.blockers.length > 0) - Number(b.match.blockers.length > 0) || (b.matchScore ?? -1) - (a.matchScore ?? -1) || newestFirst(a, b));
  }
  return scored.slice(0, limit);
}
