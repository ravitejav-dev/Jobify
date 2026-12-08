// Captures real public job postings for the match-score bench (read-only GETs to public job APIs).
// Saves each posting's raw fields, so the bench rebuilds them with the same code the feed uses.
//   node backend/score_bench/capture_jobs.mjs            # writes jobs.json (refuses to overwrite)
//   node backend/score_bench/capture_jobs.mjs --force    # replace the set (also replace the labels!)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JOB_SOURCES } from "../../extension/shared/jobs/registry.js";
import { fetchSource } from "../../extension/shared/jobs/pipeline.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "jobs.json");
if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.error("jobs.json exists. Its labels were written against these exact postings; use --force only with new labels.");
  process.exit(1);
}

const SOURCE_IDS = [
  "greenhouse:stripe", "greenhouse:databricks", "greenhouse:discord", "greenhouse:cloudflare", "greenhouse:coinbase",
  "greenhouse:airbnb", "greenhouse:datadog", "greenhouse:scaleai", "greenhouse:anthropic",
  "ashby:openai", "ashby:notion", "ashby:ramp", "ashby:replit", "ashby:supabase", "ashby:harvey",
  "lever:palantir", "lever:spotify", "lever:zoox", "lever:wealthfront", "lever:waabi",
  "usajobs:it", "remotive:software-dev"
];

// Kinds of postings the bench needs, so the set isn't 60 copies of "Software Engineer".
const BUCKETS = [
  ["core_swe", /^(?!.*\b(senior|sr\.?|staff|principal|lead|manager|director|head|intern|new grad)\b).*\b(software|backend|back-end|full[- ]?stack|platform|infrastructure)\b.*\bengineer\b/i, 12],
  ["ai_ml", /^(?!.*\b(staff|principal|manager|director|head)\b).*\b(machine learning|ml|ai|applied ai|llm|research engineer)\b/i, 9],
  ["senior", /^(?!.*\b(staff|principal|manager|director)\b).*\b(senior|sr\.?)\b.*\bengineer/i, 7],
  ["staff_plus", /\b(staff|principal|distinguished|engineering manager|director|head of)\b/i, 5],
  ["early", /\b(intern|internship|new grad|university|early career|entry[- ]level|graduate)\b/i, 4],
  ["frontend_mobile", /^(?!.*\b(staff|principal|manager)\b).*\b(frontend|front-end|ios|android|mobile|web)\b.*\bengineer/i, 4],
  ["data", /^(?!.*\b(staff|principal|manager)\b).*\b(data engineer|analytics engineer|data scientist)\b/i, 4],
  ["security", /\bsecurity\b.*\bengineer|\bengineer\b.*\bsecurity\b/i, 3],
  ["non_eng", /\b(account executive|sales|recruit|marketing|designer|product manager|counsel|finance|operations|customer success|support)\b/i, 7],
  ["other_eng", /\b(hardware|mechanical|electrical|firmware|embedded|robotics|test engineer|solutions engineer|sales engineer|forward deployed)\b/i, 5]
];

const sources = SOURCE_IDS.map((id) => JOB_SOURCES.find((s) => s.id === id)).filter(Boolean);
const picked = [];
const seenTitles = new Set();
const counts = Object.fromEntries(BUCKETS.map(([k]) => [k, 0]));
const pool = [];
for (const source of sources) {
  try {
    const res = await fetchSource(source, { timeoutMs: 15000 });
    const jobs = (res.jobs || []).filter((j) => j.descriptionStatus === "full" && j.description.length >= 600);
    console.log(`${source.id}: ${jobs.length} postings with full descriptions`);
    for (const job of jobs) pool.push({ job, source });
  } catch (err) {
    console.log(`${source.id}: failed (${String(err?.message || err).slice(0, 80)})`);
  }
}
// Spread picks across boards: walk the pool round-robin by source.
const bySource = new Map();
for (const item of pool) {
  if (!bySource.has(item.source.id)) bySource.set(item.source.id, []);
  bySource.get(item.source.id).push(item);
}
const queues = [...bySource.values()];
let progress = true;
while (progress && picked.length < 62) {
  progress = false;
  for (const queue of queues) {
    const item = queue.shift();
    if (!item) continue;
    progress = true;
    const title = item.job.title;
    const key = `${item.job.company}|${title}`.toLowerCase();
    if (seenTitles.has(key)) continue;
    const bucket = BUCKETS.find(([k, re, cap]) => re.test(title) && counts[k] < cap);
    if (!bucket) continue;
    counts[bucket[0]]++;
    seenTitles.add(key);
    const j = item.job;
    picked.push({
      benchId: `${j.sourceId}:${j.sourceJobId}`.replace(/[^a-zA-Z0-9:_-]/g, "_"),
      bucket: bucket[0],
      source: { id: item.source.id, type: item.source.type, company: item.source.company },
      raw: {
        sourceJobId: j.sourceJobId,
        title: j.title,
        company: j.company,
        url: j.url,
        location: j.location,
        locationScope: j.locationScope,
        workMode: j.workMode === "Unknown" ? "" : j.workMode,
        employmentType: j.employmentType,
        compensation: j.compensation?.text || "",
        posted: { published: null, updated: null },
        descriptionText: j.description
      }
    });
  }
}
fs.writeFileSync(OUT, `${JSON.stringify({ capturedAt: new Date().toISOString(), jobs: picked }, null, 2)}\n`);
console.log(`Saved ${picked.length} postings:`, counts);
