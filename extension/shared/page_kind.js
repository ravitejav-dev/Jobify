// What kind of page a URL is, for deciding what may enter the application tracker.
import { jobKeyFromUrl } from "./run_ledger.js";

// Sites that are never a job application: chat assistants, mail, documents, social feeds.
// Employer career sites on the same company domains (careers.google.com) are not listed.
const NON_JOB_HOSTS = new Set([
  "gemini.google.com",
  "bard.google.com",
  "mail.google.com",
  "docs.google.com",
  "drive.google.com",
  "calendar.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "claude.ai",
  "perplexity.ai",
  "www.perplexity.ai",
  "youtube.com",
  "www.youtube.com",
  "outlook.live.com",
  "outlook.office.com",
  "web.whatsapp.com",
  "x.com",
  "twitter.com",
  "www.facebook.com",
  "www.instagram.com",
  "www.reddit.com",
  "github.com",
  "www.notion.so",
  "app.slack.com"
]);

function parse(rawUrl) {
  try {
    return new URL(String(rawUrl || ""));
  } catch {
    return null;
  }
}

// True for web pages that are known not to be a job (a chat assistant, mail, the Hub).
// Anything else, including a tab that has not loaded yet, is left to the job-page checks.
export function isNonJobPageUrl(rawUrl = "") {
  const url = parse(rawUrl);
  if (!url || !/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.toLowerCase();
  if (NON_JOB_HOSTS.has(host)) return true;
  if ((host === "www.google.com" || host === "google.com") && /^\/(search|webhp)?$/.test(url.pathname)) return true;
  // The Jobify Hub itself.
  if ((host === "127.0.0.1" || host === "localhost") && url.port === "18765" && (url.pathname === "/" || url.pathname.startsWith("/app"))) return true;
  return false;
}

// Sign-in and account pages a run passes through. They are not the job, so they never replace a row's link.
export function isSignInPageUrl(rawUrl = "") {
  const url = parse(rawUrl);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (/^(passport|login|signin|auth|sso|accounts?|id|identity)\./.test(host)) return true;
  return /\/(idprism|login|log-in|signin|sign-in|sign_in|signup|sign-up|oauth2?|sso|authorize|auth)(\/|$)/i.test(url.pathname);
}

// Removes personal values (an email address, a password or session value) from a link before it is stored.
export function scrubStoredUrl(rawUrl = "") {
  const url = parse(rawUrl);
  if (!url) return String(rawUrl || "");
  let changed = false;
  for (const [key, value] of [...url.searchParams.entries()]) {
    if (value.includes("@") || /mail|password|passwd|pwd|session|access_token|id_token|refresh_token/i.test(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? url.toString() : String(rawUrl);
}

// One key per job for tracker rows. Greenhouse job ids are unique across companies, so the same
// job reached through a company career site (?gh_jid=N), the embedded form (?token=N) or
// job-boards.greenhouse.io/<co>/jobs/N is one row.
export function trackerJobKey(rawUrl = "") {
  const clean = String(rawUrl || "").replace(/\/(?:confirmation|thanks?|submitted)\/?$/i, "");
  const url = parse(clean);
  if (url) {
    const host = url.hostname.toLowerCase();
    const ghJid = url.searchParams.get("gh_jid");
    if (/^\d{4,}$/.test(ghJid || "")) return `greenhouse:${ghJid}`;
    if (host.endsWith("greenhouse.io")) {
      const token = url.pathname === "/embed/job_app" ? url.searchParams.get("token") : "";
      if (/^\d{4,}$/.test(token || "")) return `greenhouse:${token}`;
      const path = url.pathname.match(/\/jobs\/(\d{4,})(?:\/|$)/);
      if (path) return `greenhouse:${path[1]}`;
    }
    // Avature and SuccessFactors walk one job through several pages (Register, ApplicationMethods,
    // YourInformationApply, CompleteApplication); the job id in the query is what stays the same.
    if (host.endsWith(".avature.net")) {
      const jobId = url.searchParams.get("jobId");
      if (/^\d+$/.test(jobId || "")) return `avature:${host}:${jobId}`;
    }
    if (host.endsWith(".successfactors.com") || host.endsWith(".successfactors.eu")) {
      const req = url.searchParams.get("career_job_req_id") || url.searchParams.get("jobId");
      const company = String(url.searchParams.get("company") || "").toLowerCase();
      if (/^\d+$/.test(req || "")) return `successfactors:${company || host}:${req}`;
    }
  }
  return jobKeyFromUrl(clean);
}

// Rows that point at the same job, merged into one. The row that reached the employer wins,
// otherwise the most recently updated one; the others' history is kept on it.
const SUBMITTED = /^(Applied|Submitted|Assessment|Recruiter Screen|Technical|Technical Interview|Final Loop|Final Round|Offer|Rejected)$/;
export function mergeDuplicateApplications(applications = []) {
  const groups = new Map();
  const order = [];
  for (const app of applications) {
    const key = app?.url ? trackerJobKey(app.url) : `id:${app?.id}`;
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key).push(app);
  }
  const merged = [];
  let removed = 0;
  for (const key of order) {
    const rows = groups.get(key);
    if (rows.length === 1) {
      merged.push(rows[0]);
      continue;
    }
    const time = (app) => Date.parse(app.updatedAt || app.createdAt || "") || 0;
    const ranked = [...rows].sort(
      (a, b) => Number(SUBMITTED.test(b.status || "")) - Number(SUBMITTED.test(a.status || "")) || time(b) - time(a)
    );
    const [keep, ...rest] = ranked;
    const timeline = [...(keep.timeline || [])];
    for (const other of rest) timeline.push(...(other.timeline || []));
    timeline.sort((a, b) => (Date.parse(b?.date || "") || 0) - (Date.parse(a?.date || "") || 0));
    const createdAt = rows.map((app) => app.createdAt).filter(Boolean).sort()[0] || keep.createdAt;
    merged.push({ ...keep, createdAt, timeline, mergedIds: [...(keep.mergedIds || []), ...rest.map((app) => app.id)] });
    removed += rest.length;
  }
  return { applications: merged, removed };
}
