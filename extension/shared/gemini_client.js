import { noteIgnoredError } from "./diagnostics.js";
// Jobify Gemini AI Engine
// Supports Gemini 3.x models with Smart Quota Fallback and verified tailoring integration.

import { analyzeJobKeywords } from "./ats_analyzer.js";
import {
  runVerifiedTailoringPipeline,
  generateVerifiedCoverLetter,
  answerVerifiedApplicationQuestion,
  loadLocalEvidenceBank,
  resolveRuntimeEvidenceBank
} from "./verified_tailor.js";

const GLA_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const modelCooldownUntil = new Map();
const geminiResponseCache = new Map();
let preferCompanionRelayUntil = 0;

function makeCacheKey(prompt, systemInstruction, jsonMode) {
  const raw = `${jsonMode ? "J" : "T"}|${String(systemInstruction || "").slice(0, 120)}|${String(prompt || "")}`;
  let h1 = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h1 ^= raw.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return `${raw.length}_${(h1 >>> 0).toString(36)}_${raw.slice(0, 48)}_${raw.slice(-48)}`;
}

function normalizeModelName(m) {
  return String(m || "gemini-3.5-flash").replace(/^models\//, "");
}

function supportsZeroThinkingBudget(model) {
  return /^gemini-3(\.\d+)?-flash(-preview)?$/i.test(model) && !/lite|pro|image|tts/i.test(model);
}

function buildCandidateChain(requestedModel, settings) {
  const rawReq = normalizeModelName(requestedModel || settings?.primaryModel || "gemini-3.5-flash");
  const fastVerifiedOrder = [
    "gemini-3.5-flash",
    "gemini-3-flash-preview",
    "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite"
  ];
  if (settings?.enableSmartFallback === false) {
    return /^gemini-(1\.5|2\.)/i.test(rawReq) ? ["gemini-3.5-flash"] : [rawReq];
  }
  const ordered = /^gemini-(1\.5|2\.)/i.test(rawReq)
    ? fastVerifiedOrder
    : [rawReq, ...fastVerifiedOrder];
  const unique = [...new Set(ordered)];
  const now = Date.now();
  const healthy = unique.filter((m) => (modelCooldownUntil.get(m) || 0) <= now);
  if (healthy.length > 0) return healthy;
  return [...unique].sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0));
}

function buildModelRequestBody({ prompt, systemInstruction, jsonMode, temperature, maxOutputTokens, model }) {
  const generationConfig = {
    temperature,
    maxOutputTokens
  };
  if (jsonMode) {
    generationConfig.responseMimeType = "application/json";
  }
  if (supportsZeroThinkingBudget(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig
  };
  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }
  return body;
}

async function tryCompanionRelay({ companionUrl, apiKey, chain, baseReqBody, errors, rawRequested, timeoutMs, jsonMode = false }) {
  try {
    const relayResp = await fetch(`${companionUrl}/api/gemini-generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey,
        models: chain,
        requestBody: baseReqBody,
        timeoutSeconds: Math.max(8, Math.ceil((Number(timeoutMs) || 12000) / 1000))
      })
    });
    if (relayResp.ok) {
      const relayData = await relayResp.json();
      if (relayData?.ok && relayData.text) {
        if (jsonMode) {
          parseJsonResponse(relayData.text);
        }
        const reqName = rawRequested || chain[0];
        return {
          text: relayData.text,
          modelUsed: relayData.modelUsed,
          requestedModel: reqName,
          fellBack: relayData.modelUsed !== reqName,
          fallbackTrace: errors
        };
      }
    }
  } catch (err) {
  noteIgnoredError("gemini:tryCompanionRelay", err);
}
  return null;
}

export async function callGemini({
  prompt,
  systemInstruction = "",
  requestedModel = null,
  jsonMode = false,
  temperature = 0.35,
  maxOutputTokens = 4096,
  timeoutMs = 5800,
  settings = {}
}) {
  const cacheKey = makeCacheKey(prompt, systemInstruction, jsonMode);
  const cached = geminiResponseCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 15 * 60 * 1000) {
    return cached.value;
  }

  const apiKey = (settings?.geminiApiKey || "").trim();
  if (!apiKey) {
    throw new Error("Missing Gemini API Key in Jobify Settings.");
  }

  const rawRequested = normalizeModelName(requestedModel || settings?.primaryModel || "gemini-3.5-flash");
  const chain = buildCandidateChain(requestedModel, settings);
  const errors = [];
  const companionUrl = settings?.companionServerUrl || "http://127.0.0.1:18765";
  const baseRelayBody = buildModelRequestBody({
    prompt,
    systemInstruction,
    jsonMode,
    temperature,
    maxOutputTokens,
    model: "gemini-3.5-flash"
  });

  if (Date.now() < preferCompanionRelayUntil) {
    const fastRelay = await tryCompanionRelay({
      companionUrl,
      apiKey,
      chain,
      baseReqBody: baseRelayBody,
      errors,
      rawRequested,
      timeoutMs,
      jsonMode
    });
    if (fastRelay) {
      geminiResponseCache.set(cacheKey, { ts: Date.now(), value: fastRelay });
      return fastRelay;
    }
    preferCompanionRelayUntil = 0;
  }

  for (const model of chain) {
    const url = `${GLA_BASE}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = buildModelRequestBody({
      prompt,
      systemInstruction,
      jsonMode,
      temperature,
      maxOutputTokens,
      model
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!resp.ok) {
        const errPayload = await resp.json().catch(() => ({}));
        const msg = errPayload?.error?.message || `HTTP ${resp.status}`;
        errors.push(`${model}: [${resp.status}] ${msg.slice(0, 120)}`);
        if (resp.status === 429 || resp.status === 404 || resp.status === 503) {
          modelCooldownUntil.set(model, Date.now() + (resp.status === 404 ? 300000 : 120000));
          continue;
        }
        throw new Error(`${model} error (${resp.status}): ${msg}`);
      }

      const data = await resp.json();
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .filter((p) => !p.thought)
        .map((p) => p.text || "")
        .join("")
        .trim();

      if (!text) {
        errors.push(`${model}: Empty response`);
        modelCooldownUntil.set(model, Date.now() + 45000);
        continue;
      }

      if (jsonMode) {
        try {
          parseJsonResponse(text);
        } catch (jsonErr) {
          errors.push(`${model}: Invalid JSON (${String(jsonErr?.message || "").slice(0, 80)})`);
          modelCooldownUntil.set(model, Date.now() + 20000);
          continue;
        }
      }

      const out = {
        text,
        modelUsed: model,
        requestedModel: rawRequested,
        fellBack: model !== rawRequested,
        fallbackTrace: errors
      };
      geminiResponseCache.set(cacheKey, { ts: Date.now(), value: out });
      return out;
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err?.name === "AbortError";
      errors.push(`${model}: ${isTimeout ? "Timeout" : err.message}`);
      modelCooldownUntil.set(model, Date.now() + (isTimeout ? 60000 : 30000));
      // If browser fetch failed immediately due to network/proxy (not model timeout), try Companion relay first
      if (!isTimeout) {
        const relayOut = await tryCompanionRelay({
          companionUrl,
          apiKey,
          chain,
          baseReqBody: baseRelayBody,
          errors,
          rawRequested,
          timeoutMs,
          jsonMode
        });
        if (relayOut) {
          preferCompanionRelayUntil = Date.now() + 5 * 60 * 1000;
          geminiResponseCache.set(cacheKey, { ts: Date.now(), value: relayOut });
          return relayOut;
        }
      }
      continue;
    }
  }

  throw new Error(`All Gemini models failed. Trace: ${errors.join(" | ")}`);
}

function parseJsonResponse(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (firstErr) {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned
        .slice(firstBrace, lastBrace + 1)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " ")
        .replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(sliced);
    }
    throw firstErr;
  }
}

export function cleanPostingJobTitle(rawTitle) {
  const base = String(rawTitle || "AI Engineer")
    .replace(/\s*\((req|job|id|jr|#).*?\)/gi, "")
    .replace(/\s*[-–|•]\s*(remote|hybrid|onsite|on-site|san francisco.*|new york.*|santa clara.*|mountain view.*|seattle.*|united states.*|us\b.*)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return base || "AI Engineer";
}

/**
 * Verified resume tailoring entry point. Never produces an unverified or fallback deterministic resume.
 */
export async function tailorResumeWithGemini(jobMeta, profile, _missingKeywords = [], settings = {}, preferredModel = null, extraOptions = {}) {
  const evidenceBank = extraOptions.evidenceBank || (await loadLocalEvidenceBank());
  const state = {
    profile,
    settings,
    applications: extraOptions.applications || []
  };
  const result = await runVerifiedTailoringPipeline(jobMeta, state, {
    ...extraOptions,
    evidenceBank,
    preferredModel,
    callGeminiFn: extraOptions.callGeminiFn || callGemini
  });
  if (!result.ok || result.decision !== "ready") {
    const err = new Error(result.detail || `Tailoring held (${result.holdReason || "verification_failed"})`);
    err.holdReason = result.holdReason;
    err.isTruthFailure = result.isTruthFailure;
    err.auditRecord = result.auditRecord;
    throw err;
  }
  return result;
}

export async function generateCoverLetterWithGemini(jobMeta, profile, tone = "Concise & Technical", settings = {}, extraOptions = {}) {
  const rawBank = extraOptions.evidenceBank || (await loadLocalEvidenceBank());
  const evidenceBank = resolveRuntimeEvidenceBank(rawBank, { profile, settings });
  const res = await generateVerifiedCoverLetter({
    jobMeta,
    evidenceBank,
    settings,
    tone,
    callGeminiFn: extraOptions.callGeminiFn || callGemini
  });
  if (!res.ok) {
    const err = new Error(res.detail || "Cover letter failed verification");
    err.holdReason = res.holdReason;
    err.isTruthFailure = res.isTruthFailure;
    throw err;
  }
  return res;
}

export async function answerApplicationQuestionWithGemini(questionCtx, jobMeta, profile, savedAnswers = [], settings = {}, extraOptions = {}) {
  const rawBank = extraOptions.evidenceBank || (await loadLocalEvidenceBank());
  const evidenceBank = resolveRuntimeEvidenceBank(rawBank, { profile, settings });
  const res = await answerVerifiedApplicationQuestion({
    questionCtx,
    jobMeta,
    eligibility: extraOptions.eligibility || null,
    evidenceBank,
    savedAnswers,
    settings,
    callGeminiFn: extraOptions.callGeminiFn || callGemini
  });
  if (!res.ok) {
    const err = new Error(res.detail || "Screening answer could not be verified");
    err.holdReason = res.holdReason;
    err.isTruthFailure = res.isTruthFailure;
    throw err;
  }
  return res;
}

export async function generateNetworkOutreachWithGemini(company, role, jobUrl, profile, settings = {}) {
  const systemInstruction = "Generate concise, factual engineer-to-engineer referral outreach messages. Return strictly valid JSON.";
  const curTitle = profile?.personal?.currentTitle || "Software Developer";
  const curComp = profile?.personal?.currentCompany || "GlobalLogic (Client: Google)";
  const prompt = `Target Company: ${company}
Target Role: ${role}
Job Link: ${jobUrl || "(attached)"}
Candidate: ${profile?.personal?.fullName || "Candidate"} — ${curTitle} at ${curComp}, M.S. CS from Clark University. Built 13 sandboxed AI eval apps, 48-persona synthetic data pipelines across 9 cloud services, ranked #1 of 11 in platform throughput. About 3 years software experience (2 in LLM evaluation). Never use Senior titles or Google as employer.

Return JSON with:
{
  "linkedinNote": "Under 280 characters warm LinkedIn connection request note",
  "referralDm": "Short 70-100 word follow-up DM / email asking for quick perspective or referral",
  "recruiterNote": "Short 60-90 word direct note to technical recruiter at ${company}"
}`;

  try {
    const res = await callGemini({
      prompt,
      systemInstruction,
      requestedModel: settings?.primaryModel || "gemini-3.5-flash",
      jsonMode: true,
      temperature: 0.4,
      maxOutputTokens: 1000,
      timeoutMs: 7500,
      settings
    });

    return {
      outreach: parseJsonResponse(res.text),
      modelUsed: res.modelUsed
    };
  } catch (err) {
    if (!settings?.geminiApiKey) throw err;
    return {
      outreach: {
        linkedinNote: `Hi! I am a ${curTitle} at ${curComp} working on LLM evaluation and browser agent sandboxes. Would love to connect regarding the ${role} role at ${company}.`,
        referralDm: `Hi — thanks for connecting! I am applying for the ${role} role at ${company} (${jobUrl || "career portal"}). Over about 3 years of engineering experience (2 in LLM evaluation), I built 13 full-stack browser-agent evaluation sandboxes and a 48-persona synthetic data pipeline across 9 cloud services. Would you be open to sharing a quick perspective or referral?`,
        recruiterNote: `Hi — I applied for the ${role} role at ${company}. I am a ${curTitle} at ${curComp} with about 3 years of experience (ranked #1 of 11 engineers in platform throughput across 2,000+ batches). Happy to share my 1-page resume.`
      },
      modelUsed: "deterministic-outreach-fallback"
    };
  }
}

export async function diagnoseFormErrorsWithGemini(
  diagnostics = {},
  jobMeta = {},
  profile = {},
  savedAnswers = [],
  settings = {}
) {
  const rawFields = Array.isArray(diagnostics?.fields) ? diagnostics.fields.slice(0, 24) : [];
  const fields = rawFields.filter((f) => {
    if (f.flaggedInvalid || f.errorMessage || f.required) return true;
    const lblText = `${f.label || ""} ${f.helperText || ""}`;
    if (/\boptional\b|\(optional\)|additional\s*(information|comments|notes|context)|anything\s*else/i.test(lblText)) {
      return false;
    }
    return true;
  });
  const pageErrors = Array.isArray(diagnostics?.pageErrors) ? diagnostics.pageErrors.slice(0, 12) : [];
  if (fields.length === 0 && pageErrors.length === 0) {
    return {
      diagnosis: { analysisSummary: "No unresolved fields or validation errors detected.", repairs: [] },
      modelUsed: "none"
    };
  }

  const p = profile?.personal || {};
  const eeo = profile?.workAuthAndEEO || {};
  const workAuthConfirmed = eeo.workAuthConfirmed === true;

  const buildDeterministicFallback = () => {
    const repairs = [];
    for (const f of fields) {
      const lbl = `${f.label || ""} ${f.helperText || ""} ${f.placeholder || ""}`.toLowerCase();
      const fieldErr = String(f.errorMessage || "").toLowerCase();
      const err = `${fieldErr} ${pageErrors.join(" ")}`.toLowerCase();
      const opts = Array.isArray(f.options) ? f.options.filter(Boolean) : [];
      const cur = String(f.currentValue || "").trim();

      if (f.kind === "checkbox") {
        if (!/do\s*not\s*(contact|sell|share)|opt[- ]?out|unsubscribe/i.test(lbl)) {
          repairs.push({ refId: f.refId, action: "check", value: "true", reason: "Required consent/acknowledgement" });
        }
        continue;
      }

      if (opts.length > 0 && ["select", "combobox", "radio_group", "checkbox_group", "button_group"].includes(f.kind)) {
        let pick = null;
        if (/sponsor|visa.*future|require.*visa|authorized|legally\s+eligible|right\s+to\s+work/i.test(lbl)) {
          if (workAuthConfirmed) {
            pick = /sponsor|visa/i.test(lbl)
              ? opts.find((o) => new RegExp(`^${eeo.requireSponsorship || "Yes"}\\b`, "i").test(o)) || null
              : opts.find((o) => new RegExp(`^${eeo.authorizedUS || "Yes"}\\b`, "i").test(o)) || null;
          }
        } else if (/relocat|hybrid|onsite|in[- ]person|commute/i.test(lbl)) {
          pick = opts.find((o) => /^yes\b|hybrid|remote|flexible|open/i.test(o)) || null;
        } else if (/clearance|export\s*control|previously\s+worked|former\s+employee|non[- ]?compete|related\s+to/i.test(lbl)) {
          pick = opts.find((o) => /^no\b/i.test(o)) || null;
        } else if (/gender|sex\b/i.test(lbl)) {
          pick = opts.find((o) => /\bmale\b|\bman\b/i.test(o)) || null;
        } else if (/hispanic|latino/i.test(lbl)) {
          pick = opts.find((o) => /^no\b/i.test(o)) || null;
        } else if (/race|ethnic/i.test(lbl)) {
          pick = opts.find((o) => /asian/i.test(o)) || null;
        } else if (/veteran/i.test(lbl)) {
          pick = opts.find((o) => /not\s+a\s+(protected\s+)?veteran|^no\b/i.test(o)) || null;
        } else if (/disabilit/i.test(lbl)) {
          pick = opts.find((o) => /^no\b|do\s+not\s+have/i.test(o)) || null;
        } else if (/hear\s+about|source/i.test(lbl)) {
          pick = opts.find((o) => /linkedin|company\s+website|job\s+board/i.test(o)) || null;
        }
        if (pick) {
          repairs.push({
            refId: f.refId,
            action: f.kind === "select" || f.kind === "combobox" ? "select_option" : "click_choice",
            value: pick,
            reason: "Matched verified option from available list"
          });
        }
        continue;
      }

      if (/phone|mobile|tel/i.test(lbl)) {
        const digitsOnly = p.phoneDigits || "";
        if (digitsOnly) {
          const val =
            /10\s*digit|digits?\s*only|no\s*(spaces|dashes|parentheses|symbols)/i.test(err) || cur.startsWith("+")
              ? digitsOnly
              : `+1${digitsOnly}`;
          repairs.push({ refId: f.refId, action: "fill_text", value: val, reason: "Normalized phone format" });
        }
        continue;
      }

      if (/salary|compensation|pay|remuneration/i.test(lbl) || /leading\s*\$|format\s+currency/i.test(fieldErr)) {
        const num = Number(jobMeta?.compensation?.midpoint || jobMeta?.compensation?.targetAnnual || eeo?.desiredSalaryTarget || 120000);
        const val = /leading\s*\$|with\s*\$|format\s+currency/i.test(err) ? `$${num.toLocaleString("en-US")}` : String(num);
        repairs.push({ refId: f.refId, action: "fill_text", value: val, reason: "Repaired compensation format" });
        continue;
      }

      if (f.inputType === "number" || /years?.*experience|how\s+many\s+years/i.test(lbl)) {
        repairs.push({
          refId: f.refId,
          action: "fill_text",
          value: String(p.yearsOfExperienceInt || "3"),
          reason: "Numeric years of experience"
        });
        continue;
      }

      if (f.inputType === "url" || /linkedin|github|portfolio|website|url|link/i.test(lbl)) {
        const link = /github/i.test(lbl)
          ? p.github || ""
          : /portfolio|website/i.test(lbl)
            ? p.portfolio || p.github || ""
            : p.linkedin || "";
        if (link) {
          repairs.push({ refId: f.refId, action: "fill_text", value: link, reason: "Valid HTTPS profile URL" });
        }
        continue;
      }

      if (["text", "textarea", ""].includes(f.kind || "") && !cur) {
        for (const sa of savedAnswers || []) {
          if (!sa?.questionPattern || !sa?.answer) continue;
          try {
            if (new RegExp(sa.questionPattern, "i").test(lbl)) {
              repairs.push({
                refId: f.refId,
                action: "fill_text",
                value: sa.answer,
                reason: `Matched verified saved answer (${sa.questionLabel || sa.id})`
              });
              break;
            }
          } catch (err) {
  noteIgnoredError("gemini:buildDeterministicFallback", err);
}
        }
      }
    }
    return {
      analysisSummary: pageErrors[0] || `Repaired ${repairs.length} verifiable form field(s).`,
      repairs
    };
  };

  const systemInstruction = `You are Jobify Form Error Analyzer.
1. Diagnose why currentValue failed validation or which required verified field is missing.
2. Ground all facts strictly in the CANDIDATE PROFILE (GlobalLogic (Client: Google), Software Developer, about 3 years total experience / 2 in LLM evaluation). Never claim Senior titles, 3.5+ years, or unconfirmed skills.
3. If a field asks an unknown question or unconfirmed work authorization, omit it from repairs so it stays blank for user review.
4. Return ONLY valid JSON.`;

  const prompt = `TARGET JOB: ${jobMeta?.title || "Engineer"} at ${jobMeta?.company || "Company"}
VISIBLE PAGE ERRORS: ${JSON.stringify(pageErrors)}
UNRESOLVED FIELDS: ${JSON.stringify(fields)}
CANDIDATE PROFILE: ${JSON.stringify({ personal: p, workAuthAndEEO: eeo, education: profile?.education?.[0] || {} })}
Return JSON: { "analysisSummary": "...", "repairs": [{ "refId": "...", "action": "fill_text|select_option|click_choice|check", "value": "...", "reason": "..." }] }`;

  const fallbackDiag = buildDeterministicFallback();
  try {
    const res = await callGemini({
      prompt,
      systemInstruction,
      requestedModel: settings?.primaryModel || "gemini-3.5-flash",
      jsonMode: true,
      temperature: 0.15,
      maxOutputTokens: 3000,
      timeoutMs: 7500,
      settings
    });
    const parsed = parseJsonResponse(res.text);
    if (parsed && Array.isArray(parsed.repairs) && parsed.repairs.length > 0) {
      const byRef = new Map();
      for (const r of fallbackDiag.repairs) {
        if (r?.refId) byRef.set(r.refId, r);
      }
      for (const r of parsed.repairs) {
        if (!r?.refId) continue;
        const val = String(r.value ?? "").trim();
        if (/\b(senior|3\.5\+|5\+)\b/i.test(val)) continue;
        byRef.set(r.refId, { ...r, value: val });
      }
      return {
        diagnosis: {
          analysisSummary: String(parsed.analysisSummary || fallbackDiag.analysisSummary),
          repairs: Array.from(byRef.values())
        },
        modelUsed: res.modelUsed
      };
    }
  } catch (err) {
  noteIgnoredError("gemini:module", err);
}

  return {
    diagnosis: fallbackDiag,
    modelUsed: "deterministic-doctor-fallback"
  };
}

export async function generateInterviewPrepWithGemini(jobMeta = {}, profile = {}, settings = {}) {
  const comp = String(jobMeta?.company || "Target Company").trim();
  const role = String(jobMeta?.title || "AI Engineer").trim();
  const jdText = String(jobMeta?.description || "").slice(0, 6500);
  const kwScan = analyzeJobKeywords(jdText, profile);
  const topKws = [
    ...(kwScan.matched || []).map((k) => k.keyword),
    ...(kwScan.missing || []).map((k) => k.keyword)
  ].slice(0, 8);

  const buildFallbackPrep = () => ({
    company: comp,
    role,
    elevatorPitch: `I'm ${profile?.personal?.fullName || "Raviteja Velanati"}, a Software Developer at GlobalLogic (Client: Google) working on Responsible AI and Novel AI Testing. Over about 3 years of software experience (2 in LLM evaluation), I built 13 full-stack sandboxed web apps for browser AI agents, a 48-persona synthetic data pipeline across 9 cloud services with 100% QA accuracy, and ranked #1 of 11 engineers across 2,000+ batches while cutting sandbox startup latency by 70%.`,
    technicalQuestions: [
      {
        question: `How would you design a deterministic evaluation harness and sandbox environment for ${comp}'s ${role} workflows?`,
        keyPoints: "Walk through your 13 full-stack TypeScript/Angular sandboxed web apps, warm-pool Docker/Kubernetes orchestration (70% faster initialization), Playwright login automation, and telemetry dashboards cutting diagnosis time by about 60%."
      },
      {
        question: "How do you guarantee data quality, schema fidelity, and numerical accuracy across multi-service synthetic data pipelines?",
        keyPoints: "Detail your 48-persona synthetic seeding pipeline spanning 9 cloud services backed by an automated Python Data Integrity QA suite enforcing 100% post-injection numerical accuracy."
      },
      {
        question: "How did you achieve a 10x speedup on the multi-language video segmentation pipeline?",
        keyPoints: "Explain refactoring the Python media slicing engine across 18 workflows to convert 1,800+ recordings into 40,000+ two-minute clips across 8 languages, stored in Google Cloud Storage."
      },
      {
        question: `Deep dive into ${topKws.slice(0, 4).join(", ") || "Python, TypeScript, Kubernetes, and LLM evaluation"} trade-offs in production.`,
        keyPoints: "Connect confirmed tools directly to low-latency Python/C++ LLM serving backends, 19 Side-by-Side (SxS) evaluation plugins in textproto, and CI/CD promptfoo analyzers."
      }
    ],
    behavioralStories: [
      {
        competency: "High-Throughput Execution (#1 of 11 Engineers)",
        starSummary: "Situation: 460+ multi-stage evaluation workflows needed throughput scaling. Action: Owned Python ingestion, extraction, and deduplication scripts plus 19 SxS plugins. Result: Ranked #1 of 11 developers across 2,000+ batches and 55 P0 requests with zero queue backlog."
      },
      {
        competency: "Unblocking Data-Injection Bottlenecks",
        starSummary: "Situation: Bulk data extraction stalled across dependent teams. Action: Re-engineered bulk extraction and mail-flow ingestion pipelines with diagnostic logging. Result: Resolved the blocker in 10 days and unblocked 3+ engineering teams."
      },
      {
        competency: "Adversarial Evaluation & Telemetry",
        starSummary: "Situation: Multi-turn agents failed silently on complex flows. Action: Built 13 sandboxed web apps, React/Node.js telemetry dashboards, and quantitative adversarial scoring. Result: Cut diagnosis time by about 60% and caught 40+ edge cases in Gemini models before deployment."
      }
    ],
    questionsToAsk: [
      `What are the biggest bottlenecks today in ${comp}'s evaluation, reliability, or deployment loop for ${role}?`,
      "How does the team balance rapid model iteration with deterministic regression testing?",
      "What does strong 90-day engineering execution look like for someone joining this team?"
    ]
  });

  const systemInstruction = `You are an Engineering Interview Coach preparing ${profile?.personal?.fullName || "the candidate"} for a ${role} interview at ${comp}. Ground every answer strictly in verified facts: Software Developer at GlobalLogic (Client: Google), about 3 years experience (2 in LLM evaluation), 13 sandboxed web apps, 48-persona synthetic pipelines across 9 cloud services with 100% QA accuracy, #1 of 11 throughput across 2,000+ batches, 19 SxS plugins, 70% faster Docker/K8s warm-pool sandboxes, about 60% faster diagnosis, 10x video segmentation speedup; MassDigi Game Developer; Wipro Intern; Clark University M.S. CS. Never use Senior titles or claim 3.5+ years. Return strictly valid JSON.`;

  const prompt = `Target Company: ${comp}
Target Role: ${role}
Key Detected Stack: ${topKws.join(", ") || "Python, TypeScript, React, Kubernetes, LLM Evaluation"}
Job Description:
${jdText || `${role} at ${comp}`}

Return JSON with this exact schema:
{
  "elevatorPitch": "Crisp 65-90 word first-person 30-second intro tailored to ${comp} and ${role}",
  "technicalQuestions": [
    { "question": "Role-specific technical/system-design question", "keyPoints": "Concrete grounded talking points" }
  ],
  "behavioralStories": [
    { "competency": "Core engineering trait", "starSummary": "Concise STAR story with verified metrics" }
  ],
  "questionsToAsk": ["3 sharp engineering questions to ask the interviewer at ${comp}"]
}`;

  try {
    const res = await callGemini({
      prompt,
      systemInstruction,
      requestedModel: settings?.primaryModel || "gemini-3.5-flash",
      jsonMode: true,
      temperature: 0.35,
      maxOutputTokens: 2500,
      timeoutMs: 9500,
      settings
    });
    const parsed = parseJsonResponse(res.text);
    const fb = buildFallbackPrep();
    return {
      prep: {
        company: comp,
        role,
        elevatorPitch: String(parsed?.elevatorPitch || fb.elevatorPitch).trim(),
        technicalQuestions:
          Array.isArray(parsed?.technicalQuestions) && parsed.technicalQuestions.length >= 2
            ? parsed.technicalQuestions.slice(0, 5)
            : fb.technicalQuestions,
        behavioralStories:
          Array.isArray(parsed?.behavioralStories) && parsed.behavioralStories.length >= 2
            ? parsed.behavioralStories.slice(0, 4)
            : fb.behavioralStories,
        questionsToAsk:
          Array.isArray(parsed?.questionsToAsk) && parsed.questionsToAsk.length >= 2
            ? parsed.questionsToAsk.slice(0, 4)
            : fb.questionsToAsk
      },
      modelUsed: res.modelUsed
    };
  } catch (_) {
    return { prep: buildFallbackPrep(), modelUsed: "deterministic-interview-prep" };
  }
}
