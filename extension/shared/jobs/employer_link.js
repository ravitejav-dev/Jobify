// Multi-employer boards (Himalayas, Jobicy, Remotive...) link to their own listing page, which
// Jobify can't fill. Many of those employers post the same job on their own Greenhouse, Ashby or
// Lever board, whose public APIs Jobify already reads. This finds that posting by company and
// exact job title, so the job can be applied to on the employer's form. The board stays credited
// as where the job was found (listedOn). Nothing here reads the boards' own pages.
import { parseAshbyList, parseGreenhouseList, parseLeverList } from "./parsers.js";

export const EMPLOYER_LINK_HIT_MS = 24 * 60 * 60 * 1000;
export const EMPLOYER_LINK_MISS_MS = 7 * 24 * 60 * 60 * 1000;
// New companies looked up per feed refresh; the rest wait for the next refresh.
export const MAX_EMPLOYER_LOOKUPS = 15;
// Lookups never hold up the feed: a few run at once, and whatever is left after this long
// waits for the next refresh.
export const EMPLOYER_LOOKUP_BUDGET_MS = 8000;
const LOOKUP_CONCURRENCY = 4;
const MAX_POSTINGS_KEPT = 400;

const BOARDS = [
  {
    type: "greenhouse",
    label: "Greenhouse",
    url: (slug) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=false`,
    parse: parseGreenhouseList,
    // Greenhouse names the company on each posting, so a board that belongs to someone else is rejected.
    owner: (payload) => payload?.jobs?.[0]?.company_name || ""
  },
  { type: "ashby", label: "Ashby", url: (slug) => `https://api.ashbyhq.com/posting-api/job-board/${slug}`, parse: parseAshbyList, owner: () => "" },
  { type: "lever", label: "Lever", url: (slug) => `https://api.lever.co/v0/postings/${slug}?mode=json`, parse: parseLeverList, owner: () => "" }
];

const COMPANY_SUFFIX_RE = /\b(inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|technologies|technology|labs|ai|hq)\b/g;

export function companyKey(name = "") {
  return String(name).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(COMPANY_SUFFIX_RE, " ").replace(/\s+/g, "");
}

// Board slugs a company is likely to use: "Red Canyon Engineering & Software" ->
// redcanyonengineeringsoftware, red-canyon-engineering-software.
export function slugCandidates(company = "") {
  const words = String(company).toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length) return [];
  const trimmed = words.filter((w, i) => i === 0 || !/^(inc|llc|ltd|corp|co|gmbh|plc)$/.test(w));
  return [...new Set([trimmed.join(""), trimmed.join("-")])].filter((s) => s.length >= 2).slice(0, 2);
}

const SENIORITY = /^(senior|sr|staff|principal|lead|junior|jr|intern|associate|head|director|manager|i|ii|iii|iv|1|2|3|4)$/;

export function titleTokens(title = "") {
  return String(title)
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(remote|hybrid|on-?site|united states|usa|us|anywhere|worldwide|global|contract|full[- ]?time)\b/g, " ")
    .replace(/[^a-z0-9+#]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w === "sr" ? "senior" : w === "jr" ? "junior" : w));
}

// Same job title: seniority words must agree exactly, and the rest may differ by at most one
// word in eight (location tags and brackets are ignored).
export function sameJobTitle(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.length < 2 || tb.length < 2) return false;
  const level = (tokens) => tokens.filter((w) => SENIORITY.test(w)).sort().join(" ");
  if (level(ta) !== level(tb)) return false;
  const sa = new Set(ta);
  const sb = new Set(tb);
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared++;
  const union = sa.size + sb.size - shared;
  return shared === union || (union >= 4 && shared / union >= 0.875);
}

async function findEmployerBoard(company, http) {
  const want = companyKey(company);
  for (const slug of slugCandidates(company)) {
    for (const board of BOARDS) {
      let payload;
      try {
        payload = await http(board.url(slug));
      } catch (err) {
        if (err?.type === "not_found" || err?.httpStatus === 404 || err?.type === "http") continue;
        // A network error or rate limit says nothing about the company: try again next refresh.
        throw err;
      }
      let postings;
      try {
        postings = board.parse(payload);
      } catch {
        continue;
      }
      // An empty board proves nothing about who owns it.
      if (!postings.length) continue;
      const owner = board.owner(payload);
      if (owner && companyKey(owner) !== want) continue;
      return {
        type: board.type,
        label: board.label,
        slug,
        postings: postings.slice(0, MAX_POSTINGS_KEPT).map((p) => ({ title: p.title, url: p.url, sourceJobId: p.sourceJobId }))
      };
    }
  }
  return null;
}

export function isFreshLink(entry, now) {
  if (!entry?.checkedAt) return false;
  const age = now - Date.parse(entry.checkedAt);
  return Number.isFinite(age) && age >= 0 && age < (entry.board ? EMPLOYER_LINK_HIT_MS : EMPLOYER_LINK_MISS_MS);
}

// Returns the feed with aggregator jobs pointed at the employer's own posting where one is found,
// duplicates of jobs Jobify already reads directly removed, and the lookup cache in employerLinks.
export async function linkAggregatorJobs(feed, { http, isAggregator, cache = {}, now = Date.now(), maxLookups = MAX_EMPLOYER_LOOKUPS, budgetMs = EMPLOYER_LOOKUP_BUDGET_MS, clock = Date.now } = {}) {
  const jobs = feed?.jobs || [];
  const links = {};
  for (const [key, entry] of Object.entries(cache || {})) if (isFreshLink(entry, now)) links[key] = entry;
  const listings = jobs.filter((job) => isAggregator(job) && !job.employerLinked);
  if (!listings.length) return { ...feed, employerLinks: links };

  // 1. The employer's own posting is already in the feed: keep it, credit the board, drop the copy.
  const direct = new Map();
  for (const job of jobs) {
    if (isAggregator(job)) continue;
    const key = companyKey(job.company);
    if (!direct.has(key)) direct.set(key, []);
    direct.get(key).push(job);
  }
  const listedOn = new Map();
  const dropped = new Set();
  for (const job of listings) {
    const twin = (direct.get(companyKey(job.company)) || []).find((other) => sameJobTitle(other.title, job.title));
    if (!twin) continue;
    dropped.add(job.id);
    listedOn.set(twin.id, { name: job.ats || job.source, url: job.url });
  }

  // 2. Look up the remaining employers' boards, a few new companies per refresh.
  const companies = [...new Set(listings.filter((job) => !dropped.has(job.id)).map((job) => companyKey(job.company)).filter(Boolean))];
  const todo = companies.filter((key) => !links[key]).slice(0, maxLookups);
  const deadline = clock() + budgetMs;
  const worker = async () => {
    while (todo.length && clock() < deadline) {
      const key = todo.shift();
      const name = listings.find((job) => companyKey(job.company) === key)?.company || "";
      try {
        const board = await findEmployerBoard(name, http);
        // A lookup that finished after the deadline is still correct, so it is kept.
        links[key] = { checkedAt: new Date(now).toISOString(), board };
      } catch {
        // Left out of the cache so the next refresh tries again.
      }
    }
  };
  let timer = null;
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, todo.length) }, worker)),
    new Promise((resolve) => { timer = setTimeout(resolve, budgetMs + 500); })
  ]);
  clearTimeout(timer);

  const seenUrls = new Set(jobs.filter((job) => !isAggregator(job)).map((job) => job.url));
  const out = [];
  for (const job of jobs) {
    if (dropped.has(job.id)) continue;
    if (listedOn.has(job.id)) {
      out.push({ ...job, listedOn: listedOn.get(job.id) });
      continue;
    }
    if (!isAggregator(job) || job.employerLinked) {
      out.push(job);
      continue;
    }
    const board = links[companyKey(job.company)]?.board;
    const posting = board?.postings?.find((p) => sameJobTitle(p.title, job.title));
    if (!posting || seenUrls.has(posting.url)) {
      if (!posting) out.push(job);
      continue;
    }
    seenUrls.add(posting.url);
    out.push({ ...job, url: posting.url, ...(posting.sourceJobId ? { employerJobId: String(posting.sourceJobId) } : {}), ats: board.label, employerLinked: true, listedOn: { name: job.ats || job.source, url: job.url } });
  }
  return { ...feed, jobs: out, employerLinks: links };
}
