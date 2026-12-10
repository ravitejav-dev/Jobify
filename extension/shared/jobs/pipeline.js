// Fetch, validate, merge and query live jobs. Network access is injected so the same code
// runs in the extension, the local web app, the live checker and offline tests.
import {
  ATLASSIAN_LIST_URL,
  HN_HIRING_SEARCH_URL,
  JOB_SOURCES,
  amazonSearchUrl,
  eightfoldSearchUrl,
  himalayasSearchUrl,
  hnItemUrl,
  isAggregatorJob,
  oracleHcmSearchUrl,
  sourceListUrl,
  usaJobsSearchUrl
} from "./registry.js";
import { linkAggregatorJobs } from "./employer_link.js";
import { buildJob, withCompatibilityFields } from "./normalize.js";
import {
  FeedError,
  parseAmazonList,
  parseAtlassianList,
  parseHnHiringThread,
  parseAshbyList,
  parseEightfoldPcsxDetail,
  parseEightfoldPcsxList,
  parseEightfoldV2Detail,
  parseEightfoldV2List,
  parseGreenhouseDetail,
  parseGreenhouseList,
  parseHimalayasList,
  parseJobicyList,
  parseLeverList,
  parseOracleHcmDetail,
  parseOracleHcmList,
  parseRemoteOkList,
  parseRemotiveList,
  parseRipplingDetail,
  parseRipplingList,
  parseUsaJobsList,
  parseSmartRecruitersDetail,
  parseSmartRecruitersList,
  parseWorkableDetail,
  parseWorkableList,
  parseWorkdayDetail,
  parseWorkdayList
} from "./parsers.js";
import { evaluateJobMatch, ROLE_MISMATCH_CAP } from "../ats_analyzer.js";
import { classifyRoleFit } from "../verified_tailor.js";

export const FEED_FRESH_MS = 5 * 60 * 1000;
const ENGINEERING_NOUN_RE = /\b(engineer|engineering|developer|scientist|swe|sde|mts|member of technical staff|architect|programmer|technologist)\b/i;
const TITLE_RE = /\b(software|swe|sde|developer|front[- ]?end|back[- ]?end|full[- ]?stack|platform|systems|infra|infrastructure|cloud|devops|sre|site reliability|data engineer|data scientist|machine learning|ml engineer|ai engineer|llm|research scientist|research engineer|applied scientist|decision scientist|forward deployed|security engineer|product security|application security|firmware|embedded|mobile engineer|ios engineer|android engineer|web engineer|ui engineer|product engineer|application engineer|applications engineer|production engineer|automation engineer|analytics engineer|compiler engineer|distributed systems|database engineer|storage engineer|graphics engineer|robotics engineer|autonomy engineer|computer vision|nlp engineer|deep learning|genai|member of technical staff|mts|architect|programmer|technologist)\b/i;
const TITLE_EXCLUDE_RE = /(account executive|sales|pre[- ]?sales|business development|recruit|talent acquisition|marketing|counsel|attorney|finance|accountant|mechanical|electrical|civil|geotechnical|structural|construction|facilities|data center (?:operations|development)|hardware|manufacturing|developer relations|developer advocate|technician|solutions? consultant|solutions? engineer|solutions? architect|enterprise architect|customer success|enablement|support engineer|technical support|desktop support|helpdesk|partnerships|implementation engineer|onboarding engineer|partner engineer|field engineer|deployment strategist|risk (?:&|and) compliance|compliance engineer|\bgrc\b|\baudit\b|formal verification|\beda\b|static timing|physical design|\banalog\b|mixed[- ]?signal|\bpcb\b|verification engineer|\bdft\b|packaging engineer|process engineer|industrial engineer|chemical|metallurg|biomedical|aerospace|optical|photonics|thermal|battery|\bcontrols? engineer\b|\bplc\b|quality assurance|\bqa\b|\bsdet\b|test engineer|network engineer|\bnoc\b|broadcast|audio[- ]?visual|technical writer|documentation|product manager|program manager|project manager|scrum master|agile coach|co-?op|\bit infrastructure\b|\bintern(?:ship)?\b|policy|student|part[- ]?time|rf and technical surveillance|countermeasures|offensive security|physical security|firmware|silicon|\basic\b|\brtl\b|field response)/i;
const NON_US_TITLE_RE = /\b(germany|uk|united kingdom|london|emea|apac|latam|india|bengaluru|bangalore|hyderabad|dublin|ireland|france|paris|berlin|munich|canada|toronto|vancouver|montreal|japan|tokyo|singapore|sydney|australia|israel|tel aviv|poland|warsaw|brazil|mexico|spain|madrid|italy|netherlands|amsterdam|switzerland|zurich|korea|seoul|taiwan|taipei|china|shanghai|beijing)\b/i;
const US_IN_TITLE_RE = /\b(us|u\.?s\.?a?\.?|united states)\b/i;
const MAX_PER_SOURCE = 250;
const DETAILS_PER_SOURCE = 24;
// The first read of a board fetches fewer descriptions so a fresh install fills quickly; later
// refreshes reuse those and spend the full budget on the rest.
const FIRST_FILL_DETAILS = 8;
// Later refreshes add at most this many new descriptions per board, still only for the
// DETAILS_PER_SOURCE most recent postings, so coverage grows 8 -> 20 -> 24 without a slow refresh.
const REFRESH_NEW_DETAILS = 12;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Boards rate-limit per host, so requests to each shared host are capped and queued instead of
// fired all at once while staying well within Chrome MV3's refresh window across 700+ boards.
const HOST_LIMITS = { "boards-api.greenhouse.io": 5, "api.ashbyhq.com": 4, "api.lever.co": 4, "api.smartrecruiters.com": 3, "apply.workable.com": 1, "myworkdayjobs.com": 2, eightfold: 1, "oraclecloud.com": 2, "api.rippling.com": 2, "remotive.com": 1, "remoteok.com": 1, "himalayas.app": 1, "jobicy.com": 1, "hn.algolia.com": 1 };
const EIGHTFOLD_HOST_RE = /\.eightfold\.ai$|^(jobs\.nvidia\.com|apply\.careers\.microsoft\.com|careers\.qualcomm\.com|careers\.micron\.com|careers\.appliedmaterials\.com|explore\.jobs\.netflix\.net|jobs\.ericsson\.com|apply\.starbucks\.com)$/i;
const hostGates = new Map();

async function withHostSlot(url, task) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return task();
  }
  const gateHost = host.endsWith(".myworkdayjobs.com")
    ? "myworkdayjobs.com"
    : host.endsWith(".oraclecloud.com")
      ? "oraclecloud.com"
      : EIGHTFOLD_HOST_RE.test(host)
        ? "eightfold"
        : host;
  const limit = HOST_LIMITS[gateHost] || 3;
  const gate = hostGates.get(gateHost) || { active: 0, queue: [] };
  hostGates.set(gateHost, gate);
  // A released slot is handed straight to the next waiter, so active never drops below the
  // limit in between and a new caller can't slip in ahead of the queue.
  if (gate.active >= limit) await new Promise((resolve) => gate.queue.push(resolve));
  else gate.active += 1;
  try {
    return await task();
  } finally {
    const next = gate.queue.shift();
    if (next) next();
    else gate.active -= 1;
  }
}

// Retry-After is seconds or an HTTP date. Capped so one slow board can't stall the feed.
function retryAfterMs(response, attempt) {
  const backoff = Math.min(8000, 1000 * 2 ** attempt);
  const header = response?.headers?.get?.("retry-after");
  if (!header) return backoff;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : new Date(header).getTime() - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(15000, Math.max(ms, 500)) : backoff;
}

export async function fetchJson(url, { fetchImpl = fetch, init = {}, timeoutMs = 10000, retries = 3, wait = sleep } = {}) {
  let lastError = null;
  let delayMs = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await wait(delayMs || Math.min(4000, 500 * 2 ** (attempt - 1)));
    delayMs = 0;
    const controller = new AbortController();
    let timer = null;
    try {
      // The timeout starts once the request leaves the host queue, not while it waits there.
      const response = await withHostSlot(url, () => {
        timer = setTimeout(() => controller.abort(), timeoutMs);
        return fetchImpl(url, { credentials: "omit", cache: "no-store", ...init, signal: controller.signal });
      });
      // A bot-protection challenge (Cloudflare marks it cf-mitigated: challenge) is not a rate
      // limit: retrying cannot pass it and Jobify never tries to get around it, so stop here.
      if (response.headers?.get?.("cf-mitigated") === "challenge") {
        throw new FeedError("bot_check", "The board's bot protection challenged this automated read", response.status);
      }
      if (!response.ok) {
        const type = response.status === 429 ? "rate_limited" : response.status === 404 ? "not_found" : "http";
        lastError = new FeedError(type, `HTTP ${response.status}`, response.status);
        if (response.status === 429) delayMs = retryAfterMs(response, attempt);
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
  if (NON_US_TITLE_RE.test(raw.title) && !US_IN_TITLE_RE.test(raw.title)) return false;
  return TITLE_RE.test(raw.title) && ENGINEERING_NOUN_RE.test(raw.title) && !TITLE_EXCLUDE_RE.test(raw.title) && raw.locationScope !== "non_us";
}

function postedSortValue(raw) {
  return new Date(raw.posted?.published || raw.posted?.updated || 0).getTime() || 0;
}

function uniqueById(items) {
  const seen = new Map();
  for (const item of items) if (!seen.has(item.sourceJobId)) seen.set(item.sourceJobId, item);
  return [...seen.values()];
}

async function listRaw(source, http, credentials = {}) {
  const url = sourceListUrl(source);
  if (source.type === "remotive") return parseRemotiveList(await http(url));
  if (source.type === "hn") {
    const hits = (await http(HN_HIRING_SEARCH_URL))?.hits || [];
    const thread = hits.find((hit) => /^Ask HN: Who is hiring\?/i.test(hit?.title || "") && /^\d+$/.test(String(hit.objectID)));
    if (!thread) throw new FeedError("empty_board", "No current Who is hiring? thread");
    return parseHnHiringThread(await http(hnItemUrl(thread.objectID)));
  }
  if (source.type === "remoteok") return parseRemoteOkList(await http(url));
  if (source.type === "jobicy") return parseJobicyList(await http(url));
  if (source.type === "amazon") {
    const pages = [];
    const queries = source.queries || ["software engineer", "machine learning engineer", "ai engineer"];
    for (let qi = 0; qi < queries.length; qi++) {
      const batch = parseAmazonList(await http(amazonSearchUrl(queries[qi], 0)));
      pages.push(...batch);
      if (qi === 0 && batch.length >= 100) {
        try {
          pages.push(...parseAmazonList(await http(amazonSearchUrl(queries[qi], 100))));
        } catch (err) {
          console.warn("[Jobify] Secondary Amazon page skipped:", err?.message || err);
        }
      }
    }
    return uniqueById(pages);
  }
  if (source.type === "himalayas") {
    const pages = [];
    for (const query of source.queries || ["software engineer"]) {
      for (let page = 1; page <= 3; page++) {
        const batch = parseHimalayasList(await http(himalayasSearchUrl(query, page)));
        pages.push(...batch);
        if (batch.length < 20) break;
      }
    }
    return uniqueById(pages);
  }
  if (source.type === "usajobs") {
    const headers = { Accept: "application/json", "Authorization-Key": credentials.usajobsApiKey, "User-Agent": credentials.usajobsEmail };
    const pages = [];
    for (const query of source.queries || ["software engineer"]) pages.push(...parseUsaJobsList(await http(usaJobsSearchUrl(query), { headers })));
    return uniqueById(pages);
  }
  if (source.type === "greenhouse") return parseGreenhouseList(await http(url));
  if (source.type === "ashby") return parseAshbyList(await http(url));
  if (source.type === "lever") return parseLeverList(await http(url));
  if (source.type === "smartrecruiters") return parseSmartRecruitersList(await http(url), source);
  if (source.type === "workable") return parseWorkableList(await http(url), source);
  if (source.type === "atlassian") return parseAtlassianList(await http(url || ATLASSIAN_LIST_URL));
  if (source.type === "rippling") return parseRipplingList(await http(url), source);
  if (source.type === "eightfold") {
    const seen = new Map();
    const queries = source.queries || ["software engineer", "ai engineer"];
    const maxPages = Number(source.pages) || 2;
    const pageSize = source.api === "v2" ? 20 : 10;
    const parse = source.api === "v2" ? parseEightfoldV2List : parseEightfoldPcsxList;
    for (const query of queries) {
      for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
        let batch = [];
        try {
          batch = parse(await http(eightfoldSearchUrl(source, query, pageIdx * pageSize)), source);
        } catch (err) {
          if (seen.size === 0) throw err;
          console.warn(`[Jobify] Secondary Eightfold query skipped for ${source.company}:`, err?.message || err);
          break;
        }
        let added = 0;
        for (const item of batch) {
          if (!seen.has(item.sourceJobId)) {
            seen.set(item.sourceJobId, item);
            added += 1;
          }
        }
        if (batch.length < pageSize || added === 0) break;
      }
    }
    return [...seen.values()];
  }
  if (source.type === "oraclehcm") {
    const seen = new Map();
    const queries = source.queries || ["software engineer", "machine learning engineer"];
    for (const query of queries) {
      for (const offset of [0, 25]) {
        let batch = [];
        try {
          batch = parseOracleHcmList(await http(oracleHcmSearchUrl(source, query, offset)), source);
        } catch (err) {
          if (seen.size === 0) throw err;
          console.warn(`[Jobify] Secondary Oracle HCM query skipped for ${source.company}:`, err?.message || err);
          break;
        }
        for (const item of batch) {
          if (!seen.has(item.sourceJobId)) seen.set(item.sourceJobId, item);
        }
        if (batch.length < 25) break;
      }
    }
    return [...seen.values()];
  }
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
    if (source.type === "workable") detail = parseWorkableDetail(await http(`https://apply.workable.com/api/v2/accounts/${source.slug}/jobs/${raw.sourceJobId}`));
    if (source.type === "workday") detail = parseWorkdayDetail(await http(raw.detailUrl, { headers: { Accept: "application/json" } }));
    if (source.type === "eightfold") {
      const payload = await http(raw.detailUrl);
      detail = source.api === "v2" ? parseEightfoldV2Detail(payload) : parseEightfoldPcsxDetail(payload);
    }
    if (source.type === "oraclehcm") detail = parseOracleHcmDetail(await http(raw.detailUrl));
    if (source.type === "rippling") detail = parseRipplingDetail(await http(raw.detailUrl));
    if (!detail) return raw;
    const merged = { ...raw, ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== "" && value !== undefined)) };
    merged.posted = { ...raw.posted, ...detail.posted };
    return merged;
  } catch (err) {
    return { ...raw, detailError: err?.type || "network" };
  }
}

// Greenhouse's detail call returns only the description, and the board rate-limits by request
// rate, so a description cached from an earlier refresh is reused while the posting's
// updated_at is unchanged. Reused postings keep the sponsorship and years read from the full text.
function reusableDetail(raw, source, previousById) {
  if (raw.descriptionText) return null;
  const prev = previousById.get(String(raw.sourceJobId));
  if (!prev || prev.descriptionStatus !== "full" || prev.staleSince) return null;
  if (source.type === "greenhouse") {
    return raw.posted?.updated && prev.sourceUpdatedAt === raw.posted.updated ? prev : null;
  }
  if (source.type === "smartrecruiters") {
    const stamp = (v) => {
      if (!v) return null;
      const ms = new Date(v).getTime();
      return Number.isFinite(ms) ? ms : String(v);
    };
    const rawStamp = stamp(raw.posted?.updated || raw.posted?.published);
    const prevStamp = stamp(prev.sourceUpdatedAt || prev.postedAt?.value);
    return rawStamp !== null && prevStamp === rawStamp ? prev : null;
  }
  if (["workday", "eightfold", "oraclehcm", "rippling"].includes(source.type)) {
    return prev.title === raw.title ? prev : null;
  }
  return null;
}

export async function fetchSource(source, { fetchImpl = fetch, now = () => new Date(), timeoutMs = 10000, wait = sleep, credentials = {}, previousJobs = [] } = {}) {
  const started = Date.now();
  if (source.requiresKey === "usajobs" && !(credentials.usajobsApiKey && credentials.usajobsEmail)) {
    return {
      jobs: [],
      health: {
        sourceId: source.id,
        source: source.type,
        company: source.company,
        status: "disabled",
        postingsSeen: 0,
        jobCount: 0,
        detailFailures: 0,
        latencyMs: 0,
        lastSuccessAt: null,
        lastError: { type: "needs_key", message: "Add your free USAJobs API key and its email in Hub Settings, Job sources, to turn this source on", httpStatus: null }
      }
    };
  }
  const effectiveTimeout = ["workday", "oraclehcm", "eightfold"].includes(source.type) ? Math.max(timeoutMs, 15000) : timeoutMs;
  const http = (url, init = {}) => fetchJson(url, { fetchImpl, init, timeoutMs: effectiveTimeout, wait });
  const fetchedAt = new Date(now()).toISOString();
  try {
    const all = await listRaw(source, http, credentials);
    const relevant = all.filter(isRelevant).sort((a, b) => postedSortValue(b) - postedSortValue(a)).slice(0, Number(source.maxJobs) || MAX_PER_SOURCE);
    const previousById = new Map(previousJobs.map((job) => [String(job.sourceJobId), job]));
    const maxDetails = Number(source.detailLimit) || DETAILS_PER_SOURCE;
    let detailBudget = previousJobs.length
      ? Math.max(REFRESH_NEW_DETAILS, Math.ceil(maxDetails / 2))
      : source.detailLimit
        ? Math.max(FIRST_FILL_DETAILS, Math.min(16, Math.ceil(maxDetails / 2)))
        : FIRST_FILL_DETAILS;
    const planned = relevant.map((raw, index) => {
      const reuse = reusableDetail(raw, source, previousById);
      if (reuse) {
        const extra = ["workday", "smartrecruiters", "eightfold", "oraclehcm", "rippling"].includes(source.type)
          ? {
              url: reuse.url || raw.url,
              location: reuse.location || raw.location,
              locationScope: reuse.locationScope || raw.locationScope,
              employmentType: reuse.employmentType || raw.employmentType,
              posted: reuse.postedAt?.value ? { [reuse.postedAt.kind || "published"]: reuse.postedAt.value } : raw.posted
            }
          : {};
        return { ...raw, ...extra, descriptionText: reuse.description, reuse };
      }
      return { ...raw, fetchDetail: index < maxDetails && detailBudget-- > 0 };
    });
    let detailBotBlocked = false;
    const detailConcurrency = ["workday", "eightfold", "oraclehcm"].includes(source.type) ? 2 : 5;
    const enriched = await mapLimit(planned, detailConcurrency, async ({ fetchDetail, ...raw }) => {
      if (!fetchDetail || detailBotBlocked) return raw;
      const next = await addDetails(raw, source, http);
      if (next.detailError === "bot_check") detailBotBlocked = true;
      return next;
    });
    const jobs = enriched.filter((raw) => !raw.closed && raw.locationScope !== "non_us" && raw.url).map(({ reuse, ...raw }) => {
      const job = buildJob(raw, source, fetchedAt);
      return reuse ? withCompatibilityFields({ ...job, sponsorship: reuse.sponsorship, minimumYears: reuse.minimumYears }) : job;
    });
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
        detailsReused: planned.filter((raw) => raw.reuse).length,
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
  let source = JOB_SOURCES.find((item) => item.id === job.sourceId);
  if (!source) {
    const custom = String(job.sourceId || "").match(/^(greenhouse|ashby|lever|smartrecruiters|workable|rippling):([a-zA-Z0-9._-]+)$/);
    if (!custom) return job;
    source = { id: job.sourceId, type: custom[1], slug: custom[2], company: job.company || custom[2] };
  }
  const http = (url, init = {}) => fetchJson(url, { fetchImpl, init, wait });
  const path = source.type === "workday" ? new URL(job.url).pathname.replace(`/${source.site}`, "") : "";
  const detailUrl =
    source.type === "smartrecruiters"
      ? `https://api.smartrecruiters.com/v1/companies/${source.slug}/postings/${job.sourceJobId}`
      : source.type === "eightfold"
        ? source.api === "v2"
          ? `${source.host}/api/apply/v2/jobs/${encodeURIComponent(job.sourceJobId)}?domain=${encodeURIComponent(source.domain)}`
          : `${source.host}/api/pcsx/position_details?position_id=${encodeURIComponent(job.sourceJobId)}&domain=${encodeURIComponent(source.domain)}&hl=en`
        : source.type === "oraclehcm"
          ? `${source.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22${encodeURIComponent(job.sourceJobId)}%22,siteNumber=${encodeURIComponent(source.site)}`
          : source.type === "rippling"
            ? `https://api.rippling.com/platform/api/ats/v1/board/${source.slug}/jobs/${job.sourceJobId}`
            : `${source.host}/wday/cxs/${source.tenant}/${source.site}${path}`;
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
    detailUrl,
    descriptionText: ""
  };
  const detailed = await addDetails(raw, source, http);
  if (detailed.detailError) throw new FeedError(detailed.detailError, "The full job description could not be loaded");
  return withCompatibilityFields(buildJob(detailed, source, new Date(now()).toISOString()));
}

// Some boards ask to be read only a few times a day (Remotive: at most 4). Until a source's
// interval has passed, its jobs from the last successful read are kept as they are.
// A board read successfully in the last few minutes is reused instead of read again, even on a
// forced refresh: postings rarely change that fast, and back-to-back reads trip rate limits.
const MIN_REREAD_MINUTES = 5;
// Boards that posted in the last few days are read on every sync; quiet boards less often,
// so new roles show up within minutes without re-reading hundreds of idle boards.
export const QUIET_REREAD_MINUTES = 20;
const HOT_POSTING_HOURS = 72;

function isHotSource(source, previous) {
  return (previous?.jobs || []).some((job) => job.sourceId === source.id && Number.isFinite(job.postedAt?.ageHours) && job.postedAt.ageHours <= HOT_POSTING_HOURS);
}

// A board that answered 404 on two reads in a row has most likely moved or closed. It is parked
// (status "disabled", so it no longer counts as a failure or slows refreshes) and checked again
// once a day; one good read brings it straight back.
const GONE_AFTER_404S = 2;
const GONE_RECHECK_MS = 24 * 3600 * 1000;
function parkGoneBoard(source, previous, now) {
  const health = (previous?.health || []).find((h) => h.sourceId === source.id);
  if (!health || (health.notFoundStreak || 0) < GONE_AFTER_404S) return null;
  const checked = new Date(health.checkedAt || 0).getTime();
  if (new Date(now()).getTime() - checked >= GONE_RECHECK_MS) return null;
  return { jobs: [], health: { ...health, status: "disabled", jobCount: 0, reusedFromLastRead: true } };
}
// A board whose bot protection challenged the last read is left alone for an hour: reading it
// again every few minutes keeps the challenge going. Its last jobs stay listed, marked stale.
const CHALLENGE_COOL_OFF_MS = 60 * 60 * 1000;
function coolOffChallengedBoard(source, previous, now) {
  const health = (previous?.health || []).find((h) => h.sourceId === source.id);
  if (health?.status !== "failed" || health.lastError?.type !== "bot_check") return null;
  const checked = new Date(health.checkedAt || 0).getTime();
  if (!checked || new Date(now()).getTime() - checked >= CHALLENGE_COOL_OFF_MS) return null;
  return { jobs: [], health: { ...health, coolingOff: true } };
}
function goneBoardHealth(result, source, previous, now) {
  const before = (previous?.health || []).find((h) => h.sourceId === source.id);
  const health = { ...result.health, checkedAt: new Date(now()).toISOString() };
  if (health.status !== "failed" || health.lastError?.type !== "not_found") return { ...result, health: { ...health, notFoundStreak: 0 } };
  const streak = (before?.notFoundStreak || 0) + 1;
  const gone = streak >= GONE_AFTER_404S;
  return {
    ...result,
    health: {
      ...health,
      notFoundStreak: streak,
      ...(gone ? { status: "disabled", lastError: { type: "board_gone", message: "This board returned 404 on two reads in a row, so the company likely moved or closed it. Jobify checks it again once a day.", httpStatus: 404 } } : {})
    }
  };
}

function reuseRecent(source, previous, now) {
  const minutes = Number(source.minRefreshMinutes) || (isHotSource(source, previous) ? MIN_REREAD_MINUTES : QUIET_REREAD_MINUTES);
  if (!minutes || !previous) return null;
  const health = (previous.health || []).find((h) => h.sourceId === source.id);
  const last = health?.status === "ok" ? new Date(health.lastSuccessAt || 0).getTime() : 0;
  if (!last || new Date(now()).getTime() - last >= minutes * 60000) return null;
  return { jobs: (previous.jobs || []).filter((job) => job.sourceId === source.id), health: { ...health, reusedFromLastRead: true } };
}

// Per-host gates keep each board under its rate limit, so the overall cap only bounds how
// many different hosts are read at once.
// onPartial, when given, receives a merged feed of the sources finished so far (marked
// partial: true) first after partialEveryMs and then at doubling gaps, so a first load can show jobs early.
export async function refreshJobFeed({ fetchImpl = fetch, sources = JOB_SOURCES, previous = null, now = () => new Date(), concurrency = 12, timeoutMs = 10000, wait = sleep, onProgress = null, onPartial = null, partialEveryMs = 2500, credentials = {}, linkEmployers = true } = {}) {
  let completed = 0;
  let lastPartialAt = Date.now();
  // Each partial is a full copy of the feed so far, so the gap doubles (2.5s, 5s, 10s, ...):
  // the first jobs show quickly without re-sending megabytes every few seconds.
  let partialGap = partialEveryMs;
  const done = new Array(sources.length);
  const previousBySource = new Map();
  for (const job of previous?.jobs || []) {
    if (!previousBySource.has(job.sourceId)) previousBySource.set(job.sourceId, []);
    previousBySource.get(job.sourceId).push(job);
  }
  // Fetch in round-robin order across source types, so boards on other hosts run while one
  // host's queue (e.g. Eightfold allows 1 at a time) works through its boards. Output keeps list order.
  const byType = new Map();
  sources.forEach((source, index) => {
    if (!byType.has(source.type)) byType.set(source.type, []);
    byType.get(source.type).push(index);
  });
  const order = [];
  for (let round = 0; order.length < sources.length; round++) {
    for (const indexes of byType.values()) if (round < indexes.length) order.push(indexes[round]);
  }
  await mapLimit(order, concurrency, async (index) => {
    const source = sources[index];
    const result =
      reuseRecent(source, previous, now) ||
      parkGoneBoard(source, previous, now) ||
      coolOffChallengedBoard(source, previous, now) ||
      goneBoardHealth(await fetchSource(source, { fetchImpl, now, timeoutMs, wait, credentials, previousJobs: previousBySource.get(source.id) || [] }), source, previous, now);
    completed += 1;
    done[index] = result;
    onProgress?.({ completed, total: sources.length, sourceId: source.id });
    if (onPartial && completed < sources.length && Date.now() - lastPartialAt >= partialGap) {
      lastPartialAt = Date.now();
      partialGap = Math.min(partialGap * 2, 20000);
      try {
        // Sources that haven't answered yet keep their previous jobs in the partial feed.
        const sofar = sources.map((s, i) => done[i] || { jobs: previousBySource.get(s.id) || [], health: (previous?.health || []).find((h) => h.sourceId === s.id) }).filter((r) => r.health);
        onPartial({ ...mergeJobs(sofar, previous, now()), partial: true, progress: { completed, total: sources.length } });
      } catch (err) {
        console.warn("[Jobify] Partial feed update failed:", err?.message || err);
      }
    }
    return result;
  });
  // A short outage (the laptop waking, Wi-Fi switching, the local Hub server restarting) fails
  // every board read during it at once, and those boards would then show "failed" until the next
  // sync. Boards that failed only on a network error, a timeout or a rate limit get one more read
  // after a pause; a rate limit gets a longer pause so the board's limiter has reset.
  const failedWith = (index) => done[index]?.health?.status === "failed" && done[index].health.lastError?.type;
  const transient = order.filter((index) => TRANSIENT_ERRORS.has(failedWith(index)));
  if (transient.length) {
    await wait(transient.some((index) => failedWith(index) === "rate_limited") ? RATE_LIMIT_RETRY_DELAY_MS : RETRY_PASS_DELAY_MS);
    await mapLimit(transient, concurrency, async (index) => {
      const source = sources[index];
      const retry = goneBoardHealth(await fetchSource(source, { fetchImpl, now, timeoutMs, wait, credentials, previousJobs: previousBySource.get(source.id) || [] }), source, previous, now);
      done[index] = { ...retry, health: { ...retry.health, retriedAfterOutage: true } };
    });
  }
  const merged = mergeJobs(done, previous, now());
  if (!linkEmployers) return merged;
  // Point job-board listings at the employer's own Greenhouse, Ashby or Lever posting where one exists.
  try {
    return await linkAggregatorJobs(merged, {
      http: (url) => fetchJson(url, { fetchImpl, timeoutMs: Math.min(timeoutMs, 5000), wait, retries: 0 }),
      isAggregator: isAggregatorJob,
      cache: previous?.employerLinks || {},
      now: new Date(now()).getTime()
    });
  } catch (err) {
    console.warn("[Jobify] Employer links skipped:", err?.message || err);
    return { ...merged, employerLinks: previous?.employerLinks || {} };
  }
}
const TRANSIENT_ERRORS = new Set(["network", "timeout", "rate_limited"]);
const RETRY_PASS_DELAY_MS = 4000;
const RATE_LIMIT_RETRY_DELAY_MS = 15000;

export function feedSummary(feed) {
  const health = feed?.health || [];
  return {
    fetchedAt: feed?.fetchedAt || null,
    total: feed?.jobs?.length || 0,
    sources: health.filter((h) => h.status !== "disabled").length,
    healthy: health.filter((h) => h.status === "ok").length,
    disabled: health.filter((h) => h.status === "disabled").map((h) => ({ sourceId: h.sourceId, company: h.company, reason: h.lastError?.message || "" })),
    failed: health.filter((h) => h.status !== "ok" && h.status !== "disabled").map((h) => ({ sourceId: h.sourceId, company: h.company, error: h.lastError }))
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

export function matchesLocation(job, value) {
  return FILTER_TESTS.location(job, value);
}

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
// Scoring is cached per job and takes well under a millisecond, so the whole feed gets a score.
const MAX_SCORED_PER_QUERY = 25000;

function scoreOwner(profile, evidenceBank) {
  return JSON.stringify([
    profile?.skills,
    profile?.allSkillsFlat,
    profile?.skillsCategories,
    profile?.workExperience?.length,
    profile?.personal?.totalYearsNumeric,
    profile?.personal?.yearsOfExperienceRange,
    profile?.preferences,
    evidenceBank?.version,
    evidenceBank?.evidence?.length,
    evidenceBank?.skills
  ]);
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
  // A clearance, or the eligibility to get one, needs US citizenship.
  if (job.sponsorship.status !== "citizenship_or_clearance" && evidenceBank?.workAuthorization?.isUSCitizenOrPR === false && CLEARANCE_ELIGIBILITY_RE.test(job.description || "")) {
    blockers.push("Posting asks for a US security clearance or the eligibility to get one, which needs US citizenship.");
  }
  // "Senior" with fewer verified years lowers the score instead (see evaluateJobMatch); Staff and above still block.
  const fit = classifyRoleFit(job.title, evidenceBank || { experienceSummary: { totalYearsText: "about 3 years" } });
  if (fit && fit.code !== "seniority_review") blockers.push(fit.message);
  return blockers;
}

const CLEARANCE_ELIGIBILITY_RE = /(?:security\s+clearance|ts\/sci|top\s+secret\s+clearance)\b[^.\n]{0,80}\b(?:eligib\w*|ability\s+to\s+obtain|able\s+to\s+obtain|willing\w*\s+(?:and\s+able\s+)?to\s+obtain)\b|\b(?:eligib\w*|ability|able|willing\w*)\s+(?:and\s+willing(?:ness)?\s+)?to\s+obtain\s+(?:and\s+maintain\s+)?(?:an?\s+)?(?:active\s+)?(?:u\.?s\.?\s+)?(?:government\s+)?(?:security\s+clearance|ts\/sci|top\s+secret|secret\s+clearance)\b/i;
const NEW_GRAD_TITLE_RE = /\b(new\s+grad(?:uate)?s?|university\s+grad(?:uate)?s?|recent\s+grad(?:uate)?s?|early[- ]career|entry[- ]level|graduate\s+(?:software\s+)?engineer)\b/i;

const SPOKEN_LANGUAGES = "Spanish|Brazilian Portuguese|Portuguese|French|German|Italian|Dutch|Japanese|Korean|Mandarin|Cantonese|Chinese|Arabic|Hindi|Russian|Polish|Turkish|Vietnamese|Thai|Hebrew|Swedish|Norwegian|Danish|Finnish|Indonesian|Tagalog|Ukrainian|Czech|Greek|Romanian|Hungarian";
const LANGUAGE_IN_TITLE = new RegExp(`\\b(${SPOKEN_LANGUAGES})[\\s-]+speak(?:ing|er)\\b|\\b(?:fluent|bilingual)[\\s(:-]+(?:in\\s+)?(${SPOKEN_LANGUAGES})\\b|\\b(${SPOKEN_LANGUAGES})[\\s-]+(?:fluent|bilingual)\\b`, "i");

// Spoken languages the user listed in their profile (not programming languages).
function profileSpokenLanguages(profile = {}) {
  const raw = [profile?.personal?.spokenLanguages, profile?.preferences?.spokenLanguages, profile?.spokenLanguages].flat().filter(Boolean);
  return raw.flatMap((item) => String(item).split(/[,;/]/)).map((item) => item.trim().toLowerCase()).filter(Boolean);
}

// A title such as "Software Engineer (Spanish speaking)" asks for a language. It is a blocker
// unless the profile lists that language.
export function languageBlocker(job, profile = {}) {
  const m = String(job?.title || "").match(LANGUAGE_IN_TITLE);
  if (!m) return "";
  const language = (m[1] || m[2] || m[3] || "").replace(/\s+/g, " ");
  const known = profileSpokenLanguages(profile);
  const base = language.toLowerCase().replace(/^brazilian\s+/, "");
  if (known.some((k) => k === language.toLowerCase() || k === base || k.includes(base))) return "";
  return `Title asks for a ${language} speaker, and your profile doesn't list ${language}.`;
}

export function scoreJob(job, profile = {}, evidenceBank = null) {
  const baseBlockers = [...sponsorshipBlockers(job, evidenceBank), languageBlocker(job, profile)].filter(Boolean);
  if (job.descriptionStatus !== "full") {
    return { score: null, matched: [], gaps: [], blockers: baseBlockers, note: "Full job description is not loaded yet." };
  }
  const result = evaluateJobMatch({ title: job.title, company: job.company, location: job.location, description: job.description, compensation: job.compensation?.text || "" }, profile, evidenceBank);
  const blockers = [...baseBlockers, ...(result.scoreBlockers || result.dealbreakers || [])];
  const years = Number(String(evidenceBank?.experienceSummary?.totalYearsText || "").match(/\d+(?:\.\d+)?/)?.[0] || profile?.personal?.totalYearsNumeric || 0);
  const newGradForExperienced = NEW_GRAD_TITLE_RE.test(job.title || "") && years >= 2;
  const requirementCount = Math.max(
    (result.keywords?.matched?.length || 0) + (result.keywords?.missing?.length || 0),
    (result.mustHaveCount || 0) + (result.niceToHaveCount || 0)
  );
  const hasMeaningfulSignals = (result.keywords?.matched?.length || 0) > 0 || (result.gaps?.length || 0) > 0 || (result.mustHaveCount || 0) > 0;
  const scorable = requirementCount >= 3 && hasMeaningfulSignals;
  const roleMiss = Boolean(result.roleFit && !result.roleFit.matched);
  let score = result.matchScore;
  // Few checkable requirements: the title is the only real signal, so the score says only that.
  if (!scorable) score = roleMiss ? 25 : result.roleFit?.matched ? 55 : null;
  if (score !== null && newGradForExperienced) score = Math.min(score, ROLE_MISMATCH_CAP);
  const fitNotes = [
    scorable ? "" : score === null ? "Too few checkable engineering requirements matched to score." : "The posting lists few checkable requirements, so this score mostly reflects the title.",
    roleMiss ? `This title isn't one of the target roles in your profile, so the score is capped at ${ROLE_MISMATCH_CAP}.` : "",
    newGradForExperienced ? "This is a new-grad role and your verified experience is above that level." : "",
    result.yearsGap > 0 ? `The posting asks for ${result.yearsGap} more year${result.yearsGap === 1 ? "" : "s"} of experience than you have, which lowers the score.` : "",
    result.yearsGap === null && (result.stretches || []).length ? "Senior title with no stated years, which lowers the score a little." : "",
    scorable && (result.domainGaps || []).length
      ? `The posting requires ${result.domainGaps.join(" and ")} experience, which your profile doesn't show, so it can't rank as a strong match.`
      : "",
    result.locationMatch === false ? "Location is outside the US and your preferred locations." : ""
  ].filter(Boolean);
  const note = fitNotes.join(" ");
  return {
    score: blockers.length && score !== null ? Math.min(score, 20) : score,
    ...(note ? { note } : {}),
    roleFit: result.roleFit || null,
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
      ? { score: null, matched: [], gaps: [], blockers: [...sponsorshipBlockers(job, evidenceBank), languageBlocker(job, profile)].filter(Boolean), note: "Connect the extension to score this job against your verified profile." }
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

export async function queryJobsAsync(feed, filters = {}, profile = {}, evidenceBank = null) {
  if (!filters.skipScoring) {
    const owner = scoreOwner(profile, evidenceBank);
    if (owner !== scoreCacheOwner) {
      scoreCache.clear();
      scoreCacheOwner = owner;
    }
    const newestFirst = (a, b) => (a.postedAt.ageHours ?? 1e9) - (b.postedAt.ageHours ?? 1e9);
    const filtered = (feed?.jobs || []).filter((job) => matchesFilters(job, filters)).sort(newestFirst);
    const maxScore = Math.min(filtered.length, MAX_SCORED_PER_QUERY);
    let computed = 0;
    for (let i = 0; i < maxScore; i++) {
      const job = filtered[i];
      const key = `${job.id}:${job.description.length}:${job.sponsorship.status}`;
      if (!scoreCache.has(key)) {
        cachedScore(job, profile, evidenceBank);
        computed += 1;
        if (computed % 250 === 0) await sleep(0);
      }
    }
  }
  return queryJobs(feed, filters, profile, evidenceBank);
}
