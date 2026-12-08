// Jobify in-page panel: edge pill, compact tabs Panel & Autonomous Take-Control HUD
(function initJobifyCopilotWidget() {
  // After the extension reloads, Chrome re-injects this script into open tabs, but the copy from
  // before the reload is still on the page with its "loaded" flag set and a dead connection. Skip
  // loading only when an earlier copy is still connected; otherwise retire it and take over, so an
  // open Hub tab reconnects without a manual refresh.
  if (window.__JOBIFY_WIDGET_LOADED__) {
    let alive = false;
    const onAlive = () => { alive = true; };
    window.addEventListener("jobify-widget-alive", onAlive);
    window.dispatchEvent(new CustomEvent("jobify-widget-probe"));
    window.removeEventListener("jobify-widget-alive", onAlive);
    if (alive) return;
    window.dispatchEvent(new CustomEvent("jobify-widget-retire"));
  }
  window.__JOBIFY_WIDGET_LOADED__ = true;
  let retired = false;
  const extensionAlive = () => typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
  window.addEventListener("jobify-widget-probe", () => {
    if (!retired && extensionAlive()) window.dispatchEvent(new CustomEvent("jobify-widget-alive"));
  });
  window.addEventListener("jobify-widget-retire", () => { if (!extensionAlive()) retired = true; });

  const ignoredErrors = [];
  function noteIgnoredError(scope, error) {
    const message = String(error?.message || error || "Unknown error")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/\+?\d[\d ().-]{7,}\d/g, "[number]")
      .slice(0, 240);
    ignoredErrors.push({ at: new Date().toISOString(), scope, message });
    if (ignoredErrors.length > 40) ignoredErrors.shift();
  }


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
    } catch (err) {
      noteIgnoredError("widget:copyText", err);
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0;";
    (document.body || document.documentElement).appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (err) {
      noteIgnoredError("widget:copyText", err);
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
    a.download = fileName || "Tailored_Resume.pdf";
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
        padding: "4px 10px",
        fontSize: "11.5px",
        fontWeight: "650",
        fontFamily: "Inter, -apple-system, BlinkMacSystemFont, sans-serif",
        color: "#0f766e",
        background: "#e6f7f5",
        border: "1px solid #99f6e4",
        borderRadius: "999px",
        cursor: "pointer",
        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.06)"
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
            badge.textContent = "Filled";
            setTimeout(() => {
              badge.textContent = orig;
            }, 2000);
          } else {
            badge.textContent = "Retry";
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
        const snapshotScore = analysis?.match?.matchScore ?? 0;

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
      showToast(`Autofilled ${filledCount} field(s)!`, "success");
    } else if (gateRes?.navigatingHref) {
      showToast("↗ Opening application form...", "info");
    } else {
      showToast("No empty form fields found on this screen yet.", "warn");
    }
    return { filledCount };
  }

  function canonicalWidgetUrl(raw = "") {
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^boards\.greenhouse\.io$/, "job-boards.greenhouse.io");
      const jid = u.searchParams.get("gh_jid");
      const p = u.pathname.replace(/\/+$/, "").replace(/\/(?:apply|application|job-application)$/i, "");
      return jid ? `${host}${p}#gh_jid=${jid}` : `${host}${p}`;
    } catch (_) {
      return String(raw || "").split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();
    }
  }

  function getTrackedStatusForPage() {
    if (!appState?.applications?.length) return null;
    const cleanUrl = canonicalWidgetUrl(location.href);
    const match = appState.applications.find((a) => a.url && canonicalWidgetUrl(a.url) === cleanUrl);
    return match?.status || null;
  }

  function buildStyles() {
    return `
      :host {
        --jf-font: "Inter", "Avenir Next", "Segoe UI", ui-sans-serif, system-ui, sans-serif;
        --jf-bg: #f8fafc; --jf-surface: #ffffff; --jf-surface-2: #eef2f6; --jf-surface-3: #e2e8f0;
        --jf-ink: #0f172a; --jf-ink-2: #334155; --jf-muted: #4b5563; --jf-line: #e2e8f0; --jf-line-strong: #cbd5e1;
        --jf-accent: #0f766e; --jf-accent-soft: #e6f7f5; --jf-on-accent: #ffffff;
        --jf-ok: #15803d; --jf-ok-soft: #dcfce7; --jf-warn: #92400e; --jf-warn-soft: #fef3c7;
        --jf-danger: #b91c1c; --jf-danger-soft: #fee2e2; --jf-info: #1d4ed8; --jf-info-soft: #dbeafe;
        all: initial;
        font-family: var(--jf-font);
        color: var(--jf-ink);
      }
      @media (prefers-color-scheme: dark) {
        :host {
          --jf-bg: #090d12; --jf-surface: #11161f; --jf-surface-2: #18202c; --jf-surface-3: #243041;
          --jf-ink: #f8fafc; --jf-ink-2: #cbd5e1; --jf-muted: #94a3b8; --jf-line: #1f2937; --jf-line-strong: #334155;
          --jf-accent: #2dd4bf; --jf-accent-soft: #113433; --jf-on-accent: #042f2e;
          --jf-ok: #4ade80; --jf-ok-soft: #113022; --jf-warn: #fbbf24; --jf-warn-soft: #36250b;
          --jf-danger: #f87171; --jf-danger-soft: #3b1719; --jf-info: #60a5fa; --jf-info-soft: #152847;
        }
      }
      * { box-sizing: border-box; }
      /* The host element carries an inline all:initial, which beats :host, so font and color
         would fall back to the browser default (serif, black). Set them on each top-level
         surface instead, and let form controls inherit them. */
      :host > * { font-family: var(--jf-font); color: var(--jf-ink); }
      button, input, select, textarea { font-family: inherit; }

      /* Subtle Take-Control Viewport Glow During Active Auto-Apply */
      .jb-control-frame {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483644;
        border: 3px solid rgba(45, 212, 191, 0.72);
        box-shadow: inset 0 0 28px rgba(45, 212, 191, 0.2), inset 0 0 48px rgba(99, 102, 241, 0.1);
        display: none;
      }
      .jb-control-frame.active {
        display: block;
        animation: jb-frame-pulse 2.2s ease-in-out infinite;
      }
      @keyframes jb-frame-pulse {
        0%, 100% { box-shadow: inset 0 0 24px rgba(45, 212, 191, 0.16), inset 0 0 42px rgba(99, 102, 241, 0.08); }
        50% { box-shadow: inset 0 0 36px rgba(45, 212, 191, 0.28), inset 0 0 56px rgba(99, 102, 241, 0.16); }
      }

      /* Right-Edge Docked Pill (Always Accessible, Never Blocks Page) */
      .jb-edge-pill {
        position: fixed;
        right: 0;
        top: 148px;
        z-index: 2147483645;
        display: flex;
        align-items: center;
        gap: 7px;
        background: rgba(11, 17, 32, 0.92);
        backdrop-filter: blur(12px);
        color: #f8fafc;
        border: 1px solid rgba(45, 212, 191, 0.45);
        border-right: none;
        border-radius: 999px 0 0 999px;
        padding: 7px 11px 7px 9px;
        box-shadow: -6px 8px 24px rgba(2, 6, 23, 0.34), 0 0 18px -4px rgba(45, 212, 191, 0.3);
        cursor: pointer;
        user-select: none;
        transition: transform 0.2s var(--jf-spring), background 0.16s ease, padding-right 0.2s var(--jf-spring), box-shadow 0.2s ease;
      }
      .jb-edge-pill:hover {
        background: rgba(15, 23, 42, 0.98);
        padding-right: 15px;
        box-shadow: -8px 10px 28px rgba(2, 6, 23, 0.42), 0 0 22px -2px rgba(45, 212, 191, 0.42);
      }
      .jb-edge-logo {
        position: relative;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        background: #0d9488;
        color: #ffffff;
        font-weight: 700;
        font-size: 12px;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        box-shadow: 0 0 10px rgba(45, 212, 191, 0.45);
      }
      .jb-edge-logo::after {
        content: "";
        position: absolute;
        inset: -3px;
        border-radius: 50%;
        border: 1.5px solid rgba(94, 234, 212, 0.55);
        animation: jb-radar 2.8s cubic-bezier(.2, .7, .2, 1) infinite;
        pointer-events: none;
      }
      .jb-edge-score {
        font-size: 12px;
        font-weight: 700;
        color: #5eead4;
        letter-spacing: -0.01em;
        white-space: nowrap;
      }
      .jb-edge-hide {
        display: none;
        background: transparent;
        border: none;
        color: #94a3b8;
        font-size: 12px;
        padding: 0 2px;
        margin-left: 2px;
        cursor: pointer;
        line-height: 1;
      }
      .jb-edge-pill:hover .jb-edge-hide {
        display: inline-block;
      }
      .jb-edge-hide:hover {
        color: #f87171;
      }

      /* Floating Progress HUD During Autonomous Auto-Apply */
      .jb-hud {
        position: fixed;
        top: 14px;
        right: 16px;
        z-index: 2147483647;
        width: 344px;
        overflow: hidden;
        background: rgba(9, 13, 22, 0.94);
        backdrop-filter: blur(16px);
        border: 1px solid rgba(45, 212, 191, 0.52);
        border-radius: 14px;
        padding: 12px 13px;
        color: #f8fafc;
        box-shadow: 0 18px 44px rgba(2, 6, 23, 0.48), 0 0 24px -6px rgba(45, 212, 191, 0.28);
        display: none;
        transition: opacity 0.22s ease, transform 0.22s var(--jf-spring);
      }
      .jb-hud::before {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        top: 0;
        height: 2px;
        background: linear-gradient(90deg, #2dd4bf, #38bdf8, #2dd4bf);
        background-size: 200% 100%;
        animation: jb-hud-scan 2s linear infinite;
        pointer-events: none;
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
        margin-bottom: 4px;
      }
      .jb-hud-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 10.5px;
        font-weight: 700;
        color: #5eead4;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .jb-pulse-dot {
        position: relative;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #2dd4bf;
        box-shadow: 0 0 8px #2dd4bf;
      }
      .jb-pulse-dot::after {
        content: "";
        position: absolute;
        inset: -3px;
        border-radius: 50%;
        border: 1.5px solid #2dd4bf;
        animation: jb-radar 1.6s ease-out infinite;
      }
      .jb-hud-step {
        font-size: 12.5px;
        font-weight: 700;
        color: #ffffff;
        margin-bottom: 2px;
      }
      .jb-hud-detail {
        font-size: 11px;
        color: #cbd5e1;
        line-height: 1.35;
      }
      .jb-hud-stop {
        background: rgba(239, 68, 68, 0.16);
        color: #fca5a5;
        border: 1px solid rgba(239, 68, 68, 0.42);
        border-radius: 6px;
        padding: 3px 8px;
        font-size: 10.5px;
        font-weight: 700;
        cursor: pointer;
        transition: background 0.14s ease;
      }
      .jb-hud-stop:hover { background: rgba(239, 68, 68, 0.3); }

      /* Clean Compact Panel */
      .jb-drawer {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483646;
        width: 344px;
        max-height: min(560px, calc(100vh - 32px));
        background: var(--jf-surface);
        color: var(--jf-ink);
        border: 1px solid var(--jf-line-strong);
        border-radius: 16px;
        box-shadow: 0 22px 50px rgba(2, 6, 23, 0.24), 0 0 28px -8px var(--jf-glow-1);
        display: none;
        flex-direction: column;
        overflow: hidden;
      }
      .jb-drawer.open {
        display: flex;
        animation: jb-drawer-in 0.24s var(--jf-spring);
      }

      .jb-header {
        position: relative;
        padding: 11px 12px 10px;
        background: var(--jf-surface-2);
        border-bottom: 1px solid var(--jf-line);
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .jb-header::before {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        top: 0;
        height: 2px;
        background: linear-gradient(90deg, var(--jf-accent), var(--jf-accent-2), var(--jf-accent));
        pointer-events: none;
      }
      .jb-brand {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .jb-brand-logo {
        width: 24px;
        height: 24px;
        border-radius: 7px;
        background: var(--jf-accent);
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
        font-size: 13px;
        color: var(--jf-on-accent);
        box-shadow: 0 3px 10px var(--jf-glow-1), 0 0 0 1px var(--jf-border-glow);
      }
      .jb-brand-title {
        font-size: 13.5px;
        font-weight: 700;
        color: var(--jf-ink);
        letter-spacing: -0.01em;
      }
      .jb-hdr-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .jb-icon-btn {
        background: var(--jf-surface);
        border: 1px solid var(--jf-line);
        color: var(--jf-ink-2);
        border-radius: 7px;
        padding: 4px 7px;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
      }
      .jb-icon-btn:hover { background: var(--jf-surface-2); color: var(--jf-ink); border-color: var(--jf-line-strong); }

      .jb-tabs {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        background: var(--jf-surface-2);
        border-bottom: 1px solid var(--jf-line);
        padding: 0 8px;
      }
      .jb-tab {
        background: transparent;
        border: none;
        border-bottom: 2px solid transparent;
        color: var(--jf-muted);
        padding: 8px 4px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: color 0.14s ease, border-color 0.14s ease;
      }
      .jb-tab:hover { color: var(--jf-ink); }
      .jb-tab.active {
        color: var(--jf-accent);
        border-bottom-color: var(--jf-accent);
        font-weight: 700;
      }

      .jb-body {
        padding: 12px;
        overflow-y: auto;
        flex: 1;
        font-size: 12.5px;
        line-height: 1.45;
      }

      .jb-job-box {
        background: var(--jf-surface-2);
        border: 1px solid var(--jf-line);
        border-radius: 11px;
        padding: 10px 11px;
        margin-bottom: 10px;
      }
      .jb-job-top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
      }
      .jb-job-title {
        font-weight: 700;
        font-size: 13px;
        color: var(--jf-ink);
        line-height: 1.3;
      }
      .jb-job-sub {
        font-size: 11.5px;
        color: var(--jf-muted);
        margin-top: 2px;
      }
      .jb-job-desc {
        font-size: 11.5px;
        color: var(--jf-ink);
        opacity: 0.85;
        line-height: 1.45;
        margin-top: 7px;
        display: -webkit-box;
        -webkit-line-clamp: 4;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .jb-match-pill {
        flex-shrink: 0;
        background: var(--jf-accent-soft);
        color: var(--jf-accent);
        border: 1px solid var(--jf-border-glow);
        font-size: 11px;
        font-weight: 700;
        padding: 2px 8px;
        border-radius: 999px;
      }
      .jb-meta-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-top: 7px;
      }
      .jb-mini-chip {
        font-size: 10.5px;
        font-weight: 600;
        padding: 2px 7px;
        border-radius: 6px;
        background: var(--jf-surface);
        border: 1px solid var(--jf-line);
        color: var(--jf-ink-2);
      }
      .jb-mini-chip.comp {
        background: var(--jf-ok-soft);
        color: var(--jf-ok);
        border-color: var(--jf-ok-soft);
      }
      .jb-mini-chip.warn {
        background: var(--jf-warn-soft);
        color: var(--jf-warn);
        border-color: var(--jf-warn-soft);
      }

      .jb-btn {
        position: relative;
        overflow: hidden;
        width: 100%;
        padding: 9px 12px;
        border-radius: 9px;
        border: none;
        font-weight: 700;
        font-size: 12.5px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        transition: filter 0.14s ease, background 0.14s ease, transform 0.16s var(--jf-spring), box-shadow 0.16s ease;
      }
      .jb-btn:active { transform: translateY(1px); }
      .jb-btn:disabled { opacity: 0.6; cursor: wait; }
      .jb-btn.hero {
        background: var(--jf-accent);
        color: var(--jf-on-accent);
        padding: 10px 12px;
        font-size: 13px;
        box-shadow: 0 4px 14px var(--jf-glow-1);
      }
      .jb-btn.hero::after {
        content: "";
        position: absolute;
        inset: 0;
        pointer-events: none;
        background: linear-gradient(105deg, transparent 30%, rgba(255, 255, 255, 0.25) 50%, transparent 70%);
        transform: translateX(-130%);
        transition: transform 0.55s var(--jf-spring);
      }
      .jb-btn.hero:hover { background: var(--jf-accent-hover); box-shadow: 0 6px 18px var(--jf-glow-1); }
      .jb-btn.hero:hover::after { transform: translateX(130%); }
      .jb-btn.primary-soft {
        background: var(--jf-accent-soft);
        color: var(--jf-accent);
        border: 1px solid var(--jf-border-glow);
      }
      .jb-btn.primary-soft:hover { background: var(--jf-accent-soft); }
      .jb-btn.secondary {
        background: var(--jf-surface);
        color: var(--jf-ink-2);
        border: 1px solid var(--jf-line-strong);
      }
      .jb-btn.secondary:hover { background: var(--jf-surface-2); color: var(--jf-ink); }

      .jb-row {
        display: flex;
        gap: 7px;
        margin-top: 7px;
      }

      .jb-resume-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 10px;
        padding-top: 10px;
        border-top: 1px solid var(--jf-line);
      }
      .jb-select {
        flex: 1;
        min-width: 0;
        background: var(--jf-surface-2);
        color: var(--jf-ink);
        border: 1px solid var(--jf-line-strong);
        border-radius: 8px;
        padding: 6px 8px;
        font-size: 11.5px;
        font-weight: 500;
      }
      .jb-sm-btn {
        background: var(--jf-surface-2);
        color: var(--jf-accent);
        border: 1px solid var(--jf-border-glow);
        border-radius: 8px;
        padding: 6px 9px;
        font-size: 11.5px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
      }
      .jb-sm-btn:hover { background: var(--jf-accent-soft); }
      .jb-sm-btn:disabled { opacity: 0.6; cursor: wait; }

      .jb-footer-strip {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 10px;
        padding-top: 9px;
        border-top: 1px solid var(--jf-line);
      }
      .jb-toggle-lbl {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        font-weight: 600;
        color: var(--jf-ink-2);
        cursor: pointer;
        user-select: none;
      }
      .jb-save-chip {
        background: var(--jf-surface-2);
        color: var(--jf-ink-2);
        border: 1px solid var(--jf-line-strong);
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
      }
      .jb-save-chip.saved {
        background: var(--jf-ok-soft);
        color: var(--jf-ok);
        border-color: var(--jf-ok-soft);
      }

      /* Keywords Tab */
      .jb-score-box {
        display: flex;
        align-items: center;
        justify-content: space-between;
        background: var(--jf-surface-2);
        border: 1px solid var(--jf-line);
        border-radius: 10px;
        padding: 10px 12px;
        margin-bottom: 10px;
      }
      .jb-score-big {
        font-size: 20px;
        font-weight: 700;
        color: var(--jf-accent);
      }
      .jb-sec-lbl {
        font-size: 11px;
        font-weight: 700;
        color: var(--jf-muted);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        margin: 10px 0 6px;
      }
      .jb-chip {
        display: inline-block;
        padding: 3px 8px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        margin: 2px 3px 2px 0;
      }
      .jb-chip.match { background: var(--jf-ok-soft); color: var(--jf-ok); border: 1px solid var(--jf-ok-soft); }
      .jb-chip.miss { background: var(--jf-warn-soft); color: var(--jf-warn); border: 1px solid var(--jf-warn-soft); }

      /* Profile Quick-Copy Tab */
      .jb-copy-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .jb-copy-item {
        background: var(--jf-surface-2);
        border: 1px solid var(--jf-line);
        border-radius: 8px;
        padding: 6px 8px;
        cursor: pointer;
        text-align: left;
        overflow: hidden;
        transition: border-color 0.14s ease, background 0.14s ease, transform 0.16s var(--jf-spring), box-shadow 0.14s ease;
      }
      .jb-copy-item:hover { border-color: var(--jf-accent); background: var(--jf-accent-soft); transform: translateY(-1px); box-shadow: 0 3px 10px var(--jf-glow-1); }
      .jb-copy-k { font-size: 10px; color: var(--jf-muted); font-weight: 600; display: block; }
      .jb-copy-item:hover .jb-copy-k { color: var(--jf-ink-2); }
      .jb-copy-v { font-size: 11.5px; color: var(--jf-ink); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }

      .jb-sa-card {
        background: var(--jf-surface-2);
        border: 1px solid var(--jf-line);
        border-radius: 8px;
        padding: 7px 9px;
        margin-bottom: 6px;
        cursor: pointer;
        transition: border-color 0.14s ease, background 0.14s ease, transform 0.16s var(--jf-spring);
      }
      .jb-sa-card:hover { border-color: var(--jf-accent); background: var(--jf-accent-soft); transform: translateY(-1px); }

      .jb-toast {
        position: fixed;
        top: 16px;
        right: 370px;
        z-index: 2147483647;
        background: rgba(15, 23, 42, 0.96);
        color: #f8fafc;
        border: 1px solid #334155;
        padding: 8px 12px;
        border-radius: 9px;
        font-size: 12px;
        font-weight: 600;
        box-shadow: 0 10px 26px rgba(2, 6, 23, 0.34);
        opacity: 0;
        transform: translateY(-6px);
        pointer-events: none;
        transition: all 0.18s var(--jf-spring);
      }
      .jb-toast.show { opacity: 1; transform: translateY(0); }
      .jb-toast.success { border-color: #2dd4bf; color: #5eead4; }
      .jb-toast.warn { border-color: #f59e0b; color: #fde68a; }

      @keyframes jb-radar { 0% { transform: scale(.85); opacity: .75; } 100% { transform: scale(2.1); opacity: 0; } }
      @keyframes jb-hud-scan { 0% { background-position: 0% 0%; } 100% { background-position: 200% 0%; } }
      @keyframes jb-drawer-in { from { opacity: 0.88; transform: translateX(12px) scale(.99); } }
      @media (prefers-reduced-motion: reduce) {
        .jb-control-frame.active, .jb-edge-logo::after, .jb-hud::before, .jb-pulse-dot::after, .jb-drawer.open { animation: none !important; }
        .jb-btn.hero::after { display: none; }
        .jb-copy-item:hover, .jb-sa-card:hover { transform: none; }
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
    } else if (analysis?.match?.holdReason) {
      scoreEl.textContent = "Hold";
    } else {
      const sc = analysis?.match?.matchScore ?? 0;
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

  // First couple of sentences of the posting, so the card says what the job is before
  // the user decides to apply.
  function summarizeJobDescription(text) {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    if (flat.length < 40) return "";
    if (flat.length <= 260) return flat;
    const cut = flat.slice(0, 260);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    return end > 120 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, "")}…`;
  }

  function renderTabContent() {
    const body = shadowRoot?.getElementById("jb-body");
    if (!body || !appState) return;

    const p = appState.profile?.personal || {};
    const creds = appState.credentials || {};
    const matchScore = analysis?.match?.matchScore ?? 0;
    const atsTotal = analysis?.atsScore?.totalScore ?? 0;
    const holdReason = analysis?.match?.holdReason || null;
    const missingKw = analysis?.atsScore?.keywords?.missing || [];
    const matchedKw = analysis?.atsScore?.keywords?.matched || [];
    const isBoard = pageMeta?.pageType === "job_board";
    const trackedStatus = getTrackedStatusForPage();
    const hasApiKey = Boolean(String(appState.settings?.geminiApiKey || "").trim());

    if (activeTab === "autofill") {
      const resumes = appState.profile?.resumes || [];
      const autoSubOn = appState.settings?.autoSubmitEnabled !== false;
      const compRaw = pageMeta?.compensation?.raw || "";
      const jobSummary = summarizeJobDescription(pageMeta?.description || "");
      const adapterUnresolved = (window.__JOBIFY_ADAPTERS__?.getUnresolvedYesNoQuestions?.() || []).map((u) => (typeof u === "string" ? u : u?.label || "")).filter(Boolean);
      const statusUnresolved = Array.isArray(autoApplyStatus?.unansweredQuestions) ? autoApplyStatus.unansweredQuestions : [];
      const unresolvedList = [...new Set([...adapterUnresolved, ...statusUnresolved])].slice(0, 3);

      body.innerHTML = `
        <div class="jb-job-box">
          <div class="jb-job-top">
            <div style="min-width:0;">
              <div class="jb-job-title">${escapeHtml(isBoard ? `${pageMeta?.company || "Career"} Job Board` : pageMeta?.title || "Active Job Page")}</div>
              <div class="jb-job-sub">${escapeHtml([pageMeta?.company, pageMeta?.location].filter(Boolean).join(" • ") || pageMeta?.ats || "Career Portal")}</div>
            </div>
            ${!isBoard ? `<span class="jb-match-pill">${holdReason ? `Hold (${escapeHtml(holdReason)})` : `${matchScore}% Match`}</span>` : `<span class="jb-mini-chip">${escapeHtml(pageMeta?.ats || "Jobs")}</span>`}
          </div>
          ${!isBoard && jobSummary ? `<div class="jb-job-desc">${escapeHtml(jobSummary)}</div>` : ""}
          <div class="jb-meta-chips">
            <span class="jb-mini-chip">${escapeHtml(pageMeta?.ats || "Portal")}</span>
            ${compRaw ? `<span class="jb-mini-chip comp">${escapeHtml(compRaw)}</span>` : ""}
            ${!hasApiKey ? `<span class="jb-mini-chip warn" id="jb-warn-apikey" style="cursor:pointer;">Set Gemini Key in Hub ↗</span>` : ""}
          </div>
        </div>

        ${
          unresolvedList.length
            ? `<div class="jb-job-box" style="border-color:var(--jf-warn-soft);background:var(--jf-warn-soft);margin-bottom:9px;">
                <div style="font-size:11.5px;font-weight:700;color:var(--jf-warn);margin-bottom:6px;">Needs your answer (${unresolvedList.length})</div>
                ${unresolvedList
                  .map(
                    (q, idx) => `<div class="jb-unres-item" style="margin-bottom:6px;">
                      <div style="font-size:11px;color:var(--jf-ink);margin-bottom:3px;line-height:1.3;">${escapeHtml(q)}</div>
                      <div style="display:flex;gap:5px;">
                        <input type="text" class="jb-select jb-unres-input" data-q-idx="${idx}" placeholder="Answer to save..." style="flex:1;background:var(--jf-surface);" />
                        <button type="button" class="jb-sm-btn jb-unres-save" data-q-idx="${idx}">Save &amp; Fill</button>
                      </div>
                    </div>`
                  )
                  .join("")}
              </div>`
            : ""
        }

        <button class="jb-btn hero" id="jb-btn-full-auto">
          Tailor &amp; Auto-Apply
        </button>

        <div class="jb-row">
          <button class="jb-btn primary-soft" id="jb-btn-autofill" style="flex:1.15;">
            Autofill Page
          </button>
          <button class="jb-btn secondary" id="jb-btn-fast-auto" style="flex:1;">
            Fast Apply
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

        <div class="jb-row" style="margin-top:8px;">
          <button class="jb-btn secondary" id="jb-btn-cover-inline" style="flex:1;padding:6px 8px;font-size:11px;" title="Generate & copy/download tailored Cover Letter PDF">
            Cover Letter
          </button>
          <button class="jb-btn secondary" id="jb-btn-prep-inline" style="flex:1;padding:6px 8px;font-size:11px;" title="Generate role-specific Interview Prep Cheat-Sheet in Hub">
            Interview Prep
          </button>
        </div>

        <div class="jb-footer-strip">
          <label class="jb-toggle-lbl" title="Click final Submit automatically when all fields pass validation">
            <input type="checkbox" id="jb-chk-autosubmit" ${autoSubOn ? "checked" : ""} style="accent-color:var(--jf-accent);cursor:pointer;" />
            <span>Auto-submit</span>
          </label>
          <div style="display:flex;align-items:center;gap:5px;">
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
        safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "settings" } });
      });

      body.querySelectorAll(".jb-unres-save").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const idx = Number(btn.dataset.qIdx);
          const questionLabel = unresolvedList[idx];
          const inp = body.querySelector(`.jb-unres-input[data-q-idx="${idx}"]`);
          const answer = String(inp?.value || "").trim();
          if (!questionLabel || !answer) {
            showToast("Type your verified answer first.", "warn");
            return;
          }
          btn.disabled = true;
          btn.textContent = "Saving...";
          const res = await safeSendMessage({
            type: "UPSERT_SAVED_ANSWER",
            payload: { savedAnswer: { questionLabel, answer, userConfirmed: true } }
          });
          if (res?.ok) {
            showToast("Saved to Vault — filling page...", "success");
            await executeAutofillFromUI({
              resumeChoice: body.querySelector("#jb-resume-select")?.value,
              fillOpenEndedWithAI: true
            });
            await refreshStateAndAnalyze();
            renderTabContent();
          } else {
            btn.disabled = false;
            btn.textContent = "Save & Fill";
            showToast(res?.error || "Could not save answer", "warn");
          }
        });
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
          showToast(`${r.error || "Could not start Auto-Apply"}`, "warn");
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
          b.textContent = "Autofill Page";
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
          showToast(`${resp?.error || "Tailoring failed"}`, "warn");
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
          showToast(`${resp?.error || "Cover letter failed"}`, "warn");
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
          showToast(`${resp?.error || "Interview prep failed"}`, "warn");
        }
      });

      body.querySelector("#jb-btn-auth")?.addEventListener("click", async (clickEv) => {
        let creds = appState.credentials || {};
        if (!(creds.hasPortalPassword ?? Boolean(creds.portalPassword))) {
          showToast("Set your portal password in Hub → Profile → Portal logins first", "warn");
          safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "logins" } });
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
        showToast(nextStatus === "Applied" ? "Marked as Applied!" : "Saved to Tracker!", "success");
      });
      return;
    }

    if (activeTab === "keywords") {
      const covPct = analysis?.atsScore?.keywords?.keywordCoveragePct ?? 85;
      body.innerHTML = `
        <div class="jb-score-box">
          <div>
            <div style="font-weight:700;color:var(--jf-ink);font-size:12.5px;">ATS Keyword Match</div>
            <div style="font-size:11px;color:var(--jf-muted);">Coverage: ${covPct}% (${matchedKw.length} matched, ${missingKw.length} missing)</div>
          </div>
          <div class="jb-score-big">${atsTotal}/100</div>
        </div>

        <button class="jb-btn hero" id="jb-run-tailor" style="margin-bottom:6px;">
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
              ? `<span style="font-size:11.5px;color:var(--jf-muted);">Open a specific job description to scan keywords.</span>`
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
          showToast(`${r.error || "Could not start Auto-Apply"}`, "warn");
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
          showToast(`${resp?.error || "Tailoring failed"}`, "warn");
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
        ["Location", [p.city, [p.stateCode, p.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "), [p.city, [p.stateCode, p.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ")],
        ["LinkedIn", p.linkedin, p.linkedin],
        ["GitHub", p.github, p.github],
        ["Portfolio", p.portfolio, p.portfolio],
        ["Portal Password", hasSecretPw ? "••••••••••••" : pwHiddenHere ? "Hidden on this site" : "Not set", creds.portalPassword || ""]
      ];
      const workList = Array.isArray(appState.profile?.workExperience) ? appState.profile.workExperience.slice(0, 4) : [];
      const flatBullets = [];
      const expCopyItems = [];
      for (const w of workList) {
        const bullets = (w.highlights || []).map((b) => (typeof b === "string" ? b : b?.text || "")).filter(Boolean).slice(0, 3);
        const startIdx = flatBullets.length;
        flatBullets.push(...bullets);
        expCopyItems.push({ role: `${w.title || "Role"} · ${w.company || ""}`, period: w.period || "", bullets, startIdx });
      }
      const topSkills = (appState.profile?.allSkillsFlat || []).slice(0, 14);

      body.innerHTML = `
        <div class="jb-sec-lbl" style="margin-top:0;">Copy profile details</div>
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

        ${
          expCopyItems.length
            ? `<div class="jb-sec-lbl">Experience bullets (click to copy)</div>
              ${expCopyItems
                .map(
                  (item) => `<div class="jb-sa-card" style="cursor:default;">
                    <div style="font-weight:700;font-size:11px;color:var(--jf-ink);">${escapeHtml(item.role)} <span style="font-weight:500;color:var(--jf-muted);">${escapeHtml(item.period)}</span></div>
                    ${item.bullets
                      .map(
                        (b, bi) => `<button type="button" class="jb-copy-bullet" data-b-idx="${item.startIdx + bi}" style="display:block;width:100%;text-align:left;background:none;border:none;padding:3px 0;margin-top:2px;font-size:11px;color:var(--jf-ink-2);cursor:pointer;line-height:1.3;">• ${escapeHtml(b.slice(0, 110))}${b.length > 110 ? "…" : ""}</button>`
                      )
                      .join("")}
                  </div>`
                )
                .join("")}`
            : ""
        }

        ${
          topSkills.length
            ? `<div class="jb-sec-lbl">Skills (click to copy)</div>
              <div style="margin-bottom:6px;">${topSkills.map((sk) => `<button type="button" class="jb-chip match jb-copy-skill" data-skill="${escapeHtml(sk)}" style="border:none;cursor:pointer;">${escapeHtml(sk)}</button>`).join("")}</div>`
            : ""
        }

        <div class="jb-sec-lbl">Saved Answers</div>
        ${(appState.savedAnswers || [])
          .slice(0, 4)
          .map(
            (sa, idx) => `
          <div class="jb-sa-card" data-sa-idx="${idx}" title="Click to copy answer">
            <div style="font-weight:700;font-size:11px;color:var(--jf-accent);margin-bottom:2px;">${escapeHtml(sa.questionLabel)}</div>
            <div style="font-size:11px;color:var(--jf-ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${escapeHtml(sa.answer)}</div>
          </div>
        `
          )
          .join("")}

        <button class="jb-btn secondary" id="jb-open-vault" style="margin-top:6px;">
          Edit saved answers in Hub ↗
        </button>
      `;

      body.querySelectorAll(".jb-copy-bullet").forEach((btn) => {
        btn.addEventListener("click", () => {
          const val = flatBullets[Number(btn.dataset.bIdx)];
          if (val) copyText(val).then((ok) => showToast(ok ? "Copied bullet!" : "Couldn't copy. Click the page first.", ok ? "success" : "warn"));
        });
      });

      body.querySelectorAll(".jb-copy-skill").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sk = btn.dataset.skill;
          if (sk) copyText(sk).then((ok) => showToast(ok ? `Copied ${sk}!` : "Couldn't copy.", ok ? "success" : "warn"));
        });
      });

      body.querySelectorAll(".jb-copy-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const [k, , rawVal] = copyPairs[Number(btn.dataset.copyIdx)];
          if (!rawVal) {
            showToast(`Set ${k} in Hub → Profile`, "warn");
            return;
          }
          copyText(rawVal).then((ok) =>
            showToast(ok ? `Copied ${k}!` : `Couldn't copy ${k}. Click the page and try again.`, ok ? "success" : "warn")
          );
        });
      });

      body.querySelectorAll(".jb-sa-card").forEach((card) => {
        card.addEventListener("click", () => {
          const sa = appState.savedAnswers[Number(card.dataset.saIdx)];
          if (!sa?.answer) return;
          copyText(sa.answer).then((ok) =>
            showToast(ok ? `Copied "${sa.questionLabel}"!` : "Couldn't copy. Click the page and try again.", ok ? "success" : "warn")
          );
        });
      });

      body.querySelector("#jb-open-vault")?.addEventListener("click", () => {
        safeSendMessage({ type: "OPEN_DASHBOARD", payload: { tab: "answers" } });
      });
    }
  }

  function mountWidget() {
    if (!IS_TOP_FRAME) return;
    // The Hub shows run progress itself; the floating panel would cover its top bar.
    if (isJobifyWebAppPage()) return;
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

      <!-- Docked Right-Edge Pill -->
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
          <button class="jb-hud-stop" id="jb-hud-stop">Stop</button>
        </div>
        <div class="jb-hud-step" id="jb-hud-step">Preparing...</div>
        <div class="jb-hud-detail" id="jb-hud-detail"></div>
        <div id="jb-hud-assist-actions" style="display:none;gap:8px;margin-top:10px;">
          <button type="button" id="jb-hud-focus-err" style="flex:1;padding:6px 10px;border-radius:8px;border:1px solid rgba(251,191,36,0.45);background:rgba(251,191,36,0.16);color:#fde68a;font-size:11.5px;font-weight:700;cursor:pointer;">Focus Error Field</button>
          <button type="button" id="jb-hud-resume-submit" style="padding:6px 12px;border-radius:8px;border:none;background:linear-gradient(135deg,#2563eb,#0ea5e9);color:#fff;font-size:11.5px;font-weight:700;cursor:pointer;">Submit Now</button>
        </div>
      </div>

      <!-- Compact 3-Tab Panel -->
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
          <button class="jb-tab active" data-tab="autofill">Autofill</button>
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

    pillEl.addEventListener("click", (ev) => {
      if (ev.target?.id === "jb-pill-hide" || didDrag) return;
      clearTimeout(collapseTimer);
      // Open at once with what the panel already knows, then refresh it: waiting on the
      // background worker first made the pill feel dead for a moment on a busy machine.
      userMinimized = false;
      drawerOpen = true;
      renderDrawer();
      refreshStateAndAnalyze()
        .then(() => { if (drawerOpen) renderDrawer(); })
        .catch((err) => noteIgnoredError("widget:pillRefresh", err));
    });

    shadowRoot.getElementById("jb-pill-hide").addEventListener("click", (ev) => {
      ev.stopPropagation();
      hiddenForTab = true;
      drawerOpen = false;
      renderDrawer();
    });

    shadowRoot.getElementById("jb-hud-stop")?.addEventListener("click", async () => {
      window.__JOBIFY_ADAPTERS__?.requestStop?.();
      const res = await safeSendMessage({ type: "STOP_FULL_AUTO_APPLY" });
      autoApplyStatus = null;
      drawerOpen = true;
      renderDrawer();
      showToast(res?.autoApplyPaused ? "Stopped. Background Auto Apply is now off; turn it back on in the Hub." : "Stopped.", "warn");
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
    "TRIGGER_AUTOFILL"
  ]);

  function applyAutoApplyProgressUpdate(payload) {
    // The same finished status is often written more than once (tracker, receipt). A repeat must
    // not restart the collapse timer or bring a dismissed HUD back.
    const prev = autoApplyStatus;
    const sameFinish = Boolean(prev && payload && !prev.running && !payload.running && prev.stage === payload.stage);
    autoApplyStatus = payload ? { ...payload, _hudDismissed: Boolean(sameFinish && prev._hudDismissed) } : null;
    if (autoApplyStatus?.running) {
      clearTimeout(collapseTimer);
      hiddenForTab = false;
      drawerOpen = false;
    } else if (
      autoApplyStatus &&
      !autoApplyStatus.running &&
      (autoApplyStatus.stage === "completed" || autoApplyStatus.stage === "ready_for_review") &&
      !sameFinish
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
          showToast(`Autofilled ${res.filledCount} field(s)!`, "success");
        }
        return { ok: true, ...res };
      }
      if (msg.type === "TRIGGER_AUTOFILL") {
        await refreshStateAndAnalyze();
        if (!document.getElementById("jobify-copilot-host")) mountWidget();
        const res = await executeAutofillFromUI(msg.payload || {});
        return { ok: true, ...res };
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
    const p = location.pathname;
    const onAppPath = p === "/" || p.startsWith("/app");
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

    const extVersion = chrome.runtime?.getManifest?.()?.version || "2.4.0";
    document.documentElement.setAttribute("data-jobify-extension-connected", "true");
    window.postMessage(
      {
        source: "jobify-extension",
        type: "JOBIFY_EXT_READY",
        payload: { connected: true, version: extVersion }
      },
      "*"
    );

    const sanitizeSettings = (raw) =>
      raw
        ? {
            ...raw,
            geminiApiKey: raw.geminiApiKey ? "(set)" : "",
            usajobsApiKey: raw.usajobsApiKey ? "(set)" : "",
            usajobsEmail: ""
          }
        : null;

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
        // The feed itself is too big for storage events; this note says it changed, so fetch it once.
        if (changes.jobify_job_feed_meta?.newValue) {
          safeSendMessage({ type: "GET_CACHED_JOB_FEED" }).then((res) => {
            if (res?.ok && res.feed) window.postMessage({ source: "jobify-extension", type: "JOBIFY_EXT_FEED_UPDATED", payload: res.feed }, "*");
          });
        }
        if (
          changes.jobify_applications?.newValue ||
          changes.jobify_tailored_resumes?.newValue ||
          changes.jobify_autopilot_queue?.newValue ||
          changes.jobify_profile?.newValue ||
          changes.jobify_settings?.newValue
        ) {
          window.postMessage(
            {
              source: "jobify-extension",
              type: "JOBIFY_EXT_STATE_CHANGED",
              payload: {
                applications: changes.jobify_applications?.newValue || null,
                tailoredResumes: changes.jobify_tailored_resumes?.newValue || null,
                autopilotQueue: changes.jobify_autopilot_queue?.newValue || null,
                profile: changes.jobify_profile?.newValue || null,
                settings: sanitizeSettings(changes.jobify_settings?.newValue)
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
      // A copy left over from before an extension reload must not answer: its replies would say
      // "connected" with no working connection behind them. The re-injected copy answers instead.
      if (retired || !extensionAlive()) return;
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
          reply({ ok: true, connected: true, version: extVersion });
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
              settings: sanitizeSettings(settings)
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
        // Needs You: read a held job's missing fields (with their options) and send the answers.
        if (data.type === "JOBIFY_WEB_GET_NEEDS_YOU_FIELDS") {
          reply(await safeSendMessage({ type: "GET_NEEDS_YOU_FIELDS", payload: data.payload || {} }));
          return;
        }
        if (data.type === "JOBIFY_WEB_ANSWER_NEEDS_YOU") {
          reply(await safeSendMessage({ type: "ANSWER_NEEDS_YOU", payload: data.payload || {} }));
          return;
        }
        // "Check if it was sent": the user says whether the site received the application.
        if (data.type === "JOBIFY_WEB_RESOLVE_SUBMISSION") {
          reply(await safeSendMessage({ type: "RESOLVE_SUBMISSION_UNCERTAINTY", payload: data.payload || {} }));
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
        if (data.type === "JOBIFY_WEB_GET_SCORES") {
          const res = await safeSendMessage({ type: "FETCH_RECOMMENDED_JOBS", payload: { limit: 12000 } });
          const scores = (res?.jobs || [])
            .filter((j) => j?.match)
            .map((j) => [j.id, j.match]);
          reply({ ok: Boolean(res?.ok), scores });
          return;
        }
        if (data.type === "JOBIFY_WEB_GET_FEED") {
          if (data.payload?.force) {
            const res = await safeSendMessage({ type: "REFRESH_JOB_FEED", payload: data.payload || {} });
            reply({ ok: Boolean(res?.ok && res?.feed), feed: res?.feed || null });
          } else {
            const res = await safeSendMessage({ type: "GET_CACHED_JOB_FEED" });
            reply({ ok: Boolean(res?.ok && res?.feed), feed: res?.feed || null });
          }
          return;
        }
        if (data.type === "JOBIFY_WEB_COMPILE_COVER_LETTER_PDF") {
          const res = await safeSendMessage({ type: "COMPILE_COVER_LETTER_PDF", payload: data.payload || {} });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_UPSERT_SAVED_ANSWER") {
          const res = await safeSendMessage({ type: "UPSERT_SAVED_ANSWER", payload: data.payload || {} });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_DELETE_SAVED_ANSWER") {
          const res = await safeSendMessage({ type: "DELETE_SAVED_ANSWER", payload: data.payload || {} });
          reply(res);
          return;
        }
        if (data.type === "JOBIFY_WEB_CONFIRM_CONSENT") {
          const res = await safeSendMessage({ type: "CONFIRM_CONSENT", payload: data.payload || {} });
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
    // Opening a job page only shows the job card (role, company, summary, Apply button).
    // Nothing fills or submits until the user clicks Apply. Search boards stay as the edge pill.
    return meta.pageType === "job_posting" || meta.pageType === "application_form" || meta.pageType === "auth_wall";
  }

  // Boot & SPA lifecycle watcher
  (async () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.id && setupWebAppExtensionBridge()) {
      return;
    }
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
    await refreshStateAndAnalyze();
    attachSubmitAutoTracker();

    if (pageMeta?.isRelevantPage || autoApplyStatus?.running) {
      injectInlineAiButtons();
      if (IS_TOP_FRAME && appState?.settings?.autoShowCopilotWidget !== false) {
        drawerOpen = shouldAutoOpenPanel(pageMeta);
        mountWidget();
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
        } catch (err) {
  noteIgnoredError("widget:lastHeadingSig", err);
}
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
                }
              }
            }
          }
        } catch (err) {
  noteIgnoredError("widget:curHeading", err);
}
      }, 900);
    }
  })().catch((err) => noteIgnoredError("widget:curHeading", err));
})();
