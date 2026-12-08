// A local record of every application question Jobify tried to answer, and how: from a saved
// answer, from your evidence, or by asking Gemini. It shows whether Gemini is slow, rate-limited
// or unable to answer, so the choice of model rests on real numbers. Stored only on this computer.

export const AI_ANSWER_LOG_KEY = "jobify_ai_answer_log";
export const AI_ANSWER_LOG_MAX = 200;
// The job tab stops waiting for an answer after about 8 seconds (ats_adapters.js).
export const FORM_WAIT_MS = 8000;

export function classifyAiError(message = "") {
  const text = String(message || "");
  if (/\b429\b|quota|rate.?limit|resource.?exhausted|too many requests/i.test(text)) return "rate_limited";
  if (/time(d)?.?out|abort/i.test(text)) return "timed_out";
  if (/missing .*key|no gemini key|not configured/i.test(text)) return "no_key";
  if (/\b(401|403)\b|api key|permission/i.test(text)) return "key_problem";
  return "error";
}

const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// One question: what was asked, where the answer came from, and what each Gemini call did.
export function buildAiAnswerEntry({ questionCtx = {}, jobMeta = {}, result = {}, calls = [], startedAt = Date.now(), endedAt = Date.now() } = {}) {
  const ms = Math.max(0, endedAt - startedAt);
  const aiCalls = calls.map((c) => ({
    ms: Math.max(0, Math.round(c.ms || 0)),
    model: c.model || null,
    outcome: c.error ? classifyAiError(c.error) : c.unsupported ? "said_unsupported" : "answered",
    error: c.error ? clip(c.error, 160) : null
  }));
  let outcome;
  if (result.ok) outcome = result.source === "gemini" ? "ai_answered" : "answered_without_ai";
  else if (aiCalls.some((c) => c.outcome !== "answered" && c.outcome !== "said_unsupported")) outcome = aiCalls.find((c) => c.outcome !== "answered" && c.outcome !== "said_unsupported").outcome;
  else if (aiCalls.length && aiCalls.every((c) => c.outcome === "said_unsupported")) outcome = "ai_said_unsupported";
  else if (aiCalls.length) outcome = "ai_answer_failed_check";
  else outcome = "held_without_ai";
  return {
    at: new Date(endedAt).toISOString(),
    company: clip(jobMeta.company, 60),
    question: clip(questionCtx.label, 160),
    fieldType: questionCtx.fieldType || "",
    options: Array.isArray(questionCtx.options) ? questionCtx.options.length : 0,
    source: result.ok ? result.source || "" : "",
    answer: result.ok ? clip(result.answer, 200) : "",
    holdReason: result.ok ? "" : result.holdReason || "",
    outcome,
    ms,
    tooSlowForForm: ms > FORM_WAIT_MS,
    aiCalls
  };
}

export function appendAiAnswerEntry(list = [], entry, max = AI_ANSWER_LOG_MAX) {
  return [...(Array.isArray(list) ? list : []), entry].slice(-max);
}

export function summarizeAiAnswerLog(list = []) {
  const entries = Array.isArray(list) ? list : [];
  const byOutcome = {};
  for (const e of entries) byOutcome[e.outcome] = (byOutcome[e.outcome] || 0) + 1;
  const calls = entries.flatMap((e) => e.aiCalls || []);
  const times = calls.map((c) => c.ms).sort((a, b) => a - b);
  const pct = (p) => (times.length ? times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))] : null);
  return {
    questions: entries.length,
    askedAi: entries.filter((e) => (e.aiCalls || []).length).length,
    byOutcome,
    aiCalls: calls.length,
    rateLimited: calls.filter((c) => c.outcome === "rate_limited").length,
    timedOut: calls.filter((c) => c.outcome === "timed_out").length,
    tooSlowForForm: entries.filter((e) => e.tooSlowForForm).length,
    medianMs: pct(50),
    p90Ms: pct(90),
    maxMs: times.length ? times[times.length - 1] : null
  };
}
