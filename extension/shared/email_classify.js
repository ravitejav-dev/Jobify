// Sorts job-search emails into categories and links each one to a tracked application.
// Runs on the subject, sender and the first part of the body only; nothing leaves the machine.

export const EMAIL_CATEGORIES = ["Interview", "Assessment", "Offer", "Rejection", "Recruiter", "Applied", "Verification", "Reminder", "Job alerts"];

// First match wins, so the order matters: a rejection often also says "thank you for applying".
const RULES = [
  ["Verification", /\b(verify your (email|account)|verification code|confirm your email|one[- ]time (pass)?code|security code|activate your account)\b/i],
  ["Offer", /\b(offer letter|pleased to (offer|extend)|extend(ing)? (you )?an offer|employment offer)\b/i],
  ["Rejection", /\b(unfortunately|not (to )?(move|moving) forward|decided to (pursue|proceed with|move forward with) other|other candidates|no longer (under consideration|being considered)|position has been filled|regret to inform|will not be (moving|proceeding)|not selected|we won'?t be moving)\b/i],
  ["Assessment", /\b(assessment|coding (challenge|exercise|test)|hackerrank|codesignal|codility|take[- ]home|online test|technical (test|exercise))\b/i],
  ["Interview", /\b(interview|phone screen|schedule (a|some) (time|call)|your availability|book a time|calendly\.com|meet with (our|the) (team|hiring))\b/i],
  ["Applied", /\b(thank(s| you) for (applying|your application|your interest)|application (was |has been )?(received|submitted)|we (have )?received your application)\b/i],
  ["Reminder", /\b(reminder|complete your application|finish your application|incomplete application)\b/i],
  ["Job alerts", /\b(job alert|jobs? (you may|for you|matching)|recommended jobs|new jobs|top jobs)\b/i],
  ["Recruiter", /\b(opportunit(y|ies)|your (background|profile|experience) (caught|stood|is a)|reach(ing)? out|open (role|position)|would you be (open|interested)|recruiter)\b/i]
];

const ALERT_SENDERS = /(jobs-noreply@linkedin|jobalerts|alert@indeed|noreply@glassdoor|@ziprecruiter|jobs@)/i;
const NOT_JOB = /\b(newsletter|unsubscribe from this list|order (confirmation|shipped)|receipt|invoice)\b/i;

export function classifyEmail({ from = "", subject = "", snippet = "" } = {}) {
  const head = `${subject}\n${snippet}`.slice(0, 3000);
  if (ALERT_SENDERS.test(from)) return "Job alerts";
  for (const [category, re] of RULES) {
    if (re.test(head)) {
      if (category === "Recruiter" && NOT_JOB.test(head)) return null;
      return category;
    }
  }
  return null;
}

const companyKey = (name) => String(name || "").toLowerCase().replace(/\b(inc|llc|ltd|corp|corporation|co|company|technologies|labs)\b\.?/g, "").replace(/[^a-z0-9]/g, "");

// The application whose company name appears in the sender or subject (then the body). Longest
// name wins so "Scale AI" beats "Scale". Short names need a whole-word match to avoid false hits.
export function matchApplication(message, applications = []) {
  const fields = [`${message.from || ""} ${message.subject || ""}`, String(message.snippet || "")];
  const candidates = [];
  for (const app of applications) {
    const name = String(app?.company || "").trim();
    const key = companyKey(name);
    if (!name || key.length < 3) continue;
    const re = new RegExp(`(^|[^a-z0-9])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i");
    const where = fields.findIndex((text) => re.test(text) || (key.length >= 5 && text.toLowerCase().replace(/[^a-z0-9]/g, "").includes(key)));
    if (where >= 0) candidates.push({ app, where, len: key.length });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.where - b.where || b.len - a.len || new Date(b.app.updatedAt || 0) - new Date(a.app.updatedAt || 0));
  return candidates[0].app;
}

const STAGE_FOR = {
  Rejection: { status: "Rejected", pipelineStage: "rejected" },
  Interview: { status: "Recruiter Screen", pipelineStage: "interview" },
  Assessment: { status: "Assessment", pipelineStage: "assessment" },
  Offer: { status: "Offer", pipelineStage: "offer" }
};
const RANK = { applied: 0, submitted: 0, assessment: 1, interview: 2, rejected: 3, offer: 4 };

// The tracker change an email implies, or null. Only submitted applications move, only forward,
// and only for mail that arrived after the application was created.
export function trackerUpdateFor(category, app, messageDate) {
  const next = STAGE_FOR[category];
  if (!next || !app) return null;
  const now = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (!/applied|submitted|interview|screen|assessment|final round/.test(now)) return null;
  const created = Date.parse(app.appliedAt || app.createdAt || "") || 0;
  if (created && Date.parse(messageDate || "") < created) return null;
  const current = /offer/.test(now) ? 4 : /reject/.test(now) ? 3 : /interview|screen|final round/.test(now) ? 2 : /assessment/.test(now) ? 1 : 0;
  if (RANK[next.pipelineStage] <= current && !(next.pipelineStage === "rejected" && current < 3)) return null;
  return next;
}
