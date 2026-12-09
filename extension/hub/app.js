import { icon } from "/shared/ui/icons.js";
import { canonicalJobUrl, createExclusionIndex, findTrackedApplication, isJobExcluded } from "/shared/jobs/applied_match.js";
import { isAggregatorJob, needsOwnSignIn } from "/shared/jobs/registry.js";
import { bestMatchOrder } from "/shared/jobs/rank.js";
import { parallelRunsFrom } from "/shared/run_recovery.js";
import { applicationStats, needsYouNotice, newlyWaiting } from "/shared/app_stats.js";
import { isLegalQuestion } from "/shared/answer_match.js";
import { buildNetworkCopilotPathways } from "/shared/job_feeds.js";
import AGENCIES, { AGENCY_CHECKED_AT } from "/shared/jobs/agency_status.js";
import {
  IN_EXTENSION, canUse, clearCachedFeed, explainEmptyQuery, extensionRequest, externalSearchLinks,
  feedSummary, isFeedFresh, JOB_SOURCES, loadJobDetail, loadLiveFeed, local, matchesLocation, onExtensionEvent,
  queryJobs, readCachedFeed, readUserLists, writeCachedFeed, writeUserLists
} from "./data.js";
import { applyDraftClick, applyDraftInput, cleanedDraft, newEditor, renderImportReview, renderLists } from "./profile_editor.js";
import { loadScoreProfile, scoreJobsLocally } from "./local_score.js";
import { applyDraftToProfile } from "/shared/resume_import.js";
import { EMAIL_CATEGORIES } from "/shared/email_classify.js";
import { extractResumeText } from "/shared/resume_text.js";
import { MAX_PASTED_LINKS, parseJobLinks } from "/shared/job_links.js";

const NAV = [["today", "Dashboard"], ["jobs", "Browse jobs"], ["queue", "Auto apply"], ["tracker", "Tracker"], ["network", "Networking"], ["profile", "Profile"], ["resume", "Resume & cover"], ["interview", "Interview"], ["agencies", "Agencies"]];
const UTIL = [["portals", "Connected portals", "shield"], ["sources", "Sources", "sources"], ["settings", "Settings", "settings"]];
const ROUTES = ["overview", "review", "inbox", ...NAV.map(([id]) => id), ...UTIL.map(([id]) => id)];
const FEED_ROUTES = new Set(["today", "jobs", "overview", "review", "queue", "sources", "network"]);
const SCORE_ROUTES = new Set(["today", "jobs", "overview", "review", "queue"]);
const TITLES = Object.fromEntries([["overview", "Overview"], ["review", "Application"], ["inbox", "Inbox"], ...NAV, ...UTIL.map(([id, label]) => [id, label])]);
const LOCATIONS = ["Remote", "Bay Area", "Seattle", "New York", "Austin", "Boston", "Los Angeles", "Chicago"];
const ROLE_GROUPS = { Software: /software|full[- ]?stack|back[- ]?end|front[- ]?end|platform/i, "AI and ML": /\b(ai|ml|machine learning|llm|applied scientist|research engineer)\b/i, Data: /\bdata\b/i, Infrastructure: /infrastructure|sre|site reliability|devops|cloud|systems/i, Security: /security/i };
const STATUS_ORDER = ["Needs You", "In Flight", "Submitted", "Failed", "Skipped", "Saved"];
const APP_STAGES = ["Bookmarked", "Applied", "Recruiter Screen", "Technical Interview", "Final Round", "Offer", "Rejected", "Skipped"];
const SORTS = [["match", "Best match"], ["newest", "Newest first"], ["pay", "Highest pay"], ["exp_low", "Least experience"], ["exp_high", "Most experience"]];
const sortLabel = (value) => (SORTS.find(([v]) => v === value) || SORTS[0])[1];
// Yearly pay from the posting's pay text ("$120,000 – $160,000", "$55/hr"); -1 when none is listed.
function payValue(job) {
  const text = String(job?.compensation?.text || "").replace(/,/g, "");
  if (!text) return -1;
  const nums = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(k)?\b/gi)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1)).filter((n) => n > 0);
  if (!nums.length) return -1;
  const hourly = /\b(hour|hr|hourly)\b/i.test(text);
  // Amounts outside a believable yearly range are typos in the source ("$200,000,000"), so they are ignored.
  const yearly = nums.map((n) => (hourly && n < 500 ? n * 2080 : n)).filter((n) => n >= 20000 && n <= 1500000);
  return yearly.length ? Math.max(...yearly) : -1;
}
const DEFAULT_FILTERS = {
  query: "",
  maxHoursAgo: "0",
  workMode: "ALL",
  sponsorship: "ALL",
  platform: "ALL",
  experienceRange: "ALL",
  sortBy: "match",
  hideApplied: true,
  hideBlocked: false,
  relevantOnly: true,
  minMatch: "0",
  onlySaved: false,
  onlyNew: false,
  scope: "title",
  exclude: [],
  locations: [],
  companies: [],
  roles: [],
  degreeLevel: "ALL"
};
// Yes/No screening answers (profile.workAuthAndEEO). "Not set" stays blank so the run holds.
const SCREENING_FIELDS = [
  ["over18", "At least 18 years old"],
  ["backgroundCheckConsent", "Consent to a background check"],
  ["previouslyEmployedAtCompany", "Worked at the company before (default answer)"],
  ["relativesAtCompany", "Relatives work at the company (default answer)"],
  ["nonCompeteRestriction", "Bound by a non-compete"],
  ["governmentOrClearance", "Former government employee or clearance holder"]
];
const EEO_FIELDS = [
  ["gender", "Gender"],
  ["hispanicOrLatino", "Hispanic or Latino"],
  ["raceEthnicity", "Race / ethnicity"],
  ["veteranStatus", "Veteran status"],
  ["disabilityStatus", "Disability status"]
];
const ynOptions = (value = "") => [["", "Not set"], ["Yes", "Yes"], ["No", "No"]].map(([v, l]) => `<option value="${v}" ${String(value || "") === v ? "selected" : ""}>${l}</option>`).join("");
const splitList = (value) => [...new Set(String(value || "").split(/\s*[,;\n]\s*/).map((x) => x.trim()).filter(Boolean))];

const HOLD_TEXT = {
  consent_required: "Needs your consent",
  sign_in_required: "Sign in yourself",
  dry_run: "Ready for your review",
  safe_review_mode: "Ready for you to submit",
  seniority_conflict: "Above your level",
  seniority_review: "Senior title, check fit",
  role_mismatch: "Not an engineering role",
  role_type_mismatch: "Student or part-time role",
  sponsorship_conflict: "Does not sponsor",
  minimum_years_conflict: "Needs more years",
  requirements_unreadable: "Requirements unclear",
  insufficient_must_have_coverage: "Missing key requirements",
  unanswered_questions: "Questions need answers",
  interrupted_by_restart: "Run was interrupted",
  run_timed_out: "Run timed out",
  submission_unconfirmed: "Check if it was sent",
  resume_upload_failed: "Resume upload failed",
  application_form_not_reached: "Couldn't reach the application form",
  run_stopped: "Run stopped early",
  captcha_blocked: "CAPTCHA on page",
  work_authorization_unconfirmed: "Confirm work authorization",
  daily_cap_reached: "Daily Auto Apply limit reached",
  company_30d_cap_reached: "Company 30-day Auto Apply limit"
};

const PAGE_SIZE = 120;
const userLists = await readUserLists();

// Best match became the default sort. Filters saved before that still say "newest" only because it
// was the old default, so they move to best match once; a later choice of "newest" is kept.
function loadFilters() {
  const saved = local.get("filters", {});
  if (!local.get("sortDefaultV2", false)) {
    if (saved.sortBy === "newest") delete saved.sortBy;
    local.set("sortDefaultV2", true);
    local.set("filters", saved);
  }
  if (!local.get("relevantDefaultV1", false)) {
    saved.relevantOnly = true;
    local.set("relevantDefaultV1", true);
    local.set("filters", saved);
  }
  return { ...DEFAULT_FILTERS, ...saved };
}

const state = {
  route: "jobs",
  arg: null,
  feed: null,
  feedLoaded: false,
  loading: false,
  progress: null,
  feedError: "",
  extension: null,
  run: null,
  connected: false,
  // True until the first check for the extension settles, so the page says "Connecting…"
  // instead of "not connected" while the extension's bridge is still loading.
  connecting: true,
  filters: loadFilters(),
  agencyFilter: "working",
  sourcesFilter: "all",
  sourcesQuery: "",
  filtersExpanded: false,
  savedFilters: local.get("savedFilters", []),
  savedJobs: local.get("savedJobs", []),
  hiddenCompanies: userLists.hiddenCompanies || [],
  filtersOpen: false,
  filterGroupsOpen: new Set(["sortBy"]),
  manualApplied: userLists.manualApplied || [],
  hiddenIds: new Set(userLists.hiddenIds || []),
  customSources: userLists.customSources || [],
  newJobIds: new Set(),
  launching: new Map(),
  exitingJobs: new Map(),
  sessionAppliedIds: new Set(),
  batchApplying: false,
  batchStopped: false,
  selectedId: null,
  mobileDetailOpen: false,
  detailTab: "overview",
  resumeTab: "list",
  profileTab: "resume",
  savedEditor: null, // edits to the saved experience/education/skills, not yet written
  importEditor: null, // a read resume waiting for review
  importBusy: false,
  importError: "",
  gmailTest: null, // last "Test Gmail reader" result for the Portal logins tab
  gmailTesting: false,
  tailorDraft: { company: "", title: "", description: "", busy: false, result: null, error: "" },
  coverDraft: { company: "", title: "", description: "", tone: "Concise & Technical", busy: false, text: "", record: null, error: "" },
  prepDraft: { company: "", title: "", description: "", busy: false, result: null, error: "" },
  diagnostics: [],
  aiAnswerLog: null,
  checked: new Set(),
  trackerTab: "All",
  appsPage: 1,
  dashPerPage: 12,
  trackerPerPage: 25,
  trackerQuery: "",
  trackerView: local.get("trackerView", "list"),
  expanded: new Set(),
  detailLoading: false,
  detailError: "",
  visible: PAGE_SIZE,
  scores: new Map()
};

const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value = "") => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (count, word) => `${Number(count).toLocaleString()} ${word}${count === 1 ? "" : "s"}`;
const when = (value) => (value ? new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not yet");
const ago = (value) => {
  if (!value) return "";
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
};

// A run that filled the form and paused for the user's own Submit is waiting on them, not applying.
const REVIEW_HOLDS = new Set(["safe_review_mode", "dry_run"]);
function statusOf(app = {}) {
  const value = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (/applied|submitted|interview|offer|screen|assessment|final round|rejected/.test(value)) return "Submitted";
  if (/^filled$/i.test(String(app.status || "")) && REVIEW_HOLDS.has(app.holdReason)) return "Needs You";
  if (/skip/.test(value)) return "Skipped";
  if (/fail/.test(value)) return "Failed";
  if (/needs|held|hold|dry/.test(value)) return "Needs You";
  if (/flight|queued|tailor|filling|filled|started/.test(value)) return "In Flight";
  return "Saved";
}
const apps = () => state.extension?.applications || [];
function inFlightApplications() {
  return apps().filter((app) => statusOf(app) === "In Flight");
}
function liveInFlightCount() {
  const set = new Set(inFlightApplications().map((a) => canonicalJobUrl(a.url) || a.id));
  for (const id of [...state.launching.keys()]) {
    const job = findJob(id);
    // A launch stops counting once the extension's record has moved past it (finished, held or failed).
    if (job && !launchPending(job, appFor(job))) continue;
    set.add(canonicalJobUrl(job?.url) || id);
  }
  return set.size;
}
const profile = () => state.extension?.profile || null;
const evidenceStub = () => ({ experienceSummary: { totalYearsText: profile()?.personal?.yearsOfExperienceRange || "" } });
const exclusionCtx = () => ({ applications: apps(), manualApplied: state.manualApplied, hiddenIds: state.hiddenIds, hiddenCompanies: state.hiddenCompanies });

function saveLists() {
  return writeUserLists({
    manualApplied: state.manualApplied,
    hiddenIds: [...state.hiddenIds],
    hiddenCompanies: state.hiddenCompanies,
    customSources: state.customSources
  });
}

function secondaryFilterCount() {
  let n = 0;
  if (state.filters.experienceRange !== "ALL") n++;
  if (state.filters.sponsorship !== "ALL") n++;
  if (state.filters.platform !== "ALL") n++;
  return n;
}

// Filters the shared pipeline does not handle: search scope, excluded words, companies, locations and role groups.
function extraFilters(job, f = {}) {
  const query = String(f.query || "").trim().toLowerCase();
  if (query) {
    const hay = f.scope === "company" ? job.company : f.scope === "anywhere" ? `${job.title} ${job.company} ${job.location} ${job.description || ""}` : `${job.title} ${job.company}`;
    if (!hay.toLowerCase().includes(query)) return false;
  }
  const text = `${job.title} ${job.company} ${job.location}`.toLowerCase();
  if ((f.exclude || []).some((word) => text.includes(word.toLowerCase()))) return false;
  if ((f.companies || []).length && !f.companies.includes(job.company)) return false;
  if ((f.roles || []).length && !f.roles.some((role) => ROLE_GROUPS[role]?.test(job.title))) return false;
  if ((f.locations || []).length && !f.locations.some((loc) => matchesLocation(job, loc))) return false;
  return true;
}

const IRRELEVANT_BLOCKER_RE = /above the verified experience level|not an engineering role|student, intern|does not sponsor|citizenship or clearance|security clearance|requires a PhD|requires \d+\+ years|speaker, and your profile doesn't list|Dealbreaker detected/i;
function isIrrelevantJob(job) {
  if (job?.match?.roleFit?.matched === false) return true;
  return (job?.match?.blockers || []).some((b) => IRRELEVANT_BLOCKER_RE.test(String(b || "")));
}

function rankWithStats(filters = {}, limit = 25000) {
  const exclIdx = createExclusionIndex(exclusionCtx());
  const base = queryJobs(state.feed, { ...filters, query: "", limit, skipScoring: true }, profile() || {}, evidenceStub()).filter((job) => extraFilters(job, filters)).map((job) => {
    const match = state.scores.get(job.id);
    const merged = match ? { ...job, match: { ...match, blockers: [...new Set([...job.match.blockers, ...(match.blockers || [])])] }, matchScore: match.score } : job;
    const excl = isJobExcluded(merged, exclIdx);
    return { ...merged, exclusion: excl };
  });

  const savedSet = filters.onlySaved ? new Set(state.savedJobs) : null;
  let hiddenAppliedCount = 0;
  const filtered = base.filter((job) => {
    if (state.exitingJobs.has(job.id) && !filters.excludeInProgress) return true;
    const isLaunching = state.launching.has(job.id) || state.sessionAppliedIds.has(job.id);
    if (job.exclusion.excluded || isLaunching) {
      hiddenAppliedCount += 1;
      if (filters.hideApplied !== false) return false;
    }
    if (filters.hideBlocked && job.match.blockers.length > 0) return false;
    if (filters.relevantOnly !== false && isIrrelevantJob(job)) return false;
    if (Number(filters.minMatch) > 0 && (!Number.isFinite(job.matchScore) || job.matchScore < Number(filters.minMatch))) return false;
    if (savedSet && !savedSet.has(job.id)) return false;
    if (filters.onlyNew && !state.newJobIds.has(job.id)) return false;
    return true;
  });

  const sortBy = filters.sortBy || "match";
  if (sortBy === "newest") {
    filtered.sort(
      (a, b) =>
        Number(a.match.blockers.length > 0) - Number(b.match.blockers.length > 0) ||
        (a.postedAt.ageHours ?? 1e9) - (b.postedAt.ageHours ?? 1e9) ||
        (b.matchScore ?? -1) - (a.matchScore ?? -1)
    );
  } else if (sortBy === "pay") {
    // Jobs that list pay come first, highest first; the rest keep best-match order.
    filtered.sort((a, b) => payValue(b) - payValue(a) || (b.matchScore ?? -1) - (a.matchScore ?? -1));
  } else if (sortBy === "exp_low" || sortBy === "exp_high") {
    // Jobs that state a minimum number of years come first; unlisted ones go last.
    const years = (job) => (job.minimumYears === null || job.minimumYears === undefined ? null : Number(job.minimumYears));
    const dir = sortBy === "exp_low" ? 1 : -1;
    filtered.sort((a, b) => {
      const ya = years(a);
      const yb = years(b);
      if (ya === null || yb === null) return Number(ya === null) - Number(yb === null) || (b.matchScore ?? -1) - (a.matchScore ?? -1);
      return dir * (ya - yb) || (b.matchScore ?? -1) - (a.matchScore ?? -1);
    });
  } else if (sortBy === "match") {
    // Fresh postings first among equal matches, and no single company fills the page.
    return { jobs: bestMatchOrder(filtered), hiddenAppliedCount };
  }
  return { jobs: filtered, hiddenAppliedCount };
}

const allJobsWithStats = () => rankWithStats(state.filters);
// Top matches are only strong ones (65%+, the same line Tsenta draws). A short list beats filling
// the row with weak or unscored jobs.
const STRONG_MATCH = 65;
const dashboardCandidates = () => rankWithStats({ ...state.filters, hideApplied: true, hideBlocked: true, sortBy: "match" }, 400).jobs;
const dashboardTop = () => dashboardCandidates().filter((job) => Number.isFinite(job.matchScore) && job.matchScore >= STRONG_MATCH).slice(0, 5);
function topRowFallback() {
  if (state.loading) return skeleton(5, "skeleton topcard");
  const candidates = dashboardCandidates();
  if (!candidates.length) return emptyFilters();
  const scored = candidates.filter((job) => Number.isFinite(job.matchScore));
  const best = scored.length ? Math.max(...scored.map((job) => job.matchScore)) : null;
  return empty("No strong matches right now", `${plural(candidates.length, "job")} fit your filters${best !== null ? `, but the best scores ${best}%` : " but aren't scored yet"}. Strong matches are ${STRONG_MATCH}% or more.`, `<div class="detail-actions center"><a class="btn primary" href="#/jobs">Browse all jobs</a>${pullJobsButton()}</div>`);
}
let cachedFeedJobsRef = null;
let cachedFeedIndex = { byId: new Map(), companies: [] };
function feedIndex() {
  const jobs = state.feed?.jobs || [];
  if (jobs === cachedFeedJobsRef) return cachedFeedIndex;
  const byId = new Map();
  const companySet = new Set();
  for (const job of jobs) {
    if (job?.id) byId.set(job.id, job);
    if (job?.company) companySet.add(job.company);
  }
  cachedFeedJobsRef = jobs;
  cachedFeedIndex = { byId, companies: [...companySet].sort() };
  return cachedFeedIndex;
}
const findJob = (id) => feedIndex().byId.get(id);
function scoredJob(job) {
  if (!job) return null;
  const base = queryJobs({ jobs: [job] }, { limit: 1, skipScoring: true }, profile() || {}, evidenceStub())[0] || job;
  const match = state.scores.get(base.id);
  const merged = match ? { ...base, match: { ...match, blockers: [...new Set([...(base.match?.blockers || []), ...(match.blockers || [])])] }, matchScore: match.score } : base;
  return { ...merged, exclusion: isJobExcluded(merged, exclusionCtx()) };
}
const appFor = (job) => findTrackedApplication(job, apps());

function hue(text = "") {
  let hash = 0;
  for (const char of String(text)) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}
function avatar(name = "?", size = "md") {
  const initials = String(name).replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  return `<span class="avatar ${size}" style="--h:${hue(name)}" aria-hidden="true">${esc(initials)}</span>`;
}
function ring(score, size = 42, label = "") {
  if (!Number.isFinite(score)) return `<span class="ring empty" style="--s:${size}px" title="Not scored yet"><span>–</span></span>`;
  const tone = score >= 75 ? "ok" : score >= 50 ? "warn" : "danger";
  return `<span class="ring ${tone}${label ? " labelled" : ""}" style="--s:${size}px;--p:${score}" title="${score}% evidence match"><span>${score}%${label ? `<small>${esc(label)}</small>` : ""}</span></span>`;
}
function badge(text, tone = "neutral", title = "") {
  return `<span class="badge ${tone}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
}
function appLiveActivity(app) {
  if (!app) return { stepLabel: "", detail: "", stage: "", isLive: false };
  const run = state.run;
  const appCanon = app.url ? canonicalJobUrl(app.url) : "";
  const runCanon = run?.url ? canonicalJobUrl(run.url) : "";
  const isLive = Boolean(
    run?.running &&
    ((run.applicationId && run.applicationId === app.id) || (appCanon && runCanon && appCanon === runCanon))
  );
  return {
    isLive,
    stage: (isLive && run?.stage) || app.pipelineStage || "",
    stepLabel: (isLive && run?.stepLabel) || app.stepLabel || "",
    detail: (isLive && run?.detail) || app.detail || ""
  };
}
function pill(status) {
  const tone = { "Needs You": "warn", "In Flight": "ok", Submitted: "ok", Failed: "danger", Skipped: "neutral", Saved: "neutral" }[status];
  return `<span class="pill ${tone}">${status === "In Flight" ? '<i class="spin-dot"></i>' : "<i></i>"}${esc(status)}</span>`;
}
function sponsorshipBadge(job) {
  if (job.sponsorship.status === "unknown") return "";
  const tone = { sponsors: "ok", does_not_sponsor: "danger", citizenship_or_clearance: "danger" }[job.sponsorship.status] || "neutral";
  return badge(job.sponsorship.label, tone, job.sponsorship.evidence || "Sponsorship info");
}
function empty(title, body, action = "") {
  return `<div class="empty"><div class="empty-mark">${icon("logo", 22)}</div><h3>${esc(title)}</h3><p>${esc(body)}</p>${action}</div>`;
}
function section(title, body, extra = "") {
  return `<section class="panel"><div class="panel-head"><h2>${esc(title)}</h2>${extra}</div>${body}</section>`;
}
function listItems(items, fallback, tone = "") {
  return items?.length ? `<ul class="check-list ${tone}">${items.map((item) => `<li>${icon(tone === "bad" ? "alert" : "check", 14)}<span>${esc(item)}</span></li>`).join("")}</ul>` : `<p class="caption">${esc(fallback)}</p>`;
}
function connectNote() {
  if (state.connected) return "";
  if (state.connecting) return `<div class="notice info connecting" role="status"><i class="spin-dot" aria-hidden="true"></i><div><strong>Connecting to the extension…</strong> Your tracker and applications appear in a moment.</div></div>`;
  return `<div class="notice">${icon("alert")}<div><strong>Extension not connected.</strong> Live jobs still work. Load the Jobify extension in Chrome to sync your tracker and prepare applications.</div></div>`;
}
// A board's bot check (for example Cloudflare's challenge) is not an outage: Jobify never tries
// to get past one, keeps that board's last jobs, and reads it again on the next refresh.
const isBlocked = (item) => item.status === "failed" && item.lastError?.type === "bot_check";
function sourceErrorText(item) {
  if (!item.lastError) return "None";
  if (isBlocked(item)) return "The board's bot check blocked this read. Jobify does not get around bot checks; it keeps the last jobs and tries again next refresh.";
  if (item.source === "usajobs" && [401, 403].includes(item.lastError.httpStatus)) return "USAJobs refused the key. Check the key and the email you registered with in Settings, Job sources.";
  return `${item.lastError.type}: ${item.lastError.message}`;
}
function feedBanner() {
  const health = state.feed?.health || [];
  const failed = health.filter((item) => item.status === "failed" && !isBlocked(item));
  const blocked = health.filter(isBlocked);
  if (state.feedError) return `<div class="notice danger">${icon("alert")}<div><strong>Jobs could not refresh.</strong> ${esc(state.feedError)}</div><button class="btn small" data-action="refresh">Try again</button></div>`;
  if (!failed.length && !blocked.length) return "";
  // While a refresh runs, the last check's failures are out of date: the progress bar shows the new one.
  if (state.loading) return "";
  const parts = [];
  if (failed.length) parts.push(`<strong>${plural(failed.length, "source")} failed.</strong> ${esc(failed.slice(0, 3).map((item) => item.company).join(", "))}.`);
  if (blocked.length) parts.push(`<strong>${plural(blocked.length, "board")} blocked by a bot check.</strong> ${esc(blocked.slice(0, 3).map((item) => item.company).join(", "))}.`);
  const when = state.feed?.fetchedAt ? ` At the last check, ${ago(state.feed.fetchedAt)}.` : "";
  return `<div class="notice">${icon("alert")}<div>${parts.join(" ")} Older jobs from those sources are marked stale.${esc(when)}</div><a class="btn small" href="#/sources">Details</a></div>`;
}
function progressBar() {
  if (!state.loading) return "";
  const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
  const { completed = 0, total = totalSources } = state.progress || {};
  return `<div class="progress" role="progressbar" aria-label="Loading job sources" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}"><span style="width:${Math.round((completed / Math.max(1, total)) * 100)}%"></span></div><p class="caption progress-caption">Checked ${completed} of ${total} live company boards</p>`;
}
function skeleton(count = 5, cls = "skeleton") {
  return `<div class="skeleton-list ${cls === "skeleton" ? "" : "grid"}" aria-hidden="true">${Array.from({ length: count }, () => `<div class="${cls}"></div>`).join("")}</div>`;
}
const PORTAL_STATUS = {
  signed_in: ["Signed in", "ok", "Nothing. Jobify can apply here."],
  account_created: ["Account created", "ok", "Nothing, unless the site emails you a link to confirm."],
  guest: ["No login needed", "info", "Nothing. This site takes guest applications."],
  verify_email: ["Confirm your email", "warn", "Open the confirmation email from this site, then run the job again."],
  sign_in_attempted: ["Sign-in not confirmed", "warn", "Open the site and sign in once yourself. Chrome remembers it."],
  needs_password: ["Password needed", "warn", "Save a portal password in Profile → Portal logins."],
  needs_approval: ["Site not approved", "warn", "Open the site, then click Login in the Jobify drawer to approve it for your password."],
  needs_consent: ["Terms need you", "warn", "Open the site and accept its sign-up or privacy terms yourself."],
  needs_sign_in: ["Sign in yourself", "warn", "This site uses Google, Microsoft or another sign-in provider. Sign in there yourself, then retry the run."],
  captcha: ["CAPTCHA", "danger", "Open the site and sign in yourself. Jobify never solves CAPTCHAs."]
};

function portalRow(row) {
  const [label, tone, todo] = PORTAL_STATUS[row.status] || ["Unknown", "info", "Run a job on this site again."];
  const pw = row.hasSitePassword ? `<small class="caption">Site password saved</small>` : "";
  const open = /^https:\/\//.test(row.lastUrl || "") ? `<a class="btn small" href="${esc(row.lastUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)}Open site<span class="sr-only"> for ${esc(row.host)}</span></a>` : "";
  return `<tr><td><strong>${esc((row.companies || []).join(", ") || row.host)}</strong><small class="caption">${esc(row.host)}</small></td><td>${esc(row.ats || "")}</td><td><span class="badge ${tone}">${label}</span>${pw}</td><td>${esc(todo)}</td><td>${esc(ago(row.lastEventAt))}</td><td><div class="row-actions">${open}<button class="btn small ghosted" data-forget-portal="${esc(row.host)}" aria-label="Forget ${esc(row.host)}">Forget</button></div></td></tr>`;
}

function pageHead(title, description, actions = "", descId = "") {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p${descId ? ` id="${esc(descId)}"` : ""}>${esc(description)}</p></div>${actions ? `<div class="head-actions">${actions}</div>` : ""}</div>`;
}
// One saved answer: read view, plus an inline editor. Edits keep the id, so the same entry is updated.
function savedAnswerItem(sa) {
  const canEdit = state.connected && canUse("JOBIFY_WEB_UPSERT_SAVED_ANSWER");
  const canDelete = state.connected && canUse("JOBIFY_WEB_DELETE_SAVED_ANSWER");
  const used = sa.userConfirmed === true || !String(sa.id || "").startsWith("sa_");
  return `<article class="sa-item"><div class="sa-body"><strong>${esc(sa.questionLabel || "Question")}</strong><p class="caption">${esc(sa.answer || "")}</p>${used ? "" : `<small class="caption">Not confirmed yet, so forms don't use it. Edit and save to confirm.</small>`}
    ${canEdit ? `<details class="sa-edit"><summary>Edit</summary><form class="stack-sm" data-save-field-answer><input type="hidden" name="id" value="${esc(sa.id)}"><label class="stack-label"><span>Question</span><input name="questionLabel" value="${esc(sa.questionLabel || "")}" required></label><label class="stack-label"><span>Answer</span><textarea name="answer" rows="3" required>${esc(sa.answer || "")}</textarea></label><div class="form-actions"><button class="btn small primary" type="submit" value="save">Save</button></div></form></details>` : ""}</div>
    ${canDelete ? `<button class="icon-btn ghost small" data-del-answer="${esc(sa.id)}" aria-label="Delete saved answer">${icon("trash", 15)}</button>` : ""}</article>`;
}

// What happened after submit. A submitted application with no reply for GHOSTED_DAYS counts as ghosted.
const GHOSTED_DAYS = 21;
function outcomeOf(app = {}) {
  if (statusOf(app) !== "Submitted") return "";
  const value = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (/offer/.test(value)) return "Offer";
  if (/reject/.test(value)) return "Rejected";
  if (/interview|screen|assessment|final round/.test(value)) return "Interviewing";
  const last = Date.parse(app.updatedAt || app.appliedAt || app.createdAt || "") || 0;
  return last && Date.now() - last > GHOSTED_DAYS * 86400000 ? "Ghosted" : "Waiting";
}

function pipelineSummary() {
  const submitted = apps().filter((app) => statusOf(app) === "Submitted");
  if (!submitted.length) return "";
  const counts = { Waiting: 0, Interviewing: 0, Offer: 0, Rejected: 0, Ghosted: 0 };
  for (const app of submitted) counts[outcomeOf(app)] += 1;
  const tone = { Waiting: "neutral", Interviewing: "ok", Offer: "ok", Rejected: "danger", Ghosted: "warn" };
  const pct = (n) => Math.round((n / submitted.length) * 100);
  const bar = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `<span class="funnel-seg ${tone[k]}" style="flex:${n}" title="${esc(k)}: ${n}"></span>`).join("");
  const legend = Object.entries(counts).map(([k, n]) => `<span class="funnel-key"><i class="funnel-dot ${tone[k]}"></i>${esc(k)} <strong>${n}</strong>${n ? ` <small>${pct(n)}%</small>` : ""}</span>`).join("");
  return `<section class="panel funnel"><div class="panel-head"><h2>Pipeline</h2><small class="caption">${plural(submitted.length, "submitted application")} · no reply in ${GHOSTED_DAYS} days counts as ghosted</small></div><div class="funnel-bar">${bar}</div><div class="funnel-legend">${legend}</div></section>`;
}

const CSV_COLUMNS = ["company", "role", "location", "status", "outcome", "url", "ats", "appliedAt", "updatedAt"];
function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function exportApplicationsCsv() {
  // Only job facts go out; no answers, credentials or resume content.
  const rows = apps().map((app) => [app.company, app.role, app.location, app.status, outcomeOf(app), app.url, app.ats, app.appliedAt || app.createdAt, app.updatedAt].map(csvCell).join(","));
  const blob = new Blob([[CSV_COLUMNS.join(","), ...rows].join("\n")], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `jobify-applications-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${plural(rows.length, "application")}`);
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

// Accepts our own export and common tracker exports: needs a company and a role (or title) column.
async function importApplicationsCsv(file) {
  const rows = parseCsv(await file.text());
  if (rows.length < 2) throw new Error("That CSV has no rows.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const at = { company: col("company", "company name", "employer"), role: col("role", "title", "job title", "position"), location: col("location"), status: col("status", "stage"), url: col("url", "link", "job url", "job link") };
  if (at.company < 0 || at.role < 0) throw new Error("The CSV needs a company column and a role or title column.");
  const allowed = new Set(APP_STAGES);
  let added = 0, skipped = 0;
  const known = [...apps()];
  for (const r of rows.slice(1).slice(0, 2000)) {
    const get = (k) => (at[k] >= 0 ? String(r[at[k]] || "").trim() : "");
    const company = get("company"), role = get("role"), url = get("url");
    if (!company || !role) { skipped += 1; continue; }
    if (findTrackedApplication({ company, title: role, url }, known)) { skipped += 1; continue; }
    known.push({ company, role, url });
    const rawStatus = get("status");
    const status = [...allowed].find((s) => s.toLowerCase() === rawStatus.toLowerCase()) || "Applied";
    const resp = await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", { application: { company, role, url: /^https?:\/\//i.test(url) ? url : "", location: get("location"), status, pipelineStage: status === "Skipped" ? "skipped" : status === "Bookmarked" ? "bookmarked" : "submitted", stepLabel: "Imported from CSV" } });
    if (resp?.ok === false) skipped += 1; else added += 1;
  }
  await syncExtension();
  toast(`Imported ${plural(added, "application")}${skipped ? ` · ${skipped} skipped (duplicates or missing fields)` : ""}`);
}

// Filters that follow from the profile: an experience cap a little above the user's years, and
// hiding jobs that rule out visa holders when the profile says sponsorship is needed.
function profileFilters() {
  const p = profile();
  if (!p) return null;
  const patch = {};
  const years = Number(p.personal?.totalYearsNumeric ?? String(p.personal?.yearsOfExperienceRange || "").match(/\d+(\.\d+)?/)?.[0]);
  if (Number.isFinite(years) && years >= 0) patch.experienceRange = years <= 1 ? "0-1" : years <= 3 ? "2-3" : years <= 6 ? "4-6" : "ALL";
  if (/^(yes|true)$/i.test(String(p.workAuthAndEEO?.requireSponsorship ?? "").trim())) patch.sponsorship = "not_blocked";
  return Object.keys(patch).length ? patch : null;
}

// "one at a time" or "2 at a time", from Settings → Applications at once.
function runsAtOnceText() {
  const n = parallelRunsFrom(state.extension?.settings || {});
  return n === 1 ? "one at a time" : `${n} at a time`;
}

// Every held job opens a window here: its questions when it has some, otherwise what happened
// and the choices for it (run again, it was sent, finish it yourself, skip), never just a link.
function canAnswerApp(app) {
  return statusOf(app) === "Needs You" && canUse("JOBIFY_WEB_ANSWER_NEEDS_YOU");
}

// What each kind of hold means, in plain words, for the options window.
const HOLD_HELP = {
  submission_unconfirmed: "Jobify clicked Submit but never saw the site confirm it. Check the site or your email, then say what happened. Jobify won't submit this job again until you do, so it can't apply twice.",
  resume_upload_failed: "The site didn't take the resume file, so Jobify stopped before submitting. Run it again, or open the tab, attach the resume yourself and submit.",
  application_form_not_reached: "Jobify couldn't get to the application form, so nothing was sent. Open the job, click Apply there, then run it again.",
  consent_required: "The page asks you to accept an agreement or privacy notice. Jobify never accepts these for you. Open the tab to read and accept it, then run the job again.",
  sign_in_required: "The site wants you to sign in. Sign in yourself in the tab, then run the job again.",
  unsupported_ats_form: "Jobify can't fill this site's form yet. Open it and apply yourself, then mark it as applied.",
  aggregator_listing: "This is a job-board listing, not the employer's own form. Open it, follow the employer's apply link and apply there.",
  captcha_blocked: "The page shows a CAPTCHA. Jobify never solves these. Solve it and submit in the tab yourself.",
  safe_review_mode: "Jobify filled the form and stopped before Submit, as Safe Review Mode asks. If the tab is still open, check it and press Submit yourself. If you closed it, run the job again.",
  dry_run: "Jobify filled the form and stopped before Submit because dry run is on. Check the tab and press Submit yourself, or run it again.",
  run_timed_out: "This run stopped making progress, and nothing was sent.",
  run_stopped: "This run ended early, and nothing was sent.",
  interrupted_by_restart: "The browser restarted Jobify during this run, and nothing was sent.",
  daily_cap_reached: "Background Auto Apply paused because it hit its daily limit. Click Run again to apply manually right away, or raise the Daily Auto Apply limit in Settings.",
  company_30d_cap_reached: "Background Auto Apply skipped this because you already reached the 30-day same-company limit. Click Run again to apply manually if you want this role too."
};

function holdOptionsHtml(app) {
  const id = esc(app.id);
  const help = HOLD_HELP[app.holdReason] || app.detail || "This job is waiting on something Jobify can't do by itself.";
  const extra = app.detail && HOLD_HELP[app.holdReason] && app.detail !== help ? `<p class="caption">${esc(app.detail)}</p>` : "";
  const canRun = Boolean(app.url) && canUse("JOBIFY_WEB_AUTO_APPLY");
  const openBtn = app.workerTabId || app.url ? `<button class="btn" type="button" data-close-modal data-open-app-tab="${id}" data-app-url="${esc(app.url || "")}">${icon("external", 14)}${app.workerTabOpen ? "Open live tab" : "Open the job"}</button>` : "";
  const buttons = app.holdReason === "submission_unconfirmed"
    ? [openBtn,
      canUse("JOBIFY_WEB_RESOLVE_SUBMISSION") ? `<button class="btn" type="button" data-resolve-sent="${id}" data-outcome="submitted">${icon("check", 14)}It was submitted</button>` : "",
      canUse("JOBIFY_WEB_RESOLVE_SUBMISSION") ? `<button class="btn primary" type="button" data-resolve-sent="${id}" data-outcome="not_submitted">${icon("play", 14)}It wasn't sent · run again</button>` : ""]
    : [openBtn,
      canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn" type="button" data-finished-app="${id}">${icon("check", 14)}I applied myself</button>` : "",
      canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn ghost" type="button" data-close-modal data-skip-app="${id}">Skip job</button>` : "",
      canRun ? `<button class="btn primary" type="button" data-close-modal data-retry-app="${id}">${icon("play", 14)}Run again</button>` : ""];
  return `<div class="answer-head">${avatar(app.company, "sm")}<div><strong>${esc(app.role || "Application")}</strong><small>${esc(app.company || "")}</small></div></div>
    <div class="answer-card"><h2>${icon("alert", 16)}${esc(holdLabel(app) || "Needs you")}</h2><p class="caption">${esc(help)}</p>${extra}
    <div class="modal-actions hold-options"><button class="btn" type="button" data-close-modal>Close</button>${buttons.filter(Boolean).join("")}</div></div>`;
}

// "It was submitted" / "It wasn't sent": clears the may-have-been-sent lock with the user's answer.
async function resolveSubmission(appId, outcome) {
  const res = await extensionRequest("JOBIFY_WEB_RESOLVE_SUBMISSION", { applicationId: appId, outcome }, 9000);
  if (!res?.ok) throw new Error(res?.error || "Jobify couldn't save that.");
  $("#modal").close();
  if (outcome === "not_submitted") await retryApplication(appId);
  else {
    toast("Marked as submitted.");
    await syncExtension();
  }
}

// Top of the Tracker: which jobs are waiting on you and what each needs, one click to answer.
function needsYouBanner() {
  const waiting = apps().filter(canAnswerApp).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  if (!waiting.length) return "";
  const rows = waiting.slice(0, 4).map((app) => {
    const fields = answerableFields(app.errorFields);
    const names = fields.slice(0, 3).map((f) => String(f.label || "").replace(/\s*\*+\s*$/, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    const what = names.length ? `${names.map((n) => (n.length > 48 ? `${n.slice(0, 45)}…` : n)).join(" · ")}${fields.length > names.length ? ` +${fields.length - names.length} more` : ""}` : holdLabel(app) || "Open the form to see what it needs";
    return `<li class="needs-row">${avatar(app.company, "sm")}<span class="needs-text"><strong>${esc(app.company || "Company")} · ${esc(app.role || "Application")}</strong><small>${esc(what)}</small></span><button class="btn small dark" data-answer-app="${esc(app.id)}">${icon("review", 13)}${fields.length ? `Answer ${fields.length}` : "See options"}</button></li>`;
  }).join("");
  return `<section class="panel needs-you-panel" aria-label="Applications that need you"><div class="needs-head">${icon("alert", 16)}<strong>${plural(waiting.length, "application")} ${waiting.length === 1 ? "needs" : "need"} you</strong><span class="caption">Answer the questions, or open each one to choose what happens next.</span>${answerAllGroups().groups.length > 1 && waiting.length > 1 ? `<button class="btn small primary" data-action="answer-all">${icon("review", 13)}Answer all</button>` : ""}</div><ul class="needs-list">${rows}</ul>${waiting.length > 4 ? `<p class="caption">${waiting.length - 4} more below, marked Needs you.</p>` : ""}</section>`;
}

// Today at a glance: what was sent, what is waiting on you and why, and how long a run takes.
function todayPanel() {
  if (!state.connected || !apps().length) return "";
  const s = applicationStats(apps(), { holdText: HOLD_TEXT });
  const why = s.topReasons.map((r) => `${r.label} ${r.count}`).join(" · ");
  const tiles = [
    [`Sent today`, s.submittedToday, `${s.submittedWeek} this week`, "ok", "#/tracker"],
    [`Need you`, s.needsYou, why || "Nothing waiting", s.needsYou ? "warn" : "ok", "#/tracker"],
    [`Applying now`, s.inFlight, `${s.startedToday} started today`, "info", "#/tracker"],
    [`Typical run`, s.medianRunMinutes === null ? "–" : `${s.medianRunMinutes} min`, s.runsMeasured ? `Middle of ${plural(s.runsMeasured, "run")} this week${s.sentShareWeek === null ? "" : `, ${s.sentShareWeek}% sent`}` : "No finished runs this week", "info", "#/tracker"]
  ];
  return `<section class="kpis today-kpis" aria-label="Today">${tiles.map(([label, value, note, tone, href]) => `<a class="kpi ${tone}" href="${href}"><span>${esc(label)}</span><strong>${esc(String(value))}</strong><small>${esc(note)}</small></a>`).join("")}</section>`;
}

function holdLabel(app) {
  // A sent application has nothing left to hold it; an old pause note must not show on it.
  if (statusOf(app) === "Submitted") return "";
  return questionsLabel(app) || HOLD_TEXT[app.holdReason] || (app.holdReason ? String(app.holdReason).replace(/_/g, " ") : "");
}

// "Needs you: Work authorization" or "Needs you: 3 answers": names what the form is waiting for.
function questionsLabel(app) {
  if (statusOf(app) !== "Needs You") return "";
  const fields = answerableFields(app.errorFields);
  const consents = (app.consentItems || []).length;
  if (!fields.length) return consents ? `Needs you: ${consents === 1 ? "a consent" : `${consents} consents`}` : "";
  if (fields.length > 1) return `Needs you: ${fields.length} answers`;
  const label = String(fields[0].label || "").replace(/\s*\*+\s*$/, "").replace(/\s+/g, " ").trim();
  return label ? `Needs you: ${label.length > 60 ? `${label.slice(0, 57)}…` : label}` : "Needs you: 1 answer";
}

// The card's main button follows the job's tracked application: Apply -> In flight -> Needs you / Applied.
// A job launched from this page counts as in flight until the extension's record moves past that launch.
const LAUNCH_GRACE_MS = 5 * 60 * 1000;
function launchPending(job, tracked) {
  const at = state.launching.get(job.id);
  if (!at) return false;
  const updated = Date.parse(tracked?.updatedAt || tracked?.createdAt || "") || 0;
  if (Date.now() - at > LAUNCH_GRACE_MS || updated >= at) { state.launching.delete(job.id); return false; }
  return true;
}
function applyButton(job, tracked, excl, blocker, autoNow) {
  const label = `${esc(job.title)} at ${esc(job.company)}`;
  if (state.exitingJobs.has(job.id)) {
    return `<span class="btn small state-btn ok in-flight-btn" aria-label="Application started for ${label}">${icon("check", 14)}Started</span>`;
  }
  const status = tracked ? statusOf(tracked) : "";
  if (status === "Submitted" || excl.reason === "applied") return `<span class="btn small state-btn ok" aria-label="Applied to ${label}">${icon("check", 14)}Applied</span>`;
  if (status === "In Flight" || launchPending(job, tracked)) {
    const stepText = appLiveActivity(tracked).stepLabel || "Preparing application...";
    return `<span class="btn small state-btn ok in-flight-btn" aria-label="${label} is in flight" title="${esc(stepText)}"><i class="spin-dot" aria-hidden="true"></i>In flight</span>`;
  }
  if (status === "Needs You") return `<a class="btn small state-btn warn" href="#/review/${encodeURIComponent(job.id)}" title="${esc(holdLabel(tracked) || "Waiting on you before final submit")}">${icon("alert", 14)}Needs you</a>`;
  if (needsOwnSignIn(job)) return `<a class="btn small" href="${esc(job.url)}" target="_blank" rel="noopener noreferrer" title="Amazon applications need your own amazon.jobs sign-in with a code sent by email, so Jobify opens the posting for you">Open on Amazon</a>`;
  if (isAggregatorJob(job)) return `<a class="btn small" href="${esc(job.url)}" target="_blank" rel="noopener noreferrer" title="Listed on ${esc(job.ats || job.source)}: apply on the posting itself">Open posting</a>`;
  const retry = status === "Failed";
  const title = blocker || (state.connected ? (autoNow ? "Auto-apply with every check" : "Prepare in dry run") : "Connect the extension first");
  return `<button class="btn small dark apply-cta" data-prepare="${esc(job.id)}" ${blocker || !state.connected ? "disabled" : ""} title="${esc(title)}">${retry ? "Retry" : "Apply"}</button>`;
}

function jobCard(job) {
  const saved = state.savedJobs.includes(job.id);
  const tracked = appFor(job);
  const exitState = state.exitingJobs.get(job.id);
  const status = exitState ? "In Flight" : tracked ? statusOf(tracked) : launchPending(job, tracked) ? "In Flight" : "";
  const activity = appLiveActivity(tracked);
  const isNew = state.newJobIds.has(job.id);
  const excl = job.exclusion || isJobExcluded(job, exclusionCtx());
  const blocker = job.match?.blockers?.[0];
  const skills = [...(job.match?.matched || []), ...(job.match?.gaps || [])].slice(0, 5);
  const places = String(job.location || "").split(/[•;|]/).map((x) => x.trim()).filter(Boolean);
  const where = places[0] || "Location not listed";
  const autoNow = canAutoSubmitNow();
  const cardStateClass = exitState
    ? ` card-apply-started${exitState.phase === "swipe" ? " card-swipe-out" : ""}`
    : status === "In Flight"
    ? " in-flight-card"
    : (status === "Submitted" || excl.reason === "applied")
    ? " applied-card"
    : "";
  const exitBanner = exitState
    ? `<div class="apply-started-banner" role="status">${icon("check", 14)}<span>Application started · Moving to In Flight</span></div>`
    : "";
  const statusLine = status === "In Flight"
    ? `${sponsorshipBadge(job)}${pill("In Flight")}<span class="live-step-inline">${esc(activity.stepLabel || "Starting application...")}</span>`
    : excl.reason === "applied" || status === "Submitted"
    ? `${sponsorshipBadge(job)}${pill("Submitted")}${activity.stepLabel ? `<span class="live-step-inline">${esc(activity.stepLabel)}</span>` : ""}`
    : `${sponsorshipBadge(job)}${excl.excluded && excl.reason !== "in_progress" ? badge(excl.reason === "skipped" ? "Skipped" : "Hidden", "warn") : status ? pill(status) : ""}${job.staleSince ? badge("Stale", "warn") : ""}`;
  return `<article class="jcard${cardStateClass}" style="--h:${hue(job.company)}" data-job="${esc(job.id)}" data-card-open="${esc(job.id)}">
    <div class="jcard-body">
      ${exitBanner}
      <div class="jcard-top"><div class="jcard-meta"><span class="where"><span class="where-text">${esc(where)}</span>${places.length > 1 ? `<em class="more">+${places.length - 1}</em>` : ""}</span><span class="when">${job.compensation ? `<em class="mode pay">${esc(job.compensation.text)}</em>` : ""}${job.workMode !== "Unknown" ? `<em class="mode">${esc(job.workMode)}</em>` : ""}${isNew ? '<em class="mode new">New</em>' : ""}${esc(job.postedAt.label.replace(/^Posted /, ""))}</span></div>${ring(job.matchScore, 58, "match")}</div>
      <h3><button class="jtitle" data-open="${esc(job.id)}">${esc(job.title)}</button></h3>
      ${skills.length ? `<div class="skill-row">${skills.map((skill) => `<span class="skill">${esc(skill)}</span>`).join("")}</div>` : ""}
      ${blocker ? `<p class="jblock">${icon("alert", 13)}${esc(blocker)}</p>` : `<p class="jstatus">${statusLine}</p>`}
      <div class="jcard-tools"><button data-save="${esc(job.id)}" aria-pressed="${saved}">${icon("bookmark", 14)}${saved ? "Saved" : "Save"}</button><button data-open="${esc(job.id)}">${icon("review", 14)}Details</button></div>
    </div>
    <div class="jcard-foot">${avatar(job.company, "sm")}<strong>${esc(job.company)}</strong><span class="spacer"></span><a class="icon-btn small open-post" href="${esc(job.url)}" target="_blank" rel="noreferrer" aria-label="Open the original ${esc(job.company)} posting" title="Open original posting">${icon("external", 15)}</a><button class="btn small ghosted" data-hide-job="${esc(job.id)}" ${exitState ? "disabled" : ""}>Pass</button>${applyButton(job, tracked, excl, blocker, autoNow)}</div>
  </article>`;
}

// Dashboard "Top job matches" card: where and when, the match ring, a large title, then the
// company with Pass and the main action. The whole card opens the job's details.
function topMatchCard(job) {
  const tracked = appFor(job);
  const exitState = state.exitingJobs.get(job.id);
  const excl = job.exclusion || isJobExcluded(job, exclusionCtx());
  const blocker = job.match?.blockers?.[0];
  const places = String(job.location || "").split(/[•;|]/).map((x) => x.trim()).filter(Boolean);
  const sub = [job.workMode !== "Unknown" ? job.workMode : "", job.compensation?.text || job.ats || ""].filter(Boolean).join(" · ");
  const exitCls = exitState ? ` card-apply-started${exitState.phase === "swipe" ? " card-swipe-out" : ""}` : "";
  const exitBanner = exitState
    ? `<div class="apply-started-banner" role="status">${icon("check", 14)}<span>Application started · In flight</span></div>`
    : "";
  return `<article class="jcard topcard${exitCls}" style="--h:${hue(job.company)}" data-job="${esc(job.id)}" data-card-open="${esc(job.id)}" tabindex="0" aria-label="${esc(job.title)} at ${esc(job.company)}">
    <div class="tc-panel">
      ${exitBanner}
      <div class="tc-top"><div class="tc-meta"><span class="where"><span class="where-text">${esc(places[0] || "Location not listed")}</span>${places.length > 1 ? `<em class="more">+${places.length - 1}</em>` : ""}</span><span class="when">${esc(job.postedAt.label.replace(/^Posted /, ""))}</span></div>${ring(job.matchScore, 50, "match")}</div>
      <h3><button class="jtitle" data-open="${esc(job.id)}">${esc(job.title)}</button></h3>
      <div class="tc-foot">${avatar(job.company, "sm")}<span class="tc-co"><strong>${esc(job.company)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</span><button class="btn small pill-btn" data-hide-job="${esc(job.id)}" ${exitState ? "disabled" : ""}>Pass</button>${applyButton(job, tracked, excl, blocker, canAutoSubmitNow()).replace(">Open posting</a>", ">Open</a>")}</div>
    </div>
  </article>`;
}

function addLinkCard() {
  return `<article class="jcard addlink"><div class="jcard-body"><p class="where">Greenhouse, Lever, Ashby, Workday and more</p><h3 class="big">Add your own link</h3><p class="caption">Paste any job posting. Jobify runs the same checks as feed jobs.</p><form data-add-link><label class="sr-only" for="own-link">Job posting URL</label><input id="own-link" type="url" placeholder="https://…" required><button class="btn dark" ${state.connected ? "" : "disabled"}>${icon("play", 14)}Add</button></form></div></article>`;
}

function chip(key, label, active, body, count = 0) {
  return `<details class="fchip ${active ? "on" : ""}" data-chip="${key}"><summary>${esc(label)}${count ? `<b>${count}</b>` : ""}${active ? `<span class="x" data-clear-filter="${key}" role="button" tabindex="0" aria-label="Clear ${esc(label)}">${icon("close", 12)}</span>` : `<span class="caret" aria-hidden="true"></span>`}</summary><div class="fpop">${body}</div></details>`;
}
function filterBar() {
  const f = state.filters;
  const radios = (key, options) => options.map(([value, label]) => `<label class="opt"><input type="radio" name="${key}" value="${value}" data-chip-input ${String(f[key]) === value ? "checked" : ""}>${esc(label)}</label>`).join("");
  const checks = (key, options) => options.map((value) => `<label class="opt"><input type="checkbox" name="${key}" value="${esc(value)}" data-chip-input ${(f[key] || []).includes(value) ? "checked" : ""}>${esc(value)}</label>`).join("");
  const changed = (key) => (Array.isArray(DEFAULT_FILTERS[key]) ? (f[key] || []).length > 0 : String(f[key]) !== String(DEFAULT_FILTERS[key]));
  const anyActive = ["maxHoursAgo", "workMode", "sponsorship", "platform", "experienceRange", "degreeLevel", "minMatch", "exclude", "locations", "companies", "roles", "query"].some(changed) || f.relevantOnly === false;
  // Like Tsenta's bar: one search box, then the filters people change most. Everything else
  // (companies, role, source, excluded words, saved, other boards) lives in All filters.
  return `<div class="filterbar">
    <div class="searchbox"><select aria-label="Search in" data-scope>${[["title", "Title"], ["company", "Company"], ["anywhere", "Anywhere"]].map(([v, l]) => `<option value="${v}" ${f.scope === v ? "selected" : ""}>${l}</option>`).join("")}</select>${icon("search", 18)}<input id="job-search" value="${esc(f.query)}" placeholder="Search by title or keyword" aria-label="Search jobs">${f.query ? `<button type="button" class="search-clear" data-action="clear-search" aria-label="Clear search">${icon("close", 14)}</button>` : ""}</div>
    <div class="chips">
      ${chip("locations", "Where", changed("locations"), checks("locations", LOCATIONS), (f.locations || []).length)}
      ${chip("workMode", "Workplace", changed("workMode"), radios("workMode", [["ALL", "Any"], ["Remote", "Remote"], ["Hybrid", "Hybrid"], ["On-site", "On-site"]]))}
      ${chip("experienceRange", "Experience", changed("experienceRange"), radios("experienceRange", [["ALL", "Any"], ["0-1", "Up to 1 year"], ["2-3", "Up to 3 years"], ["4-6", "Up to 6 years"]]))}
      ${chip("degreeLevel", "Degree", changed("degreeLevel"), radios("degreeLevel", [["ALL", "Any"], ["Bachelor's", "Bachelor's"], ["Master's", "Master's"], ["PhD", "PhD"]]))}
      ${chip("maxHoursAgo", "Date posted", changed("maxHoursAgo"), radios("maxHoursAgo", [["0", "Any time"], ["24", "Past 24 hours"], ["72", "Past 3 days"], ["168", "Past week"], ["720", "Past month"]]))}
      <button class="fchip toggle ${f.relevantOnly !== false ? "on" : ""}" data-quick="relevantOnly" aria-pressed="${f.relevantOnly !== false}" title="Hide off-target roles and seniority, sponsorship, clearance, or dealbreaker blockers">${f.relevantOnly !== false ? icon("check", 13) : ""}Relevant only</button>
      <button class="fchip toggle ${f.sponsorship === "not_blocked" ? "on" : ""}" data-toggle-visa aria-pressed="${f.sponsorship === "not_blocked"}">${f.sponsorship === "not_blocked" ? icon("check", 13) : ""}Open to visa holders</button>
      <button class="fchip toggle all-filters ${activeFilterCount() ? "on" : ""}" data-action="all-filters" aria-haspopup="dialog">${icon("sliders", 14)}All filters${activeFilterCount() ? `<b>${activeFilterCount()}</b>` : ""}</button>
      ${anyActive ? `<button class="link-btn" data-action="clear-filters">Clear all</button>` : ""}
      <span class="chip-tools">${profileFilters() ? `<button class="link-btn" data-action="profile-filters" title="Set experience and visa filters from your profile">${icon("check", 12)}Match my profile</button>` : ""}${chip("sortBy", `Sort: ${sortLabel(f.sortBy)}`, f.sortBy !== "match", radios("sortBy", SORTS))}</span>
    </div>
  </div>`;
}

function factStrip(job) {
  const items = [
    ["Posted", job.postedAt.label],
    ["Pay", job.compensation?.text || "Not listed"],
    ["Work mode", job.workMode === "Unknown" ? "Not listed" : job.workMode],
    ["Experience", job.minimumYears === null ? "Not listed" : `${job.minimumYears}+ yrs`],
    ["Board", job.ats]
  ];
  return `<div class="fact-strip">${items.map(([k, v]) => `<div class="fact-item"><span>${k}</span><strong>${esc(v)}</strong></div>`).join("")}</div>`;
}

function jobDetail(job) {
  if (!job) return `<div class="detail-placeholder">${empty("Choose a job", "Details, sponsorship evidence and match reasons appear here.")}</div>`;
  const scored = scoredJob(job);
  const tracked = appFor(job);
  const saved = state.savedJobs.includes(job.id);
  const excl = job.exclusion || isJobExcluded(job, exclusionCtx());
  const blocker = scored.match?.blockers?.[0];
  const moreAtCompany = (state.feed?.jobs || []).filter((j) => j.company === job.company && j.id !== job.id).length;
  const tabs = [["overview", "Overview"], ["match", "Fit & Skills"], ["description", "Description"]];
  const description = job.description ? esc(job.description).replace(/\n/g, "<br>") : "The source list did not include the full description.";
  const matchPreview = scored.match.matched.length || scored.match.gaps.length
    ? `<section class="evidence"><h3>Evidence Fit</h3><div class="skill-row">${scored.match.matched.slice(0, 6).map((s) => `<span class="badge ok">${esc(s)}</span>`).join("")}${scored.match.gaps.slice(0, 4).map((g) => `<span class="badge warn">Gap: ${esc(g)}</span>`).join("")}</div></section>`
    : "";
  const body = {
    overview: `${factStrip(job)}${scored.match.blockers.length ? `<div class="notice danger">${icon("alert")}<div><strong>Blocker</strong> · ${esc(scored.match.blockers[0])}</div></div>` : ""}${matchPreview}<section class="evidence"><h3>Sponsorship</h3>${sponsorshipBadge(job) || badge(job.sponsorship.label, "neutral")}<blockquote>${esc(job.sponsorship.evidence || "No sponsorship statement was found in the loaded posting.")}</blockquote></section>${tracked ? `<section class="evidence"><h3>In your tracker</h3><p>${pill(statusOf(tracked))} ${esc(tracked.detail || "")}</p></section>` : ""}`,
    match: `${scored.match.note ? `<p class="caption">${esc(scored.match.note)}</p>` : ""}${scored.match.blockers.length ? `<h3>Blockers</h3>${listItems(scored.match.blockers, "", "bad")}` : ""}<div class="two-col"><div><h3>Verified matches</h3>${listItems(scored.match.matched, "No verified matches yet.")}</div><div><h3>Gaps</h3>${listItems(scored.match.gaps, "No gaps found.", "bad")}</div></div>`,
    description: state.detailLoading ? skeleton(3) : `<div class="description">${description}</div>`
  };
  return `<div class="detail-head">${avatar(job.company, "lg")}<div class="detail-title"><p class="eyebrow">${esc(job.company)}</p><h2>${esc(job.title)}</h2><p>${esc(job.location)}</p></div>${ring(scored.matchScore, 54)}<button class="icon-btn" data-close-detail aria-label="Close details">${icon("close")}</button></div>
    ${state.detailError ? `<div class="notice danger">${icon("alert")}<div>${esc(state.detailError)}</div></div>` : ""}
    <div class="tabs small" role="tablist" aria-label="Job details">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.detailTab === id}" data-detail-tab="${id}">${label}</button>`).join("")}</div>
    <div class="detail-body">${body[state.detailTab]}</div>
    <div class="detail-links">
      <a href="${esc(job.url)}" target="_blank" rel="noreferrer">${icon("external", 13)}View original posting</a>
      ${job.listedOn?.url ? `<a href="${esc(job.listedOn.url)}" target="_blank" rel="noreferrer">${icon("external", 13)}Found on ${esc(job.listedOn.name || "a job board")}</a>` : ""}
      ${moreAtCompany ? `<button class="link-btn" data-more-roles="${esc(job.company)}">${plural(moreAtCompany, "more role")} at ${esc(job.company)}</button>` : ""}
      <button class="link-btn" data-hide-job="${esc(job.id)}">${icon("eyeOff", 13)}Not interested</button>
      <button class="link-btn" data-hide-company="${esc(job.company)}">${icon("eyeOff", 13)}Hide ${esc(job.company)}</button>
      <button class="link-btn" data-mark-applied="${esc(job.id)}">${icon("check", 13)}I already applied</button>
    </div>
    <div class="detail-actions sticky">
      <button class="icon-btn" data-save="${esc(job.id)}" aria-pressed="${saved}" aria-label="${saved ? "Unsave" : "Save"} ${esc(job.title)}" title="${saved ? "Saved" : "Save"}">${icon("bookmark", 16)}</button>
      <button class="btn small" data-tailor-job="${esc(job.id)}">${icon("resume", 15)}Tailor PDF</button>
      ${tracked ? `<a class="btn small" href="#/review/${encodeURIComponent(tracked.id)}">${icon("review", 15)}Open application</a>` : `<a class="btn small" href="#/review/${encodeURIComponent(job.id)}">${icon("review", 15)}Review first</a>`}
      <span class="spacer"></span>${applyButton(job, tracked, excl, blocker, canAutoSubmitNow())}
    </div>`;
}

function dailyCounts(days = 7) {
  const buckets = Array.from({ length: days }, (_, index) => {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - (days - 1 - index));
    return { day, count: 0 };
  });
  for (const app of apps()) {
    const at = new Date(app.updatedAt || app.createdAt || 0);
    const bucket = buckets.find((item, index) => at >= item.day && (index === buckets.length - 1 || at < buckets[index + 1].day));
    if (bucket && statusOf(app) === "Submitted") bucket.count += 1;
  }
  return buckets;
}

function sparkBars(buckets) {
  const max = Math.max(1, ...buckets.map((item) => item.count));
  return `<span class="spark" aria-hidden="true">${buckets.map((item) => `<i style="height:${Math.max(8, Math.round((item.count / max) * 100))}%"></i>`).join("")}</span>`;
}

function canAutoSubmitNow() {
  const s = state.extension?.settings || {};
  return s.tailoringDryRun === false && s.autoSubmitEnabled !== false;
}

function decisionCard(app) {
  const items = (app.consentItems || []).slice(0, 2);
  const autoNow = canAutoSubmitNow();
  const actions = [
    ...items.map((item) => (IN_EXTENSION ? `<button class="btn small" data-consent="${esc(item.key)}" title="${esc(item.label)}">I consent: ${esc(item.label.slice(0, 32))}</button>` : "")),
    app.url && canUse("JOBIFY_WEB_AUTO_APPLY") ? `<button class="btn small primary" data-retry-app="${esc(app.id)}">${icon("play", 14)}${autoNow ? "Auto-apply" : "Re-run"}</button>` : "",
    `<a class="btn small" href="#/review/${encodeURIComponent(app.id)}">${icon("review", 14)}Resolve</a>`,
    app.url ? `<a class="btn small ghost" href="${esc(app.url)}" target="_blank" rel="noreferrer">${icon("external", 14)}Open</a>` : "",
    canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn small ghost" data-skip-app="${esc(app.id)}">Skip</button>` : ""
  ].join("");
  return `<article class="decision">${avatar(app.company)}<div class="decision-body"><div class="decision-top"><strong>${esc(app.role || "Role")}</strong>${badge(holdLabel(app) || "Needs you", "warn")}</div><small>${esc(app.company || "")} · ${esc(ago(app.updatedAt))}</small><p>${esc(app.detail || "")}</p><div class="decision-actions">${actions}</div></div></article>`;
}

// Settings: every application question Jobify tried to answer, and how Gemini did on it.
const AI_OUTCOME_LABELS = {
  answered_without_ai: "Answered from your saved answers or evidence",
  ai_answered: "Answered by Gemini (passed the truth check)",
  ai_said_unsupported: "Gemini said your evidence can't answer it",
  ai_answer_failed_check: "Gemini's answer failed the truth check",
  held_without_ai: "Held without asking AI (consent, work authorization, qualifications)",
  rate_limited: "Gemini rate limit or quota hit",
  timed_out: "Gemini timed out",
  key_problem: "Gemini key rejected",
  no_key: "No Gemini key",
  error: "Gemini error"
};
function aiAnswerLogSection() {
  const log = state.aiAnswerLog;
  const actions = `<button class="btn small ghost" data-action="load-ai-log">${log ? "Refresh" : "Load log"}</button>${log?.entries?.length ? `<button class="btn small ghost" data-action="clear-ai-log">Clear</button>` : ""}`;
  if (!log) return section("AI answers (local log)", `<p class="caption">Each application question Jobify answers is recorded here, with where the answer came from and how long Gemini took. Nothing leaves this computer.</p>`, actions);
  const sum = log.summary || {};
  const entries = log.entries || [];
  if (!entries.length) return section("AI answers (local log)", `<p class="caption">No questions recorded yet. They appear here after Jobify fills an application.</p>`, actions);
  const secs = (ms) => (ms == null ? "–" : `${(ms / 1000).toFixed(1)} s`);
  const outcomes = Object.entries(sum.byOutcome || {}).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<div class="kv"><span>${esc(AI_OUTCOME_LABELS[k] || k)}</span><strong>${n}</strong></div>`).join("");
  const timing = `<p class="caption">${plural(sum.questions || 0, "question")}, ${sum.askedAi || 0} sent to Gemini (${plural(sum.aiCalls || 0, "call")}). Gemini time: median ${secs(sum.medianMs)}, 90% within ${secs(sum.p90Ms)}, slowest ${secs(sum.maxMs)}.${sum.tooSlowForForm ? ` ${plural(sum.tooSlowForForm, "answer")} took longer than the 8 s the form waits.` : ""}${sum.rateLimited ? ` Rate-limited ${sum.rateLimited}×.` : ""}${sum.timedOut ? ` Timed out ${sum.timedOut}×.` : ""}</p>`;
  const rows = entries.slice(-25).reverse().map((e) => `<div class="kv"><span><strong>${esc(e.question || "(no label)")}</strong><br><small>${esc(e.company || "")} · ${esc(AI_OUTCOME_LABELS[e.outcome] || e.outcome)}${e.answer ? ` · “${esc(e.answer.slice(0, 80))}”` : ""}${e.holdReason ? ` · ${esc(e.holdReason)}` : ""}</small></span><small>${esc(secs(e.ms))}${e.tooSlowForForm ? " · too slow" : ""}</small></div>`).join("");
  return section("AI answers (local log)", `${timing}<div class="diag-list">${outcomes}</div><h3 class="caption">Latest questions</h3><div class="diag-list">${rows}</div>`, actions);
}

function liveRunCard() {
  const run = state.run;
  const inFlightCount = liveInFlightCount();
  if (!run?.running && !inFlightCount) return "";
  const stages = [
    ["Reading JD", /extract/i],
    ["Tailoring", /tailor|eligib/i],
    ["Portal", /apply|auth|otp|link|load/i],
    ["Filling", /fill|heal|advanc/i],
    ["Submit", /submit|complet|ready/i]
  ];
  const currentStage = String(run?.stage || "");
  let activeIdx = stages.findIndex(([, re]) => re.test(currentStage));
  if (activeIdx < 0) activeIdx = 0;
  const headerName = [run?.company, run?.role].filter(Boolean).join(" — ") || `${plural(inFlightCount, "application")} in flight`;
  const openTabBtn = (run?.applicationId || run?.url) && canUse("JOBIFY_WEB_OPEN_APP_TAB")
    ? `<button class="btn small" data-open-app-tab="${esc(run.applicationId || "")}" data-app-url="${esc(run.url || "")}">${icon("external", 13)}Live tab</button>`
    : "";
  const trackerBtn = state.route !== "tracker"
    ? `<a class="btn small" href="#/tracker" data-jump-inflight>${icon("tracker", 13)}Tracker (${inFlightCount || 1})</a>`
    : "";
  const rawStep = String(run?.stepLabel || "").trim();
  const stepHeadline = rawStep && !/^idle$/i.test(rawStep) ? rawStep : "Application started · Preparing";
  return `<section class="live-run" aria-live="polite"><span class="pulse ok" aria-hidden="true"></span><div><div class="live-run-top">${headerName ? `<strong>${esc(headerName)}</strong>` : ""}${pill("In Flight")}<span class="live-step-headline">${esc(stepHeadline)}</span></div><p>${esc(run?.detail || "Moved out of Browse jobs while Jobify prepares and checks every field.")}</p><div class="live-stages" aria-label="Application steps">${stages.map(([label], idx) => `<span class="${idx < activeIdx ? "done" : idx === activeIdx ? "active" : ""}">${esc(label)}</span>`).join("")}</div></div><div class="live-run-actions">${trackerBtn}${openTabBtn}${(run?.running || inFlightCount) && canUse("JOBIFY_WEB_STOP_AUTO_APPLY") ? `<button class="btn small" data-action="stop">${icon("stop", 14)}Stop</button>` : ""}</div></section>`;
}

function jobsFilterSubtitle(jobs, hiddenAppliedCount) {
  const healthy = feedSummary(state.feed).healthy;
  const refreshed = state.feed?.fetchedAt ? `Updated ${ago(state.feed.fetchedAt)}` : "Waiting to load";
  const hiddenNote = hiddenAppliedCount ? ` · ${hiddenAppliedCount} applied or hidden removed` : "";
  return `${refreshed} · ${plural(jobs.length, "live role")} across ${plural(healthy, "source")}${hiddenNote}`;
}

// Reads every live board again now, instead of waiting for the next automatic refresh.
function pullJobsButton(extraClass = "") {
  return `<button class="btn small ${extraClass}" data-action="refresh" ${state.loading ? "disabled aria-busy=\"true\"" : ""}>${icon("refresh", 14)}${state.loading ? "Pulling live jobs..." : "Pull live jobs"}</button>`;
}

function hasActiveUserFilters(f = state.filters) {
  const changed = (key) => (Array.isArray(DEFAULT_FILTERS[key]) ? (f[key] || []).length > 0 : String(f[key]) !== String(DEFAULT_FILTERS[key]));
  return ["maxHoursAgo", "workMode", "sponsorship", "platform", "experienceRange", "degreeLevel", "minMatch", "exclude", "locations", "companies", "roles", "query"].some(changed)
    || f.relevantOnly === false
    || Boolean(f.hideBlocked || f.onlySaved || f.onlyNew);
}

function jobsResultsHtml(jobs, hiddenAppliedCount) {
  const visible = jobs.slice(0, state.visible);
  const totalLoaded = (state.feed?.jobs || []).length;
  const filteredOutCount = Math.max(0, totalLoaded - jobs.length - hiddenAppliedCount);
  const showFilteredReset = hasActiveUserFilters() && filteredOutCount > 0;
  const filteredNote = showFilteredReset
    ? ` of ${totalLoaded.toLocaleString()} live · ${filteredOutCount.toLocaleString()} filtered out`
    : "";
  const resetBtn = showFilteredReset
    ? `<button class="btn small" data-action="clear-filters">Show all ${(totalLoaded - hiddenAppliedCount).toLocaleString()} jobs</button>`
    : "";
  const inFlight = liveInFlightCount();
  const inFlightPill = inFlight
    ? `<a class="badge ok live-flight-pill" href="#/tracker" data-jump-inflight title="View in-flight applications in Tracker"><i class="spin-dot" aria-hidden="true"></i>${inFlight} in flight</a>`
    : "";
  return `<div class="result-head"><p class="result-count">${plural(jobs.length, "job")}${filteredNote}${hiddenAppliedCount ? ` · ${hiddenAppliedCount} applied or hidden not shown` : ""} · ${esc(sortLabel(state.filters.sortBy).toLowerCase())}${state.filters.sortBy === "pay" ? " (jobs without pay last)" : /^exp_/.test(state.filters.sortBy) ? " (years not listed last)" : ""}</p><div class="result-head-actions">${inFlightPill}${resetBtn}${pullJobsButton("primary")}</div></div>
    <div class="job-grid">${addLinkCard()}${visible.map((job) => jobCard(job)).join("") || (state.loading ? skeleton(5, "skeleton card") : "")}</div>
    ${!jobs.length && !state.loading ? emptyFilters() : ""}${jobs.length > visible.length ? `<div class="more-row" style="display:flex;gap:8px;justify-content:center;align-items:center;margin-top:14px;"><button class="btn" data-action="more" data-auto-more>Show ${Math.min(PAGE_SIZE, jobs.length - visible.length)} more (${visible.length.toLocaleString()} of ${jobs.length.toLocaleString()})</button><button class="btn" data-action="show-all">Show all ${jobs.length.toLocaleString()} jobs</button></div>` : ""}`;
}

function activeFilterCount(f = state.filters) {
  const changed = (key) => (Array.isArray(DEFAULT_FILTERS[key]) ? (f[key] || []).length > 0 : String(f[key]) !== String(DEFAULT_FILTERS[key]));
  return ["maxHoursAgo", "workMode", "sponsorship", "platform", "experienceRange", "degreeLevel", "minMatch", "exclude", "locations", "companies", "roles"].filter(changed).length
    + ["hideBlocked", "onlySaved", "onlyNew"].filter((key) => f[key]).length
    + (f.relevantOnly === false ? 1 : 0);
}

// Right-side panel with every filter in one place, grouped like the filter bar. It re-renders with
// the page, so the "Show N jobs" count follows each change.
function filtersDrawer() {
  const f = state.filters;
  const { jobs } = allJobsWithStats();
  const radios = (key, options) => options.map(([value, label]) => `<label class="opt"><input type="radio" name="${key}" value="${value}" data-chip-input ${String(f[key]) === value ? "checked" : ""}>${esc(label)}</label>`).join("");
  const checks = (key, options) => options.map((value) => `<label class="opt"><input type="checkbox" name="${key}" value="${esc(value)}" data-chip-input ${(f[key] || []).includes(value) ? "checked" : ""}>${esc(value)}</label>`).join("");
  const pick = (options, key) => (options.find(([v]) => String(v) === String(f[key])) || options[0])[1];
  const companies = feedIndex().companies;
  const DATES = [["0", "Any time"], ["24", "Past 24 hours"], ["72", "Past 3 days"], ["168", "Past week"], ["720", "Past month"]];
  const MODES = [["ALL", "Any"], ["Remote", "Remote"], ["Hybrid", "Hybrid"], ["On-site", "On-site"]];
  const DEGREES = [["ALL", "Any"], ["Bachelor's", "Bachelor's"], ["Master's", "Master's"], ["PhD", "PhD"]];
  const EXPERIENCE = [["ALL", "Any"], ["0-1", "Up to 1 year"], ["2-3", "Up to 3 years"], ["4-6", "Up to 6 years"]];
  const MIN_MATCHES = [["0", "Any"], ["50", "50%+"], ["65", "65%+"], ["75", "75%+"]];
  const SOURCES = [["ALL", "Any"], ["greenhouse", "Greenhouse"], ["ashby", "Ashby"], ["lever", "Lever"], ["smartrecruiters", "SmartRecruiters"], ["workable", "Workable"], ["workday", "Workday"], ["eightfold", "Eightfold"], ["oraclehcm", "Oracle HCM"], ["atlassian", "Atlassian"], ["rippling", "Rippling"], ["amazon", "Amazon"], ["remotive", "Remotive"], ["remoteok", "Remote OK"], ["himalayas", "Himalayas"], ["jobicy", "Jobicy"], ["usajobs", "USAJobs"], ["hn", "HN Who's Hiring"]];
  const list = (values) => (values.length ? values.slice(0, 2).join(", ") + (values.length > 2 ? ` +${values.length - 2}` : "") : "Any");
  const group = (key, label, value, body) => `<details class="fd-group" data-fd-group="${key}" ${state.filterGroupsOpen.has(key) ? "open" : ""}><summary><span>${esc(label)}</span><small>${esc(value)}</small></summary><div class="fd-body">${body}</div></details>`;
  const quick = (attr, on, label) => `<button class="fd-quick ${on ? "on" : ""}" ${attr} aria-pressed="${on}">${on ? icon("check", 12) : ""}${esc(label)}</button>`;
  const hiddenCos = state.hiddenCompanies || [];
  return `<div class="fd-head"><h2>All filters</h2><button class="icon-btn" data-close-modal aria-label="Close filters">${icon("close")}</button></div>
    <div class="fd-scroll">
      <div class="fd-quicks">
        ${quick('data-quick="relevantOnly"', f.relevantOnly !== false, "Relevant only")}
        ${quick('data-quick="remote"', f.workMode === "Remote", "Remote")}
        ${quick('data-quick="fresh24"', f.maxHoursAgo === "24", "Past 24 hours")}
        ${quick("data-toggle-visa", f.sponsorship === "not_blocked", "Open to visa holders")}
        ${quick('data-quick="onlyNew"', Boolean(f.onlyNew), "New since last visit")}
        ${quick('data-quick="hideBlocked"', Boolean(f.hideBlocked), "Hide blocked")}
        ${quick('data-quick="onlySaved"', Boolean(f.onlySaved), "Saved only")}
        ${quick('data-quick="hideApplied"', f.hideApplied !== false, "Hide applied")}
      </div>
      ${group("sortBy", "Sort by", sortLabel(f.sortBy), radios("sortBy", SORTS))}
      ${group("minMatch", "Min match", pick(MIN_MATCHES, "minMatch"), radios("minMatch", MIN_MATCHES))}
      ${group("maxHoursAgo", "Date posted", pick(DATES, "maxHoursAgo"), radios("maxHoursAgo", DATES))}
      ${group("locations", "Location", list(f.locations || []), checks("locations", LOCATIONS))}
      ${group("workMode", "Workplace", pick(MODES, "workMode"), radios("workMode", MODES))}
      ${group("roles", "Role", list(f.roles || []), checks("roles", Object.keys(ROLE_GROUPS)))}
      ${group("experienceRange", "Max experience", pick(EXPERIENCE, "experienceRange"), radios("experienceRange", EXPERIENCE))}
      ${group("degreeLevel", "Degree level", pick(DEGREES, "degreeLevel"), radios("degreeLevel", DEGREES))}
      ${group("companies", "Companies", list(f.companies || []), `<div class="opt-scroll">${checks("companies", companies)}</div>`)}
      ${group("platform", "Source", pick(SOURCES, "platform"), radios("platform", SOURCES))}
      ${group("exclude", "Excluded words", list(f.exclude || []), `<input id="exclude-input" placeholder="Add a word, then press Enter" aria-label="Exclude jobs containing a word">${(f.exclude || []).length ? `<div class="fd-tags">${f.exclude.map((word) => `<button class="tag" data-unexclude="${esc(word)}" aria-label="Stop excluding ${esc(word)}">${esc(word)}${icon("close", 11)}</button>`).join("")}</div>` : ""}`)}
      ${(() => { const links = externalSearchLinks(f.query, { workMode: f.workMode, maxHoursAgo: f.maxHoursAgo, location: (f.locations || [])[0] || "" }); return links.length ? group("external", "Search other boards", "Opens a new tab", links.map((item) => `<a class="opt link-opt" href="${esc(item.url)}" target="_blank" rel="noreferrer" aria-label="Search ${esc(item.label)} in a new tab">${icon("external", 13)}${esc(item.label)}</a>`).join("")) : ""; })()}
      ${group("hiddenCompanies", "Hidden companies", hiddenCos.length ? String(hiddenCos.length) : "None", hiddenCos.length ? `<div class="fd-tags">${hiddenCos.map((name) => `<button class="tag" data-unhide-company="${esc(name)}" aria-label="Show ${esc(name)} again">${esc(name)}${icon("close", 11)}</button>`).join("")}</div>` : `<p class="caption">Use Hide company in a job's details to stop seeing a company.</p>`)}
    </div>
    <div class="fd-foot"><button class="btn" data-action="clear-filters" ${hasActiveUserFilters() || f.sortBy !== "match" ? "" : "disabled"}>Clear all</button><button class="btn primary" data-close-modal>Show ${jobs.length.toLocaleString()} ${jobs.length === 1 ? "job" : "jobs"}</button></div>`;
}

function renderDrawer() {
  const drawer = $("#modal");
  if (state.filtersOpen) {
    if (state.route !== "jobs") { state.filtersOpen = false; if (drawer.open) drawer.close(); return; }
    const scroll = drawer.querySelector(".fd-scroll")?.scrollTop || 0;
    drawer.className = "drawer filters-drawer";
    drawer.innerHTML = filtersDrawer();
    drawer.querySelector(".fd-scroll").scrollTop = scroll;
    if (!drawer.open) drawer.showModal();
    return;
  }
  const job = state.mobileDetailOpen && state.selectedId ? findJob(state.selectedId) : null;
  if (!job) {
    if (drawer.open && drawer.classList.contains("drawer")) drawer.close();
    return;
  }
  drawer.className = "drawer";
  drawer.innerHTML = jobDetail(job);
  if (!drawer.open) drawer.showModal();
}

function downloadBase64Pdf(base64, fileName) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || "Resume.pdf";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const views = {
  overview() {
    const summary = feedSummary(state.feed);
    const { jobs } = rankWithStats({ sortBy: "newest", hideApplied: true, hideBlocked: true }, 60);
    const top = jobs.slice(0, 4);
    return `<section class="hero"><div class="hero-copy"><p class="eyebrow">Verified job search workspace</p><h1>Apply with proof, not guesswork.</h1><p>Jobify fetches live engineering openings straight from public company boards, filters out roles you have already applied to, tailors grounded 1-page resumes, and holds whenever a decision needs you.</p><div class="detail-actions"><a class="btn primary" href="#/jobs">${icon("jobs")}Browse live jobs</a><a class="btn" href="#/today">Open today</a></div>
      <ul class="hero-points"><li>${icon("check", 14)}${plural(summary.total, "live posting")} across ${summary.sources || JOB_SOURCES.length} public boards</li><li>${icon("check", 14)}Already-applied and hidden roles filtered out automatically</li><li>${icon("check", 14)}Dry run stays on until you turn it off</li></ul></div>
      <div class="product-panel" aria-label="Freshest unblocked matches"><div class="panel-top"><strong>Freshest openings</strong>${badge(summary.total ? `${summary.healthy}/${summary.sources} sources healthy` : "Loading", summary.failed.length ? "warn" : "ok")}</div>${top.map((job) => jobCard(job, { compact: true })).join("") || skeleton(3)}</div></section>`;
  },
  today() {
    const top = dashboardTop();
    const autoNow = canAutoSubmitNow();
    return `<h1 class="sr-only">Dashboard</h1>${connectNote()}${todayPanel()}${filterBar()}${feedBanner()}${progressBar()}<div id="live-run-slot">${liveRunCard()}</div>
      <section class="dash-block"><div class="section-head"><h2>Top job matches</h2><div class="head-actions">${canUse("JOBIFY_WEB_AUTO_APPLY") ? `<button class="btn" data-action="open-url-modal">${icon("plus", 14)}Add your own</button>` : ""}${pullJobsButton()}<a class="btn" href="#/jobs">${icon("jobs", 14)}Browse jobs</a><button class="btn dark" data-action="bulk-top" ${top.length && state.connected && !state.batchApplying ? "" : "disabled"}>${icon("play", 14)}${autoNow ? "Apply" : "Prepare"} all ${top.length}${icon("arrow", 14)}</button></div></div>
      <div class="top-row">${top.map((job) => topMatchCard(job)).join("") || topRowFallback()}</div></section>
      <section class="dash-block"><div class="section-head"><h2>All applications</h2><div class="head-actions"><a class="btn" href="#/tracker">${icon("tracker", 14)}Open tracker</a></div></div>${applicationsTable({ perPage: state.dashPerPage })}</section>`;
  },
  jobs() {
    const { jobs, hiddenAppliedCount } = allJobsWithStats();
    return `<h1 class="sr-only">Browse jobs</h1>${filterBar()}${feedBanner()}${progressBar()}<div id="live-run-slot">${liveRunCard()}</div>${linkedinAlertsStrip()}<div id="jobs-dynamic-area">${jobsResultsHtml(jobs, hiddenAppliedCount)}</div>`;
  },
  queue() {
    const flight = apps().filter((app) => statusOf(app) === "In Flight");
    const dry = state.extension?.settings?.tailoringDryRun !== false;
    const autoNow = canAutoSubmitNow();
    const c = state.autoConfig || null;
    const hero = `<section class="panel aa-hero"><div><span class="eyebrow-chip">${icon("play", 12)}Auto Apply</span><h1>Set your filters once. Jobify keeps applying for you.</h1><p>Pick lanes of roles and the times to check. Jobify finds new matches in your live feed, runs every check, and ${dry ? "prepares each application for your review, because dry run is on" : autoNow ? "submits the ones that pass" : "holds them, because auto-submit is paused"}.</p></div><div class="aa-hero-side">${c ? badge(c.enabled ? "On" : "Off", c.enabled ? "ok" : "neutral") : ""}<a class="btn" href="#/settings">${icon("shield", 14)}Safety settings</a></div></section>`;
    return `${connectNote()}${hero}
      <div class="aa-layout"><div class="aa-main">${assistantPanel()}
        ${state.run?.running ? liveRunCard() : ""}
        <div class="section-head"><h2>In flight <span class="count-inline">${flight.length}</span></h2>${IN_EXTENSION ? `<button class="btn small" data-action="resume-queue">Resume paused jobs</button>` : ""}</div>
        ${flight.length ? `<div class="apps-table">${flight.map(applicationRow).join("")}</div>` : `<section class="panel"><p class="caption">No jobs are being prepared. Choose Apply on a job${canUse("JOBIFY_WEB_AUTO_APPLY") ? `, or <button class="link-btn inline" data-action="open-url-modal">paste a link</button>` : ""}.</p></section>`}
      </div><aside class="aa-side">${autoSideSummary()}</aside></div>
      ${canUse("SET_AUTO_APPLY_CONFIG") ? `<section class="manual-settings" id="manual-settings"><button class="ms-toggle" data-action="toggle-auto-settings" aria-expanded="${Boolean(state.autoSettingsOpen)}" aria-controls="manual-settings-body">${icon("sliders", 14)}Manual settings<small>Lanes, run times, daily limit and links</small><span class="caret" aria-hidden="true"></span></button><div id="manual-settings-body" ${state.autoSettingsOpen ? "" : "hidden"}>${autoApplyPanel()}</div></section>` : ""}`;
  },
  inbox() {
    return views.tracker("inbox");
  },
  network() {
    const nq = String(state.networkQuery || "").trim().toLowerCase();
    const allCompanies = [...new Map(apps().filter((app) => app.company && statusOf(app) !== "Skipped").map((app) => [app.company, app])).values()];
    const companies = allCompanies.filter((app) => !nq || `${app.company} ${app.role}`.toLowerCase().includes(nq)).slice(0, 24);
    return `${pageHead("Networking", "People to reach at companies you applied to. Each link opens a LinkedIn people search.")}${connectNote()}<div class="table-tools"><label class="search compact">${icon("search", 16)}<span class="sr-only">Search companies</span><input id="network-search" value="${esc(state.networkQuery || "")}" placeholder="Search ${allCompanies.length} ${allCompanies.length === 1 ? "company" : "companies"}"></label></div><div class="card-grid">${companies.map((app) => `<section class="panel net"><div class="panel-head">${avatar(app.company, "sm")}<h2>${esc(app.company)}</h2>${pill(statusOf(app))}</div>${buildNetworkCopilotPathways(app.company, app.role, profile()).map((path) => `<a class="path" href="${esc(path.url)}" target="_blank" rel="noreferrer"><span><strong>${esc(path.label)}</strong><small>${esc(path.description)}</small></span>${icon("external", 14)}</a>`).join("")}</section>`).join("") || `<section class="panel">${empty("No companies yet", "Companies appear here once you apply.")}</section>`}</div>`;
  },
  agencies() {
    const counts = { all: AGENCIES.length, working: 0, live: 0, board_only: 0, unreachable: 0 };
    AGENCIES.forEach((a) => {
      counts[a.feed] += 1;
      if (a.feed === "live" || a.feed === "board_only") counts.working += 1;
    });
    const activeTab = state.agencyFilter || "working";
    const rows = AGENCIES.filter((a) => (activeTab === "working" ? a.feed === "live" || a.feed === "board_only" : activeTab === "all" || a.feed === activeTab));
    const label = { live: ["Live jobs", "ok"], board_only: ["Board link only", "neutral"], unreachable: ["Unavailable", "danger"] };
    return `${pageHead("Staffing agencies", `${counts.live} of ${counts.all} agencies publish a public job feed, and ${counts.working} have working career boards. Checked ${AGENCY_CHECKED_AT}.`)}
      <div class="seg-tabs" role="tablist" aria-label="Agency feed status">${[["working", "Working"], ["live", "Live jobs"], ["board_only", "Board only"], ["unreachable", "Unavailable"]].map(([id, l]) => `<button role="tab" aria-selected="${activeTab === id}" data-agency-filter="${id}">${l}<span>${counts[id]}</span></button>`).join("")}</div>
      <div class="agency-grid">${rows.map((a) => `<article class="agency">${avatar(a.name, "sm")}<div><strong>${esc(a.name)}</strong><small>${esc(a.reason)}</small></div>${badge(...label[a.feed])}${a.feed === "unreachable" ? `<span class="icon-btn small is-disabled" aria-hidden="true" title="Link unavailable">${icon("external", 15)}</span>` : `<a class="icon-btn small" href="${esc(a.url)}" target="_blank" rel="noreferrer" aria-label="Open ${esc(a.name)} job board">${icon("external", 15)}</a>`}</article>`).join("")}</div>`;
  },
  review(id) {
    const appById = id ? apps().find((item) => item.id === id) : null;
    const directJob = id ? findJob(id) : null;
    const matchedJob = directJob || (appById?.url ? (state.feed?.jobs || []).find((j) => j.url === appById.url) : null) || (!appById ? findJob(state.selectedId) : null);
    const job = matchedJob ? scoredJob(matchedJob) : null;
    const app = appById || (job ? appFor(job) : null);
    if (!job && !app) return `${pageHead("Application", "Every answer, resume and email for one application.")}${empty("Pick an application", "Open one from the Tracker or a job from Browse jobs.", `<a class="btn primary" href="#/tracker">Open tracker</a>`)}`;
    const fields = app?.fieldResults || [];
    const unresolved = fields.filter((field) => field.status === "unresolved");
    const dryRun = state.extension?.settings?.tailoringDryRun !== false;
    const autoNow = canAutoSubmitNow();
    const workAuthConfirmed = state.extension?.profile?.workAuthAndEEO?.workAuthConfirmed === true;
    const status = app ? statusOf(app) : "";
    const targetUrl = job?.url || app?.url || "";
    // Prev / Next walk the Tracker list in the same order as the table.
    const ordered = [...apps()].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const at = app ? ordered.findIndex((a) => a.id === app.id) : -1;
    const prev = at > 0 ? ordered[at - 1] : null;
    const next = at >= 0 && at < ordered.length - 1 ? ordered[at + 1] : null;
    const pager = at >= 0 ? `<div class="pager"><a class="btn small ${prev ? "" : "disabled"}" ${prev ? `href="#/review/${encodeURIComponent(prev.id)}"` : 'aria-disabled="true"'}>‹ Prev</a><span class="caption">${at + 1} of ${ordered.length}</span><a class="btn small ${next ? "" : "disabled"}" ${next ? `href="#/review/${encodeURIComponent(next.id)}"` : 'aria-disabled="true"'}>Next ›</a></div>` : "";
    const answerCount = app ? answerableFields(app.errorFields).length : 0;
    const runBtn = canUse("JOBIFY_WEB_AUTO_APPLY") && targetUrl && status !== "Submitted" && status !== "In Flight"
      ? (job && !app
          ? `<button class="btn primary small" data-prepare="${esc(job.id)}" ${state.connected && !job.match.blockers.length ? "" : "disabled"}>${icon("play", 14)}${autoNow ? "Apply" : "Prepare in dry run"}</button>`
          : `<button class="btn primary small" data-retry-app="${esc(app.id)}" ${state.connected ? "" : "disabled"}>${icon("play", 14)}${autoNow ? "Auto-apply" : "Re-run"}</button>`)
      : "";
    const head = `<div class="app-head">${avatar(job?.company || app?.company, "lg")}<div class="app-head-title"><h1>${esc(job?.title || app?.role || "Application")}</h1><p>${esc(job?.company || app?.company || "")}</p></div><div class="head-actions">${pager}${targetUrl ? `<a class="btn small" href="${esc(targetUrl)}" target="_blank" rel="noreferrer">${icon("external", 13)}View job posting</a>` : ""}${app && canAnswerApp(app) ? `<button class="btn small dark" data-answer-app="${esc(app.id)}">${icon("review", 13)}${answerCount ? `Answer ${answerCount}` : "See options"}</button>` : ""}${runBtn}${app ? pill(status) : ""}</div></div>`;
    const gateNote = state.connected && app && status !== "Submitted" && (dryRun || !autoNow || !workAuthConfirmed)
      ? `<div class="notice">${icon("shield")}<div>${dryRun ? `<strong>Dry run is on.</strong> Applications are prepared and held before submit. <a href="#/settings">Turn it off in Settings</a> when you want Jobify to submit.` : !autoNow ? `<strong>Auto-submit is paused.</strong> <a href="#/settings">Turn it on in Settings</a> to submit.` : `<strong>Work authorization isn't confirmed.</strong> <a href="#/profile/identity">Confirm it in Profile</a> so sponsorship questions don't hold.`}</div></div>`
      : "";
    const tab = ["form", "resume", "cover", "job"].includes(state.appTab) ? state.appTab : app ? "form" : "job";
    const mails = app ? (state.inbox?.messages || []).filter((m) => m.appId === app.id) : [];
    if (app) ensureInboxLoaded();
    const tabs = `<nav class="app-tabs" role="tablist">${[["form", "Form", "review"], ["resume", "Resume", "resume"], ["cover", "Cover", "interview"], ["job", "Job", "jobs"]].map(([tid, label, ic]) => `<button role="tab" aria-selected="${tab === tid}" data-app-tab="${tid}">${icon(ic, 14)}${label}</button>`).join("")}</nav>`;
    const side = `<aside class="app-side">${tabs}
      ${app?.company ? `<a class="panel side-card" href="#/network" data-network-query="${esc(app.company)}">${icon("profile", 16)}<span><strong>Reach out at ${esc(app.company)}</strong><small>People to contact there, with LinkedIn searches ready.</small></span></a>` : ""}
      ${app ? `<section class="panel side-card-list"><h3>${icon("inbox", 13)} Emails (${mails.length})</h3>${mails.length ? mails.slice(0, 6).map((m) => `<a class="side-mail" href="#/inbox" data-mail-goto="${esc(m.id)}">${badge(m.category, MAIL_TONE[m.category] || "neutral")}<strong>${esc(m.subject || "(no subject)")}</strong><small>${esc(senderName(m.from))} · ${esc(m.date ? ago(m.date) : "")}</small></a>`).join("") : `<p class="caption">${canUse("GET_INBOX") ? "No emails linked to this application yet." : "Emails show in the extension's Hub."}</p>`}</section>` : ""}
      ${app ? `<section class="panel side-card-list"><h3>${icon("clock", 13)} Timeline</h3>${(app.timeline || []).length ? `<ol class="timeline">${app.timeline.slice(0, 8).map((item) => `<li><time>${esc(when(item.date))}</time>${esc(item.event)}</li>`).join("")}</ol>` : "<p class='caption'>No events yet.</p>"}</section>` : ""}
    </aside>`;
    let body = "";
    if (tab === "form") {
      const filled = fields.filter((f) => f.status !== "unresolved");
      const receipt = app?.receipt?.fields || app?.fieldsReceipt || [];
      body = `${app?.holdReason && status === "Needs You" ? `<div class="notice warn">${icon("alert")}<div><strong>${esc(holdLabel(app))}</strong>${app.detail ? ` · ${esc(app.detail)}` : ""}</div></div>` : ""}
        ${app && canAnswerApp(app) && (answerCount || unresolved.length) ? section(`Questions that need you (${answerCount || unresolved.length})`, `<ul class="needs-fields">${(answerCount ? answerableFields(app.errorFields) : unresolved).slice(0, 12).map((f) => `<li>${esc(String(f.label || "Question").replace(/\s*\*+\s*$/, ""))}${Array.isArray(f.options) && f.options.length ? ` <small>${plural(f.options.length, "option")}</small>` : ""}</li>`).join("")}</ul><div class="form-actions"><button class="btn dark" data-answer-app="${esc(app.id)}">${icon("review", 14)}Answer ${answerCount || unresolved.length}</button></div>`) : unresolved.length ? section(`Questions that need you (${unresolved.length})`, `<div class="stack-sm">${unresolved.map((field) => `<form class="inline-resolve" data-save-field-answer><input type="hidden" name="questionLabel" value="${esc(field.label)}"><input type="hidden" name="appId" value="${esc(app?.id || "")}"><label class="stack-label"><span>${esc(field.label)} <small>(${esc(field.reason || "Needs answer")})</small></span><div class="inline-row"><input name="answer" placeholder="Your answer, saved to your answers" required><button class="btn small primary" type="submit" value="save" ${state.connected && canUse("JOBIFY_WEB_UPSERT_SAVED_ANSWER") ? "" : "disabled"}>Save</button>${app?.url && canUse("JOBIFY_WEB_AUTO_APPLY") ? `<button class="btn small" type="submit" value="rerun" ${state.connected ? "" : "disabled"}>Save &amp; re-run</button>` : ""}</div></label></form>`).join("")}</div>`) : ""}
        ${(app?.consentItems || []).length ? section("Consent items", app.consentItems.map((item) => `<div class="kv"><span>${esc(item.label)}</span>${state.connected && canUse("JOBIFY_WEB_CONFIRM_CONSENT") ? `<button class="btn small" data-consent="${esc(item.key)}">I consent</button>` : "<small>Confirm in the extension Hub</small>"}</div>`).join("")) : ""}
        ${section(receipt.length ? "What was sent" : `Form fields${filled.length ? ` (${filled.length})` : ""}`, receipt.length
          ? `<div class="form-receipt">${receipt.map((f) => `<div class="field-row"><span>${esc(f.label)}</span><strong>${esc(f.value)}</strong></div>`).join("")}</div>`
          : filled.length
          ? `<div class="form-receipt">${filled.slice(0, 60).map((f) => `<div class="field-row"><span>${esc(f.label || f.key || "Field")}</span><strong>${esc(f.value ?? (f.status === "filled" ? "Filled" : f.status || ""))}</strong></div>`).join("")}</div>`
          : `<p class="caption">${app ? "No form fields recorded yet. They appear once Jobify fills the application." : "Prepare this job to fill its form."}</p>`)}`;
    } else if (tab === "resume") {
      const record = app?.tailoredResumeId ? (state.extension?.tailoredResumes || []).find((r) => r.id === app.tailoredResumeId) : null;
      body = `${section("Resume used", app?.resumeUsed ? `<div class="kv"><span>${icon("resume", 14)} ${esc(app.resumeUsed)}</span>${record ? badge(record.verification?.passed === false ? "Needs review" : "Verified", record.verification?.passed === false ? "warn" : "ok") : ""}</div>${app.tailoredResumeId && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<div class="form-actions"><button class="btn small" data-download-pdf="${esc(app.tailoredResumeId)}" data-company="${esc(app.company || "")}">${icon("download", 13)}Download PDF</button></div>` : ""}` : "<p class='caption'>No resume yet. Jobify tailors one when it prepares this job.</p>")}
        ${section("Changes from your standard resume", (app?.resumeDiff || []).slice(0, 12).map((item) => `<div class="diff"><del>${esc(item.before || item.original || "")}</del><ins>${esc(item.after || item.tailored || item.text || "")}</ins></div>`).join("") || "<p class='caption'>No changes recorded.</p>")}`;
    } else if (tab === "cover") {
      const cover = (state.extension?.coverLetters || []).find((c) => (app && c.applicationId === app.id) || (app && c.company === app.company && c.role === app.role));
      body = section("Cover letter", app?.coverLetterFile || cover ? `${app?.coverLetterFile ? `<p class="kv"><span>${icon("resume", 14)} ${esc(app.coverLetterFile)}</span></p>` : ""}${cover?.coverLetter ? `<div class="mail-body">${esc(cover.coverLetter)}</div>` : ""}` : "<p class='caption'>No cover letter for this application. Jobify writes one only when the form asks for it.</p>");
    } else {
      body = `${job ? section("Requirements", `${job.match.blockers.length ? `<h3>Blockers</h3>${listItems(job.match.blockers, "", "bad")}` : ""}<div class="two-col"><div><h3>Matched</h3>${listItems(job.match.matched, "No verified matches yet.")}</div><div><h3>Gaps</h3>${listItems(job.match.gaps, "No gaps found.", "bad")}</div></div>`, ring(job.matchScore, 44)) : ""}
        ${section("Job", `<div class="kv"><span>Company</span><strong>${esc(job?.company || app?.company || "")}</strong></div><div class="kv"><span>Location</span><strong>${esc(job?.location || app?.location || "Not listed")}</strong></div>${app?.ats || job?.ats ? `<div class="kv"><span>Applied through</span><strong>${esc(app?.ats || job?.ats)}</strong></div>` : ""}${job?.description ? `<div class="mail-body job-desc">${esc(String(job.description).slice(0, 6000))}</div>` : `<p class="caption">The full posting isn't loaded here.${targetUrl ? " Use View job posting." : ""}</p>`}`)}`;
    }
    return `${head}${connectNote()}${gateNote}<div class="app-page">${side}<div class="app-main">${body}</div></div>`;
  },
  tracker(arg) {
    const sectionId = arg === "inbox" || state.route === "inbox" ? "inbox" : arg === "pipeline" ? "pipeline" : "apps";
    const dryRunOn = state.extension?.settings?.tailoringDryRun !== false;
    const autoSubmitOff = state.extension?.settings?.autoSubmitEnabled === false;
    const workAuthConfirmed = state.extension?.profile?.workAuthAndEEO?.workAuthConfirmed === true;
    const submitNote = state.connected && (dryRunOn || autoSubmitOff || !workAuthConfirmed)
      ? `<div class="notice">${icon("shield")}<div>${dryRunOn ? `<strong>Dry run is on.</strong> Jobs are prepared and held in Needs you before final submit. <button class="link-btn" type="button" data-action="toggle-dry-run">Turn off Dry run &amp; enable Auto-submit</button> or edit in <a href="#/settings">Settings</a>.` : autoSubmitOff ? `<strong>Auto-submit is off.</strong> Turn it on in <a href="#/settings">Settings</a> to allow verified submissions.` : `<strong>Work authorization is not confirmed.</strong> Confirm it in <a href="#/profile">Profile</a> so sponsorship questions do not hold.`}</div></div>`
      : "";
    const board = STATUS_ORDER.map((status) => `<div class="board-col"><h3>${pill(status)}<span>${apps().filter((app) => statusOf(app) === status).length}</span></h3>${apps().filter((app) => statusOf(app) === status).slice(0, 25).map((app) => { const act = appLiveActivity(app); return `<a class="board-card" href="#/review/${encodeURIComponent(app.id)}">${avatar(app.company, "sm")}<div><strong>${esc(app.role)}</strong><small>${esc(app.company)} · ${esc(ago(app.updatedAt))}</small>${act.stepLabel ? `<small class="reason ${status === "In Flight" ? "live-step-text" : ""}">${esc(act.stepLabel)}</small>` : holdLabel(app) ? badge(holdLabel(app), "warn") : ""}</div></a>`; }).join("") || "<p class='caption'>Empty</p>"}</div>`).join("");
    const headActions = `${canUse("CLEAR_APPLICATIONS") && apps().length ? `<button class="btn small ghosted" data-action="clear-apps">${icon("trash", 14)}Clear all</button>` : ""}${canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn small" data-action="open-log-app-modal">${icon("plus", 14)}Log application</button><label class="btn small" title="Import applications from a CSV file">${icon("upload", 14)}Import CSV<input type="file" accept=".csv,text/csv" data-import-csv hidden></label>` : ""}${apps().length ? `<button class="btn small" data-action="export-csv">${icon("download", 14)}Export CSV</button>` : ""}<div class="segmented" role="group" aria-label="Tracker view"><button data-tracker-view="list" aria-pressed="${state.trackerView === "list"}">Table</button><button data-tracker-view="board" aria-pressed="${state.trackerView === "board"}">Board</button></div>`;
    if (sectionId === "inbox") {
      const box = inboxSection();
      return `${pageHead("Tracker", box.description, box.actions)}${trackerSubnav(sectionId)}${connectNote()}${box.body}`;
    }
    if (sectionId === "pipeline") {
      const exportActions = headActions.replace(/<div class="segmented"[\s\S]*<\/div>$/, "");
      return `${pageHead("Tracker", "Where every submitted application stands, and the emails behind each move.", exportActions)}${trackerSubnav(sectionId)}${connectNote()}${pipelineSection()}`;
    }
    return `${pageHead("Tracker", "Every application with its status, the reason and the next step.", headActions)}${trackerSubnav(sectionId)}${connectNote()}${needsYouBanner()}${submitNote}${liveRunCard()}${pipelineSummary()}${failureInsights()}${state.trackerView === "board" ? `<div class="board">${board}</div>` : applicationsTable()}`;
  },
  resume() {
    const resumes = state.extension?.tailoredResumes || [];
    const tabs = [["list", "Resumes"], ["tailor", "Tailor for Job"], ["cover", "Cover Letter"]];
    const std1 = state.connected && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn primary small" data-download-pdf="one_page">${icon("download", 14)}1-Page PDF</button>` : `<a class="btn primary small" href="/api/resume/standard?variant=1page&download=1">${icon("download", 14)}1-Page PDF</a>`;
    const std2 = state.connected && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn small" data-download-pdf="master">${icon("download", 14)}Master PDF</button>` : `<a class="btn small" href="/api/resume/standard?variant=master&download=1">${icon("download", 14)}Master PDF</a>`;

    let bodyHtml = "";
    if (state.resumeTab === "list") {
      bodyHtml = `<section class="panel standard-res-panel"><div class="panel-head"><h2>Verified Base Resumes</h2><div class="head-actions">${std1}${std2}</div></div><p class="caption">Every tailored PDF is verified against your local evidence bank and strictly formatted to 1 page.</p></section>
        <div class="card-grid">${resumes.slice(0, 24).map((item) => `<article class="panel resume-card">${avatar(item.company || "Resume", "sm")}<div><strong>${esc(item.company || item.jobTitle || "Tailored resume")}</strong><small>${esc(item.fileName || "")}</small><small>${esc(when(item.createdAt))}</small></div><div class="resume-actions">${badge(item.verification?.passed === false ? "Needs review" : item.atsScore ? `${item.atsScore}% ATS` : "Verified", item.verification?.passed === false ? "warn" : "ok")}${item.id && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn small" data-download-pdf="${esc(item.id)}" data-company="${esc(item.company || "")}">${icon("download", 14)}PDF</button>` : ""}</div></article>`).join("") || `<section class="panel">${empty("No tailored resumes yet", "Switch to Tailor for Job or click Tailor PDF on any job posting.", `<button class="btn primary" data-resume-tab="tailor">Tailor for a job</button>`)}</section>`}</div>`;
    } else if (state.resumeTab === "tailor") {
      const td = state.tailorDraft;
      bodyHtml = `<div class="two-pane">
        <form id="tailor-resume-form" class="panel"><div class="panel-head"><h2>Target Role</h2></div>
          <div class="form-grid">
            <label>Company<input name="company" value="${esc(td.company)}" placeholder="e.g. Stripe" required></label>
            <label>Role title<input name="title" value="${esc(td.title)}" placeholder="e.g. Software Engineer" required></label>
            <label class="span-2">Job description<textarea name="description" rows="9" placeholder="Paste the full job description..." required>${esc(td.description)}</textarea></label>
          </div>
          <div class="form-actions"><button class="btn primary" type="submit" ${td.busy || !state.connected ? "disabled" : ""}>${icon("resume", 15)}${td.busy ? "Tailoring & verifying..." : "Tailor Verified 1-Page PDF"}</button></div>
        </form>
        <section class="panel"><div class="panel-head"><h2>Verification Output</h2>${td.result?.pdfBase64 ? `<button class="btn primary small" data-action="dl-tailor-draft">${icon("download", 14)}Download PDF</button>` : ""}</div>
          ${td.error ? `<div class="notice danger">${icon("alert")}<div>${esc(td.error)}</div></div>` : ""}
          ${td.result ? `<p><strong>${esc(td.result.fileName || "Tailored_Resume.pdf")}</strong> · ${badge(td.result.verification?.passed === false ? "Held" : "Verified", td.result.verification?.passed === false ? "warn" : "ok")} ${td.result.record?.atsScore ? badge(`${td.result.record.atsScore}% ATS`, "info") : ""}</p><div class="stack-sm">${(td.result.diff || td.result.record?.diff || []).slice(0, 6).map((item) => `<div class="diff"><del>${esc(item.before || item.original || "")}</del><ins>${esc(item.after || item.tailored || item.text || "")}</ins></div>`).join("") || "<p class='caption'>Compiled cleanly with verified bullets.</p>"}</div>` : "<p class='caption'>Run tailoring to generate a verified 1-page PDF and inspect every changed bullet.</p>"}
        </section>
      </div>`;
    } else {
      const cd = state.coverDraft;
      bodyHtml = `<div class="two-pane">
        <form id="cover-letter-form" class="panel"><div class="panel-head"><h2>Cover Letter Brief</h2></div>
          <div class="form-grid">
            <label>Company<input name="company" value="${esc(cd.company)}" placeholder="e.g. Anthropic" required></label>
            <label>Role title<input name="title" value="${esc(cd.title)}" placeholder="e.g. AI Evaluation Engineer" required></label>
            <label class="span-2">Tone<select name="tone">${["Concise & Technical", "Enthusiastic & Builder-Focused", "Executive & Impact-Driven"].map((t) => `<option value="${esc(t)}" ${cd.tone === t ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
            <label class="span-2">Job description<textarea name="description" rows="7" placeholder="Paste the job description..." required>${esc(cd.description)}</textarea></label>
          </div>
          <div class="form-actions"><button class="btn primary" type="submit" ${cd.busy || !state.connected ? "disabled" : ""}>${cd.busy ? "Drafting..." : "Generate Grounded Cover Letter"}</button></div>
        </form>
        <section class="panel"><div class="panel-head"><h2>Draft &amp; PDF</h2>${cd.text ? `<button class="btn primary small" data-action="dl-cover-pdf">${icon("download", 14)}Compile PDF</button>` : ""}</div>
          ${cd.error ? `<div class="notice danger">${icon("alert")}<div>${esc(cd.error)}</div></div>` : ""}
          <label class="stack-label"><span>Editable draft</span><textarea id="cover-draft-editor" rows="13" placeholder="Generated cover letter appears here...">${esc(cd.text)}</textarea></label>
        </section>
      </div>`;
    }
    return `${pageHead("Resume & Cover", "Tailor 1-page resumes and cover letters grounded strictly in your verified evidence.")}${connectNote()}
      <div class="tabs subtabs" role="tablist" aria-label="Resume tools">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.resumeTab === id}" data-resume-tab="${id}">${label}</button>`).join("")}</div>
      ${bodyHtml}`;
  },
  interview() {
    const pd = state.prepDraft;
    const prep = pd.result?.prep || state.extension?.interviewPreps?.[0]?.prep || null;
    const prepMeta = pd.result?.record || state.extension?.interviewPreps?.[0] || null;
    const upcoming = apps().filter((a) => outcomeOf(a) === "Interviewing").sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)).slice(0, 8);
    const interviews = `<section class="panel interviews"><div class="panel-head"><h2>Your interviews <span class="count-inline">${upcoming.length}</span></h2><small class="caption">Applications at an interview or assessment stage, from the Tracker and your inbox.</small></div>${upcoming.length ? `<div class="interview-list">${upcoming.map((a) => `<article class="interview-item">${avatar(a.company, "sm")}<div><strong>${esc(a.company || "Company")}</strong><small>${esc(a.status || "Interview")} · ${esc(a.role || "")}</small><small>${esc(when(a.updatedAt))}</small></div><button class="btn small" data-prep-for="${esc(a.id)}">${icon("interview", 13)}Prep for this round</button></article>`).join("")}</div>` : `<p class="caption">When an interview or assessment email arrives, or you move an application to an interview stage, it shows here with one click to prep.</p>`}</section>`;
    return `${pageHead("Interview Prep", "Role-specific technical questions, STAR stories, and pitch grounded in your real work.")}${connectNote()}${interviews}
      <div class="two-pane">
        <form id="interview-prep-form" class="panel"><div class="panel-head"><h2>Prepare for a Role</h2></div>
          <div class="form-grid">
            <label>Company<input name="company" value="${esc(pd.company)}" placeholder="e.g. Databricks" required></label>
            <label>Role title<input name="title" value="${esc(pd.title)}" placeholder="e.g. Software Engineer" required></label>
            <label class="span-2">Job description<textarea name="description" rows="7" placeholder="Paste the job description or key requirements..." required>${esc(pd.description)}</textarea></label>
          </div>
          <div class="form-actions"><button class="btn primary" type="submit" ${pd.busy || !state.connected ? "disabled" : ""}>${icon("interview", 15)}${pd.busy ? "Building prep kit..." : "Generate Interview Prep"}</button></div>
        </form>
        <div class="stack">
          ${pd.error ? `<div class="notice danger">${icon("alert")}<div>${esc(pd.error)}</div></div>` : ""}
          ${prep ? `
            ${section(`Elevator Pitch${prepMeta?.company ? ` · ${prepMeta.company}` : ""}`, `<p>${esc(prep.elevatorPitch || "")}</p>`)}
            ${section("Technical Questions", (prep.technicalQuestions || []).slice(0, 5).map((q) => `<div class="prep-item"><strong>${esc(q.question || q)}</strong>${q.talkingPoints || q.answer ? `<p class="caption">${esc(q.talkingPoints || q.answer)}</p>` : ""}</div>`).join("") || "<p class='caption'>None generated.</p>")}
            ${section("Behavioral Stories", (prep.behavioralStories || []).slice(0, 4).map((s) => `<div class="prep-item"><strong>${esc(s.prompt || s.title || s)}</strong>${s.story || s.star ? `<p class="caption">${esc(s.story || s.star)}</p>` : ""}</div>`).join("") || "<p class='caption'>None generated.</p>")}
            ${section("Questions to Ask", listItems((prep.questionsToAsk || []).slice(0, 5).map((q) => (typeof q === "string" ? q : q.question || "")), "None generated."))}
          ` : section("Prep Kit", empty("No prep generated yet", "Enter a company and job description to build grounded talking points and technical Q&A."))}
        </div>
      </div>`;
  },
  profile(tab) {
    // Deep link (#/profile/logins, from the popup or page widget): open that tab once, then
    // drop it from the address so the tab buttons keep working.
    if (tab && ["resume", "import", "identity", "experience", "answers", "logins"].includes(tab)) {
      state.profileTab = tab;
      history.replaceState(null, "", "#/profile");
    }
    const data = profile();
    if (!data) return `${pageHead("Profile & Vault", "One verified profile and answer vault powers every application.")}${connectNote()}`;
    const p = data.personal || {};
    const w = data.workAuthAndEEO || {};
    const creds = state.extension?.credentials || {};
    const savedAnswers = state.extension?.savedAnswers || [];
    const tabs = [["resume", "Resume"], ["import", "Import resume"], ["identity", "Identity & work auth"], ["experience", "Experience & skills"], ["answers", `Saved answers (${savedAnswers.length})`], ["logins", "Portal logins"]];
    const canSave = state.connected && canUse("JOBIFY_WEB_UPDATE_PROFILE");

    let tabBody = "";
    if (state.profileTab === "resume") {
      const { template: tpl, size: sz } = resumeLook();
      const canStyle = state.connected && canUse("JOBIFY_WEB_UPDATE_SETTINGS");
      const download = state.connected && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn dark small" data-download-pdf="one_page">${icon("download", 14)}Verified PDF</button>` : "";
      tabBody = `<div class="resume-tools"><span class="tl">Template</span><div class="segmented small" role="group" aria-label="Resume template">${[["classic", "Classic"], ["modern", "Modern"], ["serif", "Serif"]].map(([v, l]) => `<button data-pdf-template="${v}" aria-pressed="${tpl === v}" ${canStyle ? "" : "disabled"}>${l}</button>`).join("")}</div>
        <span class="tl">Size</span><div class="segmented small" role="group" aria-label="Resume text size">${[["small", "Small"], ["normal", "Normal"], ["large", "Large"]].map(([v, l]) => `<button data-pdf-size="${v}" aria-pressed="${sz === v}" ${canStyle ? "" : "disabled"}>${l}</button>`).join("")}</div>
        <span class="badge ok" title="Every resume is fitted to one page and checked before it's sent">${icon("check", 12)}Always one page</span><span class="spacer"></span>${canUse("PREVIEW_RESUME_TEMPLATE") ? `<button class="btn small" data-action="preview-template" ${state.connected ? "" : "disabled"}>${icon("external", 13)}Preview PDF</button>` : ""}<button class="btn small" data-action="print">${icon("resume", 14)}Print or save</button>${download}</div>
        <p class="caption">The template and size apply to every resume Jobify sends, tailored ones included. Tailored versions for each job are checked against your evidence before use.</p><div class="paper-wrap">${resumePaper(data)}</div>`;
    } else if (state.profileTab === "identity") {
      const prefs = data.preferences || {};
      tabBody = `<form id="profile-edit-form" class="two-pane">
        ${section("Contact & Links", `<div class="form-grid">
          <label>First name<input name="firstName" value="${esc(p.firstName || "")}"></label>
          <label>Last name<input name="lastName" value="${esc(p.lastName || "")}"></label>
          <label>Email<input name="email" type="email" value="${esc(p.email || "")}"></label>
          <label>Phone<input name="phone" value="${esc(p.phone || "")}"></label>
          <label class="span-2">Headline / Target role<input name="headline" value="${esc(p.headline || p.currentTitle || "")}"></label>
          <label>LinkedIn<input name="linkedin" value="${esc(p.linkedin || "")}"></label>
          <label>GitHub<input name="github" value="${esc(p.github || "")}"></label>
          <label>Middle name<input name="middleName" value="${esc(p.middleName || "")}"></label>
          <label>Preferred name<input name="preferredName" value="${esc(p.preferredName || "")}"></label>
          <label>Pronouns<input name="pronouns" value="${esc(p.pronouns || "")}" placeholder="Leave blank to skip"></label>
          <label>Portfolio<input name="portfolio" value="${esc(p.portfolio || "")}"></label>
          <label class="span-2">Street address<input name="streetAddress" value="${esc(p.streetAddress || "")}" autocomplete="street-address"></label>
          <label>ZIP / postal code<input name="postalCode" value="${esc(p.postalCode || "")}" autocomplete="postal-code"></label>
          <label>Highest degree<select name="highestDegree">${[["", "Not set"], ["High School", "High school"], ["Associate's Degree", "Associate's"], ["Bachelor's Degree", "Bachelor's"], ["Master's Degree", "Master's"], ["Doctorate / PhD", "Doctorate / PhD"]].map(([v, l]) => `<option value="${esc(v)}" ${(p.highestDegree || "") === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        </div>`)}
        ${section("Work Authorization & Defaults", `<div class="form-grid">
          <label>Authorized to work in US<select name="workAuthConfirmed"><option value="true" ${w.workAuthConfirmed ? "selected" : ""}>Yes (Confirmed)</option><option value="false" ${!w.workAuthConfirmed ? "selected" : ""}>No / Unconfirmed</option></select></label>
          <label>Visa status<input name="visaStatus" value="${esc(w.visaStatus || "")}" placeholder="e.g. F-1 OPT, H-1B"></label>
          <label>Require sponsorship<select name="requireSponsorship"><option value="Yes" ${w.requireSponsorship === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.requireSponsorship === "No" ? "selected" : ""}>No</option><option value="" ${!w.requireSponsorship ? "selected" : ""}>Not set</option></select></label>
          <label>Years experience<input name="yearsOfExperienceRange" value="${esc(p.yearsOfExperienceRange || "")}" placeholder="e.g. about 3 years"></label>
          <label class="span-2">Desired salary<input name="desiredSalaryDisplay" value="${esc(w.desiredSalaryDisplay || "")}" placeholder="e.g. $140,000 - $170,000"></label>
          <label>Legally authorized to work in the US<select name="authorizedUS">${ynOptions(w.authorizedUS)}</select></label>
          <label>Citizenship<input name="citizenship" value="${esc(w.citizenship || "")}" placeholder="Leave blank to be asked"></label>
        </div>`)}
        ${section("Screening answers", `<p class="caption">Answers to common yes/no questions on application forms. Leave one at "Not set" and Jobify holds the application for you to answer.</p><div class="form-grid">
          ${SCREENING_FIELDS.map(([key, label]) => `<label>${esc(label)}<select name="${key}">${ynOptions(key === "backgroundCheckConsent" && !w.backgroundCheckConfirmed ? "" : w[key])}</select></label>`).join("")}
        </div>`)}
        ${section("Voluntary self-identification", `<p class="caption">Optional. Copied into US equal-opportunity questions exactly as you type it, for example "Decline to self-identify". Blank fields are left for you.</p><div class="form-grid">
          ${EEO_FIELDS.map(([key, label]) => `<label>${esc(label)}<input name="${key}" value="${esc(w[key] || "")}"></label>`).join("")}
        </div>`)}
        ${section("Job preferences", `<p class="caption">Used for match scores in Browse jobs. Separate items with commas.</p><div class="form-grid">
          <label class="span-2">Target roles<input name="targetRoles" value="${esc((prefs.targetRoles || []).join(", "))}" placeholder="e.g. Software Engineer, Backend Engineer"></label>
          <label class="span-2">Preferred locations<input name="preferredLocations" value="${esc((prefs.preferredLocations || []).join(", "))}" placeholder="e.g. Remote, Austin, TX"></label>
          <label>Minimum salary (USD a year)<input name="minSalary" type="number" min="0" step="1000" value="${prefs.minSalary ? Number(prefs.minSalary) : ""}" placeholder="No minimum"></label>
          <label>Skip jobs mentioning<input name="dealbreakerExcludeKeywords" value="${esc((prefs.dealbreakerExcludeKeywords || []).join(", "))}" placeholder="e.g. clearance, unpaid"></label>
        </div>`)}
        ${section("Location & Work Preferences", `<p class="caption">Used for "Where are you located?", "Are you in the US?", office-days, relocation, and start-date questions. Leave a field blank and Jobify will ask you instead of guessing.</p><div class="form-grid">
          <label>City<input name="city" value="${esc(p.city || "")}" autocomplete="address-level2"></label>
          <label>State<input name="state" value="${esc(p.state || "")}" placeholder="e.g. Texas" autocomplete="address-level1"></label>
          <label>State code<input name="stateCode" value="${esc(p.stateCode || "")}" placeholder="e.g. TX" maxlength="3"></label>
          <label>Country<input name="country" value="${esc(p.country || "")}" placeholder="e.g. United States" autocomplete="country-name"></label>
          <label>Office preference<select name="workArrangement">${[["", "Not set (ask me)"], ["Remote", "Remote only"], ["Hybrid", "Hybrid"], ["On-site", "On-site"], ["Hybrid / Remote / On-site", "Any (remote, hybrid or on-site)"]].map(([v, l]) => `<option value="${esc(v)}" ${(w.workArrangement || "") === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
          <label>Willing to relocate<select name="willingToRelocate">${[["", "Not set (ask me)"], ["Yes", "Yes"], ["No", "No"]].map(([v, l]) => `<option value="${v}" ${(w.willingToRelocate || "") === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
          <label class="span-2">Earliest start<input name="earliestStartDate" value="${esc(w.earliestStartDate || "")}" placeholder="e.g. 2 weeks notice"></label>
        </div><div class="form-actions"><button class="btn primary" type="submit" ${canSave ? "" : "disabled"}>Save profile</button></div>`)}
      </form>`;
    } else if (state.profileTab === "experience") {
      // Rebuild the editor from the saved profile unless the user has unsaved edits.
      if (!state.savedEditor || (!state.savedEditor.dirty && state.savedEditor.profileRef !== data)) {
        state.savedEditor = newEditor(data, { profileRef: data, sections: { personal: false, summary: true, experience: true, education: true, skills: true, projects: true, certifications: true } });
      }
      const ed = state.savedEditor;
      tabBody = canSave
        ? `<div class="editor-stack" data-editor="saved">${renderLists(ed.draft)}
          <div class="editor-actions"><span class="caption">${ed.dirty ? "Unsaved changes" : "Everything is saved"}</span><span class="spacer"></span>
          <button class="btn small" data-action="reset-profile-editor" ${ed.dirty ? "" : "disabled"}>Discard changes</button>
          <button class="btn primary small" data-action="save-profile-editor">Save profile</button></div></div>`
        : connectNote();
    } else if (state.profileTab === "import") {
      if (!canUse("PARSE_RESUME_TEXT")) {
        tabBody = `<div class="notice info">${icon("alert")}<div>Resume import runs inside the extension. Open the Hub from the Jobify icon in Chrome.</div></div>`;
      } else if (state.importEditor) {
        const ed = state.importEditor;
        tabBody = `<div class="editor-stack" data-editor="import">${renderImportReview(ed, data)}${renderLists(ed.draft)}
          <div class="editor-actions"><span class="caption">Ticked sections replace what's saved.</span><span class="spacer"></span>
          <button class="btn small" data-action="discard-import">Discard</button>
          <button class="btn primary small" data-action="save-import">Save to profile</button></div></div>`;
      } else {
        const hasKey = Boolean(state.extension?.settings?.geminiApiKey);
        tabBody = `<form id="resume-import-form" class="panel import-form">
          <div class="panel-head"><h2>Import your resume</h2></div>
          <p class="caption">Jobify reads the file on this computer and fills a draft of your profile. You review every field before anything is saved.</p>
          <label class="stack-label"><span>Resume file (PDF, Word .docx or .txt)</span><input type="file" name="file" accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"></label>
          <label class="stack-label"><span>Or paste the text</span><textarea name="text" rows="6" placeholder="Paste your resume text here if the file can't be read (for example a scanned PDF)."></textarea></label>
          <label class="check-line"><input type="checkbox" name="useAi" ${hasKey ? "checked" : "disabled"}><span>Read with Gemini for better accuracy. ${hasKey ? "Sends the resume text to Google with your own key. Anything it returns that isn't in your resume is left out." : "Add a Gemini key in Settings to use this."}</span></label>
          ${state.importError ? `<div class="notice danger">${icon("alert")}<div>${esc(state.importError)}</div></div>` : ""}
          <div class="form-actions"><button class="btn primary" type="submit" ${state.importBusy ? "disabled" : ""}>${state.importBusy ? "Reading…" : `${icon("upload", 15)}Read resume`}</button></div>
        </form>`;
      }
    } else if (state.profileTab === "answers") {
      tabBody = `<div class="two-pane">
        <form id="saved-answer-form" class="panel"><div class="panel-head"><h2>Add Screening Answer</h2></div>
          <label class="stack-label"><span>Question / keyword label</span><input name="questionLabel" placeholder="e.g. Why are you interested in this role?" required></label>
          <label class="stack-label"><span>Verified answer</span><textarea name="answer" rows="5" placeholder="Write the exact answer Jobify should reuse..." required></textarea></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${state.connected && canUse("JOBIFY_WEB_UPSERT_SAVED_ANSWER") ? "" : "disabled"}>${icon("plus", 14)}Save answer</button></div>
        </form>
        ${section("Saved Answers Vault", savedAnswers.length ? `<input type="search" class="sa-search" data-sa-search placeholder="Search ${savedAnswers.length} saved answers" value="${esc(state.saSearch || "")}" aria-label="Search saved answers"><div class="stack-sm">${savedAnswers.filter((sa) => !state.saSearch || `${sa.questionLabel} ${sa.answer}`.toLowerCase().includes(state.saSearch.toLowerCase())).map(savedAnswerItem).join("")}</div>` : "<p class='caption'>No saved screening answers yet.</p>")}
      </div>`;
    } else {
      tabBody = `<div class="two-pane"><div class="pane-col">
        <form id="credentials-form" class="panel"><div class="panel-head"><h2>Career Portal Account</h2></div>
          <p class="caption">Stored locally in Chrome extension storage. Never sent to web pages or tracked in git.</p>
          <label class="stack-label"><span>Portal email</span><input name="portalEmail" type="email" value="${esc(creds.portalEmail || p.email || "")}" placeholder="you@example.com"></label>
          <label class="stack-label"><span>Portal password</span><input name="portalPassword" type="password" placeholder="${creds.portalPassword ? "Saved — enter new password to update" : "Set portal password"}" autocomplete="new-password"></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${IN_EXTENSION ? "" : "disabled"}>Save credentials</button></div>
        </form>

        ${section("Trusted Password Hosts", (creds.trustedPasswordHosts || []).length ? `<div class="skill-row wrap">${creds.trustedPasswordHosts.map((h) => `<span class="skill">${esc(h)}</span>`).join("")}</div>` : "<p class='caption'>Standard ATS domains are trusted automatically. Custom career domains ask for approval first.</p>")}
        </div>
        <form id="gmail-reader-form" class="panel"><div class="panel-head"><h2>Verification emails</h2>${creds.gmailAppPassword ? badge("App password saved", "ok") : ""}</div>
          <p class="caption">When a portal emails you a code, Jobify reads it from Gmail open in Chrome. For a steadier option, add a Gmail app password: the local Jobify server then reads the code from your inbox over IMAP. It signs in with your portal email, so that must be a Gmail address.</p>
          <p class="caption">Create one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">myaccount.google.com/apppasswords</a> (2-Step Verification must be on). It's stored only in Chrome on this computer and can read your whole inbox, so remove it when you're done job hunting.</p>
          <label class="stack-label"><span>Gmail app password</span><input name="gmailAppPassword" type="password" placeholder="${creds.gmailAppPassword ? "Saved — enter a new one to replace" : "16 letters, e.g. abcd efgh ijkl mnop"}" autocomplete="new-password" spellcheck="false"></label>
          ${state.gmailTest ? `<div class="notice ${state.gmailTest.ok ? "info" : "danger"}">${icon(state.gmailTest.ok ? "check" : "alert")}<div>${esc(state.gmailTest.message)}</div></div>` : ""}
          <div class="form-actions gap-actions">
            ${creds.gmailAppPassword ? `<button class="btn small" type="button" data-action="remove-gmail-app-password" ${IN_EXTENSION ? "" : "disabled"}>Remove</button>
            <button class="btn small" type="button" data-action="test-gmail-reader" ${IN_EXTENSION && canUse("TEST_GMAIL_READER") && !state.gmailTesting ? "" : "disabled"}>${state.gmailTesting ? "Testing…" : "Test Gmail reader"}</button>` : ""}
            <button class="btn primary small" type="submit" ${IN_EXTENSION ? "" : "disabled"}>Save app password</button>
          </div>
        </form>
      </div>`;
    }

    const importCta = !(data.workExperience || []).length && state.profileTab !== "import"
      ? `<div class="notice info">${icon("upload")}<div><strong>Start from your resume.</strong> Import a PDF or Word file to fill your experience, education and skills in one step.</div><button class="btn small primary" data-profile-tab="import">Import resume</button></div>`
      : "";
    return `${importCta}<div class="profile-bar"><div class="profile-pick">${avatar(p.fullName || "You", "sm")}<div><h1>${esc(p.fullName || "Your profile")}</h1><small>${esc(p.headline || p.currentTitle || "")}</small></div></div>
      <div class="seg-tabs" role="tablist" aria-label="Profile sections">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.profileTab === id}" data-profile-tab="${id}">${label}</button>`).join("")}</div></div>
      ${tabBody}`;
  },
  sources() {
    const health = state.feed?.health || [];
    const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
    const counts = {
      all: health.length,
      ok: health.filter((h) => h.status === "ok").length,
      failed: health.filter((h) => h.status !== "ok" && h.status !== "empty" && h.status !== "disabled").length,
      other: health.filter((h) => h.status === "empty" || h.status === "disabled").length
    };
    const sq = (state.sourcesQuery || "").trim().toLowerCase();
    const visible = health.filter((item) => {
      if (state.sourcesFilter === "ok" && item.status !== "ok") return false;
      if (state.sourcesFilter === "failed" && (item.status === "ok" || item.status === "empty" || item.status === "disabled")) return false;
      if (state.sourcesFilter === "other" && item.status !== "empty" && item.status !== "disabled") return false;
      if (sq && !`${item.company} ${item.source} ${item.sourceId}`.toLowerCase().includes(sq)) return false;
      return true;
    });
    return `${pageHead("Source Health", `${feedSummary(state.feed).healthy} of ${totalSources} sources are healthy. Last checked ${when(state.feed?.fetchedAt)}.`, `<button class="btn primary" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh", 15)}Check again</button>`)}${progressBar()}
      ${IN_EXTENSION ? `<form class="quick-url" data-add-source>
        <label class="sr-only" for="custom-source-type">Board type</label>
        <select id="custom-source-type" name="type"><option value="greenhouse">Greenhouse</option><option value="ashby">Ashby</option><option value="lever">Lever</option><option value="smartrecruiters">SmartRecruiters</option><option value="workable">Workable</option><option value="rippling">Rippling</option></select>
        <label class="sr-only" for="custom-source-slug">Board slug or career board URL</label>
        <input id="custom-source-slug" name="slug" placeholder="Board slug or URL (e.g. linear, figma, https://jobs.ashbyhq.com/clerk)" required>
        <button class="btn small primary" type="submit">${icon("plus", 14)}Add company board</button>
      </form>` : ""}
      ${state.customSources.length && IN_EXTENSION ? `<div class="saved-row">${state.customSources.map((s) => `<button class="chip" data-remove-source="${esc(s.id)}">${esc(s.company)} (${esc(s.type)}) ×</button>`).join("")}</div>` : ""}
      <div class="table-tools">
        <div class="seg-tabs" role="tablist" aria-label="Source status">${[["all", "All"], ["ok", "Healthy"], ["failed", "Failed"], ["other", "Off / Empty"]].map(([id, l]) => `<button role="tab" aria-selected="${state.sourcesFilter === id}" data-sources-filter="${id}">${l}<span>${counts[id]}</span></button>`).join("")}</div>
        <label class="search compact">${icon("search", 16)}<span class="sr-only">Search job boards</span><input id="sources-search" value="${esc(state.sourcesQuery || "")}" placeholder="Filter ${health.length} boards..."></label>
      </div>
      <div class="table-wrap" tabindex="0" aria-label="Source health table"><table><thead><tr><th>Source</th><th>Status</th><th>Last success</th><th>Jobs</th><th>Latency</th><th>Last error</th></tr></thead><tbody>${visible.map((item) => `<tr><td><span class="cell-co">${avatar(item.company, "sm")}<span><strong>${esc(item.company)}</strong><small>${esc(item.source)}</small></span></span></td><td>${pill(item.status === "ok" ? "Submitted" : item.status === "empty" || item.status === "disabled" || isBlocked(item) ? "Needs You" : "Failed").replace(/Submitted|Needs You|Failed/, item.status === "disabled" ? "off" : isBlocked(item) ? "blocked" : item.status)}</td><td>${esc(when(item.lastSuccessAt))}</td><td>${item.jobCount}</td><td>${(item.latencyMs / 1000).toFixed(1)}s</td><td>${esc(sourceErrorText(item))}</td></tr>`).join("")}</tbody></table>${health.length ? (visible.length ? "" : empty("No matching job boards", "Try clearing your search or switching filters.")) : skeleton()}</div>`;
  },
  portals() {
    const head = pageHead("Connected portals", "Every company career site Jobify has applied through, and whether you're signed in there.");
    if (!canUse("GET_PORTAL_ACCOUNTS")) return `${head}${empty("Open Jobify from the extension", "Sign-in status lives in your Chrome extension. Open the Hub from the Jobify icon to see it.")}`;
    if (!state.connected) return `${head}${connectNote()}`;
    const rows = state.portals || [];
    const needs = rows.filter((row) => row.needsAction);
    const passwordNote = state.portalHasPassword === false
      ? `<div class="notice">${icon("alert")}<div><strong>No portal password saved.</strong> Workday, iCIMS and similar sites need one account per company. Save one email and password in <a href="#/profile" data-profile-tab="logins">Profile → Portal logins</a> and Jobify uses it on every site.</div></div>`
      : "";
    const intro = `<div class="notice info">${icon("shield")}<div>Greenhouse, Lever, Ashby and SmartRecruiters let you apply as a guest, so they need no login. Workday, iCIMS, Taleo and SuccessFactors give each company its own account. Jobify signs in with your saved portal login and stops for you on CAPTCHAs, sign-up terms and email checks. Rows appear here after Jobify's first run on each site.</div></div>`;
    const stats = `<div class="portal-stats">${[["Sites", rows.length], ["Signed in", rows.filter((r) => r.hasAccount && !r.needsAction).length], ["No login needed", rows.filter((r) => r.status === "guest").length], ["Need you", needs.length]].map(([l, v]) => `<div class="panel stat"><small>${l}</small><strong>${v}</strong></div>`).join("")}</div>`;
    if (!rows.length) return `${head}${passwordNote}${intro}${empty("No portals yet", "Run a job from Browse jobs or Auto apply. Each company site it reaches shows up here with its sign-in status.", `<a class="btn primary" href="#/jobs">Browse jobs</a>`)}`;
    return `${head}${passwordNote}${intro}${stats}
      <div class="table-wrap" tabindex="0" aria-label="Connected portals"><table class="portal-table"><thead><tr><th>Company site</th><th>Portal</th><th>Status</th><th>What to do</th><th>Last used</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>${rows.map(portalRow).join("")}</tbody></table></div>`;
  },
  settings() {
    const settings = state.extension?.settings || {};
    const dryRunOn = settings.tailoringDryRun !== false;
    const canSave = state.connected && canUse("JOBIFY_WEB_UPDATE_SETTINGS");
    const navItems = [["Automation Safety", "Apply settings"], ["Resume tailoring", "Resume tailoring"], ["Job sources", "Job sources"], ["Appearance", "Appearance"], ["Local Data & Backup", "Data & backup"]];
    const links = [["#/queue", "Auto Apply lanes"], ["#/profile/logins", "Email & portal logins"], ["#/sources", "Job boards"], ["#/portals", "Connected portals"]];
    const settingsNav = `<nav class="settings-nav" aria-label="Settings sections">${navItems.map(([heading, label]) => `<button type="button" data-scroll-heading="${esc(heading)}">${esc(label)}</button>`).join("")}<hr>${links.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join("")}</nav>`;
    return `${pageHead("Settings", "How applications are sent, resume tailoring, job sources, appearance and backups.")}
      <div class="settings-layout">${settingsNav}<div class="settings-body">
        ${section("Appearance", `<div class="segmented" role="group" aria-label="Theme">${[["system", "System"], ["light", "Light"], ["dark", "Dark"]].map(([value, label]) => `<button data-theme-choice="${value}" aria-pressed="${local.get("themeChoice", "system") === value}">${label}</button>`).join("")}</div><p class="caption" style="margin-top:10px;">Shortcuts: <kbd>/</kbd> Search jobs · <kbd>⌘K</kbd> Command palette · <kbd>g</kbd> <kbd>j</kbd> Jobs</p>`)}
        <form id="settings-tailoring-form" class="panel"><div class="panel-head"><h2>Resume tailoring</h2>${badge(settings.resumeOptimization === "off" ? "Off" : "Honest", settings.resumeOptimization === "off" ? "neutral" : "ok")}</div>
          <div class="segmented" role="radiogroup" aria-label="Resume optimization">${[["honest", "Honest", "Rewrites and reorders your verified experience for each job. Every claim is checked against your evidence."], ["off", "Off", "Always sends your verified standard resume unchanged."]].map(([value, label, help]) => `<label class="seg-opt" title="${esc(help)}"><input type="radio" name="resumeOptimization" value="${value}" ${(settings.resumeOptimization || "honest") === value ? "checked" : ""}><span>${label}</span></label>`).join("")}</div>
          <p class="caption">Honest rewrites and reorders your verified experience for each job and checks every claim against your evidence. There is no "aggressive" mode: Jobify never adds skills, numbers or titles you can't back up.</p>
          <p class="caption">Template and text size are on <a href="#/profile/resume">Profile → Resume</a>, next to the preview.</p>
          <label class="stack-label"><span>Standing instructions for every tailored resume</span><textarea name="resumeInstructions" rows="3" maxlength="600" placeholder="e.g. Lead with evaluation and testing work. Keep the Jobify project.">${esc(settings.resumeInstructions || "")}</textarea><small class="caption">Style and emphasis only. Instructions can't add facts; the truth checks still apply.</small></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${canSave ? "" : "disabled"}>Save tailoring</button></div>
        </form>
        <form id="settings-safety-form" class="panel"><div class="panel-head"><h2>Automation Safety</h2>${badge(dryRunOn ? "Dry run ON" : "Dry run OFF", dryRunOn ? "ok" : "warn")}</div>
          <label class="toggle-row"><input type="checkbox" name="tailoringDryRun" ${dryRunOn ? "checked" : ""}><span><strong>Dry run mode</strong><small>Always hold before final submit so you can inspect the tailored resume and answers.</small></span></label>
          <label class="toggle-row"><input type="checkbox" name="autoSubmitEnabled" ${settings.autoSubmitEnabled !== false ? "checked" : ""}><span><strong>Allow final auto-submit (when Dry run is OFF)</strong><small>Submit automatically only after verified resume, work auth, sponsorship, and consent checks pass.</small></span></label>
          <label class="toggle-row"><input type="checkbox" name="allowSeniorTitles" ${settings.allowSeniorTitles ? "checked" : ""}><span><strong>Allow Senior / Staff titles</strong><small>Turn off to hold roles above your verified years of experience.</small></span></label>
          <label class="toggle-row"><input type="checkbox" name="notifyNeedsYou" ${settings.notifyNeedsYou !== false ? "checked" : ""}><span><strong>Notify me when a job needs me</strong><small>A browser notification while the Hub is open when an application stops for your answer or consent (your browser asks once). It names the company and what is needed, never your answers. The Jobify icon always shows how many are waiting.</small></span></label>
          <label class="toggle-row"><input type="checkbox" name="duplicateApplyGuard" ${settings.duplicateApplyGuard !== false ? "checked" : ""}><span><strong>Duplicate-application guard</strong><small>Skip jobs you already applied to (same posting, or same company and title within 90 days). Turn off only to re-apply on purpose.</small></span></label>
          <label class="stack-label"><span>Applications at once</span><select name="parallelRuns" aria-describedby="parallel-runs-help">${[1, 2, 3].map((n) => `<option value="${n}" ${parallelRunsFrom(settings) === n ? "selected" : ""}>${n === 1 ? "1 (one after another)" : `${n} at the same time`}</option>`).join("")}</select><small id="parallel-runs-help" class="caption">Each application runs in its own tab of Jobify's background window and passes every check on its own. More at once finishes a batch sooner but uses more of your computer.</small></label>
          <div class="form-grid">
            <label>Daily Auto Apply limit<input name="dailyAutoSubmitCap" type="number" min="1" max="200" value="${Number(settings.dailyAutoSubmitCap ?? 10)}"></label>
            <label>Same-company 30-day limit<input name="company30DayCap" type="number" min="1" max="25" value="${Number(settings.company30DayCap ?? 2)}"></label>
          </div>
          <small class="caption">Limits apply only to scheduled background Auto Apply lanes. Clicking Apply yourself is never blocked by these limits.</small>
          <label class="stack-label"><span>Gemini API key (stored locally in Chrome)</span><input name="geminiApiKey" type="password" placeholder="${settings.geminiApiKey ? "Saved — enter new key to replace" : "AIza..."}" autocomplete="off"></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${canSave ? "" : "disabled"}>Save safety settings</button></div>
        </form>
        <form id="settings-sources-form" class="panel"><div class="panel-head"><h2>Job sources</h2>${badge(settings.usajobsApiKey ? "USAJobs on" : "USAJobs off", settings.usajobsApiKey ? "ok" : "neutral")}</div>
          <p class="caption">USAJobs (federal tech roles) needs a free API key. Request one at <a href="https://developer.usajobs.gov/apirequest/" target="_blank" rel="noopener noreferrer">developer.usajobs.gov</a>; it arrives by email. Both values stay in this browser and are sent only to data.usajobs.gov.</p>
          <label class="stack-label"><span>USAJobs API key</span><input name="usajobsApiKey" type="password" placeholder="${settings.usajobsApiKey ? "Saved — enter new key to replace" : "Paste the key from the email"}" autocomplete="off"></label>
          <label class="stack-label"><span>Email you registered with USAJobs</span><input name="usajobsEmail" type="email" value="${esc(settings.usajobsEmail || "")}" autocomplete="off" placeholder="you@example.com"></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${canSave ? "" : "disabled"}>Save job sources</button>${settings.usajobsApiKey ? `<button class="btn small ghosted" type="button" data-action="usajobs-off" ${canSave ? "" : "disabled"}>Turn off USAJobs</button>` : ""}</div>
        </form>
        ${section("Local Data & Backup", `<p class="caption">Cached live roles: ${plural(state.feed?.jobs?.length || 0, "role")}. Manual applied: ${state.manualApplied.length}, hidden: ${state.hiddenIds.size}, hidden companies: ${state.hiddenCompanies.length}.</p><div class="head-actions"><button class="btn small" data-action="clear-cache">Refresh &amp; clear job cache</button>${state.hiddenIds.size || state.manualApplied.length || state.hiddenCompanies.length ? `<button class="btn small ghost" data-action="clear-hidden">Restore hidden jobs</button>` : ""}${IN_EXTENSION ? `<button class="btn small" data-action="export-backup">${icon("download", 14)}Export JSON</button><label class="btn small" for="import-backup-file">Import JSON<input id="import-backup-file" type="file" accept="application/json" hidden></label>` : ""}</div>${canUse("RESET_ACTIVITY") ? `<div class="kv start-fresh"><span><strong>Start fresh</strong><small>Clears the tracker, run logs, tailored resumes, cover letters and the inbox cache. Keeps your profile, settings, logins, saved answers and job feed. Jobs already sent stay blocked so nothing is applied to twice.</small></span><button class="btn small danger-ghost" data-action="start-fresh">${icon("trash", 14)}Start fresh</button></div>` : ""}`)}
        ${IN_EXTENSION ? aiAnswerLogSection() : ""}
        ${IN_EXTENSION ? section("Local Diagnostics (Redacted)", state.diagnostics.length ? `<div class="diag-list">${state.diagnostics.slice(-10).reverse().map((d) => `<div class="kv"><span><strong>${esc(d.scope)}</strong> · ${esc(d.message)}</span><small>${esc(ago(d.at))}</small></div>`).join("")}</div>` : "<p class='caption'>No recent warnings or errors recorded.</p>", `<button class="btn small ghost" data-action="load-diagnostics">Refresh log</button>`) : ""}
      </div></div>`;
  }
};

// ---- Tracker sections: Applications, Pipeline, Inbox ----
function trackerSubnav(active) {
  const unread = state.inbox ? (state.inbox.messages || []).filter((m) => !(state.inbox.readIds || []).includes(m.id)).length : 0;
  const items = [["apps", "Applications", "#/tracker", apps().length], ["pipeline", "Pipeline", "#/tracker/pipeline", 0], ["inbox", "Inbox", "#/inbox", unread]];
  return `<nav class="subnav" aria-label="Tracker sections">${items.map(([id, label, href, n]) => `<a href="${href}" ${active === id ? 'aria-current="page"' : ""}>${label}${n ? `<b>${n}</b>` : ""}</a>`).join("")}</nav>`;
}

function ensureInboxLoaded() {
  if (!canUse("GET_INBOX") || state.inbox || state.inboxLoading) return;
  state.inboxLoading = true;
  extensionRequest("GET_INBOX")
    .then((r) => { state.inbox = r?.ok ? { ...r.inbox, connected: r.connected } : { messages: [], readIds: [], alertJobs: [], connected: false }; })
    .catch(() => { state.inbox = { messages: [], readIds: [], alertJobs: [], connected: false }; })
    .finally(() => { state.inboxLoading = false; if (["inbox", "tracker", "jobs", "today"].includes(state.route)) render({ preserveFocus: true }); });
}

const MAIL_TONE = { Interview: "ok", Offer: "ok", Assessment: "ok", Rejection: "danger", Recruiter: "neutral", Applied: "neutral", Verification: "warn", Reminder: "warn", "Job alerts": "neutral" };
const senderName = (from = "") => String(from).replace(/<[^>]*>/, "").replace(/"/g, "").trim() || String(from);
const senderAddress = (from = "") => (String(from).match(/<([^>]+)>/) || [])[1] || "";

function inboxSection() {
  const description = "Job-search email from your Gmail, sorted by what it means. Rejections, interviews, assessments and offers move the matching application.";
  if (!canUse("GET_INBOX")) {
    return { description, actions: "", body: `<section class="panel">${empty("Open the Hub from the extension", "Reading Gmail needs the extension's Hub page (click the Jobify icon, then Open Hub). The web app can't reach your mail.")}</section>` };
  }
  ensureInboxLoaded();
  const inbox = state.inbox || { messages: [], readIds: [] };
  const read = new Set(inbox.readIds || []);
  const tab = state.inboxTab || "All";
  const q = String(state.inboxQuery || "").trim().toLowerCase();
  const counts = Object.fromEntries(EMAIL_CATEGORIES.map((c) => [c, inbox.messages.filter((m) => m.category === c).length]));
  const unread = inbox.messages.filter((m) => !read.has(m.id)).length;
  const list = inbox.messages
    .filter((m) => tab === "All" || (tab === "Unread" ? !read.has(m.id) : m.category === tab))
    .filter((m) => !q || `${m.from} ${m.subject} ${m.snippet} ${m.company}`.toLowerCase().includes(q));
  const shown = list.slice(0, state.inboxLimit || 50);
  const tabs = [["All", inbox.messages.length], ["Unread", unread], ...EMAIL_CATEGORIES.map((c) => [c, counts[c]])];
  const actions = `<button class="btn small" data-action="inbox-read-all" ${unread ? "" : "disabled"}>${icon("check", 13)}Mark all read</button><button class="btn small dark" data-action="inbox-sync" ${state.inboxSyncing ? "disabled" : ""}>${state.inboxSyncing ? '<i class="spin-dot"></i>Reading Gmail…' : `${icon("refresh", 14)}Sync now`}</button>`;
  const notConnected = inbox.connected === false ? `<div class="notice">${icon("shield")}<div><strong>Gmail isn't connected.</strong> Add your Gmail address and an app password in <a href="#/profile/logins">Profile → Portal logins</a>. Jobify reads mail read-only, through the local server, and nothing leaves this computer.</div></div>` : "";
  const rows = shown.map((m) => `<button type="button" class="mail-item ${read.has(m.id) ? "" : "unread"} ${state.inboxOpen === m.id ? "active" : ""}" data-mail-open="${esc(m.id)}">
      ${avatar(senderName(m.from), "sm")}<span class="mail-item-main"><span class="mail-item-top"><strong>${esc(senderName(m.from))}</strong><small>${esc(m.date ? ago(m.date) : "")}</small></span>
      <span class="mail-item-subject"><i class="mail-dot ${MAIL_TONE[m.category] || "neutral"}" title="${esc(m.category)}"></i>${esc(m.subject || "(no subject)")}</span>
      <small class="mail-item-snippet">${esc(m.snippet || "")}</small></span></button>`).join("");
  const open = inbox.messages.find((m) => m.id === state.inboxOpen);
  const body = `${notConnected}
    <div class="mail-tools"><div class="chip-tabs" role="tablist" aria-label="Email category">${tabs.map(([label, n]) => `<button role="tab" class="cat ${MAIL_TONE[label] || ""}" aria-selected="${tab === label}" data-inbox-tab="${esc(label)}">${esc(label)}${n ? ` <b>${n}</b>` : ""}</button>`).join("")}</div>
      <label class="search compact">${icon("search", 16)}<span class="sr-only">Search messages</span><input id="inbox-search" value="${esc(state.inboxQuery || "")}" placeholder="Search messages"></label></div>
    <div class="mail-pane">
      <div class="mail-list-col">${state.inboxLoading && !state.inbox ? skeleton() : rows || empty(inbox.messages.length ? "Nothing here" : "No job emails yet", inbox.messages.length ? "Try another category or search." : "Click Sync now to read the last 45 days of Gmail.")}
        ${list.length > shown.length ? `<p class="more-row"><button class="btn small" data-action="inbox-more">Show more · ${list.length - shown.length} left</button></p>` : list.length ? `<p class="caption more-row">Showing ${list.length} of ${inbox.messages.length}${inbox.syncedAt ? ` · last read ${esc(ago(inbox.syncedAt))}` : ""}</p>` : ""}</div>
      <div class="mail-read">${open ? mailReader(open) : `<div class="mail-empty">${icon("inbox", 22)}<p>Select a message to read</p></div>`}</div>
    </div>`;
  return { description, actions, body };
}

function mailReader(m) {
  const app = m.appId ? apps().find((a) => a.id === m.appId) : null;
  const gmail = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`subject:(${String(m.subject || "").slice(0, 120)})`)}`;
  const jobs = (m.alertJobs || []).slice(0, 25);
  return `<header class="mail-read-head">${avatar(senderName(m.from), "md")}<div><strong>${esc(senderName(m.from))}</strong><small>${esc(senderAddress(m.from))}${m.date ? ` · ${esc(new Date(m.date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}` : ""}</small></div>${badge(m.category, MAIL_TONE[m.category] || "neutral")}</header>
    <h2 class="mail-read-subject">${esc(m.subject || "(no subject)")}</h2>
    ${app ? `<a class="mail-app" href="#/tracker" data-tracker-query="${esc(app.company)}">${avatar(app.company, "sm")}<span><strong>${esc(app.company)}</strong> · ${esc(app.role || "")}</span>${pill(statusOf(app))}</a>` : ""}
    <div class="mail-body">${esc(m.body || m.snippet || "")}</div>
    ${jobs.length ? `<h3 class="mail-jobs-head">${plural(jobs.length, "job")} in this alert</h3><div class="alert-jobs">${jobs.map(alertJobRow).join("")}</div>` : ""}
    <div class="form-actions"><a class="btn small" href="${esc(gmail)}" target="_blank" rel="noreferrer">${icon("external", 13)}Open in Gmail</a></div>`;
}

// ---- Jobs from LinkedIn job-alert emails ----
const normKey = (text = "") => String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
function feedTwin(alertJob) {
  const c = normKey(alertJob.company);
  const t = normKey(alertJob.title);
  if (!c || !t) return null;
  return (state.feed?.jobs || []).find((job) => normKey(job.company) === c && normKey(job.title) === t) || null;
}
function alertJobRow(job) {
  const twin = feedTwin(job);
  const tracked = apps().find((a) => a.url === job.url || (normKey(a.company) === normKey(job.company) && normKey(a.role) === normKey(job.title)));
  return `<article class="alert-job">${avatar(job.company || job.title, "sm")}<div><strong>${esc(job.title)}</strong><small>${esc([job.company, job.location].filter(Boolean).join(" · "))}${job.receivedAt ? ` · ${esc(ago(job.receivedAt))}` : ""}</small></div>
    <div class="alert-job-actions">${tracked ? pill(statusOf(tracked)) : ""}${twin ? `<button class="btn small dark" data-open="${esc(twin.id)}" title="This posting is also on ${esc(twin.company)}'s own job board, so Jobify can apply to it">Open in Jobify</button>` : ""}
    <a class="btn small" href="${esc(job.url)}" target="_blank" rel="noreferrer">${icon("external", 13)}LinkedIn</a>${!tracked && canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn small" data-track-alert="${esc(job.jobId)}">${icon("plus", 13)}Track</button>` : ""}</div></article>`;
}
function linkedinAlertsStrip() {
  if (!canUse("GET_INBOX")) return "";
  ensureInboxLoaded();
  const all = state.inbox?.alertJobs || [];
  if (!all.length) return "";
  const appliedUrls = new Set(apps().map((a) => a.url));
  const fresh = all.filter((job) => !appliedUrls.has(job.url));
  if (!fresh.length) return "";
  const shown = fresh.slice(0, state.alertsExpanded ? 60 : 4);
  return `<section class="panel alerts-strip"><div class="panel-head"><h2>From your LinkedIn job alerts <span class="count-inline">${fresh.length}</span></h2><small class="caption">Read from alert emails in your Gmail. Jobs also on a company board open in Jobify; the rest open on LinkedIn.</small>${fresh.length > 4 ? `<button class="btn small" data-action="alerts-toggle">${state.alertsExpanded ? "Show fewer" : `Show all ${fresh.length}`}</button>` : ""}</div><div class="alert-jobs">${shown.map(alertJobRow).join("")}</div></section>`;
}

// ---- Pipeline: submitted applications by outcome, as a flow and as columns ----
function pipelineSection() {
  ensureInboxLoaded();
  const days = Number(state.pipelineDays ?? 180);
  const since = days ? Date.now() - days * 86400000 : 0;
  const submitted = apps().filter((app) => statusOf(app) === "Submitted").filter((app) => (Date.parse(app.appliedAt || app.createdAt || app.updatedAt || "") || 0) >= since);
  const order = ["Waiting", "Ghosted", "Interviewing", "Rejected", "Offer"];
  const groups = Object.fromEntries(order.map((k) => [k, []]));
  submitted.forEach((app) => groups[outcomeOf(app)]?.push(app));
  const mails = {};
  for (const m of state.inbox?.messages || []) if (m.appId) mails[m.appId] = (mails[m.appId] || 0) + 1;
  const range = `<label class="range-pick">Showing <select data-pipeline-days aria-label="Time range">${[[30, "Last 30 days"], [90, "Last 3 months"], [180, "Last 6 months"], [365, "Last year"], [0, "All time"]].map(([v, l]) => `<option value="${v}" ${days === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>`;
  if (!submitted.length) return `<div class="pipeline-tools">${range}</div><section class="panel">${empty("No submitted applications in this range", "Applications show here once they're submitted. Pick a longer range to see older ones.")}</section>`;
  const tone = { Waiting: "neutral", Ghosted: "warn", Interviewing: "ok", Rejected: "danger", Offer: "offer" };
  const label = { Waiting: "Waiting", Ghosted: "Ghosted", Interviewing: "Interviewing", Rejected: "Rejected", Offer: "Offer" };
  // Flow chart: one bar for everything applied, a ribbon to each outcome.
  const W = 900, H = 150, top = 8, nodeW = 12, gap = 10, left = 150, right = W - 170;
  const live = order.filter((k) => groups[k].length);
  const usable = H - top * 2 - gap * Math.max(0, live.length - 1);
  let yL = top, yR = top;
  const ribbons = [], nodes = [], labels = [];
  for (const k of live) {
    const h = Math.max(3, (groups[k].length / submitted.length) * usable);
    const hL = (groups[k].length / submitted.length) * (H - top * 2);
    ribbons.push(`<path class="flow-ribbon ${tone[k]}" d="M${left + nodeW},${yL} C${(left + right) / 2},${yL} ${(left + right) / 2},${yR} ${right},${yR} L${right},${yR + h} C${(left + right) / 2},${yR + h} ${(left + right) / 2},${yL + hL} ${left + nodeW},${yL + hL} Z"><title>${label[k]}: ${groups[k].length}</title></path>`);
    nodes.push(`<rect class="flow-node ${tone[k]}" x="${right}" y="${yR}" width="${nodeW}" height="${h}" rx="3"></rect>`);
    labels.push(`<text class="flow-label" x="${right + nodeW + 8}" y="${yR + h / 2 + 4}">${label[k]} (${groups[k].length})</text>`);
    yL += hL;
    yR += h + gap;
  }
  const svg = `<svg class="flow" viewBox="0 0 ${W} ${H}" role="img" aria-label="Applied ${submitted.length}: ${live.map((k) => `${label[k]} ${groups[k].length}`).join(", ")}">${ribbons.join("")}<rect class="flow-node applied" x="${left}" y="${top}" width="${nodeW}" height="${H - top * 2}" rx="3"></rect><text class="flow-label" x="${left - 10}" y="${H / 2 + 4}" text-anchor="end">Applied (${submitted.length})</text>${nodes.join("")}${labels.join("")}</svg>`;
  const card = (app) => `<article class="pipe-card">${avatar(app.company, "sm")}<div><strong>${esc(app.company || "Company")}</strong><small>${esc(app.role || "")}</small><small class="pipe-meta">${esc(when(app.appliedAt || app.createdAt || app.updatedAt))}${mails[app.id] ? ` · ${icon("inbox", 11)} ${plural(mails[app.id], "email")}` : ""}</small></div></article>`;
  const cols = order.map((k) => `<div class="pipe-col ${tone[k]}"><h3>${k === "Waiting" ? "Applied" : label[k]}<span>${groups[k].length}</span></h3>${groups[k].slice(0, 40).map(card).join("") || "<p class='caption'>No applications</p>"}${groups[k].length > 40 ? `<p class="caption">and ${groups[k].length - 40} more</p>` : ""}</div>`).join("");
  return `<div class="pipeline-tools">${range}<small class="caption">No reply in ${GHOSTED_DAYS} days counts as ghosted.</small></div><section class="panel flow-panel">${svg}</section><div class="pipe-board">${cols}</div>`;
}

function emptyFilters() {
  const reasons = explainEmptyQuery(state.feed, state.filters).filter((item) => item.wouldShow > 0).slice(0, 3);
  const actions = reasons.map((item) => `<button class="btn" data-drop-filter="${item.key}">Remove ${esc(item.label.toLowerCase())} · show ${item.wouldShow}</button>`).join("");
  return empty("No unapplied jobs match these filters", `${plural(state.feed?.jobs.length || 0, "live job")} are loaded.${reasons.length ? " Removing one filter would help." : ""}`, `<div class="detail-actions center">${actions}<button class="btn primary" data-action="clear-filters">Reset filters</button></div>`);
}

// The resume look saved in settings; the PDF writer reads the same two values.
function resumeLook() {
  const st = state.extension?.settings || {};
  return { template: ["classic", "modern", "serif"].includes(st.resumeTemplate) ? st.resumeTemplate : "classic", size: ["small", "normal", "large"].includes(st.resumeTextSize) ? st.resumeTextSize : "normal" };
}

async function saveResumeStyle(patch) {
  const clean = {};
  if (["classic", "modern", "serif"].includes(patch.resumeTemplate)) clean.resumeTemplate = patch.resumeTemplate;
  if (["small", "normal", "large"].includes(patch.resumeTextSize)) clean.resumeTextSize = patch.resumeTextSize;
  if (!Object.keys(clean).length) return;
  const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: clean });
  if (!resp?.ok) throw new Error(resp?.error || "Could not save the resume style.");
  if (state.extension) state.extension.settings = { ...(state.extension.settings || {}), ...clean };
  render();
  toast("Resume style saved. Every resume Jobify sends uses it.");
}

function resumePaper(p) {
  const look = resumeLook();
  const s = { template: look.template, font: look.template === "serif" ? "'Times New Roman', Times" : "Helvetica, Arial", size: (10.5 * ({ small: 0.95, normal: 1, large: 1.06 }[look.size])).toFixed(2), align: "left", fit: true };
  const personal = p.personal || {};
  const contact = [personal.locationDisplay, personal.email, personal.phone, String(personal.linkedin || "").replace(/^https?:\/\/(www\.)?/, "")].filter(Boolean);
  const bullet = (b) => esc(typeof b === "string" ? b : b?.text || "");
  return `<article class="paper tpl-${s.template} fit" style="--rf:${esc(s.font)};--rs:${Number(s.size)}pt;--ra:${s.align}">
    <header><h2>${esc(personal.fullName || "Your name")}</h2><p>${contact.map(esc).join(" | ")}</p></header>
    ${p.summary ? `<section><h3>Professional summary</h3><p>${esc(p.summary)}</p></section>` : ""}
    ${(p.education || []).length ? `<section><h3>Education</h3>${p.education.map((e) => `<div class="row"><span><b>${esc(e.school)}</b><br><i>${esc(e.degree)}${e.fieldOfStudy ? `, ${esc(e.fieldOfStudy)}` : ""}</i></span><span>${esc(e.period || "")}</span></div>`).join("")}</section>` : ""}
    ${Object.keys(p.skillsCategories || {}).length ? `<section><h3>Skills</h3>${Object.entries(p.skillsCategories).map(([group, list]) => `<p><b>${esc(group)}:</b> ${esc((list || []).join(", "))}</p>`).join("")}</section>` : ""}
    ${(p.workExperience || []).length ? `<section><h3>Work experience</h3>${p.workExperience.map((w) => `<div class="row"><span><b>${esc(w.company)}</b> | ${esc(w.title)}${w.location ? ` | ${esc(w.location)}` : ""}</span><span>${esc(w.period || "")}</span></div><ul>${[...(w.highlights || []), ...(w.subProjects || []).flatMap((sp) => sp.bullets || [])].slice(0, 10).map((b) => `<li>${bullet(b)}</li>`).join("")}</ul>`).join("")}</section>` : ""}
    ${(p.projects || []).length ? `<section><h3>Projects</h3>${p.projects.map((pr) => `<p><b>${esc(pr.name)}</b>${pr.stack ? ` | <i>${esc(pr.stack)}</i>` : ""}</p><ul>${(pr.bullets || []).slice(0, 3).map((b) => `<li>${bullet(b)}</li>`).join("")}</ul>`).join("")}</section>` : ""}
  </article>`;
}

// The applications table used on the Dashboard and in the Tracker: status tabs with counts, a
// company search, then one page of rows with rows-per-page and page buttons.
function applicationsTable({ perPage = state.trackerPerPage } = {}) {
  const tabs = ["All", ...STATUS_ORDER.filter((status) => status !== "Saved"), "Saved"];
  const q = state.trackerQuery.trim().toLowerCase();
  const counts = Object.fromEntries(tabs.map((tab) => [tab, tab === "All" ? apps().length : apps().filter((app) => statusOf(app) === tab).length]));
  const rows = apps().filter((app) => state.trackerTab === "All" || statusOf(app) === state.trackerTab).filter((app) => !q || `${app.company} ${app.role} ${app.location}`.toLowerCase().includes(q)).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(Math.max(1, state.appsPage), pages);
  const shown = rows.slice((page - 1) * perPage, page * perPage);
  const perKey = state.route === "today" ? "dashPerPage" : "trackerPerPage";
  const pageBtn = (n, label = String(n), aria = `Page ${n}`, disabled = false) => `<button class="pg ${n === page && label === String(n) ? "on" : ""}" data-page="${n}" aria-label="${aria}" ${n === page && label === String(n) ? 'aria-current="page"' : ""} ${disabled ? "disabled" : ""}>${label}</button>`;
  const near = [...new Set([1, page - 1, page, page + 1, pages])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const numbers = near.map((n, idx) => `${idx && n - near[idx - 1] > 1 ? '<span class="pg-gap" aria-hidden="true">…</span>' : ""}${pageBtn(n)}`).join("");
  const pager = total ? `<div class="pager-bar"><label class="per-page">Rows per page <select data-per-page="${perKey}" aria-label="Rows per page">${[12, 25, 50, 100].map((n) => `<option value="${n}" ${n === perPage ? "selected" : ""}>${n}</option>`).join("")}</select></label><span class="caption">Showing <strong>${((page - 1) * perPage + 1).toLocaleString()}–${Math.min(page * perPage, total).toLocaleString()}</strong> of <strong>${total.toLocaleString()}</strong></span><span class="spacer"></span>${pages > 1 ? `<nav class="pages" aria-label="Pages">${pageBtn(1, "«", "First page", page === 1)}${pageBtn(Math.max(1, page - 1), "‹", "Previous page", page === 1)}${numbers}${pageBtn(Math.min(pages, page + 1), "›", "Next page", page === pages)}${pageBtn(pages, "»", "Last page", page === pages)}</nav>` : ""}</div>` : "";
  return `<div class="apps-card"><div class="table-tools"><div class="seg-tabs" role="tablist" aria-label="Application status">${tabs.map((tab) => `<button role="tab" aria-selected="${tab === state.trackerTab}" data-tab="${tab}">${tab}<span>${counts[tab]}</span></button>`).join("")}</div><label class="search compact">${icon("search", 16)}<span class="sr-only">Search applications</span><input id="tracker-search" value="${esc(state.trackerQuery)}" placeholder="Search company or role"></label></div>
    <div class="apps-table"><div class="tr th" aria-hidden="true"><span>Company</span><span>Resume</span><span>Status</span><span>Applied</span><span></span></div>
    ${shown.map(applicationRow).join("") || `<div class="tr-empty">${empty(`Nothing in ${state.trackerTab}`, state.connected ? "Applications appear here as Jobify works, or log one yourself." : "Connect the extension to see your applications.")}</div>`}</div>
    ${pager}</div>`;
}

function applicationRow(app) {
  const status = statusOf(app);
  const activity = appLiveActivity(app);
  const open = state.expanded.has(app.id);
  const timeline = (app.timeline || []).slice(0, 6);
  const fields = app.fieldResults || [];
  const autoNow = canAutoSubmitNow();
  const canRetry = status !== "Submitted" && status !== "In Flight" && Boolean(app.url) && canUse("JOBIFY_WEB_AUTO_APPLY");
  const canOpenLive = (status === "In Flight" || status === "Needs You") && Boolean(app.workerTabId || app.url) && canUse("JOBIFY_WEB_OPEN_APP_TAB");
  const stageOptions = [...new Set([app.status, ...APP_STAGES].filter(Boolean))].map((stage) => `<option value="${esc(stage)}" ${app.status === stage ? "selected" : ""}>${esc(stage)}</option>`).join("");
  const answerCount = answerableFields(app.errorFields).length;
  const canAnswer = canAnswerApp(app);
  // One main action per row, the rest in the More menu.
  const primary = canAnswer
    ? `<button class="btn small dark" data-answer-app="${esc(app.id)}">${icon("review", 13)}${answerCount ? `Answer ${answerCount}` : "See options"}</button>`
    : status === "In Flight" && canOpenLive
    ? `<button class="btn small" data-open-app-tab="${esc(app.id)}" data-app-url="${esc(app.url || "")}" title="Show this application in Jobify's background window">${icon("external", 13)}Live tab</button>`
    : canRetry && status !== "Saved"
    ? `<button class="btn small ${autoNow ? "dark" : ""}" data-retry-app="${esc(app.id)}" ${state.connected ? "" : "disabled"}>${icon("play", 13)}${autoNow ? "Auto-apply" : "Re-run"}</button>`
    : "";
  const consent = (app.consentItems || []).slice(0, 1).map((item) => (IN_EXTENSION ? `<button class="menu-item" data-consent="${esc(item.key)}" title="${esc(item.label)}">I consent</button>` : "")).join("");
  const menuItems = [
    `<a class="menu-item" href="#/review/${encodeURIComponent(app.id)}">${icon("review", 14)}Open application</a>`,
    canOpenLive && status !== "In Flight" ? `<button class="menu-item" data-open-app-tab="${esc(app.id)}" data-app-url="${esc(app.url || "")}">${icon("external", 14)}Live tab</button>` : "",
    canRetry && primary.indexOf("data-retry-app") < 0 ? `<button class="menu-item" data-retry-app="${esc(app.id)}" ${state.connected ? "" : "disabled"}>${icon("play", 14)}${autoNow ? "Auto-apply" : "Re-run"}</button>` : "",
    consent,
    app.url ? `<a class="menu-item" href="${esc(app.url)}" target="_blank" rel="noreferrer">${icon("external", 14)}View job posting</a>` : "",
    canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<label class="menu-item menu-select">Stage<select class="stage-select" data-app-status="${esc(app.id)}" aria-label="Stage for ${esc(app.role || "application")} at ${esc(app.company || "")}">${stageOptions}</select></label>` : "",
    canUse("JOBIFY_WEB_DELETE_APPLICATION") ? `<button class="menu-item danger" data-del-app="${esc(app.id)}">${icon("trash", 14)}Delete</button>` : ""
  ].filter(Boolean).join("");
  const actions = `${primary}<details class="row-menu"><summary class="icon-btn small" aria-label="More actions for ${esc(app.role || "application")} at ${esc(app.company || "")}">⋯</summary><div class="menu">${menuItems}</div></details>`;
  const statusReasonHtml = status === "In Flight"
    ? `<small class="reason live-step-text">${esc(activity.stepLabel || "Starting application...")}</small>`
    : holdLabel(app) && canAnswer
    ? `<button type="button" class="reason link-btn needs-link" data-answer-app="${esc(app.id)}" title="Answer what this application needs">${esc(holdLabel(app))} ›</button>`
    : holdLabel(app)
    ? `<small class="reason">${esc(holdLabel(app))}</small>`
    : (activity.stepLabel || app.detail)
    ? `<small class="reason live-detail-text">${esc(activity.stepLabel || app.detail)}</small>`
    : "";
  const resumeCell = app.resumeUsed ? `<span class="badge ok" title="${esc(app.resumeUsed)}">${icon("check", 11)}Ready</span>` : status === "In Flight" ? `<span class="badge neutral">Preparing</span>` : "<small>—</small>";
  return `<div class="tr ${open ? "open" : ""}${status === "In Flight" ? " in-flight-row" : ""}"><span class="cell company-cell"><button class="icon-btn ghost small peek" data-expand="${esc(app.id)}" aria-expanded="${open}" aria-label="${open ? "Hide" : "Show"} details for ${esc(app.role || "application")}">${icon(open ? "close" : "plus", 12)}</button><a class="cell company" href="#/review/${encodeURIComponent(app.id)}">${avatar(app.company, "sm")}<span><strong>${esc(app.company || "Company")}</strong><small>${esc(app.role || "")}</small></span></a></span><span class="cell resume">${resumeCell}</span><span class="cell status">${pill(status)}${statusReasonHtml}</span><span class="cell when">${esc(ago(app.appliedAt || app.updatedAt || app.createdAt))}</span><span class="cell acts">${actions}</span>
    ${open ? `<div class="tr-expand"><p>${esc(app.detail || "No details recorded.")}</p><div class="two-col"><div><h3>Timeline</h3>${timeline.length ? `<ol class="timeline">${timeline.map((item) => `<li><time>${esc(when(item.date))}</time>${esc(item.event)}</li>`).join("")}</ol>` : "<p class='caption'>No events yet.</p>"}</div><div><h3>Fields</h3>${fields.length ? `<p class="caption">${fields.filter((f) => f.status === "filled").length} filled · ${fields.filter((f) => f.status === "unresolved").length} need you</p>${fields.filter((f) => f.status === "unresolved").slice(0, 5).map((f) => `<div class="kv"><span>${esc(f.label)}</span><small>${esc(f.reason)}</small></div>`).join("")}` : "<p class='caption'>No field results recorded.</p>"}${(app.fieldsReceipt || []).length ? `<h3>Receipt</h3>${app.fieldsReceipt.slice(0, 6).map((f) => `<div class="kv"><span>${esc(f.label)}</span><strong>${esc(f.value)}</strong></div>`).join("")}` : ""}</div></div><div class="detail-actions"><a class="btn small" href="#/review/${encodeURIComponent(app.id)}">Open application</a></div></div>` : ""}</div>`;
}

function renderChrome() {
  const inFlight = liveInFlightCount();
  document.body.classList.toggle("is-busy", Boolean(state.loading || state.run?.running || inFlight > 0));
  const needs = apps().filter((app) => statusOf(app) === "Needs You").length;
  const dryRunOn = state.extension?.settings?.tailoringDryRun !== false;
  const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const dry = state.extension?.settings ? `<button type="button" class="badge ${dryRunOn ? "ok" : "warn"} dry-toggle-btn" data-action="toggle-dry-run" title="${dryRunOn ? "Dry run is ON (holds before submit) — click to turn OFF" : "Auto-submit is ON — click to turn Dry run ON"}">${dryRunOn ? "Dry run on" : "Dry run off"}</button>` : "";
  const inFlightBadge = state.run?.running || inFlight > 0
    ? `<a class="badge ok live-flight-pill" href="#/tracker" data-jump-inflight title="View in-flight applications in Tracker"><i class="spin-dot" aria-hidden="true"></i>${inFlight || 1} in flight</a>`
    : "";
  $("#sidebar").innerHTML = "";
  $("#topbar").innerHTML = `<a class="brand" href="#/today"><span class="brand-mark">${icon("logo", 16)}</span><span>Jobify</span></a>
    <nav class="topnav" aria-label="Main">${NAV.map(([id, label]) => `<a href="#/${id}" ${state.route === id || (id === "tracker" && state.route === "inbox") ? 'aria-current="page"' : ""}>${label}${id === "tracker" && needs ? `<b class="count">${needs}</b>` : ""}</a>`).join("")}</nav>
    <span class="top-right">${inFlightBadge}${dry}<button class="icon-btn" data-action="palette" aria-label="Search, shortcut Command K">${icon("search", 16)}</button>${UTIL.map(([id, label, name]) => `<a class="icon-btn" href="#/${id}" aria-label="${label}" ${state.route === id ? 'aria-current="page"' : ""}>${icon(name, 16)}</a>`).join("")}${(() => { const label = state.connected ? "Extension connected" : state.connecting ? "Connecting to the extension" : "Extension offline"; return `<span class="connection ${state.connected ? "on" : state.connecting ? "connecting" : ""}" title="${label}"><i></i><span class="sr-only">${label}</span></span>`; })()}<button class="icon-btn" data-action="theme" aria-label="Switch to ${dark ? "light" : "dark"} theme">${icon(dark ? "sun" : "moon", 16)}</button></span>`;
}

let autoMoreObserver = null;
function bindAutoMoreObserver() {
  if (autoMoreObserver) {
    autoMoreObserver.disconnect();
    autoMoreObserver = null;
  }
  const trigger = $("[data-auto-more]");
  if (!trigger || typeof IntersectionObserver === "undefined") return;
  autoMoreObserver = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    autoMoreObserver?.disconnect();
    autoMoreObserver = null;
    state.visible += PAGE_SIZE;
    if ($("#jobs-dynamic-area")) updateJobsPartial();
    else render({ preserveFocus: true });
  }, { rootMargin: "320px" });
  autoMoreObserver.observe(trigger);
}

function updateJobsPartial() {
  const slot = $("#live-run-slot");
  if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
  if (state.route === "today" && $(".top-row")) {
    const top = dashboardTop();
    $(".top-row").innerHTML = top.map((job) => topMatchCard(job)).join("") || topRowFallback();
    const bulkBtn = $('[data-action="bulk-top"]');
    if (bulkBtn) {
      const autoNow = canAutoSubmitNow();
      bulkBtn.disabled = !(top.length && state.connected && !state.batchApplying);
      if (!state.batchApplying) {
        bulkBtn.innerHTML = `${icon("play", 14)}${autoNow ? "Apply" : "Prepare"} all ${top.length}${icon("arrow", 14)}`;
      }
    }
    renderDrawer();
    return;
  }
  const dyn = $("#jobs-dynamic-area");
  if (!dyn) return render({ preserveFocus: true });
  const { jobs, hiddenAppliedCount } = allJobsWithStats();
  const sub = $("#jobs-subtitle");
  if (sub) sub.textContent = jobsFilterSubtitle(jobs, hiddenAppliedCount);
  dyn.innerHTML = jobsResultsHtml(jobs, hiddenAppliedCount);
  renderDrawer();
  bindAutoMoreObserver();
}

function render({ preserveFocus = false } = {}) {
  const active = preserveFocus ? document.activeElement?.id : null;
  const position = active ? document.activeElement.selectionStart : null;
  const [route, arg] = location.hash.replace(/^#\/?/, "").split("/");
  const nextRoute = ROUTES.includes(route) ? route : "today";
  // A new page plays the entrance motion once; re-renders of the same page stay still.
  const pageChanged = `${nextRoute}/${arg || ""}` !== state.lastPage;
  if (pageChanged && nextRoute !== state.route) state.appsPage = 1;
  state.route = nextRoute;
  state.lastPage = `${nextRoute}/${arg || ""}`;
  renderChrome();
  const main = $("#main");
  main.innerHTML = views[state.route](arg ? decodeURIComponent(arg) : undefined);
  if (pageChanged && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    main.classList.remove("enter");
    void main.offsetWidth;
    main.classList.add("enter");
    clearTimeout(state.enterTimer);
    state.enterTimer = setTimeout(() => main.classList.remove("enter"), 1100);
  }
  document.title = `${TITLES[state.route]} · Jobify`;
  renderDrawer();
  bindAutoMoreObserver();
  if (active) {
    const element = document.getElementById(active);
    element?.focus();
    if (position !== null) element?.setSelectionRange?.(position, position);
  }
}

function toast(message, action) {
  const node = document.createElement("div");
  node.className = "toast";
  const label = typeof action === "function" ? "Undo" : action?.label;
  const onClick = typeof action === "function" ? action : action?.onClick;
  node.innerHTML = `<span>${esc(message)}</span>${onClick && label ? `<button class="btn small">${esc(label)}</button>` : ""}`;
  if (onClick && label) {
    node.querySelector("button")?.addEventListener("click", () => {
      onClick();
      node.remove();
    });
  }
  $("#toasts").append(node);
  setTimeout(() => node.remove(), 5000);
}

let scoresFetchInFlight = null;
// With the extension connected its scores win (they include profile edits made in the extension).
// Without it, the web app scores the feed itself from the local scoring profile.
const scoresOnTheWeb = () => !IN_EXTENSION && !state.connected;
async function fetchScoresFromExtension() {
  if (!state.connected && !scoresOnTheWeb()) return;
  if (scoresFetchInFlight) return scoresFetchInFlight;
  scoresFetchInFlight = (async () => {
    try {
      if (scoresOnTheWeb()) {
        const scoreProfile = await loadScoreProfile();
        const scores = scoreProfile ? await scoreJobsLocally(state.feed?.jobs || [], scoreProfile, { isCancelled: () => state.connected }) : null;
        if (scores) state.scores = scores;
        return;
      }
      const resp = await extensionRequest("JOBIFY_WEB_GET_SCORES", {}, 15000);
      if (resp?.ok && Array.isArray(resp.scores)) {
        state.scores = new Map(resp.scores);
      }
    } catch (err) {
      console.warn("Could not fetch job scores", err);
    } finally {
      scoresFetchInFlight = null;
    }
  })();
  return scoresFetchInFlight;
}

function refreshScoresInBackground() {
  if ((!state.connected && !scoresOnTheWeb()) || !SCORE_ROUTES.has(state.route)) return;
  fetchScoresFromExtension().then(() => {
    if (!SCORE_ROUTES.has(state.route)) return;
    if ($("#jobs-dynamic-area") || $(".top-row")) updateJobsPartial();
    else render({ preserveFocus: true });
  });
}

// queueIfBusy: a change that needs a fresh read (a newly saved source key) runs another refresh
// once the current one ends, instead of being dropped.
// The extension reads the job boards itself, inside each board's rate limit and with a rest for
// boards that showed a bot check. When it is connected, the web Hub asks it for the feed instead
// of reading all the boards a second time from the same connection. Without it, the Hub reads them.
async function feedFromExtension() {
  if (IN_EXTENSION) return null;
  for (let waited = 0; state.connecting && waited < 4000; waited += 200) await new Promise((r) => setTimeout(r, 200));
  if (!state.connected || !canUse("JOBIFY_WEB_GET_FEED")) return null;
  const caption = $(".progress-caption");
  if (caption) caption.textContent = "Refreshing in the Jobify extension…";
  const resp = await extensionRequest("JOBIFY_WEB_GET_FEED", { force: true }, 180000).catch((err) => {
    console.warn("[Jobify] Extension feed refresh failed, reading boards directly", err);
    return null;
  });
  return resp?.ok && Array.isArray(resp.feed?.jobs) && resp.feed.jobs.length ? resp.feed : null;
}

async function refreshFeed({ queueIfBusy = false, silent = false } = {}) {
  if (state.loading) {
    if (queueIfBusy) state.refreshAgain = true;
    return;
  }
  state.loading = true;
  state.feedError = "";
  const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
  state.progress = { completed: 0, total: totalSources };
  const prevIds = new Set(state.feed?.partial ? [] : (state.feed?.jobs || []).map((j) => j.id));
  render({ preserveFocus: true });
  try {
    const freshFeed = (await feedFromExtension()) || await loadLiveFeed(state.feed, (progress) => {
      state.progress = progress;
      const bar = $(".progress span");
      if (bar) bar.style.width = `${Math.round((progress.completed / Math.max(1, progress.total)) * 100)}%`;
      const caption = $(".progress-caption");
      if (caption) caption.textContent = `Checked ${progress.completed} of ${progress.total} live company boards`;
    }, state.customSources, (partial) => {
      // Stream partial jobs during initial fill or whenever partial results exceed our current count.
      const curCount = state.feed?.jobs?.length || 0;
      if (curCount && !state.feed?.partial && (partial?.jobs?.length || 0) <= curCount) return;
      state.feed = partial;
      if (FEED_ROUTES.has(state.route)) {
        if ($("#jobs-dynamic-area") || $(".top-row")) updateJobsPartial();
        else render({ preserveFocus: true });
      } else {
        renderChrome();
      }
    });
    state.feed = freshFeed;
    if (prevIds.size > 0) {
      state.newJobIds = new Set(freshFeed.jobs.filter((j) => !prevIds.has(j.id)).map((j) => j.id));
    }
    await writeCachedFeed(freshFeed);
    if (SCORE_ROUTES.has(state.route)) await fetchScoresFromExtension();
    const summary = feedSummary(freshFeed);
    const newCount = state.newJobIds.size;
    if (prevIds.size > 0 && (!silent || newCount > 0)) {
      toast(
        silent
          ? `${plural(newCount, "new live job")} just arrived`
          : `Checked ${summary.healthy}/${summary.sources} boards · ${plural(summary.total, "live job")}${newCount ? ` · ${newCount} new` : " · up to date"}`
      );
    }
  } catch (err) {
    state.feedError = err.message;
  } finally {
    state.loading = false;
    if (FEED_ROUTES.has(state.route)) render({ preserveFocus: true });
    else renderChrome();
    if (state.refreshAgain) {
      state.refreshAgain = false;
      setTimeout(() => refreshFeed(), 0);
    }
  }
}

// Browser notification while the Hub is open, for jobs that newly stopped for the user. Changes
// are gathered for a few seconds so a batch gives one notification.
let pendingNeedsYou = [];
let needsYouTimer = null;
function queueNeedsYouNotice(before, after) {
  if (state.extension?.settings?.notifyNeedsYou === false) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const fresh = newlyWaiting(before || [], after || []);
  if (!fresh.length) return;
  pendingNeedsYou = [...pendingNeedsYou.filter((app) => !fresh.some((f) => f.id === app.id)), ...fresh];
  clearTimeout(needsYouTimer);
  needsYouTimer = setTimeout(() => {
    const notice = needsYouNotice(pendingNeedsYou, HOLD_TEXT);
    pendingNeedsYou = [];
    if (!notice) return;
    try {
      const note = new Notification(notice.title, { body: notice.message, tag: "jobify-needs-you", icon: "/assets/icon128.png" });
      note.onclick = () => {
        window.focus();
        location.hash = "#/tracker";
        note.close();
      };
    } catch (err) {
      console.warn("[Jobify] Notification not shown", err);
    }
  }, 4000);
}

async function syncExtension({ skipActiveGrid = false } = {}) {
  const animBusy = () => (state.exitingJobs.size > 0 || state.batchApplying || skipActiveGrid) && Boolean($("#jobs-dynamic-area") || $(".top-row") || $(".product-panel"));
  try {
    const ping = await extensionRequest("JOBIFY_WEB_PING", {}, 900);
    state.connected = Boolean(ping?.connected);
    if (state.connected || IN_EXTENSION) state.connecting = false;
    if (state.connected) {
      const response = await extensionRequest("JOBIFY_WEB_GET_STATE");
      state.extension = response?.state || null;
      state.run = response?.autoApplyStatus || state.run;
      if (animBusy()) {
        renderChrome();
        const slot = $("#live-run-slot");
        if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
      } else {
        render({ preserveFocus: true });
      }
      if (IN_EXTENSION) {
        const [autoCfg, portals, diag, aiLog] = await Promise.all([
          extensionRequest("GET_AUTO_APPLY_CONFIG").catch(() => null),
          extensionRequest("GET_PORTAL_ACCOUNTS").catch((err) => { console.warn("[Jobify] Connected portals unavailable", err); return null; }),
          extensionRequest("GET_DIAGNOSTICS_LOG").catch(() => null),
          state.route === "settings" ? extensionRequest("GET_AI_ANSWER_LOG").catch(() => null) : null
        ]);
        if (aiLog?.ok) state.aiAnswerLog = aiLog;
        if (autoCfg?.config) state.autoConfig = autoCfg.config;
        if (portals?.ok) { state.portals = portals.portals; state.portalHasPassword = portals.hasPortalPassword; }
        if (diag?.ok && Array.isArray(diag.entries)) state.diagnostics = diag.entries;
      } else if (canUse("JOBIFY_WEB_GET_FEED")) {
        const extFeedResp = await extensionRequest("JOBIFY_WEB_GET_FEED", { force: false }, 2500).catch(() => null);
        const extFeed = extFeedResp?.ok ? extFeedResp.feed : null;
        if (extFeed?.jobs?.length && extFeed.jobs.length > (state.feed?.jobs?.length || 0)) {
          state.feed = extFeed;
          await writeCachedFeed(extFeed);
        }
      }
      if (!animBusy()) refreshScoresInBackground();
    }
  } catch {
    state.connected = false;
    state.extension = null;
    if (IN_EXTENSION) state.connecting = false;
  }
  if (animBusy()) {
    renderChrome();
    const slot = $("#live-run-slot");
    if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
  } else {
    render({ preserveFocus: true });
  }
}

async function openJob(id) {
  state.selectedId = id;
  state.mobileDetailOpen = true;
  state.detailTab = "overview";
  state.detailError = "";
  const job = findJob(id);
  state.detailLoading = Boolean(job && job.descriptionStatus !== "full");
  render();
  if (!state.detailLoading) return;
  try {
    const detailed = await loadJobDetail(job);
    state.feed.jobs = state.feed.jobs.map((item) => (item.id === id ? detailed : item));
    await writeCachedFeed(state.feed);
    await fetchScoresFromExtension();
  } catch (err) {
    state.detailError = err.message;
  } finally {
    state.detailLoading = false;
    render();
  }
}

function toggleSaved(id) {
  const before = [...state.savedJobs];
  state.savedJobs = before.includes(id) ? before.filter((item) => item !== id) : [...before, id];
  local.set("savedJobs", state.savedJobs);
  render();
  toast(before.includes(id) ? "Removed from saved jobs" : "Saved job", () => {
    state.savedJobs = before;
    local.set("savedJobs", before);
    render();
  });
}

async function markAppliedJob(id) {
  const job = findJob(id);
  if (!job) return;
  const beforeManual = [...state.manualApplied];
  const entry = { id: job.id, url: job.url, company: job.company, title: job.title, markedAt: new Date().toISOString() };
  state.manualApplied = [...beforeManual.filter((m) => m.id !== job.id), entry];
  if (state.selectedId === id) {
    state.selectedId = null;
    state.mobileDetailOpen = false;
  }
  await saveLists();
  if (state.connected && canUse("JOBIFY_WEB_UPSERT_APPLICATION")) {
    await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", {
      application: { company: job.company, role: job.title, location: job.location, ats: job.ats, url: job.url, status: "Applied", pipelineStage: "submitted", stepLabel: "Marked as already applied" }
    }).catch((err) => console.warn("Could not log applied job in tracker", err));
    await syncExtension();
  } else {
    render();
  }
  toast(`Marked ${job.company} — ${job.title} as applied`, async () => {
    state.manualApplied = beforeManual;
    await saveLists();
    render();
  });
}

async function hideJobById(id) {
  const job = findJob(id);
  const beforeHidden = new Set(state.hiddenIds);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const cards = !reduced ? [...document.querySelectorAll(`[data-job="${CSS.escape(id)}"]`)] : [];
  state.hiddenIds.add(id);
  if (state.selectedId === id) {
    state.selectedId = null;
    state.mobileDetailOpen = false;
  }
  const saved = saveLists();
  if (cards.length && ($("#jobs-dynamic-area") || $(".top-row"))) {
    cards.forEach((c) => c.classList.add("card-pass-out"));
    await Promise.all([saved, new Promise((r) => setTimeout(r, 110))]);
    updateJobsPartial();
    renderChrome();
  } else {
    await saved;
    render();
  }
  toast(job ? `Hidden ${job.title}` : "Hidden job", async () => {
    state.hiddenIds = beforeHidden;
    await saveLists();
    render();
  });
}

function setTheme(choice) {
  local.set("themeChoice", choice);
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  try {
    if (choice === "system") localStorage.removeItem("jobify.theme");
    else localStorage.setItem("jobify.theme", choice);
  } catch (err) {
    console.warn("Theme could not be saved", err);
  }
  render();
}

function openModal(html) {
  const modal = $("#modal");
  modal.className = "modal";
  modal.innerHTML = html;
  if (!modal.open) modal.showModal();
}

function openUrlModal() {
  const autoNow = canAutoSubmitNow();
  openModal(`<h2>${autoNow ? "Auto-apply job links" : "Prepare job links"}</h2><p class="caption">Paste one link or up to ${MAX_PASTED_LINKS}, one per line: Greenhouse, Ashby, Lever, Workday, iCIMS or any company career page. They run ${runsAtOnceText()}. ${autoNow ? "Each one submits only if every truth, work auth, sponsorship and consent check passes." : "Dry run is on, so each one is prepared and held before submit."} Jobs you already applied to are skipped.</p><form data-url-prepare><label class="stack-label"><span>Job links</span><textarea id="modal-job-url" rows="6" placeholder="https://job-boards.greenhouse.io/company/jobs/123\nhttps://jobs.lever.co/company/abc" spellcheck="false" required></textarea></label><p class="caption" id="modal-link-count" aria-live="polite"></p><div class="modal-actions"><button class="btn" type="button" data-close-modal>Cancel</button><button class="btn primary" type="submit">${icon("play", 14)}${autoNow ? "Auto-apply" : "Prepare in dry run"}</button></div></form>`);
  $("#modal-job-url")?.focus();
}

function linkCountText(text) {
  const { links, invalid, duplicates, overLimit } = parseJobLinks(text);
  if (!links.length && !invalid.length) return "";
  return [
    plural(links.length, "link"),
    duplicates ? `${duplicates} repeated` : "",
    invalid.length ? `${invalid.length} not a valid link` : "",
    overLimit ? `${overLimit} over the limit of ${MAX_PASTED_LINKS}, not added` : ""
  ].filter(Boolean).join(" · ");
}

// Queues each pasted link through the same launch path as a single job, so the duplicate
// guard, LinkedIn fence and every verification and consent hold apply to each one.
async function launchPastedLinks(text) {
  const { links, invalid, overLimit } = parseJobLinks(text);
  if (!links.length) throw new Error(invalid.length ? `That isn't a job link: ${invalid[0]}` : "Paste at least one job link.");
  const autoSubmit = canAutoSubmitNow();
  const queued = [];
  const skipped = [];
  for (const url of links) {
    try {
      const resp = await extensionRequest("JOBIFY_WEB_AUTO_APPLY", { url, options: { tailorResume: true, autoSubmit, manualApply: true } }, 8000);
      if (resp?.ok) queued.push(url);
      else skipped.push({ url, reason: resp?.error || (resp?.alreadyApplied ? "Already applied." : "Could not start.") });
    } catch (err) {
      skipped.push({ url, reason: err?.message || String(err) });
    }
  }
  for (const bad of invalid) skipped.push({ url: bad, reason: "Not a valid link." });
  await syncExtension();
  if (!skipped.length && !overLimit) {
    toast(`${plural(queued.length, "job")} queued ${autoSubmit ? "for auto-apply" : "for a dry run"}. They run in Jobify's background window; track them in Tracker.`);
    return;
  }
  openModal(`<h2>${plural(queued.length, "job")} queued</h2><p class="caption">${queued.length ? `They run ${runsAtOnceText()} ${autoSubmit ? "and submit only when every check passes" : "in dry run"}. Track progress in Tracker. ` : ""}${skipped.length ? `${plural(skipped.length, "link")} not added:` : ""}${overLimit ? ` ${overLimit} more over the limit of ${MAX_PASTED_LINKS} were not added; paste them next.` : ""}</p>
    ${skipped.length ? `<ul class="link-results">${skipped.map((x) => `<li><span class="link-url">${esc(x.url)}</span><small>${esc(x.reason)}</small></li>`).join("")}</ul>` : ""}
    <div class="modal-actions">${queued.length ? `<a class="btn" href="#/tracker" data-close-modal>Open Tracker</a>` : ""}<button class="btn primary" type="button" data-close-modal>Done</button></div>`);
}

function openLogAppModal() {
  openModal(`<h2>Log external application</h2><p class="caption">Applications logged here are tracked in your pipeline and automatically hidden from Jobs.</p><form data-log-app><div class="form-grid"><label>Company<input name="company" placeholder="e.g. Stripe" required></label><label>Role title<input name="role" placeholder="e.g. Software Engineer" required></label><label class="span-2">Posting URL<input name="url" type="url" placeholder="https://..."></label><label>Location<input name="location" placeholder="Remote / City"></label><label>Stage<select name="status">${APP_STAGES.map((s) => `<option value="${esc(s)}" ${s === "Applied" ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label></div><div class="modal-actions"><button class="btn" type="button" data-close-modal>Cancel</button><button class="btn primary" type="submit">Save application</button></div></form>`);
}

const failingApps = () => apps().filter((app) => ["Failed", "Needs You"].includes(statusOf(app)));

function failureGroups() {
  const groups = new Map();
  for (const app of failingApps()) {
    const key = app.holdReason || (statusOf(app) === "Failed" ? "failed_" + String(app.stepLabel || app.detail || "unknown").toLowerCase().replace(/[^a-z]+/g, "_").slice(0, 40) : "needs_review");
    if (!groups.has(key)) groups.set(key, { key, label: HOLD_TEXT[app.holdReason] || (app.holdReason ? app.holdReason.replace(/_/g, " ") : app.stepLabel || "Failed"), apps: [] });
    groups.get(key).apps.push(app);
  }
  return [...groups.values()].sort((a, b) => b.apps.length - a.apps.length);
}

// Lanes being edited on the Auto Apply panel; copied from the saved config until saved.
const MAX_LANES = 5;
const MAX_RUN_TIMES = 4;
const browseFiltersForLane = () => Object.fromEntries(Object.entries(state.filters).filter(([key, value]) => !["hideApplied", "onlySaved", "onlyNew", "sortBy"].includes(key) && !(Array.isArray(value) && !value.length) && value !== "" && value !== "ALL" && value !== "0"));
function autoLanes() {
  if (!state.autoLanesDraft) {
    const c = state.autoConfig || {};
    state.autoLanesDraft = (Array.isArray(c.lanes) && c.lanes.length ? c.lanes : [{ id: "default", name: "Default", enabled: true, minScore: c.minScore ?? 70, filters: c.filters || {} }]).map((l) => ({ ...l }));
  }
  return state.autoLanesDraft;
}
function filterSummary(filters = {}) {
  const parts = Object.entries(filters).map(([k, v]) => (Array.isArray(v) ? v.join(", ") : k === "query" ? `"${v}"` : k === "sponsorship" && v === "not_blocked" ? "open to visa holders" : k === "maxHoursAgo" ? `last ${v}h` : k === "experienceRange" ? `${v} yrs` : String(v))).filter(Boolean);
  return parts.length ? parts.join(" · ") : "All live jobs";
}
function hourLabel(h) {
  const n = Number(h);
  return `${n % 12 || 12}${n < 12 ? " AM" : " PM"}`;
}

// Right column on Auto apply: lanes, run times and today's use of the daily limit.
function autoSideSummary() {
  if (!canUse("SET_AUTO_APPLY_CONFIG")) return `<section class="side-sum"><h3>Lanes</h3><p class="caption">Lanes, run times and the daily limit are set in the extension's Hub.</p></section>`;
  const c = state.autoConfig || { enabled: false, dailyCap: 10 };
  const lanes = autoLanes();
  const runHours = Array.isArray(c.runHours) ? c.runHours : [];
  const today = new Date().toDateString();
  const used = apps().filter((app) => app.autoDiscovered && new Date(app.createdAt || 0).toDateString() === today).length;
  const cap = Number(c.dailyCap) || 10;
  const edit = `<button class="link-btn" data-action="edit-auto-settings">Edit</button>`;
  return `<section class="side-sum"><div class="side-sum-head"><h3>Lanes</h3><small>${lanes.filter((l) => l.enabled !== false).length} of ${MAX_LANES} active</small></div>
      ${lanes.map((lane) => `<div class="lane-chip ${lane.enabled !== false ? "on" : ""}"><strong>${esc(lane.name)}</strong><small>Match ${Number(lane.minScore ?? 70)}%+ · ${esc(filterSummary(lane.filters))}</small></div>`).join("")}
      ${lanes.length < MAX_LANES ? `<button class="lane-add" data-action="edit-auto-settings">${icon("plus", 13)}Add a lane for another kind of role</button>` : ""}</section>
    <section class="side-sum"><div class="side-sum-head"><h3>Run times</h3>${edit}</div><p>${runHours.length ? runHours.map(hourLabel).join(", ") : `Every ${Number(c.intervalMinutes) >= 60 ? `${Math.round(Number(c.intervalMinutes) / 60)} hour${Number(c.intervalMinutes) >= 120 ? "s" : ""}` : `${Number(c.intervalMinutes) || 60} minutes`}`}</p><small class="caption">${c.enabled ? (c.nextRunAt ? `Next run ${esc(new Date(c.nextRunAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}` : "On") : "Auto Apply is off. Turn it on in Manual settings."}</small></section>
    <section class="side-sum"><div class="side-sum-head"><h3>Shared daily limit</h3><small>${cap} / day</small></div><div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${cap}" aria-valuenow="${used}" aria-label="Used today"><span style="width:${Math.min(100, Math.round((used / cap) * 100))}%"></span></div><small class="caption">${used} of ${cap} used today. Every lane draws from this one limit, best matches first.</small></section>
    ${c.lastRun ? `<section class="side-sum"><div class="side-sum-head"><h3>Last run</h3><small>${esc(ago(c.lastRun.at))}</small></div><p>${c.lastRun.queued ? `Queued ${plural(c.lastRun.queued, "job")} from ${plural(c.lastRun.considered || 0, "match")}.` : esc(c.lastRun.reason || "Nothing queued.")}</p></section>` : ""}`;
}

// The Auto apply assistant answers three questions from your own data: the jobs your lanes would pick
// now, how Auto Apply works, and whether your profile and resume are ready. No AI call is made.
const ASSISTANT_PROMPTS = [["preview", "What would it apply to for me?", "target"], ["how", "How does Auto Apply work?", "sliders"], ["ready", "Is my resume ready for it?", "resume"]];
function assistantAnswer(kind) {
  if (kind === "preview") {
    const lanes = autoLanes().filter((lane) => lane.enabled !== false);
    const interviewing = new Set(apps().filter((app) => /interview|screen|final round|assessment|offer/i.test(`${app.status || ""} ${app.pipelineStage || ""}`)).map((app) => String(app.company || "").toLowerCase()));
    const seen = new Set();
    const blocks = lanes.map((lane) => {
      const picks = rankWithStats({ ...(lane.filters || {}), hideApplied: true, hideBlocked: true, excludeInProgress: true, sortBy: "match" }, 400).jobs
        .filter((job) => Number.isFinite(job.matchScore) && job.matchScore >= Number(lane.minScore ?? 70) && !isAggregatorJob(job) && !needsOwnSignIn(job) && !interviewing.has(String(job.company || "").toLowerCase()) && !seen.has(job.id))
        .slice(0, 5);
      picks.forEach((job) => seen.add(job.id));
      return `<div class="as-lane"><strong>${esc(lane.name)}</strong> <small>match ${Number(lane.minScore ?? 70)}%+ · ${esc(filterSummary(lane.filters))}</small>${picks.length ? `<ol>${picks.map((job) => `<li><button class="link-btn" data-open="${esc(job.id)}">${esc(job.title)}</button> <small>${esc(job.company)} · ${job.matchScore}%</small></li>`).join("")}</ol>` : `<p class="caption">No unapplied jobs in the feed meet this lane right now.</p>`}</div>`;
    });
    const cap = Number(state.autoConfig?.dailyCap) || 10;
    if (!state.feed?.jobs?.length) return "<p>The live feed hasn't loaded yet, so I can't preview picks. Try again once jobs show on Browse jobs.</p>";
    return `<p>If it ran now, these are the best matches each lane would pick, up to ${cap} a day across all lanes:</p>${blocks.join("") || "<p>No lanes are on. Turn one on in Manual settings.</p>"}`;
  }
  if (kind === "how") {
    const dry = state.extension?.settings?.tailoringDryRun !== false;
    return `<ol class="as-steps"><li><strong>Lanes pick jobs.</strong> Each lane is a set of Browse filters and a minimum match score. Up to ${MAX_LANES} lanes share one daily limit.</li><li><strong>It runs at your times.</strong> Up to ${MAX_RUN_TIMES} times a day, or every interval you choose. It can also queue new matches as soon as they appear.</li><li><strong>Every job is checked.</strong> Jobs you already applied to, blocked roles, sponsorship conflicts and companies where you're interviewing are skipped.</li><li><strong>The resume is tailored and verified.</strong> Only facts from your own resume are used.</li><li><strong>${dry ? "Dry run is on, so each application is held" : "Applications that pass the final checks are submitted"}.</strong> Anything it can't answer waits in Needs you.</li></ol>`;
  }
  const p = profile() || {};
  const personal = p.personal || {};
  const checks = [
    [Boolean(personal.firstName && personal.lastName && personal.email && personal.phone), "Name, email and phone are filled in", "#/profile"],
    [(p.resumes || []).length > 0, "A resume is uploaded", "#/profile"],
    [p.workAuthAndEEO?.workAuthConfirmed === true, "Work authorization is confirmed", "#/profile/identity"],
    [Boolean(state.extension?.settings?.geminiApiKey), "A Gemini key is set for tailoring", "#/settings"],
    [(state.extension?.savedAnswers || []).length > 0, `Saved answers: ${(state.extension?.savedAnswers || []).length}`, "#/profile"]
  ];
  if (!state.extension) return "<p>Connect the extension so I can read your profile.</p>";
  const missing = checks.filter(([ok]) => !ok).length;
  return `<p>${missing ? `${plural(missing, "thing")} to fix before Auto Apply runs smoothly:` : "Your profile and resume are ready."}</p><ul class="as-checks">${checks.map(([ok, label, href]) => `<li class="${ok ? "ok" : "bad"}">${icon(ok ? "check" : "alert", 13)}<span>${esc(label)}</span>${ok ? "" : `<a class="link" href="${href}">Fix</a>`}</li>`).join("")}</ul>`;
}

function assistantPanel() {
  const thread = state.assistantThread || [];
  const bubbles = thread.map((turn) => `<div class="as-msg me">${esc(turn.q)}</div><div class="as-msg bot">${turn.pending ? '<span class="typing" aria-label="Working"><i></i><i></i><i></i></span>' : turn.html}</div>`).join("");
  return `<section class="panel assistant" aria-label="Auto Apply assistant"><div class="as-head"><h2>See what Auto Apply would do for you</h2>${thread.length ? `<button class="link-btn" data-action="assistant-clear">New chat</button>` : ""}</div>
    ${thread.length ? `<div class="as-thread" aria-live="polite">${bubbles}</div>` : `<p class="caption">Ask about it. I read your lanes, live feed and profile to answer.</p>`}
    <div class="as-prompts">${ASSISTANT_PROMPTS.map(([kind, label, ic]) => `<button class="as-prompt" data-assistant="${kind}">${icon(ic === "target" ? "jobs" : ic, 15)}<span>${esc(label)}</span></button>`).join("")}</div>
    <form class="as-ask" data-assistant-ask><input name="q" placeholder="Ask about Auto Apply" aria-label="Ask about Auto Apply" autocomplete="off" required><button class="btn small dark" type="submit">Ask</button></form></section>`;
}

function askAssistant(kind, question) {
  state.assistantThread = [...(state.assistantThread || []), { q: question, pending: true }].slice(-6);
  render();
  const turn = state.assistantThread[state.assistantThread.length - 1];
  setTimeout(() => {
    turn.html = kind ? assistantAnswer(kind) : `<p>I can answer three things right now: what Auto Apply would pick for you, how it works, and whether your resume is ready. Choose one below.</p>`;
    turn.pending = false;
    if (state.route === "queue") render();
    $(".as-thread")?.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, 450);
}

function autoApplyPanel() {
  if (!canUse("SET_AUTO_APPLY_CONFIG")) return "";
  const c = state.autoConfig || { enabled: false, minScore: 70, dailyCap: 10, intervalMinutes: 60, filters: {} };
  const last = c.lastRun;
  const lanes = autoLanes();
  const runHours = Array.isArray(c.runHours) ? c.runHours : [];
  const laneRows = lanes.map((lane, i) => `<div class="lane-row">
      <label class="lane-on" title="Run this lane"><input type="checkbox" name="lane_enabled_${i}" ${lane.enabled !== false ? "checked" : ""} aria-label="Run lane ${esc(lane.name)}"></label>
      <input name="lane_name_${i}" value="${esc(lane.name)}" maxlength="40" aria-label="Lane name">
      <label class="lane-score">Min score<input name="lane_score_${i}" type="number" min="0" max="100" value="${Number(lane.minScore ?? 70)}"></label>
      <small class="lane-filters" title="${esc(filterSummary(lane.filters))}">${esc(filterSummary(lane.filters))}</small>
      <button class="btn small" type="button" data-lane-filters="${i}" title="Replace this lane's filters with your current Browse jobs filters">Use Browse filters</button>
      ${lanes.length > 1 ? `<button class="icon-btn ghost small" type="button" data-lane-remove="${i}" aria-label="Remove lane ${esc(lane.name)}">${icon("trash", 14)}</button>` : ""}
      <input class="lane-focus" name="lane_focus_${i}" value="${esc(lane.resumeFocus || "")}" maxlength="300" placeholder="Resume focus for this lane, e.g. Lead with LLM evaluation and testing work" aria-label="Resume focus for lane ${esc(lane.name)}">
    </div>`).join("");
  const timeSelects = Array.from({ length: MAX_RUN_TIMES }, (_, i) => `<select name="runHour_${i}" aria-label="Run time ${i + 1}"><option value="">—</option>${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${runHours[i] === h ? "selected" : ""}>${hourLabel(h)}</option>`).join("")}</select>`).join("");
  return `<form class="panel auto-form" data-auto-config><div class="panel-head"><h2>Auto Apply</h2>${badge(c.enabled ? "On" : "Off", c.enabled ? "ok" : "neutral")}</div>
    <p class="caption">When on, Jobify picks unapplied jobs from your live feed that pass every check and meet each lane's match score, best matches first, then prepares them ${runsAtOnceText()}. ${state.extension?.settings?.tailoringDryRun === false ? "Dry run is off, so jobs that pass the final checks are submitted." : "Dry run is on, so each job is held for your review before submit."}</p>
    <div class="form-grid">
      <label class="toggle-row span-2"><input type="checkbox" name="enabled" ${c.enabled ? "checked" : ""}><span><strong>Run Auto Apply on a schedule</strong><small>Skips blocked roles, jobs you already applied to, jobs below a lane's match score, and companies where you're already interviewing.</small></span></label>
      <label class="toggle-row span-2"><input type="checkbox" name="applyOnNewMatches" ${c.applyOnNewMatches ? "checked" : ""}><span><strong>Apply to new matches as they appear</strong><small>Jobify checks active boards every 5 minutes. When a new posting meets a lane, it's queued right away instead of at the next run time. The daily limit still applies.</small></span></label>
      <label>Jobs per day (all lanes)<input name="dailyCap" type="number" min="1" max="200" value="${Number(c.dailyCap)}"></label>
      <label>Check every<select name="intervalMinutes" ${runHours.length ? "disabled" : ""}>${[[30, "30 minutes"], [60, "hour"], [180, "3 hours"], [720, "12 hours"]].map(([v, l]) => `<option value="${v}" ${Number(c.intervalMinutes) === v ? "selected" : ""}>${l}</option>`).join("")}</select>${runHours.length ? `<small class="caption">Run times are set, so these are used instead.</small>` : ""}</label>
    </div>
    <div class="lanes"><div class="section-head"><h3>Lanes <span class="count-inline">${lanes.length}/${MAX_LANES}</span></h3>${lanes.length < MAX_LANES ? `<button class="btn small" type="button" data-action="add-lane">${icon("plus", 13)}Add lane from Browse filters</button>` : ""}</div>${laneRows}</div>
    <div class="run-times"><h3>Run times <small class="caption">up to ${MAX_RUN_TIMES} a day, on this computer's clock. Leave empty to check on the interval.</small></h3><div class="run-time-row">${timeSelects}</div>${c.enabled && c.nextRunAt ? `<p class="caption">Next run ${esc(new Date(c.nextRunAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}</p>` : ""}</div>
    <div class="form-actions"><button class="btn dark" type="submit">Save</button><button class="btn" type="button" data-action="run-auto-apply" ${state.connected ? "" : "disabled"}>${icon("play", 14)}Run now</button>${canUse("JOBIFY_WEB_AUTO_APPLY") ? `<button class="btn" type="button" data-action="open-url-modal" ${state.connected ? "" : "disabled"}>${icon("plus", 14)}Paste job links</button>` : ""}${last ? `<span class="caption">Last run ${esc(ago(last.at))}: ${plural(last.queued, "job")} queued${last.lanes && Object.keys(last.lanes).length > 1 ? ` (${esc(Object.entries(last.lanes).map(([n, k]) => `${n} ${k}`).join(", "))})` : ""}${last.reason ? ` · ${esc(last.reason)}` : ""}</span>` : ""}</div></form>`;
}

// Keeps typed lane names and scores when a lane button re-renders the panel.
function captureLaneInputs() {
  const form = $("[data-auto-config]");
  if (!form) return;
  const fd = new FormData(form);
  autoLanes().forEach((lane, i) => {
    if (fd.has(`lane_name_${i}`)) lane.name = String(fd.get(`lane_name_${i}`) || "").trim() || lane.name;
    if (fd.has(`lane_score_${i}`)) lane.minScore = Number(fd.get(`lane_score_${i}`));
    if (fd.has(`lane_focus_${i}`)) lane.resumeFocus = String(fd.get(`lane_focus_${i}`) || "").trim();
    lane.enabled = fd.get(`lane_enabled_${i}`) === "on";
  });
}

function failureInsights() {
  const groups = failureGroups();
  if (!groups.length) return "";
  const total = failingApps().length;
  const interrupted = interruptedApps();
  const retryBtn = interrupted.length && canUse("JOBIFY_WEB_AUTO_APPLY")
    ? `<button class="btn small primary" data-action="retry-interrupted" ${state.connected ? "" : "disabled"}>${icon("play", 14)}Retry ${plural(interrupted.length, "stopped run")}</button>`
    : "";
  return `<section class="panel insights"><div class="panel-head"><h2>What went wrong <span class="count-inline">${total}</span></h2><div class="head-actions">${retryBtn}<button class="btn small" data-action="copy-failure-report">${icon("resume", 14)}Copy diagnostics</button><button class="btn small" data-action="failure-report">${icon("download", 14)}Download report</button></div></div>
    <div class="insight-bars">${groups.slice(0, 8).map((group) => `<div class="insight"><div class="insight-top"><strong>${esc(group.label)}</strong><span>${group.apps.length}</span></div><div class="bar"><i style="width:${Math.round((group.apps.length / total) * 100)}%"></i></div><small>${esc(group.apps.slice(0, 3).map((app) => app.company).join(", "))}${group.apps[0]?.detail ? ` · ${esc(group.apps[0].detail.slice(0, 110))}` : ""}</small></div>`).join("")}</div></section>`;
}

function buildFailureReport() {
  return {
    generatedAt: new Date().toISOString(),
    totals: Object.fromEntries(["Submitted", "In Flight", "Needs You", "Failed", "Skipped", "Saved"].map((s) => [s, apps().filter((app) => statusOf(app) === s).length])),
    groups: failureGroups().map((group) => ({
      reason: group.key,
      label: group.label,
      count: group.apps.length,
      examples: group.apps.slice(0, 20).map((app) => ({
        company: app.company,
        role: app.role,
        ats: app.ats,
        url: app.url,
        status: app.status,
        holdReason: app.holdReason || null,
        stepLabel: app.stepLabel,
        detail: app.detail,
        resumeStatus: app.resumeStatus || null,
        filledCount: app.filledCount ?? null,
        updatedAt: app.updatedAt,
        validationErrors: (app.validationErrors || []).slice(0, 8),
        errorFields: (app.errorFields || []).slice(0, 12).map((f) => ({
          label: f.label,
          kind: f.kind || null,
          required: f.required !== false,
          optionsCount: Array.isArray(f.options) ? f.options.length : 0,
          errorMessage: f.errorMessage || null
        })),
        unresolvedFields: (app.fieldResults || []).filter((f) => f.status === "unresolved").map((f) => ({ label: f.label, reason: f.reason }))
      }))
    }))
  };
}

function downloadFailureReport() {
  const report = buildFailureReport();
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `jobify-failure-report-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast("Failure report downloaded. It contains job details only, no passwords.");
}

async function downloadStateBackup(prefix = "jobify-backup") {
  const resp = await extensionRequest("JOBIFY_WEB_GET_STATE");
  if (!resp?.state) throw new Error("Could not read your data for the backup, so nothing was cleared.");
  const blob = new Blob([JSON.stringify(resp.state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${prefix}-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function openClearAppsModal() {
  const count = apps().length;
  openModal(`<h2>Clear all ${plural(count, "application")}?</h2><p>This empties your tracker in this browser. It can't be undone. The jobs stay hidden in Browse jobs, so anything you applied to won't come back. Applications already sent to employers are not affected.</p>${failingApps().length ? `<p class="caption">${plural(failingApps().length, "application")} failed or need you. Download the failure report first if you want to keep a record.</p>` : ""}<div class="modal-actions">${failingApps().length ? `<button class="btn" data-action="failure-report">${icon("download", 14)}Download report</button>` : ""}<button class="btn" data-close-modal>Cancel</button><button class="btn danger-btn" data-action="confirm-clear-apps">Clear ${count}</button></div>`);
}

function bulkPreview(ids = [...state.checked]) {
  const jobs = ids.map((id) => scoredJob(findJob(id))).filter(Boolean);
  const eligible = jobs.filter((job) => !job.match.blockers.length);
  const held = jobs.filter((job) => job.match.blockers.length);
  const autoNow = canAutoSubmitNow();
  openModal(`<h2>Review ${plural(jobs.length, "job")}</h2><p>Eligible jobs run ${runsAtOnceText()}, each with the same verification, work auth, sponsorship, and consent checks.${autoNow ? " Dry run is OFF: verified jobs will submit." : " Dry run is ON: jobs will hold before final submit."}</p><h3>Ready</h3>${listItems(eligible.map((job) => `${job.title} · ${job.company}`), "No jobs can be queued.")}${held.length ? `<h3>Left out</h3>${listItems(held.map((job) => `${job.title}: ${job.match.blockers[0]}`), "", "bad")}` : ""}<div class="modal-actions"><button class="btn" data-close-modal>Cancel</button><button class="btn primary" data-queue="${eligible.map((job) => encodeURIComponent(job.id)).join(",")}" ${eligible.length && state.connected ? "" : "disabled"}>${autoNow ? `Auto-apply ${eligible.length}` : `Prepare ${eligible.length}`}</button></div>`);
}

const APPLY_SWIPE_HOLD_MS = 580;
const APPLY_SWIPE_OUT_MS = 420;
function clearApplyTimers(entry) {
  for (const tid of entry?.timers || []) clearTimeout(tid);
}
function cancelApplySwipe(id) {
  clearApplyTimers(state.exitingJobs.get(id));
  state.exitingJobs.delete(id);
  state.launching.delete(id);
  state.sessionAppliedIds.delete(id);
}
function paintCardAsStarted(cardEl) {
  if (!cardEl) return;
  cardEl.classList.add("card-apply-started");
  const container = cardEl.querySelector(".jcard-body, .tc-panel");
  if (container && !container.querySelector(".apply-started-banner")) {
    const banner = document.createElement("div");
    banner.className = "apply-started-banner";
    banner.setAttribute("role", "status");
    const msg = cardEl.classList.contains("topcard") ? "Application started · In flight" : "Application started · Moving to In Flight";
    banner.innerHTML = `${icon("check", 14)}<span>${msg}</span>`;
    container.prepend(banner);
  }
  const cta = cardEl.querySelector("[data-prepare]");
  if (cta) {
    const badgeEl = document.createElement("span");
    badgeEl.className = "btn small state-btn ok in-flight-btn";
    badgeEl.innerHTML = `${icon("check", 14)}Started`;
    cta.replaceWith(badgeEl);
  }
  const passBtn = cardEl.querySelector("[data-hide-job]");
  if (passBtn) passBtn.disabled = true;
}
function restoreCardFromStarted(id) {
  const autoNow = canAutoSubmitNow();
  document.querySelectorAll(`[data-job="${CSS.escape(id)}"]`).forEach((cardEl) => {
    cardEl.classList.remove("card-apply-started", "card-swipe-out", "card-swiped-done");
    cardEl.querySelector(".apply-started-banner")?.remove();
    const passBtn = cardEl.querySelector("[data-hide-job]");
    if (passBtn) passBtn.disabled = false;
    const badgeEl = cardEl.querySelector(".in-flight-btn");
    if (badgeEl) {
      const btn = document.createElement("button");
      btn.className = "btn small dark apply-cta";
      btn.dataset.prepare = id;
      btn.textContent = "Apply";
      badgeEl.replaceWith(btn);
    }
  });
}
function startApplySwipe(jobIds = []) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const holdMs = reduced ? 20 : APPLY_SWIPE_HOLD_MS;
  const totalMs = reduced ? 160 : APPLY_SWIPE_HOLD_MS + APPLY_SWIPE_OUT_MS;
  if (state.selectedId && jobIds.includes(state.selectedId)) {
    state.selectedId = null;
    state.mobileDetailOpen = false;
    const modal = $("#modal");
    if (modal?.open && modal.classList.contains("drawer")) modal.close();
  }
  for (const id of jobIds) {
    clearApplyTimers(state.exitingJobs.get(id));
    const entry = { phase: "started", timers: [] };
    state.exitingJobs.set(id, entry);
    document.querySelectorAll(`[data-job="${CSS.escape(id)}"]`).forEach((cardEl) => paintCardAsStarted(cardEl));
    entry.timers.push(setTimeout(() => {
      const cur = state.exitingJobs.get(id);
      if (!cur) return;
      cur.phase = "swipe";
      document.querySelectorAll(`[data-job="${CSS.escape(id)}"]`).forEach((cardEl) => cardEl.classList.add("card-swipe-out"));
    }, holdMs));
    entry.timers.push(setTimeout(() => {
      if (!state.exitingJobs.has(id)) return;
      state.exitingJobs.delete(id);
      if (state.exitingJobs.size > 0 || state.batchApplying) {
        document.querySelectorAll(`[data-job="${CSS.escape(id)}"]`).forEach((cardEl) => cardEl.classList.add("card-swiped-done"));
        renderChrome();
        const slot = $("#live-run-slot");
        if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
        return;
      }
      updateJobsPartial();
      renderChrome();
    }, totalMs));
  }
  renderChrome();
  const slot = $("#live-run-slot");
  if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
}

async function prepareJobs(ids) {
  const autoSubmit = canAutoSubmitNow();
  const jobsToRun = [];
  for (const id of ids) {
    const job = scoredJob(findJob(id));
    if (!job || job.match.blockers.length || isAggregatorJob(job) || needsOwnSignIn(job)) continue;
    if (jobsToRun.some((j) => j.id === job.id)) continue;
    jobsToRun.push(job);
  }
  if (!jobsToRun.length) return;

  const launchOne = async (job) => {
    let description = job.description || "";
    if (description.trim().length < 140 && job.descriptionStatus !== "full") {
      const detailed = await loadJobDetail(job).catch(() => null);
      if (detailed?.description) {
        description = detailed.description;
        if (state.feed?.jobs) state.feed.jobs = state.feed.jobs.map((item) => (item.id === job.id ? detailed : item));
      }
    }
    const response = await extensionRequest(
      "JOBIFY_WEB_AUTO_APPLY",
      {
        url: job.url,
        options: {
          tailorResume: true,
          autoSubmit,
          manualApply: true,
          jobMeta: {
            company: job.company,
            title: job.title,
            location: job.location,
            ats: job.ats,
            url: job.url,
            description,
            matchScore: job.matchScore ?? null
          }
        }
      },
      8000
    );
    if (!response?.ok) throw new Error(response?.error || "The extension could not start this job.");
  };

  if (jobsToRun.length === 1) {
    const job = jobsToRun[0];
    state.launching.set(job.id, Date.now());
    state.sessionAppliedIds.add(job.id);
    if (document.querySelector(`[data-job="${CSS.escape(job.id)}"]`)) startApplySwipe([job.id]);
    else render({ preserveFocus: true });
    try {
      await launchOne(job);
    } catch (err) {
      cancelApplySwipe(job.id);
      restoreCardFromStarted(job.id);
      render({ preserveFocus: true });
      throw err;
    }
    toast(`Application started: ${job.company} · ${job.title}`, {
      label: "View in Tracker →",
      onClick: () => {
        state.trackerTab = "In Flight";
        state.appsPage = 1;
        location.hash = "#/tracker";
        render();
      }
    });
    state.checked.clear();
    await syncExtension({ skipActiveGrid: state.exitingJobs.size > 0 });
    return;
  }

  if (state.batchApplying) return;
  state.batchApplying = true;
  state.batchStopped = false;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const stepGap = reduced ? 45 : 480;
  let queued = 0;
  let stoppedEarly = 0;
  const failed = [];
  const bulkBtn = $('[data-action="bulk-top"]');
  if (bulkBtn) bulkBtn.disabled = true;

  try {
    for (let i = 0; i < jobsToRun.length; i++) {
      // Stop pressed while this batch was still being handed over: start nothing more.
      if (state.batchStopped) { stoppedEarly = jobsToRun.length - i; break; }
      const tItem = Date.now();
      const job = jobsToRun[i];
      const liveBulkBtn = $('[data-action="bulk-top"]');
      if (liveBulkBtn) {
        liveBulkBtn.disabled = true;
        liveBulkBtn.innerHTML = `${icon("play", 14)}Starting ${i + 1}/${jobsToRun.length}…`;
      }
      state.launching.set(job.id, Date.now());
      state.sessionAppliedIds.add(job.id);
      if (document.querySelector(`[data-job="${CSS.escape(job.id)}"]`)) {
        startApplySwipe([job.id]);
      } else {
        renderChrome();
      }
      try {
        await launchOne(job);
        queued += 1;
      } catch (err) {
        cancelApplySwipe(job.id);
        restoreCardFromStarted(job.id);
        failed.push(`${job.company}: ${err?.message || err}`);
      }
      if (i < jobsToRun.length - 1) {
        const wait = Math.max(0, stepGap - (Date.now() - tItem));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
    }
  } finally {
    // A job whose hand-over was already on its way when Stop was pressed may have started after it.
    if (state.batchStopped) await extensionRequest("JOBIFY_WEB_STOP_AUTO_APPLY").catch(() => null);
    state.batchApplying = false;
    state.checked.clear();
    await syncExtension({ skipActiveGrid: state.exitingJobs.size > 0 });
    if (state.exitingJobs.size === 0) {
      if ($("#jobs-dynamic-area") || $(".top-row") || $(".product-panel")) updateJobsPartial();
      else render({ preserveFocus: true });
      renderChrome();
    }
  }

  if (!queued && failed.length) {
    throw new Error(failed[0]);
  }
  if (state.batchStopped) {
    state.batchStopped = false;
    toast(stoppedEarly ? `Stopped · ${plural(stoppedEarly, "job")} not started` : "Stopped");
    return;
  }
  const summary = `${plural(queued, "application")} started · ${autoSubmit ? "Auto-applying" : "Dry run"}${failed.length ? ` · ${failed.length} skipped` : ""}`;
  toast(summary, {
    label: "View in Tracker →",
    onClick: () => {
      state.trackerTab = "In Flight";
      state.appsPage = 1;
      location.hash = "#/tracker";
      render();
    }
  });
}

function interruptedApps() {
  // Runs that stopped before sending anything: browser restarts, stalls, or transient upload/form load misses.
  return failingApps().filter((app) => ["interrupted_by_restart", "run_timed_out", "run_stopped", "resume_upload_failed", "application_form_not_reached"].includes(app.holdReason) && app.url);
}

// Re-queue every run that a browser or extension restart cut short. Each one goes
// through the same launch path, so all verification and consent holds still apply.
async function retryInterrupted() {
  const list = interruptedApps();
  let queued = 0;
  const errors = [];
  for (const app of list) {
    try {
      await launchApplication(app);
      queued++;
    } catch (err) {
      errors.push(`${app.company || "Job"}: ${err?.message || err}`);
    }
  }
  if (errors.length) console.warn("[Jobify] Some interrupted runs could not be re-queued", errors);
  toast(`${plural(queued, "stopped run")} queued again${errors.length ? `, ${errors.length} could not start` : ""}.`);
  await syncExtension();
}

async function launchApplication(app) {
  if (!app?.url) throw new Error("This application has no job URL to launch.");
  const autoSubmit = canAutoSubmitNow();
  const response = await extensionRequest("JOBIFY_WEB_AUTO_APPLY", {
    url: app.url,
    // Run again replaces the job's open tab instead of opening a second one.
    rerun: true,
    options: {
      tailorResume: true,
      autoSubmit,
      manualApply: true,
      jobMeta: { company: app.company, title: app.role, location: app.location, ats: app.ats, url: app.url, matchScore: app.matchScore ?? null }
    }
  }, 8000);
  if (!response?.ok) throw new Error(response?.error || "The extension could not launch this application.");
  return autoSubmit;
}

// Fields the user can answer from the Hub (files and consent are handled on the page).
function answerableFields(fields = []) {
  return (Array.isArray(fields) ? fields : []).filter((f) => f && f.input !== "file" && f.input !== "consent" && f.kind !== "file");
}

function answerFieldHtml(field, i) {
  const name = `q${i}`;
  const options = Array.isArray(field.options) ? field.options : [];
  const required = field.required !== false;
  const head = `<legend>${esc(String(field.label || "Question").replace(/\s*\*+\s*$/, ""))}${required ? ` ${badge("Required", "warn")}` : ""}</legend>${field.errorMessage && !/won't guess|needs your input|required field|^please (select|choose|answer|fill|attach)|this field is required/i.test(field.errorMessage) ? `<small class="caption">${esc(field.errorMessage)}</small>` : ""}`;
  let control;
  if (field.input === "file" || field.kind === "file") control = `<p class="caption">Attach this file in the live tab.</p>`;
  else if (field.input === "consent") control = `<p class="caption">This is a consent item. Use “I consent” for it, or tick it yourself in the live tab.</p>`;
  else if (options.length && field.multi) control = options.map((o, j) => `<label class="answer-opt"><input type="checkbox" name="${name}" value="${esc(o)}" id="${name}_${j}"><span>${esc(o)}</span></label>`).join("");
  else if (options.length && options.length <= 8) control = options.map((o, j) => `<label class="answer-opt"><input type="radio" name="${name}" value="${esc(o)}" id="${name}_${j}" ${required ? "required" : ""}><span>${esc(o)}</span></label>`).join("");
  else if (options.length) control = `<select name="${name}" ${required ? "required" : ""}><option value="">Choose…</option>${options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}</select>`;
  else if (field.kind === "textarea") control = `<textarea name="${name}" rows="4" ${required ? "required" : ""}></textarea>${draftButton(i)}`;
  else control = `<input name="${name}" ${required ? "required" : ""} autocomplete="off">${isWrittenQuestion(field) ? draftButton(i) : ""}`;
  const answerable = field.input !== "file" && field.input !== "consent" && field.kind !== "file";
  return `<fieldset class="answer-q" ${answerable ? `data-answer-index="${i}" data-multi="${field.multi ? "1" : ""}"` : ""}>${head}${control}</fieldset>`;
}

// Open questions ("Why do you want to work here?") get a draft button; short facts do not.
function isWrittenQuestion(field) {
  return field?.kind === "textarea" || String(field?.label || "").length > 60 || /\b(why|describe|tell us|explain|how would|what (?:interests|excites|draws))\b/i.test(String(field?.label || ""));
}

function draftButton(i) {
  if (!canUse("JOBIFY_WEB_ANSWER_QUESTION")) return "";
  return `<div class="draft-row"><button class="btn small" type="button" data-draft-answer="${i}">${icon("resume", 13)}Draft from my profile</button><small class="caption draft-note" aria-live="polite"></small></div>`;
}

// Writes a suggested answer into the box from the same checked answer path a run uses
// (only facts from your profile and resume). Nothing is sent until you submit the form.
async function draftAnswer(button) {
  const draft = state.answerDraft;
  const i = Number(button.dataset.draftAnswer);
  const field = draft?.fields?.[i];
  const box = button.closest("fieldset")?.querySelector("textarea, input:not([type])");
  const note = button.parentElement?.querySelector(".draft-note");
  if (!field || !box) return;
  const appId = draft.mode === "all" ? draft.groups[i]?.appIds?.[0] : draft.appId;
  const app = apps().find((item) => item.id === appId) || {};
  button.disabled = true;
  if (note) note.textContent = "Drafting from your profile…";
  try {
    const res = await extensionRequest("JOBIFY_WEB_ANSWER_QUESTION", {
      questionCtx: { label: field.label, fieldType: field.kind || "text", maxLength: field.maxLength || null },
      jobMeta: { company: app.company || "", title: app.role || "", url: app.url || "", ats: app.ats || "", location: app.location || "" }
    }, 45000);
    if (!res?.ok || !String(res.answer || "").trim()) throw new Error(res?.error || "No answer could be backed by your profile.");
    box.value = String(res.answer).trim();
    if (note) note.textContent = "Draft from your profile. Read it and edit anything before you send it.";
  } catch (err) {
    if (note) note.textContent = `Couldn't draft this one: ${err.message}`;
  } finally {
    button.disabled = false;
  }
}

// One window for every held job: each question is asked once, even when several jobs ask it.
// Written answers stay per company, so "Why Anthropic?" is never reused for another company.
function answerAllGroups() {
  const norm = (t) => String(t || "").replace(/\s*\*+\s*$/, "").replace(/\(required\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
  const groups = new Map();
  const consentApps = [];
  for (const app of apps().filter((item) => statusOf(item) === "Needs You")) {
    if ((app.consentItems || []).length) consentApps.push(app);
    for (const field of answerableFields(app.errorFields)) {
      if (!field?.key || !norm(field.label)) continue;
      const options = Array.isArray(field.options) ? field.options : [];
      // Written answers and legal agreements (each company has its own terms) are never shared across companies.
      const perCompany = (isWrittenQuestion(field) && !options.length) || isLegalQuestion(field.label);
      const key = `${norm(field.label)}|${options.map(norm).join("/")}|${perCompany ? norm(app.company) : ""}`;
      if (!groups.has(key)) groups.set(key, { field, appIds: [], perApp: new Map() });
      const group = groups.get(key);
      if (!group.perApp.has(app.id)) {
        group.appIds.push(app.id);
        group.perApp.set(app.id, field);
      }
    }
  }
  return { groups: [...groups.values()], consentApps };
}

function openAnswerAllModal() {
  const { groups, consentApps } = answerAllGroups();
  if (!groups.length) {
    toast("No saved questions to answer here. Open a job's Answer button to read its live form.");
    return;
  }
  const fields = groups.map((g) => g.field);
  state.answerDraft = { mode: "all", fields, groups };
  const jobCount = new Set(groups.flatMap((g) => g.appIds)).size;
  const companyOf = (id) => apps().find((app) => app.id === id)?.company || "Job";
  const body = fields.map((field, i) => answerFieldHtml(field, i).replace("</legend>", `</legend><small class="caption answer-for">For ${esc(groups[i].appIds.map(companyOf).join(", "))}</small>`)).join("");
  openModal(`<div class="answer-card"><h2>${icon("alert", 16)}${esc(`${plural(groups.length, "question")} across ${plural(jobCount, "job")}`)}</h2>
    <p class="caption">Each question is asked once. Your answers are saved for future applications, and every job you finish here starts again and uses them${canAutoSubmitNow() ? "" : " (dry run is on, so each stops before the final Submit)"}. Leave a question empty to skip it for now.</p>
    ${consentApps.length ? `<p class="caption">${esc(`${plural(consentApps.length, "job")} also need${consentApps.length === 1 ? "s" : ""} a consent (${consentApps.map((app) => app.company).join(", ")}). Use each job's Answer button for those.`)}</p>` : ""}
    <form data-answer-needs-you novalidate>${body}
      <p class="caption answer-error" role="alert" hidden></p>
      <div class="modal-actions"><button class="btn" type="button" data-close-modal>Cancel</button><button class="btn primary" type="submit">${icon("play", 14)}Save answers & continue</button></div>
    </form></div>`);
}

async function submitAnswerAll(form, draft) {
  const errorEl = form.querySelector(".answer-error");
  const { answers } = readAnswerForm(form);
  if (!answers.length) {
    errorEl.hidden = false;
    errorEl.textContent = "Answer at least one question.";
    return;
  }
  const button = form.querySelector("button[type=submit]");
  if (button) button.disabled = true;
  try {
    const byIndex = new Map(answers.map((a) => [draft.fields.findIndex((f) => f.key === a.key && f.label === a.label), a]));
    const perApp = new Map();
    draft.groups.forEach((group, i) => {
      const answer = byIndex.get(i);
      if (!answer) return;
      for (const appId of group.appIds) {
        const field = group.perApp.get(appId);
        perApp.set(appId, [...(perApp.get(appId) || []), { ...answer, key: field.key, frameId: field.frameId ?? 0, label: field.label }]);
      }
    });
    let restarted = 0;
    const waiting = [];
    for (const [appId, list] of perApp) {
      const saved = await extensionRequest("JOBIFY_WEB_ANSWER_NEEDS_YOU", { applicationId: appId, answers: list, remember: true, saveOnly: true }, 20000);
      if (!saved?.ok) throw new Error(saved?.error || "Your answers could not be saved.");
      const app = apps().find((item) => item.id === appId);
      const answeredKeys = new Set(list.map((a) => a.key));
      const stillOpen = answerableFields(app?.errorFields).filter((f) => f.required !== false && !answeredKeys.has(f.key));
      // A job restarts only when nothing else is left: every required question answered, no consent waiting.
      if (app?.url && !stillOpen.length && !(app.consentItems || []).length) {
        await launchApplication(app);
        restarted++;
      } else waiting.push(app?.company || "Job");
    }
    $("#modal").close();
    state.answerDraft = null;
    toast(`Answers saved. ${plural(restarted, "job")} started again${waiting.length ? `; ${waiting.join(", ")} still need${waiting.length === 1 ? "s" : ""} more from you` : ""}.`);
    await syncExtension();
  } catch (err) {
    errorEl.hidden = false;
    errorEl.textContent = err.message;
  } finally {
    if (button) button.disabled = false;
  }
}

async function openAnswerModal(appId) {
  const app = apps().find((item) => item.id === appId);
  if (!app) return;
  // A job that may already be sent is never filled again from here; the user says what happened first.
  if (app.holdReason === "submission_unconfirmed") {
    openModal(holdOptionsHtml(app));
    return;
  }
  openModal(`<h2>Loading questions…</h2><p class="caption">Reading the live application form for ${esc(app.company || "this job")}.</p>`);
  const res = await extensionRequest("JOBIFY_WEB_GET_NEEDS_YOU_FIELDS", { applicationId: appId }, 9000).catch((err) => ({ ok: false, error: err.message }));
  if (!res?.ok) {
    openModal(holdOptionsHtml(app));
    return;
  }
  const allFields = (res.fields || []).slice(0, 25);
  const autoNow = canAutoSubmitNow();
  // Consent statements come both as stored consent items (with the key "I consent" saves) and
  // as consent fields read from the live form (with the full wording). Each is shown once: the
  // item gets the field's complete text, and a consent field with no item can only be ticked on the page.
  const norm = (t) => String(t || "").replace(/[*\s]+/g, " ").replace(/\(required\)|\brequired\b/gi, "").trim().toLowerCase();
  const consentFields = allFields.filter((f) => f?.input === "consent");
  const consentItems = (res.consentItems || app.consentItems || []).filter((item) => item?.key).map((item) => {
    const head = norm(item.label).slice(0, 60);
    const field = consentFields.find((f) => head && norm(f.label).startsWith(head));
    const full = String(field?.label || item.label || "").replace(/\s*\(required\)\s*/gi, " ").replace(/\s*\*+\s*$/, "").trim();
    return { key: item.key, text: full, field };
  });
  const fields = allFields.filter((f) => !(f?.input === "consent" && consentItems.some((c) => c.field === f)));
  const answerable = answerableFields(fields);
  const needsConsent = consentItems.length > 0;
  state.answerDraft = { appId, fields, live: Boolean(res.live), consentKeys: consentItems.map((c) => c.key), consented: new Set() };
  const total = answerable.length + consentItems.length;
  const submitLabel = needsConsent ? "Continue application" : !res.live ? "Save & run again" : autoNow ? "Answer & submit" : "Fill answers";
  const note = needsConsent
    ? `Read the statement${consentItems.length === 1 ? "" : "s"} below and choose “I consent” if you agree. Jobify then starts this application again with your answers${autoNow ? " and submits it" : " and stops before the final Submit"}.`
    : !res.live
    ? "The application tab was closed. Your answers are saved, and Jobify runs this job again and fills them in."
    : autoNow
    ? "Everything else is already filled. Jobify fills your answers in the live tab, checks the page again and submits."
    : "Dry run is on, so Jobify fills your answers in the live tab and leaves it for you to submit.";
  if (!answerable.length && !needsConsent) {
    openModal(holdOptionsHtml(app));
    return;
  }
  const consentHtml = consentItems.map((c) => `<fieldset class="answer-q consent-q" data-consent-row="${esc(c.key)}"><legend>Consent ${badge("Required", "warn")}</legend><p class="consent-text">${esc(c.text)}</p><div class="consent-actions"><button class="btn small" type="button" data-consent-inline="${esc(c.key)}">${icon("check", 14)}I consent</button><small class="caption">Only for this statement on this site.</small></div></fieldset>`).join("");
  const heading = total ? `${total} ${needsConsent && !answerable.length ? `consent${total === 1 ? "" : "s"}` : `detail${total === 1 ? "" : "s"}`} needed` : "Finish on the live page";
  openModal(`<div class="answer-head">${avatar(app.company, "sm")}<div><strong>${esc(app.role || "Application")}</strong><small>${esc(app.company || "")}</small></div></div>
    <div class="answer-card"><h2>${icon("alert", 16)}${esc(heading)}</h2><p class="caption">${esc(note)}</p>
    <form data-answer-needs-you novalidate>${fields.map(answerFieldHtml).join("")}${consentHtml}
      ${answerable.length ? `<label class="answer-remember"><input type="checkbox" name="remember" checked ${needsConsent ? "disabled" : ""}><span>${needsConsent ? "Your answers are saved so the new run can use them" : "Remember these answers for future applications"}</span></label>` : ""}
      <p class="caption answer-error" role="alert" hidden></p>
      <div class="modal-actions"><button class="btn" type="button" data-close-modal>Cancel</button>${res.live ? `<button class="btn" type="button" data-open-app-tab="${esc(app.id)}" data-app-url="${esc(app.url || "")}">${icon("external", 14)}Live tab</button>` : ""}${answerable.length || needsConsent ? `<button class="btn primary" type="submit" ${needsConsent ? "disabled" : ""}>${icon("play", 14)}${esc(submitLabel)}</button>` : ""}</div>
    </form></div>`);
}

// "I consent" inside the answer window: saves the confirmation for that exact statement, marks
// the row done and enables Continue once every statement in the window is confirmed.
async function confirmInlineConsent(button) {
  const draft = state.answerDraft;
  const key = button.dataset.consentInline;
  button.disabled = true;
  const res = await extensionRequest("JOBIFY_WEB_CONFIRM_CONSENT", { key }).catch((err) => ({ ok: false, error: err.message }));
  if (!res?.ok) {
    button.disabled = false;
    throw new Error(res?.error || "Consent could not be saved.");
  }
  draft?.consented.add(key);
  const row = button.closest("[data-consent-row]");
  row?.classList.add("done");
  button.outerHTML = `<span class="consent-done">${icon("check", 14)}You consented</span>`;
  const form = row?.closest("form");
  const submit = form?.querySelector("button[type=submit]");
  if (submit && draft && draft.consentKeys.every((k) => draft.consented.has(k))) submit.disabled = false;
}

// Collects the panel's answers; returns { answers, missing }.
function readAnswerForm(form) {
  const fields = state.answerDraft?.fields || [];
  const answers = [];
  const missing = [];
  for (const set of form.querySelectorAll("fieldset[data-answer-index]")) {
    const field = fields[Number(set.dataset.answerIndex)];
    if (!field) continue;
    const values = [...set.querySelectorAll("input[type=checkbox]:checked, input[type=radio]:checked")].map((i) => i.value);
    const typed = set.querySelector("select, textarea, input:not([type])")?.value?.trim() || "";
    const options = Array.isArray(field.options) ? field.options : [];
    const chosen = values.length ? values : typed && options.length ? [typed] : [];
    const text = options.length ? "" : typed;
    if (!chosen.length && !text) {
      if (field.required !== false) missing.push(field.label);
      continue;
    }
    answers.push({ key: field.key, frameId: field.frameId ?? 0, label: field.label, values: chosen, text });
  }
  return { answers, missing };
}

async function submitAnswerForm(form) {
  const draft = state.answerDraft;
  if (!draft) return;
  if (draft.mode === "all") return submitAnswerAll(form, draft);
  const errorEl = form.querySelector(".answer-error");
  const { answers, missing } = readAnswerForm(form);
  if (missing.length) {
    errorEl.hidden = false;
    errorEl.textContent = `Still needed: ${missing.join(", ")}`;
    return;
  }
  if (draft.consentKeys?.length && !draft.consentKeys.every((k) => draft.consented.has(k))) {
    errorEl.hidden = false;
    errorEl.textContent = "Choose “I consent” first, or close this and tick it yourself in the live tab.";
    return;
  }
  const button = form.querySelector("button[type=submit]");
  if (button) button.disabled = true;
  try {
    if (draft.consentKeys?.length) {
      // The consent box is ticked by a fresh run, which loads your confirmations before filling.
      if (answers.length) {
        const saved = await extensionRequest("JOBIFY_WEB_ANSWER_NEEDS_YOU", { applicationId: draft.appId, answers, remember: true, saveOnly: true }, 20000);
        if (!saved?.ok) throw new Error(saved?.error || "Your answers could not be saved.");
      }
      $("#modal").close();
      state.answerDraft = null;
      await retryApplication(draft.appId);
      return;
    }
    const res = await extensionRequest("JOBIFY_WEB_ANSWER_NEEDS_YOU", { applicationId: draft.appId, answers, remember: form.remember?.checked !== false }, 20000);
    if (!res?.ok) throw new Error(res?.error || "Your answers could not be filled in.");
    $("#modal").close();
    if (!res.live) {
      if (res.rerun) await retryApplication(draft.appId);
      else toast("Answers saved.");
    } else {
      toast(res.submitting ? "Answers filled. Submitting now…" : "Answers filled in the live tab. Review and submit it there.");
    }
    state.answerDraft = null;
    await syncExtension();
  } catch (err) {
    errorEl.hidden = false;
    errorEl.textContent = err.message;
  } finally {
    if (button) button.disabled = false;
  }
}

async function retryApplication(appId) {
  const app = apps().find((item) => item.id === appId);
  const autoSubmit = await launchApplication(app);
  toast(`${app.company || "Application"} queued ${autoSubmit ? "for auto-apply" : "in dry run"}. It runs in the background.`);
  await syncExtension();
}

const COMMANDS = [...ROUTES.filter((id) => id !== "review").map((id) => ({ label: `Go to ${TITLES[id]}`, run: () => { location.hash = `#/${id}`; } })), { label: "Refresh live jobs", run: refreshFeed }, { label: "Apply by URL", run: openUrlModal }, { label: "Switch theme", run: () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark") }];
function openPalette() {
  const palette = $("#palette");
  palette.innerHTML = `<label class="search">${icon("search")}<span class="sr-only">Command</span><input id="palette-input" placeholder="Jump to a page, action, or job" autocomplete="off"></label><div id="palette-results" role="listbox" aria-label="Results"></div>`;
  const input = $("#palette-input");
  const paintSelection = () => {
    const buttons = $("#palette-results")?.querySelectorAll("button[data-command]") || [];
    buttons.forEach((btn, idx) => {
      const active = idx === palette.activeIndex;
      btn.setAttribute("aria-selected", String(active));
      if (active) btn.scrollIntoView({ block: "nearest" });
    });
  };
  const paint = () => {
    const q = input.value.trim().toLowerCase();
    const jobs = q ? (state.feed?.jobs || []).filter((job) => `${job.title} ${job.company}`.toLowerCase().includes(q)).slice(0, 5).map((job) => ({ label: `${job.title} · ${job.company}`, run: () => { location.hash = "#/jobs"; openJob(job.id); } })) : [];
    palette.results = [...COMMANDS.filter((command) => command.label.toLowerCase().includes(q)), ...jobs].slice(0, 9);
    palette.activeIndex = 0;
    $("#palette-results").innerHTML = palette.results.map((item, index) => `<button role="option" aria-selected="${index === 0}" data-command="${index}">${esc(item.label)}</button>`).join("") || "<p class='caption'>No results</p>";
  };
  input.addEventListener("input", paint);
  input.addEventListener("keydown", (event) => {
    const count = palette.results?.length || 0;
    if (event.key === "ArrowDown" && count > 0) {
      event.preventDefault();
      palette.activeIndex = (palette.activeIndex + 1) % count;
      paintSelection();
    } else if (event.key === "ArrowUp" && count > 0) {
      event.preventDefault();
      palette.activeIndex = (palette.activeIndex - 1 + count) % count;
      paintSelection();
    } else if (event.key === "Enter") {
      event.preventDefault();
      palette.results[palette.activeIndex || 0]?.run();
      palette.close();
    }
  });
  paint();
  palette.showModal();
  input.focus();
}

async function updateApp(id, patch, message) {
  const before = apps().find((app) => app.id === id);
  await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", { application: { id, ...patch } });
  await syncExtension();
  toast(message, before ? async () => {
    await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", { application: { id, status: before.status, pipelineStage: before.pipelineStage, stepLabel: before.stepLabel } });
    await syncExtension();
  } : null);
}

document.addEventListener("click", async (event) => {
  if (event.target.matches?.("dialog")) { event.target.close(); return; }
  // Only one row menu open at a time; a click anywhere else closes it.
  const inMenu = event.target.closest?.(".row-menu");
  document.querySelectorAll(".row-menu[open]").forEach((menu) => { if (menu !== inMenu) menu.removeAttribute("open"); });
  const clearChip = event.target.closest("[data-clear-filter]");
  if (clearChip) {
    event.preventDefault();
    const key = clearChip.dataset.clearFilter;
    state.filters[key] = Array.isArray(DEFAULT_FILTERS[key]) ? [] : DEFAULT_FILTERS[key];
    local.set("filters", state.filters);
    render();
    return;
  }
  if (!event.target.closest("details.fchip")) document.querySelectorAll("details.fchip[open]").forEach((node) => node.removeAttribute("open"));
  // The whole job card opens its details; buttons, links and fields inside keep their own action.
  const wholeCard = event.target.closest("[data-card-open]");
  if (wholeCard && !event.target.closest("button, a, input, select, textarea, label, form")) { openJob(wholeCard.dataset.cardOpen); return; }
  const target = event.target.closest("button, a");
  if (!target) return;
  const d = target.dataset;
  try {
    if (d.draftAdd || d.draftRemove) {
      const which = target.closest("[data-editor]")?.dataset.editor;
      const ed = which === "import" ? state.importEditor : which === "saved" ? state.savedEditor : null;
      if (ed && applyDraftClick(ed, d)) render();
      return;
    }
    if (d.trackerTab) state.trackerTab = d.trackerTab;
    if (d.dropFilter) { state.filters[d.dropFilter] = DEFAULT_FILTERS[d.dropFilter]; local.set("filters", state.filters); render(); }
    if (d.quick === "hideApplied") { state.filters.hideApplied = !state.filters.hideApplied; local.set("filters", state.filters); render(); }
    if (d.quick === "fresh24") { state.filters.maxHoursAgo = state.filters.maxHoursAgo === "24" ? "0" : "24"; local.set("filters", state.filters); render(); }
    if (d.quick === "remote") { state.filters.workMode = state.filters.workMode === "Remote" ? "ALL" : "Remote"; local.set("filters", state.filters); render(); }
    if (d.quick === "hideBlocked") { state.filters.hideBlocked = !state.filters.hideBlocked; local.set("filters", state.filters); render(); }
    if (d.quick === "relevantOnly") { state.filters.relevantOnly = state.filters.relevantOnly === false; local.set("filters", state.filters); render(); }
    if (d.quick === "onlySaved") { state.filters.onlySaved = !state.filters.onlySaved; local.set("filters", state.filters); render(); }
    if (d.quick === "onlyNew") { state.filters.onlyNew = !state.filters.onlyNew; local.set("filters", state.filters); render(); }
    if (d.open) openJob(d.open);
    if (d.assistant) { const item = ASSISTANT_PROMPTS.find(([kind]) => kind === d.assistant); if (item) askAssistant(item[0], item[1]); }
    if (d.hideCompany) {
      const name = d.hideCompany;
      if (!state.hiddenCompanies.includes(name)) state.hiddenCompanies = [...state.hiddenCompanies, name];
      await saveLists();
      state.mobileDetailOpen = false;
      state.selectedId = null;
      if ($("#modal").open) $("#modal").close();
      render();
      toast(`Hidden ${name}. Its jobs won't show in Browse or Auto Apply.`, async () => { state.hiddenCompanies = state.hiddenCompanies.filter((c) => c !== name); await saveLists(); render(); });
    }
    if (d.unhideCompany) { state.hiddenCompanies = state.hiddenCompanies.filter((c) => c !== d.unhideCompany); await saveLists(); render(); }
    if ("toggleVisa" in d) { state.filters.sponsorship = state.filters.sponsorship === "not_blocked" ? "ALL" : "not_blocked"; local.set("filters", state.filters); render(); }
    if (d.unexclude) { state.filters.exclude = (state.filters.exclude || []).filter((word) => word !== d.unexclude); local.set("filters", state.filters); render(); }
    if (d.agencyFilter) { state.agencyFilter = d.agencyFilter; render(); }
    if (d.sourcesFilter) { state.sourcesFilter = d.sourcesFilter; render(); }
    if (d.preparePreview) bulkPreview([d.preparePreview]);
    if (d.save) toggleSaved(d.save);
    if (d.markApplied) await markAppliedJob(d.markApplied);
    if (d.hideJob) await hideJobById(d.hideJob);
    if (d.tailorJob) {
      const job = findJob(d.tailorJob);
      if (job) {
        state.tailorDraft = { company: job.company, title: job.title, description: job.description || "", busy: false, result: null, error: "" };
        state.resumeTab = "tailor";
        location.hash = "#/resume";
        render();
      }
    }
    if (d.resumeTab) { state.resumeTab = d.resumeTab; render(); }
    if (d.profileTab) { state.profileTab = d.profileTab; render(); }
    if (d.delAnswer) {
      await extensionRequest("JOBIFY_WEB_DELETE_SAVED_ANSWER", { id: d.delAnswer });
      toast("Deleted saved answer");
      await syncExtension();
    }
    if (d.delApp) {
      const before = apps().find((a) => a.id === d.delApp);
      await extensionRequest("JOBIFY_WEB_DELETE_APPLICATION", { id: d.delApp });
      await syncExtension();
      toast("Removed application", before ? async () => {
        await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", { application: before });
        await syncExtension();
      } : null);
    }
    if (d.removeSource) {
      state.customSources = state.customSources.filter((s) => s.id !== d.removeSource);
      await saveLists();
      render();
      refreshFeed();
    }
    if (d.downloadPdf) {
      const resp = await extensionRequest("JOBIFY_WEB_GET_RESUME_PDF", { variantOrId: d.downloadPdf, company: d.company || "" }, 12000);
      if (!resp?.ok || !resp?.base64) throw new Error(resp?.error || "Could not prepare PDF.");
      downloadBase64Pdf(resp.base64, resp.fileName);
      toast(`Downloaded ${resp.fileName}`);
    }
    if (d.detailTab) { state.detailTab = d.detailTab; render(); }
    if (d.tab) { state.trackerTab = d.tab; state.appsPage = 1; render(); }
    if (d.page) { state.appsPage = Number(d.page) || 1; render(); $(".apps-card")?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
    if (d.trackerView) { state.trackerView = d.trackerView; local.set("trackerView", d.trackerView); render(); }
    if (d.expand) { state.expanded.has(d.expand) ? state.expanded.delete(d.expand) : state.expanded.add(d.expand); render(); }
    if (d.themeChoice) setTheme(d.themeChoice);
    if (d.savedFilter !== undefined) { state.filters = { ...DEFAULT_FILTERS, ...state.savedFilters[d.savedFilter].filters }; local.set("filters", state.filters); render(); }
    if ("closeDetail" in d) { state.mobileDetailOpen = false; $("#modal").close(); }
    if ("closeModal" in d) $("#modal").close();
    if (d.consentInline) await confirmInlineConsent(target);
    if (d.draftAnswer !== undefined) await draftAnswer(target);
    if (d.consent) {
      const result = await extensionRequest("JOBIFY_WEB_CONFIRM_CONSENT", { key: d.consent });
      if (!result?.ok) throw new Error(result?.error || "Consent could not be saved.");
      toast("Saved for this exact consent on this site. Start the job again to continue.");
    }
    if (d.skipApp) await updateApp(d.skipApp, { status: "Skipped", pipelineStage: "skipped", stepLabel: "Skipped by you" }, "Skipped");
    if (d.resolveSent) await resolveSubmission(d.resolveSent, d.outcome);
    if (d.finishedApp) {
      $("#modal").close();
      await updateApp(d.finishedApp, { status: "Applied", pipelineStage: "submitted", holdReason: null, stepLabel: "Applied by you" }, "Marked as applied");
    }
    if (d.prepare) await prepareJobs([d.prepare]);
    if (d.openAppTab !== undefined) {
      const res = await extensionRequest("JOBIFY_WEB_OPEN_APP_TAB", {
        applicationId: d.openAppTab || undefined,
        url: d.appUrl || undefined
      });
      if (!res?.ok) toast(res?.error || "Could not focus the live application tab.");
    }
    if (d.retryApp) await retryApplication(d.retryApp);
    if (d.answerApp) await openAnswerModal(d.answerApp);
    if (d.inboxTab) { state.inboxTab = d.inboxTab; state.inboxLimit = 50; render(); }
    if (d.appTab) { state.appTab = d.appTab; render(); }
    if (d.moreRoles) {
      state.filters = { ...state.filters, companies: [d.moreRoles] };
      local.set("filters", state.filters);
      state.selectedId = null;
      state.mobileDetailOpen = false;
      if (location.hash !== "#/jobs") location.hash = "#/jobs"; else render();
      toast(`Showing every open role at ${d.moreRoles}`);
    }
    if (d.mailGoto) { state.inboxOpen = d.mailGoto; state.inboxTab = "All"; }
    if (d.networkQuery) state.networkQuery = d.networkQuery;
    if (d.mailOpen) {
      state.inboxOpen = d.mailOpen;
      if (state.inbox && !(state.inbox.readIds || []).includes(d.mailOpen)) {
        state.inbox = { ...state.inbox, readIds: [...(state.inbox.readIds || []), d.mailOpen] };
        extensionRequest("MARK_INBOX_READ", { ids: [d.mailOpen] }).catch((err) => console.warn("Jobify: could not mark the email read", err));
      }
      render();
    }
    if (d.trackAlert) {
      const job = (state.inbox?.alertJobs || []).find((j) => j.jobId === d.trackAlert);
      if (job) {
        const resp = await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", { application: { company: job.company || "Company on LinkedIn", role: job.title, url: job.url, location: job.location || "", ats: "LinkedIn", status: "Bookmarked", pipelineStage: "bookmarked", stepLabel: "Saved from a LinkedIn job alert" } });
        if (resp?.ok === false) throw new Error(resp?.error || "Could not save this job.");
        toast(`Saved ${job.title} to the Tracker`);
        await syncExtension();
      }
    }
    if (d.pdfTemplate || d.pdfSize) await saveResumeStyle(d.pdfTemplate ? { resumeTemplate: d.pdfTemplate } : { resumeTextSize: d.pdfSize });
    if (d.prepFor) {
      const app = apps().find((a) => a.id === d.prepFor);
      if (app) {
        const job = (state.feed?.jobs || []).find((j) => j.url === app.url);
        state.prepDraft = { ...state.prepDraft, company: app.company || "", title: app.role || "", description: job?.description || state.prepDraft.description || "" };
        render();
        $("#interview-prep-form [name=description]")?.focus();
      }
    }
    if (d.scrollHeading) {
      const heading = [...document.querySelectorAll(".settings-body h2")].find((h) => h.textContent.trim().startsWith(d.scrollHeading));
      heading?.closest(".panel, form")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (d.trackerQuery) { state.trackerQuery = d.trackerQuery; state.trackerTab = "All"; }
    if (d.laneFilters !== undefined) { captureLaneInputs(); autoLanes()[Number(d.laneFilters)].filters = browseFiltersForLane(); render({ preserveFocus: true }); toast("Lane uses your current Browse filters. Save to keep it."); }
    if (d.laneRemove !== undefined) { captureLaneInputs(); autoLanes().splice(Number(d.laneRemove), 1); render({ preserveFocus: true }); }
    if (d.forgetPortal) {
      const res = await extensionRequest("FORGET_PORTAL_ACCOUNT", { host: d.forgetPortal });
      if (!res?.ok) throw new Error(res?.error || "Could not forget this site.");
      toast(`Forgot ${d.forgetPortal}. Your Chrome sign-in there is unchanged.`);
      await syncExtension();
    }
    if (d.queue !== undefined) { $("#modal").close(); await prepareJobs(d.queue.split(",").filter(Boolean).map(decodeURIComponent)); }
    if (d.command !== undefined) { $("#palette").results[d.command].run(); $("#palette").close(); }
    if (d.jumpInflight !== undefined) {
      state.trackerTab = "In Flight";
      state.appsPage = 1;
      if (location.hash === "#/tracker") render();
    }
    const action = d.action;
    if (action === "clear-search") { state.filters.query = ""; local.set("filters", state.filters); render(); $("#job-search")?.focus(); }
    if (action === "refresh") refreshFeed();
    if (action === "open-url-modal") openUrlModal();
    if (action === "open-log-app-modal") openLogAppModal();
    if (action === "export-csv") exportApplicationsCsv();
    if (action === "inbox-more") { state.inboxLimit = (state.inboxLimit || 50) + 50; render(); }
    if (action === "alerts-toggle") { state.alertsExpanded = !state.alertsExpanded; render(); }
    if (action === "inbox-sync") {
      state.inboxSyncing = true;
      render();
      try {
        const r = await extensionRequest("SYNC_INBOX", { days: 45 }, 120000);
        if (!r?.ok) throw new Error(r?.error || "Gmail could not be read.");
        state.inbox = { ...r.inbox, connected: true };
        if (r.inbox.alertJobs?.length) toast(`${plural(r.inbox.alertJobs.length, "job")} from LinkedIn alerts are in Browse jobs`);
        toast(`Read ${plural(r.inbox.messages.length, "job email")}${r.moved ? ` · ${plural(r.moved, "application")} updated in the Tracker` : ""}`);
        if (r.moved) await syncExtension();
      } finally {
        state.inboxSyncing = false;
        render();
      }
    }
    if (action === "preview-template") {
      const look = resumeLook();
      const r = await extensionRequest("PREVIEW_RESUME_TEMPLATE", { template: look.template, size: look.size });
      if (!r?.ok) throw new Error(r?.error || "Could not draw the preview.");
      const bytes = Uint8Array.from(atob(r.pdfBase64), (ch) => ch.charCodeAt(0));
      window.open(URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })), "_blank", "noopener");
    }
    if (action === "inbox-read-all") {
      const r = await extensionRequest("MARK_INBOX_READ", { all: true });
      if (r?.ok) state.inbox = { ...state.inbox, ...r.inbox };
      render();
    }
    if (action === "add-lane") {
      captureLaneInputs();
      const lanes = autoLanes();
      if (lanes.length < MAX_LANES) lanes.push({ id: `lane_${Date.now().toString(36)}`, name: `Lane ${lanes.length + 1}`, enabled: true, minScore: lanes[0]?.minScore ?? 70, filters: browseFiltersForLane() });
      render({ preserveFocus: true });
    }
    if (action === "profile-filters") {
      const patch = profileFilters();
      if (patch) { state.filters = { ...state.filters, ...patch, sortBy: "match" }; local.set("filters", state.filters); render(); toast("Filters set from your profile"); }
    }
    if (action === "toggle-more-filters") { state.filtersExpanded = !state.filtersExpanded; render(); }
    if (action === "dl-tailor-draft" && state.tailorDraft.result?.pdfBase64) {
      downloadBase64Pdf(state.tailorDraft.result.pdfBase64, state.tailorDraft.result.fileName);
      toast(`Downloaded ${state.tailorDraft.result.fileName}`);
    }
    if (action === "dl-cover-pdf") {
      const text = $("#cover-draft-editor")?.value || state.coverDraft.text;
      const resp = await extensionRequest("JOBIFY_WEB_COMPILE_COVER_LETTER_PDF", { coverLetter: text, company: state.coverDraft.company, role: state.coverDraft.title }, 15000);
      if (!resp?.ok || !resp?.pdfBase64) throw new Error(resp?.error || "Could not compile cover letter PDF.");
      downloadBase64Pdf(resp.pdfBase64, resp.fileName);
      toast(`Downloaded ${resp.fileName}`);
    }
    if (action === "export-backup") {
      await downloadStateBackup();
      toast("Exported local backup JSON");
    }
    if (action === "start-fresh") openModal(`<h2>Start fresh?</h2><p>Jobify downloads a backup JSON first, then clears your tracker, run logs, tailored resumes, cover letters and the inbox cache.</p><p>Your profile, settings, portal logins, saved answers and job feed stay. Jobs already sent to employers stay hidden and blocked, so Auto Apply never applies to them twice.</p><div class="modal-actions"><button class="btn" data-close-modal>Cancel</button><button class="btn danger-btn" data-action="confirm-start-fresh">Back up and start fresh</button></div>`);
    if (action === "confirm-start-fresh") {
      await downloadStateBackup("jobify-before-fresh-start");
      const result = await extensionRequest("RESET_ACTIVITY");
      if (!result?.ok) throw new Error(result?.error || "Could not start fresh.");
      $("#modal").close();
      state.manualApplied = (await readUserLists()).manualApplied || [];
      state.inbox = null;
      toast(`Started fresh. Cleared ${plural(result.cleared?.applications || 0, "application")}; the backup is in Downloads.`);
      await syncExtension();
      location.hash = "#/tracker";
    }
    if (action === "load-ai-log") {
      const log = await extensionRequest("GET_AI_ANSWER_LOG");
      if (log?.ok) { state.aiAnswerLog = log; render({ preserveFocus: true }); }
    }
    if (action === "clear-ai-log") {
      if (!confirm("Clear the AI answer log on this computer?")) return;
      await extensionRequest("CLEAR_AI_ANSWER_LOG");
      state.aiAnswerLog = { ok: true, entries: [], summary: null };
      render({ preserveFocus: true });
    }
    if (action === "load-diagnostics") {
      const diag = await extensionRequest("GET_DIAGNOSTICS_LOG");
      if (diag?.ok) { state.diagnostics = diag.entries || []; render(); }
    }
    if (action === "more") { state.visible += PAGE_SIZE; if ($("#jobs-dynamic-area")) updateJobsPartial(); else render(); }
    if (action === "show-all") { state.visible = Math.max((state.feed?.jobs || []).length, 25000); if ($("#jobs-dynamic-area")) updateJobsPartial(); else render(); }
    if (action === "palette") openPalette();
    if (action === "menu") document.body.classList.toggle("nav-open");
    if (action === "bulk") bulkPreview();
    if (action === "bulk-top") {
      const visibleIds = [...document.querySelectorAll(".top-row .jcard[data-job]")].map((el) => el.dataset.job).filter(Boolean);
      const ids = visibleIds.length ? visibleIds : dashboardTop().map((job) => job.id);
      await prepareJobs(ids);
    }
    if (action === "toggle-dry-run") {
      const cur = state.extension?.settings || {};
      const nextDryRun = cur.tailoringDryRun === false;
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", {
        settings: { ...cur, tailoringDryRun: nextDryRun, autoSubmitEnabled: true }
      });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      toast(nextDryRun ? "Dry run ON — applications will hold before final submit" : "Auto-submit ON — verified applications will submit automatically");
      await syncExtension();
    }
    if (action === "clear-apps") openClearAppsModal();
    if (action === "confirm-clear-apps") {
      const result = await extensionRequest("CLEAR_APPLICATIONS");
      if (!result?.ok) throw new Error(result?.error || "Applications could not be cleared.");
      $("#modal").close();
      state.manualApplied = (await readUserLists()).manualApplied || [];
      toast(`Cleared ${plural(result.cleared, "application")}. Those jobs stay hidden in Browse.`);
      await syncExtension();
    }
    if (action === "failure-report") downloadFailureReport();
    if (action === "copy-failure-report") {
      const json = JSON.stringify(buildFailureReport(), null, 2);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
        toast("Failure diagnostics copied — paste into chat to fix");
      } else {
        downloadFailureReport();
      }
    }
    if (action === "retry-interrupted") await retryInterrupted();
    if (action === "answer-all") openAnswerAllModal();
    if (action === "run-auto-apply") {
      const result = await extensionRequest("RUN_AUTO_APPLY_NOW");
      toast(result?.result?.queued ? `Queued ${plural(result.result.queued, "job")}` : result?.result?.reason || "Nothing to queue right now");
      await syncExtension();
    }
    if (action === "usajobs-off") {
      const cur = state.extension?.settings || {};
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: { ...cur, usajobsApiKey: "", usajobsEmail: "" } });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      toast("USAJobs turned off");
      await syncExtension();
    }
    if (action === "print") window.print();
    if (action === "remove-gmail-app-password") {
      const resp = await extensionRequest("UPDATE_CREDENTIALS", { credentials: { gmailAppPassword: "", gmailAppPasswordRemoved: true } });
      if (!resp?.ok) throw new Error(resp?.error || "Could not remove the app password.");
      state.gmailTest = null;
      toast("Gmail app password removed");
      await syncExtension();
      render();
    }
    if (action === "test-gmail-reader") {
      state.gmailTesting = true;
      state.gmailTest = null;
      render();
      try {
        const resp = await extensionRequest("TEST_GMAIL_READER", {}, 30000);
        state.gmailTest = resp?.ok
          ? { ok: true, message: "Connected. Jobify can read verification codes from this Gmail inbox." }
          : { ok: false, message: resp?.error || "The test didn't finish." };
      } finally {
        state.gmailTesting = false;
        render();
      }
    }
    if (action === "reset-profile-editor") { state.savedEditor = null; render(); }
    if (action === "discard-import") { state.importEditor = null; state.importError = ""; render(); }
    if (action === "save-profile-editor" || action === "save-import") {
      const ed = action === "save-import" ? state.importEditor : state.savedEditor;
      const cur = profile();
      if (ed && cur) {
        const next = applyDraftToProfile(cur, cleanedDraft(ed), ed.sections);
        const resp = await extensionRequest("JOBIFY_WEB_UPDATE_PROFILE", { profile: next });
        if (!resp?.ok) throw new Error(resp?.error || "Profile could not be saved.");
        if (action === "save-import") { state.importEditor = null; state.profileTab = "experience"; window.scrollTo({ top: 0 }); }
        state.savedEditor = null;
        toast(action === "save-import" ? "Resume imported into your profile" : "Profile saved");
        await syncExtension();
        render();
      }
    }
    if (action === "resume-queue") { const r = await extensionRequest("RESUME_PAUSED_QUEUE"); toast(`${plural(r?.resumed || 0, "paused job")} resumed`); await syncExtension(); }
    if (action === "stop") {
      // Also stop a "Prepare all" that is still handing jobs over, so nothing new starts after Stop.
      if (state.batchApplying) state.batchStopped = true;
      await extensionRequest("JOBIFY_WEB_STOP_AUTO_APPLY");
      toast("Stopping the current run");
    }
    if (action === "theme") setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    if (action === "clear-filters") { state.filters = { ...DEFAULT_FILTERS, exclude: [], locations: [], companies: [], roles: [] }; local.set("filters", state.filters); render(); }
    if (action === "toggle-auto-settings") { state.autoSettingsOpen = !state.autoSettingsOpen; render(); }
    if (action === "edit-auto-settings") { state.autoSettingsOpen = true; render(); $("#manual-settings")?.scrollIntoView({ behavior: "smooth", block: "start" }); }
    if (action === "assistant-clear") { state.assistantThread = []; render(); }
    if (action === "all-filters") {
      state.filtersOpen = true;
      state.mobileDetailOpen = false;
      // The filter panel lives on Browse jobs; from the Dashboard, go there with it open.
      if (state.route !== "jobs") location.hash = "#/jobs";
      else renderDrawer();
    }
    if (action === "clear-cache") { await clearCachedFeed(); state.feed = null; state.newJobIds.clear(); toast("Clearing cache and refreshing live boards..."); refreshFeed(); }
    if (action === "clear-hidden") { state.hiddenIds.clear(); state.hiddenCompanies = []; state.manualApplied = state.manualApplied.filter((item) => item.fromClear && item.submitted === true); await saveLists(); toast("Restored hidden jobs. Jobs already sent stay hidden."); render(); }
    if (action === "save-filter") {
      const name = state.filters.query || [state.filters.workMode, state.filters.sponsorship, state.filters.experienceRange].filter((v) => v !== "ALL").join(" · ") || "All jobs";
      state.savedFilters = [...state.savedFilters.filter((item) => item.name !== name), { name, filters: { ...state.filters } }].slice(-6);
      local.set("savedFilters", state.savedFilters);
      render();
    }
  } catch (err) {
    toast(err.message);
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.matches?.("[data-import-csv]")) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      await importApplicationsCsv(file);
    } catch (err) {
      toast(err.message || "Could not import that CSV.");
    }
    return;
  }
  if (event.target.id === "import-backup-file") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const resp = await extensionRequest("RESTORE_STATE_BACKUP", { backup: parsed }, 12000);
      if (!resp?.ok) throw new Error(resp?.error || "Could not restore backup.");
      toast("Backup restored");
      await syncExtension();
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  if ("chipInput" in event.target.dataset) {
    const input = event.target;
    if (input.type === "checkbox") {
      const list = new Set(state.filters[input.name] || []);
      input.checked ? list.add(input.value) : list.delete(input.value);
      state.filters[input.name] = [...list];
    } else {
      state.filters[input.name] = input.value;
    }
    state.visible = PAGE_SIZE;
    local.set("filters", state.filters);
    const openChip = input.type === "checkbox" ? input.closest("details")?.dataset.chip : null;
    render();
    if (openChip) $(`details[data-chip="${openChip}"]`)?.setAttribute("open", "");
    return;
  }
  if (event.target.dataset.perPage) { state[event.target.dataset.perPage] = Number(event.target.value) || 12; state.appsPage = 1; render(); return; }
  if ("scope" in event.target.dataset) { state.filters.scope = event.target.value; local.set("filters", state.filters); updateJobsPartial(); return; }
  if ("pipelineDays" in event.target.dataset) { state.pipelineDays = Number(event.target.value); render(); return; }
  if (event.target.dataset.check) {
    const id = event.target.dataset.check;
    if (event.target.checked) state.checked.add(id); else state.checked.delete(id);
    render();
    return;
  }
  if (event.target.dataset.appStatus) {
    const id = event.target.dataset.appStatus;
    const nextStatus = event.target.value;
    const stageMap = { Bookmarked: "bookmarked", Skipped: "skipped" };
    await updateApp(id, { status: nextStatus, pipelineStage: stageMap[nextStatus] || "submitted" }, `Updated status to ${nextStatus}`);
    return;
  }
  if (event.target.closest("[data-filters]") && event.target.name !== "query") {
    state.filters[event.target.name] = event.target.value;
    state.visible = PAGE_SIZE;
    local.set("filters", state.filters);
    updateJobsPartial();
  }
});

let searchTimer = null;
document.addEventListener("input", (event) => {
  if (event.target.matches?.("[data-sa-search]")) {
    state.saSearch = event.target.value;
    render({ preserveFocus: true });
    return;
  }
  if (event.target.id === "modal-job-url") {
    const count = $("#modal-link-count");
    if (count) count.textContent = linkCountText(event.target.value);
    return;
  }
  const editorRoot = event.target.closest?.("[data-editor]");
  if (editorRoot) {
    const ed = editorRoot.dataset.editor === "import" ? state.importEditor : state.savedEditor;
    if (ed && applyDraftInput(ed, event.target) && editorRoot.dataset.editor === "saved") {
      const status = editorRoot.querySelector(".editor-actions .caption");
      if (status) status.textContent = "Unsaved changes";
      const discard = editorRoot.querySelector("[data-action='reset-profile-editor']");
      if (discard) discard.disabled = false;
    }
    return;
  }
  if (event.target.id === "job-search") {
    state.filters.query = event.target.value;
    state.visible = PAGE_SIZE;
    local.set("filters", state.filters);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => (state.route === "jobs" || state.route === "today" ? updateJobsPartial() : render({ preserveFocus: true })), 120);
  }
  if (event.target.id === "tracker-search") {
    state.trackerQuery = event.target.value;
    state.appsPage = 1;
    render({ preserveFocus: true });
  }
  if (event.target.id === "inbox-search") {
    state.inboxQuery = event.target.value;
    state.inboxLimit = 50;
    render({ preserveFocus: true });
  }
  if (event.target.id === "network-search") {
    state.networkQuery = event.target.value;
    render({ preserveFocus: true });
  }
  if (event.target.id === "sources-search") {
    state.sourcesQuery = event.target.value;
    render({ preserveFocus: true });
  }
  if (event.target.id === "cover-draft-editor") {
    state.coverDraft.text = event.target.value;
  }
});

document.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    if (form.matches("[data-answer-needs-you]")) {
      await submitAnswerForm(form);
    } else if (form.matches("[data-assistant-ask]")) {
      const q = String(new FormData(form).get("q") || "").trim();
      if (!q) return;
      const kind = /\b(ready|resume|profile|missing|set ?up)\b/i.test(q) ? "ready" : /\b(how|work|works|explain|checks?|safe)\b/i.test(q) ? "how" : /\b(what|which|apply|jobs?|pick|preview|matches?)\b/i.test(q) ? "preview" : "";
      askAssistant(kind, q);
    } else if (form.matches("[data-url-prepare], [data-add-link]")) {
      const rawText = ($("#modal-job-url", form) || $("#own-link", form))?.value?.trim();
      if (!rawText) return;
      if (!parseJobLinks(rawText).links.length) throw new Error(`That isn't a job link: ${rawText.slice(0, 80)}`);
      if ($("#modal").open) $("#modal").close();
      const button = form.querySelector("button[type=submit], button:not([type])");
      if (button) button.disabled = true;
      try {
        await launchPastedLinks(rawText);
        if (form.matches("[data-add-link]")) form.reset();
      } finally {
        if (button) button.disabled = false;
      }
    } else if (form.matches("[data-auto-config]")) {
      const fd = new FormData(form);
      captureLaneInputs();
      const lanes = autoLanes().map((lane) => ({ ...lane, minScore: Math.min(100, Math.max(0, Number(lane.minScore) || 0)) }));
      const runHours = Array.from({ length: MAX_RUN_TIMES }, (_, i) => fd.get(`runHour_${i}`)).filter((v) => v !== null && v !== "").map(Number);
      const resp = await extensionRequest("SET_AUTO_APPLY_CONFIG", {
        enabled: fd.get("enabled") === "on",
        minScore: lanes[0]?.minScore ?? 70,
        dailyCap: Number(fd.get("dailyCap")),
        intervalMinutes: Number(fd.get("intervalMinutes") || state.autoConfig?.intervalMinutes || 60),
        filters: lanes[0]?.filters || {},
        lanes,
        runHours,
        applyOnNewMatches: fd.get("applyOnNewMatches") === "on"
      });
      if (!resp?.ok) throw new Error(resp?.error || "Auto Apply settings could not be saved.");
      state.autoConfig = resp.config;
      state.autoLanesDraft = null;
      toast(resp.config.enabled ? "Auto Apply is on" : "Auto Apply is off");
      render();
    } else if (form.matches("[data-log-app]")) {
      const fd = new FormData(form);
      const status = String(fd.get("status") || "Applied");
      const stageMap = { Bookmarked: "bookmarked", Skipped: "skipped" };
      await extensionRequest("JOBIFY_WEB_UPSERT_APPLICATION", {
        application: {
          company: String(fd.get("company") || "").trim(),
          role: String(fd.get("role") || "").trim(),
          url: String(fd.get("url") || "").trim(),
          location: String(fd.get("location") || "").trim(),
          status,
          pipelineStage: stageMap[status] || "submitted"
        }
      });
      $("#modal").close();
      toast("Application logged");
      await syncExtension();
    } else if (form.matches("[data-save-field-answer]")) {
      const fd = new FormData(form);
      const saved = await extensionRequest("JOBIFY_WEB_UPSERT_SAVED_ANSWER", {
        savedAnswer: { id: String(fd.get("id") || "").trim() || undefined, questionLabel: String(fd.get("questionLabel") || "").trim(), answer: String(fd.get("answer") || "").trim(), userConfirmed: true }
      });
      if (!saved?.ok) throw new Error(saved?.error || "Could not save the answer.");
      const appId = String(fd.get("appId") || "").trim();
      if (event.submitter?.value === "rerun" && appId) {
        await retryApplication(appId);
      } else {
        toast("Saved answer to Vault");
        await syncExtension();
      }
    } else if (form.matches("[data-add-source]")) {
      const fd = new FormData(form);
      let type = String(fd.get("type") || "greenhouse");
      let rawSlug = String(fd.get("slug") || "").trim();
      const ghEmbedMatch = rawSlug.match(/greenhouse\.io\/embed\/job_board\?(?:[^#]*&)?for=([a-zA-Z0-9._-]+)/i);
      const ghMatch = rawSlug.match(/greenhouse\.io\/(?:v1\/boards\/)?([a-zA-Z0-9._-]+)/i);
      const ashbyMatch = rawSlug.match(/ashbyhq\.com\/(?:posting-api\/job-board\/)?([a-zA-Z0-9._-]+)/i);
      const leverMatch = rawSlug.match(/lever\.co\/(?:v0\/postings\/)?([a-zA-Z0-9._-]+)/i);
      const srMatch = rawSlug.match(/smartrecruiters\.com\/(?:v1\/companies\/)?([a-zA-Z0-9._-]+)/i);
      const workableMatch = rawSlug.match(/apply\.workable\.com\/(?:api\/v1\/widget\/accounts\/)?([a-zA-Z0-9._-]+)/i);
      const ripplingMatch = rawSlug.match(/(?:ats|api)\.rippling\.com\/(?:platform\/api\/ats\/v1\/board\/)?([a-zA-Z0-9._-]+)/i);
      if (ghEmbedMatch) { type = "greenhouse"; rawSlug = ghEmbedMatch[1]; }
      else if (ghMatch) { type = "greenhouse"; rawSlug = ghMatch[1]; }
      else if (ashbyMatch) { type = "ashby"; rawSlug = ashbyMatch[1]; }
      else if (leverMatch) { type = "lever"; rawSlug = leverMatch[1]; }
      else if (srMatch) { type = "smartrecruiters"; rawSlug = srMatch[1]; }
      else if (workableMatch && workableMatch[1].toLowerCase() !== "j") { type = "workable"; rawSlug = workableMatch[1]; }
      else if (ripplingMatch) { type = "rippling"; rawSlug = ripplingMatch[1]; }
      const slug = rawSlug.replace(/^https?:\/\/[^/]+\//, "").replace(/[/?#].*$/, "");
      if (!/^[a-zA-Z0-9._-]+$/.test(slug)) {
        toast("Enter a valid board slug or career URL (e.g. linear or https://jobs.ashbyhq.com/clerk)");
        return;
      }
      const id = `${type}:${slug}`;
      const idLower = id.toLowerCase();
      if (state.customSources.some((s) => s.id.toLowerCase() === idLower) || JOB_SOURCES.some((s) => s.id.toLowerCase() === idLower)) {
        toast(`${slug} (${type}) is already tracked in Jobify`);
        return;
      }
      state.customSources = [...state.customSources, { id, type, slug, company: slug.charAt(0).toUpperCase() + slug.slice(1) }];
      form.reset();
      await saveLists();
      toast(`Added ${slug} (${type}). Refreshing live jobs...`);
      render();
      refreshFeed();
    } else if (form.id === "tailor-resume-form") {
      const fd = new FormData(form);
      state.tailorDraft = { company: String(fd.get("company") || "").trim(), title: String(fd.get("title") || "").trim(), description: String(fd.get("description") || "").trim(), busy: true, result: null, error: "" };
      render();
      const resp = await extensionRequest("JOBIFY_WEB_TAILOR_RESUME", { jobMeta: { company: state.tailorDraft.company, title: state.tailorDraft.title, description: state.tailorDraft.description } }, 45000);
      state.tailorDraft.busy = false;
      if (resp?.ok) {
        state.tailorDraft.result = resp;
        toast("Verified 1-page resume ready");
        await syncExtension();
      } else {
        state.tailorDraft.error = resp?.error || "Tailoring held or failed verification.";
        render();
      }
    } else if (form.id === "cover-letter-form") {
      const fd = new FormData(form);
      state.coverDraft = { ...state.coverDraft, company: String(fd.get("company") || "").trim(), title: String(fd.get("title") || "").trim(), tone: String(fd.get("tone") || "Concise & Technical"), description: String(fd.get("description") || "").trim(), busy: true, error: "" };
      render();
      const resp = await extensionRequest("JOBIFY_WEB_GENERATE_COVER_LETTER", { jobMeta: { company: state.coverDraft.company, title: state.coverDraft.title, description: state.coverDraft.description }, tone: state.coverDraft.tone }, 35000);
      state.coverDraft.busy = false;
      if (resp?.ok) {
        state.coverDraft.record = resp.record;
        state.coverDraft.text = resp.record?.coverLetter || resp.coverLetter || "";
        toast("Cover letter draft ready");
      } else {
        state.coverDraft.error = resp?.error || "Could not generate cover letter.";
      }
      render();
    } else if (form.id === "interview-prep-form") {
      const fd = new FormData(form);
      state.prepDraft = { company: String(fd.get("company") || "").trim(), title: String(fd.get("title") || "").trim(), description: String(fd.get("description") || "").trim(), busy: true, result: null, error: "" };
      render();
      const resp = await extensionRequest("JOBIFY_WEB_GENERATE_INTERVIEW_PREP", { jobMeta: { company: state.prepDraft.company, title: state.prepDraft.title, description: state.prepDraft.description } }, 35000);
      state.prepDraft.busy = false;
      if (resp?.ok) {
        state.prepDraft.result = resp;
        toast("Interview prep ready");
        await syncExtension();
      } else {
        state.prepDraft.error = resp?.error || "Could not generate interview prep.";
        render();
      }
    } else if (form.id === "saved-answer-form") {
      const fd = new FormData(form);
      const saved = await extensionRequest("JOBIFY_WEB_UPSERT_SAVED_ANSWER", {
        savedAnswer: { questionLabel: String(fd.get("questionLabel") || "").trim(), answer: String(fd.get("answer") || "").trim(), userConfirmed: true }
      });
      if (!saved?.ok) throw new Error(saved?.error || "Could not save the answer.");
      form.reset();
      toast("Saved answer added");
      await syncExtension();
    } else if (form.id === "credentials-form") {
      const fd = new FormData(form);
      const patch = { portalEmail: String(fd.get("portalEmail") || "").trim() };
      const pw = String(fd.get("portalPassword") || "").trim();
      if (pw) patch.portalPassword = pw;
      const resp = await extensionRequest("UPDATE_CREDENTIALS", { credentials: patch });
      if (!resp?.ok) throw new Error(resp?.error || "Could not save credentials.");
      toast("Portal credentials saved");
      await syncExtension();
    } else if (form.id === "gmail-reader-form") {
      const fd = new FormData(form);
      const appPassword = String(fd.get("gmailAppPassword") || "").replace(/\s+/g, "");
      if (!/^[a-z]{16}$/i.test(appPassword)) throw new Error("A Gmail app password is 16 letters. Copy it from myaccount.google.com/apppasswords.");
      const resp = await extensionRequest("UPDATE_CREDENTIALS", { credentials: { gmailAppPassword: appPassword, gmailAppPasswordRemoved: false } });
      if (!resp?.ok) throw new Error(resp?.error || "Could not save the app password.");
      state.gmailTest = null;
      toast("Gmail app password saved");
      await syncExtension();
    } else if (form.id === "resume-import-form") {
      const fd = new FormData(form);
      const file = fd.get("file");
      const pasted = String(fd.get("text") || "").trim();
      state.importError = "";
      state.importBusy = true;
      render();
      try {
        let text = pasted;
        let fileName = "";
        if (!text && file && file.size) {
          if (file.size > 15 * 1024 * 1024) throw new Error("That file is larger than 15 MB. Export a smaller PDF or paste the text.");
          fileName = file.name;
          text = await extractResumeText(file.name, new Uint8Array(await file.arrayBuffer()));
          if (text.replace(/\s+/g, "").length < 80) throw new Error("No text could be read from this file. It may be a scanned image. Paste the text instead.");
        }
        if (!text) throw new Error("Choose a resume file or paste its text.");
        const resp = await extensionRequest("PARSE_RESUME_TEXT", { text, useAi: fd.get("useAi") === "on" }, 70000);
        if (!resp?.ok) throw new Error(resp?.error || "The resume could not be read.");
        const counts = resp.draft || {};
        state.importEditor = newEditor(null, {
          draft: resp.draft,
          source: resp.source,
          dropped: resp.dropped || [],
          note: resp.note || "",
          fileName,
          sections: {
            personal: Object.values(counts.personal || {}).some(Boolean),
            summary: Boolean(counts.summary),
            experience: (counts.workExperience || []).length > 0,
            education: (counts.education || []).length > 0,
            skills: Object.keys(counts.skillsCategories || {}).length > 0,
            projects: (counts.projects || []).length > 0,
            certifications: (counts.certifications || []).length > 0
          }
        });
      } catch (err) {
        state.importError = err.message || String(err);
      } finally {
        state.importBusy = false;
        render();
      }
    } else if (form.id === "profile-edit-form") {
      const fd = new FormData(form);
      const cur = profile() || {};
      const firstName = String(fd.get("firstName") || "").trim();
      const lastName = String(fd.get("lastName") || "").trim();
      const desiredSalaryDisplay = String(fd.get("desiredSalaryDisplay") || "").trim();
      const salaryNums = (desiredSalaryDisplay.match(/\d[\d,]*/g) || [])
        .map((n) => Number(n.replace(/,/g, "")))
        .filter((n) => n >= 1000);
      // Derived fields are rebuilt only when the field they come from was edited, so saving an
      // unchanged form never rewrites a stored range, clearance or full location.
      const prevWa = cur.workAuthAndEEO || {};
      const prevP = cur.personal || {};
      const salaryPatch = desiredSalaryDisplay === String(prevWa.desiredSalaryDisplay || "").trim()
        ? {}
        : desiredSalaryDisplay
        ? {
            desiredSalaryDisplay,
            ...(salaryNums.length >= 2
              ? {
                  desiredSalaryMin: salaryNums[0],
                  desiredSalaryMax: salaryNums[1],
                  desiredSalaryTarget: Math.round((salaryNums[0] + salaryNums[1]) / 2),
                  desiredSalaryRangeNumeric: `${salaryNums[0]}-${salaryNums[1]}`
                }
              : salaryNums.length === 1
              ? {
                  desiredSalaryMin: salaryNums[0],
                  desiredSalaryMax: salaryNums[0],
                  desiredSalaryTarget: salaryNums[0],
                  desiredSalaryRangeNumeric: String(salaryNums[0])
                }
              : {})
          }
        : {
            desiredSalaryDisplay: "",
            desiredSalaryMin: 0,
            desiredSalaryMax: 0,
            desiredSalaryTarget: 0,
            desiredSalaryRangeNumeric: ""
          };
      const updated = {
        ...cur,
        personal: {
          ...(cur.personal || {}),
          firstName,
          lastName,
          fullName: [firstName, lastName].filter(Boolean).join(" ") || cur.personal?.fullName || "",
          email: String(fd.get("email") || "").trim(),
          phone: String(fd.get("phone") || "").trim(),
          headline: String(fd.get("headline") || "").trim(),
          linkedin: String(fd.get("linkedin") || "").trim(),
          github: String(fd.get("github") || "").trim(),
          yearsOfExperienceRange: String(fd.get("yearsOfExperienceRange") || "").trim(),
          city: String(fd.get("city") || "").trim(),
          state: String(fd.get("state") || "").trim(),
          stateCode: String(fd.get("stateCode") || "").trim().toUpperCase(),
          country: String(fd.get("country") || "").trim(),
          locationDisplay: ["city", "state", "stateCode"].every((k) => String(fd.get(k) || "").trim().toUpperCase() === String(prevP[k] || "").trim().toUpperCase()) && prevP.locationDisplay
            ? prevP.locationDisplay
            : (String(prevP.locationDisplay || "").split(",").length >= 3
                ? [fd.get("city"), fd.get("state") || fd.get("stateCode"), fd.get("country")]
                : [fd.get("city"), fd.get("stateCode") || fd.get("state")]
              ).map((v) => String(v || "").trim()).filter(Boolean).join(", "),
          middleName: String(fd.get("middleName") || "").trim(),
          preferredName: String(fd.get("preferredName") || "").trim(),
          pronouns: String(fd.get("pronouns") || "").trim(),
          portfolio: String(fd.get("portfolio") || "").trim(),
          streetAddress: String(fd.get("streetAddress") || "").trim(),
          postalCode: String(fd.get("postalCode") || "").trim(),
          highestDegree: String(fd.get("highestDegree") || "").trim()
        },
        workAuthAndEEO: {
          ...(cur.workAuthAndEEO || {}),
          workAuthConfirmed: fd.get("workAuthConfirmed") === "true",
          visaStatus: String(fd.get("visaStatus") || "").trim(),
          requireSponsorship: String(fd.get("requireSponsorship") || "").trim(),
          ...salaryPatch,
          workArrangement: String(fd.get("workArrangement") || "").trim(),
          willingToRelocate: String(fd.get("willingToRelocate") || "").trim(),
          earliestStartDate: String(fd.get("earliestStartDate") || "").trim(),
          authorizedUS: String(fd.get("authorizedUS") || "").trim(),
          citizenship: String(fd.get("citizenship") || "").trim(),
          ...Object.fromEntries(SCREENING_FIELDS.map(([key]) => [key, String(fd.get(key) || "").trim()])),
          // A background-check answer counts only once the user picked one here.
          backgroundCheckConfirmed: Boolean(String(fd.get("backgroundCheckConsent") || "").trim()),
          securityClearance: String(fd.get("governmentOrClearance") || "").trim() === String(prevWa.governmentOrClearance || "").trim() && prevWa.securityClearance !== undefined
            ? prevWa.securityClearance
            : String(fd.get("governmentOrClearance") || "").trim(),
          ...Object.fromEntries(EEO_FIELDS.map(([key]) => [key, String(fd.get(key) || "").trim()]))
        },
        preferences: {
          ...(cur.preferences || {}),
          targetRoles: splitList(fd.get("targetRoles")),
          preferredLocations: splitList(fd.get("preferredLocations")),
          minSalary: Math.max(0, Number(fd.get("minSalary")) || 0),
          dealbreakerExcludeKeywords: splitList(fd.get("dealbreakerExcludeKeywords"))
        }
      };
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_PROFILE", { profile: updated });
      if (!resp?.ok) throw new Error(resp?.error || "Profile could not be saved.");
      toast("Profile saved");
      await syncExtension();
    } else if (form.id === "settings-tailoring-form") {
      const fd = new FormData(form);
      const next = {
        ...(state.extension?.settings || {}),
        resumeOptimization: fd.get("resumeOptimization") === "off" ? "off" : "honest",
        resumeInstructions: String(fd.get("resumeInstructions") || "").trim().slice(0, 600)
      };
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: next });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      toast("Tailoring settings saved");
      await syncExtension();
    } else if (form.id === "settings-safety-form") {
      const fd = new FormData(form);
      // Asked here because the browser only allows the request right after a click.
      if (fd.get("notifyNeedsYou") === "on" && typeof Notification !== "undefined" && Notification.permission === "default") {
        Notification.requestPermission().catch((err) => console.warn("[Jobify] Notification permission not asked", err));
      }
      const cur = state.extension?.settings || {};
      const next = {
        ...cur,
        tailoringDryRun: fd.get("tailoringDryRun") === "on",
        autoSubmitEnabled: fd.get("autoSubmitEnabled") === "on",
        allowSeniorTitles: fd.get("allowSeniorTitles") === "on",
        duplicateApplyGuard: fd.get("duplicateApplyGuard") === "on",
        notifyNeedsYou: fd.get("notifyNeedsYou") === "on",
        parallelRuns: parallelRunsFrom({ parallelRuns: fd.get("parallelRuns") }),
        dailyAutoSubmitCap: Math.min(200, Math.max(1, Number(fd.get("dailyAutoSubmitCap")) || Number(cur.dailyAutoSubmitCap) || 10)),
        company30DayCap: Math.min(25, Math.max(1, Number(fd.get("company30DayCap")) || Number(cur.company30DayCap) || 2))
      };
      const key = String(fd.get("geminiApiKey") || "").trim();
      if (key) next.geminiApiKey = key;
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: next });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      if (IN_EXTENSION && canUse("SET_AUTO_APPLY_CONFIG") && state.autoConfig && next.dailyAutoSubmitCap !== state.autoConfig.dailyCap) {
        const cfgResp = await extensionRequest("SET_AUTO_APPLY_CONFIG", { ...state.autoConfig, dailyCap: next.dailyAutoSubmitCap }).catch(() => null);
        if (cfgResp?.config) state.autoConfig = cfgResp.config;
      }
      toast("Safety settings updated");
      await syncExtension();
    } else if (form.id === "settings-sources-form") {
      const fd = new FormData(form);
      const cur = state.extension?.settings || {};
      const key = String(fd.get("usajobsApiKey") || "").trim();
      const email = String(fd.get("usajobsEmail") || "").trim();
      if (!key && !cur.usajobsApiKey) throw new Error("Paste your USAJobs API key first.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter the email you registered with USAJobs.");
      const next = { ...cur, usajobsEmail: email };
      if (key) next.usajobsApiKey = key;
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: next });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      toast(state.loading ? "USAJobs is on. It is checked when this refresh finishes." : "USAJobs is on. Checking it now.");
      await syncExtension();
      refreshFeed({ queueIfBusy: true });
    }
  } catch (err) {
    toast(err.message);
  }
});

let goPrefix = false;
document.addEventListener("keydown", (event) => {
  if (event.target.id === "exclude-input" && event.key === "Enter" && event.target.value.trim()) {
    event.preventDefault();
    state.filters.exclude = [...new Set([...(state.filters.exclude || []), event.target.value.trim().toLowerCase()])];
    local.set("filters", state.filters);
    render();
    $("#exclude-input")?.focus();
    return;
  }
  if (event.key === "Escape") document.querySelectorAll("details.fchip[open]").forEach((node) => node.removeAttribute("open"));
  if ((event.key === "Enter" || event.key === " ") && event.target.matches?.("[data-card-open]")) { event.preventDefault(); openJob(event.target.dataset.cardOpen); return; }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); openPalette(); return; }
  if (event.target.matches("input, select, textarea") || event.metaKey || event.ctrlKey) return;
  if (event.key === "/") { event.preventDefault(); if (state.route !== "jobs") location.hash = "#/jobs"; setTimeout(() => $("#job-search")?.focus()); }
  if (goPrefix) { const route = { t: "today", j: "jobs", r: "review", a: "tracker", s: "sources", i: "interview" }[event.key]; if (route) location.hash = `#/${route}`; goPrefix = false; return; }
  if (event.key === "g") { goPrefix = true; setTimeout(() => { goPrefix = false; }, 900); }
});
$("#modal").addEventListener("close", () => { state.mobileDetailOpen = false; state.filtersOpen = false; });
// Remember which All filters groups are open so they stay open when the panel re-renders.
document.addEventListener("toggle", (event) => {
  const key = event.target?.dataset?.fdGroup;
  if (!key) return;
  if (event.target.open) state.filterGroupsOpen.add(key); else state.filterGroupsOpen.delete(key);
}, true);
addEventListener("hashchange", () => {
  render();
  if (IN_EXTENSION && state.route === "settings" && !state.aiAnswerLog && canUse("GET_AI_ANSWER_LOG")) {
    extensionRequest("GET_AI_ANSWER_LOG").then((log) => { if (log?.ok && state.route === "settings") { state.aiAnswerLog = log; render({ preserveFocus: true }); } }).catch(() => null);
  }
  $("#main").focus({ preventScroll: true });
  scrollTo(0, 0);
  if (FEED_ROUTES.has(state.route) && state.feedLoaded && !state.loading && !isFeedFresh(state.feed, IN_EXTENSION ? state.customSources.length : 0)) {
    refreshFeed({ silent: Boolean(state.feed?.jobs?.length) });
  }
  if (state.connected && SCORE_ROUTES.has(state.route) && state.scores.size === 0) {
    refreshScoresInBackground();
  }
});
onExtensionEvent((type, payload) => {
  const animBusy = () => (state.exitingJobs.size > 0 || state.batchApplying) && Boolean($("#jobs-dynamic-area") || $(".top-row") || $(".product-panel"));
  if (type === "JOBIFY_EXT_READY") syncExtension();
  if (type === "JOBIFY_EXT_PROGRESS") {
    state.run = payload;
    const slot = $("#live-run-slot");
    if (slot && (state.route === "jobs" || state.route === "today")) {
      slot.innerHTML = liveRunCard();
      if (!animBusy()) updateJobsPartial();
      renderChrome();
    } else if (!animBusy()) {
      render({ preserveFocus: true });
    } else {
      renderChrome();
    }
  }
  if (type === "JOBIFY_EXT_FEED_UPDATED" && payload?.jobs?.length) {
    const prevIds = new Set(state.feed?.partial ? [] : (state.feed?.jobs || []).map((j) => j.id));
    const isNewer = !state.feed?.fetchedAt || new Date(payload.fetchedAt || 0) >= new Date(state.feed.fetchedAt || 0);
    if (isNewer || state.feed?.partial) {
      if (prevIds.size > 0 && !payload.partial) {
        for (const j of payload.jobs) if (!prevIds.has(j.id)) state.newJobIds.add(j.id);
      }
      state.feed = payload;
      if (!animBusy()) refreshScoresInBackground();
      if (FEED_ROUTES.has(state.route)) {
        if (animBusy()) renderChrome();
        else if ($("#jobs-dynamic-area") || $(".top-row")) updateJobsPartial();
        else render({ preserveFocus: true });
      } else {
        renderChrome();
      }
    }
  }
  if (type === "JOBIFY_EXT_STATE_CHANGED" && state.extension) {
    if (payload.applications) {
      queueNeedsYouNotice(state.extension.applications, payload.applications);
      state.extension.applications = payload.applications;
    }
    if (payload.tailoredResumes) state.extension.tailoredResumes = payload.tailoredResumes;
    if (payload.profile) state.extension.profile = payload.profile;
    if (payload.settings) state.extension.settings = payload.settings;
    if (animBusy()) {
      renderChrome();
      const slot = $("#live-run-slot");
      if (slot && (state.route === "jobs" || state.route === "today")) slot.innerHTML = liveRunCard();
    } else if ((state.route === "jobs" || state.route === "today") && $("#jobs-dynamic-area")) {
      renderChrome();
      updateJobsPartial();
    } else {
      render({ preserveFocus: true });
    }
  }
});

render();
syncExtension();
readCachedFeed().then((cached) => {
  state.feedLoaded = true;
  if (cached?.jobs?.length && (!state.feed?.jobs?.length || new Date(cached.fetchedAt || 0) >= new Date(state.feed.fetchedAt || 0))) {
    state.feed = cached;
    if (FEED_ROUTES.has(state.route)) {
      if ($("#jobs-dynamic-area") || $(".top-row")) updateJobsPartial();
      else render({ preserveFocus: true });
    } else {
      renderChrome();
    }
    refreshScoresInBackground();
  }
  const initialExtraCount = IN_EXTENSION ? state.customSources.length : 0;
  if ((FEED_ROUTES.has(state.route) || !IN_EXTENSION) && !isFeedFresh(state.feed, initialExtraCount)) {
    refreshFeed({ silent: Boolean(state.feed?.jobs?.length) });
  }
});
// On the web app the extension's bridge script loads at "document idle", which can be well
// after this first check, so keep asking for a while before showing it as not connected.
if (!IN_EXTENSION) {
  [700, 1500, 3000, 5000, 8000, 12000, 20000].forEach((ms) => setTimeout(() => { if (!state.connected) syncExtension(); }, ms));
  // After the last scheduled check, stop saying "Connecting…": the extension really isn't there.
  setTimeout(() => {
    if (state.connected || !state.connecting) return;
    state.connecting = false;
    render({ preserveFocus: true });
  }, 21500);
  addEventListener("focus", () => { if (!state.connected) syncExtension(); });
}
setInterval(() => {
  if (document.visibilityState === "visible" && state.feedLoaded && !state.loading && (FEED_ROUTES.has(state.route) || !IN_EXTENSION) && !isFeedFresh(state.feed, IN_EXTENSION ? state.customSources.length : 0)) {
    refreshFeed({ silent: true });
  }
}, 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.feedLoaded && !state.loading && (FEED_ROUTES.has(state.route) || !IN_EXTENSION) && !isFeedFresh(state.feed, IN_EXTENSION ? state.customSources.length : 0)) {
    refreshFeed({ silent: true });
  }
});

if (matchMedia("(hover: hover) and (pointer: fine)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
  let spotlightTarget = null;
  let spotlightRaf = 0;
  let pointerX = 50;
  let pointerY = 50;
  document.addEventListener("pointermove", (ev) => {
    const card = ev.target instanceof Element ? ev.target.closest(".jcard, .kpi, .product-panel, .decisions .decision") : null;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    spotlightTarget = card;
    pointerX = ((ev.clientX - rect.left) / rect.width) * 100;
    pointerY = ((ev.clientY - rect.top) / rect.height) * 100;
    if (spotlightRaf) return;
    spotlightRaf = requestAnimationFrame(() => {
      spotlightRaf = 0;
      if (!spotlightTarget?.isConnected) return;
      spotlightTarget.style.setProperty("--mx", `${pointerX.toFixed(1)}%`);
      spotlightTarget.style.setProperty("--my", `${pointerY.toFixed(1)}%`);
    });
  }, { passive: true });
}
