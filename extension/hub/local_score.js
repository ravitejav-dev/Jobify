// The web Hub scores jobs itself, with the same scoreJob the extension runs, from the scoring-only
// slice of the local profile that server.py serves. No extension needed.
import { scoreJob } from "/shared/jobs/pipeline.js";
import { resolveRuntimeEvidenceBank } from "/shared/verified_tailor.js";

let profilePromise = null;

export function loadScoreProfile({ fetchImpl = fetch, force = false } = {}) {
  if (!profilePromise || force) {
    profilePromise = fetchImpl("/api/score-profile", { cache: "no-store" })
      .then((resp) => (resp.ok ? resp.json() : null))
      .then((data) => {
        if (!data?.ok || !data.profile) return null;
        const evidenceBank = data.evidenceBank ? resolveRuntimeEvidenceBank(data.evidenceBank, { profile: data.profile }) : null;
        return { profile: data.profile, evidenceBank };
      })
      .catch(() => null);
  }
  return profilePromise;
}

const yieldToPage = () => new Promise((resolve) => setTimeout(resolve, 0));

// Scores every job that has its full description, a chunk at a time so the page stays responsive.
// Jobs without one keep the Hub's own unscored view.
export async function scoreJobsLocally(jobs = [], { profile, evidenceBank }, { chunk = 120, isCancelled = () => false } = {}) {
  const scores = new Map();
  const todo = jobs.filter((job) => job?.id && job.descriptionStatus === "full");
  for (let i = 0; i < todo.length; i += chunk) {
    if (isCancelled()) return null;
    for (const job of todo.slice(i, i + chunk)) {
      try {
        scores.set(job.id, scoreJob(job, profile, evidenceBank));
      } catch (err) {
        console.warn("[Jobify] Could not score", job.id, err);
      }
    }
    if (i + chunk < todo.length) await yieldToPage();
  }
  return scores;
}
