import { noteIgnoredError } from "../shared/diagnostics.js";

function notifyCopied(label) {
  const t = document.getElementById("sp-toast");
  if (!t) return;
  t.textContent = `✓ Copied ${label}`;
  t.style.display = "block";
  clearTimeout(t._timer);
  t._timer = setTimeout(() => {
    t.style.display = "none";
  }, 2000);
}

// navigator.clipboard rejects when the panel isn't focused, so fall back to execCommand
// and only show "Copied" when one of them actually worked.
function legacyCopy(value) {
  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0;";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (_) {
    ok = false;
  }
  ta.remove();
  return ok;
}

async function copyText(text, label) {
  const value = String(text ?? "");
  let ok = false;
  try {
    await navigator.clipboard.writeText(value);
    ok = true;
  } catch (_) {
    ok = legacyCopy(value);
  }
  if (ok) notifyCopied(label);
  else setLiveStatus(`⚠️ Couldn't copy ${label}. Click inside the panel and try again.`);
  return ok;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function setLiveStatus(msg) {
  const el = document.getElementById("sp-live-status");
  if (el) el.textContent = msg || "";
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

let currentState = {};

function renderVaultContent(state) {
  currentState = state || {};
  const p = state.profile?.personal || {};
  const creds = state.credentials || {};
  const hasPortalPw = Boolean(creds.portalPassword);

  const locDisplay = [p.city, [p.stateCode, p.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "";
  // Tuple format: [label, copyValue, displayValue]
  const fields = [
    ["First Name", p.firstName, p.firstName || "Set in Profile"],
    ["Last Name", p.lastName, p.lastName || "Set in Profile"],
    ["Email", p.email, p.email || "Set in Profile"],
    ["Phone", p.phone, p.phone || "Set in Profile"],
    ["Location", locDisplay, locDisplay || "Set in Profile"],
    ["LinkedIn", p.linkedin, p.linkedin],
    ["GitHub", p.github, p.github],
    ["Portfolio", p.portfolio, p.portfolio],
    ["Portal Email", creds.portalEmail || p.email, creds.portalEmail || p.email],
    ["Portal Password", creds.portalPassword || "", hasPortalPw ? "••••••••••••" : "Set in Hub → Profile → Portal logins"],
    ["Desired Salary", state.profile?.workAuthAndEEO?.desiredSalaryDisplay, state.profile?.workAuthAndEEO?.desiredSalaryDisplay],
    ["Summary", state.profile?.summaryShort, state.profile?.summaryShort]
  ];

  const grid = document.getElementById("sp-identity-grid");
  grid.innerHTML = fields
    .map(
      ([k, , displayVal], i) => `
      <button class="copy-card" data-idx="${i}">
        <span class="k">${esc(k)}</span>
        <span class="v">${esc(displayVal)}</span>
      </button>
    `
    )
    .join("");

  grid.querySelectorAll(".copy-card").forEach((b) => {
    b.addEventListener("click", () => {
      const [k, rawVal] = fields[Number(b.dataset.idx)];
      if (!rawVal) {
        setLiveStatus(`Set ${k} in Hub → Profile first.`);
        return;
      }
      copyText(rawVal, k);
    });
  });

  const expList = document.getElementById("sp-exp-list");
  expList.innerHTML = (state.profile?.workExperience || [])
    .map(
      (w, idx) => `
      <div class="exp-block">
        <div style="font-size:12px;font-weight:800;color:var(--jf-ink);">${esc(w.company)}</div>
        <div style="font-size:10.5px;color:var(--jf-muted);margin-bottom:6px;">${esc(w.title)} (${esc(w.startDateDisplay)} – ${esc(w.endDateDisplay)})</div>
        <button class="btn sec sp-exp-copy" data-idx="${idx}" style="width:100%;">Copy Bullets</button>
      </div>
    `
    )
    .join("");

  expList.querySelectorAll(".sp-exp-copy").forEach((b) => {
    b.addEventListener("click", () => {
      const w = state.profile.workExperience[Number(b.dataset.idx)];
      const txt = (w.highlights || []).map((h) => `• ${h}`).join("\n");
      copyText(txt, `${w.company} bullets`);
    });
  });

  const saList = document.getElementById("sp-sa-list");
  saList.innerHTML = (state.savedAnswers || [])
    .map(
      (sa, idx) => `
      <div class="sa-block">
        <div style="font-size:11px;font-weight:800;color:var(--jf-accent);margin-bottom:3px;">${esc(sa.questionLabel)}</div>
        <div style="font-size:11px;color:var(--jf-ink-2);margin-bottom:6px;line-height:1.4;">${esc(sa.answer)}</div>
        <button class="btn sec sp-sa-copy" data-idx="${idx}" style="width:100%;">Copy Answer</button>
      </div>
    `
    )
    .join("");

  saList.querySelectorAll(".sp-sa-copy").forEach((b) => {
    b.addEventListener("click", () => {
      const sa = state.savedAnswers[Number(b.dataset.idx)];
      copyText(sa?.answer || "", "Saved Answer");
    });
  });
}

async function refreshTabContext() {
  const atsEl = document.getElementById("sp-ctx-ats");
  const titleEl = document.getElementById("sp-ctx-title");
  const subEl = document.getElementById("sp-ctx-sub");
  try {
    const tab = await getActiveTab();
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) {
      if (atsEl) atsEl.textContent = "Standby";
      if (titleEl) titleEl.textContent = "Open a job posting tab";
      if (subEl) subEl.textContent = "Your verified profile below is ready whenever you need quick copy-paste.";
      return;
    }
    const ctx = await chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_CONTEXT" }).catch(() => null);
    const pm = ctx?.pageMeta;
    if (ctx?.ok && pm?.isRelevantPage) {
      const score = ctx.analysis?.match?.matchScore;
      if (atsEl) atsEl.textContent = pm.ats || "Job Page";
      if (titleEl) titleEl.textContent = pm.title || tab.title || "Job posting";
      if (subEl) subEl.textContent = [pm.company, pm.location, Number.isFinite(score) ? `${score}% match` : ""].filter(Boolean).join(" · ") || "Ready to tailor or fill.";
    } else {
      if (atsEl) atsEl.textContent = "Web Page";
      if (titleEl) titleEl.textContent = tab.title || "Active tab";
      if (subEl) subEl.textContent = "Navigate to an application form to enable autofill.";
    }
  } catch (err) {
    console.warn("Side panel could not read tab context:", err);
  }
}

function renderSafetyPill(state) {
  const dryPill = document.getElementById("sp-safety-pill");
  if (!dryPill) return;
  dryPill.textContent = state?.settings?.tailoringDryRun === false ? "Dry run off" : "Dry run on · holds before submit";
}

async function initSidePanel() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).catch(() => null);
  const state = resp?.state || {};
  renderSafetyPill(state);
  renderVaultContent(state);
  await refreshTabContext();

  if (resp?.autoApplyStatus?.stepLabel) {
    setLiveStatus(resp.autoApplyStatus.stepLabel);
  }

  const ensureScriptsIfHttp = async (tab) => {
    if (/^https?:/i.test(tab?.url || "")) {
      await chrome.runtime
        .sendMessage({ type: "ENSURE_CONTENT_SCRIPTS", payload: { tabId: tab.id } })
        .catch((err) => noteIgnoredError("sidepanel:ensureScripts", err));
    }
  };

  document.getElementById("sp-hub")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
  });

  document.getElementById("sp-full-auto")?.addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab?.id) return setLiveStatus("Focus a job tab first.");
    await ensureScriptsIfHttp(tab);
    const autoSub = currentState.settings?.autoSubmitEnabled !== false;
    setLiveStatus(autoSub ? "Tailoring, filling & auto-submitting..." : "Tailoring & filling for review...");
    const r = await chrome.runtime
      .sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: { tabId: tab.id, options: { autoSubmit: autoSub, tailorResume: true } }
      })
      .catch(() => null);
    setLiveStatus(r?.ok ? "Running on active tab!" : `${r?.error || "Failed"}`);
  });

  document.getElementById("sp-fast-auto")?.addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab?.id) return setLiveStatus("Focus a job tab first.");
    await ensureScriptsIfHttp(tab);
    const autoSub = currentState.settings?.autoSubmitEnabled !== false;
    setLiveStatus(autoSub ? "Fast filling & auto-submitting..." : "Fast filling for review...");
    const r = await chrome.runtime
      .sendMessage({
        type: "START_FULL_AUTO_APPLY",
        payload: { tabId: tab.id, options: { autoSubmit: autoSub, tailorResume: false } }
      })
      .catch(() => null);
    setLiveStatus(r?.ok ? "Fast Apply running!" : `${r?.error || "Failed"}`);
  });

  document.getElementById("sp-fill-only")?.addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab?.id) return setLiveStatus("Focus a job tab first.");
    await ensureScriptsIfHttp(tab);
    setLiveStatus("Filling current screen...");
    const r = await chrome.runtime
      .sendMessage({
        type: "RUN_TAB_AUTOFILL",
        payload: { tabId: tab.id, options: { fillOpenEndedWithAI: true } }
      })
      .catch(() => null);
    setLiveStatus(
      r?.ok && r.filledCount > 0 ? `✓ Filled ${r.filledCount} field(s) (no submit)` : "Expand the application form first."
    );
  });

  chrome.tabs?.onActivated?.addListener(() => refreshTabContext());
  chrome.tabs?.onUpdated?.addListener((_id, info, tab) => {
    if (tab?.active && (info.status === "complete" || info.url)) refreshTabContext();
  });

  chrome.storage?.onChanged?.addListener(async (changes, area) => {
    if (area !== "local") return;
    const latest = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" }).catch(() => null);
    if (latest?.state) {
      renderSafetyPill(latest.state);
      renderVaultContent(latest.state);
    }
    if (changes.jobify_auto_apply_session) {
      setLiveStatus(latest?.autoApplyStatus?.stepLabel || "");
    } else if (latest?.autoApplyStatus?.stepLabel) {
      setLiveStatus(latest.autoApplyStatus.stepLabel);
    }
  });
}

initSidePanel();
