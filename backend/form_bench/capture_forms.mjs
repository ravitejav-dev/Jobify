#!/usr/bin/env node
// Captures real application forms as offline fixtures for the accuracy bench. Read-only:
// it only sends GET requests to public job-board endpoints, one at a time with pauses,
// and never opens a form in a browser, types, uploads or submits anything.
//
//   Greenhouse: the public Job Board API (boards-api.greenhouse.io, ?questions=true) gives
//               the exact questions, options and required flags. We render them as plain
//               HTML in Greenhouse's classic markup.
//   Lever:      the public apply page is a server-rendered native HTML form. We keep it
//               as-is, minus scripts, iframes and inline handlers, with its CSS moved to
//               a shared asset file and the US survey shown (as Lever does for a US
//               candidate once a location is chosen).
//
// Usage: node backend/form_bench/capture_forms.mjs [--greenhouse 26] [--lever 14] [--force]
//        node backend/form_bench/capture_forms.mjs --holdout   unseen set into holdout/forms (12 + 8)
// Saved pages drop any list entry that names the user's own school or employer (private_scrub.mjs).
// Then run `node backend/form_bench/run_bench.mjs --inventory` to list each form's fields.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadPrivateTokens, scrubHtml } from "./private_scrub.mjs";

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, "../..");
const HOLDOUT = process.argv.includes("--holdout");
// The unseen set lives apart so nobody tunes the engine against it by accident.
const FORMS_DIR = path.join(HERE, HOLDOUT ? "holdout/forms" : "forms");
const MAIN_FORMS_DIR = path.join(HERE, "forms");
const PRIVATE_TOKENS = loadPrivateTokens(ROOT);
const ASSETS_DIR = path.join(FORMS_DIR, "assets");
const UA = "JobifyFormBench/0.1 (read-only fixture capture)";
const PAUSE_MS = 1500;

const GREENHOUSE_BOARDS = [
  "anthropic", "stripe", "databricks", "figma", "airbnb", "coinbase", "datadog", "cloudflare",
  "discord", "robinhood", "instacart", "mongodb", "pinterest", "reddit", "lyft", "brex",
  "dropbox", "asana", "twilio", "okta", "samsara", "gleanwork", "chime", "duolingo", "carta",
  "affirm", "vercel", "scaleai", "attentive", "checkr"
];
const LEVER_SITES = [
  "palantir", "zoox", "spotify", "outreach", "veeva", "wealthfront", "sysdig", "finix",
  "angellist", "waabi", "lyrahealth", "logrocket", "acceldata", "loadsmart", "15five",
  "matchgroup", "ro", "fieldnation", "humble-robotics", "woven-by-toyota"
];
// Unseen set: boards with no form in forms/ so far.
const HOLDOUT_GREENHOUSE_BOARDS = [
  "vercel", "scaleai", "attentive", "checkr", "betterment", "cockroachlabs", "calendly", "bitgo",
  "intercom", "applovin", "waymo", "togetherai", "boxinc", "block", "mongodb", "gitlab", "elastic", "hubspot"
];
const HOLDOUT_LEVER_SITES = [
  "matchgroup", "ro", "fieldnation", "humble-robotics", "woven-by-toyota", "lwolf", "smiledigitalhealth",
  "significanceinc", "agile-defense", "brillio-2", "lyrahealth", "plaid", "mistral", "kraken"
];


const args = process.argv.slice(2);
const argNum = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const WANT_GH = argNum("--greenhouse", HOLDOUT ? 12 : 26);
const WANT_LV = argNum("--lever", HOLDOUT ? 8 : 14);
const FORCE = args.includes("--force");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequestAt = 0;
async function politeGet(url, as = "json") {
  const wait = lastRequestAt + PAUSE_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  const res = await fetch(url, { headers: { "user-agent": UA, accept: as === "json" ? "application/json" : "text/html" } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return as === "json" ? res.json() : res.text();
}

const ENGINEERING = /\b(engineer|engineering|developer|scientist)\b/i;
const SKIP_TITLE = /\b(manager|director|head|vp|vice president|principal|staff|intern|internship|sales|account|recruit|counsel|designer|lead)\b/i;
function pickJob(jobs, titleOf) {
  return jobs.find((j) => ENGINEERING.test(titleOf(j)) && !SKIP_TITLE.test(titleOf(j))) || null;
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function htmlToText(html) {
  return String(html ?? "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function fixturePaths(id) {
  return { html: path.join(FORMS_DIR, `${id}.html`), json: path.join(FORMS_DIR, `${id}.json`) };
}
function alreadyHave(id) {
  return !FORCE && fs.existsSync(fixturePaths(id).json);
}
function usedInMainSet(prefix, slug) {
  return fs.existsSync(MAIN_FORMS_DIR) && fs.readdirSync(MAIN_FORMS_DIR).some((f) => f.startsWith(`${prefix}-${slug}-`));
}

function writeFixture(meta, rawHtml) {
  const { html, remaining } = scrubHtml(rawHtml, PRIVATE_TOKENS);
  if (remaining) {
    console.log(`  ! ${meta.id}: names from your own profile appear outside a list; form not saved`);
    return false;
  }
  const p = fixturePaths(meta.id);
  fs.writeFileSync(p.html, html);
  const fixture = { ...meta, capturedAt: new Date().toISOString().slice(0, 10), labelStatus: "draft", fields: {} };
  fs.writeFileSync(p.json, JSON.stringify(fixture, null, 2) + "\n");
  return true;
}

// ---------- Greenhouse ----------
function ghControl(field, label, required) {
  const name = field.name;
  const req = required ? ' aria-required="true" required' : "";
  switch (field.type) {
    case "input_text":
      return `<input type="text" id="${esc(name)}" name="${esc(name)}" autocomplete="off"${req}>`;
    case "textarea":
      return `<textarea id="${esc(name)}" name="${esc(name)}" rows="5"${req}></textarea>`;
    case "input_file":
      return `<input type="file" id="${esc(name)}" name="${esc(name)}" accept=".pdf,.doc,.docx,.txt,.rtf"${req}>`;
    case "multi_value_single_select":
      return `<select id="${esc(name)}" name="${esc(name)}"${req}><option value="">Please select</option>${(field.values || [])
        .map((v) => `<option value="${esc(v.value)}">${esc(v.label)}</option>`)
        .join("")}</select>`;
    case "multi_value_multi_select":
      return `<div class="checkbox-group" role="group" aria-label="${esc(label)}">${(field.values || [])
        .map((v, i) => `<label><input type="checkbox" id="${esc(name)}_${i}" name="${esc(name)}[]" value="${esc(v.value)}"> ${esc(v.label)}</label>`)
        .join("")}</div>`;
    default:
      return "";
  }
}

function ghQuestionBlock(q, { hideSecondary = true } = {}) {
  const fields = (q.fields || []).filter((f) => f.type !== "input_hidden");
  if (!fields.length) return "";
  const first = fields[0];
  const label = String(q.label || "").trim();
  const star = q.required ? ' <span class="asterisk">*</span>' : "";
  const desc = q.description ? `<div class="description">${esc(htmlToText(q.description).slice(0, 600))}</div>` : "";
  const controls = fields
    .map((f, i) => {
      const ctl = ghControl(f, label, q.required && i === 0);
      // Greenhouse shows "enter manually" text boxes only after a click.
      return i > 0 && hideSecondary ? `<div class="manual-entry" style="display:none">${ctl}</div>` : ctl;
    })
    .join("");
  return `<div class="field"><label for="${esc(first.name)}">${esc(label)}${star}</label>${desc}${controls}</div>`;
}

function renderGreenhouse(job, company) {
  const blocks = [];
  for (const q of job.questions || []) blocks.push(ghQuestionBlock(q));
  const locText = (job.location_questions || []).find((q) => (q.fields || []).some((f) => f.name === "location"));
  if (locText) blocks.push(ghQuestionBlock({ ...locText, fields: locText.fields.filter((f) => f.name === "location") }));
  const demo = job.demographic_questions;
  if (demo?.questions?.length) {
    blocks.push(`<div class="demographic-questions"><h3>${esc(demo.header || "Voluntary Self-Identification")}</h3>`);
    for (const q of demo.questions) {
      const type = q.type === "multi_value_multi_select" ? "multi_value_multi_select" : "multi_value_single_select";
      blocks.push(
        ghQuestionBlock({
          label: q.label,
          required: q.required,
          fields: [{ name: `demographic_${q.id}`, type, values: (q.answer_options || []).map((o) => ({ value: String(o.id), label: o.label })) }]
        })
      );
    }
    blocks.push("</div>");
  }
  for (const c of job.compliance || []) {
    blocks.push(`<div class="eeoc_fields"><h3>U.S. Equal Employment Opportunity information</h3>`);
    for (const q of c.questions || []) blocks.push(ghQuestionBlock(q));
    blocks.push("</div>");
  }
  for (const d of job.data_compliance || []) {
    if (d.requires_consent || d.requires_processing_consent) {
      blocks.push(
        `<div class="field"><label><input type="checkbox" id="gdpr_processing_consent_given" name="gdpr_processing_consent_given" required> I consent to ${esc(company)} processing my personal data for this application. <span class="asterisk">*</span></label></div>`
      );
    }
  }
  const jd = htmlToText(job.content).slice(0, 700);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Job Application for ${esc(job.title)} at ${esc(company)}</title>
<style>body{font-family:Arial,sans-serif;max-width:760px;margin:24px auto;color:#222}.field{margin:14px 0}.field label{display:block;font-weight:600;margin-bottom:4px}.description{font-size:12px;color:#555;margin-bottom:4px}input[type=text],textarea,select{width:100%;padding:6px;box-sizing:border-box}.checkbox-group label{display:block;font-weight:400}.asterisk{color:#c00}</style>
</head><body>
<!-- Form accuracy bench fixture: rendered from the public Greenhouse Job Board API (questions=true). Offline copy; submitting is disabled. -->
<div id="app_body">
<div id="header"><h1 class="app-title">${esc(job.title)}</h1><span class="company-name">at ${esc(company)}</span><div class="location">${esc(job.location?.name || "")}</div></div>
<div id="content"><p>${esc(jd)}</p></div>
<div id="application"><h2>Apply for this Job</h2>
<form id="application_form" action="/__bench_no_submit" method="post" enctype="multipart/form-data">
<div id="main_fields">
${blocks.join("\n")}
</div>
<input type="submit" id="submit_app" value="Submit Application">
</form></div></div>
</body></html>
`;
}

async function captureGreenhouse() {
  let got = 0;
  for (const slug of HOLDOUT ? HOLDOUT_GREENHOUSE_BOARDS : GREENHOUSE_BOARDS) {
    if (HOLDOUT && usedInMainSet("gh", slug)) continue;
    if (got >= WANT_GH) break;
    try {
      const list = await politeGet(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`);
      const pick = pickJob(list.jobs || [], (j) => j.title);
      if (!pick) {
        console.log(`  - greenhouse:${slug}: no engineering role open`);
        continue;
      }
      const id = `gh-${slug}-${pick.id}`;
      if (alreadyHave(id)) {
        console.log(`  = ${id} already captured`);
        got++;
        continue;
      }
      const job = await politeGet(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${pick.id}?questions=true`);
      const company = job.company_name || slug;
      const savedGh = writeFixture(
        {
          id,
          ats: "greenhouse",
          host: "job-boards.greenhouse.io",
          path: `/${slug}/jobs/${pick.id}`,
          job: { company, title: job.title, sourceUrl: job.absolute_url || `https://job-boards.greenhouse.io/${slug}/jobs/${pick.id}` },
          source: "boards-api.greenhouse.io questions=true, rendered as classic Greenhouse markup"
        },
        renderGreenhouse(job, company)
      );
      if (!savedGh) continue;
      console.log(`  + ${id}  ${company}: ${job.title}`);
      got++;
    } catch (err) {
      console.log(`  ! greenhouse:${slug}: ${err.message}`);
    }
  }
  return got;
}

// ---------- Lever ----------
function sanitizeLever(html) {
  let h = html;
  h = h.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  h = h.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "");
  h = h.replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "");
  h = h.replace(/<link\b[^>]*>/gi, "");
  h = h.replace(/\s on[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, "");
  // One shared CSS file per distinct stylesheet keeps fixtures small.
  h = h.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, css) => {
    const hash = crypto.createHash("sha1").update(css).digest("hex").slice(0, 12);
    const file = path.join(ASSETS_DIR, `${hash}.css`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, css);
    return `<link rel="stylesheet" href="/__bench/assets/${hash}.css">`;
  });
  h = h.replace(/<form\b([^>]*)>/gi, (m, attrs) => `<form${attrs.replace(/\saction="[^"]*"/i, "")} action="/__bench_no_submit">`);
  // Lever reveals the US self-identification survey once a US location is chosen.
  h = h.replace(/class="([^"]*)\bhidden\b([^"]*)"(\s+id="countrySurvey_US\s*")/g, 'class="$1$2"$3');
  // The long job description is not needed to fill the form; keep the headline only.
  h = h.replace(/<div class="section page-centered" data-qa="(job-description|closing-description)"[\s\S]*?<\/div>/gi, "");
  return `<!-- Form accuracy bench fixture: public Lever apply page, scripts removed. Offline copy; submitting is disabled. -->\n${h}`;
}

async function captureLever() {
  let got = 0;
  for (const site of HOLDOUT ? HOLDOUT_LEVER_SITES : LEVER_SITES) {
    if (HOLDOUT && usedInMainSet("lv", site)) continue;
    if (got >= WANT_LV) break;
    try {
      const list = await politeGet(`https://api.lever.co/v0/postings/${site}?mode=json&limit=100`);
      const pick = pickJob(Array.isArray(list) ? list : [], (j) => j.text);
      if (!pick) {
        console.log(`  - lever:${site}: no engineering role open`);
        continue;
      }
      const id = `lv-${site}-${pick.id.slice(0, 8)}`;
      if (alreadyHave(id)) {
        console.log(`  = ${id} already captured`);
        got++;
        continue;
      }
      const html = await politeGet(`https://jobs.lever.co/${site}/${pick.id}/apply`, "html");
      const company = (html.match(/<title>([^<]*?)\s+-\s+/)?.[1] || site).trim();
      const savedLv = writeFixture(
        {
          id,
          ats: "lever",
          host: "jobs.lever.co",
          path: `/${site}/${pick.id}/apply`,
          job: { company, title: pick.text, sourceUrl: pick.applyUrl || `https://jobs.lever.co/${site}/${pick.id}/apply` },
          source: "public Lever apply page, scripts removed"
        },
        sanitizeLever(html)
      );
      if (!savedLv) continue;
      console.log(`  + ${id}  ${company}: ${pick.text}`);
      got++;
    } catch (err) {
      console.log(`  ! lever:${site}: ${err.message}`);
    }
  }
  return got;
}

fs.mkdirSync(ASSETS_DIR, { recursive: true });
console.log(`Capturing up to ${WANT_GH} Greenhouse and ${WANT_LV} Lever forms (read-only GETs, ${PAUSE_MS} ms apart)`);
const gh = WANT_GH > 0 ? await captureGreenhouse() : 0;
const lv = WANT_LV > 0 ? await captureLever() : 0;
console.log(`Done: ${gh} Greenhouse, ${lv} Lever fixtures in ${path.relative(process.cwd(), FORMS_DIR)}`);
