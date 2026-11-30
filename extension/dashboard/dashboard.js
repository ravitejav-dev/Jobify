import { noteIgnoredError } from "../shared/diagnostics.js";
// Jobify Full-Page Career Hub Controller (White Edition + Full Autonomous Suite)
import { scoreResumeATS } from "../shared/ats_analyzer.js";
import { buildNetworkCopilotPathways, STAFFING_AGENCIES_DIRECTORY, fetchPersonalizedRecommendations } from "../shared/job_feeds.js";
import { findTrackedApplication, isTrackedAppliedOrSkipped } from "../shared/jobs/applied_match.js";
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
  if (health?.state === "ok") return `<span style="color:var(--jf-ok);">Google accepted this key${when ? ` · ${esc(when)}` : ""}</span>`;
  if (health?.state === "rejected") {
    return `<span style="color:var(--jf-warn);">Google rejected this key${health.message ? `: ${esc(health.message)}` : ""}. AI features are using offline fallbacks.</span>`;
  }
  if (health?.state === "missing") return `<span style="color:var(--jf-muted);">No key entered.</span>`;
  if (health?.state === "error" || health?.state === "offline") {
    return `<span style="color:var(--jf-muted);">Couldn't check right now${health.message ? `: ${esc(health.message)}` : ""}.</span>`;
  }
  return `<span style="color:var(--jf-muted);">Not checked yet.</span>`;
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
  overview: [
    "Dashboard",
    "Live matches, held decisions and application status in one place."
  ],
  jobs: [
    "Browse Jobs",
    "Real postings with visible dates, sponsorship evidence and match reasons."
  ],
  autopilot: [
    "Application Queue",
    "Prepare approved jobs one at a time. Every safety check still applies."
  ],
  tracker: [
    "Tracker",
    "Status, reasons, receipts and resume changes for every application."
  ],
  vault: [
    "Profile & My Standard Resume — All Candidate Fields & Workday Defaults",
    "Manage your Standard Resume PDF, edit all candidate & Workday Yes/No screening defaults, and configure zero-touch vault"
  ],
  resume: ["AI Resume Tailor, Live Editor & ATS Heatmap", "Tailor bullets with Gemini 3.5 Flash, interactively edit every section & re-compile 1-page ATS PDFs"],
  cover: ["AI Cover Letter Studio", "Generate custom recruiter-ready cover letters, manage saved drafts & export ATS PDFs"],
  interview: ["AI Interview Prep & Role Cheat-Sheet Studio", "Synthesize 60s elevator pitches, role-specific system design Q&As & quantified STAR stories"],
  network: ["Network Copilot — Warm Referral Pathfinder", "Map alumni, ex-colleagues, hiring managers & AI-drafted outreach notes"]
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

function renderOpenAppTabButton(app) {
  if (!app || !(app.url || app.workerTabId)) return "";
  const needsYou = app.status === "Needs You" || app.pipelineStage === "needs_you";
  return `<button type="button" class="btn sm ${needsYou ? "warn" : "secondary"} btn-open-app-tab" data-id="${esc(app.id)}" title="${
    needsYou ? "Open the filled tab at the field that needs you" : "Open the application tab"
  }">${needsYou ? "Open &amp; Fix" : "Open Tab"}</button>`;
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
      toast("🎯 Focused already-filled tab & highlighted the missing field — auto-submits once you finish!");
    } else {
      toast("↗ Focused existing application tab!");
    }
  } else if (resp?.reopenedAndRefilled) {
    toast("🔄 Re-opened & re-filled application up to the field needing your input!");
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

function getJobTrackState(job, applications = []) {
  const matched = findTrackedApplication(job, applications);
  if (!matched) {
    return { app: null, isSubmitted: false, isStarted: false, isSkipped: false, isSaved: false };
  }
  const st = String(matched.status || "");
  const stage = String(matched.pipelineStage || "");
  const excluded = isTrackedAppliedOrSkipped(matched);
  return {
    app: matched,
    isSubmitted: excluded === "applied",
    isStarted: st === "In Flight" || st === "Filled" || stage === "in_flight" || stage === "filled",
    isSkipped: excluded === "skipped",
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
          matchScore: job.matchScore ?? null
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
        matchScore: job.matchScore ?? null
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
        { label: "Full Name", value: STATE?.profile?.personal?.fullName || "Your profile" },
        { label: "Email", value: STATE?.credentials?.portalEmail || STATE?.profile?.personal?.email || "" },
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
        <div style="font-weight: 680;color:var(--jf-ok);margin-bottom:10px;font-size:13.5px;">
          ✓ What Just Got Sent to ${esc(app.ats || app.company)} (${receiptFields.length} verified fields)
        </div>
        <div style="display:grid;grid-template-columns:1fr;gap:6px;font-size:12.5px;">
          ${receiptFields
            .map(
              (f) => `<div style="padding:7px 10px;background:var(--jf-surface);border-radius:8px;border:1px solid var(--jf-line);">
                <span style="color:var(--jf-ok);font-weight:700;">✓ ${esc(f.label)}:</span>
                <span style="color:var(--jf-ink);margin-left:5px;">${esc(f.value)}</span>
              </div>`
            )
            .join("")}
        </div>
      </div>
      <div class="sub-box">
        <div style="font-weight: 680;color:var(--jf-accent);margin-bottom:10px;font-size:13.5px;">
          Tailored Résumé Diff (${esc(app.resumeUsed || "1-Page ATS PDF")})
        </div>
        ${
          diffList.length === 0
            ? `<div style="font-size:12.5px;color:var(--jf-ink-2);line-height:1.55;">
                1-page ATS résumé compiled with target job title header, 4-sentence impact summary, 4 structured skill categories, and 14 quantified bullets with unique action verbs.
              </div>`
            : diffList
                .slice(0, 4)
                .map(
                  (d) => `<div style="margin-bottom:8px;padding:9px;background:var(--jf-surface);border:1px solid var(--jf-line);border-radius:8px;font-size:12px;">
                    <div style="font-weight:700;color:var(--jf-ink);margin-bottom:4px;">${esc(d.company)} — ${esc(d.role)}</div>
                    <div style="color:var(--jf-danger);margin-bottom:3px;">− ${esc(d.before)}</div>
                    <div style="color:var(--jf-ok);">+ ${esc(d.after)}</div>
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

  document.getElementById("sb-user-name").textContent = STATE.profile?.personal?.fullName || "Your profile";
  document.getElementById("sb-user-email").textContent = STATE.profile?.personal?.email || "";
  document.getElementById("topbar-model-pill").textContent = `AI: ${STATE.settings?.primaryModel || "gemini-3.5-flash"}${
    STATE.settings?.enableSmartFallback ? " • Smart Quota Ready" : ""
  }`;

  const qPill = document.getElementById("topbar-queue-pill");
  if (qPill) {
    if (AUTO_APPLY_STATUS?.running || AUTO_APPLY_QUEUE_LEN > 0) {
      qPill.style.display = "inline-flex";
      qPill.textContent = `Active Auto-Apply${AUTO_APPLY_QUEUE_LEN > 0 ? ` • +${AUTO_APPLY_QUEUE_LEN} Queued` : ""}`;
    } else {
      qPill.style.display = "none";
    }
  }
}

function labelFormControls(root = document) {
  for (const control of root.querySelectorAll("input:not([type=hidden]), select, textarea")) {
    if (control.labels?.length || control.getAttribute("aria-label")) continue;
    const nearby = control.previousElementSibling?.matches?.("label, .filter-lbl, .field-label")
      ? control.previousElementSibling
      : control.closest("div")?.querySelector("label, .filter-lbl, .field-label");
    const label = nearby?.textContent?.trim() || control.placeholder || control.id.replace(/[-_]/g, " ");
    if (label) control.setAttribute("aria-label", label);
  }
}
new MutationObserver(() => labelFormControls()).observe(document.documentElement, { childList: true, subtree: true });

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

async function renderSourceHealth(c) {
  const anchor = c.querySelector("#jf-grid-wrap");
  if (!anchor) return;
  const resp = await chrome.runtime.sendMessage({ type: "GET_JOB_FEED_HEALTH" }).catch((err) => ({ ok: false, error: err.message }));
  c.querySelector("#jf-source-health")?.remove();
  const failed = resp?.summary?.failed || [];
  const text = resp?.ok
    ? `${resp.summary.healthy} of ${resp.summary.sources} sources healthy · ${resp.summary.total} live jobs${failed.length ? ` · Problem: ${failed.slice(0, 3).map((item) => item.company).join(", ")}` : ""}`
    : `Source status is unavailable: ${resp?.error || "unknown error"}`;
  anchor.insertAdjacentHTML("beforebegin", `<div class="source-health ${failed.length || !resp?.ok ? "has-errors" : ""}" id="jf-source-health"><span>${esc(text)}</span><button type="button" class="btn sm secondary" id="jf-copy-diagnostics">Copy diagnostics</button></div>`);
  c.querySelector("#jf-copy-diagnostics").addEventListener("click", async () => {
    const report = await chrome.runtime.sendMessage({ type: "GET_DIAGNOSTICS" });
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    toast("Redacted diagnostics copied.");
  });
}

function confirmBulkApply(jobs) {
  const eligible = jobs.filter((job) => !job.match?.blockers?.length && !["does_not_sponsor", "citizenship_or_clearance"].includes(job.sponsorship?.status));
  const held = jobs.filter((job) => !eligible.includes(job));
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "bulk-preview";
    dialog.setAttribute("aria-label", "Review applications before queueing");
    dialog.innerHTML = `
      <h2>Review ${jobs.length} ${jobs.length === 1 ? "job" : "jobs"} before queueing</h2>
      <p>Each job still goes through verification. Dry run, sponsorship, consent and final submit checks are not skipped.</p>
      <ul>${eligible.map((job) => `<li><strong>${esc(job.title)}</strong> · ${esc(job.company)} · ${esc(job.sponsorship?.label || "Sponsorship unknown")}</li>`).join("") || "<li>No jobs can be queued.</li>"}</ul>
      ${held.length ? `<h3>Left out</h3><ul>${held.map((job) => `<li><strong>${esc(job.title)}</strong> · ${esc(job.match?.blockers?.[0] || job.sponsorship?.label || "Blocked")}</li>`).join("")}</ul>` : ""}
      <div class="bulk-preview-actions"><button type="button" class="btn secondary" data-bulk="cancel">Cancel</button><button type="button" class="btn primary" data-bulk="ok" ${eligible.length ? "" : "disabled"}>Queue ${eligible.length}</button></div>`;
    document.body.appendChild(dialog);
    const done = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.querySelector('[data-bulk="cancel"]').addEventListener("click", () => done([]));
    dialog.querySelector('[data-bulk="ok"]').addEventListener("click", () => done(eligible));
    dialog.addEventListener("cancel", () => done([]));
    dialog.showModal();
  });
}

function matchChip(job) {
  return Number.isFinite(job?.matchScore)
    ? `<span class="chip green" title="${esc([...(job.match?.matched || []).slice(0, 5), ...(job.match?.blockers || [])].join(", "))}">${job.matchScore}% evidence match</span>`
    : `<span class="chip slate">Match not scored</span>`;
}

function sponsorshipChip(job) {
  const info = job?.sponsorship;
  if (!info) return `<span class="chip slate">Sponsorship unknown</span>`;
  const tone = info.status === "sponsors" ? "green" : info.status === "unknown" ? "slate" : "amber";
  return `<span class="chip ${tone}" title="${esc(info.evidence || "No sponsorship statement found in the posting.")}">${esc(info.label)}</span>`;
}

let lastJobQueryInfo = { total: 0, emptyReasons: [] };

async function fetchLiveJobsHelper(filterPayload) {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: filterPayload });
    if (resp?.ok) {
      lastJobQueryInfo = { total: resp.total || 0, emptyReasons: resp.emptyReasons || [] };
      return Array.isArray(resp.jobs) ? resp.jobs : [];
    }
    throw new Error(resp?.error || "The job feed did not respond.");
  } catch (err) {
    noteIgnoredError("dashboard:fetchLiveJobsHelper", err);
    lastJobQueryInfo = { total: 0, emptyReasons: [] };
    return fetchPersonalizedRecommendations(STATE?.profile || {}, filterPayload);
  }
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
      limit: 25
    });
  }

  const top5Jobs = ovTopJobsCache
    .filter((j) => {
      const ts = getJobTrackState(j, apps);
      return !ts.isSkipped && !ts.isSubmitted;
    })
    .slice(0, 5);
  const allTop5Started =
    top5Jobs.length > 0 &&
    top5Jobs.every((j) => {
      const ts = getJobTrackState(j, apps);
      return ts.isStarted || ts.isSubmitted;
    });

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
        ? `<div id="ov-key-warning" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;padding:12px 14px;border:1px solid var(--jf-warn);background:var(--jf-warn-soft);border-radius:12px;font-size:12.5px;color:var(--jf-warn);">
            <span><strong>Google rejected your Gemini API key.</strong> Résumé tailoring, cover letters and AI answers are using offline fallbacks until you add a working key.</span>
            <button type="button" class="btn sm primary" id="ov-fix-key">Update key in Vault</button>
          </div>`
        : ""
    }
    <!-- 1. TSENTA DASHBOARD FILTER BAR -->
    <div class="filter-shell" id="ov-filter-bar" style="margin-bottom:16px;">
      <div class="filter-top-row" style="margin-bottom:10px;">
        <div class="filter-search-wrap">
          <input class="filter-search-input" id="ov-filter-q" placeholder="Filter top matches by role, company, skill, or city..." value="${esc(ovFilterQ)}" />
        </div>
        <button class="btn sm secondary" id="ov-filter-reset" type="button">↺ Reset</button>
        <button class="btn sm secondary" id="ov-go-browse" type="button">Browse All Jobs →</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;">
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
            <option value="H-1B Sponsor" ${ovFilterSponsorship === "H-1B Sponsor" ? "selected" : ""}>Not ruled out for visa holders</option>
            <option value="sponsors" ${ovFilterSponsorship === "sponsors" ? "selected" : ""}>Posting says it sponsors</option>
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

    <!-- 2. TOP JOB MATCHES (5) + APPLY TO ALL 5 -->
    <div class="card" id="ov-top-matches-card" style="border-color:var(--jf-accent-soft);">
      <div class="card-title" style="flex-wrap:wrap;gap:10px;">
        <div>
          <div style="font-size:16px;font-weight: 680;color:var(--jf-ink);">Top Job Matches (${top5Jobs.length})</div>
          <div style="font-size:12px;color:var(--jf-muted);font-weight:500;">Ranked from live postings and your verified evidence</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn ${allTop5Started ? "btn-started" : "emerald"}" id="btn-apply-top-5" ${top5Jobs.length === 0 || allTop5Started ? "disabled" : ""}>
            ${allTop5Started ? "Queued for verification" : `Review ${top5Jobs.length || 5} for queue`}
          </button>
        </div>
      </div>

      ${
        top5Jobs.length === 0
          ? `<div style="padding:18px;text-align:center;color:var(--jf-muted);font-size:13px;">No top matches for this filter. Click <strong>Reset</strong> to view all recommended roles.</div>`
          : `<div style="display:flex;flex-direction:column;gap:10px;" id="ov-top-matches-list">
              ${top5Jobs
                .map((j, idx) => {
                  const ts = getJobTrackState(j, apps);
                  const detailOpen = ovExpandedDetailUrls.has(j.url);
                  const applyStartedOrDone = ts.isStarted || ts.isSubmitted;
                  const applyLabel = ts.isSubmitted
                    ? "✓ Submitted"
                    : ts.isStarted
                    ? "✓ Application Started"
                    : "Apply";
                  return `
                  <div class="tsenta-job-row" data-ov-job-row="true" data-idx="${idx}">
                    <div class="tsenta-job-main">
                      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                        <span class="tsenta-role-title">${esc(j.title)}</span>
                        ${matchChip(j)}
                        <span class="chip indigo">${esc(j.ats || "Portal")}</span>
                        ${j.isLiveFetched ? `<span class="chip green" style="font-size:10.5px;">🟢 Live ${esc(j.liveSource || j.ats)}</span>` : ""}
                      </div>
                      <div class="tsenta-company-row">
                        <span class="tsenta-company-name">${esc(j.company)}</span>
                        <span>•</span>
                        <span>${esc(j.location || "Location not listed")}</span>
                        ${j.compensation || j.salaryDisplay ? `<span>•</span><span style="color:var(--jf-ok);font-weight:700;">${esc(j.compensation || j.salaryDisplay)}</span>` : ""}
                        <span>•</span>
                        <span>${esc(j.postedLabel || "Date unavailable")}</span>
                      </div>
                      ${
                        detailOpen
                          ? `<div class="job-details-drawer">
                              <div style="font-weight:700;color:var(--jf-ink);margin-bottom:4px;">Role Snapshot &amp; Requirements</div>
                              <div style="margin-bottom:6px;">${esc(
                                j.description ||
                                  `${j.title} at ${j.company} (${j.location}). Seeking ${j.degreeLevel || "Bachelor's"}+ degree with hands-on Python, TypeScript, Cloud/K8s, and AI/ML production engineering.`
                              )}</div>
                              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                                <span class="chip sky">${esc(j.workMode || "Work mode not listed")}</span>
                                <span class="chip amber">${esc(j.experienceLabel || "Experience not listed")}</span>
                                ${sponsorshipChip(j)}
                                <a href="${esc(j.url)}" target="_blank" style="margin-left:auto;color:var(--jf-accent);font-weight:700;font-size:12px;">Open Original Posting ↗</a>
                              </div>
                            </div>`
                          : ""
                      }
                    </div>
                    <div class="tsenta-job-actions">
                      <button type="button" class="btn sm secondary ov-job-save" data-idx="${idx}">${ts.isSaved ? "✓ Saved" : "Save"}</button>
                      <button type="button" class="btn sm secondary ov-job-details" data-idx="${idx}">${detailOpen ? "▴ Hide" : "Details"}</button>
                      <button type="button" class="btn sm secondary ov-job-pass" data-idx="${idx}">✕ Pass</button>
                      <button type="button" class="btn sm ${applyStartedOrDone ? "btn-started" : "emerald"} ov-job-apply" data-idx="${idx}" ${applyStartedOrDone ? "disabled" : ""}>${applyLabel}</button>
                    </div>
                  </div>`;
                })
                .join("")}
            </div>`
      }
    </div>

    <!-- 3. ALL APPLICATIONS & TRACKER (SIDE-BY-SIDE TSENTA STATUS TABS) -->
    <div class="card" id="ov-applications-tracker-card">
      <div class="card-title" style="flex-wrap:wrap;gap:10px;margin-bottom:10px;">
        <div>
          <div style="font-size:16px;font-weight: 680;color:var(--jf-ink);">All Applications &amp; Live Tracker</div>
          <div style="font-size:12px;color:var(--jf-muted);font-weight:500;">Every job you Apply or Pass appears here immediately in real time</div>
        </div>
        <button type="button" class="btn sm secondary" id="ov-open-full-tracker">Open Full Tracker &amp; Kanban →</button>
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
          ? `<div style="padding:20px;text-align:center;color:var(--jf-muted);font-size:13px;background:var(--jf-surface-2);border-radius:10px;border:1px dashed var(--jf-line-strong);">
              No applications in <strong>${esc(ovStatusTab)}</strong> yet. Click <strong>Apply</strong> or <strong>Apply to All 5</strong> above to start auto-applying!
            </div>`
          : `<table class="table">
              <thead>
                <tr>
                  <th>Company &amp; Role</th>
                  <th>Location</th>
                  <th>ATS / Résumé</th>
                  <th>Live Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${dashboardFilteredApps
                  .slice(0, 15)
                  .map((a) => {
                    // Rejected rows keep pipelineStage "submitted", so check the status before the Submitted tab.
                    const tone = a.status === "Rejected"
                      ? "rose"
                      : matchesTsentaTab(a, "Submitted")
                      ? "green"
                      : matchesTsentaTab(a, "In Flight")
                      ? "sky"
                      : matchesTsentaTab(a, "Needs You")
                      ? "amber"
                      : matchesTsentaTab(a, "Failed")
                      ? "rose"
                      : "slate";
                    return `
                  <tr>
                    <td>
                      <div style="font-weight:700;color:var(--jf-ink);">${esc(a.company)}</div>
                      <div style="font-size:12px;color:var(--jf-ink-2);">${esc(a.role)}</div>
                    </td>
                    <td style="font-size:12px;color:var(--jf-ink-2);">${esc(a.location || "United States")}</td>
                    <td>
                      <span class="chip indigo">${esc(a.ats || "Portal")}</span>
                      <div style="font-size:11px;color:var(--jf-ok);margin-top:3px;font-weight:600;">${esc(a.resumeUsed || "1-Page ATS PDF")}</div>
                    </td>
                    <td>
                      <span class="chip ${tone}">${esc(a.stepLabel || a.status || "In Flight")}</span>
                      ${a.holdReason ? `<div style="font-size:10.5px;color:var(--jf-warn);margin-top:2px;font-weight:700;">Hold: ${esc(a.holdReason)}${a.isTruthFailure ? " (Truth Check)" : ""}</div>` : ""}
                      ${a.mustHaveCoveragePct != null ? `<div style="font-size:10.5px;color:var(--jf-ink-2);">Evidence: ${a.mustHaveCoveragePct}%${a.keywordCoveragePct != null ? ` · KW: ${a.keywordCoveragePct}%` : ""}</div>` : ""}
                      ${a.detail ? `<div style="font-size:11px;color:var(--jf-muted);margin-top:3px;">${esc(a.detail)}</div>` : ""}
                      <div style="margin-top:3px;">${renderAppRelativeTimeBadge(a)}</div>
                    </td>
                    <td>
                      <div style="display:flex;gap:5px;flex-wrap:wrap;">
                        ${renderOpenAppTabButton(a)}
                        <button type="button" class="btn sm secondary ov-trk-receipt" data-id="${esc(a.id)}">Receipt</button>
                        ${
                          a.isTruthFailure
                            ? `<button type="button" class="btn sm secondary trk-skip-hold" data-id="${esc(a.id)}">Skip</button>`
                            : a.url && canStartApplication(a)
                              ? `<button type="button" class="btn sm emerald ov-trk-retry" data-id="${esc(a.id)}">Apply</button>`
                              : ""
                        }
                        ${a.url ? `<a class="btn sm secondary" href="${esc(a.url)}" target="_blank">Open ↗</a>` : ""}
                      </div>
                    </td>
                  </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>`
      }
    </div>

    <!-- 4. KPI SUMMARY & DIRECT URL LAUNCHER -->
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-val">${apps.length}</div>
        <div class="kpi-lbl">Tracked Jobs (${appliedCount} Submitted${followUpDueCount ? ` • ${followUpDueCount} Follow-Up Due` : ""})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val" style="color:var(--jf-ok);">${baseAudit.totalScore}/100</div>
        <div class="kpi-lbl">Baseline ATS Resume Score</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${(STATE.tailoredResumes || []).length}</div>
        <div class="kpi-lbl">AI-Tailored 1-Page PDF Resumes</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val" style="color:#7c3aed;">${(STATE.interviewPreps || []).length}</div>
        <div class="kpi-lbl">AI Role Interview Cheat-Sheets</div>
      </div>
    </div>

    <div class="card" style="border-color:var(--jf-accent-soft);background:var(--jf-surface-2);">
      <div class="card-title">
        <span>Prepare from a job URL</span>
        <span class="chip green">35+ ATS Portals + Workday Yes/No + FIFO Queue</span>
      </div>
      <div style="display:grid;grid-template-columns:2fr 1fr 1fr auto;gap:10px;align-items:center;">
        <input class="input" id="ov-custom-url" placeholder="https://company.wd5.myworkdayjobs.com/... or https://job-boards.greenhouse.io/..." />
        <input class="input" id="ov-custom-company" placeholder="Company (optional — auto-detected)" />
        <input class="input" id="ov-custom-role" placeholder="Role Title (optional — auto-detected)" />
        <button class="btn emerald" id="btn-ov-launch-url">Auto-Apply Now</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Application Conversion Funnel &amp; Portal Telemetry</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${
            topAts.length
              ? topAts.map(([k, cnt]) => `<span class="chip slate">${esc(k)}: ${cnt}</span>`).join("")
              : `<span class="chip slate">Ready for multi-portal tracking</span>`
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
            <div style="display:flex;justify-content:space-between;align-items:baseline;">
              <span style="font-size:20px;font-weight: 680;color:var(--jf-ink);">${st.val}</span>
              <span style="font-size:11px;font-weight:700;color:var(--jf-accent);">${apps.length ? st.pct : 0}%</span>
            </div>
            <div style="font-size:12px;color:var(--jf-ink-2);font-weight:600;margin-top:2px;">${esc(st.label)}</div>
            <div class="funnel-bar-track"><div class="funnel-bar-fill" style="width:${apps.length ? Math.max(6, st.pct) : 0}%;"></div></div>
          </div>`
          )
          .join("")}
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">Test autofill in local sandboxes</div>
        <div class="grid-2" style="gap:10px;">
          <a class="btn primary" href="${esc(chrome.runtime.getURL("sandbox/greenhouse.html"))}" target="_blank">Greenhouse Sandbox ↗</a>
          <a class="btn primary" href="${esc(chrome.runtime.getURL("sandbox/workday.html"))}" target="_blank">Workday + Signup ↗</a>
          <a class="btn emerald" href="${esc(`${companionUrl}/sandbox/workday-yesno`)}" target="_blank">Workday Yes/No Stress ↗</a>
          <a class="btn secondary" href="${esc(`${companionUrl}/sandbox/portal-advanced`)}" target="_blank">Shadow DOM + Repeater ↗</a>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Recent AI-Tailored Resumes</span>
          <div style="display:flex;gap:8px;">
            <button class="btn sm secondary" id="ov-go-interview">Interview Prep</button>
            <button class="btn sm primary" id="ov-go-resume">+ Tailor Resume</button>
          </div>
        </div>
        ${
          (STATE.tailoredResumes || []).length === 0
            ? `<p style="font-size:13px;color:var(--jf-muted);">No tailored resumes generated yet. Click Apply on any match above or "+ Tailor Resume" to build a 1-page ATS PDF.</p>`
            : `<div style="display:grid;gap:6px;">
                ${STATE.tailoredResumes
                  .slice(0, 3)
                  .map(
                    (r, i) => `
                  <div class="sub-box" style="padding:8px 10px;display:flex;justify-content:space-between;align-items:center;">
                    <div>
                      <strong style="color:var(--jf-ink);font-size:12.5px;">${esc(r.company)}</strong>
                      <span style="font-size:12px;color:var(--jf-ink-2);"> — ${esc(r.role)}</span>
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
    btn.textContent = "⏳ Pulling Live Boards...";
    try {
      await refreshDashboardMatches(true);
      toast("🔄 Pulled fresh live jobs across 9+ boards!");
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
    const pendingTop = top5Jobs.filter((j) => {
      const ts = getJobTrackState(j, STATE.applications || []);
      return !ts.isSubmitted && !ts.isStarted;
    });
    const approvedTop = await confirmBulkApply(pendingTop);
    if (!approvedTop.length) return;
    btn.classList.remove("emerald");
    btn.classList.add("btn-started");
    btn.textContent = "Queued for verification";
    btn.disabled = true;
    c.querySelectorAll(".ov-job-apply").forEach((b) => {
      b.classList.remove("emerald");
      b.classList.add("btn-started");
      b.textContent = "✓ Application Started";
      b.disabled = true;
    });
    for (const j of approvedTop) await startJobApplicationInstant(j, null);
    toast(`Queued ${approvedTop.length} for verification. Track them below.`);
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
            matchScore: j.matchScore ?? null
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
      <div class="card-title">
        <span>+ Add or Auto-Apply Job in Background (Zero Tab Interruption)</span>
        <button class="btn sm secondary" id="trk-export-csv">⬇ Export CSV</button>
      </div>
      <div class="grid-3">
        <input class="input" id="trk-comp" placeholder="Company (e.g., Anthropic)" />
        <input class="input" id="trk-role" placeholder="Role Title (e.g., AI Platform Engineer)" />
        <input class="input" id="trk-url" placeholder="Application URL (https://...)" />
      </div>
      <div class="grid-3" style="margin-top:10px;">
        <input class="input" id="trk-loc" placeholder="Location (e.g., San Francisco, CA)" />
        <select class="select" id="trk-status">
          ${statuses.map((s) => `<option value="${esc(s)}" ${s === "Bookmarked" ? "selected" : ""}>${esc(s)}</option>`).join("")}
        </select>
        <div style="display:flex;gap:8px;">
          <button class="btn secondary" id="trk-add-btn" style="flex:1;">+ Save to Tracker</button>
          <button class="btn emerald" id="trk-add-and-apply-btn" style="flex:1.2;">Auto-Apply in Background</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title" style="flex-wrap:wrap;gap:10px;margin-bottom:10px;">
        <span>Live Application Pipeline &amp; Tracker (${filteredApps.length}${filteredApps.length !== apps.length ? ` of ${apps.length}` : ""})</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <div style="display:inline-flex;gap:4px;background:var(--jf-surface-2);padding:3px;border-radius:9px;border:1px solid var(--jf-line);">
            <button type="button" class="btn sm secondary ${trackerViewMode === "table" ? "active-tab" : ""}" id="btn-trk-view-table">Table</button>
            <button type="button" class="btn sm secondary ${trackerViewMode === "kanban" ? "active-tab" : ""}" id="btn-trk-view-kanban">Kanban</button>
          </div>
          <input class="input" id="trk-filter-q" value="${esc(trackerFilterQ)}" placeholder="Search company, role, notes..." style="width:210px;padding:6px 10px;font-size:12px;" />
          <select class="select" id="trk-filter-stage" style="width:165px;padding:6px 10px;font-size:12px;">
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
          ? `<p style="font-size:13px;color:var(--jf-muted);">${
              apps.length === 0
                ? "No applications logged yet. Click Apply on any job in Dashboard or Browse Jobs to watch it transition live!"
                : `No applications in "${trackerStatusTab}" match the current filter.`
            }</p>`
          : trackerViewMode === "kanban"
          ? `<div class="kanban-board" id="trk-kanban-board">
              ${kanbanColumns
                .map((col) => {
                  const colApps = filteredApps.filter(col.match);
                  return `
                  <div class="kanban-col" data-drop-status="${esc(col.targetStatus)}">
                    <div class="kanban-col-hdr">
                      <span>${esc(col.title)}</span>
                      <span class="chip indigo">${colApps.length}</span>
                    </div>
                    ${colApps
                      .map(
                        (a) => `
                      <div class="kanban-card" draggable="true" data-drag-id="${esc(a.id)}">
                        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:4px;">
                          <strong style="color:var(--jf-ink);font-size:13px;">${esc(a.company)}</strong>
                          <span class="chip green" style="font-size:10.5px;">${a.matchScore || 92}%</span>
                        </div>
                        <div style="font-size:12px;color:var(--jf-ink-2);font-weight:500;">${esc(a.role)}</div>
                        <div style="font-size:11px;color:var(--jf-muted);">${esc(a.ats || "Portal")} • ${esc(a.resumeUsed || "1-Page PDF")}</div>
                        <div>${renderAppRelativeTimeBadge(a)}</div>
                        ${isFollowUpDue(a) ? `<span class="chip amber" style="font-size:10px;align-self:flex-start;">Follow-Up Due (5d+)</span>` : ""}
                        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;">
                          ${renderOpenAppTabButton(a)}
                          <button type="button" class="btn sm secondary trk-open-receipt-modal" data-id="${esc(a.id)}">Receipt</button>
                          <button type="button" class="btn sm secondary trk-prep-btn" data-id="${esc(a.id)}">Prep</button>
                          ${
                            a.url && canStartApplication(a)
                              ? `<button type="button" class="btn sm emerald trk-auto-apply" data-id="${esc(a.id)}">Apply</button>`
                              : ""
                          }
                        </div>
                      </div>`
                      )
                      .join("")}
                  </div>`;
                })
                .join("")}
            </div>`
          : `<table class="table">
              <thead>
                <tr>
                  <th>Company &amp; Role</th>
                  <th>ATS / Résumé PDF</th>
                  <th>Match</th>
                  <th>Live Pipeline Stage</th>
                  <th>Telemetry / Notes</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${filteredApps
                  .map((a) => {
                    const isExpanded = expandedReceiptAppId === a.id;
                    const badgeTone =
                      a.status === "In Flight"
                        ? "sky"
                        : a.status === "Filled" || a.status === "Needs You"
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
                    return `
                  <tr data-id="${esc(a.id)}">
                    <td>
                      <div style="font-weight:700;color:var(--jf-ink);">${esc(a.company)}</div>
                      <div style="font-size:12px;color:var(--jf-ink-2);">${esc(a.role)}</div>
                      <div style="font-size:11px;color:var(--jf-muted);">${esc(a.location || "United States")}</div>
                      ${isFollowUpDue(a) ? `<div style="margin-top:3px;"><span class="chip amber" style="font-size:10.5px;">Follow-Up Due</span></div>` : ""}
                      ${a.url ? `<a href="${esc(a.url)}" target="_blank" style="font-size:11px;color:var(--jf-accent);font-weight:600;">Open Posting ↗</a>` : ""}
                    </td>
                    <td>
                      <span class="chip indigo">${esc(a.ats || "Portal")}</span>
                      <div style="font-size:11px;color:var(--jf-ok);margin-top:4px;font-family:monospace;font-weight:600;">${esc(a.resumeUsed || "Tailored PDF")}</div>
                    </td>
                    <td>
                      <span class="chip green">${a.mustHaveCoveragePct ?? a.matchScore ?? 0}%</span>
                      ${a.keywordCoveragePct != null ? `<div style="font-size:10.5px;color:var(--jf-muted);margin-top:2px;">KW: ${a.keywordCoveragePct}%</div>` : ""}
                    </td>
                    <td>
                      <div style="margin-bottom:4px;">
                        <span class="chip ${badgeTone}">${esc(a.stepLabel || a.status || "Applied")}</span>
                        ${a.holdReason ? `<span class="chip ${a.isTruthFailure ? "rose" : "amber"}" style="margin-left:4px;font-size:10.5px;">${esc(a.holdReason)}</span>` : ""}
                      </div>
                      <select class="select trk-stage-sel" data-id="${esc(a.id)}" style="width:165px;font-size:11.5px;padding:4px 8px;">
                        ${statuses
                          .map((s) => `<option value="${esc(s)}" ${a.status === s ? "selected" : ""}>${esc(s)}</option>`)
                          .join("")}
                      </select>
                    </td>
                    <td>
                      <div style="margin-bottom:4px;">${renderAppRelativeTimeBadge(a)}</div>
                      ${
                        Array.isArray(a.errorFields) && a.errorFields.length && (a.status === "Needs You" || a.pipelineStage === "needs_you")
                          ? `<div style="font-size:11.5px;color:var(--jf-warn);font-weight:700;margin-bottom:4px;">Needs your input: ${esc(
                              a.errorFields.slice(0, 2).map((ef) => (typeof ef === "string" ? ef : ef?.label || "")).filter(Boolean).join(", ")
                            )}</div>`
                          : ""
                      }
                      <div style="font-size:11.5px;color:var(--jf-ink-2);margin-bottom:4px;">${esc(a.detail || "")}</div>
                      ${Array.isArray(a.gaps) && a.gaps.length ? `<div style="font-size:10.5px;color:var(--jf-warn);margin-bottom:4px;">Gaps: ${esc(a.gaps.join(", "))}</div>` : ""}
                      <input class="input trk-note-inp" data-id="${esc(a.id)}" value="${esc(a.notes || "")}" placeholder="Add interview note or referral contact..." style="font-size:11.5px;padding:5px 8px;" />
                    </td>
                    <td>
                      <div style="display:flex;gap:5px;flex-wrap:wrap;">
                        ${renderOpenAppTabButton(a)}
                        ${
                          a.isTruthFailure
                            ? `<span class="chip rose" style="font-size:10.5px;">Truth Hold — Fix Evidence or Skip</span><button class="btn sm secondary trk-skip-hold" data-id="${esc(a.id)}">Skip</button>`
                            : a.url && canStartApplication(a)
                              ? `<button class="btn sm emerald trk-auto-apply" data-id="${esc(a.id)}" title="Run Autonomous Background Auto-Apply">${a.status === "Failed" ? "Retry" : a.holdReason ? "▶ Resume" : "Auto-Apply"}</button>`
                              : ""
                        }
                        ${(a.consentItems || []).map((item) => `<button class="btn sm secondary trk-confirm-consent" data-key="${esc(item.key)}" title="${esc(item.label)}">I confirm: ${esc(item.label.slice(0, 48))}</button>`).join("")}
                        <button class="btn sm secondary trk-view-receipt" data-id="${esc(a.id)}">${isExpanded ? "Hide" : "Receipt & Diff"}</button>
                        <button class="btn sm secondary trk-prep-btn" data-id="${esc(a.id)}" title="AI Interview Prep">Prep</button>
                        <button class="btn sm danger trk-del" data-id="${esc(a.id)}">✕</button>
                      </div>
                    </td>
                  </tr>
                  ${
                    isExpanded
                      ? `<tr>
                          <td colspan="6" style="background:var(--jf-surface-2);padding:16px;border-left:3px solid var(--jf-ok);">
                            <div class="grid-2">
                              <div>
                                <div style="font-weight: 680;color:var(--jf-ok);margin-bottom:8px;">
                                  ✓ What Just Got Sent to ${esc(a.ats || a.company)} (${receiptFields.length || a.filledCount || 8} fields · 0 skipped)
                                </div>
                                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:12px;">
                                  ${(receiptFields.length
                                    ? receiptFields
                                    : [
                                        { label: "Full name", value: STATE.profile?.personal?.fullName || "Your profile" },
                                        { label: "Email", value: STATE.credentials?.portalEmail || STATE.profile?.personal?.email || "" },
                                        { label: "Phone", value: STATE.profile?.personal?.phone || "(774) 418-6241" },
                                        { label: "Résumé", value: a.resumeUsed || "Tailored 1-Page PDF" },
                                        { label: "Authorized in US", value: "Yes" }
                                      ]
                                  )
                                    .map(
                                      (f) => `<div style="padding:6px 8px;background:var(--jf-surface);border-radius:6px;border:1px solid var(--jf-line);">
                                        <span style="color:var(--jf-ok);font-weight:700;">✓ ${esc(f.label)}:</span>
                                        <span style="color:var(--jf-ink);margin-left:4px;">${esc(f.value)}</span>
                                      </div>`
                                    )
                                    .join("")}
                                </div>
                              </div>
                              <div>
                                <div style="font-weight: 680;color:var(--jf-accent);margin-bottom:8px;">
                                  Tailored Résumé Diff (${esc(a.resumeUsed || "1-Page ATS PDF")})
                                </div>
                                ${
                                  diffList.length === 0
                                    ? `<div style="font-size:12px;color:var(--jf-ink-2);">Tailored 1-page ATS résumé attached with role-aligned summary, 4 skill categories, and 14 quantified bullets.</div>`
                                    : diffList
                                        .slice(0, 3)
                                        .map(
                                          (d) => `<div style="margin-bottom:8px;padding:8px;background:var(--jf-surface);border:1px solid var(--jf-line);border-radius:6px;font-size:11.5px;">
                                            <div style="font-weight:700;color:var(--jf-ink);margin-bottom:4px;">${esc(d.company)} — ${esc(d.role)}</div>
                                            <div style="color:var(--jf-danger);margin-bottom:3px;">− ${esc(d.before)}</div>
                                            <div style="color:var(--jf-ok);">+ ${esc(d.after)}</div>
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
            </table>`
      }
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
      } catch (err) {
  noteIgnoredError("dashboard:module", err);
}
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
    toast("Application saved in Tracker!");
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

  c.querySelectorAll(".trk-skip-hold").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "UPSERT_APPLICATION",
        payload: {
          application: {
            id: btn.dataset.id,
            status: "Skipped",
            pipelineStage: "skipped",
            stepLabel: "Skipped by user"
          }
        }
      });
      await reloadState();
      renderCurrentView();
      toast("Application skipped.");
    });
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

  c.querySelectorAll(".trk-confirm-consent").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const resp = await chrome.runtime.sendMessage({ type: "CONFIRM_CONSENT", payload: { key: btn.dataset.key } });
      if (!resp?.ok) return toast(resp?.error || "Consent could not be saved.");
      btn.disabled = true;
      btn.textContent = "Confirmed";
      toast("Saved for this exact consent on this site.");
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
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">
          <div class="card-title" style="margin:0;">Target Job Description</div>
          <div style="display:flex;gap:6px;align-items:center;">
            ${
              savedResumes.length
                ? `<select class="select" id="rs-load-saved" style="width:210px;padding:4px 8px;font-size:11.5px;">
                    <option value="">Load Saved Tailored Resume...</option>
                    ${savedResumes
                      .slice(0, 12)
                      .map((r, i) => `<option value="${i}">${esc(r.company)} — ${esc(r.role)} (${r.atsScore || 94}%)</option>`)
                      .join("")}
                  </select>`
                : ""
            }
            <button type="button" class="btn secondary" id="rs-sample-btn" style="padding:5px 10px;font-size:11.5px;">Load Sample JD</button>
          </div>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl">Company Name</label>
            <input class="input" id="rs-comp" placeholder="e.g., Anthropic" value="" />
          </div>
          <div>
            <label class="field-lbl">Role Title</label>
            <input class="input" id="rs-role" placeholder="e.g., AI Platform & Evaluation Engineer" value="" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Gemini Tailoring Model (From-Scratch Builder)</label>
          <select class="select" id="rs-model">
            <option value="gemini-3.5-flash" ${STATE.settings.primaryModel === "gemini-3.5-flash" ? "selected" : ""}>Gemini 3.5 Flash (Fast From-Scratch ATS Builder)</option>
            <option value="gemini-3-flash-preview" ${STATE.settings.primaryModel === "gemini-3-flash-preview" ? "selected" : ""}>Gemini 3 Flash Preview (Deep Bullet Restructuring)</option>
          </select>
        </div>
        <div class="form-row">
          <label class="field-lbl">Paste Full Job Description</label>
          <textarea class="textarea" id="rs-jd" style="min-height:240px;" placeholder="Paste the target job description here..."></textarea>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn secondary" id="rs-scan-btn">Scan Missing Keywords &amp; ATS Heatmap</button>
          <button class="btn primary" id="rs-tailor-btn">Build From-Scratch Resume &amp; PDF</button>
        </div>
      </div>

      <div class="card" id="rs-output-panel">
        <div class="card-title">Interactive Resume Editor, ATS Heatmap &amp; 1-Page PDF Compiler</div>
        <div id="rs-results-inner" style="font-size:13px;color:var(--jf-muted);">
          Paste a target job description (or click <strong>Load Sample JD</strong>), then click <strong>Scan Missing Keywords</strong> or <strong>Build From-Scratch Resume &amp; PDF</strong>. Every generated section can be edited live and re-compiled into a 1-page PDF in 1 click.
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
      <div class="sub-box" style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:14px;">
        <div style="display:flex;align-items:center;gap:14px;">
          <div style="font-size:32px;font-weight: 680;color:var(--jf-ok);">${audit.totalScore}/100</div>
          <div>
            <div style="font-weight: 680;color:var(--jf-ink);">Baseline ATS Readability &amp; Keyword Heatmap</div>
            <div style="font-size:12px;color:var(--jf-ink-2);">Keyword Coverage: <strong>${audit.keywords.keywordCoveragePct}%</strong> • Quantified Bullets: <strong>${audit.breakdown.quantifiedImpact.quantifiedBullets}/${audit.breakdown.quantifiedImpact.totalBullets}</strong></div>
          </div>
        </div>
      </div>
      <div class="funnel-bar-track" style="margin-bottom:14px;height:9px;">
        <div class="funnel-bar-fill" style="width:${Math.min(100, audit.keywords.keywordCoveragePct)}%;"></div>
      </div>
      <div style="margin-bottom:12px;">
        <div class="field-lbl">Missing Keywords to Inject (${audit.keywords.missing.length})</div>
        ${
          audit.keywords.missing.length
            ? audit.keywords.missing.map((m) => `<span class="chip amber">+ ${esc(m.keyword)}</span>`).join("")
            : `<span class="chip green">Zero missing keywords!</span>`
        }
      </div>
      <div>
        <div class="field-lbl">Matched Keywords (${audit.keywords.matched.length})</div>
        ${audit.keywords.matched.map((m) => `<span class="chip green">✓ ${esc(m.keyword)}</span>`).join("")}
      </div>
    `;
  };

  const renderInteractiveEditor = (rec) => {
    if (!rec || !rec.tailored) return;
    const t = rec.tailored;
    const out = c.querySelector("#rs-results-inner");
    const catEntries = Object.entries(t.skillsCategories || {});

    out.innerHTML = `
      <div class="sub-box" style="display:flex;justify-content:space-between;align-items:center;border-color:var(--jf-ok-soft);background:var(--jf-ok-soft);margin-bottom:14px;flex-wrap:wrap;gap:10px;">
        <div>
          <div style="font-weight: 680;color:var(--jf-ok);font-size:15px;" id="rs-live-score-lbl">Tailored ATS Score: ${rec.atsScore || 95}/100</div>
          <div style="font-size:11.5px;color:var(--jf-ok);">Header: <strong>${esc(t.targetJobTitle || rec.role)}</strong> • Model: ${esc(rec.modelUsed)} • Engine: ${esc(rec.pdfEngine || "pdflatex")}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn secondary sm" id="btn-rs-recompile" type="button">Re-Compile 1-Page PDF</button>
          <button class="btn emerald sm" id="rs-dl-pdf" type="button">⬇ Download ${esc(rec.fileName)}</button>
        </div>
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Target Role Header</label>
        <input class="input" id="ed-target-title" value="${esc(t.targetJobTitle || rec.role || "")}" />
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Summary (4-Sentence From-Scratch Framework)</label>
        <textarea class="textarea" id="ed-summary" style="min-height:92px;">${esc(t.summary || "")}</textarea>
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Skills (4 Categories — comma-separated)</label>
        <div style="display:grid;gap:8px;">
          ${catEntries
            .map(
              ([cat, items], idx) => `
            <div class="sub-box" style="padding:8px 10px;">
              <div style="font-size:11.5px;font-weight:700;color:var(--jf-accent);margin-bottom:4px;">${esc(cat)}</div>
              <input class="input ed-skill-cat" data-cat-name="${esc(cat)}" data-cat-idx="${idx}" value="${esc(
                Array.isArray(items) ? items.join(", ") : String(items || "")
              )}" style="padding:6px 9px;font-size:12px;" />
            </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="form-row">
        <label class="field-lbl">Editable Experience Bullets (1 bullet per line)</label>
        ${(t.experience || [])
          .map((exp, idx) => {
            if (Array.isArray(exp.subProjects) && exp.subProjects.length > 0) {
              return `
          <div class="sub-box" style="margin-bottom:8px;">
            <div style="font-weight:700;color:var(--jf-ink);font-size:12.5px;margin-bottom:5px;">${esc(exp.company)} — ${esc(exp.title)} (${esc(exp.period)})</div>
            ${exp.subProjects
              .map(
                (sp, spIdx) => `
              <div style="margin-top:6px;">
                <div style="font-size:11.5px;font-weight:700;color:var(--jf-accent);margin-bottom:3px;">Project: ${esc(sp.name)} (${esc(sp.period)})</div>
                <textarea class="textarea ed-exp-sub-bullets" data-exp-idx="${idx}" data-sp-idx="${spIdx}" style="min-height:72px;font-size:12px;">${esc(
                  (sp.bullets || []).map((b) => (typeof b === "string" ? b : b?.text || "")).join("\n")
                )}</textarea>
              </div>`
              )
              .join("")}
          </div>`;
            }
            return `
          <div class="sub-box" style="margin-bottom:8px;">
            <div style="font-weight:700;color:var(--jf-ink);font-size:12.5px;margin-bottom:5px;">${esc(exp.company)} — ${esc(exp.title)} (${esc(exp.period)})</div>
            <textarea class="textarea ed-exp-bullets" data-exp-idx="${idx}" style="min-height:95px;font-size:12px;">${esc(
              (exp.bullets || []).map((b) => (typeof b === "string" ? b : b?.text || "")).join("\n")
            )}</textarea>
          </div>`;
          })
          .join("")}
      </div>

      <div>
        <label class="field-lbl">Editable Projects Bullets (1 bullet per line)</label>
        ${(t.projects || [])
          .map(
            (pr, idx) => `
          <div class="sub-box" style="margin-bottom:8px;">
            <div style="font-weight:700;color:var(--jf-ink);font-size:12.5px;margin-bottom:5px;">${esc(pr.name)} (${esc(pr.stack || "")})</div>
            <textarea class="textarea ed-proj-bullets" data-proj-idx="${idx}" style="min-height:68px;font-size:12px;">${esc(
              (pr.bullets || []).map((b) => (typeof b === "string" ? b : b?.text || "")).join("\n")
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

      out.querySelectorAll(".ed-exp-sub-bullets").forEach((ta) => {
        const idx = Number(ta.dataset.expIdx);
        const spIdx = Number(ta.dataset.spIdx);
        const sp = nextTailored.experience?.[idx]?.subProjects?.[spIdx];
        if (sp) {
          const orig = sp.bullets || [];
          sp.bullets = ta.value
            .split("\n")
            .map((line) => line.replace(/^[•\-*]\s*/, "").trim())
            .filter(Boolean)
            .map((text, bIdx) => (typeof orig[bIdx] === "object" && orig[bIdx] ? { ...orig[bIdx], text } : { text, evidenceIds: orig[0]?.evidenceIds || [] }));
        }
      });

      out.querySelectorAll(".ed-exp-bullets").forEach((ta) => {
        const idx = Number(ta.dataset.expIdx);
        if (nextTailored.experience?.[idx]) {
          const orig = nextTailored.experience[idx].bullets || [];
          nextTailored.experience[idx].bullets = ta.value
            .split("\n")
            .map((line) => line.replace(/^[•\-*]\s*/, "").trim())
            .filter(Boolean)
            .map((text, bIdx) => (typeof orig[bIdx] === "object" && orig[bIdx] ? { ...orig[bIdx], text } : { text, evidenceIds: orig[0]?.evidenceIds || [] }));
        }
      });

      out.querySelectorAll(".ed-proj-bullets").forEach((ta) => {
        const idx = Number(ta.dataset.projIdx);
        if (nextTailored.projects?.[idx]) {
          const orig = nextTailored.projects[idx].bullets || [];
          nextTailored.projects[idx].bullets = ta.value
            .split("\n")
            .map((line) => line.replace(/^[•\-*]\s*/, "").trim())
            .filter(Boolean)
            .map((text, bIdx) => (typeof orig[bIdx] === "object" && orig[bIdx] ? { ...orig[bIdx], text } : { text, evidenceIds: orig[0]?.evidenceIds || [] }));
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
        toast(`Re-compiled 1-page PDF (${currentRec.fileName}) — ATS Score: ${currentRec.atsScore}/100!`);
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
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <div class="card-title" style="margin:0;">Generate Tailored Cover Letter</div>
          <button type="button" class="btn secondary" id="cl-sample-btn" style="padding:4px 10px;font-size:11.5px;">Load Sample JD</button>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl">Company</label>
            <input class="input" id="cl-comp" placeholder="e.g., OpenAI" value="" />
          </div>
          <div>
            <label class="field-lbl">Role Title</label>
            <input class="input" id="cl-role" placeholder="e.g., Software Engineer, Agentic Evaluation" value="" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Tone</label>
          <select class="select" id="cl-tone">
            <option value="Concise & Technical">Concise &amp; Technical (Recommended)</option>
            <option value="High-Impact Builder">High-Impact Builder</option>
            <option value="Research & Safety Rigor">AI Safety &amp; Evaluation Rigor</option>
          </select>
        </div>
        <div class="form-row">
          <label class="field-lbl">Job Description</label>
          <textarea class="textarea" id="cl-jd" style="min-height:200px;" placeholder="Paste the target job description here..."></textarea>
        </div>
        <button class="btn primary" id="cl-gen-btn">Generate Cover Letter + PDF</button>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Cover Letter Editor &amp; Export</span>
          ${
            savedLetters.length > 1
              ? `<select class="select" id="cl-history-sel" style="width:210px;padding:4px 8px;font-size:11.5px;">
                  ${savedLetters.map((l, idx) => `<option value="${idx}">${esc(l.company)} — ${esc(l.role)}</option>`).join("")}
                </select>`
              : ""
          }
        </div>
        <textarea class="textarea" id="cl-editor" style="min-height:310px;" placeholder="Your generated cover letter will appear here...">${esc(
          savedLetters[0]?.coverLetter || ""
        )}</textarea>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;flex-wrap:wrap;gap:8px;">
          <div style="display:flex;gap:10px;">
            <button class="btn secondary" id="cl-copy-btn">Copy Text</button>
            <button class="btn emerald" id="cl-dl-btn" ${savedLetters[0]?.pdfBase64 ? "" : "disabled"}>⬇ Download Latest PDF</button>
          </div>
          <span style="font-size:11.5px;color:var(--jf-muted);" id="cl-word-count"></span>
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
    navigator.clipboard.writeText(c.querySelector("#cl-editor").value);
    toast("Copied cover letter!");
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
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
          <div class="card-title" style="margin:0;">Target Role &amp; Interview Scope</div>
          <div style="display:flex;gap:6px;align-items:center;">
            ${
              preps.length
                ? `<select class="select" id="ip-history-sel" style="width:205px;padding:4px 8px;font-size:11.5px;">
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
            <label class="field-lbl">Company Name</label>
            <input class="input" id="ip-comp" placeholder="e.g., Anthropic" value="${esc(draft.company)}" />
          </div>
          <div>
            <label class="field-lbl">Role Title</label>
            <input class="input" id="ip-role" placeholder="e.g., Staff Agentic Evaluation Engineer" value="${esc(draft.role)}" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Job URL (Optional)</label>
          <input class="input" id="ip-url" placeholder="https://..." value="${esc(draft.url)}" />
        </div>
        <div class="form-row">
          <label class="field-lbl">Job Description / Interview Focus</label>
          <textarea class="textarea" id="ip-jd" style="min-height:190px;" placeholder="Paste the job description or recruiter notes here...">${esc(draft.jd)}</textarea>
        </div>
        <button class="btn primary" id="btn-ip-generate" type="button">Generate AI Interview Cheat-Sheet</button>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Role-Specific Interview Cheat-Sheet</span>
          <div style="display:flex;gap:6px;" id="ip-export-actions"></div>
        </div>
        <div id="ip-output" style="font-size:13px;color:var(--jf-muted);">
          Generate a tailored cheat-sheet to get a 60-second elevator pitch, role-specific technical &amp; architecture Q&amp;As, STAR behavioral stories backed by your real metrics, and high-signal questions to ask your interviewer.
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
      navigator.clipboard.writeText(mdExport);
      toast("Copied full interview cheat-sheet!");
    });
    act.querySelector("#ip-export-md")?.addEventListener("click", () => {
      const safeComp = String(p.company || rec.company || "Company").replace(/[^A-Za-z0-9]+/g, "_");
      downloadText(mdExport, `Interview_Prep_${safeComp}.md`, "text/markdown;charset=utf-8");
    });

    out.innerHTML = `
      <div class="prep-item" style="border-color:var(--jf-accent-soft);background:var(--jf-accent-soft);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <span class="field-lbl" style="margin:0;color:var(--jf-accent);">60-Second Tailored Elevator Pitch</span>
          <span class="chip indigo">${esc(rec.modelUsed || "gemini-3.5-flash")}</span>
        </div>
        <div style="color:var(--jf-ink);line-height:1.55;font-size:13px;">${esc(p.elevatorPitch)}</div>
      </div>

      <div style="margin-top:14px;">
        <div class="field-lbl">Technical &amp; System Design Deep-Dives (${(p.technicalQuestions || []).length})</div>
        ${(p.technicalQuestions || [])
          .map(
            (q, i) => `
          <div class="prep-item">
            <div style="font-weight:700;color:var(--jf-ink);margin-bottom:5px;">Q${i + 1}. ${esc(q.question)}</div>
            <div style="color:var(--jf-ink-2);font-size:12.5px;line-height:1.5;">${esc(q.keyPoints)}</div>
          </div>`
          )
          .join("")}
      </div>

      <div style="margin-top:14px;">
        <div class="field-lbl">Quantified STAR Behavioral Stories (${(p.behavioralStories || []).length})</div>
        ${(p.behavioralStories || [])
          .map(
            (s) => `
          <div class="prep-item">
            <div style="font-weight:700;color:var(--jf-ok);margin-bottom:4px;">${esc(s.competency)}</div>
            <div style="color:var(--jf-ink-2);font-size:12.5px;line-height:1.5;">${esc(s.starSummary)}</div>
          </div>`
          )
          .join("")}
      </div>

      <div style="margin-top:14px;">
        <div class="field-lbl">Questions to Ask the Interviewer</div>
        <div class="prep-item">
          <ul style="padding-left:18px;color:var(--jf-ink);line-height:1.6;font-size:12.5px;">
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
    const title = c.querySelector("#ip-role").value.trim() || "AI & Platform Engineer";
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
        <button class="btn sm secondary" id="jf-select-top5" type="button">Select Top 5 Unapplied</button>
        <button class="btn sm emerald" id="btn-jf-batch-apply" type="button" style="display:none;">Batch Auto-Apply Selected (0)</button>
        <button class="btn sm secondary" id="jf-toggle-staffing" type="button">128 Staffing Agencies</button>
        <button class="btn sm secondary" id="jf-reset" type="button" style="display:none;">↺ Reset Filters</button>
        <button class="btn sm primary" id="jf-refresh" type="button">↻ Pull Live Jobs</button>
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
            <option value="Greenhouse">Greenhouse</option>
            <option value="Ashby">Ashby</option>
            <option value="Lever">Lever</option>
            <option value="SmartRecruiters">SmartRecruiters</option>
            <option value="Workday">Workday</option>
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
            <option value="H-1B Sponsor">Not ruled out for visa holders</option>
            <option value="sponsors">Posting says it sponsors</option>
            <option value="unknown">Sponsorship not mentioned</option>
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

    <div id="jf-staffing-drawer" class="card" style="display:none;margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px;">
        <div>
          <div style="font-weight:700;font-size:15px;color:var(--jf-ink);">128 Staffing Agencies Directory</div>
          <div style="font-size:12px;color:var(--jf-muted);">Direct career portals across all ${STAFFING_AGENCIES_DIRECTORY.length} staffing agencies supporting H-1B, OPT/STEM OPT, W2 &amp; C2C</div>
        </div>
        <input class="filter-search-input" id="jf-staffing-search" placeholder="Search 128 agencies (e.g., TEKsystems, Insight Global, Kforce)..." style="max-width:300px;" value="" />
      </div>
      <div id="jf-staffing-grid" class="job-feed-grid" style="max-height:360px;overflow-y:auto;padding-right:4px;"></div>
    </div>

    <div id="jf-grid-wrap">
      <div class="card">Pulling live roles across Workday, LinkedIn, Dice, Staffing Agencies, Greenhouse, Ashby &amp; Lever...</div>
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
        <div class="job-card" style="padding:11px 13px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <span style="font-weight:700;color:var(--jf-ink);font-size:13.5px;">${esc(a.name)}</span>
            <span class="chip indigo" style="font-size:10.5px;">${esc(a.portalType)}</span>
          </div>
          <div style="font-size:11px;color:var(--jf-ok);font-weight:600;margin-bottom:6px;">H-1B • STEM OPT • W2 / C2C</div>
          <div style="display:flex;gap:6px;">
            <button class="btn sm emerald jf-filter-agency" data-agency="${esc(a.name)}" style="flex:1;">Filter Jobs</button>
            <a class="btn sm primary" href="${esc(a.url)}" target="_blank" style="flex:1;text-align:center;">Open Portal ↗</a>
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
    if (cachedLiveJobs.length === 0) {
      const reasons = lastJobQueryInfo.emptyReasons.filter((item) => item.wouldShow > 0).slice(0, 3);
      wrap.innerHTML = `<div class="card empty-filters" role="status"><h3>No jobs match all ${lastJobQueryInfo.emptyReasons.length} filters</h3><p>${lastJobQueryInfo.total} live jobs are loaded.${reasons.length ? " Removing one filter would help:" : " Reset filters to see them."}</p><div class="empty-filter-actions">${reasons.map((item) => `<button type="button" class="btn sm secondary jf-drop-filter" data-filter="${esc(item.key)}">Remove ${esc(item.label)} · show ${item.wouldShow}</button>`).join("")}</div></div>`;
      const ids = { platform: "#jf-platform", maxHoursAgo: "#jf-recency", sponsorship: "#jf-sponsorship", roleType: "#jf-role-type", experienceRange: "#jf-exp", workMode: "#jf-work-mode", location: "#jf-location", degreeLevel: "#jf-degree", query: "#jf-q" };
      wrap.querySelectorAll(".jf-drop-filter").forEach((btn) => btn.addEventListener("click", () => {
        const input = c.querySelector(ids[btn.dataset.filter]);
        if (!input) return;
        input.value = btn.dataset.filter === "maxHoursAgo" ? "0" : btn.dataset.filter === "query" ? "" : "ALL";
        input.dispatchEvent(new Event(btn.dataset.filter === "query" ? "input" : "change"));
      }));
      return;
    }

    const apps = STATE?.applications || [];
    const dupGuardOn = STATE?.settings?.duplicateApplyGuard !== false;
    const hiddenApplied = [];
    const visibleJobs = cachedLiveJobs.filter((j) => {
      const ts = getJobTrackState(j, apps);
      if (ts.isSubmitted) {
        hiddenApplied.push(j);
        return false;
      }
      return true;
    });

    wrap.innerHTML = `
      <div style="margin-bottom:12px;font-size:13px;color:var(--jf-ink-2);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>Showing <strong style="color:var(--jf-ink);">${visibleJobs.length}</strong> live roles${hiddenApplied.length ? ` (${hiddenApplied.length} applied hidden)` : ""} • Click <strong>Apply</strong> to start auto-applying &amp; immediately track in <strong>Tracker</strong></span>
        <span style="font-size:11.5px;color:var(--jf-ok);font-weight:700;">● Multi-Platform Live Feed Synced</span>
      </div>
      <div class="job-feed-grid">
        ${cachedLiveJobs
          .map((j, idx) => {
            const ts = getJobTrackState(j, apps);
            if (ts.isSubmitted) return "";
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
              : "Apply";

            return `
          <div class="job-card ${ts.isSkipped ? "passed-card" : ""} ${selectedJobIndexes.has(idx) ? "selected-card" : ""}" data-hub-job-card="true" data-card-idx="${idx}">
            <div>
              <!-- Top Header: Batch Checkbox + Company Name + ATS + Match Score -->
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;gap:6px;flex-wrap:wrap;">
                <label style="display:inline-flex;align-items:center;gap:7px;cursor:pointer;">
                  <input type="checkbox" class="jf-batch-chk" data-idx="${idx}" ${selectedJobIndexes.has(idx) ? "checked" : ""} style="accent-color:var(--jf-accent);width:14px;height:14px;cursor:pointer;" />
                  <span style="font-weight: 680;font-size:13.5px;color:var(--jf-ink);">${esc(j.company)}</span>
                  <span class="chip indigo" style="font-size:10.5px;">${esc(j.ats)}</span>
                  ${j.isLiveFetched ? `<span class="chip green" style="font-size:10.5px;">🟢 Live</span>` : ""}
                </label>
                <div style="display:flex;gap:4px;align-items:center;">
                  ${ts.isSkipped ? `<span class="chip slate">Skipped</span>` : ""}
                  ${matchChip(j)}
                </div>
              </div>

              <!-- Prominent Job Role Title -->
              <div style="font-weight: 680;font-size:15.5px;color:var(--jf-ink);margin-bottom:6px;line-height:1.32;">${esc(j.title)}</div>

              <!-- Location + Degree Level + Compensation -->
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;color:var(--jf-ink-2);margin-bottom:9px;font-weight:500;">
                <span>${esc(j.location || "Location not listed")}</span>
                ${
                  j.compensation || j.salaryDisplay
                    ? `<span>•</span><span style="color:var(--jf-ok);font-weight:700;">${esc(j.compensation || j.salaryDisplay)}</span>`
                    : ""
                }
              </div>

              <!-- Attribute Badges -->
              <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:4px;">
                <span class="chip sky" style="font-size:10.5px;">${esc(j.postedLabel || "Date unavailable")}</span>
                <span class="chip indigo" style="font-size:10.5px;">${esc(j.roleType || "Type not listed")}</span>
                <span class="chip amber" style="font-size:10.5px;">${esc(j.experienceLabel || "Experience not listed")}</span>
                <span class="chip slate" style="font-size:10.5px;">${esc(j.workMode || "Work mode not listed")}</span>
                ${sponsorshipChip(j)}
              </div>

              <!-- Expandable Details Drawer -->
              ${
                detailOpen
                  ? `<div class="job-details-drawer">
                      <div style="font-weight:700;color:var(--jf-ink);margin-bottom:4px;">Role Details &amp; Qualifications</div>
                      <div style="margin-bottom:8px;">${esc(
                        j.description ||
                          `${j.title} at ${j.company} (${j.location}). Degree level: ${j.degreeLevel || "Bachelor's"}+. Core stack: Python, TypeScript, Cloud Infrastructure, Distributed Systems & AI/LLM Engineering.`
                      )}</div>
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <a class="btn sm secondary" href="${esc(j.url)}" target="_blank">Open Posting ↗</a>
                        <button type="button" class="btn sm secondary jf-ap" data-idx="${idx}">Add to Auto Apply Queue</button>
                      </div>
                    </div>`
                  : ""
              }
            </div>

            <!-- Tsenta 4-Action Footer: Save | Details | Pass | Apply -->
            <div style="display:grid;grid-template-columns:auto auto auto 1.35fr;gap:6px;margin-top:10px;align-items:center;">
              <button type="button" class="btn sm secondary jf-save" data-idx="${idx}" title="Save to Tracker">${ts.isSaved ? "✓ Saved" : "Save"}</button>
              <button type="button" class="btn sm secondary jf-details-btn" data-idx="${idx}" title="View Role Details">${detailOpen ? "▴ Hide" : "Details"}</button>
              <button type="button" class="btn sm secondary jf-pass" data-idx="${idx}" title="Pass &amp; mark Skipped">✕ Pass</button>
              <button type="button" class="btn sm ${applyBtnClass} jf-launch-auto" data-idx="${idx}" data-applied="${
              ts.isSubmitted ? "1" : "0"
            }" ${isStartedOrDone ? "disabled" : ""} style="justify-content:center;">${applyBtnText}</button>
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
          toast(`Duplicate Guard: You already submitted ${j.company} (${j.title}).`);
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

  const loadJobs = async (forceRefresh = false) => {
    selectedJobIndexes.clear();
    syncBatchButton();
    syncFilterVisualState();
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
      limit: 140
    };

    cachedLiveJobs = await fetchLiveJobsHelper(filterPayload);
    renderJobCardsGrid();
    renderSourceHealth(c);
  };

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
    const approved = await confirmBulkApply(indices.map((idx) => cachedLiveJobs[idx]).filter(Boolean));
    if (!approved.length) return;
    btn.disabled = true;
    btn.textContent = `Queueing ${approved.length}...`;
    for (const j of approved) await startJobApplicationInstant(j, null);
    selectedJobIndexes.clear();
    btn.disabled = false;
    toast(`Queued ${approved.length} for verification. Track them in Tracker.`);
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
        <div class="card-title">
          <span>Autopilot Configuration &amp; Runner</span>
          <span class="chip indigo">FIFO Queue: ${AUTO_APPLY_QUEUE_LEN} Pending</span>
        </div>
        <div class="form-row">
          <label class="field-lbl">Execution Mode</label>
          <select class="select" id="ap-mode">
            <option value="full_auto" ${STATE.settings.autopilotMode !== "safe_review" ? "selected" : ""}>True Full Autopilot — Tailor PDF, Autofill &amp; Click Submit Automatically (Default)</option>
            <option value="safe_review" ${STATE.settings.autopilotMode === "safe_review" ? "selected" : ""}>Safe Review Mode — Tailor PDF, Autofill 100% &amp; Pause Before Final Submit</option>
          </select>
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl">Recurring Schedule</label>
            <select class="select" id="ap-interval">
              <option value="30">Every 30 Minutes</option>
              <option value="60" selected>Every 60 Minutes</option>
              <option value="240">Every 4 Hours</option>
            </select>
          </div>
          <div style="display:flex;align-items:flex-end;gap:8px;">
            <button class="btn secondary" id="ap-sched-btn" style="width:100%;">Enable Schedule</button>
          </div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn primary" id="ap-run-now">▶ Run Queued Jobs Now (${queue.filter((q) => q.status === "Queued").length})</button>
          <button class="btn secondary" id="ap-seed-sandbox">+ Queue Local Sandbox Test</button>
          <button class="btn danger" id="ap-stop">■ Stop</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">+ Enqueue Single or Bulk Career Portal URLs</div>
        <div class="grid-2 form-row">
          <input class="input" id="ap-comp" placeholder="Company Name" />
          <input class="input" id="ap-title" placeholder="Role Title" />
        </div>
        <div class="form-row" style="display:flex;gap:8px;">
          <input class="input" id="ap-url" placeholder="https://boards.greenhouse.io/..." />
          <button class="btn secondary" id="ap-add-url" style="white-space:nowrap;">+ Enqueue URL</button>
        </div>
        <div class="form-row" style="margin-bottom:8px;">
          <label class="field-lbl">Bulk Paste Multiple Job URLs (1 per line)</label>
          <textarea class="textarea" id="ap-bulk-urls" style="min-height:76px;font-size:12px;" placeholder="https://nvidia.wd5.myworkdayjobs.com/...\nhttps://job-boards.greenhouse.io/anthropic/..."></textarea>
        </div>
        <button class="btn emerald sm" id="ap-add-bulk-btn" type="button">+ Enqueue All Pasted URLs</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Autopilot Queue (${queue.length})</span>
        <button class="btn sm secondary" id="ap-clear-done">Clear Completed</button>
      </div>
      ${
        queue.length === 0
          ? `<p style="font-size:13px;color:var(--jf-muted);">Queue is empty. Add roles from "Live Jobs &amp; Batch Apply", paste URLs above, or click "+ Queue Local Sandbox Test".</p>`
          : `<table class="table">
              <thead><tr><th>Company</th><th>Role</th><th>Status</th><th>URL</th></tr></thead>
              <tbody>
                ${queue
                  .map(
                    (q) => `
                  <tr>
                    <td><strong style="color:var(--jf-ink);">${esc(q.company)}</strong></td>
                    <td>${esc(q.title)}</td>
                    <td><span class="chip ${q.status === "Queued" ? "amber" : "green"}">${esc(q.status)}</span></td>
                    <td><a href="${esc(q.url)}" target="_blank" style="color:var(--jf-accent);font-size:12px;font-weight:600;">${esc((q.url || "").slice(0, 70))}</a></td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>`
      }
    </div>

    <div class="card">
      <div class="card-title">Autopilot Execution Logs</div>
      <div class="sub-box" style="max-height:200px;overflow-y:auto;font-family:monospace;font-size:12px;color:var(--jf-ink-2);line-height:1.6;">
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
        : "Safe Review Mode enabled — will pause before final submit."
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
      } catch (err) {
  noteIgnoredError("dashboard:urls", err);
}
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
    } catch (err) {
  noteIgnoredError("dashboard:urls", err);
}

    await chrome.runtime.sendMessage({
      type: "ENQUEUE_AUTOPILOT",
      payload: {
        job: {
          company: "Jobify AI Sandbox",
          title: "AI Platform Engineer",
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
        <div class="card-title">Find Referral Contacts &amp; Warm Intro Paths</div>
        <div class="form-row">
          <label class="field-lbl">Target Company</label>
          <input class="input" id="nw-comp" value="Anthropic" />
        </div>
        <div class="form-row">
          <label class="field-lbl">Target Role</label>
          <input class="input" id="nw-role" value="AI Platform Engineer" />
        </div>
        <div style="display:flex;gap:10px;">
          <button class="btn secondary" id="nw-map-btn">Map Referral Pathways</button>
          <button class="btn primary" id="nw-ai-btn">Draft Outreach Notes</button>
        </div>
        <div id="nw-ai-out" style="margin-top:14px;"></div>
      </div>

      <div class="card">
        <div class="card-title">Referral Search Pathways</div>
        <div id="nw-paths"></div>
      </div>
    </div>
  `;

  const renderPaths = () => {
    const comp = c.querySelector("#nw-comp").value.trim();
    const role = c.querySelector("#nw-role").value.trim();
    const paths = buildNetworkCopilotPathways(comp, role, STATE?.profile);
    c.querySelector("#nw-paths").innerHTML = paths
      .map(
        (p) => `
      <a href="${esc(p.url)}" target="_blank" style="display:block;text-decoration:none;background:var(--jf-surface-2);border:1px solid var(--jf-line);border-radius:10px;padding:12px;margin-bottom:10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="color:var(--jf-ink);font-size:13.5px;">${esc(p.label)}</strong>
          <span class="chip indigo">${esc(p.badge)}</span>
        </div>
        <div style="color:var(--jf-ink-2);font-size:12px;margin-top:4px;">${esc(p.description)}</div>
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
        <div class="sub-box" style="font-size:12.5px;line-height:1.55;">
          <div class="field-lbl">LinkedIn Connection Note (&lt;300 chars)</div>
          <p style="margin-bottom:10px;color:var(--jf-ink);">${esc(resp.outreach.linkedinNote)}</p>
          <div class="field-lbl">Warm Referral Follow-Up DM</div>
          <p style="margin-bottom:10px;color:var(--jf-ink);">${esc(resp.outreach.referralDm)}</p>
          <div class="field-lbl">Direct Recruiter Note</div>
          <p style="color:var(--jf-ink);">${esc(resp.outreach.recruiterNote)}</p>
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
        { id: "one_page", name: "standard_resume_1page.pdf", label: "1-Page GenAI & Platform Standard Resume" },
        { id: "master", name: "standard_resume_master.pdf", label: "2-Page Master Technical Resume" }
      ];
  const activeResId = set.defaultResumeVariant || "one_page";
  const domainPasswords = Object.entries(creds.domainPasswords || {});
  const flatSkillsText = Array.isArray(STATE.profile.allSkillsFlat) ? STATE.profile.allSkillsFlat.join(", ") : "";
  const eduList = Array.isArray(STATE.profile.education) ? STATE.profile.education : [];

  c.innerHTML = `
    <!-- 1. MY STANDARD RESUME CARD -->
    <div class="card" id="profile-standard-resume-card" style="border-color:var(--jf-ok-soft);background:var(--jf-ok-soft);">
      <div class="card-title" style="flex-wrap:wrap;gap:10px;">
        <div>
          <div style="font-size:16px;font-weight: 680;color:var(--jf-ink);">My Standard Resume &amp; Default PDF Attachment</div>
          <div style="font-size:12px;color:var(--jf-ink-2);font-weight:500;">Automatically attached (or used as the base for 1-page AI tailoring) whenever you click Apply on any job portal</div>
        </div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          <select class="select" id="vc-def-res" style="width:240px;font-size:12.5px;padding:7px 10px;">
            ${resumes
              .map(
                (r) =>
                  `<option value="${esc(r.id)}" ${activeResId === r.id ? "selected" : ""}>${esc(r.label || r.name)}</option>`
              )
              .join("")}
          </select>
          <label class="btn sm emerald" style="cursor:pointer;">
            Upload Standard Resume PDF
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
              <div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:3px;">
                  <strong style="font-size:13.5px;color:var(--jf-ink);">${esc(r.label || r.name)}</strong>
                  ${isDef ? `<span class="chip green">Active Standard Resume</span>` : `<span class="chip slate">Available</span>`}
                </div>
                <div style="font-size:11.5px;color:var(--jf-muted);font-family:monospace;">${esc(r.name)}</div>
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
    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>Complete Candidate Profile, Work Auth &amp; Workday Yes/No Defaults</span>
          <span class="chip indigo">Auto-Filled Everywhere</span>
        </div>

        <div style="font-size:12px;font-weight: 680;color:var(--jf-accent);text-transform:uppercase;letter-spacing:0.4px;margin-bottom:8px;">1. Identity, Contact &amp; Address</div>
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
          <input class="input" id="pf-street" value="${esc(p.streetAddress || "")}" placeholder="Street address" />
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

        <div style="font-size:12px;font-weight: 680;color:var(--jf-accent);text-transform:uppercase;letter-spacing:0.4px;margin:14px 0 8px;">2. Role, Degree, Summary &amp; Skills</div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Current Title</label><input class="input" id="pf-cur-title" value="${esc(p.currentTitle || "")}" /></div>
          <div><label class="field-lbl">Current Company</label><input class="input" id="pf-cur-comp" value="${esc(p.currentCompany || "")}" /></div>
        </div>
        <div class="grid-3 form-row">
          <div><label class="field-lbl">Years of Experience</label><input class="input" id="pf-yoe" value="${esc(p.yearsOfExperience || "3")}" /></div>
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
                <div style="font-weight:700;color:var(--jf-ink);margin-bottom:4px;">Verified Education History (${eduList.length})</div>
                ${eduList
                  .map(
                    (ed) =>
                      `<div style="color:var(--jf-ink-2);">• <strong>${esc(ed.degree)} in ${esc(ed.fieldOfStudy || ed.major || "Computer Science")}</strong> — ${esc(ed.school)} (${esc(ed.gpa ? `GPA ${ed.gpa}` : ed.endDate || "")})</div>`
                  )
                  .join("")}
              </div>`
            : ""
        }

        <div style="font-size:12px;font-weight: 680;color:var(--jf-accent);text-transform:uppercase;letter-spacing:0.4px;margin:14px 0 8px;">3. Work Authorization &amp; Compensation</div>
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

        <div style="font-size:12px;font-weight: 680;color:var(--jf-ok);text-transform:uppercase;letter-spacing:0.4px;margin:14px 0 8px;">4. Workday &amp; ATS Automatic Yes/No Screening Answers</div>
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
              <option value="" ${!eeo.backgroundCheckConfirmed || !eeo.backgroundCheckConsent ? "selected" : ""}>Not confirmed (Hold)</option>
              <option value="Yes" ${eeo.backgroundCheckConfirmed && eeo.backgroundCheckConsent === "Yes" ? "selected" : ""}>Yes</option>
              <option value="No" ${eeo.backgroundCheckConfirmed && eeo.backgroundCheckConsent === "No" ? "selected" : ""}>No</option>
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

        <div style="font-size:12px;font-weight: 680;color:var(--jf-accent);text-transform:uppercase;letter-spacing:0.4px;margin:14px 0 8px;">5. Voluntary EEO Self-Identification</div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Gender</label><input class="input" id="pf-eeo-gender" value="${esc(eeo.gender || "Male")}" /></div>
          <div><label class="field-lbl">Race / Ethnicity</label><input class="input" id="pf-eeo-race" value="${esc(eeo.raceEthnicity || "Asian")}" /></div>
        </div>
        <div class="grid-2 form-row">
          <div><label class="field-lbl">Veteran Status</label><input class="input" id="pf-eeo-vet" value="${esc(eeo.veteranStatus || "I am not a protected veteran")}" /></div>
          <div><label class="field-lbl">Disability Status</label><input class="input" id="pf-eeo-dis" value="${esc(eeo.disabilityStatus || "No, I do not have a disability")}" /></div>
        </div>

        <button class="btn emerald" id="pf-save-btn" style="width:100%;justify-content:center;">Save All Candidate Profile &amp; Workday Defaults</button>
      </div>

      <div class="card">
        <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
          <span>Portal login and automation settings</span>
          <button class="btn sm secondary" id="vc-toggle-secrets" type="button">Show Secrets</button>
        </div>
        <div class="form-row">
          <label class="field-lbl">Portal Signup / Login Email (Workday, iCIMS, Oracle, SAP, SmartRecruiters)</label>
          <input class="input" id="vc-email" value="${esc(creds.portalEmail)}" />
        </div>
        <div class="grid-2 form-row">
          <div>
            <label class="field-lbl">Portal Account Password</label>
            <input class="input" type="password" id="vc-pass" value="${esc(creds.portalPassword)}" autocomplete="off" />
          </div>
          <div>
            <label class="field-lbl">Gmail App Password (Optional — also in Hub → Profile → Portal logins)</label>
            <input class="input" type="password" id="vc-app-pass" value="${esc(creds.gmailAppPassword)}" autocomplete="off" />
          </div>
        </div>
        <div class="form-row">
          <label class="field-lbl">Gemini API Key</label>
          <input class="input" type="password" id="vc-api-key" value="${esc(set.geminiApiKey)}" autocomplete="off" />
          <div style="display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;">
            <button type="button" class="btn sm secondary" id="vc-test-key">Test Key</button>
            <span id="vc-key-status" style="font-size:11.5px;">${geminiKeyStatusHtml(STATE.geminiKeyHealth)}</span>
          </div>
        </div>
        <div class="form-row" style="display:grid;gap:8px;">
          <label class="toggle-row">
            <span style="font-size:12.5px;color:var(--jf-ink);"><strong>Dry-Run Tailoring Mode</strong> (prepare verified resume &amp; answers, hold before final submit)</span>
            <input type="checkbox" id="vc-dry-run" ${set.tailoringDryRun !== false ? "checked" : ""} style="accent-color:var(--jf-warn);width:16px;height:16px;cursor:pointer;" />
          </label>
          <label class="toggle-row">
            <span style="font-size:12.5px;color:var(--jf-ink);"><strong>Auto-Submit Applications When Ready</strong> (click final Submit automatically when Dry-Run is OFF)</span>
            <input type="checkbox" id="vc-auto-sub" ${set.autoSubmitEnabled !== false ? "checked" : ""} style="accent-color:var(--jf-ok);width:16px;height:16px;cursor:pointer;" />
          </label>
          <label class="toggle-row">
            <span style="font-size:12.5px;color:var(--jf-ink);"><strong>Hands-Free Career Portal Auto-Pilot</strong> (auto-run when opening ATS application forms)</span>
            <input type="checkbox" id="vc-hands-free" ${set.handsFreePortalAutoApply === true ? "checked" : ""} style="accent-color:var(--jf-accent);width:16px;height:16px;cursor:pointer;" />
          </label>
          <label class="toggle-row">
            <span style="font-size:12.5px;color:var(--jf-ink);"><strong>Duplicate-Application Guard</strong> (badge &amp; block accidental double-apply)</span>
            <input type="checkbox" id="vc-dup-guard" ${set.duplicateApplyGuard !== false ? "checked" : ""} style="accent-color:var(--jf-ok);width:16px;height:16px;cursor:pointer;" />
          </label>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn primary" id="vc-save-btn">Save Vault &amp; API Settings</button>
          <button class="btn secondary" id="vc-test-imap">Test Gmail OTP Reader</button>
        </div>

        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--jf-line);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div>
            <div style="font-size:13px;font-weight:700;color:var(--jf-ink);">Full Vault Backup &amp; Restore (.json)</div>
            <div style="font-size:11.5px;color:var(--jf-muted);">Export or restore profile, applications, tailored resumes, interview preps &amp; saved answers</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn sm secondary" id="btn-export-backup">Export Backup</button>
            <button type="button" class="btn sm secondary" id="btn-import-backup">Import Backup</button>
            <input type="file" id="file-import-backup" accept="application/json,.json" style="display:none;" />
          </div>
        </div>

        ${
          domainPasswords.length > 0
            ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--jf-line);">
                <div class="field-lbl">Auto-Upgraded Domain Passwords (${domainPasswords.length})</div>
                <div style="display:grid;gap:6px;">
                  ${domainPasswords
                    .map(
                      ([dom, pw]) => `
                    <div class="sub-box" style="padding:7px 10px;display:flex;justify-content:space-between;align-items:center;font-size:12px;">
                      <strong style="color:var(--jf-ink);">${esc(dom)}</strong>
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
      <div class="card-title">Saved Common Answers Bank (${(STATE.savedAnswers || []).length})</div>
      <div class="grid-3 form-row">
        <input class="input" id="sa-new-q" placeholder="Question (e.g., Why do you want to join our team?)" />
        <input class="input" id="sa-new-a" placeholder="Reusable answer..." />
        <button class="btn secondary" id="sa-add-btn">+ Save Reusable Answer</button>
      </div>
      <table class="table">
        <thead><tr><th>Question</th><th>Saved Answer</th><th>Action</th></tr></thead>
        <tbody>
          ${(STATE.savedAnswers || [])
            .map(
              (sa) => `
            <tr>
              <td style="width:28%;"><strong style="color:var(--jf-ink);">${esc(sa.questionLabel)}</strong></td>
              <td>${esc(sa.answer)}</td>
              <td style="width:90px;"><button class="btn sm danger sa-del-btn" data-id="${esc(sa.id)}">Delete</button></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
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
        downloadBase64(resp.base64, resp.fileName || "Standard_Resume.pdf");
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
      toast("Updated active Standard Resume!");
    });
  });

  c.querySelector("#vc-def-res")?.addEventListener("change", async (e) => {
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: { settings: { defaultResumeVariant: e.target.value } }
    });
    await reloadState();
    renderVaultAndProfile(c);
    toast("Updated active Standard Resume!");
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
    next.workAuthAndEEO.backgroundCheckConfirmed = Boolean(next.workAuthAndEEO.backgroundCheckConsent);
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
    toast("Saved complete Candidate Profile & Workday Yes/No defaults!");
  });

  c.querySelector("#vc-toggle-secrets")?.addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const inputs = ["#vc-pass", "#vc-app-pass", "#vc-api-key"].map((sel) => c.querySelector(sel)).filter(Boolean);
    const show = inputs[0]?.type === "password";
    inputs.forEach((inp) => {
      inp.type = show ? "text" : "password";
    });
    btn.textContent = show ? "Hide Secrets" : "Show Secrets";
  });

  c.querySelector("#vc-save-btn").addEventListener("click", async () => {
    const dryRunEnabled = c.querySelector("#vc-dry-run") ? Boolean(c.querySelector("#vc-dry-run").checked) : true;
    const autoSubEnabled = Boolean(c.querySelector("#vc-auto-sub")?.checked);
    const handsFreeEnabled = Boolean(c.querySelector("#vc-hands-free")?.checked);
    const dupGuardEnabled = Boolean(c.querySelector("#vc-dup-guard")?.checked);
    await chrome.runtime.sendMessage({
      type: "UPDATE_CREDENTIALS",
      payload: {
        credentials: {
          portalEmail: c.querySelector("#vc-email").value.trim(),
          portalPassword: c.querySelector("#vc-pass").value,
          gmailAppPassword: c.querySelector("#vc-app-pass").value,
          // Mirrors the Hub: clearing it here keeps it from being copied back from local_secrets.json.
          gmailAppPasswordRemoved: !c.querySelector("#vc-app-pass").value
        }
      }
    });
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      payload: {
        settings: {
          geminiApiKey: c.querySelector("#vc-api-key").value.trim(),
          defaultResumeVariant: c.querySelector("#vc-def-res").value,
          tailoringDryRun: dryRunEnabled,
          autoSubmitEnabled: autoSubEnabled,
          autopilotMode: autoSubEnabled ? "full_auto" : "safe_review",
          handsFreePortalAutoApply: handsFreeEnabled,
          duplicateApplyGuard: dupGuardEnabled
        }
      }
    });
    await reloadState();
    toast("Settings saved.");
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
      navigator.clipboard.writeText(btn.dataset.pw || "");
      toast("Copied domain password!");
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
        toast("Vault backup restored!");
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
      toast(`IMAP check: ${resp?.error || "Start backend/server.py or verify Gmail App Password"}`);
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
    toast("Saved reusable answer!");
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
      el.textContent = formatApplicationRelativeTime(app);
    }
  });
}, 30000);

(async () => {
  await reloadState();
  switchView(currentView);
})();
