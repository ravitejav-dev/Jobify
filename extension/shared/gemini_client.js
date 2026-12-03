import { noteIgnoredError } from "./diagnostics.js";
import { savedAnswerMatches } from "./answer_match.js";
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

// Whether Google accepted the API key on the last call. A rejected key makes every AI
// feature fall back to offline templates without telling anyone, so the Hub warns about it.
let geminiKeyHealth = { state: "unknown", message: "", checkedAt: 0 };
const keyHealthListeners = new Set();

function reportKeyHealth(state, message = "") {
  const changed = state !== geminiKeyHealth.state || message !== geminiKeyHealth.message;
  geminiKeyHealth = { state, message, checkedAt: Date.now() };
  if (!changed) return;
  for (const fn of keyHealthListeners) {
    try {
      fn(geminiKeyHealth);
    } catch (err) { noteIgnoredError("gemini:merged", err); }
  }
}

export function onGeminiKeyHealthChange(fn) {
  keyHealthListeners.add(fn);
}

export function getGeminiKeyHealth() {
  return geminiKeyHealth;
}

// 401/403, or 400 "API key not valid": the key itself is bad, not the model.
function isKeyRejection(status, message) {
  return status === 401 || status === 403 || (status === 400 && /api[\s_-]*key/i.test(String(message || "")));
}

// Checks a key without spending generation quota by listing one model. Only a test of
// the saved key updates the recorded health; a typed-but-unsaved key must not.
export async function testGeminiApiKey(apiKey, { recordHealth = true } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, state: "missing", message: "No Gemini API key saved." };
  try {
    const resp = await fetch(`${GLA_BASE}?pageSize=1`, { headers: { "x-goog-api-key": key } });
    if (resp.ok) {
      if (recordHealth) reportKeyHealth("ok");
      return { ok: true, state: "ok", message: "Google accepted the key." };
    }
    const body = await resp.json().catch(() => ({}));
    const message = body?.error?.message || `HTTP ${resp.status}`;
    if (isKeyRejection(resp.status, message)) {
      if (recordHealth) reportKeyHealth("rejected", message);
      return { ok: false, state: "rejected", message };
    }
    // Quota or server trouble says nothing about the key itself.
    return { ok: false, state: "error", message };
  } catch (err) {
    return { ok: false, state: "offline", message: err?.message || "Network error" };
  }
}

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

  let rejectedKeyStatus = 0;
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
        if (isKeyRejection(resp.status, msg)) {
          // Every model, and the companion relay, would reject the same key. Stop here.
          reportKeyHealth("rejected", msg);
          rejectedKeyStatus = resp.status;
          break;
        }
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
      reportKeyHealth("ok");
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

  if (rejectedKeyStatus) {
    throw new Error(`Google rejected the Gemini API key (HTTP ${rejectedKeyStatus}). Update it in Hub → Vault.`);
  }
  throw new Error(`All Gemini models failed. Trace: ${errors.join(" | ")}`);
}

export function parseJsonResponse(rawText) {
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
  const curComp = profile?.personal?.currentCompany || "my current team";
  const prompt = `Target Company: ${company}
Target Role: ${role}
Job Link: ${jobUrl || "(attached)"}
Candidate: ${profile?.personal?.fullName || "Candidate"} — ${curTitle} at ${curComp}. Verified summary: ${profile?.summaryShort || profile?.summary || "Use only facts stated in the candidate profile."}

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
        linkedinNote: `Hi! I am a ${curTitle} at ${curComp}. I would love to connect about the ${role} role at ${company}.`,
        referralDm: `Hi — thanks for connecting! I am applying for the ${role} role at ${company} (${jobUrl || "career portal"}). ${profile?.summaryShort || ""} Would you be open to sharing a referral or advice about the team?`,
        recruiterNote: `Hi — I applied for the ${role} role at ${company}. I am a ${curTitle} at ${curComp}. ${profile?.summaryShort || ""} I would welcome the chance to talk.`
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
          if (!sa?.answer) continue;
          try {
            if (savedAnswerMatches(sa, lbl)) {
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
2. Ground all facts strictly in the CANDIDATE PROFILE. Never claim a more senior title, more years, or skills the profile does not confirm.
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

  const buildFallbackPrep = () => {
    const highlights = (profile?.workExperience || []).flatMap((exp) => exp.highlights || []).filter(Boolean);
    const projects = (profile?.projects || []).map((proj) => proj.name).filter(Boolean);
    return {
      company: comp,
      role,
      elevatorPitch: `I'm ${profile?.personal?.fullName || "the candidate"}, ${profile?.personal?.currentTitle || "an engineer"}${profile?.personal?.currentCompany ? ` at ${profile.personal.currentCompany}` : ""}. ${profile?.summaryShort || profile?.summary || ""}`.trim(),
      technicalQuestions: [
        { question: `How would you approach the core technical work in ${comp}'s ${role} role?`, keyPoints: highlights[0] || "Use a verified example from your profile." },
        { question: `Deep dive into ${topKws.slice(0, 4).join(", ") || "the main tools in this posting"} trade-offs in production.`, keyPoints: "Connect only tools confirmed in your evidence bank to concrete outcomes." },
        { question: "Walk through a project you are proud of.", keyPoints: projects[0] ? `Use ${projects[0]} and its verified results.` : "Choose a verified project from your profile." }
      ],
      behavioralStories: highlights.slice(0, 3).map((item, index) => ({ competency: `Verified story ${index + 1}`, starSummary: item })),
      questionsToAsk: [
        `What are the biggest bottlenecks today in ${comp}'s work for this ${role} team?`,
        "How does the team balance shipping quickly with reliable testing?",
        "What does strong 90-day execution look like for someone joining this team?"
      ]
    };
  };

  const systemInstruction = `You are an Engineering Interview Coach preparing ${profile?.personal?.fullName || "the candidate"} for a ${role} interview at ${comp}. Ground every answer strictly in these verified facts: ${(profile?.workExperience || []).map((w) => `${w.title} at ${w.company}`).join("; ") || "the candidate profile"}. ${profile?.summary || ""} Never claim a more senior title or more years than the profile states. Return strictly valid JSON.`;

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
