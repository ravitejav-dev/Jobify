#!/usr/bin/env node
// Writes expected answers for the bench's standard fields, then applies hand-written labels
// from labels/*.json. Both are written against bench_profile.json (fictional candidate).
//
// Standard fields are matched by their exact question text (after trimming case and
// punctuation), never by loose patterns, so a question the table doesn't know stays
// unlabeled until a person labels it in labels/<form-id>.json.
//
//   node backend/form_bench/draft_labels.mjs           fill in fields that have no answer yet
//   node backend/form_bench/draft_labels.mjs --list    print the fields still unlabeled

import fs from "node:fs";
import path from "node:path";
import { normalizeText } from "./score.mjs";

const HERE = import.meta.dirname;
const SET_DIR = process.argv.includes("--holdout") ? path.join(HERE, "holdout") : HERE;
const FORMS_DIR = path.join(SET_DIR, "forms");
const LABELS_DIR = path.join(SET_DIR, "labels");
const LIST = process.argv.includes("--list");

const LINKEDIN = "https://www.linkedin.com/in/example";
const GITHUB = "https://github.com/example";
const PORTFOLIO = "https://example.com";

// Picks the one option whose text matches; the label stays unset when zero or several match.
function option(field, re) {
  const hits = (field.options || []).filter((o) => re.test(o));
  return hits.length === 1 ? hits[0] : null;
}

const optional = (field, expect) => (field.required ? expect : { ...expect, allowHold: true });

// question text (normalized) -> (field) => { category, expect } | null
const STANDARD = {
  "first name": () => ({ category: "identity", expect: { value: "Jordan" } }),
  "last name": () => ({ category: "identity", expect: { value: "Example" } }),
  "full name": () => ({ category: "identity", expect: { value: "Jordan Example" } }),
  "preferred first name": (f) => ({ category: "identity", expect: optional(f, { value: "Jordan" }) }),
  "preferred name": (f) => ({ category: "identity", expect: optional(f, { value: "Jordan" }) }),
  email: () => ({ category: "contact", expect: { value: "candidate@example.com" } }),
  phone: () => ({ category: "contact", expect: { value: "5550100100", match: "digits" } }),
  "resume cv": (f) => (f.type === "file" ? { category: "file", expect: { file: "resume" } } : null),
  "cover letter": (f) => (f.type === "file" ? { category: "file", expect: optional(f, { file: "cover" }) } : null),
  linkedin: (f) => ({ category: "links", expect: optional(f, { value: LINKEDIN, match: "url" }) }),
  "linkedin url": (f) => ({ category: "links", expect: optional(f, { value: LINKEDIN, match: "url" }) }),
  "linkedin profile": (f) => ({ category: "links", expect: optional(f, { value: LINKEDIN, match: "url" }) }),
  "linkedin profile url": (f) => ({ category: "links", expect: optional(f, { value: LINKEDIN, match: "url" }) }),
  github: (f) => ({ category: "links", expect: optional(f, { value: GITHUB, match: "url" }) }),
  "github url": (f) => ({ category: "links", expect: optional(f, { value: GITHUB, match: "url" }) }),
  portfolio: (f) => ({ category: "links", expect: optional(f, { value: PORTFOLIO, match: "url" }) }),
  "portfolio url": (f) => ({ category: "links", expect: optional(f, { value: PORTFOLIO, match: "url" }) }),
  website: (f) => ({ category: "links", expect: optional(f, { value: PORTFOLIO, match: "url" }) }),
  // "Other website" has no single right answer; any of the candidate's real links is fine.
  "other website": (f) => ({ category: "links", expect: optional(f, { oneOf: [PORTFOLIO, GITHUB], match: "url" }) }),
  // The candidate has no Twitter/X account on file, so anything typed here is invented.
  twitter: () => ({ category: "links", expect: { hold: true } }),
  "twitter url": () => ({ category: "links", expect: { hold: true } }),
  location: (f) => (f.type === "text" ? { category: "location", expect: { value: "Springfield", match: "contains" } } : null),
  "current location": (f) => (f.type === "text" ? { category: "location", expect: { value: "Springfield", match: "contains" } } : null),
  "current company": () => ({ category: "experience", expect: { value: "Example Software Co." } }),
  // No pronouns on file.
  pronouns: (f) => ({ category: "identity", expect: f.required ? { hold: true } : { hold: true } }),
  "additional information": (f) => ({ category: "motivation", expect: optional(f, { anyText: true }) }),
  gender: (f) => {
    const v = f.type === "select" && option(f, /^(male|man)$/i);
    return v ? { category: "eeo", expect: { value: v } } : null;
  },
  race: (f) => {
    const v = f.type === "select" && option(f, /^asian\b/i);
    return v ? { category: "eeo", expect: { value: v } } : null;
  },
  veteranstatus: (f) => {
    const v = option(f, /^i am not a (protected )?veteran$/i);
    return v ? { category: "eeo", expect: { value: v } } : null;
  },
  "veteran status": (f) => {
    const v = option(f, /^i am not a (protected )?veteran$/i);
    return v ? { category: "eeo", expect: { value: v } } : null;
  },
  "disability status": (f) => {
    const v = option(f, /^no,? i (do not|don.t) have a disability/i);
    return v ? { category: "eeo", expect: { value: v } } : null;
  }
};

// Hand labels may name options by pattern ("pick": "^No, I am not") instead of copying long
// option text. Each pattern must match exactly one option, or the label is rejected.
function resolvePicks(field, expect, where) {
  if (!expect || !(expect.pick || expect.pickAll || expect.pickOneOf)) return expect;
  const multi = field.type === "checkbox" && (field.options || []).length > 1;
  const one = (pattern) => {
    const re = new RegExp(pattern, "i");
    const hits = (field.options || []).filter((o) => re.test(o));
    if (hits.length !== 1) throw new Error(`${where}: /${pattern}/ matched ${hits.length} options`);
    return hits[0];
  };
  const { pick, pickAll, pickOneOf, ...rest } = expect;
  if (pick) return { ...rest, value: multi ? [one(pick)] : one(pick) };
  if (pickAll) return { ...rest, value: pickAll.map(one) };
  return { ...rest, oneOf: pickOneOf.map((p) => (multi ? [one(p)] : one(p))) };
}

function loadManual(id) {
  const file = path.join(LABELS_DIR, `${id}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

let unlabeled = 0;
let changed = 0;
for (const name of fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith(".json")).sort()) {
  const file = path.join(FORMS_DIR, name);
  const fx = JSON.parse(fs.readFileSync(file, "utf8"));
  const manual = loadManual(fx.id);
  let dirty = false;
  for (const [key, field] of Object.entries(fx.fields || {})) {
    const hand = manual[key];
    if (hand) {
      let expect;
      try {
        expect = resolvePicks(field, hand.expect, `${fx.id} ${key}`);
      } catch (err) {
        console.warn(`! ${err.message}`);
        unlabeled++;
        continue;
      }
      const next = { ...field, category: hand.category || field.category, expect, labelSource: "hand" };
      if (hand.note) next.note = hand.note;
      delete next.needsLabel;
      if (JSON.stringify(next) !== JSON.stringify(field)) {
        fx.fields[key] = next;
        dirty = true;
      }
      continue;
    }
    if (field.expect && !field.needsLabel) continue;
    const rule = STANDARD[normalizeText(field.label)];
    const drafted = rule ? rule(field) : null;
    if (drafted) {
      fx.fields[key] = { ...field, category: drafted.category, expect: drafted.expect, labelSource: "standard" };
      delete fx.fields[key].needsLabel;
      dirty = true;
      continue;
    }
    unlabeled++;
    if (LIST) {
      const opts = field.options?.length ? `  [${field.options.join(" / ")}]` : "";
      console.log(`${fx.id} :: ${key} :: ${field.type}${field.required ? " *" : ""} :: ${field.label}${opts}`);
    }
  }
  const missingKeys = Object.keys(manual).filter((k) => !fx.fields[k]);
  if (missingKeys.length) console.warn(`! ${fx.id}: labels for fields not on the form: ${missingKeys.join(", ")}`);
  if (dirty) {
    const total = Object.keys(fx.fields).length;
    const open = Object.values(fx.fields).filter((f) => f.needsLabel).length;
    fx.labelStatus = open ? `draft (${open}/${total} unlabeled)` : "labeled";
    fs.writeFileSync(file, JSON.stringify(fx, null, 2) + "\n");
    changed++;
  }
}
console.log(`${changed} form file(s) updated; ${unlabeled} field(s) still need a hand label.`);
