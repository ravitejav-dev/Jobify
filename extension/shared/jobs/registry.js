// Public job sources live in sources.js so the extension and local server share one list.
// A source belongs there only if its read endpoint is public and needs no login.
import sources from "./sources.js";

export const JOB_SOURCES = Object.freeze(sources);

// Aggregator postings link to a listing page (HN thread, Remotive, USAJobs...), not an ATS form,
// so Jobify can't fill them: they are opened for the user instead of auto-applied.
const AGGREGATOR_IDS = new Set(sources.filter((s) => s.aggregator).map((s) => s.id));
const AGGREGATOR_TYPES = new Set(sources.filter((s) => s.aggregator).map((s) => s.type));
// Cached feeds and tracker rows can lose sourceId, so the board's own host also counts.
const AGGREGATOR_HOST_RE = /(^|\.)(remotive\.com|remoteok\.com|himalayas\.app|jobicy\.com|usajobs\.gov|news\.ycombinator\.com)$/i;
const AGGREGATOR_ATS_RE = /^(remotive|remote ok|himalayas|jobicy|usajobs|hn who's hiring)$/i;

export function isAggregatorJob(job) {
  if (!job) return false;
  // Matched to the employer's own posting (see employer_link.js): applied to like any other job.
  if (job.employerLinked) return false;
  if (AGGREGATOR_IDS.has(job.sourceId) || AGGREGATOR_TYPES.has(job.source)) return true;
  if (AGGREGATOR_ATS_RE.test(String(job.ats || "").trim())) return true;
  try {
    return AGGREGATOR_HOST_RE.test(new URL(job.url || job.applyUrl || "").hostname);
  } catch {
    return false;
  }
}

// Fixed public endpoints for multi-employer boards. Their terms ask that jobs link back to
// the board's own posting URL and name the board as the source, which the feed does.
const AGGREGATOR_URLS = {
  remotive: "https://remotive.com/api/remote-jobs?category=software-dev&limit=100",
  remoteok: "https://remoteok.com/api?tag=dev",
  jobicy: "https://jobicy.com/api/v2/remote-jobs?count=100&geo=usa&industry=engineering"
};

export const ATLASSIAN_LIST_URL = "https://www.atlassian.com/endpoint/careers/listings";

export function eightfoldSearchUrl(source, query, start = 0) {
  if (source.api === "v2") {
    return `${source.host}/api/apply/v2/jobs?${new URLSearchParams({
      domain: source.domain,
      query: query || "software engineer",
      location: "United States",
      start: String(Number(start) || 0),
      num: "20",
      sort_by: "new"
    })}`;
  }
  return `${source.host}/api/pcsx/search?${new URLSearchParams({
    domain: source.domain,
    query: query || "software engineer",
    location: "United States",
    start: String(Number(start) || 0),
    sort_by: "timestamp"
  })}`;
}

export function oracleHcmSearchUrl(source, query, offset = 0) {
  const cleanQuery = String(query || "software engineer").replace(/["',;]/g, " ").trim() || "software engineer";
  const parts = [
    `siteNumber=${source.site}`,
    "limit=25",
    `offset=${Number(offset) || 0}`,
    `keyword=${encodeURIComponent(`"${cleanQuery}"`)}`
  ];
  if (source.locationId) parts.push(`locationId=${encodeURIComponent(String(source.locationId))}`);
  else if (source.locationText) parts.push(`location=${encodeURIComponent(`"${source.locationText}"`)}`);
  parts.push("sortBy=POSTING_DATES_DESC");
  return `${source.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;${parts.join(",")}`;
}

export function ripplingListUrl(source) {
  return `https://api.rippling.com/platform/api/ats/v1/board/${source.slug}/jobs`;
}

export function amazonSearchUrl(query, offset = 0) {
  const params = new URLSearchParams({ base_query: query, result_limit: "100", offset: String(offset), sort: "recent" });
  params.append("normalized_country_code[]", "USA");
  return `https://www.amazon.jobs/en/search.json?${params}`;
}

export function himalayasSearchUrl(query, page = 1) {
  return `https://himalayas.app/jobs/api/search?${new URLSearchParams({ q: query, country: "US", page: String(page) })}`;
}

export function usaJobsSearchUrl(query, page = 1) {
  return `https://data.usajobs.gov/api/search?${new URLSearchParams({ Keyword: query, ResultsPerPage: "250", Page: String(page), SortField: "opendate", SortDirection: "desc" })}`;
}

// Hacker News "Who is hiring?" threads, read through the public HN Algolia API.
export const HN_HIRING_SEARCH_URL = "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=10";
export const hnItemUrl = (id) => `https://hn.algolia.com/api/v1/items/${encodeURIComponent(String(id))}`;

// Employers whose application needs the candidate's own account with a code sent by email
// (Amazon's amazon.jobs sign-in). Jobify never signs in for you there, so the posting opens for you.
const OWN_SIGN_IN_HOST_RE = /(^|\.)amazon\.jobs$/i;
export function needsOwnSignIn(job) {
  if (!job) return false;
  if (job.source === "amazon") return true;
  try {
    return OWN_SIGN_IN_HOST_RE.test(new URL(job.url || job.applyUrl || "").hostname);
  } catch {
    return false;
  }
}

export function sourceListUrl(source) {
  if (AGGREGATOR_URLS[source.type]) return AGGREGATOR_URLS[source.type];
  if (source.type === "amazon") return amazonSearchUrl(source.queries?.[0] || "software engineer");
  if (source.type === "himalayas") return himalayasSearchUrl(source.queries?.[0] || "software engineer");
  if (source.type === "usajobs") return usaJobsSearchUrl(source.queries?.[0] || "software engineer");
  if (source.type === "hn") return HN_HIRING_SEARCH_URL;
  if (source.type === "greenhouse") return `https://boards-api.greenhouse.io/v1/boards/${source.slug}/jobs?content=false`;
  if (source.type === "ashby") return `https://api.ashbyhq.com/posting-api/job-board/${source.slug}?includeCompensation=true`;
  if (source.type === "lever") return `https://api.lever.co/v0/postings/${source.slug}?mode=json`;
  if (source.type === "smartrecruiters") return `https://api.smartrecruiters.com/v1/companies/${source.slug}/postings?limit=100&country=us`;
  if (source.type === "workable") return `https://apply.workable.com/api/v1/widget/accounts/${source.slug}?details=true`;
  if (source.type === "workday") return `${source.host}/wday/cxs/${source.tenant}/${source.site}/jobs`;
  if (source.type === "eightfold") return eightfoldSearchUrl(source, source.queries?.[0] || "software engineer", 0);
  if (source.type === "oraclehcm") return oracleHcmSearchUrl(source, source.queries?.[0] || "software engineer", 0);
  if (source.type === "atlassian") return ATLASSIAN_LIST_URL;
  if (source.type === "rippling") return ripplingListUrl(source);
  throw new Error(`Unknown source type: ${source.type}`);
}

export function isAllowedSourceUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return JOB_SOURCES.some((source) => {
    if (AGGREGATOR_URLS[source.type]) {
      const allowed = new URL(AGGREGATOR_URLS[source.type]);
      return url.origin === allowed.origin && url.pathname === allowed.pathname;
    }
    if (source.type === "amazon") return url.hostname === "www.amazon.jobs" && url.pathname === "/en/search.json";
    if (source.type === "himalayas") return url.hostname === "himalayas.app" && url.pathname === "/jobs/api/search";
    if (source.type === "usajobs") return url.hostname === "data.usajobs.gov" && url.pathname === "/api/search";
    if (source.type === "hn") return url.hostname === "hn.algolia.com" && (url.pathname === "/api/v1/search_by_date" || /^\/api\/v1\/items\/\d+$/.test(url.pathname));
    if (source.type === "greenhouse") return url.hostname === "boards-api.greenhouse.io" && url.pathname.startsWith(`/v1/boards/${source.slug}/`);
    if (source.type === "ashby") return url.hostname === "api.ashbyhq.com" && url.pathname === `/posting-api/job-board/${source.slug}`;
    if (source.type === "lever") return url.hostname === "api.lever.co" && url.pathname === `/v0/postings/${source.slug}`;
    if (source.type === "smartrecruiters") return url.hostname === "api.smartrecruiters.com" && url.pathname.startsWith(`/v1/companies/${source.slug}/postings`);
    if (source.type === "workable") return url.hostname === "apply.workable.com" && (url.pathname === `/api/v1/widget/accounts/${source.slug}` || url.pathname.startsWith(`/api/v2/accounts/${source.slug}/jobs/`));
    if (source.type === "workday") return url.origin === source.host && url.pathname.startsWith(`/wday/cxs/${source.tenant}/${source.site}/`);
    if (source.type === "eightfold") return url.origin === source.host && (url.pathname === "/api/pcsx/search" || url.pathname === "/api/pcsx/position_details" || url.pathname === "/api/apply/v2/jobs" || /^\/api\/apply\/v2\/jobs\/\d+$/.test(url.pathname));
    if (source.type === "oraclehcm") return url.origin === source.host && (url.pathname === "/hcmRestApi/resources/latest/recruitingCEJobRequisitions" || url.pathname === "/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails");
    if (source.type === "atlassian") return url.hostname === "www.atlassian.com" && url.pathname === "/endpoint/careers/listings";
    if (source.type === "rippling") return url.hostname === "api.rippling.com" && (url.pathname === `/platform/api/ats/v1/board/${source.slug}/jobs` || url.pathname.startsWith(`/platform/api/ats/v1/board/${source.slug}/jobs/`));
    return false;
  });
}
