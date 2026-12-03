// Auto Apply lanes and run times.
// A lane is one saved search: its own filters and minimum match score. All lanes share one
// daily limit, and the best matches across lanes go first. Run times are hours of the day
// (local clock); with none set, Auto Apply checks on its interval instead.

export const MAX_LANES = 5;
export const MAX_RUN_TIMES = 4;

const clampScore = (n, fallback) => Math.min(100, Math.max(0, Number.isFinite(Number(n)) ? Number(n) : fallback));

function cleanLane(lane, index, fallbackScore) {
  const name = String(lane?.name || "").replace(/\s+/g, " ").trim().slice(0, 40) || (index === 0 ? "Default" : `Lane ${index + 1}`);
  return {
    id: String(lane?.id || `lane_${index + 1}`).slice(0, 40),
    name,
    enabled: lane?.enabled !== false,
    minScore: clampScore(lane?.minScore, fallbackScore),
    // Which verified work this lane's resumes lead with (emphasis only; facts are still checked).
    resumeFocus: String(lane?.resumeFocus || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 300),
    filters: lane?.filters && typeof lane.filters === "object" && !Array.isArray(lane.filters) ? lane.filters : {}
  };
}

// Older configs had one filter set and one score; they become the first lane.
export function normalizeAutoConfig(config = {}) {
  const minScore = clampScore(config.minScore, 70);
  const rawLanes = Array.isArray(config.lanes) && config.lanes.length ? config.lanes : [{ id: "default", name: "Default", minScore, filters: config.filters || {} }];
  const seen = new Set();
  const lanes = rawLanes
    .slice(0, MAX_LANES)
    .map((lane, i) => cleanLane(lane, i, minScore))
    .map((lane) => {
      let id = lane.id;
      while (seen.has(id)) id = `${id}_x`;
      seen.add(id);
      return { ...lane, id };
    });
  const runHours = [...new Set((Array.isArray(config.runHours) ? config.runHours : []).map(Number).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23))]
    .sort((a, b) => a - b)
    .slice(0, MAX_RUN_TIMES);
  return { ...config, minScore, lanes, runHours };
}

// The next scheduled run after `now`, or null when no run times are set.
export function nextRunAt(runHours = [], now = new Date()) {
  if (!runHours.length) return null;
  for (let day = 0; day < 2; day++) {
    for (const hour of runHours) {
      const at = new Date(now);
      at.setDate(at.getDate() + day);
      at.setHours(hour, 0, 0, 0);
      if (at > now) return at;
    }
  }
  return null;
}

// jobsByLane: [{ lane, jobs }]. Keeps each lane's jobs at or above its score, then fills the shared
// room with the best matches first. A job found by two lanes counts once, under the first lane.
export function pickAcrossLanes(jobsByLane = [], room = 0) {
  const byId = new Map();
  for (const { lane, jobs } of jobsByLane) {
    if (!lane?.enabled) continue;
    for (const job of jobs || []) {
      if (!Number.isFinite(job?.matchScore) || job.matchScore < lane.minScore) continue;
      if (!byId.has(job.id)) byId.set(job.id, { job, lane });
    }
  }
  return [...byId.values()]
    .sort((a, b) => b.job.matchScore - a.job.matchScore || (a.job.postedAt?.ageHours ?? 1e9) - (b.job.postedAt?.ageHours ?? 1e9))
    .slice(0, Math.max(0, room));
}
