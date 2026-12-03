// "Best match" order for the feed. The match % shown on each job stays the honest score; only the
// order changes, so that:
// - a fresh posting beats an equally good one that has been open for months (old postings are
//   often filled or no longer reviewed), and
// - one company with many near-identical openings can't fill the whole first page.

// Points taken off the sort key (never off the shown score) for a posting's age.
export function agePenalty(ageHours) {
  const hours = Number(ageHours);
  if (ageHours === null || ageHours === undefined || !Number.isFinite(hours)) return 8;
  const days = Math.max(0, hours / 24);
  if (days <= 7) return 0;
  if (days <= 30) return ((days - 7) / 23) * 8;
  if (days <= 90) return 8 + ((days - 30) / 60) * 10;
  return Math.min(30, 18 + ((days - 90) / 90) * 12);
}

// Each further opening from a company already placed higher costs this many points.
export const COMPANY_REPEAT_PENALTY = 5;

const companyKey = (job) => String(job?.company || "").trim().toLowerCase();

// Sorts jobs (each with matchScore, match.blockers and postedAt.ageHours) into best-match order.
// Jobs with blockers always come after jobs without; unscored jobs come after scored ones.
export function bestMatchOrder(jobs = []) {
  const blocked = (job) => Number((job?.match?.blockers || []).length > 0);
  const age = (job) => job?.postedAt?.ageHours ?? null;
  const scored = (job) => Number.isFinite(job?.matchScore);
  const base = (job) => (scored(job) ? job.matchScore - agePenalty(age(job)) : -1000);
  const byKey = (key) => (a, b) =>
    blocked(a) - blocked(b) || key(b) - key(a) || (age(a) ?? 1e9) - (age(b) ?? 1e9);

  const first = [...jobs].sort(byKey(base));
  const seen = new Map();
  const repeat = new Map();
  for (const job of first) {
    const co = companyKey(job);
    const n = co ? seen.get(co) || 0 : 0;
    if (co) seen.set(co, n + 1);
    repeat.set(job, n);
  }
  const spread = (job) => base(job) - (scored(job) ? COMPANY_REPEAT_PENALTY * (repeat.get(job) || 0) : 0);
  return first.sort(byKey(spread));
}
