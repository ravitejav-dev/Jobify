// Jobify In-Page Copilot — Simplify-Inspired Minimal Edge Pill, Compact 3-Tab Panel & Autonomous Take-Control HUD
(function initJobifyCopilotWidget() {
  if (window.__JOBIFY_WIDGET_LOADED__) return;
  window.__JOBIFY_WIDGET_LOADED__ = true;

  const IS_TOP_FRAME = (() => {
    try {
      return window === window.top;
    } catch (_) {
      return false;
    }
  })();

  let appState = null;
  let pageMeta = null;
  let analysis = null;
  let activeTab = "autofill"; // "autofill" | "keywords" | "profile"
  let drawerOpen = false;
  let userMinimized = false;
  let hiddenForTab = false;
  let pillTopPx = 148;
  let latestTailoredRecord = null;
  let autoApplyStatus = null;
  let collapseTimer = null;
  let shadowRoot = null;
  let hostEl = null;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function safeSendMessage(message) {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime?.id) {
        return { ok: false, contextInvalidated: true, error: "Extension reloaded — refresh this tab once." };
      }
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/Extension context invalidated/i.test(msg)) {
        return { ok: false, contextInvalidated: true, error: "Extension updated — refresh this tab once." };
      }
      return { ok: false, error: msg };
    }
  }

  async function refreshStateAndAnalyze() {
    if (!window.__JOBIFY_ADAPTERS__) return;
    pageMeta = window.__JOBIFY_ADAPTERS__.extractJobMetadata(document);
    const stateResp = await safeSendMessage({ type: "GET_ALL_STATE" });
    if (stateResp?.contextInvalidated) return;
    appState = stateResp?.state || null;
    if (stateResp && "autoApplyStatus" in stateResp) {
      const incoming = stateResp.autoApplyStatus;
      if (!incoming) {
        if (!autoApplyStatus?.running) autoApplyStatus = null;
      } else if ((incoming.updatedAt || 0) >= (autoApplyStatus?.updatedAt || 0)) {
        autoApplyStatus = incoming;
      }
    }

    if (pageMeta && appState) {
      const normHref = location.href.split("?")[0].split("#")[0];
      const compLow = (pageMeta.company || "").toLowerCase();
      latestTailoredRecord =
        (appState.tailoredResumes || []).find(
          (r) =>
            (r.url && r.url.split("?")[0].split("#")[0] === normHref) ||
            (compLow && compLow !== "company" && (r.company || "").toLowerCase() === compLow)
        ) || null;

      if (pageMeta.isRelevantPage) {
        const res = await safeSendMessage({
          type: "ANALYZE_JOB_PAGE",
          payload: { jobMeta: pageMeta }
        });
        if (res?.ok) analysis = res;
      }
    }
  }

  function showToast(text, tone = "info") {
    if (!shadowRoot) return;
    const toast = shadowRoot.getElementById("jb-toast");
    if (!toast) return;
    toast.textContent = text;
    toast.className = `jb-toast show ${tone}`;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      toast.classList.remove("show");
    }, 3200);
  }

  // navigator.clipboard rejects when the page isn't focused or the click gesture has expired
  // (for example after a slow Gemini call), so fall back to execCommand and report the result.
  async function copyText(value) {
    const text = String(value ?? "");
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {}
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0;";
    (document.body || document.documentElement).appendChild(ta);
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

  function downloadBase64Pdf(base64, fileName) {
    if (!base64) return;
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName || "Raviteja_Velanati_Tailored_Resume.pdf";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // Inline "AI" chip strictly on genuine open-ended textareas / question fields
  function injectInlineAiButtons() {
    if (!window.__JOBIFY_ADAPTERS__ || !appState) return;
    const openFields = window.__JOBIFY_ADAPTERS__.findOpenEndedFields(appState.profile, pageMeta);
    for (const item of openFields) {
      const el = item.element;
      if (!el || el.dataset.jobifyInlineAi === "1") continue;
      el.dataset.jobifyInlineAi = "1";

      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "jb-inline-ai-wrap";
      badge.textContent = "AI Answer";
      badge.title = "Draft tailored response with Jobify";
      Object.assign(badge.style, {
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        marginTop: "5px",
        marginBottom: "4px",
        padding: "3px 9px",
        fontSize: "11.5px",
        fontWeight: "600",
        fontFamily:
          'ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Inter", Roboto, "Helvetica Neue", Arial, sans-serif',
        lineHeight: "1.4",
        color: "#4338ca",
        background: "#eef2ff",
        border: "1px solid #c7d2fe",
        borderRadius: "999px",
        cursor: "pointer",
        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)"
      });

      badge.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const orig = badge.textContent;
        badge.textContent = "Drafting...";
        badge.disabled = true;
        try {
          const resp = await safeSendMessage({
            type: "ANSWER_APPLICATION_QUESTION",
            payload: {
              questionCtx: {
                label: item.label,
                fieldType: item.fieldType,
                maxLength: item.maxLength
              },
              jobMeta: pageMeta,
              saveToVault: true
            }
          });
          if (resp?.ok && resp.answer) {
            window.__JOBIFY_ADAPTERS__.setNativeValue(el, resp.answer);
            badge.textContent = "✅ Filled";
            setTimeout(() => {
              badge.textContent = orig;
            }, 2000);
          } else {
            badge.textContent = "⚠️ Retry";
          }
        } catch (_) {
          badge.textContent = orig;
        } finally {
          badge.disabled = false;
        }
      });

      if (el.parentElement) {
        el.insertAdjacentElement("afterend", badge);
      }
    }
  }

  // Strict manual submission auto-tracker: ONLY logs Applied when clicking an actual final Submit button on a real candidate form
  function attachSubmitAutoTracker() {
    if (window.__JOBIFY_SUBMIT_TRACKED__) return;
    window.__JOBIFY_SUBMIT_TRACKED__ = true;

    document.addEventListener(
      "click",
      (e) => {
        if (!e.isTrusted) return; // Ignore programmatic clicks from Auto-Apply (service_worker logs those directly)
        const btn = e.target?.closest?.("button, input[type='submit'], [role='button']");
        if (!btn) return;
        const adapters = window.__JOBIFY_ADAPTERS__;
        if (!adapters || !appState || appState.settings?.autoSaveSubmittedJobs === false) return;

        const preMeta = adapters.extractJobMetadata?.(document);
        if (!preMeta?.hasCandidateForm || preMeta.isAuthWall) return;

        const wizardBtns = adapters.findWizardButtons?.({ includeDisabled: false });
        if (!wizardBtns?.submitBtn || wizardBtns.submitBtn !== btn) return;

        const snapshotCompany = preMeta.company;
        const snapshotTitle = preMeta.title;
        const snapshotLocation = preMeta.location;
        const snapshotAts = preMeta.ats;
        const snapshotUrl = location.href;
        const snapshotScore = analysis?.match?.matchScore || 88;

        setTimeout(() => {
          const explicitConfirm = Boolean(adapters.detectSubmissionConfirmation?.(document));
          const postMeta = adapters.extractJobMetadata?.(document);
          const hasErrors = Boolean(adapters.detectFormValidationErrors?.(document)?.hasErrors);
          const formCleanlyGone =
            !postMeta?.hasCandidateForm &&
            !postMeta?.isAuthWall &&
            !hasErrors &&
            !adapters.findWizardButtons?.()?.submitBtn &&
            !adapters.findWizardButtons?.()?.nextBtn;

          if (!explicitConfirm && !formCleanlyGone) return;

          safeSendMessage({
            type: "UPSERT_APPLICATION",
            payload: {
              application: {
                company: snapshotCompany || "Company",
                role: snapshotTitle || document.title,
                location: snapshotLocation || "",
                ats: snapshotAts || "Career Portal",
                url: snapshotUrl,
                status: "Applied",
                matchScore: snapshotScore,
                notes: "Auto-logged on candidate form submission"
              }
            }
          });
        }, 1400);
      },
      true
    );
  }

  async function executeLocalAutofill({ resumeChoice, fillOpenEndedWithAI = true, onStepProgress = null } = {}) {
    await refreshStateAndAnalyze();
    if (!appState) return { filledCount: 0 };

    let resumePdfPayload = null;
    if (appState.settings?.autoAttachResumePdf !== false) {
      const selectedId =
        resumeChoice || latestTailoredRecord?.id || appState.settings?.defaultResumeVariant || "one_page";
      const pdfResp = await safeSendMessage({
        type: "GET_RESUME_PDF_BYTES",
        payload: { variantOrId: selectedId, company: pageMeta?.company || "" }
      });
      if (pdfResp?.ok) resumePdfPayload = pdfResp;
    }

    const latestCl =
      (appState.coverLetters || []).find((c) => c.url && location.href.startsWith(c.url.split("?")[0])) ||
      (appState.coverLetters || [])[0] ||
      null;

    return window.__JOBIFY_ADAPTERS__.runFullAutofill({
      profile: appState.profile,
      credentials: appState.credentials,
      savedAnswers: appState.savedAnswers || [],
      resumePdfPayload,
      coverLetterText: latestCl?.coverLetter || "",
      fillOpenEndedWithAI,
      jobMeta: pageMeta,
      onProgress: onStepProgress
    });
  }

  async function executeAutofillFromUI({ resumeChoice, fillOpenEndedWithAI = true, buttonEl = null } = {}) {
    await refreshStateAndAnalyze();
    if (!appState) return { filledCount: 0 };

    const setStatusText = (msg) => {
      if (buttonEl) buttonEl.textContent = msg;
    };

    const gateRes = await window.__JOBIFY_ADAPTERS__?.ensureApplicationFormOpen?.();
    if (gateRes?.clickedApplyGate) {
      setStatusText("Opening form...");
      await new Promise((r) => setTimeout(r, 450));
    }

    setStatusText("Filling fields...");
    const selectedResume =
      resumeChoice || latestTailoredRecord?.id || appState.settings?.defaultResumeVariant || "one_page";
    const multiResp = await safeSendMessage({
      type: "RUN_TAB_AUTOFILL",
      payload: {
        options: {
          resumeChoice: selectedResume,
          fillOpenEndedWithAI,
          topJobMeta: pageMeta,
          skipApplyGate: true
        }
      }
    });

    if (multiResp?.contextInvalidated) {
      showToast("Extension updated — refresh this tab once.", "warn");
      return { filledCount: 0 };
    }

    let filledCount = multiResp?.ok ? multiResp.filledCount || 0 : 0;
    if (!multiResp?.ok) {
      const localRes = await executeLocalAutofill({
        resumeChoice: selectedResume,
        fillOpenEndedWithAI,
        onStepProgress: setStatusText
      });
      filledCount = localRes?.filledCount || 0;
    }

    injectInlineAiButtons();
    await refreshStateAndAnalyze();

    if (filledCount > 0) {
      showToast(`⚡ Autofilled ${filledCount} field(s)!`, "success");
    } else if (gateRes?.navigatingHref) {
      showToast("↗ Opening application form...", "info");
    } else {
      showToast("No empty form fields found on this screen yet.", "warn");
    }
    return { filledCount };
  }

  function getTrackedStatusForPage() {
    if (!appState?.applications?.length) return null;
    const cleanUrl = location.href.split("#")[0];
    const match = appState.applications.find((a) => a.url && a.url.split("#")[0] === cleanUrl);
    return match?.status || null;
  }

  function buildStyles() {
    return `
      :host {
        all: initial;
      }

      /* Design System v2 tokens + page-style reset. The host element carries an inline
         all:initial, so fonts and colors are re-established on every top-level surface. */
      .jb-control-frame,
      .jb-toast,
      .jb-edge-pill,
      .jb-hud,
      .jb-drawer {
        --jb-brand: #4f46e5;
        --jb-brand-hover: #4338ca;
        --jb-brand-soft: #eef2ff;
        --jb-brand-border: #c7d2fe;
        --jb-brand-ring: rgba(79, 70, 229, 0.18);
        --jb-brand-gradient: linear-gradient(135deg, #6366f1 0%, #8b5cf6 55%, #06b6d4 100%);
        --jb-surface: #ffffff;
        --jb-surface-2: #f9fafb;
        --jb-surface-3: #f3f4f6;
        --jb-border: #e5e7eb;
        --jb-border-strong: #d1d5db;
        --jb-text: #0b1220;
        --jb-text-2: #374151;
        --jb-muted: #6b7280;
        --jb-faint: #9ca3af;
        --jb-success: #047857;
        --jb-success-soft: #ecfdf5;
        --jb-success-border: #a7f3d0;
        --jb-warning: #b45309;
        --jb-warning-soft: #fffbeb;
        --jb-warning-border: #fde68a;
        --jb-shadow-xs: 0 1px 2px rgba(16, 24, 40, 0.05);
        --jb-shadow-sm: 0 1px 3px rgba(16, 24, 40, 0.08), 0 1px 2px rgba(16, 24, 40, 0.04);
        --jb-shadow-md: 0 8px 24px -6px rgba(16, 24, 40, 0.12), 0 2px 6px rgba(16, 24, 40, 0.05);
        --jb-shadow-lg: 0 24px 48px -12px rgba(16, 24, 40, 0.22);
        --jb-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
        color: #374151;
        font-size: 13px;
        font-weight: 400;
        font-style: normal;
        line-height: 1.5;
        letter-spacing: normal;
        word-spacing: normal;
        text-align: left;
        text-transform: none;
        text-decoration: none;
        text-shadow: none;
        white-space: normal;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
        text-rendering: optimizeLegibility;
      }
      *,
      *::before,
      *::after {
        box-sizing: border-box;
        font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Inter", "Adwaita Sans",
          Roboto, "Helvetica Neue", Arial, "Noto Sans", system-ui, sans-serif;
      }
      button,
      input,
      select,
      textarea {
        margin: 0;
        font-size: inherit;
        line-height: inherit;
        letter-spacing: inherit;
        color: inherit;
      }
      button:focus-visible,
      select:focus-visible,
      input:focus-visible {
        outline: 2px solid rgba(79, 70, 229, 0.55);
        outline-offset: 2px;
      }

      /* Subtle take-control viewport frame during active auto-apply */
      .jb-control-frame {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483644;
        border: 3px solid rgba(79, 70, 229, 0.7);
        box-shadow: inset 0 0 24px rgba(79, 70, 229, 0.16);
        display: none;
      }
      .jb-control-frame.active {
        display: block;
      }

      /* Right-edge docked pill (small, always reachable, never blocks the page) */
      .jb-edge-pill {
        position: fixed;
        right: 0;
        top: 148px;
        z-index: 2147483645;
        display: flex;
        align-items: center;
        gap: 8px;
        height: 38px;
        padding: 0 12px 0 7px;
        background: rgba(255, 255, 255, 0.96);
        -webkit-backdrop-filter: saturate(180%) blur(12px);
        backdrop-filter: saturate(180%) blur(12px);
        color: var(--jb-text);
        border: 1px solid var(--jb-border);
        border-right: none;
        border-radius: 999px 0 0 999px;
        box-shadow: var(--jb-shadow-md);
        cursor: pointer;
        user-select: none;
        transition: padding-right 0.18s var(--jb-ease), border-color 0.18s var(--jb-ease), box-shadow 0.18s var(--jb-ease);
      }
      .jb-edge-pill:hover {
        padding-right: 14px;
        border-color: var(--jb-brand-border);
        box-shadow: 0 12px 28px -8px rgba(79, 70, 229, 0.3), 0 2px 6px rgba(16, 24, 40, 0.06);
      }
      .jb-edge-logo {
        width: 24px;
        height: 24px;
        flex-shrink: 0;
        border-radius: 8px;
        background: var(--jb-brand-gradient);
        color: #ffffff;
        font-size: 12.5px;
        font-weight: 750;
        line-height: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 1px 2px rgba(79, 70, 229, 0.3);
      }
      .jb-edge-score {
        font-size: 12.5px;
        font-weight: 650;
        color: var(--jb-text);
        letter-spacing: -0.01em;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .jb-edge-hide {
        display: none;
        width: 18px;
        height: 18px;
        margin-left: -2px;
        padding: 0;
        border: none;
        border-radius: 50%;
        background: transparent;
        color: var(--jb-faint);
        font-size: 10.5px;
        line-height: 18px;
        text-align: center;
        cursor: pointer;
      }
      .jb-edge-pill:hover .jb-edge-hide {
        display: inline-block;
      }
      .jb-edge-hide:hover {
        background: #fef2f2;
        color: #dc2626;
      }

      /* Floating progress HUD during autonomous auto-apply */
      .jb-hud {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483647;
        width: 360px;
        max-width: calc(100vw - 24px);
        padding: 12px 14px;
        background: rgba(17, 24, 39, 0.96);
        -webkit-backdrop-filter: blur(12px);
        backdrop-filter: blur(12px);
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 14px;
        color: #f9fafb;
        box-shadow: 0 24px 48px -12px rgba(16, 24, 40, 0.45), 0 0 0 1px rgba(99, 102, 241, 0.22);
        display: none;
        transition: opacity 0.22s var(--jb-ease), transform 0.22s var(--jb-ease);
      }
      .jb-hud.returning {
        opacity: 0;
        transform: translateY(-10px) scale(0.96);
      }
      .jb-hud-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 6px;
      }
      .jb-hud-badge {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        font-size: 11px;
        font-weight: 650;
        color: #a5b4fc;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .jb-pulse-dot {
        width: 7px;
        height: 7px;
        flex-shrink: 0;
        border-radius: 50%;
        background: #818cf8;
        box-shadow: 0 0 0 0 rgba(129, 140, 248, 0.55);
        animation: jbPulse 1.6s var(--jb-ease) infinite;
      }
      @keyframes jbPulse {
        0% { box-shadow: 0 0 0 0 rgba(129, 140, 248, 0.55); }
        70% { box-shadow: 0 0 0 6px rgba(129, 140, 248, 0); }
        100% { box-shadow: 0 0 0 0 rgba(129, 140, 248, 0); }
      }
      .jb-hud-step {
        margin-bottom: 2px;
        font-size: 13.5px;
        font-weight: 650;
        line-height: 1.35;
        color: #ffffff;
      }
      .jb-hud-detail {
        font-size: 12px;
        line-height: 1.45;
        color: #d1d5db;
      }
      .jb-hud-stop {
        flex-shrink: 0;
        height: 24px;
        padding: 0 9px;
        background: rgba(248, 113, 113, 0.12);
        color: #fca5a5;
        border: 1px solid rgba(248, 113, 113, 0.35);
        border-radius: 7px;
        font-size: 11.5px;
        font-weight: 600;
        line-height: 22px;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease);
      }
      .jb-hud-stop:hover {
        background: rgba(248, 113, 113, 0.24);
      }
      .jb-hud-actions {
        gap: 8px;
        margin-top: 10px;
      }
      .jb-hud-btn {
        height: 32px;
        padding: 0 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease), border-color 0.15s var(--jb-ease);
      }
      .jb-hud-btn.warn {
        flex: 1;
        border: 1px solid rgba(251, 191, 36, 0.4);
        background: rgba(251, 191, 36, 0.12);
        color: #fde68a;
      }
      .jb-hud-btn.warn:hover {
        background: rgba(251, 191, 36, 0.2);
      }
      .jb-hud-btn.primary {
        border: 1px solid transparent;
        background: #4f46e5;
        color: #ffffff;
      }
      .jb-hud-btn.primary:hover {
        background: #6366f1;
      }

      /* Compact copilot panel */
      .jb-drawer {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483646;
        width: 360px;
        max-width: calc(100vw - 24px);
        max-height: min(620px, calc(100vh - 32px));
        background: var(--jb-surface);
        color: var(--jb-text-2);
        border: 1px solid var(--jb-border);
        border-radius: 16px;
        box-shadow: var(--jb-shadow-lg), 0 2px 6px rgba(16, 24, 40, 0.05);
        display: none;
        flex-direction: column;
        overflow: hidden;
        animation: jbDrawerIn 0.2s var(--jb-ease);
      }
      .jb-drawer.open {
        display: flex;
      }
      @keyframes jbDrawerIn {
        from { opacity: 0; transform: translateY(-6px); }
        to { opacity: 1; transform: translateY(0); }
      }

      .jb-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 12px 14px 10px;
        background: var(--jb-surface);
      }
      .jb-brand {
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
      }
      .jb-brand-logo {
        width: 26px;
        height: 26px;
        flex-shrink: 0;
        border-radius: 8px;
        background: var(--jb-brand-gradient);
        color: #ffffff;
        font-size: 13px;
        font-weight: 750;
        line-height: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 1px 2px rgba(79, 70, 229, 0.25);
      }
      .jb-brand-title {
        font-size: 14px;
        font-weight: 700;
        letter-spacing: -0.01em;
        color: var(--jb-text);
      }
      .jb-hdr-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .jb-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 28px;
        min-width: 28px;
        padding: 0 9px;
        background: var(--jb-surface);
        color: var(--jb-text-2);
        border: 1px solid var(--jb-border);
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease), border-color 0.15s var(--jb-ease), color 0.15s var(--jb-ease);
      }
      .jb-icon-btn:hover {
        background: var(--jb-surface-2);
        border-color: var(--jb-border-strong);
        color: var(--jb-text);
      }
      #jb-close {
        width: 28px;
        padding: 0;
        color: var(--jb-muted);
      }

      .jb-tabs {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 2px;
        margin: 0 14px;
        padding: 3px;
        background: var(--jb-surface-3);
        border-radius: 10px;
      }
      .jb-tab {
        height: 30px;
        padding: 0 6px;
        background: transparent;
        border: none;
        border-radius: 8px;
        color: var(--jb-muted);
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease), color 0.15s var(--jb-ease), box-shadow 0.15s var(--jb-ease);
      }
      .jb-tab:hover {
        color: var(--jb-text);
      }
      .jb-tab.active {
        background: var(--jb-surface);
        color: var(--jb-text);
        box-shadow: var(--jb-shadow-sm);
      }

      .jb-body {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        padding: 12px 14px 14px;
        font-size: 13px;
        line-height: 1.5;
        scrollbar-width: thin;
        scrollbar-color: #d1d5db transparent;
      }

      .jb-job-box {
        margin-bottom: 12px;
        padding: 12px;
        background: var(--jb-surface-2);
        border: 1px solid var(--jb-border);
        border-radius: 12px;
      }
      .jb-job-top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
      }
      .jb-job-main {
        min-width: 0;
      }
      .jb-job-title {
        font-size: 14px;
        font-weight: 650;
        line-height: 1.35;
        letter-spacing: -0.01em;
        color: var(--jb-text);
      }
      .jb-job-sub {
        margin-top: 2px;
        font-size: 12px;
        line-height: 1.4;
        color: var(--jb-muted);
      }
      .jb-match-pill {
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        background: var(--jb-success-soft);
        color: var(--jb-success);
        border: 1px solid var(--jb-success-border);
        font-size: 11.5px;
        font-weight: 650;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .jb-match-pill::before {
        content: "";
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #10b981;
      }
      .jb-meta-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 10px;
      }
      .jb-mini-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        background: var(--jb-surface);
        border: 1px solid var(--jb-border);
        color: var(--jb-text-2);
        font-size: 11.5px;
        font-weight: 600;
        white-space: nowrap;
      }
      .jb-job-top > .jb-mini-chip {
        flex-shrink: 0;
      }
      .jb-mini-chip.comp {
        background: var(--jb-success-soft);
        border-color: var(--jb-success-border);
        color: var(--jb-success);
      }
      .jb-mini-chip.warn {
        background: var(--jb-warning-soft);
        border-color: var(--jb-warning-border);
        color: var(--jb-warning);
        cursor: pointer;
      }
      .jb-mini-chip.warn:hover {
        border-color: #fcd34d;
      }

      .jb-btn {
        width: 100%;
        min-height: 36px;
        padding: 0 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        border: 1px solid transparent;
        border-radius: 10px;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.25;
        text-align: center;
        cursor: pointer;
        transition: background-color 0.16s var(--jb-ease), border-color 0.16s var(--jb-ease), color 0.16s var(--jb-ease),
          box-shadow 0.16s var(--jb-ease), transform 0.16s var(--jb-ease);
      }
      .jb-btn:disabled {
        opacity: 0.55;
        cursor: wait;
        transform: none;
        box-shadow: none;
      }
      .jb-btn.hero {
        min-height: 40px;
        background: var(--jb-brand);
        color: #ffffff;
        font-size: 13.5px;
        box-shadow: var(--jb-shadow-xs);
      }
      .jb-btn.hero:hover:not(:disabled) {
        background: var(--jb-brand-hover);
        transform: translateY(-1px);
        box-shadow: 0 6px 16px -6px rgba(79, 70, 229, 0.55);
      }
      .jb-btn.primary-soft {
        background: var(--jb-brand-soft);
        color: var(--jb-brand-hover);
        border-color: var(--jb-brand-border);
      }
      .jb-btn.primary-soft:hover:not(:disabled) {
        background: #e0e7ff;
      }
      .jb-btn.secondary {
        background: var(--jb-surface);
        color: var(--jb-text-2);
        border-color: var(--jb-border-strong);
      }
      .jb-btn.secondary:hover:not(:disabled) {
        background: var(--jb-surface-2);
        color: var(--jb-text);
      }
      .jb-btn.sm {
        min-height: 32px;
        padding: 0 10px;
        border-radius: 9px;
        font-size: 12px;
      }

      .jb-row {
        display: flex;
        gap: 8px;
        margin-top: 8px;
      }
      .jb-row > .jb-btn {
        flex: 1 1 0;
        min-width: 0;
      }
      #jb-run-tailor {
        margin-bottom: 8px;
      }
      #jb-open-vault {
        margin-top: 12px;
      }

      .jb-resume-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 12px;
        padding-top: 12px;
        border-top: 1px solid var(--jb-border);
      }
      .jb-select {
        flex: 1;
        min-width: 0;
        height: 34px;
        padding: 0 30px 0 10px;
        background: var(--jb-surface)
          url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")
          no-repeat right 10px center / 14px 14px;
        color: var(--jb-text);
        border: 1px solid var(--jb-border-strong);
        border-radius: 9px;
        font-size: 12.5px;
        font-weight: 500;
        -webkit-appearance: none;
        appearance: none;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
        transition: border-color 0.15s var(--jb-ease), box-shadow 0.15s var(--jb-ease);
      }
      .jb-select:hover {
        border-color: var(--jb-faint);
      }
      .jb-select:focus {
        outline: none;
        border-color: var(--jb-brand);
        box-shadow: 0 0 0 3px var(--jb-brand-ring);
      }
      .jb-sm-btn {
        flex-shrink: 0;
        height: 34px;
        padding: 0 11px;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        background: var(--jb-brand-soft);
        color: var(--jb-brand-hover);
        border: 1px solid var(--jb-brand-border);
        border-radius: 9px;
        font-size: 12.5px;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease);
      }
      .jb-sm-btn:hover:not(:disabled) {
        background: #e0e7ff;
      }
      .jb-sm-btn:disabled {
        opacity: 0.55;
        cursor: wait;
      }
      .jb-resume-bar .jb-icon-btn {
        width: 34px;
        height: 34px;
        padding: 0;
        flex-shrink: 0;
      }

      .jb-footer-strip {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 12px;
        padding-top: 12px;
        border-top: 1px solid var(--jb-border);
      }
      .jb-footer-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .jb-toggle-lbl {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-size: 12.5px;
        font-weight: 560;
        color: var(--jb-text-2);
        cursor: pointer;
        user-select: none;
      }
      .jb-toggle-lbl input[type="checkbox"] {
        -webkit-appearance: none;
        appearance: none;
        position: relative;
        flex-shrink: 0;
        width: 30px;
        height: 18px;
        border-radius: 999px;
        background: var(--jb-border-strong);
        cursor: pointer;
        transition: background-color 0.18s var(--jb-ease);
      }
      .jb-toggle-lbl input[type="checkbox"]::before {
        content: "";
        position: absolute;
        top: 2px;
        left: 2px;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: #ffffff;
        box-shadow: 0 1px 2px rgba(16, 24, 40, 0.2);
        transition: transform 0.18s var(--jb-ease);
      }
      .jb-toggle-lbl input[type="checkbox"]:checked {
        background: var(--jb-brand);
      }
      .jb-toggle-lbl input[type="checkbox"]:checked::before {
        transform: translateX(12px);
      }
      .jb-save-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 28px;
        padding: 0 10px;
        background: var(--jb-surface);
        color: var(--jb-text-2);
        border: 1px solid var(--jb-border);
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.15s var(--jb-ease), border-color 0.15s var(--jb-ease), color 0.15s var(--jb-ease);
      }
      .jb-save-chip:hover {
        background: var(--jb-surface-2);
        border-color: var(--jb-border-strong);
        color: var(--jb-text);
      }
      .jb-save-chip.saved {
        background: var(--jb-success-soft);
        color: var(--jb-success);
        border-color: var(--jb-success-border);
      }

      /* Keywords tab */
      .jb-score-box {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 12px;
        padding: 12px;
        background: var(--jb-surface-2);
        border: 1px solid var(--jb-border);
        border-radius: 12px;
      }
      .jb-score-title {
        font-size: 13px;
        font-weight: 650;
        color: var(--jb-text);
      }
      .jb-score-sub {
        margin-top: 1px;
        font-size: 12px;
        color: var(--jb-muted);
      }
      .jb-score-big {
        flex-shrink: 0;
        font-size: 22px;
        font-weight: 700;
        letter-spacing: -0.02em;
        color: var(--jb-brand);
        font-variant-numeric: tabular-nums;
      }
      .jb-sec-lbl {
        margin: 16px 0 8px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: var(--jb-muted);
      }
      .jb-sec-lbl.first {
        margin-top: 0;
      }
      .jb-chip {
        display: inline-flex;
        align-items: center;
        height: 22px;
        margin: 0 4px 6px 0;
        padding: 0 8px;
        border-radius: 999px;
        font-size: 11.5px;
        font-weight: 600;
        white-space: nowrap;
      }
      .jb-chip.match {
        background: var(--jb-success-soft);
        color: var(--jb-success);
        border: 1px solid var(--jb-success-border);
      }
      .jb-chip.miss {
        background: var(--jb-warning-soft);
        color: var(--jb-warning);
        border: 1px solid var(--jb-warning-border);
      }
      .jb-empty-note {
        font-size: 12.5px;
        color: var(--jb-muted);
      }

      /* Profile quick-copy tab */
      .jb-copy-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px;
      }
      .jb-copy-item {
        position: relative;
        display: block;
        width: 100%;
        min-width: 0;
        padding: 7px 10px;
        background: var(--jb-surface);
        border: 1px solid var(--jb-border);
        border-radius: 10px;
        text-align: left;
        overflow: hidden;
        cursor: pointer;
        transition: border-color 0.15s var(--jb-ease), background-color 0.15s var(--jb-ease);
      }
      .jb-copy-item::after {
        content: "";
        position: absolute;
        top: 8px;
        right: 8px;
        width: 12px;
        height: 12px;
        background: var(--jb-brand);
        -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='9' y='9' width='12' height='12' rx='2'/%3E%3Cpath d='M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'/%3E%3C/svg%3E") center / contain no-repeat;
        mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='9' y='9' width='12' height='12' rx='2'/%3E%3Cpath d='M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'/%3E%3C/svg%3E") center / contain no-repeat;
        opacity: 0;
        transition: opacity 0.15s var(--jb-ease);
      }
      .jb-copy-item:hover {
        border-color: var(--jb-brand-border);
        background: #f8f9ff;
      }
      .jb-copy-item:hover::after {
        opacity: 1;
      }
      .jb-copy-item:active {
        background: var(--jb-brand-soft);
      }
      .jb-copy-k {
        display: block;
        padding-right: 14px;
        font-size: 10.5px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--jb-muted);
      }
      .jb-copy-v {
        display: block;
        margin-top: 1px;
        font-size: 12.5px;
        font-weight: 600;
        color: var(--jb-text);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .jb-sa-card {
        margin-bottom: 6px;
        padding: 9px 11px;
        background: var(--jb-surface);
        border: 1px solid var(--jb-border);
        border-radius: 10px;
        cursor: pointer;
        transition: border-color 0.15s var(--jb-ease), background-color 0.15s var(--jb-ease);
      }
      .jb-sa-card:hover {
        border-color: var(--jb-brand-border);
        background: #f8f9ff;
      }
      .jb-sa-q {
        margin-bottom: 2px;
        font-size: 12.5px;
        font-weight: 650;
        color: var(--jb-text);
      }
      .jb-sa-a {
        display: -webkit-box;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        font-size: 12px;
        line-height: 1.45;
        color: var(--jb-muted);
      }

      .jb-toast {
        position: fixed;
        top: 16px;
        right: 388px;
        z-index: 2147483647;
        display: flex;
        align-items: center;
        gap: 8px;
        max-width: 340px;
        padding: 9px 14px;
        background: #111827;
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 12px;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.4;
        box-shadow: var(--jb-shadow-lg);
        opacity: 0;
        transform: translateY(-6px);
        pointer-events: none;
        transition: opacity 0.18s var(--jb-ease), transform 0.18s var(--jb-ease);
      }
      .jb-toast::before {
        content: "";
        width: 7px;
        height: 7px;
        flex-shrink: 0;
        border-radius: 50%;
        background: #a5b4fc;
      }
      .jb-toast.show {
        opacity: 1;
        transform: translateY(0);
      }
      .jb-toast.success::before {
        background: #34d399;
      }
      .jb-toast.warn::before {
        background: #fbbf24;
      }

      @media (prefers-reduced-motion: reduce) {
        .jb-drawer,
        .jb-pulse-dot {
          animation: none;
        }
        .jb-edge-pill,
        .jb-hud,
        .jb-btn,
        .jb-tab,
        .jb-toast {
          transition: none;
        }
      }
    `;
  }

  function renderPill() {
    if (!shadowRoot) return;
    const pill = shadowRoot.getElementById("jb-pill");
    const scoreEl = shadowRoot.getElementById("jb-pill-score");
    if (!pill || !scoreEl) return;

    const isHudActive = Boolean(
      autoApplyStatus &&
        (autoApplyStatus.running ||
          ["completed", "ready_for_review", "needs_review", "paused_captcha", "paused_otp", "error"].includes(
            autoApplyStatus.stage
          ))
    );

    if (hiddenForTab || drawerOpen || (isHudActive && autoApplyStatus?.running)) {
      pill.style.display = "none";
      return;
    }

    if (!pageMeta?.isRelevantPage) {
      pill.style.display = "none";
      return;
    }

    pill.style.display = "flex";
    pill.style.top = `${pillTopPx}px`;

    const trackedStatus = getTrackedStatusForPage();
    const isSubmitted =
      trackedStatus === "Applied" ||
      autoApplyStatus?.stage === "completed" ||
      Boolean(window.__JOBIFY_ADAPTERS__?.detectSubmissionConfirmation?.(document));

    if (isSubmitted) {
      scoreEl.textContent = "✓ Applied";
    } else if (pageMeta.pageType === "job_board") {
      scoreEl.textContent = "Copilot";
    } else {
      const sc = analysis?.match?.matchScore || 88;
      scoreEl.textContent = `${sc}%`;
    }
  }

  function renderAutoApplyHud() {
    if (!shadowRoot) return;
    const hud = shadowRoot.getElementById("jb-hud");
    const frame = shadowRoot.getElementById("jb-control-frame");
    if (!hud) return;

    const st = autoApplyStatus;
    const isRelevantHud =
      st &&
      (st.running ||
        ["completed", "ready_for_review", "needs_review", "paused_captcha", "paused_otp", "error"].includes(st.stage));

    if (frame) {
      frame.classList.toggle("active", Boolean(st?.running));
    }

    if (!isRelevantHud) {
      hud.style.display = "none";
      return;
    }

    // If auto-apply completed and collapse timer already finished, hide HUD cleanly
    if (!st.running && st._hudDismissed) {
      hud.style.display = "none";
      return;
    }

    hud.style.display = "block";
    const stepEl = shadowRoot.getElementById("jb-hud-step");
    const detEl = shadowRoot.getElementById("jb-hud-detail");
    const stopBtn = shadowRoot.getElementById("jb-hud-stop");
    const badgeTxt = shadowRoot.getElementById("jb-hud-badge-txt");
    const assistActions = shadowRoot.getElementById("jb-hud-assist-actions");

    if (badgeTxt) {
      const qSuffix = st.queuedCount > 0 ? ` · +${st.queuedCount} Queued` : "";
      if (st.running) {
        badgeTxt.textContent = `Jobify Auto-Apply Active${qSuffix}`;
      } else if (st.stage === "needs_review") {
        badgeTxt.textContent = `Needs Your Input · Auto-Submit Armed`;
      } else {
        badgeTxt.textContent = `Jobify Status${qSuffix}`;
      }
    }
    if (stepEl) stepEl.textContent = st.stepLabel || "Working...";
    if (detEl) detEl.textContent = st.detail || "";
    if (stopBtn) stopBtn.style.display = st.running ? "inline-block" : "none";
    if (assistActions) {
      assistActions.style.display = !st.running && st.stage === "needs_review" ? "flex" : "none";
    }
  }

  function renderDrawer() {
    if (!shadowRoot) return;
    const drawer = shadowRoot.getElementById("jb-drawer");
    if (!drawer) return;

    if (autoApplyStatus?.running || hiddenForTab) {
      drawer.classList.remove("open");
      drawer.style.display = "none";
    } else {
      drawer.classList.toggle("open", drawerOpen);
      drawer.style.display = drawerOpen ? "flex" : "none";
    }

    shadowRoot.querySelectorAll(".jb-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === activeTab);
    });

    renderPill();
    renderAutoApplyHud();
    if (drawerOpen && !autoApplyStatus?.running) {
      renderTabContent();
    }
  }

  function renderTabContent() {
    const body = shadowRoot?.getElementById("jb-body");
    if (!body || !appState) return;

    const p = appState.profile?.personal || {};
    const creds = appState.credentials || {};
    const matchScore = analysis?.match?.matchScore || 88;
    const atsTotal = analysis?.atsScore?.totalScore || 85;
    const missingKw = analysis?.atsScore?.keywords?.missing || [];
    const matchedKw = analysis?.atsScore?.keywords?.matched || [];
    const isBoard = pageMeta?.pageType === "job_board";
    const trackedStatus = getTrackedStatusForPage();
    const hasApiKey = Boolean(String(appState.settings?.geminiApiKey || "").trim());

    if (activeTab === "autofill") {
      const resumes = appState.profile?.resumes || [];
      const autoSubOn = appState.settings?.autoSubmitEnabled !== false;
      const compRaw = pageMeta?.compensation?.raw || "";

      body.innerHTML = `
        <div class="jb-job-box">
          <div class="jb-job-top">
            <div class="jb-job-main">
              <div class="jb-job-title">${escapeHtml(isBoard ? `${pageMeta?.company || "Career"} Job Board` : pageMeta?.title || "Active Job Page")}</div>
              <div class="jb-job-sub">${escapeHtml([pageMeta?.company, pageMeta?.location].filter(Boolean).join(" • ") || pageMeta?.ats || "Career Portal")}</div>
            </div>
            ${!isBoard ? `<span class="jb-match-pill">${matchScore}% Match</span>` : `<span class="jb-mini-chip">${escapeHtml(pageMeta?.ats || "Jobs")}</span>`}
          </div>
          <div class="jb-meta-chips">
            <span class="jb-mini-chip">${escapeHtml(pageMeta?.ats || "Portal")}</span>
            ${compRaw ? `<span class="jb-mini-chip comp">${escapeHtml(compRaw)}</span>` : ""}
            ${!hasApiKey ? `<span class="jb-mini-chip warn" id="jb-warn-apikey">🔑 Set Gemini Key in Hub ↗</span>` : ""}
          </div>
        </div>

        <button class="jb-btn hero" id="jb-btn-full-auto">
          Tailor &amp; Auto-Apply
        </button>

        <div class="jb-row">
          <button class="jb-btn primary-soft" id="jb-btn-autofill">
            ⚡ Autofill Page
          </button>
          <button class="jb-btn secondary" id="jb-btn-fast-auto">
            ⚡ Fast Apply
          </button>
        </div>

        <div class="jb-resume-bar">
          <select class="jb-select" id="jb-resume-select" title="Resume PDF to attach">
            ${
              latestTailoredRecord
                ? `<option value="${escapeHtml(latestTailoredRecord.id)}" selected>Tailored: ${escapeHtml(latestTailoredRecord.fileName)}</option>`
                : ""
            }
            ${resumes
              .map(
                (r) =>
                  `<option value="${escapeHtml(r.id)}" ${
                    !latestTailoredRecord && r.id === appState.settings?.defaultResumeVariant ? "selected" : ""
                  }>${escapeHtml(r.label)}</option>`
              )
              .join("")}
          </select>
          <button class="jb-sm-btn" id="jb-btn-tailor-inline" title="Generate tailored 1-page PDF for this job">
            Tailor
          </button>
          ${
            latestTailoredRecord
              ? `<button class="jb-icon-btn" id="jb-dl-resume" title="Download ${escapeHtml(latestTailoredRecord.fileName)}">⬇</button>`
              : ""
          }
        </div>

        <div class="jb-row">
          <button class="jb-btn secondary sm" id="jb-btn-cover-inline" title="Generate & copy/download tailored Cover Letter PDF">
            Cover Letter
          </button>
          <button class="jb-btn secondary sm" id="jb-btn-prep-inline" title="Generate role-specific Interview Prep Cheat-Sheet in Hub">
            Interview Prep
          </button>
        </div>

        <div class="jb-footer-strip">
          <label class="jb-toggle-lbl" title="Click final Submit automatically when all fields pass validation">
            <input type="checkbox" id="jb-chk-autosubmit" ${autoSubOn ? "checked" : ""} />
            <span>Auto-submit</span>
          </label>
          <div class="jb-footer-actions">
            ${
              pageMeta?.isAuthWall
                ? `<button class="jb-save-chip" id="jb-btn-auth" title="Fill portal email & password">Login</button>`
                : ""
            }
            <button class="jb-save-chip ${trackedStatus ? "saved" : ""}" id="jb-btn-bookmark">
              ${trackedStatus === "Applied" ? "✓ Applied" : trackedStatus ? "✓ Saved" : "Save"}
            </button>
          </div>
        </div>
      `;

      body.querySelector("#jb-warn-apikey")?.addEventListener("click", () => {
        safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "vault" } });
      });

      const autoSubChk = body.querySelector("#jb-chk-autosubmit");
      autoSubChk?.addEventListener("change", async () => {
        const enabled = Boolean(autoSubChk.checked);
        appState.settings.autoSubmitEnabled = enabled;
        await safeSendMessage({
          type: "UPDATE_SETTINGS",
          payload: {
            settings: {
              autoSubmitEnabled: enabled,
              autopilotMode: enabled ? "full_auto" : "safe_review"
            }
          }
        });
        showToast(enabled ? "Auto-submit enabled" : "Paused before final submit", "info");
      });

      const startAutoApply = async ({ tailorResume }) => {
        const shouldSubmit = autoSubChk ? Boolean(autoSubChk.checked) : true;
        clearTimeout(collapseTimer);
        drawerOpen = false;
        renderDrawer();
        const r = await safeSendMessage({
          type: "START_FULL_AUTO_APPLY",
          payload: {
            options: {
              autoSubmit: shouldSubmit,
              tailorResume,
              jobMeta: pageMeta
            }
          }
        });
        if (r && !r.ok) {
          drawerOpen = true;
          renderDrawer();
          showToast(`⚠️ ${r.error || "Could not start Auto-Apply"}`, "warn");
        }
      };

      body.querySelector("#jb-btn-full-auto").addEventListener("click", () => startAutoApply({ tailorResume: true }));
      body.querySelector("#jb-btn-fast-auto").addEventListener("click", () => startAutoApply({ tailorResume: false }));

      body.querySelector("#jb-btn-autofill").addEventListener("click", async (e) => {
        const b = e.currentTarget;
        const chosenResume = body.querySelector("#jb-resume-select")?.value;
        b.disabled = true;
        try {
          await executeAutofillFromUI({ resumeChoice: chosenResume, fillOpenEndedWithAI: true, buttonEl: b });
        } finally {
          b.disabled = false;
          b.textContent = "⚡ Autofill Page";
        }
      });

      body.querySelector("#jb-btn-tailor-inline").addEventListener("click", async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = "Tailoring...";
        const resp = await safeSendMessage({
          type: "TAILOR_RESUME",
          payload: { jobMeta: pageMeta }
        });
        b.disabled = false;
        b.textContent = "Tailor";
        if (resp?.ok && resp.record) {
          latestTailoredRecord = resp.record;
          await refreshStateAndAnalyze();
          renderTabContent();
          showToast(`Tailored ${resp.record.fileName} (${resp.record.atsScore}/100)!`, "success");
        } else {
          showToast(`⚠️ ${resp?.error || "Tailoring failed"}`, "warn");
        }
      });

      body.querySelector("#jb-dl-resume")?.addEventListener("click", () => {
        if (latestTailoredRecord?.pdfBase64) {
          downloadBase64Pdf(latestTailoredRecord.pdfBase64, latestTailoredRecord.fileName);
        }
      });

      body.querySelector("#jb-btn-cover-inline")?.addEventListener("click", async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = "Drafting...";
        const resp = await safeSendMessage({
          type: "GENERATE_COVER_LETTER",
          payload: { jobMeta: pageMeta, tone: "Concise & Technical" }
        });
        b.disabled = false;
        b.textContent = "Cover Letter";
        if (resp?.ok && resp.record) {
          const copied = await copyText(resp.record.coverLetter || "");
          const downloaded = Boolean(resp.record.pdfBase64);
          if (downloaded) {
            downloadBase64Pdf(resp.record.pdfBase64, resp.record.fileName);
          }
          const done = [copied && "copied", downloaded && "downloaded"].filter(Boolean).join(" & ");
          showToast(
            done ? `Cover letter ${done}!` : "Cover letter saved. Copy it from Hub → Cover Letter.",
            done ? "success" : "info"
          );
        } else {
          showToast(`⚠️ ${resp?.error || "Cover letter failed"}`, "warn");
        }
      });

      body.querySelector("#jb-btn-prep-inline")?.addEventListener("click", async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = "Preparing...";
        const resp = await safeSendMessage({
          type: "GENERATE_INTERVIEW_PREP",
          payload: { jobMeta: pageMeta }
        });
        b.disabled = false;
        b.textContent = "Interview Prep";
        if (resp?.ok && resp.record) {
          showToast(`Interview Prep ready — opening Hub!`, "success");
          safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "interview" } });
        } else {
          showToast(`⚠️ ${resp?.error || "Interview prep failed"}`, "warn");
        }
      });

      body.querySelector("#jb-btn-auth")?.addEventListener("click", async (clickEv) => {
        let creds = appState.credentials || {};
        if (!(creds.hasPortalPassword ?? Boolean(creds.portalPassword))) {
          showToast("Set Portal Password in Hub → Vault first", "warn");
          safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "vault" } });
          return;
        }
        if (!window.__JOBIFY_ADAPTERS__.isPasswordTrustedHere?.(creds)) {
          // Unrecognised site: only a real click by the user, plus an explicit yes, unlocks the password here.
          if (!clickEv.isTrusted) return;
          const approved = window.confirm(
            `Let Jobify type your portal password on ${location.hostname}?\n\nOnly approve this if you recognise it as the employer's real careers site.`
          );
          if (!approved) return;
          const trustRes = await safeSendMessage({ type: "TRUST_PASSWORD_HOST" });
          if (!trustRes?.ok) {
            showToast(trustRes?.error || "Could not approve this site", "warn");
            return;
          }
          await refreshStateAndAnalyze();
          creds = appState?.credentials || {};
        }
        const screenNow = window.__JOBIFY_ADAPTERS__.inspectAutonomousScreenState?.(appState.profile, pageMeta);
        if (screenNow?.isStandaloneAuthWall && window.__JOBIFY_ADAPTERS__.performAutonomousAuth) {
          const authRes = await window.__JOBIFY_ADAPTERS__.performAutonomousAuth(creds, {}, appState.profile);
          if (authRes?.savedDomainPassword?.host && authRes?.savedDomainPassword?.password) {
            const nextDomainPw = {
              [authRes.savedDomainPassword.host]: authRes.savedDomainPassword.password
            };
            await safeSendMessage({
              type: "UPDATE_CREDENTIALS",
              payload: { credentials: { domainPasswords: nextDomainPw } }
            });
          }
          showToast(
            authRes?.handled
              ? `Authenticating & continuing as ${creds.portalEmail}...`
              : "No login fields detected",
            authRes?.handled ? "success" : "warn"
          );
          return;
        }
        const res = await window.__JOBIFY_ADAPTERS__.autofillPortalAuth(creds, appState.profile);
        showToast(
          res.filled > 0 ? `Filled login for ${creds.portalEmail}` : "No login fields detected",
          res.filled > 0 ? "success" : "warn"
        );
      });

      body.querySelector("#jb-btn-bookmark").addEventListener("click", async (e) => {
        const nextStatus = trackedStatus === "Bookmarked" ? "Applied" : "Bookmarked";
        await safeSendMessage({
          type: "UPSERT_APPLICATION",
          payload: {
            application: {
              company: pageMeta?.company || "Company",
              role: pageMeta?.title || document.title,
              location: pageMeta?.location || "",
              ats: pageMeta?.ats || "Portal",
              url: location.href,
              status: nextStatus,
              matchScore
            }
          }
        });
        await refreshStateAndAnalyze();
        renderTabContent();
        renderPill();
        showToast(nextStatus === "Applied" ? "✅ Marked as Applied!" : "Saved to Tracker!", "success");
      });
      return;
    }

    if (activeTab === "keywords") {
      const covPct = analysis?.atsScore?.keywords?.keywordCoveragePct ?? 85;
      body.innerHTML = `
        <div class="jb-score-box">
          <div>
            <div class="jb-score-title">ATS Keyword Match</div>
            <div class="jb-score-sub">Coverage: ${covPct}% (${matchedKw.length} matched, ${missingKw.length} missing)</div>
          </div>
          <div class="jb-score-big">${atsTotal}/100</div>
        </div>

        <button class="jb-btn hero" id="jb-run-tailor">
          Tailor &amp; Auto-Apply
        </button>

        <button class="jb-btn primary-soft" id="jb-kw-tailor">
          Tailor 1-Page PDF Only
        </button>

        ${
          latestTailoredRecord
            ? `<div class="jb-row">
                <button class="jb-btn secondary" id="jb-kw-dl">⬇ Download ${escapeHtml(latestTailoredRecord.fileName)}</button>
                <button class="jb-btn secondary" id="jb-kw-attach">Attach</button>
              </div>`
            : ""
        }

        <div class="jb-sec-lbl">Missing Keywords (${missingKw.length})</div>
        <div>
          ${
            missingKw.length === 0
              ? `<span class="jb-chip match">✓ All key skills covered!</span>`
              : missingKw.map((k) => `<span class="jb-chip miss">+ ${escapeHtml(k.keyword)}</span>`).join("")
          }
        </div>

        <div class="jb-sec-lbl">Matched Keywords (${matchedKw.length})</div>
        <div>
          ${
            matchedKw.length === 0
              ? `<span class="jb-empty-note">Open a specific job description to scan keywords.</span>`
              : matchedKw.map((k) => `<span class="jb-chip match">✓ ${escapeHtml(k.keyword)}</span>`).join("")
          }
        </div>
      `;

      body.querySelector("#jb-run-tailor")?.addEventListener("click", async () => {
        const shouldSubmit = appState.settings?.autoSubmitEnabled !== false;
        clearTimeout(collapseTimer);
        drawerOpen = false;
        renderDrawer();
        const r = await safeSendMessage({
          type: "START_FULL_AUTO_APPLY",
          payload: {
            options: {
              autoSubmit: shouldSubmit,
              tailorResume: true,
              jobMeta: pageMeta
            }
          }
        });
        if (r && !r.ok) {
          drawerOpen = true;
          renderDrawer();
          showToast(`⚠️ ${r.error || "Could not start Auto-Apply"}`, "warn");
        }
      });

      body.querySelector("#jb-kw-tailor").addEventListener("click", async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = "Tailoring 1-Page PDF...";
        const resp = await safeSendMessage({
          type: "TAILOR_RESUME",
          payload: { jobMeta: pageMeta }
        });
        b.disabled = false;
        if (resp?.ok && resp.record) {
          latestTailoredRecord = resp.record;
          await refreshStateAndAnalyze();
          renderTabContent();
          showToast(`Tailored ${resp.record.fileName} (${resp.record.atsScore}/100)!`, "success");
        } else {
          b.textContent = "Tailor 1-Page PDF Only";
          showToast(`⚠️ ${resp?.error || "Tailoring failed"}`, "warn");
        }
      });

      body.querySelector("#jb-kw-dl")?.addEventListener("click", () => {
        downloadBase64Pdf(latestTailoredRecord.pdfBase64, latestTailoredRecord.fileName);
      });

      body.querySelector("#jb-kw-attach")?.addEventListener("click", async () => {
        const attached = await safeSendMessage({
          type: "ATTACH_PDF_ALL_FRAMES",
          payload: {
            pdfBase64: latestTailoredRecord.pdfBase64,
            fileName: latestTailoredRecord.fileName,
            company: pageMeta?.company
          }
        });
        showToast(
          attached?.ok ? `Attached ${latestTailoredRecord.fileName}!` : "Open the application form first to attach.",
          attached?.ok ? "success" : "warn"
        );
      });
      return;
    }

    if (activeTab === "profile") {
      const hasSecretPw = Boolean(creds.portalPassword);
      const pwHiddenHere = !hasSecretPw && Boolean(creds.hasPortalPassword);
      const copyPairs = [
        ["Full Name", p.fullName, p.fullName],
        ["Email", p.email, p.email],
        ["Phone", p.phone, p.phone],
        ["Location", `${p.city}, ${p.stateCode} ${p.postalCode}`, `${p.city}, ${p.stateCode} ${p.postalCode}`],
        ["LinkedIn", p.linkedin, p.linkedin],
        ["GitHub", p.github, p.github],
        ["Portfolio", p.portfolio, p.portfolio],
        ["Portal Password", hasSecretPw ? "••••••••••••" : pwHiddenHere ? "Hidden on this site" : "Not set", creds.portalPassword || ""]
      ];

      body.innerHTML = `
        <div class="jb-sec-lbl first">1-Click Copy Profile</div>
        <div class="jb-copy-grid">
          ${copyPairs
            .map(
              ([k, displayVal], idx) => `
            <button class="jb-copy-item" data-copy-idx="${idx}">
              <span class="jb-copy-k">${escapeHtml(k)}</span>
              <span class="jb-copy-v">${escapeHtml(displayVal || "—")}</span>
            </button>
          `
            )
            .join("")}
        </div>

        <div class="jb-sec-lbl">Saved Answers</div>
        ${(appState.savedAnswers || [])
          .slice(0, 4)
          .map(
            (sa, idx) => `
          <div class="jb-sa-card" data-sa-idx="${idx}" title="Click to copy answer">
            <div class="jb-sa-q">${escapeHtml(sa.questionLabel)}</div>
            <div class="jb-sa-a">${escapeHtml(sa.answer)}</div>
          </div>
        `
          )
          .join("")}

        <button class="jb-btn secondary" id="jb-open-vault">
          Edit Profile, Cover Letters &amp; Vault in Hub ↗
        </button>
      `;

      body.querySelectorAll(".jb-copy-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const [k, , rawVal] = copyPairs[Number(btn.dataset.copyIdx)];
          if (!rawVal) {
            showToast(`Set ${k} in Hub → Vault`, "warn");
            return;
          }
          copyText(rawVal).then((ok) =>
            showToast(ok ? `Copied ${k}!` : `⚠️ Couldn't copy ${k}. Click the page and try again.`, ok ? "success" : "warn")
          );
        });
      });

      body.querySelectorAll(".jb-sa-card").forEach((card) => {
        card.addEventListener("click", () => {
          const sa = appState.savedAnswers[Number(card.dataset.saIdx)];
          if (!sa?.answer) return;
          copyText(sa.answer).then((ok) =>
            showToast(ok ? `Copied "${sa.questionLabel}"!` : "⚠️ Couldn't copy. Click the page and try again.", ok ? "success" : "warn")
          );
        });
      });

      body.querySelector("#jb-open-vault")?.addEventListener("click", () => {
        safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "vault" } });
      });
    }
  }

  function mountWidget() {
    if (!IS_TOP_FRAME) return;
    const existingHost = document.getElementById("jobify-copilot-host");
    if (existingHost) {
      hostEl = existingHost;
      shadowRoot = existingHost.shadowRoot;
      renderDrawer();
      return;
    }

    hostEl = document.createElement("div");
    hostEl.id = "jobify-copilot-host";
    Object.assign(hostEl.style, {
      all: "initial",
      position: "fixed",
      zIndex: "2147483647",
      top: "0",
      right: "0",
      width: "0",
      height: "0",
      overflow: "visible"
    });
    (document.body || document.documentElement).appendChild(hostEl);

    shadowRoot = hostEl.attachShadow({ mode: "open" });
    shadowRoot.innerHTML = `
      <style>${buildStyles()}</style>
      <div class="jb-control-frame" id="jb-control-frame"></div>
      <div class="jb-toast" id="jb-toast"></div>

      <!-- Simplify-Style Docked Right-Edge Pill -->
      <div class="jb-edge-pill" id="jb-pill" title="Open Jobify Copilot (drag vertically to reposition)">
        <span class="jb-edge-logo">J</span>
        <span class="jb-edge-score" id="jb-pill-score">88%</span>
        <button class="jb-edge-hide" id="jb-pill-hide" title="Hide on this tab">✕</button>
      </div>

      <!-- Autonomous Progress HUD -->
      <div class="jb-hud" id="jb-hud">
        <div class="jb-hud-top">
          <span class="jb-hud-badge">
            <span class="jb-pulse-dot"></span>
            <span id="jb-hud-badge-txt">Jobify Auto-Apply Active</span>
          </span>
          <button class="jb-hud-stop" id="jb-hud-stop">⏹ Stop</button>
        </div>
        <div class="jb-hud-step" id="jb-hud-step">Preparing...</div>
        <div class="jb-hud-detail" id="jb-hud-detail"></div>
        <div class="jb-hud-actions" id="jb-hud-assist-actions" style="display:none;">
          <button type="button" class="jb-hud-btn warn" id="jb-hud-focus-err">Focus Error Field</button>
          <button type="button" class="jb-hud-btn primary" id="jb-hud-resume-submit">Submit Now</button>
        </div>
      </div>

      <!-- Compact 3-Tab Simplify-Inspired Panel -->
      <div class="jb-drawer ${drawerOpen ? "open" : ""}" id="jb-drawer">
        <div class="jb-header">
          <div class="jb-brand">
            <div class="jb-brand-logo">J</div>
            <div class="jb-brand-title">Jobify</div>
          </div>
          <div class="jb-hdr-actions">
            <button class="jb-icon-btn" id="jb-open-hub" title="Open Full Jobify Hub">Hub ↗</button>
            <button class="jb-icon-btn" id="jb-close" title="Minimize to right-edge pill">—</button>
          </div>
        </div>
        <div class="jb-tabs">
          <button class="jb-tab active" data-tab="autofill">⚡ Autofill</button>
          <button class="jb-tab" data-tab="keywords">Keywords</button>
          <button class="jb-tab" data-tab="profile">Profile</button>
        </div>
        <div class="jb-body" id="jb-body"></div>
      </div>
    `;

    // Vertical drag + click support on the Simplify-style right-edge pill
    const pillEl = shadowRoot.getElementById("jb-pill");
    let dragStartY = 0;
    let startTop = pillTopPx;
    let didDrag = false;

    pillEl.addEventListener("pointerdown", (ev) => {
      if (ev.target?.id === "jb-pill-hide") return;
      didDrag = false;
      dragStartY = ev.clientY;
      startTop = pillTopPx;
      const onMove = (mv) => {
        const dy = mv.clientY - dragStartY;
        if (Math.abs(dy) > 5) didDrag = true;
        if (didDrag) {
          pillTopPx = Math.max(64, Math.min(window.innerHeight - 80, startTop + dy));
          pillEl.style.top = `${pillTopPx}px`;
        }
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });

    pillEl.addEventListener("click", async (ev) => {
      if (ev.target?.id === "jb-pill-hide" || didDrag) return;
      clearTimeout(collapseTimer);
      await refreshStateAndAnalyze();
      userMinimized = false;
      drawerOpen = true;
      renderDrawer();
    });

    shadowRoot.getElementById("jb-pill-hide").addEventListener("click", (ev) => {
      ev.stopPropagation();
      hiddenForTab = true;
      drawerOpen = false;
      renderDrawer();
    });

    shadowRoot.getElementById("jb-hud-stop")?.addEventListener("click", async () => {
      await safeSendMessage({ type: "STOP_FULL_AUTO_APPLY" });
      autoApplyStatus = null;
      drawerOpen = true;
      renderDrawer();
      showToast("⏹ Stopped Auto-Apply.", "warn");
    });

    shadowRoot.getElementById("jb-hud-focus-err")?.addEventListener("click", () => {
      window.__JOBIFY_ADAPTERS__?.armHumanAssistAutoSubmitWatcher?.({
        focusNow: true,
        autoSubmitOnResolve: true
      });
    });

    shadowRoot.getElementById("jb-hud-resume-submit")?.addEventListener("click", async () => {
      await safeSendMessage({
        type: "RESUME_AUTO_APPLY_AFTER_HUMAN_FIX",
        payload: { url: location.href, manualOverride: true }
      });
    });

    shadowRoot.getElementById("jb-close").addEventListener("click", () => {
      userMinimized = true;
      drawerOpen = false;
      renderDrawer();
    });

    shadowRoot.getElementById("jb-open-hub").addEventListener("click", () => {
      safeSendMessage({ type: "OPEN_DASHBOARD" });
    });

    shadowRoot.querySelectorAll(".jb-tab").forEach((t) => {
      t.addEventListener("click", () => {
        activeTab = t.dataset.tab;
        renderDrawer();
      });
    });

    renderDrawer();
  }

  const WIDGET_MSG_TYPES = new Set([
    "ADAPTER_RPC",
    "AUTO_APPLY_PROGRESS",
    "GET_PAGE_CONTEXT",
    "TOGGLE_COPILOT_DRAWER",
    "TRIGGER_LOCAL_AUTOFILL",
    "TRIGGER_AUTOFILL",
    "EXECUTE_AUTOPILOT_STEP"
  ]);

  function applyAutoApplyProgressUpdate(payload) {
    autoApplyStatus = payload ? { ...payload, _hudDismissed: false } : null;
    if (autoApplyStatus?.running) {
      clearTimeout(collapseTimer);
      hiddenForTab = false;
      drawerOpen = false;
    } else if (
      autoApplyStatus &&
      !autoApplyStatus.running &&
      (autoApplyStatus.stage === "completed" || autoApplyStatus.stage === "ready_for_review")
    ) {
      clearTimeout(collapseTimer);
      const delayMs = autoApplyStatus.stage === "completed" ? 1350 : 2200;
      collapseTimer = setTimeout(() => {
        const hud = shadowRoot?.getElementById("jb-hud");
        if (hud) hud.classList.add("returning");
        setTimeout(() => {
          if (autoApplyStatus) autoApplyStatus._hudDismissed = true;
          drawerOpen = false;
          if (hud) hud.classList.remove("returning");
          renderDrawer();
        }, 240);
      }, delayMs);
    }
    if (!document.getElementById("jobify-copilot-host") && (pageMeta?.isRelevantPage || autoApplyStatus?.running)) {
      mountWidget();
    }
    renderDrawer();
  }

  if (IS_TOP_FRAME && typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes.jobify_auto_apply_session?.newValue) return;
      const nextVal = changes.jobify_auto_apply_session.newValue;
      if (autoApplyStatus?.tabId && nextVal.tabId && autoApplyStatus.tabId !== nextVal.tabId) return;
      if ((nextVal.updatedAt || 0) >= (autoApplyStatus?.updatedAt || 0)) {
        applyAutoApplyProgressUpdate(nextVal);
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!IS_TOP_FRAME || !WIDGET_MSG_TYPES.has(msg?.type)) {
      return false;
    }
    (async () => {
      if (msg.type === "ADAPTER_RPC") {
        const fn = window.__JOBIFY_ADAPTERS__?.[msg.payload?.method];
        if (typeof fn !== "function") return { ok: false, error: `Unknown adapter method: ${msg.payload?.method}` };
        const result = await fn(...(msg.payload?.args || []));
        return { ok: true, result };
      }
      if (msg.type === "AUTO_APPLY_PROGRESS") {
        // Same origin-only rule as the web-app bridge: a career site could set a
        // data-jobify-webapp attribute to receive application records and filled answers.
        if (isJobifyWebAppPage()) {
          window.postMessage(
            {
              source: "jobify-extension",
              type: "JOBIFY_EXT_PROGRESS",
              payload: msg.payload
            },
            location.origin
          );
        } else {
          applyAutoApplyProgressUpdate(msg.payload);
        }
        return { ok: true };
      }
      if (msg.type === "GET_PAGE_CONTEXT") {
        await refreshStateAndAnalyze();
        return { ok: true, pageMeta, analysis };
      }
      if (msg.type === "TOGGLE_COPILOT_DRAWER") {
        await refreshStateAndAnalyze();
        clearTimeout(collapseTimer);
        hiddenForTab = false;
        const nextOpen = msg.payload?.open ?? !drawerOpen;
        userMinimized = !nextOpen;
        drawerOpen = nextOpen;
        if (!document.getElementById("jobify-copilot-host")) mountWidget();
        if (msg.payload?.tab) activeTab = msg.payload.tab;
        renderDrawer();
        return { ok: true, drawerOpen };
      }
      if (msg.type === "TRIGGER_LOCAL_AUTOFILL") {
        await refreshStateAndAnalyze();
        if (!document.getElementById("jobify-copilot-host")) mountWidget();
        const res = await executeLocalAutofill(msg.payload || {});
        injectInlineAiButtons();
        if ((res?.filledCount || 0) > 0) {
          showToast(`⚡ Autofilled ${res.filledCount} field(s)!`, "success");
        }
        return { ok: true, ...res };
      }
      if (msg.type === "TRIGGER_AUTOFILL") {
        await refreshStateAndAnalyze();
        if (!document.getElementById("jobify-copilot-host")) mountWidget();
        const res = await executeAutofillFromUI(msg.payload || {});
        return { ok: true, ...res };
      }
      if (msg.type === "EXECUTE_AUTOPILOT_STEP") {
        await refreshStateAndAnalyze();
        if (!document.getElementById("jobify-copilot-host")) mountWidget();
        if (msg.payload?.tailorFirst && pageMeta?.description?.length > 200) {
          const tResp = await safeSendMessage({ type: "TAILOR_RESUME", payload: { jobMeta: pageMeta } });
          if (tResp?.ok) latestTailoredRecord = tResp.record;
        }
        const res = await executeAutofillFromUI({
          resumeChoice: latestTailoredRecord?.id,
          fillOpenEndedWithAI: true
        });
        let submitted = false;
        if (msg.payload?.autoSubmit && res.filledCount > 0) {
          const navAct = await window.__JOBIFY_ADAPTERS__?.clickWizardNextOrSubmit?.({ allowFinalSubmit: true });
          submitted = navAct?.action === "submit";
        }
        return {
          ok: true,
          filledCount: res.filledCount,
          submitted,
          company: pageMeta?.company,
          role: pageMeta?.title,
          ats: pageMeta?.ats,
          matchScore: analysis?.match?.matchScore || 88
        };
      }
    })()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  });

  // Trust is decided by origin only. A page-controlled marker (e.g. a
  // data-jobify-webapp attribute) must never count: any website could set it
  // and then read saved state, launch auto-apply or receive progress updates.
  function isJobifyWebAppPage() {
    const onAppPath = location.pathname === "/" || location.pathname.startsWith("/app");
    return (
      IS_TOP_FRAME &&
      (location.hostname === "127.0.0.1" || location.hostname === "localhost") &&
      location.port === "18765" &&
      location.protocol === "http:" &&
      onAppPath
    );
  }

  // Jobify Web Platform <-> Chrome Extension Bridge
  function setupWebAppExtensionBridge() {
    if (!IS_TOP_FRAME) return false;
    const isWebApp = isJobifyWebAppPage();
    if (!isWebApp) return false;

    document.documentElement.setAttribute("data-jobify-extension-connected", "true");
    window.postMessage(
      {
        source: "jobify-extension",
        type: "JOBIFY_EXT_READY",
        payload: { connected: true, version: "2.4.0" }
      },
      "*"
    );

    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.jobify_auto_apply_session?.newValue) {
          window.postMessage(
            {
              source: "jobify-extension",
              type: "JOBIFY_EXT_PROGRESS",
              payload: changes.jobify_auto_apply_session.newValue
            },
            "*"
          );
        }
        if (
          changes.jobify_applications?.newValue ||
          changes.jobify_tailored_resumes?.newValue ||
          changes.jobify_autopilot_queue?.newValue
        ) {
          window.postMessage(
            {
              source: "jobify-extension",
              type: "JOBIFY_EXT_STATE_CHANGED",
              payload: {
                applications: changes.jobify_applications?.newValue || null,
                tailoredResumes: changes.jobify_tailored_resumes?.newValue || null,
                autopilotQueue: changes.jobify_autopilot_queue?.newValue || null
              }
            },
            "*"
          );
        }
      });
    }

    window.addEventListener("message", async (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== "jobify-webapp" || !data.type) return;
      const reqId = data.reqId || null;

      const reply = (respPayload) => {
        window.postMessage(
          {
            source: "jobify-extension",
            type: "JOBIFY_EXT_RESPONSE",
            reqId,
            requestType: data.type,
            payload: respPayload
          },
          "*"
        );
      };

      try {
        if (data.type === "JOBIFY_WEB_PING") {
          document.documentElement.setAttribute("data-jobify-extension-connected", "true");
          reply({ ok: true, connected: true, version: "2.4.0" });
          return;
        }
        if (data.type === "JOBIFY_WEB_GET_STATE") {
          const st = await safeSendMessage({ type: "GET_ALL_STATE" });
          // The page only needs display data. Never hand passwords or API keys to page JS.
          if (st?.state) {
            const { credentials = {}, settings = {} } = st.state;
            st.state = {
              ...st.state,
              credentials: { portalEmail: credentials.portalEmail || "" },
              settings: { ...settings, geminiApiKey: settings.geminiApiKey ? "(set)" : "" }
            };
          }
          reply(st);
          return;
        }
        if (data.type === "JOBIFY_WEB_AUTO_APPLY") {
          const res = await safeSendMessage({
            type: "LAUNCH_TAB_AND_AUTO_APPLY",
            payload: { active: false, ...(data.payload || {}) }
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_TAILOR_RESUME") {
          const res = await safeSendMessage({
            type: "TAILOR_RESUME",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_GENERATE_COVER_LETTER") {
          const res = await safeSendMessage({
            type: "GENERATE_COVER_LETTER",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_UPSERT_APPLICATION") {
          const res = await safeSendMessage({
            type: "UPSERT_APPLICATION",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_DELETE_APPLICATION") {
          const res = await safeSendMessage({
            type: "DELETE_APPLICATION",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_GET_RESUME_PDF") {
          const res = await safeSendMessage({
            type: "GET_RESUME_PDF_BYTES",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_GENERATE_OUTREACH") {
          const res = await safeSendMessage({
            type: "GENERATE_NETWORK_OUTREACH",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_ANSWER_QUESTION") {
          const res = await safeSendMessage({
            type: "ANSWER_APPLICATION_QUESTION",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_STOP_AUTO_APPLY") {
          const res = await safeSendMessage({ type: "STOP_FULL_AUTO_APPLY" });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_GENERATE_INTERVIEW_PREP") {
          const res = await safeSendMessage({
            type: "GENERATE_INTERVIEW_PREP",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_COMPILE_RESUME_PDF") {
          const res = await safeSendMessage({
            type: "COMPILE_TAILORED_RESUME_PDF",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_ENQUEUE_BATCH") {
          const enq = await safeSendMessage({
            type: "ENQUEUE_AUTOPILOT",
            payload: { jobs: data.payload?.jobs || [] }
          });
          if (data.payload?.startNow) {
            await safeSendMessage({ type: "RUN_AUTOPILOT_NOW" });
          }
          reply(enq);
          return;
        }
        if (data.type === "JOBIFY_WEB_OPEN_HUB") {
          const res = await safeSendMessage({
            type: "OPEN_DASHBOARD",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_OPEN_APP_TAB") {
          const res = await safeSendMessage({
            type: "OPEN_APPLICATION_TAB",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_UPDATE_PROFILE") {
          const res = await safeSendMessage({
            type: "UPDATE_PROFILE",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_UPDATE_SETTINGS") {
          const res = await safeSendMessage({
            type: "UPDATE_SETTINGS",
            payload: data.payload || {}
          });
          reply(res);
          return;
        }
      } catch (err) {
        reply({ ok: false, error: err?.message || String(err) });
      }
    });

    return true;
  }

  function shouldAutoOpenPanel(meta) {
    if (!meta?.isRelevantPage || hiddenForTab || userMinimized) return false;
    if (autoApplyStatus?.running) return false;
    if (window.__JOBIFY_ADAPTERS__?.detectSubmissionConfirmation?.(document)) return false;
    // Simplify pattern: Auto-open compact panel ONLY on active application forms / auth walls, stay as sleek edge pill on postings & search boards!
    return meta.pageType === "application_form" || meta.pageType === "auth_wall";
  }

  const handsFreeTriggeredUrls = new Set();

  async function maybeRunHandsFreeAutoApply() {
    if (!IS_TOP_FRAME || hiddenForTab || autoApplyStatus?.running) return false;
    if (appState?.settings?.handsFreePortalAutoApply !== true) return false;
    if (pageMeta?.pageType !== "application_form") return false;
    if (window.__JOBIFY_ADAPTERS__?.detectSubmissionConfirmation?.(document)) return false;
    const cleanUrl = location.href.split("#")[0];
    if (handsFreeTriggeredUrls.has(cleanUrl)) return false;
    const tracked = getTrackedStatusForPage();
    if (tracked === "Applied" && appState?.settings?.duplicateApplyGuard !== false) return false;

    handsFreeTriggeredUrls.add(cleanUrl);
    drawerOpen = false;
    if (shadowRoot) renderDrawer();
    await safeSendMessage({
      type: "START_FULL_AUTO_APPLY",
      payload: {
        options: {
          autoSubmit: appState?.settings?.autoSubmitEnabled !== false,
          tailorResume: true,
          jobMeta: pageMeta
        }
      }
    });
    return true;
  }

  // Boot & SPA lifecycle watcher
  (async () => {
    if (/^https?:/i.test(location.protocol)) {
      if (document.readyState !== "complete") {
        await Promise.race([
          new Promise((r) => window.addEventListener("load", r, { once: true })),
          new Promise((r) => setTimeout(r, 1200))
        ]);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (typeof chrome === "undefined" || !chrome.runtime?.id) return;
    if (setupWebAppExtensionBridge()) {
      return;
    }
    await refreshStateAndAnalyze();
    attachSubmitAutoTracker();

    if (pageMeta?.isRelevantPage || autoApplyStatus?.running) {
      injectInlineAiButtons();
      if (IS_TOP_FRAME && appState?.settings?.autoShowCopilotWidget !== false) {
        drawerOpen = shouldAutoOpenPanel(pageMeta);
        mountWidget();
        await maybeRunHandsFreeAutoApply();
      }
    }

    if (IS_TOP_FRAME) {
      let lastHref = location.href;
      let lastPageType = pageMeta?.pageType || "other";
      let lastHeadingSig = (document.querySelector("h1, [data-automation-id='jobPostingHeader']")?.innerText || "").trim().slice(0, 80);
      let hydrationChecksLeft = 10;
      let domMutatedSinceLastTick = false;

      if (document.documentElement) {
        try {
          const domObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
              if (m.target && (m.target.id === "jobify-copilot-host" || m.target.closest?.("#jobify-copilot-host"))) {
                continue;
              }
              if (m.addedNodes?.length || m.removedNodes?.length) {
                domMutatedSinceLastTick = true;
                break;
              }
            }
          });
          domObserver.observe(document.documentElement, { childList: true, subtree: true });
        } catch (_) {}
      }

      const pollTimer = setInterval(async () => {
        try {
          if (typeof chrome === "undefined" || !chrome.runtime?.id) {
            clearInterval(pollTimer);
            return;
          }
          if (
            hostEl &&
            !document.getElementById("jobify-copilot-host") &&
            (pageMeta?.isRelevantPage || autoApplyStatus?.running) &&
            appState?.settings?.autoShowCopilotWidget !== false
          ) {
            mountWidget();
          }

          if (location.href !== lastHref) {
            lastHref = location.href;
            hydrationChecksLeft = 10;
            domMutatedSinceLastTick = false;
            await refreshStateAndAnalyze();
            lastHeadingSig = (document.querySelector("h1, [data-automation-id='jobPostingHeader']")?.innerText || "").trim().slice(0, 80);
            const isConfirmedNow = Boolean(window.__JOBIFY_ADAPTERS__?.detectSubmissionConfirmation?.(document));
            if (isConfirmedNow && !autoApplyStatus?.running) {
              drawerOpen = false;
              if (shadowRoot) renderDrawer();
              lastPageType = pageMeta?.pageType || "other";
              return;
            }
            if (pageMeta?.isRelevantPage || autoApplyStatus?.running) {
              injectInlineAiButtons();
              // Only auto-open on SPA route change if transitioning INTO an active application form and user hasn't minimized
              if (
                !autoApplyStatus?.running &&
                appState?.settings?.autoShowCopilotWidget !== false &&
                lastPageType !== "application_form" &&
                shouldAutoOpenPanel(pageMeta)
              ) {
                drawerOpen = true;
              } else if (pageMeta?.pageType === "job_board") {
                drawerOpen = false;
              }
              lastPageType = pageMeta?.pageType || "other";
              if (!document.getElementById("jobify-copilot-host") && appState?.settings?.autoShowCopilotWidget !== false) {
                mountWidget();
              } else if (shadowRoot) {
                renderDrawer();
              }
              await maybeRunHandsFreeAutoApply();
            } else if (shadowRoot && !autoApplyStatus?.running) {
              drawerOpen = false;
              renderDrawer();
            }
          } else if (hydrationChecksLeft > 0 || domMutatedSinceLastTick) {
            if (hydrationChecksLeft > 0) hydrationChecksLeft--;
            const wasMutated = domMutatedSinceLastTick;
            domMutatedSinceLastTick = false;
            const curHeading = (document.querySelector("h1, [data-automation-id='jobPostingHeader']")?.innerText || "").trim().slice(0, 80);
            const headingChanged = Boolean(curHeading && curHeading !== lastHeadingSig);

            if (
              headingChanged ||
              wasMutated ||
              !pageMeta?.isRelevantPage ||
              (pageMeta?.description || "").length < 150 ||
              !pageMeta?.hasCandidateForm
            ) {
              const freshMeta = window.__JOBIFY_ADAPTERS__?.extractJobMetadata?.(document);
              if (
                freshMeta?.isRelevantPage &&
                (!pageMeta?.isRelevantPage ||
                  headingChanged ||
                  freshMeta.title !== pageMeta?.title ||
                  freshMeta.pageType !== pageMeta?.pageType ||
                  (freshMeta.description || "").length > (pageMeta?.description || "").length + 80)
              ) {
                lastHeadingSig = curHeading;
                await refreshStateAndAnalyze();
                injectInlineAiButtons();
                if (appState?.settings?.autoShowCopilotWidget !== false) {
                  if (!drawerOpen && !autoApplyStatus?.running && lastPageType !== "application_form" && shouldAutoOpenPanel(pageMeta)) {
                    drawerOpen = true;
                  }
                  lastPageType = pageMeta?.pageType || "other";
                  if (!document.getElementById("jobify-copilot-host")) {
                    mountWidget();
                  } else if (shadowRoot && !shadowRoot.activeElement) {
                    renderDrawer();
                  }
                  await maybeRunHandsFreeAutoApply();
                }
              }
            }
          }
        } catch (_) {}
      }, 900);
    }
  })().catch(() => {});
})();
