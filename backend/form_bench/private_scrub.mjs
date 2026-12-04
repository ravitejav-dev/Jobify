// Keeps the user's own identity out of saved forms. Real forms carry long public lists
// (universities, employers) that can include the user's own school or past employer; the
// privacy test in test_verified_tailoring.mjs (test 30) rejects any tracked file containing them.
// Token rules match that test. Token values are never printed.

import fs from "node:fs";
import path from "node:path";

export function loadPrivateTokens(root) {
  const readJson = (rel) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
    } catch {
      return null;
    }
  };
  const own = readJson("extension/shared/local_profile.json");
  const evidence = readJson("extension/shared/local_evidence.json");
  const personal = own?.profile?.personal || {};
  const handle = (url) => String(url || "").replace(/\/+$/, "").split("/").pop();
  const employers = (evidence?.roles || []).map((role) => String(role.company || "").split(/\s*\(/)[0].trim());
  const schools = [...(own?.profile?.education || []), ...(evidence?.education || [])].map((item) => item.school);
  return [personal.fullName, personal.lastName, personal.email, personal.phoneDigits, personal.streetAddress, personal.postalCode, handle(personal.linkedin), handle(personal.github), ...employers, ...schools]
    .map((value) => String(value || "").trim())
    .filter((value) => value.length >= 5 && !/example|candidate|sample/i.test(value));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const entityForms = (token) => [
  token,
  token.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/"/g, "&quot;"),
  token.replace(/&/g, "&amp;").replace(/'/g, "&#x27;")
];

export function countTokenHits(text, tokens) {
  const low = String(text).toLowerCase();
  return tokens.filter((t) => entityForms(t).some((f) => low.includes(f.toLowerCase()))).length;
}

// Drops only list entries that name a token: <option>s, Lever answer rows, and the
// entity-encoded JSON objects Lever keeps in hidden inputs. Anything left is an error.
export function scrubHtml(html, tokens) {
  let out = html;
  for (const token of tokens) {
    for (const form of entityForms(token)) {
      const t = escapeRe(form);
      out = out.replace(new RegExp(`<option\\b[^>]*>[^<]*${t}[^<]*</option>`, "gi"), "");
      out = out.replace(new RegExp(`<li>(?:(?!</li>)[\\s\\S])*?${t}(?:(?!</li>)[\\s\\S])*?</li>`, "gi"), "");
      out = out.replace(new RegExp(`,?\\{&quot;text&quot;:&quot;[^&]*?${t}[^{}]*?\\}`, "gi"), "");
    }
  }
  return { html: out, remaining: countTokenHits(out, tokens) };
}

export function scrubOptions(options, tokens) {
  return (options || []).filter((o) => countTokenHits(o, tokens) === 0);
}
