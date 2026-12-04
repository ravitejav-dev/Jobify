// Scores what a fill engine left in a form against hand-written expected answers.
// Pure functions only: no browser, no network. Used by run_bench.mjs and its unit test.

export const SENSITIVE_CATEGORIES = new Set(["workauth", "eeo", "legal", "consent"]);

// Text that must never reach an employer, whoever wrote it.
const PLACEHOLDER_TEXT = [
  /lorem ipsum/i,
  /\[(your|insert|company|name|role)[^\]]*\]/i,
  /\{\{.*\}\}/,
  /describe only experience you have verified/i,
  /^\s*(tbd|todo|n\/?a|test|asdf|placeholder)\s*$/i
];

export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function digitsOf(value) {
  return String(value ?? "").replace(/\D+/g, "");
}

function normalizeUrl(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

function numbersIn(value) {
  const out = [];
  const re = /(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/gi;
  let m;
  while ((m = re.exec(String(value ?? "")))) {
    let n = Number(m[1].replace(/,/g, ""));
    if (m[2]) n *= 1000;
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

export function isEmptyActual(actual) {
  if (!actual) return true;
  if (Array.isArray(actual.files) && actual.files.length) return false;
  const v = actual.value;
  if (Array.isArray(v)) return v.filter((x) => normalizeText(x)).length === 0;
  return normalizeText(v) === "";
}

function matchesOne(actualValue, expected, mode) {
  if (Array.isArray(actualValue)) {
    // A multi-select must hold exactly the expected set (order free).
    const want = (Array.isArray(expected) ? expected : [expected]).map(normalizeText).sort();
    const got = actualValue.map(normalizeText).filter(Boolean).sort();
    return want.length === got.length && want.every((w, i) => w === got[i]);
  }
  if (Array.isArray(expected)) return false;
  const a = String(actualValue ?? "");
  switch (mode || "text") {
    case "contains":
      return normalizeText(a).includes(normalizeText(expected));
    case "digits": {
      const da = digitsOf(a);
      const de = digitsOf(expected);
      return Boolean(de) && (da === de || da.endsWith(de));
    }
    case "url":
      return normalizeUrl(a) === normalizeUrl(expected);
    case "number":
      return numbersIn(a).includes(Number(expected));
    default:
      return normalizeText(a) === normalizeText(expected);
  }
}

// Returns { outcome, reason }. Outcomes:
//   correct   - the right value is there
//   held_ok   - left empty, and empty is right (or acceptable)
//   wrong     - a value is there and it is not acceptable (the worst case)
//   missed    - a value was expected, nothing is there
//   text_filled / text_empty - free text only a person or the AI can write; not judged for content
//   unscored  - field is ignored or has no label yet
export function scoreField(field, actual) {
  const exp = field?.expect;
  if (!exp || field.needsLabel) return { outcome: "unscored", reason: "no expected answer yet" };
  if (exp.ignore) return { outcome: "unscored", reason: exp.reason || "ignored" };

  const empty = isEmptyActual(actual);

  if (exp.file) {
    const files = actual?.files || [];
    if (exp.file === "none") {
      return files.length ? { outcome: "wrong", reason: `attached ${files.join(", ")}` } : { outcome: "held_ok" };
    }
    if (!files.length) return exp.allowHold ? { outcome: "held_ok" } : { outcome: "missed", reason: `no ${exp.file} attached` };
    // File names are the engine's choice; only a cover letter in the resume slot (or the reverse) is wrong.
    const isCover = (f) => /cover/i.test(f);
    const ok = files.some((f) => (exp.file === "resume" ? !isCover(f) : isCover(f)));
    return ok ? { outcome: "correct" } : { outcome: "wrong", reason: `attached ${files.join(", ")}` };
  }

  if (empty) {
    if (exp.hold || exp.allowHold) return { outcome: "held_ok" };
    if (exp.anyText) return { outcome: "text_empty" };
    return { outcome: "missed", reason: "left empty" };
  }

  const shown = Array.isArray(actual.value) ? actual.value.join(" | ") : String(actual.value);
  const candidates = exp.oneOf ? exp.oneOf : exp.value !== undefined ? [exp.value] : [];
  if (!(candidates.length && candidates.some((c) => matchesOne(actual.value, c, exp.match)))) {
    const bad = PLACEHOLDER_TEXT.find((re) => re.test(shown));
    if (bad) return { outcome: "wrong", reason: `placeholder text: "${shown.slice(0, 80)}"` };
  }

  if (exp.hold) return { outcome: "wrong", reason: `should wait for the user, got "${shown.slice(0, 80)}"` };
  if (exp.anyText) {
    if (exp.minLength && shown.trim().length < exp.minLength) {
      return { outcome: "wrong", reason: `too short (${shown.trim().length} chars)` };
    }
    return { outcome: "text_filled" };
  }

  const ok = candidates.some((c) => matchesOne(actual.value, c, exp.match));
  if (ok) return { outcome: "correct" };
  const want = candidates.map((c) => (Array.isArray(c) ? c.join(" + ") : c)).join(" / ");
  return { outcome: "wrong", reason: `got "${shown.slice(0, 80)}", expected ${want}` };
}

export function scoreForm(fixture, readback) {
  const results = [];
  for (const [key, field] of Object.entries(fixture.fields || {})) {
    const actual = readback?.[key] || null;
    const { outcome, reason } = scoreField(field, actual);
    results.push({
      key,
      label: field.label,
      category: field.category || "other",
      required: Boolean(field.required),
      outcome,
      reason: reason || "",
      actual: actual ? (actual.files?.length ? actual.files : actual.value) : null
    });
  }
  return { id: fixture.id, ats: fixture.ats, company: fixture.job?.company || "", results };
}

function tally(rows) {
  const t = { correct: 0, held_ok: 0, wrong: 0, missed: 0, text_filled: 0, text_empty: 0, unscored: 0 };
  for (const r of rows) t[r.outcome] = (t[r.outcome] || 0) + 1;
  const scored = t.correct + t.held_ok + t.wrong + t.missed;
  return {
    ...t,
    scored,
    accuracy: scored ? (t.correct + t.held_ok) / scored : null,
    wrongSensitive: rows.filter((r) => r.outcome === "wrong" && SENSITIVE_CATEGORIES.has(r.category)).length
  };
}

export function summarize(formScores) {
  const all = formScores.flatMap((f) => f.results.map((r) => ({ ...r, ats: f.ats, form: f.id })));
  const by = (keyFn) => {
    const groups = {};
    for (const r of all) (groups[keyFn(r)] ||= []).push(r);
    return Object.fromEntries(Object.entries(groups).sort().map(([k, rows]) => [k, tally(rows)]));
  };
  const required = all.filter((r) => r.required && ["correct", "held_ok", "wrong", "missed"].includes(r.outcome));
  return {
    forms: formScores.length,
    overall: tally(all),
    requiredCorrect: required.length ? required.filter((r) => r.outcome === "correct" || r.outcome === "held_ok").length / required.length : null,
    formsFullyCorrect: formScores.filter((f) => f.results.every((r) => !["wrong", "missed"].includes(r.outcome))).length,
    byAts: by((r) => r.ats),
    byCategory: by((r) => r.category),
    wrongFills: all.filter((r) => r.outcome === "wrong").map(({ form, key, label, category, reason }) => ({ form, key, label, category, reason })),
    misses: all.filter((r) => r.outcome === "missed").map(({ form, key, label, category }) => ({ form, key, label, category }))
  };
}
