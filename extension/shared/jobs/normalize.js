// Shared job schema helpers. See docs/JOB_SCHEMA.md.
import { classifyJobSponsorshipAndWorkAuth, extractMinimumYearsRequired } from "../verified_tailor.js";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bull: "•", hellip: "…" };
export const MAX_DESCRIPTION_CHARS = 9000;

export function decodeEntities(text = "") {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
    const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
  });
}

export function htmlToText(html = "") {
  const decoded = decodeEntities(decodeEntities(html));
  return decodeEntities(
    decoded
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|ul|ol|tr|section)>|<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "• ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const US_STATES = "AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY";
const US_RE = new RegExp(
  `\\b(united states|u\\.s\\.a?\\.?|usa|california|new york|washington|texas|massachusetts|colorado|illinois|georgia|virginia|san francisco|bay area|seattle|bellevue|redmond|boston|austin|denver|chicago|atlanta|los angeles|mountain view|palo alto|sunnyvale|santa clara|san jose|san mateo|menlo park|nyc|brooklyn|foster city)\\b|(?:^|[,\\-–•|/]\\s*)(?:US|${US_STATES})(?:\\s*$|\\s*[,\\-–•|/])`,
  "i"
);
const NON_US_RE = /\b(canada|toronto|vancouver|montreal|ontario|uk|united kingdom|london|ireland|dublin|germany|berlin|munich|france|paris|netherlands|amsterdam|spain|madrid|portugal|lisbon|italy|poland|warsaw|sweden|stockholm|switzerland|zurich|israel|yokneam|india|bangalore|bengaluru|hyderabad|pune|mumbai|singapore|japan|tokyo|korea|seoul|china|shanghai|beijing|taiwan|taipei|hong kong|australia|sydney|melbourne|new zealand|brazil|sao paulo|mexico|colombia|argentina|emea|apac|latam|europe)\b/i;

export function locationScope(location = "", countryHint = "") {
  const country = String(countryHint || "").trim().toLowerCase();
  if (country) return ["us", "usa", "united states", "united states of america"].includes(country) ? "us" : "non_us";
  const text = String(location).trim();
  if (!text) return "unknown";
  const hasUs = US_RE.test(text);
  if (hasUs) return "us";
  if (NON_US_RE.test(text)) return "non_us";
  return /remote|anywhere|worldwide|global|home[- ]?based|\blocations?\b/i.test(text) ? "unknown" : "non_us";
}

export function inferWorkMode(location = "", explicit = "") {
  const value = `${explicit} ${location}`.toLowerCase();
  if (/\bhybrid\b/.test(value)) return "Hybrid";
  if (/\bremote\b/.test(value)) return "Remote";
  if (/on-?site|in[- ]office/.test(value)) return "On-site";
  return "Unknown";
}

function validDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function makePostedAt({ published, updated, relative } = {}, now = new Date()) {
  const pub = validDate(published);
  if (pub) return { value: pub.toISOString(), kind: "published", ageHours: ageHours(pub, now), label: `Posted ${formatAge(ageHours(pub, now))}` };
  const rel = parseRelativePosted(relative);
  if (rel) return { value: null, kind: "relative", ageHours: rel.maxAgeHours, label: rel.label };
  const upd = validDate(updated);
  if (upd) return { value: upd.toISOString(), kind: "updated", ageHours: null, label: `Updated ${formatAge(ageHours(upd, now))}` };
  return { value: null, kind: "unknown", ageHours: null, label: "Date unavailable" };
}

function ageHours(date, now) {
  return Math.max(0, (new Date(now).getTime() - date.getTime()) / 3600000);
}

function formatAge(hours) {
  if (hours < 1) return "under 1h ago";
  if (hours < 24) return `${Math.round(hours)}h ago`;
  const days = Math.round(hours / 24);
  return days < 60 ? `${days}d ago` : `${Math.round(days / 30)}mo ago`;
}

function parseRelativePosted(text = "") {
  const value = String(text || "").trim();
  if (!value) return null;
  if (/today/i.test(value)) return { label: "Posted today", maxAgeHours: 24 };
  if (/yesterday/i.test(value)) return { label: "Posted yesterday", maxAgeHours: 48 };
  const match = value.match(/(\d+)(\+)?\s*days?/i);
  if (!match) return null;
  const days = Number(match[1]);
  return { label: `Posted ${days}${match[2] ? "+" : ""} days ago`, maxAgeHours: match[2] ? null : (days + 1) * 24 };
}

const CITIZEN_RE = /\b(u\.?s\.?a?\.?|united states)\s+citizens?(?:hip)?\b[^.\n]{0,50}\b(required|only|must|mandatory)\b|\bmust\s+(?:be|hold|have)\b[^.\n]{0,40}\b(u\.?s\.?a?\.?|united states)\s+citizen|\bcitizens?\s+only\b|\b(?:u\.?s\.?|united states)\s+persons?\b[^.\n]{0,50}\b(required|only|must|itar|export)\b|\bgreen\s+card\s+holders?\s+only\b|\bpermanent\s+residents?\s+only\b/i;
const CLEARANCE_RE = /\b(active|current|existing|must\s+(?:have|hold|possess)|requires?|required)\b[^.\n]{0,50}\b(security\s+clearance|ts\/sci|top\s+secret|secret\s+clearance)\b|\b(security\s+clearance|ts\/sci|top\s+secret\s+clearance)\b[^.\n]{0,30}\b(required|mandatory)\b/i;
const SPONSORS_RE = /\b(we|company|employer|role|position|team)\b[^.\n]{0,40}\b(do\s+|will\s+|can\s+|does\s+|is\s+able\s+to\s+|are\s+able\s+to\s+)?(sponsor|sponsors|sponsoring)\b[^.\n]{0,30}\b(visas?|h-?1b|work\s+authori[sz]ation|immigration)\b|\b(visa|h-?1b|immigration)\s+(?:transfer\s+|transfers\s+)?sponsorship\b[^.\n]{0,25}\b(is\s+|are\s+)?(available|offered|provided|supported)\b|\bsponsor(?:s|ing)?\s+h-?1b\b|\bh-?1b\s+transfers?\b[^.\n]{0,20}\b(welcome|available|supported)\b/i;
const HEDGE_RE = /\b(every\s+(?:role|candidate)|all\s+roles|some\s+roles|certain\s+roles|case[- ]by[- ]case|may\s+(?:be|offer|sponsor)|might|limited|not\s+guaranteed|however|depending|consider)\b/i;
const OPTIONAL_REQUIREMENT_RE = /\b(not\s+required|beneficial|preferred|nice\s+to\s+have|a\s+plus|eligib\w+|ability\s+to\s+obtain|able\s+to\s+obtain|willing\w*\s+to\s+obtain)\b/i;
const SPONSOR_TOPIC_RE = /sponsor|visa|h-?1b|citizen|permanent\s+resident|green\s+card|clearance|u\.?s\.?\s+person|work\s+authori[sz]ation|authorized\s+to\s+work/i;
const CONFIRMED_H1B = { status: "confirmed", requiresSponsorship: true, authorizedToWorkInUS: true, currentVisaStatus: "H-1B", requiresH1BTransfer: true, isUSCitizenOrPR: false };

function clip(sentence) {
  const value = sentence.replace(/\s+/g, " ").trim();
  return value.length > 320 ? `${value.slice(0, 317)}…` : value;
}

export function classifySponsorship(description = "") {
  const sentences = String(description)
    .split(/(?<=[.!?])(?<!\b[A-Z]\.)\s+|\n+/)
    .filter((s) => SPONSOR_TOPIC_RE.test(s));
  let hedged = null;
  let positive = null;
  for (const sentence of sentences) {
    if (CITIZEN_RE.test(sentence) || CLEARANCE_RE.test(sentence)) {
      if (OPTIONAL_REQUIREMENT_RE.test(sentence)) {
        hedged ||= sentence;
        continue;
      }
      return { status: "citizenship_or_clearance", label: "Citizenship/clearance required", evidence: clip(sentence) };
    }
  }
  for (const sentence of sentences) {
    const verdict = classifyJobSponsorshipAndWorkAuth(sentence, CONFIRMED_H1B);
    const canSponsor = SPONSORS_RE.test(sentence);
    const isHedged = HEDGE_RE.test(sentence);
    if (verdict?.code === "sponsorship_conflict" && !(canSponsor && isHedged)) {
      return { status: "does_not_sponsor", label: "Does not sponsor", evidence: clip(sentence) };
    }
    if (verdict?.code === "sponsorship_ambiguous" || (canSponsor && isHedged)) hedged ||= sentence;
    else if (canSponsor) positive ||= sentence;
  }
  if (hedged) return { status: "unknown", label: "Unclear, check posting", evidence: clip(hedged) };
  if (positive) return { status: "sponsors", label: "Sponsors", evidence: clip(positive) };
  return { status: "unknown", label: "Sponsorship unknown", evidence: null };
}

export function buildJob(raw, source, fetchedAt) {
  const text = String(raw.descriptionText || "").trim();
  const descriptionStatus = text.length >= 200 ? "full" : text ? "summary" : "missing";
  const now = new Date(fetchedAt);
  const minYears = text ? extractMinimumYearsRequired(text) : [];
  const job = {
    id: `${source.id}:${raw.sourceJobId}`,
    source: source.type,
    sourceId: source.id,
    sourceJobId: String(raw.sourceJobId),
    url: String(raw.url || "").replace(/^http:\/\//i, "https://"),
    fetchedAt,
    title: String(raw.title || "").trim(),
    // Multi-employer boards carry the employer per posting; the board is kept as the source.
    company: String(raw.company || "").trim() || source.company,
    location: String(raw.location || "").trim() || "Location not listed",
    locationScope: raw.locationScope,
    workMode: inferWorkMode(raw.location, raw.workMode),
    employmentType: raw.employmentType || "",
    description: text.slice(0, MAX_DESCRIPTION_CHARS),
    descriptionStatus,
    postedAt: makePostedAt(raw.posted, now),
    // The board's own last-edit stamp, used to tell when a cached description is still current.
    sourceUpdatedAt: raw.posted?.updated || null,
    compensation: raw.compensation ? { text: raw.compensation, source: "posting" } : null,
    sponsorship: descriptionStatus === "missing" ? { status: "unknown", label: "Sponsorship unknown", evidence: null } : classifySponsorship(text),
    minimumYears: minYears.length ? Math.max(...minYears) : null,
    seeded: false,
    staleSince: null
  };
  return withCompatibilityFields(job);
}

const ATS_LABELS = {
  greenhouse: "Greenhouse",
  ashby: "Ashby",
  lever: "Lever",
  smartrecruiters: "SmartRecruiters",
  workable: "Workable",
  workday: "Workday",
  eightfold: "Eightfold",
  oraclehcm: "Oracle HCM",
  atlassian: "Atlassian",
  rippling: "Rippling",
  amazon: "Amazon Jobs",
  remotive: "Remotive",
  hn: "HN Who's Hiring",
  remoteok: "Remote OK",
  himalayas: "Himalayas",
  jobicy: "Jobicy",
  usajobs: "USAJobs"
};

export function withCompatibilityFields(job) {
  return {
    ...job,
    // A board listing matched to the employer's posting is applied to on the employer's form.
    ats: job.employerLinked && job.ats ? job.ats : ATS_LABELS[job.source] || job.source,
    postedHoursAgo: job.postedAt.ageHours,
    postedLabel: job.postedAt.label,
    h1bSponsor: job.sponsorship.status === "sponsors",
    sponsorshipType: job.sponsorship.label,
    visaTags: job.sponsorship.status === "sponsors" ? ["Sponsors"] : [],
    salaryDisplay: job.compensation?.text || "",
    roleType: job.employmentType || "",
    experienceLabel: job.minimumYears === null ? "Experience not listed" : `${job.minimumYears}+ years listed`,
    degreeLevel: ""
  };
}

export function hasExactPostingUrl(job) {
  try {
    const url = new URL(job.url);
    const targetId = String(job.employerLinked && job.employerJobId ? job.employerJobId : job.sourceJobId || "");
    return url.protocol === "https:" && targetId.length > 0 && url.href.includes(targetId.slice(0, 12));
  } catch {
    return false;
  }
}
