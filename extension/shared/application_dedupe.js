// Recognises a job that was already applied to, so automation never sends the same
// employer a second application and never flips an "Applied" record back to "In Flight".

// Statuses that mean the application already reached the employer.
export const SUBMITTED_STATUSES = new Set([
  "Applied",
  "OA / Assessment",
  "Recruiter Screen",
  "Technical Interview",
  "Final Round",
  "Offer",
  "Rejected"
]);

// Statuses only automation writes while a run is in progress.
export const AUTOMATION_STATUSES = new Set(["Queued", "In Flight", "Filled", "Needs You", "Failed"]);

// A different posting with the same company and title is treated as the same job for
// this long. Reposted roles after that window can be applied to again.
export const SAME_ROLE_WINDOW_DAYS = 90;

// Defaults the code fills in when a job's company or title is unknown. They say
// nothing about the job, so they must never make two jobs look identical.
const PLACEHOLDER_COMPANIES = new Set(["", "target company", "company", "unknown company", "career portal", "job posting"]);
const PLACEHOLDER_ROLES = new Set(["", "ai software engineer", "software ai engineer", "engineer", "job posting"]);

// Query parameters that only record where a click came from.
const TRACKING_PARAM_RE =
  /^(utm_.*|gclid|fbclid|msclkid|trk|trkinfo|refid|trackingid|lever-source|lever-origin|gh_src|src|source|ref|referrer|iis|iisn)$/i;

export function isSubmittedApplication(app) {
  if (!app) return false;
  return SUBMITTED_STATUSES.has(app.status) || String(app.pipelineStage || "").toLowerCase() === "submitted";
}

// Same posting => same string: lowercases the host, drops "www.", tracking params, the
// hash and trailing apply/application steps, and reduces LinkedIn links to the job id.
export function normalizeJobUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch (_) {
    return "";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const linkedInId = /(^|\.)linkedin\.com$/.test(host) && u.pathname.match(/\/jobs\/view\/(?:[^/]*?-)?(\d+)\/?$/);
  if (linkedInId) return `linkedin.com/jobs/view/${linkedInId[1]}`;
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING_PARAM_RE.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  const path = u.pathname.replace(/\/(apply|application)(\/.*)?$/i, "").replace(/\/+$/, "");
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : "";
  return `${host}${u.port ? `:${u.port}` : ""}${path}${query}`;
}

function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeCompany(s) {
  return normText(s)
    .replace(/\b(inc|llc|ltd|corp|corporation|co|plc|gmbh)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeRoleTitle(s) {
  return normText(s);
}

function appliedWithinDays(app, days, nowMs) {
  const ts = Date.parse(app?.appliedAt || app?.updatedAt || app?.createdAt || "");
  return Number.isFinite(ts) && nowMs - ts <= days * 24 * 60 * 60 * 1000;
}

// Returns { application, matchType: "url" | "company_role" } for the first already-submitted
// application that is the same job, or null. `job` takes { url, company, title | role }.
export function findSubmittedApplication(applications = [], job = {}, { nowMs = Date.now() } = {}) {
  const urls = [job.url, ...(Array.isArray(job.altUrls) ? job.altUrls : [])].map(normalizeJobUrl).filter(Boolean);
  const company = normalizeCompany(job.company);
  const role = normalizeRoleTitle(job.title || job.role);
  const canMatchByName = !PLACEHOLDER_COMPANIES.has(company) && !PLACEHOLDER_ROLES.has(role);

  for (const app of applications || []) {
    if (!isSubmittedApplication(app)) continue;
    const appUrls = [app.url, app.currentTabUrl].map(normalizeJobUrl).filter(Boolean);
    if (urls.some((u) => appUrls.includes(u))) return { application: app, matchType: "url" };
  }
  if (!canMatchByName) return null;
  for (const app of applications || []) {
    if (!isSubmittedApplication(app)) continue;
    if (
      normalizeCompany(app.company) === company &&
      normalizeRoleTitle(app.role) === role &&
      appliedWithinDays(app, SAME_ROLE_WINDOW_DAYS, nowMs)
    ) {
      return { application: app, matchType: "company_role" };
    }
  }
  return null;
}

// One plain sentence for toasts, tracker notes and autopilot logs.
export function describeDuplicate(match) {
  const app = match?.application || {};
  const when = Date.parse(app.appliedAt || app.updatedAt || "");
  const onDate = Number.isFinite(when)
    ? ` on ${new Date(when).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
    : "";
  const how = match?.matchType === "company_role" ? " (same company and title)" : "";
  return `Already applied to ${app.company || "this company"} · ${app.role || "this role"}${onDate}${how}. Skipped so they don't get a duplicate.`;
}
