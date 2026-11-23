#!/usr/bin/env node
// Read-only live feed check. It reads public job endpoints and sends no personal data.
// Workday's public search endpoint uses POST for its search filters; nothing is created there.
import fs from "node:fs";
import { refreshJobFeed, feedSummary } from "../extension/shared/jobs/pipeline.js";
import { hasExactPostingUrl } from "../extension/shared/jobs/normalize.js";

// A USAJobs key in the gitignored local_secrets.json turns that source on; without one it reports "disabled".
let credentials = {};
try {
  const secrets = JSON.parse(fs.readFileSync(new URL("../extension/shared/local_secrets.json", import.meta.url), "utf8"));
  credentials = { usajobsApiKey: secrets.usajobsApiKey || "", usajobsEmail: secrets.usajobsEmail || "" };
} catch {
  credentials = {};
}
const feed = await refreshJobFeed({ timeoutMs: 12000, credentials });
const summary = feedSummary(feed);
const rows = feed.health.map((h) => ({
  source: h.sourceId,
  status: h.status,
  seen: h.postingsSeen,
  usable: h.jobCount,
  detailFailures: h.detailFailures,
  latencyMs: h.latencyMs,
  lastError: h.lastError ? `${h.lastError.type}: ${h.lastError.message}` : ""
}));
console.table(rows);
const bad = {
  seeded: feed.jobs.filter((j) => j.seeded).length,
  inexactUrls: feed.jobs.filter((j) => !hasExactPostingUrl(j)).map((j) => j.url).slice(0, 10),
  inventedDates: feed.jobs.filter((j) => j.postedAt.kind === "unknown" && j.postedAt.ageHours !== null).length,
  sponsorsWithoutEvidence: feed.jobs.filter((j) => j.sponsorship.status === "sponsors" && !j.sponsorship.evidence).length
};
const successRate = summary.sources ? summary.healthy / summary.sources : 0;
const sponsorship = {};
for (const job of feed.jobs) sponsorship[job.sponsorship.status] = (sponsorship[job.sponsorship.status] || 0) + 1;
const dates = {};
for (const job of feed.jobs) dates[job.postedAt.kind] = (dates[job.postedAt.kind] || 0) + 1;
console.log(JSON.stringify({ totalJobs: summary.total, healthySources: summary.healthy, sources: summary.sources, successRate: Number(successRate.toFixed(3)), sponsorship, dates, bad }, null, 2));
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ summary, rows, bad, sponsorship, dates }, null, 2));
const ok = successRate >= 0.8 && !bad.seeded && !bad.inexactUrls.length && !bad.inventedDates && !bad.sponsorsWithoutEvidence;
if (!ok) console.error("Live feed check failed.");
process.exit(ok ? 0 : 1);
