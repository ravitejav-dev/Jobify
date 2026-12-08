// Jobify Universal + Specialized Production ATS Autofill Engine
// Verified against live Greenhouse Remix (React-Select + Geocode AsyncSelect + Embedded Iframes),
// Ashby (/application + Yes/No Pill Groups + Autocomplete), Workday, Lever, SmartRecruiters, iCIMS, Rippling & Generic Portals.

(() => {
  if (window.__JOBIFY_ADAPTERS_LOADED__) return;
  window.__JOBIFY_ADAPTERS_LOADED__ = true;

  const ignoredErrors = [];
  function noteIgnoredError(scope, error) {
    const message = String(error?.message || error || "Unknown error")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/\+?\d[\d ().-]{7,}\d/g, "[number]")
      .slice(0, 240);
    ignoredErrors.push({ at: new Date().toISOString(), scope, message });
    if (ignoredErrors.length > 40) ignoredErrors.shift();
  }


  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function detectATSPlatform(url = location.href, doc = document) {
    const u = url.toLowerCase();
    if (
      u.includes("myworkdayjobs.com") ||
      u.includes("myworkdaysite.com") ||
      u.includes("/sandbox/workday") ||
      doc.querySelector("[data-automation-id='legalNameSection_firstName'], [data-automation-id='applyManually']")
    ) {
      return "Workday";
    }
    if (
      u.includes("greenhouse.io") ||
      u.includes("gh_jid=") ||
      u.includes("/sandbox/greenhouse") ||
      doc.querySelector("#application_form, #grnhse_app, #grnhse_iframe, iframe[src*='greenhouse.io'], form[action*='greenhouse']")
    ) {
      return "Greenhouse";
    }
    if (
      u.includes("jobs.lever.co") ||
      u.includes("/sandbox/lever") ||
      doc.querySelector(".application-form, input[name='cards[0][field0]'], a.postings-btn[href*='lever.co']")
    ) {
      return "Lever";
    }
    if (
      u.includes("ashbyhq.com") ||
      u.includes("/sandbox/ashby") ||
      doc.querySelector("[class*='ashby-application'], iframe[src*='ashbyhq.com']")
    ) {
      return "Ashby";
    }
    if (u.includes("smartrecruiters.com") || doc.querySelector("oc-application, [class*='smartrecruiters']")) return "SmartRecruiters";
    if (u.includes("icims.com") || doc.querySelector("#icims_content_iframe, iframe[src*='icims.com']")) return "iCIMS";
    if (u.includes("rippling.com") || u.includes("ats.rippling.com")) return "Rippling";
    if (u.includes("bamboohr.com")) return "BambooHR";
    if (u.includes("workable.com")) return "Workable";
    if (u.includes("jobvite.com")) return "Jobvite";
    if (u.includes("oraclecloud.com") && /hcmui|candidateexperience|recruiting/i.test(u)) return "Oracle Cloud HCM";
    if (u.includes("successfactors.com") || u.includes("successfactors.eu") || u.includes("jobs2web.com")) return "SAP SuccessFactors";
    if (u.includes("taleo.net")) return "Taleo";
    if (u.includes("ultipro.com") || u.includes("recruiting.ultipro") || u.includes("ukg.net")) return "UKG";
    if (u.includes("dayforcehcm.com") || u.includes("ceridian.com")) return "Dayforce";
    if (u.includes("workforcenow.adp.com") || u.includes("myjobs.adp.com")) return "ADP";
    if (
      u.includes("eightfold.ai") ||
      u.includes("jobs.nvidia.com") ||
      u.includes("apply.careers.microsoft.com") ||
      u.includes("careers.qualcomm.com") ||
      u.includes("careers.micron.com") ||
      u.includes("careers.appliedmaterials.com") ||
      u.includes("explore.jobs.netflix.net") ||
      u.includes("jobs.ericsson.com") ||
      u.includes("apply.starbucks.com") ||
      doc.querySelector("[data-test-id*='eightfold' i], [class*='eightfold']")
    ) return "Eightfold AI";
    if (u.includes("phenompeople.com") || doc.querySelector("meta[name*='phenom' i], [data-ph-at-id]")) return "Phenom";
    if (u.includes("avature.net")) return "Avature";
    if (u.includes("applytojob.com") || u.includes("jazzhr.com")) return "JazzHR";
    if (u.includes("breezy.hr")) return "Breezy HR";
    if (u.includes("recruitee.com")) return "Recruitee";
    if (u.includes("pinpointhq.com")) return "Pinpoint";
    if (u.includes("dover.com") || u.includes("dover.io")) return "Dover";
    if (u.includes("jobs.gem.com") || u.includes("gem.com/jobs")) return "Gem";
    if (u.includes("teamtailor.com")) return "Teamtailor";
    if (u.includes("personio.de") || u.includes("personio.com")) return "Personio";
    if (u.includes("jobdiva.com")) return "JobDiva";
    if (u.includes("ceipal.com")) return "Ceipal";
    if (u.includes("bullhornstaffing.com") || u.includes("bullhorn.com")) return "Bullhorn";
    if (u.includes("amazon.jobs")) return "Amazon Jobs";
    if (u.includes("google.com/about/careers")) return "Google Careers";
    if (u.includes("jobs.apple.com")) return "Apple Jobs";
    if (u.includes("metacareers.com")) return "Meta Careers";
    if (u.includes("careers.microsoft.com") || u.includes("jobs.careers.microsoft.com")) return "Microsoft Careers";
    if (u.includes("linkedin.com/jobs")) return "LinkedIn";
    if (u.includes("wellfound.com")) return "Wellfound";
    if (u.includes("indeed.com")) return "Indeed";
    if (u.includes("dice.com")) return "Dice";
    return "Career Portal";
  }

  const US_STATE_ABBR = {
    alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
    connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID",
    illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA",
    maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
    missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
    "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH",
    oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
    "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
    washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC"
  };

  const INVALID_COMPANY_RE =
    /^(|company|target\s+company|unknown(?:\s+company)?|united\s+states|usa|u\.?s\.?a?\.?|americas|north\s+america|california|san\s+francisco|remote|hybrid|careers?|jobs?|talent\s+community|career\s+portal|job\s+portal|icims|workday|greenhouse|lever|ashby|login|sign\s*in|returning\s+candidate|create\s*(?:an?\s*)?account|general\s+data\s+protection\s+regulation(?:\s*\(gdpr\))?|gdpr|privacy\s+policy|data\s+privacy)$/i;

  const INVALID_TITLE_RE =
    /^(|login|sign\s*in|returning\s+candidate|create\s*(?:an?\s*)?account|enter\s+your\s+information|general\s+data\s+protection\s+regulation(?:\s*\(gdpr\))?|gdpr|talent\s+community|privacy\s+policy|join\s+our\s+talent\s+community|enter\s+your\b.*|(?:my|personal|contact|candidate)\s+(?:information|details|profile)|apply(?:\s+now)?|application(?:\s+form)?|start\s+(?:your\s+)?application|sign\s*up|register|verify\s+your\s+email|welcome(?:\s+back)?.*|.{0,60}\bhome\s*page)$/i;

  function cleanExtractedCompany(raw) {
    return String(raw || "")
      .replace(/^(?:careers?|jobs?|working)\s+(?:at|with)\s+/i, "")
      .replace(/\s+(?:careers?|jobs?)$/i, "")
      // A site name like "Amazon.jobs" or "acme.com" is the company's domain, not its name.
      .replace(/^([a-z0-9][\w-]*)\.(?:jobs|careers|com|io|co|ai|net|org)$/i, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isValidExtractedCompany(raw) {
    const cleaned = cleanExtractedCompany(raw);
    if (!cleaned || cleaned.length < 2) return false;
    return !INVALID_COMPANY_RE.test(cleaned);
  }

  function normalizeLocationString(raw) {
    let s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    s = s.replace(/,\s*(?:united\s+states|u\.?s\.?a?\.?)$/i, "").trim();
    const parts = s.split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length === 2) {
      const abbr = US_STATE_ABBR[parts[1].toLowerCase()];
      if (abbr) return `${parts[0]}, ${abbr}`;
    }
    return s;
  }

  function collectAccessibleSameOriginDocs(rootDoc = document, visited = new Set()) {
    const docs = [];
    if (!rootDoc || visited.has(rootDoc)) return docs;
    visited.add(rootDoc);
    docs.push(rootDoc);
    try {
      const frames = Array.from(
        rootDoc.querySelectorAll?.("#icims_content_iframe, #grnhse_iframe, iframe[src*='icims' i], iframe") || []
      );
      for (const frame of frames) {
        try {
          const childDoc = frame.contentDocument || frame.contentWindow?.document;
          if (childDoc && (childDoc.body || childDoc.documentElement) && !visited.has(childDoc)) {
            docs.push(...collectAccessibleSameOriginDocs(childDoc, visited));
          }
        } catch (err) {
  noteIgnoredError("adapters:collectAccessibleSameOriginDocs", err);
}
      }
    } catch (err) {
  noteIgnoredError("adapters:collectAccessibleSameOriginDocs", err);
}
    return docs;
  }

  // Any control whose label agrees, accepts, consents or acknowledges needs the user, whatever else it says
  // ("I agree and submit", a bare "Accept" on a Next-styled footer button). Cookie banners are handled separately.
  const AGREEMENT_OR_TERMS_BUTTON_RE = /\b(?:agree|accept|consent|acknowledge)\b/i;
  const COOKIE_BUTTON_TEXT_RE = /\bcookies?\b/i;

  function isAgreementOrTermsButtonText(text = "") {
    const clean = String(text).replace(/\s+/g, " ").trim();
    return Boolean(clean) && AGREEMENT_OR_TERMS_BUTTON_RE.test(clean) && !COOKIE_BUTTON_TEXT_RE.test(clean);
  }

  // Button-shaped checkboxes and radios are form fields, so only a bare agreement label blocks on them.
  const BARE_AGREEMENT_TEXT_RE = /^(?:i\s+)?(?:agree|accept|consent)(?:\s+(?:to\s+)?(?:the\s+)?terms)?$/i;

  function isAgreementOrTermsButton(button, text = "") {
    if (!isAgreementOrTermsButtonText(text)) return false;
    const role = (button?.getAttribute?.("role") || "").toLowerCase();
    if (!["checkbox", "radio", "switch"].includes(role)) return true;
    return BARE_AGREEMENT_TEXT_RE.test(String(text).replace(/\s+/g, " ").trim());
  }

  const ADAPTER_SCHEMA_VERSION = "2026.11";
  const ADAPTER_VERSIONS = {
    workday: "workday-2",
    greenhouse: "greenhouse-2",
    lever: "lever-2",
    ashby: "ashby-2",
    icims: "icims-2",
    smartrecruiters: "smartrecruiters-1",
    generic: "generic-2"
  };

  let confirmedConsentKeys = new Set();
  let lastKnownPersonal = null;

  // Where a consent applies. Greenhouse, Ashby, Lever and SmartRecruiters host every company on one
  // site, so a consent is kept to the company's own board there: agreeing to Waymo's statement never
  // ticks the same wording for another company.
  function consentScope(href = location.href) {
    let url;
    try {
      url = new URL(href);
    } catch (_) {
      return String(href || "").toLowerCase();
    }
    const host = url.hostname.toLowerCase();
    const first = (url.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
    if (/(^|\.)greenhouse\.io$/.test(host)) {
      const board = (url.searchParams.get("for") || (first === "embed" ? "" : first)).toLowerCase();
      return board ? `${host}/${board}` : host;
    }
    if (/^(jobs\.ashbyhq\.com|jobs\.lever\.co|jobs\.eu\.lever\.co|jobs\.smartrecruiters\.com)$/.test(host) && first) return `${host}/${first}`;
    return host;
  }

  function consentKey(label = "", scope = consentScope()) {
    const clean = String(label).replace(/[*\s]+/g, " ").trim().toLowerCase().slice(0, 220);
    return `${String(scope).toLowerCase()}|${clean}`;
  }

  function setConsentConfirmations(keys = []) {
    confirmedConsentKeys = new Set((Array.isArray(keys) ? keys : []).map(String));
    return confirmedConsentKeys.size;
  }

  async function refreshConsentConfirmations() {
    try {
      const stored = await chrome.storage?.local?.get?.("jobify_consent_confirmations");
      if (Array.isArray(stored?.jobify_consent_confirmations)) setConsentConfirmations(stored.jobify_consent_confirmations);
    } catch (err) {
      noteIgnoredError("adapters:refreshConsentConfirmations", err);
    }
  }

  function isMarketingOptIn(text = "") {
    return /marketing|newsletter|promotional|job alerts?|text messages?|\bsms\b|future (?:roles|opportunities)|stay\s+connected|status\s+updates|safe\s+sender|receive\s+(?:email|status|updates|alerts|notifications)/i.test(text);
  }

  function isConsentText(text = "") {
    return CONSENT_CHECKBOX_REGEX.test(text) && !NEGATIVE_CHECKBOX_REGEX.test(text);
  }

  function consentControlLabel(el) {
    const ctx = getFieldContext(el);
    const ownText = el.tagName === "INPUT" ? "" : el.getAttribute("aria-label") || el.innerText || el.textContent || "";
    return String(ownText || getChoiceOptionLabel(el) || ctx.primaryLabel || ctx.fullLabel || "").replace(/\s+/g, " ").trim();
  }

  function mayAutoCheckControl(el, text = "") {
    if (!isConsentText(text)) return true;
    return confirmedConsentKeys.has(consentKey(consentControlLabel(el)));
  }

  function detectUnconfirmedConsentItems(doc = document) {
    const items = [];
    for (const d of collectAccessibleSameOriginDocs(doc)) {
      const controls = queryAllDeep(d, "input[type='checkbox'], [role='checkbox'], [role='switch']").filter(
        (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true" && !isTrapOrSystemInput(el) && !isInHiddenAncestor(el)
      );
      for (const el of controls) {
        const checked = el.tagName === "INPUT" ? el.checked : isCustomOptionSelected(el);
        if (checked) continue;
        const ctx = getFieldContext(el);
        const label = consentControlLabel(el);
        const text = `${label} ${ctx.fullLabel || ""}`;
        if (!isConsentText(text) || isMarketingOptIn(text)) continue;
        const key = consentKey(label);
        if (!confirmedConsentKeys.has(key) && !items.some((item) => item.key === key)) {
          items.push({ key, host: consentScope(), label: label.slice(0, 220) });
        }
      }
    }
    return items;
  }

  const NON_RESUME_UPLOAD_RE =
    /cover\s*letter|cover[_-]letter|transcript|portfolio|writing[\s_-]*sample|work[\s_-]*sample|certificat|diploma|references?\b|recommendation|photo|headshot|passport|additional\s+(?:document|file)|other\s+(?:document|file)/i;
  const EXPLICIT_RESUME_UPLOAD_RE = /resume|résumé|\bcv\b|curriculum/i;

  function isResumeUploadLabel(label = "", fileInputCount = 0) {
    if (EXPLICIT_RESUME_UPLOAD_RE.test(label)) return true;
    if (NON_RESUME_UPLOAD_RE.test(label)) return false;
    return /attach/i.test(label) || fileInputCount === 1;
  }

  // Generic upload widgets ("File Upload", "Choose a file or drop it here", "Attach").
  const GENERIC_UPLOAD_RE =
    /file\s*upload|upload\s*(?:a\s*|your\s*)?file|choose\s*(?:a\s*)?file|drop\s*(?:it|files?|here)|drag\s*(?:and|&|n)\s*drop|browse|\battach/i;

  // Pick the inputs that should receive the resume. Explicitly labelled resume inputs win;
  // when a form only has generic upload widgets, the first one that is not a cover
  // letter / transcript / other document is the resume (the ATS lists resume first).
  function selectResumeFileInputs(fileInputs = [], labelOf = (fi) => getFieldContext(fi).fullLabel) {
    const labels = fileInputs.map((fi) => String(labelOf(fi) || "").toLowerCase());
    const chosen = fileInputs.filter((_, i) => isResumeUploadLabel(labels[i], fileInputs.length));
    if (chosen.length) return chosen;
    const idx = labels.findIndex((l) => GENERIC_UPLOAD_RE.test(l) && !NON_RESUME_UPLOAD_RE.test(l));
    return idx >= 0 ? [fileInputs[idx]] : [];
  }

  function looksLikeNonResumeUpload(text = "") {
    return NON_RESUME_UPLOAD_RE.test(text) && !EXPLICIT_RESUME_UPLOAD_RE.test(text);
  }

  function findAgreementOrTermsButton(doc = document) {
    for (const d of collectAccessibleSameOriginDocs(doc)) {
      const btns = queryAllDeep(
        d,
        "button, input[type='submit'], input[type='button'], a[role='button'], [role='button']"
      ).filter(
        (b) =>
          !isButtonDisabledState(b) &&
          isElementVisible(b) &&
          !isHeaderOrNavButton(b) &&
          !b.closest(COOKIE_CONSENT_SELECTOR) &&
          !b.closest("#jobify-copilot-host")
      );
      for (const b of btns) {
        const rawTxt = (b.innerText || b.value || b.getAttribute("aria-label") || "")
          .replace(/[→›»↗⟶▶]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (isAgreementOrTermsButton(b, rawTxt)) {
          return { button: b, buttonText: rawTxt };
        }
      }
    }
    return null;
  }

  function detectGdprConsentRequirement(doc = document) {
    const docs = collectAccessibleSameOriginDocs(doc);
    for (const d of docs) {
      const controls = Array.from(d.querySelectorAll?.("select, input[type='checkbox']") || []).filter((el) => {
        if (el.disabled || isTrapOrSystemInput(el)) return false;
        return !isInHiddenAncestor(el);
      });
      for (const el of controls) {
        const ctx = getFieldContext(el);
        const surround = (
          el.closest("div, fieldset, form, section, li, tr")?.innerText ||
          el.parentElement?.innerText ||
          ""
        ).slice(0, 600);
        const sig = `${ctx.fullLabel || ""} ${el.id || ""} ${el.name || ""} ${surround} ${d.title || ""}`;
        if (
          /general\s+data\s+protection\s+regulation|\bgdpr\b|data\s+protection\s+regulation|consent\s+to\s+(?:the\s+)?processing\s+of\s+my\s+personal\s+data/i.test(
            sig
          )
        ) {
          if (el.tagName === "SELECT") {
            const val = String(el.value || "").trim().toLowerCase();
            const optText = String(el.options?.[el.selectedIndex]?.textContent || "").trim().toLowerCase();
            if (
              !val ||
              val === "-1" ||
              val === "0" ||
              /select|selection|choose|--|\u2014/i.test(val) ||
              !optText ||
              /select|selection|choose|--|\u2014/i.test(optText)
            ) {
              return { required: true, reason: "GDPR consent dropdown requires explicit user selection." };
            }
          } else if (el.type === "checkbox" && !el.checked) {
            return { required: true, reason: "GDPR consent checkbox requires explicit user confirmation." };
          }
        }
      }
    }
    const agreeBtn = findAgreementOrTermsButton(doc);
    if (agreeBtn) {
      return {
        required: true,
        buttonText: agreeBtn.buttonText,
        reason: `Agreement or terms button "${agreeBtn.buttonText}" requires explicit user consent.`
      };
    }
    return { required: false, reason: null };
  }

  function extractJobPostingJsonLd(doc = document) {
    try {
      for (const targetDoc of collectAccessibleSameOriginDocs(doc)) {
        const scripts = Array.from(targetDoc.querySelectorAll?.("script[type='application/ld+json']") || []);
        for (const s of scripts) {
          const raw = (s.textContent || "").trim();
          if (!raw || !/JobPosting/i.test(raw)) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            continue;
          }
          const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
          while (queue.length > 0) {
            const item = queue.shift();
            if (!item || typeof item !== "object") continue;
            if (Array.isArray(item["@graph"])) queue.push(...item["@graph"]);
            const t = item["@type"];
            const isJob = Array.isArray(t) ? t.some((x) => /JobPosting/i.test(String(x))) : /JobPosting/i.test(String(t || ""));
            if (!isJob) continue;
            const orgName =
              typeof item.hiringOrganization === "string"
                ? item.hiringOrganization
                : item.hiringOrganization?.name || "";
            const locObj = Array.isArray(item.jobLocation) ? item.jobLocation[0] : item.jobLocation;
            const addr = locObj?.address || {};
            const rawLocParts = [addr.addressLocality, addr.addressRegion];
            if (!addr.addressLocality || !addr.addressRegion) rawLocParts.push(addr.addressCountry);
            const locStr = normalizeLocationString(
              rawLocParts.filter((x) => typeof x === "string" && x.trim()).join(", ")
            );
            const rawDesc = String(item.description || "")
              .replace(/<br\s*\/?>/gi, "\n")
              .replace(/<\/(p|li|div|h[1-6])>/gi, "\n")
              .replace(/<[^>]+>/g, " ")
              .replace(/&nbsp;/gi, " ")
              .replace(/&amp;/gi, "&")
              .replace(/\s+\n/g, "\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim();
            return {
              title: String(item.title || "").trim(),
              company: cleanExtractedCompany(orgName),
              location: locStr || (/TELECOMMUTE/i.test(String(item.jobLocationType || "")) ? "Remote" : ""),
              description: rawDesc
            };
          }
        }
      }
    } catch (err) {
  noteIgnoredError("adapters:raw", err);
}
    return null;
  }

  function extractCompensationFromJob(text = "") {
    const src = String(text || "");
    if (!src) return null;

    // 1. Hourly rate range or single hourly rate: e.g. "$55/hr - $65/hr", "$50 - $65 per hour", "$60/hr"
    const hrRangeMatch = src.match(
      /\$\s*(\d{2,3}(?:\.\d{1,2})?)\s*(?:\/?\s*(?:hr|hour))?\s*(?:[-–—]|to)\s*\$?\s*(\d{2,3}(?:\.\d{1,2})?)\s*(?:\/\s*hr|\/\s*hour|per\s+hour|hourly|\bhr\b)/i
    );
    if (hrRangeMatch) {
      const minH = Math.round(parseFloat(hrRangeMatch[1]));
      const maxH = Math.round(parseFloat(hrRangeMatch[2]));
      if (minH >= 20 && maxH <= 350 && maxH >= minH) {
        const midH = Math.round((minH + maxH) / 2);
        const rawHr = `$${minH}/hr - $${maxH}/hr`;
        return {
          type: "hourly",
          minHourly: minH,
          maxHourly: maxH,
          targetHourly: midH,
          midpoint: midH,
          raw: rawHr,
          displayHourly: `$${midH}/hr`,
          displayHourlyRange: rawHr
        };
      }
    }
    const hrSingleMatch = src.match(/\$\s*(\d{2,3}(?:\.\d{1,2})?)\s*(?:\/\s*hr|\/\s*hour|per\s+hour|hourly)/i);
    if (hrSingleMatch) {
      const h = Math.round(parseFloat(hrSingleMatch[1]));
      if (h >= 20 && h <= 350) {
        const rawHr = `$${h}/hr`;
        return {
          type: "hourly",
          minHourly: h,
          maxHourly: h,
          targetHourly: h,
          midpoint: h,
          raw: rawHr,
          displayHourly: rawHr,
          displayHourlyRange: rawHr
        };
      }
    }

    // 2. Annual salary range: e.g. "$140,000 - $180,000", "$135k - $165k"
    const annualRangeComma = src.match(
      /\$\s*(\d{2,3}),(\d{3})(?:\.\d{2})?\s*(?:USD\s*)?(?:[-–—]|to)\s*\$\s*(\d{2,3}),(\d{3})/i
    );
    if (annualRangeComma) {
      const minA = parseInt(annualRangeComma[1] + annualRangeComma[2], 10);
      const maxA = parseInt(annualRangeComma[3] + annualRangeComma[4], 10);
      if (minA >= 50000 && maxA <= 950000 && maxA >= minA) {
        const midA = Math.round((minA + maxA) / 2 / 5000) * 5000;
        const rawAnnual = `$${minA.toLocaleString()} - $${maxA.toLocaleString()}`;
        return {
          type: "annual",
          minAnnual: minA,
          maxAnnual: maxA,
          targetAnnual: midA,
          midpoint: midA,
          raw: rawAnnual,
          displayAnnual: `$${midA.toLocaleString()}`,
          displayAnnualRange: rawAnnual,
          numericAnnualRange: `${minA}-${maxA}`
        };
      }
    }

    const annualRangeK = src.match(/\$\s*(\d{2,3})\s*[kK]\s*(?:[-–—]|to)\s*\$?\s*(\d{2,3})\s*[kK]\b/);
    if (annualRangeK) {
      const minA = parseInt(annualRangeK[1], 10) * 1000;
      const maxA = parseInt(annualRangeK[2], 10) * 1000;
      if (minA >= 50000 && maxA <= 950000 && maxA >= minA) {
        const midA = Math.round((minA + maxA) / 2 / 5000) * 5000;
        const rawAnnual = `$${minA.toLocaleString()} - $${maxA.toLocaleString()}`;
        return {
          type: "annual",
          minAnnual: minA,
          maxAnnual: maxA,
          targetAnnual: midA,
          midpoint: midA,
          raw: rawAnnual,
          displayAnnual: `$${midA.toLocaleString()}`,
          displayAnnualRange: rawAnnual,
          numericAnnualRange: `${minA}-${maxA}`
        };
      }
    }

    return null;
  }

  function doesJobMentionCoverLetter(text = "") {
    const src = String(text || "");
    if (!/cover\s*letter/i.test(src)) return false;
    if (/no\s+cover\s+letter|cover\s+letter\s+(is\s+)?not\s+(required|needed|necessary)|without\s+a\s+cover\s+letter/i.test(src)) {
      return false;
    }
    return true;
  }

  const BRAND_CASING_MAP = {
    openai: "OpenAI",
    nvidia: "NVIDIA",
    xai: "xAI",
    deepmind: "DeepMind",
    scaleai: "Scale AI",
    perplexity: "Perplexity AI",
    perplexityai: "Perplexity AI",
    huggingface: "Hugging Face",
    github: "GitHub",
    linkedin: "LinkedIn"
  };

  function formatCompanyResumeFileName(companyName, fallbackSuffix = "Resume") {
    const raw = String(companyName || "").trim();
    const isGeneric =
      !raw ||
      /^(target(\s+company)?|company|unknown|job\s*portal|career\s*portal|careers?|active\s+browser\s+tab|application)$/i.test(
        raw
      );
    const cleanComp = isGeneric
      ? ""
      : raw
          .replace(/&/g, "and")
          .replace(/[^a-zA-Z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 32);
    const first = String(lastKnownPersonal?.firstName || "").replace(/[^a-zA-Z0-9]+/g, "");
    const last = String(lastKnownPersonal?.lastName || "").replace(/[^a-zA-Z0-9]+/g, "");
    const prefix = first && last ? `${first}_${last.toLowerCase()}` : first || "Candidate";
    return `${prefix}_${cleanComp || fallbackSuffix}.pdf`;
  }

  function readCachedJobContext(host = "") {
    try {
      const raw = window.sessionStorage?.getItem?.("jobify_last_job_context");
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && (!host || parsed.host === host) && isValidExtractedCompany(parsed.company)) {
        return parsed;
      }
    } catch (err) {
  noteIgnoredError("adapters:readCachedJobContext", err);
}
    return null;
  }

  function writeCachedJobContext(ctx) {
    try {
      if (!ctx || !isValidExtractedCompany(ctx.company) || INVALID_TITLE_RE.test(ctx.title || "")) return;
      const desc = String(ctx.description || "");
      if (desc.length < 120) return;
      window.sessionStorage?.setItem?.(
        "jobify_last_job_context",
        JSON.stringify({
          host: location.hostname,
          company: ctx.company,
          title: ctx.title,
          location: ctx.location || "",
          description: desc.slice(0, 14000),
          url: ctx.url || location.href,
          ts: Date.now()
        })
      );
    } catch (err) {
  noteIgnoredError("adapters:writeCachedJobContext", err);
}
  }

  // Avature walks an application through Login, Register, ApplicationMethods, YourInformationApply
  // and CompleteApplication pages that carry only ?jobId=. The job's own page on the same site
  // (JobDetail?jobId=N) has the title and description, so it is read from there (a plain GET).
  function avatureJobDetailUrl(href = location.href) {
    let u;
    try {
      u = new URL(href);
    } catch {
      return "";
    }
    if (!/\.avature\.net$/i.test(u.hostname)) return "";
    const jobId = u.searchParams.get("jobId") || (u.pathname.match(/\/JobDetail\/(?:[^/]+\/)?(\d+)\/?$/i) || [])[1];
    if (!/^\d+$/.test(jobId || "")) return "";
    const segs = u.pathname.split("/").filter(Boolean);
    const at = segs.findIndex((seg) => /^(?:JobDetail|Login|Register|ApplicationMethods|YourInformationApply|CompleteApplication|Apply\w*|\w*Apply)$/i.test(seg));
    const base = segs.slice(0, at >= 0 ? at : Math.max(0, segs.length - 1));
    return `${u.origin}/${base.join("/")}${base.length ? "/" : ""}JobDetail?jobId=${jobId}`;
  }

  function parseAvatureJobDetail(html = "") {
    const d = new DOMParser().parseFromString(String(html || ""), "text/html");
    const clean = (t) => String(t || "").replace(/\s+/g, " ").trim();
    const og = clean(d.querySelector("meta[property='og:title']")?.getAttribute("content"));
    const banner = clean(d.querySelector(".banner__text__title")?.textContent);
    const docTitleParts = clean(d.title).split(/\s[-|–—]\s/);
    const title = [banner, og, docTitleParts[0]].find((t) => t && !INVALID_TITLE_RE.test(t)) || "";
    const fields = {};
    for (const field of d.querySelectorAll(".article__content__view__field")) {
      const label = clean(field.querySelector(".article__content__view__field__label")?.textContent).toLowerCase();
      const value = clean(field.querySelector(".article__content__view__field__value")?.textContent);
      if (label && value) fields[label] = value;
    }
    // A parsed page has no layout, so innerText runs headings into the next line; mark block ends first.
    for (const block of d.querySelectorAll("article.article--details :is(p, li, h1, h2, h3, h4, h5, div, br)")) {
      block.appendChild(d.createTextNode("\n"));
    }
    const bodies = Array.from(d.querySelectorAll("article.article--details"))
      .map((el) => String(el.textContent || "").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim())
      .sort((a, b) => b.length - a.length);
    const description = (bodies[0] || "").slice(0, 12000);
    const site = docTitleParts.length >= 2 ? clean(docTitleParts[docTitleParts.length - 1]) : "";
    const company = fields.company || site;
    const location = fields["location(s)"] || fields.location || fields.locations || "";
    return { title, company, location, description };
  }

  async function fetchAvatureJobDetail() {
    const url = avatureJobDetailUrl();
    if (!url) return null;
    try {
      const res = await fetch(url, { credentials: "same-origin", redirect: "follow" });
      if (!res.ok) return null;
      const detail = parseAvatureJobDetail(await res.text());
      if (!detail.title && detail.description.length < 120) return null;
      return { ...detail, url: url };
    } catch (err) {
      noteIgnoredError("adapters:fetchAvatureJobDetail", err);
      return null;
    }
  }

  function extractJobMetadata(doc = document) {
    const url = location.href;
    if (/^https?:\/\/mail\.google\.com\b/i.test(url)) {
      return {
        isRelevantPage: false,
        pageType: "other",
        hasCandidateForm: false,
        isAuthWall: false,
        hasEmbeddedAtsIframe: false,
        consentRequired: false,
        captchaPresent: false,
        ats: "Web",
        company: "",
        title: "",
        location: "",
        description: "",
        compensation: null,
        mentionsCoverLetter: false,
        url
      };
    }

    const docs = collectAccessibleSameOriginDocs(doc);
    const childDocs = docs.slice(1);
    const hasAccessibleSameOriginChild = childDocs.length > 0;
    const ats = detectATSPlatform(url, doc);
    const jsonLdJob = extractJobPostingJsonLd(doc);
    const cachedCtx = readCachedJobContext(location.hostname);

    let company = "";
    for (const d of docs) {
      const companyEl = d.querySelector?.(
        "[data-company-name], [data-jobify-company], .company-name, .app-title + .company-name, [data-automation-id='companyName'], .posting-categories .company"
      );
      if (companyEl?.textContent?.trim() && isValidExtractedCompany(companyEl.textContent)) {
        company = cleanExtractedCompany(companyEl.textContent);
        break;
      }
    }
    if (!company && jsonLdJob?.company && isValidExtractedCompany(jsonLdJob.company)) {
      company = cleanExtractedCompany(jsonLdJob.company);
    }
    if (!company) {
      for (const d of docs) {
        const metaSite = d.querySelector?.("meta[property='og:site_name']")?.content?.trim();
        if (
          metaSite &&
          !/greenhouse|lever|workday|ashby|linkedin|smartrecruiters|icims|workable/i.test(metaSite) &&
          isValidExtractedCompany(metaSite)
        ) {
          company = cleanExtractedCompany(metaSite);
          break;
        }
      }
    }
    if (!company) {
      const ghForMatch = url.match(/[?&]for=([^&#]+)/i);
      const ghMatch = url.match(/greenhouse\.io\/([^/?#]+)/i);
      const levMatch = url.match(/jobs\.lever\.co\/([^/?#]+)/i);
      const ashMatch = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/i);
      const wdMatch = url.match(/\/\/([^.]+)\.wd\d*\.myworkdayjobs\.com/i);
      const srMatch = url.match(/jobs\.smartrecruiters\.com\/([^/?#]+)/i);
      const wkMatch = url.match(/apply\.workable\.com\/([^/?#]+)/i);
      const rawSlug =
        ghForMatch?.[1] ||
        (ghMatch?.[1] !== "embed" ? ghMatch?.[1] : "") ||
        levMatch?.[1] ||
        ashMatch?.[1] ||
        wdMatch?.[1] ||
        srMatch?.[1] ||
        wkMatch?.[1] ||
        "";
      if (rawSlug) {
        const cleanKey = decodeURIComponent(rawSlug).toLowerCase().replace(/[^a-z0-9]/g, "");
        const slugCompany =
          BRAND_CASING_MAP[cleanKey] ||
          decodeURIComponent(rawSlug)
            .replace(/[-_]+/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase());
        if (isValidExtractedCompany(slugCompany)) company = cleanExtractedCompany(slugCompany);
      }
    }
    if (!company) {
      for (const d of [...childDocs, doc]) {
        const titleParts = (d.title || "").split(/\s(?:[-|–—]|at|@)\s/i);
        if (titleParts.length >= 2) {
          const cand = cleanExtractedCompany(titleParts[titleParts.length - 1]);
          if (isValidExtractedCompany(cand)) {
            company = cand;
            break;
          }
        }
      }
    }

    let rawTitle = "";
    if (jsonLdJob?.title && !INVALID_TITLE_RE.test(jsonLdJob.title.trim())) {
      rawTitle = jsonLdJob.title.trim();
    } else {
      for (const d of [...childDocs, doc]) {
        const titleCandidates = Array.from(
          d.querySelectorAll?.(
            "[data-jobify-title], h1.app-title, .job__title h1, .iCIMS_Header, .posting-headline h2, [data-automation-id='jobPostingHeader'], .job-details-jobs-unified-top-card__job-title, [data-ph-at-id='job-title'], .banner__text__title, h1"
          ) || []
        );
        // A heading inside the site logo ("Koch Home Page" on Avature) names the site, not the job.
        const pickedEl = titleCandidates.find((el) => {
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          return t && !INVALID_TITLE_RE.test(t) && !el.closest?.("[class*='logo'], [id*='logo']");
        });
        if (pickedEl) {
          rawTitle = pickedEl.textContent.trim();
          break;
        }
      }
      if (!rawTitle) {
        for (const d of [...childDocs, doc]) {
          const seg = (d.title || "").split(/\s(?:[-|–—]|@)\s/)[0]?.trim();
          if (seg && !INVALID_TITLE_RE.test(seg)) {
            rawTitle = seg;
            break;
          }
        }
      }
    }

    let title = rawTitle.replace(/\s+/g, " ").slice(0, 140);
    let inferredLocFromTitle = "";
    const inLocMatch = title.match(/^(.+?)\s+in\s+([A-Z][A-Za-z .]+,\s*(?:[A-Z]{2}|[A-Za-z ]+))$/);
    if (inLocMatch) {
      title = inLocMatch[1].trim();
      inferredLocFromTitle = normalizeLocationString(inLocMatch[2]);
    }

    let domLoc = "";
    for (const d of [...childDocs, doc]) {
      const locEl = d.querySelector?.(
        "[data-jobify-location], .job__location, .location, .posting-categories .location, [data-automation-id='locations'], [data-ph-at-id='job-location'], .iCIMS_JobHeaderData, [class*='location']"
      );
      const t = locEl?.textContent?.replace(/\s+/g, " ").trim();
      if (t) {
        domLoc = normalizeLocationString(t);
        break;
      }
    }
    const locationStr = (jsonLdJob?.location || domLoc || inferredLocFromTitle || "").slice(0, 100);

    const jdSelectors = [
      "[data-jobify-jd]",
      ".job__description",
      "#content .content",
      "#grnhse_app",
      ".iCIMS_JobContent",
      "[class*='iCIMS_Job']",
      ".iCIMS_MainWrapper .iCIMS_InfoMsg_Job",
      "[data-automation-id='jobPostingDescription']",
      ".posting-page .section-wrapper",
      ".jobs-description__content",
      "[data-ph-at-id='jobdescription-text']",
      "[class*='job-description']",
      "[id*='job-description']",
      "main",
      "article"
    ];
    const descCandidates = [];
    for (const d of [...childDocs, doc]) {
      for (const sel of jdSelectors) {
        const el = d.querySelector?.(sel);
        const txt = (el?.innerText || el?.textContent || "").trim();
        if (txt.length > 120) descCandidates.push(txt);
      }
    }
    if (jsonLdJob?.description?.length > 120) {
      descCandidates.push(jsonLdJob.description);
    }
    // Prefer rich job descriptions over short Talent Community / GDPR shells
    const nonBoilerplate = descCandidates.filter(
      (txt) => txt.length > 220 || !/talent\s+community|general\s+data\s+protection|returning\s+candidate/i.test(txt)
    );
    const hasExplicitJdOnPage = Boolean(nonBoilerplate.length || descCandidates.length);
    let description =
      [...nonBoilerplate].sort((a, b) => b.length - a.length)[0] ||
      [...descCandidates].sort((a, b) => b.length - a.length)[0] ||
      "";
    if (!description) {
      const richestBody = [...childDocs, doc]
        .map((d) => (d.body?.innerText || d.body?.textContent || "").trim())
        .sort((a, b) => b.length - a.length)[0];
      description = (richestBody || "").slice(0, 12000);
    }

    const uLow = url.toLowerCase();
    const consentCheck = detectGdprConsentRequirement(doc);
    const hardBlocker = detectHardBlockerChallenge(doc);
    const hasPasswordInput = docs.some((d) =>
      queryAllDeep(d, "input[type='password']").some(isVisibleAndEditable)
    );
    const hasEmailFirst = docs.some((d) => Boolean(detectEmailFirstAuthStep(d)));
    const hasFileUpload = docs.some((d) => queryAllDeep(d, "input[type='file']").some(isActionableFileInput));
    const hasCrossOriginEmbed = Boolean(doc.querySelector("#grnhse_iframe")) && !hasAccessibleSameOriginChild;
    const hasEmbeddedAtsIframe = Boolean(
      doc.querySelector(
        "iframe[src*='greenhouse.io'], iframe[src*='ashbyhq.com'], iframe[src*='lever.co'], iframe[src*='workday'], iframe[src*='icims.com'], iframe[src*='smartrecruiters.com'], #icims_content_iframe, #grnhse_iframe"
      )
    );
    const hasRealForm = docs.some((d) => hasRealCandidateFormFields(d));
    const hasCandidateForm = hasFileUpload || hasCrossOriginEmbed || hasRealForm;
    const isCareerUrl =
      ats !== "Career Portal" ||
      Boolean(jsonLdJob) ||
      hasAccessibleSameOriginChild ||
      /\/(jobs?|careers?|apply|application|positions?|openings?|postings?|requisitions?|opportunities|talent|sandbox|login|signin|sign-in|register|signup|auth|oauth)\b/i.test(uLow);
    const hasApplyElements =
      hasCandidateForm ||
      Boolean(jsonLdJob) ||
      docs.some((d) =>
        Boolean(d.querySelector?.("[data-jobify-apply-btn], [data-automation-id='adventureButton'], [data-automation-id='jobPostingHeader']"))
      );
    const hasNonPasswordAuthGate =
      !hasFileUpload &&
      !hasRealForm &&
      docs.some(
        (d) =>
          isOAuthProviderScreen(d) ||
          Boolean(findEmailAuthChoiceButton(d)) ||
          Boolean(detectEmailFirstAuthStep(d)) ||
          Boolean(findSsoProviderChoiceButton(d))
      );
    const isAuthWall =
      ((hasPasswordInput &&
        (isCareerUrl ||
          docs.some((d) => Boolean(d.querySelector?.("[data-automation-id*='password'], [data-automation-id*='signIn'], [data-jobify-auth]"))))) ||
        hasNonPasswordAuthGate ||
        (/\/(login|signin|sign-in|candidate-login)\b/i.test(uLow) && !hasFileUpload && !hasRealForm));

    if (
      !isAuthWall &&
      !consentCheck.required &&
      (!hasCandidateForm || hasExplicitJdOnPage) &&
      isValidExtractedCompany(company) &&
      !INVALID_TITLE_RE.test(title) &&
      description.length >= 120
    ) {
      writeCachedJobContext({ company, title, location: locationStr, description, url });
    } else if (cachedCtx && (isAuthWall || consentCheck.required || (hasCandidateForm && !hasExplicitJdOnPage))) {
      if (!isValidExtractedCompany(company)) company = cachedCtx.company;
      if (!title || INVALID_TITLE_RE.test(title)) title = cachedCtx.title || title;
      const sameCompanyCtx =
        !isValidExtractedCompany(company) ||
        !cachedCtx.company ||
        cachedCtx.company.toLowerCase() === company.toLowerCase();
      if (
        cachedCtx.description &&
        (description.length < 120 || ((consentCheck.required || (hasCandidateForm && !hasExplicitJdOnPage)) && sameCompanyCtx))
      ) {
        description = cachedCtx.description;
      }
    }

    const combinedJobText = `${title}\n${locationStr}\n${description}`;
    const compensation = extractCompensationFromJob(combinedJobText);
    const mentionsCoverLetter = doesJobMentionCoverLetter(description);

    // Distinguish directory/search boards from specific job postings & active forms
    const isRootBoardUrl =
      /^https?:\/\/(boards|job-boards)\.greenhouse\.io\/[^/?#]+\/?(\?.*)?$/i.test(url) ||
      /^https?:\/\/jobs\.lever\.co\/[^/?#]+\/?(\?.*)?$/i.test(url) ||
      /^https?:\/\/jobs\.ashbyhq\.com\/[^/?#]+\/?(\?.*)?$/i.test(url) ||
      (/myworkdayjobs\.com/i.test(url) && !/\/job\/|\/apply/i.test(uLow) && !doc.querySelector("[data-automation-id='jobPostingHeader']") && !uLow.includes("sandbox")) ||
      (/linkedin\.com\/jobs/i.test(url) && !/currentjobid=|\/jobs\/view\//i.test(uLow));

    const isGenericDirectoryTitle =
      !hasCandidateForm &&
      !isAuthWall &&
      !jsonLdJob &&
      !uLow.includes("sandbox") &&
      /^(search(\s+for)?\s+jobs?|careers?(\s+at\s+.+)?|open\s+(roles|positions)|all\s+openings|job\s+(openings|search)|join\s+(our\s+team|us))$/i.test(
        title.trim()
      );

    const isJobBoard = !hasCandidateForm && !isAuthWall && (isRootBoardUrl || isGenericDirectoryTitle);
    const isRelevantPage = isCareerUrl || hasApplyElements;
    const pageType = !isRelevantPage
      ? "other"
      : isAuthWall
        ? "auth_wall"
        : hasCandidateForm
          ? "application_form"
          : isJobBoard
            ? "job_board"
            : "job_posting";

    return {
      isRelevantPage,
      pageType,
      hasCandidateForm,
      isAuthWall,
      hasEmbeddedAtsIframe,
      consentRequired: consentCheck.required,
      captchaPresent: Boolean(hardBlocker.captchaPresent || hardBlocker.blocked),
      ats,
      company: isValidExtractedCompany(company) ? cleanExtractedCompany(company) : "",
      title,
      location: locationStr,
      compensation,
      mentionsCoverLetter,
      description: description.slice(0, 14000),
      url
    };
  }

  function highlightFilledElement(el) {
    if (!el) return;
    try {
      el.dataset.jobifyFilled = "true";
      const target =
        el.closest(".select__control, [class*='ashby-application-form-input']") || el;
      const origOutline = target.style.outline;
      const origTransition = target.style.transition;
      const origShadow = target.style.boxShadow;
      target.style.transition = "box-shadow 0.25s ease, outline 0.25s ease";
      target.style.boxShadow = "0 0 0 2px rgba(99, 102, 241, 0.55)";
      setTimeout(() => {
        target.style.boxShadow = origShadow;
        target.style.outline = origOutline;
        target.style.transition = origTransition;
      }, 2400);
    } catch (err) {
  noteIgnoredError("adapters:highlightFilledElement", err);
}
  }

  // React 16-19 / Angular / Vue native value setter (MV3 Isolated-World safe + React 17/18/19 focusout blur validation)
  function setNativeValue(el, value) {
    if (!el || value === undefined || value === null) return false;
    const strVal = String(value);
    try {
      el.focus();
      el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    } catch (err) {
  noteIgnoredError("adapters:setNativeValue", err);
}

    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;

    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    const prevValue = el.value;

    // In Chrome MV3 Isolated World, el._valueTracker is undefined (owned by MAIN-world React).
    // When overwriting an existing/pre-filled value, briefly clear to "" + fire input so MAIN-world React _valueTracker always registers a real transition.
    if (
      prevValue &&
      !(el instanceof HTMLSelectElement) &&
      el.type !== "checkbox" &&
      el.type !== "radio" &&
      el.type !== "file"
    ) {
      if (desc?.set) {
        desc.set.call(el, "");
      } else {
        el.value = "";
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: "", inputType: "deleteContentBackward" }));
    }

    if (desc?.set) {
      desc.set.call(el, strVal);
    } else {
      el.value = strVal;
    }

    if (el._valueTracker) {
      el._valueTracker.setValue(prevValue === strVal ? "" : prevValue);
    }

    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: strVal, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    // React 17/18/19 delegates onBlur (e.g. Workday password policy validator) via FocusEvent('focusout', { bubbles: true }) + real blur()
    el.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    try {
      el.blur();
    } catch (err) {
  noteIgnoredError("adapters:setNativeValue", err);
}
    highlightFilledElement(el);
    return true;
  }

  const COOKIE_CONSENT_SELECTOR =
    "#onetrust-consent-sdk, [id*='onetrust' i], [class*='onetrust' i], #CybotCookiebotDialog, [id*='cookiebot' i], [id*='cookie-banner' i], [class*='cookie-consent' i], .osano-cm-window, #truste-consent-track";

  function dispatchRealClick(el) {
    if (!el) return;
    let clientX = 0;
    let clientY = 0;
    try {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        clientX = Math.round(r.left + r.width / 2);
        clientY = Math.round(r.top + r.height / 2);
      }
    } catch (err) {
  noteIgnoredError("adapters:dispatchRealClick", err);
}
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX, clientY };
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.click();
  }

  function isCheckboxOrRadioChecked(el) {
    if (!el) return false;
    return Boolean(el.checked) && el.getAttribute("aria-checked") !== "false";
  }

  function clickCheckboxOrRadioReliably(el) {
    if (!el) return false;
    if (isCheckboxOrRadioChecked(el)) return true;
    // Step 1: Single native .click() first (avoids mousedown + click double-toggling custom React/MUI wrappers)
    try {
      el.click();
    } catch (err) {
  noteIgnoredError("adapters:clickCheckboxOrRadioReliably", err);
}
    if (isCheckboxOrRadioChecked(el)) return true;

    // Step 2: Click explicit <label for="...">
    if (el.id) {
      const explicitLbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (explicitLbl) {
        try {
          explicitLbl.click();
        } catch (_) {
          dispatchRealClick(explicitLbl);
        }
      }
    }
    if (isCheckboxOrRadioChecked(el)) return true;

    // Step 3: Click ancestor <label> or sibling custom checkbox visual box
    const parentLbl = el.closest("label");
    if (parentLbl) {
      try {
        parentLbl.click();
      } catch (_) {
        dispatchRealClick(parentLbl);
      }
    }
    if (isCheckboxOrRadioChecked(el)) return true;

    const customBox = el.parentElement?.querySelector?.("[class*='checkbox' i], [data-automation-id*='checkbox' i]");
    if (customBox && customBox !== el) {
      try {
        customBox.click();
      } catch (err) {
  noteIgnoredError("adapters:clickCheckboxOrRadioReliably", err);
}
    }
    if (isCheckboxOrRadioChecked(el)) return true;

    // Step 4: Native HTMLInputElement prototype checked setter + React input/change events
    const checkedDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked");
    if (checkedDesc?.set) {
      checkedDesc.set.call(el, true);
    } else {
      el.checked = true;
    }
    el.dispatchEvent(new Event("click", { bubbles: true }));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return Boolean(el.checked);
  }

  function isComboboxInput(el) {
    if (!el) return false;
    if (el.getAttribute("role") === "combobox") return true;
    if (el.getAttribute("aria-autocomplete") === "list") return true;
    if (el.getAttribute("aria-haspopup") === "listbox" || el.getAttribute("aria-haspopup") === "true") return true;
    if (el.classList?.contains("select__input")) return true;
    if (el.className && typeof el.className === "string" && el.className.includes("input-autocomplete")) return true;
    if (el.dataset?.automationId === "searchBox") return true;
    if (el.tagName === "INPUT" && el.closest?.("[data-automation-id='multiSelectContainer']")) return true;
    return false;
  }

  function isTrapOrSystemInput(el) {
    if (!el) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.classList?.contains("remix-css-1a0ro4n-requiredInput")) return true;
    if (el.classList?.contains("g-recaptcha-response")) return true;
    if (el.closest(COOKIE_CONSENT_SELECTOR)) return true;
    const ident = `${el.id || ""} ${el.name || ""} ${el.dataset?.automationId || ""} ${typeof el.className === "string" ? el.className : ""} ${el.getAttribute?.("placeholder") || ""} ${el.getAttribute?.("aria-label") || ""}`;
    if (
      /recaptcha|hcaptcha|turnstile|honeypot|beecatcher|_gotcha|spambot|antispam|bot[-_]?field|trap[-_]?field|confirm[-_]?human|keywordsearch|locationsearch|jobalert|job[-_]?alert|talent[-_]?network|newsletter/i.test(
        ident
      )
    ) {
      return true;
    }
    // Check explicit or wrapping <label> for anti-bot honeypot instructions (e.g. Workday: "Enter website. This input is for robots only, do not enter if you're human.")
    let lblTxt = "";
    try {
      if (el.id && el.ownerDocument) {
        const expLbl = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (expLbl) lblTxt += ` ${expLbl.textContent || ""}`;
      }
      const wrapLbl = el.closest?.("label");
      if (wrapLbl) lblTxt += ` ${wrapLbl.textContent || ""}`;
    } catch (err) {
  noteIgnoredError("adapters:isTrapOrSystemInput", err);
}
    if (
      lblTxt &&
      /for\s+robots\s+only|do\s+not\s+(enter|fill|complete)(\s+if\s+you'?re\s+human)?|if\s+you('?re|\s+are)\s+human|leave\s+this\s+(field\s+)?(blank|empty)|bot\s+trap|honeypot/i.test(
        lblTxt
      )
    ) {
      return true;
    }
    // intl-tel-input country search input inside phone flag dropdown
    if (/^iti-\d+__search-input$/i.test(el.id || "")) return true;
    // Site-wide header/navbar/footer search, talent-network, or newsletter boxes
    if (
      el.closest(
        "header, nav, footer, [role='navigation'], [role='search'], [role='banner'], [role='contentinfo'], [class*='talent-network' i], [id*='talent-network' i], [class*='job-alert' i], [id*='job-alert' i]"
      )
    ) {
      return true;
    }
    // Ashby hidden checkbox backing Yes/No button pills (uses _option_ or yesno class on buttons)
    if (
      el.type === "checkbox" &&
      el
        .closest("[class*='yesno'], .ashby-application-form-field-entry, [class*='fieldEntry']")
        ?.querySelector("button[class*='yesno'], button[class*='_option_']")
    ) {
      return true;
    }
    return false;
  }

  function isHeaderOrNavButton(el) {
    if (!el) return true;
    if (el.closest(COOKIE_CONSENT_SELECTOR)) return true;
    const autoId = el.dataset?.automationId || "";
    if (
      /^(utilityButtonSignIn|hammyMenuIcon|backToJobPosting|logoLink|socialIcon|accessibilitySkipToMainContent)$/i.test(autoId) ||
      /^navigationItem-/i.test(autoId)
    ) {
      return true;
    }
    if (el.closest("header, nav, footer, [role='navigation'], [role='banner'], [data-automation-id='utilityButtonBar']")) {
      // Allow Ashby Application tab link inside job header tabs if href ends with /application
      const href = el.getAttribute("href") || "";
      const txt = (el.innerText || el.textContent || "").trim();
      if (/\/application(\?|$)/i.test(href) || /^application$/i.test(txt)) {
        return false;
      }
      return true;
    }
    return false;
  }

  function isInHiddenAncestor(el) {
    if (!el || !el.isConnected) return true;
    const nextAncestor = (node) => {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode?.();
      return root?.host || null;
    };
    let cur = nextAncestor(el);
    const ownerDocEl = el.ownerDocument?.documentElement || null;
    const ownerWin = el.ownerDocument?.defaultView || window;
    while (cur && cur !== document.documentElement && cur !== ownerDocEl) {
      // Allow localized hidden dropzone wrappers around <input type="file"> (e.g. React-Dropzone, Workday, Lever, Rippling)
      // while ignoring hidden sibling manual-entry textareas (e.g. Greenhouse "or paste resume") and rejecting
      // hidden modals, hidden wizard steps/forms, or collapsed tabpanels containing visible other inputs.
      const hasVisibleNonFileControl = (node) =>
        Array.from(node.querySelectorAll?.("input:not([type='file']):not([type='hidden']), select, textarea") || []).some((n) => {
          if (n.hidden) return false;
          const ncs = ownerWin.getComputedStyle(n);
          return ncs.display !== "none" && ncs.visibility !== "hidden";
        });
      const isLocalizedFileWrapper =
        el.type === "file" &&
        !cur.matches?.("form, fieldset, [role='dialog'], [role='tabpanel'], [aria-modal='true'], details:not([open])") &&
        !hasVisibleNonFileControl(cur);
      if (!isLocalizedFileWrapper) {
        if (cur.hidden) return true;
        if (cur.getAttribute?.("aria-hidden") === "true" && cur.matches?.("[role='dialog'], [role='tabpanel']")) {
          return true;
        }
        const cs = ownerWin.getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden") return true;
      }
      cur = nextAncestor(cur);
    }
    return false;
  }

  function isActionableFileInput(el) {
    if (!el || el.type !== "file" || el.disabled) return false;
    if (isTrapOrSystemInput(el)) return false;
    return !isInHiddenAncestor(el);
  }

  function isVisibleAndEditable(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (isTrapOrSystemInput(el)) return false;
    if (el.type === "hidden" || el.type === "submit" || el.type === "button" || el.type === "reset" || el.type === "image") {
      return false;
    }
    if (isInHiddenAncestor(el)) return false;
    // Hidden validation dummy inputs often have tabIndex === -1 (whereas real combobox inputs have role="combobox")
    if (el.tabIndex === -1 && !isComboboxInput(el) && el.type !== "file" && el.type !== "radio" && el.type !== "checkbox") {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const isChoiceOrSpecial =
      el.type === "file" || el.type === "checkbox" || el.type === "radio" || isComboboxInput(el);
    if (parseFloat(style.opacity) === 0 && !isChoiceOrSpecial) {
      return false;
    }
    // Reject 1px x 1px / CSS-clipped / off-screen honeypot inputs (e.g. Workday clip: rect(1px,1px,1px,1px) / polygon(0px 0px...))
    if (!isChoiceOrSpecial) {
      const clipStr = `${style.clip || ""} ${style.clipPath || ""}`.toLowerCase();
      if (
        /rect\(\s*[01]px/i.test(clipStr) ||
        /inset\(\s*(50%|100%)/i.test(clipStr) ||
        /polygon\(\s*0(px|%)?\s+0(px|%)?,\s*0(px|%)?\s+0(px|%)?/i.test(clipStr)
      ) {
        return false;
      }
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && el.type !== "file") {
      if (el.type === "radio" || el.type === "checkbox") {
        const root = el.getRootNode?.() || document;
        const proxyEl =
          (el.id && root.querySelector?.(`label[for="${CSS.escape(el.id)}"]`)) ||
          el.closest("label") ||
          el.parentElement;
        const pStyle = proxyEl ? window.getComputedStyle(proxyEl) : null;
        const pRect = proxyEl?.getBoundingClientRect?.();
        if (
          !pRect ||
          (pRect.width === 0 && pRect.height === 0) ||
          pStyle?.display === "none" ||
          pStyle?.visibility === "hidden"
        ) {
          return false;
        }
      } else {
        return false;
      }
    }
    const docRight = rect.right + (window.scrollX || window.pageXOffset || 0);
    const docBottom = rect.bottom + (window.scrollY || window.pageYOffset || 0);
    if (!isChoiceOrSpecial && (rect.width <= 4 || rect.height <= 4 || docRight < -50 || docBottom < -2500)) {
      return false;
    }
    return true;
  }

  function extractOwnLabelText(node) {
    if (!node) return "";
    if (!node.querySelector?.("select, option, textarea, script, style, svg, [role='listbox'], .application-field, .eeo-expandable-description, .application-dropdown")) {
      return String(node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
    }
    const parts = [];
    const walk = (cur) => {
      if (!cur) return;
      if (cur.nodeType === 3) {
        parts.push(cur.textContent || "");
        return;
      }
      if (cur.nodeType !== 1) return;
      const tag = String(cur.tagName || "").toUpperCase();
      if (["SELECT", "OPTION", "TEXTAREA", "SCRIPT", "STYLE", "SVG"].includes(tag)) return;
      if (cur.getAttribute?.("role") === "listbox") return;
      if (
        cur.classList?.contains?.("application-field") ||
        cur.classList?.contains?.("eeo-expandable-description") ||
        cur.classList?.contains?.("application-dropdown")
      ) {
        return;
      }
      const children = cur.childNodes;
      if (children && children.length) {
        for (const ch of children) walk(ch);
      } else {
        parts.push(cur.innerText || cur.textContent || "");
      }
    };
    walk(node);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  // Extract structured { primaryLabel, helperText, fullLabel } so helper prose or radio "Yes"/"No" option labels never hijack primary label intent
  function getFieldContext(el) {
    if (!el) return { primaryLabel: "", helperText: "", fullLabel: "" };
    const primaryParts = [];
    const helperParts = [];
    const rootNode = el.getRootNode?.() || document;
    const shadowHost = rootNode instanceof ShadowRoot ? rootNode.host : null;
    const isRadioChoice = el.type === "radio" || el.getAttribute?.("role") === "radio";
    const PLACEHOLDER_LABEL_RE = /^(select(\s+one)?|please\s+select|choose(\s+one)?|--\s*select\s*--|toggle\s+flyout)$/i;

    if (!isRadioChoice) {
      if (el.id) {
        const explicitLabel =
          rootNode.querySelector?.(`label[for="${CSS.escape(el.id)}"]`) ||
          document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (explicitLabel) primaryParts.push(extractOwnLabelText(explicitLabel));
      }
      const parentLabel = el.closest("label") || shadowHost?.closest?.("label");
      if (parentLabel) primaryParts.push(extractOwnLabelText(parentLabel));
    }

    const ariaLabelledBy = el.getAttribute("aria-labelledby") || shadowHost?.getAttribute?.("aria-labelledby");
    if (ariaLabelledBy) {
      for (const id of ariaLabelledBy.split(/\s+/)) {
        const ref = rootNode.getElementById?.(id) || document.getElementById(id);
        if (!ref || ref === el) continue;
        const refTxt = String(ref.innerText || ref.textContent || "").replace(/\s+/g, " ").trim();
        if (refTxt && !PLACEHOLDER_LABEL_RE.test(refTxt) && !(isRadioChoice && /^(yes|no|true|false)$/i.test(refTxt))) {
          primaryParts.push(refTxt);
        }
      }
    }

    const ariaLabel = el.getAttribute("aria-label") || shadowHost?.getAttribute?.("aria-label") || shadowHost?.getAttribute?.("label");
    if (ariaLabel && !PLACEHOLDER_LABEL_RE.test(ariaLabel.trim()) && !(isRadioChoice && /^(yes|no|true|false)$/i.test(ariaLabel.trim()))) {
      primaryParts.push(ariaLabel);
    }

    const containerSelector =
      ".ashby-application-form-field-entry, [class*='fieldEntry'], .text-input-wrapper, .select, .field, .form-group, .application-question, [data-automation-id*='formField'], [data-automation-id*='question' i], [data-uxi-widget-type*='question' i], [role='radiogroup'], [data-jobify-field], fieldset";
    const fieldContainer = el.closest(containerSelector) || shadowHost?.closest?.(containerSelector);
    if (fieldContainer) {
      const groupAriaLblBy = fieldContainer.getAttribute("aria-labelledby");
      if (groupAriaLblBy) {
        for (const gid of groupAriaLblBy.split(/\s+/)) {
          const gref = rootNode.getElementById?.(gid) || document.getElementById(gid);
          if (gref && gref !== el) {
            const gtxt = String(gref.innerText || gref.textContent || "").replace(/\s+/g, " ").trim();
            if (gtxt && !PLACEHOLDER_LABEL_RE.test(gtxt)) primaryParts.push(gtxt);
          }
        }
      }
      const groupAriaLbl = fieldContainer.getAttribute("aria-label");
      if (groupAriaLbl && !PLACEHOLDER_LABEL_RE.test(groupAriaLbl.trim())) {
        primaryParts.push(groupAriaLbl);
      }

      // Prioritise group/question prompt elements (legend, application-label, formLabel, Workday richText, question titles) over option <label>s!
      const promptCandidates = Array.from(
        fieldContainer.querySelectorAll(
          "legend, .application-label, [data-automation-id='formLabel'], [data-automation-id='richText'], .ashby-application-form-question-title, .field-label, .question-label, h3, h4, label"
        )
      );
      for (const cand of promptCandidates) {
        if (cand.tagName === "LABEL") {
          const forId = cand.getAttribute("for");
          if (forId && el.id && forId !== el.id) {
            const targetInput = rootNode.getElementById?.(forId) || document.getElementById(forId);
            if (targetInput && (targetInput.type === "radio" || targetInput.type === "checkbox")) continue;
          }
          if (isRadioChoice && (cand.contains(el) || cand.querySelector("input[type='radio'], input[type='checkbox']"))) {
            continue;
          }
          if (isRadioChoice && forId) {
            const targetInput = rootNode.getElementById?.(forId) || document.getElementById(forId);
            if (targetInput && targetInput.type === "radio") continue;
          }
        }
        const cTxt = extractOwnLabelText(cand);
        if (!cTxt || PLACEHOLDER_LABEL_RE.test(cTxt)) continue;
        if (isRadioChoice && /^(yes|no|true|false)$/i.test(cTxt)) continue;
        primaryParts.push(cTxt);
        break;
      }

      const descEl = fieldContainer.querySelector(
        "[id$='-description'], .ashby-application-form-question-description, .field-description, p"
      );
      if (descEl) {
        const dTxt = String(descEl.innerText || descEl.textContent || "").replace(/\s+/g, " ").trim();
        if (dTxt) {
          if (primaryParts.length === 0) primaryParts.push(dTxt);
          else helperParts.push(dTxt);
        }
      }
    }

    const ariaDesc = el.getAttribute("aria-describedby");
    if (ariaDesc) {
      for (const id of ariaDesc.split(/\s+/)) {
        if (id.endsWith("-placeholder") || id.endsWith("-error")) continue;
        const ref = document.getElementById(id);
        if (ref) helperParts.push(ref.innerText || ref.textContent);
      }
    }

    if (primaryParts.length === 0) {
      if (el.placeholder && !PLACEHOLDER_LABEL_RE.test(el.placeholder.trim())) primaryParts.push(el.placeholder);
      if (el.name) primaryParts.push(el.name);
      if (el.id) primaryParts.push(el.id);
      if (el.dataset?.automationId) primaryParts.push(el.dataset.automationId);
    } else if (el.dataset?.automationId) {
      helperParts.push(el.dataset.automationId);
    }

    const clean = (arr) =>
      [...new Set(arr.map((x) => String(x || "").replace(/\s+/g, " ").trim()).filter(Boolean))].join(" | ");

    const primaryLabel = clean(primaryParts);
    const helperText = clean(helperParts);
    const fullLabel = [primaryLabel, helperText, el.name || "", el.id || ""].filter(Boolean).join(" | ");
    return { primaryLabel, helperText, fullLabel };
  }

  function getFieldLabelText(el) {
    return getFieldContext(el).fullLabel;
  }

  // Extract ONLY the individual option label for a radio/checkbox (never parent fieldset/question title!)
  function getChoiceOptionLabel(el) {
    if (!el) return "";
    const parts = [];
    if (el.id) {
      const explicit = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (explicit) parts.push(explicit.innerText || explicit.textContent);
    }
    const parentLabel = el.closest("label");
    if (parentLabel) parts.push(parentLabel.innerText || parentLabel.textContent);
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) parts.push(ariaLabel);
    if (parts.length === 0 && el.name && !/\[\]|question|field/i.test(el.name)) {
      parts.push(el.name);
    }
    if (el.value && !/^(on|true|1)$/i.test(String(el.value).trim())) {
      parts.push(el.value);
    }
    return [...new Set(parts.map((x) => String(x || "").replace(/\s+/g, " ").trim()).filter(Boolean))].join(" ");
  }

  // Word-safe option text matcher (prevents "male" matching "female" or "no" matching "none" prematurely)
  // "No", "not", "none of the above", "prefer not to say", "don't", "decline": the answer denies or withholds.
  function isNegatedChoiceText(text = "") {
    return /\b(no|not|none|never|neither|without|decline|don'?t|do not|does not|doesn'?t|am not|n\/a)\b/i.test(String(text));
  }

  // "Which of the following apply to you?" lists of identity categories (veteran, disability,
  // LGBTQ+, ...). Each option is checked against the user's own saved answers: options that are
  // true are chosen, "None of the above" only when every listed category is answered "no".
  // Returns null when the list isn't one of these, { hold: true } when the profile can't answer
  // every option (the user decides), else { indexes } of the options to choose.
  const IDENTITY_CATEGORIES = [
    ["veteranStatus", /veteran|military|armed forces|service member|national guard|reservist/i],
    ["disabilityStatus", /disab|impairment/i],
    ["transgender", /transgender|\btrans\b/i],
    ["lgbtq", /lgbt|queer|\bgay\b|lesbian|bisexual|pansexual|asexual|sexual minority/i],
    ["hispanicOrLatino", /hispanic|latin[oax]\b|latine/i]
  ];
  const NONE_OPTION_RE = /none of (the above|these)|^none$|^not applicable$|^n\/?a$|do not (identify|belong) (with|to) any/i;
  const DECLINE_OPTION_RE = /prefer not|decline|(do not|don'?t) wish|choose not|rather not/i;
  function identityStatus(value) {
    const v = String(value ?? "").trim();
    if (!v) return "unknown";
    if (DECLINE_OPTION_RE.test(v)) return "decline";
    return isNegatedChoiceText(v) ? "no" : "yes";
  }
  function resolveIdentityChoice(question, optionTexts = [], profile = {}, { multi = true } = {}) {
    const eeo = profile?.workAuthAndEEO || {};
    const options = optionTexts.map((t) => String(t || "").replace(/\s+/g, " ").trim());
    const kinds = options.map((t) => {
      if (!t) return "blank";
      if (NONE_OPTION_RE.test(t)) return "none";
      if (DECLINE_OPTION_RE.test(t)) return "decline";
      const hit = IDENTITY_CATEGORIES.find(([key, re]) => !(key === "hispanicOrLatino" && /\bnot\s+hispanic/i.test(t)) && re.test(t));
      return hit ? hit[0] : "other";
    });
    const categoryCount = new Set(kinds.filter((k) => IDENTITY_CATEGORIES.some(([key]) => key === k))).size;
    const hasNone = kinds.includes("none");
    if (categoryCount < 2 && !(categoryCount >= 1 && hasNone)) return null;
    // An option Jobify has no saved answer for ("First-generation student", "Woman") would be
    // asserted false by leaving it unticked or choosing "None", so the user answers this one.
    if (kinds.includes("other")) return { hold: true };
    const statuses = kinds.map((k) => (IDENTITY_CATEGORIES.some(([key]) => key === k) ? identityStatus(eeo[k]) : k));
    if (statuses.includes("unknown")) return { hold: true };
    const declineIndex = kinds.indexOf("decline");
    if (statuses.includes("decline")) return declineIndex >= 0 ? { indexes: [declineIndex] } : { hold: true };
    const yes = statuses.map((st, i) => (st === "yes" ? i : -1)).filter((i) => i >= 0);
    if (yes.length) return multi || yes.length === 1 ? { indexes: yes } : { hold: true };
    const noneIndex = kinds.indexOf("none");
    if (noneIndex >= 0) return { indexes: [noneIndex] };
    return multi ? { indexes: [] } : { hold: true };
  }
  function isIdentityQuestion(label = "", optionTexts = []) {
    if (resolveIdentityChoice(label, optionTexts, {}) !== null) return true;
    return /veteran|disab|transgender|sexual orientation|lgbt|gender identity|\bgender\b|\brace\b|ethnicity|hispanic|latin[oax]/i.test(String(label));
  }

  function findMatchingOptionElement(optionEls, desiredCandidates) {
    const candidates = (Array.isArray(desiredCandidates) ? desiredCandidates : [desiredCandidates])
      .filter(Boolean)
      .map((c) => String(c).trim());
    if (optionEls.length === 0 || candidates.length === 0) return null;

    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    const ASIAN_SUBGROUP_RE = /\b(?:east|south|southeast|south\s*east|central|west)\s+asian\b/i;
    const asianAllowed = (cLow, txt) => cLow !== "asian" || !ASIAN_SUBGROUP_RE.test(txt);

    // Pass 1: Exact case-insensitive match
    for (const cand of candidates) {
      const cLow = norm(cand);
      const exact = optionEls.find((o) => {
        const txt = norm(o.innerText || o.textContent || o.text);
        return asianAllowed(cLow, txt) && txt === cLow;
      });
      if (exact) return exact;
    }

    // Pass 2: Word-boundary match (e.g. "Male" matches "Male" but NEVER "Female"; "United States" matches "United States +1")
    for (const cand of candidates) {
      const cLow = norm(cand);
      if (!cLow) continue;
      const escaped = cLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wordRe = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i");
      // A phrase never matches inside an option that negates it ("protected veteran" vs "I am not a protected veteran").
      const wbMatch = optionEls.find((o) => {
        const txt = norm(o.innerText || o.textContent || o.text);
        if (!asianAllowed(cLow, txt)) return false;
        if (cLow.length >= 5 && isNegatedChoiceText(txt) !== isNegatedChoiceText(cLow)) return false;
        return wordRe.test(txt);
      });
      if (wbMatch) return wbMatch;
    }

    // Pass 3: Safe substring match for longer phrases (> 4 chars, never for "male" / "no" / "us").
    // Both sides must agree on negation: "I am not a protected veteran" contains "veteran" but must
    // never pick the option "Veteran" (or "Protected veteran" pick "I am not a protected veteran").
    for (const cand of candidates) {
      const cLow = norm(cand);
      if (cLow.length < 5) continue;
      const sub = optionEls.find((o) => {
        const txt = norm(o.innerText || o.textContent || o.text);
        if (!asianAllowed(cLow, txt)) return false;
        if (isNegatedChoiceText(txt) !== isNegatedChoiceText(cLow)) return false;
        return txt.includes(cLow) || (txt.length >= 5 && cLow.includes(txt));
      });
      if (sub) return sub;
    }

    return null;
  }

  function selectBestOption(selectEl, desiredCandidates) {
    const options = Array.from(selectEl.options || []).filter((o) => o.value !== "" && !o.disabled);
    const chosen = findMatchingOptionElement(options, desiredCandidates);
    if (chosen) {
      return setNativeValue(selectEl, chosen.value);
    }
    return false;
  }

  function hasCssRequiredMarker(node) {
    if (!node || node.nodeType !== 1) return false;
    const cls = typeof node.className === "string" ? node.className : "";
    if (/(^|[_-\s])required([_-\s]|$)/i.test(cls) && !/not[_-]?required|unrequired|optional/i.test(cls)) {
      return true;
    }
    if (
      node.querySelector?.(
        ".required, [class*='required'], [aria-label*='required' i], abbr[title*='required' i], [data-automation-id='required'], [data-automation-id='asterisk']"
      )
    ) {
      return true;
    }
    try {
      const afterContent = window.getComputedStyle(node, "::after")?.content || "";
      const beforeContent = window.getComputedStyle(node, "::before")?.content || "";
      if (afterContent.includes("*") || beforeContent.includes("*")) return true;
    } catch (err) {
  noteIgnoredError("adapters:hasCssRequiredMarker", err);
}
    return false;
  }

  function isFieldRequired(el, ctx = null) {
    if (!el) return false;
    if (el.required || el.getAttribute("aria-required") === "true" || el.getAttribute("aria-invalid") === "true") {
      return true;
    }
    if (el.id) {
      const explicitLbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (explicitLbl && (/\*/.test(explicitLbl.textContent || "") || hasCssRequiredMarker(explicitLbl))) {
        return true;
      }
    }
    const c = ctx || getFieldContext(el);
    if (/\*/.test(c.primaryLabel || "") || /\brequired\b/i.test(c.primaryLabel || "")) return true;
    const wrapper = el.closest(
      ".select-shell, .field, .form-group, .application-question, .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], [data-automation-id*='question' i], fieldset"
    );
    if (wrapper) {
      if (hasCssRequiredMarker(wrapper)) return true;
      if (
        wrapper.querySelector(
          "input[required], select[required], textarea[required], [aria-required='true'], [aria-invalid='true'], abbr[title*='required' i], [data-automation-id='required']"
        )
      ) {
        return true;
      }
      const lbl = wrapper.querySelector(
        "label, legend, [data-automation-id='formLabel'], [data-automation-id='richText'], .field-label, .label, .ashby-application-form-question-title"
      );
      if (lbl && (/\*/.test(lbl.textContent || "") || hasCssRequiredMarker(lbl))) return true;
    }
    return false;
  }

  // Yes/No questions the deterministic fallback could not classify. They are left
  // blank (never guessed "Yes") and auto-submit pauses so the user answers them.
  // Each label keeps the element it came from so "Open & Fix" can point straight at it.
  const UNRESOLVED_YESNO_QUESTIONS = new Set();
  const UNRESOLVED_YESNO_ANCHORS = new Map();
  const YESNO_QUESTION_WRAPPER_SELECTOR =
    "fieldset, [role='radiogroup'], [role='group'], .field, .form-group, .application-question, [data-automation-id*='formField'], .ashby-application-form-field-entry, [class*='fieldEntry']";

  function cleanYesNoLabel(labelRaw) {
    return String(labelRaw || "").split("|")[0].replace(/\s+/g, " ").trim().slice(0, 200);
  }

  // True once the question the anchor belongs to has any option chosen.
  function isYesNoQuestionAnswered(anchor) {
    if (!anchor) return false;
    if (anchor.tagName === "SELECT") return Boolean(anchor.value) && anchor.selectedIndex > 0;
    if (anchor.tagName === "INPUT" && (anchor.type === "radio" || anchor.type === "checkbox")) {
      const scope = anchor.getRootNode?.() || document;
      const group = anchor.name
        ? Array.from(scope.querySelectorAll(`input[type='${anchor.type}'][name="${CSS.escape(anchor.name)}"]`))
        : Array.from(
            (anchor.closest(YESNO_QUESTION_WRAPPER_SELECTOR) || anchor.parentElement || anchor).querySelectorAll(
              `input[type='${anchor.type}']`
            )
          );
      return group.some((r) => r.checked);
    }
    if (anchor.tagName === "INPUT" || anchor.tagName === "BUTTON" || anchor.getAttribute?.("role") === "combobox") {
      if (hasComboboxSelection(anchor)) return true;
      if (anchor.getAttribute?.("role") === "combobox" && anchor.tagName !== "INPUT") {
        const shown = (anchor.innerText || "").replace(/\s+/g, " ").trim();
        if (shown && !/^select\b|^please\s+select\b|^choose\b|^none$|^--/i.test(shown)) return true;
      }
      if (anchor.tagName === "INPUT" || anchor.tagName === "BUTTON") return false;
    }
    // ARIA radio groups and Yes/No pill buttons: any option marked as chosen.
    const opts = anchor.querySelectorAll?.(
      "[role='radio'], [role='option'], [role='checkbox'], button, [role='button'], input[type='radio'], input[type='checkbox']"
    );
    return Array.from(opts || []).some((o) => o.checked || isCustomOptionSelected(o));
  }

  // React and Workday re-render questions, which detaches the stored element. Find the
  // live control with the same label again; null means the question left the page.
  function findYesNoAnchorByLabel(label) {
    const controls = queryAllDeep(
      document,
      "input[type='radio'], input[type='checkbox'], select, [role='radiogroup'], [role='combobox'], button[aria-haspopup='listbox']"
    );
    for (const el of controls) {
      if (el.closest?.("#jobify-copilot-host, #jobify-assist-callout")) continue;
      if (cleanYesNoLabel(getFieldContext(el)?.primaryLabel) === label) return el;
    }
    try {
      const { ariaRadioGroups, buttonChoiceGroups } = scanCustomInteractiveGroups(document);
      for (const grp of [...ariaRadioGroups, ...buttonChoiceGroups]) {
        if (cleanYesNoLabel(grp.label) === label) return grp.container;
      }
    } catch (err) { noteIgnoredError("adapters:merged", err); }
    return null;
  }

  // Returns the live element for a question, re-finding it when it was re-rendered or
  // recorded without one. A question that had an element and is gone left the page.
  function liveYesNoAnchor(label) {
    const stored = UNRESOLVED_YESNO_ANCHORS.get(label) || null;
    if (stored && stored.isConnected) return stored;
    const found = findYesNoAnchorByLabel(label);
    if (found) {
      UNRESOLVED_YESNO_ANCHORS.set(label, found);
      return found;
    }
    if (stored) {
      UNRESOLVED_YESNO_QUESTIONS.delete(label);
      UNRESOLVED_YESNO_ANCHORS.delete(label);
    }
    return null;
  }

  // Questions that are still blank right now. One the user has since answered drops
  // out, so callers can re-check before submitting without running another fill pass.
  // A question never tied to an element stays listed: pausing is safer than guessing.
  function getUnresolvedYesNoQuestions() {
    return [...UNRESOLVED_YESNO_QUESTIONS].filter((label) => {
      const anchor = liveYesNoAnchor(label);
      if (!anchor) return UNRESOLVED_YESNO_QUESTIONS.has(label);
      return !isYesNoQuestionAnswered(anchor);
    });
  }

  // Still-blank questions with the element to highlight, for the human-assist watcher.
  function getUnresolvedYesNoTargets() {
    return getUnresolvedYesNoQuestions()
      .map((label) => ({ label, anchor: UNRESOLVED_YESNO_ANCHORS.get(label) || null }))
      .filter((t) => t.anchor && t.anchor.isConnected);
  }

  function clearUnresolvedYesNoQuestions() {
    UNRESOLVED_YESNO_QUESTIONS.clear();
    UNRESOLVED_YESNO_ANCHORS.clear();
    return true;
  }

  // Records a Yes/No question left for the user. askAiToPickOption reports labels without
  // an element; an anchored entry is never replaced by an unanchored one.
  // Yes/No screening questions answered only from the user's own saved answer
  // (Hub -> Profile -> Identity -> Screening answers). Blank means the run holds; never a guess.
  const SCREENING_RULES = [
    { keys: ["relativesAtCompany"], re: /\brelatives\b|\brelative\s+(who|currently|employed|working|at|of)\b|family\s*members?\s*(employed|working|at|who\s*work)|immediate\s*family|related\s+to\s+any(one|\s+employee|\s+director|\s+officer|\s+board)|close\s+personal\s+relationship|conflict\s*of\s*interest/i },
    { keys: ["nonCompeteRestriction"], re: /non[- ]?compet|non[- ]?solicit|restrictive\s*covenant|post-?employment\s*(restriction|obligation|agreement)|bound\s+by\s+any\s+(agreements?|contracts?|obligations?)|restrict\s+your\s+ability\s+to\s+work|prevent(\s+or\s+restrict)?\s+you\s+from\s+working|contractual\s+(obligation|restriction)/i },
    { keys: ["securityClearance", "governmentOrClearance"], re: /security\s*clearanc|active\s*clearanc|hold.*clearance/i },
    { keys: ["governmentOrClearance"], re: /government\s*(employee|official|agency|employment|service|entity)|public\s*official|worked\s*for\s*(the\s*)?(u\.?s\.?\s*|federal\s*|state\s*|foreign\s*)?government|revolving\s*door|current\s*or\s*former.*?(auditor|deloitte|pwc|pricewaterhouse|ernst\s*(&|and)\s*young|\bey\b|kpmg)|employed\s+by.*?(deloitte|pwc|ernst|kpmg)/i },
    { keys: ["over18"], re: /18\s*\+?\s*(?:years|yrs)|\b18\s*\+|eighteen|over\s*18|at\s*least\s*18|age\s*of\s*18|legal\s*age\s*to\s*work|minimum\s*age/i },
    { keys: ["previouslyEmployedAtCompany"], re: /previously\s*(?:been\s+)?(worked|employed|applied|contracted|interned)|former\s*(employee|contractor|worker|intern|associate|contingent)|ever\s*(worked|been\s*employed)|worked\s*(at|for)\s+.*\b(before|previously|in\s+the\s+past)|currently\s+or\s+have\s+you\s+previously\s+worked|currently,?\s+or\s+have\s+you\s+previously,?\s+worked|currently\s*(employed|working)\s*(at|by|for|with)\b|have\s+you\s+(?:ever\s+|previously\s+)?been\s+employed\b|been\s+employed,?\s+or\s+otherwise\s+engaged,?\s+by|employed\s+by\b[^?.;]{0,80}\bsubsidiar|current\s+or\s+former\s+(employee|worker|contractor)/i }
  ];

  // Returns { matched: false } when the question isn't one of these, else { matched: true, answer }
  // where answer is the candidate list from the user's saved answer, or null (hold for the user).
  function screeningQuestionAnswer(text, eeo = {}, onlyKey = "") {
    const rule = SCREENING_RULES.find((r) => (!onlyKey || r.keys[0] === onlyKey) && r.re.test(text));
    if (!rule) return { matched: false };
    if (rule.keys[0] === "relativesAtCompany" && /government\s+official|senior\s+leader|significant\s+financial\s+interest/i.test(text)) {
      return { matched: true, answer: null };
    }
    if (rule.keys[0] === "securityClearance" && /(?:eligible|able|willing|qualify)\s+to\s+(?:obtain|get|receive|undergo|apply\s+for)\b/i.test(text)) {
      return { matched: true, answer: null };
    }
    for (const key of rule.keys) {
      const v = String(eeo?.[key] || "").trim();
      if (/^yes$/i.test(v)) return { matched: true, answer: ["Yes"] };
      if (/^no$/i.test(v)) {
        if (key === "previouslyEmployedAtCompany") {
          return { matched: true, answer: ["No", "I have not", "Not previously", "I have never worked", "Never worked", "None"] };
        }
        return { matched: true, answer: ["No", "None"] };
      }
    }
    return { matched: true, answer: null };
  }

  function noteUnresolvedYesNo(cleanLabel, anchorEl = null) {
    if (!cleanLabel) return;
    UNRESOLVED_YESNO_QUESTIONS.add(cleanLabel);
    if (anchorEl || !UNRESOLVED_YESNO_ANCHORS.has(cleanLabel)) UNRESOLVED_YESNO_ANCHORS.set(cleanLabel, anchorEl || null);
  }

  function detectJobCountry(locationText = "", questionText = "", citizenship = "") {
    const q = String(questionText || "").toLowerCase();
    if (/\b(?:in|for|within)\s+the\s+(?:u\.?s\.?a?\.?|united\s+states(?:\s+of\s+america)?)\b|\bu\.?s\.?\s+work\s+authori[sz]/i.test(q)) {
      return "us";
    }
    const citLow = String(citizenship || "").trim().toLowerCase();
    const escCit = citLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      citLow &&
      (new RegExp(`\\b(?:in|based\\s+in|relocate\\s+to)\\s+${escCit}\\b`, "i").test(q) ||
        (citLow === "india" && /\b(?:in|based\s+in|relocate\s+to)\s+(?:india|bengaluru|bangalore|hyderabad|mumbai|pune|chennai)\b/i.test(q)))
    ) {
      return "citizenship";
    }
    if (
      /\b(?:in|based\s+in|relocate\s+to|living\s+in)\s+(?:china|beijing|shanghai|shenzhen|warsaw|poland|london|england|the\s+uk|united\s+kingdom|costa\s+rica|paris|france|stockholm|sweden|barcelona|spain|madrid|kitchener|canada|toronto|vancouver|montreal|germany|berlin|munich|ireland|dublin|netherlands|amsterdam|switzerland|zurich|singapore|japan|tokyo|australia|sydney|israel|tel\s+aviv)\b/i.test(
        q
      )
    ) {
      return "other_foreign";
    }
    const loc = String(locationText || "").trim();
    if (!loc) return "unknown";
    const locLow = loc.toLowerCase();
    const hasUsLoc =
      /\b(united\s+states|u\.?s\.?a?\.?|us,\s*remote|remote\s*[-,]\s*us|san\s+francisco|palo\s+alto|foster\s+city|menlo\s+park|mountain\s+view|sunnyvale|santa\s+clara|san\s+jose|chicago|seattle|bellevue|new\s+york|nyc|austin|boston|los\s+angeles|pittsburgh|atlanta|denver|dallas|houston|miami|raleigh|durham|portland|phoenix|california|washington|illinois|texas|massachusetts|virginia|colorado|georgia)\b/i.test(
        loc
      ) ||
      /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/.test(
        loc
      );
    const hasCitLoc =
      Boolean(citLow) &&
      (locLow.includes(citLow) ||
        (citLow === "india" &&
          /\b(india|bengaluru|bangalore|hyderabad|mumbai|pune|chennai|gurgaon|gurugram|noida|new\s+delhi)\b/i.test(locLow)));
    const hasForeignLoc =
      /\b(china|beijing|shanghai|shenzhen|warsaw|poland|london|england|united\s+kingdom|\buk\b|costa\s+rica|paris|france|stockholm|sweden|barcelona|spain|madrid|kitchener|toronto|vancouver|montreal|canada|berlin|munich|germany|dublin|ireland|amsterdam|netherlands|zurich|switzerland|singapore|tokyo|japan|sydney|australia|tel\s+aviv|israel|mexico|brazil)\b/i.test(
        locLow
      );
    if (hasForeignLoc && !hasUsLoc) return "other_foreign";
    if (hasCitLoc && !hasUsLoc) return "citizenship";
    if (hasUsLoc) return "us";
    return "unknown";
  }

  function classifyWorkAuthorizationQuestion(labelRaw, workAuth = {}, opts = {}) {
    if (typeof window !== "undefined" && typeof window.__JOBIFY_WORK_AUTH_CLASSIFIER__ === "function") {
      return window.__JOBIFY_WORK_AUTH_CLASSIFIER__(labelRaw, workAuth, opts);
    }
    const { hasOptions = true, isTextInput = false, jobLocation = "" } = opts || {};
    const label = String(labelRaw || "").replace(/\s+/g, " ").trim();
    if (!label) return { matched: false };

    const isQuestion =
      /\b(work\s*authori[sz]\w*|(?:legally|lawfully)\s*(?:authori[sz]\w*|permitted|eligible|allowed|able)|(?:authorized|eligible|able|permitted)\s+to\s+work|allowed\s+to\s+work\s+in\b|authori[sz]ation\s+to\s+work|(?:can|could|may)\s+you\s+(?:legally|lawfully)\s+work|(?:can|will)\s+you\s+(?:be\s+able\s+to\s+)?work\b[^?.;]{0,60}\b(?:without\s+.*sponsorship|in\s+the\s+(?:u\.?s\.?|united\s+states))|without\b[^?.;]{0,60}\b(?:sponsorship|visa\s+sponsorship|employer\s+sponsorship)|sponsorship|sponsor\b[^?.;]{0,40}\b(?:immigration|visa|work\s+(?:visa|permit|authori[sz]ation)|employment\b)|commence\s*(?:\(\s*sponsor\s*\)|sponsorship)|\brequire\s+(?:renewal\s+or\s+)?sponsorship\b|immigration\s+(?:case|petition|sponsorship|benefit)|visa|h-?1b|opt|cpt|green\s*card|citizenship|citizen|permanent\s*resident|\bu\.?s\.?\s*person\b|export\s+control[^?.;]{0,40}(?:citizen|permanent\s*resident|asylee|refugee)|right\s*to\s*work|unrestricted\s+(?:u\.?s\.?\s*)?work\s*authori[sz]\w*|work\s+for\s+any\s+employer|without\s+employer\s+restriction)\b/i.test(
        label
      );
    if (!isQuestion) return { matched: false };

    const wa = workAuth && typeof workAuth === "object" ? workAuth : {};
    const confirmed = wa.status === "confirmed" || wa.workAuthConfirmed === true;
    if (!confirmed) {
      return {
        matched: true,
        action: "hold",
        holdReason: "work_authorization_unconfirmed",
        answer: null,
        candidates: null,
        detail: `Work authorization / sponsorship status is unconfirmed ([ASK]) for "${label}".`
      };
    }

    const visaStatus = String(wa.currentVisaStatus || wa.visaStatus || "").trim();
    const isH1b = /^h-?1b$/i.test(visaStatus);
    const requiresSponsorship =
      wa.requiresSponsorship === true ||
      wa.requireSponsorship === "Yes" ||
      wa.requiresVisaSponsorship === "Yes" ||
      isH1b;
    const authorizedUS = wa.authorizedToWorkInUS === true || wa.authorizedUS === "Yes" || isH1b;
    const citizenship = String(wa.citizenship || "India").trim();
    const jobCountry = detectJobCountry(jobLocation, label, citizenship);

    if (/(?:list|specify|indicate|provide)\s+(?:any\s+)?countries\s+of\s+which\s+you\s+are\s+a\s+citizen/i.test(label)) {
      return {
        matched: true,
        action: "answer",
        category: "citizenship_country",
        answer: citizenship || "India",
        candidates: [citizenship || "India", "India", "Indian"]
      };
    }

    if (
      requiresSponsorship &&
      /\b(unrestricted\s+(?:u\.?s\.?\s*)?work\s*authori[sz]\w*|(?:authori[sz]\w*|eligible|permitted|able)\s+to\s+work\s+for\s+any\s+employer|work\s+for\s+any\s+employer|without\s+employer\s+restriction)\b/i.test(
        label
      )
    ) {
      if (jobCountry === "other_foreign") {
        return {
          matched: true,
          action: "answer",
          category: "work_authorized",
          answer: "No",
          candidates: ["No"]
        };
      }
      return {
        matched: true,
        action: "hold",
        holdReason: "employer_restricted_work_authorization",
        answer: null,
        candidates: null,
        detail: `Employer-unrestricted work authorization is held for "${label}" because H-1B status is tied to the sponsoring employer.`
      };
    }

    if (
      isTextInput &&
      !/^(yes|no)\b/i.test(label) &&
      (/\bif\s+(?:you'?re|you\s+are)\s+not\s+(?:legally\s+)?authori[sz]ed\b/i.test(label) ||
        /\b(?:list|specify|describe|what)\s+(?:the\s+)?(?:type\s+of\s+)?(?:support|sponsorship|visa)\b|\bwhat\s+sponsorship\b/i.test(label))
    ) {
      const condNotAuth = /\bif\s+(?:you'?re|you\s+are)\s+not\s+(?:legally\s+)?authori[sz]ed\b/i.test(label);
      const authorizedHere = jobCountry === "citizenship" || (jobCountry !== "other_foreign" && authorizedUS);
      if (condNotAuth && authorizedHere) {
        return { matched: true, action: "skip", answer: null, candidates: null };
      }
      if (jobCountry === "citizenship") {
        return { matched: true, action: "skip", answer: null, candidates: null };
      }
      if (requiresSponsorship) {
        const v = visaStatus || "H-1B";
        return {
          matched: true,
          action: "answer",
          category: "visa_status",
          answer: v,
          candidates: [v, "H-1B", "H-1B Transfer"]
        };
      }
    }

    if (
      requiresSponsorship &&
      ((!/\bwith\s+or\s+without\b/i.test(label) &&
        /\bwithout\b[^?.;]{0,60}\b(?:sponsorship|visa|petition|transfer)\b/i.test(label)) ||
        /\b(are\s+you\s+a\s+(?:u\.?s\.?\s*|united\s+states\s*)?(?:citizen|permanent\s+resident|national|green\s+card(?:\s+holder)?)|\bu\.?s\.?\s*person\b|export\s+control[^?.;]{0,40}(?:citizen|permanent\s*resident|asylee|refugee))\b/i.test(
          label
        ))
    ) {
      return { matched: true, action: "answer", category: "without_sponsorship_or_citizen", answer: "No", candidates: ["No"] };
    }

    if (
      /\b(country\s+of\s+(?:citizenship|origin|nationality)|what\s+is\s+your\s+(?:citizenship|nationality)|citizenship|citizen\s+of|nationality)\b/i.test(
        label
      ) &&
      !/\b(are\s+you\s+a|u\.?s\.?\s*citizen|united\s+states\s+citizen)\b/i.test(label)
    ) {
      return {
        matched: true,
        action: "answer",
        category: "citizenship_country",
        answer: citizenship || "India",
        candidates: [citizenship || "India", "India", "Indian"]
      };
    }

    if (
      /\b(what\s*is\s*your\s*(?:current\s*)?(?:u\.?s\.?\s*)?(?:visa|immigration|work\s*authorization)\s*(?:type|status|classification|category)|current\s*(?:u\.?s\.?\s*)?visa|visa\s*(?:type|category|classification|status)|select\s*your\s*(?:current\s*)?visa|immigration\s*status|work\s+authorization\s+status\s+in\s+the\s+united\s+states)\b/i.test(
        label
      ) &&
      !/\b(sponsorship|require|need|future|will\s*you)\b/i.test(label)
    ) {
      const v = visaStatus || "H-1B";
      return {
        matched: true,
        action: "answer",
        category: "visa_status",
        answer: v,
        candidates: [
          v,
          "H-1B",
          "H1B",
          "H-1B Visa",
          "H-1B Specialty Occupation",
          ...(requiresSponsorship || isH1b ? ["US Work Visa Holder", "Work Visa Holder", "Visa Holder"] : [])
        ]
      };
    }

    if (
      /\b(sponsorship|sponsor\b[^?.;]{0,40}\b(?:immigration|visa|work\s+(?:visa|permit|authori[sz]ation)|employment\b)|commence\s*(?:\(\s*sponsor\s*\)|sponsorship)|\brequire\s+(?:renewal\s+or\s+)?sponsorship\b|immigration\s+(?:case|petition|sponsorship|benefit)|require.*visa|need.*visa|future.*visa|immigration\s*support|employer\s*petition|h-?1b\s*transfer|opt\s*status)\b/i.test(
        label
      )
    ) {
      if (jobCountry === "citizenship") {
        return {
          matched: true,
          action: "answer",
          category: "requires_sponsorship",
          answer: "No",
          candidates: ["No"]
        };
      }
      const wantsProse =
        !hasOptions &&
        /\b(describe|explain|detail|elaborate|please\s+(?:provide|indicate|specify)|if\s+so\b|what\s+(?:is\s+your\s+)?(?:current\s+)?(?:status|sponsorship|visa)|current\s+visa\s+status\s+and\s+sponsorship)\b/i.test(
          label
        );
      const proseAns = `Yes — currently on an ${visaStatus || "H-1B"} visa and will require an employer-sponsored H-1B transfer.`;
      const ans = requiresSponsorship ? (wantsProse ? proseAns : "Yes") : "No";
      return {
        matched: true,
        action: "answer",
        category: "requires_sponsorship",
        answer: ans,
        candidates: requiresSponsorship
          ? wantsProse
            ? [proseAns, visaStatus || "H-1B", "Yes"]
            : ["Yes", visaStatus || "H-1B"]
          : ["No"]
      };
    }

    if (
      /\b(work\s*authori[sz]\w*|(?:legally|lawfully)\s*(?:authori[sz]\w*|permitted|eligible|allowed|able)|(?:authorized|eligible|able|permitted)\s+to\s+work|allowed\s+to\s+work\s+in\b|authori[sz]ation\s+to\s+work|(?:can|could|may)\s+you\s+(?:legally|lawfully)\s+work|right\s+to\s+work)\b/i.test(
        label
      )
    ) {
      if (jobCountry === "other_foreign") {
        return {
          matched: true,
          action: "answer",
          category: "work_authorized",
          answer: "No",
          candidates: ["No, I need sponsorship now.", "No, I am not currently legally authorized", "No"]
        };
      }
      if (jobCountry === "citizenship") {
        return {
          matched: true,
          action: "answer",
          category: "work_authorized",
          answer: "Yes",
          candidates: ["Yes"]
        };
      }
      const ans = authorizedUS ? "Yes" : "No";
      return { matched: true, action: "answer", category: "work_authorized", answer: ans, candidates: [ans] };
    }

    return {
      matched: true,
      action: "hold",
      holdReason: "ambiguous_work_authorization_question",
      answer: null,
      candidates: null,
      detail: `Ambiguous work-authorization question "${label}" held for manual review.`
    };
  }

  // Saved answers are reused when a new question asks the same thing in other words.
  // Words that change the meaning must all agree: company and place names, numbers, and
  // "not / never / without". So "Are you authorized to work in the US?" reuses the answer to
  // "Are you legally authorized to work in the United States?", while "Have you worked at
  // Roblox?" never reuses an answer about Anthropic, and "now" never matches "in the future".
  const QUESTION_STOPWORDS = new Set(
    "a an the of to in on at for with and or if is are am be been being was were do does did you your yours yourself have has had will would can could should shall may might please this that these those any our we us me my i it its as by from about which what who whom whose there here currently presently kindly select choose one following below above question answer applicable apply per".split(" ")
  );
  const QUESTION_SYNONYMS = {
    authorised: "authorized", eligible: "authorized", allowed: "authorized", permitted: "authorized", legally: "", lawfully: "",
    sponsorship: "sponsor", sponsored: "sponsor", sponsoring: "sponsor",
    require: "need", requires: "need", required: "need", needed: "need", needs: "need",
    worked: "work", working: "work", works: "work", employed: "employ", employment: "employ", employer: "employ",
    organisation: "organization", organization: "company", firm: "company"
  };
  const MEANING_WORDS = /^(not|no|never|without|none|neither|nor|non|unable|cannot|cant|dont|doesnt|didnt|wont|isnt|arent)$/;

  function questionTokens(text) {
    const norm = String(text || "")
      .toLowerCase()
      .replace(/\(required\)|\*/g, " ")
      .replace(/\bu\.\s?s\.?\s?a?\.?(?=\s|$|[?,;:])/g, " usa ")
      .replace(/\bunited states(?: of america)?\b/g, " usa ")
      .replace(/\b(?:in|within|for) the us\b/g, " usa ")
      .replace(/\bon[\s-]site\b/g, "onsite")
      .replace(/n['’]t\b/g, "nt")
      .replace(/can not/g, "cannot")
      .replace(/[^a-z0-9+#]+/g, " ");
    const out = new Set();
    for (const raw of norm.split(" ")) {
      if (!raw) continue;
      const word = Object.prototype.hasOwnProperty.call(QUESTION_SYNONYMS, raw) ? QUESTION_SYNONYMS[raw] : raw;
      if (word && !QUESTION_STOPWORDS.has(word)) out.add(word);
    }
    return out;
  }

  function sameQuestion(a, b) {
    const ta = questionTokens(a);
    const tb = questionTokens(b);
    if (ta.size < 2 || tb.size < 2) return false;
    const strict = (set) => [...set].filter((w) => MEANING_WORDS.test(w) || /\d/.test(w)).sort().join(" ");
    if (strict(ta) !== strict(tb)) return false;
    let shared = 0;
    for (const w of ta) if (tb.has(w)) shared++;
    const union = ta.size + tb.size - shared;
    // Short questions must match word for word; longer ones may differ by about one word in five.
    return Math.min(ta.size, tb.size) <= 3 ? shared === union : shared / union >= 0.8;
  }

  // Legal agreements, consents and acknowledgements (arbitration, privacy notices, AI policies,
  // interview recording) bind the user to one employer's terms. An answer given for one company is
  // only reused at that same company, never at another, even when the wording is identical.
  const LEGAL_QUESTION_RE = /arbitrat|read\s+the\s+.*agreement|terms\s+of\s+the\s+agreement|confirm\s+i\s+have\s+read|read\s+and\s+underst(?:ood|and)|certify\s+that.*?(?:true|accurate|complete)|acknowledg|\bconsent\b|agree\s+to\s+(?:the|our|these|this|its)\b|privacy\s+(?:notice|policy|statement)|\bai\s+policy\b|\brecord(?:ed|ing|ings)?\b[^?.]{0,80}\binterview|\binterview\w*\b[^?.]{0,80}\brecord|note-?\s?tak|\bmetaview\b|\bbrighthire\b|\btranscri(?:be|bed|bes|ption)\b/i;

  function isLegalQuestion(text) {
    return LEGAL_QUESTION_RE.test(String(text || ""));
  }

  // The company a form belongs to: the board on shared ATS hosts, otherwise the site.
  function answerScope(href = "") {
    let url;
    try {
      url = new URL(href);
    } catch (_) {
      return "";
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const first = (url.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
    if (/(^|\.)greenhouse\.io$/.test(host)) {
      const board = (url.searchParams.get("for") || (first === "embed" ? "" : first)).toLowerCase();
      return board ? `greenhouse.io/${board}` : "";
    }
    if (/^(jobs\.ashbyhq\.com|jobs\.lever\.co|jobs\.eu\.lever\.co|jobs\.smartrecruiters\.com)$/.test(host)) return first ? `${host}/${first}` : "";
    return host;
  }

  // The companies this form belongs to: the page itself and, for a form embedded in an
  // employer's careers page, that page.
  function pageAnswerScopes() {
    let referrer = "";
    try {
      referrer = window.top === window ? "" : document.referrer;
    } catch (_) {
      referrer = document.referrer;
    }
    return [...new Set([answerScope(location.href), answerScope(referrer)].filter(Boolean))];
  }

  // True when this saved answer is for the question with this label. scopes are the companies
  // (answerScope) the form belongs to; legal answers match only when one of them is the answer's.
  function savedAnswerMatches(sa, label, { scopes = pageAnswerScopes() } = {}) {
    if (!sa || !sa.answer) return false;
    const text = String(label || "");
    if (isLegalQuestion(text) || isLegalQuestion(sa.questionLabel || sa.questionPattern || "")) {
      const own = new Set((Array.isArray(sa.scopes) ? sa.scopes : []).filter(Boolean));
      if (!(Array.isArray(scopes) ? scopes : []).some((scope) => scope && own.has(scope))) return false;
    }
    if (sa.questionPattern) {
      try {
        if (new RegExp(sa.questionPattern, "i").test(text.toLowerCase())) return true;
      } catch (_) {
        // An unreadable saved pattern falls through to the wording check.
      }
    }
    // Rewording is only trusted for answers the user gave or confirmed.
    return sa.userConfirmed === true && Boolean(sa.questionLabel) && sameQuestion(sa.questionLabel, text);
  }

  function findUserConfirmedSavedAnswer(labelRaw, savedAnswers = []) {
    const label = String(labelRaw || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!label || !Array.isArray(savedAnswers)) return null;
    for (const sa of savedAnswers) {
      if (!sa?.answer) continue;
      if (!(sa.userConfirmed === true || !String(sa.id || "").startsWith("sa_"))) continue;
      try {
        if (savedAnswerMatches(sa, label)) {
          return String(sa.answer).trim();
        }
      } catch (err) {
  noteIgnoredError("adapters:findUserConfirmedSavedAnswer", err);
}
    }
    return null;
  }

  // "Are you currently located in the US?" is a fact in your profile (its saved country).
  function isUsLocationQuestion(label = "") {
    return /\b(?:currently\s+)?(?:located|based|living|residing|reside)\s+in\s+the\s+(?:u\.?s\.?a?|united\s+states)\b/i.test(String(label || ""));
  }

  // Yes/No questions your profile answers outright. Checked before any AI is asked, so these never
  // depend on a model (or a model's rate limit). Returns null when the profile has no answer.
  function profileYesNoAnswer(label = "", profile = {}) {
    if (isUsLocationQuestion(label)) {
      const country = String(profile?.personal?.country || "").trim();
      if (!country) return null;
      return [/^(?:us|usa|u\.s\.a?\.?|united\s+states(?:\s+of\s+america)?)$/i.test(country) ? "Yes" : "No"];
    }
    return null;
  }

  function resolveBinaryYesNoFallback(labelRaw, profile = {}, jobMeta = null, savedAnswers = [], anchorEl = null) {
    const q = String(labelRaw || "").toLowerCase();
    const cleanLabel = cleanYesNoLabel(labelRaw);
    const eeo = profile?.workAuthAndEEO || {};
    const listSaved = savedAnswers?.length ? savedAnswers : profile?.savedAnswers || [];
    if (!q) return null;

    if (/\b(?:located\s+in\s+the\s+chicagoland|chicagoland\s+area|local\s+to\s+kitchener)\b/i.test(q)) {
      const city = String(profile?.personal?.city || "").toLowerCase();
      if (/chicagoland/i.test(q) && !/chicago/.test(city)) return ["No"];
      if (/kitchener/i.test(q) && !/kitchener/.test(city)) return ["No"];
    }
    // In-office / anchor-day attendance: answer only from the saved work arrangement.
    if (
      !/sponsor|visa|authori[sz]|citizen|immigration|h-?1b|green\s*card|legally/i.test(q) &&
      /\banchor\s+days?\b|work\s+from\s+(?:our|the)\s+offices?|in[- ]?office|on[- ]?site|come\s+(?:in)?to\s+the\s+office|days?\s+(?:per|a)\s+week\s+in|\bhybrid\b/i.test(q)
    ) {
      if (detectJobCountry(jobMeta?.location || "", cleanLabel || q, eeo.citizenship || "") === "other_foreign") {
        const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
        if (userAns) return [userAns];
        noteUnresolvedYesNo(cleanLabel, anchorEl);
        return null;
      }
      const arr = String(eeo.workArrangement || "").toLowerCase();
      if (/hybrid|on-?site|in-?office|office|flexible|any/.test(arr)) return ["Yes"];
      if (/^remote(?:\s+only)?$/.test(arr)) return ["No"];
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    const waClass = classifyWorkAuthorizationQuestion(cleanLabel || labelRaw, eeo, {
      hasOptions: true,
      jobLocation: jobMeta?.location || ""
    });
    if (waClass.matched) {
      if (waClass.action === "hold") {
        noteUnresolvedYesNo(cleanLabel, anchorEl);
        return null;
      }
      if (waClass.action === "skip") return null;
      return waClass.candidates || (waClass.answer ? [waClass.answer] : null);
    }

    if (
      /\b(background\s*(?:check|screen|investig)|drug\s*(?:test|screen)|reference\s*check|pre-?employment\s*screen|essential\s*functions|perform\s+the\s+(?:duties|responsibilities|essential)|able\s+to\s+perform.*?(?:with\s+or\s+without|duties|functions)|driver'?s\s*licen[sc]e|reliable\s+transportation|arbitrat\w*|read\s+the\s+.*agreement|terms\s+of\s+the\s+agreement|confirm\s+i\s+have\s+read|read\s+and\s+underst(?:ood|and)|certify\s+that.*?(?:true|accurate|complete)|acknowledge\s+and\s+agree|privacy\s+(?:notice|policy|statement)|consent\s+to\s+(?:electronic|receive|processing|data)|\bai\s+policy\b|\brecord(?:ed|ing|ings)?\b[^?.]{0,80}\binterview|\binterview\w*\b[^?.]{0,80}\brecord|note-?\s?tak|\bmetaview\b|\bbrighthire\b|\btranscri(?:be|bed|bes|ption)\b)\b/i.test(
        q
      )
    ) {
      if (/background\s*(?:check|screen|investig)|drug\s*(?:test|screen)|reference\s*check|pre-?employment\s*screen/i.test(q)) {
        if (eeo.backgroundCheckConfirmed === true && eeo.backgroundCheckConsent) {
          return [eeo.backgroundCheckConsent];
        }
      }
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }

    if (/\bmeet\s*(?:all\s*)?(?:the\s*)?(?:minimum|basic|required)\s*(?:qualifications?|requirements?)\b/i.test(q)) {
      if (jobMeta?.eligible === true || profile?.eligibility?.eligible === true) {
        return ["Yes"];
      }
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }

    const screening = screeningQuestionAnswer(q, eeo);
    if (screening.matched) {
      if (screening.answer) return screening.answer;
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (
      /interviewed\s*(at|with|before)|\bever\s+interviewed\b|relatives|family\s*member|conflict\s*of\s*interest|government\s+official|senior\s+leader|significant\s+financial\s+interest|non[- ]?compet|non[- ]?solicit|restrictive\s*covenant|bound\s+by|prevent.*working|government\s*(official|employee|agency)|public\s*official|security\s*clearanc|active\s*clearanc|deloitte|pwc|pricewaterhouse|kpmg|ernst|auditor/i.test(
        q
      )
    ) {
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (/hispanic|latino/i.test(q)) {
      if (eeo.hispanicOrLatino) return [eeo.hispanicOrLatino];
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (/transgender/i.test(q)) {
      if (eeo.transgender) return [eeo.transgender];
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (/disabil/i.test(q)) {
      if (eeo.disabilityStatus) return [eeo.disabilityStatus];
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (/veteran/i.test(q)) {
      if (eeo.veteranStatus) return [eeo.veteranStatus];
      const userAns = findUserConfirmedSavedAnswer(cleanLabel || q, listSaved);
      if (userAns) return [userAns];
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    if (
      /\bu\.?s\.?\s*(citizen|person)\b|permanent\s*resident|felon|convict|criminal|debar|sanction|embargo|suspend|terminat|disciplin|currently\s*enrolled|full[- ]time\s*student/i.test(
        q
      )
    ) {
      return ["No"];
    }
    if (isUsLocationQuestion(q)) {
      const fromProfile = profileYesNoAnswer(q, profile);
      if (fromProfile) return fromProfile;
      noteUnresolvedYesNo(cleanLabel, anchorEl);
      return null;
    }
    // Unknown question (e.g. "Do you have a PhD?", "Willing to relocate?"): guessing
    // "Yes" could submit a false attestation. Leave it for the user instead.
    noteUnresolvedYesNo(cleanLabel, anchorEl);
    return null;
  }

  function isBinaryYesNoOptionList(optionLabels = []) {
    const cleaned = (optionLabels || [])
      .map((s) => String(s || "").replace(/\s+/g, " ").trim())
      .filter((s) => s && !/^(select(\s+one)?|please\s+select|choose(\s+one)?|--)/i.test(s));
    if (cleaned.length < 2 || cleaned.length > 3) return false;
    const hasYes = cleaned.some((s) => /^(yes|true|i\s+agree|i\s+confirm|yes,?\s+)/i.test(s));
    const hasNo = cleaned.some((s) => /^(no|false|i\s+do\s+not\s+agree|no,?\s+)/i.test(s));
    return hasYes && hasNo;
  }

  function isHumanOnlyField(el, ctx = null) {
    if (!el) return false;
    if (el.dataset?.jobifyNeedsHuman === "true" || el.hasAttribute?.("data-jobify-needs-human")) {
      return true;
    }
    const c = ctx || getFieldContext(el);
    const pLow = (c?.primaryLabel || "").toLowerCase();
    const idNameLow = `${el.id || ""} ${el.name || ""} ${el.dataset?.automationId || ""} ${el.autocomplete || ""}`.toLowerCase();
    const combined = `${pLow} | ${idNameLow}`;
    return /\bsocial\s*security\b|\bssn\b|last\s*4\s*of\s*ssn|\btax\s*id\b|national\s*id\s*number|passport\s*number|driver'?s?\s*licen[sc]e\s*number|candidate\s*(live\s*)?(pin|passcode|verification\s*code)|security\s*(pin|token)|captcha\s*(code|text|answer)|human\s*verification/i.test(
      combined
    );
  }

  function resolveCountryCandidates(el, p = {}) {
    let countryOptTexts = [];
    if (el?.tagName === "SELECT") {
      countryOptTexts = Array.from(el.options || []).map((o) => String(o.innerText || o.textContent || o.text || "").trim());
    } else if (el?.type === "radio") {
      const scope = el.getRootNode?.() || document;
      const radios = el.name
        ? Array.from(scope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
        : [el];
      countryOptTexts = radios.map((r) => getChoiceOptionLabel(r) || String(r.value || "").trim());
    }
    if (
      countryOptTexts.length > 0 &&
      countryOptTexts.some((t) => /^other$/i.test(t)) &&
      !countryOptTexts.some((t) => /united\s+states|\bu\.?s\.?a?\b/i.test(t))
    ) {
      return ["Other"];
    }
    return [p.country || "United States", "United States of America", "United States +1", "USA", "US"];
  }

  // Order-safe label resolver verified against real Greenhouse, Ashby, Workday & Lever questions
  function resolveDesiredValueForField(ctxOrLabel, profile, el = null, jobMeta = null, savedAnswers = []) {
    const ctx =
      typeof ctxOrLabel === "string"
        ? { primaryLabel: ctxOrLabel, helperText: "", fullLabel: ctxOrLabel }
        : ctxOrLabel;

    const pLow = (ctx.primaryLabel || "").toLowerCase();
    const pNoParen = pLow.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    const hLow = (ctx.helperText || "").toLowerCase();
    const idNameLow = `${el?.id || ""} ${el?.name || ""} ${el?.dataset?.automationId || ""} ${el?.autocomplete || ""}`.toLowerCase();
    const combinedLow = `${pLow} | ${idNameLow}`;
    const cleanLabel = String(ctx.primaryLabel || "").split("|")[0].replace(/\s+/g, " ").trim().slice(0, 200);

    const p = profile?.personal || {};
    const eeo = profile?.workAuthAndEEO || {};
    const exp0 = (profile?.workExperience || [])[0] || {};
    const edu0 = (profile?.education || [])[0] || {};
    const listSaved = savedAnswers?.length ? savedAnswers : profile?.savedAnswers || [];

    // 0. Guard against passwords, OTP boxes, human-only verification PINs/IDs, site search, take-home URLs, and conditional follow-ups
    if (/password|search\s*jobs|keyword\s*search|filter\s*by/i.test(combinedLow)) return null;
    if (
      isHumanOnlyField(el, ctx) ||
      el?.maxLength === 1 ||
      /\bone[- ]?time[- ]?code\b|\botp\b|verification\s*code|security\s*code|passcode|enter.*code.*sent/i.test(combinedLow)
    ) {
      return { skip: true };
    }
    if (/exercise\s*submission|take[- ]?home|coding\s*challenge/i.test(pLow)) return null;
    if (/\breferral\b.*employee'?s?\s+name|employee'?s?\s+name.*\breferral\b|referred\s+by.*name/i.test(pLow)) {
      return { skip: true };
    }
    if (/\bemployee\s*id\b|\beid\b|employeeid/i.test(combinedLow)) {
      return { skip: true };
    }
    if (/^if\s+you\s+answered\b/i.test(pLow.trim()) && /type\s+['"“]?n\/?a['"”]?/i.test(pLow)) {
      return ["N/A"];
    }
    if (
      /^if\s+(?:you\s+(?:currently|previously|answered|selected)|yes|no|other|applicable|so)\b/i.test(pLow.trim()) &&
      !/sponsorship|work\s+authori|visa|city\s+and\s+state/i.test(pLow)
    ) {
      return { skip: true };
    }
    if (/publications?,?\s*papers?\s*or\s*research|google\s*scholar/i.test(pLow) && !isFieldRequired(el, ctx)) {
      return { skip: true };
    }
    if (/samples?\s+of\s+your\s+code|code\s*samples?|github.*personal\s*projects/i.test(`${pLow} ${hLow}`)) {
      return [p.github || p.portfolio, p.linkedin].filter(Boolean);
    }
    if (/share\s+links?.*learn\s+more\s+about\s+you|links?\s+to\s+online\s+profiles/i.test(`${pLow} ${hLow}`)) {
      return [p.linkedin, p.github || p.portfolio].filter(Boolean);
    }

    // 1. Legal / Arbitration / Consent / AI Policy / Background Check (require user-confirmed saved answer)
    if (
      /arbitrat|read\s+the\s+.*agreement|terms\s+of\s+the\s+agreement|confirm\s+i\s+have\s+read|read\s+and\s+underst(ood|and)|certify\s+that.*?(true|accurate|complete)|acknowledge\s+and\s+agree|privacy\s+(notice|policy|statement)|consent\s+to\s+(electronic|receive|processing|data)|\bai\s+policy\b|\brecord(?:ed|ing|ings)?\b[^?.]{0,80}\binterview|\binterview\w*\b[^?.]{0,80}\brecord|note-?\s?tak|\bmetaview\b|\bbrighthire\b|\btranscri(?:be|bed|bes|ption)\b/i.test(
        pLow
      )
    ) {
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (
      /sanctions|embargo|cuba|iran|north\s*korea|syria|crimea|citizen\s+or\s+resident\s+of\s+any\s+country\s+subject/i.test(
        `${pLow} ${hLow}`
      )
    ) {
      return ["None of the above", "No"];
    }
    if (/export\s+controls?/i.test(`${pLow} ${hLow}`) && !/\bu\.?s\.?\s*person\b|citizen|permanent\s*resident|asylee|refugee/i.test(`${pLow} ${hLow}`)) {
      return ["None of the above", "No"];
    }
    if (
      /\brelatives\b|\brelative\s+(who|currently|employed|working|at|of)\b|family\s*members?\s*(employed|working|at|who\s*work)|immediate\s*family|related\s+to\s+any(one|\s+employee|\s+director|\s+officer|\s+board)|close\s+personal\s+relationship|conflict\s+of\s+interest/i.test(
        pLow
      )
    ) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "relativesAtCompany");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (/security\s*clearance|active\s*clearance|hold.*clearance/i.test(pLow)) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "securityClearance");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (
      /government\s*(employee|official|agency|employment|service|entity)|public\s*official|worked\s*for\s*(the\s*)?(u\.?s\.?\s*|federal\s*|state\s*|foreign\s*)?government|revolving\s*door|current\s*or\s*former.*?(auditor|deloitte|pwc|pricewaterhouse|ernst\s*(&|and)\s*young|\bey\b|kpmg)|employed\s+by.*?(deloitte|pwc|ernst|kpmg)/i.test(
        pLow
      )
    ) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "governmentOrClearance");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (
      /non-?compete|non-?solicitation|restrictive\s*covenant|post-?employment\s*(restriction|obligation|agreement)|bound\s+by\s+any\s+(agreements?|contracts?|obligations?)|restrict\s+your\s+ability\s+to\s+work|prevent\s+or\s+restrict\s+you\s+from\s+working|contractual\s+(obligation|restriction)/i.test(
        pLow
      )
    ) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "nonCompeteRestriction");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (
      /felony|convicted|criminal\s*(offense|history|record)|pleaded\s+guilty|debarred|suspended|excluded.*federal|oig|gsa\s*exclusion|terminated\s+for\s+cause|asked\s+to\s+resign|disciplinary\s+action/i.test(
        pLow
      )
    ) {
      return ["No"];
    }
    if (/18\s*\+?\s*(?:years|yrs)|\b18\s*\+|eighteen|over\s*18|at\s*least\s*18|age\s*of\s*18|legal\s*age\s*to\s*work|minimum\s*age/i.test(pLow)) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "over18");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (/background\s*(check|screen|investig)|drug\s*(test|screen)|reference\s*check|pre-?employment\s*screen/i.test(pLow)) {
      if (eeo.backgroundCheckConfirmed === true && eeo.backgroundCheckConsent) {
        return [eeo.backgroundCheckConsent];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/meet\s*(all\s*)?(the\s*)?(minimum|basic|required)\s*(qualifications?|requirements?)/i.test(pLow)) {
      if (jobMeta?.eligible === true || profile?.eligibility?.eligible === true) {
        return ["Yes"];
      }
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (
      /essential\s*functions|perform\s+the\s+(duties|responsibilities|essential)|able\s+to\s+perform.*?(with\s+or\s+without|duties|functions)|driver'?s\s*licen[sc]e|reliable\s+transportation/i.test(
        pLow
      )
    ) {
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }

    // 2. Work Authorization, Visa Status, Citizenship, Sponsorship (via single shared classifier)
    const waLabel = /citizenship|nationality/i.test(idNameLow) && !pLow ? idNameLow : ctx.primaryLabel || idNameLow;
    const isTextInput = Boolean(
      el &&
        ((el.tagName === "INPUT" && (!el.type || /^(text|search)$/i.test(el.type)) && !isComboboxInput(el)) ||
          el.tagName === "TEXTAREA")
    );
    const waClass = classifyWorkAuthorizationQuestion(waLabel, eeo, {
      hasOptions: !isTextInput,
      isTextInput,
      jobLocation: jobMeta?.location || ""
    });
    if (waClass.matched) {
      if (waClass.action === "hold") {
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
      if (waClass.action === "skip") return { skip: true };
      return waClass.candidates || (waClass.answer ? [waClass.answer] : { skip: true });
    }
    if (
      /previously\s*(?:been\s+)?(worked|employed|applied|contracted|interned)|former\s*(employee|contractor|worker|intern|associate|contingent)|ever\s*(worked|been\s*employed)|worked\s*(at|for)\s+.*\b(before|previously|in\s+the\s+past)|currently\s+or\s+have\s+you\s+previously\s+worked|currently,?\s+or\s+have\s+you\s+previously,?\s+worked|currently\s*(employed|working)\s*(at|by|for|with)\b|have\s+you\s+(?:ever\s+|previously\s+)?been\s+employed\b|been\s+employed,?\s+or\s+otherwise\s+engaged,?\s+by|employed\s+by\b[^?.;]{0,80}\bsubsidiar|current\s+or\s+former\s+(employee|worker|contractor)/i.test(
        pLow
      )
    ) {
      {
        const sc = screeningQuestionAnswer(pLow, eeo, "previouslyEmployedAtCompany");
        if (sc.answer) return sc.answer;
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
    }
    if (/\binterviewed\b.*\b(at|with|for|before)\b|\bever\s+interviewed\b/i.test(pLow)) {
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/address\s*from\s*which\s*you\s*plan|working\s*address|home\s*address|mailing\s*address|full\s*address/i.test(pLow)) {
      return [
        p.streetAddress
          ? `${p.streetAddress}, ${p.city}, ${p.stateCode} ${p.postalCode}`
          : `${p.city}, ${p.stateCode} ${p.postalCode}, ${p.country}`
      ];
    }
    if (/\b(?:located\s+in\s+the\s+chicagoland|chicagoland\s+area|local\s+to\s+kitchener)\b/i.test(pLow)) {
      const cityLow = String(p.city || "").toLowerCase();
      if (/chicagoland/i.test(pLow) && !/chicago/.test(cityLow)) return ["No"];
      if (/kitchener/i.test(pLow) && !/kitchener/.test(cityLow)) return ["No"];
    }
    if (/\brelocat(e|ing|ion)\b/i.test(pLow)) {
      if (detectJobCountry(jobMeta?.location || "", ctx.primaryLabel || pLow, eeo.citizenship || "") === "other_foreign") {
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
      if (eeo.willingToRelocate) {
        if (/^yes$/i.test(eeo.willingToRelocate) && /live\s+in,?\s+or\s+plan\s+to\s+relocate\s+to/i.test(pLow)) {
          const jobLocLow = String(jobMeta?.location || "").toLowerCase();
          const cityLow = String(p.city || "").trim().toLowerCase();
          const isLocal = Boolean(cityLow && jobLocLow.includes(cityLow));
          if (!isLocal) return ["Yes, I plan to relocate", "Plan to relocate", "Yes"];
        }
        return [eeo.willingToRelocate];
      }
      // Not saved: ask the user instead of inventing an answer.
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (
      /working\s*in[- ]?person|come\s*into\s*the\s*office|days?\s*(per|a)\s*week|\bhybrid\b|on-?site|in-?office|work\s*arrangement|business\s*trips|willing\s*to\s*travel|commut(e|ing)\s+distance|able\s+to\s+commute/i.test(
        pLow
      )
    ) {
      if (detectJobCountry(jobMeta?.location || "", ctx.primaryLabel || pLow, eeo.citizenship || "") === "other_foreign") {
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
      const arr = String(eeo.workArrangement || "").trim();
      if (arr) {
        if (/^remote(?:\s+only)?$/i.test(arr)) return ["No", "Remote"];
        return ["Yes", arr];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/notice\s*period|earliest.*start|when\s*can\s*you\s*start|start\s*date|available\s*to\s*start/i.test(pLow)) {
      if (eeo.earliestStartDate) return [eeo.earliestStartDate];
      // Not saved: ask the user instead of inventing an answer.
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }

    if (/base\s+pay\s+or\s+on[- ]?target\s+earnings/i.test(pLow)) {
      return ["Annual Base Salary", "Base Salary", "Base Pay"];
    }

    // Smart Compensation / Salary / Hourly Rate Resolver (JD-Aware Priority -> User Fallback)
    if (/\bsalary\b|\bcompensation\b|desired\s*pay|pay\s*expectation|hourly\s*rate|pay\s*rate|expected\s*pay|remuneration/i.test(combinedLow)) {
      const comp = eeo.useJdSalaryWhenAvailable !== false ? jobMeta?.compensation : null;
      const isHourly = /hourly|per\s*hour|\/\s*hr|\/\s*hour|bill\s*rate/i.test(`${combinedLow} ${hLow}`);
      const isRange = /\brange\b|min.*max/i.test(`${combinedLow} ${hLow}`);
      const isNumericInput =
        el?.type === "number" ||
        el?.inputMode === "numeric" ||
        /numeric|numbers?\s*only|digits?\s*only|without\s*\$|no\s*commas/i.test(`${pLow} ${hLow} ${el?.placeholder || ""}`);

      if (isHourly) {
        if (comp?.type === "hourly") {
          if (isNumericInput) return [String(comp.targetHourly)];
          if (isRange) return [comp.displayHourlyRange, comp.displayHourly, String(comp.targetHourly)];
          return [comp.displayHourly, String(comp.targetHourly), comp.displayHourlyRange];
        }
        const savedHourly = eeo.desiredHourlyTarget || eeo.desiredHourlyDisplay || eeo.desiredHourlyRangeDisplay;
        if (!savedHourly) {
          const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
          if (userAns) return [userAns];
          if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
          return { skip: true };
        }
        if (isNumericInput) return [String(eeo.desiredHourlyTarget || savedHourly)];
        if (isRange) return [eeo.desiredHourlyRangeDisplay || eeo.desiredHourlyDisplay || String(savedHourly)].filter(Boolean);
        return [eeo.desiredHourlyDisplay, eeo.desiredHourlyTarget ? String(eeo.desiredHourlyTarget) : "", eeo.desiredHourlyRangeDisplay].filter(Boolean);
      }

      if (comp?.type === "annual") {
        if (isNumericInput) return [String(comp.targetAnnual)];
        if (isRange) return [comp.displayAnnualRange, comp.numericAnnualRange, String(comp.targetAnnual)];
        return [String(comp.targetAnnual), comp.displayAnnual, comp.displayAnnualRange];
      }

      const savedSalary = eeo.desiredSalaryTarget || eeo.desiredSalaryDisplay || eeo.desiredSalaryRangeNumeric;
      if (!savedSalary) {
        const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
        if (userAns) return [userAns];
        if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
        return { skip: true };
      }
      if (isNumericInput) return [String(eeo.desiredSalaryTarget || savedSalary)];
      if (isRange) {
        return [
          eeo.desiredSalaryRangeNumeric,
          eeo.desiredSalaryDisplay,
          eeo.desiredSalaryTarget ? String(eeo.desiredSalaryTarget) : ""
        ].filter(Boolean);
      }
      return [
        eeo.desiredSalaryTarget ? String(eeo.desiredSalaryTarget) : "",
        eeo.desiredSalaryDisplay,
        eeo.desiredSalaryRangeNumeric
      ].filter(Boolean);
    }

    if ((/how\s*did\s*you\s*hear|referral\s*source|\bsource\b/i.test(pLow)) && !/open[- ]?source/i.test(pLow)) {
      const heard = String(eeo.howDidYouHear || "").trim();
      if (/website|career/i.test(heard)) {
        return [
          ...new Set([
            heard,
            "Company Website",
            "Careers Website",
            "Career Site",
            "Careers Site",
            "Career Page",
            "Careers Page",
            "Company Career"
          ])
        ];
      }
      if (heard) return [heard];
      return ["Company Website", "LinkedIn", "Job Board"];
    }

    // 3a. Workday / OFCCP Form CC-305 Signature Date, Name & Employee ID (must run BEFORE EEO 'disability'/'veteran' container ID checks because Workday prefixes IDs with 'selfIdentifiedDisabilityData--'!)
    if (/\bemployee\s*id\b|employeeid/i.test(combinedLow)) {
      return { skip: true };
    }
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const yyyy = String(now.getFullYear());
    if (/datesectionmonth/i.test(idNameLow) && /sign|today|disclos|selfidentif|acknowl/i.test(`${combinedLow} ${ctx.fullLabel || ""}`)) {
      return [mm];
    }
    if (/datesectionday/i.test(idNameLow) && /sign|today|disclos|selfidentif|acknowl/i.test(`${combinedLow} ${ctx.fullLabel || ""}`)) {
      return [dd];
    }
    if (/datesectionyear/i.test(idNameLow) && /sign|today|disclos|selfidentif|acknowl/i.test(`${combinedLow} ${ctx.fullLabel || ""}`)) {
      return [yyyy];
    }
    if (/today'?s\s*date|date\s*signed|datesignedon|signature\s*date/i.test(combinedLow)) {
      return el?.type === "date" ? [`${yyyy}-${mm}-${dd}`] : [`${mm}/${dd}/${yyyy}`, `${yyyy}-${mm}-${dd}`];
    }
    const firstPrimaryPart = pLow.split("|")[0].trim();
    if (
      (/^(full\s*(legal\s*)?name|legal\s*name|name|your\s*name|applicant\s*name|candidate\s*name|signature)\s*\*?$/i.test(firstPrimaryPart) ||
        /--name\b/i.test(idNameLow)) &&
      !/company|school|employer|reference|pronounc/i.test(firstPrimaryPart)
    ) {
      return [p.fullName];
    }

    // 3b. EEO / Demographic Self-Identification (answered ONLY when user saved values; blank holds/skips)
    if (/hispanic|latino/i.test(combinedLow)) {
      if (eeo.hispanicOrLatino) return [eeo.hispanicOrLatino];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/\brace\b|ethnicity/i.test(combinedLow)) {
      if (eeo.raceEthnicity) {
        const r = String(eeo.raceEthnicity).trim();
        const aliases = [];
        if (/^asian$/i.test(r)) {
          aliases.push(
            "Asian (Not Hispanic or Latino)",
            "I don't wish to answer",
            "Decline to Self Identify",
            "Decline to self-identify",
            "Prefer not to say",
            "Prefer not to answer"
          );
        } else if (/^asian\s*\(/i.test(r)) aliases.push("Asian");
        else if (/^white$/i.test(r)) aliases.push("White (Not Hispanic or Latino)");
        else if (/^white\s*\(/i.test(r)) aliases.push("White");
        else if (/^black/i.test(r)) aliases.push("Black or African American (Not Hispanic or Latino)", "Black or African American", "Black");
        else if (/two\s*or\s*more/i.test(r)) aliases.push("Two or More Races (Not Hispanic or Latino)", "Two or More Races");
        return [...new Set([r, ...aliases])];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/lgbtq/i.test(combinedLow) && !/sexual\s*orientation/i.test(combinedLow)) {
      if (eeo.lgbtq) return [eeo.lgbtq, ...( /^no$/i.test(eeo.lgbtq) ? ["Heterosexual / Straight", "Straight"] : [] )];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/sexual\s*orientation/i.test(combinedLow)) {
      if (eeo.sexualOrientation) {
        return [
          eeo.sexualOrientation,
          ...( /straight|heterosexual/i.test(eeo.sexualOrientation) ? ["Heterosexual / Straight", "Straight / Heterosexual", "Heterosexual", "Straight", "No"] : [] )
        ];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/transgender/i.test(combinedLow)) {
      if (eeo.transgender) return [eeo.transgender];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/pronounc(?:e|iation)|pronunciat/i.test(`${pLow} ${hLow}`)) {
      if (p.pronunciation) return [p.pronunciation];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/\bpronouns?\b/i.test(`${pLow} ${hLow}`)) {
      if (p.pronouns) return [p.pronouns];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (/\bgender\b|\bsex\b/i.test(combinedLow)) {
      if (eeo.gender) return [eeo.gender, ...( /^male$/i.test(eeo.gender) ? ["Man"] : /^female$/i.test(eeo.gender) ? ["Woman"] : [] )];
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (
      /veteran|\bmilitary\s+status\b|served\s+in\s+the\s+military/i.test(combinedLow) &&
      !/^\s*(name|mm|dd|yyyy|month|day|year|date|employee\s*id)\s*\*?\s*$/i.test(pLow)
    ) {
      if (eeo.veteranStatus) {
        return [
          eeo.veteranStatus,
          ...( /^no\b|not a/i.test(eeo.veteranStatus)
            ? ["I am not a protected veteran", "I am not a veteran", "I have never served in the military", "No"]
            : [] )
        ];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }
    if (
      /disability|disabled|handicap/i.test(combinedLow) &&
      !/^\s*(name|mm|dd|yyyy|month|day|year|date|employee\s*id)\s*\*?\s*$/i.test(pLow)
    ) {
      if (eeo.disabilityStatus) {
        return [
          eeo.disabilityStatus,
          ...( /^no\b|do not have/i.test(eeo.disabilityStatus) ? ["No, I do not have a disability and have not had one in the past", "No, I do not have a disability", "No, I don't have a disability", "No"] : [] )
        ];
      }
      const userAns = findUserConfirmedSavedAnswer(ctx.primaryLabel || pLow, listSaved);
      if (userAns) return [userAns];
      if (isFieldRequired(el, ctx) || !el) noteUnresolvedYesNo(cleanLabel, el);
      return { skip: true };
    }

    // 4. Name, Pronouns, Pronunciation, Contact & Location
    if (
      /(?:do\s+not\s+need\s+to\s+respond|leave\s+(?:it\s+)?blank\s+if\s+same|only\s+if\s+different|if\s+different\s+from\s+(?:your\s+)?legal)/i.test(
        pLow
      ) &&
      !(p.preferredName && String(p.preferredName).trim().toLowerCase() !== String(p.firstName || "").trim().toLowerCase())
    ) {
      return { skip: true };
    }
    if (/preferred\s+full\s+name/i.test(pNoParen)) {
      return [p.fullName];
    }
    if (/preferred\s*(first\s*)?name|\bnickname\b|preferred_name/i.test(`${pNoParen} | ${idNameLow}`)) {
      return [p.firstName || p.preferredName];
    }
    if (/first\s*name|given\s*name|legalname.*firstname|\bfname\b|first_name/i.test(`${pNoParen} | ${idNameLow}`)) {
      return [p.firstName];
    }
    if (/middle\s*name|\bmname\b|middle_name/i.test(`${pNoParen} | ${idNameLow}`)) {
      return p.middleName ? [p.middleName] : null;
    }
    if (/last\s*name|family\s*name|surname|legalname.*lastname|\blname\b|last_name/i.test(`${pNoParen} | ${idNameLow}`)) {
      return [p.lastName];
    }
    if (
      (/full\s*(legal\s*)?name|legal\s*name|^name\s*\*?$|_systemfield_name|\byour\s*name\b|applicant\s*name|candidate\s*name|signature/i.test(
        `${pNoParen} | ${idNameLow}`
      )) &&
      !/company|school|employer|reference|pronounc/i.test(pNoParen)
    ) {
      return [p.fullName];
    }

    if (/(?:alternative|secondary|other|backup)\s+e-?mail/i.test(pLow)) return { skip: true };
    if (/e-?mail/i.test(combinedLow)) return [p.email];
    if (/phone\s*type|device\s*type/i.test(combinedLow)) return ["Mobile", "Cellular", "Cell", "Personal", "Home"];
    if (/country\s*phone\s*code|phone.*country/i.test(combinedLow) || (el?.id === "country" && isComboboxInput(el))) {
      return ["United States +1", "United States", "+1", "United States of America", "US"];
    }
    if (/\bphone\b|mobile|telephone|\bcell\b/i.test(combinedLow)) {
      return [p.phone, p.phoneDigits, `+1${p.phoneDigits}`];
    }

    if (/\b(?:u\.?s\.?\s+)?time\s*zone\b/i.test(pLow)) {
      const sc = String(p.stateCode || "").toUpperCase();
      if (["IL", "TX", "MN", "WI", "MO", "IA", "KS", "NE", "OK", "AR", "LA", "MS", "AL", "TN", "ND", "SD"].includes(sc)) {
        return ["Central Time Zone", "Central", "CST", "CDT"];
      }
      if (["CO", "AZ", "UT", "NM", "WY", "MT", "ID"].includes(sc)) {
        return ["Mountain Time Zone", "Mountain", "MST", "MDT"];
      }
      if (["CA", "WA", "OR", "NV", "AK", "HI"].includes(sc)) {
        return ["Pacific Time Zone", "Pacific", "PST", "PDT"];
      }
      return ["Eastern Time Zone", "Eastern", "EST", "EDT"];
    }
    if (/\bcity\s+and\s+state\b/i.test(pLow)) {
      return [`${p.city}, ${p.stateCode}`, `${p.city}, ${p.state}`];
    }
    if (/where\s+do\s+you\s+intend\s+to\s+work/i.test(pLow)) {
      return [`${p.city}, ${p.state}`, `${p.city}, ${p.stateCode}`];
    }

    // Candidate Location / City Autocomplete ("Newark, California" first so geocode proxies resolve exact US state!)
    if (
      /candidate[_ -]?location|current\s*location|location\s*\(city\)|where\s*are\s*you\s*(currently\s*)?(based|located)|^location\s*\*?$/i.test(
        combinedLow
      ) ||
      /^\s*(?:current\s+)?location\s*\*?\s*$/i.test(pLow)
    ) {
      return [
        `${p.city}, ${p.state}`,
        p.locationDisplay,
        `${p.city}, ${p.stateCode}`,
        ...(el?.tagName === "SELECT" && p.state ? [`US - ${p.state}`, `United States - ${p.state}`, p.state] : [])
      ].filter(Boolean);
    }
    if (/street|address\s*line\s*1|addresssection_addressline1|address1|^address\s*\*?$/i.test(combinedLow)) {
      return p.streetAddress ? [p.streetAddress] : null;
    }
    if ((/\bcity\b|\btown\b/i.test(combinedLow)) && !/\?|capacity|velocity|ethnicity/i.test(pLow)) {
      return [p.city];
    }
    // Check primary label for Country BEFORE countryRegion (Workday uses addressSection_countryRegion for State!)
    if ((/\bcountry\b|what\s+country\s+are\s+you\s+located/i.test(pLow)) && !/state|province|phone\s*code/i.test(pLow)) {
      return resolveCountryCandidates(el, p);
    }
    if (
      !(/\bplease\s+state\b|\bstate\s+(?:the|your|any|whether|if)\b/i.test(pLow)) &&
      (((/\bstate\b|\bprovince\b|countryregion/i.test(combinedLow)) && !/\?|united states|authorized|status|statement/i.test(pLow)) ||
        /(?:which|what)\s+(?:u\.?s\.?\s+)?(?:state|province)\b.*(?:reside|live|located|based)/i.test(pLow))
    ) {
      return [p.state, p.stateCode];
    }
    if (/\bzip\b|postal\s*code|postalcode/i.test(combinedLow)) {
      return [p.postalCode];
    }
    if (/\bcountry\b|what\s+country\s+are\s+you\s+located/i.test(combinedLow)) {
      return resolveCountryCandidates(el, p);
    }

    // 5. Links, Current Employment, Experience & Education
    if (/linkedin/i.test(combinedLow)) return [p.linkedin, p.linkedinAlt];
    if (/github/i.test(combinedLow) && !/portfolio|website/i.test(pLow)) return p.github ? [p.github] : null;
    if (/portfolio|personal\s*website|^website\s*\*?$|\bwebsite\b|\bblog\b/i.test(combinedLow)) {
      return [p.portfolio || p.github || p.linkedin, p.github];
    }
    if (/github/i.test(combinedLow)) return [p.github || p.portfolio];

    if (/(current|most\s*recent|present|latest).*?(company|employer|organization)|^company\s*name|^employer\b|curr_company/i.test(combinedLow)) {
      return [exp0.company || p.currentCompany];
    }
    if (/(current|most\s*recent|more\s*recent|present|latest).*?(job\s*)?title|^job\s*title|^current\s*role/i.test(combinedLow)) {
      return [exp0.title || p.currentTitle];
    }
    const atLeastYrs = pLow.match(/\b(?:at\s+least|minimum\s+(?:of\s+)?)\s*(\d+(?:\.\d+)?)\s*\+?\s*years?\b.*\bexperience\b/i);
    if (atLeastYrs) {
      const yrsNum = Number(p.totalYearsNumeric ?? p.yearsOfExperience ?? exp0?.years ?? "");
      if (Number.isFinite(yrsNum) && !Number.isNaN(yrsNum)) {
        return [yrsNum >= Number(atLeastYrs[1]) ? "Yes" : "No"];
      }
    }
    if (/years?\s*of\s*.*experience|how\s*many\s*years|total\s*experience/i.test(combinedLow)) {
      const isDropdown = el?.tagName === "SELECT" || isComboboxInput(el);
      const isIntegerOnly =
        (el?.type === "number" && (!el.step || el.step === "1" || /^\d+$/.test(String(el.step)))) ||
        el?.pattern === "\\d+" ||
        /whole\s*number|integer/i.test(`${pLow} ${hLow}`);
      if (isDropdown) {
        return [
          p.yearsOfExperience,
          p.yearsOfExperienceInt,
          p.yearsOfExperienceRange,
          "3-4 years",
          "3 - 4 years",
          "2-4 years",
          "2-5 years",
          "3+ years",
          "3"
        ].filter(Boolean);
      }
      if (isIntegerOnly) {
        return [p.yearsOfExperienceInt || "3", "3"];
      }
      return [p.yearsOfExperience, p.yearsOfExperienceInt, p.yearsOfExperienceRange].filter(Boolean);
    }
    if ((/\bschool\b|university|college|institution|alma\s*mater/i.test(pLow)) && !/\?/i.test(pLow)) {
      return [edu0.school];
    }
    if (/highest\s*(?:level\s*of\s*)?education|education\s*(?:level|completed)/i.test(combinedLow)) {
      const deg = String(p.highestDegree || profile?.highestDegree || edu0.degree || "").trim();
      if (/ph\.?d|doctor/i.test(deg)) {
        return [deg, "Doctorate", "PhD", "Ph.D.", "Doctoral Degree"];
      }
      if (/master|m\.?s\.?\b|m\.?eng|mba/i.test(deg)) {
        return [deg, "Master's Degree", "Master's", "Master of Science", "Graduate Degree", edu0.degree].filter(Boolean);
      }
      if (/bachelor|b\.?s\.?\b|b\.?a\.?\b|undergrad/i.test(deg)) {
        return [deg, "Bachelor's Degree", "Bachelor's", "Bachelor of Science", "Undergraduate Degree", edu0.degree].filter(Boolean);
      }
      return [deg || edu0.degree, "Bachelor's Degree", "Master's Degree"].filter(Boolean);
    }
    if (/\b(?:plan\s+to\s+have|currently\s+hold|do\s+you\s+have)\b[^?.]{0,30}\bph\.?d\b/i.test(pLow)) {
      const allDegs = [p.highestDegree, profile?.highestDegree, ...(profile?.education || []).map((e) => e?.degree)].filter(Boolean).join(" ");
      return [/\bph\.?d|doctor/i.test(allDegs) ? "Yes" : "No"];
    }
    if (/\bdo\s+you\s+(?:have|hold)\s+a\s+bachelor'?s\s+degree\b/i.test(pLow)) {
      const allEdu = [
        p.highestDegree,
        profile?.highestDegree,
        ...(profile?.education || []).map((e) => `${e?.degree || ""} ${e?.fieldOfStudy || ""}`)
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (/\b(bachelor|b\.?s\.?|b\.?a\.?|master|m\.?s\.?|ph\.?d|doctor)\b/i.test(allEdu)) {
        if (/computer\s+science|quant/i.test(pLow) && /computer|\bcs\b|software|math|stat|physics|data|engineering/i.test(allEdu)) {
          return ["Yes"];
        }
        if (!/computer\s+science|quant/i.test(pLow)) return ["Yes"];
      }
    }
    if ((/\bdegree\b/i.test(pLow)) && !/\?/i.test(pLow)) {
      return [p.highestDegree || edu0.degree, "Bachelor's Degree", "Master's Degree", "Master of Science", "M.S.", "Masters"].filter(Boolean);
    }
    if (
      (/field\s*of\s*study|\bmajor\b|\bdiscipline\b/i.test(pLow)) &&
      (!/\?/i.test(pLow) || /what\s+(?:was|is)\s+your\s+(?:major|field\s*of\s*study)/i.test(pLow))
    ) {
      return [edu0.fieldOfStudy, "Computer Science"];
    }
    if (/\bgpa\b|grade\s*point/i.test(pLow)) {
      return [edu0.gpa];
    }
    if (
      Boolean(el?.closest?.("[data-automation-id='skillsSection']")) ||
      (/^(skills|technical\s*skills|key\s*skills|add\s*skills)\s*\*?$/i.test(pLow.trim()) || /type\s+to\s+add\s+skills/i.test(combinedLow))
    ) {
      const topSkills = [
        ...(profile?.skills?.programming || []),
        ...(profile?.skills?.aiAndML || []),
        ...(profile?.skills?.webAndCloud || [])
      ].filter(Boolean);
      return topSkills.length > 0 ? topSkills.slice(0, 5) : ["Python", "TypeScript", "React", "Kubernetes", "PyTorch"];
    }
    if (/\blanguage\s+skill(?:\(s\)|s)?\b/i.test(pLow)) {
      return [...new Set([...(profile?.spokenLanguages || []), "English (ENG)", "English"])];
    }
    if (/english\s*(proficiency|fluency|level|skill)|language\s*proficiency/i.test(combinedLow)) {
      return ["Fluent", "Native or Bilingual", "Full Professional Proficiency", "Professional Working", "Advanced", "Yes"];
    }
    if (/currently\s*enrolled.*student|are\s+you\s+currently\s+a\s+(full[- ]time\s+)?student|enrolled\b[^?.]{0,50}\bco-?op\s+program/i.test(combinedLow)) {
      return ["No", "False"];
    }

    return null;
  }

  function resolveDesiredValueForLabel(labelRaw, profile, jobMeta = null) {
    const res = resolveDesiredValueForField(labelRaw, profile, null, jobMeta);
    if (!res || res.skip) return null;
    return res;
  }

  function hasComboboxSelection(comboEl) {
    const wdMulti = comboEl.closest("[data-automation-id='multiSelectContainer'], [data-automation-id*='formField']");
    if (wdMulti?.querySelector("[data-automation-id='selectedItem']")) return true;

    const shell = comboEl.closest(".select-shell, .select__container, .select") || comboEl.closest(".select__control")?.parentElement;
    if (shell) {
      const singleVal = shell.querySelector(".select__single-value, [class*='singleValue']");
      if (singleVal && singleVal.innerText.trim().length > 0) return true;
      const multiVal = shell.querySelector(".select__multi-value, [class*='multiValue']");
      if (multiVal && multiVal.innerText.trim().length > 0) return true;
    }
    if (comboEl.tagName === "INPUT" && (comboEl.value || "").trim().length > 0) {
      return true;
    }
    if (comboEl.tagName === "BUTTON") {
      const txt = (comboEl.innerText || "").trim();
      if (txt && !/^select\b|^please\s+select\b|^choose\b|^none$|^--/i.test(txt)) return true;
    }
    return false;
  }

  function collectComboboxOptions(comboEl, shell) {
    const filterPlaceholders = (els) =>
      els.filter((el) => {
        const txt = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || /^(select\s*one|please\s*select|choose\s*one|--\s*select\s*--)$/i.test(txt)) return false;
        return true;
      });

    // 1. Exact React-Select option ID prefix or aria-controls listbox
    const ctrlId = comboEl.getAttribute("aria-controls") || comboEl.getAttribute("aria-owns");
    if (ctrlId) {
      const lb = document.getElementById(ctrlId);
      if (lb) {
        const opts = filterPlaceholders(
          Array.from(
            lb.querySelectorAll(
              "[role='option'], .select__option, [data-automation-id='promptOption'], [data-automation-id='selectOption'], li"
            )
          )
        );
        if (opts.length > 0) return opts;
      }
    }
    if (comboEl.id) {
      const byIdPrefix = filterPlaceholders(
        Array.from(document.querySelectorAll(`[id^="react-select-${CSS.escape(comboEl.id)}-option-"]`))
      );
      if (byIdPrefix.length > 0) return byIdPrefix;
    }
    if (shell) {
      const localOpts = filterPlaceholders(Array.from(shell.querySelectorAll(".select__option, [role='option']")));
      if (localOpts.length > 0) return localOpts;
    }
    // Fallback to visible listbox options in body portals (including Workday wd-popup portals)
    return filterPlaceholders(
      Array.from(
        document.querySelectorAll(
          ".select__option, [role='option']:not(.iti__country), [data-automation-id='promptOption'], [data-automation-id='selectOption'], [data-uxi-widget-type='selectinputoption'], ul[role='listbox'] li, li[role='menuitem']"
        )
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
    );
  }

  function typeIntoAutocompleteInput(inp, queryText) {
    inp.focus();
    const prev = inp.value;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(inp, "");
    if (inp._valueTracker) inp._valueTracker.setValue(prev);
    inp.dispatchEvent(new Event("input", { bubbles: true }));

    // execCommand('insertText') triggers genuine browser InputEvent + React onInputChange;
    // keydown + keyup triggers custom wrappers (such as Greenhouse Remix candidate-location onKeyUp!)
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, queryText);
    } catch (err) {
  noteIgnoredError("adapters:typeIntoAutocompleteInput", err);
}
    if (!inserted || inp.value !== queryText) {
      const p2 = inp.value;
      if (setter) setter.call(inp, queryText);
      else inp.value = queryText;
      if (inp._valueTracker) inp._valueTracker.setValue(p2);
      inp.dispatchEvent(new InputEvent("input", { bubbles: true, data: queryText, inputType: "insertText" }));
    }
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent("keyup", { key: "a", code: "KeyA", keyCode: 65, bubbles: true }));
  }

  async function fillComboboxControl(comboEl, desiredCandidates, ctx, jobMeta, fillOpenEndedWithAI, profile = null) {
    const shell =
      comboEl.closest(".select-shell, .select__container") ||
      comboEl.closest(".select__control")?.parentElement ||
      comboEl.parentElement;
    const ctrl = shell?.querySelector(".select__control") || comboEl;
    const toggleBtn = shell?.querySelector("button[aria-label='Toggle flyout'], button[class*='toggleButton']");

    try {
      comboEl.scrollIntoView({ block: "nearest" });
    } catch (err) {
  noteIgnoredError("adapters:fillComboboxControl", err);
}

    // Step 1: Open menu cleanly & poll up to 5 ticks for async Workday wd-popup portals
    comboEl.focus();
    if (toggleBtn && comboEl.getAttribute("aria-expanded") !== "true") {
      dispatchRealClick(toggleBtn);
    } else {
      dispatchRealClick(ctrl);
      comboEl.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40, which: 40, bubbles: true })
      );
    }

    let optionEls = [];
    for (let waitTick = 0; waitTick < 5; waitTick++) {
      await sleep(110);
      optionEls = collectComboboxOptions(comboEl, shell);
      if (optionEls.length > 0) break;
      if (waitTick === 1 && comboEl.tagName === "BUTTON") {
        try {
          comboEl.click();
        } catch (err) {
  noteIgnoredError("adapters:fillComboboxControl", err);
}
        comboEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
        );
      }
    }

    // Step 2: If static options appeared, match via deterministic candidates -> AI option picker -> Binary Yes/No fallback
    if (optionEls.length > 0) {
      let candidates = desiredCandidates;
      const optionLabels = optionEls
        .map((o) => (o.innerText || o.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 24);

      if (!candidates && isBinaryYesNoOptionList(optionLabels)) {
        candidates = profileYesNoAnswer(ctx.primaryLabel || ctx.fullLabel, profile || {});
      }

      if (!candidates && fillOpenEndedWithAI && ctx.primaryLabel && optionLabels.length > 0) {
        try {
          const resp = await Promise.race([
            chrome.runtime.sendMessage({
              type: "ANSWER_APPLICATION_QUESTION",
              payload: {
                questionCtx: {
                  label: ctx.primaryLabel,
                  fieldType: "select",
                  options: optionLabels
                },
                jobMeta,
                saveToVault: false
              }
            }),
            sleep(8000).then(() => null)
          ]);
          if (resp?.ok && resp.answer) {
            candidates = [resp.answer];
          }
        } catch (err) {
  noteIgnoredError("adapters:fillComboboxControl", err);
}
      }

      if (!candidates && isBinaryYesNoOptionList(optionLabels)) {
        candidates = resolveBinaryYesNoFallback(ctx.primaryLabel || ctx.fullLabel, profile || {}, jobMeta || null, profile?.savedAnswers || [], comboEl);
      }

      const chosen = findMatchingOptionElement(optionEls, candidates);
      if (chosen) {
        dispatchRealClick(chosen);
        await sleep(80);
        if (comboEl.tagName === "BUTTON" && !hasComboboxSelection(comboEl)) {
          try {
            const innerNode = chosen.querySelector("div, span") || chosen;
            innerNode.click();
            chosen.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
            );
          } catch (err) {
  noteIgnoredError("adapters:fillComboboxControl", err);
}
          await sleep(60);
        }
        highlightFilledElement(comboEl);
        return true;
      }

      // If searchable combobox (e.g. Country list) didn't show target in top virtualized slice, filter by typing
      if (comboEl.tagName === "INPUT" && candidates?.length) {
        typeIntoAutocompleteInput(comboEl, candidates[0]);
        if (comboEl.dataset?.automationId === "searchBox" || comboEl.closest?.("[data-automation-id='multiSelectContainer']")) {
          comboEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
          comboEl.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        }
        await sleep(260);
        optionEls = collectComboboxOptions(comboEl, shell);
        const filteredChosen = findMatchingOptionElement(optionEls, candidates);
        if (filteredChosen) {
          dispatchRealClick(filteredChosen);
          highlightFilledElement(comboEl);
          await sleep(90);
          return true;
        }
      }
    } else if (comboEl.tagName === "INPUT" && desiredCandidates?.length) {
      // Step 3: Async autocomplete combobox (Greenhouse candidate-location, Ashby Location, Workday searchBox/city)
      typeIntoAutocompleteInput(comboEl, desiredCandidates[0]);
      if (comboEl.dataset?.automationId === "searchBox" || comboEl.closest?.("[data-automation-id='multiSelectContainer']")) {
        comboEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        comboEl.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      }
      for (let attempt = 0; attempt < 12; attempt++) {
        await sleep(160);
        optionEls = collectComboboxOptions(comboEl, shell);
        if (optionEls.length > 0) break;
      }
      if (optionEls.length > 0) {
        const chosen = findMatchingOptionElement(optionEls, desiredCandidates) || optionEls[0];
        dispatchRealClick(chosen);
        highlightFilledElement(comboEl);
        await sleep(100);
        return true;
      }
    }

    // Close menu cleanly so no open dropdown covers other fields
    comboEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    return false;
  }

  // Ashby & React custom Yes/No pill buttons (<button class="... yesno / _option_">)
  function fillAshbyYesNoGroups(profile, jobMeta = null) {
    let filled = 0;
    const entries = new Set(
      Array.from(document.querySelectorAll("button[class*='yesno'], button[class*='_option_']"))
        .map((b) =>
          b.closest(".ashby-application-form-field-entry, [class*='fieldEntry'], .field, fieldset, [role='group']")
        )
        .filter(Boolean)
    );
    entries.forEach((entry) => {
      const buttons = Array.from(entry.querySelectorAll("button[class*='yesno'], button[class*='_option_']")).filter(
        (b) => /^(yes|no)$/i.test((b.innerText || "").trim())
      );
      if (buttons.length < 2) return;
      if (
        buttons.some(
          (b) =>
            String(b.className).includes("_active_") ||
            b.classList?.contains("active") ||
            b.getAttribute("aria-pressed") === "true"
        )
      ) {
        return;
      }
      const lblEl = entry.querySelector("label, legend, .ashby-application-form-question-title");
      const primaryLabel = (lblEl?.innerText || "").trim();
      if (!primaryLabel) return;
      const desired = resolveDesiredValueForField(
        { primaryLabel, helperText: "", fullLabel: primaryLabel },
        profile,
        null,
        jobMeta
      );
      if (!desired || desired.skip) return;
      const matchBtn = findMatchingOptionElement(buttons, desired);
      if (matchBtn) {
        dispatchRealClick(matchBtn);
        highlightFilledElement(matchBtn);
        filled++;
      }
    });
    return filled;
  }

  function normalizeFileLabel(name = "") {
    return String(name || "")
      .replace(/\.[a-z0-9]{1,5}$/i, "")
      .replace(/[_\s-]+/g, " ")
      .trim()
      .toLowerCase();
  }

  function fileNameMatchesText(text = "", fileName = "") {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    const n = String(fileName || "").trim();
    if (!t || !n) return false;
    if (t === n || (t.includes(n) && t.length <= n.length + 35)) return true;
    const nt = normalizeFileLabel(t);
    const nn = normalizeFileLabel(n);
    return Boolean(nn.length >= 8 && (nt === nn || (nt.includes(nn) && nt.length <= nn.length + 25)));
  }

  // Ashby shows the file name the moment a file is chosen, then uploads it (a spinner, with
  // "Replace" disabled) and only then adds the remove button. A file counts as attached only once
  // that upload has finished; Submit clicked earlier came back "Missing entry for required field: Resume".
  const ASHBY_FILE_SELECTOR = ".ashby-application-form-input-file";
  function ashbyUploadState(fileInput, fileName = "") {
    const box = fileInput?.closest?.(ASHBY_FILE_SELECTOR) || null;
    if (!box) return null;
    const names = Array.from(
      box.querySelectorAll(".ashby-application-form-input-file-item-name, .ashby-application-form-file-upload-filename"),
      (el) => (el.textContent || "").replace(/\s+/g, " ").trim()
    );
    const shown = names.some((text) => (fileName ? fileNameMatchesText(text, fileName) : text.length > 2));
    const replace = box.querySelector(".ashby-application-form-input-file-dropzone-upload");
    const uploading = Boolean(box.querySelector("svg.loadingSvg, [class*='loadingIcon'], [aria-busy='true'], [role='progressbar']")) || Boolean(replace?.disabled && shown);
    const stored =
      shown &&
      !uploading &&
      Boolean(
        box.querySelector(
          ".ashby-application-form-input-file-item-delete, button[aria-label*='delete' i], button[aria-label*='remove' i], button[title*='delete' i], button[title*='remove' i]"
        )
      );
    return { shown, uploading, stored };
  }

  async function waitForAshbyUpload(fileInput, fileName, timeoutMs = 10000) {
    let state = ashbyUploadState(fileInput, fileName);
    for (let waited = 0; state && !state.stored && waited < timeoutMs; waited += 250) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = ashbyUploadState(fileInput, fileName);
    }
    return Boolean(state?.stored);
  }

  function dispatchDropzoneFallback(fileInput, dt) {
    try {
      const dz =
        fileInput?.closest?.(
          "[data-automation-id='file-upload-drop-zone'], .ashby-application-form-input-file-dropzone, [class*='dropzone' i], .file-upload"
        ) || null;
      if (!dz || typeof DragEvent !== "function") return;
      dz.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
      dz.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      dz.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    } catch (err) {
      noteIgnoredError("adapters:dispatchDropzoneFallback", err);
    }
  }

  async function attachBase64PdfToInput(fileInput, base64, fileName) {
    if (!fileInput || !base64 || !fileName) return false;
    try {
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (bytes.byteLength === 0) return false;
      const file = new File([bytes], fileName, {
        type: "application/pdf",
        lastModified: Date.now()
      });
      const dt = new DataTransfer();
      dt.items.add(file);
      try {
        const nativeFilesSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
        if (nativeFilesSetter) {
          nativeFilesSetter.call(fileInput, dt.files);
        } else {
          fileInput.files = dt.files;
        }
      } catch (_) {
        fileInput.files = dt.files;
      }
      fileInput.dispatchEvent(new Event("input", { bubbles: true }));
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      fileInput.dispatchEvent(new Event("blur", { bubbles: true }));

      if (ashbyUploadState(fileInput, fileName)) {
        // A form that wasn't ready yet ignores the first change: if Ashby neither shows the file
        // nor starts uploading it, choose the file once more and dispatch a dropzone drop fallback.
        let started = false;
        for (let waited = 0; waited < 4000 && !started; waited += 250) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const st = ashbyUploadState(fileInput, fileName);
          started = Boolean(st?.shown || st?.uploading);
        }
        if (!started && fileInput.isConnected) {
          const again = new DataTransfer();
          again.items.add(file);
          try {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set?.call(fileInput, again.files);
          } catch (_) {
            fileInput.files = again.files;
          }
          fileInput.dispatchEvent(new Event("input", { bubbles: true }));
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
          dispatchDropzoneFallback(fileInput, again);
        }
        // The fill step has a time limit, so a slow upload is left running here; the run waits
        // for it before Submit and holds the job if it never finishes (see resumeUploading).
        const stored = await waitForAshbyUpload(fileInput, fileName, 10000);
        const postSt = ashbyUploadState(fileInput, fileName);
        if (stored || postSt?.uploading) {
          try {
            if (fileInput.ownerDocument) fileInput.ownerDocument.__jobifyLastAttachedResumeName = fileName;
          } catch (err) {
            noteIgnoredError("adapters:rememberAttachedResume", err);
          }
        }
        if (stored) highlightFilledElement(fileInput.closest(ASHBY_FILE_SELECTOR) || fileInput);
        return stored || Boolean(postSt?.uploading);
      }

      const attachedFile = fileInput.files?.[0];
      let verified = Boolean(
        attachedFile &&
          attachedFile.name === fileName &&
          Number(attachedFile.size) === bytes.byteLength &&
          bytes.byteLength > 0
      );
      if (!verified) {
        dispatchDropzoneFallback(fileInput, dt);
      }
      // Newer Greenhouse and Ashby forms upload the file at once, then remove or clear the input
      // and show the file name instead. Wait for that name rather than calling the upload failed.
      const ownerDoc = fileInput.ownerDocument || document;
      for (let waited = 0; !verified && waited < 8000; waited += 500) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const docs = collectAccessibleSameOriginDocs(ownerDoc);
        verified =
          Boolean(findShownUploadedFileName(docs, fileName)) ||
          Boolean(detectResumeAttachmentState(ownerDoc, fileName).resumeUploaded);
      }
      if (verified) {
        try {
          ownerDoc.__jobifyLastAttachedResumeName = fileName;
          const wrap = fileInput.closest?.(".file-upload, .application-field, [data-automation-id*='resume' i], .field");
          wrap?.setAttribute?.("data-jobify-resume-attached-name", fileName);
        } catch (err) {
          noteIgnoredError("adapters:markAttachedResume", err);
        }
        highlightFilledElement(fileInput.isConnected ? fileInput.parentElement || fileInput : findShownUploadedFileName(collectAccessibleSameOriginDocs(ownerDoc), fileName));
      }
      return verified;
    } catch (_) {
      return false;
    }
  }

  // The element showing exactly this file name, as upload widgets do once a file is attached.
  // Matching the full generated name (e.g. Name_Company_Resume.pdf) keeps unrelated text out.
  function findShownUploadedFileName(docs, fileName) {
    const name = String(fileName || "").trim();
    if (name.length < 5) return null;
    for (const d of docs) {
      for (const el of queryAllDeep(d, "div, span, p, a, li, strong, b, em, small")) {
        if (el.childElementCount > 3 || el.closest("script, style, template, [hidden], [aria-hidden='true']")) continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (fileNameMatchesText(text, name)) return el;
      }
    }
    return null;
  }

  function detectResumeAttachmentState(doc = document, expectedFileName = "") {
    const targetName = String(expectedFileName || doc?.__jobifyLastAttachedResumeName || "").trim();
    const docs = collectAccessibleSameOriginDocs(doc);
    let hasResumeInput = false;
    let onAshby = false;
    for (const d of docs) {
      const fileInputs = queryAllDeep(d, "input[type='file']").filter(isActionableFileInput);
      const resumeInputs = selectResumeFileInputs(fileInputs).sort((a, b) => {
        const aSys = a?.id === "_systemfield_resume" ? 0 : 1;
        const bSys = b?.id === "_systemfield_resume" ? 0 : 1;
        return aSys - bSys;
      });
      if (resumeInputs.length > 0) {
        hasResumeInput = true;
        for (const fi of resumeInputs) {
          const ashby = ashbyUploadState(fi, targetName);
          if (ashby) {
            // On Ashby the input keeps the file even when the upload never finished; only a
            // finished upload counts.
            if (ashby.stored) return { hasResumeInput: true, resumeUploaded: true, fileName: targetName || "", size: null, onAshby: true };
            if (ashby.uploading || ashby.shown) return { hasResumeInput: true, resumeUploaded: false, fileName: "", size: 0, uploading: Boolean(ashby.uploading), onAshby: true };
            onAshby = true;
            continue;
          }
          const attached = fi.files?.[0];
          const nameMatches = targetName
            ? attached?.name === targetName || fileNameMatchesText(attached?.name || "", targetName)
            : !looksLikeNonResumeUpload(attached?.name || "");
          if (attached && Number(attached.size) > 0 && nameMatches) {
            return { hasResumeInput: true, resumeUploaded: true, fileName: attached.name, size: Number(attached.size) };
          }
        }
      }
      const uploadedBadges = queryAllDeep(
        d,
        "[data-automation-id='file-upload-item-name'], [data-automation-id='file-upload-successful'], [data-automation-id='file-upload-item'], [data-jobify-resume-attached='true'], .uploaded-file-name, .file-upload__filename, .file-upload__file-name, .ashby-application-form-file-upload-filename, .application-question.resume .filename"
      );
      for (const badge of uploadedBadges) {
        const badgeText = (badge.innerText || badge.textContent || "").trim();
        if (badgeText.length <= 2 || looksLikeNonResumeUpload(badgeText)) continue;
        if (targetName && !fileNameMatchesText(badgeText, targetName)) continue;
        const fieldText = (
          badge.closest?.("[data-automation-id*='formField' i], .field, .form-group, fieldset")?.innerText || ""
        ).slice(0, 300);
        if (looksLikeNonResumeUpload(fieldText)) continue;
        return { hasResumeInput, resumeUploaded: true, fileName: badgeText, size: null };
      }
    }
    if (targetName && findShownUploadedFileName(docs, targetName)) {
      return { hasResumeInput, resumeUploaded: true, fileName: targetName, size: null };
    }
    return { hasResumeInput, resumeUploaded: false, fileName: "", size: 0, ...(onAshby ? { onAshby: true } : {}) };
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (isInHiddenAncestor(el)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function queryAllDeep(root = document, selector = "*") {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      try {
        const matches = node.querySelectorAll?.(selector) || [];
        for (const m of matches) out.push(m);
      } catch (err) {
  noteIgnoredError("adapters:visit", err);
}
      try {
        const allNodes = node.querySelectorAll?.("*") || [];
        for (const el of allNodes) {
          // Jobify's own widget lives in a shadow root, where el.closest("#jobify-copilot-host")
          // can't see it, so its controls (e.g. the résumé picker) were read as the employer's form.
          if (el.shadowRoot && el.id !== "jobify-copilot-host") visit(el.shadowRoot);
        }
      } catch (err) {
  noteIgnoredError("adapters:visit", err);
}
    };
    visit(root);
    return out;
  }

  // Detect "Apply as a Guest" / "Continue without signing in" bypass buttons
  function findGuestOrSkipAuthButton(doc = document) {
    const candidates = queryAllDeep(
      doc,
      "[data-jobify-guest-apply], button, a[role='button'], [role='button'], a, input[type='button']"
    ).filter((el) => !el.disabled && isElementVisible(el) && !isHeaderOrNavButton(el) && !el.closest(COOKIE_CONSENT_SELECTOR));

    return (
      candidates.find((el) => {
        if (el.hasAttribute("data-jobify-guest-apply")) return true;
        const txt = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
          .replace(/[→›»↗⟶▶]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (!txt || txt.length > 80) return false;
        return /^(apply\s*as\s*(a\s*)?guest|continue\s*as\s*(a\s*)?guest|continue\s*without\s*(signing\s*in|an?\s*account|login|logging\s*in)|skip\s*(sign\s*in|login)|apply\s*without\s*(signing\s*in|an?\s*account|registering))$/i.test(
          txt
        );
      }) || null
    );
  }

  // Detect SSO-vs-Email auth gate (e.g. Workday [data-automation-id="SignInWithEmailButton"], SmartRecruiters "Continue with email")
  function findEmailAuthChoiceButton(doc = document) {
    const candidates = queryAllDeep(
      doc,
      "[data-automation-id='SignInWithEmailButton'], [data-jobify-signin-email], button, a[role='button'], [role='button'], a"
    ).filter((el) => !el.disabled && isElementVisible(el) && !isHeaderOrNavButton(el) && !el.closest(COOKIE_CONSENT_SELECTOR));

    return (
      candidates.find((el) => {
        if (el.dataset?.automationId === "SignInWithEmailButton" || el.hasAttribute("data-jobify-signin-email")) {
          return true;
        }
        const txt = (el.innerText || el.textContent || el.getAttribute("aria-label") || "")
          .replace(/[→›»↗⟶▶]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        return /^(sign\s*(in|up)\s*(with|using)\s*email|continue\s*(with|using)\s*email|use\s*(my\s*|an?\s*)?email(\s*address|\s*instead)?|log\s*in\s*(with|using)\s*email|register\s*(with|using)\s*email|apply\s*(with|using)\s*email|email\s*(and|&)\s*password|sign\s*in\s*with\s*credentials)$/i.test(
          txt
        );
      }) || null
    );
  }

  // Detect Multi-Provider OAuth / Social Login Chooser Modals & Pages (e.g. Microsoft Careers "Sign in with Google / Microsoft / LinkedIn / Facebook")
  function findSsoProviderChoiceButton(doc = document, preferredEmail = "") {
    if (findApplyModalChoiceButton(doc)) return null;
    if (hasRealCandidateFormFields(doc)) return null;

    const now = Date.now();
    const emailLow = String(preferredEmail || "").toLowerCase();
    const prefersMicrosoft = /@(outlook|hotmail|live|msn|microsoft)\.com$/i.test(emailLow);

    const authDialogs = queryAllDeep(
      doc,
      "[role='dialog'], [aria-modal='true'], dialog[open], .modal, [class*='modal' i], [class*='signin' i], [class*='sign-in' i], [class*='login' i], [class*='auth' i], [data-automation-id*='signIn' i], [data-jobify-sso-modal]"
    ).filter(isElementVisible);

    const pageHeadingsText = queryAllDeep(doc, "h1, h2, h3, h4, [role='heading'], title")
      .map((h) => (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim())
      .join(" | ")
      .slice(0, 800);

    const isPageLevelAuthContext =
      /\/(login|signin|sign-in|auth|oauth|sso|account|candidate-login)\b/i.test(
        `${location.pathname || ""}${location.search || ""}${location.hash || ""}`
      ) ||
      /sign\s*in(\s*to\s*apply|\s*with|\s*to\s*your\s*account)?|choose\s*an?\s*account|select\s*a?\s*sign[-\s]?in|log\s*in\s*to\s*continue|continue\s*with/i.test(
        pageHeadingsText
      );

    const candidates = queryAllDeep(
      doc,
      "[data-jobify-sso-provider], [data-provider], [data-idp], button, a[role='button'], [role='button'], a, input[type='button'], div[tabindex='0']"
    ).filter((el) => {
      if (el.disabled || !isElementVisible(el)) return false;
      if (el.closest("#jobify-copilot-host") || el.closest(COOKIE_CONSENT_SELECTOR)) return false;
      const inAuthModal = authDialogs.some((d) => d.contains(el));
      if (!inAuthModal && (isHeaderOrNavButton(el) || el.closest("footer"))) return false;
      const lastClicked = Number(el.getAttribute?.("data-jobify-sso-clicked-ts") || 0);
      if (lastClicked > 0 && now - lastClicked < 3500) return false;
      // Avoid matching outer container if an inner button/link exists
      if (
        el.tagName === "DIV" &&
        el.querySelector?.("button, a, [role='button']") &&
        !el.hasAttribute("data-jobify-sso-provider")
      ) {
        return false;
      }
      return true;
    });

    const scoredMatches = [];

    for (const el of candidates) {
      const rawTxt = (el.innerText || el.textContent || el.value || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const aria = (el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
      const imgAlt = Array.from(el.querySelectorAll?.("img[alt], svg[aria-label]") || [])
        .map((n) => n.getAttribute("alt") || n.getAttribute("aria-label") || "")
        .join(" ")
        .trim();
      const dataProv = `${el.getAttribute("data-jobify-sso-provider") || ""} ${el.getAttribute("data-provider") || ""} ${el.getAttribute("data-idp") || ""} ${el.getAttribute("data-testid") || ""} ${el.id || ""}`.toLowerCase();
      const combined = `${rawTxt} ${aria} ${imgAlt}`.replace(/\s+/g, " ").trim();

      if (!combined && !dataProv) continue;
      if (combined.length > 95) continue;
      if (/share\s*(on|with|this)|follow\s*us|tweet|post\s*(on|to)|visit\s*our|privacy|terms|cookie|help|support|cancel|close/i.test(combined)) {
        continue;
      }

      const inAuthContainer =
        authDialogs.some((d) => d.contains(el)) ||
        Boolean(
          el.closest(
            "[class*='signin' i], [class*='sign-in' i], [class*='login' i], [class*='auth' i], [class*='sso' i], [id*='signin' i], [id*='login' i], [data-jobify-sso-modal]"
          )
        ) ||
        isPageLevelAuthContext;

      const explicitVerbMatch =
        /\b(sign\s*(in|up)|log\s*in|continue|connect|authenticate|access)\s*(with|using)\s*(google|microsoft|linkedin|github|apple|facebook|personal\s+account)\b/i.test(
          combined
        ) || Boolean(el.getAttribute("data-jobify-sso-provider"));

      if (!explicitVerbMatch && !inAuthContainer) continue;

      let provider = null;
      if (
        /\bgoogle\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*google|google(\s*(account|sign\s*in|login))?)$/i.test(
          rawTxt || aria || imgAlt
        ) ||
        (inAuthContainer && /\b(sign\s*(in|up)|continue|log\s*in)?\s*(with\s*)?google\b/i.test(combined))
      ) {
        provider = "google";
      } else if (
        /\bmicrosoft\b|\bmsa\b|\baad\b|\bentra\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*microsoft(\s*(personal\s*)?account)?|microsoft(\s*(personal\s*)?(account|sign\s*in|login))?|personal\s*microsoft\s*account)$/i.test(
          rawTxt || aria || imgAlt
        ) ||
        (inAuthContainer && /\b(sign\s*(in|up)|continue|log\s*in)?\s*(with\s*)?microsoft(\s+personal)?(\s+account)?\b/i.test(combined))
      ) {
        provider = "microsoft";
      } else if (
        /\blinkedin\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*linkedin|linkedin(\s*(account|sign\s*in|login))?)$/i.test(
          rawTxt || aria || imgAlt
        ) ||
        (inAuthContainer && /\b(sign\s*(in|up)|continue|log\s*in)\s*(with\s*)?linkedin\b/i.test(combined))
      ) {
        provider = "linkedin";
      } else if (
        /\bgithub\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*github|github)$/i.test(rawTxt || aria || imgAlt)
      ) {
        provider = "github";
      } else if (
        /\bapple\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*apple|sign\s*in\s*with\s*apple|apple)$/i.test(
          rawTxt || aria || imgAlt
        )
      ) {
        provider = "apple";
      } else if (
        /\bfacebook\b/i.test(dataProv) ||
        /^((sign\s*(in|up)|log\s*in|continue|connect|authenticate)\s*(with|using)\s*facebook|facebook)$/i.test(
          rawTxt || aria || imgAlt
        )
      ) {
        provider = "facebook";
      }

      if (!provider) continue;

      let score = 50;
      if (provider === "google") score = prefersMicrosoft ? 95 : 115;
      else if (provider === "microsoft") score = prefersMicrosoft ? 115 : 90;
      else if (provider === "linkedin") score = 75;
      else if (provider === "github") score = 65;
      else if (provider === "apple") score = 55;
      else if (provider === "facebook") score = 45;

      if (explicitVerbMatch) score += 10;

      scoredMatches.push({ element: el, provider, score, label: rawTxt || aria || provider });
    }

    if (scoredMatches.length === 0) return null;
    scoredMatches.sort((a, b) => b.score - a.score);
    return scoredMatches[0];
  }

  // Detect when current screen or popup is an OAuth / Identity Provider screen (Google Accounts, Microsoft Live/Entra, Okta, Auth0, or embedded OAuth chooser)
  function isOAuthProviderScreen(doc = document) {
    const host = (location.hostname || "").toLowerCase();
    const href = (location.href || "").toLowerCase();
    if (
      /(^|\.)(accounts\.google\.com|login\.live\.com|login\.microsoftonline\.com|b2clogin\.com|appleid\.apple\.com|auth0\.com|okta\.com|onelogin\.com)$/i.test(
        host
      ) ||
      /linkedin\.com\/(uas\/)?oauth|github\.com\/login\/oauth/i.test(href)
    ) {
      return true;
    }

    if (
      doc.querySelector(
        "[data-jobify-oauth-screen], [data-jobify-oauth-account], [data-identifier*='@'], [data-email*='@'], input#identifierId, #identifierNext, #passwordNext, #submit_approve_access, #tilesHolder, input[name='loginfmt'], #idSIButton9"
      )
    ) {
      return true;
    }

    const headings = queryAllDeep(doc, "h1, h2, h3, [role='heading'], [class*='heading' i], [class*='title' i]")
      .filter(isElementVisible)
      .map((h) => (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim())
      .join(" | ");

    if (
      /choose\s+an?\s+account(\s+to\s+continue)?|pick\s+an?\s+account|sign\s+in\s+with\s+google|sign\s+in\s+to\s+your\s+microsoft\s+account|wants\s+to\s+access\s+your\s+google\s+account|continue\s+to\s+microsoft\s+careers/i.test(
        headings
      )
    ) {
      return true;
    }

    return false;
  }

  // Identity-provider screens (Google, Microsoft, Apple, Okta... account chooser, password, "Allow").
  // Signing in there, choosing an account and granting an app access to it are the user's own
  // decisions: Jobify types nothing, clicks nothing and pauses the run as Needs You.
  function performOAuthProviderStep() {
    return {
      handled: false,
      filled: 0,
      needsIdentityProviderSignIn: true,
      host: location.hostname
    };
  }

  // Detect Email-First 2-Step Auth Screen (Email -> Continue -> Password/OTP/CreateAccount, used on iCIMS, Eightfold, SuccessFactors, Phenom, Oracle)
  function detectEmailFirstAuthStep(doc = document) {
    const pwVisible = queryAllDeep(doc, "input[type='password']").filter(isVisibleAndEditable);
    if (pwVisible.length > 0) return null;
    if (queryAllDeep(doc, "input[type='file']").some(isActionableFileInput)) return null;
    if (hasDirectApplicationResumeOrSections(doc)) return null;

    const allEditable = queryAllDeep(doc, "input, select, textarea").filter((el) => {
      if (!isVisibleAndEditable(el)) return false;
      if (el.type === "checkbox" || el.type === "radio" || el.type === "hidden" || el.type === "submit" || el.type === "button") {
        return false;
      }
      return true;
    });
    if (allEditable.length === 0 || allEditable.length > 4) return null;

    const emailInput = allEditable.find((el) => {
      const ctx = getFieldContext(el);
      const sig = `${el.type || ""} ${el.name || ""} ${el.id || ""} ${el.autocomplete || ""} ${el.placeholder || ""} ${el.dataset?.automationId || ""} ${ctx.fullLabel || ""}`;
      return /email|e-mail|username|user\s*id/i.test(sig) && !isComboboxInput(el);
    });
    if (!emailInput) return null;

    // Reject if the remaining fields look like a quick-apply candidate form (e.g. Resume/LinkedIn/Salary/Work Auth)
    const nonEmailHasAppQuestions = allEditable.some((el) => {
      if (el === emailInput) return false;
      const ctx = getFieldContext(el);
      const sig = `${el.name || ""} ${el.id || ""} ${ctx.fullLabel || ""}`;
      return /linkedin|portfolio|salary|compensation|years\s+of\s+experience|work\s+authoriz|sponsorship|cover\s+letter/i.test(sig);
    });
    if (nonEmailHasAppQuestions) return null;

    const headingsText = queryAllDeep(
      doc,
      "h1, h2, h3, h4, legend, [role='heading'], [id*='auth' i], [class*='login' i], [class*='signin' i], [class*='auth' i], form p, main p, label"
    )
      .filter(isElementVisible)
      .map((h) => (h.innerText || h.textContent || "").trim())
      .join(" ")
      .slice(0, 1100);
    const docUrl = String(doc.location?.href || location.href || "");
    const urlAuthHint = /login|signin|sign-in|register|signup|sign-up|auth|account|candidate|icims|oraclecloud|eightfold|successfactors|ultipro|taleo/i.test(
      docUrl
    );
    const hasGdprControl = detectGdprConsentRequirement(doc).required;
    if (
      !urlAuthHint &&
      !hasGdprControl &&
      !/sign\s*in|log\s*in|returning\s*candidate|create\s*(an?\s*)?account|register|sign\s*up|candidate\s*(login|portal)|enter\s*your\s*email|verify\s*your\s*email|welcome\s*back|start\s*your\s*application|continue\s*with\s*(your\s*)?email|apply\s*now|general\s+data\s+protection|\bgdpr\b/i.test(
        headingsText
      )
    ) {
      return null;
    }

    const continueBtn = queryAllDeep(
      doc,
      "button[type='submit'], input[type='submit'], button, [role='button'], a[role='button'], input[type='button']"
    )
      .filter((b) => !isButtonDisabledState(b) && isElementVisible(b) && !isHeaderOrNavButton(b) && !b.closest("#jobify-copilot-host"))
      .find((b) => {
        const t = (b.innerText || b.value || b.getAttribute("aria-label") || "")
          .replace(/[→›»↗⟶▶]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        return (
          /^(continue(\s*with\s*email)?|next|enter|sign\s*in|log\s*in|proceed|submit|send\s*(verification\s*|security\s*)?(code|pin)|verify(\s*email)?|get\s*started|start(\s*application)?|register|sign\s*up|check\s*email)$/i.test(
            t
          ) && !/with\s+(google|linkedin|apple|microsoft|facebook|indeed)/i.test(t)
        );
      });

    return continueBtn ? { emailInput, continueBtn, extraInputs: allEditable.filter((e) => e !== emailInput) } : null;
  }

  // Detect "Verify your email address / Click activation link in email" banner (e.g. Workday / iCIMS / SmartRecruiters post-signup email verification)
  function detectEmailVerificationBanner(doc = document) {
    if (detectOtpChallenge(doc).detected) return false;
    const containers = Array.from(
      doc.querySelectorAll(
        "[data-automation-id='signInContent'], [data-automation-id='errorMessage'], [data-jobify-verify-email-banner], [role='alert'], [role='status'], main, .card, form, body"
      )
    ).filter(isElementVisible);
    for (const c of containers) {
      if (c.hasAttribute("data-jobify-verify-email-banner")) return true;
      const t = (c.innerText || c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 1200);
      if (
        /verify\s+your\s+(email|account)|verification\s+(email|link)\s+(has\s+been\s+|was\s+)?sent|check\s+your\s+(email|inbox)\s+to\s+(verify|activate|complete|confirm)|click\s+the\s+(verification\s+|activation\s+)?link\s+in\s+(the|your)\s+email|account\s+has\s+not\s+been\s+(verified|activated)|sent\s+an?\s+(verification|activation|confirmation)\s+(email|link)|activate\s+your\s+account\s+by\s+clicking|awaiting\s+email\s+verification/i.test(
          t
        )
      ) {
        return true;
      }
    }
    return false;
  }

  function hasDirectApplicationResumeOrSections(doc = document) {
    if (Array.from(doc.querySelectorAll("input[type='file']")).some(isActionableFileInput)) {
      return true;
    }
    if (
      doc.querySelector(
        "[data-automation-id^='workExperience-'], [data-automation-id^='education-'], [data-jobify-exp-index], [data-jobify-edu-index], #application_form, #grnhse_app, [class*='ashby-application-form']"
      )
    ) {
      return true;
    }
    return false;
  }

  // Human-like analyzer: determines whether the current auth page is asking to CREATE AN ACCOUNT ("create") vs. SIGN IN ("signin")
  function analyzeAuthPageMode(doc = document) {
    const pwInputs = queryAllDeep(doc, "input[type='password']").filter(isVisibleAndEditable);
    const pwCount = pwInputs.length;

    // 1. Check if there are registration-only personal fields (First Name, Last Name, Full Name, Confirm Email) alongside password
    const visibleTextInputs = queryAllDeep(
      doc,
      "input:not([type='password']):not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='submit']):not([type='button']), select"
    ).filter((el) => isVisibleAndEditable(el) && !isComboboxInput(el));
    let hasRegistrationProfileFields = false;
    let emailFieldCount = 0;
    for (const inp of visibleTextInputs) {
      const ctx = getFieldContext(inp);
      const sig = `${inp.name || ""} ${inp.id || ""} ${inp.autocomplete || ""} ${inp.placeholder || ""} ${inp.dataset?.automationId || ""} ${ctx.fullLabel || ""}`.toLowerCase();
      if (/email/i.test(sig)) emailFieldCount++;
      if (
        /first[_-\s]?name|last[_-\s]?name|given[_-\s]?name|family[_-\s]?name|full[_-\s]?name|confirm[_-\s]?email|re[-_]?type[_-\s]?email|re[-_]?enter[_-\s]?email|verify[_-\s]?email|phone|mobile/i.test(
          sig
        )
      ) {
        hasRegistrationProfileFields = true;
      }
    }
    if (emailFieldCount >= 2) {
      hasRegistrationProfileFields = true;
    }

    // 2. Inspect active headings, legends, and selected tabs
    const headingsText = queryAllDeep(
      doc,
      "[data-automation-id='signInContent'] h1, [data-automation-id='signInContent'] h2, [data-automation-id='signInContent'] h3, form h1, form h2, form h3, form legend, [role='tab'][aria-selected='true'], .tab.active, .nav-link.active, h1, h2, h3"
    )
      .filter(isElementVisible)
      .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
      .join(" | ");

    const headingSaysCreate =
      /create\s*(an?\s*|your\s*|my\s*|new\s*|candidate\s*)?(account|profile)|sign\s*up|register(\s+account|\s+now)?|new\s*(user|candidate|applicant)\s*registration/i.test(
        headingsText
      ) && !/^(sign\s*in|log\s*in|candidate\s*login|welcome\s*back)\b/i.test(headingsText);

    // 3. Inspect visible submit button text inside the auth container
    const submitBtns = queryAllDeep(
      doc,
      "[data-jobify-auth-submit], [data-automation-id*='createAccountSubmit' i], [data-automation-id*='signInSubmit' i], button[type='submit'], input[type='submit'], form button"
    ).filter((b) => isElementVisible(b) && !isHeaderOrNavButton(b));

    const hasExplicitCreateSubmitBtn = submitBtns.some((b) => {
      const autoId = b.dataset?.automationId || "";
      if (/createAccountSubmit/i.test(autoId)) return true;
      if (/^(createAccountLink|signInLink)$/i.test(autoId)) return false;
      if (b.hasAttribute("data-jobify-switch-signup") || b.hasAttribute("data-jobify-switch-signin")) return false;
      const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      return /^(create\s*(an?\s*|your\s*|my\s*|new\s*|candidate\s*)?(account|profile)|sign\s*up(\s*now)?|register(\s*(now|account))?|complete\s*registration)$/i.test(
        txt
      );
    });

    const hasExplicitSignInSubmitBtn = submitBtns.some((b) => {
      const autoId = b.dataset?.automationId || "";
      if (/signInSubmit/i.test(autoId)) return true;
      if (/^(createAccountLink|signInLink)$/i.test(autoId)) return false;
      if (b.hasAttribute("data-jobify-switch-signup") || b.hasAttribute("data-jobify-switch-signin")) return false;
      const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      return /^(sign\s*in|log\s*in|login)$/i.test(txt);
    });

    const isCreateMode =
      pwCount >= 2 ||
      (pwCount >= 1 && hasRegistrationProfileFields) ||
      (pwCount >= 1 && hasExplicitCreateSubmitBtn && !hasExplicitSignInSubmitBtn) ||
      (pwCount >= 1 && headingSaysCreate && !hasExplicitSignInSubmitBtn);

    return {
      mode: isCreateMode ? "create" : "signin",
      isCreateMode,
      pwCount,
      hasRegistrationProfileFields,
      hasExplicitCreateSubmitBtn,
      hasExplicitSignInSubmitBtn
    };
  }

  // The saved password may only be typed on hosts the service worker lists as trusted
  // (known ATS hosts, sites the user approved, per-site passwords) or on this machine.
  // Never on identity-provider sign-in hosts (Google, Microsoft, Apple, Okta...).
  // Fails closed when the trust lists are missing.
  function isPasswordTrustedHere(credentials, host = location.hostname) {
    const h = String(host || "").toLowerCase().trim();
    if (location.protocol === "chrome-extension:") return true;
    if (!h) return false;
    if (h === "127.0.0.1" || h === "localhost" || h.endsWith(".localhost")) return true;
    const matches = (list) =>
      (Array.isArray(list) ? list : []).some((s) => {
        const key = String(s || "").toLowerCase();
        return key && (h === key || h.endsWith(`.${key}`));
      });
    const trust = credentials?.passwordTrust || {};
    if (!Array.isArray(trust.blockedSuffixes) || matches(trust.blockedSuffixes)) return false;
    return (
      matches(trust.suffixes) ||
      matches(trust.approvedHosts) ||
      matches(Object.keys(credentials?.domainPasswords || {}))
    );
  }

  function resolvePortalPasswordForHost(credentials, host = location.hostname) {
    if (!isPasswordTrustedHere(credentials, host)) return "";
    const cleanHost = String(host || "").toLowerCase().trim();
    const map = credentials?.domainPasswords;
    if (cleanHost && map && typeof map === "object") {
      if (map[cleanHost]) return String(map[cleanHost]);
      const parentKey = Object.keys(map).find((k) => cleanHost.endsWith(`.${k.toLowerCase()}`));
      if (parentKey && map[parentKey]) return String(map[parentKey]);
    }
    return String(credentials?.portalPassword || "");
  }

  // Deterministic compliant fallback password synthesizer when a strict portal rejects default symbol/length rules
  function buildCompliantDomainPassword(errText = "", host = location.hostname) {
    const cleanHost = String(host || "portal").replace(/[^a-z0-9]/gi, "");
    const tag = (cleanHost.slice(0, 3) || "Prt").replace(/^./, (c) => c.toUpperCase());
    const disallowSpecial = /no\s+special|alphanumeric\s+only|only\s+letters\s+and\s+numbers/i.test(errText);
    const max12 = /max(imum)?\s*(of\s*)?(10|11|12)\b|between\s+\d+\s+and\s+(10|11|12)\b|8[-\s]*12\s*character/i.test(errText);
    if (disallowSpecial) {
      return max12 ? `Jb9${tag}Qx47m` : `Jb9${tag}Qx47mKp29z`;
    }
    // Uses '@' (universally accepted across Workday, Taleo, SuccessFactors, iCIMS, Oracle, UKG), 16 chars, upper, lower, digits, zero name/email substrings
    return max12 ? `Jb9@${tag}Qx4m` : `Jb9@${tag}Qx47mKp2z`;
  }

  // Sharp Portal Login & Full Account Creation Filler:
  // Fills Email (+ Confirm Email), Password (+ Confirm/Verify Password), ALL Personal/Registration Fields (First/Last Name, Phone, Country, State, City, Zip, etc.),
  // expands/scrolls Terms boxes, accepts Privacy Modals, and checks all Consent/Terms checkboxes!
  async function autofillPortalAuth(credentials, profile = null, passwordOverride = null) {
    lastKnownPersonal = profile?.personal || lastKnownPersonal;
    await refreshConsentConfirmations();
    // Never auto-accept GDPR personal-data processing consent without explicit user action
    if (detectGdprConsentRequirement(document).required) {
      return { filled: 0, passwordFieldsFilled: 0, isCreateMode: false, needsGdprConsentApproval: true };
    }

    const activePassword = isPasswordTrustedHere(credentials)
      ? String(passwordOverride || resolvePortalPasswordForHost(credentials)).trim()
      : "";
    if (!credentials?.portalEmail) {
      return { filled: 0, passwordFieldsFilled: 0, isCreateMode: false };
    }
    let filled = 0;
    let passwordFieldsFilled = 0;

    // 0. Sanitize any bot-trap honeypots (e.g. Workday data-automation-id="beecatcher") if accidentally pre-populated
    const allRawInputs = queryAllDeep(document, "input");
    for (const rawInp of allRawInputs) {
      if (rawInp.type === "text" && rawInp.value && isTrapOrSystemInput(rawInp)) {
        const rawIdent = `${rawInp.dataset?.automationId || ""} ${rawInp.name || ""} ${rawInp.id || ""}`;
        if (/beecatcher|honeypot|_gotcha|bot[-_]?field|trap/i.test(rawIdent)) {
          try {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
            if (desc?.set) desc.set.call(rawInp, "");
            else rawInp.value = "";
            rawInp.dispatchEvent(new Event("input", { bubbles: true }));
          } catch (err) {
  noteIgnoredError("adapters:autofillPortalAuth", err);
}
        }
      }
    }

    const effectiveProfile = profile?.personal
      ? profile
      : {
          personal: {
            email: credentials?.portalEmail || ""
          },
          workAuthAndEEO: {}
        };

    // 1. Fill all Email / Confirm Email / Username inputs
    const allVisibleInputs = queryAllDeep(document, "input, select, textarea").filter(
      (el) => isVisibleAndEditable(el) && !isComboboxInput(el)
    );

    const handledEls = new WeakSet();

    for (const el of allVisibleInputs) {
      if (el.type === "password" || el.type === "checkbox" || el.type === "radio" || el.type === "file") continue;
      const ctx = getFieldContext(el);
      const sig = `${el.type || ""} ${el.name || ""} ${el.id || ""} ${el.autocomplete || ""} ${el.placeholder || ""} ${el.dataset?.automationId || ""} ${ctx.fullLabel || ""}`;
      if (/email|e-mail|username|user[_-\s]?id|login[_-\s]?id/i.test(sig) && !/phone|first|last|given|family|city|state|zip|postal/i.test(sig)) {
        const disallowsAt =
          /username|user[_-\s]?id/i.test(sig) &&
          !/email/i.test(sig) &&
          ((el.pattern && !el.pattern.includes("@")) || /without\s*@|no\s*@|alphanumeric/i.test(sig));
        const valToUse = disallowsAt
          ? credentials.portalEmail.split("@")[0].replace(/[^a-zA-Z0-9._-]/g, "")
          : credentials.portalEmail;
        if (setNativeValue(el, valToUse)) {
          filled++;
          handledEls.add(el);
        }
      }
    }

    // 2. Fill primary Password + any Verify / Confirm / Repeat Password inputs
    if (activePassword) {
      const pwInputs = queryAllDeep(
        document,
        "input[type='password'], input[data-automation-id*='password' i], input[name*='verify_password' i], input[name*='confirm_password' i], input[name*='retype_password' i], input[id*='verifyPassword' i], input[id*='confirmPassword' i], input[id*='retypePassword' i]"
      ).filter(isVisibleAndEditable);

      for (const pw of pwInputs) {
        if (setNativeValue(pw, activePassword)) {
          filled++;
          passwordFieldsFilled++;
          handledEls.add(pw);
        }
      }
    }

    const modeInfo = analyzeAuthPageMode(document);

    // 3. Fill ALL other registration fields on the page (First Name, Last Name, Full Name, Phone, Country, State, City, Zip, Security Question, etc.)
    // Only skip if a full multi-section job application with Resume Upload is inline below (handled by runFullAutofill)
    if (!hasDirectApplicationResumeOrSections(document)) {
      // 3a. Fill any custom comboboxes on the registration page (e.g. Country, State, Phone Country Code, How did you hear)
      const authCombos = queryAllDeep(
        document,
        "input[role='combobox'], button[aria-haspopup='listbox'], button[aria-haspopup='true'], [role='combobox']"
      ).filter((el) => {
        if (isTrapOrSystemInput(el) || isInHiddenAncestor(el) || el.disabled) return false;
        if (el.tagName !== "INPUT" && el.querySelector?.("input[role='combobox']")) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (const combo of authCombos) {
        if (hasComboboxSelection(combo)) continue;
        const ctx = getFieldContext(combo);
        const resolved = resolveDesiredValueForField(ctx, effectiveProfile, combo, null);
        if (resolved && !resolved.skip) {
          const ok = await fillComboboxControl(combo, resolved, ctx, null, false);
          if (ok) filled++;
        }
      }

      // 3b. Fill standard <input> and <select> fields on the registration page
      for (const el of allVisibleInputs) {
        if (handledEls.has(el)) continue;
        if (el.type === "password" || el.type === "checkbox" || el.type === "radio" || el.type === "file") continue;
        if (el.getAttribute("maxlength") === "1" || el.dataset?.otpBox === "true" || el.autocomplete === "one-time-code") continue;
        const ctx = getFieldContext(el);
        const fieldSig = `${el.name || ""} ${el.id || ""} ${ctx.fullLabel || ""}`;
        // Guard against disguised website/URL honeypots on standalone login/registration screens unless explicitly required
        if (/\b(website|homepage|blog|github|portfolio)\b/i.test(fieldSig) && !isFieldRequired(el, ctx)) {
          continue;
        }
        const desired = resolveDesiredValueForField(ctx, effectiveProfile, el, null);
        if (!desired || desired.skip) continue;
        if (el.tagName === "SELECT") {
          if (selectBestOption(el, desired)) {
            filled++;
            handledEls.add(el);
          }
        } else if (setNativeValue(el, desired[0])) {
          filled++;
          handledEls.add(el);
        }
      }
    }

    // 4. Expand "Read More" / Scrollable Terms containers (privacy Accept dialogs are left for the user)
    const expandBtns = Array.from(
      document.querySelectorAll("[data-automation-id='createAccountExpandButton'], button, a[role='button'], [role='button']")
    ).filter((b) => isElementVisible(b) && /^(read\s*more|view\s*terms|expand(\s*terms)?|show\s*terms)$/i.test((b.innerText || "").trim()));
    for (const eb of expandBtns) {
      clickElementAndInner(eb, { bypassCooldown: true });
      await sleep(100);
    }

    const scrollableTerms = Array.from(
      document.querySelectorAll("[data-automation-id='signInContent'] div, form div, [role='dialog'] div")
    ).filter((d) => {
      if (!isElementVisible(d)) return false;
      return d.scrollHeight > d.clientHeight + 30 && d.clientHeight >= 60 && d.clientHeight <= 420;
    });
    for (const box of scrollableTerms) {
      try {
        box.scrollTop = box.scrollHeight;
        box.dispatchEvent(new Event("scroll", { bubbles: true }));
      } catch (err) {
  noteIgnoredError("adapters:module", err);
}
    }

    // 5. Check all Terms / Privacy / Consent / Account Creation Checkboxes (both native <input type="checkbox"> and custom [role="checkbox"])
    const checkboxes = queryAllDeep(document, "input[type='checkbox']").filter(
      (cb) => !cb.disabled && !isTrapOrSystemInput(cb) && !isInHiddenAncestor(cb)
    );

    for (const cb of checkboxes) {
      const ctx = getFieldContext(cb);
      const optTxt = `${getChoiceOptionLabel(cb)} ${ctx.fullLabel} ${cb.dataset?.automationId || ""} ${cb.name || ""} ${cb.id || ""}`;
      if (NEGATIVE_CHECKBOX_REGEX.test(optTxt) || /remember\s*me|keep\s*me\s*signed|show\s*password/i.test(optTxt)) {
        continue;
      }
      if (!mayAutoCheckControl(cb, optTxt)) continue;
      if (
        !isCheckboxOrRadioChecked(cb) &&
        (cb.hasAttribute("data-jobify-auth-consent") ||
          cb.dataset?.automationId === "createAccountCheckbox" ||
          isFieldRequired(cb, ctx) ||
          /agree|terms|privacy|create|consent|accept|acknowledge|policy|18\s*years|age|authorize|confirm|statement/i.test(optTxt))
      ) {
        clickCheckboxOrRadioReliably(cb);
        if (isCheckboxOrRadioChecked(cb)) {
          filled++;
        }
      }
    }

    const ariaAuthCheckboxes = queryAllDeep(document, "[role='checkbox'], [role='switch']").filter(
      (cb) => isElementVisible(cb) && cb.getAttribute("aria-disabled") !== "true"
    );
    for (const acb of ariaAuthCheckboxes) {
      if (isCustomOptionSelected(acb)) continue;
      const ctx = getFieldContext(acb);
      const optTxt = `${getChoiceOptionLabel(acb)} ${ctx.fullLabel} ${acb.dataset?.automationId || ""}`;
      if (NEGATIVE_CHECKBOX_REGEX.test(optTxt) || /remember\s*me|keep\s*me\s*signed|show\s*password/i.test(optTxt)) continue;
      if (!mayAutoCheckControl(acb, optTxt)) continue;
      if (
        isFieldRequired(acb, ctx) ||
        /agree|terms|privacy|create|consent|accept|acknowledge|policy|18\s*years|age|authorize|confirm|statement/i.test(optTxt)
      ) {
        dispatchRealClick(acb);
        filled++;
      }
    }

    return {
      filled,
      passwordFieldsFilled,
      isCreateMode: modeInfo.isCreateMode || passwordFieldsFilled >= 2
    };
  }

  function findAuthSubmitButton(preferCreateAccount = false, doc = document) {
    // 1. Workday click_filter overlay sits beside signInSubmitButton / createAccountSubmitButton
    const wdClickFilters = Array.from(
      doc.querySelectorAll(
        "[data-automation-id='signInContent'] [data-automation-id='click_filter'], [data-automation-id='noCaptchaWrapper'] [data-automation-id='click_filter'], form [data-automation-id='click_filter'], [data-jobify-click-filter='true']"
      )
    ).filter((cf) => {
      if (isInHiddenAncestor(cf)) return false;
      const cs = window.getComputedStyle(cf);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = cf.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (wdClickFilters.length > 0) {
      const preferredCf = wdClickFilters.find((cf) => {
        const aria = (cf.getAttribute("aria-label") || "").toLowerCase();
        const sibBtn = cf.parentElement?.querySelector("button[data-automation-id]");
        const sibId = (sibBtn?.dataset?.automationId || "").toLowerCase();
        return preferCreateAccount
          ? aria.includes("create") || sibId.includes("createaccount")
          : aria.includes("submit") || aria.includes("sign in") || sibId.includes("signin");
      });
      return preferredCf || wdClickFilters[0];
    }

    // 2. Standard Auth Submit Buttons across standard DOM & Shadow DOM (excluding top-navbar Sign In traps & switch links!)
    const candidates = queryAllDeep(
      doc,
      "[data-jobify-auth-submit], [data-automation-id*='createAccountSubmit' i], [data-automation-id*='signInSubmit' i], button[type='submit'], input[type='submit'], button, [role='button'], a[role='button'], input[type='button']"
    ).filter((b) => {
      if (isButtonDisabledState(b) || !isElementVisible(b)) return false;
      if (isHeaderOrNavButton(b)) return false;
      if (b.closest("#jobify-copilot-host") || b.closest(COOKIE_CONSENT_SELECTOR)) return false;
      const autoId = b.dataset?.automationId || "";
      if (/^(createAccountLink|signInLink|forgotPasswordLink|createAccountExpandButton)$/i.test(autoId)) return false;
      if (b.hasAttribute("data-jobify-switch-signup") || b.hasAttribute("data-jobify-switch-signin")) return false;
      const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (/with\s+(google|apple|linkedin|microsoft|facebook|sso|github|indeed)/i.test(txt)) return false;
      if (/^(forgot|reset|cancel|back|clear|show\s*password|hide\s*password|read\s*more|privacy|terms)$/i.test(txt)) return false;
      return true;
    });

    const createPattern =
      /^(create\s*(an?\s*|your\s*|my\s*|new\s*|candidate\s*)?(account|profile)|sign\s*up(\s*(now|and\s*continue|&\s*apply|for\s*account))?|register(\s*(now|account|and\s*continue|&\s*apply))?|complete\s*(registration|sign\s*up)|join(\s*now)?|get\s*started|continue|verify|next|submit|save\s*(&|and)\s*continue)$/i;
    const signInPattern =
      /^(sign\s*in(\s*(and\s*continue|&\s*apply|to\s*apply))?|log\s*in(\s*(and\s*continue|&\s*apply|to\s*apply))?|login|submit|continue|next|proceed|verify|enter)$/i;

    // Pass 1: Strict match for preferred mode (Create Account vs Sign In)
    for (const b of candidates) {
      const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const autoId = b.dataset?.automationId || "";
      if (
        b.hasAttribute("data-jobify-auth-submit") ||
        (preferCreateAccount && /createAccountSubmit/i.test(autoId)) ||
        (!preferCreateAccount && /signInSubmit/i.test(autoId)) ||
        (preferCreateAccount ? createPattern.test(txt) : signInPattern.test(txt))
      ) {
        return b;
      }
    }

    // Pass 2: Fallback to any valid auth submit button inside the form
    for (const b of candidates) {
      const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (createPattern.test(txt) || signInPattern.test(txt)) {
        return b;
      }
      if ((b.type === "submit" || b.getAttribute("type") === "submit") && b.closest("form")) {
        return b;
      }
    }
    return null;
  }

  function findCreateAccountSwitchLink(doc = document) {
    // 1. Explicit automation IDs or href patterns
    const explicit = queryAllDeep(
      doc,
      "[data-automation-id='createAccountLink'], [data-uxi-element-id*='createAccount' i], [data-jobify-switch-signup]"
    ).find((el) => isElementVisible(el) && !el.disabled);
    if (explicit) return explicit;

    const els = queryAllDeep(
      doc,
      "button, a, [role='button'], [role='tab'], [role='link'], span[class*='link' i], div[class*='link' i], label[role='tab']"
    ).filter(
      (el) =>
        isElementVisible(el) &&
        !isHeaderOrNavButton(el) &&
        !el.closest("#jobify-copilot-host") &&
        !el.hasAttribute("data-jobify-auth-submit") &&
        !/createAccountSubmit|signInSubmit/i.test(el.dataset?.automationId || "")
    );

    // 2. Direct text match on link / button / tab
    const directMatch = els.find((el) => {
      const txt = (el.innerText || el.textContent || el.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!txt || txt.length > 95) return false;
      if (/with\s+(google|apple|linkedin|microsoft|facebook|indeed)/i.test(txt)) return false;
      return /(create\s*(an?\s*|your\s*|my\s*|new\s*|candidate\s*)?(account|profile)|sign\s*up(\s*(now|here|today|for\s*an?\s*account))?|\bregister(\s*(now|here|today|an?\s*account))?\b|new\s*(user|candidate|applicant|member)\b|don'?t\s*have\s*an?\s*account|not\s*registered|need\s*an?\s*account|first\s*time\s*(user|here|applying))/i.test(
        txt
      );
    });
    if (directMatch) return directMatch;

    // 3. Contextual parent match (e.g. <p>Don't have an account? <a href="/register">Click here / Create one</a></p>)
    const contextMatch = els.find((el) => {
      if (el.tagName !== "A" && el.tagName !== "BUTTON" && el.getAttribute("role") !== "button") return false;
      const parentTxt = (el.parentElement?.innerText || "").replace(/\s+/g, " ").trim();
      if (parentTxt.length > 160) return false;
      return /don'?t\s*have\s*an?\s*account|new\s*(user|candidate|applicant)|not\s*registered|need\s*an?\s*account|first\s*time\s*(user|here)/i.test(
        parentTxt
      );
    });
    return contextMatch || null;
  }

  function findSignInSwitchLink(doc = document) {
    const explicit = queryAllDeep(doc, "[data-automation-id='signInLink'], [data-jobify-switch-signin]").find(
      (el) => isElementVisible(el) && !el.disabled
    );
    if (explicit) return explicit;

    const els = queryAllDeep(doc, "button, a, [role='button'], [role='tab'], [role='link'], span[class*='link' i]").filter(
      (el) =>
        isElementVisible(el) &&
        !isHeaderOrNavButton(el) &&
        !el.closest("#jobify-copilot-host") &&
        !el.hasAttribute("data-jobify-auth-submit") &&
        !/createAccountSubmit|signInSubmit/i.test(el.dataset?.automationId || "")
    );

    const directMatch = els.find((el) => {
      const txt = (el.innerText || el.textContent || el.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!txt || txt.length > 90) return false;
      if (/with\s+(google|apple|linkedin|microsoft|facebook|indeed)/i.test(txt)) return false;
      return /^(sign\s*in|log\s*in|already\s*(have\s*an?\s*account|registered)|existing\s*(user|candidate|account)|return\s*to\s*(sign\s*in|log\s*in)|back\s*to\s*(sign\s*in|log\s*in))/i.test(
        txt
      );
    });
    if (directMatch) return directMatch;

    const contextMatch = els.find((el) => {
      if (el.tagName !== "A" && el.tagName !== "BUTTON" && el.getAttribute("role") !== "button") return false;
      const parentTxt = (el.parentElement?.innerText || "").replace(/\s+/g, " ").trim();
      if (parentTxt.length > 160) return false;
      return /already\s*(have\s*an?\s*account|registered)|existing\s*(user|candidate|account)/i.test(parentTxt);
    });
    return contextMatch || null;
  }

  function hasVisibleAuthError(doc = document) {
    // 1. High-signal explicit alert/error elements (including password policy errors inside explicit error banners)
    const explicitErrEls = queryAllDeep(
      doc,
      "[data-automation-id='errorMessage'], [data-automation-id*='error' i], [role='alert'], .error, .error-message, .alert-danger, .text-danger, .icims-error, [class*='fieldError' i], [class*='errorMessage' i], [data-jobify-auth-error]"
    ).filter((el) => isElementVisible(el) && !el.closest(COOKIE_CONSENT_SELECTOR));
    for (const el of explicitErrEls) {
      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 300) continue;
      if (/^(current\s+)?step\s+\d+\s+of\s+\d+$/i.test(t)) continue;
      if (
        el.getAttribute("data-automation-id") === "errorMessage" ||
        el.hasAttribute("data-jobify-auth-error") ||
        /invalid|incorrect|wrong|not\s*found|no\s*account|doesn'?t\s*exist|does\s*not\s*exist|unable\s*to\s*(sign\s*in|log\s*in|create|authenticate|register)|authentication\s*failed|login\s*failed|unrecognized|already\s*(exists|registered|in\s*use|taken|associated)|duplicate\s*account|check\s*your\s*(email|credentials|password)|locked|not\s*match|does\s*not\s*meet|password\s*(must|cannot|is\s+too|policy|criteria)/i.test(
          t
        )
      ) {
        return t;
      }
    }

    // 2. General text scan inside auth container
    const errEls = Array.from(
      doc.querySelectorAll("[role='status'], [class*='invalid' i], form p, form div, form span, [data-automation-id='signInContent'] div")
    ).filter((el) => isElementVisible(el) && (!el.children || el.children.length <= 3));
    for (const el of errEls) {
      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 260) continue;
      if (
        /invalid\s*(username|email|password|credentials|entry)|incorrect\s*(email|password|credentials)|no\s*account\s*found|doesn'?t\s*exist|does\s*not\s*exist|unable\s*to\s*(sign\s*in|log\s*in|create|authenticate)|authentication\s*failed|login\s*failed|already\s*(exists|registered|in\s*use|taken)|duplicate\s*account/i.test(
          t
        )
      ) {
        return t;
      }
    }
    return "";
  }

  function isPasswordPolicyAuthError(errText = "") {
    if (!errText) return false;
    if (/invalid\s*(username\s*(or|\/)\s*password|email\s*(or|\/)\s*password|credentials)|already\s*(exists|registered|in\s*use)/i.test(errText)) {
      return false;
    }
    return /password\s*(must|cannot|can'?t|does\s*not\s*meet|doesn'?t\s*meet|is\s*(too\s*(short|long|weak)|weak)|policy|criteria|requirements)|special\s*character|alphanumeric\s*only|uppercase|lowercase/i.test(
      errText
    );
  }

  async function submitAuthControlReliably(authBtn, isCreateMode, prevPwCount = 1, doc = document) {
    if (!authBtn) return false;
    // 1. Flush any active input blur so React/Angular/Vue onBlur validators (e.g. Workday password rules) settle before submit
    try {
      const active = doc.activeElement;
      if (active && (active.tagName === "INPUT" || active.tagName === "SELECT" || active.tagName === "TEXTAREA")) {
        active.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
        active.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        active.blur?.();
      }
    } catch (err) {
  noteIgnoredError("adapters:submitAuthControlReliably", err);
}
    await sleep(90);

    const urlBefore = location.href;
    const countSameOriginAuthRequests = () => {
      try {
        if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
          const originPrefix = location.origin || "";
          return performance
            .getEntriesByType("resource")
            .filter(
              (e) =>
                (e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest") &&
                (!originPrefix || String(e.name || "").startsWith(originPrefix)) &&
                !/telemetry|analytics|beacon|datadog|splunk|sentry|metrics/i.test(String(e.name || ""))
            ).length;
        }
      } catch (err) {
  noteIgnoredError("adapters:countSameOriginAuthRequests", err);
}
      return 0;
    };
    const resCountBefore = countSameOriginAuthRequests();
    let formSubmitFired = false;
    const onFormSubmitCapture = () => {
      formSubmitFired = true;
    };
    try {
      doc.addEventListener("submit", onFormSubmitCapture, { capture: true, once: true });
    } catch (err) {
  noteIgnoredError("adapters:onFormSubmitCapture", err);
}

    const didNetworkOrSubmitFire = () => {
      if (formSubmitFired) return true;
      return countSameOriginAuthRequests() > resCountBefore;
    };

    const isWdClickFilter =
      authBtn.getAttribute?.("data-automation-id") === "click_filter" ||
      authBtn.hasAttribute?.("data-jobify-click-filter") ||
      Boolean(authBtn.querySelector?.("[data-automation-id='click_filter']"));

    if (isWdClickFilter) {
      const cfNode =
        authBtn.getAttribute?.("data-automation-id") === "click_filter" || authBtn.hasAttribute?.("data-jobify-click-filter")
          ? authBtn
          : authBtn.querySelector("[data-automation-id='click_filter']");
      try {
        cfNode.removeAttribute("data-jobify-apply-clicked-ts");
        cfNode.scrollIntoView({ block: "center", behavior: "instant" });
        cfNode.click();
      } catch (_) {
        dispatchRealClick(cfNode);
      }

      // Only trigger sibling submit button as backup if the click was completely inert (zero form submit, zero network activity, zero UI change)
      await sleep(750);
      try {
        doc.removeEventListener("submit", onFormSubmitCapture, { capture: true });
      } catch (err) {
  noteIgnoredError("adapters:didNetworkOrSubmitFire", err);
}
      const pwNow = queryAllDeep(doc, "input[type='password']").filter(isVisibleAndEditable).length;
      const busy = Boolean(
        doc.querySelector("[aria-busy='true'], [data-automation-id='loadingSpinner'], [class*='loading' i], [class*='spinner' i]")
      );
      const sibSubmit =
        cfNode.parentElement?.querySelector(
          isCreateMode
            ? "button[data-automation-id='createAccountSubmitButton'], button[type='submit']"
            : "button[data-automation-id='signInSubmitButton'], button[type='submit']"
        ) || null;
      if (
        !didNetworkOrSubmitFire() &&
        !busy &&
        location.href === urlBefore &&
        pwNow === prevPwCount &&
        !hasVisibleAuthError(doc) &&
        !detectEmailVerificationBanner(doc) &&
        !detectOtpChallenge(doc).detected &&
        sibSubmit &&
        !isButtonDisabledState(sibSubmit)
      ) {
        try {
          sibSubmit.click();
        } catch (err) {
  noteIgnoredError("adapters:didNetworkOrSubmitFire", err);
}
      }
      return true;
    }

    clickElementAndInner(authBtn, { bypassCooldown: true });

    // For standard HTML <form> portals: if after 750ms click was completely inert (zero submit event, zero network fetch), call form.requestSubmit
    await sleep(750);
    try {
      doc.removeEventListener("submit", onFormSubmitCapture, { capture: true });
    } catch (err) {
  noteIgnoredError("adapters:didNetworkOrSubmitFire", err);
}
    const pwAfter = queryAllDeep(doc, "input[type='password']").filter(isVisibleAndEditable).length;
    const isBusy =
      isButtonDisabledState(authBtn) ||
      Boolean(doc.querySelector("[aria-busy='true'], .loading, .spinner, [class*='spinner' i]"));
    const parentForm = authBtn.closest?.("form");
    if (
      parentForm &&
      !didNetworkOrSubmitFire() &&
      !isBusy &&
      location.href === urlBefore &&
      pwAfter === prevPwCount &&
      !hasVisibleAuthError(doc) &&
      !detectEmailVerificationBanner(doc) &&
      !detectOtpChallenge(doc).detected &&
      typeof parentForm.requestSubmit === "function"
    ) {
      try {
        if (authBtn.tagName === "BUTTON" || authBtn.tagName === "INPUT") {
          parentForm.requestSubmit(authBtn);
        } else {
          parentForm.requestSubmit();
        }
      } catch (err) {
  noteIgnoredError("adapters:didNetworkOrSubmitFire", err);
}
    }
    return true;
  }

  async function waitForAuthStateTransition(prevPwCount, prevUrl = location.href, maxWaitMs = 4500) {
    const loops = Math.ceil(maxWaitMs / 300);
    for (let i = 0; i < loops; i++) {
      await sleep(300);
      const pwNow = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
      if (pwNow.length !== prevPwCount) {
        return {
          pwCount: pwNow.length,
          err: hasVisibleAuthError(),
          verifyBanner: detectEmailVerificationBanner(document),
          hasFormNow: hasDirectApplicationResumeOrSections(document)
        };
      }
      if (hasDirectApplicationResumeOrSections(document)) {
        return { pwCount: 0, err: "", verifyBanner: false, hasFormNow: true };
      }
      const err = hasVisibleAuthError();
      if (err) return { pwCount: pwNow.length, err };
      if (detectEmailVerificationBanner(document)) return { pwCount: pwNow.length, err: "", verifyBanner: true };
      if (detectOtpChallenge(document).detected) return { pwCount: pwNow.length, err: "", otp: true };
      if (location.href !== prevUrl && pwNow.length === 0) {
        return { pwCount: 0, err: "", verifyBanner: detectEmailVerificationBanner(document) };
      }
    }
    const pwFinal = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
    return {
      pwCount: pwFinal.length,
      err: hasVisibleAuthError(),
      verifyBanner: detectEmailVerificationBanner(document),
      hasFormNow: hasDirectApplicationResumeOrSections(document)
    };
  }

  // Autonomous Multi-Stage Auth Executor:
  // Analyzes any Login, OAuth Provider, SSO Chooser, or Create Account page like a human:
  // Handles OAuth Account Chooser -> Guest Bypass -> "Sign in with email" -> "Sign in with Google/Microsoft" -> Email-First -> Sign In <-> Create Account!
  async function performAutonomousAuth(credentials, authHistory = {}, profile = null) {
    let totalFilled = 0;
    let createdAccount = Boolean(authHistory?.createdAccount);
    let triedSignIn = Boolean(authHistory?.triedSignIn);
    let savedDomainPassword = null;

    // Stage 0a: an identity-provider screen (Google / Microsoft / Apple account chooser, password or
    // "Allow" page) always pauses for the user before anything else is considered.
    if (isOAuthProviderScreen(document)) {
      return { ...performOAuthProviderStep(), totalFilled: 0, createdAccount, triedSignIn };
    }

    const blocker = detectHardBlockerChallenge(document);
    if (blocker.blocked) {
      return {
        handled: false,
        totalFilled: 0,
        captchaBlocked: true,
        reason: blocker.reason
      };
    }

    if (detectGdprConsentRequirement(document).required) {
      return {
        handled: false,
        totalFilled: 0,
        needsGdprConsentApproval: true
      };
    }

    // Unrecognised site showing a password box: stop and let the user approve it first.
    if (
      !isPasswordTrustedHere(credentials) &&
      queryAllDeep(document, "input[type='password']").some(isVisibleAndEditable)
    ) {
      return {
        handled: false,
        totalFilled: 0,
        needsPasswordHostApproval: true,
        host: location.hostname
      };
    }
    const activeHostPassword = resolvePortalPasswordForHost(credentials);

    // Stage 0b: Click "Apply as a Guest" / "Continue without signing in" if available
    const guestBtn = findGuestOrSkipAuthButton(document);
    if (guestBtn) {
      clickElementAndInner(guestBtn, { bypassCooldown: true });
      await sleep(900);
      return {
        handled: true,
        filled: 1,
        clickedGuestBypass: true,
        submittedAuthForm: true,
        mode: "guest_bypass",
        createdAccount,
        triedSignIn,
        needsEmailVerification: false
      };
    }

    // Stage 0c: Click "Sign in with email" (Workday SignInWithEmailButton / SSO choice gate) when portalPassword is set (or no SSO button exists)
    const emailGateBtn = findEmailAuthChoiceButton(document);
    const hasAltSsoChoice = Boolean(
      findSsoProviderChoiceButton(document, credentials?.portalEmail || profile?.personal?.email || "")
    );
    if (emailGateBtn && (activeHostPassword || !hasAltSsoChoice)) {
      clickElementAndInner(emailGateBtn, { bypassCooldown: true });
      for (let i = 0; i < 12; i++) {
        await sleep(300);
        const mounted = queryAllDeep(
          document,
          "input[type='password'], input[data-automation-id*='email' i], input[type='email']"
        ).some(isVisibleAndEditable);
        if (mounted) break;
      }
    }

    let pwVisible = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);

    // Stage 0d: Two-step Email-First Login / Signup (Email + Optional Consent Checkbox -> Continue -> Password / Registration / OTP)
    if (pwVisible.length === 0) {
      const emailFirst = detectEmailFirstAuthStep(document);
      if (emailFirst && credentials?.portalEmail) {
        const stepFill = await autofillPortalAuth(credentials, profile, activeHostPassword);
        totalFilled += stepFill.filled;
        if (!stepFill.filled && setNativeValue(emailFirst.emailInput, credentials.portalEmail)) {
          totalFilled++;
        }
        await sleep(140);
        clickElementAndInner(emailFirst.continueBtn, { bypassCooldown: true });
        for (let i = 0; i < 12; i++) {
          await sleep(300);
          pwVisible = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
          if (
            pwVisible.length > 0 ||
            hasDirectApplicationResumeOrSections(document) ||
            detectOtpChallenge(document).detected ||
            detectEmailVerificationBanner(document) ||
            isOAuthProviderScreen(document)
          ) {
            break;
          }
        }
        if (isOAuthProviderScreen(document)) {
          return { ...performOAuthProviderStep(), totalFilled, createdAccount, triedSignIn };
        }
        if (pwVisible.length === 0) {
          return {
            handled: true,
            filled: totalFilled,
            submittedAuthForm: true,
            mode: "email_first",
            createdAccount,
            triedSignIn,
            needsEmailVerification: detectEmailVerificationBanner(document)
          };
        }
      } else {
        // Stage 0e: Multi-Provider OAuth / Social Login Chooser (e.g. Microsoft Careers "Sign in with Google / Microsoft / LinkedIn / Facebook")
        const ssoChoice = findSsoProviderChoiceButton(
          document,
          credentials?.portalEmail || profile?.personal?.email || ""
        );
        if (ssoChoice?.element) {
          document.documentElement.removeAttribute("data-jobify-last-window-open");
          try {
            ssoChoice.element.setAttribute("data-jobify-sso-clicked-ts", String(Date.now()));
          } catch (err) {
  noteIgnoredError("adapters:performAutonomousAuth", err);
}
          const ssoHref = extractElementHref(ssoChoice.element);
          clickElementAndInner(ssoChoice.element, { bypassCooldown: true });
          totalFilled++;
          for (let i = 0; i < 8; i++) {
            await sleep(280);
            if (isOAuthProviderScreen(document)) {
              return { ...performOAuthProviderStep(), totalFilled, createdAccount, triedSignIn };
            }
            pwVisible = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
            if (pwVisible.length > 0 || hasRealCandidateFormFields(document)) break;
          }
          const capturedWinOpen = document.documentElement.getAttribute("data-jobify-last-window-open") || "";
          if (pwVisible.length === 0) {
            return {
              handled: true,
              filled: totalFilled,
              clickedSsoGate: true,
              action: "sso_provider_gate",
              ssoProvider: ssoChoice.provider,
              ssoLabel: ssoChoice.label,
              windowOpenUrl: /^https?:\/\//i.test(capturedWinOpen) ? capturedWinOpen : null,
              href: ssoHref || null,
              submittedAuthForm: true,
              mode: `sso_${ssoChoice.provider}`,
              createdAccount,
              triedSignIn,
              needsEmailVerification: detectEmailVerificationBanner(document)
            };
          }
        }

        // Stage 0f: If no password input, email-first input, or SSO chooser, check if a "Create Account" or "Sign In" gate button opens the auth inputs
        const gateSwitch = !createdAccount
          ? findCreateAccountSwitchLink(document) || findSignInSwitchLink(document)
          : findSignInSwitchLink(document);
        if (gateSwitch) {
          clickElementAndInner(gateSwitch, { bypassCooldown: true });
          for (let i = 0; i < 10; i++) {
            await sleep(280);
            pwVisible = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
            if (pwVisible.length > 0) break;
          }
        }
        const visibleSignInContent = Array.from(document.querySelectorAll("[data-automation-id='signInContent']")).some(
          isElementVisible
        );
        if (
          pwVisible.length === 0 &&
          (visibleSignInContent ||
            /\/(login|signin|sign-in|register|signup|sign-up|auth|account|candidate-login|applyManually)\b/i.test(
              `${location.pathname || ""}${location.search || ""}${location.hash || ""}`
            ))
        ) {
          for (let i = 0; i < 10; i++) {
            await sleep(280);
            const lateEmailBtn = findEmailAuthChoiceButton(document);
            if (lateEmailBtn && (activeHostPassword || !hasAltSsoChoice)) {
              clickElementAndInner(lateEmailBtn, { bypassCooldown: true });
              await sleep(500);
            }
            pwVisible = queryAllDeep(document, "input[type='password']").filter(isVisibleAndEditable);
            if (pwVisible.length > 0) break;
          }
        }
        if (pwVisible.length === 0) {
          return {
            handled: Boolean(emailGateBtn || gateSwitch),
            filled: totalFilled,
            clickedEmailGate: Boolean(emailGateBtn || gateSwitch),
            createdAccount,
            triedSignIn,
            needsEmailVerification: detectEmailVerificationBanner(document)
          };
        }
      }
    }

    // Ensure Workday / SPA auth container React handlers & submit overlay finish binding before filling
    if (Array.from(document.querySelectorAll("[data-automation-id='signInContent']")).some(isElementVisible)) {
      for (let i = 0; i < 6; i++) {
        if (
          Array.from(
            document.querySelectorAll("[data-automation-id='click_filter'], button[data-automation-id*='Submit' i]")
          ).some(isElementVisible)
        ) {
          break;
        }
        await sleep(220);
      }
      await sleep(260);
    }

    // Guard: If full application form WITH resume upload / work history is simultaneously inline below password fields, only fill without clicking standalone auth submit
    if (hasDirectApplicationResumeOrSections(document) && !document.querySelector("[data-jobify-auth-step-only='true']")) {
      const inlineFill = await autofillPortalAuth(credentials, profile, activeHostPassword);
      return {
        handled: true,
        filled: totalFilled + inlineFill.filled,
        submittedAuthForm: false,
        mode: inlineFill.isCreateMode ? "create_inline" : "signin_inline",
        createdAccount,
        triedSignIn
      };
    }

    // Stage 1: Analyze current page mode (Sign In vs Create Account) and pre-switch if appropriate!
    let modeAnalysis = analyzeAuthPageMode(document);
    const preErr = hasVisibleAuthError();

    if (modeAnalysis.isCreateMode && createdAccount && (/already\s*(exists|registered|in\s*use|taken)|duplicate/i.test(preErr) || authHistory?.verifiedEmailLink)) {
      const toSignIn = findSignInSwitchLink();
      if (toSignIn) {
        clickElementAndInner(toSignIn, { bypassCooldown: true });
        await sleep(750);
        modeAnalysis = analyzeAuthPageMode(document);
      }
    } else if (!modeAnalysis.isCreateMode && !createdAccount && (preErr || triedSignIn)) {
      // We already tried Sign In (or an error is already on screen) -> immediately switch to Create Account!
      const toCreate = findCreateAccountSwitchLink();
      if (toCreate) {
        clickElementAndInner(toCreate, { bypassCooldown: true });
        for (let i = 0; i < 10; i++) {
          await sleep(250);
          modeAnalysis = analyzeAuthPageMode(document);
          if (modeAnalysis.isCreateMode) break;
        }
      }
    }

    // Stage 2: Fill all fields on the active auth form (Email, Password, Confirm Password, First/Last Name, Phone, Country, Checkboxes, etc.)
    let currentPasswordUsed = activeHostPassword;
    const fillRes = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
    totalFilled += fillRes.filled;
    const isCreateMode = fillRes.isCreateMode || modeAnalysis.isCreateMode;

    await sleep(120);
    const authConsentItems = detectUnconfirmedConsentItems(document);
    if (authConsentItems.length) {
      return { handled: true, filled: totalFilled, needsGdprConsentApproval: true, consentItems: authConsentItems, createdAccount, triedSignIn };
    }

    let authBtn = findAuthSubmitButton(isCreateMode);
    if (!authBtn) {
      for (let w = 0; w < 4; w++) {
        await sleep(220);
        authBtn = findAuthSubmitButton(isCreateMode);
        if (authBtn) break;
      }
    }
    if (!authBtn) {
      return { handled: true, filled: totalFilled, submittedAuthForm: false, createdAccount, triedSignIn };
    }

    if (isCreateMode) createdAccount = true;
    else triedSignIn = true;

    const urlBeforeSubmit = location.href;
    await submitAuthControlReliably(authBtn, isCreateMode, fillRes.passwordFieldsFilled, document);
    let afterFirst = await waitForAuthStateTransition(fillRes.passwordFieldsFilled, urlBeforeSubmit, 4200);

    // If Create Account failed specifically due to portal password policy rules, synthesize compliant domain password & retry immediately!
    if (isCreateMode && afterFirst.pwCount >= 1 && isPasswordPolicyAuthError(afterFirst.err)) {
      const upgradedPw = buildCompliantDomainPassword(afterFirst.err, location.hostname);
      if (upgradedPw && upgradedPw !== currentPasswordUsed) {
        currentPasswordUsed = upgradedPw;
        savedDomainPassword = { host: location.hostname.toLowerCase(), password: upgradedPw };
        const retryFill = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
        totalFilled += retryFill.filled;
        await sleep(120);
        const retryBtn = findAuthSubmitButton(true);
        if (retryBtn) {
          await submitAuthControlReliably(retryBtn, true, retryFill.passwordFieldsFilled, document);
          afterFirst = await waitForAuthStateTransition(retryFill.passwordFieldsFilled, location.href, 4200);
        }
      }
    }

    // Case 1: Logged straight into the application form or OTP challenge!
    if (afterFirst.pwCount === 0 || afterFirst.hasFormNow || afterFirst.otp) {
      return {
        handled: true,
        filled: totalFilled,
        submittedAuthForm: true,
        mode: isCreateMode ? "create_account_complete" : "sign_in_complete",
        createdAccount,
        triedSignIn,
        savedDomainPassword,
        needsEmailVerification: Boolean(afterFirst.verifyBanner) || detectEmailVerificationBanner(document)
      };
    }

    // Case 2: Started on Create Account (Step 1) -> Workday/ATS transitioned to Sign In (Step 2) OR reported "account already exists"!
    if (isCreateMode) {
      if (afterFirst.pwCount === 1 && !afterFirst.err && !analyzeAuthPageMode(document).isCreateMode) {
        if (afterFirst.verifyBanner || detectEmailVerificationBanner(document)) {
          return {
            handled: true,
            filled: totalFilled,
            submittedAuthForm: true,
            mode: "create_awaiting_email_verify",
            createdAccount: true,
            triedSignIn: false,
            savedDomainPassword,
            needsEmailVerification: true
          };
        }
        // Step 1 (Create Account) succeeded and opened Step 2 (Sign In) — immediately Sign In!
        await sleep(350);
        const loginFill = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
        totalFilled += loginFill.filled;
        triedSignIn = true;
        const loginBtn = findAuthSubmitButton(false);
        if (loginBtn) {
          await submitAuthControlReliably(loginBtn, false, 1, document);
          await waitForAuthStateTransition(1, location.href, 4000);
        }
        return {
          handled: true,
          filled: totalFilled,
          submittedAuthForm: true,
          mode: "create_then_signin",
          createdAccount: true,
          triedSignIn: true,
          savedDomainPassword,
          needsEmailVerification: detectEmailVerificationBanner(document)
        };
      }

      if (afterFirst.err && !isPasswordPolicyAuthError(afterFirst.err)) {
        // Account already exists on this tenant -> switch from Create Account to Sign In and log in!
        const signInSwitch = findSignInSwitchLink();
        if (signInSwitch) {
          clickElementAndInner(signInSwitch, { bypassCooldown: true });
          for (let i = 0; i < 10; i++) {
            await sleep(250);
            if (!analyzeAuthPageMode(document).isCreateMode) break;
          }
          await sleep(180);
          const loginFill = await autofillPortalAuth(credentials, profile, activeHostPassword);
          totalFilled += loginFill.filled;
          triedSignIn = true;
          const loginBtn = findAuthSubmitButton(false);
          if (loginBtn) {
            await submitAuthControlReliably(loginBtn, false, 1, document);
            await waitForAuthStateTransition(1, location.href, 4000);
          }
          return {
            handled: true,
            filled: totalFilled,
            submittedAuthForm: true,
            switchedToSignIn: true,
            createdAccount: true,
            triedSignIn: true,
            savedDomainPassword,
            needsEmailVerification: detectEmailVerificationBanner(document)
          };
        }
      }
    }

    // Case 3: Started on Sign In -> did NOT log in (either showed an error OR stayed on the password screen) -> Switch to Create Account, fill ALL fields, and tap Create Account!
    if (!isCreateMode && (afterFirst.err || afterFirst.pwCount >= 1) && !authHistory?.createdAccount) {
      const switchBtn = findCreateAccountSwitchLink();
      if (switchBtn) {
        const urlBeforeSwitch = location.href;
        clickElementAndInner(switchBtn, { bypassCooldown: true });
        for (let i = 0; i < 12; i++) {
          await sleep(250);
          const checkMode = analyzeAuthPageMode(document);
          if (checkMode.isCreateMode || location.href !== urlBeforeSwitch) break;
        }
        await sleep(220);
        const signupRes = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
        totalFilled += signupRes.filled;
        await sleep(120);
        const createConsentItems = detectUnconfirmedConsentItems(document);
        if (createConsentItems.length) {
          return { handled: true, filled: totalFilled, needsGdprConsentApproval: true, consentItems: createConsentItems, createdAccount, triedSignIn };
        }
        let createBtn = findAuthSubmitButton(true);
        if (!createBtn) {
          for (let w = 0; w < 4; w++) {
            await sleep(220);
            createBtn = findAuthSubmitButton(true);
            if (createBtn) break;
          }
        }
        if (createBtn) {
          createdAccount = true;
          const urlBeforeCreate = location.href;
          await submitAuthControlReliably(createBtn, true, signupRes.passwordFieldsFilled, document);
          let afterSignup = await waitForAuthStateTransition(signupRes.passwordFieldsFilled, urlBeforeCreate, 4200);

          // Password policy auto-upgrade inside Case 3 (Sign In -> Create Account)
          if (afterSignup.pwCount >= 1 && isPasswordPolicyAuthError(afterSignup.err)) {
            const upgradedPw = buildCompliantDomainPassword(afterSignup.err, location.hostname);
            if (upgradedPw && upgradedPw !== currentPasswordUsed) {
              currentPasswordUsed = upgradedPw;
              savedDomainPassword = { host: location.hostname.toLowerCase(), password: upgradedPw };
              const retrySignup = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
              totalFilled += retrySignup.filled;
              await sleep(120);
              const retryCreateBtn = findAuthSubmitButton(true);
              if (retryCreateBtn) {
                await submitAuthControlReliably(retryCreateBtn, true, retrySignup.passwordFieldsFilled, document);
                afterSignup = await waitForAuthStateTransition(retrySignup.passwordFieldsFilled, location.href, 4200);
              }
            }
          }

          // If creating the account immediately landed back on 1-password Sign In (and no email-verify gate is blocking yet), log right in!
          if (
            afterSignup.pwCount === 1 &&
            !afterSignup.err &&
            !analyzeAuthPageMode(document).isCreateMode &&
            !(afterSignup.verifyBanner || detectEmailVerificationBanner(document))
          ) {
            await sleep(350);
            const postLogin = await autofillPortalAuth(credentials, profile, currentPasswordUsed);
            totalFilled += postLogin.filled;
            const postLoginBtn = findAuthSubmitButton(false);
            if (postLoginBtn) {
              await submitAuthControlReliably(postLoginBtn, false, 1, document);
              await waitForAuthStateTransition(1, location.href, 4000);
            }
          }
        }
        return {
          handled: true,
          filled: totalFilled,
          submittedAuthForm: true,
          switchedToCreateAccount: true,
          createdAccount,
          triedSignIn: true,
          savedDomainPassword,
          needsEmailVerification: detectEmailVerificationBanner(document)
        };
      }
    }

    return {
      handled: true,
      filled: totalFilled,
      submittedAuthForm: true,
      mode: isCreateMode ? "create_account" : "sign_in",
      createdAccount,
      triedSignIn,
      savedDomainPassword,
      needsEmailVerification: detectEmailVerificationBanner(document)
    };
  }

  // Detect Email OTP / Security Code Challenge (Single input OR 4-8 split character boxes like Greenhouse Remix)
  function detectOtpChallenge(doc = document) {
    // 1. Check split single-char OTP boxes (4 to 8 visible inputs with maxLength=1)
    const singleCharInputs = Array.from(doc.querySelectorAll("input")).filter((inp) => {
      if (!isVisibleAndEditable(inp)) return false;
      if (inp.type === "checkbox" || inp.type === "radio" || inp.type === "file" || inp.type === "password") return false;
      const ml = inp.getAttribute("maxlength");
      return ml === "1" || inp.dataset?.otpBox === "true";
    });

    if (singleCharInputs.length >= 4 && singleCharInputs.length <= 8) {
      const container =
        singleCharInputs[0].closest("form, fieldset, [role='dialog'], .card, section, div")?.parentElement || doc.body;
      const nearbyText = (container?.innerText || "").replace(/\s+/g, " ").slice(0, 600);
      if (/code|verify|verification|security|passcode|otp|email/i.test(nearbyText)) {
        return {
          detected: true,
          mode: "split",
          boxCount: singleCharInputs.length,
          promptText: nearbyText.slice(0, 220)
        };
      }
    }

    // 2. Check single OTP / Verification Code input
    const textInputs = Array.from(
      doc.querySelectorAll("input[type='text'], input[type='number'], input[type='tel'], input:not([type])")
    ).filter((inp) => isVisibleAndEditable(inp) && !isComboboxInput(inp));

    for (const inp of textInputs) {
      const ctx = getFieldContext(inp);
      if (isHumanOnlyField(inp, ctx) && inp.autocomplete !== "one-time-code" && !inp.hasAttribute("data-jobify-otp")) {
        continue;
      }
      const sig = `${ctx.fullLabel} ${inp.placeholder || ""} ${inp.autocomplete || ""}`.toLowerCase();
      if (/zip|postal|area\s*code|country\s*code|phone|referral\s*code|promo/i.test(sig)) continue;
      if (
        inp.autocomplete === "one-time-code" ||
        inp.hasAttribute("data-jobify-otp") ||
        /\botp\b|verification\s*code|security\s*code|one[- ]?time\s*(passcode|code)|enter\s*(the\s*)?(\d[- ]*digit|\d[- ]*character)?\s*code|passcode\s*sent/i.test(
          sig
        )
      ) {
        return {
          detected: true,
          mode: "single",
          boxCount: 1,
          promptText: ctx.primaryLabel || "Verification Code"
        };
      }
    }

    return { detected: false };
  }

  async function fillOtpChallengeAndSubmit(otpCode) {
    const clean = String(otpCode || "").trim();
    if (!clean) return { filled: false };

    const challenge = detectOtpChallenge(document);
    if (!challenge.detected) return { filled: false };

    if (challenge.mode === "split") {
      const boxes = Array.from(document.querySelectorAll("input")).filter((inp) => {
        if (!isVisibleAndEditable(inp)) return false;
        return inp.getAttribute("maxlength") === "1" || inp.dataset?.otpBox === "true";
      });
      for (let i = 0; i < boxes.length && i < clean.length; i++) {
        const ch = clean[i];
        setNativeValue(boxes[i], ch);
        boxes[i].dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
        boxes[i].dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
        await sleep(35);
      }
    } else {
      const textInputs = Array.from(
        document.querySelectorAll("input[type='text'], input[type='number'], input[type='tel'], input:not([type])")
      ).filter((inp) => isVisibleAndEditable(inp) && !isComboboxInput(inp));
      const target = textInputs.find((inp) => {
        const ctx = getFieldContext(inp);
        const sig = `${ctx.fullLabel} ${inp.placeholder || ""} ${inp.autocomplete || ""}`.toLowerCase();
        if (/zip|postal|area\s*code|country\s*code|phone/i.test(sig)) return false;
        return (
          inp.autocomplete === "one-time-code" ||
          inp.hasAttribute("data-jobify-otp") ||
          /\botp\b|verification\s*code|security\s*code|one[- ]?time|enter.*code|passcode/i.test(sig)
        );
      });
      if (!target) return { filled: false };
      setNativeValue(target, clean);
    }

    await sleep(150);
    const verifyBtns = Array.from(
      document.querySelectorAll("[data-jobify-otp-submit], button[type='submit'], input[type='submit'], button")
    ).filter((b) => !b.disabled && isElementVisible(b));

    const verifyBtn = verifyBtns.find((b) => {
      const t = (b.innerText || b.value || "").replace(/\s+/g, " ").trim();
      return (
        b.hasAttribute("data-jobify-otp-submit") ||
        /^(verify(\s*code|\s*&\s*continue|\s*email)?|confirm(\s*code)?|submit(\s*application|\s*code)?|continue)$/i.test(t)
      );
    });

    if (verifyBtn) {
      dispatchRealClick(verifyBtn);
      return { filled: true, clickedVerify: true };
    }
    return { filled: true, clickedVerify: false };
  }

  async function fillRepeaterCards(profile) {
    let filled = 0;

    // Auto-expand empty Workday / career portal Work Experience & Education sections when an "Add" button is present
    const tryAutoExpandEmptySection = async (sectionSelector, cardSelector, itemsList) => {
      if (!Array.isArray(itemsList) || itemsList.length === 0) return;
      const sec = document.querySelector(sectionSelector);
      if (!sec || !isElementVisible(sec)) return;
      if (sec.querySelectorAll(cardSelector).length > 0) return;
      const addBtn = Array.from(
        sec.querySelectorAll("[data-automation-id='Add'], [data-automation-id='add-button'], button, [role='button']")
      ).find((b) => {
        if (b.disabled || !isElementVisible(b)) return false;
        const txt = (b.innerText || b.textContent || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
        return b.dataset?.automationId === "Add" || b.dataset?.automationId === "add-button" || /^add(\s+(another|work\s*experience|education|entry))?$/i.test(txt);
      });
      if (addBtn) {
        dispatchRealClick(addBtn);
        await sleep(180);
      }
    };

    await tryAutoExpandEmptySection(
      "[data-automation-id='workExperienceSection'], [data-jobify-exp-section]",
      "[data-automation-id^='workExperience-'], [data-jobify-exp-index], .work-experience-card",
      profile.workExperience
    );
    await tryAutoExpandEmptySection(
      "[data-automation-id='educationSection'], [data-jobify-edu-section]",
      "[data-automation-id^='education-'], [data-jobify-edu-index], .education-card",
      profile.education
    );

    const expContainers = Array.from(
      document.querySelectorAll("[data-automation-id^='workExperience-'], [data-jobify-exp-index], .work-experience-card")
    );
    for (let idx = 0; idx < expContainers.length; idx++) {
      const card = expContainers[idx];
      const exp = (profile.workExperience || [])[idx];
      if (!exp) continue;

      if (exp.currentlyWorking !== undefined) {
        const curCb = Array.from(card.querySelectorAll("input[type='checkbox']")).find((cb) =>
          /currently\s*work|current\s*(role|position)/i.test(getFieldLabelText(cb))
        );
        if (curCb && isVisibleAndEditable(curCb) && Boolean(exp.currentlyWorking) !== curCb.checked) {
          clickCheckboxOrRadioReliably(curCb);
          filled++;
          await sleep(60);
        }
      }

      const inputs = Array.from(card.querySelectorAll("input, textarea, select"));
      for (const inp of inputs) {
        if (inp.type === "checkbox" || isComboboxInput(inp)) continue;
        if (!isVisibleAndEditable(inp)) continue;
        const lbl = `${getFieldLabelText(inp)} ${inp.dataset?.automationId || ""} ${inp.placeholder || ""}`.toLowerCase();
        const sMonth = String(exp.startMonth || "05").padStart(2, "0");
        const sYear = String(exp.startYear || "2024");
        const eMonth = String(exp.endMonth || "05").padStart(2, "0");
        const eYear = String(exp.endYear || "2026");

        if (/datesectionmonth/i.test(lbl) || inp.placeholder === "MM") {
          const isEnd = Boolean(inp.closest("[data-automation-id*='endDate' i]")) || /\bend\b|\bto\b/i.test(lbl);
          if (isEnd && exp.currentlyWorking) continue;
          if (setNativeValue(inp, isEnd ? eMonth : sMonth)) filled++;
        } else if (/datesectionyear/i.test(lbl) || inp.placeholder === "YYYY") {
          const isEnd = Boolean(inp.closest("[data-automation-id*='endDate' i]")) || /\bend\b|\bto\b/i.test(lbl);
          if (isEnd && exp.currentlyWorking) continue;
          if (setNativeValue(inp, isEnd ? eYear : sYear)) filled++;
        } else if (/job\s*title|role|position/i.test(lbl)) {
          if (setNativeValue(inp, exp.title)) filled++;
        } else if (/company|employer|organization/i.test(lbl)) {
          if (setNativeValue(inp, exp.company)) filled++;
        } else if (/location|city/i.test(lbl)) {
          if (setNativeValue(inp, exp.location)) filled++;
        } else if (/start/i.test(lbl)) {
          if (setNativeValue(inp, exp.startDateDisplay || `${sMonth}/${sYear}`)) filled++;
        } else if (/end/i.test(lbl) && !exp.currentlyWorking) {
          if (setNativeValue(inp, exp.endDateDisplay || `${eMonth}/${eYear}`)) filled++;
        } else if (/description|responsibilit|summary|highlights|role\s*description/i.test(lbl) || inp.tagName === "TEXTAREA") {
          const text = (exp.highlights || []).map((b) => `• ${b}`).join("\n");
          if (text && setNativeValue(inp, text)) filled++;
        }
      }
    }

    const eduContainers = Array.from(
      document.querySelectorAll("[data-automation-id^='education-'], [data-jobify-edu-index], .education-card")
    );
    for (let idx = 0; idx < eduContainers.length; idx++) {
      const card = eduContainers[idx];
      const edu = (profile.education || [])[idx];
      if (!edu) continue;

      const combos = Array.from(
        card.querySelectorAll("input[role='combobox'], button[aria-haspopup='listbox'], [role='combobox'], input[data-automation-id='searchBox']")
      ).filter((c) => !c.disabled && !isInHiddenAncestor(c) && !hasComboboxSelection(c));
      for (const cb of combos) {
        const ctx = getFieldContext(cb);
        const cLow = `${ctx.fullLabel} ${cb.dataset?.automationId || ""}`.toLowerCase();
        let candidates = null;
        if (/degree/i.test(cLow)) {
          candidates = [edu.degree, edu.degreeShort, "Master's Degree", "Master of Science", "Masters", "Bachelor's Degree"];
        } else if (/field|major|discipline/i.test(cLow)) {
          candidates = [edu.fieldOfStudy, "Computer Science", "Software Engineering"];
        } else if (/school|university|college|institution/i.test(cLow)) {
          candidates = [edu.school];
        }
        if (candidates) {
          if (await fillComboboxControl(cb, candidates, ctx, null, false)) filled++;
        }
      }

      const inputs = Array.from(card.querySelectorAll("input, textarea, select"));
      for (const inp of inputs) {
        if (isComboboxInput(inp) || !isVisibleAndEditable(inp)) continue;
        const lbl = `${getFieldLabelText(inp)} ${inp.dataset?.automationId || ""} ${inp.placeholder || ""}`.toLowerCase();
        if (/datesectionyear/i.test(lbl) || inp.placeholder === "YYYY") {
          const isEnd = Boolean(inp.closest("[data-automation-id*='endDate' i], [data-automation-id*='lastYearAttended' i]")) || /\bend\b|\bto\b|graduat|last\s*year/i.test(lbl);
          if (setNativeValue(inp, isEnd ? String(edu.endYear || "2025") : String(edu.startYear || "2023"))) filled++;
        } else if (/school|university|college|institution/i.test(lbl)) {
          if (setNativeValue(inp, edu.school)) filled++;
        } else if (/degree/i.test(lbl)) {
          if (inp.tagName === "SELECT") {
            if (selectBestOption(inp, [edu.degree, edu.degreeShort, "Master's Degree", "Master's", "Bachelor's"])) filled++;
          } else if (setNativeValue(inp, edu.degree)) filled++;
        } else if (/field|major|discipline/i.test(lbl)) {
          if (setNativeValue(inp, edu.fieldOfStudy)) filled++;
        } else if (/gpa|overall\s*result/i.test(lbl)) {
          if (setNativeValue(inp, edu.gpa)) filled++;
        } else if (/start|first\s*year/i.test(lbl)) {
          if (setNativeValue(inp, edu.startYear)) filled++;
        } else if (/end|graduat|last\s*year/i.test(lbl)) {
          if (setNativeValue(inp, edu.endYear)) filled++;
        }
      }
    }

    return filled;
  }

  function isOptionalUnneededExtraField(el, ctx, required) {
    if (required) return false;
    const pLow = `${ctx?.primaryLabel || ""} ${ctx?.helperText || ""}`.toLowerCase();
    // Skip optional "Additional information", "Anything else?", "(Optional)", "Optional: ..." so we never add unrequested fluff
    if (
      /\boptional\b|\(optional\)|additional\s*(information|comments|notes|context)|anything\s*else|other\s*information|is\s*there\s*anything\s*else/i.test(
        pLow
      )
    ) {
      return true;
    }
    return false;
  }

  const CONSENT_CHECKBOX_REGEX =
    /privacy|consent|acknowledge|i\s*agree|agree\s*to|terms|certify|accurate|true\s*and\s*(complete|correct)|gdpr|data_consent|confirm\s*(that\s*)?(i\s*have\s*read|the\s*above|my\s*understanding|all\s*information)|read\s*and\s*underst(ood|and)|arbitrat|authorize|background\s*check|electronic\s*signature/i;
  const NEGATIVE_CHECKBOX_REGEX = /do\s*not\s*(contact|sell|share)|opt[- ]?out|unsubscribe/i;

  function resolveCheckboxGroup(el, doc = document) {
    if (!el || el.type !== "checkbox") return null;
    if (el.name && el.name.endsWith("[]")) {
      const checkboxes = Array.from(
        doc.querySelectorAll(`input[type='checkbox'][name="${CSS.escape(el.name)}"]`)
      ).filter((cb) => !isTrapOrSystemInput(cb) && !cb.disabled);
      const container = el.closest("fieldset, .application-question, [role='group'], .ashby-application-form-field-entry, [class*='fieldEntry'], .checkbox, .field, .form-group") || el;
      return {
        groupKey: `name:${el.name}`,
        checkboxes,
        groupCtx: getFieldContext(container)
      };
    }
    if (el.name) {
      const checkboxes = Array.from(
        doc.querySelectorAll(`input[type='checkbox'][name="${CSS.escape(el.name)}"]`)
      ).filter((cb) => !isTrapOrSystemInput(cb) && !cb.disabled);
      if (checkboxes.length >= 2) {
        const container = el.closest("fieldset, .application-question, [role='group'], .ashby-application-form-field-entry, [class*='fieldEntry'], .checkbox, .field, .form-group") || el;
        return {
          groupKey: `name:${el.name}`,
          checkboxes,
          groupCtx: getFieldContext(container)
        };
      }
    }
    if (el.id && el.id.includes("[]-labeled-checkbox-")) {
      const prefix = el.id.split("[]-labeled-checkbox-")[0];
      const checkboxes = Array.from(
        doc.querySelectorAll(`input[type='checkbox'][id^="${CSS.escape(prefix)}[]-labeled-checkbox-"]`)
      ).filter((cb) => !isTrapOrSystemInput(cb) && !cb.disabled);
      const container = el.closest(".ashby-application-form-field-entry, [class*='fieldEntry'], fieldset, .field") || el;
      return {
        groupKey: `ashby:${prefix}`,
        checkboxes,
        groupCtx: getFieldContext(container)
      };
    }
    const groupContainer = el.closest(
      "fieldset, .application-question, [role='group'], .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], .checkbox-group"
    );
    if (groupContainer) {
      const checkboxes = Array.from(groupContainer.querySelectorAll("input[type='checkbox']")).filter(
        (cb) => isVisibleAndEditable(cb)
      );
      if (checkboxes.length >= 2) {
        const ctx = getFieldContext(groupContainer);
        return {
          groupKey: `container:${ctx.primaryLabel || checkboxes[0].id || checkboxes[0].name}`,
          checkboxes,
          groupCtx: ctx
        };
      }
    }
    return null;
  }

  async function askAiToPickOption(label, optionLabels, jobMeta, profile = null) {
    const cleanOptions = (optionLabels || []).map((o) => String(o || "").trim()).filter(Boolean).slice(0, 24);
    if (!label || cleanOptions.length === 0) return null;
    // Identity and self-identification answers come only from the user's own profile, never a model.
    if (isIdentityQuestion(label, cleanOptions)) return null;
    if (isBinaryYesNoOptionList(cleanOptions)) {
      const fromProfile = profileYesNoAnswer(label, profile || {});
      if (fromProfile) return fromProfile;
    }
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.id) {
        const resp = await Promise.race([
          chrome.runtime.sendMessage({
            type: "ANSWER_APPLICATION_QUESTION",
            payload: {
              questionCtx: {
                label,
                fieldType: "select",
                options: cleanOptions
              },
              jobMeta,
              saveToVault: false
            }
          }),
          sleep(8000).then(() => null)
        ]);
        if (resp?.ok && resp.answer) {
          return [resp.answer];
        }
      }
    } catch (err) {
  noteIgnoredError("adapters:cleanOptions", err);
}
    if (isBinaryYesNoOptionList(cleanOptions)) {
      return resolveBinaryYesNoFallback(label, profile || {});
    }
    return null;
  }

  function findOpenEndedFields(profile = { personal: {}, workAuthAndEEO: {} }, jobMeta = null, options = {}) {
    const skipOptionalExtras = options.skipOptionalExtras !== false;
    const includeAllUnresolved = Boolean(options.includeAllUnresolved);
    const savedAnswers = options.savedAnswers || [];
    const results = [];
    const candidates = queryAllDeep(
      document,
      "textarea, input[type='text'], input[type='url'], input:not([type])"
    );
    for (const el of candidates) {
      if (!isVisibleAndEditable(el)) continue;
      if (isComboboxInput(el)) continue;
      if (el.id === "resume_text" || el.id === "cover_letter_text") continue;
      if (
        el.getAttribute("maxlength") === "1" ||
        el.dataset?.otpBox === "true" ||
        el.hasAttribute("data-jobify-otp") ||
        el.autocomplete === "one-time-code"
      ) {
        continue;
      }
      if (
        el.closest(
          "[data-jobify-exp-index], [data-jobify-edu-index], [data-automation-id^='workExperience-'], [data-automation-id^='education-'], .select-shell, .select__control"
        )
      ) {
        continue;
      }

      const ctx = getFieldContext(el);
      if (!ctx.primaryLabel) continue;
      if (/cover\s*letter/i.test(ctx.primaryLabel)) continue;
      const stdMatch = resolveDesiredValueForField(ctx, profile, el, jobMeta, savedAnswers);
      if (stdMatch) continue; // Either matched by standard rule OR marked { skip: true }

      const required = isFieldRequired(el, ctx);
      const hasErrorState =
        el.getAttribute("aria-invalid") === "true" ||
        Boolean(getControlValidationErrorText(el, null, true)) ||
        Array.from(
          el
            .closest(
              ".field, .form-group, .application-question, .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField']"
            )
            ?.querySelectorAll(".field-error, [class*='error' i], [data-automation-id='errorMessage'], [id$='-error']") || []
        ).some((n) => isElementVisible(n) && (n.innerText || n.textContent || "").trim().length > 0);

      if (!hasErrorState && skipOptionalExtras && isOptionalUnneededExtraField(el, ctx, required)) {
        continue;
      }

      // Every required or errored text input that wasn't matched deterministically MUST be answered so nothing blocks Submit!
      const isQuestionInput =
        required ||
        hasErrorState ||
        includeAllUnresolved ||
        el.tagName === "TEXTAREA" ||
        /\?|why\b|describe\b|tell\s+us|explain|elaborate|example|evidence|exceptional|achievement|what\s+(interests|excites|are\s+the\s+most|motivated|draws)|how\s+do\s+you|proud\s+of|core\s+technical\s+stack|summary|motivation/i.test(
          ctx.primaryLabel
        );
      if (isQuestionInput) {
        if (options.onlyRequiredOpenEnded && !required && !hasErrorState) continue;
        results.push({
          element: el,
          label: ctx.primaryLabel.split("|")[0].trim() || ctx.primaryLabel.slice(0, 140),
          fullLabel: ctx.fullLabel,
          fieldType: el.tagName.toLowerCase(),
          required: required || hasErrorState,
          maxLength: el.maxLength > 0 ? el.maxLength : null
        });
      }
    }
    return results;
  }

  function isCustomOptionSelected(el) {
    if (!el) return false;
    if (
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      el.getAttribute("data-state") === "checked" ||
      el.getAttribute("data-state") === "on" ||
      el.getAttribute("data-selected") === "true"
    ) {
      return true;
    }
    const cls = typeof el.className === "string" ? el.className : "";
    return /\b(active|selected|is-selected|checked)\b|_active_/i.test(cls);
  }

  function scanCustomInteractiveGroups(doc = document) {
    const ariaCheckboxes = Array.from(doc.querySelectorAll("[role='checkbox'], [role='switch']")).filter((el) => {
      if (el.tagName === "INPUT" || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      if (isTrapOrSystemInput(el) || !isElementVisible(el)) return false;
      if (el.closest(COOKIE_CONSENT_SELECTOR) || el.closest("#jobify-copilot-host") || isHeaderOrNavButton(el)) return false;
      // Skip multi-select dropdown option items inside listboxes
      if (el.closest("[role='listbox'], [role='menu'], .select__menu")) return false;
      return true;
    });

    const ariaRadioGroups = [];
    const seenRadioContainers = new WeakSet();
    for (const rg of Array.from(doc.querySelectorAll("[role='radiogroup']"))) {
      if (!isElementVisible(rg) || rg.closest(COOKIE_CONSENT_SELECTOR) || rg.closest("#jobify-copilot-host")) continue;
      const radios = Array.from(rg.querySelectorAll("[role='radio']")).filter(
        (r) => r.tagName !== "INPUT" && isElementVisible(r) && !r.disabled && r.getAttribute("aria-disabled") !== "true"
      );
      if (radios.length < 2) continue;
      seenRadioContainers.add(rg);
      const wrap =
        rg.closest(
          ".ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], [data-jobify-field], .field, .form-group, fieldset"
        ) || rg;
      const ctx = getFieldContext(rg);
      const lblEl = wrap.querySelector("label, legend, .ashby-application-form-question-title, [class*='question' i], [class*='label' i]");
      const label =
        (
          rg.getAttribute("aria-label") ||
          (rg.getAttribute("aria-labelledby") && doc.getElementById(rg.getAttribute("aria-labelledby"))?.innerText) ||
          lblEl?.innerText ||
          ctx.primaryLabel ||
          "Choice Question"
        )
          .replace(/\s+/g, " ")
          .trim();
      const required =
        rg.getAttribute("aria-required") === "true" ||
        hasCssRequiredMarker(wrap) ||
        (lblEl ? hasCssRequiredMarker(lblEl) || /\*/.test(lblEl.innerText || "") : false) ||
        /\*/.test(label);

      ariaRadioGroups.push({
        kind: "aria_radio_group",
        container: rg,
        ctx: { ...ctx, primaryLabel: label, fullLabel: `${label} ${ctx.fullLabel || ""}`.trim() },
        label,
        required,
        options: radios.map((r) => ({
          el: r,
          text: (r.innerText || r.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
          selected: isCustomOptionSelected(r)
        }))
      });
    }

    const buttonChoiceGroups = [];
    const candidateContainers = new Set(
      Array.from(
        doc.querySelectorAll(
          ".ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], [data-jobify-field], [data-jobify-choice-group], .application-question, fieldset, [role='group'], .field, .form-group"
        )
      )
    );

    const UTILITY_BTN_RE =
      /^(submit|next|continue|save|back|previous|cancel|upload|attach|browse|remove|delete|clear|reset|add(\s|$)|sign\s*(in|up|out)|log\s*(in|out)|apply|autofill|show\s*(more|less)|read\s*more|toggle\s*flyout)/i;

    for (const entry of candidateContainers) {
      if (seenRadioContainers.has(entry) || entry.querySelector("[role='radiogroup']")) continue;
      if (!isElementVisible(entry) || entry.closest(COOKIE_CONSENT_SELECTOR) || entry.closest("#jobify-copilot-host")) continue;
      if (isHeaderOrNavButton(entry)) continue;

      const explicitAshbyBtns = Array.from(
        entry.querySelectorAll("button[class*='yesno'], button[class*='_option_'], button[data-choice-option]")
      ).filter((b) => isElementVisible(b) && !b.disabled);

      let choiceBtns = explicitAshbyBtns;
      if (choiceBtns.length < 2) {
        // Check for clean Yes/No or custom choice button groups (only if container doesn't hold text/select/file inputs)
        if (entry.querySelector("input:not([type='hidden']), select, textarea, [role='combobox']")) continue;
        const rawBtns = Array.from(entry.querySelectorAll("button:not([type='submit'])")).filter((b) => {
          if (!isElementVisible(b) || b.disabled || b.closest(".jb-inline-ai-wrap")) return false;
          const t = (b.innerText || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 42 || UTILITY_BTN_RE.test(t) || /jobify/i.test(t)) return false;
          return true;
        });
        const isYesNoPair =
          rawBtns.length === 2 &&
          rawBtns.every((b) => /^(yes|no|i\s+agree|i\s+do\s+not\s+agree|true|false)$/i.test((b.innerText || "").trim()));
        const isExplicitGroup =
          (entry.getAttribute("role") === "group" || entry.hasAttribute("data-jobify-choice-group")) &&
          rawBtns.length >= 2 &&
          rawBtns.length <= 6;
        if (isYesNoPair || isExplicitGroup) {
          choiceBtns = rawBtns;
        }
      }

      if (choiceBtns.length < 2) continue;

      const lblEl = entry.querySelector("label, legend, .ashby-application-form-question-title, [class*='question' i], [class*='label' i]");
      const label = (lblEl?.innerText || entry.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (!label) continue;
      const required =
        entry.getAttribute("aria-required") === "true" ||
        hasCssRequiredMarker(entry) ||
        (lblEl ? hasCssRequiredMarker(lblEl) || /\*/.test(lblEl.innerText || "") : false) ||
        /\*/.test(label);

      buttonChoiceGroups.push({
        kind: "button_group",
        container: entry,
        ctx: { primaryLabel: label, helperText: "", fullLabel: label },
        label,
        required,
        options: choiceBtns.map((b) => ({
          el: b,
          text: (b.innerText || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
          selected: isCustomOptionSelected(b)
        }))
      });
    }

    return { ariaCheckboxes, ariaRadioGroups, buttonChoiceGroups };
  }

  async function fillCustomInteractiveControls(
    profile,
    jobMeta = null,
    { forceOverwrite = false, fillOpenEndedWithAI = true, onlyNeededCleanMode = false, savedAnswers = [] } = {}
  ) {
    let filled = 0;
    const { ariaCheckboxes, ariaRadioGroups, buttonChoiceGroups } = scanCustomInteractiveGroups(document);

    // 1. Custom ARIA Checkboxes & Switches
    for (const cb of ariaCheckboxes) {
      if (!forceOverwrite && isCustomOptionSelected(cb)) continue;
      const ctx = getFieldContext(cb);
      const optTxt = `${getChoiceOptionLabel(cb)} ${ctx.fullLabel}`;
      if (!mayAutoCheckControl(cb, optTxt) || isMarketingOptIn(optTxt)) continue;
      if (!NEGATIVE_CHECKBOX_REGEX.test(optTxt) && CONSENT_CHECKBOX_REGEX.test(optTxt)) {
        dispatchRealClick(cb);
        highlightFilledElement(cb);
        filled++;
      }
    }

    // 2. Custom ARIA Radio Groups & Choice Button Groups
    for (const grp of [...ariaRadioGroups, ...buttonChoiceGroups]) {
      if (!forceOverwrite && grp.options.some((o) => o.selected)) continue;
      let desired = resolveDesiredValueForField(grp.ctx, profile, grp.container, jobMeta, savedAnswers);
      if (desired?.skip) continue;
      const optTexts = grp.options.map((o) => o.text);
      const isBinYesNo = isBinaryYesNoOptionList(optTexts);
      if (!desired && (grp.required || isBinYesNo || !onlyNeededCleanMode) && fillOpenEndedWithAI) {
        desired = await askAiToPickOption(grp.label, optTexts, jobMeta, profile);
      }
      if (!desired && isBinYesNo) {
        desired = resolveBinaryYesNoFallback(grp.label, profile, jobMeta, savedAnswers, grp.container);
      }
      if (!desired || desired.skip) continue;
      const wrappers = grp.options.map((o) => ({ el: o.el, innerText: o.text }));
      const matchWrap = findMatchingOptionElement(wrappers, desired);
      if (matchWrap?.el) {
        dispatchRealClick(matchWrap.el);
        highlightFilledElement(matchWrap.el);
        filled++;
      }
    }

    return filled;
  }

  // Extract a complete structured manifest of all available fields on the current page BEFORE filling
  function extractFormFieldsInventory(profile = { personal: {}, workAuthAndEEO: {} }, jobMeta = null) {
    const meta = jobMeta || extractJobMetadata(document);
    const fields = [];
    let requiresCoverLetter = false;
    const seenRadioGroups = new Set();
    const seenCheckboxGroups = new Set();

    // Include custom ARIA checkboxes, ARIA radio groups, Ashby Yes/No & generic button choice groups
    const customGroups = scanCustomInteractiveGroups(document);
    for (const cb of customGroups.ariaCheckboxes) {
      const ctx = getFieldContext(cb);
      const lbl = (getChoiceOptionLabel(cb) || ctx.primaryLabel || "Consent Checkbox").slice(0, 90);
      const req = isFieldRequired(cb, ctx) || (CONSENT_CHECKBOX_REGEX.test(`${lbl} ${ctx.fullLabel}`) && !NEGATIVE_CHECKBOX_REGEX.test(lbl));
      fields.push({
        index: fields.length + 1,
        kind: "aria_checkbox",
        label: lbl,
        required: req,
        isCoverLetter: false,
        currentlyFilled: isCustomOptionSelected(cb)
      });
    }
    for (const grp of [...customGroups.ariaRadioGroups, ...customGroups.buttonChoiceGroups]) {
      fields.push({
        index: fields.length + 1,
        kind: grp.kind,
        label: grp.label,
        required: grp.required,
        isCoverLetter: false,
        currentlyFilled: grp.options.some((o) => o.selected)
      });
    }

    const allEls = queryAllDeep(
      document,
      "input, select, textarea, [role='combobox'], button[aria-haspopup='listbox']"
    );

    for (const el of allEls) {
      if (isTrapOrSystemInput(el) || el.disabled) continue;
      if (el.tagName !== "INPUT" && el.querySelector?.("input[role='combobox']")) continue;

      if (el.type === "file") {
        if (!isActionableFileInput(el)) continue;
        const ctx = getFieldContext(el);
        const lbl = (ctx.primaryLabel || ctx.fullLabel || "File Upload").split("|")[0].trim();
        const isCl = /cover\s*letter/i.test(ctx.fullLabel);
        const req = isFieldRequired(el, ctx);
        if (isCl && (req || meta.mentionsCoverLetter)) requiresCoverLetter = true;
        fields.push({
          index: fields.length + 1,
          kind: isCl ? "cover_letter_file" : "resume_file",
          label: lbl,
          required: req,
          isCoverLetter: isCl,
          currentlyFilled: Boolean(el.files && el.files.length > 0)
        });
        continue;
      }

      if (isComboboxInput(el)) {
        if (isInHiddenAncestor(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const ctx = getFieldContext(el);
        const req = isFieldRequired(el, ctx);
        fields.push({
          index: fields.length + 1,
          kind: "combobox",
          label: (ctx.primaryLabel || el.id || "Dropdown").split("|")[0].trim(),
          required: req,
          isCoverLetter: false,
          currentlyFilled: hasComboboxSelection(el)
        });
        continue;
      }

      if (!isVisibleAndEditable(el)) continue;
      if (el.type === "password") continue;
      if (
        el.getAttribute("maxlength") === "1" ||
        el.dataset?.otpBox === "true" ||
        el.hasAttribute("data-jobify-otp") ||
        el.autocomplete === "one-time-code"
      ) {
        continue;
      }

      const ctx = getFieldContext(el);
      const req = isFieldRequired(el, ctx);

      if (el.type === "radio") {
        const gk = el.name || ctx.primaryLabel;
        if (seenRadioGroups.has(gk)) continue;
        seenRadioGroups.add(gk);
        const radioScope = el.getRootNode?.() || document;
        const groupRadios = el.name
          ? Array.from(radioScope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
          : [el];
        fields.push({
          index: fields.length + 1,
          kind: "radio_group",
          label: (ctx.primaryLabel || gk || "Choice").split("|")[0].trim(),
          required: req,
          isCoverLetter: false,
          currentlyFilled: groupRadios.some((r) => r.checked)
        });
        continue;
      }

      if (el.type === "checkbox") {
        const cbGroup = resolveCheckboxGroup(el, el.getRootNode?.() || document);
        if (cbGroup) {
          if (seenCheckboxGroups.has(cbGroup.groupKey)) continue;
          seenCheckboxGroups.add(cbGroup.groupKey);
          const groupReq = isFieldRequired(el, cbGroup.groupCtx);
          fields.push({
            index: fields.length + 1,
            kind: "checkbox_group",
            label: (cbGroup.groupCtx.primaryLabel || "Multi-Select").split("|")[0].trim(),
            required: groupReq,
            isCoverLetter: false,
            currentlyFilled: cbGroup.checkboxes.some((c) => c.checked)
          });
          continue;
        }
        const isConsentReq =
          req || (CONSENT_CHECKBOX_REGEX.test(ctx.fullLabel) && !NEGATIVE_CHECKBOX_REGEX.test(ctx.fullLabel));
        fields.push({
          index: fields.length + 1,
          kind: "checkbox",
          label: (getChoiceOptionLabel(el) || ctx.primaryLabel || "Checkbox").slice(0, 90),
          required: isConsentReq,
          isCoverLetter: false,
          currentlyFilled: Boolean(el.checked)
        });
        continue;
      }

      const isClText = el.tagName === "TEXTAREA" && /cover\s*letter/i.test(ctx.primaryLabel);
      if (isClText && (req || meta.mentionsCoverLetter)) {
        requiresCoverLetter = true;
      }

      const currentlyFilled =
        el.tagName === "SELECT"
          ? Boolean(el.value && el.selectedIndex > 0)
          : Boolean((el.value || "").trim().length > 0);

      fields.push({
        index: fields.length + 1,
        kind: isClText ? "cover_letter_text" : el.tagName.toLowerCase(),
        label: (ctx.primaryLabel || el.name || el.id || "Field").split("|")[0].trim(),
        required: req,
        isCoverLetter: isClText,
        currentlyFilled
      });
    }

    const emptyRequiredCount = fields.filter((f) => f.required && !f.currentlyFilled).length;
    return {
      totalFields: fields.length,
      emptyFieldsCount: fields.filter((f) => !f.currentlyFilled).length,
      emptyRequiredCount,
      requiresCoverLetter,
      fields
    };
  }

  function countActionableFormControls() {
    const inputs = queryAllDeep(document, "input, select, textarea").filter((el) =>
      el.type === "file" ? isActionableFileInput(el) : isVisibleAndEditable(el)
    );
    const custom = scanCustomInteractiveGroups(document);
    return (
      inputs.length +
      custom.ariaCheckboxes.length +
      custom.ariaRadioGroups.length +
      custom.buttonChoiceGroups.length
    );
  }

  function extractElementHref(el) {
    if (!el) return null;
    const anchor = el.tagName === "A" ? el : el.closest?.("a[href]") || el.querySelector?.("a[href]");
    const raw =
      anchor?.getAttribute?.("href") ||
      el.getAttribute?.("href") ||
      el.dataset?.href ||
      el.dataset?.url ||
      el.dataset?.applyUrl ||
      el.getAttribute?.("formaction") ||
      "";
    const trimmed = String(raw || "").trim();
    if (!trimmed || /^#|^javascript:|^mailto:|^tel:/i.test(trimmed)) return null;
    try {
      return new URL(trimmed, location.href).href;
    } catch (_) {
      return null;
    }
  }

  function clickElementAndInner(el, opts = {}) {
    if (!el) return;
    const bypassCooldown = Boolean(opts?.bypassCooldown);
    const now = Date.now();
    const actionSig = (
      `${el.innerText || el.textContent || el.value || el.getAttribute?.("aria-label") || ""}|${el.getAttribute?.("href") || ""}|${el.dataset?.automationId || ""}`
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    const lastClickTs = Number(el.getAttribute?.("data-jobify-apply-clicked-ts") || 0);
    const lastClickSig = el.getAttribute?.("data-jobify-apply-clicked-sig") || "";
    if (!bypassCooldown && lastClickSig === actionSig && now - lastClickTs < 1500) return;
    try {
      el.setAttribute?.("data-jobify-apply-clicked-ts", String(now));
      el.setAttribute?.("data-jobify-apply-clicked-sig", actionSig);
      el.scrollIntoView({ block: "center", behavior: "instant" });
    } catch (err) {
  noteIgnoredError("adapters:actionSig", err);
}

    const stripBlankTargetOnAnchor = (node) => {
      const anchor = node?.tagName === "A" ? node : node?.closest?.("a");
      if (!anchor) return;
      const rawHref = (anchor.getAttribute("href") || "").trim();
      if (anchor.getAttribute("target") === "_blank" && rawHref && !/^javascript:|^#/i.test(rawHref)) {
        try {
          anchor.removeAttribute("target");
        } catch (err) {
  noteIgnoredError("adapters:rawHref", err);
}
      }
    };

    const selfIsFilter = el.getAttribute?.("data-automation-id") === "click_filter";
    const wdFilter = selfIsFilter
      ? el
      : el.querySelector?.("[data-automation-id='click_filter']") ||
        (el.tagName !== "BUTTON" && el.tagName !== "A"
          ? el.parentElement?.querySelector?.("[data-automation-id='click_filter']")
          : null);
    if (wdFilter && isElementVisible(wdFilter)) {
      stripBlankTargetOnAnchor(wdFilter);
      dispatchRealClick(wdFilter);
      if (wdFilter !== el && (el.tagName === "BUTTON" || el.tagName === "A")) {
        try {
          el.click();
        } catch (err) {
  noteIgnoredError("adapters:rawHref", err);
}
      }
      return;
    }
    const innerAction =
      el.tagName !== "A" && el.tagName !== "BUTTON"
        ? el.querySelector?.("a, button, [role='button']")
        : null;
    if (innerAction && isElementVisible(innerAction)) {
      try {
        innerAction.setAttribute?.("data-jobify-apply-clicked-ts", String(now));
        innerAction.setAttribute?.("data-jobify-apply-clicked-sig", actionSig);
      } catch (err) {
  noteIgnoredError("adapters:rawHref", err);
}
      stripBlankTargetOnAnchor(innerAction);
      dispatchRealClick(innerAction);
      return;
    }
    stripBlankTargetOnAnchor(el);
    dispatchRealClick(el);
  }

  // Detect open "Start Your Application" / Apply-Method Choice Modal (e.g. Workday Apply Manually vs LinkedIn / Last Application)
  function findApplyModalChoiceButton(doc = document) {
    const explicitManual = Array.from(
      doc.querySelectorAll(
        "[data-automation-id='applyManually'], [data-uxi-element-id*='applyManually' i], [data-jobify-apply-manual]"
      )
    ).find((el) => isElementVisible(el) && !el.disabled);
    if (explicitManual) {
      return explicitManual.querySelector?.("a, button") || explicitManual;
    }

    const visibleInteractive = Array.from(
      doc.querySelectorAll("a, button, [role='button'], input[type='button'], input[type='submit']")
    ).filter(
      (el) =>
        !el.disabled &&
        isElementVisible(el) &&
        !isHeaderOrNavButton(el) &&
        !el.closest("#application_form, #application-form, #grnhse_app, [class*='ashby-application-form']")
    );

    const manualTextBtn = visibleInteractive.find((el) => {
      const txt = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return /^(apply\s*manually|manually\s*apply|fill\s*out\s*manually|manual\s*application|continue\s*manually|apply\s*without\s*linkedin)$/i.test(
        txt
      );
    });
    if (manualTextBtn) return manualTextBtn;

    // Fallback inside an open dialog ONLY if no "Apply Manually" exists (never pick LinkedIn or Use My Last Application!)
    const modalRoot = Array.from(
      doc.querySelectorAll(
        "[data-automation-id='wd-popup-frame'], [data-automation-id*='popup' i], [role='dialog'], [aria-modal='true'], dialog[open]"
      )
    ).find(isElementVisible);
    if (modalRoot) {
      // Do not treat an active candidate form modal (e.g. Easy Apply with First/Last Name inputs) as a pre-form choice modal
      const modalInputs = Array.from(modalRoot.querySelectorAll("input, select, textarea")).filter((i) => {
        if (isTrapOrSystemInput(i) || i.disabled) return false;
        if (
          i.type === "hidden" ||
          i.type === "submit" ||
          i.type === "button" ||
          i.type === "password" ||
          i.type === "checkbox" ||
          i.type === "radio"
        ) {
          return false;
        }
        return isVisibleAndEditable(i);
      });
      if (modalInputs.length >= 2) return null;

      const autofillBtn = Array.from(
        modalRoot.querySelectorAll(
          "[data-automation-id='autofillWithResume'], [data-automation-id*='apply' i], a, button, [role='button']"
        )
      ).find((el) => {
        if (!isElementVisible(el) || el.disabled) return false;
        const autoId = el.dataset?.automationId || "";
        if (/linkedin|useMyLast|close|cancel/i.test(autoId)) return false;
        const txt = (el.innerText || el.textContent || "").replace(/[→›»↗⟶▶]+/g, "").replace(/\s+/g, " ").trim();
        if (/linkedin|indeed|last\s*(application|location)|cancel|close|back/i.test(txt)) return false;
        return (
          autoId === "autofillWithResume" ||
          /^(autofill\s*with\s*resume|upload\s*a?\s*resume|continue\s*without\s*linkedin|start(\s+your|\s+new)?\s+application|create\s+new\s+application)$/i.test(
            txt
          )
        );
      });
      if (autofillBtn) return autofillBtn;
    }

    return null;
  }

  function hasRealCandidateFormFields(doc = document) {
    // If an Apply-Method modal ("Apply Manually") is open on top of the page, we are not in the candidate form yet
    if (findApplyModalChoiceButton(doc)) return false;

    const hasDirectAppSections = hasDirectApplicationResumeOrSections(doc);

    // If a password input, OAuth chooser, Email-Choice gate, or 2-step Email-First gate is visible and there is no
    // Resume upload or application section on the page, this is a standalone Login / Create Account / Auth wall!
    const hasVisiblePassword = queryAllDeep(doc, "input[type='password']").some(isVisibleAndEditable);
    if (
      !hasDirectAppSections &&
      (hasVisiblePassword ||
        isOAuthProviderScreen(doc) ||
        Boolean(findEmailAuthChoiceButton(doc)) ||
        Boolean(detectEmailFirstAuthStep(doc)) ||
        detectGdprConsentRequirement(doc).required)
    ) {
      return false;
    }

    if (queryAllDeep(doc, "input[type='file']").some(isActionableFileInput)) {
      return true;
    }

    const visibleInputs = queryAllDeep(
      doc,
      "input, select, textarea, [role='combobox'], button[aria-haspopup='listbox'], button[aria-haspopup='true']"
    ).filter((el) => {
      if (isTrapOrSystemInput(el) || el.disabled) return false;
      if (
        el.type === "password" ||
        el.type === "hidden" ||
        el.type === "submit" ||
        el.type === "button" ||
        el.type === "checkbox" ||
        el.type === "radio"
      ) {
        return false;
      }
      if (el.getAttribute("maxlength") === "1" || el.dataset?.otpBox === "true" || el.autocomplete === "one-time-code") {
        return false;
      }
      if (isComboboxInput(el)) {
        if (isInHiddenAncestor(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      return isVisibleAndEditable(el);
    });

    for (const el of visibleInputs) {
      const sig = `${el.id || ""} ${el.name || ""} ${el.autocomplete || ""} ${el.placeholder || ""} ${el.dataset?.automationId || ""} ${el.getAttribute?.("aria-label") || ""}`.toLowerCase();
      if (
        /first[_-\s]?name|last[_-\s]?name|full[_-\s]?name|given[_-\s]?name|family[_-\s]?name|legal[_-\s]?name|_systemfield_name|phone[-_\s]?number|\bphone\b|\bmobile\b|linkedin|github|portfolio|street[_-\s]?address|address[_-\s]?line|addresssection|postal[_-\s]?code|zip[_-\s]?code|how\s+did\s+you\s+hear|work\s+authoriz|sponsorship|visa\s+status|desired\s+salary|compensation|years\s+of\s+experience/i.test(
          sig
        )
      ) {
        return true;
      }
      const ctx = getFieldContext(el);
      if (
        /first\s*name|last\s*name|full\s*name|given\s*name|family\s*name|legal\s*name|phone\s*number|mobile\s*number|linkedin|github|portfolio|street\s*address|address\s*line|postal\s*code|zip\s*code|how\s+did\s+you\s+hear|authorized\s+to\s+work|work\s+authorization|require\s+sponsorship|visa\s+sponsorship|desired\s+salary|salary\s+expectations|years\s+of\s+experience|cover\s+letter/i.test(
          ctx.fullLabel
        )
      ) {
        return true;
      }
    }

    const insideAppContainer = visibleInputs.filter((el) =>
      Boolean(
        el.closest(
          "[data-automation-id*='applyFlow' i], [data-automation-id*='myInformation' i], [data-automation-id*='contactInformation' i], [class*='ashby-application-form'], #application_form, #grnhse_app, .application-form, [class*='applicationForm' i], [class*='apply-form' i], [id*='application-form' i], [id*='apply-form' i], [role='dialog'], [aria-modal='true'], form:not([role='search']):not([action*='search' i])"
        )
      )
    );
    if (
      insideAppContainer.some((el) =>
        Boolean(
          el.closest(
            "[data-automation-id*='applyFlow' i], [data-automation-id*='myInformation' i], [data-automation-id*='contactInformation' i], [class*='ashby-application-form'], #application_form, #grnhse_app"
          )
        )
      )
    ) {
      return true;
    }
    return insideAppContainer.length >= 2 || visibleInputs.length >= 3;
  }

  function isBlockedCompanyOrProfileLink(el, rawHref = "") {
    const href = String(rawHref || extractElementHref(el) || el?.getAttribute?.("href") || "").trim();
    if (/linkedin\.com\/(company|school|in|showcase|feed|pulse|groups|events|learning)\b/i.test(href)) {
      return true;
    }
    if (
      /^\/(company|school|in|showcase|feed|pulse)\//i.test(href) &&
      /linkedin\.com/i.test(location.hostname || "")
    ) {
      return true;
    }
    if (
      el?.closest?.(
        ".topcard__org-name-link, .job-details-jobs-unified-top-card__company-name, .sub-nav-cta__optional-url, .base-search-card__subtitle, [data-tracking-control-name*='company' i], [data-tracking-control-name*='card-subtitle' i], [data-tracking-control-name*='similar-jobs' i], [data-tracking-control-name*='people-also-viewed' i]"
      )
    ) {
      return true;
    }
    return false;
  }

  function findApplyEntryCandidates(doc = document) {
    return queryAllDeep(
      doc,
      "[data-automation-id='adventureButton'], [data-uxi-element-id*='adventureButton' i], [data-automation-id*='applyButton' i], [data-jobify-apply-btn], a[href$='/application'], a[href*='/application?'], a.postings-btn[href*='/apply'], a[href*='/careers/apply/'], a[href*='/apply/'], [class*='apply-button' i], [id*='apply-button' i], button, a[role='button'], a[role='tab'], [role='button'], input[type='button'], input[type='submit'], a"
    ).filter((el) => {
      if (el.disabled || !isElementVisible(el)) return false;
      if (isHeaderOrNavButton(el)) return false;
      if (el.closest(COOKIE_CONSENT_SELECTOR)) return false;
      if (el.closest("#jobify-copilot-host")) return false;
      const resolvedHref = extractElementHref(el) || el.getAttribute("href") || "";
      if (isBlockedCompanyOrProfileLink(el, resolvedHref)) return false;
      const autoId = el.dataset?.automationId || "";
      if (/^(applyWithLinkedIn|useMyLastApplication|utilityButtonSignIn)$/i.test(autoId)) return false;
      const rawTxt = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
        .replace(/[→›»↗⟶▶]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        /with\s+(linkedin|indeed|seek|xing|glassdoor|google|apple|facebook)|use\s+my\s+last\s+(application|location)|refer\s+a\s+friend|job\s+alert|save\s+job|share|view\s+company|company\s+page|follow\s+company/i.test(
          rawTxt
        )
      ) {
        return false;
      }
      if (
        el.hasAttribute("data-jobify-apply-btn") ||
        autoId === "adventureButton" ||
        /adventureButton/i.test(el.dataset?.uxiElementId || "")
      ) {
        return true;
      }
      const href = el.getAttribute("href") || "";
      if (/^application$/i.test(rawTxt)) {
        return el.getAttribute("role") === "tab" || /\/application(\?|$)/i.test(href);
      }
      return /^(apply(\s+(now|(for|to)\s+(this\s+|the\s+|a\s+)?(job|role|position|opening|opportunity|posting|requisition)|online|here|externally|on\s+company\s+(site|website|page|portal)|directly|today|manually|with\s+resume))?|quick\s+apply|easy\s+apply|1[-\s]?click\s+apply|instant\s+apply|start(\s+(your|my|new))?\s+application|begin(\s+(your|my))?\s+application|continue\s+to\s+application|go\s+to\s+application|submit\s+an?\s+application|i'?m\s+interested)$/i.test(
        rawTxt
      );
    });
  }

  // Click "Apply" / "Apply Now" AND handle Workday / multi-option "Start Your Application" -> "Apply Manually" modal!
  async function clickApplyEntryButton() {
    document.documentElement.removeAttribute("data-jobify-last-window-open");

    // Guard against LinkedIn Company Pages (/company/...): pivot to a real /jobs/view/ posting if present, never click company nav!
    if (/linkedin\.com\/(company|school)\//i.test(location.href || "")) {
      const firstJobPostingLink = Array.from(document.querySelectorAll("a[href*='/jobs/view/']")).find(
        (a) => isElementVisible(a) && /^https?:\/\/[^/]*linkedin\.com\/jobs\/view\//i.test(a.href || "")
      );
      if (firstJobPostingLink?.href) {
        try {
          window.location.assign(firstJobPostingLink.href);
        } catch (err) { noteIgnoredError("adapters:merged", err); }
        return {
          clicked: true,
          pivotedFromCompanyPage: true,
          href: firstJobPostingLink.href,
          opensNewTab: false
        };
      }
      return { clicked: false, blockedCompanyPage: true };
    }

    const readCapturedWindowOpen = () => {
      const captured = document.documentElement.getAttribute("data-jobify-last-window-open") || "";
      if (/linkedin\.com\/(company|school|in|showcase)\b/i.test(captured)) return null;
      return /^https?:\/\//i.test(captured) ? captured : null;
    };

    const navigateIfStuckOnSameView = async (rawHref, prevUrl) => {
      if (!rawHref || !/^https?:\/\//i.test(rawHref)) return false;
      if (isBlockedCompanyOrProfileLink(null, rawHref)) return false;
      if (findApplyModalChoiceButton(document)) return false;
      if (
        location.href !== prevUrl ||
        hasRealCandidateFormFields(document) ||
        Boolean(findGuestOrSkipAuthButton(document)) ||
        Boolean(findEmailAuthChoiceButton(document)) ||
        Boolean(findSsoProviderChoiceButton(document)) ||
        isOAuthProviderScreen(document) ||
        Boolean(detectEmailFirstAuthStep(document)) ||
        Array.from(document.querySelectorAll("input[type='password']")).some(isVisibleAndEditable)
      ) {
        return false;
      }
      try {
        window.location.assign(rawHref);
        return true;
      } catch (_) {
        return false;
      }
    };

    // 1. If "Start Your Application" modal ("Apply Manually") is ALREADY open on screen, click it immediately!
    const existingModalBtn = findApplyModalChoiceButton(document);
    if (existingModalBtn) {
      const prevUrl = location.href;
      const modalHref = extractElementHref(existingModalBtn);
      const modalTarget =
        existingModalBtn.getAttribute("target") || existingModalBtn.closest("a")?.getAttribute("target") || "";
      clickElementAndInner(existingModalBtn);
      for (let w = 0; w < 5; w++) {
        await sleep(160);
        if (
          !findApplyModalChoiceButton(document) ||
          location.href !== prevUrl ||
          hasRealCandidateFormFields(document) ||
          Boolean(findGuestOrSkipAuthButton(document)) ||
          Boolean(findEmailAuthChoiceButton(document)) ||
          Boolean(findSsoProviderChoiceButton(document)) ||
          isOAuthProviderScreen(document) ||
          Array.from(document.querySelectorAll("input[type='password']")).some(isVisibleAndEditable)
        ) {
          break;
        }
      }
      if (modalHref && modalTarget !== "_blank") {
        await navigateIfStuckOnSameView(modalHref, prevUrl);
      }
      return {
        clicked: true,
        clickedModalChoice: true,
        href: readCapturedWindowOpen() || modalHref || null,
        windowOpenUrl: readCapturedWindowOpen(),
        opensNewTab: modalTarget === "_blank" || Boolean(readCapturedWindowOpen())
      };
    }

    // 2. If page has a lazy embedded ATS iframe below the fold (e.g. Databricks #grnhse_iframe), scroll it into view
    const embeddedIframe = document.querySelector(
      "iframe[src*='greenhouse.io'], iframe[src*='ashbyhq.com'], iframe[src*='lever.co'], iframe[src*='myworkdayjobs.com'], iframe[src*='icims.com'], iframe[src*='smartrecruiters.com'], #grnhse_iframe"
    );
    if (embeddedIframe) {
      try {
        embeddedIframe.scrollIntoView({ block: "center", behavior: "instant" });
      } catch (err) {
  noteIgnoredError("adapters:navigateIfStuckOnSameView", err);
}
    }

    // 3. Otherwise find the primary Apply / Apply Now entry button on the job posting
    const candidates = findApplyEntryCandidates(document);
    if (candidates.length === 0) {
      return { clicked: false };
    }

    const chosenBtn =
      candidates.find(
        (c) =>
          c.hasAttribute("data-jobify-apply-btn") ||
          c.dataset?.automationId === "adventureButton" ||
          /^apply(\s+(now|(for|to)\s+(this\s+|the\s+|a\s+)?(job|role|position|opening|opportunity)))?$/i.test(
            (c.innerText || "").replace(/[→›»↗⟶▶]+/g, "").replace(/\s+/g, " ").trim()
          )
      ) || candidates[0];

    const beforeUrl = location.href;
    const href = extractElementHref(chosenBtn);
    const targetAttr = chosenBtn.getAttribute("target") || chosenBtn.closest("a")?.getAttribute("target") || "";
    clickElementAndInner(chosenBtn);

    // 4. Poll up to 2.0s (10 x 200ms) for async "Start Your Application" modal (Workday wd-popup-frame -> Apply Manually)
    // Keep polling concise so backgrounded tabs never stall; service_worker also polls for modal/form/child-tab!
    for (let tick = 0; tick < 10; tick++) {
      await sleep(200);
      const modalChoice = findApplyModalChoiceButton(document);
      if (modalChoice) {
        await sleep(80);
        const urlAtModal = location.href;
        const mHref = extractElementHref(modalChoice);
        const mTarget = modalChoice.getAttribute("target") || modalChoice.closest("a")?.getAttribute("target") || "";
        clickElementAndInner(modalChoice);
        for (let mw = 0; mw < 4; mw++) {
          await sleep(150);
          if (
            !findApplyModalChoiceButton(document) ||
            location.href !== urlAtModal ||
            hasRealCandidateFormFields(document) ||
            Boolean(findGuestOrSkipAuthButton(document)) ||
            Boolean(findEmailAuthChoiceButton(document)) ||
            Boolean(findSsoProviderChoiceButton(document)) ||
            isOAuthProviderScreen(document) ||
            Array.from(document.querySelectorAll("input[type='password']")).some(isVisibleAndEditable)
          ) {
            break;
          }
        }
        if (mHref && mTarget !== "_blank") {
          await navigateIfStuckOnSameView(mHref, urlAtModal);
        }
        return {
          clicked: true,
          clickedModalChoice: true,
          href: readCapturedWindowOpen() || mHref || href || null,
          windowOpenUrl: readCapturedWindowOpen(),
          opensNewTab: mTarget === "_blank" || targetAttr === "_blank" || Boolean(readCapturedWindowOpen())
        };
      }

      const formOrAuthReady =
        hasRealCandidateFormFields(document) ||
        Boolean(findGuestOrSkipAuthButton(document)) ||
        Boolean(findEmailAuthChoiceButton(document)) ||
        Boolean(findSsoProviderChoiceButton(document)) ||
        isOAuthProviderScreen(document) ||
        Boolean(detectEmailFirstAuthStep(document)) ||
        Array.from(document.querySelectorAll("input[type='password']")).some(isVisibleAndEditable);

      // Only exit early on URL change after at least 3 ticks (600ms) so Workday #apply / /apply URL changes that open a modal still catch the modal!
      if (formOrAuthReady || (tick >= 3 && location.href !== beforeUrl)) {
        return {
          clicked: true,
          clickedModalChoice: false,
          transitionedToFormOrAuth: formOrAuthReady,
          href: readCapturedWindowOpen() || href || null,
          windowOpenUrl: readCapturedWindowOpen(),
          opensNewTab: targetAttr === "_blank" || Boolean(readCapturedWindowOpen())
        };
      }
    }

    // 5. Direct href navigation fallback ONLY if no modal is open and same-tab link click was swallowed
    const isWorkdayAdventure = chosenBtn.dataset?.automationId === "adventureButton";
    if (href && targetAttr !== "_blank" && !isWorkdayAdventure) {
      await navigateIfStuckOnSameView(href, beforeUrl);
    }

    return {
      clicked: true,
      clickedModalChoice: false,
      href: readCapturedWindowOpen() || href || null,
      windowOpenUrl: readCapturedWindowOpen(),
      opensNewTab: targetAttr === "_blank" || Boolean(readCapturedWindowOpen())
    };
  }

  // Auto-open collapsed / tabbed application views (e.g. Ashby /application tab, Lever /apply button, Workday Apply)
  async function ensureApplicationFormOpen(options = {}) {
    if (
      options?.skipApplyGate ||
      window !== window.top ||
      (!findApplyModalChoiceButton(document) &&
        (hasRealCandidateFormFields(document) ||
          countActionableFormControls() > 0 ||
          queryAllDeep(document, "input[type='password']").some(isVisibleAndEditable)))
    ) {
      return { hasControls: countActionableFormControls() > 0, clickedApplyGate: false };
    }
    const embeddedIframe = document.querySelector(
      "iframe[src*='greenhouse.io'], iframe[src*='ashbyhq.com'], iframe[src*='lever.co'], iframe[src*='myworkdayjobs.com'], iframe[src*='icims.com'], iframe[src*='smartrecruiters.com'], #grnhse_iframe"
    );
    if (embeddedIframe) {
      try {
        embeddedIframe.scrollIntoView({ block: "center", behavior: "instant" });
      } catch (err) {
  noteIgnoredError("adapters:ensureApplicationFormOpen", err);
}
      return { hasControls: false, clickedApplyGate: false };
    }

    const res = await clickApplyEntryButton();
    if (!res.clicked) {
      return { hasControls: countActionableFormControls() > 0, clickedApplyGate: false };
    }

    for (let i = 0; i < 8; i++) {
      await sleep(160);
      if (hasRealCandidateFormFields(document) || countActionableFormControls() > 0) {
        return { hasControls: true, clickedApplyGate: true };
      }
    }

    return {
      hasControls: countActionableFormControls() > 0,
      clickedApplyGate: true,
      navigatingHref: res.href || null
    };
  }

  function isButtonDisabledState(b) {
    if (!b) return true;
    return Boolean(b.disabled || b.getAttribute("aria-disabled") === "true" || b.getAttribute("data-disabled") === "true");
  }

  // Find Next Step vs. Final Submit button on multi-page wizards and single-page forms (including open Shadow DOMs)
  function findWizardButtons({ includeDisabled = false } = {}) {
    const btns = queryAllDeep(
      document,
      "[data-jobify-next], [data-jobify-submit], .ashby-application-form-submit-button, #submit_app, #btn-submit, .template-btn-submit, button[class*='submitButton' i], [data-uxi-element-id*='submit' i], [data-automation-id='bottom-navigation-next-button'], [data-automation-id='pageFooterNextButton'], button[type='submit'], input[type='submit'], button, [role='button']"
    ).filter(
      (b) =>
        (includeDisabled || !isButtonDisabledState(b)) &&
        isElementVisible(b) &&
        !isHeaderOrNavButton(b) &&
        !b.closest(COOKIE_CONSENT_SELECTOR) &&
        !b.closest("#jobify-copilot-host")
    );

    let nextBtn = null;
    let submitBtn = null;
    let consentBtn = null;

    for (const b of btns) {
      if (
        b.hasAttribute("data-jobify-apply-btn") ||
        b.dataset?.automationId === "adventureButton" ||
        b.dataset?.automationId === "applyManually"
      ) {
        continue;
      }
      const rawTxt = (b.innerText || b.value || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      const txt = rawTxt.replace(/[→›»↗⟶▶]+/g, "").replace(/\s+/g, " ").trim();
      const autoId = b.dataset?.automationId || "";
      const clsId = `${b.id || ""} ${typeof b.className === "string" ? b.className : ""} ${b.dataset?.uxiElementId || ""}`;

      if (!txt && !autoId && !clsId) continue;
      if (
        /^(back|previous|cancel|save\s*draft|sign\s*out|log\s*out|withdraw|upload|attach|browse|remove|delete|clear|reset|add(\s+another|\s+work|\s+education|\s+skill)?|autofill|yes|no)$/i.test(
          txt
        )
      ) {
        continue;
      }

      if (isAgreementOrTermsButton(b, txt)) {
        if (!consentBtn) consentBtn = b;
        continue;
      }

      const isWdFooterNext = autoId === "bottom-navigation-next-button" || autoId === "pageFooterNextButton";

      if (
        b.hasAttribute("data-jobify-next") ||
        (/^(next(\s*(step|page|section))?|continue(\s+to\s+[\w\s]+)?|(save|confirm)\s*(and|&)\s*continue|proceed(\s+to\s+application)?|review(\s*application)?)$/i.test(
          txt
        ) &&
          !/submit/i.test(txt)) ||
        (isWdFooterNext && !/submit/i.test(txt))
      ) {
        if (!nextBtn) nextBtn = b;
        continue;
      }

      const isExplicitSubmitClassOrId =
        b.classList?.contains("ashby-application-form-submit-button") ||
        /^(submit_app|btn-submit)$/i.test(b.id || "") ||
        /ashby-application-form-submit-button|template-btn-submit|submitButton/i.test(clsId);

      const isFormSubmitApply =
        /^(apply(\s+(now|for\s+this\s+(job|role|position)))?)$/i.test(txt) &&
        Boolean(b.closest("form, [class*='ashby-application-form']")) &&
        (b.getAttribute("type") === "submit" || b.tagName === "INPUT" || hasRealCandidateFormFields(document));

      const isNativeFormSubmitFallback =
        !nextBtn &&
        (b.getAttribute("type") === "submit" || (b.tagName === "INPUT" && b.type === "submit")) &&
        Boolean(b.closest("form, [class*='ashby-application-form']")) &&
        /submit|send|apply|complete|finish|confirm/i.test(`${txt} ${clsId}`);

      if (
        b.hasAttribute("data-jobify-submit") ||
        isExplicitSubmitClassOrId ||
        /^(submit(\s+(your\s+|my\s+)?(application|profile|candidacy|form|info|information|details|now))?|(send|complete|finalize|confirm)\s+(your\s+|my\s+)?application|finish(\s*(&|and)\s*submit)?|review\s*(&|and)\s*submit)$/i.test(
          txt
        ) ||
        isFormSubmitApply ||
        isNativeFormSubmitFallback ||
        (isWdFooterNext && /submit/i.test(txt))
      ) {
        if (!submitBtn) submitBtn = b;
      }
    }

    return { nextBtn, submitBtn, consentBtn };
  }

  async function clickWizardNextOrSubmit({ allowFinalSubmit = false, gateDecision = null } = {}) {
    // 1. Blur any focused input & close stray dropdown overlays so blur-based React/Workday validators run
    try {
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        document.activeElement.blur?.();
      }
      const wdClickFilter = document.querySelector("[data-automation-id='click_filter']:not([role='button'])");
      if (wdClickFilter && isElementVisible(wdClickFilter)) {
        dispatchRealClick(wdClickFilter);
      }
    } catch (err) {
  noteIgnoredError("adapters:clickWizardNextOrSubmit", err);
}
    await sleep(90);

    const consentReq = detectGdprConsentRequirement(document);
    const consentItems = detectUnconfirmedConsentItems(document);
    const { consentBtn } = findWizardButtons({ includeDisabled: false });
    if (consentBtn || consentReq.required || consentItems.length) {
      const cLabel = consentBtn
        ? (consentBtn.innerText || consentBtn.value || "Consent").replace(/\s+/g, " ").trim()
        : consentReq.buttonText || consentItems[0]?.label || "Consent Required";
      return { action: "blocked_consent", holdReason: "consent_required", buttonText: cLabel, consentItems };
    }

    const permitFinalSubmit = Boolean(allowFinalSubmit && (!gateDecision || gateDecision.allowSubmit === true));

    // 2. Find enabled Next/Submit button; if present in DOM but temporarily disabled by async validator, poll up to 1.6s
    let { nextBtn, submitBtn } = findWizardButtons({ includeDisabled: false });
    if (!nextBtn && !(submitBtn && permitFinalSubmit)) {
      const disabledCheck = findWizardButtons({ includeDisabled: true });
      if (disabledCheck.nextBtn || (disabledCheck.submitBtn && permitFinalSubmit)) {
        for (let waitIdx = 0; waitIdx < 8; waitIdx++) {
          await sleep(200);
          ({ nextBtn, submitBtn } = findWizardButtons({ includeDisabled: false }));
          if (nextBtn || (submitBtn && permitFinalSubmit)) break;
        }
      }
    }

    if (nextBtn) {
      const label = (nextBtn.innerText || nextBtn.value || "Next").replace(/\s+/g, " ").trim();
      const formEl = nextBtn.closest("form");
      const hadHtml5Invalid = Boolean(formEl && typeof formEl.checkValidity === "function" && !formEl.checkValidity());
      try {
        nextBtn.scrollIntoView({ block: "center" });
      } catch (err) {
  noteIgnoredError("adapters:label", err);
}
      await sleep(80);
      dispatchRealClick(nextBtn);
      return { action: "next", buttonText: label, hadHtml5Invalid };
    }

    if (submitBtn && permitFinalSubmit) {
      const label = (submitBtn.innerText || submitBtn.value || "Submit Application").replace(/\s+/g, " ").trim();
      const formEl = submitBtn.closest("form");
      const hadHtml5Invalid = Boolean(formEl && typeof formEl.checkValidity === "function" && !formEl.checkValidity());
      try {
        submitBtn.scrollIntoView({ block: "center" });
      } catch (err) {
  noteIgnoredError("adapters:label", err);
}
      await sleep(100);
      dispatchRealClick(submitBtn);
      return { action: "submit", buttonText: label, hadHtml5Invalid };
    }

    const anySubmit = findWizardButtons({ includeDisabled: true }).submitBtn;
    return {
      action: "none",
      hasSubmitReady: Boolean(submitBtn),
      hasDisabledSubmit: Boolean(anySubmit && isButtonDisabledState(anySubmit))
    };
  }

  function detectSubmissionConfirmation(doc = document) {
    const explicitBanners = doc.querySelectorAll(
      "#submit-banner, #wd-done, #lv-done, #application_confirmation, .application-confirmation, [data-jobify-submitted='true'], [data-automation-id='thankYouMessage'], .ashby-application-form-success, [class*='applicationConfirmation' i]"
    );
    for (const b of explicitBanners) {
      if (isElementVisible(b)) return true;
    }

    const { submitBtn } = findWizardButtons({ includeDisabled: false });
    const urlPathSearch = `${location.pathname || ""}${location.search || ""}`;
    if (
      !submitBtn &&
      !hasRealCandidateFormFields(doc) &&
      /\/(confirmation|thank[-_]?you|application[-_]?submitted|submitted)(\b|\/|\?|$)/i.test(urlPathSearch)
    ) {
      return true;
    }

    const headings = Array.from(
      doc.querySelectorAll(
        "h1, h2, h3, h4, [role='alert'], [role='status'], .confirmation, [class*='thank-you' i], [class*='thankYou' i], [class*='success' i]"
      )
    ).filter(isElementVisible);
    for (const h of headings) {
      const t = (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 260) continue;
      if (
        /thank\s+you\s+for\s+(applying|your\s+application|submitting|your\s+interest)|application\s+(has\s+been\s+)?(submitted|received|sent|complete|completed)|we('ve|\s+have)\s+received\s+your\s+application|successfully\s+(submitted(\s+your\s+application)?|applied)|your\s+application\s+is\s+(in|complete|on\s+its\s+way)|you('ve|\s+have)\s+applied\s+(to|for)/i.test(
          t
        )
      ) {
        if (!submitBtn || !h.closest("form")) return true;
      }
    }
    return false;
  }

  function isVisualErrorTextNode(node) {
    if (!node || !isElementVisible(node)) return false;
    if (node.closest(COOKIE_CONSENT_SELECTOR) || node.closest("#jobify-copilot-host")) return false;
    if (node.matches("button, a, [role='button'], label, legend, input, select, textarea")) return false;
    if (node.closest("button, a, [role='button'], label, legend, nav, header, footer")) return false;
    if (node.querySelector("input, select, textarea, button")) return false;
    if (node.children && node.children.length > 3) return false;

    const txt = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
    if (!txt || txt.length < 4 || txt.length > 240) return false;
    if (/^\s*(\*|required\s*\*?|\(required\)|optional)\s*$/i.test(txt)) return false;
    if (/thank\s+you|application\s+(submitted|received)|successfully/i.test(txt)) return false;

    const cs = window.getComputedStyle(node);
    const rgbMatch = String(cs.color || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgbMatch) return false;
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const isRedTone = r >= 165 && g <= 95 && b <= 105 && r - g >= 75;
    if (!isRedTone) return false;

    // Red text inside a form or matching validation phrasing is a genuine validation error
    if (
      /required|please\s+|must\s+|invalid|cannot\s+be|can'?t\s+be|enter\s+|select\s+|choose\s+|provide\s+|only\b|digits?\b|numbers?\b|format|minimum|maximum|at\s+least|missing|valid\b|error|agree|confirm|check\b|upload|attach/i.test(
        txt
      ) ||
      Boolean(
        node.closest(
          "form, [data-automation-id='applyFlowPage'], [class*='application' i], .field, .form-group, [data-jobify-field], fieldset"
        )
      )
    ) {
      return true;
    }
    return false;
  }

  function getControlValidationErrorText(el, customWrap = null, includeHtml5Validity = false) {
    if (!el) return "";
    // 1. aria-errormessage / aria-describedby linked error nodes
    const refIds = `${el.getAttribute?.("aria-errormessage") || ""} ${el.getAttribute?.("aria-describedby") || ""}`
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    for (const id of refIds) {
      const refNode = document.getElementById(id);
      if (refNode && isElementVisible(refNode)) {
        const t = (refNode.innerText || refNode.textContent || "").replace(/\s+/g, " ").trim();
        if (
          t &&
          (refNode.matches("[role='alert'], .field-error, [id$='-error'], [class*='error' i]") ||
            isVisualErrorTextNode(refNode) ||
            /required|invalid|please\s+|must\s+|only\b|digits?\b|numbers?\b|cannot\s+be/i.test(t))
        ) {
          return t.slice(0, 220);
        }
      }
    }

    // 2. Field wrapper explicit error classes OR visual red Tailwind / CSS-in-JS error nodes
    const wrap =
      customWrap ||
      el.closest?.(
        ".field, .form-group, .application-question, .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], [data-jobify-field], .row, fieldset, [role='radiogroup'], [role='group']"
      ) ||
      el.parentElement;

    if (wrap) {
      const explicitErrs = Array.from(
        wrap.querySelectorAll(
          "[data-automation-id='errorMessage'], .field-error, .field-error-msg, .lv-error, .ashby-application-form-field-error, [class*='fieldError' i], [class*='errorMessage' i], [class*='error-message' i], [id$='-error'], [role='alert']"
        )
      ).filter((n) => isElementVisible(n) && (n.innerText || n.textContent || "").trim().length > 0);
      if (explicitErrs.length > 0) {
        return (explicitErrs[0].innerText || explicitErrs[0].textContent || "").replace(/\s+/g, " ").trim().slice(0, 220);
      }

      const redNodes = Array.from(wrap.querySelectorAll("p, span, div, small, em")).filter(isVisualErrorTextNode);
      if (redNodes.length > 0) {
        return (redNodes[0].innerText || redNodes[0].textContent || "").replace(/\s+/g, " ").trim().slice(0, 220);
      }
    }

    // 3. HTML5 native constraint validation message (post-submit / heal phase)
    if (includeHtml5Validity && typeof el.validity === "object" && el.validity && !el.validity.valid && el.validationMessage) {
      return String(el.validationMessage).trim().slice(0, 220);
    }

    if (el.getAttribute?.("aria-invalid") === "true") {
      return "Required or invalid value";
    }
    return "";
  }

  function detectFormValidationErrors(doc = document) {
    const messages = [];
    const seen = new Set();
    const pushMsg = (txt) => {
      const clean = String(txt || "").replace(/\s+/g, " ").trim();
      if (!clean || clean.length < 3 || clean.length > 260) return;
      if (seen.has(clean.toLowerCase())) return;
      seen.add(clean.toLowerCase());
      messages.push(clean);
    };

    // 1. Explicit aria-invalid="true" controls (including custom ARIA checkboxes/radios)
    const ariaInvalidEls = Array.from(doc.querySelectorAll("[aria-invalid='true']")).filter((el) => {
      if (isTrapOrSystemInput(el) || el.disabled) return false;
      if (el.type === "file") return isActionableFileInput(el);
      if (isComboboxInput(el)) return !isInHiddenAncestor(el);
      if (el.getAttribute("role") === "checkbox" || el.getAttribute("role") === "switch" || el.getAttribute("role") === "radiogroup") {
        return isElementVisible(el);
      }
      return isVisibleAndEditable(el);
    });
    for (const el of ariaInvalidEls) {
      const specificErr = getControlValidationErrorText(el);
      const ctx = getFieldContext(el);
      const lbl = (ctx.primaryLabel || el.name || el.id || "Required field").split("|")[0].trim();
      pushMsg(specificErr && specificErr !== "Required or invalid value" ? `${lbl}: ${specificErr}` : `Invalid/missing field: ${lbl}`);
    }

    // 2. Visible field error / banner elements
    const errorNodes = Array.from(
      doc.querySelectorAll(
        "[data-automation-id='errorMessage'], [data-automation-id*='errorBanner' i], .field-error, .field-error-msg, .lv-error, .ashby-application-form-field-error, [class*='fieldError' i], [class*='errorMessage' i], [class*='error-message' i], [id$='-error'], [role='alert']"
      )
    ).filter((el) => isElementVisible(el) && !el.closest(COOKIE_CONSENT_SELECTOR));

    for (const node of errorNodes) {
      const txt = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt || txt.length > 260) continue;
      if (/thank\s+you|application\s+(submitted|received)|successfully/i.test(txt)) {
        continue;
      }
      if (
        node.matches(
          "[data-automation-id='errorMessage'], .field-error, .field-error-msg, .lv-error, .ashby-application-form-field-error, [id$='-error']"
        ) ||
        /required|please\s+(enter|select|provide|fill|upload|attach|check|complete|confirm|choose|specify)|cannot\s+be\s+(blank|empty)|must\s+(be|select|provide|agree|accept|contain)|invalid|missing|this\s+field|make\s+a\s+selection|value\s+is\s+required|fix\s+the\s+errors?|digits?\s*only|numbers?\s*only/i.test(
          txt
        )
      ) {
        pushMsg(txt);
      }
    }

    // 3. CSS-in-JS / Tailwind red validation paragraphs & spans inside forms/application containers (no .field-error class needed!)
    const formScopes = Array.from(
      doc.querySelectorAll(
        "form, [data-automation-id='applyFlowPage'], [class*='ashby-application-form'], #application_form, #grnhse_app, .application-form, [class*='applicationForm' i], [data-jobify-form]"
      )
    );
    const scopeRoots = formScopes.length > 0 ? formScopes : [doc.body].filter(Boolean);
    for (const root of scopeRoots) {
      const candidates = root.querySelectorAll("p, span, div, small, em");
      for (const node of candidates) {
        if (isVisualErrorTextNode(node)) {
          pushMsg(node.innerText || node.textContent || "");
        }
      }
    }

    return {
      hasErrors: messages.length > 0,
      count: messages.length,
      messages: messages.slice(0, 10)
    };
  }

  function detectHardBlockerChallenge(doc = document) {
    const docs = collectAccessibleSameOriginDocs(doc);
    let captchaPresent = false;
    for (const d of docs) {
      const rawFrames = Array.from(
        d.querySelectorAll?.(
          "iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], iframe[src*='challenges.cloudflare.com' i], .cf-turnstile, .h-captcha, .g-recaptcha, [data-hcaptcha-widget-id]"
        ) || []
      );
      const actionable = rawFrames.filter((el) => {
        const src = el.getAttribute?.("src") || "";
        const isHcaptchaOrTurnstile =
          /hcaptcha|challenges\.cloudflare\.com/i.test(src) ||
          el.classList?.contains("h-captcha") ||
          el.classList?.contains("cf-turnstile") ||
          el.hasAttribute?.("data-hcaptcha-widget-id");
        // Ignore invisible corner reCAPTCHA v3 anchor badge outside forms/auth
        if (/recaptcha/i.test(src) && /anchor/i.test(src) && !el.closest?.("form, [class*='application'], [role='dialog']")) {
          return false;
        }
        if (isHcaptchaOrTurnstile) {
          captchaPresent = true;
          const r = el.getBoundingClientRect?.() || { width: 0, height: 0 };
          return (
            isElementVisible(el) ||
            (r.width >= 45 && r.height >= 35) ||
            Boolean(el.closest?.("form, [class*='login' i], [class*='auth' i], [class*='iCIMS'], main"))
          );
        }
        captchaPresent = true;
        if (!isElementVisible(el)) return false;
        const r = el.getBoundingClientRect?.() || { width: 0, height: 0 };
        return r.width >= 45 && r.height >= 35;
      });
      if (actionable.length > 0) {
        return { blocked: true, captchaPresent: true, reason: "CAPTCHA / hCaptcha challenge requires manual verification" };
      }
    }
    return { blocked: false, captchaPresent, reason: null };
  }

  function computeStepSignature(doc = document) {
    const activeStep =
      doc.querySelector("[data-automation-id='progressBarActiveStep'], .step--active, [aria-current='step']")?.innerText?.trim() || "";
    const heading =
      doc.querySelector("[data-automation-id='applyFlowPage'] h2, [data-automation-id='applyFlowPage'] h3, form h1, form h2, h1, h2")
        ?.innerText?.trim()
        ?.slice(0, 80) || "";
    const editableIds = Array.from(doc.querySelectorAll("input, select, textarea"))
      .filter((el) => (el.type === "file" ? isActionableFileInput(el) : isVisibleAndEditable(el)))
      .slice(0, 12)
      .map((el) => el.id || el.name || el.dataset?.automationId || el.type)
      .join(",");
    return `${location.pathname}${location.search}|${activeStep}|${heading}|${editableIds}`;
  }

  function inspectAutonomousScreenState(profile = { personal: {}, workAuthAndEEO: {} }, topJobMeta = null) {
    const docs = collectAccessibleSameOriginDocs(document);
    const meta = extractJobMetadata(document);
    const mergedMeta =
      topJobMeta?.description?.length > (meta.description?.length || 0)
        ? {
            ...topJobMeta,
            url: meta.url,
            isAuthWall: meta.isAuthWall,
            isRelevantPage: meta.isRelevantPage || topJobMeta.isRelevantPage,
            hasEmbeddedAtsIframe: meta.hasEmbeddedAtsIframe,
            consentRequired: meta.consentRequired,
            captchaPresent: meta.captchaPresent
          }
        : meta;
    const isSubmittedConfirmation = docs.some((d) => detectSubmissionConfirmation(d));
    const otpChallenge = docs.map((d) => detectOtpChallenge(d)).find((c) => c?.detected) || { detected: false };
    const pwVisible = docs.flatMap((d) => queryAllDeep(d, "input[type='password']").filter(isVisibleAndEditable));
    const hasGuestAuthBypass = docs.some((d) => Boolean(findGuestOrSkipAuthButton(d)));
    const hasEmailAuthGate = docs.some((d) => Boolean(findEmailAuthChoiceButton(d)));
    const ssoChoice = docs
      .map((d) => findSsoProviderChoiceButton(d, profile?.personal?.email || ""))
      .find(Boolean) || null;
    const hasSsoAuthGate = Boolean(ssoChoice);
    const isOAuthProviderPage = docs.some((d) => isOAuthProviderScreen(d));
    const hasEmailFirstAuth = docs.some((d) => Boolean(detectEmailFirstAuthStep(d)));
    const hasCandidateForm = meta.hasCandidateForm;
    const hasApplyChoiceModal = docs.some((d) => Boolean(findApplyModalChoiceButton(d)));
    const needsEmailVerificationBanner = docs.some((d) => detectEmailVerificationBanner(d));
    const authModeInfo = analyzeAuthPageMode(document);
    const consentCheck = detectGdprConsentRequirement(document);
    const hasAuthLandingGate =
      !hasCandidateForm &&
      (docs.some((d) => Array.from(d.querySelectorAll?.("[data-automation-id='signInContent']") || []).some(isElementVisible)) ||
        (docs.some((d) => Boolean(findCreateAccountSwitchLink(d) || findSignInSwitchLink(d))) &&
          /\/(login|signin|sign-in|register|signup|sign-up|auth|account|candidate-login|applyManually)\b/i.test(
            `${location.pathname || ""}${location.search || ""}${location.hash || ""}`
          )));

    const isStandaloneAuthWall =
      !hasApplyChoiceModal &&
      (pwVisible.length > 0 ||
        hasGuestAuthBypass ||
        hasEmailAuthGate ||
        hasSsoAuthGate ||
        isOAuthProviderPage ||
        hasEmailFirstAuth ||
        consentCheck.required ||
        hasAuthLandingGate) &&
      (!hasCandidateForm || Boolean(document.querySelector("[data-jobify-auth-step-only='true']")));

    const inventory = extractFormFieldsInventory(profile, mergedMeta);
    const { nextBtn, submitBtn } = findWizardButtons({ includeDisabled: false });
    const disabledWizard = !nextBtn && !submitBtn ? findWizardButtons({ includeDisabled: true }) : { nextBtn: null, submitBtn: null };
    const applyBtns = docs.flatMap((d) => findApplyEntryCandidates(d));
    const validationErrors = detectFormValidationErrors(document);
    const hardBlocker = detectHardBlockerChallenge(document);
    const resumeState = detectResumeAttachmentState(
      document,
      mergedMeta?.expectedResumeFileName || topJobMeta?.expectedResumeFileName || document.__jobifyLastAttachedResumeName || ""
    );

    return {
      url: location.href,
      stepSignature: computeStepSignature(document),
      isSubmittedConfirmation,
      otpChallenge,
      isStandaloneAuthWall,
      consentRequired: consentCheck.required,
      consentButtonText: consentCheck.buttonText || null,
      consentItems: detectUnconfirmedConsentItems(document),
      captchaPresent: Boolean(hardBlocker.captchaPresent || hardBlocker.blocked),
      authMode: authModeInfo.mode,
      hasGuestAuthBypass,
      hasEmailAuthGate,
      hasSsoAuthGate,
      ssoProvider: ssoChoice?.provider || null,
      ssoLabel: ssoChoice?.label || null,
      isOAuthProviderPage,
      hasApplyChoiceModal,
      needsEmailVerificationBanner,
      hasCandidateForm,
      resumeUploaded: resumeState.resumeUploaded,
      resumeUploading: Boolean(resumeState.uploading),
      resumeOnAshby: Boolean(resumeState.onAshby),
      hasResumeInput: resumeState.hasResumeInput,
      passwordCount: pwVisible.length,
      authErrorText: hasVisibleAuthError(),
      hasValidationErrors: validationErrors.hasErrors,
      validationErrors: validationErrors.messages,
      hardBlocker,
      inventory,
      hasApplyButton:
        (hasApplyChoiceModal || applyBtns.length > 0) &&
        !hasCandidateForm &&
        !isStandaloneAuthWall &&
        !otpChallenge.detected,
      hasNextButton: Boolean(nextBtn || disabledWizard.nextBtn),
      hasSubmitButton: Boolean(submitBtn || disabledWizard.submitBtn),
      hasDisabledSubmit: Boolean(!submitBtn && disabledWizard.submitBtn),
      jobMeta: mergedMeta
    };
  }

  // Stop: the background worker only checks between steps, so a fill already running inside the
  // page has to check for itself. requestStop() bumps the generation; every fill started before
  // that stops at its next field. A fill started after it runs normally.
  let fillStopGeneration = 0;
  class FillStoppedError extends Error {}

  function requestStop() {
    fillStopGeneration++;
    try {
      window.__JOBIFY_HUMAN_ASSIST_WATCHER__?.cleanup?.();
    } catch (err) {
      noteIgnoredError("adapters:requestStop", err);
    }
    try {
      clearHumanAssistHighlights();
    } catch (err) {
      noteIgnoredError("adapters:requestStop", err);
    }
    return { ok: true };
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "JOBIFY_STOP_NOW") requestStop();
      return false;
    });
  }

  async function runFullAutofill(args = {}) {
    const generation = fillStopGeneration;
    const stopCheck = () => {
      if (fillStopGeneration !== generation) throw new FillStoppedError("Stopped by user.");
    };
    try {
      return await runFullAutofillSteps({ ...args, stopCheck });
    } catch (err) {
      if (err instanceof FillStoppedError) return { filledCount: 0, stopped: true, filledFieldsLog: ["Stopped by user."] };
      throw err;
    }
  }

  async function runFullAutofillSteps({
    profile,
    credentials,
    savedAnswers = [],
    resumePdfPayload = null,
    coverLetterPdfPayload = null,
    coverLetterText = "",
    fillOpenEndedWithAI = true,
    forceOverwrite = false,
    sequentialOneByOne = false,
    onlyNeededCleanMode = false,
    includeAllUnresolvedOpenEnded = false,
    skipApplyGate = false,
    onProgress = null,
    jobMeta = null,
    stopCheck = () => {}
  }) {
    await refreshConsentConfirmations();
    lastKnownPersonal = profile?.personal || lastKnownPersonal;
    let filledCount = 0;
    let submittedAuthWall = false;
    let savedDomainPassword = null;
    const filledFieldsLog = [];
    const liveMeta = extractJobMetadata(document);
    const meta =
      jobMeta?.description?.length > (liveMeta.description?.length || 0)
        ? {
            ...jobMeta,
            url: liveMeta.url,
            isAuthWall: liveMeta.isAuthWall,
            isRelevantPage: liveMeta.isRelevantPage || jobMeta.isRelevantPage,
            hasEmbeddedAtsIframe: liveMeta.hasEmbeddedAtsIframe
          }
        : jobMeta || liveMeta;
    const stepDelay = sequentialOneByOne ? 10 : 0;

    const reportStep = async (label) => {
      stopCheck();
      filledFieldsLog.push(label);
      if (typeof onProgress === "function") {
        onProgress(`[${filledCount}] ${label}`);
      }
      if (stepDelay > 0) await sleep(stepDelay);
    };

    // 0. Ensure application tab / collapsed form is open if needed
    const gate = await ensureApplicationFormOpen({ skipApplyGate });
    stopCheck();
    const initialScreen = !skipApplyGate ? inspectAutonomousScreenState(profile, meta) : null;
    if (!gate.hasControls && !meta.isAuthWall && !initialScreen?.isStandaloneAuthWall) {
      return {
        filledCount: 0,
        filledFieldsLog: [],
        openQuestionsCount: 0,
        clickedApplyGate: gate.clickedApplyGate,
        submittedAuthWall: false,
        savedDomainPassword: null,
        jobMeta: meta
      };
    }

    // Hydrate below-the-fold lazy-mounted sections on long SPA portals before inventory scan
    if (sequentialOneByOne && /^https?:/i.test(location.protocol)) {
      try {
        const docEl = document.scrollingElement || document.documentElement;
        if (docEl && docEl.scrollHeight > window.innerHeight * 1.4) {
          const origTop = window.scrollY;
          window.scrollTo({ top: Math.min(docEl.scrollHeight, origTop + window.innerHeight * 0.9), behavior: "instant" });
          await sleep(30);
          window.scrollTo({ top: docEl.scrollHeight, behavior: "instant" });
          await sleep(30);
          window.scrollTo({ top: origTop, behavior: "instant" });
          await sleep(20);
        }
      } catch (err) {
  noteIgnoredError("adapters:reportStep", err);
}
    }

    // Extract structured field inventory BEFORE filling so we know exact fields & cover letter requirement
    const preInventory = extractFormFieldsInventory(profile, meta);
    if (typeof onProgress === "function" && preInventory.totalFields > 0) {
      onProgress(`Extracted ${preInventory.totalFields} field(s) — filling cleanly 1 by 1...`);
    }

    const shouldAttachCoverLetter =
      !onlyNeededCleanMode || preInventory.requiresCoverLetter || Boolean(meta.mentionsCoverLetter);

    // 1. Portal Login / Account Creation Wall
    if (!skipApplyGate && initialScreen?.isStandaloneAuthWall && credentials?.autoFillPortalSignups !== false) {
      const autoAuthRes = await performAutonomousAuth(credentials, {}, profile);
      if (autoAuthRes?.savedDomainPassword) {
        savedDomainPassword = autoAuthRes.savedDomainPassword;
      }
      if (autoAuthRes?.handled) {
        submittedAuthWall = Boolean(autoAuthRes.submittedAuthForm || autoAuthRes.clickedSsoGate || autoAuthRes.action);
        const authFilled = Math.max(1, Number(autoAuthRes.filled || 0));
        filledCount += authFilled;
        await reportStep(`Autonomous Portal Auth (${autoAuthRes.action || "submit"})`);
        if (!hasRealCandidateFormFields(document)) {
          return {
            filledCount,
            filledFieldsLog,
            extractedFieldsCount: preInventory.totalFields,
            remainingEmptyRequired: 0,
            requiresCoverLetter: preInventory.requiresCoverLetter,
            openQuestionsCount: 0,
            clickedApplyGate: gate.clickedApplyGate,
            submittedAuthWall,
            savedDomainPassword,
            jobMeta: meta
          };
        }
      }
    } else if (meta.isAuthWall && credentials?.autoFillPortalSignups !== false) {
      const authRes = await autofillPortalAuth(credentials, profile);
      if (authRes.filled > 0) {
        filledCount += authRes.filled;
        await reportStep(`Portal Login / Verify Password (${authRes.filled} fields)`);
      }
    }

    // 2. Multi-Entry Work Experience & Education Repeater Cards
    const repeaterFilled = await fillRepeaterCards(profile);
    if (repeaterFilled > 0) {
      filledCount += repeaterFilled;
      await reportStep(`Work & Education Cards (${repeaterFilled} fields)`);
    }

    // 3. Attach Resume PDF & Cover Letter PDF (only when needed/available, including open Shadow DOMs & same-origin iframes)
    const hasAshbySystemResume = Boolean(document.getElementById("_systemfield_resume"));
    const rawFileInputs = [];
    const seenFileInputs = new Set();
    for (const d of collectAccessibleSameOriginDocs(document)) {
      for (const fi of queryAllDeep(d, "input[type='file']")) {
        if (seenFileInputs.has(fi)) continue;
        seenFileInputs.add(fi);
        rawFileInputs.push(fi);
      }
    }
    const fileInputs = rawFileInputs.filter((fi) => {
      if (!isActionableFileInput(fi)) return false;
      if (hasAshbySystemResume && fi.id !== "_systemfield_resume") {
        const ctx = getFieldContext(fi);
        if (!/cover\s*letter/i.test(ctx.fullLabel)) return false;
      }
      return true;
    });

    let attachedResume = false;
    let resumeAttachFailed = false;
    let attachedCover = false;
    let expectedResumeName = String(meta?.expectedResumeFileName || "").trim();
    const resumeTargets = new Set(selectResumeFileInputs(fileInputs));
    for (const fi of fileInputs) {
      stopCheck();
      const ctx = getFieldContext(fi);
      const lbl = ctx.fullLabel.toLowerCase();
      if (/cover\s*letter/i.test(lbl)) {
        const isReqCl = isFieldRequired(fi, ctx);
        if ((shouldAttachCoverLetter || isReqCl) && coverLetterPdfPayload?.base64 && (forceOverwrite || !fi.files?.length)) {
          const okCl = await attachBase64PdfToInput(fi, coverLetterPdfPayload.base64, coverLetterPdfPayload.fileName);
          if (okCl) {
            attachedCover = true;
            filledCount++;
            await reportStep(`Cover Letter PDF (${coverLetterPdfPayload.fileName})`);
          }
        }
      } else if (resumeTargets.has(fi)) {
        const attachFileName =
          /\.pdf$/i.test(resumePdfPayload?.fileName || "") &&
          !/_Resume\.pdf$/i.test(resumePdfPayload?.fileName || "")
            ? resumePdfPayload.fileName
            : resumePdfPayload?.fileName || formatCompanyResumeFileName(meta?.company);
        const alreadyStored =
          Boolean(fi.files?.length) &&
          (!ashbyUploadState(fi, attachFileName) || ashbyUploadState(fi, attachFileName).stored);
        if (resumePdfPayload?.base64 && (forceOverwrite || !alreadyStored)) {
          expectedResumeName = attachFileName;
          const okRes = await attachBase64PdfToInput(fi, resumePdfPayload.base64, attachFileName);
          if (okRes) {
            attachedResume = true;
            filledCount++;
            await reportStep(`Resume PDF (${attachFileName})`);
          } else {
            resumeAttachFailed = true;
          }
        }
      }
    }

    // 4-6. Cascading Multi-Pass Fill: Custom ARIA Controls + Comboboxes + Standard Inputs/Radios/Selects
    // (Up to 3 passes so conditional Workday sub-questions like Sponsorship -> Visa Status mount and fill automatically!)
    const visitedCombos = new WeakSet();
    const handledRadioGroups = new Set();
    const handledCheckboxGroups = new Set();

    for (let cascadePass = 0; cascadePass < 3; cascadePass++) {
      let filledInPass = 0;

      // 4. Custom ARIA Checkboxes, ARIA Radio Groups, Ashby Yes/No & Generic Choice Pill Groups
      const customControlsFilled = await fillCustomInteractiveControls(profile, meta, {
        forceOverwrite: cascadePass === 0 ? forceOverwrite : false,
        fillOpenEndedWithAI,
        onlyNeededCleanMode,
        savedAnswers
      });
      if (customControlsFilled > 0) {
        filledCount += customControlsFilled;
        filledInPass += customControlsFilled;
        await reportStep(`Interactive Choice & Consent Controls (${customControlsFilled})`);
      }

      // 5. React-Select, Workday <button aria-haspopup='listbox'> & Custom ARIA Comboboxes
      const comboboxes = queryAllDeep(
        document,
        "input[role='combobox'], button[aria-haspopup='listbox'], button[aria-haspopup='true'], [role='combobox'], input[data-automation-id='searchBox'], [data-automation-id='multiSelectContainer'] input"
      ).filter((el) => {
        if (visitedCombos.has(el)) return false;
        if (isTrapOrSystemInput(el) || isInHiddenAncestor(el)) return false;
        if (el.tagName !== "INPUT" && el.querySelector?.("input[role='combobox'], input[data-automation-id='searchBox']")) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.disabled;
      });

      for (const combo of comboboxes) {
        stopCheck();
        visitedCombos.add(combo);
        if (!(cascadePass === 0 && forceOverwrite) && hasComboboxSelection(combo)) continue;
        const ctx = getFieldContext(combo);
        const resolved = resolveDesiredValueForField(ctx, profile, combo, meta, savedAnswers);
        if (resolved?.skip) continue;
        const isWorkdayQuestionCombo = Boolean(
          combo.closest("[data-automation-id*='question' i], [data-automation-id*='formField'], .application-question, fieldset")
        );
        if (!resolved && onlyNeededCleanMode && !isFieldRequired(combo, ctx) && !isWorkdayQuestionCombo) continue;
        const ok = await fillComboboxControl(combo, resolved, ctx, meta, fillOpenEndedWithAI, profile);
        if (ok) {
          filledCount++;
          filledInPass++;
          await reportStep(ctx.primaryLabel.split("|")[0].trim() || combo.id || "Dropdown");
        }
      }

      // 6. Standard <input>, <select>, Radio Groups, Checkboxes & Cover Letter Textarea (One-by-One in DOM order)
      const allControls = queryAllDeep(document, "input, select, textarea");

      for (const el of allControls) {
        stopCheck();
        if (el.type === "file") continue;
        if (isComboboxInput(el)) continue;
        if (!isVisibleAndEditable(el)) continue;
        if (attachedResume && el.id === "resume_text") continue;
        if (attachedCover && el.id === "cover_letter_text") continue;
        if (
          el.closest(
            "[data-jobify-exp-index], [data-jobify-edu-index], [data-automation-id^='workExperience-'], [data-automation-id^='education-']"
          )
        ) {
          continue;
        }

        const ctx = getFieldContext(el);
        const req = isFieldRequired(el, ctx);
        const passForceOverwrite = cascadePass === 0 ? forceOverwrite : false;

        if (el.type === "radio") {
          const groupKey = el.name || ctx.primaryLabel;
          if (handledRadioGroups.has(groupKey)) continue;
          const radioScope = el.getRootNode?.() || document;
          const radios = el.name
            ? Array.from(radioScope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
            : [el];
          if (!passForceOverwrite && radios.some((r) => r.checked)) {
            handledRadioGroups.add(groupKey);
            continue;
          }
          const radioWrappers = radios.map((r) => ({
            radio: r,
            innerText: getChoiceOptionLabel(r) || `${r.value || ""}`
          }));
          const radioOptTexts = radioWrappers.map((w) => w.innerText);
          const identityPick = resolveIdentityChoice(ctx.primaryLabel, radioOptTexts, profile, { multi: false });
          if (identityPick) {
            handledRadioGroups.add(groupKey);
            if (identityPick.hold) {
              if (req) noteUnresolvedYesNo(String(ctx.primaryLabel || "").split("|")[0].trim(), el);
              continue;
            }
            const pickRadio = radioWrappers[identityPick.indexes[0]]?.radio;
            if (pickRadio && clickCheckboxOrRadioReliably(pickRadio)) {
              highlightFilledElement(pickRadio);
              filledCount++;
              filledInPass++;
              await reportStep(ctx.primaryLabel.split("|")[0].trim() || "Choice");
            }
            continue;
          }
          let desired = resolveDesiredValueForField(ctx, profile, el, meta, savedAnswers);
          const isBinYesNo = isBinaryYesNoOptionList(radioOptTexts);
          if (!desired && (req || isBinYesNo || !onlyNeededCleanMode) && fillOpenEndedWithAI) {
            desired = await askAiToPickOption(ctx.primaryLabel, radioOptTexts, meta, profile);
          }
          if (!desired && isBinYesNo) {
            desired = resolveBinaryYesNoFallback(ctx.primaryLabel, profile, meta, savedAnswers, el);
          }
          if (desired && !desired.skip) {
            const chosenWrap = findMatchingOptionElement(radioWrappers, desired);
            if (chosenWrap?.radio) {
              clickCheckboxOrRadioReliably(chosenWrap.radio);
              highlightFilledElement(chosenWrap.radio);
              handledRadioGroups.add(groupKey);
              filledCount++;
              filledInPass++;
              await reportStep(ctx.primaryLabel.split("|")[0].trim() || "Choice");
            }
          }
          continue;
        }

        if (el.type === "checkbox") {
          const cbGroup = resolveCheckboxGroup(el, el.getRootNode?.() || document);
          if (cbGroup) {
            if (handledCheckboxGroups.has(cbGroup.groupKey)) continue;
            if (!passForceOverwrite && cbGroup.checkboxes.some((c) => c.checked)) {
              handledCheckboxGroups.add(cbGroup.groupKey);
              continue;
            }
            const groupReq = isFieldRequired(el, cbGroup.groupCtx);
            const wrappers = cbGroup.checkboxes.map((cb) => ({
              cb,
              innerText: getChoiceOptionLabel(cb)
            }));
            const cbOptTexts = wrappers.map((w) => w.innerText);
            const identity = resolveIdentityChoice(cbGroup.groupCtx.primaryLabel, cbOptTexts, profile, { multi: true });
            if (identity) {
              handledCheckboxGroups.add(cbGroup.groupKey);
              if (identity.hold) {
                if (groupReq) noteUnresolvedYesNo(String(cbGroup.groupCtx.primaryLabel || "").split("|")[0].trim(), el);
                continue;
              }
              for (const index of identity.indexes) {
                const box = wrappers[index]?.cb;
                if (box && !box.checked && clickCheckboxOrRadioReliably(box)) highlightFilledElement(box);
              }
              if (identity.indexes.length) {
                filledCount++;
                filledInPass++;
                await reportStep(cbGroup.groupCtx.primaryLabel.split("|")[0].trim() || "Checkbox Group");
              }
              continue;
            }
            let desired = resolveDesiredValueForField(cbGroup.groupCtx, profile, el, meta, savedAnswers);
            const isBinYesNo = isBinaryYesNoOptionList(cbOptTexts);
            if (!desired && (groupReq || isBinYesNo) && fillOpenEndedWithAI) {
              desired = await askAiToPickOption(cbGroup.groupCtx.primaryLabel, cbOptTexts, meta, profile);
            }
            if (!desired && isBinYesNo) {
              desired = resolveBinaryYesNoFallback(cbGroup.groupCtx.primaryLabel, profile, meta, savedAnswers, el);
            }
            if (desired && !desired.skip) {
              const chosen = findMatchingOptionElement(wrappers, desired);
              if (chosen?.cb) {
                clickCheckboxOrRadioReliably(chosen.cb);
                highlightFilledElement(chosen.cb);
                handledCheckboxGroups.add(cbGroup.groupKey);
                filledCount++;
                filledInPass++;
                await reportStep(cbGroup.groupCtx.primaryLabel.split("|")[0].trim() || "Checkbox Group");
              }
            }
            continue;
          }

          const optionText = `${getChoiceOptionLabel(el)} ${ctx.fullLabel}`;
          if (
            !el.checked &&
            !NEGATIVE_CHECKBOX_REGEX.test(optionText) &&
            !isMarketingOptIn(optionText) &&
            mayAutoCheckControl(el, optionText) &&
            CONSENT_CHECKBOX_REGEX.test(optionText)
          ) {
            if (clickCheckboxOrRadioReliably(el)) {
              highlightFilledElement(el);
              filledCount++;
              filledInPass++;
              await reportStep("Consent Checkbox");
            }
          }
          continue;
        }

        if (el.tagName === "TEXTAREA" && /cover\s*letter/i.test(ctx.primaryLabel)) {
          const isReqCl = isFieldRequired(el, ctx);
          if ((shouldAttachCoverLetter || isReqCl) && coverLetterText && (passForceOverwrite || !(el.value || "").trim())) {
            if (setNativeValue(el, coverLetterText)) {
              filledCount++;
              filledInPass++;
              await reportStep("Cover Letter Text");
            }
          }
          continue;
        }

        let desired = resolveDesiredValueForField(ctx, profile, el, meta, savedAnswers);
        if (desired?.skip) continue;

        if (el.tagName === "SELECT") {
          if (!passForceOverwrite && el.value && el.selectedIndex > 0) continue;
          const validOpts = Array.from(el.options || [])
            .filter((o) => o.value !== "" && !o.disabled)
            .map((o) => o.text || o.innerText || o.value);
          const isBinYesNo = isBinaryYesNoOptionList(validOpts);
          if (!desired && (req || isBinYesNo || !onlyNeededCleanMode) && fillOpenEndedWithAI) {
            desired = await askAiToPickOption(ctx.primaryLabel, validOpts, meta, profile);
          }
          if (!desired && isBinYesNo) {
            desired = resolveBinaryYesNoFallback(ctx.primaryLabel, profile, meta, savedAnswers, el);
          }
          if (!desired) continue;
          if (sequentialOneByOne) {
            try {
              el.scrollIntoView({ block: "nearest" });
            } catch (err) {
  noteIgnoredError("adapters:module", err);
}
          }
          if (selectBestOption(el, desired)) {
            filledCount++;
            filledInPass++;
            await reportStep(ctx.primaryLabel.split("|")[0].trim());
          }
        } else {
          if (!desired) continue;
          if (!passForceOverwrite && (el.value || "").trim().length > 0) continue;
          if (sequentialOneByOne) {
            try {
              el.scrollIntoView({ block: "nearest" });
            } catch (err) {
  noteIgnoredError("adapters:module", err);
}
          }
          if (setNativeValue(el, desired[0])) {
            filledCount++;
            filledInPass++;
            await reportStep(ctx.primaryLabel.split("|")[0].trim());
          }
        }
      }

      if (filledInPass === 0) break;
      await sleep(180);
    }

    // 7. Open-Ended Questions: Saved Vault Match + Parallel Concise Gemini AI (skipping optional fluff boxes!)
    const openQuestions = findOpenEndedFields(profile, meta, {
      skipOptionalExtras: !includeAllUnresolvedOpenEnded,
      onlyRequiredOpenEnded: onlyNeededCleanMode,
      includeAllUnresolved: includeAllUnresolvedOpenEnded,
      savedAnswers
    });
    const usedSavedIds = new Set();
    const pendingAiQuestions = [];

    for (const q of openQuestions) {
      stopCheck();
      if (!forceOverwrite && q.element.value && q.element.value.trim().length > 3) continue;
      let matchedAnswer = null;
      for (const sa of savedAnswers) {
        if (usedSavedIds.has(sa.id)) continue;
        if (sa.questionPattern || sa.questionLabel) {
          try {
            if (savedAnswerMatches(sa, q.fullLabel)) {
              matchedAnswer = sa.answer;
              usedSavedIds.add(sa.id);
              break;
            }
          } catch (err) {
  noteIgnoredError("adapters:module", err);
}
        }
      }
      if (matchedAnswer) {
        if (setNativeValue(q.element, matchedAnswer)) {
          filledCount++;
          await reportStep(`Saved Answer: ${q.label.slice(0, 36)}`);
        }
      } else if (fillOpenEndedWithAI) {
        pendingAiQuestions.push(q);
      }
    }

    if (pendingAiQuestions.length > 0) {
      if (typeof onProgress === "function") {
        onProgress(
          `Filled ${filledCount} fields — answering ${pendingAiQuestions.length} required question(s) in parallel...`
        );
      }
      const batch = pendingAiQuestions.slice(0, 10);
      const answers = await Promise.all(
        batch.map(async (q) => {
          try {
            const resp = await Promise.race([
              chrome.runtime.sendMessage({
                type: "ANSWER_APPLICATION_QUESTION",
                payload: {
                  questionCtx: {
                    label: q.label,
                    fieldType: q.fieldType,
                    maxLength: q.maxLength
                  },
                  jobMeta: meta,
                  forceAi: true,
                  saveToVault: true
                }
              }),
              sleep(8500).then(() => null)
            ]);
            return { q, answer: resp?.ok ? resp.answer : null };
          } catch (_) {
            return { q, answer: null };
          }
        })
      );
      for (const { q, answer } of answers) {
        stopCheck();
        if (answer && setNativeValue(q.element, answer)) {
          filledCount++;
          await reportStep(`AI Answer: ${q.label.slice(0, 36)}`);
        }
      }
    }

    const postInventory = extractFormFieldsInventory(profile, meta);
    const resumeState = detectResumeAttachmentState(document, expectedResumeName);
    // The site finished the upload after our first check: the page now shows the exact file we attached.
    if (resumeAttachFailed && expectedResumeName && resumeState.resumeUploaded && resumeState.fileName.includes(expectedResumeName)) {
      resumeAttachFailed = false;
      attachedResume = true;
    }
    const unconfirmedConsent = detectUnconfirmedConsentItems(document);
    const fieldResults = (postInventory.fields || []).map((field) => {
      const isFile = /_file$/.test(field.kind || "");
      const needsConsent = unconfirmedConsent.some((item) => item.label && field.label && item.label.startsWith(field.label.slice(0, 40)));
      let reason = null;
      if (!field.currentlyFilled && needsConsent) reason = "Needs your explicit consent";
      // An optional upload box (such as Ashby's "Autofill from resume") is not missing anything
      // once the real resume field holds the file.
      else if (!field.currentlyFilled && isFile && !field.isCoverLetter && (field.required || !resumeState.resumeUploaded)) reason = resumeAttachFailed ? "Resume attachment could not be verified" : "No resume was attached";
      else if (!field.currentlyFilled && field.required) reason = "No verified answer is saved";
      return {
        label: field.label,
        kind: field.kind,
        required: Boolean(field.required),
        status: field.currentlyFilled ? "filled" : reason ? "unresolved" : "optional_empty",
        reason
      };
    });
    const platform = String(meta?.ats || detectATSPlatform()).toLowerCase().replace(/[^a-z]/g, "");

    return {
      adapter: { schema: ADAPTER_SCHEMA_VERSION, platform, version: ADAPTER_VERSIONS[platform] || ADAPTER_VERSIONS.generic },
      fieldResults,
      filledCount,
      filledFieldsLog,
      extractedFieldsCount: preInventory.totalFields,
      remainingEmptyRequired: postInventory.emptyRequiredCount,
      requiresCoverLetter: preInventory.requiresCoverLetter,
      attachedResume,
      resumeAttachFailed,
      hasResumeInput: resumeState.hasResumeInput,
      resumeUploaded: Boolean((attachedResume && !resumeAttachFailed) || resumeState.resumeUploaded),
      openQuestionsCount: openQuestions.length,
      clickedApplyGate: gate.clickedApplyGate,
      submittedAuthWall,
      savedDomainPassword,
      jobMeta: meta
    };
  }

  // Collect full live diagnostics of page errors, red/invalid fields, and empty controls for Gemini AI Form Doctor
  function collectLiveFormDiagnostics(profile = {}, jobMeta = null, doc = document) {
    const meta = jobMeta || extractJobMetadata(doc);
    const pageErrScan = detectFormValidationErrors(doc);
    const pageErrors = pageErrScan.messages || [];
    const fields = [];
    let refSeq = 1;

    const assignRef = (el) => {
      if (!el) return null;
      const id = `jb_ref_${refSeq++}`;
      try {
        el.setAttribute("data-jobify-ref", id);
      } catch (err) {
  noteIgnoredError("adapters:assignRef", err);
}
      return id;
    };

    const customGroups = scanCustomInteractiveGroups(doc);

    // 1. Custom ARIA Checkboxes / Switches
    for (const cb of customGroups.ariaCheckboxes) {
      const checked = isCustomOptionSelected(cb);
      const ctx = getFieldContext(cb);
      const label = (getChoiceOptionLabel(cb) || ctx.primaryLabel || "Consent Checkbox").slice(0, 140);
      const errTxt = getControlValidationErrorText(cb);
      const req = isFieldRequired(cb, ctx) || CONSENT_CHECKBOX_REGEX.test(`${label} ${ctx.fullLabel}`);
      if ((!checked && (req || Boolean(errTxt))) || Boolean(errTxt)) {
        if (NEGATIVE_CHECKBOX_REGEX.test(`${label} ${ctx.fullLabel}`) && !errTxt) continue;
        fields.push({
          refId: assignRef(cb),
          label,
          helperText: (ctx.helperText || "").slice(0, 100),
          kind: "checkbox",
          inputType: "aria-checkbox",
          required: req || Boolean(errTxt),
          flaggedInvalid: Boolean(errTxt) || cb.getAttribute("aria-invalid") === "true",
          currentValue: checked ? "true" : "",
          errorMessage: errTxt,
          placeholder: "",
          options: ["true", "false"]
        });
      }
    }

    // 2. Custom ARIA Radio Groups & Custom Button Choice Groups
    for (const grp of [...customGroups.ariaRadioGroups, ...customGroups.buttonChoiceGroups]) {
      const selectedOpt = grp.options.find((o) => o.selected);
      const errTxt = getControlValidationErrorText(grp.container, grp.container);
      const flagged = Boolean(errTxt) || grp.container.getAttribute("aria-invalid") === "true";
      if (!selectedOpt || flagged) {
        fields.push({
          refId: assignRef(grp.container),
          label: grp.label || "Choice Question",
          helperText: (grp.ctx?.helperText || "").slice(0, 100),
          kind: grp.kind === "aria_radio_group" ? "radio_group" : "button_group",
          inputType: grp.kind,
          required: grp.required || flagged,
          flaggedInvalid: flagged,
          currentValue: selectedOpt ? selectedOpt.text : "",
          errorMessage: errTxt,
          placeholder: "",
          options: grp.options.map((o) => o.text).filter(Boolean).slice(0, 20)
        });
      }
    }

    // 3. Comboboxes
    const comboboxes = queryAllDeep(
      doc,
      "input[role='combobox'], button[aria-haspopup='listbox'], [role='combobox']"
    ).filter((c) => {
      if (isTrapOrSystemInput(c) || isInHiddenAncestor(c) || c.disabled) return false;
      if (c.tagName !== "INPUT" && c.querySelector?.("input[role='combobox']")) return false;
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    for (const combo of comboboxes) {
      const ctx = getFieldContext(combo);
      const hasSel = hasComboboxSelection(combo);
      const errTxt = getControlValidationErrorText(combo);
      const flagged = Boolean(errTxt) || combo.getAttribute("aria-invalid") === "true";
      const req = isFieldRequired(combo, ctx);
      if (!hasSel || flagged) {
        const shell =
          combo.closest(".select-shell, .select__container") ||
          combo.closest(".select__control")?.parentElement ||
          combo.parentElement;
        const staticOpts = collectComboboxOptions(combo, shell)
          .map((o) => (o.innerText || o.textContent || "").trim())
          .filter(Boolean)
          .slice(0, 20);
        fields.push({
          refId: assignRef(combo),
          label: (ctx.primaryLabel || combo.id || "Dropdown").split("|")[0].trim(),
          helperText: (ctx.helperText || "").slice(0, 100),
          kind: "combobox",
          inputType: "combobox",
          required: req || flagged,
          flaggedInvalid: flagged,
          currentValue: hasSel ? (combo.value || combo.innerText || "selected").trim().slice(0, 80) : "",
          errorMessage: errTxt,
          placeholder: combo.getAttribute("placeholder") || "",
          options: staticOpts
        });
      }
    }

    // 4. Native <input>, <select>, <textarea> (including open Shadow DOM controls)
    const seenRadioNames = new Set();
    const seenCbGroups = new Set();
    const allControls = queryAllDeep(doc, "input, select, textarea");

    for (const el of allControls) {
      if (isTrapOrSystemInput(el) || el.disabled) continue;
      if (el.type === "password" || el.type === "hidden" || el.type === "submit" || el.type === "button") continue;
      if (isComboboxInput(el)) continue;

      if (el.type === "file") {
        if (!isActionableFileInput(el)) continue;
        const ctx = getFieldContext(el);
        const hasFile = Boolean(el.files && el.files.length > 0);
        const errTxt = getControlValidationErrorText(el);
        const req = isFieldRequired(el, ctx);
        if (!hasFile && (req || errTxt)) {
          fields.push({
            refId: assignRef(el),
            label: (ctx.primaryLabel || ctx.fullLabel || "Resume Upload").split("|")[0].trim(),
            helperText: "",
            kind: "file",
            inputType: /cover\s*letter/i.test(ctx.fullLabel) ? "cover_letter_file" : "resume_file",
            required: true,
            flaggedInvalid: Boolean(errTxt),
            currentValue: "",
            errorMessage: errTxt,
            placeholder: "",
            options: []
          });
        }
        continue;
      }

      if (!isVisibleAndEditable(el)) continue;
      if (
        el.getAttribute("maxlength") === "1" ||
        el.dataset?.otpBox === "true" ||
        el.hasAttribute("data-jobify-otp") ||
        el.autocomplete === "one-time-code"
      ) {
        continue;
      }

      const ctx = getFieldContext(el);
      const req = isFieldRequired(el, ctx);
      const errTxt = getControlValidationErrorText(el, null, true);
      const flagged =
        Boolean(errTxt) ||
        el.getAttribute("aria-invalid") === "true" ||
        Boolean(typeof el.validity === "object" && el.validity && !el.validity.valid);

      if (el.type === "radio") {
        const gk = el.name || ctx.primaryLabel;
        if (seenRadioNames.has(gk)) continue;
        seenRadioNames.add(gk);
        const radioScope = el.getRootNode?.() || doc;
        const radios = el.name
          ? Array.from(radioScope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
          : [el];
        const checkedRadio = radios.find((r) => r.checked);
        if (!checkedRadio || flagged) {
          fields.push({
            refId: assignRef(el),
            label: (ctx.primaryLabel || gk || "Radio Choice").split("|")[0].trim(),
            helperText: (ctx.helperText || "").slice(0, 100),
            kind: "radio_group",
            inputType: "radio",
            required: req || flagged,
            flaggedInvalid: flagged,
            currentValue: checkedRadio ? getChoiceOptionLabel(checkedRadio) || checkedRadio.value : "",
            errorMessage: errTxt,
            placeholder: "",
            options: radios.map((r) => getChoiceOptionLabel(r) || r.value).filter(Boolean).slice(0, 20)
          });
        }
        continue;
      }

      if (el.type === "checkbox") {
        const cbGroup = resolveCheckboxGroup(el, el.getRootNode?.() || doc);
        if (cbGroup) {
          if (seenCbGroups.has(cbGroup.groupKey)) continue;
          seenCbGroups.add(cbGroup.groupKey);
          const groupChecked = cbGroup.checkboxes.find((c) => c.checked);
          const grpErr = getControlValidationErrorText(el, cbGroup.checkboxes[0]?.closest("fieldset, .field, .form-group"));
          const grpReq = isFieldRequired(el, cbGroup.groupCtx) || Boolean(grpErr) || flagged;
          if (!groupChecked || grpErr || flagged) {
            fields.push({
              refId: assignRef(cbGroup.checkboxes[0] || el),
              label: (cbGroup.groupCtx.primaryLabel || "Multi-Select").split("|")[0].trim(),
              helperText: "",
              kind: "checkbox_group",
              inputType: "checkbox",
              required: grpReq,
              flaggedInvalid: Boolean(grpErr) || flagged,
              currentValue: groupChecked ? getChoiceOptionLabel(groupChecked) : "",
              errorMessage: grpErr || errTxt,
              placeholder: "",
              options: cbGroup.checkboxes.map((c) => getChoiceOptionLabel(c) || c.value).filter(Boolean).slice(0, 20)
            });
          }
          continue;
        }
        const optTxt = `${getChoiceOptionLabel(el)} ${ctx.fullLabel}`;
        if (!el.checked && !NEGATIVE_CHECKBOX_REGEX.test(optTxt) && (flagged || CONSENT_CHECKBOX_REGEX.test(optTxt) || req)) {
          fields.push({
            refId: assignRef(el),
            label: (getChoiceOptionLabel(el) || ctx.primaryLabel || "Checkbox").slice(0, 130),
            helperText: "",
            kind: "checkbox",
            inputType: "checkbox",
            required: true,
            flaggedInvalid: flagged,
            currentValue: "",
            errorMessage: errTxt,
            placeholder: "",
            options: ["true", "false"]
          });
        }
        continue;
      }

      if (el.tagName === "SELECT") {
        const hasVal = Boolean(el.value && el.selectedIndex > 0);
        if (!hasVal || flagged) {
          const validOpts = Array.from(el.options || [])
            .filter((o) => o.value !== "" && !o.disabled)
            .map((o) => (o.text || o.innerText || o.value || "").trim())
            .filter(Boolean);
          fields.push({
            refId: assignRef(el),
            label: (ctx.primaryLabel || el.name || el.id || "Select Dropdown").split("|")[0].trim(),
            helperText: (ctx.helperText || "").slice(0, 100),
            kind: "select",
            inputType: "select",
            required: req || flagged,
            flaggedInvalid: flagged,
            currentValue: hasVal ? (el.options[el.selectedIndex]?.text || el.value) : "",
            errorMessage: errTxt,
            placeholder: "",
            options: validOpts.slice(0, 24)
          });
        }
        continue;
      }

      const curVal = (el.value || "").trim();
      if (!flagged && curVal.length > 0) continue;
      if (!flagged && !req && isOptionalUnneededExtraField(el, ctx, req)) continue;
      if (!flagged && !req && /\bemployee\s*id\b|employeeid/i.test(`${ctx.primaryLabel} ${el.id || ""}`)) continue;

      const humanOnly = isHumanOnlyField(el, ctx);
      fields.push({
        refId: assignRef(el),
        label: (ctx.primaryLabel || el.placeholder || el.name || el.id || "Application Field").split("|")[0].trim(),
        helperText: (ctx.helperText || "").slice(0, 120),
        kind: el.tagName === "TEXTAREA" ? "textarea" : "input",
        inputType: (el.type || "text").toLowerCase(),
        required: req || flagged,
        flaggedInvalid: flagged,
        needsHuman: humanOnly,
        currentValue: curVal.slice(0, 180),
        errorMessage: errTxt,
        placeholder: el.placeholder || "",
        maxLength: el.maxLength > 0 ? el.maxLength : null,
        options: []
      });
    }

    return {
      pageErrors,
      fields
    };
  }

  // Execute structured repair plan generated by Gemini AI Form Doctor directly on live DOM controls
  async function applyAiFormRepairs(repairs = [], diagnosticsFields = [], meta = {}, extraPayloads = {}) {
    let applied = 0;
    const fieldMap = new Map((diagnosticsFields || []).map((f) => [f.refId, f]));

    for (const rep of repairs) {
      if (!rep?.refId) continue;
      const el =
        document.querySelector(`[data-jobify-ref="${CSS.escape(rep.refId)}"]`) ||
        queryAllDeep(document, `[data-jobify-ref="${CSS.escape(rep.refId)}"]`)[0];
      if (!el) continue;
      const info = fieldMap.get(rep.refId) || {};
      if (info.needsHuman || isHumanOnlyField(el)) continue;
      const valStr = String(rep.value ?? "").trim();

      try {
        el.scrollIntoView({ block: "nearest" });
      } catch (err) {
  noteIgnoredError("adapters:applyAiFormRepairs", err);
}

      if (info.kind === "file" || el.type === "file") {
        const isCl = info.inputType === "cover_letter_file";
        if (!isCl && looksLikeNonResumeUpload(info.label || "")) continue;
        const payload = isCl ? extraPayloads.coverLetterPdfPayload : extraPayloads.resumePdfPayload;
        if (payload?.base64) {
          const fname = isCl ? payload.fileName : payload.fileName || formatCompanyResumeFileName(meta?.company);
          if (await attachBase64PdfToInput(el, payload.base64, fname)) applied++;
        }
        continue;
      }

      if (info.kind === "checkbox" || rep.action === "check") {
        if (valStr.toLowerCase() === "false") continue;
        if (!mayAutoCheckControl(el, `${consentControlLabel(el)} ${info.label || ""}`)) continue;
        if (el.tagName === "INPUT" && el.type === "checkbox") {
          if (!el.checked && clickCheckboxOrRadioReliably(el)) {
            highlightFilledElement(el);
            applied++;
          }
        } else if (!isCustomOptionSelected(el)) {
          dispatchRealClick(el);
          highlightFilledElement(el);
          applied++;
        }
        continue;
      }

      if (info.kind === "select" || el.tagName === "SELECT") {
        if (valStr && selectBestOption(el, [valStr])) {
          applied++;
        } else {
          const validOpts = Array.from(el.options || []).filter((o) => o.value !== "" && !o.disabled);
          if (isBinaryYesNoOptionList(validOpts.map((o) => o.text || o.value))) {
            // The first option of a Yes/No dropdown is usually "Yes": never guess it. Record the
            // question so auto-submit pauses and Open & Fix points the user at it.
            const label = getFieldContext(el)?.primaryLabel || info.label || "";
            if (cleanYesNoLabel(label)) {
              UNRESOLVED_YESNO_QUESTIONS.add(cleanYesNoLabel(label));
              UNRESOLVED_YESNO_ANCHORS.set(cleanYesNoLabel(label), el);
            }
          } else if (validOpts.length > 0 && setNativeValue(el, validOpts[0].value)) {
            applied++;
          }
        }
        continue;
      }

      if (info.kind === "combobox" || isComboboxInput(el)) {
        const ctx = getFieldContext(el);
        if (await fillComboboxControl(el, valStr ? [valStr] : null, ctx, meta, true)) {
          applied++;
        }
        continue;
      }

      if (info.kind === "radio_group") {
        if (el.tagName === "INPUT" && el.type === "radio") {
          const radioScope = el.getRootNode?.() || document;
          const radios = el.name
            ? Array.from(radioScope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
            : [el];
          const wrappers = radios.map((r) => ({ radio: r, innerText: getChoiceOptionLabel(r) || r.value }));
          const chosen = (valStr && findMatchingOptionElement(wrappers, [valStr])) || wrappers[0];
          if (chosen?.radio && clickCheckboxOrRadioReliably(chosen.radio)) {
            highlightFilledElement(chosen.radio);
            applied++;
          }
        } else {
          const ariaRadios = Array.from(el.querySelectorAll("[role='radio']")).filter(isElementVisible);
          const wrappers = ariaRadios.map((r) => ({
            el: r,
            innerText: (r.innerText || r.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim()
          }));
          const chosen = (valStr && findMatchingOptionElement(wrappers, [valStr])) || wrappers[0];
          if (chosen?.el) {
            dispatchRealClick(chosen.el);
            highlightFilledElement(chosen.el);
            applied++;
          }
        }
        continue;
      }

      if (info.kind === "checkbox_group") {
        const cbGroup = resolveCheckboxGroup(el, el.getRootNode?.() || document);
        if (cbGroup?.checkboxes?.length) {
          const wrappers = cbGroup.checkboxes.map((cb) => ({ cb, innerText: getChoiceOptionLabel(cb) || cb.value }));
          const chosen = (valStr && findMatchingOptionElement(wrappers, [valStr])) || wrappers[0];
          if (chosen?.cb && !chosen.cb.checked && clickCheckboxOrRadioReliably(chosen.cb)) {
            highlightFilledElement(chosen.cb);
            applied++;
          }
        }
        continue;
      }

      if (info.kind === "button_group") {
        const btns = Array.from(el.querySelectorAll("button, [role='button']")).filter((b) => isElementVisible(b) && !b.disabled);
        const wrappers = btns.map((b) => ({
          btn: b,
          innerText: (b.innerText || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim()
        }));
        const chosen = (valStr && findMatchingOptionElement(wrappers, [valStr])) || wrappers[0];
        if (chosen?.btn) {
          dispatchRealClick(chosen.btn);
          highlightFilledElement(chosen.btn);
          applied++;
        }
        continue;
      }

      // Default: text input / textarea (overwrites invalid formatted values as well as filling empty fields!)
      if (valStr) {
        if (setNativeValue(el, valStr)) {
          try {
            el.dataset.jobifyAiRepaired = "1";
            el.dispatchEvent(new Event("blur", { bubbles: true }));
          } catch (err) {
  noteIgnoredError("adapters:chosen", err);
}
          applied++;
        }
      }
      await sleep(35);
    }

    return applied;
  }

  // Self-healing pass invoked when clicking Next or Submit leaves validation errors or stays stuck on the form
  async function healFormValidationErrors(options = {}) {
    let stateResp = null;
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.id) {
        stateResp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
      }
    } catch (err) {
  noteIgnoredError("adapters:healFormValidationErrors", err);
}
    const state = stateResp?.state;
    if (!state) return { healedCount: 0, remainingErrors: detectFormValidationErrors(document) };

    const profile = state.profile || {};
    const p = profile.personal || {};
    const savedAnswers = state.savedAnswers || [];
    const meta = options.topJobMeta || extractJobMetadata(document);

    // 1. Run clean deterministic autofill pass first (catches required custom controls & dropdowns without duplicating AI open-ended calls before DIAGNOSE_FORM_ERRORS)
    const baseFill = await runFrameAutofill({
      ...options,
      skipApplyGate: true,
      onlyNeededCleanMode: true,
      fillOpenEndedWithAI: false,
      includeAllUnresolvedOpenEnded: false
    });
    let healedCount = baseFill?.filledCount || 0;
    let aiRepairsApplied = 0;
    let analysisSummary = "";
    const repairedRefs = new Set();

    await sleep(120);

    // 2. Collect live form diagnostics (including CSS-in-JS / Tailwind red errors & rejected values!)
    const diagnostics = collectLiveFormDiagnostics(profile, meta, document);
    const aiEligibleFields = diagnostics.fields.filter((f) => !f.needsHuman);

    // Prepare Resume / Cover Letter payloads in case a file input was flagged
    let resumePdfPayload = options.resumePdfPayload?.base64 ? options.resumePdfPayload : null;
    if (!resumePdfPayload && aiEligibleFields.some((f) => f.kind === "file")) {
      try {
        const selectedResumeId = options.resumeChoice || state.settings?.defaultResumeVariant || "one_page";
        const pdfResp = await chrome.runtime.sendMessage({
          type: "GET_RESUME_PDF_BYTES",
          payload: { variantOrId: selectedResumeId, company: meta?.company || "" }
        });
        if (pdfResp?.ok) resumePdfPayload = pdfResp;
      } catch (err) {
  noteIgnoredError("adapters:healFormValidationErrors", err);
}
    }

    // 3. Invoke Gemini AI Form Error Doctor whenever any AI-eligible field is invalid/empty!
    if (aiEligibleFields.length > 0) {
      let doctorResp = null;
      try {
        if (typeof chrome !== "undefined" && chrome.runtime?.id) {
          doctorResp = await Promise.race([
            chrome.runtime.sendMessage({
              type: "DIAGNOSE_FORM_ERRORS",
              payload: {
                diagnostics: {
                  pageErrors: diagnostics.pageErrors,
                  fields: aiEligibleFields
                },
                jobMeta: meta
              }
            }),
            sleep(15000).then(() => null)
          ]);
        }
      } catch (err) {
  noteIgnoredError("adapters:healFormValidationErrors", err);
}

      if (doctorResp?.ok && Array.isArray(doctorResp.diagnosis?.repairs) && doctorResp.diagnosis.repairs.length > 0) {
        analysisSummary = doctorResp.diagnosis.analysisSummary || "";
        for (const rep of doctorResp.diagnosis.repairs) {
          const rid = rep?.refId || rep?.ref;
          if (rid) repairedRefs.add(String(rid));
        }
        aiRepairsApplied = await applyAiFormRepairs(doctorResp.diagnosis.repairs, aiEligibleFields, meta, {
          resumePdfPayload,
          coverLetterPdfPayload: options.coverLetterPdfPayload || null
        });
        healedCount += aiRepairsApplied;
      }
    }

    await sleep(100);

    // 4. Deterministic safety net for any remaining invalid/required controls not covered above
    const isControlFlaggedInvalid = (el) => {
      if (!el) return false;
      if (el.getAttribute("aria-invalid") === "true") return true;
      try {
        if (typeof el.validity === "object" && el.validity && !el.validity.valid) return true;
      } catch (err) {
  noteIgnoredError("adapters:isControlFlaggedInvalid", err);
}
      return Boolean(getControlValidationErrorText(el, null, true));
    };

    const allControls = queryAllDeep(document, "input, select, textarea");
    for (const el of allControls) {
      if (isTrapOrSystemInput(el) || el.disabled) continue;
      if (el.type === "file" || el.type === "password") continue;
      if (!isVisibleAndEditable(el)) continue;
      if (isHumanOnlyField(el)) continue;
      if (repairedRefs.has(el.getAttribute("data-jobify-ref")) || el.dataset?.jobifyAiRepaired === "1") continue;

      const flagged = isControlFlaggedInvalid(el);
      if (!flagged && !isFieldRequired(el)) continue;

      if (el.type === "checkbox") {
        const cbGroup = resolveCheckboxGroup(el, document);
        if (cbGroup) {
          if (!cbGroup.checkboxes.some((c) => c.checked)) {
            const firstCb = cbGroup.checkboxes[0];
            if (firstCb && clickCheckboxOrRadioReliably(firstCb)) healedCount++;
          }
          continue;
        }
        const optTxt = `${getChoiceOptionLabel(el)} ${getFieldLabelText(el)}`;
        if (!el.checked && !NEGATIVE_CHECKBOX_REGEX.test(optTxt) && mayAutoCheckControl(el, optTxt)) {
          if (clickCheckboxOrRadioReliably(el)) healedCount++;
        }
        continue;
      }

      if (isComboboxInput(el)) continue;

      const ctx = getFieldContext(el);
      const curVal = (el.value || "").trim();
      if (flagged && curVal) {
        const errLow = getControlValidationErrorText(el, null, true).toLowerCase();
        const fallbackComp = Number(
          meta?.compensation?.midpoint ||
            meta?.compensation?.targetAnnual ||
            profile?.workAuthAndEEO?.desiredSalaryTarget ||
            165000
        );
        if (el.type === "tel" || /phone/i.test(ctx.fullLabel)) {
          const digits = p.phoneDigits || String(p.phone || "").replace(/\D/g, "");
          const altPhone =
            /10\s*digit|digits?\s*only|no\s*(spaces|dashes|parentheses)/i.test(errLow) || curVal.startsWith("+")
              ? digits
              : `+1${digits}`;
          if (altPhone !== curVal && setNativeValue(el, altPhone)) healedCount++;
        } else if (/leading\s*\$|with\s*\$|format\s+currency/i.test(errLow)) {
          const fmtUsd = `$${fallbackComp.toLocaleString("en-US")}`;
          if (fmtUsd !== curVal && setNativeValue(el, fmtUsd)) healedCount++;
        } else if (/digits?\s*only|numbers?\s*only|numeric|no\s*\$|valid\s*number/i.test(errLow)) {
          const cleanDigits = String(fallbackComp);
          if (cleanDigits !== curVal && setNativeValue(el, cleanDigits)) healedCount++;
        } else if ((el.type === "url" || /url|http/i.test(errLow)) && !/^https?:\/\//i.test(curVal)) {
          if (setNativeValue(el, `https://${curVal}`)) healedCount++;
        } else if (
          /required|can.?t\s+be\s+blank|cannot\s+be\s+(?:blank|empty)|is\s+empty|please\s+(?:enter|fill|provide)|missing/i.test(errLow) &&
          el.dataset?.jobifyReentered !== "1"
        ) {
          // The page says this field is empty although it shows a value: the form's own state never
          // took the typed value (it was typed before the page finished loading, or the page redrew).
          // Entering the same value again, once, as a real edit lets the form register it.
          if (el.dataset) el.dataset.jobifyReentered = "1";
          if (setNativeValue(el, curVal)) healedCount++;
        }
      } else if (!curVal && flagged && el.tagName !== "SELECT" && el.type !== "radio") {
        let matchedSavedVal = "";
        const lblLow = String(ctx.fullLabel || "").toLowerCase();
        for (const sa of savedAnswers) {
          if (!sa?.answer) continue;
          try {
            if (savedAnswerMatches(sa, lblLow)) {
              matchedSavedVal = sa.answer;
              break;
            }
          } catch (err) {
  noteIgnoredError("adapters:curVal", err);
}
        }
        const fallbackVal =
          matchedSavedVal ||
          (el.type === "url"
            ? p.linkedin || p.github || ""
            : el.type === "number"
              ? String(p.yearsOfExperienceInt || "3")
              : "");
        if (fallbackVal) {
          if (setNativeValue(el, fallbackVal)) healedCount++;
        } else {
          const cleanLabel = String(ctx.primaryLabel || "").split("|")[0].replace(/\s+/g, " ").trim().slice(0, 200);
          if (cleanLabel) UNRESOLVED_YESNO_QUESTIONS.add(cleanLabel);
        }
      }
    }

    const postErrors = detectFormValidationErrors(document);
    const hardBlocker = detectHardBlockerChallenge(document);
    if (postErrors.hasErrors || hardBlocker.blocked) {
      const firstErrNode = document.querySelector(
        "[aria-invalid='true'], [data-automation-id='errorMessage'], .field-error, .ashby-application-form-field-error, iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i]"
      );
      try {
        firstErrNode?.scrollIntoView({ block: "center", behavior: "smooth" });
      } catch (err) {
  noteIgnoredError("adapters:curVal", err);
}
    }

    const postResumeState = detectResumeAttachmentState(
      document,
      options.topJobMeta?.expectedResumeFileName || document.__jobifyLastAttachedResumeName || ""
    );
    return {
      healedCount,
      aiRepairsApplied,
      analysisSummary,
      diagnosedErrors: diagnostics.pageErrors,
      remainingErrors: postErrors,
      hardBlocker,
      resumeUploaded: Boolean(baseFill?.resumeUploaded || postResumeState.resumeUploaded)
    };
  }

  // ============================================================================
  // HUMAN-IN-THE-LOOP ERROR FIELD FOCUS, HIGHLIGHT & AUTO-SUBMIT WATCHER
  // ============================================================================
  function ensureHumanAssistStyles() {
    if (document.getElementById("jobify-human-assist-style")) return;
    const style = document.createElement("style");
    style.id = "jobify-human-assist-style";
    style.textContent = `
      @keyframes jobifyErrorPulse {
        0%, 100% { box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18), 0 4px 14px -4px rgba(245, 158, 11, 0.18); }
        50% { box-shadow: 0 0 0 5px rgba(245, 158, 11, 0.26), 0 6px 20px -4px rgba(245, 158, 11, 0.24); }
      }
      .jobify-error-focus-ring {
        outline: 2px solid #f59e0b !important;
        outline-offset: 2px !important;
        border-color: #f59e0b !important;
        background-color: rgba(254, 243, 199, 0.3) !important;
        animation: jobifyErrorPulse 1.8s ease-in-out infinite !important;
        transition: outline-color 0.2s ease, border-color 0.2s ease, background-color 0.2s ease !important;
      }
      .jobify-error-focus-ring:focus,
      .jobify-error-focus-ring:focus-within {
        outline-color: #4f46e5 !important;
        border-color: #4f46e5 !important;
        background-color: rgba(238, 242, 255, 0.45) !important;
        box-shadow: 0 0 0 4px rgba(79, 70, 229, 0.18), 0 8px 24px -6px rgba(79, 70, 229, 0.25) !important;
        animation: none !important;
      }
      .jobify-error-resolved-ring {
        outline: 2px solid #10b981 !important;
        outline-offset: 2px !important;
        border-color: #10b981 !important;
        background-color: rgba(236, 253, 245, 0.5) !important;
        box-shadow: 0 0 0 4px rgba(16, 185, 129, 0.16) !important;
        animation: none !important;
        transition: outline-color 0.2s ease, border-color 0.2s ease, background-color 0.2s ease !important;
      }

      @keyframes jobifyCalloutIn {
        from { opacity: 0; translate: 0 -8px; }
        to { opacity: 1; translate: 0 0; }
      }
      #jobify-assist-callout#jobify-assist-callout {
        position: fixed !important;
        top: 16px !important;
        left: 50% !important;
        right: auto !important;
        bottom: auto !important;
        transform: translateX(-50%) !important;
        z-index: 2147483646 !important;
        box-sizing: border-box !important;
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 16px !important;
        width: auto !important;
        min-width: min(360px, calc(100vw - 32px)) !important;
        max-width: min(640px, calc(100vw - 32px)) !important;
        margin: 0 !important;
        padding: 14px 16px 14px 20px !important;
        background: #ffffff !important;
        color: #374151 !important;
        border: 1px solid #e5e7eb !important;
        border-radius: 14px !important;
        box-shadow: 0 24px 48px -12px rgba(16, 24, 40, 0.22), 0 2px 6px rgba(16, 24, 40, 0.06) !important;
        overflow: hidden !important;
        font-size: 13px !important;
        font-weight: 400 !important;
        line-height: 1.45 !important;
        letter-spacing: normal !important;
        text-align: left !important;
        text-transform: none !important;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
        animation: jobifyCalloutIn 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);
      }
      #jobify-assist-callout#jobify-assist-callout,
      #jobify-assist-callout#jobify-assist-callout * {
        font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Inter", "Adwaita Sans",
          Roboto, "Helvetica Neue", Arial, "Noto Sans", system-ui, sans-serif !important;
        box-sizing: border-box !important;
      }
      #jobify-assist-callout#jobify-assist-callout::before {
        content: "" !important;
        position: absolute !important;
        top: 0 !important;
        bottom: 0 !important;
        left: 0 !important;
        width: 4px !important;
        background: #f59e0b !important;
      }
      #jobify-assist-callout#jobify-assist-callout.resolved::before {
        background: #10b981 !important;
      }
      #jobify-assist-callout#jobify-assist-callout > div:first-child {
        display: block !important;
        flex: 1 1 auto !important;
        min-width: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
      }
      #jobify-assist-callout#jobify-assist-callout .jb-ac-badge {
        display: inline-flex !important;
        align-items: center !important;
        gap: 6px !important;
        height: 22px !important;
        margin: 0 0 6px !important;
        padding: 0 8px !important;
        border: 1px solid #fde68a !important;
        border-radius: 999px !important;
        background: #fffbeb !important;
        color: #b45309 !important;
        font-size: 11px !important;
        font-weight: 650 !important;
        line-height: 1 !important;
        letter-spacing: 0.04em !important;
        text-transform: uppercase !important;
        white-space: nowrap !important;
      }
      #jobify-assist-callout#jobify-assist-callout.resolved .jb-ac-badge {
        border-color: #a7f3d0 !important;
        background: #ecfdf5 !important;
        color: #047857 !important;
      }
      #jobify-assist-callout#jobify-assist-callout .jb-ac-title {
        margin: 0 !important;
        padding: 0 !important;
        font-size: 14px !important;
        font-weight: 650 !important;
        line-height: 1.35 !important;
        letter-spacing: -0.01em !important;
        color: #0b1220 !important;
        text-transform: none !important;
      }
      #jobify-assist-callout#jobify-assist-callout .jb-ac-sub {
        display: -webkit-box !important;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden !important;
        margin: 2px 0 0 !important;
        padding: 0 !important;
        font-size: 12.5px !important;
        font-weight: 400 !important;
        line-height: 1.45 !important;
        color: #6b7280 !important;
        text-transform: none !important;
      }
      #jobify-assist-callout#jobify-assist-callout .jb-ac-actions {
        display: flex !important;
        align-items: center !important;
        gap: 8px !important;
        flex-shrink: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
      }
      #jobify-assist-callout#jobify-assist-callout button {
        -webkit-appearance: none !important;
        appearance: none !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 6px !important;
        width: auto !important;
        height: 34px !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 12px !important;
        border: 1px solid #d1d5db !important;
        border-radius: 10px !important;
        background: #ffffff !important;
        color: #374151 !important;
        font-size: 12.5px !important;
        font-weight: 600 !important;
        line-height: 1 !important;
        letter-spacing: normal !important;
        text-transform: none !important;
        text-decoration: none !important;
        white-space: nowrap !important;
        cursor: pointer !important;
        box-shadow: 0 1px 2px rgba(16, 24, 40, 0.05) !important;
        transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease !important;
      }
      #jobify-assist-callout#jobify-assist-callout button:hover {
        background: #f9fafb !important;
        color: #0b1220 !important;
      }
      #jobify-assist-callout#jobify-assist-callout button.jb-ac-primary {
        background: #4f46e5 !important;
        border-color: #4f46e5 !important;
        color: #ffffff !important;
      }
      #jobify-assist-callout#jobify-assist-callout button.jb-ac-primary:hover {
        background: #4338ca !important;
        border-color: #4338ca !important;
        color: #ffffff !important;
        transform: translateY(-1px);
        box-shadow: 0 6px 16px -6px rgba(79, 70, 229, 0.55) !important;
      }
      #jobify-assist-callout#jobify-assist-callout button:focus-visible {
        outline: 2px solid rgba(79, 70, 229, 0.55) !important;
        outline-offset: 2px !important;
      }
      @media (max-width: 560px) {
        #jobify-assist-callout#jobify-assist-callout {
          flex-wrap: wrap !important;
          align-items: flex-start !important;
          gap: 12px !important;
        }
        #jobify-assist-callout#jobify-assist-callout .jb-ac-actions {
          width: 100% !important;
        }
        #jobify-assist-callout#jobify-assist-callout .jb-ac-actions button {
          flex: 1 1 0 !important;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .jobify-error-focus-ring {
          animation: none !important;
          box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.25) !important;
        }
        #jobify-assist-callout#jobify-assist-callout {
          animation: none !important;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function clearHumanAssistHighlights() {
    if (window.__JOBIFY_HUMAN_ASSIST_WATCHER__?.cleanup) {
      try {
        window.__JOBIFY_HUMAN_ASSIST_WATCHER__.cleanup();
      } catch (err) { noteIgnoredError("adapters:merged", err); }
    }
    window.__JOBIFY_HUMAN_ASSIST_WATCHER__ = null;
    for (const el of queryAllDeep(document, ".jobify-error-focus-ring, .jobify-error-resolved-ring, [data-jobify-assist-target]")) {
      el.classList.remove("jobify-error-focus-ring", "jobify-error-resolved-ring");
      el.removeAttribute("data-jobify-assist-target");
    }
    const callout = document.getElementById("jobify-assist-callout");
    if (callout) callout.remove();
  }

  function collectActionableBrokenTargets(doc = document) {
    const targets = [];
    const seenEls = new Set();
    const seenRadioNames = new Set();

    const addTarget = (el, displayEl, label, errorMessage, priority = 1, kind = "input") => {
      if (!el || seenEls.has(el)) return;
      seenEls.add(el);
      targets.push({
        el,
        displayEl: displayEl || el,
        label: (label || "Required Field").replace(/\s+/g, " ").trim(),
        errorMessage: (errorMessage || "").replace(/\s+/g, " ").trim(),
        priority,
        kind
      });
    };

    // Yes/No questions Jobify refused to guess come first: only the user can answer them.
    for (const { label, anchor } of getUnresolvedYesNoTargets()) {
      const wrap = anchor.closest?.(YESNO_QUESTION_WRAPPER_SELECTOR) || anchor;
      addTarget(anchor, wrap, label, "Jobify won't guess this answer. Please choose it yourself", 0, "yesno");
      // The same question's other options must not show up again as separate blockers.
      if (anchor.tagName === "INPUT" && anchor.type === "radio" && anchor.name) seenRadioNames.add(anchor.name);
      if (anchor.tagName === "INPUT" && anchor.type === "checkbox") {
        const scope = anchor.getRootNode?.() || doc;
        const siblings = anchor.name
          ? Array.from(scope.querySelectorAll(`input[type='checkbox'][name="${CSS.escape(anchor.name)}"]`))
          : Array.from(wrap.querySelectorAll?.("input[type='checkbox']") || []);
        if (siblings.length <= 3) siblings.forEach((cb) => seenEls.add(cb));
      }
    }

    const controls = queryAllDeep(
      doc,
      "input, select, textarea, [role='combobox'], [role='radiogroup'], [role='checkbox']"
    );

    for (const el of controls) {
      if (isTrapOrSystemInput(el) || el.disabled) continue;
      if (el.closest?.("#jobify-copilot-host, #jobify-assist-callout")) continue;
      if (el.type === "hidden" || el.type === "submit" || el.type === "button" || el.type === "reset") continue;

      if (el.type === "file") {
        if (!isActionableFileInput(el)) continue;
        const ctx = getFieldContext(el);
        const errTxt = getControlValidationErrorText(el, null, true);
        const req = isFieldRequired(el, ctx);
        const flagged = Boolean(errTxt) || el.getAttribute("aria-invalid") === "true";
        const hasFile = Boolean(el.files && el.files.length > 0);
        if ((flagged || (req && !hasFile)) && !hasFile) {
          const wrapper =
            el.closest(".field, .form-group, .ashby-application-form-field-entry, [data-automation-id*='formField'], label") ||
            el.parentElement ||
            el;
          addTarget(
            el,
            isElementVisible(el) ? el : wrapper,
            ctx.primaryLabel || "Required File Upload",
            errTxt || "Please attach the required file",
            flagged ? 0 : 1,
            "file"
          );
        }
        continue;
      }

      if (!isElementVisible(el)) continue;

      const ctx = getFieldContext(el);
      const errTxt = getControlValidationErrorText(el, null, true);
      const htmlInvalid = Boolean(typeof el.validity === "object" && el.validity && !el.validity.valid);
      const wrapperErrNode = el
        .closest(
          ".field, .form-group, .application-question, .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField']"
        )
        ?.querySelector(".field-error, [data-automation-id='errorMessage'], .ashby-application-form-field-error, [id$='-error'], [role='alert']");
      const wrapperErrTxt =
        wrapperErrNode && isElementVisible(wrapperErrNode)
          ? (wrapperErrNode.innerText || wrapperErrNode.textContent || "").trim()
          : "";
      const effectiveErr = errTxt || wrapperErrTxt;
      const flagged = Boolean(effectiveErr) || el.getAttribute("aria-invalid") === "true" || htmlInvalid;
      const req = isFieldRequired(el, ctx);
      const humanOnly = isHumanOnlyField(el, ctx);

      if (el.type === "radio" || el.getAttribute("role") === "radiogroup") {
        const gk = el.name || ctx.primaryLabel || el.id || "radio";
        if (seenRadioNames.has(gk)) continue;
        seenRadioNames.add(gk);
        if (el.type === "radio") {
          const scope = el.getRootNode?.() || doc;
          const radios = el.name
            ? Array.from(scope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
            : [el];
          const checked = radios.some((r) => r.checked);
          if (flagged || (req && !checked)) {
            const wrap = el.closest("fieldset, .field, .form-group, .application-question") || el;
            addTarget(el, wrap, ctx.primaryLabel || "Selection Required", effectiveErr || "Please choose an option", flagged ? 0 : 1, "radio");
          }
        } else {
          const ariaChecked = Array.from(el.querySelectorAll("[role='radio']")).some(
            (r) => r.getAttribute("aria-checked") === "true"
          );
          if (flagged || (req && !ariaChecked)) {
            addTarget(el, el, ctx.primaryLabel || "Selection Required", effectiveErr || "Please choose an option", flagged ? 0 : 1, "aria_radio");
          }
        }
        continue;
      }

      if (el.type === "checkbox") {
        // "Select all that apply" questions are one question with several boxes, not one per box.
        const group = checkboxGroupOf(el);
        if (group) {
          if (group.members.some((m) => seenEls.has(m))) continue;
          const anyChecked = group.members.some((m) => m.checked);
          const groupFlagged = flagged || group.members.some((m) => m.getAttribute("aria-invalid") === "true");
          if (groupFlagged || ((req || group.required) && !anyChecked)) {
            addTarget(el, group.wrap, group.question || ctx.primaryLabel || "Choose at least one option", effectiveErr || "Please choose at least one option", groupFlagged ? 0 : 1, "checkbox_group");
          }
          group.members.forEach((m) => seenEls.add(m));
          continue;
        }
      }

      if (el.type === "checkbox" || el.getAttribute("role") === "checkbox") {
        const checked = el.type === "checkbox" ? el.checked : el.getAttribute("aria-checked") === "true";
        if (flagged || (req && !checked)) {
          addTarget(el, el, getChoiceOptionLabel(el) || ctx.primaryLabel || "Required Confirmation", effectiveErr || "Confirmation required", flagged ? 0 : 1, "checkbox");
        }
        continue;
      }

      if (el.tagName === "SELECT") {
        const hasVal = Boolean(el.value && el.selectedIndex > 0);
        if (flagged || (req && !hasVal)) {
          addTarget(el, el, ctx.primaryLabel || el.name || "Dropdown Selection", effectiveErr || "Please select an option", flagged ? 0 : 1, "select");
        }
        continue;
      }

      if (el.getAttribute("role") === "combobox" || isComboboxInput(el)) {
        const hasComboVal = hasComboboxSelection(el) || Boolean((el.value || "").trim());
        if (flagged || (req && !hasComboVal)) {
          addTarget(el, el, ctx.primaryLabel || "Dropdown Selection", effectiveErr || "Please select an option", flagged ? 0 : 1, "combobox");
        }
        continue;
      }

      const val = (el.value || "").trim();
      if (flagged || ((req || humanOnly) && !val)) {
        addTarget(
          el,
          el,
          ctx.primaryLabel || el.placeholder || el.name || el.id || "Required Field",
          effectiveErr || (humanOnly ? "Requires your personal input" : "Required field needs your input"),
          flagged ? 0 : humanOnly ? 0 : 1,
          el.tagName === "TEXTAREA" ? "textarea" : "input"
        );
      }
    }

    targets.sort((a, b) => a.priority - b.priority);
    return targets;
  }

  // ---- Answering held fields from the Hub ----
  // The Hub shows each field Jobify could not fill, with the options the page really offers,
  // and sends back the user's choice. Nothing here picks an answer by itself.

  const ASSIST_KEY_ATTR = "data-jobify-assist-key";
  const assistFramePrefix = `f${Math.random().toString(36).slice(2, 7)}`;
  let assistKeySeq = 0;

  const cleanOptionText = (text) => String(text || "").replace(/\s+/g, " ").replace(/\s*\*\s*$/, "").trim();

  // The visible text of one choice (radio, checkbox, option button), without its value attribute.
  function choiceText(el) {
    if (!el) return "";
    if (el.id) {
      const explicit = (el.getRootNode?.() || document).querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
      const t = cleanOptionText(explicit?.innerText || explicit?.textContent);
      if (t) return t;
    }
    const parent = el.closest?.("label");
    const pt = cleanOptionText(parent?.innerText || parent?.textContent);
    if (pt) return pt;
    const aria = cleanOptionText(el.getAttribute?.("aria-label"));
    if (aria) return aria;
    const own = cleanOptionText(el.innerText || el.textContent);
    if (own) return own;
    return cleanOptionText(el.value && !/^(on|true|1)$/i.test(el.value) ? el.value : "");
  }

  // Two or more checkboxes that answer one question. Null for a lone checkbox and for consent boxes.
  function checkboxGroupOf(el) {
    if (!el || el.type !== "checkbox") return null;
    const scope = el.getRootNode?.() || document;
    const wrap =
      el.closest?.("fieldset, [role='group'], .application-question, .ashby-application-form-field-entry, [class*='fieldEntry'], [data-automation-id*='formField'], .field, .form-group") ||
      el.parentElement?.parentElement ||
      null;
    let members = el.name ? Array.from(scope.querySelectorAll(`input[type='checkbox'][name="${CSS.escape(el.name)}"]`)) : [];
    if (members.length < 2 && wrap) members = Array.from(wrap.querySelectorAll("input[type='checkbox']"));
    members = members.filter((m) => !m.disabled && m.type === "checkbox");
    if (members.length < 2 || members.length > 40) return null;
    if (members.some((m) => isConsentText(choiceText(m)))) return null;
    const legend = cleanOptionText(wrap?.querySelector?.("legend")?.innerText);
    const optionTexts = new Set(members.map(choiceText));
    let question = legend;
    if (!question && wrap) {
      const heads = Array.from(wrap.querySelectorAll("label, legend, h2, h3, h4, p, span, div")).filter(
        (n) => !n.querySelector("input") && !n.closest("label input") && cleanOptionText(n.innerText).length > 3
      );
      question = heads.map((n) => cleanOptionText(n.innerText)).find((t) => !optionTexts.has(t) && t.length < 300) || "";
    }
    const required =
      members.some((m) => m.required || m.getAttribute("aria-required") === "true") ||
      wrap?.getAttribute?.("aria-required") === "true" ||
      /\*\s*$|\(required\)/i.test(String(wrap?.querySelector?.("legend, label")?.innerText || "").trim());
    return { members, wrap: wrap || el, question, required };
  }

  function radioGroupOf(el) {
    const scope = el.getRootNode?.() || document;
    if (el.name) return Array.from(scope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`));
    const wrap = el.closest?.(YESNO_QUESTION_WRAPPER_SELECTOR) || el.parentElement;
    return Array.from(wrap?.querySelectorAll?.("input[type='radio']") || [el]);
  }

  // Custom option controls (ARIA radios, Yes/No pill buttons) inside one question.
  function customChoicesIn(container) {
    return Array.from(
      container?.querySelectorAll?.("[role='radio'], [role='option'], button:not([type='submit']), [role='button']") || []
    ).filter((o) => !o.closest("#jobify-copilot-host, #jobify-assist-callout") && choiceText(o));
  }

  // { key, options, multi, input } for one held field. input: "choice" | "text" | "file" | "consent".
  function describeAssistTarget(t) {
    const el = t.el;
    if (!el) return { options: [], multi: false, input: "text" };
    let key = el.getAttribute(ASSIST_KEY_ATTR);
    if (!key) {
      key = `${assistFramePrefix}_${++assistKeySeq}`;
      el.setAttribute(ASSIST_KEY_ATTR, key);
    }
    const out = (options, multi = false, input = "choice") => ({
      key,
      options: [...new Set(options.map(cleanOptionText).filter(Boolean))].slice(0, 60),
      multi,
      input,
      required: t.priority === 0 || isFieldRequired(el, getFieldContext(el))
    });
    if (el.type === "file") return out([], false, "file");
    if (t.kind === "checkbox_group") return out((checkboxGroupOf(el)?.members || []).map(choiceText), true);
    if (el.tagName === "INPUT" && el.type === "radio") return out(radioGroupOf(el).map(choiceText));
    if (el.tagName === "INPUT" && el.type === "checkbox") {
      if (isConsentText(choiceText(el)) || isConsentText(t.label)) return out([], false, "consent");
      return out(["Yes"], false, "choice");
    }
    if (el.tagName === "SELECT") {
      const opts = Array.from(el.options).filter(
        (o, i) => o.value !== "" && !(i === 0 && /^(select|choose|please|--|none selected)/i.test(o.text.trim()))
      );
      return out(opts.map((o) => o.text), el.multiple);
    }
    if (el.getAttribute("role") === "radiogroup") return out(customChoicesIn(el).map(choiceText));
    if (el.getAttribute("role") === "combobox" || isComboboxInput(el)) {
      const listId = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
      const list = listId ? (el.getRootNode?.() || document).getElementById?.(listId) : null;
      const opts = Array.from(list?.querySelectorAll?.("[role='option']") || []).map(choiceText);
      return opts.length ? out(opts) : out([], false, "text");
    }
    if (t.kind === "yesno") {
      const wrap = el.closest?.(YESNO_QUESTION_WRAPPER_SELECTOR) || el;
      const opts = customChoicesIn(wrap).map(choiceText);
      return opts.length ? out(opts) : out(["Yes", "No"]);
    }
    return out([], false, "text");
  }

  // Every field the page still needs, with options, for the Hub's answer panel.
  function describeAssistTargets() {
    const fields = collectActionableBrokenTargets(document).map((t) => ({
      label: t.label,
      errorMessage: t.errorMessage,
      kind: t.kind,
      ...describeAssistTarget(t)
    }));
    return { url: location.href, fields };
  }

  const sameChoice = (a, b) => {
    const x = cleanOptionText(a).toLowerCase();
    const y = cleanOptionText(b).toLowerCase();
    return Boolean(x && y) && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
  };

  async function applyOneAssistAnswer(el, answer) {
    const values = (Array.isArray(answer.values) ? answer.values : []).map(String).filter(Boolean);
    const text = String(answer.text || values[0] || "").trim();
    if (el.type === "file") return false;
    if (el.type === "checkbox") {
      const group = checkboxGroupOf(el);
      if (group) {
        if (!values.length) return false;
        for (const m of group.members) {
          const want = values.some((v) => sameChoice(choiceText(m), v));
          if (m.checked !== want) dispatchRealClick(m);
        }
        return group.members.some((m) => m.checked);
      }
      if (isConsentText(choiceText(el))) return false;
      if (/^(yes|true|checked)$/i.test(text) && !el.checked) dispatchRealClick(el);
      return el.checked === /^(yes|true|checked)$/i.test(text);
    }
    if (el.type === "radio") {
      const pick = radioGroupOf(el).find((r) => sameChoice(choiceText(r), text));
      if (!pick) return false;
      if (!pick.checked) dispatchRealClick(pick);
      return pick.checked;
    }
    if (el.tagName === "SELECT") {
      const opt = Array.from(el.options).find((o) => sameChoice(o.text, text) || o.value === text);
      if (!opt) return false;
      setNativeValue(el, opt.value);
      return el.value === opt.value;
    }
    if (el.getAttribute("role") === "radiogroup" || (!/^(INPUT|TEXTAREA)$/.test(el.tagName) && customChoicesIn(el).length)) {
      const pick = customChoicesIn(el).find((o) => sameChoice(choiceText(o), text));
      if (!pick) return false;
      dispatchRealClick(pick);
      return true;
    }
    if (el.getAttribute("role") === "combobox" || isComboboxInput(el)) {
      if (!text) return false;
      const res = await fillComboboxControl(el, [text], getFieldContext(el), null, false, null);
      return Boolean(res?.filled ?? res) || hasComboboxSelection(el);
    }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      if (!text) return false;
      return setNativeValue(el, text);
    }
    return false;
  }

  // answers: [{ key, values: [option text...], text }]. Only keys that live in this frame are used.
  async function applyAssistAnswers(answers = []) {
    const results = [];
    for (const answer of Array.isArray(answers) ? answers : []) {
      if (!answer?.key) continue;
      const el = queryAllDeep(document, `[${ASSIST_KEY_ATTR}="${CSS.escape(String(answer.key))}"]`)[0];
      if (!el) continue;
      let ok = false;
      try {
        ok = await applyOneAssistAnswer(el, answer);
      } catch (err) {
        noteIgnoredError("adapters:applyAssistAnswers", err);
      }
      results.push({ key: answer.key, ok });
    }
    return { results };
  }

  // Same as the "Submit now" button in the on-page callout: the worker re-checks the page first.
  async function submitAssistNow(applicationId = "") {
    const watcher = window.__JOBIFY_HUMAN_ASSIST_WATCHER__;
    if (typeof watcher?.submitNow === "function") {
      await watcher.submitNow();
      return { ok: true, via: "watcher" };
    }
    if (typeof chrome === "undefined" || !chrome.runtime?.id) return { ok: false };
    const resp = await chrome.runtime.sendMessage({
      type: "RESUME_AUTO_APPLY_AFTER_HUMAN_FIX",
      payload: { applicationId, url: location.href, manualOverride: true }
    });
    return { ok: Boolean(resp?.ok), via: "message", submitted: Boolean(resp?.submitted) };
  }

  function renderHumanAssistCallout({ primaryTarget, remainingCount, resolved = false, statusText = "", onFocusClick = null, onSubmitNow = null, autoSubmit = true }) {
    if (window !== window.top) return;
    ensureHumanAssistStyles();
    let callout = document.getElementById("jobify-assist-callout");
    if (!callout) {
      callout = document.createElement("div");
      callout.id = "jobify-assist-callout";
      document.body.appendChild(callout);
    }
    callout.classList.toggle("resolved", Boolean(resolved));

    const badgeText = resolved
      ? autoSubmit ? "✅ Ready — Auto-Submitting" : "✅ All answered"
      : `⚡ ${remainingCount} Field${remainingCount === 1 ? "" : "s"} Need${remainingCount === 1 ? "s" : ""} You`;
    const titleText = resolved
      ? statusText || "Input complete — Auto-clicking Submit now..."
      : `${primaryTarget?.label || "Application Field"}`;
    const subText = resolved
      ? autoSubmit
        ? "Jobify detected your fix and is submitting your application automatically."
        : "Jobify updated your tracker. Review the form, then click the portal's Submit yourself."
      : `${primaryTarget?.errorMessage ? `${primaryTarget.errorMessage} · ` : ""}${
          autoSubmit ? "Auto-clicks Submit as soon as you finish." : "Jobify won't submit for you; your tracker updates as you answer."
        }`;

    callout.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div class="jb-ac-badge">${badgeText}</div>
        <div class="jb-ac-title">${titleText.replace(/</g, "&lt;")}</div>
        <div class="jb-ac-sub">${subText.replace(/</g, "&lt;")}</div>
      </div>
      <div class="jb-ac-actions">
        ${
          resolved
            ? ""
            : `<button type="button" id="jb-ac-focus-btn">🎯 Focus Field</button>
               <button type="button" id="jb-ac-submit-btn" class="jb-ac-primary">Submit Now →</button>`
        }
      </div>
    `;

    const focusBtn = callout.querySelector("#jb-ac-focus-btn");
    if (focusBtn && typeof onFocusClick === "function") {
      focusBtn.onclick = (e) => {
        e.preventDefault();
        onFocusClick();
      };
    }
    const submitBtn = callout.querySelector("#jb-ac-submit-btn");
    if (submitBtn && typeof onSubmitNow === "function") {
      submitBtn.onclick = (e) => {
        e.preventDefault();
        onSubmitNow();
      };
    }
  }

  function focusAndScrollTargetControl(target) {
    if (!target?.el) return false;
    const scrollNode = target.displayEl || target.el;
    try {
      scrollNode.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    } catch (err) { noteIgnoredError("adapters:merged", err); }
    try {
      target.el.focus({ preventScroll: true });
      if (
        (target.el.tagName === "INPUT" || target.el.tagName === "TEXTAREA") &&
        typeof target.el.setSelectionRange === "function" &&
        !/^(checkbox|radio|file|number|date|email)$/i.test(target.el.type || "")
      ) {
        const len = (target.el.value || "").length;
        target.el.setSelectionRange(len, len);
      }
    } catch (err) { noteIgnoredError("adapters:merged", err); }
    return true;
  }

  function locateAndHighlightActionableErrorFields({ shouldFocus = true, autoSubmitArmed = true } = {}) {
    ensureHumanAssistStyles();
    for (const prev of queryAllDeep(document, ".jobify-error-focus-ring, [data-jobify-assist-target]")) {
      prev.classList.remove("jobify-error-focus-ring");
      prev.removeAttribute("data-jobify-assist-target");
    }

    const targets = collectActionableBrokenTargets(document);
    for (const t of targets) {
      t.displayEl.classList.remove("jobify-error-resolved-ring");
      t.displayEl.classList.add("jobify-error-focus-ring");
      t.displayEl.setAttribute("data-jobify-assist-target", "1");
    }

    if (targets.length > 0) {
      const primary = targets[0];
      if (shouldFocus) {
        focusAndScrollTargetControl(primary);
      }
      if (autoSubmitArmed) {
        renderHumanAssistCallout({
          primaryTarget: primary,
          remainingCount: targets.length,
          resolved: false,
          onFocusClick: () => focusAndScrollTargetControl(primary),
          onSubmitNow: () => {
            if (typeof chrome !== "undefined" && chrome.runtime?.id) {
              chrome.runtime.sendMessage({
                type: "RESUME_AUTO_APPLY_AFTER_HUMAN_FIX",
                payload: { url: location.href, manualOverride: true }
              }).catch((err) => noteIgnoredError("adapters:merged", err));
            }
          }
        });
      }
      return {
        ok: true,
        count: targets.length,
        primaryLabel: primary.label,
        primaryError: primary.errorMessage,
        fields: targets.map((t) => ({
          label: t.label,
          errorMessage: t.errorMessage,
          kind: t.kind,
          id: t.el.id || t.el.name || ""
        }))
      };
    }

    // Fallback if portal displays a top-level banner error without marking an input
    const errScan = detectFormValidationErrors(document);
    if (errScan.hasErrors) {
      const bannerNode = document.querySelector(
        "[aria-invalid='true'], [data-automation-id='errorMessage'], .field-error, .ashby-application-form-field-error, [role='alert']"
      );
      if (shouldFocus && bannerNode) {
        try {
          bannerNode.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch (err) { noteIgnoredError("adapters:merged", err); }
      }
      return {
        ok: true,
        count: 1,
        primaryLabel: "Form Validation Banner",
        primaryError: errScan.messages?.[0] || "Review highlighted error on form",
        fields: [{ label: "Form Validation Banner", errorMessage: errScan.messages?.[0] || "", kind: "banner", id: "" }]
      };
    }

    return { ok: true, count: 0, primaryLabel: "", primaryError: "", fields: [] };
  }

  function armHumanAssistAutoSubmitWatcher({
    applicationId = "",
    focusNow = false,
    autoSubmitOnResolve = true
  } = {}) {
    // Reuse existing initial snapshot if watcher was already armed on this exact form state so partial user edits are recognized!
    const prevSnapshot = window.__JOBIFY_HUMAN_ASSIST_WATCHER__?.initialSnapshot || null;
    if (window.__JOBIFY_HUMAN_ASSIST_WATCHER__?.cleanup) {
      try {
        window.__JOBIFY_HUMAN_ASSIST_WATCHER__.cleanup();
      } catch (err) { noteIgnoredError("adapters:merged", err); }
    }

    ensureHumanAssistStyles();
    const targets = collectActionableBrokenTargets(document);
    const initialSnapshot = prevSnapshot instanceof WeakMap ? prevSnapshot : new WeakMap();

    for (const t of targets) {
      t.displayEl.classList.remove("jobify-error-resolved-ring");
      t.displayEl.classList.add("jobify-error-focus-ring");
      t.displayEl.setAttribute("data-jobify-assist-target", "1");

      if (!initialSnapshot.has(t.el)) {
        const minLenMatch = (t.errorMessage || "").match(/(?:at\s+least|minimum(?:\s+of)?)\s+(\d+)\s*(?:char|digit)/i);
        const attrMinLen = Number(t.el.getAttribute?.("data-min-length") || t.el.minLength || 0);
        initialSnapshot.set(t.el, {
          rawValue: (t.el.value || "").trim(),
          wasFlagged: t.priority === 0,
          minRequiredLength: Math.max(
            minLenMatch ? Number(minLenMatch[1]) : 0,
            attrMinLen > 0 ? attrMinLen : 0,
            isHumanOnlyField(t.el) ? 4 : 1
          )
        });
      }
    }

    if (targets.length === 0) {
      return { ok: true, armed: false, count: 0, fields: [] };
    }

    const primary = targets[0];
    if (focusNow) {
      focusAndScrollTargetControl(primary);
    }

    let settleTimer = null;
    let submittedLock = false;

    const isSingleTargetResolved = (t) => {
      const el = t.el;
      if (!el || !el.isConnected) return true;
      if (t.kind === "yesno") return isYesNoQuestionAnswered(el);
      if (t.kind === "checkbox_group") return (checkboxGroupOf(el)?.members || [el]).some((m) => m.checked);
      if (t.kind === "file" || el.type === "file") {
        return Boolean(el.files && el.files.length > 0);
      }
      if (t.kind === "checkbox" || el.type === "checkbox" || el.getAttribute("role") === "checkbox") {
        return el.type === "checkbox" ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
      }
      if (t.kind === "radio" || el.type === "radio") {
        const scope = el.getRootNode?.() || document;
        const radios = el.name
          ? Array.from(scope.querySelectorAll(`input[type='radio'][name="${CSS.escape(el.name)}"]`))
          : [el];
        return radios.some((r) => r.checked);
      }
      if (t.kind === "aria_radio") {
        return Array.from(el.querySelectorAll("[role='radio']")).some((r) => r.getAttribute("aria-checked") === "true");
      }
      if (t.kind === "select" || el.tagName === "SELECT") {
        const snap = initialSnapshot.get(el);
        const cur = (el.value || "").trim();
        if (!cur || el.selectedIndex <= 0) return false;
        if (snap?.wasFlagged && snap.rawValue && cur === snap.rawValue) return false;
        return true;
      }
      if (t.kind === "combobox") {
        return hasComboboxSelection(el) || Boolean((el.value || "").trim());
      }

      const snap = initialSnapshot.get(el) || { rawValue: "", wasFlagged: false, minRequiredLength: 1 };
      const cur = (el.value || "").trim();
      if (!cur) return false;
      if (snap.wasFlagged && snap.rawValue && cur === snap.rawValue) return false;
      if (cur.length < (snap.minRequiredLength || 1)) return false;
      try {
        if (typeof el.checkValidity === "function" && !el.validity?.customError && !el.checkValidity()) {
          return false;
        }
      } catch (err) { noteIgnoredError("adapters:merged", err); }
      return true;
    };

    const triggerAutoResume = async (manualOverride = false) => {
      if (submittedLock) return;
      submittedLock = true;
      if (settleTimer) clearTimeout(settleTimer);

      renderHumanAssistCallout({
        primaryTarget: primary,
        remainingCount: 0,
        resolved: true,
        statusText: "🚀 Input complete — Auto-clicking Submit..."
      });

      try {
        if (typeof chrome !== "undefined" && chrome.runtime?.id) {
          const resp = await chrome.runtime.sendMessage({
            type: "RESUME_AUTO_APPLY_AFTER_HUMAN_FIX",
            payload: {
              applicationId,
              url: location.href,
              manualOverride
            }
          });
          if (resp?.submitted) {
            clearHumanAssistHighlights();
            return;
          }
          if (resp?.stillHasErrors) {
            submittedLock = false;
            window.__JOBIFY_HUMAN_ASSIST_WATCHER__ = null;
            setTimeout(() => {
              armHumanAssistAutoSubmitWatcher({
                applicationId,
                focusNow: true,
                autoSubmitOnResolve
              });
            }, 250);
            return;
          }
        }
      } catch (_) {
        submittedLock = false;
      }
    };

    // With auto-submit off, the watcher still tracks the user's answers and tells the
    // worker how many are left, so the tracker stops saying "Needs You" once they're done.
    let lastReportedRemaining = targets.length;
    let reportTimer = null;
    const reportProgress = (remaining) => {
      if (remaining === lastReportedRemaining) return;
      if (reportTimer) clearTimeout(reportTimer);
      reportTimer = setTimeout(() => {
        reportTimer = null;
        lastReportedRemaining = remaining;
        try {
          if (typeof chrome !== "undefined" && chrome.runtime?.id) {
            chrome.runtime
              .sendMessage({
                type: "HUMAN_ASSIST_PROGRESS",
                payload: { applicationId, remaining, url: location.href }
              })
              .catch((err) => noteIgnoredError("adapters:assist-progress", err));
          }
        } catch (err) { noteIgnoredError("adapters:assist-progress", err); }
      }, 600);
    };

    const evaluateProgress = (eventType = "input") => {
      if (submittedLock) return;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }

      let unresolved = [];
      for (const t of targets) {
        const done = isSingleTargetResolved(t);
        t.displayEl.classList.toggle("jobify-error-focus-ring", !done);
        t.displayEl.classList.toggle("jobify-error-resolved-ring", done);
        if (!done) unresolved.push(t);
      }

      if (!autoSubmitOnResolve) reportProgress(unresolved.length);

      if (unresolved.length > 0) {
        const nextPrimary = unresolved[0];
        renderHumanAssistCallout({
          primaryTarget: nextPrimary,
          remainingCount: unresolved.length,
          resolved: false,
          autoSubmit: autoSubmitOnResolve,
          onFocusClick: () => focusAndScrollTargetControl(nextPrimary),
          onSubmitNow: () => triggerAutoResume(true)
        });
        return;
      }

      if (!autoSubmitOnResolve) {
        renderHumanAssistCallout({
          primaryTarget: primary,
          remainingCount: 0,
          resolved: true,
          autoSubmit: false,
          statusText: "Your answers are in"
        });
        return;
      }

      renderHumanAssistCallout({
        primaryTarget: primary,
        remainingCount: 0,
        resolved: true,
        statusText: "✨ Field verified — Auto-clicking Submit..."
      });

      const delayMs = eventType === "enter" || eventType === "change" || eventType === "blur" ? 180 : 850;
      settleTimer = setTimeout(() => {
        triggerAutoResume(false);
      }, delayMs);
    };

    const onInput = () => evaluateProgress("input");
    const onChange = () => evaluateProgress("change");
    const onFocusOut = () => evaluateProgress("blur");
    const onKeyDown = (e) => {
      if (e.key === "Enter" && e.target?.tagName !== "TEXTAREA") {
        const allReady = targets.every(isSingleTargetResolved);
        if (allReady && autoSubmitOnResolve) {
          e.preventDefault();
          evaluateProgress("enter");
        }
      }
    };

    // ARIA radios and Yes/No pill buttons change on click without input/change events.
    // Re-check shortly after, once the page has updated aria-checked / selected state.
    let clickTimer = null;
    const onClick = (e) => {
      if (e.target?.closest?.("#jobify-assist-callout, #jobify-copilot-host")) return;
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => evaluateProgress("change"), 150);
    };

    document.addEventListener("input", onInput, true);
    document.addEventListener("change", onChange, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("click", onClick, true);

    renderHumanAssistCallout({
      primaryTarget: primary,
      remainingCount: targets.length,
      resolved: false,
      autoSubmit: autoSubmitOnResolve,
      onFocusClick: () => focusAndScrollTargetControl(primary),
      onSubmitNow: () => triggerAutoResume(true)
    });

    const cleanup = () => {
      if (settleTimer) clearTimeout(settleTimer);
      if (clickTimer) clearTimeout(clickTimer);
      if (reportTimer) clearTimeout(reportTimer);
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("change", onChange, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onClick, true);
    };

    window.__JOBIFY_HUMAN_ASSIST_WATCHER__ = {
      applicationId,
      initialSnapshot,
      cleanup,
      submitNow: () => triggerAutoResume(true)
    };

    return {
      ok: true,
      armed: true,
      count: targets.length,
      primaryLabel: primary.label,
      primaryError: primary.errorMessage,
      fields: targets.map((t) => ({
        label: t.label,
        errorMessage: t.errorMessage,
        kind: t.kind,
        id: t.el.id || t.el.name || "",
        ...describeAssistTarget(t)
      }))
    };
  }

  // Self-contained per-frame entrypoint invoked by service_worker RUN_TAB_AUTOFILL across all frames (top + embedded ATS iframes)
  async function runFrameAutofill(options = {}) {
    let stateResp = null;
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.id) {
        stateResp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATE" });
      }
    } catch (err) {
  noteIgnoredError("adapters:runFrameAutofill", err);
}
    const state = stateResp?.state;
    if (!state) return { filledCount: 0, filledFieldsLog: [] };

    const hasFileInputs = collectAccessibleSameOriginDocs(document).some((d) =>
      queryAllDeep(d, "input[type='file']").some(isActionableFileInput)
    );
    let resumePdfPayload = options.resumePdfPayload?.base64 ? options.resumePdfPayload : null;
    if (!resumePdfPayload && (hasFileInputs || Boolean(options.resumeChoice)) && state.settings?.autoAttachResumePdf !== false) {
      const selectedResumeId = options.resumeChoice || state.settings?.defaultResumeVariant || "one_page";
      const frameCompany = (options.topJobMeta || extractJobMetadata(document))?.company || "";
      try {
        if (typeof chrome !== "undefined" && chrome.runtime?.id) {
          const pdfResp = await chrome.runtime.sendMessage({
            type: "GET_RESUME_PDF_BYTES",
            payload: { variantOrId: selectedResumeId, company: frameCompany }
          });
          if (pdfResp?.ok) resumePdfPayload = pdfResp;
        }
      } catch (err) {
  noteIgnoredError("adapters:frameCompany", err);
}
    }

    const latestCl =
      options.coverLetterRecord ||
      (options.onlyMatchingCoverLetter
        ? (state.coverLetters || []).find((c) => c.url && location.href.startsWith(c.url.split("?")[0]))
        : (state.coverLetters || [])[0]) ||
      null;

    const coverLetterPdfPayload =
      options.coverLetterPdfPayload ||
      (hasFileInputs && latestCl?.pdfBase64 ? { fileName: latestCl.fileName, base64: latestCl.pdfBase64 } : null);

    return runFullAutofill({
      profile: state.profile,
      credentials: state.credentials,
      savedAnswers: state.savedAnswers || [],
      resumePdfPayload,
      coverLetterPdfPayload,
      coverLetterText: options.coverLetterText || latestCl?.coverLetter || "",
      fillOpenEndedWithAI: options.fillOpenEndedWithAI !== false,
      forceOverwrite: Boolean(options.forceOverwrite),
      sequentialOneByOne: Boolean(options.sequentialOneByOne),
      onlyNeededCleanMode: Boolean(options.onlyNeededCleanMode),
      includeAllUnresolvedOpenEnded: Boolean(options.includeAllUnresolvedOpenEnded),
      skipApplyGate: Boolean(options.skipApplyGate),
      jobMeta: options.topJobMeta || null
    });
  }

  window.__JOBIFY_ADAPTERS__ = {
    detectATSPlatform,
    formatCompanyResumeFileName,
    extractCompensationFromJob,
    extractJobMetadata,
    isFieldRequired,
    classifyWorkAuthorizationQuestion,
    resolveBinaryYesNoFallback,
    isHumanOnlyField,
    isBlockedCompanyOrProfileLink,
    resolveDesiredValueForField,
    resolveDesiredValueForLabel,
    setNativeValue,
    clickCheckboxOrRadioReliably,
    getChoiceOptionLabel,
    getFieldContext,
    getFieldLabelText,
    findOpenEndedFields,
    extractFormFieldsInventory,
    collectLiveFormDiagnostics,
    attachBase64PdfToInput,
    detectResumeAttachmentState,
    savedAnswerMatches,
    isLegalQuestion,
    answerScope,
    consentScope,
    consentKey,
    selectResumeFileInputs,
    autofillPortalAuth,
    performAutonomousAuth,
    findGuestOrSkipAuthButton,
    findEmailAuthChoiceButton,
    findSsoProviderChoiceButton,
    isOAuthProviderScreen,
    isPasswordTrustedHere,
    detectGdprConsentRequirement,
    detectUnconfirmedConsentItems,
    setConsentConfirmations,
    resolveIdentityChoice,
    findMatchingOptionElement,
    getIgnoredErrors: () => [...ignoredErrors],
    collectAccessibleSameOriginDocs,
    isValidExtractedCompany,
    getUnresolvedYesNoQuestions,
    clearUnresolvedYesNoQuestions,
    performOAuthProviderStep,
    detectEmailVerificationBanner,
    detectOtpChallenge,
    fillOtpChallengeAndSubmit,
    findApplyModalChoiceButton,
    clickApplyEntryButton,
    findWizardButtons,
    clickWizardNextOrSubmit,
    detectSubmissionConfirmation,
    detectFormValidationErrors,
    detectHardBlockerChallenge,
    healFormValidationErrors,
    clearHumanAssistHighlights,
    locateAndHighlightActionableErrorFields,
    armHumanAssistAutoSubmitWatcher,
    avatureJobDetailUrl,
    parseAvatureJobDetail,
    fetchAvatureJobDetail,
    describeAssistTargets,
    applyAssistAnswers,
    submitAssistNow,
    checkboxGroupOf,
    inspectAutonomousScreenState,
    ensureApplicationFormOpen,
    runFullAutofill,
    runFrameAutofill,
    requestStop
  };
})();
