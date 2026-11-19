import { icon } from "/shared/ui/icons.js";
import { findTrackedApplication, isJobExcluded } from "/shared/jobs/applied_match.js";
import {
  IN_EXTENSION, canUse, clearCachedFeed, explainEmptyQuery, extensionRequest, externalSearchLinks,
  feedSummary, isFeedFresh, JOB_SOURCES, loadJobDetail, loadLiveFeed, local, onExtensionEvent,
  queryJobs, readCachedFeed, readUserLists, writeCachedFeed, writeUserLists
} from "./data.js";

const NAV = [
  { group: "Work", items: [["jobs", "Jobs", "jobs"], ["today", "Today", "today"], ["tracker", "Tracker", "tracker"]] },
  { group: "Prepare", items: [["review", "Application Review", "review"], ["resume", "Resume Lab", "resume"]] },
  { group: "You", items: [["profile", "Profile & Evidence", "profile"], ["sources", "Source Health", "sources"], ["settings", "Settings", "settings"]] }
];
const ROUTES = ["overview", ...NAV.flatMap((group) => group.items.map(([id]) => id))];
const TITLES = Object.fromEntries([["overview", "Overview"], ...NAV.flatMap((group) => group.items.map(([id, label]) => [id, label]))]);
const STATUS_ORDER = ["Needs You", "In Flight", "Submitted", "Failed", "Skipped", "Saved"];
const APP_STAGES = ["Bookmarked", "Applied", "Recruiter Screen", "Technical Interview", "Final Round", "Offer", "Rejected", "Skipped"];
const DEFAULT_FILTERS = {
  query: "",
  maxHoursAgo: "0",
  workMode: "ALL",
  sponsorship: "ALL",
  platform: "ALL",
  experienceRange: "ALL",
  sortBy: "newest",
  hideApplied: true,
  hideBlocked: false,
  onlySaved: false,
  onlyNew: false
};
const HOLD_TEXT = {
  consent_required: "Needs your consent",
  dry_run: "Ready for your review",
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
  captcha_blocked: "CAPTCHA on page",
  work_authorization_unconfirmed: "Confirm work authorization"
};

const userLists = await readUserLists();

const state = {
  route: "jobs",
  arg: null,
  feed: null,
  loading: false,
  progress: null,
  feedError: "",
  extension: null,
  run: null,
  connected: false,
  filters: { ...DEFAULT_FILTERS, ...local.get("filters", {}) },
  savedFilters: local.get("savedFilters", []),
  savedJobs: local.get("savedJobs", []),
  manualApplied: userLists.manualApplied || [],
  hiddenIds: new Set(userLists.hiddenIds || []),
  customSources: userLists.customSources || [],
  newJobIds: new Set(),
  selectedId: null,
  mobileDetailOpen: false,
  detailTab: "overview",
  checked: new Set(),
  trackerTab: "All",
  trackerQuery: "",
  trackerView: local.get("trackerView", "list"),
  expanded: new Set(),
  detailLoading: false,
  detailError: "",
  visible: 40,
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

function statusOf(app = {}) {
  const value = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (/applied|submitted|interview|offer|screen|assessment|final round|rejected/.test(value)) return "Submitted";
  if (/skip/.test(value)) return "Skipped";
  if (/fail/.test(value)) return "Failed";
  if (/needs|held|hold|dry/.test(value)) return "Needs You";
  if (/flight|queued|tailor|filling|filled|started/.test(value)) return "In Flight";
  return "Saved";
}
const apps = () => state.extension?.applications || [];
const profile = () => state.extension?.profile || null;
const evidenceStub = () => ({ experienceSummary: { totalYearsText: profile()?.personal?.yearsOfExperienceRange || "" } });
const exclusionCtx = () => ({ applications: apps(), manualApplied: state.manualApplied, hiddenIds: state.hiddenIds });

function saveLists() {
  return writeUserLists({
    manualApplied: state.manualApplied,
    hiddenIds: [...state.hiddenIds],
    customSources: state.customSources
  });
}

function rankWithStats(filters = {}, limit = 5000) {
  const base = queryJobs(state.feed, { ...filters, limit, skipScoring: true }, profile() || {}, evidenceStub()).map((job) => {
    const match = state.scores.get(job.id);
    const merged = match ? { ...job, match: { ...match, blockers: [...new Set([...job.match.blockers, ...(match.blockers || [])])] }, matchScore: match.score } : job;
    const excl = isJobExcluded(merged, exclusionCtx());
    return { ...merged, exclusion: excl };
  });

  let hiddenAppliedCount = 0;
  const filtered = base.filter((job) => {
    if (job.exclusion.excluded) {
      hiddenAppliedCount += 1;
      if (filters.hideApplied !== false) return false;
    }
    if (filters.hideBlocked && job.match.blockers.length > 0) return false;
    if (filters.onlySaved && !state.savedJobs.includes(job.id)) return false;
    if (filters.onlyNew && !state.newJobIds.has(job.id)) return false;
    return true;
  });

  const sortBy = filters.sortBy || "newest";
  if (sortBy === "newest") {
    filtered.sort(
      (a, b) =>
        Number(a.match.blockers.length > 0) - Number(b.match.blockers.length > 0) ||
        (a.postedAt.ageHours ?? 1e9) - (b.postedAt.ageHours ?? 1e9) ||
        (b.matchScore ?? -1) - (a.matchScore ?? -1)
    );
  } else if (sortBy === "match") {
    filtered.sort(
      (a, b) =>
        Number(a.match.blockers.length > 0) - Number(b.match.blockers.length > 0) ||
        (b.matchScore ?? -1) - (a.matchScore ?? -1) ||
        (a.postedAt.ageHours ?? 1e9) - (b.postedAt.ageHours ?? 1e9)
    );
  }
  return { jobs: filtered, hiddenAppliedCount };
}

const allJobsWithStats = () => rankWithStats(state.filters);
const allJobs = () => allJobsWithStats().jobs;
const findJob = (id) => state.feed?.jobs.find((job) => job.id === id);
const scoredJob = (job) => (job ? rankWithStats({ hideApplied: false }, 5000).jobs.find((item) => item.id === job.id) || { ...job, match: { score: null, matched: [], gaps: [], blockers: [] } } : null);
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
function ring(score, size = 44) {
  if (!Number.isFinite(score)) return `<span class="ring empty" style="--s:${size}px" title="Not scored yet"><span>–</span></span>`;
  const tone = score >= 75 ? "ok" : score >= 50 ? "warn" : "danger";
  return `<span class="ring ${tone}" style="--s:${size}px;--p:${score}" title="${score}% evidence match"><span>${score}</span></span>`;
}
function badge(text, tone = "neutral", title = "") {
  return `<span class="badge ${tone}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
}
function pill(status) {
  const tone = { "Needs You": "warn", "In Flight": "info", Submitted: "ok", Failed: "danger", Skipped: "neutral", Saved: "neutral" }[status];
  return `<span class="pill ${tone}"><i></i>${esc(status)}</span>`;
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
  return state.connected ? "" : `<div class="notice">${icon("alert")}<div><strong>Extension not connected.</strong> Live jobs still work. Load the Jobify extension in Chrome to sync your tracker and prepare applications.</div></div>`;
}
function feedBanner() {
  const failed = (state.feed?.health || []).filter((item) => item.status === "failed");
  if (state.feedError) return `<div class="notice danger">${icon("alert")}<div><strong>Jobs could not refresh.</strong> ${esc(state.feedError)}</div><button class="btn small" data-action="refresh">Try again</button></div>`;
  if (!failed.length) return "";
  return `<div class="notice">${icon("alert")}<div><strong>${plural(failed.length, "source")} failed.</strong> ${esc(failed.slice(0, 3).map((item) => item.company).join(", "))}. Older jobs from those sources are marked stale.</div><a class="btn small" href="#/sources">Details</a></div>`;
}
function progressBar() {
  if (!state.loading) return "";
  const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
  const { completed = 0, total = totalSources } = state.progress || {};
  return `<div class="progress" role="progressbar" aria-label="Loading job sources" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}"><span style="width:${Math.round((completed / Math.max(1, total)) * 100)}%"></span></div><p class="caption progress-caption">Checked ${completed} of ${total} live company boards</p>`;
}
function skeleton(count = 5) {
  return `<div class="skeleton-list" aria-hidden="true">${Array.from({ length: count }, () => "<div class='skeleton'></div>").join("")}</div>`;
}
function pageHead(title, description, actions = "", descId = "") {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p${descId ? ` id="${esc(descId)}"` : ""}>${esc(description)}</p></div>${actions ? `<div class="head-actions">${actions}</div>` : ""}</div>`;
}
function holdLabel(app) {
  return HOLD_TEXT[app.holdReason] || (app.holdReason ? String(app.holdReason).replace(/_/g, " ") : "");
}

function quickUrlBar(placeholder = "Paste any Greenhouse, Lever, Ashby, Workday or career URL") {
  if (!canUse("JOBIFY_WEB_AUTO_APPLY")) return "";
  return `<form class="quick-url" data-url-prepare>
    <label class="sr-only" for="quick-job-url">Job URL</label>
    <input id="quick-job-url" type="url" placeholder="${esc(placeholder)}" required>
    <button class="btn primary small" type="submit">${icon("play", 14)}Prepare URL</button>
  </form>`;
}

function jobCard(job, { compact = false, selectedId = state.selectedId } = {}) {
  const saved = state.savedJobs.includes(job.id);
  const selected = selectedId === job.id;
  const tracked = appFor(job);
  const isNew = state.newJobIds.has(job.id);
  const excl = job.exclusion || isJobExcluded(job, exclusionCtx());
  const blocker = job.match?.blockers?.[0];
  const skills = (job.match?.matched || []).slice(0, 3);
  const freshTone = job.postedAt.ageHours !== null && job.postedAt.ageHours <= 24 ? "info" : "neutral";
  return `<article class="job-card ${selected ? "selected" : ""} ${blocker ? "blocked" : ""}" data-job="${esc(job.id)}">
    ${compact ? "" : `<input class="job-check" type="checkbox" data-check="${esc(job.id)}" aria-label="Select ${esc(job.title)} at ${esc(job.company)}" ${state.checked.has(job.id) ? "checked" : ""}>`}
    ${avatar(job.company)}
    <button class="job-open" data-open="${esc(job.id)}" aria-pressed="${selected}">
      <span class="job-title">${esc(job.title)}</span>
      <span class="job-meta">${esc(job.company)} · ${esc(job.location)}</span>
      <span class="job-tags">
        ${isNew ? badge("New", "accent") : ""}
        ${badge(job.postedAt.label, freshTone)}
        ${job.compensation ? badge(job.compensation.text, "ok") : ""}
        ${sponsorshipBadge(job)}
        ${excl.excluded ? badge(excl.reason === "applied" ? "Already applied" : excl.reason === "skipped" ? "Skipped" : "Hidden", "warn") : tracked ? pill(statusOf(tracked)) : ""}
        ${job.staleSince ? badge("Stale", "warn") : ""}
      </span>
      ${blocker ? `<span class="job-blocker">${icon("alert", 13)}${esc(blocker)}</span>` : skills.length ? `<span class="skill-row">${skills.map((skill) => `<span class="skill">${esc(skill)}</span>`).join("")}</span>` : ""}
    </button>
    <div class="job-side">
      ${ring(job.matchScore)}
      ${compact ? "" : `<div class="card-mini-actions">
        <button class="icon-btn small" data-save="${esc(job.id)}" aria-pressed="${saved}" aria-label="${saved ? "Remove saved job" : "Save job"}" title="${saved ? "Unsave" : "Save"}">${icon("bookmark", 15)}</button>
        ${excl.reason === "applied" ? "" : `<button class="icon-btn small" data-mark-applied="${esc(job.id)}" aria-label="Mark ${esc(job.title)} as applied" title="Already applied — hide">${icon("check", 15)}</button>`}
        <button class="icon-btn small" data-hide-job="${esc(job.id)}" aria-label="Hide ${esc(job.title)}" title="Hide job">${icon("eyeOff", 15)}</button>
      </div>`}
    </div>
  </article>`;
}

function factGrid(job) {
  const facts = [
    ["Posted", job.postedAt.label],
    ["Pay", job.compensation?.text || "Not listed"],
    ["Work mode", job.workMode === "Unknown" ? "Not listed" : job.workMode],
    ["Type", job.employmentType || "Not listed"],
    ["Experience", job.minimumYears === null ? "Not listed" : `${job.minimumYears}+ years`],
    ["Source", job.ats]
  ];
  return `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
}

function jobDetail(job) {
  if (!job) return `<div class="detail-placeholder">${empty("Choose a job", "Details, sponsorship evidence and match reasons appear here.")}</div>`;
  const scored = scoredJob(job);
  const tracked = appFor(job);
  const tabs = [["overview", "Overview"], ["match", "Match"], ["description", "Description"]];
  const description = job.description ? esc(job.description).replace(/\n/g, "<br>") : "The source list did not include the full description.";
  const body = {
    overview: `${factGrid(job)}<section class="evidence"><h3>Sponsorship</h3>${sponsorshipBadge(job) || badge(job.sponsorship.label, "neutral")}<blockquote>${esc(job.sponsorship.evidence || "No sponsorship statement was found in the loaded posting.")}</blockquote></section>${tracked ? `<section class="evidence"><h3>In your tracker</h3><p>${pill(statusOf(tracked))} ${esc(tracked.detail || "")}</p></section>` : ""}`,
    match: `${scored.match.note ? `<p class="caption">${esc(scored.match.note)}</p>` : ""}${scored.match.blockers.length ? `<h3>Blockers</h3>${listItems(scored.match.blockers, "", "bad")}` : ""}<div class="two-col"><div><h3>Matched</h3>${listItems(scored.match.matched, "No verified matches yet.")}</div><div><h3>Gaps</h3>${listItems(scored.match.gaps, "No gaps found.", "bad")}</div></div>`,
    description: state.detailLoading ? skeleton(3) : `<div class="description">${description}</div>`
  };
  return `<div class="detail-head">${avatar(job.company, "lg")}<div class="detail-title"><p class="eyebrow">${esc(job.company)}</p><h2>${esc(job.title)}</h2><p>${esc(job.location)}</p></div>${ring(scored.matchScore, 56)}<button class="icon-btn detail-close" data-close-detail aria-label="Close details">${icon("close")}</button></div>
    ${state.detailError ? `<div class="notice danger">${icon("alert")}<div>${esc(state.detailError)}</div></div>` : ""}
    <div class="tabs small" role="tablist" aria-label="Job details">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.detailTab === id}" data-detail-tab="${id}">${label}</button>`).join("")}</div>
    <div class="detail-body">${body[state.detailTab]}</div>
    <div class="detail-actions sticky">
      <a class="btn primary" href="#/review/${encodeURIComponent(job.id)}">${icon("review", 16)}Review application</a>
      <a class="btn" href="${esc(job.url)}" target="_blank" rel="noreferrer">${icon("external", 16)}Open posting</a>
      <button class="btn ghost" data-mark-applied="${esc(job.id)}">${icon("check", 16)}Already applied</button>
      <button class="btn ghost" data-hide-job="${esc(job.id)}">${icon("eyeOff", 16)}Hide</button>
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

function decisionCard(app) {
  const items = (app.consentItems || []).slice(0, 2);
  const actions = [
    ...items.map((item) => (IN_EXTENSION ? `<button class="btn small" data-consent="${esc(item.key)}" title="${esc(item.label)}">I consent: ${esc(item.label.slice(0, 36))}</button>` : "")),
    app.url ? `<a class="btn small" href="${esc(app.url)}" target="_blank" rel="noreferrer">${icon("external", 14)}Open page</a>` : "",
    canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn small ghost" data-skip-app="${esc(app.id)}">Skip</button>` : ""
  ].join("");
  return `<article class="decision">${avatar(app.company)}<div class="decision-body"><div class="decision-top"><strong>${esc(app.role || "Role")}</strong>${badge(holdLabel(app) || "Needs you", "warn")}</div><small>${esc(app.company || "")} · ${esc(ago(app.updatedAt))}</small><p>${esc(app.detail || "")}</p><div class="decision-actions">${actions}</div></div></article>`;
}

function liveRunCard() {
  const run = state.run;
  if (!run?.running) return "";
  return `<section class="live-run" aria-live="polite"><span class="pulse" aria-hidden="true"></span><div><strong>${esc(run.stepLabel || "Working")}</strong><p>${esc(run.detail || "")}</p></div>${canUse("JOBIFY_WEB_STOP_AUTO_APPLY") ? `<button class="btn small" data-action="stop">${icon("stop", 14)}Stop</button>` : ""}</section>`;
}

function jobsFilterSubtitle(jobs, hiddenAppliedCount) {
  const healthy = feedSummary(state.feed).healthy;
  const refreshed = state.feed?.fetchedAt ? `Updated ${ago(state.feed.fetchedAt)}` : "Waiting to load";
  const hiddenNote = hiddenAppliedCount ? ` · ${hiddenAppliedCount} applied or hidden removed` : "";
  return `${refreshed} · ${plural(jobs.length, "live role")} across ${plural(healthy, "source")}${hiddenNote}`;
}

function jobsResultsHtml(jobs, hiddenAppliedCount) {
  const visible = jobs.slice(0, state.visible);
  const desktopAutoSelect = !state.selectedId && visible[0] ? visible[0].id : state.selectedId;
  const effectiveSelected = jobs.some((j) => j.id === desktopAutoSelect) ? desktopAutoSelect : visible[0]?.id || null;
  const selected = findJob(effectiveSelected);
  const searchLinks = externalSearchLinks(state.filters.query)
    .map((item) => `<a class="chip" href="${esc(item.url)}" target="_blank" rel="noreferrer">${icon("external", 13)}Search ${esc(item.label)}</a>`)
    .join("");
  return `<div class="jobs-toolbar">
    <div class="saved-row">
      <button class="chip ${state.filters.hideApplied ? "active" : ""}" data-quick="hideApplied" aria-pressed="${state.filters.hideApplied}">${icon("eyeOff", 13)}Hide applied (${hiddenAppliedCount})</button>
      <button class="chip ${state.filters.maxHoursAgo === "24" ? "active" : ""}" data-quick="fresh24" aria-pressed="${state.filters.maxHoursAgo === "24"}">Past 24h</button>
      <button class="chip ${state.filters.workMode === "Remote" ? "active" : ""}" data-quick="remote" aria-pressed="${state.filters.workMode === "Remote"}">Remote</button>
      <button class="chip ${state.filters.hideBlocked ? "active" : ""}" data-quick="hideBlocked" aria-pressed="${state.filters.hideBlocked}">Fit only</button>
      <button class="chip ${state.filters.onlySaved ? "active" : ""}" data-quick="onlySaved" aria-pressed="${state.filters.onlySaved}">Saved (${state.savedJobs.length})</button>
      ${state.newJobIds.size ? `<button class="chip ${state.filters.onlyNew ? "active" : ""}" data-quick="onlyNew" aria-pressed="${state.filters.onlyNew}">New (${state.newJobIds.size})</button>` : ""}
      <button class="chip" data-action="save-filter">${icon("bookmark", 13)}Save view</button>
      ${state.savedFilters.map((item, index) => `<button class="chip" data-saved-filter="${index}">${esc(item.name)}</button>`).join("")}
      ${state.checked.size ? `<button class="btn small primary push" data-action="bulk">Review ${state.checked.size} selected</button>` : ""}
    </div>
    <div class="external-search">${searchLinks}</div>
  </div>
  <div class="split ${state.mobileDetailOpen && selected ? "has-detail" : ""}">
    <section class="job-list" aria-label="Job results">${visible.map((job) => jobCard(job, { selectedId: effectiveSelected })).join("") || (state.loading ? skeleton() : emptyFilters())}${jobs.length > visible.length ? `<button class="btn load-more" data-action="more">Show ${Math.min(40, jobs.length - visible.length)} more</button>` : ""}</section>
    <aside class="job-detail" aria-label="Job details">${jobDetail(selected)}</aside>
  </div>`;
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
    return `<section class="hero"><div class="hero-copy"><p class="eyebrow">Careful job search automation</p><h1>Apply with proof, not guesswork.</h1><p>Jobify fetches live engineering openings straight from company boards, filters out roles you have already applied to, and stops whenever a decision needs you.</p><div class="detail-actions"><a class="btn primary" href="#/jobs">${icon("jobs")}Browse live jobs</a><a class="btn" href="#/today">Open today</a></div>
      <ul class="hero-points"><li>${icon("check", 14)}${plural(summary.total, "live posting")} across ${summary.sources || JOB_SOURCES.length} public boards</li><li>${icon("check", 14)}Already-applied and hidden roles filtered out automatically</li><li>${icon("check", 14)}Dry run stays on until you turn it off</li></ul></div>
      <div class="product-panel" aria-label="Freshest unblocked matches"><div class="panel-top"><strong>Freshest openings</strong>${badge(summary.total ? `${summary.healthy}/${summary.sources} sources healthy` : "Loading", summary.failed.length ? "warn" : "ok")}</div>${top.map((job) => jobCard(job, { compact: true })).join("") || skeleton(3)}</div></section>
      <section class="principles"><article>${icon("sources", 22)}<h2>Live company boards</h2><p>Direct links to Greenhouse, Ashby, Lever, SmartRecruiters, and Workday postings with real timestamps.</p></article><article>${icon("shield", 22)}<h2>Evidence first</h2><p>Match reasons, sponsorship statements, and blockers come strictly from the posting and your verified evidence.</p></article><article>${icon("review", 22)}<h2>You stay in control</h2><p>Consent, seniority, and final checks stop the run before anything is submitted.</p></article></section>`;
  },
  today() {
    const list = apps();
    const by = (status) => list.filter((app) => statusOf(app) === status);
    const needs = by("Needs You").sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const fresh = rankWithStats({ sortBy: "newest", hideApplied: true, hideBlocked: true }, 40).jobs.filter((job) => job.postedAt.ageHours !== null && job.postedAt.ageHours <= 72).slice(0, 6);
    const week = dailyCounts();
    const funnel = [["Saved", by("Saved").length], ["In flight", by("In Flight").length], ["Needs you", needs.length], ["Submitted", by("Submitted").length], ["Interviewing", list.filter((app) => /interview|screen|assessment|final/i.test(app.status || "")).length]];
    const maxFunnel = Math.max(1, ...funnel.map(([, count]) => count));
    const name = profile()?.personal?.preferredName || profile()?.personal?.firstName || "";
    return `${pageHead(`${new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 18 ? "Good afternoon" : "Good evening"}${name ? `, ${name}` : ""}`, new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }), `<button class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh")}Refresh jobs</button>`)}${connectNote()}${feedBanner()}${progressBar()}${liveRunCard()}${quickUrlBar()}
      <div class="kpis">
        <a class="kpi warn" href="#/tracker" data-tracker-tab="Needs You"><span>Needs you</span><strong>${needs.length}</strong><small>Decisions waiting</small></a>
        <a class="kpi info" href="#/tracker" data-tracker-tab="In Flight"><span>In flight</span><strong>${by("In Flight").length}</strong><small>Being prepared</small></a>
        <a class="kpi ok" href="#/tracker" data-tracker-tab="Submitted"><span>Submitted, last 7 days</span><strong>${week.reduce((sum, item) => sum + item.count, 0)}</strong>${sparkBars(week)}</a>
        <a class="kpi" href="#/jobs"><span>Fresh unapplied</span><strong>${fresh.length}</strong><small>Past 3 days, no blockers</small></a>
      </div>
      <div class="today-grid">
        ${section("Needs your decision", needs.slice(0, 6).map(decisionCard).join("") || empty("Nothing is waiting", state.connected ? "Held applications appear here with the reason and next step." : "Connect the extension to see held applications."), needs.length > 6 ? `<a class="link" href="#/tracker" data-tracker-tab="Needs You">See all ${needs.length}</a>` : "")}
        <div class="stack">
          ${section("Pipeline", `<div class="funnel">${funnel.map(([label, count]) => `<div class="funnel-row"><span>${label}</span><div class="bar"><i style="width:${Math.round((count / maxFunnel) * 100)}%"></i></div><strong>${count}</strong></div>`).join("")}</div>`)}
          ${section("Freshest matches", fresh.map((job) => jobCard(job, { compact: true })).join("") || (state.loading ? skeleton(3) : empty("No fresh matches right now", "Click Refresh jobs or widen filters in Jobs.")), `<a class="link" href="#/jobs">All jobs</a>`)}
        </div>
      </div>`;
  },
  jobs() {
    const { jobs, hiddenAppliedCount } = allJobsWithStats();
    const options = (values, current) => values.map(([value, label]) => `<option value="${value}" ${String(current) === value ? "selected" : ""}>${label}</option>`).join("");
    return `${pageHead("Jobs", jobsFilterSubtitle(jobs, hiddenAppliedCount), `<button class="btn primary" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh")}${state.loading ? "Refreshing..." : "Refresh now"}</button>`, "jobs-subtitle")}${feedBanner()}${progressBar()}${quickUrlBar()}
      <form class="filters" data-filters>
        <label class="search">${icon("search")}<span class="sr-only">Search jobs</span><input id="job-search" name="query" value="${esc(state.filters.query)}" placeholder="Search title, company, stack or city"></label>
        <label>Sort<select name="sortBy">${options([["newest", "Newest first"], ["match", "Best match"], ["pay", "Highest pay"]], state.filters.sortBy)}</select></label>
        <label>Posted<select name="maxHoursAgo">${options([["0", "Any date"], ["24", "Past day"], ["72", "Past 3 days"], ["168", "Past week"], ["720", "Past 30 days"]], state.filters.maxHoursAgo)}</select></label>
        <label>Experience<select name="experienceRange">${options([["ALL", "Any"], ["0-1", "Up to 1 year"], ["2-3", "Up to 3 years"], ["4-6", "Up to 6 years"]], state.filters.experienceRange)}</select></label>
        <label>Work mode<select name="workMode">${options([["ALL", "Any"], ["Remote", "Remote"], ["Hybrid", "Hybrid"], ["On-site", "On-site"]], state.filters.workMode)}</select></label>
        <label>Visa<select name="sponsorship">${options([["ALL", "Any"], ["not_blocked", "Not ruled out"], ["sponsors", "Says it sponsors"], ["unknown", "Not mentioned"]], state.filters.sponsorship)}</select></label>
        <label>Source<select name="platform">${options([["ALL", "Any"], ["greenhouse", "Greenhouse"], ["ashby", "Ashby"], ["lever", "Lever"], ["smartrecruiters", "SmartRecruiters"], ["workday", "Workday"]], state.filters.platform)}</select></label>
      </form>
      <div id="jobs-dynamic-area">${jobsResultsHtml(jobs, hiddenAppliedCount)}</div>`;
  },
  review(id) {
    const job = scoredJob(findJob(id || state.selectedId));
    const app = job ? appFor(job) : apps().find((item) => statusOf(item) === "Needs You");
    if (!job && !app) return `${pageHead("Application Review", "Check every requirement, answer and consent before anything is sent.")}${empty("Pick a job to review", "Open a role from Jobs, then choose Review application.", `<a class="btn primary" href="#/jobs">Browse jobs</a>`)}`;
    const fields = app?.fieldResults || [];
    const unresolved = fields.filter((field) => field.status === "unresolved");
    const dryRun = state.extension?.settings?.tailoringDryRun !== false;
    const checks = [
      ["Live posting loaded", Boolean(job?.url || app?.url)],
      ["Role fits your level", !job?.match?.blockers?.length],
      ["Resume verified", /verified|attached/i.test(app?.resumeStatus || "")],
      ["No unresolved fields", Boolean(app) && !unresolved.length],
      ["Consent items cleared", Boolean(app) && !(app.consentItems || []).length],
      ["Dry run is on", dryRun]
    ];
    const done = checks.filter(([, ok]) => ok).length;
    return `<div class="review-head">${avatar(job?.company || app.company, "lg")}<div><p class="eyebrow">${esc(job?.company || app.company)}</p><h1>${esc(job?.title || app.role)}</h1><p>${app ? pill(statusOf(app)) : ""} ${esc(app?.detail || "Review before anything is sent.")}</p></div>${job && canUse("JOBIFY_WEB_AUTO_APPLY") ? `<button class="btn primary" data-prepare="${esc(job.id)}" ${state.connected && !job.match.blockers.length ? "" : "disabled"}>${icon("play")}Prepare in dry run</button>` : ""}</div>${connectNote()}
      <div class="review-grid">
        <section class="panel checklist"><div class="panel-head"><h2>Final checklist</h2>${ring(Math.round((done / checks.length) * 100), 48)}</div><ul class="checks">${checks.map(([label, ok]) => `<li class="${ok ? "ok" : ""}">${icon(ok ? "check" : "clock")}<span>${esc(label)}</span></li>`).join("")}</ul></section>
        ${section("Requirements", job ? `${job.match.blockers.length ? `<h3>Blockers</h3>${listItems(job.match.blockers, "", "bad")}` : ""}<div class="two-col"><div><h3>Matched</h3>${listItems(job.match.matched, "No verified matches yet.")}</div><div><h3>Gaps</h3>${listItems(job.match.gaps, "No gaps found.", "bad")}</div></div>` : "<p class='caption'>The live posting is not loaded.</p>")}
        ${section("Resume changes", (app?.resumeDiff || []).slice(0, 8).map((item) => `<div class="diff"><del>${esc(item.before || item.original || "")}</del><ins>${esc(item.after || item.tailored || item.text || "")}</ins></div>`).join("") || "<p class='caption'>No tailored resume yet. Prepare a dry run to create and verify one.</p>")}
        ${section("Fields", fields.length ? `<div class="field-table">${fields.slice(0, 30).map((field) => `<div class="field-row"><span>${esc(field.label)}</span>${field.status === "filled" ? badge("Filled", "ok") : field.status === "unresolved" ? badge(field.reason || "Needs you", "warn") : badge("Optional", "neutral")}</div>`).join("")}</div>` : "<p class='caption'>Field results appear after a dry run.</p>")}
        ${section("Consent items", (app?.consentItems || []).map((item) => `<div class="kv"><span>${esc(item.label)}</span>${IN_EXTENSION ? `<button class="btn small" data-consent="${esc(item.key)}">I consent</button>` : "<small>Confirm in the extension Hub</small>"}</div>`).join("") || "<p class='caption'>None recorded. Consent is never accepted automatically.</p>")}
        ${section("Submission receipt", (app?.receipt?.fields || app?.fieldsReceipt || []).map((field) => `<div class="kv"><span>${esc(field.label)}</span><strong>${esc(field.value)}</strong></div>`).join("") || "<p class='caption'>A receipt appears after a verified submission.</p>")}
      </div>`;
  },
  tracker() {
    const tabs = ["All", ...STATUS_ORDER.filter((status) => status !== "Saved"), "Saved"];
    const q = state.trackerQuery.trim().toLowerCase();
    const items = apps()
      .filter((app) => state.trackerTab === "All" || statusOf(app) === state.trackerTab)
      .filter((app) => !q || `${app.company} ${app.role} ${app.location}`.toLowerCase().includes(q))
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const counts = Object.fromEntries(tabs.map((tab) => [tab, tab === "All" ? apps().length : apps().filter((app) => statusOf(app) === tab).length]));
    const board = STATUS_ORDER.map((status) => `<div class="board-col"><h3>${pill(status)}<span>${counts[status]}</span></h3>${apps().filter((app) => statusOf(app) === status).slice(0, 25).map((app) => `<article class="board-card">${avatar(app.company, "sm")}<div><strong>${esc(app.role)}</strong><small>${esc(app.company)} · ${esc(ago(app.updatedAt))}</small>${app.holdReason ? badge(holdLabel(app), "warn") : ""}</div></article>`).join("") || "<p class='caption'>Empty</p>"}</div>`).join("");
    return `${pageHead("Tracker", "Update stages directly. Applied or skipped roles stay hidden from Jobs.", `<div class="segmented" role="group" aria-label="Tracker view"><button data-tracker-view="list" aria-pressed="${state.trackerView === "list"}">List</button><button data-tracker-view="board" aria-pressed="${state.trackerView === "board"}">Board</button></div>`)}${connectNote()}${liveRunCard()}
      <div class="tracker-tools"><div class="tabs" role="tablist" aria-label="Application status">${tabs.map((tab) => `<button role="tab" aria-selected="${tab === state.trackerTab}" data-tab="${tab}">${tab}<span>${counts[tab]}</span></button>`).join("")}</div><label class="search compact">${icon("search")}<span class="sr-only">Search tracker</span><input id="tracker-search" value="${esc(state.trackerQuery)}" placeholder="Search company or role"></label></div>
      ${state.trackerView === "board" ? `<div class="board">${board}</div>` : `<section class="panel flush">${items.map(applicationRow).join("") || empty(`Nothing in ${state.trackerTab}`, "Applications move here as Jobify prepares them.")}</section>`}`;
  },
  resume() {
    const resumes = state.extension?.tailoredResumes || [];
    const std1 = state.connected && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn primary small" data-download-pdf="one_page">${icon("download", 14)}Download 1-Page PDF</button>` : `<a class="btn primary small" href="/api/resume/standard?variant=1page&download=1">${icon("download", 14)}Download 1-Page PDF</a>`;
    const std2 = state.connected && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn small" data-download-pdf="master">${icon("download", 14)}Download Master PDF</button>` : `<a class="btn small" href="/api/resume/standard?variant=master&download=1">${icon("download", 14)}Download Master PDF</a>`;
    return `${pageHead("Resume Lab", "Standard and tailored 1-page PDFs verified against your evidence bank.")}${connectNote()}
      <section class="panel standard-res-panel"><div class="panel-head"><h2>Verified Base Resumes</h2><div class="head-actions">${std1}${std2}</div></div><p class="caption">Every tailored application compares claims against your evidence bank before compiling a 1-page PDF.</p></section>
      <div class="card-grid">${resumes.slice(0, 24).map((item) => `<article class="panel resume-card">${avatar(item.company || "Resume", "sm")}<div><strong>${esc(item.company || item.jobTitle || "Tailored resume")}</strong><small>${esc(item.fileName || "")}</small><small>${esc(when(item.createdAt))}</small></div><div class="resume-actions">${badge(item.verification?.passed === false ? "Needs review" : "Verified", item.verification?.passed === false ? "warn" : "ok")}${item.id && canUse("JOBIFY_WEB_GET_RESUME_PDF") ? `<button class="btn small" data-download-pdf="${esc(item.id)}" data-company="${esc(item.company || "")}">${icon("download", 14)}PDF</button>` : ""}</div></article>`).join("") || `<section class="panel">${empty("No tailored resumes yet", "Prepare a job in dry run and the verified PDF appears here.", `<a class="btn primary" href="#/jobs">Find a job</a>`)}</section>`}</div>`;
  },
  profile() {
    const data = profile();
    if (!data) return `${pageHead("Profile & Evidence", "One verified profile powers every application.")}${connectNote()}`;
    const p = data.personal || {};
    const w = data.workAuthAndEEO || {};
    const canSave = state.connected && canUse("JOBIFY_WEB_UPDATE_PROFILE");
    return `${pageHead("Profile & Evidence", "Edit the core details Jobify uses to fill forms and evaluate sponsorship.", canUse("JOBIFY_WEB_OPEN_HUB") ? `<button class="btn" data-action="hub">Experience &amp; Answers Vault</button>` : "")}
      <div class="profile-hero panel">${avatar(p.fullName || "You", "xl")}<div><h2>${esc(p.fullName || "Your profile")}</h2><p>${esc(p.headline || p.currentTitle || "")}</p><small>${esc(p.locationDisplay || [p.city, p.stateCode].filter(Boolean).join(", "))}</small></div></div>
      <form id="profile-edit-form" class="two-pane">
        ${section("Contact & Links", `<div class="form-grid">
          <label>First name<input name="firstName" value="${esc(p.firstName || "")}"></label>
          <label>Last name<input name="lastName" value="${esc(p.lastName || "")}"></label>
          <label>Email<input name="email" type="email" value="${esc(p.email || "")}"></label>
          <label>Phone<input name="phone" value="${esc(p.phone || "")}"></label>
          <label class="span-2">Headline / Target role<input name="headline" value="${esc(p.headline || p.currentTitle || "")}"></label>
          <label>LinkedIn<input name="linkedin" value="${esc(p.linkedin || "")}"></label>
          <label>GitHub<input name="github" value="${esc(p.github || "")}"></label>
        </div>`)}
        ${section("Work Authorization & Defaults", `<div class="form-grid">
          <label>Authorized to work in US<select name="workAuthConfirmed"><option value="true" ${w.workAuthConfirmed ? "selected" : ""}>Yes (Confirmed)</option><option value="false" ${!w.workAuthConfirmed ? "selected" : ""}>No / Unconfirmed</option></select></label>
          <label>Visa status<input name="visaStatus" value="${esc(w.visaStatus || "")}" placeholder="e.g. F-1 OPT, H-1B"></label>
          <label>Require sponsorship<select name="requireSponsorship"><option value="Yes" ${w.requireSponsorship === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.requireSponsorship === "No" ? "selected" : ""}>No</option><option value="" ${!w.requireSponsorship ? "selected" : ""}>Not set</option></select></label>
          <label>Years experience<input name="yearsOfExperienceRange" value="${esc(p.yearsOfExperienceRange || "")}" placeholder="e.g. about 3 years"></label>
        </div><div class="form-actions"><button class="btn primary" type="submit" ${canSave ? "" : "disabled"}>Save profile</button></div>`)}
        ${section("Experience", (data.workExperience || []).map((exp) => `<div class="exp">${avatar(exp.company, "sm")}<div><strong>${esc(exp.title)}</strong><small>${esc(exp.company)} · ${esc(exp.period || "")}</small></div></div>`).join("") || "<p class='caption'>No experience saved.</p>")}
        ${section("Skills", `<div class="skill-row wrap">${Object.values(data.skillsCategories || {}).flat().slice(0, 40).map((skill) => `<span class="skill">${esc(skill)}</span>`).join("") || "<p class='caption'>No skills saved.</p>"}</div>`)}
      </form>`;
  },
  sources() {
    const health = state.feed?.health || [];
    const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
    return `${pageHead("Source Health", `${feedSummary(state.feed).healthy} of ${totalSources} sources are healthy. Last checked ${when(state.feed?.fetchedAt)}.`, `<button class="btn primary" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh")}Check again</button>`)}${progressBar()}
      ${IN_EXTENSION ? `<form class="quick-url" data-add-source>
        <label class="sr-only" for="custom-source-type">Board type</label>
        <select id="custom-source-type" name="type"><option value="greenhouse">Greenhouse</option><option value="ashby">Ashby</option><option value="lever">Lever</option></select>
        <label class="sr-only" for="custom-source-slug">Board slug</label>
        <input id="custom-source-slug" name="slug" placeholder="Company board slug (e.g. linear, figma)" required>
        <button class="btn small primary" type="submit">${icon("plus", 14)}Add company board</button>
      </form>` : ""}
      ${state.customSources.length && IN_EXTENSION ? `<div class="saved-row">${state.customSources.map((s) => `<button class="chip" data-remove-source="${esc(s.id)}">${esc(s.company)} (${esc(s.type)}) ×</button>`).join("")}</div>` : ""}
      <div class="table-wrap" tabindex="0" aria-label="Source health table"><table><thead><tr><th>Source</th><th>Status</th><th>Last success</th><th>Jobs</th><th>Latency</th><th>Last error</th></tr></thead><tbody>${health.map((item) => `<tr><td><span class="cell-co">${avatar(item.company, "sm")}<span><strong>${esc(item.company)}</strong><small>${esc(item.source)}</small></span></span></td><td>${pill(item.status === "ok" ? "Submitted" : item.status === "empty" ? "Needs You" : "Failed").replace(/Submitted|Needs You|Failed/, item.status)}</td><td>${esc(when(item.lastSuccessAt))}</td><td>${item.jobCount}</td><td>${(item.latencyMs / 1000).toFixed(1)}s</td><td>${esc(item.lastError ? `${item.lastError.type}: ${item.lastError.message}` : "None")}</td></tr>`).join("")}</tbody></table>${health.length ? "" : skeleton()}</div>`;
  },
  settings() {
    const settings = state.extension?.settings || {};
    const dryRunOn = settings.tailoringDryRun !== false;
    const canSave = state.connected && canUse("JOBIFY_WEB_UPDATE_SETTINGS");
    return `${pageHead("Settings", "Theme, safety gates, and local feed caches.")}
      <div class="two-pane">
        ${section("Appearance", `<div class="segmented" role="group" aria-label="Theme">${[["system", "System"], ["light", "Light"], ["dark", "Dark"]].map(([value, label]) => `<button data-theme-choice="${value}" aria-pressed="${local.get("themeChoice", "system") === value}">${label}</button>`).join("")}</div><p class="caption" style="margin-top:10px;">Keyboard shortcuts: <kbd>/</kbd> Search jobs · <kbd>⌘K</kbd> Command palette · <kbd>g</kbd> <kbd>j</kbd> Jobs</p>`)}
        <form id="settings-safety-form" class="panel"><div class="panel-head"><h2>Automation Safety</h2>${badge(dryRunOn ? "Dry run ON" : "Dry run OFF", dryRunOn ? "ok" : "warn")}</div>
          <label class="toggle-row"><input type="checkbox" name="tailoringDryRun" ${dryRunOn ? "checked" : ""}><span><strong>Dry run mode</strong><small>Always hold before final submit so you can inspect the tailored resume and answers.</small></span></label>
          <label class="toggle-row"><input type="checkbox" name="allowSeniorTitles" ${settings.allowSeniorTitles ? "checked" : ""}><span><strong>Allow Senior / Staff titles</strong><small>Turn off to hold roles above your saved years of experience.</small></span></label>
          <label class="stack-label">Gemini API key (stored locally in Chrome)<input name="geminiApiKey" type="password" placeholder="${settings.geminiApiKey ? "Saved — enter new key to replace" : "AIza..."}" autocomplete="off"></label>
          <div class="form-actions"><button class="btn primary small" type="submit" ${canSave ? "" : "disabled"}>Save safety settings</button></div>
        </form>
        ${section("Local Data", `<p class="caption">The job cache stores public ATS postings only (${plural(state.feed?.jobs?.length || 0, "cached role")}). Applied/hidden filters: ${state.manualApplied.length} manual applied, ${state.hiddenIds.size} hidden.</p><div class="head-actions"><button class="btn small" data-action="clear-cache">Refresh &amp; clear job cache</button>${state.hiddenIds.size || state.manualApplied.length ? `<button class="btn small ghost" data-action="clear-hidden">Restore hidden jobs</button>` : ""}</div>`)}
      </div>`;
  }
};

function emptyFilters() {
  const reasons = explainEmptyQuery(state.feed, state.filters).filter((item) => item.wouldShow > 0).slice(0, 3);
  const actions = reasons.map((item) => `<button class="btn" data-drop-filter="${item.key}">Remove ${esc(item.label.toLowerCase())} · show ${item.wouldShow}</button>`).join("");
  return empty("No unapplied jobs match these filters", `${plural(state.feed?.jobs.length || 0, "live job")} are loaded.${reasons.length ? " Removing one filter would help." : ""}`, `<div class="detail-actions center">${actions}<button class="btn primary" data-action="clear-filters">Reset filters</button></div>`);
}

function applicationRow(app) {
  const status = statusOf(app);
  const open = state.expanded.has(app.id);
  const timeline = (app.timeline || []).slice(0, 6);
  const fields = app.fieldResults || [];
  const stageOptions = APP_STAGES.map((stage) => `<option value="${esc(stage)}" ${app.status === stage ? "selected" : ""}>${esc(stage)}</option>`).join("");
  const actions = [
    canUse("JOBIFY_WEB_UPSERT_APPLICATION")
      ? `<select class="stage-select" data-app-status="${esc(app.id)}" aria-label="Status for ${esc(app.role || "application")} at ${esc(app.company || "")}">${stageOptions}</select>`
      : "",
    app.url ? `<a class="icon-btn small" href="${esc(app.url)}" target="_blank" rel="noreferrer" aria-label="Open posting">${icon("external", 16)}</a>` : "",
    ...(app.consentItems || []).slice(0, 1).map((item) => (IN_EXTENSION ? `<button class="btn small" data-consent="${esc(item.key)}" title="${esc(item.label)}">I consent</button>` : "")),
    status === "Needs You" && canUse("JOBIFY_WEB_UPSERT_APPLICATION") ? `<button class="btn small ghost" data-skip-app="${esc(app.id)}">Skip</button>` : ""
  ].join("");
  return `<article class="app-row ${open ? "open" : ""}"><button class="app-main" data-expand="${esc(app.id)}" aria-expanded="${open}">${avatar(app.company)}<span class="app-text"><strong>${esc(app.role || "Role")}</strong><small>${esc(app.company || "Company")}${app.location ? ` · ${esc(app.location)}` : ""}</small></span><span class="app-status">${pill(status)}${app.holdReason ? `<small>${esc(holdLabel(app))}</small>` : ""}</span><span class="app-time">${esc(ago(app.updatedAt))}</span></button><div class="app-actions">${actions}</div>
    ${open ? `<div class="app-expand">${app.detail ? `<p>${esc(app.detail)}</p>` : ""}<div class="two-col"><div><h3>Timeline</h3>${timeline.length ? `<ol class="timeline">${timeline.map((item) => `<li><time>${esc(when(item.date))}</time>${esc(item.event)}</li>`).join("")}</ol>` : "<p class='caption'>No events yet.</p>"}</div><div><h3>Fields</h3>${fields.length ? `<p class="caption">${fields.filter((f) => f.status === "filled").length} filled · ${fields.filter((f) => f.status === "unresolved").length} need you</p>${fields.filter((f) => f.status === "unresolved").slice(0, 5).map((f) => `<div class="kv"><span>${esc(f.label)}</span><small>${esc(f.reason)}</small></div>`).join("")}` : "<p class='caption'>No field results recorded.</p>"}</div></div><div class="detail-actions">${app.resumeUsed ? badge(app.resumeUsed) : ""}<a class="btn small" href="#/review">Open review</a></div></div>` : ""}</article>`;
}

function renderChrome() {
  const run = state.run?.running ? `<div class="side-run"><span class="pulse"></span><div><strong>Running</strong><small>${esc(state.run.stepLabel || "")}</small></div></div>` : "";
  const nav = NAV.map((group) => `<p class="nav-group">${group.group}</p>${group.items.map(([id, label, name]) => {
    const count = id === "tracker" ? apps().filter((app) => statusOf(app) === "Needs You").length : 0;
    return `<a href="#/${id}" ${state.route === id ? 'aria-current="page"' : ""}>${icon(name)}<span>${label}</span>${count ? `<b class="count">${count}</b>` : ""}</a>`;
  }).join("")}`).join("");
  $("#sidebar").innerHTML = `<a class="brand" href="#/jobs">${icon("logo", 22)}<span>Jobify</span></a><nav aria-label="Main">${nav}</nav>${run}${canUse("JOBIFY_WEB_OPEN_HUB") && IN_EXTENSION ? `<button class="side-link" data-action="hub">${icon("settings", 16)}Advanced vault</button>` : ""}<p class="sidebar-note">${icon("shield")}<span>Dry run stays on until you change it.</span></p>`;
  const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const dry = state.extension?.settings ? (state.extension.settings.tailoringDryRun === false ? badge("Dry run off", "warn") : badge("Dry run on", "ok")) : "";
  $("#topbar").innerHTML = `<button class="icon-btn menu-btn" data-action="menu" aria-label="Open navigation">${icon("menu")}</button><button class="command-btn" data-action="palette">${icon("search")}<span>Search or jump to</span><kbd>⌘K</kbd></button><span class="top-right">${dry}<span class="connection ${state.connected ? "on" : ""}"><i></i>${state.connected ? "Extension connected" : "Extension offline"}</span><button class="icon-btn" data-action="theme" aria-label="Switch to ${dark ? "light" : "dark"} theme">${icon(dark ? "sun" : "moon")}</button></span>`;
}

function updateJobsPartial() {
  const dyn = $("#jobs-dynamic-area");
  if (!dyn) return render({ preserveFocus: true });
  const { jobs, hiddenAppliedCount } = allJobsWithStats();
  const sub = $("#jobs-subtitle");
  if (sub) sub.textContent = jobsFilterSubtitle(jobs, hiddenAppliedCount);
  dyn.innerHTML = jobsResultsHtml(jobs, hiddenAppliedCount);
}

function render({ preserveFocus = false } = {}) {
  const active = preserveFocus ? document.activeElement?.id : null;
  const position = active ? document.activeElement.selectionStart : null;
  const [route, arg] = location.hash.replace(/^#\/?/, "").split("/");
  state.route = ROUTES.includes(route) ? route : "jobs";
  renderChrome();
  $("#main").innerHTML = views[state.route](arg ? decodeURIComponent(arg) : undefined);
  document.title = `${TITLES[state.route]} · Jobify`;
  document.body.classList.remove("nav-open");
  if (active) {
    const element = document.getElementById(active);
    element?.focus();
    if (position !== null) element?.setSelectionRange?.(position, position);
  }
}

function toast(message, undo) {
  const node = document.createElement("div");
  node.className = "toast";
  node.innerHTML = `<span>${esc(message)}</span>${undo ? '<button class="btn small">Undo</button>' : ""}`;
  node.querySelector("button")?.addEventListener("click", () => {
    undo();
    node.remove();
  });
  $("#toasts").append(node);
  setTimeout(() => node.remove(), 5000);
}

async function fetchScoresFromExtension() {
  if (!IN_EXTENSION) return;
  try {
    const ranked = await chrome.runtime.sendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: { limit: 5000 } });
    state.scores = new Map((ranked?.jobs || []).filter((job) => job.match).map((job) => [job.id, job.match]));
  } catch (err) {
    console.warn("Could not score refreshed jobs", err);
  }
}

async function refreshFeed() {
  if (state.loading) return;
  state.loading = true;
  state.feedError = "";
  const totalSources = JOB_SOURCES.length + (IN_EXTENSION ? state.customSources.length : 0);
  state.progress = { completed: 0, total: totalSources };
  const prevIds = new Set((state.feed?.jobs || []).map((j) => j.id));
  render({ preserveFocus: true });
  try {
    const freshFeed = await loadLiveFeed(state.feed, (progress) => {
      state.progress = progress;
      const bar = $(".progress span");
      if (bar) bar.style.width = `${Math.round((progress.completed / Math.max(1, progress.total)) * 100)}%`;
      const caption = $(".progress-caption");
      if (caption) caption.textContent = `Checked ${progress.completed} of ${progress.total} live company boards`;
    }, state.customSources);
    state.feed = freshFeed;
    if (prevIds.size > 0) {
      state.newJobIds = new Set(freshFeed.jobs.filter((j) => !prevIds.has(j.id)).map((j) => j.id));
    }
    await writeCachedFeed(freshFeed);
    await fetchScoresFromExtension();
    const summary = feedSummary(freshFeed);
    const newCount = state.newJobIds.size;
    if (prevIds.size > 0) {
      toast(`Checked ${summary.healthy}/${summary.sources} boards · ${plural(summary.total, "live job")}${newCount ? ` · ${newCount} new` : " · up to date"}`);
    }
  } catch (err) {
    state.feedError = err.message;
  } finally {
    state.loading = false;
    render({ preserveFocus: true });
  }
}

async function syncExtension() {
  try {
    const ping = await extensionRequest("JOBIFY_WEB_PING", {}, 900);
    state.connected = Boolean(ping?.connected);
    if (state.connected) {
      const response = await extensionRequest("JOBIFY_WEB_GET_STATE");
      state.extension = response?.state || null;
      state.run = response?.autoApplyStatus || state.run;
      await fetchScoresFromExtension();
    }
  } catch {
    state.connected = false;
    state.extension = null;
  }
  render({ preserveFocus: true });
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
  state.hiddenIds.add(id);
  if (state.selectedId === id) {
    state.selectedId = null;
    state.mobileDetailOpen = false;
  }
  await saveLists();
  render();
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
  modal.innerHTML = html;
  modal.showModal();
}

function bulkPreview() {
  const jobs = [...state.checked].map((id) => scoredJob(findJob(id))).filter(Boolean);
  const eligible = jobs.filter((job) => !job.match.blockers.length);
  const held = jobs.filter((job) => job.match.blockers.length);
  openModal(`<h2>Review ${plural(jobs.length, "job")}</h2><p>Eligible jobs are prepared one at a time with the same checks. Dry run, role fit and consent holds still apply.</p><h3>Ready to prepare</h3>${listItems(eligible.map((job) => `${job.title} · ${job.company}`), "No jobs can be prepared.")}${held.length ? `<h3>Left out</h3>${listItems(held.map((job) => `${job.title}: ${job.match.blockers[0]}`), "", "bad")}` : ""}<div class="modal-actions"><button class="btn" data-close-modal>Cancel</button><button class="btn primary" data-queue="${eligible.map((job) => encodeURIComponent(job.id)).join(",")}" ${eligible.length && state.connected ? "" : "disabled"}>Prepare ${eligible.length}</button></div>`);
}

async function prepareJobs(ids) {
  for (const id of ids) {
    const job = scoredJob(findJob(id));
    if (!job || job.match.blockers.length) continue;
    const response = await extensionRequest("JOBIFY_WEB_AUTO_APPLY", { url: job.url, options: { tailorResume: true, autoSubmit: false, jobMeta: { company: job.company, title: job.title, location: job.location, ats: job.ats, url: job.url, description: job.description, matchScore: job.matchScore ?? null } } }, 8000);
    if (!response?.ok) throw new Error(response?.error || "The extension could not start this job.");
  }
  toast(`${plural(ids.length, "job")} queued for a dry run`);
  state.checked.clear();
  await syncExtension();
}

const COMMANDS = [...ROUTES.map((id) => ({ label: `Go to ${TITLES[id]}`, run: () => { location.hash = `#/${id}`; } })), { label: "Refresh live jobs", run: refreshFeed }, { label: "Switch theme", run: () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark") }];
function openPalette() {
  const palette = $("#palette");
  palette.innerHTML = `<label class="search">${icon("search")}<span class="sr-only">Command</span><input id="palette-input" placeholder="Jump to a page or job" autocomplete="off"></label><div id="palette-results" role="listbox" aria-label="Results"></div>`;
  const input = $("#palette-input");
  const paint = () => {
    const q = input.value.trim().toLowerCase();
    const jobs = q ? (state.feed?.jobs || []).filter((job) => `${job.title} ${job.company}`.toLowerCase().includes(q)).slice(0, 5).map((job) => ({ label: `${job.title} · ${job.company}`, run: () => { location.hash = "#/jobs"; openJob(job.id); } })) : [];
    palette.results = [...COMMANDS.filter((command) => command.label.toLowerCase().includes(q)), ...jobs].slice(0, 9);
    $("#palette-results").innerHTML = palette.results.map((item, index) => `<button role="option" aria-selected="${index === 0}" data-command="${index}">${esc(item.label)}</button>`).join("") || "<p class='caption'>No results</p>";
  };
  input.addEventListener("input", paint);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      palette.results[0]?.run();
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
  const target = event.target.closest("button, a");
  if (event.target.matches?.("dialog")) event.target.close();
  if (!target) return;
  const d = target.dataset;
  try {
    if (d.trackerTab) state.trackerTab = d.trackerTab;
    if (d.dropFilter) { state.filters[d.dropFilter] = DEFAULT_FILTERS[d.dropFilter]; local.set("filters", state.filters); render(); }
    if (d.quick === "hideApplied") { state.filters.hideApplied = !state.filters.hideApplied; local.set("filters", state.filters); render(); }
    if (d.quick === "fresh24") { state.filters.maxHoursAgo = state.filters.maxHoursAgo === "24" ? "0" : "24"; local.set("filters", state.filters); render(); }
    if (d.quick === "remote") { state.filters.workMode = state.filters.workMode === "Remote" ? "ALL" : "Remote"; local.set("filters", state.filters); render(); }
    if (d.quick === "hideBlocked") { state.filters.hideBlocked = !state.filters.hideBlocked; local.set("filters", state.filters); render(); }
    if (d.quick === "onlySaved") { state.filters.onlySaved = !state.filters.onlySaved; local.set("filters", state.filters); render(); }
    if (d.quick === "onlyNew") { state.filters.onlyNew = !state.filters.onlyNew; local.set("filters", state.filters); render(); }
    if (d.open) openJob(d.open);
    if (d.save) toggleSaved(d.save);
    if (d.markApplied) await markAppliedJob(d.markApplied);
    if (d.hideJob) await hideJobById(d.hideJob);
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
    if (d.tab) { state.trackerTab = d.tab; render(); }
    if (d.trackerView) { state.trackerView = d.trackerView; local.set("trackerView", d.trackerView); render(); }
    if (d.expand) { state.expanded.has(d.expand) ? state.expanded.delete(d.expand) : state.expanded.add(d.expand); render(); }
    if (d.themeChoice) setTheme(d.themeChoice);
    if (d.savedFilter !== undefined) { state.filters = { ...DEFAULT_FILTERS, ...state.savedFilters[d.savedFilter].filters }; local.set("filters", state.filters); render(); }
    if ("closeDetail" in d) { state.mobileDetailOpen = false; render(); }
    if ("closeModal" in d) $("#modal").close();
    if (d.consent) {
      const result = await extensionRequest("CONFIRM_CONSENT", { key: d.consent });
      if (!result?.ok) throw new Error(result?.error || "Consent could not be saved.");
      toast("Saved for this exact consent on this site. Start the job again to continue.");
    }
    if (d.skipApp) await updateApp(d.skipApp, { status: "Skipped", pipelineStage: "skipped", stepLabel: "Skipped by you" }, "Skipped");
    if (d.prepare) await prepareJobs([d.prepare]);
    if (d.queue !== undefined) { $("#modal").close(); await prepareJobs(d.queue.split(",").filter(Boolean).map(decodeURIComponent)); }
    if (d.command !== undefined) { $("#palette").results[d.command].run(); $("#palette").close(); }
    const action = d.action;
    if (action === "refresh") refreshFeed();
    if (action === "more") { state.visible += 40; render(); }
    if (action === "palette") openPalette();
    if (action === "menu") document.body.classList.toggle("nav-open");
    if (action === "bulk") bulkPreview();
    if (action === "stop") { await extensionRequest("JOBIFY_WEB_STOP_AUTO_APPLY"); toast("Stopping the current run"); }
    if (action === "hub") await extensionRequest("JOBIFY_WEB_OPEN_HUB");
    if (action === "theme") setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    if (action === "clear-filters") { state.filters = { ...DEFAULT_FILTERS }; local.set("filters", state.filters); render(); }
    if (action === "clear-cache") { await clearCachedFeed(); state.feed = null; state.newJobIds.clear(); toast("Clearing cache and refreshing live boards..."); refreshFeed(); }
    if (action === "clear-hidden") { state.hiddenIds.clear(); state.manualApplied = []; await saveLists(); toast("Restored hidden jobs"); render(); }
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
    state.visible = 40;
    local.set("filters", state.filters);
    updateJobsPartial();
  }
});

let searchTimer = null;
document.addEventListener("input", (event) => {
  if (event.target.id === "job-search") {
    state.filters.query = event.target.value;
    state.visible = 40;
    local.set("filters", state.filters);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(updateJobsPartial, 90);
  }
  if (event.target.id === "tracker-search") {
    state.trackerQuery = event.target.value;
    render({ preserveFocus: true });
  }
});

document.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    if (form.matches("[data-url-prepare]")) {
      const rawUrl = $("#quick-job-url", form)?.value?.trim();
      if (!rawUrl) return;
      const resp = await extensionRequest("JOBIFY_WEB_AUTO_APPLY", { url: rawUrl, options: { tailorResume: true, autoSubmit: false } }, 8000);
      if (!resp?.ok) throw new Error(resp?.error || "Could not launch job URL.");
      toast("Preparing job in dry run...");
      $("#quick-job-url", form).value = "";
      await syncExtension();
    } else if (form.matches("[data-add-source]")) {
      const fd = new FormData(form);
      const type = String(fd.get("type") || "greenhouse");
      const slug = String(fd.get("slug") || "").trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\/.*$/, "");
      if (!slug) return;
      const id = `${type}:${slug}`;
      if (!state.customSources.some((s) => s.id === id) && !JOB_SOURCES.some((s) => s.id === id)) {
        state.customSources = [...state.customSources, { id, type, slug, company: slug.charAt(0).toUpperCase() + slug.slice(1) }];
        await saveLists();
        toast(`Added ${slug} (${type}). Refreshing live jobs...`);
        render();
        refreshFeed();
      }
    } else if (form.id === "profile-edit-form") {
      const fd = new FormData(form);
      const cur = profile() || {};
      const firstName = String(fd.get("firstName") || "").trim();
      const lastName = String(fd.get("lastName") || "").trim();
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
          yearsOfExperienceRange: String(fd.get("yearsOfExperienceRange") || "").trim()
        },
        workAuthAndEEO: {
          ...(cur.workAuthAndEEO || {}),
          workAuthConfirmed: fd.get("workAuthConfirmed") === "true",
          visaStatus: String(fd.get("visaStatus") || "").trim(),
          requireSponsorship: String(fd.get("requireSponsorship") || "").trim()
        }
      };
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_PROFILE", { profile: updated });
      if (!resp?.ok) throw new Error(resp?.error || "Profile could not be saved.");
      toast("Profile saved");
      await syncExtension();
    } else if (form.id === "settings-safety-form") {
      const fd = new FormData(form);
      const cur = state.extension?.settings || {};
      const next = {
        ...cur,
        tailoringDryRun: fd.get("tailoringDryRun") === "on",
        allowSeniorTitles: fd.get("allowSeniorTitles") === "on"
      };
      const key = String(fd.get("geminiApiKey") || "").trim();
      if (key) next.geminiApiKey = key;
      const resp = await extensionRequest("JOBIFY_WEB_UPDATE_SETTINGS", { settings: next });
      if (!resp?.ok) throw new Error(resp?.error || "Settings could not be saved.");
      toast("Safety settings updated");
      await syncExtension();
    }
  } catch (err) {
    toast(err.message);
  }
});

let goPrefix = false;
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); openPalette(); return; }
  if (event.target.matches("input, select, textarea") || event.metaKey || event.ctrlKey) return;
  if (event.key === "/") { event.preventDefault(); if (state.route !== "jobs") location.hash = "#/jobs"; setTimeout(() => $("#job-search")?.focus()); }
  if (goPrefix) { const route = { t: "today", j: "jobs", r: "review", a: "tracker", s: "sources" }[event.key]; if (route) location.hash = `#/${route}`; goPrefix = false; return; }
  if (event.key === "g") { goPrefix = true; setTimeout(() => { goPrefix = false; }, 900); }
});
addEventListener("hashchange", () => { render(); $("#main").focus({ preventScroll: true }); scrollTo(0, 0); });
onExtensionEvent((type, payload) => {
  if (type === "JOBIFY_EXT_READY") syncExtension();
  if (type === "JOBIFY_EXT_PROGRESS") { state.run = payload; render({ preserveFocus: true }); }
  if (type === "JOBIFY_EXT_STATE_CHANGED" && state.extension) {
    if (payload.applications) state.extension.applications = payload.applications;
    if (payload.tailoredResumes) state.extension.tailoredResumes = payload.tailoredResumes;
    render({ preserveFocus: true });
  }
});

state.feed = await readCachedFeed();
render();
syncExtension();
if (!IN_EXTENSION) setTimeout(syncExtension, 1000);
if (!isFeedFresh(state.feed)) refreshFeed();
