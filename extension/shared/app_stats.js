// Numbers for the Dashboard's "Today" panel, computed only from the tracker (nothing estimated).
const SUBMITTED_RE = /applied|submitted|interview|offer|screen|assessment|final round|rejected/;

function kind(app = {}) {
  const value = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (SUBMITTED_RE.test(value)) return "submitted";
  if (/skip/.test(value)) return "skipped";
  if (/fail/.test(value)) return "failed";
  if (/needs|held|hold|dry/.test(value)) return "needs_you";
  if (/flight|queued|tailor|filling|filled|started/.test(value)) return "in_flight";
  return "saved";
}

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfDay = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const time = (value) => {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? t : null;
};

// Why a job is waiting on the user, in a few words. holdText maps hold reasons to labels.
export function waitingReason(app = {}, holdText = {}) {
  const fields = (Array.isArray(app.errorFields) ? app.errorFields : []).filter((f) => f && f.input !== "file" && f.input !== "consent" && f.kind !== "file");
  if ((app.consentItems || []).length) return "Consent needed";
  if (fields.length) return "Questions to answer";
  if (app.holdReason && holdText[app.holdReason]) return holdText[app.holdReason];
  if (app.holdReason) return String(app.holdReason).replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  return "Needs a look";
}

export function applicationStats(applications = [], { now = Date.now(), holdText = {} } = {}) {
  const today = startOfDay(now);
  const weekAgo = now - 7 * DAY_MS;
  let submittedToday = 0;
  let submittedWeek = 0;
  let startedToday = 0;
  let needsYou = 0;
  let inFlight = 0;
  const reasons = new Map();
  const minutes = [];
  let finishedWeek = 0;
  for (const app of applications) {
    const k = kind(app);
    const created = time(app.createdAt);
    if (created !== null && created >= today) startedToday++;
    if (k === "submitted") {
      const at = time(app.appliedAt) ?? time(app.updatedAt);
      if (at !== null && at >= today) submittedToday++;
      if (at !== null && at >= weekAgo) {
        submittedWeek++;
        finishedWeek++;
        const secs = Number(app.elapsedSeconds);
        // Runs Jobify carried out itself; rows marked as applied by hand have no run time.
        // Longer than a run may take means it sat waiting, not working; old rows recorded that.
        if (Number.isFinite(secs) && secs > 0 && secs <= 30 * 60) minutes.push(secs / 60);
      }
    }
    if (k === "needs_you") {
      needsYou++;
      const reason = waitingReason(app, holdText);
      reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    if (k === "in_flight") inFlight++;
    const updated = time(app.updatedAt) ?? created;
    if (updated !== null && updated >= weekAgo && ["needs_you", "failed"].includes(k)) finishedWeek++;
  }
  minutes.sort((a, b) => a - b);
  const median = minutes.length ? minutes[Math.floor((minutes.length - 1) / 2)] : null;
  return {
    submittedToday,
    submittedWeek,
    startedToday,
    needsYou,
    inFlight,
    topReasons: [...reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([label, count]) => ({ label, count })),
    medianRunMinutes: median === null ? null : Math.round(median * 10) / 10,
    runsMeasured: minutes.length,
    // Share of this week's finished runs that reached the employer, not counting skips.
    sentShareWeek: finishedWeek ? Math.round((submittedWeek / finishedWeek) * 100) : null
  };
}

export function needsYouCount(applications = []) {
  return (Array.isArray(applications) ? applications : []).filter((app) => kind(app) === "needs_you").length;
}

// Jobs that started waiting on the user between two versions of the tracker.
export function newlyWaiting(before = [], after = []) {
  const was = new Map((Array.isArray(before) ? before : []).map((app) => [app.id, kind(app)]));
  return (Array.isArray(after) ? after : []).filter((app) => app?.id && kind(app) === "needs_you" && was.get(app.id) !== "needs_you");
}

// One browser notification for a batch of jobs that need the user (no answers or personal details in it).
export function needsYouNotice(apps = [], holdText = {}) {
  if (!apps.length) return null;
  if (apps.length === 1) {
    const app = apps[0];
    return { title: `${app.company || "An application"} needs you`, message: `${app.role || "Application"}: ${waitingReason(app, holdText)}. Open Jobify to finish it.` };
  }
  const names = [...new Set(apps.map((app) => app.company).filter(Boolean))];
  return { title: `${apps.length} applications need you`, message: `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}. Open Jobify to finish them.` };
}
