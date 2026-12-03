// Profile editor for the Hub: experience, education, projects, skills, certifications and
// contact details, edited as one draft. Used both for the saved profile and for reviewing a
// resume import before anything is written.
import { icon } from "/shared/ui/icons.js";
import { draftCounts, draftFromProfile, normalizeDraft } from "/shared/resume_import.js";

const esc = (value = "") => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const BLANKS = {
  workExperience: () => ({ title: "", company: "", location: "", startDate: "", endDate: "", highlights: [] }),
  education: () => ({ school: "", degree: "", fieldOfStudy: "", location: "", startYear: "", endYear: "", gpa: "" }),
  projects: () => ({ name: "", stack: "", period: "", bullets: [] })
};

export const SECTION_LABELS = {
  personal: "Contact details",
  summary: "Summary",
  experience: "Work experience",
  education: "Education",
  skills: "Skills",
  projects: "Projects",
  certifications: "Certifications"
};

export function newEditor(profile, extra = {}) {
  return {
    draft: draftFromProfile(profile || {}),
    source: "saved",
    dropped: [],
    note: "",
    dirty: false,
    sections: Object.fromEntries(Object.keys(SECTION_LABELS).map((k) => [k, true])),
    ...extra
  };
}

function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  const parent = keys.reduce((o, k) => (o[k] = o[k] ?? (/^\d+$/.test(k) ? [] : {})), obj);
  parent[last] = value;
}

const field = (label, path, value, { span = false, placeholder = "", type = "text" } = {}) =>
  `<label class="${span ? "span-2" : ""}">${esc(label)}<input type="${type}" data-draft="${esc(path)}" value="${esc(value || "")}" placeholder="${esc(placeholder)}"></label>`;
const lines = (label, path, items, placeholder) =>
  `<label class="span-2">${esc(label)}<textarea rows="${Math.min(10, Math.max(3, (items || []).length + 1))}" data-draft-lines="${esc(path)}" placeholder="${esc(placeholder)}">${esc((items || []).join("\n"))}</textarea></label>`;
const removeBtn = (path, what) => `<button type="button" class="icon-btn ghost small" data-draft-remove="${esc(path)}" aria-label="Remove ${esc(what)}">${icon("trash", 15)}</button>`;

function card(title, body, removePath, what) {
  return `<article class="edit-card"><div class="edit-card-head"><strong>${esc(title)}</strong>${removeBtn(removePath, what)}</div><div class="form-grid">${body}</div></article>`;
}

export function renderPersonal(draft) {
  const p = draft.personal || {};
  return `<div class="form-grid">
    ${field("First name", "personal.firstName", p.firstName)}
    ${field("Last name", "personal.lastName", p.lastName)}
    ${field("Email", "personal.email", p.email, { type: "email" })}
    ${field("Phone", "personal.phone", p.phone)}
    ${field("City", "personal.city", p.city)}
    ${field("State code", "personal.stateCode", p.stateCode, { placeholder: "e.g. TX" })}
    ${field("LinkedIn", "personal.linkedin", p.linkedin)}
    ${field("GitHub", "personal.github", p.github)}
    ${field("Portfolio", "personal.portfolio", p.portfolio)}
    ${field("Headline", "personal.headline", p.headline)}
  </div>`;
}

export function renderLists(draft) {
  const d = draft;
  const jobs = (d.workExperience || []).map((j, i) =>
    card(j.title || j.company ? `${j.title || "Role"}${j.company ? ` · ${j.company}` : ""}` : `Role ${i + 1}`, `
      ${field("Title", `workExperience.${i}.title`, j.title)}
      ${field("Company", `workExperience.${i}.company`, j.company)}
      ${field("Location", `workExperience.${i}.location`, j.location, { placeholder: "e.g. Austin, TX or Remote" })}
      <div class="form-pair">${field("Start", `workExperience.${i}.startDate`, j.startDate, { placeholder: "Jan 2022" })}${field("End", `workExperience.${i}.endDate`, j.endDate, { placeholder: "Present" })}</div>
      ${lines("Bullets (one per line)", `workExperience.${i}.highlights`, j.highlights, "What you built, with numbers you can back up")}`, `workExperience.${i}`, "role")).join("");
  const schools = (d.education || []).map((e, i) =>
    card(e.school || `School ${i + 1}`, `
      ${field("School", `education.${i}.school`, e.school)}
      ${field("Degree", `education.${i}.degree`, e.degree, { placeholder: "e.g. B.S." })}
      ${field("Field of study", `education.${i}.fieldOfStudy`, e.fieldOfStudy)}
      ${field("Location", `education.${i}.location`, e.location)}
      <div class="form-pair">${field("Start year", `education.${i}.startYear`, e.startYear)}${field("End year", `education.${i}.endYear`, e.endYear)}</div>
      ${field("GPA", `education.${i}.gpa`, e.gpa)}`, `education.${i}`, "school")).join("");
  const projects = (d.projects || []).map((p, i) =>
    card(p.name || `Project ${i + 1}`, `
      ${field("Name", `projects.${i}.name`, p.name)}
      ${field("Tech stack", `projects.${i}.stack`, p.stack)}
      ${field("Dates", `projects.${i}.period`, p.period, { span: true })}
      ${lines("Bullets (one per line)", `projects.${i}.bullets`, p.bullets, "")}`, `projects.${i}`, "project")).join("");
  const skillsText = Object.entries(d.skillsCategories || {}).map(([cat, items]) => `${cat}: ${items.join(", ")}`).join("\n");
  const add = (list, label) => `<button type="button" class="btn small" data-draft-add="${list}">${icon("plus", 14)}${label}</button>`;
  return `
    <section class="panel"><div class="panel-head"><h2>Summary</h2></div><textarea class="full" rows="3" data-draft="summary">${esc(d.summary || "")}</textarea></section>
    <section class="panel"><div class="panel-head"><h2>Work experience</h2>${add("workExperience", "Add role")}</div><div class="stack-sm">${jobs || "<p class='caption'>No roles yet.</p>"}</div></section>
    <section class="panel"><div class="panel-head"><h2>Education</h2>${add("education", "Add school")}</div><div class="stack-sm">${schools || "<p class='caption'>No education yet.</p>"}</div></section>
    <section class="panel"><div class="panel-head"><h2>Skills</h2></div><p class="caption">One group per line, like <code>Languages: Python, TypeScript</code>.</p><textarea class="full" rows="${Math.max(3, Object.keys(d.skillsCategories || {}).length + 1)}" data-draft-skills>${esc(skillsText)}</textarea></section>
    <section class="panel"><div class="panel-head"><h2>Projects</h2>${add("projects", "Add project")}</div><div class="stack-sm">${projects || "<p class='caption'>No projects yet.</p>"}</div></section>
    <section class="panel"><div class="panel-head"><h2>Certifications</h2></div><textarea class="full" rows="${Math.max(2, (d.certifications || []).length + 1)}" data-draft-lines="certifications" placeholder="One per line">${esc((d.certifications || []).join("\n"))}</textarea></section>`;
}

export function renderImportReview(editor, savedProfile) {
  const counts = draftCounts(editor.draft);
  const saved = draftCounts(draftFromProfile(savedProfile || {}));
  const row = (key, label, now, before) => `<label class="import-toggle"><input type="checkbox" data-draft-section="${key}" ${editor.sections[key] ? "checked" : ""} ${now ? "" : "disabled"}><span><strong>${esc(label)}</strong><small>${now ? `${now} from your resume` : "Nothing found in your resume"}${before ? ` · replaces ${before} saved` : ""}</small></span></label>`;
  const dropped = editor.dropped?.length
    ? `<div class="notice">${icon("alert")}<div><strong>${editor.dropped.length} item${editor.dropped.length === 1 ? "" : "s"} left out.</strong> Gemini returned them, but they don't appear word for word in your resume, so they weren't used.<details><summary>Show</summary><ul>${editor.dropped.slice(0, 30).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></details></div></div>`
    : "";
  return `<div class="notice info">${icon("check")}<div><strong>Review before saving.</strong> Read ${editor.source === "gemini" ? "with Gemini" : "on this computer"}${editor.fileName ? ` from ${esc(editor.fileName)}` : ""}. Fix anything that's wrong, untick what you don't want, then save. Nothing is saved yet.</div></div>
    ${editor.note ? `<div class="notice">${icon("alert")}<div>${esc(editor.note)}</div></div>` : ""}
    ${dropped}
    <section class="panel"><div class="panel-head"><h2>What to update</h2></div><div class="import-toggles">
      ${row("personal", SECTION_LABELS.personal, counts.personal, 0)}
      ${row("summary", SECTION_LABELS.summary, editor.draft.summary ? 1 : 0, 0)}
      ${row("experience", SECTION_LABELS.experience, counts.experience, saved.experience)}
      ${row("education", SECTION_LABELS.education, counts.education, saved.education)}
      ${row("skills", SECTION_LABELS.skills, counts.skills, saved.skills)}
      ${row("projects", SECTION_LABELS.projects, counts.projects, saved.projects)}
      ${row("certifications", SECTION_LABELS.certifications, counts.certifications, saved.certifications)}
    </div></section>
    <section class="panel"><div class="panel-head"><h2>Contact details</h2></div><p class="caption">Only filled fields are written; empty ones keep what you saved before.</p>${renderPersonal(editor.draft)}</section>`;
}

// Input handler: updates the draft in place (no re-render, so typing keeps focus).
export function applyDraftInput(editor, target) {
  const ds = target.dataset;
  if (ds.draft !== undefined) setPath(editor.draft, ds.draft, target.value);
  else if (ds.draftLines !== undefined) setPath(editor.draft, ds.draftLines, target.value.split("\n").map((l) => l.trim()).filter(Boolean));
  else if ("draftSkills" in ds) {
    const out = {};
    for (const raw of target.value.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const m = line.match(/^([^:]{1,40}):\s*(.*)$/);
      const cat = m ? m[1].trim() : "Skills";
      const items = (m ? m[2] : line).split(/\s*[,;|]\s*/).map((s) => s.trim()).filter(Boolean);
      out[cat] = [...(out[cat] || []), ...items];
    }
    editor.draft.skillsCategories = out;
  } else if (ds.draftSection) editor.sections[ds.draftSection] = target.checked;
  else return false;
  editor.dirty = true;
  return true;
}

// Click handler for add/remove. Returns true when the view should re-render.
export function applyDraftClick(editor, ds) {
  if (ds.draftAdd && BLANKS[ds.draftAdd]) {
    editor.draft[ds.draftAdd] = [...(editor.draft[ds.draftAdd] || []), BLANKS[ds.draftAdd]()];
    editor.dirty = true;
    return true;
  }
  if (ds.draftRemove) {
    const [list, idx] = ds.draftRemove.split(".");
    const arr = getPath(editor.draft, list);
    if (Array.isArray(arr)) arr.splice(Number(idx), 1);
    editor.dirty = true;
    return true;
  }
  return false;
}

export function cleanedDraft(editor) {
  return normalizeDraft(editor.draft);
}
