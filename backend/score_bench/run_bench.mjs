// Match-score bench: scores 53 saved real postings with the feed's own scoring code and compares
// each against a hand label for one fictional candidate. Offline, no browser, a few seconds.
//   node backend/score_bench/run_bench.mjs                  # print report, write reports/latest.json
//   node backend/score_bench/run_bench.mjs --verbose        # also list every job
//   node backend/score_bench/run_bench.mjs --save-baseline  # move the baseline (only on purpose)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildJob } from "../../extension/shared/jobs/normalize.js";
import { scoreJob } from "../../extension/shared/jobs/pipeline.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => JSON.parse(fs.readFileSync(path.join(HERE, f), "utf8"));

// Same line the Hub draws: "Strong matches are 65% or more".
export const STRONG_AT = 65;
export const MAYBE_AT = 40;
const ORDER = { strong: 3, maybe: 2, poor: 1, blocked: 0 };

export function predictedLabel(match) {
  if ((match.blockers || []).length) return "blocked";
  if (match.score === null || match.score === undefined) return "unscored";
  if (match.score >= STRONG_AT) return "strong";
  if (match.score >= MAYBE_AT) return "maybe";
  return "poor";
}

// Where the Hub would place the job: anything blocked sinks, then by score. Unscored sits with poor.
function rankValue(match) {
  if ((match.blockers || []).length) return -1;
  return match.score ?? 0;
}

export function summarize(rows) {
  const n = rows.length;
  const agree = rows.filter((r) => r.label === r.predicted).length;
  const confusion = {};
  for (const r of rows) {
    confusion[r.label] ||= {};
    confusion[r.label][r.predicted] = (confusion[r.label][r.predicted] || 0) + 1;
  }
  const isBlocked = (r) => r.predicted === "blocked";
  const wrongBlocks = rows.filter((r) => isBlocked(r) && r.label !== "blocked");
  const missedBlocks = rows.filter((r) => r.label === "blocked" && !isBlocked(r));
  const strong = rows.filter((r) => r.label === "strong");
  const ranked = [...rows].sort((a, b) => b.rank - a.rank || a.benchId.localeCompare(b.benchId));
  const top10 = ranked.slice(0, 10);
  let pairs = 0;
  let ordered = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = rows[i];
      const b = rows[j];
      if (ORDER[a.label] === ORDER[b.label]) continue;
      pairs++;
      const hi = ORDER[a.label] > ORDER[b.label] ? a : b;
      const lo = hi === a ? b : a;
      if (hi.rank > lo.rank) ordered++;
      else if (hi.rank === lo.rank) ordered += 0.5;
    }
  }
  return {
    jobs: n,
    agreementPct: Math.round((agree / n) * 1000) / 10,
    unscored: rows.filter((r) => r.predicted === "unscored").length,
    // Jobs hidden as blocked that the candidate could apply to: the costliest mistake.
    wrongBlocks: wrongBlocks.map((r) => r.benchId),
    // Postings that rule the candidate out but still look applicable.
    missedBlocks: missedBlocks.map((r) => r.benchId),
    strongFound: `${strong.filter((r) => r.predicted === "strong").length} of ${strong.length}`,
    top10: {
      strongOrMaybe: top10.filter((r) => r.label === "strong" || r.label === "maybe").length,
      poorOrBlocked: top10.filter((r) => r.label === "poor" || r.label === "blocked").length,
      jobs: top10.map((r) => `${r.label}:${r.score ?? "-"} ${r.title} (${r.company})`)
    },
    // Of every pair with different labels, how often the better job ranks higher (0.5 = coin flip).
    pairOrderPct: pairs ? Math.round((ordered / pairs) * 1000) / 10 : null,
    confusion
  };
}

export function runBench() {
  const { capturedAt, jobs } = read("jobs.json");
  const { labels } = read("labels.json");
  const candidate = read("bench_candidate.json");
  const byId = new Map(labels.map((l) => [l.benchId, l]));
  const rows = jobs.map((entry) => {
    const job = buildJob(entry.raw, entry.source, capturedAt);
    const match = scoreJob(job, candidate.profile, candidate.evidenceBank);
    const lab = byId.get(entry.benchId);
    if (!lab) throw new Error(`No label for ${entry.benchId}`);
    return {
      benchId: entry.benchId,
      title: job.title,
      company: job.company,
      label: lab.label,
      why: lab.why,
      predicted: predictedLabel(match),
      score: match.score ?? null,
      rank: rankValue(match),
      blockers: match.blockers || [],
      note: match.note || "",
      sponsorship: job.sponsorship.status
    };
  });
  return { rows, summary: summarize(rows) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { rows, summary } = runBench();
  const verbose = process.argv.includes("--verbose");
  console.log(`Match-score bench: ${summary.jobs} jobs`);
  console.log(`  Label agreement: ${summary.agreementPct}%   Better job ranked higher: ${summary.pairOrderPct}% of pairs`);
  console.log(`  Strong jobs found: ${summary.strongFound}   Unscored: ${summary.unscored}`);
  console.log(`  Wrongly blocked: ${summary.wrongBlocks.length}   Missed blocks: ${summary.missedBlocks.length}`);
  console.log(`  Top 10: ${summary.top10.strongOrMaybe} strong/maybe, ${summary.top10.poorOrBlocked} poor/blocked`);
  for (const line of summary.top10.jobs) console.log(`    ${line}`);
  console.log("  Label -> predicted:", JSON.stringify(summary.confusion));
  console.log("\nDisagreements:");
  for (const r of rows.filter((x) => verbose || x.label !== x.predicted)) {
    console.log(`  [${r.label} -> ${r.predicted}${r.score !== null ? ` ${r.score}` : ""}] ${r.title} (${r.company})`);
    if (r.blockers.length) console.log(`      blockers: ${r.blockers.join(" | ").slice(0, 220)}`);
    if (r.note) console.log(`      note: ${r.note.slice(0, 160)}`);
    console.log(`      label: ${r.why}`);
  }
  const reports = path.join(HERE, "reports");
  fs.mkdirSync(reports, { recursive: true });
  const report = { at: new Date().toISOString(), summary, rows };
  fs.writeFileSync(path.join(reports, "latest.json"), `${JSON.stringify(report, null, 2)}\n`);
  const basePath = path.join(reports, "baseline.json");
  if (process.argv.includes("--save-baseline")) {
    fs.writeFileSync(basePath, `${JSON.stringify(report, null, 2)}\n`);
    console.log("\nSaved as the new baseline.");
  } else if (fs.existsSync(basePath)) {
    const base = JSON.parse(fs.readFileSync(basePath, "utf8")).summary;
    console.log(`\nVs baseline: agreement ${base.agreementPct}% -> ${summary.agreementPct}%, pair order ${base.pairOrderPct}% -> ${summary.pairOrderPct}%, wrong blocks ${base.wrongBlocks.length} -> ${summary.wrongBlocks.length}, missed blocks ${base.missedBlocks.length} -> ${summary.missedBlocks.length}`);
  }
}
