// Matches a saved answer to a question asked in other words. ats_adapters.js keeps an identical copy
// (content scripts can't import); a test checks that both agree.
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

export function questionTokens(text) {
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

export function sameQuestion(a, b) {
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

// True when this saved answer is for the question with this label.
export function savedAnswerMatches(sa, label) {
  if (!sa || !sa.answer) return false;
  const text = String(label || "");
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
