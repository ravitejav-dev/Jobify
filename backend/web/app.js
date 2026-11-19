import { icon } from "/shared/ui/icons.js";
import { clearCachedFeed, explainEmptyQuery, extensionRequest, feedSummary, isFeedFresh, JOB_SOURCES, loadJobDetail, loadLiveFeed, local, onExtensionEvent, queryJobs, readCachedFeed, writeCachedFeed } from "./data.js";

const NAV = [
  ["overview", "Overview", "home"], ["today", "Today", "today"], ["jobs", "Jobs", "jobs"], ["review", "Application Review", "review"],
  ["tracker", "Tracker", "tracker"], ["resume", "Resume Lab", "resume"], ["profile", "Profile & Evidence", "profile"], ["sources", "Source Health", "sources"], ["settings", "Settings", "settings"]
];
const TRACKER_TABS = ["In Flight", "Needs You", "Submitted", "Failed", "Skipped"];
const DEFAULT_FILTERS = { query: "", maxHoursAgo: "0", workMode: "ALL", sponsorship: "ALL", platform: "ALL" };
const state = {
  route: "overview", feed: null, loading: false, progress: null, feedError: "", extension: null, connected: false,
  filters: { ...DEFAULT_FILTERS, ...local.get("filters", {}) }, savedFilters: local.get("savedFilters", []), savedJobs: local.get("savedJobs", []),
  selectedId: null, checked: new Set(), trackerTab: "Needs You", detailLoading: false, detailError: "", visible: 60
};
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value = "") => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;
const when = (value) => (value ? new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not yet");

function statusOf(app = {}) {
  const value = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (/applied|submitted|interview|offer/.test(value)) return "Submitted";
  if (/skip/.test(value)) return "Skipped";
  if (/fail|reject/.test(value)) return "Failed";
  if (/needs|held|hold/.test(value)) return "Needs You";
  if (/flight|queued|tailor|filling|filled/.test(value)) return "In Flight";
  return "Saved";
}
const apps = () => state.extension?.applications || [];
const profile = () => state.extension?.profile || null;
const allJobs = () => queryJobs(state.feed, { ...state.filters, limit: 5000, skipScoring: !profile() }, profile() || {});
const findJob = (id) => state.feed?.jobs.find((job) => job.id === id);
const scoredJob = (job) => (job ? queryJobs({ jobs: [job] }, { limit: 1, skipScoring: !profile() }, profile() || {})[0] : null);

function badge(text, tone = "neutral", title = "") {
  return `<span class="badge ${tone}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
}
function sponsorshipBadge(job) {
  const tone = { sponsors: "ok", does_not_sponsor: "danger", citizenship_or_clearance: "danger" }[job.sponsorship.status] || "neutral";
  return badge(job.sponsorship.label, tone, job.sponsorship.evidence || "No sponsorship statement was found.");
}
function matchBadge(job) {
  return Number.isFinite(job.matchScore) ? badge(`${job.matchScore}% evidence match`, job.matchScore >= 75 ? "ok" : "warn") : badge("Not scored");
}
function empty(title, body, action = "") {
  return `<div class="empty"><div class="empty-mark">${icon("logo", 22)}</div><h3>${esc(title)}</h3><p>${esc(body)}</p>${action}</div>`;
}
function connectNote() {
  return state.connected ? "" : `<div class="notice">${icon("alert")}<div><strong>Extension not connected.</strong> Live jobs still work. Profile, tracker and application actions appear after the unpacked extension is loaded in this browser.</div></div>`;
}
function feedBanner() {
  const failed = (state.feed?.health || []).filter((item) => item.status === "failed");
  if (state.feedError) return `<div class="notice danger">${icon("alert")}<div><strong>Jobs could not refresh.</strong> ${esc(state.feedError)}</div><button class="btn small" data-action="refresh">Try again</button></div>`;
  if (!failed.length) return "";
  return `<div class="notice">${icon("alert")}<div><strong>${plural(failed.length, "source")} failed.</strong> ${esc(failed.slice(0, 3).map((item) => item.company).join(", "))}. Older jobs from those sources are marked stale.</div><a class="btn small" href="#/sources">View details</a></div>`;
}
function progressBar() {
  if (!state.loading) return "";
  const { completed = 0, total = JOB_SOURCES.length } = state.progress || {};
  return `<div class="progress" role="progressbar" aria-label="Loading job sources" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}"><span style="width:${Math.round((completed / total) * 100)}%"></span></div><p class="caption">Checked ${completed} of ${total} sources</p>`;
}
function skeleton(count = 6) {
  return `<div class="skeleton-list" aria-hidden="true">${Array.from({ length: count }, () => "<div class='skeleton'></div>").join("")}</div>`;
}
function pageHead(title, description, actions = "") {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p>${esc(description)}</p></div>${actions ? `<div class="head-actions">${actions}</div>` : ""}</div>`;
}

function jobCard(job, compact = false) {
  const saved = state.savedJobs.includes(job.id);
  const selected = state.selectedId === job.id;
  return `<article class="job-card ${selected ? "selected" : ""}" data-job="${esc(job.id)}">
    ${compact ? "" : `<input class="job-check" type="checkbox" data-check="${esc(job.id)}" aria-label="Select ${esc(job.title)} at ${esc(job.company)}" ${state.checked.has(job.id) ? "checked" : ""}>`}
    <button class="job-open" data-open="${esc(job.id)}" aria-pressed="${selected}">
      <span class="job-title">${esc(job.title)}</span>
      <span class="job-meta">${esc(job.company)} · ${esc(job.location)}</span>
      <span class="job-tags">${badge(job.postedAt.label, job.postedAt.ageHours !== null && job.postedAt.ageHours <= 24 ? "info" : "neutral")}${sponsorshipBadge(job)}${matchBadge(job)}${job.staleSince ? badge("Stale", "warn") : ""}</span>
    </button>
    ${compact ? "" : `<button class="icon-btn" data-save="${esc(job.id)}" aria-pressed="${saved}" aria-label="${saved ? "Remove saved job" : "Save job"}">${icon("bookmark")}</button>`}
  </article>`;
}

function listItems(items, fallback) {
  return items?.length ? `<ul class="plain-list">${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : `<p class="caption">${esc(fallback)}</p>`;
}

function jobDetail(job) {
  if (!job) return empty("Choose a job", "Details, evidence and match reasons appear here.");
  const scored = scoredJob(job);
  const description = job.description ? esc(job.description).replace(/\n/g, "<br>") : "The source list did not include the full description.";
  return `<div class="detail-head"><div><p class="eyebrow">${esc(job.company)} · ${esc(job.ats)}</p><h2>${esc(job.title)}</h2><p>${esc(job.location)} · ${esc(job.workMode)}</p></div>
    <button class="icon-btn detail-close" data-close-detail aria-label="Close details">${icon("close")}</button></div>
    <div class="job-tags">${badge(job.postedAt.label)}${job.compensation ? badge(job.compensation.text, "ok") : badge("Pay not listed")}${job.employmentType ? badge(job.employmentType) : ""}</div>
    <div class="detail-actions"><a class="btn primary" href="#/review/${encodeURIComponent(job.id)}">${icon("review")}Review application</a><a class="btn" href="${esc(job.url)}" target="_blank" rel="noreferrer">${icon("external")}Open posting</a></div>
    ${state.detailError ? `<div class="notice danger">${icon("alert")}<div>${esc(state.detailError)}</div></div>` : ""}
    <section class="evidence"><h3>Sponsorship</h3>${sponsorshipBadge(job)}<blockquote>${esc(job.sponsorship.evidence || "No sponsorship statement was found in the loaded posting.")}</blockquote></section>
    <section class="evidence"><h3>Why this match</h3>${scored.match.note ? `<p class="caption">${esc(scored.match.note)}</p>` : ""}<div class="two-col"><div><h4>Matched</h4>${listItems(scored.match.matched, "No verified matches yet.")}</div><div><h4>Gaps</h4>${listItems(scored.match.gaps, "No gaps found.")}</div></div>${scored.match.blockers.length ? `<h4>Blockers</h4>${listItems(scored.match.blockers, "")}` : ""}</section>
    <section><h3>Description</h3>${state.detailLoading ? skeleton(3) : `<div class="description">${description}</div>`}</section>`;
}

const views = {
  overview() {
    const summary = feedSummary(state.feed);
    const top = allJobs().slice(0, 3);
    return `<section class="hero"><div class="hero-copy"><p class="eyebrow">Careful job search automation</p><h1>Apply with proof, not guesswork.</h1><p>Jobify finds live postings, checks them against your verified evidence, prepares each application, and stops when a decision needs you.</p><div class="detail-actions"><a class="btn primary" href="#/jobs">${icon("jobs")}Browse live jobs</a><a class="btn" href="#/today">Open today</a></div></div>
      <div class="product-panel" aria-label="Current job feed"><div class="panel-top"><strong>Live feed</strong>${badge(summary.total ? `${summary.healthy}/${summary.sources} sources healthy` : "Loading", summary.failed.length ? "warn" : "ok")}</div>${top.map((job) => jobCard(job, true)).join("") || skeleton(3)}</div></section>
      <section class="principles"><article>${icon("sources", 22)}<h2>Real postings</h2><p>Jobs come from public company job boards with direct posting links.</p></article><article>${icon("shield", 22)}<h2>Evidence first</h2><p>Sponsorship and match reasons show what the posting and your profile actually support.</p></article><article>${icon("review", 22)}<h2>You stay in control</h2><p>Dry run, consent holds and final checks stay in front of every submission.</p></article></section>`;
  },
  today() {
    const needs = apps().filter((app) => statusOf(app) === "Needs You");
    const fresh = allJobs().filter((job) => job.postedAt.ageHours !== null && job.postedAt.ageHours <= 72 && !job.match.blockers.length).slice(0, 5);
    return `${pageHead("Today", "The next useful things to do, based on your live feed and tracker.")}${connectNote()}${feedBanner()}${progressBar()}
      <div class="metric-grid"><div><span>Needs you</span><strong>${needs.length}</strong></div><div><span>In flight</span><strong>${apps().filter((a) => statusOf(a) === "In Flight").length}</strong></div><div><span>Fresh jobs</span><strong>${fresh.length}</strong></div><div><span>Sources healthy</span><strong>${feedSummary(state.feed).healthy}/${JOB_SOURCES.length}</strong></div></div>
      <div class="two-pane"><section class="panel"><h2>Needs your decision</h2>${needs.slice(0, 5).map(applicationRow).join("") || empty("Nothing is waiting", state.connected ? "Held applications will appear here." : "Connect the extension to see held applications.")}</section><section class="panel"><h2>Freshest open roles</h2>${fresh.map((job) => jobCard(job, true)).join("") || (state.loading ? skeleton(4) : empty("No fresh roles", "Try Jobs with broader filters."))}</section></div>`;
  },
  jobs() {
    const jobs = allJobs();
    const visible = jobs.slice(0, state.visible);
    const selected = findJob(state.selectedId);
    const options = (values, current) => values.map(([value, label]) => `<option value="${value}" ${String(current) === value ? "selected" : ""}>${label}</option>`).join("");
    return `${pageHead("Jobs", `${plural(jobs.length, "live role")} from public company job boards.`, `<button class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh")}Refresh</button>`)}${feedBanner()}${progressBar()}
      <form class="filters" data-filters><label class="search">${icon("search")}<span class="sr-only">Search jobs</span><input id="job-search" name="query" value="${esc(state.filters.query)}" placeholder="Search title, company or location"></label>
      <label>Posted<select name="maxHoursAgo">${options([["0", "Any date"], ["24", "Past day"], ["72", "Past 3 days"], ["168", "Past week"], ["720", "Past 30 days"]], state.filters.maxHoursAgo)}</select></label>
      <label>Work mode<select name="workMode">${options([["ALL", "Any"], ["Remote", "Remote"], ["Hybrid", "Hybrid"], ["On-site", "On-site"]], state.filters.workMode)}</select></label>
      <label>Sponsorship<select name="sponsorship">${options([["ALL", "Any"], ["not_blocked", "Not ruled out for visa holders"], ["sponsors", "Posting says it sponsors"], ["unknown", "Not mentioned"]], state.filters.sponsorship)}</select></label>
      <label>Source<select name="platform">${options([["ALL", "Any"], ["greenhouse", "Greenhouse"], ["ashby", "Ashby"], ["lever", "Lever"], ["smartrecruiters", "SmartRecruiters"], ["workday", "Workday"]], state.filters.platform)}</select></label></form>
      <div class="saved-row"><button class="btn small" data-action="save-filter">Save filters</button>${state.savedFilters.map((item, index) => `<button class="chip" data-saved-filter="${index}">${esc(item.name)}</button>`).join("")}${state.checked.size ? `<button class="btn small primary" data-action="bulk">Review ${state.checked.size} selected</button>` : ""}</div>
      <div class="split ${selected ? "has-detail" : ""}"><section class="job-list" aria-label="Job results">${visible.map((job) => jobCard(job)).join("") || (state.loading ? skeleton() : emptyFilters())}${jobs.length > visible.length ? `<button class="btn load-more" data-action="more">Show more</button>` : ""}</section><aside class="job-detail" aria-label="Job details">${jobDetail(selected)}</aside></div>`;
  },
  review(id) {
    const job = scoredJob(findJob(id || state.selectedId));
    const app = job ? apps().find((item) => item.url === job.url) : apps().find((item) => statusOf(item) === "Needs You");
    if (!job && !app) return `${pageHead("Application Review", "Check every requirement, answer and consent before anything is sent.")}${empty("Pick a job to review", "Open a role from Jobs, then choose Review application.", `<a class="btn primary" href="#/jobs">Browse jobs</a>`)}`;
    const title = job?.title || app.role;
    const company = job?.company || app.company;
    const fields = app?.fieldResults || [];
    const unresolved = fields.filter((field) => field.status === "unresolved");
    const dryRun = state.extension?.settings?.tailoringDryRun !== false;
    const checks = [
      ["Live posting loaded", Boolean(job?.url || app?.url)], ["Sponsorship is not blocking", !job?.match?.blockers?.length], ["Resume verified", /verified|attached/i.test(app?.resumeStatus || "")],
      ["No unresolved fields", Boolean(app) && !unresolved.length], ["Consent items cleared", Boolean(app) && !(app.consentItems || []).length], ["Dry run is on", dryRun]
    ];
    return `${pageHead(title, `${company} · Review before anything is sent`, job ? `<button class="btn primary" data-prepare="${esc(job.id)}" ${state.connected ? "" : "disabled"}>${icon("play")}Prepare in dry run</button>` : "")}${connectNote()}
      <div class="review-grid"><section class="panel"><h2>Job requirements</h2>${job ? `<div class="two-col"><div><h3>Matched</h3>${listItems(job.match.matched, "No verified matches yet.")}</div><div><h3>Gaps</h3>${listItems(job.match.gaps, "No gaps found.")}</div></div>` : "<p class='caption'>The live posting is not loaded.</p>"}</section>
      <section class="panel"><h2>Final checklist</h2><ul class="checks">${checks.map(([label, ok]) => `<li class="${ok ? "ok" : ""}">${icon(ok ? "check" : "clock")}<span>${esc(label)}</span></li>`).join("")}</ul></section>
      <section class="panel"><h2>Resume changes</h2>${(app?.resumeDiff || []).slice(0, 8).map((item) => `<div class="diff"><del>${esc(item.before || item.original || "")}</del><ins>${esc(item.after || item.tailored || item.text || "")}</ins></div>`).join("") || "<p class='caption'>No tailored resume yet. Prepare a dry run to create and verify one.</p>"}</section>
      <section class="panel"><h2>Answers and evidence</h2>${fields.filter((field) => field.status === "filled").slice(0, 10).map((field) => `<div class="kv"><span>${esc(field.label)}</span>${badge("Filled", "ok")}</div>`).join("") || "<p class='caption'>Field results appear after a dry run.</p>"}</section>
      <section class="panel"><h2>Unresolved questions</h2>${unresolved.map((field) => `<div class="kv"><span>${esc(field.label)}</span><small>${esc(field.reason)}</small></div>`).join("") || "<p class='caption'>None recorded.</p>"}</section>
      <section class="panel"><h2>Consent items</h2>${(app?.consentItems || []).map((item) => `<div class="kv"><span>${esc(item.label)}</span><small>Confirm in the extension Hub</small></div>`).join("") || "<p class='caption'>None recorded. Consent is never accepted automatically.</p>"}</section>
      <section class="panel wide"><h2>Submission receipt</h2>${(app?.receipt?.fields || []).map((field) => `<div class="kv"><span>${esc(field.label)}</span><strong>${esc(field.value)}</strong></div>`).join("") || "<p class='caption'>A receipt appears only after a verified submission.</p>"}</section></div>`;
  },
  tracker() {
    const items = apps().filter((app) => statusOf(app) === state.trackerTab);
    return `${pageHead("Tracker", "Every application, with the reason for its current state.")}${connectNote()}<div class="tabs" role="tablist" aria-label="Application status">${TRACKER_TABS.map((tab) => `<button role="tab" aria-selected="${tab === state.trackerTab}" data-tab="${tab}">${tab}<span>${apps().filter((app) => statusOf(app) === tab).length}</span></button>`).join("")}</div><section class="panel">${items.map(applicationRow).join("") || empty(`Nothing in ${state.trackerTab}`, "Applications move here as Jobify works.")}</section>`;
  },
  resume() {
    const resumes = state.extension?.tailoredResumes || [];
    return `${pageHead("Resume Lab", "Tailored versions and the evidence behind them.")}${connectNote()}<section class="panel">${resumes.slice(0, 20).map((item) => `<div class="row"><div><strong>${esc(item.company || item.jobTitle || item.fileName || "Tailored resume")}</strong><small>${esc(item.fileName || "")} · ${esc(when(item.createdAt))}</small></div>${badge(item.verified === false ? "Needs review" : "Saved", item.verified === false ? "warn" : "ok")}</div>`).join("") || empty("No tailored resumes yet", "Prepare a job in dry run and the verified version will appear here.", `<a class="btn" href="#/jobs">Find a job</a>`)}</section>`;
  },
  profile() {
    const data = profile();
    if (!data) return `${pageHead("Profile & Evidence", "One profile powers every application.")}${connectNote()}`;
    const p = data.personal || {};
    const skillGroups = Object.entries(data.skills || {}).slice(0, 8);
    return `${pageHead("Profile & Evidence", "Review what Jobify may use. Edit it in the extension Hub.", `<button class="btn" data-action="hub">Open Hub</button>`)}<div class="two-pane"><section class="panel"><h2>Identity</h2>${[["Name", p.fullName], ["Email", p.email], ["Location", p.locationDisplay], ["Headline", p.headline]].map(([k, v]) => `<div class="kv"><span>${k}</span><strong>${esc(v || "Not set")}</strong></div>`).join("")}</section><section class="panel"><h2>Work authorization</h2>${[["Confirmed", data.workAuthAndEEO?.workAuthConfirmed ? "Yes" : "No"], ["Visa status", data.workAuthAndEEO?.visaStatus || "Not set"], ["Needs sponsorship", data.workAuthAndEEO?.requireSponsorship || "Not set"]].map(([k, v]) => `<div class="kv"><span>${k}</span><strong>${esc(v)}</strong></div>`).join("")}</section><section class="panel wide"><h2>Skills on file</h2>${skillGroups.map(([group, values]) => `<div class="kv"><span>${esc(group)}</span><small>${esc(Array.isArray(values) ? values.slice(0, 12).join(", ") : String(values))}</small></div>`).join("") || "<p class='caption'>No skills are saved.</p>"}</section></div>`;
  },
  sources() {
    const health = state.feed?.health || [];
    return `${pageHead("Source Health", `${feedSummary(state.feed).healthy} of ${JOB_SOURCES.length} sources are healthy. Last checked ${when(state.feed?.fetchedAt)}.`, `<button class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>${icon("refresh")}Check again</button>`)}${progressBar()}<div class="table-wrap" tabindex="0" aria-label="Source health table"><table><thead><tr><th>Source</th><th>Status</th><th>Last success</th><th>Jobs</th><th>Latency</th><th>Last error</th></tr></thead><tbody>${health.map((item) => `<tr><td><strong>${esc(item.company)}</strong><small>${esc(item.source)}</small></td><td>${badge(item.status, item.status === "ok" ? "ok" : item.status === "empty" ? "warn" : "danger")}</td><td>${esc(when(item.lastSuccessAt))}</td><td>${item.jobCount}</td><td>${(item.latencyMs / 1000).toFixed(1)}s</td><td>${esc(item.lastError ? `${item.lastError.type}: ${item.lastError.message}` : "None")}</td></tr>`).join("")}</tbody></table>${health.length ? "" : skeleton()}</div>`;
  },
  settings() {
    const settings = state.extension?.settings || {};
    return `${pageHead("Settings", "Display choices here. Safety settings stay in the extension Hub.")}<div class="two-pane"><section class="panel"><h2>Appearance</h2><div class="segmented" role="group" aria-label="Theme">${[["system", "System"], ["light", "Light"], ["dark", "Dark"]].map(([value, label]) => `<button data-theme-choice="${value}" aria-pressed="${(local.get("themeChoice", "system")) === value}">${label}</button>`).join("")}</div></section><section class="panel"><h2>Safety status</h2>${[["Extension", state.connected ? "Connected" : "Not connected"], ["Dry run", !state.connected ? "Unknown" : settings.tailoringDryRun === false ? "Off" : "On"], ["Gemini key", !state.connected ? "Unknown" : settings.geminiApiKey ? "Saved" : "Not saved"]].map(([k, v]) => `<div class="kv"><span>${k}</span><strong>${esc(v)}</strong></div>`).join("")}</section><section class="panel"><h2>Local data</h2><p class="caption">The job cache contains public postings only.</p><button class="btn" data-action="clear-cache">Clear job cache</button></section></div>`;
  }
};

function emptyFilters() {
  const reasons = explainEmptyQuery(state.feed, state.filters).filter((item) => item.wouldShow > 0).slice(0, 3);
  const actions = reasons.map((item) => `<button class="btn" data-drop-filter="${item.key}">Remove ${esc(item.label.toLowerCase())} · show ${item.wouldShow}</button>`).join("");
  return empty("No jobs match these filters", `${plural(state.feed?.jobs.length || 0, "live job")} are loaded.${reasons.length ? " Removing one filter would help." : ""}`, `<div class="detail-actions">${actions}<button class="btn" data-action="clear-filters">Clear all filters</button></div>`);
}

function applicationRow(app) {
  const timeline = (app.timeline || []).slice(0, 3);
  return `<article class="application"><div class="row"><div><strong>${esc(app.role || "Role")}</strong><small>${esc(app.company || "Company")} · ${esc(when(app.updatedAt))}</small></div>${badge(statusOf(app), statusOf(app) === "Submitted" ? "ok" : statusOf(app) === "Failed" ? "danger" : statusOf(app) === "Needs You" ? "warn" : "neutral")}</div>${app.detail ? `<p>${esc(app.detail)}</p>` : ""}${timeline.length ? `<ol class="timeline">${timeline.map((item) => `<li><time>${esc(when(item.date))}</time>${esc(item.event)}</li>`).join("")}</ol>` : ""}</article>`;
}

function renderChrome() {
  const links = NAV.map(([id, label, name]) => `<a href="#/${id}" ${state.route === id ? 'aria-current="page"' : ""}>${icon(name)}<span>${label}</span></a>`).join("");
  $("#sidebar").innerHTML = `<a class="brand" href="#/overview">${icon("logo", 22)}<span>Jobify</span></a><nav aria-label="Main">${links}</nav><p class="sidebar-note">${icon("shield")}<span>Dry run stays on until you change it in the extension.</span></p>`;
  const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  $("#topbar").innerHTML = `<button class="icon-btn menu-btn" data-action="menu" aria-label="Open navigation">${icon("menu")}</button><button class="command-btn" data-action="palette">${icon("search")}<span>Search or jump to</span><kbd>⌘K</kbd></button><span class="connection ${state.connected ? "on" : ""}"><i></i>${state.connected ? "Extension connected" : "Extension offline"}</span><button class="icon-btn" data-action="theme" aria-label="Switch to ${dark ? "light" : "dark"} theme">${icon(dark ? "sun" : "moon")}</button>`;
}

function render({ preserveFocus = false } = {}) {
  const active = preserveFocus ? document.activeElement?.id : null;
  const position = active ? document.activeElement.selectionStart : null;
  const [route, arg] = location.hash.replace(/^#\/?/, "").split("/");
  state.route = views[route] ? route : "overview";
  renderChrome();
  $("#main").innerHTML = views[state.route](arg ? decodeURIComponent(arg) : undefined);
  document.title = `${NAV.find(([id]) => id === state.route)[1]} · Jobify`;
  document.body.classList.toggle("nav-open", false);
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

async function refreshFeed() {
  if (state.loading) return;
  state.loading = true;
  state.feedError = "";
  state.progress = { completed: 0, total: JOB_SOURCES.length };
  render({ preserveFocus: true });
  try {
    state.feed = await loadLiveFeed(state.feed, (progress) => {
      state.progress = progress;
      const bar = $(".progress span");
      if (bar) bar.style.width = `${Math.round((progress.completed / progress.total) * 100)}%`;
      const caption = $(".progress + .caption");
      if (caption) caption.textContent = `Checked ${progress.completed} of ${progress.total} sources`;
    });
    await writeCachedFeed(state.feed);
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
    if (state.connected) state.extension = (await extensionRequest("JOBIFY_WEB_GET_STATE")).state;
  } catch {
    state.connected = false;
    state.extension = null;
  }
  render({ preserveFocus: true });
}

async function openJob(id) {
  state.selectedId = id;
  state.detailError = "";
  const job = findJob(id);
  state.detailLoading = job?.descriptionStatus !== "full";
  render();
  if (!state.detailLoading) return;
  try {
    const detailed = await loadJobDetail(job);
    state.feed.jobs = state.feed.jobs.map((item) => (item.id === id ? detailed : item));
    await writeCachedFeed(state.feed);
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
  openModal(`<h2>Review ${plural(jobs.length, "job")}</h2><p>Eligible jobs are prepared one at a time through the same checks. Dry run and consent holds still apply.</p><h3>Ready to prepare</h3>${listItems(eligible.map((job) => `${job.title} · ${job.company}`), "No jobs can be prepared.")}${held.length ? `<h3>Left out</h3>${listItems(held.map((job) => `${job.title}: ${job.match.blockers[0]}`), "")}` : ""}<div class="modal-actions"><button class="btn" data-close-modal>Cancel</button><button class="btn primary" data-queue="${eligible.map((job) => encodeURIComponent(job.id)).join(",")}" ${eligible.length && state.connected ? "" : "disabled"}>Prepare ${eligible.length}</button></div>`);
}

async function prepareJobs(ids) {
  for (const id of ids) {
    const job = findJob(id);
    if (!job) continue;
    const response = await extensionRequest("JOBIFY_WEB_AUTO_APPLY", { url: job.url, options: { tailorResume: true, autoSubmit: false, jobMeta: { company: job.company, title: job.title, location: job.location, ats: job.ats, url: job.url, description: job.description, matchScore: job.matchScore ?? null } } }, 8000);
    if (!response?.ok) throw new Error(response?.error || "The extension could not start this job.");
  }
  toast(`${plural(ids.length, "job")} queued for dry run`);
  state.checked.clear();
  await syncExtension();
}

const COMMANDS = [...NAV.map(([id, label]) => ({ label: `Go to ${label}`, run: () => { location.hash = `#/${id}`; } })), { label: "Refresh live jobs", run: refreshFeed }, { label: "Switch theme", run: () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark") }];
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

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button, a");
  if (event.target.matches?.("dialog")) event.target.close();
  if (!target) return;
  const { action, open, save, tab, savedFilter, themeChoice, prepare, queue, command, dropFilter } = target.dataset;
  try {
    if (dropFilter) { state.filters[dropFilter] = DEFAULT_FILTERS[dropFilter]; local.set("filters", state.filters); render(); }
    if (open) openJob(open);
    if (save) toggleSaved(save);
    if (tab) { state.trackerTab = tab; render(); }
    if (themeChoice) setTheme(themeChoice);
    if (savedFilter !== undefined) { state.filters = { ...state.savedFilters[savedFilter].filters }; local.set("filters", state.filters); render(); }
    if ("closeDetail" in target.dataset) { state.selectedId = null; render(); }
    if ("closeModal" in target.dataset) $("#modal").close();
    if (prepare) await prepareJobs([prepare]);
    if (queue !== undefined) { $("#modal").close(); await prepareJobs(queue.split(",").filter(Boolean).map(decodeURIComponent)); }
    if (command !== undefined) { $("#palette").results[command].run(); $("#palette").close(); }
    if (action === "refresh") refreshFeed();
    if (action === "more") { state.visible += 60; render(); }
    if (action === "palette") openPalette();
    if (action === "menu") document.body.classList.toggle("nav-open");
    if (action === "bulk") bulkPreview();
    if (action === "hub") await extensionRequest("JOBIFY_WEB_OPEN_HUB");
    if (action === "theme") setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    if (action === "clear-filters") { state.filters = { ...DEFAULT_FILTERS }; local.set("filters", state.filters); render(); }
    if (action === "clear-cache") { await clearCachedFeed(); state.feed = null; toast("Job cache cleared"); refreshFeed(); }
    if (action === "save-filter") {
      const name = state.filters.query || `${state.filters.workMode === "ALL" ? "Any mode" : state.filters.workMode} · ${state.filters.sponsorship === "ALL" ? "Any sponsorship" : state.filters.sponsorship}`;
      state.savedFilters = [...state.savedFilters.filter((item) => item.name !== name), { name, filters: { ...state.filters } }].slice(-6);
      local.set("savedFilters", state.savedFilters);
      render();
    }
  } catch (err) {
    toast(err.message);
  }
});
document.addEventListener("change", (event) => {
  if (event.target.dataset.check) {
    const id = event.target.dataset.check;
    if (event.target.checked) state.checked.add(id); else state.checked.delete(id);
    render();
  }
  if (event.target.closest("[data-filters]") && event.target.name !== "query") updateFilter(event.target);
});
document.addEventListener("input", (event) => {
  if (event.target.id === "job-search") updateFilter(event.target);
});
document.addEventListener("submit", (event) => event.preventDefault());
function updateFilter(input) {
  state.filters[input.name] = input.value;
  state.visible = 60;
  local.set("filters", state.filters);
  render({ preserveFocus: true });
}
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
  if (type === "JOBIFY_EXT_STATE_CHANGED" && state.extension) {
    if (payload.applications) state.extension.applications = payload.applications;
    if (payload.tailoredResumes) state.extension.tailoredResumes = payload.tailoredResumes;
    render({ preserveFocus: true });
  }
});

state.feed = await readCachedFeed();
render();
syncExtension();
setTimeout(syncExtension, 1000);
if (!isFeedFresh(state.feed)) refreshFeed();
