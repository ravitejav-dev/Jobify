import { noteIgnoredError } from "../shared/diagnostics.js";
// Toolbar popup: current page, next action, active run and blockers at a glance.
function setStatus(msg) {
  const el = document.getElementById("status-msg");
  if (!el) return;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 3000);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function safeHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch (_) {
    return "Career Site";
  }
}

function renderStats(state) {
  const apps = state?.applications || [];
  const inflightEl = document.getElementById("st-inflight");
  const savedEl = document.getElementById("st-saved");
  const appliedEl = document.getElementById("st-applied");
  const interviewEl = document.getElementById("st-interview");
  const needsEl = document.getElementById("st-needs");
  const inflightCount = apps.filter((a) => /flight|queued|tailor|filling|filled|started/i.test(`${a.status || ""} ${a.pipelineStage || ""}`)).length;
  if (inflightEl) {
    inflightEl.textContent = inflightCount;
    inflightEl.parentElement?.classList.toggle("stat-inflight", inflightCount > 0);
  }
  if (needsEl) needsEl.textContent = apps.filter((a) => a.status === "Needs You").length;
  if (savedEl) savedEl.textContent = apps.filter((a) => a.status === "Bookmarked").length;
  if (appliedEl) appliedEl.textContent = apps.filter((a) => a.status === "Applied").length;
  if (interviewEl) {
    interviewEl.textContent = apps.filter((a) =>
      ["OA / Assessment", "Recruiter Screen", "Technical Interview", "Final Round", "Offer"].includes(a.status)
    ).length;
  }
}

function renderLiveBanner(status) {
  const banner = document.getElementById("popup-live-banner");
  const stopBtn = document.getElementById("btn-stop-auto");
  const openFixBtn = document.getElementById("btn-open-needs-you");
  if (!banner) return;
  if (status && (status.running || ["needs_review", "paused_captcha", "paused_otp"].includes(status.stage))) {
    banner.classList.add("active");
    banner.classList.toggle("warn", !status.running);
    document.getElementById("popup-live-step").textContent = status.stepLabel || "Auto-Apply Running...";
    document.getElementById("popup-live-detail").textContent = status.detail || "";
    if (stopBtn) stopBtn.style.display = status.running ? "inline-block" : "none";
    if (openFixBtn) {
      openFixBtn.style.display = ["needs_review", "paused_captcha", "paused_otp"].includes(status.stage)
        ? "inline-block"
        : "none";
    }
  } else {
    banner.classList.remove("active");
    if (openFixBtn) openFixBtn.style.display = "none";
  }
}

async function initPopup() {
  const stateResp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).catch(() => null);
  const state = stateResp?.state || {};
  const liveStatus = stateResp?.autoApplyStatus || null;
  renderLiveBanner(liveStatus);

  const candLine = document.getElementById("candidate-line");
  if (candLine) {
    candLine.textContent = state.profile?.personal?.fullName || "Your profile";
  }

  renderStats(state);
  let dryRunOn = state.settings?.tailoringDryRun !== false;
  const dryRunEl = document.getElementById("dry-run-state");
  const autoSubLabel = document.getElementById("auto-submit-label");
  const paintDryRun = () => {
    if (dryRunEl) {
      dryRunEl.textContent = dryRunOn ? "On · click to unlock" : "Off · live submit allowed";
      dryRunEl.classList.toggle("is-live", !dryRunOn);
      dryRunEl.style.cursor = "pointer";
      dryRunEl.title = "Click to toggle Dry run safety";
    }
    if (autoSubLabel) {
      autoSubLabel.textContent = dryRunOn
        ? "Auto-submit if unlocked (held while Dry run is on)"
        : "Submit automatically when every check passes";
    }
  };
  paintDryRun();
  if (dryRunEl) {
    dryRunEl.tabIndex = 0;
    dryRunEl.setAttribute("role", "button");
    const toggleDryRun = async () => {
      dryRunOn = !dryRunOn;
      await chrome.runtime.sendMessage({
        type: "UPDATE_SETTINGS",
        payload: { settings: { tailoringDryRun: dryRunOn } }
      });
      paintDryRun();
      setStatus(dryRunOn ? "Dry run ON — holds before final submit" : "Dry run OFF — live submit allowed when checks pass");
    };
    dryRunEl.addEventListener("click", toggleDryRun);
    dryRunEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleDryRun(); }
    });
  }

  const autoSubChk = document.getElementById("chk-auto-submit");
  if (autoSubChk) {
    autoSubChk.checked = state.settings?.autoSubmitEnabled !== false;
    autoSubChk.addEventListener("change", async () => {
      await chrome.runtime.sendMessage({
        type: "UPDATE_SETTINGS",
        payload: {
          settings: {
            autoSubmitEnabled: autoSubChk.checked,
            autopilotMode: autoSubChk.checked ? "full_auto" : "safe_review"
          }
        }
      });
      setStatus(
        autoSubChk.checked
          ? "Auto-Submit ON — submits automatically when ready"
          : "Auto-Submit OFF — pauses on final screen for review"
      );
    });
  }

  document.getElementById("btn-open-needs-you")?.addEventListener("click", async () => {
    const needsApp = (state.applications || []).find((a) => a.status === "Needs You" || a.pipelineStage === "needs_you");
    await chrome.runtime
      .sendMessage({
        type: "OPEN_APPLICATION_TAB",
        payload: {
          applicationId: needsApp?.id || "",
          tabId: liveStatus?.tabId || needsApp?.workerTabId || null,
          url: needsApp?.currentTabUrl || needsApp?.url || ""
        }
      })
      .catch(() => null);
    window.close();
  });

  document.getElementById("btn-stop-auto")?.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "STOP_FULL_AUTO_APPLY" }).catch(() => null);
    renderLiveBanner(null);
    setStatus("Stopped Auto-Apply.");
  });

  const tab = await getActiveTab();
  let pageCtx = null;
  if (tab?.id && /^(https?:|chrome-extension:)/i.test(tab.url || "")) {
    pageCtx = await chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_CONTEXT" }).catch(() => null);
    if (!pageCtx?.ok && /^https?:/i.test(tab.url || "")) {
      await chrome.runtime.sendMessage({ type: "ENSURE_CONTENT_SCRIPTS", payload: { tabId: tab.id } }).catch(() => null);
      pageCtx = await chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_CONTEXT" }).catch(() => null);
    }
  }

  const pm = pageCtx?.pageMeta;
  const pageCard = document.getElementById("active-page-card");
  const nextText = document.getElementById("next-action-text");
  const pageApp = (state.applications || []).find((a) => a.url && tab?.url && a.url.split("#")[0] === tab.url.split("#")[0]);
  const actionButtons = ["btn-full-auto", "btn-autofill", "btn-fast-auto"].map((id) => document.getElementById(id));
  const setPage = ({ view, ats, score, title, company, next, canAct }) => {
    pageCard.dataset.state = view;
    document.getElementById("page-ats").textContent = ats;
    document.getElementById("page-score").textContent = score;
    document.getElementById("page-title").textContent = title;
    document.getElementById("page-company").textContent = company;
    nextText.textContent = next;
    actionButtons.forEach((button) => { button.disabled = !canAct; });
  };
  if (!/^https?:/i.test(tab?.url || "")) {
    setPage({ view: "unsupported", ats: "Unsupported page", score: "Unavailable", title: "Jobify cannot run here", company: "Browser pages do not allow extensions.", next: "Open a job posting or application.", canAct: false });
  } else if (pageCtx?.ok && pm?.isRelevantPage) {
    const score = pageCtx.analysis?.match?.matchScore;
    const blocker = pageCtx.analysis?.match?.dealbreakers?.[0] || pageCtx.analysis?.match?.holdReason;
    const company = [pm.company, pm.location, pm.compensation?.raw].filter(Boolean).join(" · ") || safeHostname(tab.url);
    const held = pageApp?.status === "Needs You";
    const failed = pageApp?.status === "Failed";
    const complete = pageApp?.status === "Applied";
    setPage({
      view: complete ? "complete" : failed ? "failed" : held ? "held" : blocker ? "held" : "ready",
      ats: pm.ats || "Career site",
      score: pm.pageType === "job_board" ? "Job board" : Number.isFinite(score) ? `${score}% evidence match` : "Not scored",
      title: pm.title || tab.title || "Job posting",
      company,
      next: complete ? "Submitted. Check the receipt in Tracker." : pageApp?.detail && (held || failed) ? pageApp.detail : blocker ? String(blocker).replaceAll("_", " ") : dryRunOn ? "Prepare it in dry run and review the result." : "Prepare it. Final checks still apply.",
      canAct: !complete
    });
  } else {
    setPage({ view: "idle", ats: "No application found", score: "Waiting", title: "No job form on this page", company: safeHostname(tab?.url), next: "Open a job posting, then come back here.", canAct: Boolean(pageCtx?.ok) });
  }
  const siteButton = document.getElementById("btn-enable-site");
  if (/^https?:/i.test(tab?.url || "")) {
    const origin = `${new URL(tab.url).origin}/*`;
    const allowed = await chrome.permissions.contains({ origins: [origin] }).catch(() => true);
    siteButton.hidden = allowed;
    siteButton.addEventListener("click", async () => {
      if (!(await chrome.permissions.request({ origins: [origin] }))) return setStatus("Site access was not granted.");
      const result = await chrome.runtime.sendMessage({ type: "ENABLE_SITE_ACCESS", payload: { url: tab.url } });
      siteButton.hidden = Boolean(result?.ok);
      setStatus(result?.ok ? "Jobify can now work on this site." : result?.error || "Site access could not be saved.");
    });
  }

  const launchAutoApplyFromPopup = async ({ tailorResume }) => {
    if (!tab?.id) return;
    const shouldSubmit = !dryRunOn && (autoSubChk ? autoSubChk.checked : true);
    setStatus(
      tailorResume
        ? `Starting ${shouldSubmit ? "Tailor → Fill → Submit" : "Tailor → Fill → Review (Dry run)"}...`
        : `Starting Fast ${shouldSubmit ? "Apply" : "Fill (Dry run)"}...`
    );
    const resp = await chrome.runtime
      .sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: {
          tabId: tab.id,
          options: {
            autoSubmit: autoSubChk ? autoSubChk.checked : true,
            tailorResume,
            preferredModel: state.settings?.primaryModel || "gemini-3.5-flash",
            jobMeta: pageCtx?.pageMeta || null
          }
        }
      })
      .catch(() => null);
    if (resp?.ok) {
      if (pageCard) pageCard.dataset.state = "started";
      if (nextText) nextText.textContent = "Application started · Running in background";
      const mainBtn = document.getElementById("btn-full-auto");
      if (mainBtn) {
        mainBtn.classList.add("is-started");
        mainBtn.textContent = "✓ Application started";
      }
      setStatus("Application started!");
      setTimeout(() => window.close(), 750);
    } else {
      setStatus(`${resp?.error || "Open a job posting first."}`);
    }
  };

  document.getElementById("btn-full-auto")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    await launchAutoApplyFromPopup({ tailorResume: true });
    btn.disabled = false;
  });

  document.getElementById("btn-fast-auto")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    await launchAutoApplyFromPopup({ tailorResume: false });
    btn.disabled = false;
  });

  document.getElementById("btn-autofill")?.addEventListener("click", async (e) => {
    if (!tab?.id) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    setStatus("Filling current screen...");
    const resp = await chrome.runtime
      .sendMessage({
        type: "RUN_TAB_AUTOFILL",
        payload: {
          tabId: tab.id,
          options: { fillOpenEndedWithAI: true, topJobMeta: pageCtx?.pageMeta || null }
        }
      })
      .catch(() => null);
    btn.disabled = false;
    if (resp?.ok && resp.filledCount > 0) {
      setStatus(`✓ Filled ${resp.filledCount} field(s)`);
    } else if (resp?.ok) {
      setStatus("Open the application form first.");
    } else {
      setStatus("Open a job application tab first.");
    }
  });

  document.getElementById("btn-open-drawer")?.addEventListener("click", async () => {
    if (!tab?.id) return;
    if (/^https?:/i.test(tab.url || "")) {
      await chrome.runtime.sendMessage({ type: "ENSURE_CONTENT_SCRIPTS", payload: { tabId: tab.id } }).catch(() => null);
    }
    await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_COPILOT_DRAWER", payload: { open: true } }).catch((err) => noteIgnoredError("popup:launchAutoApplyFromPopup", err));
    window.close();
  });

  document.getElementById("btn-bookmark")?.addEventListener("click", async (e) => {
    if (!tab?.url) return;
    const btn = e.currentTarget;
    await chrome.runtime.sendMessage({
      type: "UPSERT_APPLICATION",
      payload: {
        application: {
          company: pageCtx?.pageMeta?.company || safeHostname(tab.url),
          role: pageCtx?.pageMeta?.title || tab.title || "Saved Role",
          location: pageCtx?.pageMeta?.location || "",
          ats: pageCtx?.pageMeta?.ats || "Web",
          url: tab.url,
          status: "Bookmarked",
          matchScore: pageCtx?.analysis?.match?.matchScore ?? null
        }
      }
    });
    btn.textContent = "✓ Saved";
    setStatus("Saved to Tracker!");
    const refreshed = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).catch(() => null);
    renderStats(refreshed?.state || {});
  });

  document.getElementById("stats-strip")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "tracker" } });
    window.close();
  });

  document.getElementById("btn-reload-ext")?.addEventListener("click", () => {
    chrome.runtime.reload();
  });

  document.getElementById("btn-dashboard")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
    window.close();
  });

  document.getElementById("btn-jobs")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "jobs" } });
    window.close();
  });

  document.getElementById("btn-sidepanel")?.addEventListener("click", async () => {
    if (tab?.windowId && chrome.sidePanel?.open) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      window.close();
    } else {
      chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
      window.close();
    }
  });

  chrome.storage?.onChanged?.addListener(async (_changes, area) => {
    if (area !== "local") return;
    const latest = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).catch(() => null);
    if (latest?.state) renderStats(latest.state);
    renderLiveBanner(latest?.autoApplyStatus || null);
  });
}

initPopup();
