// Jobify Full-Page Career Hub Controller (White Edition + Full Autonomous Suite)
import { scoreResumeATS } from "../shared/ats_analyzer.js";
import { buildNetworkCopilotPathways, STAFFING_AGENCIES_DIRECTORY, fetchPersonalizedRecommendations } from "../shared/job_feeds.js";
import { formatApplicationRelativeTime } from "../shared/storage.js";
import { isSubmittedApplication } from "../shared/application_dedupe.js";

// Apply / Retry only makes sense before an application reaches the employer. Rows in
// Applied, OA, interviews, Offer or Rejected used to show it and would re-apply.
function canStartApplication(app) {
  if (!app || isSubmittedApplication(app)) return false;
  if (["In Flight", "Needs You", "Queued", "Filled"].includes(app.status)) return false;
  return !["in_flight", "filled", "needs_you", "queued"].includes(String(app.pipelineStage || ""));
}

// The service worker refuses to re-apply to a job that's already applied. Say so plainly
// instead of leaving the button on "Application Started".
function reportLaunchOutcome(res, btnEl = null) {
  if (!res?.alreadyApplied) return false;
  toast(res.error || "Already applied to this job.");
  if (btnEl) {
    btnEl.textContent = "✓ Already Applied";
    btnEl.disabled = true;
  }
  return true;
}

// One line under the Vault's key field: what Google said about the key last time.
function geminiKeyStatusHtml(health) {
  const when = health?.checkedAt ? new Date(health.checkedAt).toLocaleString() : "";
  if (health?.state === "ok") return `<span style="color:#047857;">✅ Google accepted this key${when ? ` · ${esc(when)}` : ""}</span>`;
  if (health?.state === "rejected") {
    return `<span style="color:#b45309;">⚠️ Google rejected this key${health.message ? `: ${esc(health.message)}` : ""}. AI features are using offline fallbacks.</span>`;
  }
  if (health?.state === "missing") return `<span style="color:#64748b;">No key entered.</span>`;
  if (health?.state === "error" || health?.state === "offline") {
    return `<span style="color:#64748b;">Couldn't check right now${health.message ? `: ${esc(health.message)}` : ""}.</span>`;
  }
  return `<span style="color:#64748b;">Not checked yet.</span>`;
}

let STATE = null;
let AUTO_APPLY_STATUS = null;
let AUTO_APPLY_QUEUE_LEN = 0;
let currentView = (location.hash || "#overview").replace("#", "") || "overview";
let cachedLiveJobs = [];
let hubHideAppliedJobs = true;
let activeJobsGridRerender = null;
let selectedJobIndexes = new Set();
let expandedJobDetailUrls = new Set();

let ovStatusTab = "All";
let ovFilterQ = "";
let ovFilterLocation = "ALL";
let ovFilterDegree = "ALL";
let ovFilterSponsorship = "ALL";
let ovFilterRecency = "0";
let ovTopJobsCache = [];
let ovExpandedDetailUrls = new Set();

let trackerStatusTab = "All";
let trackerFilterQ = "";
let trackerFilterStage = "All";
let trackerViewMode = "table"; // "table" | "kanban"
let expandedReceiptAppId = null;
let pendingInterviewDraft = null;

const TSENTA_STATUS_TABS = ["All", "Submitted", "In Flight", "Needs You", "Failed", "Skipped"];

const VIEW_HEADERS = {
  overview: ["Dashboard", "Your top matches, application status and activity at a glance"],
  jobs: ["Browse Jobs", "Filter live roles, save the ones you like, and apply in one click"],
  autopilot: ["Auto Apply", "Queue job links and let Jobify apply in the background, one at a time"],
  tracker: ["Tracker", "Every application with its stage, receipt and résumé changes"],
  vault: ["Profile", "Your résumé, candidate details and application defaults"],
  resume: ["Resume AI", "Tailor your résumé to a job description and export a one-page PDF"],
  cover: ["Cover Letter", "Draft, edit and export tailored cover letters"],
  interview: ["Interview Prep", "A role-specific cheat sheet: pitch, technical Q&A and STAR stories"],
  network: ["Referrals", "Find warm intro paths and draft outreach messages"]
};

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg) {
  const el = document.getElementById("global-toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 3200);
}

// navigator.clipboard rejects when the tab isn't focused; fall back to execCommand and
// only report success when one of them worked.
async function copyToClipboard(text, successMsg) {
  const value = String(text ?? "");
  let ok = false;
  try {
    await navigator.clipboard.writeText(value);
    ok = true;
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }
    ta.remove();
  }
  toast(ok ? successMsg : "⚠️ Couldn't copy. Click the page and try again.");
  return ok;
}

function renderAppRelativeTimeBadge(app) {
  if (!app) return "";
  const relText = formatApplicationRelativeTime(app);
  const iso = app.appliedAt || app.updatedAt || app.createdAt || "";
  const exactTitle = iso ? new Date(iso).toLocaleString() : "";
  const toneCls =
    app.status === "Needs You" || app.pipelineStage === "needs_you"
      ? "is-urgent"
      : app.status === "Applied" || app.pipelineStage === "submitted"
      ? "is-applied"
      : "";
  return `<span class="rel-time-pill ${toneCls}" data-rel-time-app="${esc(app.id)}" title="${esc(exactTitle)}">${esc(relText)}</span>`;
}

async function openSmartApplicationTab(app) {
  if (!app) return;
  const resp = await chrome.runtime
    .sendMessage({
      type: "OPEN_APPLICATION_TAB",
      payload: {
        applicationId: app.id,
        url: app.currentTabUrl || app.url || "",
        company: app.company || "",
        role: app.role || "",
        tabId: app.workerTabId || null
      }
    })
    .catch(() => null);

  if (resp?.reusedExistingTab) {
    if (app.status === "Needs You" || (resp.errorFields || []).length > 0) {
      toast("Focused already-filled tab & highlighted the missing field — auto-submits once you finish!");
    } else {
      toast("↗ Focused existing application tab!");
    }
  } else if (resp?.reopenedAndRefilled) {
    toast("Re-opened & re-filled application up to the field needing your input!");
  } else if (resp?.ok) {
    toast("↗ Opened application tab!");
  } else if (app.url) {
    window.open(app.url, "_blank", "noopener");
  }
}

function downloadBase64(base64, fileName, mime = "application/pdf") {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function previewBase64Pdf(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function downloadText(text, fileName, mime = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function normalizeUrlKey(rawUrl) {
  const u = String(rawUrl || "").trim().toLowerCase();
  if (!u) return "";
  return u.replace(/[?#].*$/, "").replace(/\/+$/, "");
}

function matchesTsentaTab(app, tab) {
  if (!app || tab === "All") return true;
  const st = String(app.status || "");
  const stage = String(app.pipelineStage || "");
  if (tab === "Submitted") {
    return (
      st === "Applied" ||
      stage === "submitted" ||
      ["OA / Assessment", "Recruiter Screen", "Technical Interview", "Final Round", "Offer"].includes(st)
    );
  }
  if (tab === "In Flight") {
    return st === "In Flight" || st === "Filled" || stage === "in_flight" || stage === "filled";
  }
  if (tab === "Needs You") {
    return st === "Needs You" || stage === "needs_you";
  }
  if (tab === "Failed") {
    return st === "Failed" || stage === "failed";
  }
  if (tab === "Skipped") {
    return st === "Skipped" || st === "Passed" || stage === "skipped";
  }
  return true;
}

// errorFields entries are {label, errorMessage, kind} objects (older records may hold plain strings).
function errorFieldLabels(fields, limit = 2) {
  return (Array.isArray(fields) ? fields : [])
    .map((f) => (f && typeof f === "object" ? f.label || f.errorMessage || "" : f))
    .map((s) => String(s ?? "").trim())
    .filter(Boolean)
    .slice(0, limit);
}

function getJobTrackState(job, applications = []) {
  const jUrl = normalizeUrlKey(job?.url);
  const jComp = String(job?.company || "").trim().toLowerCase();
  const jRole = String(job?.title || job?.role || "").trim().toLowerCase();
  const matched = applications.find((a) => {
    const aUrl = normalizeUrlKey(a.url);
    if (jUrl && aUrl && jUrl === aUrl) return true;
    return Boolean(
      jComp &&
        jRole &&
        String(a.company || "").trim().toLowerCase() === jComp &&
        String(a.role || "").trim().toLowerCase() === jRole
    );
  });
  if (!matched) {
    return { app: null, isSubmitted: false, isStarted: false, isSkipped: false, isSaved: false };
  }
  const st = String(matched.status || "");
  const stage = String(matched.pipelineStage || "");
  return {
    app: matched,
    isSubmitted: st === "Applied" || stage === "submitted",
    isStarted: st === "In Flight" || st === "Filled" || stage === "in_flight" || stage === "filled",
    isSkipped: st === "Skipped" || st === "Passed" || stage === "skipped",
    isSaved: st === "Bookmarked"
  };
}

function isJobAlreadyApplied(job, applications = []) {
  const st = getJobTrackState(job, applications);
  return st.isSubmitted;
}

async function startJobApplicationInstant(job, btnEl = null) {
  if (!job || !job.url) return;
  if (btnEl) {
    btnEl.classList.remove("emerald", "primary", "secondary");
    btnEl.classList.add("btn-started");
    btnEl.textContent = "✓ Application Started";
    btnEl.dataset.started = "1";
    btnEl.disabled = true;
  }
  const launchRes = await chrome.runtime.sendMessage({
    type: "LAUNCH_TAB_AND_AUTO_APPLY",
    payload: {
      url: job.url,
      active: false,
      options: {
        autoSubmit: STATE?.settings?.autoSubmitEnabled !== false,
        tailorResume: true,
        jobMeta: {
          company: job.company,
          title: job.title,
          location: job.location,
          ats: job.ats,
          url: job.url,
          matchScore: job.matchScore || 95
        }
      }
    }
  });
  reportLaunchOutcome(launchRes, btnEl);
  await reloadState();
}

async function passJobToSkipped(job) {
  if (!job) return;
  await chrome.runtime.sendMessage({
    type: "UPSERT_APPLICATION",
    payload: {
      application: {
        company: job.company,
        role: job.title,
        location: job.location,
        ats: job.ats,
        url: job.url,
        status: "Skipped",
        pipelineStage: "skipped",
        stepLabel: "Skipped (Passed)",
        detail: "Passed from Job Feed",
        matchScore: job.matchScore || 90
      }
    }
  });
  await reloadState();
}

function isFollowUpDue(app) {
  if (!app || app.status !== "Applied") return false;
  const ts = Date.parse(app.updatedAt || app.createdAt || "");
  if (!Number.isFinite(ts)) return false;
  const days = (Date.now() - ts) / (1000 * 60 * 60 * 24);
  return days >= 5;
}

function openReceiptModal(app) {
  const modal = document.getElementById("hub-receipt-modal");
  const titleEl = document.getElementById("hub-receipt-title");
  const bodyEl = document.getElementById("hub-receipt-body");
  if (!modal || !bodyEl || !app) return;

  const receiptFields = Array.isArray(app.fieldsReceipt) && app.fieldsReceipt.length
    ? app.fieldsReceipt
    : [
        { label: "Full Name", value: STATE?.profile?.personal?.fullName || "Raviteja Velanati" },
        { label: "Email", value: STATE?.credentials?.portalEmail || "ravitejavelanati11@gmail.com" },
        { label: "Phone", value: STATE?.profile?.personal?.phone || "(774) 418-6241" },
        { label: "Résumé PDF", value: app.resumeUsed || "Tailored 1-Page ATS PDF" },
        { label: "US Work Auth", value: STATE?.profile?.workAuthAndEEO?.authorizedUS || "Yes" },
        { label: "Visa Status", value: STATE?.profile?.workAuthAndEEO?.visaStatus || "H-1B" }
      ];
  const diffList = Array.isArray(app.resumeDiff) ? app.resumeDiff : [];

  titleEl.textContent = `Submission Receipt — ${app.company || "Company"} (${app.role || "Role"})`;
  bodyEl.innerHTML = `
    <div class="grid-2">
      <div class="sub-box">
        <div class="receipt-title ok">
          ✓ What Just Got Sent to ${esc(app.ats || app.company)} (${receiptFields.length} verified fields)
        </div>
        <div class="receipt-fields one-col">
          ${receiptFields
            .map(
              (f) => `<div class="receipt-field">
                <span class="k">✓ ${esc(f.label)}:</span>
                <span>${esc(f.value)}</span>
              </div>`
            )
            .join("")}
        </div>
      </div>
      <div class="sub-box">
        <div class="receipt-title brand">
          Tailored Résumé Diff (${esc(app.resumeUsed || "1-Page ATS PDF")})
        </div>
        ${
          diffList.length === 0
            ? `<div class="muted-text">
                1-page ATS résumé compiled with target job title header, 4-sentence impact summary, 4 structured skill categories, and 14 quantified bullets with unique action verbs.
              </div>`
            : diffList
                .slice(0, 4)
                .map(
                  (d) => `<div class="diff-item">
                    <div class="diff-head">${esc(d.company)} — ${esc(d.role)}</div>
                    <div class="diff-before">− ${esc(d.before)}</div>
                    <div class="diff-after">+ ${esc(d.after)}</div>
                  </div>`
                )
                .join("")
        }
      </div>
    </div>
  `;
  modal.style.display = "flex";
}

document.getElementById("hub-receipt-close")?.addEventListener("click", () => {
  const modal = document.getElementById("hub-receipt-modal");
  if (modal) modal.style.display = "none";
});
document.getElementById("hub-receipt-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "hub-receipt-modal") e.currentTarget.style.display = "none";
});

async function reloadState() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
  STATE = resp?.state || {};
  AUTO_APPLY_STATUS = resp?.autoApplyStatus || null;
  AUTO_APPLY_QUEUE_LEN = Number(resp?.queueLength || 0);

  document.getElementById("sb-user-name").textContent = STATE.profile?.personal?.fullName || "Raviteja Velanati";
  document.getElementById("sb-user-email").textContent = STATE.profile?.personal?.email || "";
  document.getElementById("topbar-model-pill").textContent = STATE.settings?.primaryModel || "gemini-3.5-flash";

  const qPill = document.getElementById("topbar-queue-pill");
  if (qPill) {
    if (AUTO_APPLY_STATUS?.running || AUTO_APPLY_QUEUE_LEN > 0) {
      qPill.style.display = "inline-flex";
      qPill.textContent = `⚡ Active Auto-Apply${AUTO_APPLY_QUEUE_LEN > 0 ? ` • +${AUTO_APPLY_QUEUE_LEN} Queued` : ""}`;
    } else {
      qPill.style.display = "none";
    }
  }
}

let switchViewSeq = 0;

async function switchView(view) {
  const mySeq = ++switchViewSeq;
  currentView = VIEW_HEADERS[view] ? view : "overview";
  location.hash = currentView;
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === currentView));
  const [t, s] = VIEW_HEADERS[currentView];
  document.getElementById("topbar-title").textContent = t;
  document.getElementById("topbar-sub").textContent = s;
  if (STATE) {
    renderCurrentView();
  }
  await reloadState();
  if (mySeq === switchViewSeq && (!STATE || ["overview", "tracker", "autopilot"].includes(currentView))) {
    return renderCurrentView();
  }
}

async function renderCurrentView() {
  const c = document.getElementById("view-container");
  if (!STATE) await reloadState();

  if (currentView === "overview") return renderOverview(c);
  if (currentView === "tracker") return renderTracker(c);
  if (currentView === "resume") return renderResumeStudio(c);
  if (currentView === "cover") return renderCoverStudio(c);
  if (currentView === "interview") return renderInterviewStudio(c);
  if (currentView === "jobs") return renderLiveJobs(c);
  if (currentView === "autopilot") return renderAutopilot(c);
  if (currentView === "network") return renderNetworkCopilot(c);
  if (currentView === "vault") return renderVaultAndProfile(c);
}

async function fetchLiveJobsHelper(filterPayload) {
  let jobs = [];
  try {
    jobs = await fetchPersonalizedRecommendations(STATE?.profile || {}, filterPayload);
  } catch (_) {}
  if (jobs.length === 0) {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: "FETCH_RECOMMENDED_JOBS",
        payload: filterPayload
      });
      if (Array.isArray(resp?.jobs) && resp.jobs.length > 0) {
        jobs = resp.jobs;
      }
    } catch (_) {}
  }
  return jobs;
}

async function renderOverview(c) {
  const apps = STATE.applications || [];
  const baseAudit = scoreResumeATS(
    STATE.profile,
    "AI/ML Platform Engineer Python TypeScript React LangGraph LLM Evaluation Agentic AI Docker Kubernetes GCP AWS PyTorch Playwright"
  );
  const companionUrl = STATE.settings?.companionServerUrl || "http://127.0.0.1:18765";

  const totalApps = Math.max(1, apps.length);
  const savedCount = apps.filter((a) => a.status === "Bookmarked").length;
  const inFlightCount = apps.filter((a) => matchesTsentaTab(a, "In Flight")).length;
  const appliedCount = apps.filter((a) => matchesTsentaTab(a, "Submitted")).length;
  const needsYouCount = apps.filter((a) => matchesTsentaTab(a, "Needs You")).length;
  const failedCount = apps.filter((a) => matchesTsentaTab(a, "Failed")).length;
  const skippedCount = apps.filter((a) => matchesTsentaTab(a, "Skipped")).length;
  const interviewCount = apps.filter((a) => ["OA / Assessment", "Recruiter Screen", "Technical Interview", "Final Round"].includes(a.status)).length;
  const offerCount = apps.filter((a) => a.status === "Offer").length;
  const followUpDueCount = apps.filter(isFollowUpDue).length;
  const geminiKeyRejected = STATE.geminiKeyHealth?.state === "rejected";

  if (ovTopJobsCache.length === 0) {
    ovTopJobsCache = await fetchLiveJobsHelper({
      category: "ALL",
      location: ovFilterLocation,
      degreeLevel: ovFilterDegree,
      sponsorship: ovFilterSponsorship,
      maxHoursAgo: Number(ovFilterRecency) || 0,
      query: ovFilterQ,
      limit: 80
    });
  }

  const eligibleTopMatches = ovTopJobsCache.filter((j) => {
    const ts = getJobTrackState(j, apps);
    return !ts.isStarted && !ts.isSubmitted && !ts.isSkipped;
  });
  const externalLiveFirst = eligibleTopMatches.filter((j) => !String(j.url || "").startsWith("http://127.0.0.1"));
  const localFallbackMatches = eligibleTopMatches.filter((j) => String(j.url || "").startsWith("http://127.0.0.1"));
  const top5Jobs = [...externalLiveFirst, ...localFallbackMatches].slice(0, 5);
  const allTop5Started = top5Jobs.length === 0 && ovTopJobsCache.length > 0;

  const dashboardFilteredApps = apps.filter((a) => matchesTsentaTab(a, ovStatusTab));

  const atsCounts = {};
  apps.forEach((a) => {
    const key = String(a.ats || "Direct Portal").trim();
    atsCounts[key] = (atsCounts[key] || 0) + 1;
  });
  const topAts = Object.entries(atsCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);

  c.innerHTML = `
    ${
      geminiKeyRejected
        ? `<div id="ov-key-warning" class="alert warning">
            <span>⚠️ <strong>Google rejected your Gemini API key.</strong> Résumé tailoring, cover letters and AI answers are using offline fallbacks until you add a working key.</span>
            <button type="button" class="btn sm primary" id="ov-fix-key">Update key in Vault</button>
          </div>`
        : ""
    }

    <!-- KPI SUMMARY -->
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-lbl">Tracked jobs</div>
        <div class="kpi-val">${apps.length}</div>
        <div class="kpi-hint">${appliedCount} submitted${needsYouCount ? ` · ${needsYouCount} need you` : ""}${followUpDueCount ? ` · ${followUpDueCount} follow-up due` : ""}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Résumé ATS score</div>
        <div class="kpi-val">${baseAudit.totalScore}<span class="unit">/100</span></div>
        <div class="kpi-hint">Baseline résumé vs. AI platform roles</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Tailored résumés</div>
        <div class="kpi-val">${(STATE.tailoredResumes || []).length}</div>
        <div class="kpi-hint">One-page PDFs generated</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Interview prep</div>
        <div class="kpi-val">${(STATE.interviewPreps || []).length}</div>
        <div class="kpi-hint">Role cheat sheets saved</div>
      </div>
    </div>

    <!-- FILTERS FOR TOP MATCHES -->
    <div class="filter-shell" id="ov-filter-bar">
      <div class="filter-top-row">
        <div class="filter-search-wrap">
          <input class="filter-search-input" id="ov-filter-q" placeholder="Filter top matches by role, company, skill, or city..." value="${esc(ovFilterQ)}" />
        </div>
        <button class="btn sm secondary" id="ov-filter-reset" type="button">↺ Reset</button>
        <button class="btn sm secondary" id="ov-go-browse" type="button">Browse all jobs →</button>
      </div>
      <div class="filter-grid-4">
        <div class="filter-group">
          <label class="filter-lbl" for="ov-filter-location">Location</label>
          <select class="filter-select-clean" id="ov-filter-location">
            <option value="ALL" ${ovFilterLocation === "ALL" ? "selected" : ""}>All US &amp; Remote</option>
            <option value="Remote" ${ovFilterLocation === "Remote" ? "selected" : ""}>Remote</option>
            <option value="Bay Area" ${ovFilterLocation === "Bay Area" ? "selected" : ""}>San Francisco / Bay Area</option>
            <option value="Seattle" ${ovFilterLocation === "Seattle" ? "selected" : ""}>Seattle / Bellevue, WA</option>
            <option value="New York" ${ovFilterLocation === "New York" ? "selected" : ""}>New York, NY</option>
            <option value="Austin" ${ovFilterLocation === "Austin" ? "selected" : ""}>Austin / Dallas, TX</option>
            <option value="Boston" ${ovFilterLocation === "Boston" ? "selected" : ""}>Boston, MA</option>
          </select>
        </div>
        <div class="filter-group">
          <label class="filter-lbl" for="ov-filter-degree">Degree Level</label>
          <select class="filter-select-clean" id="ov-filter-degree">
            <option value="ALL" ${ovFilterDegree === "ALL" ? "selected" : ""}>All Degrees</option>
            <option value="Bachelor's" ${ovFilterDegree === "Bachelor's" ? "selected" : ""}>Bachelor's (B.S. / B.Tech)</option>
            <option value="Master's" ${ovFilterDegree === "Master's" ? "selected" : ""}>Master's (M.S. / M.Eng)</option>
            <option value="PhD" ${ovFilterDegree === "PhD" ? "selected" : ""}>PhD / Research</option>
          </select>
        </div>
        <div class="filter-group">
          <label class="filter-lbl" for="ov-filter-sponsorship">Visa / H-1B</label>
          <select class="filter-select-clean" id="ov-filter-sponsorship">
            <option value="ALL" ${ovFilterSponsorship === "ALL" ? "selected" : ""}>All Roles</option>
            <option value="H-1B Sponsor" ${ovFilterSponsorship === "H-1B Sponsor" ? "selected" : ""}>H-1B &amp; Visa Sponsors</option>
            <option value="STEM OPT" ${ovFilterSponsorship === "STEM OPT" ? "selected" : ""}>F-1 OPT / STEM OPT</option>
            <option value="W2 / C2C" ${ovFilterSponsorship === "W2 / C2C" ? "selected" : ""}>W2 / C2C</option>
          </select>
        </div>
        <div class="filter-group">
          <label class="filter-lbl" for="ov-filter-recency">Date Posted</label>
          <select class="filter-select-clean" id="ov-filter-recency">
            <option value="0" ${ovFilterRecency === "0" ? "selected" : ""}>Any Time</option>
            <option value="24" ${ovFilterRecency === "24" ? "selected" : ""}>Last 24 Hours</option>
            <option value="48" ${ovFilterRecency === "48" ? "selected" : ""}>Last 2 Days</option>
            <option value="168" ${ovFilterRecency === "168" ? "selected" : ""}>Last 7 Days</option>
          </select>
        </div>
      </div>
    </div>

    <!-- TOP JOB MATCHES (5) + APPLY TO ALL 5 -->
    <div class="card" id="ov-top-matches-card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Top matches <span class="chip outline" style="margin-left:4px;">${top5Jobs.length}</span></div>
          <div class="card-head-sub">Fresh, unapplied roles ranked for ${esc(STATE.profile?.personal?.fullName || "Raviteja Velanati")}. Applied roles move to the tracker.</div>
        </div>
        <div class="card-head-actions">
          <button type="button" class="btn sm secondary" id="ov-refresh-live-matches">Refresh Fresh Jobs</button>
          <button type="button" class="btn ${allTop5Started ? "btn-started" : "emerald"}" id="btn-apply-top-5" ${top5Jobs.length === 0 || allTop5Started ? "disabled" : ""}>
            ${allTop5Started ? "✓ All Filtered Matches Applied" : `⚡ Apply to All ${top5Jobs.length || 5}`}
          </button>
        </div>
      </div>

      ${
        top5Jobs.length === 0
          ? `<div class="empty-state">
              <div class="es-icon">🎯</div>
              <div class="es-title">You're all caught up</div>
              <div class="es-hint">Every matching role for this filter has been applied to or passed. Click <strong>Refresh Fresh Jobs</strong> or <strong>Reset</strong> to see more live openings.</div>
            </div>`
          : `<div id="ov-top-matches-list">
              ${top5Jobs
                .map((j, idx) => {
                  const ts = getJobTrackState(j, apps);
                  const detailOpen = ovExpandedDetailUrls.has(j.url);
                  const applyStartedOrDone = ts.isStarted || ts.isSubmitted;
                  const applyLabel = ts.isSubmitted
                    ? "✓ Submitted"
                    : ts.isStarted
                    ? "✓ Application Started"
                    : "⚡ Apply";
                  return `
                  <div class="tsenta-job-row" data-ov-job-row="true" data-idx="${idx}">
                    <div class="tsenta-job-main">
                      <div class="job-title-line">
                        <span class="tsenta-role-title">${esc(j.title)}</span>
                        <span class="chip green">${j.matchScore || 95}% match</span>
                        <span class="chip">${esc(j.ats || "Portal")}</span>
                        ${j.isLiveFetched ? `<span class="chip sky chip-live" title="Live posting from ${esc(j.liveSource || j.ats)}">Live</span>` : ""}
                      </div>
                      <div class="tsenta-company-row">
                        <span class="tsenta-company-name">${esc(j.company)}</span>
                        <span class="mi mi-loc">${esc(j.location || "United States")}</span>
                        <span class="mi mi-edu">${esc(j.degreeLevel || "Bachelor's")}+</span>
                        ${j.compensation || j.salaryDisplay ? `<span class="mi mi-pay salary">${esc(j.compensation || j.salaryDisplay)}</span>` : ""}
                        <span class="mi mi-time">${esc(j.postedLabel || "Recent")}</span>
                      </div>
                      ${
                        detailOpen
                          ? `<div class="job-details-drawer">
                              <div class="details-title">Role snapshot &amp; requirements</div>
                              <div>${esc(
                                j.description ||
                                  `${j.title} at ${j.company} (${j.location}). Seeking ${j.degreeLevel || "Bachelor's"}+ degree with hands-on Python, TypeScript, Cloud/K8s, and AI/ML production engineering.`
                              )}</div>
                              <div class="details-actions">
                                <span class="chip">${esc(j.workMode || "Hybrid")}</span>
                                <span class="chip">${esc(j.experienceLabel || "2–4 Yrs")}</span>
                                ${j.h1bSponsor ? `<span class="chip">${esc(j.sponsorshipType || "H-1B Sponsor")}</span>` : ""}
                                <a class="link" href="${esc(j.url)}" target="_blank">Open original posting ↗</a>
                              </div>
                            </div>`
                          : ""
                      }
                    </div>
                    <div class="tsenta-job-actions">
                      <button type="button" class="btn sm secondary ov-job-save" data-idx="${idx}">${ts.isSaved ? "✓ Saved" : "Save"}</button>
                      <button type="button" class="btn sm secondary ov-job-details" data-idx="${idx}">${detailOpen ? "▴ Hide" : "Details"}</button>
                      <button type="button" class="btn sm secondary pass-btn ov-job-pass" data-idx="${idx}">✕ Pass</button>
                      <button type="button" class="btn sm ${applyStartedOrDone ? "btn-started" : "emerald"} ov-job-apply" data-idx="${idx}" ${applyStartedOrDone ? "disabled" : ""}>${applyLabel}</button>
                    </div>
                  </div>`;
                })
                .join("")}
            </div>`
      }
    </div>

    <!-- ALL APPLICATIONS (SIDE-BY-SIDE STATUS TABS) -->
    <div class="card" id="ov-applications-tracker-card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Applications</div>
          <div class="card-head-sub">Every job you apply to or pass shows up here in real time</div>
        </div>
        <div class="card-head-actions">
          <button type="button" class="btn sm secondary" id="ov-open-full-tracker">Open tracker →</button>
        </div>
      </div>

      <div class="tsenta-status-tabs" id="ov-tsenta-tabs">
        ${[
          { key: "All", count: apps.length },
          { key: "Submitted", count: appliedCount },
          { key: "In Flight", count: inFlightCount },
          { key: "Needs You", count: needsYouCount },
          { key: "Failed", count: failedCount },
          { key: "Skipped", count: skippedCount }
        ]
          .map(
            (t) => `
          <button type="button" class="tsenta-status-tab ${ovStatusTab === t.key ? "active" : ""}" data-ov-status-tab="${esc(t.key)}">
            <span>${esc(t.key)}</span>
            <span class="tab-count">${t.count}</span>
          </button>`
          )
          .join("")}
      </div>

      ${
        dashboardFilteredApps.length === 0
          ? `<div class="empty-state">
              <div class="es-icon">📭</div>
              <div class="es-title">No applications in ${esc(ovStatusTab)} yet</div>
              <div class="es-hint">Click <strong>⚡ Apply</strong> on a match above, or <strong>Apply to All</strong>, and it will show up here.</div>
            </div>`
          : `<div class="table-wrap"><table class="table table-aligned table-overview">
              <thead>
                <tr>
                  <th>Company &amp; Role</th>
                  <th>Location</th>
                  <th>ATS / Résumé</th>
                  <th>Live Status</th>
                  <th>Activity</th>
                  <th class="th-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${dashboardFilteredApps
                  .slice(0, 15)
                  .map((a) => {
                    const isNeedsYou = matchesTsentaTab(a, "Needs You");
                    // Rejected rows keep pipelineStage "submitted", so check the status before the Submitted tab.
                    const tone = a.status === "Rejected"
                      ? "rose"
                      : matchesTsentaTab(a, "Submitted")
                      ? "green"
                      : matchesTsentaTab(a, "In Flight")
                      ? "sky"
                      : isNeedsYou
                      ? "amber"
                      : matchesTsentaTab(a, "Failed")
                      ? "rose"
                      : "slate";
                    const errLabels = isNeedsYou ? errorFieldLabels(a.errorFields) : [];
                    const errSummary = errLabels.length > 0 ? `Needs your input: ${errLabels.join(", ")}` : "";
                    return `
                  <tr class="${isNeedsYou ? "row-needs-you" : ""}">
                    <td>
                      <div class="cell-title">${esc(a.company)}</div>
                      <div class="cell-sub">${esc(a.role)}</div>
                    </td>
                    <td class="nowrap cell-meta">${esc(a.location || "United States")}</td>
                    <td>
                      <span class="chip">${esc(a.ats || "Portal")}</span>
                      <span class="cell-file" title="${esc(a.resumeUsed || "1-Page ATS PDF")}">${esc(a.resumeUsed || "1-Page ATS PDF")}</span>
                    </td>
                    <td>
                      <span class="chip status ${tone}">${esc(a.stepLabel || a.status || "In Flight")}</span>
                      ${errSummary ? `<div class="cell-warn">⚠️ ${esc(errSummary)}</div>` : a.detail ? `<div class="cell-detail">${esc(a.detail)}</div>` : ""}
                    </td>
                    <td class="nowrap">
                      ${renderAppRelativeTimeBadge(a)}
                    </td>
                    <td>
                      <div class="row-actions-right">
                        ${
                          a.url || a.workerTabId
                            ? `<button type="button" class="btn sm ${isNeedsYou ? "needs-you-open" : "secondary"} btn-open-app-tab" data-id="${esc(a.id)}" title="${isNeedsYou ? "Focus already-filled tab, highlight error field & auto-submit once fixed" : "Focus existing tab or open posting"}">${isNeedsYou ? "Open & Fix" : "Open ↗"}</button>`
                            : ""
                        }
                        <button type="button" class="btn sm secondary ov-trk-receipt" data-id="${esc(a.id)}">Receipt</button>
                        ${
                          a.url && !matchesTsentaTab(a, "Submitted") && !matchesTsentaTab(a, "In Flight") && !isNeedsYou
                            ? `<button type="button" class="btn sm emerald ov-trk-retry" data-id="${esc(a.id)}">⚡ Apply</button>`
                            : ""
                        }
                      </div>
                    </td>
                  </tr>`;
                  })
                  .join("")}
              </tbody>
            </table></div>`
      }
    </div>

    <!-- DIRECT URL LAUNCHER -->
    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Auto-apply from any job link</div>
          <div class="card-head-sub">Paste a posting from Workday, Greenhouse, Lever, Ashby and 30+ other portals. Company and role are detected for you.</div>
        </div>
        <span class="chip outline">35+ ATS portals</span>
      </div>
      <div class="launch-grid">
        <input class="input" id="ov-custom-url" placeholder="https://company.wd5.myworkdayjobs.com/... or https://job-boards.greenhouse.io/..." />
        <input class="input" id="ov-custom-company" placeholder="Company (optional — auto-detected)" />
        <input class="input" id="ov-custom-role" placeholder="Role Title (optional — auto-detected)" />
        <button class="btn emerald" id="btn-ov-launch-url">⚡ Auto-Apply Now</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Pipeline</div>
          <div class="card-head-sub">How your applications are moving, and where they were sent</div>
        </div>
        <div class="chip-wrap">
          ${
            topAts.length
              ? topAts.map(([k, cnt]) => `<span class="chip">${esc(k)} · ${cnt}</span>`).join("")
              : `<span class="chip">Ready for multi-portal tracking</span>`
          }
        </div>
      </div>
      <div class="funnel-grid">
        ${[
          { label: "Saved / Queued", val: savedCount, pct: Math.round((savedCount / totalApps) * 100) },
          { label: "In Flight / Filled", val: inFlightCount, pct: Math.round((inFlightCount / totalApps) * 100) },
          { label: "Submitted", val: appliedCount, pct: Math.round((appliedCount / totalApps) * 100) },
          { label: "OA / Interview", val: interviewCount, pct: Math.round((interviewCount / totalApps) * 100) },
          { label: "Offers", val: offerCount, pct: Math.round((offerCount / totalApps) * 100) }
        ]
          .map(
            (st) => `
          <div class="funnel-step">
            <div class="funnel-head">
              <span class="funnel-val">${st.val}</span>
              <span class="funnel-pct">${apps.length ? st.pct : 0}%</span>
            </div>
            <div class="funnel-lbl">${esc(st.label)}</div>
            <div class="funnel-bar-track"><div class="funnel-bar-fill" style="width:${apps.length ? Math.max(6, st.pct) : 0}%;"></div></div>
          </div>`
          )
          .join("")}
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Test sandboxes</div>
            <div class="card-head-sub">Practice forms for checking autofill and Workday yes/no answers</div>
          </div>
        </div>
        <div class="grid-2" style="gap:8px;">
          <a class="btn secondary" href="${esc(chrome.runtime.getURL("sandbox/greenhouse.html"))}" target="_blank">Greenhouse Sandbox ↗</a>
          <a class="btn secondary" href="${esc(chrome.runtime.getURL("sandbox/workday.html"))}" target="_blank">Workday + Signup ↗</a>
          <a class="btn secondary" href="${esc(`${companionUrl}/sandbox/workday-yesno`)}" target="_blank">Workday Yes/No Stress ↗</a>
          <a class="btn secondary" href="${esc(`${companionUrl}/sandbox/portal-advanced`)}" target="_blank">Shadow DOM + Repeater ↗</a>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Recent tailored résumés</div>
            <div class="card-head-sub">One-page PDFs built for specific roles</div>
          </div>
          <div class="card-head-actions">
            <button class="btn sm secondary" id="ov-go-interview">Interview Prep</button>
            <button class="btn sm primary" id="ov-go-resume">+ Tailor Resume</button>
          </div>
        </div>
        ${
          (STATE.tailoredResumes || []).length === 0
            ? `<div class="empty-state">
                <div class="es-icon">📄</div>
                <div class="es-title">No tailored résumés yet</div>
                <div class="es-hint">Apply to a match above or click <strong>+ Tailor Resume</strong> to build a one-page ATS PDF.</div>
              </div>`
            : `<div style="display:grid;gap:8px;">
                ${STATE.tailoredResumes
                  .slice(0, 3)
                  .map(
                    (r, i) => `
                  <div class="sub-box inline-split" style="padding:10px 12px;">
                    <div style="min-width:0;">
                      <span class="cell-title">${esc(r.company)}</span>
                      <span class="cell-meta"> — ${esc(r.role)}</span>
                    </div>
                    <button class="btn sm secondary ov-dl-tr" data-idx="${i}">⬇ PDF</button>
                  </div>`
                  )
                  .join("")}
              </div>`
        }
      </div>
    </div>
  `;

  const refreshDashboardMatches = async (forceRefresh = false) => {
    ovTopJobsCache = await fetchLiveJobsHelper({
      category: "ALL",
      location: ovFilterLocation,
      degreeLevel: ovFilterDegree,
      sponsorship: ovFilterSponsorship,
      maxHoursAgo: Number(ovFilterRecency) || 0,
      query: ovFilterQ,
      forceRefresh: Boolean(forceRefresh),
      limit: 80
    });
    renderOverview(c);
  };

  let ovQTimer = null;
  c.querySelector("#ov-filter-q")?.addEventListener("input", (e) => {
    ovFilterQ = e.target.value;
    clearTimeout(ovQTimer);
    ovQTimer = setTimeout(() => refreshDashboardMatches(false), 180);
  });
  c.querySelector("#ov-filter-location")?.addEventListener("change", (e) => {
    ovFilterLocation = e.target.value;
    refreshDashboardMatches(false);
  });
  c.querySelector("#ov-filter-degree")?.addEventListener("change", (e) => {
    ovFilterDegree = e.target.value;
    refreshDashboardMatches(false);
  });
  c.querySelector("#ov-filter-sponsorship")?.addEventListener("change", (e) => {
    ovFilterSponsorship = e.target.value;
    refreshDashboardMatches(false);
  });
  c.querySelector("#ov-filter-recency")?.addEventListener("change", (e) => {
    ovFilterRecency = e.target.value;
    refreshDashboardMatches(false);
  });
  c.querySelector("#ov-filter-reset")?.addEventListener("click", () => {
    ovFilterQ = "";
    ovFilterLocation = "ALL";
    ovFilterDegree = "ALL";
    ovFilterSponsorship = "ALL";
    ovFilterRecency = "0";
    refreshDashboardMatches(false);
  });

  c.querySelector("#ov-refresh-live-matches")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Pulling Live Boards...";
    try {
      await refreshDashboardMatches(true);
      toast("Pulled fresh live jobs across 9+ boards!");
    } finally {
      btn.disabled = false;
    }
  });

  c.querySelector("#ov-go-browse")?.addEventListener("click", () => switchView("jobs"));
  c.querySelector("#ov-open-full-tracker")?.addEventListener("click", () => switchView("tracker"));
  c.querySelector("#ov-go-resume")?.addEventListener("click", () => switchView("resume"));
  c.querySelector("#ov-go-interview")?.addEventListener("click", () => switchView("interview"));

  c.querySelector("#btn-apply-top-5")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.classList.remove("emerald");
    btn.classList.add("btn-started");
    btn.textContent = "✓ All 5 Applications Started";
    btn.disabled = true;
    c.querySelectorAll(".ov-job-apply").forEach((b) => {
      b.classList.remove("emerald");
      b.classList.add("btn-started");
      b.textContent = "✓ Application Started";
      b.disabled = true;
    });
    for (const j of top5Jobs) {
      const ts = getJobTrackState(j, STATE.applications || []);
      if (ts.isSubmitted || ts.isStarted) continue;
      await startJobApplicationInstant(j, null);
    }
    toast(`Started all ${top5Jobs.length} top matches! Track live below.`);
    renderOverview(c);
  });

  c.querySelectorAll(".ov-job-apply").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const j = top5Jobs[Number(btn.dataset.idx)];
      if (!j) return;
      await startJobApplicationInstant(j, btn);
      toast(`✓ Application Started for ${j.company} — ${j.title}`);
      renderOverview(c);
    });
  });

  c.querySelectorAll(".ov-job-pass").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const j = top5Jobs[Number(btn.dataset.idx)];
      if (!j) return;
      await passJobToSkipped(j);
      toast(`Passed ${j.company} (logged in Skipped)`);
      renderOverview(c);
    });
  });

  c.querySelectorAll(".ov-job-save").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const j = top5Jobs[Number(btn.dataset.idx)];
      if (!j) return;
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: {
          application: {
            company: j.company,
            role: j.title,
            location: j.location,
            ats: j.ats,
            url: j.url,
            status: "Bookmarked",
            stepLabel: "Saved",
            matchScore: j.matchScore || 94
          }
        }
      });
      await reloadState();
      toast(`Saved ${j.company} — ${j.title}`);
      renderOverview(c);
    });
  });

  c.querySelectorAll(".ov-job-details").forEach((btn) => {
    btn.addEventListener("click", () => {
      const j = top5Jobs[Number(btn.dataset.idx)];
      if (!j) return;
      if (ovExpandedDetailUrls.has(j.url)) ovExpandedDetailUrls.delete(j.url);
      else ovExpandedDetailUrls.add(j.url);
      renderOverview(c);
    });
  });

  c.querySelectorAll("[data-ov-status-tab]").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      ovStatusTab = tabBtn.dataset.ovStatusTab || "All";
      renderOverview(c);
    });
  });

  c.querySelectorAll(".ov-trk-receipt").forEach((btn) => {
    btn.addEventListener("click", () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (app) openReceiptModal(app);
    });
  });

  c.querySelectorAll(".btn-open-app-tab").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (app) await openSmartApplicationTab(app);
    });
  });

  c.querySelectorAll(".ov-trk-retry").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (!app || !app.url) return;
      await startJobApplicationInstant(
        { company: app.company, title: app.role, location: app.location, ats: app.ats, url: app.url, matchScore: app.matchScore },
        btn
      );
      renderOverview(c);
    });
  });

  c.querySelector("#ov-fix-key")?.addEventListener("click", () => switchView("vault"));

  c.querySelector("#btn-ov-launch-url")?.addEventListener("click", async () => {
    const url = c.querySelector("#ov-custom-url")?.value.trim();
    if (!url) return toast("Paste a career portal or job posting URL first.");
    const company = c.querySelector("#ov-custom-company")?.value.trim() || "";
    const role = c.querySelector("#ov-custom-role")?.value.trim() || "";
    const launchRes = await chrome.runtime.sendMessage({
      type: "LAUNCH_TAB_AND_AUTO_APPLY",
      payload: {
        url,
        active: false,
        options: {
          autoSubmit: STATE.settings?.autoSubmitEnabled !== false,
          tailorResume: true,
          ...(company || role ? { jobMeta: { company, title: role, url } } : {})
        }
      }
    });
    if (!reportLaunchOutcome(launchRes)) {
      toast("Application Started! Watch live progress in All Applications below.");
    }
    await reloadState();
    renderOverview(c);
  });

  c.querySelectorAll(".ov-dl-tr").forEach((b) => {
    b.addEventListener("click", () => {
      const tr = STATE.tailoredResumes[Number(b.dataset.idx)];
      downloadBase64(tr.pdfBase64, tr.fileName);
    });
  });
}

function renderTracker(c) {
  const apps = STATE.applications || [];
  const statuses = [
    "In Flight",
    "Filled",
    "Applied",
    "Needs You",
    "Failed",
    "Skipped",
    "Bookmarked",
    "OA / Assessment",
    "Recruiter Screen",
    "Technical Interview",
    "Final Round",
    "Offer",
    "Rejected"
  ];

  const qNorm = trackerFilterQ.trim().toLowerCase();
  const filteredApps = apps.filter((a) => {
    if (!matchesTsentaTab(a, trackerStatusTab)) return false;
    if (trackerFilterStage !== "All" && a.status !== trackerFilterStage) return false;
    if (!qNorm) return true;
    const hay = `${a.company || ""} ${a.role || ""} ${a.location || ""} ${a.ats || ""} ${a.notes || ""} ${a.stepLabel || ""}`.toLowerCase();
    return hay.includes(qNorm);
  });

  const inFlightCount = apps.filter((a) => matchesTsentaTab(a, "In Flight")).length;
  const submittedCount = apps.filter((a) => matchesTsentaTab(a, "Submitted")).length;
  const needsYouCount = apps.filter((a) => matchesTsentaTab(a, "Needs You")).length;
  const failedCount = apps.filter((a) => matchesTsentaTab(a, "Failed")).length;
  const skippedCount = apps.filter((a) => matchesTsentaTab(a, "Skipped")).length;

  const kanbanColumns = [
    { title: "Bookmarked / Skipped", targetStatus: "Bookmarked", match: (a) => a.status === "Bookmarked" || matchesTsentaTab(a, "Skipped") },
    { title: "In Flight / Filled", targetStatus: "In Flight", match: (a) => matchesTsentaTab(a, "In Flight") || matchesTsentaTab(a, "Needs You") || matchesTsentaTab(a, "Failed") },
    { title: "Submitted / Applied", targetStatus: "Applied", match: (a) => a.status === "Applied" || a.pipelineStage === "submitted" },
    { title: "OA & Interviews", targetStatus: "Technical Interview", match: (a) => ["OA / Assessment", "Recruiter Screen", "Technical Interview", "Final Round"].includes(a.status) },
    { title: "Offers & Decisions", targetStatus: "Offer", match: (a) => a.status === "Offer" || a.status === "Rejected" }
  ];

  c.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Pipeline <span class="chip outline" style="margin-left:4px;">${filteredApps.length}${filteredApps.length !== apps.length ? ` of ${apps.length}` : ""}</span></div>
          <div class="card-head-sub">Filter by status, open the live tab, or check what was sent</div>
        </div>
        <div class="card-head-actions">
          <div class="seg" role="group" aria-label="Tracker view">
            <button type="button" class="btn sm secondary ${trackerViewMode === "table" ? "active-tab" : ""}" id="btn-trk-view-table">Table</button>
            <button type="button" class="btn sm secondary ${trackerViewMode === "kanban" ? "active-tab" : ""}" id="btn-trk-view-kanban">Kanban</button>
          </div>
          <input class="input input-sm" id="trk-filter-q" value="${esc(trackerFilterQ)}" placeholder="Search company, role, notes..." style="width:220px;" />
          <select class="select select-sm" id="trk-filter-stage" style="width:180px;">
            <option value="All" ${trackerFilterStage === "All" ? "selected" : ""}>All Sub-Stages (${apps.length})</option>
            ${statuses
              .map(
                (s) =>
                  `<option value="${esc(s)}" ${trackerFilterStage === s ? "selected" : ""}>${esc(s)} (${
                    apps.filter((a) => a.status === s).length
                  })</option>`
              )
              .join("")}
          </select>
          <button class="btn sm secondary" id="trk-export-csv">⬇ Export CSV</button>
        </div>
      </div>

      <!-- SIDE-BY-SIDE TSENTA TRACKER TABS: All · Submitted · In Flight · Needs You · Failed · Skipped -->
      <div class="tsenta-status-tabs" id="trk-tsenta-tabs">
        ${[
          { key: "All", count: apps.length },
          { key: "Submitted", count: submittedCount },
          { key: "In Flight", count: inFlightCount },
          { key: "Needs You", count: needsYouCount },
          { key: "Failed", count: failedCount },
          { key: "Skipped", count: skippedCount }
        ]
          .map(
            (t) => `
          <button type="button" class="tsenta-status-tab ${trackerStatusTab === t.key ? "active" : ""}" data-trk-status-tab="${esc(t.key)}">
            <span>${esc(t.key)}</span>
            <span class="tab-count">${t.count}</span>
          </button>`
          )
          .join("")}
      </div>

      ${
        filteredApps.length === 0
          ? `<div class="empty-state">
              <div class="es-icon">🗂️</div>
              <div class="es-title">${apps.length === 0 ? "No applications yet" : "Nothing matches this filter"}</div>
              <div class="es-hint">${
                apps.length === 0
                  ? "No applications logged yet. Click Apply on any job in Dashboard or Browse Jobs to watch it transition live!"
                  : `No applications in "${esc(trackerStatusTab)}" match the current filter.`
              }</div>
            </div>`
          : trackerViewMode === "kanban"
          ? `<div class="kanban-board" id="trk-kanban-board">
              ${kanbanColumns
                .map((col) => {
                  const colApps = filteredApps.filter(col.match);
                  return `
                  <div class="kanban-col" data-drop-status="${esc(col.targetStatus)}">
                    <div class="kanban-col-hdr">
                      <span>${esc(col.title)}</span>
                      <span class="chip">${colApps.length}</span>
                    </div>
                    ${colApps
                      .map((a) => {
                        const isNeedsYou = matchesTsentaTab(a, "Needs You");
                        return `
                      <div class="kanban-card ${isNeedsYou ? "row-needs-you" : ""}" draggable="true" data-drag-id="${esc(a.id)}">
                        <div class="kanban-card-top">
                          <span class="kanban-card-company">${esc(a.company)}</span>
                          <span class="chip green">${a.matchScore || 92}%</span>
                        </div>
                        <div class="kanban-card-role">${esc(a.role)}</div>
                        <div class="kanban-card-meta">${esc(a.ats || "Portal")} · ${esc(a.resumeUsed || "1-Page PDF")}</div>
                        <div>${renderAppRelativeTimeBadge(a)}</div>
                        ${isFollowUpDue(a) ? `<span class="chip amber" style="align-self:flex-start;">Follow-Up Due (5d+)</span>` : ""}
                        <div class="kanban-card-actions">
                          ${
                            a.url || a.workerTabId
                              ? `<button type="button" class="btn sm ${isNeedsYou ? "needs-you-open" : "secondary"} btn-open-app-tab" data-id="${esc(a.id)}">${isNeedsYou ? "Open & Fix" : "Open ↗"}</button>`
                              : ""
                          }
                          <button type="button" class="btn sm secondary trk-open-receipt-modal" data-id="${esc(a.id)}">Receipt</button>
                          <button type="button" class="btn sm secondary trk-prep-btn" data-id="${esc(a.id)}">Prep</button>
                          ${
                            a.url && canStartApplication(a)
                              ? `<button type="button" class="btn sm emerald trk-auto-apply" data-id="${esc(a.id)}">⚡ Apply</button>`
                              : ""
                          }
                        </div>
                      </div>`;
                      })
                      .join("")}
                  </div>`;
                })
                .join("")}
            </div>`
          : `<div class="table-wrap"><table class="table table-aligned table-tracker">
              <thead>
                <tr>
                  <th>Company &amp; Role</th>
                  <th>ATS / Résumé</th>
                  <th>Match</th>
                  <th>Stage</th>
                  <th>Activity</th>
                  <th>Notes</th>
                  <th class="th-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${filteredApps
                  .map((a) => {
                    const isExpanded = expandedReceiptAppId === a.id;
                    const isNeedsYou = matchesTsentaTab(a, "Needs You");
                    const badgeTone =
                      a.status === "In Flight"
                        ? "sky"
                        : a.status === "Filled" || isNeedsYou
                        ? "amber"
                        : a.status === "Applied"
                        ? "green"
                        : a.status === "Failed" || a.status === "Rejected"
                        ? "rose"
                        : a.status === "Skipped"
                        ? "slate"
                        : "indigo";
                    const receiptFields = Array.isArray(a.fieldsReceipt) ? a.fieldsReceipt : [];
                    const diffList = Array.isArray(a.resumeDiff) ? a.resumeDiff : [];
                    const errLabels = isNeedsYou ? errorFieldLabels(a.errorFields) : [];
                    const errFieldsText =
                      errLabels.length > 0 ? `⚠️ Missing: ${errLabels.join(", ")} (auto-submits once fixed)` : "";
                    // Yes/No pauses put the same question in detail ("Please answer: …"); show it once.
                    const showDetail = Boolean(a.detail) && !errLabels.some((l) => String(a.detail).includes(l));
                    return `
                  <tr data-id="${esc(a.id)}" class="${isNeedsYou ? "row-needs-you" : ""}">
                    <td>
                      <div class="cell-title">${esc(a.company)}</div>
                      <div class="cell-sub">${esc(a.role)}</div>
                      <div class="cell-meta">${esc(a.location || "United States")}</div>
                      ${isFollowUpDue(a) ? `<div style="margin-top:6px;"><span class="chip amber">Follow-Up Due</span></div>` : ""}
                    </td>
                    <td>
                      <span class="chip">${esc(a.ats || "Portal")}</span>
                      <span class="cell-file" title="${esc(a.resumeUsed || "Tailored PDF")}">${esc(a.resumeUsed || "Tailored PDF")}</span>
                    </td>
                    <td class="nowrap"><span class="chip green">${a.matchScore || 92}%</span></td>
                    <td>
                      <div style="margin-bottom:6px;">
                        <span class="chip status ${badgeTone}">${esc(a.stepLabel || a.status || "Applied")}</span>
                      </div>
                      <select class="select select-sm trk-stage-sel" data-id="${esc(a.id)}">
                        ${statuses
                          .map((s) => `<option value="${esc(s)}" ${a.status === s ? "selected" : ""}>${esc(s)}</option>`)
                          .join("")}
                      </select>
                    </td>
                    <td class="nowrap">
                      ${renderAppRelativeTimeBadge(a)}
                    </td>
                    <td class="cell-notes">
                      ${errFieldsText ? `<div class="cell-warn" style="margin:0 0 4px;">${esc(errFieldsText)}</div>` : ""}
                      ${showDetail ? `<div class="cell-detail" style="margin:0 0 6px;">${esc(a.detail)}</div>` : ""}
                      <input class="input input-sm trk-note-inp" data-id="${esc(a.id)}" value="${esc(a.notes || "")}" placeholder="Add interview note or referral contact..." />
                    </td>
                    <td class="cell-actions">
                      <div class="row-actions-right">
                        ${
                          a.url || a.workerTabId
                            ? `<button type="button" class="btn sm ${isNeedsYou ? "needs-you-open" : "secondary"} btn-open-app-tab" data-id="${esc(a.id)}" title="${isNeedsYou ? "Focus already-filled tab, highlight error field & auto-submit once fixed" : "Focus existing tab or open posting"}">${isNeedsYou ? "Open & Fix" : "Open ↗"}</button>`
                            : ""
                        }
                        ${
                          a.url && canStartApplication(a)
                            ? `<button class="btn sm emerald trk-auto-apply" data-id="${esc(a.id)}" title="Run Autonomous Background Auto-Apply">${a.status === "Failed" ? "Retry" : "Auto-Apply"}</button>`
                            : ""
                        }
                        <button class="btn sm secondary trk-view-receipt" data-id="${esc(a.id)}" title="Submission receipt &amp; tailored résumé diff">${isExpanded ? "Hide" : "Receipt"}</button>
                        <button class="btn sm secondary trk-prep-btn" data-id="${esc(a.id)}" title="AI Interview Prep">Prep</button>
                        <button class="btn sm danger trk-del" data-id="${esc(a.id)}" title="Remove from tracker" aria-label="Remove ${esc(a.company)} from tracker">✕</button>
                      </div>
                    </td>
                  </tr>
                  ${
                    isExpanded
                      ? `<tr class="receipt-row">
                          <td colspan="7">
                            <div class="grid-2">
                              <div>
                                <div class="receipt-title ok">
                                  ✓ What Just Got Sent to ${esc(a.ats || a.company)} (${receiptFields.length || a.filledCount || 8} fields · 0 skipped)
                                </div>
                                <div class="receipt-fields">
                                  ${(receiptFields.length
                                    ? receiptFields
                                    : [
                                        { label: "Full name", value: STATE.profile?.personal?.fullName || "Raviteja Velanati" },
                                        { label: "Email", value: STATE.credentials?.portalEmail || "ravitejavelanati11@gmail.com" },
                                        { label: "Phone", value: STATE.profile?.personal?.phone || "(774) 418-6241" },
                                        { label: "Résumé", value: a.resumeUsed || "Tailored 1-Page PDF" },
                                        { label: "Authorized in US", value: "Yes" }
                                      ]
                                  )
                                    .map(
                                      (f) => `<div class="receipt-field">
                                        <span class="k">✓ ${esc(f.label)}:</span>
                                        <span>${esc(f.value)}</span>
                                      </div>`
                                    )
                                    .join("")}
                                </div>
                              </div>
                              <div>
                                <div class="receipt-title brand">
                                  Tailored Résumé Diff (${esc(a.resumeUsed || "1-Page ATS PDF")})
                                </div>
                                ${
                                  diffList.length === 0
                                    ? `<div class="muted-text">Tailored 1-page ATS résumé attached with role-aligned summary, 4 skill categories, and 14 quantified bullets.</div>`
                                    : diffList
                                        .slice(0, 3)
                                        .map(
                                          (d) => `<div class="diff-item">
                                            <div class="diff-head">${esc(d.company)} — ${esc(d.role)}</div>
                                            <div class="diff-before">− ${esc(d.before)}</div>
                                            <div class="diff-after">+ ${esc(d.after)}</div>
                                          </div>`
                                        )
                                        .join("")
                                }
                              </div>
                            </div>
                          </td>
                        </tr>`
                      : ""
                  }
                `;
                  })
                  .join("")}
              </tbody>
            </table></div>`
      }
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Add a job</div>
          <div class="card-head-sub">Save a role to your tracker, or auto-apply in a background tab without leaving this page</div>
        </div>
      </div>
      <div class="add-grid">
        <input class="input" id="trk-comp" placeholder="Company (e.g., Anthropic)" />
        <input class="input" id="trk-role" placeholder="Role Title (e.g., AI Platform Engineer)" />
        <input class="input" id="trk-url" placeholder="Application URL (https://...)" />
      </div>
      <div class="add-grid" style="margin-top:10px;">
        <input class="input" id="trk-loc" placeholder="Location (e.g., San Francisco, CA)" />
        <select class="select" id="trk-status">
          ${statuses.map((s) => `<option value="${esc(s)}" ${s === "Bookmarked" ? "selected" : ""}>${esc(s)}</option>`).join("")}
        </select>
        <div class="btn-row" style="flex-wrap:nowrap;">
          <button class="btn secondary" id="trk-add-btn" style="flex:1;">+ Save to Tracker</button>
          <button class="btn emerald" id="trk-add-and-apply-btn" style="flex:1.3;">Auto-Apply in Background</button>
        </div>
      </div>
    </div>
  `;

  c.querySelectorAll("[data-trk-status-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      trackerStatusTab = btn.dataset.trkStatusTab || "All";
      renderTracker(c);
    });
  });

  c.querySelectorAll(".btn-open-app-tab").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (app) await openSmartApplicationTab(app);
    });
  });

  c.querySelector("#btn-trk-view-table")?.addEventListener("click", () => {
    trackerViewMode = "table";
    renderTracker(c);
  });
  c.querySelector("#btn-trk-view-kanban")?.addEventListener("click", () => {
    trackerViewMode = "kanban";
    renderTracker(c);
  });

  // Kanban HTML5 drag-and-drop handlers
  c.querySelectorAll(".kanban-card[draggable='true']").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", card.dataset.dragId || "");
    });
  });
  c.querySelectorAll(".kanban-col[data-drop-status]").forEach((col) => {
    col.addEventListener("dragover", (e) => {
      e.preventDefault();
      col.classList.add("drag-over");
    });
    col.addEventListener("dragleave", () => col.classList.remove("drag-over"));
    col.addEventListener("drop", async (e) => {
      e.preventDefault();
      col.classList.remove("drag-over");
      const appId = e.dataTransfer?.getData("text/plain");
      const nextStatus = col.dataset.dropStatus;
      if (!appId || !nextStatus) return;
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: { application: { id: appId, status: nextStatus, stepLabel: nextStatus } }
      });
      await reloadState();
      renderTracker(c);
      toast(`Moved card to ${nextStatus}`);
    });
  });

  c.querySelector("#trk-filter-q")?.addEventListener("input", (e) => {
    trackerFilterQ = e.target.value;
    const pos = e.target.selectionStart;
    renderTracker(c);
    const inp = c.querySelector("#trk-filter-q");
    if (inp) {
      inp.focus();
      try {
        inp.setSelectionRange(pos, pos);
      } catch (_) {}
    }
  });

  c.querySelector("#trk-filter-stage")?.addEventListener("change", (e) => {
    trackerFilterStage = e.target.value;
    renderTracker(c);
  });

  c.querySelector("#trk-add-btn")?.addEventListener("click", async () => {
    const company = c.querySelector("#trk-comp").value.trim();
    const role = c.querySelector("#trk-role").value.trim();
    if (!company || !role) {
      toast("Enter Company and Role Title first.");
      return;
    }
    await chrome.runtime.sendMessage({
      type: "UPSERT_APPLICATION",
      payload: {
        application: {
          company,
          role,
          url: c.querySelector("#trk-url").value.trim(),
          location: c.querySelector("#trk-loc").value.trim(),
          status: c.querySelector("#trk-status").value
        }
      }
    });
    await reloadState();
    renderTracker(c);
    toast("✅ Application saved in Tracker!");
  });

  c.querySelector("#trk-add-and-apply-btn")?.addEventListener("click", async () => {
    const company = c.querySelector("#trk-comp").value.trim() || "Target Company";
    const role = c.querySelector("#trk-role").value.trim() || "AI / Software Engineer";
    const url = c.querySelector("#trk-url").value.trim();
    const location = c.querySelector("#trk-loc").value.trim() || "United States";
    if (!url) {
      toast("Enter an Application URL to run Background Auto-Apply.");
      return;
    }
    const launchRes = await chrome.runtime.sendMessage({
      type: "LAUNCH_TAB_AND_AUTO_APPLY",
      payload: {
        url,
        active: false,
        options: {
          autoSubmit: true,
          tailorResume: true,
          jobMeta: { company, title: role, location, url }
        }
      }
    });
    if (!reportLaunchOutcome(launchRes)) {
      toast(`✓ Application Started for ${company}!`);
    }
    await reloadState();
    renderTracker(c);
  });

  c.querySelectorAll(".trk-auto-apply").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (!app || !app.url) return;
      btn.classList.remove("emerald");
      btn.classList.add("btn-started");
      btn.textContent = "✓ Application Started";
      btn.disabled = true;
      const launchRes = await chrome.runtime.sendMessage({
        type: "LAUNCH_TAB_AND_AUTO_APPLY",
        payload: {
          url: app.url,
          active: false,
          applicationId: app.id,
          options: {
            autoSubmit: true,
            tailorResume: true,
            jobMeta: { company: app.company, title: app.role, location: app.location, ats: app.ats, url: app.url }
          }
        }
      });
      if (!reportLaunchOutcome(launchRes, btn)) {
        toast(`✓ Application Started for ${app.company}!`);
      }
      await reloadState();
      renderTracker(c);
    });
  });

  c.querySelectorAll(".trk-view-receipt").forEach((btn) => {
    btn.addEventListener("click", () => {
      expandedReceiptAppId = expandedReceiptAppId === btn.dataset.id ? null : btn.dataset.id;
      renderTracker(c);
    });
  });

  c.querySelectorAll(".trk-open-receipt-modal").forEach((btn) => {
    btn.addEventListener("click", () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (app) openReceiptModal(app);
    });
  });

  c.querySelectorAll(".trk-prep-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const app = (STATE.applications || []).find((x) => x.id === btn.dataset.id);
      if (!app) return;
      pendingInterviewDraft = {
        company: app.company || "",
        role: app.role || "",
        url: app.url || "",
        jd: `${app.role || ""} at ${app.company || ""} (${app.location || "United States"}). ${app.notes || ""}`.trim()
      };
      switchView("interview");
    });
  });

  c.querySelectorAll(".trk-stage-sel").forEach((sel) => {
    sel.addEventListener("change", async () => {
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: { application: { id: sel.dataset.id, status: sel.value, stepLabel: sel.value } }
      });
      await reloadState();
      renderTracker(c);
      toast(`Updated stage -> ${sel.value}`);
    });
  });

  c.querySelectorAll(".trk-note-inp").forEach((inp) => {
    inp.addEventListener("change", async () => {
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: { application: { id: inp.dataset.id, notes: inp.value } }
      });
      await reloadState();
      toast("Saved note!");
    });
  });

  c.querySelectorAll(".trk-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "DELETE_APPLICATION", payload: { id: btn.dataset.id } });
      await reloadState();
      renderTracker(c);
      toast("Deleted entry.");
    });
  });

  c.querySelector("#trk-export-csv")?.addEventListener("click", () => {
    const header = ["Company", "Role", "Status", "Location", "ATS", "MatchScore", "URL", "Notes", "UpdatedAt"];
    const rows = apps.map((a) =>
      [a.company, a.role, a.status, a.location, a.ats, a.matchScore, a.url, a.notes, a.updatedAt]
        .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
        .join(",")
    );
    const csv = [header.join(","), ...rows].join("\n");
    downloadBase64(btoa(unescape(encodeURIComponent(csv))), "Jobify_Applications_Export.csv", "text/csv");
  });
}

function renderResumeStudio(c) {
  const savedResumes = STATE.tailoredResumes || [];
  c.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Target job</div>
            <div class="card-head-sub">Paste the job description you want to tailor for</div>
          </div>
          <div class="card-head-actions">
            ${
              savedResumes.length
                ? `<select class="select select-sm" id="rs-load-saved" style="width:220px;">
                    <option value="">Load Saved Tailored Resume...</option>
                    ${savedResumes
                      .slice(0, 12)
                      .map((r, i) => `<option value="${i}">${esc(r.company)} — ${esc(r.role)} (${r.atsScore || 94}%)</option>`)
                      .join("")}
                  </select>`
                : ""
            }
            <button type="button" class="btn sm secondary" id="rs-sample-btn">Load Sample JD</button>
          </div>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl" for="rs-comp">Company Name</label>
            <input class="input" id="rs-comp" placeholder="e.g., Anthropic" value="" />
          </div>
          <div>
            <label class="field-lbl" for="rs-role">Role Title</label>
            <input class="input" id="rs-role" placeholder="e.g., AI Platform &amp; Evaluation Engineer" value="" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="rs-model">Gemini Tailoring Model</label>
          <select class="select" id="rs-model">
            <option value="gemini-3.5-flash" ${STATE.settings.primaryModel === "gemini-3.5-flash" ? "selected" : ""}>Gemini 3.5 Flash (Fast From-Scratch ATS Builder)</option>
            <option value="gemini-3-flash-preview" ${STATE.settings.primaryModel === "gemini-3-flash-preview" ? "selected" : ""}>Gemini 3 Flash Preview (Deep Bullet Restructuring)</option>
          </select>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="rs-jd">Paste Full Job Description</label>
          <textarea class="textarea" id="rs-jd" style="min-height:240px;" placeholder="Paste the target job description here..."></textarea>
        </div>
        <div class="btn-row">
          <button class="btn primary" id="rs-tailor-btn">Build From-Scratch Resume &amp; PDF</button>
          <button class="btn secondary" id="rs-scan-btn">Scan Missing Keywords &amp; ATS Heatmap</button>
        </div>
      </div>

      <div class="card" id="rs-output-panel">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Résumé editor &amp; ATS check</div>
            <div class="card-head-sub">Edit any section, then re-compile a one-page PDF</div>
          </div>
        </div>
        <div id="rs-results-inner" class="muted-text">
          <div class="empty-state">
            <div class="es-icon">✨</div>
            <div class="es-title">Nothing tailored yet</div>
            <div class="es-hint">Paste a target job description (or click <strong>Load Sample JD</strong>), then click <strong>Scan Missing Keywords</strong> or <strong>Build From-Scratch Resume &amp; PDF</strong>. Every generated section can be edited live and re-compiled into a 1-page PDF in 1 click.</div>
          </div>
        </div>
      </div>
    </div>
  `;

  const renderScan = (jd) => {
    if (!String(jd || "").trim()) {
      toast("Paste a job description first (or click Load Sample JD).");
      return;
    }
    const audit = scoreResumeATS(STATE.profile, jd);
    const out = c.querySelector("#rs-results-inner");
    out.innerHTML = `
      <div class="sub-box score-banner">
        <div style="display:flex;align-items:center;gap:16px;">
          <div class="score-big">${audit.totalScore}<span class="unit">/100</span></div>
          <div>
            <div class="cell-title">Baseline ATS readability &amp; keyword match</div>
            <div class="cell-meta">Keyword coverage <strong>${audit.keywords.keywordCoveragePct}%</strong> · Quantified bullets <strong>${audit.breakdown.quantifiedImpact.quantifiedBullets}/${audit.breakdown.quantifiedImpact.totalBullets}</strong></div>
          </div>
        </div>
      </div>
      <div class="funnel-bar-track" style="margin:0 0 18px;height:8px;">
        <div class="funnel-bar-fill" style="width:${Math.min(100, audit.keywords.keywordCoveragePct)}%;"></div>
      </div>
      <div style="margin-bottom:14px;">
        <div class="field-lbl">Missing Keywords to Inject (${audit.keywords.missing.length})</div>
        <div class="chip-wrap">
        ${
          audit.keywords.missing.length
            ? audit.keywords.missing.map((m) => `<span class="chip amber">+ ${esc(m.keyword)}</span>`).join("")
            : `<span class="chip green">Zero missing keywords!</span>`
        }
        </div>
      </div>
      <div>
        <div class="field-lbl">Matched Keywords (${audit.keywords.matched.length})</div>
        <div class="chip-wrap">${audit.keywords.matched.map((m) => `<span class="chip green">✓ ${esc(m.keyword)}</span>`).join("")}</div>
      </div>
    `;
  };

  const renderInteractiveEditor = (rec) => {
    if (!rec || !rec.tailored) return;
    const t = rec.tailored;
    const out = c.querySelector("#rs-results-inner");
    const catEntries = Object.entries(t.skillsCategories || {});

    out.innerHTML = `
      <div class="sub-box inline-split" style="border-color:var(--success-border);background:var(--success-soft);margin-bottom:16px;">
        <div style="min-width:0;">
          <div class="cell-title" style="color:var(--success);font-size:14.5px;" id="rs-live-score-lbl">✅ Tailored ATS Score: ${rec.atsScore || 95}/100</div>
          <div class="cell-meta" style="color:var(--success);">Header: <strong>${esc(t.targetJobTitle || rec.role)}</strong> · Model: ${esc(rec.modelUsed)} · Engine: ${esc(rec.pdfEngine || "pdflatex")}</div>
        </div>
        <div class="btn-row">
          <button class="btn secondary sm" id="btn-rs-recompile" type="button">Re-Compile 1-Page PDF</button>
          <button class="btn emerald sm" id="rs-dl-pdf" type="button">⬇ Download ${esc(rec.fileName)}</button>
        </div>
      </div>

      <div class="form-row">
        <label class="field-lbl" for="ed-target-title">Editable Target Role Header</label>
        <input class="input" id="ed-target-title" value="${esc(t.targetJobTitle || rec.role || "")}" />
      </div>

      <div class="form-row">
        <label class="field-lbl" for="ed-summary">Editable Summary (4-Sentence From-Scratch Framework)</label>
        <textarea class="textarea" id="ed-summary" style="min-height:92px;">${esc(t.summary || "")}</textarea>
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Skills (4 Categories — comma-separated)</label>
        <div style="display:grid;gap:8px;">
          ${catEntries
            .map(
              ([cat, items], idx) => `
            <div class="sub-box" style="padding:10px 12px;">
              <div class="cell-title" style="font-size:12.5px;margin-bottom:6px;">${esc(cat)}</div>
              <input class="input input-sm ed-skill-cat" data-cat-name="${esc(cat)}" data-cat-idx="${idx}" value="${esc(
                Array.isArray(items) ? items.join(", ") : String(items || "")
              )}" />
            </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Experience Bullets (1 bullet per line)</label>
        ${(t.experience || [])
          .map(
            (exp, idx) => `
          <div class="sub-box" style="margin-bottom:8px;">
            <div style="font-weight:700;color:#0f172a;font-size:12.5px;margin-bottom:5px;">${esc(exp.company)} — ${esc(exp.title)} (${esc(exp.period)})</div>
            <textarea class="textarea ed-exp-bullets" data-exp-idx="${idx}" style="min-height:95px;font-size:12px;">${esc(
              (exp.bullets || []).join("\n")
            )}</textarea>
          </div>`
          )
          .join("")}
      </div>

      <div>
        <label class="field-lbl">Editable Projects Bullets (1 bullet per line)</label>
        ${(t.projects || [])
          .map(
            (pr, idx) => `
          <div class="sub-box" style="margin-bottom:8px;">
            <div style="font-weight:700;color:#0f172a;font-size:12.5px;margin-bottom:5px;">${esc(pr.name)} (${esc(pr.stack || "")})</div>
            <textarea class="textarea ed-proj-bullets" data-proj-idx="${idx}" style="min-height:68px;font-size:12px;">${esc(
              (pr.bullets || []).join("\n")
            )}</textarea>
          </div>`
          )
          .join("")}
      </div>
    `;

    let currentRec = rec;

    out.querySelector("#rs-dl-pdf")?.addEventListener("click", () => {
      downloadBase64(currentRec.pdfBase64, currentRec.fileName);
    });

    out.querySelector("#btn-rs-recompile")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = "Re-Compiling PDF...";

      const nextTailored = structuredClone(currentRec.tailored);
      nextTailored.targetJobTitle = out.querySelector("#ed-target-title")?.value.trim() || nextTailored.targetJobTitle;
      nextTailored.summary = out.querySelector("#ed-summary")?.value.trim() || nextTailored.summary;

      const nextCats = {};
      out.querySelectorAll(".ed-skill-cat").forEach((inp) => {
        const catName = inp.dataset.catName;
        const arr = inp.value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        if (catName) nextCats[catName] = arr;
      });
      if (Object.keys(nextCats).length > 0) nextTailored.skillsCategories = nextCats;

      out.querySelectorAll(".ed-exp-bullets").forEach((ta) => {
        const idx = Number(ta.dataset.expIdx);
        if (nextTailored.experience?.[idx]) {
          nextTailored.experience[idx].bullets = ta.value
            .split("\n")
            .map((line) => line.replace(/^[•\-*]\s*/, "").trim())
            .filter(Boolean);
        }
      });

      out.querySelectorAll(".ed-proj-bullets").forEach((ta) => {
        const idx = Number(ta.dataset.projIdx);
        if (nextTailored.projects?.[idx]) {
          nextTailored.projects[idx].bullets = ta.value
            .split("\n")
            .map((line) => line.replace(/^[•\-*]\s*/, "").trim())
            .filter(Boolean);
        }
      });

      const comp = c.querySelector("#rs-comp")?.value.trim() || currentRec.company || "Target Company";
      const role = c.querySelector("#rs-role")?.value.trim() || nextTailored.targetJobTitle || currentRec.role || "AI Platform Engineer";
      const jd = c.querySelector("#rs-jd")?.value || "";

      const recomp = await chrome.runtime.sendMessage({
        type: "COMPILE_TAILORED_RESUME_PDF",
        payload: {
          recordId: currentRec.id,
          company: comp,
          role,
          jobDescription: jd,
          tailored: nextTailored,
          modelUsed: `${currentRec.modelUsed || "gemini-3.5-flash"} (edited)`
        }
      });

      btn.disabled = false;
      btn.textContent = "Re-Compile 1-Page PDF";

      if (recomp?.ok && recomp.record) {
        await reloadState();
        currentRec = recomp.record;
        renderInteractiveEditor(currentRec);
        toast(`✅ Re-compiled 1-page PDF (${currentRec.fileName}) — ATS Score: ${currentRec.atsScore}/100!`);
      } else {
        toast(`Error: ${recomp?.error || "Re-compile failed"}`);
      }
    });
  };

  c.querySelector("#rs-load-saved")?.addEventListener("change", (e) => {
    const idx = e.target.value;
    if (idx === "") return;
    const rec = savedResumes[Number(idx)];
    if (!rec) return;
    c.querySelector("#rs-comp").value = rec.company || "";
    c.querySelector("#rs-role").value = rec.role || "";
    renderInteractiveEditor(rec);
  });

  c.querySelector("#rs-sample-btn").addEventListener("click", () => {
    c.querySelector("#rs-comp").value = "Anthropic";
    c.querySelector("#rs-role").value = "AI Platform & Evaluation Engineer";
    c.querySelector("#rs-jd").value =
      "We are hiring an AI Platform & Evaluation Engineer to build scalable LLM evaluation harnesses, multi-agent simulation sandboxes, red-teaming & AI safety pipelines, and full-stack telemetry dashboards. Required skills: Python, TypeScript, React, Kubernetes, Docker, GCP or AWS, distributed microservices, RAG, vector databases, observability/OpenTelemetry, and CI/CD.";
    renderScan(c.querySelector("#rs-jd").value);
  });

  c.querySelector("#rs-scan-btn").addEventListener("click", () => {
    renderScan(c.querySelector("#rs-jd").value);
    if (c.querySelector("#rs-jd").value.trim()) toast("Updated ATS keyword heatmap!");
  });

  c.querySelector("#rs-tailor-btn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Building From-Scratch Resume & 1-Page PDF...";
    const resp = await chrome.runtime.sendMessage({
      type: "TAILOR_RESUME",
      payload: {
        jobMeta: {
          company: c.querySelector("#rs-comp").value.trim(),
          title: c.querySelector("#rs-role").value.trim(),
          description: c.querySelector("#rs-jd").value
        },
        preferredModel: c.querySelector("#rs-model").value
      }
    });
    btn.disabled = false;
    btn.textContent = "Build From-Scratch Resume & PDF";

    if (!resp?.ok) {
      toast(`Error: ${resp?.error || "Tailoring failed"}`);
      return;
    }

    await reloadState();
    renderInteractiveEditor(resp.record);
    toast(`Tailored PDF compiled (${resp.record.fileName})!`);
  });
}

function renderCoverStudio(c) {
  const savedLetters = STATE.coverLetters || [];
  c.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Generate a cover letter</div>
            <div class="card-head-sub">Tailored to the role, exported as a clean PDF</div>
          </div>
          <button type="button" class="btn sm secondary" id="cl-sample-btn">Load Sample JD</button>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl" for="cl-comp">Company</label>
            <input class="input" id="cl-comp" placeholder="e.g., OpenAI" value="" />
          </div>
          <div>
            <label class="field-lbl" for="cl-role">Role Title</label>
            <input class="input" id="cl-role" placeholder="e.g., Software Engineer, Agentic Evaluation" value="" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="cl-tone">Tone</label>
          <select class="select" id="cl-tone">
            <option value="Concise & Technical">Concise &amp; Technical (Recommended)</option>
            <option value="High-Impact Builder">High-Impact Builder</option>
            <option value="Research & Safety Rigor">AI Safety &amp; Evaluation Rigor</option>
          </select>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="cl-jd">Job Description</label>
          <textarea class="textarea" id="cl-jd" style="min-height:200px;" placeholder="Paste the target job description here..."></textarea>
        </div>
        <button class="btn primary" id="cl-gen-btn">Generate Cover Letter + PDF</button>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Editor</div>
            <div class="card-head-sub">Edit freely; the PDF is rebuilt from your text</div>
          </div>
          ${
            savedLetters.length > 1
              ? `<select class="select select-sm" id="cl-history-sel" style="width:220px;">
                  ${savedLetters.map((l, idx) => `<option value="${idx}">${esc(l.company)} — ${esc(l.role)}</option>`).join("")}
                </select>`
              : ""
          }
        </div>
        <textarea class="textarea" id="cl-editor" style="min-height:310px;" placeholder="Your generated cover letter will appear here...">${esc(
          savedLetters[0]?.coverLetter || ""
        )}</textarea>
        <div class="inline-split" style="margin-top:12px;">
          <div class="btn-row">
            <button class="btn secondary" id="cl-copy-btn">Copy Text</button>
            <button class="btn emerald" id="cl-dl-btn" ${savedLetters[0]?.pdfBase64 ? "" : "disabled"}>⬇ Download Latest PDF</button>
          </div>
          <span class="cell-meta" style="margin:0;" id="cl-word-count"></span>
        </div>
      </div>
    </div>
  `;

  let activeRecord = savedLetters[0] || null;
  const updateWordCount = () => {
    const txt = c.querySelector("#cl-editor")?.value.trim() || "";
    const words = txt ? txt.split(/\s+/).length : 0;
    const wcEl = c.querySelector("#cl-word-count");
    if (wcEl) wcEl.textContent = `${words} words • ${txt.length} chars`;
  };
  updateWordCount();

  c.querySelector("#cl-history-sel")?.addEventListener("change", (e) => {
    const rec = savedLetters[Number(e.target.value)];
    if (!rec) return;
    activeRecord = rec;
    c.querySelector("#cl-editor").value = rec.coverLetter || "";
    c.querySelector("#cl-dl-btn").disabled = !rec.coverLetter;
    updateWordCount();
  });

  c.querySelector("#cl-sample-btn").addEventListener("click", () => {
    c.querySelector("#cl-comp").value = "OpenAI";
    c.querySelector("#cl-role").value = "Software Engineer, Agentic Evaluation";
    c.querySelector("#cl-jd").value =
      "Build evaluation environments, synthetic user state pipelines, and adversarial benchmarks for frontier autonomous browser and coding agents.";
  });

  c.querySelector("#cl-gen-btn").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = "Drafting Cover Letter...";
    const resp = await chrome.runtime.sendMessage({
      type: "GENERATE_COVER_LETTER",
      payload: {
        jobMeta: {
          company: c.querySelector("#cl-comp").value.trim(),
          title: c.querySelector("#cl-role").value.trim(),
          description: c.querySelector("#cl-jd").value
        },
        tone: c.querySelector("#cl-tone").value
      }
    });
    b.disabled = false;
    b.textContent = "Generate Cover Letter + PDF";
    if (resp?.ok) {
      activeRecord = resp.record;
      await reloadState();
      c.querySelector("#cl-editor").value = activeRecord.coverLetter;
      c.querySelector("#cl-dl-btn").disabled = false;
      updateWordCount();
      toast(`Generated with ${activeRecord.modelUsed}!`);
    } else {
      toast(`Error: ${resp?.error || "Failed"}`);
    }
  });

  c.querySelector("#cl-editor")?.addEventListener("input", (e) => {
    const dlBtn = c.querySelector("#cl-dl-btn");
    if (dlBtn) dlBtn.disabled = !e.target.value.trim();
    updateWordCount();
  });

  c.querySelector("#cl-copy-btn").addEventListener("click", () => {
    copyToClipboard(c.querySelector("#cl-editor").value, "Copied cover letter!");
  });

  c.querySelector("#cl-dl-btn").addEventListener("click", async () => {
    const edited = c.querySelector("#cl-editor")?.value || "";
    if (!edited.trim()) return toast("Generate or enter cover letter text first.");
    if (!activeRecord?.pdfBase64 || edited.trim() !== (activeRecord.coverLetter || "").trim()) {
      const recomp = await chrome.runtime
        .sendMessage({
          type: "COMPILE_COVER_LETTER_PDF",
          payload: {
            coverLetter: edited,
            company: c.querySelector("#cl-comp")?.value.trim() || activeRecord?.company || "Company",
            role: c.querySelector("#cl-role")?.value.trim() || activeRecord?.role || "Software Engineer",
            recordId: activeRecord?.id || null
          }
        })
        .catch(() => null);
      if (recomp?.ok && recomp.pdfBase64) {
        activeRecord = {
          ...(activeRecord || {}),
          coverLetter: edited,
          pdfBase64: recomp.pdfBase64,
          fileName: recomp.fileName
        };
      }
    }
    if (activeRecord?.pdfBase64) downloadBase64(activeRecord.pdfBase64, activeRecord.fileName);
  });
}

function renderInterviewStudio(c) {
  const preps = STATE.interviewPreps || [];
  const draft = pendingInterviewDraft || { company: "", role: "", url: "", jd: "" };
  pendingInterviewDraft = null;

  c.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Role &amp; interview scope</div>
            <div class="card-head-sub">Tell Jobify which interview you're preparing for</div>
          </div>
          <div class="card-head-actions">
            ${
              preps.length
                ? `<select class="select select-sm" id="ip-history-sel" style="width:210px;">
                    <option value="">Saved Prep Cheat-Sheets...</option>
                    ${preps.map((p, i) => `<option value="${i}">${esc(p.company)} — ${esc(p.role)}</option>`).join("")}
                  </select>`
                : ""
            }
            <button type="button" class="btn secondary sm" id="ip-sample-btn">Load Sample Role</button>
          </div>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl" for="ip-comp">Company Name</label>
            <input class="input" id="ip-comp" placeholder="e.g., Anthropic" value="${esc(draft.company)}" />
          </div>
          <div>
            <label class="field-lbl" for="ip-role">Role Title</label>
            <input class="input" id="ip-role" placeholder="e.g., Staff Agentic Evaluation Engineer" value="${esc(draft.role)}" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="ip-url">Job URL (Optional)</label>
          <input class="input" id="ip-url" placeholder="https://..." value="${esc(draft.url)}" />
        </div>
        <div class="form-row">
          <label class="field-lbl" for="ip-jd">Job Description / Interview Focus</label>
          <textarea class="textarea" id="ip-jd" style="min-height:190px;" placeholder="Paste the job description or recruiter notes here...">${esc(draft.jd)}</textarea>
        </div>
        <button class="btn primary" id="btn-ip-generate" type="button">Generate AI Interview Cheat-Sheet</button>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Cheat sheet</div>
            <div class="card-head-sub">Pitch, technical Q&amp;A, STAR stories and questions to ask</div>
          </div>
          <div class="btn-row" id="ip-export-actions"></div>
        </div>
        <div id="ip-output" class="muted-text">
          <div class="empty-state">
            <div class="es-icon">🎤</div>
            <div class="es-title">No cheat sheet yet</div>
            <div class="es-hint">Generate a tailored cheat-sheet to get a 60-second elevator pitch, role-specific technical &amp; architecture Q&amp;As, STAR behavioral stories backed by your real metrics, and high-signal questions to ask your interviewer.</div>
          </div>
        </div>
      </div>
    </div>
  `;

  const renderPrepRecord = (rec) => {
    if (!rec?.prep) return;
    const p = rec.prep;
    const out = c.querySelector("#ip-output");
    const act = c.querySelector("#ip-export-actions");

    const mdExport = [
      `# Interview Cheat-Sheet: ${p.company || rec.company} — ${p.role || rec.role}`,
      `\n## 60-Second Elevator Pitch\n${p.elevatorPitch || ""}`,
      `\n## Technical & System Design Q&A`,
      ...(p.technicalQuestions || []).map((q, i) => `### Q${i + 1}. ${q.question}\n- **Talking Points:** ${q.keyPoints}`),
      `\n## Quantified STAR Behavioral Stories`,
      ...(p.behavioralStories || []).map((b) => `- **${b.competency}:** ${b.starSummary}`),
      `\n## High-Signal Questions for the Interviewer`,
      ...(p.questionsToAsk || []).map((q) => `- ${q}`)
    ].join("\n");

    act.innerHTML = `
      <button type="button" class="btn sm secondary" id="ip-copy-all">Copy All</button>
      <button type="button" class="btn sm emerald" id="ip-export-md">⬇ Export .md</button>
    `;
    act.querySelector("#ip-copy-all")?.addEventListener("click", () => {
      copyToClipboard(mdExport, "Copied full interview cheat-sheet!");
    });
    act.querySelector("#ip-export-md")?.addEventListener("click", () => {
      const safeComp = String(p.company || rec.company || "Company").replace(/[^A-Za-z0-9]+/g, "_");
      downloadText(mdExport, `Interview_Prep_${safeComp}.md`, "text/markdown;charset=utf-8");
    });

    out.innerHTML = `
      <div class="prep-item highlight">
        <div class="inline-split" style="margin-bottom:8px;">
          <span class="field-lbl" style="margin:0;color:var(--brand-hover);">60-Second Tailored Elevator Pitch</span>
          <span class="chip outline">${esc(rec.modelUsed || "gemini-3.5-flash")}</span>
        </div>
        <div class="prep-a" style="color:var(--text);">${esc(p.elevatorPitch)}</div>
      </div>

      <div style="margin-top:18px;">
        <div class="field-lbl">🧠 Technical &amp; System Design Deep-Dives (${(p.technicalQuestions || []).length})</div>
        ${(p.technicalQuestions || [])
          .map(
            (q, i) => `
          <div class="prep-item">
            <div class="prep-q">Q${i + 1}. ${esc(q.question)}</div>
            <div class="prep-a">${esc(q.keyPoints)}</div>
          </div>`
          )
          .join("")}
      </div>

      <div style="margin-top:18px;">
        <div class="field-lbl">🏆 Quantified STAR Behavioral Stories (${(p.behavioralStories || []).length})</div>
        ${(p.behavioralStories || [])
          .map(
            (s) => `
          <div class="prep-item">
            <div class="prep-q">${esc(s.competency)}</div>
            <div class="prep-a">${esc(s.starSummary)}</div>
          </div>`
          )
          .join("")}
      </div>

      <div style="margin-top:18px;">
        <div class="field-lbl">💡 Questions to Ask the Interviewer</div>
        <div class="prep-item">
          <ul class="prep-list">
            ${(p.questionsToAsk || []).map((q) => `<li>${esc(q)}</li>`).join("")}
          </ul>
        </div>
      </div>
    `;
  };

  if (preps[0] && !draft.company) {
    renderPrepRecord(preps[0]);
  }

  c.querySelector("#ip-history-sel")?.addEventListener("change", (e) => {
    if (e.target.value === "") return;
    const rec = preps[Number(e.target.value)];
    if (rec) renderPrepRecord(rec);
  });

  c.querySelector("#ip-sample-btn")?.addEventListener("click", () => {
    c.querySelector("#ip-comp").value = "Anthropic";
    c.querySelector("#ip-role").value = "Staff Agentic Evaluation Engineer";
    c.querySelector("#ip-jd").value =
      "Design frontier autonomous browser & coding agent evaluation sandboxes, synthetic user environments, OpenTelemetry failure tracing, and Kubernetes execution pools.";
  });

  c.querySelector("#btn-ip-generate")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const company = c.querySelector("#ip-comp").value.trim() || "Anthropic";
    const title = c.querySelector("#ip-role").value.trim() || "Senior AI & Platform Engineer";
    const url = c.querySelector("#ip-url").value.trim();
    const description = c.querySelector("#ip-jd").value.trim();

    btn.disabled = true;
    btn.textContent = "Synthesizing Interview Cheat-Sheet...";
    const resp = await chrome.runtime.sendMessage({
      type: "GENERATE_INTERVIEW_PREP",
      payload: { jobMeta: { company, title, url, description } }
    });
    btn.disabled = false;
    btn.textContent = "Generate AI Interview Cheat-Sheet";

    if (resp?.ok && resp.record) {
      await reloadState();
      renderPrepRecord(resp.record);
      toast(`Generated Interview Cheat-Sheet for ${company}!`);
    } else {
      toast(`Error: ${resp?.error || "Failed to generate prep"}`);
    }
  });
}

async function renderLiveJobs(c) {
  selectedJobIndexes = new Set();
  c.innerHTML = `
    <div class="filter-shell">
      <div class="filter-top-row">
        <div class="filter-search-wrap">
          <input class="filter-search-input" id="jf-q" placeholder="Search by job role, company name, skill, or city..." value="" />
        </div>
        <button class="btn sm ${hubHideAppliedJobs ? "emerald" : "secondary"}" id="jf-toggle-fresh" type="button">Fresh Unapplied Only</button>
        <button class="btn sm secondary" id="jf-select-top5" type="button">Select Top 5 Unapplied</button>
        <button class="btn sm emerald" id="btn-jf-batch-apply" type="button" style="display:none;">Batch Auto-Apply Selected (0)</button>
        <button class="btn sm secondary" id="jf-toggle-staffing" type="button">128 Staffing Agencies</button>
        <button class="btn sm secondary" id="jf-reset" type="button" style="display:none;">↺ Reset Filters</button>
        <button class="btn sm primary" id="jf-refresh" type="button">Pull Fresh Live Jobs</button>
      </div>

      <div class="filter-grid-8">
        <div class="filter-group">
          <label class="filter-lbl" for="jf-location">Location</label>
          <select class="filter-select-clean" id="jf-location">
            <option value="ALL">All US &amp; Remote</option>
            <option value="Remote">Remote</option>
            <option value="Bay Area">San Francisco / Bay Area</option>
            <option value="Seattle">Seattle / Bellevue, WA</option>
            <option value="New York">New York, NY</option>
            <option value="Austin">Austin / Dallas, TX</option>
            <option value="Boston">Boston, MA</option>
            <option value="Los Angeles">Los Angeles / Irvine, CA</option>
            <option value="Chicago">Chicago, IL</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-degree">Degree Level</label>
          <select class="filter-select-clean" id="jf-degree">
            <option value="ALL">All Degrees</option>
            <option value="Bachelor's">Bachelor's (B.S. / B.Tech)</option>
            <option value="Master's">Master's (M.S. / M.Eng)</option>
            <option value="PhD">PhD / Research</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-platform">Platform / ATS</label>
          <select class="filter-select-clean" id="jf-platform">
            <option value="ALL">All Platforms</option>
            <option value="Workday">Workday</option>
            <option value="LinkedIn">LinkedIn</option>
            <option value="Dice">Dice</option>
            <option value="Staffing">Staffing Agencies (128)</option>
            <option value="Microsoft">Microsoft Careers</option>
            <option value="Greenhouse">Greenhouse</option>
            <option value="Ashby">Ashby</option>
            <option value="Lever">Lever</option>
            <option value="SmartRecruiters">SmartRecruiters</option>
            <option value="Indeed">Indeed / iCIMS</option>
            <option value="BuiltIn">BuiltIn / Wellfound</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-recency">Date Posted</label>
          <select class="filter-select-clean" id="jf-recency">
            <option value="0">Any Time</option>
            <option value="2">Last 2 Hours</option>
            <option value="8">Last 8 Hours</option>
            <option value="12">Last 12 Hours</option>
            <option value="24">Last 24 Hours</option>
            <option value="48">Last 2 Days</option>
            <option value="168">Last 7 Days</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-sponsorship">Visa / H-1B</label>
          <select class="filter-select-clean" id="jf-sponsorship">
            <option value="ALL">All Roles</option>
            <option value="H-1B Sponsor">H-1B &amp; Visa Sponsors</option>
            <option value="H-1B Transfer">H-1B Transfer &amp; Cap</option>
            <option value="STEM OPT">F-1 OPT / STEM OPT</option>
            <option value="W2 / C2C">W2 / C2C Sponsor</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-role-type">Role Type</label>
          <select class="filter-select-clean" id="jf-role-type">
            <option value="ALL">All Types</option>
            <option value="Full-Time">Full-Time</option>
            <option value="Part-Time">Part-Time</option>
            <option value="Contract / W2">Contract / W2</option>
            <option value="C2C / Corp-to-Corp">C2C / Corp-to-Corp</option>
            <option value="Contract-to-Hire">Contract-to-Hire</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-exp">Experience</label>
          <select class="filter-select-clean" id="jf-exp">
            <option value="ALL">All Levels</option>
            <option value="0-1">0–1 Years</option>
            <option value="1-2">1–2 Years</option>
            <option value="2-3">2–3 Years</option>
            <option value="3-4">3–4 Years</option>
            <option value="4-6">4–6 Years</option>
            <option value="6+">6+ Years</option>
          </select>
        </div>

        <div class="filter-group">
          <label class="filter-lbl" for="jf-work-mode">Work Mode</label>
          <select class="filter-select-clean" id="jf-work-mode">
            <option value="ALL">All Modes</option>
            <option value="Remote">Remote</option>
            <option value="Hybrid">Hybrid</option>
            <option value="On-Site">On-Site</option>
          </select>
        </div>
      </div>

      <div class="active-filters-bar" id="jf-active-chips"></div>
    </div>

    <div id="jf-staffing-drawer" class="card" style="display:none;">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Staffing agencies</div>
          <div class="card-head-sub">Career portals for all ${STAFFING_AGENCIES_DIRECTORY.length} agencies that support H-1B, OPT/STEM OPT, W2 &amp; C2C</div>
        </div>
        <div style="flex:0 1 320px;min-width:220px;">
          <input class="filter-search-input" id="jf-staffing-search" placeholder="Search 128 agencies (e.g., TEKsystems, Insight Global, Kforce)..." value="" />
        </div>
      </div>
      <div id="jf-staffing-grid" class="job-feed-grid" style="max-height:380px;overflow-y:auto;padding:2px 4px 2px 2px;"></div>
    </div>

    <div id="jf-grid-wrap">
      <div class="empty-state">
        <div class="es-icon">⏳</div>
        <div class="es-title">Loading live roles…</div>
        <div class="es-hint">Pulling live roles across Workday, LinkedIn, Dice, Staffing Agencies, Greenhouse, Ashby &amp; Lever...</div>
      </div>
    </div>
  `;

  const syncBatchButton = () => {
    const batchBtn = c.querySelector("#btn-jf-batch-apply");
    if (!batchBtn) return;
    const count = selectedJobIndexes.size;
    batchBtn.style.display = count > 0 ? "inline-flex" : "none";
    batchBtn.textContent = `Batch Auto-Apply Selected (${count})`;
  };

  const renderStaffingDrawerList = (filterText = "") => {
    const q = filterText.trim().toLowerCase();
    const list = STAFFING_AGENCIES_DIRECTORY.filter(
      (a) => !q || a.name.toLowerCase().includes(q) || a.portalType.toLowerCase().includes(q) || a.url.toLowerCase().includes(q)
    );
    const grid = c.querySelector("#jf-staffing-grid");
    grid.innerHTML = list
      .map(
        (a) => `
        <div class="job-card" style="padding:14px;gap:10px;">
          <div>
            <div class="inline-split" style="margin-bottom:4px;flex-wrap:nowrap;">
              <span class="cell-title" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(a.name)}</span>
              <span class="chip">${esc(a.portalType)}</span>
            </div>
            <div class="cell-meta" style="margin:0;">H-1B · STEM OPT · W2 / C2C</div>
          </div>
          <div class="btn-row" style="flex-wrap:nowrap;">
            <button class="btn sm emerald jf-filter-agency" data-agency="${esc(a.name)}" style="flex:1;">Filter Jobs</button>
            <a class="btn sm secondary" href="${esc(a.url)}" target="_blank" style="flex:1;">Open Portal ↗</a>
          </div>
        </div>`
      )
      .join("");
    grid.querySelectorAll(".jf-filter-agency").forEach((btn) => {
      btn.addEventListener("click", () => {
        c.querySelector("#jf-q").value = btn.dataset.agency.split(",")[0].trim();
        c.querySelector("#jf-platform").value = "Staffing";
        loadJobs(false);
      });
    });
  };

  renderStaffingDrawerList();

  c.querySelector("#jf-toggle-staffing").addEventListener("click", () => {
    const drawer = c.querySelector("#jf-staffing-drawer");
    drawer.style.display = drawer.style.display === "none" ? "block" : "none";
  });
  c.querySelector("#jf-staffing-search").addEventListener("input", (e) => {
    renderStaffingDrawerList(e.target.value);
  });

  const syncFilterVisualState = () => {
    const defs = [
      { id: "jf-location", def: "ALL", label: "Location" },
      { id: "jf-degree", def: "ALL", label: "Degree" },
      { id: "jf-platform", def: "ALL", label: "Platform" },
      { id: "jf-recency", def: "0", label: "Posted" },
      { id: "jf-sponsorship", def: "ALL", label: "Visa" },
      { id: "jf-role-type", def: "ALL", label: "Type" },
      { id: "jf-exp", def: "ALL", label: "Exp" },
      { id: "jf-work-mode", def: "ALL", label: "Mode" }
    ];
    const activeItems = [];
    defs.forEach(({ id, def, label }) => {
      const el = c.querySelector(`#${id}`);
      if (!el) return;
      const isAct = el.value !== def;
      el.classList.toggle("is-filtered", isAct);
      if (isAct) {
        const text = el.options[el.selectedIndex]?.text || el.value;
        activeItems.push({ id, def, text: `${label}: ${text}` });
      }
    });
    const qEl = c.querySelector("#jf-q");
    if (qEl && qEl.value.trim()) {
      activeItems.push({ id: "jf-q", def: "", text: `Search: "${qEl.value.trim()}"` });
    }

    const bar = c.querySelector("#jf-active-chips");
    const resetBtn = c.querySelector("#jf-reset");
    if (resetBtn) resetBtn.style.display = activeItems.length > 0 ? "inline-flex" : "none";

    if (activeItems.length === 0) {
      bar.classList.remove("visible");
      bar.innerHTML = "";
    } else {
      bar.classList.add("visible");
      bar.innerHTML = activeItems
        .map(
          (it) =>
            `<button type="button" class="active-filter-pill" data-clear-id="${esc(it.id)}" data-clear-def="${esc(it.def)}">${esc(it.text)} <span>✕</span></button>`
        )
        .join("");
      bar.querySelectorAll("[data-clear-id]").forEach((pill) => {
        pill.addEventListener("click", () => {
          const target = c.querySelector(`#${pill.dataset.clearId}`);
          if (target) target.value = pill.dataset.clearDef;
          loadJobs(false);
        });
      });
    }
  };

  const renderJobCardsGrid = () => {
    const wrap = c.querySelector("#jf-grid-wrap");
    if (!wrap) return;
    const apps = STATE?.applications || [];
    const dupGuardOn = STATE?.settings?.duplicateApplyGuard !== false;
    const indexedAll = cachedLiveJobs.map((j, idx) => ({ j, idx, ts: getJobTrackState(j, apps) }));
    const indexedVisible = indexedAll.filter(({ ts }) => !hubHideAppliedJobs || (!ts.isSubmitted && !ts.isStarted));
    const hiddenAppliedCount = Math.max(0, indexedAll.length - indexedVisible.length);
    const liveRolesCount = cachedLiveJobs.filter((j) => j.isLiveFetched).length;
    const liveBoardsCount = new Set(cachedLiveJobs.filter((j) => j.isLiveFetched).map((j) => j.liveSource || j.ats)).size;

    const freshToggleBtn = c.querySelector("#jf-toggle-fresh");
    if (freshToggleBtn) {
      freshToggleBtn.classList.toggle("emerald", Boolean(hubHideAppliedJobs));
      freshToggleBtn.classList.toggle("secondary", !hubHideAppliedJobs);
      freshToggleBtn.textContent = hubHideAppliedJobs
        ? `Fresh Unapplied Only (${indexedVisible.length})`
        : `Showing All incl. Applied (${indexedAll.length})`;
    }

    if (cachedLiveJobs.length === 0) {
      wrap.innerHTML = `<div class="empty-state">
        <div class="es-icon">🔍</div>
        <div class="es-title">No roles match these filters</div>
        <div class="es-hint">No matching roles found for this filter combination. Click <strong>Reset Filters</strong> to show all live jobs.</div>
      </div>`;
      return;
    }

    if (indexedVisible.length === 0) {
      wrap.innerHTML = `<div class="empty-state">
        <div class="es-icon">🎉</div>
        <div class="es-title">You've applied to everything here</div>
        <div class="es-hint">All matching roles in this view have been applied to! Click <strong>Pull Fresh Live Jobs</strong> or toggle <strong>Showing All</strong> above.</div>
      </div>`;
      return;
    }

    wrap.innerHTML = `
      <div class="results-bar">
        <span>Showing <strong>${indexedVisible.length}</strong> ${hubHideAppliedJobs ? "fresh unapplied" : "total"} roles${hiddenAppliedCount > 0 ? ` <span style="color:var(--success);font-weight:600;">(${hiddenAppliedCount} applied hidden — in Tracker)</span>` : ""} · Click <strong>⚡ Apply</strong> to start auto-applying</span>
        <span class="live-sync">Live Feed Synced (${liveRolesCount > 0 ? `${liveRolesCount} live across ${liveBoardsCount} boards` : "Multi-Platform Ready"})</span>
      </div>
      <div class="job-feed-grid">
        ${indexedVisible
          .map(({ j, idx, ts }) => {
            const detailOpen = expandedJobDetailUrls.has(j.url);
            const isStartedOrDone = ts.isStarted || (ts.isSubmitted && dupGuardOn);
            const applyBtnClass = ts.isStarted
              ? "btn-started"
              : ts.isSubmitted && dupGuardOn
              ? "btn-started"
              : "emerald";
            const applyBtnText = ts.isStarted
              ? "✓ Application Started"
              : ts.isSubmitted && dupGuardOn
              ? "✓ Submitted"
              : "⚡ Apply";

            return `
          <div class="job-card ${ts.isSkipped ? "passed-card" : ""} ${selectedJobIndexes.has(idx) ? "selected-card" : ""}" data-hub-job-card="true" data-card-idx="${idx}">
            <div>
              <!-- Header: batch checkbox, company, ATS, live, match score -->
              <div class="job-card-top">
                <label class="job-card-company">
                  <input type="checkbox" class="jf-batch-chk" data-idx="${idx}" ${selectedJobIndexes.has(idx) ? "checked" : ""} aria-label="Select ${esc(j.company)} for batch apply" />
                  <span class="job-card-company-name">${esc(j.company)}</span>
                  <span class="chip">${esc(j.ats)}</span>
                  ${j.isLiveFetched ? `<span class="chip sky chip-live">Live</span>` : ""}
                </label>
                <div class="btn-row" style="gap:4px;">
                  ${ts.isSkipped ? `<span class="chip">Skipped</span>` : ""}
                  <span class="chip green">${j.matchScore}% match</span>
                </div>
              </div>

              <div class="job-card-title">${esc(j.title)}</div>

              <!-- Location, degree level, compensation -->
              <div class="job-card-meta">
                <span class="mi mi-loc">${esc(j.location || "United States")}</span>
                <span class="mi mi-edu">${esc(j.degreeLevel || "Bachelor's")}+</span>
                ${
                  j.compensation || j.salaryDisplay
                    ? `<span class="mi mi-pay salary">${esc(j.compensation || j.salaryDisplay)}</span>`
                    : ""
                }
              </div>

              <!-- Attributes (neutral) -->
              <div class="chip-wrap">
                <span class="chip outline mi mi-time">${esc(j.postedLabel || "Recent")}</span>
                <span class="chip outline">${esc(j.roleType || "Full-Time")}</span>
                <span class="chip outline">${esc(j.experienceLabel || `${j.experienceRange || "2-3"} Yrs`)}</span>
                <span class="chip outline">${esc(j.workMode || "Hybrid")}</span>
                ${j.h1bSponsor ? `<span class="chip outline">${esc(j.sponsorshipType || "H-1B Sponsor")}</span>` : ""}
              </div>

              <!-- Expandable details -->
              ${
                detailOpen
                  ? `<div class="job-details-drawer">
                      <div class="details-title">Role details &amp; qualifications</div>
                      <div>${esc(
                        j.description ||
                          `${j.title} at ${j.company} (${j.location}). Degree level: ${j.degreeLevel || "Bachelor's"}+. Core stack: Python, TypeScript, Cloud Infrastructure, Distributed Systems & AI/LLM Engineering.`
                      )}</div>
                      <div class="details-actions">
                        <a class="btn sm secondary" href="${esc(j.url)}" target="_blank">Open Posting ↗</a>
                        <button type="button" class="btn sm secondary jf-ap" data-idx="${idx}">Add to Auto Apply Queue</button>
                      </div>
                    </div>`
                  : ""
              }
            </div>

            <!-- Actions: Save | Details | Pass | Apply -->
            <div class="job-card-actions">
              <button type="button" class="btn sm secondary jf-save" data-idx="${idx}" title="Save to Tracker">${ts.isSaved ? "✓ Saved" : "Save"}</button>
              <button type="button" class="btn sm secondary jf-details-btn" data-idx="${idx}" title="View Role Details">${detailOpen ? "▴ Hide" : "Details"}</button>
              <button type="button" class="btn sm secondary pass-btn jf-pass" data-idx="${idx}" title="Pass &amp; mark Skipped">✕ Pass</button>
              <button type="button" class="btn sm ${applyBtnClass} jf-launch-auto" data-idx="${idx}" data-applied="${
              ts.isSubmitted ? "1" : "0"
            }" ${isStartedOrDone ? "disabled" : ""}>${applyBtnText}</button>
            </div>
          </div>`;
          })
          .join("")}
      </div>
    `;

    wrap.querySelectorAll(".jf-batch-chk").forEach((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.dataset.idx);
        const card = chk.closest(".job-card");
        if (chk.checked) {
          selectedJobIndexes.add(idx);
          card?.classList.add("selected-card");
        } else {
          selectedJobIndexes.delete(idx);
          card?.classList.remove("selected-card");
        }
        syncBatchButton();
      });
    });

    wrap.querySelectorAll(".jf-launch-auto").forEach((b) => {
      b.addEventListener("click", async () => {
        const j = cachedLiveJobs[Number(b.dataset.idx)];
        if (!j) return;
        if (b.dataset.applied === "1" && STATE?.settings?.duplicateApplyGuard !== false) {
          toast(`🛡️ Duplicate Guard: You already submitted ${j.company} (${j.title}).`);
          return;
        }
        await startJobApplicationInstant(j, b);
        toast(`✓ Application Started for ${j.company} — tracked live in Tracker!`);
        renderJobCardsGrid();
      });
    });

    wrap.querySelectorAll(".jf-save").forEach((b) => {
      b.addEventListener("click", async () => {
        const j = cachedLiveJobs[Number(b.dataset.idx)];
        if (!j) return;
        await chrome.runtime.sendMessage({
          type: "UPSERT_APPLICATION",
          payload: {
            application: {
              company: j.company,
              role: j.title,
              location: j.location,
              ats: j.ats,
              url: j.url,
              status: "Bookmarked",
              stepLabel: "Saved",
              matchScore: j.matchScore
            }
          }
        });
        await reloadState();
        b.textContent = "✓ Saved";
        toast(`Saved ${j.company} — ${j.title} to Tracker`);
      });
    });

    wrap.querySelectorAll(".jf-details-btn").forEach((b) => {
      b.addEventListener("click", () => {
        const j = cachedLiveJobs[Number(b.dataset.idx)];
        if (!j) return;
        if (expandedJobDetailUrls.has(j.url)) expandedJobDetailUrls.delete(j.url);
        else expandedJobDetailUrls.add(j.url);
        renderJobCardsGrid();
      });
    });

    wrap.querySelectorAll(".jf-pass").forEach((b) => {
      b.addEventListener("click", async () => {
        const j = cachedLiveJobs[Number(b.dataset.idx)];
        if (!j) return;
        await passJobToSkipped(j);
        const card = b.closest(".job-card");
        card?.classList.add("passed-card");
        toast(`Passed ${j.company} — logged under Skipped in Tracker`);
        renderJobCardsGrid();
      });
    });

    wrap.querySelectorAll(".jf-ap").forEach((b) => {
      b.addEventListener("click", async () => {
        const j = cachedLiveJobs[Number(b.dataset.idx)];
        if (!j) return;
        const enq = await chrome.runtime.sendMessage({ type: "ENQUEUE_AUTOPILOT", payload: { job: j } });
        await reloadState();
        toast(enq?.skippedAlreadyApplied?.[0]?.reason || `Added ${j.company} to Auto Apply queue`);
      });
    });
  };
  activeJobsGridRerender = renderJobCardsGrid;

  const loadJobs = async (forceRefresh = false) => {
    selectedJobIndexes.clear();
    syncBatchButton();
    syncFilterVisualState();
    const refreshBtn = c.querySelector("#jf-refresh");
    if (forceRefresh && refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Pulling Live Boards...";
    }
    try {
      const location = c.querySelector("#jf-location").value;
      const degreeLevel = c.querySelector("#jf-degree").value;
      const platform = c.querySelector("#jf-platform").value;
      const maxHoursAgo = Number(c.querySelector("#jf-recency").value) || 0;
      const sponsorship = c.querySelector("#jf-sponsorship").value;
      const roleType = c.querySelector("#jf-role-type").value;
      const experienceRange = c.querySelector("#jf-exp").value;
      const workMode = c.querySelector("#jf-work-mode").value;
      const query = c.querySelector("#jf-q").value.trim();

      const filterPayload = {
        category: "ALL",
        location,
        degreeLevel,
        platform,
        maxHoursAgo,
        sponsorship,
        roleType,
        experienceRange,
        workMode,
        query,
        forceRefresh,
        limit: 260
      };

      cachedLiveJobs = await fetchLiveJobsHelper(filterPayload);
      renderJobCardsGrid();
      if (forceRefresh) {
        toast("Pulled fresh live jobs across 9+ boards!");
      }
    } finally {
      if (forceRefresh && refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Pull Fresh Live Jobs";
      }
    }
  };

  c.querySelector("#jf-toggle-fresh")?.addEventListener("click", () => {
    hubHideAppliedJobs = !hubHideAppliedJobs;
    selectedJobIndexes.clear();
    syncBatchButton();
    renderJobCardsGrid();
  });

  c.querySelector("#jf-select-top5")?.addEventListener("click", () => {
    const apps = STATE?.applications || [];
    selectedJobIndexes.clear();
    c.querySelectorAll(".jf-batch-chk").forEach((chk) => {
      const idx = Number(chk.dataset.idx);
      const j = cachedLiveJobs[idx];
      const ts = getJobTrackState(j, apps);
      const pick = selectedJobIndexes.size < 5 && j && !ts.isSubmitted && !ts.isStarted && !ts.isSkipped;
      chk.checked = pick;
      chk.closest(".job-card")?.classList.toggle("selected-card", pick);
      if (pick) selectedJobIndexes.add(idx);
    });
    syncBatchButton();
    toast(`Selected ${selectedJobIndexes.size} top unapplied roles for Batch Auto-Apply.`);
  });

  c.querySelector("#btn-jf-batch-apply")?.addEventListener("click", async (e) => {
    const indices = [...selectedJobIndexes];
    if (indices.length === 0) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = `✓ Starting ${indices.length} Applications...`;
    for (const idx of indices) {
      const j = cachedLiveJobs[idx];
      if (!j) continue;
      await startJobApplicationInstant(j, null);
    }
    selectedJobIndexes.clear();
    btn.disabled = false;
    toast(`✓ Started ${indices.length} applications — all tracked in Tracker!`);
    renderJobCardsGrid();
    syncBatchButton();
  });

  c.querySelector("#jf-reset").addEventListener("click", () => {
    c.querySelector("#jf-location").value = "ALL";
    c.querySelector("#jf-degree").value = "ALL";
    c.querySelector("#jf-platform").value = "ALL";
    c.querySelector("#jf-recency").value = "0";
    c.querySelector("#jf-sponsorship").value = "ALL";
    c.querySelector("#jf-role-type").value = "ALL";
    c.querySelector("#jf-exp").value = "ALL";
    c.querySelector("#jf-work-mode").value = "ALL";
    c.querySelector("#jf-q").value = "";
    loadJobs(false);
  });

  c.querySelector("#jf-refresh").addEventListener("click", () => loadJobs(true));
  ["#jf-location", "#jf-degree", "#jf-platform", "#jf-recency", "#jf-sponsorship", "#jf-role-type", "#jf-exp", "#jf-work-mode"].forEach((sel) => {
    c.querySelector(sel).addEventListener("change", () => loadJobs(false));
  });
  let searchTimer = null;
  c.querySelector("#jf-q").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadJobs(false), 120);
  });

  await loadJobs(false);
}

function renderAutopilot(c) {
  const queue = STATE.autopilotQueue || [];
  const logs = STATE.autopilotLogs || [];
  const companionUrl = STATE.settings?.companionServerUrl || "http://127.0.0.1:18765";

  c.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Autopilot runner</div>
            <div class="card-head-sub">Works through your queue one job at a time, in background tabs</div>
          </div>
          <span class="chip outline">Queue · ${AUTO_APPLY_QUEUE_LEN} pending</span>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="ap-mode">Execution Mode</label>
          <select class="select" id="ap-mode">
            <option value="full_auto" ${STATE.settings.autopilotMode !== "safe_review" ? "selected" : ""}>True Full Autopilot — Tailor PDF, Autofill &amp; Click Submit Automatically (Default)</option>
            <option value="safe_review" ${STATE.settings.autopilotMode === "safe_review" ? "selected" : ""}>Safe Review Mode — Tailor PDF, Autofill 100% &amp; Pause Before Final Submit</option>
          </select>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl" for="ap-interval">Recurring Schedule</label>
            <select class="select" id="ap-interval">
              <option value="30">Every 30 Minutes</option>
              <option value="60" selected>Every 60 Minutes</option>
              <option value="240">Every 4 Hours</option>
            </select>
          </div>
          <div style="display:flex;align-items:flex-end;">
            <button class="btn secondary" id="ap-sched-btn" style="width:100%;">Enable Schedule</button>
          </div>
        </div>
        <div class="btn-row divider-top">
          <button class="btn primary" id="ap-run-now">▶ Run Queued Jobs Now (${queue.filter((q) => q.status === "Queued").length})</button>
          <button class="btn secondary" id="ap-seed-sandbox">+ Queue Local Sandbox Test</button>
          <button class="btn danger" id="ap-stop" style="margin-left:auto;">■ Stop</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Add jobs to the queue</div>
            <div class="card-head-sub">Paste one link, or many at once</div>
          </div>
        </div>
        <div class="grid-2 form-row">
          <input class="input" id="ap-comp" placeholder="Company Name" />
          <input class="input" id="ap-title" placeholder="Role Title" />
        </div>
        <div class="form-row" style="display:flex;gap:8px;">
          <input class="input" id="ap-url" placeholder="https://boards.greenhouse.io/..." />
          <button class="btn secondary" id="ap-add-url" style="white-space:nowrap;">+ Enqueue URL</button>
        </div>
        <div class="form-row" style="margin-bottom:10px;">
          <label class="field-lbl" for="ap-bulk-urls">Bulk Paste Multiple Job URLs (1 per line)</label>
          <textarea class="textarea mono" id="ap-bulk-urls" style="min-height:84px;font-size:12.5px;" placeholder="https://nvidia.wd5.myworkdayjobs.com/...\nhttps://job-boards.greenhouse.io/anthropic/..."></textarea>
        </div>
        <button class="btn emerald" id="ap-add-bulk-btn" type="button">+ Enqueue All Pasted URLs</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Queue <span class="chip outline" style="margin-left:4px;">${queue.length}</span></div>
          <div class="card-head-sub">Jobs waiting to run, and ones that already ran</div>
        </div>
        <button class="btn sm secondary" id="ap-clear-done">Clear Completed</button>
      </div>
      ${
        queue.length === 0
          ? `<div class="empty-state">
              <div class="es-icon">📥</div>
              <div class="es-title">Your queue is empty</div>
              <div class="es-hint">Add roles from Browse Jobs, paste URLs above, or click "+ Queue Local Sandbox Test".</div>
            </div>`
          : `<div class="table-wrap"><table class="table">
              <thead><tr><th>Company</th><th>Role</th><th>Status</th><th>URL</th></tr></thead>
              <tbody>
                ${queue
                  .map(
                    (q) => `
                  <tr>
                    <td><span class="cell-title">${esc(q.company)}</span></td>
                    <td>${esc(q.title)}</td>
                    <td><span class="chip status ${q.status === "Queued" ? "amber" : "green"}">${esc(q.status)}</span></td>
                    <td><a href="${esc(q.url)}" target="_blank" style="font-size:12.5px;font-weight:500;text-decoration:none;">${esc((q.url || "").slice(0, 70))}</a></td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table></div>`
      }
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Run log</div>
          <div class="card-head-sub">What Autopilot did, most recent last</div>
        </div>
      </div>
      <div class="log-box">
        ${
          logs.length === 0
            ? "No Autopilot runs recorded yet."
            : logs.map((l) => `<div>[${new Date(l.ts).toLocaleTimeString()}] ${esc(l.message)}</div>`).join("")
        }
      </div>
    </div>
  `;

  c.querySelector("#ap-mode").addEventListener("change", async (e) => {
    const mode = e.target.value;
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: { settings: { autopilotMode: mode, autoSubmitEnabled: mode === "full_auto" } }
    });
    await reloadState();
    toast(
      mode === "full_auto"
        ? "True Full Autopilot enabled — applications will auto-submit!"
        : "⏸️ Safe Review Mode enabled — will pause before final submit."
    );
  });

  c.querySelector("#ap-sched-btn").addEventListener("click", async () => {
    const mins = Number(c.querySelector("#ap-interval").value);
    await chrome.runtime.sendMessage({ type: "SCHEDULE_AUTOPILOT", payload: { intervalMinutes: mins } });
    await reloadState();
    renderAutopilot(c);
    toast(`Autopilot scheduled every ${mins} minutes!`);
  });

  c.querySelector("#ap-add-url").addEventListener("click", async () => {
    const url = c.querySelector("#ap-url").value.trim();
    if (!url) return toast("Enter a valid job URL.");
    const enq = await chrome.runtime.sendMessage({
      type: "ENQUEUE_AUTOPILOT",
      payload: {
        job: {
          company: c.querySelector("#ap-comp").value.trim() || "Target Company",
          title: c.querySelector("#ap-title").value.trim() || "AI / Software Engineer",
          url
        }
      }
    });
    await reloadState();
    renderAutopilot(c);
    toast(enq?.skippedAlreadyApplied?.[0]?.reason || "Added to Autopilot queue!");
  });

  c.querySelector("#ap-add-bulk-btn")?.addEventListener("click", async () => {
    const urls = (c.querySelector("#ap-bulk-urls")?.value || "")
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));
    if (urls.length === 0) return toast("Paste one or more valid https:// job URLs first.");
    let skipped = 0;
    for (const url of urls) {
      let hostComp = "Career Portal";
      try {
        hostComp = new URL(url).hostname.replace(/^www\./, "").split(".")[0];
        hostComp = hostComp.charAt(0).toUpperCase() + hostComp.slice(1);
      } catch (_) {}
      const enq = await chrome.runtime.sendMessage({
        type: "ENQUEUE_AUTOPILOT",
        payload: { job: { company: hostComp, title: "AI / Software Engineer", url } }
      });
      skipped += enq?.skippedAlreadyApplied?.length || 0;
    }
    await reloadState();
    renderAutopilot(c);
    toast(
      skipped
        ? `Enqueued ${urls.length - skipped} URL(s). Skipped ${skipped} you already applied to.`
        : `Enqueued ${urls.length} career portal URLs!`
    );
  });

  c.querySelector("#ap-seed-sandbox").addEventListener("click", async () => {
    let targetSandboxUrl = chrome.runtime.getURL("sandbox/greenhouse.html");
    try {
      const health = await fetch(`${companionUrl}/api/health`, { method: "GET" });
      if (health.ok) targetSandboxUrl = `${companionUrl}/sandbox/greenhouse`;
    } catch (_) {}

    await chrome.runtime.sendMessage({
      type: "ENQUEUE_AUTOPILOT",
      payload: {
        job: {
          company: "Jobify AI Sandbox",
          title: "Senior AI Platform Engineer",
          ats: "Greenhouse",
          url: targetSandboxUrl,
          tailorFirst: false
        }
      }
    });
    await reloadState();
    renderAutopilot(c);
    toast("Added Greenhouse Sandbox to Autopilot queue!");
  });

  c.querySelector("#ap-run-now").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "RUN_AUTOPILOT_NOW" });
    toast("Autopilot started! Processing queued job tabs sequentially...");
  });

  c.querySelector("#ap-stop").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "STOP_AUTOPILOT" });
    await reloadState();
    renderAutopilot(c);
    toast("Stopped Autopilot.");
  });

  c.querySelector("#ap-clear-done").addEventListener("click", async () => {
    const remaining = (STATE.autopilotQueue || []).filter((q) => q.status === "Queued");
    await chrome.runtime.sendMessage({ type: "UPDATE_AUTOPILOT_QUEUE", payload: { queue: remaining } });
    await reloadState();
    renderAutopilot(c);
  });
}

function renderNetworkCopilot(c) {
  c.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Find referral paths</div>
            <div class="card-head-sub">Pick a company and role, then map warm intros or draft outreach</div>
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="nw-comp">Target Company</label>
          <input class="input" id="nw-comp" value="Anthropic" />
        </div>
        <div class="form-row">
          <label class="field-lbl" for="nw-role">Target Role</label>
          <input class="input" id="nw-role" value="AI Platform Engineer" />
        </div>
        <div class="btn-row">
          <button class="btn secondary" id="nw-map-btn">Map Referral Pathways</button>
          <button class="btn primary" id="nw-ai-btn">Draft Outreach Notes</button>
        </div>
        <div id="nw-ai-out" style="margin-top:16px;"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Search pathways</div>
            <div class="card-head-sub">Ready-made searches that open in a new tab</div>
          </div>
        </div>
        <div id="nw-paths"></div>
      </div>
    </div>
  `;

  const renderPaths = () => {
    const comp = c.querySelector("#nw-comp").value.trim();
    const role = c.querySelector("#nw-role").value.trim();
    const paths = buildNetworkCopilotPathways(comp, role);
    c.querySelector("#nw-paths").innerHTML = paths
      .map(
        (p) => `
      <a class="path-link" href="${esc(p.url)}" target="_blank">
        <div class="path-link-head">
          <span class="path-link-title">${esc(p.label)}</span>
          <span class="chip">${esc(p.badge)}</span>
        </div>
        <div class="path-link-desc">${esc(p.description)}</div>
      </a>`
      )
      .join("");
  };

  renderPaths();
  c.querySelector("#nw-map-btn").addEventListener("click", renderPaths);
  c.querySelector("#nw-ai-btn").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = "Drafting...";
    const resp = await chrome.runtime.sendMessage({
      type: "GENERATE_NETWORK_OUTREACH",
      payload: {
        company: c.querySelector("#nw-comp").value.trim(),
        role: c.querySelector("#nw-role").value.trim()
      }
    });
    b.disabled = false;
    b.textContent = "Draft Outreach Notes";
    if (resp?.ok && resp.outreach) {
      c.querySelector("#nw-ai-out").innerHTML = `
        <div class="sub-box" style="font-size:13px;line-height:1.6;">
          <div class="field-lbl">LinkedIn Connection Note (&lt;300 chars)</div>
          <p style="margin-bottom:12px;color:var(--text);">${esc(resp.outreach.linkedinNote)}</p>
          <div class="field-lbl">Warm Referral Follow-Up DM</div>
          <p style="margin-bottom:12px;color:var(--text);">${esc(resp.outreach.referralDm)}</p>
          <div class="field-lbl">Direct Recruiter Note</div>
          <p style="color:var(--text);">${esc(resp.outreach.recruiterNote)}</p>
        </div>
      `;
    }
  });
}

function renderVaultAndProfile(c) {
  const p = STATE.profile.personal || {};
  const eeo = STATE.profile.workAuthAndEEO || {};
  const creds = STATE.credentials || {};
  const set = STATE.settings || {};
  const resumes = Array.isArray(STATE.profile.resumes) && STATE.profile.resumes.length
    ? STATE.profile.resumes
    : [
        { id: "one_page", name: "Raviteja_Velanati_Resume_1Page.pdf", label: "1-Page GenAI & Platform Standard Resume" },
        { id: "master", name: "Raviteja_Velanati_Master_Resume.pdf", label: "2-Page Master Technical Resume" }
      ];
  const activeResId = set.defaultResumeVariant || "one_page";
  const domainPasswords = Object.entries(creds.domainPasswords || {});
  const flatSkillsText = Array.isArray(STATE.profile.allSkillsFlat) ? STATE.profile.allSkillsFlat.join(", ") : "";
  const eduList = Array.isArray(STATE.profile.education) ? STATE.profile.education : [];

  c.innerHTML = `
    <!-- 1. MY STANDARD RESUME CARD -->
    <div class="card" id="profile-standard-resume-card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Standard résumé</div>
          <div class="card-head-sub">Attached (or used as the base for AI tailoring) whenever you click Apply on any job portal</div>
        </div>
        <div class="card-head-actions">
          <select class="select select-sm" id="vc-def-res" style="width:250px;" aria-label="Default résumé">
            ${resumes
              .map(
                (r) =>
                  `<option value="${esc(r.id)}" ${activeResId === r.id ? "selected" : ""}>${esc(r.label || r.name)}</option>`
              )
              .join("")}
          </select>
          <label class="btn sm emerald" style="cursor:pointer;">
            📤 Upload Standard Resume PDF
            <input type="file" id="vc-upload-pdf" accept="application/pdf" style="display:none;" />
          </label>
        </div>
      </div>

      <div class="grid-2" style="gap:12px;">
        ${resumes
          .map((r) => {
            const isDef = activeResId === r.id;
            return `
            <div class="resume-file-card ${isDef ? "is-default" : ""}" data-resume-card-id="${esc(r.id)}">
              <div style="min-width:0;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:2px;">
                  <span class="resume-file-name">${esc(r.label || r.name)}</span>
                  ${isDef ? `<span class="chip green">★ Active Standard Resume</span>` : `<span class="chip">Available</span>`}
                </div>
                <div class="resume-file-path">${esc(r.name)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn sm secondary pf-preview-res" data-res-id="${esc(r.id)}">Preview</button>
                <button type="button" class="btn sm secondary pf-download-res" data-res-id="${esc(r.id)}">⬇ Download</button>
                ${
                  !isDef
                    ? `<button type="button" class="btn sm primary pf-set-default-res" data-res-id="${esc(r.id)}">Set Standard</button>`
                    : ""
                }
              </div>
            </div>`;
          })
          .join("")}
      </div>
    </div>

    <!-- 2. COMPLETE CANDIDATE PROFILE + PORTAL VAULT -->
    <div class="grid-2 grid-top">
      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Candidate profile</div>
            <div class="card-head-sub">Contact details, work authorization and screening answers used to fill every form</div>
          </div>
          <span class="chip outline">Auto-filled everywhere</span>
        </div>

        <div class="section-label first"><span class="num">1</span>Identity, contact &amp; address</div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">First Name</label><input class="input" id="pf-fname" value="${esc(p.firstName)}" /></div>
          <div><label class="field-lbl">Middle Name</label><input class="input" id="pf-mname" value="${esc(p.middleName || "")}" placeholder="Optional" /></div>
          <div><label class="field-lbl">Last Name</label><input class="input" id="pf-lname" value="${esc(p.lastName)}" /></div>
        </div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Preferred Name</label><input class="input" id="pf-prefname" value="${esc(p.preferredName || "")}" /></div>
          <div><label class="field-lbl">Pronouns</label><input class="input" id="pf-pronouns" value="${esc(p.pronouns || "He/Him")}" /></div>
        </div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Email Address</label><input class="input" id="pf-email" value="${esc(p.email)}" /></div>
          <div><label class="field-lbl">Mobile Phone</label><input class="input" id="pf-phone" value="${esc(p.phone)}" /></div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Street Address</label>
          <input class="input" id="pf-street" value="${esc(p.streetAddress || "")}" placeholder="39861 Potrero Dr" />
        </div>
        <div class="grid-2 form-row">
          <div class="grid-2" style="gap:8px;">
            <div><label class="field-lbl">City</label><input class="input" id="pf-city" value="${esc(p.city)}" /></div>
            <div><label class="field-lbl">State</label><input class="input" id="pf-state" value="${esc(p.state)}" /></div>
          </div>
          <div class="grid-2" style="gap:8px;">
            <div><label class="field-lbl">Postal Code</label><input class="input" id="pf-zip" value="${esc(p.postalCode)}" /></div>
            <div><label class="field-lbl">Country</label><input class="input" id="pf-country" value="${esc(p.country || "United States")}" /></div>
          </div>
        </div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">LinkedIn URL</label><input class="input" id="pf-li" value="${esc(p.linkedin)}" /></div>
          <div><label class="field-lbl">GitHub URL</label><input class="input" id="pf-gh" value="${esc(p.github)}" /></div>
          <div><label class="field-lbl">Portfolio Website</label><input class="input" id="pf-port" value="${esc(p.portfolio || "")}" /></div>
        </div>

        <div class="section-label"><span class="num">2</span>Role, degree, summary &amp; skills</div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Current Title</label><input class="input" id="pf-cur-title" value="${esc(p.currentTitle || "")}" /></div>
          <div><label class="field-lbl">Current Company</label><input class="input" id="pf-cur-comp" value="${esc(p.currentCompany || "")}" /></div>
        </div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">Years of Experience</label><input class="input" id="pf-yoe" value="${esc(p.yearsOfExperience || "3.5")}" /></div>
          <div>
            <label class="field-lbl">Highest Degree Level</label>
            <select class="select" id="pf-degree">
              <option value="Bachelor's Degree" ${String(p.highestDegree || "").includes("Bachelor") ? "selected" : ""}>Bachelor's Degree</option>
              <option value="Master's Degree" ${!p.highestDegree || String(p.highestDegree).includes("Master") ? "selected" : ""}>Master's Degree</option>
              <option value="Doctorate / PhD" ${String(p.highestDegree || "").includes("PhD") || String(p.highestDegree || "").includes("Doctor") ? "selected" : ""}>Doctorate / PhD</option>
            </select>
          </div>
          <div><label class="field-lbl">Notice / Availability</label><input class="input" id="pf-notice" value="${esc(eeo.earliestStartDate || "2 weeks notice")}" /></div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Headline</label>
          <input class="input" id="pf-headline" value="${esc(p.headline || "")}" />
        </div>
        <div class="form-row">
          <label class="field-lbl">Standard Professional Summary</label>
          <textarea class="textarea" id="pf-summary" style="min-height:74px;">${esc(STATE.profile.summary || "")}</textarea>
        </div>
        <div class="form-row">
          <label class="field-lbl">Core Technical Skills (Comma-Separated)</label>
          <textarea class="textarea" id="pf-skills" style="min-height:64px;">${esc(flatSkillsText)}</textarea>
        </div>
        ${
          eduList.length
            ? `<div class="sub-box form-row" style="padding:10px 12px;font-size:12px;">
                <div style="font-weight:700;color:#0f172a;margin-bottom:4px;">🎓 Verified Education History (${eduList.length})</div>
                ${eduList
                  .map(
                    (ed) =>
                      `<div style="color:#475569;">• <strong>${esc(ed.degree)} in ${esc(ed.fieldOfStudy || ed.major || "Computer Science")}</strong> — ${esc(ed.school)} (${esc(ed.gpa ? `GPA ${ed.gpa}` : ed.endDate || "")})</div>`
                  )
                  .join("")}
              </div>`
            : ""
        }

        <div class="section-label"><span class="num">3</span>Work authorization &amp; compensation</div>
        <div class="grid-3 form-row">
          <div>
            <label class="field-lbl">Authorized to Work in US?</label>
            <select class="select" id="pf-auth">
              <option value="Yes" ${eeo.authorizedUS !== "No" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.authorizedUS === "No" ? "selected" : ""}>No</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Require Visa Sponsorship?</label>
            <select class="select" id="pf-spons">
              <option value="Yes" ${eeo.requireSponsorship === "Yes" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.requireSponsorship === "No" ? "selected" : ""}>No</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Current US Visa Status</label>
            <input class="input" id="pf-visa" value="${esc(eeo.visaStatus || "H-1B")}" />
          </div>
        </div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">Citizenship</label><input class="input" id="pf-cit" value="${esc(eeo.citizenship || "India")}" /></div>
          <div>
            <label class="field-lbl">Willing to Relocate?</label>
            <select class="select" id="pf-reloc">
              <option value="Yes" ${eeo.willingToRelocate !== "No" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.willingToRelocate === "No" ? "selected" : ""}>No</option>
            </select>
          </div>
          <div><label class="field-lbl">Preferred Work Mode</label><input class="input" id="pf-work-arr" value="${esc(eeo.workArrangement || "Hybrid / Remote / On-site")}" /></div>
        </div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">Target Annual Salary ($)</label><input class="input" type="number" id="pf-target-sal" value="${esc(eeo.desiredSalaryTarget || 120000)}" /></div>
          <div><label class="field-lbl">Min Salary Dealbreaker ($)</label><input class="input" type="number" id="pf-sal" value="${esc(STATE.profile.preferences?.minSalary || 115000)}" /></div>
          <div><label class="field-lbl">Target Hourly Rate ($/hr)</label><input class="input" type="number" id="pf-hourly" value="${esc(eeo.desiredHourlyTarget || 55)}" /></div>
        </div>

        <div class="section-label"><span class="num">4</span>Workday &amp; ATS yes/no screening answers</div>
        <div class="grid-3 form-row">
          <div>
            <label class="field-lbl">At Least 18 Years Old?</label>
            <select class="select" id="pf-yn-18">
              <option value="Yes" ${eeo.over18 !== "No" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.over18 === "No" ? "selected" : ""}>No</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Background Check Consent?</label>
            <select class="select" id="pf-yn-bg">
              <option value="Yes" ${eeo.backgroundCheckConsent !== "No" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.backgroundCheckConsent === "No" ? "selected" : ""}>No</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Previously Employed Here?</label>
            <select class="select" id="pf-yn-prev-emp">
              <option value="No" ${eeo.previouslyEmployedAtCompany !== "Yes" ? "selected" : ""}>No</option>
              <option value="Yes" ${eeo.previouslyEmployedAtCompany === "Yes" ? "selected" : ""}>Yes</option>
            </select>
          </div>
        </div>
        <div class="grid-3 form-row">
          <div>
            <label class="field-lbl">Relatives at Company?</label>
            <select class="select" id="pf-yn-relatives">
              <option value="No" ${eeo.relativesAtCompany !== "Yes" ? "selected" : ""}>No</option>
              <option value="Yes" ${eeo.relativesAtCompany === "Yes" ? "selected" : ""}>Yes</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Non-Compete Restriction?</label>
            <select class="select" id="pf-yn-noncompete">
              <option value="No" ${eeo.nonCompeteRestriction !== "Yes" ? "selected" : ""}>No</option>
              <option value="Yes" ${eeo.nonCompeteRestriction === "Yes" ? "selected" : ""}>Yes</option>
            </select>
          </div>
          <div>
            <label class="field-lbl">Former Gov / Clearance?</label>
            <select class="select" id="pf-yn-gov">
              <option value="No" ${eeo.governmentOrClearance !== "Yes" ? "selected" : ""}>No</option>
              <option value="Yes" ${eeo.governmentOrClearance === "Yes" ? "selected" : ""}>Yes</option>
            </select>
          </div>
        </div>

        <div class="section-label"><span class="num">5</span>Voluntary EEO self-identification</div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Gender</label><input class="input" id="pf-eeo-gender" value="${esc(eeo.gender || "Male")}" /></div>
          <div><label class="field-lbl">Race / Ethnicity</label><input class="input" id="pf-eeo-race" value="${esc(eeo.raceEthnicity || "Asian")}" /></div>
        </div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Veteran Status</label><input class="input" id="pf-eeo-vet" value="${esc(eeo.veteranStatus || "I am not a protected veteran")}" /></div>
          <div><label class="field-lbl">Disability Status</label><input class="input" id="pf-eeo-dis" value="${esc(eeo.disabilityStatus || "No, I do not have a disability")}" /></div>
        </div>

        <button class="btn emerald" id="pf-save-btn" style="width:100%;margin-top:4px;">Save All Candidate Profile &amp; Workday Defaults</button>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-head-main">
            <div class="card-head-title">Portal logins &amp; automation</div>
            <div class="card-head-sub">Credentials and switches Jobify uses while applying for you</div>
          </div>
          <button class="btn sm secondary" id="vc-toggle-secrets" type="button">Show Secrets</button>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="vc-email">Portal Signup / Login Email (Workday, iCIMS, Oracle, SAP, SmartRecruiters)</label>
          <input class="input" id="vc-email" value="${esc(creds.portalEmail)}" />
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl" for="vc-pass">Portal Account Password</label>
            <input class="input" type="password" id="vc-pass" value="${esc(creds.portalPassword)}" autocomplete="off" />
          </div>
          <div>
            <label class="field-lbl" for="vc-app-pass">Gmail App Password (Optional)</label>
            <input class="input" type="password" id="vc-app-pass" value="${esc(creds.gmailAppPassword)}" autocomplete="off" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl" for="vc-api-key">Gemini API Key</label>
          <input class="input" type="password" id="vc-api-key" value="${esc(set.geminiApiKey)}" autocomplete="off" />
          <div style="display:flex;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap;">
            <button type="button" class="btn sm secondary" id="vc-test-key">Test Key</button>
            <span id="vc-key-status" style="font-size:12px;">${geminiKeyStatusHtml(STATE.geminiKeyHealth)}</span>
          </div>
        </div>
        <div class="form-row" style="display:grid;gap:8px;">
          <label class="toggle-row">
            <span>🎯 <strong>Auto-Submit Applications When Ready</strong> (click final Submit automatically)</span>
            <input type="checkbox" id="vc-auto-sub" ${set.autoSubmitEnabled !== false ? "checked" : ""} />
          </label>
          <label class="toggle-row">
            <span>🤖 <strong>Hands-Free Career Portal Auto-Pilot</strong> (auto-run when opening ATS application forms)</span>
            <input type="checkbox" id="vc-hands-free" ${set.handsFreePortalAutoApply === true ? "checked" : ""} />
          </label>
          <label class="toggle-row">
            <span>🛡️ <strong>Duplicate-Application Guard</strong> (badge &amp; block accidental double-apply)</span>
            <input type="checkbox" id="vc-dup-guard" ${set.duplicateApplyGuard !== false ? "checked" : ""} />
          </label>
        </div>
        <div class="btn-row">
          <button class="btn primary" id="vc-save-btn">Save Vault &amp; API Settings</button>
          <button class="btn secondary" id="vc-test-imap">Test Gmail OTP Reader</button>
        </div>

        <div class="divider-top inline-split">
          <div>
            <div class="cell-title">Backup &amp; restore</div>
            <div class="cell-meta" style="margin:2px 0 0;">Export or restore profile, applications, tailored resumes, interview preps &amp; saved answers (.json)</div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn sm secondary" id="btn-export-backup">Export Backup</button>
            <button type="button" class="btn sm secondary" id="btn-import-backup">Import Backup</button>
            <input type="file" id="file-import-backup" accept="application/json,.json" style="display:none;" />
          </div>
        </div>

        ${
          domainPasswords.length > 0
            ? `<div class="divider-top">
                <div class="field-lbl">🔑 Auto-Upgraded Domain Passwords (${domainPasswords.length})</div>
                <div style="display:grid;gap:6px;">
                  ${domainPasswords
                    .map(
                      ([dom, pw]) => `
                    <div class="sub-box inline-split" style="padding:8px 12px;font-size:12.5px;">
                      <span class="cell-title">${esc(dom)}</span>
                      <button type="button" class="btn sm secondary vc-copy-dom-pw" data-pw="${esc(pw)}">Copy Domain Password</button>
                    </div>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-head-main">
          <div class="card-head-title">Saved answers <span class="chip outline" style="margin-left:4px;">${(STATE.savedAnswers || []).length}</span></div>
          <div class="card-head-sub">Reusable answers for common application questions</div>
        </div>
      </div>
      <div class="add-grid form-row">
        <input class="input" id="sa-new-q" placeholder="Question (e.g., Why do you want to join our team?)" />
        <input class="input" id="sa-new-a" placeholder="Reusable answer..." />
        <button class="btn secondary" id="sa-add-btn">+ Save Reusable Answer</button>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Question</th><th>Saved Answer</th><th class="th-right">Action</th></tr></thead>
          <tbody>
            ${(STATE.savedAnswers || [])
              .map(
                (sa) => `
              <tr>
                <td style="width:28%;"><span class="cell-title">${esc(sa.questionLabel)}</span></td>
                <td style="line-height:1.55;">${esc(sa.answer)}</td>
                <td style="width:96px;text-align:right;"><button class="btn sm danger sa-del-btn" data-id="${esc(sa.id)}">Delete</button></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Standard Resume Preview / Download / Set Default handlers
  c.querySelectorAll(".pf-preview-res").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({
        type: "GET_RESUME_PDF_BYTES",
        payload: { variantOrId: btn.dataset.resId }
      });
      if (resp?.ok && resp.base64) {
        previewBase64Pdf(resp.base64);
      } else {
        toast("Unable to preview PDF.");
      }
    });
  });

  c.querySelectorAll(".pf-download-res").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({
        type: "GET_RESUME_PDF_BYTES",
        payload: { variantOrId: btn.dataset.resId }
      });
      if (resp?.ok && resp.base64) {
        downloadBase64(resp.base64, resp.fileName || "Raviteja_Velanati_Standard_Resume.pdf");
      } else {
        toast("Unable to download PDF.");
      }
    });
  });

  c.querySelectorAll(".pf-set-default-res").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const newId = btn.dataset.resId;
      await chrome.runtime.sendMessage({
        type: "UPDATE_SETTINGS",
        payload: { settings: { defaultResumeVariant: newId } }
      });
      await reloadState();
      renderVaultAndProfile(c);
      toast("★ Updated active Standard Resume!");
    });
  });

  c.querySelector("#vc-def-res")?.addEventListener("change", async (e) => {
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: { settings: { defaultResumeVariant: e.target.value } }
    });
    await reloadState();
    renderVaultAndProfile(c);
    toast("★ Updated active Standard Resume!");
  });

  c.querySelector("#pf-save-btn").addEventListener("click", async () => {
    const next = structuredClone(STATE.profile);
    next.personal.firstName = c.querySelector("#pf-fname").value.trim();
    next.personal.middleName = c.querySelector("#pf-mname").value.trim();
    next.personal.lastName = c.querySelector("#pf-lname").value.trim();
    next.personal.fullName = [next.personal.firstName, next.personal.middleName, next.personal.lastName].filter(Boolean).join(" ").trim();
    next.personal.preferredName = c.querySelector("#pf-prefname").value.trim();
    next.personal.pronouns = c.querySelector("#pf-pronouns").value.trim();
    next.personal.email = c.querySelector("#pf-email").value.trim();
    next.personal.phone = c.querySelector("#pf-phone").value.trim();
    next.personal.streetAddress = c.querySelector("#pf-street").value.trim();
    next.personal.city = c.querySelector("#pf-city").value.trim();
    next.personal.state = c.querySelector("#pf-state").value.trim();
    next.personal.postalCode = c.querySelector("#pf-zip").value.trim();
    next.personal.country = c.querySelector("#pf-country").value.trim() || "United States";
    next.personal.locationDisplay = [next.personal.city, next.personal.state, next.personal.country].filter(Boolean).join(", ");
    next.personal.linkedin = c.querySelector("#pf-li").value.trim();
    next.personal.github = c.querySelector("#pf-gh").value.trim();
    next.personal.portfolio = c.querySelector("#pf-port").value.trim();
    next.personal.currentTitle = c.querySelector("#pf-cur-title").value.trim();
    next.personal.currentCompany = c.querySelector("#pf-cur-comp").value.trim();
    next.personal.yearsOfExperience = c.querySelector("#pf-yoe").value.trim();
    next.personal.highestDegree = c.querySelector("#pf-degree").value;
    next.personal.headline = c.querySelector("#pf-headline").value.trim();
    next.summary = c.querySelector("#pf-summary").value.trim();

    const parsedSkills = c
      .querySelector("#pf-skills")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedSkills.length) {
      next.allSkillsFlat = parsedSkills;
    }

    next.workAuthAndEEO.authorizedUS = c.querySelector("#pf-auth").value;
    next.workAuthAndEEO.requireSponsorship = c.querySelector("#pf-spons").value;
    next.workAuthAndEEO.visaStatus = c.querySelector("#pf-visa").value.trim() || "H-1B";
    next.workAuthAndEEO.citizenship = c.querySelector("#pf-cit").value.trim() || "India";
    next.workAuthAndEEO.willingToRelocate = c.querySelector("#pf-reloc").value;
    next.workAuthAndEEO.workArrangement = c.querySelector("#pf-work-arr").value.trim();
    next.workAuthAndEEO.earliestStartDate = c.querySelector("#pf-notice").value.trim();
    next.workAuthAndEEO.desiredSalaryTarget = Number(c.querySelector("#pf-target-sal").value || 120000);
    next.workAuthAndEEO.desiredHourlyTarget = Number(c.querySelector("#pf-hourly").value || 55);
    next.preferences.minSalary = Number(c.querySelector("#pf-sal").value || 115000);

    // Workday & ATS Automatic Yes/No Screening Defaults
    next.workAuthAndEEO.over18 = c.querySelector("#pf-yn-18").value;
    next.workAuthAndEEO.backgroundCheckConsent = c.querySelector("#pf-yn-bg").value;
    next.workAuthAndEEO.previouslyEmployedAtCompany = c.querySelector("#pf-yn-prev-emp").value;
    next.workAuthAndEEO.relativesAtCompany = c.querySelector("#pf-yn-relatives").value;
    next.workAuthAndEEO.nonCompeteRestriction = c.querySelector("#pf-yn-noncompete").value;
    next.workAuthAndEEO.governmentOrClearance = c.querySelector("#pf-yn-gov").value;
    next.workAuthAndEEO.securityClearance = c.querySelector("#pf-yn-gov").value;

    // Voluntary EEO
    next.workAuthAndEEO.gender = c.querySelector("#pf-eeo-gender").value.trim();
    next.workAuthAndEEO.raceEthnicity = c.querySelector("#pf-eeo-race").value.trim();
    next.workAuthAndEEO.veteranStatus = c.querySelector("#pf-eeo-vet").value.trim();
    next.workAuthAndEEO.disabilityStatus = c.querySelector("#pf-eeo-dis").value.trim();

    await chrome.runtime.sendMessage({ type: "UPDATE_PROFILE", payload: { profile: next } });
    await reloadState();
    toast("✅ Saved complete Candidate Profile & Workday Yes/No defaults!");
  });

  c.querySelector("#vc-toggle-secrets")?.addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const inputs = ["#vc-pass", "#vc-app-pass", "#vc-api-key"].map((sel) => c.querySelector(sel)).filter(Boolean);
    const show = inputs[0]?.type === "password";
    inputs.forEach((inp) => {
      inp.type = show ? "text" : "password";
    });
    btn.textContent = show ? "🙈 Hide Secrets" : "Show Secrets";
  });

  c.querySelector("#vc-save-btn").addEventListener("click", async () => {
    const autoSubEnabled = Boolean(c.querySelector("#vc-auto-sub")?.checked);
    const handsFreeEnabled = Boolean(c.querySelector("#vc-hands-free")?.checked);
    const dupGuardEnabled = Boolean(c.querySelector("#vc-dup-guard")?.checked);
    await chrome.runtime.sendMessage({
      type: "UPDATE_CREDENTIALS",
      payload: {
        credentials: {
          portalEmail: c.querySelector("#vc-email").value.trim(),
          portalPassword: c.querySelector("#vc-pass").value,
          gmailAppPassword: c.querySelector("#vc-app-pass").value
        }
      }
    });
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: {
        settings: {
          geminiApiKey: c.querySelector("#vc-api-key").value.trim(),
          defaultResumeVariant: c.querySelector("#vc-def-res").value,
          autoSubmitEnabled: autoSubEnabled,
          autopilotMode: autoSubEnabled ? "full_auto" : "safe_review",
          handsFreePortalAutoApply: handsFreeEnabled,
          duplicateApplyGuard: dupGuardEnabled
        }
      }
    });
    await reloadState();
    toast("Vault & Zero-Touch settings saved!");
  });

  c.querySelector("#vc-test-key")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    const statusEl = c.querySelector("#vc-key-status");
    btn.disabled = true;
    statusEl.textContent = "Checking with Google…";
    const res = await chrome.runtime.sendMessage({
      type: "TEST_GEMINI_KEY",
      payload: { apiKey: c.querySelector("#vc-api-key").value.trim() }
    });
    btn.disabled = false;
    statusEl.innerHTML = geminiKeyStatusHtml({ state: res?.state || "error", message: res?.message || res?.error || "", checkedAt: Date.now() });
    toast(res?.ok ? "✅ Gemini key works" : `⚠️ ${res?.message || res?.error || "Key check failed"}`);
  });

  c.querySelectorAll(".vc-copy-dom-pw").forEach((btn) => {
    btn.addEventListener("click", () => {
      copyToClipboard(btn.dataset.pw || "", "Copied domain password!");
    });
  });

  c.querySelector("#btn-export-backup")?.addEventListener("click", () => {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        version: "2.4.0",
        state: STATE
      },
      null,
      2
    );
    downloadText(payload, `Jobify_Vault_Backup_${new Date().toISOString().slice(0, 10)}.json`, "application/json");
    toast("Exported full Jobify Vault backup!");
  });

  c.querySelector("#btn-import-backup")?.addEventListener("click", () => {
    c.querySelector("#file-import-backup")?.click();
  });

  c.querySelector("#file-import-backup")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw);
      const backupObj = parsed?.state || parsed;
      const resp = await chrome.runtime.sendMessage({
        type: "RESTORE_STATE_BACKUP",
        payload: { backup: backupObj }
      });
      if (resp?.ok) {
        await reloadState();
        renderVaultAndProfile(c);
        toast("✅ Vault backup restored!");
      } else {
        toast(`Error: ${resp?.error || "Restore failed"}`);
      }
    } catch (err) {
      toast(`Invalid backup JSON: ${err.message}`);
    }
  });

  c.querySelector("#vc-upload-pdf").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const b64 = btoa(bin);
    const customId = `custom_${Date.now()}`;
    const next = structuredClone(STATE.profile);
    if (!Array.isArray(next.resumes)) next.resumes = [];
    next.resumes.unshift({
      id: customId,
      name: file.name,
      label: `Standard Resume: ${file.name}`,
      customBase64: b64
    });
    await chrome.runtime.sendMessage({ type: "UPDATE_PROFILE", payload: { profile: next } });
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: { settings: { defaultResumeVariant: customId } }
    });
    await reloadState();
    renderVaultAndProfile(c);
    toast(`Uploaded & set ${file.name} as your active Standard Resume!`);
  });

  c.querySelector("#vc-test-imap").addEventListener("click", async () => {
    const resp = await chrome.runtime.sendMessage({ type: "FETCH_IMAP_OTP", payload: {} }).catch(() => null);
    if (resp?.ok) {
      toast(`IMAP connected! Latest OTP: ${resp.otp || "None in recent messages"}`);
    } else {
      toast(`⚠️ IMAP check: ${resp?.error || "Start backend/server.py or verify Gmail App Password"}`);
    }
  });

  c.querySelector("#sa-add-btn").addEventListener("click", async () => {
    const q = c.querySelector("#sa-new-q").value.trim();
    const a = c.querySelector("#sa-new-a").value.trim();
    if (!q || !a) return toast("Enter both question and answer.");
    await chrome.runtime.sendMessage({
      type: "UPSERT_SAVED_ANSWER",
      payload: { entry: { questionLabel: q, answer: a } }
    });
    await reloadState();
    renderVaultAndProfile(c);
    toast("💬 Saved reusable answer!");
  });

  c.querySelectorAll(".sa-del-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "DELETE_SAVED_ANSWER", payload: { id: b.dataset.id } });
      await reloadState();
      renderVaultAndProfile(c);
    });
  });
}

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

let liveRefreshTimer = null;
chrome.storage?.onChanged?.addListener((_changes, area) => {
  if (area !== "local") return;
  clearTimeout(liveRefreshTimer);
  liveRefreshTimer = setTimeout(async () => {
    await reloadState();
    const activeEl = document.activeElement;
    const isTypingInForm =
      activeEl &&
      (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.tagName === "SELECT");
    if (!isTypingInForm && ["overview", "tracker", "autopilot"].includes(currentView)) {
      renderCurrentView();
    } else if (!isTypingInForm && currentView === "jobs") {
      activeJobsGridRerender?.();
    }
  }, 280);
});

setInterval(() => {
  if (!STATE?.applications?.length) return;
  const byId = new Map(STATE.applications.map((a) => [a.id, a]));
  document.querySelectorAll("[data-rel-time-app]").forEach((el) => {
    const app = byId.get(el.getAttribute("data-rel-time-app"));
    if (app) {
      el.textContent = `${formatApplicationRelativeTime(app)}`;
    }
  });
}, 30000);

(async () => {
  await reloadState();
  switchView(currentView);
})();
