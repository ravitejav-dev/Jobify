#!/usr/bin/env node
// Read-only: loads each staffing agency's public careers page and records which job platform it uses.
// Only platforms with a public, unauthenticated job feed can become live sources.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const agencies = JSON.parse(fs.readFileSync(path.join(ROOT, "backend/staffing_agencies.json"), "utf8"));
const PATTERNS = [
  ["greenhouse", /(?:boards|job-boards)\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i],
  ["greenhouse", /boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/i],
  ["lever", /jobs\.lever\.co\/([a-z0-9_-]+)/i],
  ["ashby", /jobs\.ashbyhq\.com\/([a-z0-9_.-]+)/i],
  ["smartrecruiters", /(?:careers|jobs)\.smartrecruiters\.com\/([A-Za-z0-9_-]+)/i],
  ["workday", /([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/],
  ["workable", /apply\.workable\.com\/([a-z0-9_-]+)/i],
  ["recruitee", /([a-z0-9-]+)\.recruitee\.com/i],
  ["breezy", /([a-z0-9-]+)\.breezy\.hr/i],
  ["bullhorn", /(public-rest\d+\.bullhornstaffing\.com(?::\d+)?\/rest-services\/[A-Za-z0-9]+)/i],
  ["bullhorn_portal", /bullhornstaffing\.com|bullhorn/i],
  ["jobdiva", /jobdiva\.com\/portal/i],
  ["ceipal", /ceipal\.com/i],
  ["icims", /([a-z0-9-]+)\.icims\.com/i],
  ["jobvite", /jobs\.jobvite\.com\/([a-z0-9_-]+)/i],
  ["phenom", /phenompeople|phenom\.com/i],
  ["jazzhr", /([a-z0-9-]+)\.applytojob\.com/i],
  ["avature", /avature\.net/i],
  ["careerbuilder", /jobs\.net\b|careerbuilder/i],
  ["dayforce", /dayforcehcm\.com/i],
  ["ultipro", /ultipro\.com|ukg\.net/i],
  ["paylocity", /paylocity\.com/i],
  ["zoho", /zohorecruit/i],
  ["jobscore", /jobscore\.com/i]
];

async function inspect(agency) {
  const started = Date.now();
  try {
    const res = await fetch(agency.url, { redirect: "follow", headers: { "User-Agent": "JobifyLocal/2.0 (read-only careers check)" }, signal: AbortSignal.timeout(12000) });
    const html = (await res.text()).slice(0, 600000);
    const haystack = `${res.url}\n${html}`;
    const found = [];
    for (const [type, re] of PATTERNS) {
      const match = haystack.match(re);
      if (match && !found.some((item) => item.type === type)) found.push({ type, match: match.slice(1).filter(Boolean) });
    }
    return { name: agency.name, url: agency.url, finalUrl: res.url, status: res.status, platforms: found, ms: Date.now() - started };
  } catch (err) {
    return { name: agency.name, url: agency.url, status: 0, error: String(err.cause?.code || err.name || err.message).slice(0, 60), platforms: [], ms: Date.now() - started };
  }
}

const results = [];
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < agencies.length) results.push(await inspect(agencies[next++]));
}));
const out = process.argv[2] || path.join(ROOT, ".tmp_agency_discovery.json");
fs.writeFileSync(out, JSON.stringify(results, null, 2));
const tally = {};
for (const item of results) {
  const key = item.platforms[0]?.type || (item.status ? `unknown(${item.status})` : `error:${item.error}`);
  tally[key] = (tally[key] || 0) + 1;
}
console.log(JSON.stringify(tally, null, 1));
