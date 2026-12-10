import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { classifySponsorship, hasExactPostingUrl, htmlToText, locationScope, makePostedAt } from "../extension/shared/jobs/normalize.js";
import {
  parseAmazonList,
  parseAtlassianList,
  parseHnHiringThread,
  parseAshbyList,
  parseEightfoldPcsxDetail,
  parseEightfoldPcsxList,
  parseEightfoldV2Detail,
  parseEightfoldV2List,
  parseGreenhouseDetail,
  parseGreenhouseList,
  parseHimalayasList,
  parseJobicyList,
  parseLeverList,
  parseOracleHcmDetail,
  parseOracleHcmList,
  parseRemoteOkList,
  parseRemotiveList,
  parseRipplingDetail,
  parseRipplingList,
  parseSmartRecruitersDetail,
  parseSmartRecruitersList,
  parseUsaJobsList,
  parseWorkableDetail,
  parseWorkableList,
  parseWorkdayDetail,
  parseWorkdayList
} from "../extension/shared/jobs/parsers.js";
import { explainEmptyQuery, feedSummary, fetchJson, fetchSource, hydrateJob, mergeJobs, queryJobs, refreshJobFeed, scoreJob } from "../extension/shared/jobs/pipeline.js";
import { getJobFeed, resetJobFeedForTests } from "../extension/shared/jobs/store.js";
import { setFeedBackendForTests } from "../extension/shared/jobs/feed_db.js";
import { isAllowedSourceUrl, JOB_SOURCES, sourceListUrl } from "../extension/shared/jobs/registry.js";
import { canonicalJobUrl, findTrackedApplication, isJobExcluded } from "../extension/shared/jobs/applied_match.js";
import { applicationStats, needsYouCount, needsYouNotice, newlyWaiting, waitingReason } from "../extension/shared/app_stats.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOW = new Date("2026-11-18T12:00:00Z");
const noWait = async () => {};
const DESCRIPTION = "Build Python and TypeScript services for production systems. ".repeat(6);
const gh = { id: "greenhouse:acme", type: "greenhouse", slug: "acme", company: "Acme" };
const lever = { id: "lever:acme", type: "lever", slug: "acme", company: "Acme" };
const workday = { id: "workday:acme", type: "workday", slug: "acme", company: "Acme", host: "https://acme.wd1.myworkdayjobs.com", tenant: "acme", site: "Careers" };

const greenhousePayload = {
  jobs: [{ id: 11, title: "Software Engineer", absolute_url: "https://job-boards.greenhouse.io/acme/jobs/11", location: { name: "Remote - United States" }, first_published: "2026-11-18T10:00:00Z", updated_at: "2026-11-18T11:00:00Z" }]
};

function respond(routes) {
  return async (url) => {
    const route = Object.entries(routes).find(([part]) => String(url).includes(part));
    if (!route) return new Response("{}", { status: 404 });
    const value = typeof route[1] === "function" ? route[1]() : route[1];
    return value instanceof Response ? value : Response.json(value);
  };
}

test("every parser reads its public API shape", () => {
  const [greenhouse] = parseGreenhouseList(greenhousePayload);
  assert.equal(greenhouse.sourceJobId, "11");
  assert.equal(greenhouse.locationScope, "us");
  assert.match(parseGreenhouseDetail({ content: "&lt;p&gt;Hello &amp;amp; welcome&lt;/p&gt;" }).descriptionText, /Hello & welcome/);

  const [ashby] = parseAshbyList({ jobs: [{ id: "a1", title: "ML Engineer", jobUrl: "https://jobs.ashbyhq.com/acme/a1", location: "New York", publishedAt: "2026-11-17T12:00:00Z", isListed: true, workplaceType: "Hybrid", descriptionPlain: DESCRIPTION, address: { postalAddress: { addressCountry: "United States" } }, compensation: { compensationTierSummary: "$100K – $150K" } }] });
  assert.equal(ashby.compensation, "$100K – $150K");
  assert.equal(ashby.locationScope, "us");
  assert.equal(parseAshbyList({ jobs: [{ id: "x", title: "T", jobUrl: "https://x", isListed: false }] }).length, 0);

  const [leverJob] = parseLeverList([{ id: "l1", text: "Backend Engineer", hostedUrl: "https://jobs.lever.co/acme/l1", country: "US", createdAt: 1763467200000, categories: { location: "Austin, TX", commitment: "Full-time" }, descriptionPlain: DESCRIPTION, workplaceType: "onsite" }]);
  assert.equal(leverJob.employmentType, "Full-time");

  const [sr] = parseSmartRecruitersList({ content: [{ id: "9", name: "Data Engineer", ref: "https://api.smartrecruiters.com/v1/companies/Acme/postings/9", releasedDate: "2026-11-18T01:00:00Z", location: { country: "us", fullLocation: "Boston, MA", remote: true } }] }, { slug: "Acme" });
  assert.equal(sr.workMode, "Remote");
  assert.equal(parseSmartRecruitersDetail({ active: false, jobAd: { sections: { jobDescription: { text: "<p>Role</p>" } } } }).closed, true);

  const [wd] = parseWorkdayList({ jobPostings: [{ title: "Engineer", externalPath: "/job/US-CA/Engineer_R1", locationsText: "US, CA, Santa Clara", postedOn: "Posted Today" }] }, workday);
  assert.equal(wd.url, "https://acme.wd1.myworkdayjobs.com/Careers/job/US-CA/Engineer_R1");
  assert.equal(parseWorkdayDetail({ jobPostingInfo: { jobDescription: "<p>Role</p>", startDate: "2026-11-01", posted: false, country: { descriptor: "United States" } } }).closed, true);
  assert.throws(() => parseGreenhouseList({ nope: true }), /not a list/);
  assert.throws(() => parseWorkdayDetail({}), /jobPostingInfo/);
});

test("dates are real, labeled correctly, and unknown dates are not invented", () => {
  assert.equal(makePostedAt({ published: "2026-11-18T10:00:00Z" }, NOW).label, "Posted 2h ago");
  const updated = makePostedAt({ updated: "2026-11-18T10:00:00Z" }, NOW);
  assert.equal(updated.kind, "updated");
  assert.equal(updated.ageHours, null);
  assert.match(updated.label, /^Updated/);
  assert.deepEqual(makePostedAt({}, NOW), { value: null, kind: "unknown", ageHours: null, label: "Date unavailable" });
  assert.equal(makePostedAt({ relative: "Posted 30+ Days Ago" }, NOW).ageHours, null);
  assert.equal(makePostedAt({ relative: "Posted Today" }, NOW).kind, "relative");
});

test("sponsorship is evidence based and defaults to unknown", () => {
  const cases = [
    ["We build software in Python.", "unknown", false],
    ["We are not able to sponsor visas for this role.", "does_not_sponsor", true],
    ["Visa sponsorship is not provided.", "does_not_sponsor", true],
    ["Must be a U.S. citizen.", "citizenship_or_clearance", true],
    ["An active TS/SCI security clearance is required.", "citizenship_or_clearance", true],
    ["Active US Security clearance, or eligibility to obtain one, is beneficial but not required.", "unknown", true],
    ["We sponsor H-1B transfers.", "sponsors", true],
    ["Visa sponsorship is available.", "sponsors", true],
    ["We may sponsor visas on a case-by-case basis.", "unknown", true],
    ["Employment decisions are made without regard to citizenship or national origin.", "unknown", false]
  ];
  for (const [text, status, hasEvidence] of cases) {
    const result = classifySponsorship(text);
    assert.equal(result.status, status, text);
    assert.equal(Boolean(result.evidence), hasEvidence, text);
  }
});

test("location scope keeps US roles and excludes explicit non-US roles", () => {
  assert.equal(locationScope("San Francisco, CA"), "us");
  assert.equal(locationScope("Remote - Germany"), "non_us");
  assert.equal(locationScope("Remote"), "unknown");
  assert.equal(locationScope("Home based - Worldwide"), "unknown");
  assert.equal(locationScope("", "CA"), "non_us");
  assert.match(htmlToText("<ul><li>One</li></ul>"), /• One/);
});

test("source failures are typed, visible, retried and keep the last good jobs as stale", async () => {
  let calls = 0;
  const flaky = await fetchJson("https://x.test", { wait: noWait, fetchImpl: async () => (++calls < 3 ? new Response("{}", { status: 503 }) : Response.json({ ok: true })) });
  assert.deepEqual(flaky, { ok: true });
  assert.equal(calls, 3);

  const good = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: respond({ "/jobs?content=false": greenhousePayload, "/jobs/11": { content: `<p>${DESCRIPTION}</p>` } }) });
  assert.equal(good.jobs.length, 1);
  const failed = await refreshJobFeed({ sources: [gh], previous: good, wait: noWait, now: () => new Date("2026-11-18T13:00:00Z"), fetchImpl: async () => new Response("{}", { status: 429 }) });
  assert.equal(failed.health[0].status, "failed");
  assert.equal(failed.health[0].lastError.type, "rate_limited");
  assert.equal(failed.health[0].showingStaleJobs, true);
  assert.equal(failed.jobs[0].staleSince, "2026-11-18T13:00:00.000Z");

  const invalid = await fetchSource(gh, { wait: noWait, fetchImpl: async () => new Response("not json") });
  assert.equal(invalid.health.lastError.type, "invalid_response");
  const timeout = await fetchSource(lever, { wait: noWait, timeoutMs: 5, fetchImpl: (_, init) => new Promise((_ok, no) => init.signal.addEventListener("abort", () => no(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
  assert.equal(timeout.health.lastError.type, "timeout");
});

test("boards that failed during a short outage or a rate limit get one more read; real errors do not", async () => {
  const ok = respond({ "/jobs?content=false": greenhousePayload, "/jobs/11": { content: `<p>${DESCRIPTION}</p>` } });
  let online = false;
  const waits = [];
  const wait = async (ms) => { waits.push(ms); if (ms >= 4000) online = true; };
  const feed = await refreshJobFeed({ sources: [gh], wait, now: () => NOW, fetchImpl: async (url, init) => { if (!online) throw new TypeError("Failed to fetch"); return ok(url, init); } });
  assert.equal(feed.health[0].status, "ok");
  assert.equal(feed.health[0].retriedAfterOutage, true);
  assert.equal(feed.jobs.length, 1);
  assert.ok(waits.includes(4000));

  // Still offline after the pause: the board stays failed with the network error, read once more only.
  let reads = 0;
  const down = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: async () => { reads += 1; throw new TypeError("Failed to fetch"); } });
  assert.equal(down.health[0].status, "failed");
  assert.equal(down.health[0].lastError.type, "network");
  assert.equal(reads, 8);

  // A board that rate-limited the whole first read gets one more read after a longer pause.
  let limited = true;
  const pauses = [];
  const later = await refreshJobFeed({ sources: [gh], wait: async (ms) => { pauses.push(ms); if (ms >= 15000) limited = false; }, now: () => NOW, fetchImpl: async (url, init) => (limited ? new Response("{}", { status: 429 }) : ok(url, init)) });
  assert.equal(later.health[0].status, "ok");
  assert.ok(pauses.includes(15000));

  // A 404 is not an outage, so there is no second pass for it.
  let notFoundReads = 0;
  const gone = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: async () => { notFoundReads += 1; return new Response("{}", { status: 404 }); } });
  assert.equal(gone.health[0].lastError.type, "not_found");
  assert.equal(notFoundReads, 1);
});

test("closed jobs disappear and duplicates merge", async () => {
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: respond({ "/jobs?content=false": greenhousePayload, "/jobs/11": { content: DESCRIPTION } }) });
  const second = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: () => new Date(NOW.getTime() + 3600000), fetchImpl: respond({ "/jobs?content=false": { jobs: [] } }) });
  assert.equal(second.jobs.length, 0);
  assert.equal(second.health[0].status, "empty");
  const job = first.jobs[0];
  const merged = mergeJobs([{ jobs: [job, { ...job, id: "copy", url: "https://example.com/other/11" }], health: first.health[0] }], null, NOW);
  assert.equal(merged.jobs.length, 1);
});

test("queries exclude unknown dates from recency and never claim sponsorship by default", async () => {
  const feed = await refreshJobFeed({
    sources: [gh], wait: noWait, now: () => NOW,
    fetchImpl: respond({ "/jobs?content=false": { jobs: [{ ...greenhousePayload.jobs[0], first_published: null, updated_at: null }] }, "/jobs/11": { content: DESCRIPTION } })
  });
  const [job] = feed.jobs;
  assert.equal(job.postedHoursAgo, null);
  assert.equal(job.h1bSponsor, false);
  assert.equal(job.seeded, false);
  assert.equal(job.salaryDisplay, "");
  assert.equal(hasExactPostingUrl(job), true);
  assert.equal(queryJobs(feed, { maxHoursAgo: 720 }).length, 0);
  assert.equal(queryJobs(feed, { sponsorship: "sponsors" }).length, 0);
  assert.equal(queryJobs(feed, { sponsorship: "H-1B Sponsor" }).length, 1);
  assert.equal(queryJobs(feed, {}).length, 1);
});

test("match scores require a real description and expose blockers", () => {
  const job = { title: "Engineer", company: "Acme", location: "Remote", descriptionStatus: "missing", description: "", sponsorship: { status: "unknown" } };
  assert.equal(scoreJob(job, {}).score, null);
  const blocked = scoreJob({ ...job, descriptionStatus: "full", description: DESCRIPTION, sponsorship: { status: "does_not_sponsor" } }, {});
  assert.ok(blocked.blockers.includes("Posting says it does not sponsor."));
});

test("feed cache serves stale data while refreshing", async () => {
  resetJobFeedForTests();
  let lists = 0;
  const fetchImpl = respond({ "/jobs?content=false": () => { lists++; return greenhousePayload; }, "/jobs/11": { content: DESCRIPTION } });
  const start = NOW.getTime();
  const first = await getJobFeed({ sources: [gh], fetchImpl, wait: noWait, now: () => start, timeoutMs: 100 });
  assert.equal(first.stale, false);
  const fresh = await getJobFeed({ sources: [gh], fetchImpl, wait: noWait, now: () => new Date(first.feed.fetchedAt).getTime() + 1000 });
  assert.equal(fresh.stale, false);
  assert.equal(lists, 1);
  const stale = await getJobFeed({ sources: [gh], fetchImpl, wait: noWait, now: () => new Date(first.feed.fetchedAt).getTime() + 3600000 });
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshing, true);
  resetJobFeedForTests();
});

test("job title filter keeps software roles and drops unrelated engineering roles", async () => {
  const titles = ["Software Engineer", "ML Platform Engineer", "Geotechnical Engineer", "IT Infrastructure Engineer", "Mechanical Engineer"];
  const payload = { jobs: titles.map((title, index) => ({ id: index + 1, title, absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${index + 1}`, location: { name: "Austin, TX" } })) };
  const feed = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: respond({ "/jobs?content=false": payload, "/jobs/": { content: DESCRIPTION } }) });
  assert.deepEqual(feed.jobs.map((job) => job.title).sort(), ["ML Platform Engineer", "Software Engineer"]);
});

test("registry is valid, proxy rules are narrow, and production code has no job seeds or scrapes", () => {
  assert.ok(JOB_SOURCES.length >= 30);
  assert.equal(new Set(JOB_SOURCES.map((s) => s.id)).size, JOB_SOURCES.length);
  assert.equal(isAllowedSourceUrl("https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=false"), true);
  assert.equal(isAllowedSourceUrl("https://boards-api.greenhouse.io/v1/boards/unknown/jobs"), false);
  assert.equal(isAllowedSourceUrl("https://example.com/"), false);
  const feeds = fs.readFileSync(path.join(ROOT, "extension/shared/job_feeds.js"), "utf8");
  const server = fs.readFileSync(path.join(ROOT, "backend/server.py"), "utf8");
  assert.equal(/MULTI_PLATFORM_LIVE_JOBS|Math\.random|postedHoursAgo:/.test(feeds), false);
  assert.equal(server.includes("jobs-guest"), false);
  assert.equal(server.includes('os.environ.get("JOBIFY_SEED_JOBS") == "1"'), true);
});

test("filters keep jobs with unlisted values and explain empty results", () => {
  const base = { title: "Software Engineer", company: "Acme", ats: "Greenhouse", source: "greenhouse", location: "San Francisco, CA", workMode: "Unknown", employmentType: "", minimumYears: null, description: "", descriptionStatus: "missing", postedAt: { ageHours: 5 }, sponsorship: { status: "unknown" } };
  const feed = {
    jobs: [
      { ...base, id: "a" },
      { ...base, id: "b", employmentType: "Contract", minimumYears: 6, sponsorship: { status: "does_not_sponsor" }, postedAt: { ageHours: 100 } },
      { ...base, id: "c", employmentType: "Full-time", minimumYears: 2, location: "Remote - US", workMode: "Remote" },
      { ...base, id: "d", title: "Staff Software Engineer", location: "Austin, TX" }
    ]
  };
  const pick = (filters) => queryJobs(feed, { ...filters, skipScoring: true }).map((job) => job.id).sort();
  assert.deepEqual(pick({ maxHoursAgo: 24, sponsorship: "H-1B Sponsor", roleType: "Full-Time", experienceRange: "2-3" }), ["a", "c"]);
  assert.deepEqual(pick({ location: "Bay Area" }), ["a", "b"]);
  assert.deepEqual(pick({ workMode: "Remote" }), ["a", "b", "c", "d"]);
  assert.deepEqual(pick({ experienceRange: "6+" }), ["a", "b", "c", "d"]);
  const reasons = explainEmptyQuery(feed, { sponsorship: "sponsors", maxHoursAgo: 24 });
  assert.equal(pick({ sponsorship: "sponsors", maxHoursAgo: 24 }).length, 0);
  assert.deepEqual(reasons.map((item) => [item.key, item.wouldShow]), [["sponsorship", 3], ["maxHoursAgo", 0]]);
});

test("fetchJson disables browser HTTP cache and sortBy newest prioritizes fresh postings", async () => {
  let seenInit = null;
  await fetchJson("https://example.test/jobs", {
    wait: noWait,
    fetchImpl: async (_url, init) => {
      seenInit = init;
      return Response.json({ ok: true });
    }
  });
  assert.equal(seenInit.cache, "no-store");

  const base = { company: "Acme", location: "Remote - US", workMode: "Remote", descriptionStatus: "full", sponsorship: { status: "unknown" } };
  const feed = {
    jobs: [
      { ...base, id: "older_high", title: "Software Engineer", description: "Python TypeScript Kubernetes Docker LangGraph RAG", postedAt: { ageHours: 240 } },
      { ...base, id: "newer_mid", title: "Software Engineer", description: "Python software engineering systems", postedAt: { ageHours: 2 } }
    ]
  };
  const newest = queryJobs(feed, { sortBy: "newest" }, { skills: ["Python", "TypeScript", "Kubernetes", "Docker", "LangGraph", "RAG"] });
  assert.equal(newest[0].id, "newer_mid");
});

test("applied_match excludes already-applied, skipped, and hidden jobs via canonical URLs or company+title", () => {
  assert.equal(
    canonicalJobUrl("https://boards.greenhouse.io/stripe/jobs/12345/?gh_src=abc"),
    canonicalJobUrl("https://job-boards.greenhouse.io/stripe/jobs/12345")
  );
  assert.equal(
    canonicalJobUrl("https://company.com/careers?gh_jid=98765"),
    canonicalJobUrl("https://company.com/careers/?gh_jid=98765&utm_source=linkedin")
  );
  assert.equal(
    canonicalJobUrl("https://jobs.lever.co/zoox/abc-123/apply"),
    canonicalJobUrl("https://jobs.lever.co/zoox/abc-123")
  );
  assert.equal(
    canonicalJobUrl("https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/US-CA/SWE_R1/apply"),
    canonicalJobUrl("https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-CA/SWE_R1")
  );

  const jobGh = { id: "gh:1", company: "Stripe", title: "Backend Engineer", url: "https://job-boards.greenhouse.io/stripe/jobs/12345" };
  const jobTitle = { id: "ashby:2", company: "OpenAI", title: "Platform Engineer", url: "https://jobs.ashbyhq.com/openai/new-url" };
  const jobManual = { id: "lever:3", company: "Zoox", title: "AI Engineer", url: "https://jobs.lever.co/zoox/z-99" };
  const jobFresh = { id: "gh:4", company: "Anthropic", title: "Software Engineer", url: "https://job-boards.greenhouse.io/anthropic/jobs/777" };

  const apps = [
    { company: "Stripe", role: "Backend Engineer", url: "https://boards.greenhouse.io/stripe/jobs/12345/", status: "Applied", pipelineStage: "submitted" },
    { company: "OpenAI", role: "Platform Engineer", url: "https://jobs.ashbyhq.com/openai/old-url", status: "Recruiter Screen", pipelineStage: "submitted" }
  ];
  assert.ok(findTrackedApplication(jobGh, apps));
  assert.ok(findTrackedApplication(jobTitle, apps));

  const manualApplied = [{ id: "lever:3", url: "https://jobs.lever.co/zoox/z-99/apply", company: "Zoox", title: "AI Engineer" }];
  assert.deepEqual(isJobExcluded(jobGh, { applications: apps }).reason, "applied");
  assert.deepEqual(isJobExcluded(jobTitle, { applications: apps }).reason, "applied");
  assert.deepEqual(isJobExcluded(jobManual, { applications: apps, manualApplied }).reason, "applied");
  assert.deepEqual(isJobExcluded(jobFresh, { applications: apps, hiddenIds: ["gh:4"] }).reason, "hidden");
  assert.equal(isJobExcluded(jobFresh, { applications: apps, manualApplied }).excluded, false);
});

test("scoreJob avoids bogus 100% scores, flags blockers before description loads, and excludes hardware/RF roles", async () => {
  const missingDescStaff = {
    title: "Staff Software Engineer",
    company: "Acme",
    location: "Remote",
    descriptionStatus: "missing",
    description: "",
    sponsorship: { status: "does_not_sponsor" }
  };
  const unscored = scoreJob(missingDescStaff, {}, { experienceSummary: { totalYearsText: "about 3 years" } });
  assert.equal(unscored.score, null);
  assert.ok(unscored.blockers.some((b) => /does not sponsor/i.test(b)));
  assert.ok(unscored.blockers.some((b) => /above the verified experience level/i.test(b)));

  const unrelatedFull = {
    title: "Software Engineer",
    company: "Acme",
    location: "Remote",
    descriptionStatus: "full",
    description: "Work with stakeholders across operations and vendor teams to plan quarterly goals and compliance schedules. ".repeat(5),
    sponsorship: { status: "unknown" }
  };
  assert.equal(scoreJob(unrelatedFull, { skills: ["Python", "TypeScript"] }).score, null);

  const titles = [
    "Software Engineer",
    "Security Engineer, RF and Technical Surveillance Countermeasures",
    "Product Security Engineer, Offensive Security",
    "Firmware Software Engineer",
    "Staff Software Engineer, Field Response"
  ];
  const payload = {
    jobs: titles.map((title, index) => ({
      id: index + 1,
      title,
      absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${index + 1}`,
      location: { name: "San Francisco, CA" }
    }))
  };
  const feed = await refreshJobFeed({
    sources: [gh],
    wait: noWait,
    now: () => NOW,
    fetchImpl: respond({ "/jobs?content=false": payload, "/jobs/": { content: DESCRIPTION } })
  });
  assert.deepEqual(feed.jobs.map((j) => j.title), ["Software Engineer"]);
});



test("multi-employer boards keep each posting's employer, exact URL and US scope", async () => {
  const [amazon] = parseAmazonList({ jobs: [{ id_icims: "10611673", title: "Software Development Engineer II", job_path: "/en/jobs/10611673/sde-ii", country_code: "USA", normalized_location: "Bellevue, Washington, USA", posted_date: "November 22, 2026", description: DESCRIPTION, job_schedule_type: "full-time" }] });
  assert.equal(amazon.url, "https://www.amazon.jobs/en/jobs/10611673/sde-ii");
  assert.equal(amazon.locationScope, "us");

  const [remotive] = parseRemotiveList({ jobs: [{ id: 9, title: "Backend Engineer", company_name: "Acme Remote", url: "https://remotive.com/remote-jobs/software-development/backend-engineer-9", candidate_required_location: "USA, Canada", publication_date: "2026-11-17T10:00:00", description: `<p>${DESCRIPTION}</p>` }] });
  assert.equal(remotive.company, "Acme Remote");
  assert.equal(remotive.location, "Remote (United States, Canada)");
  assert.equal(remotive.locationScope, "us");

  const remoteOk = parseRemoteOkList([{ legal: "API terms" }, { id: "77", position: "Platform Engineer", company: "Beta", url: "https://remoteOK.com/remote-jobs/platform-engineer-beta-77", location: "Europe only", date: "2026-11-17T10:00:00+00:00" }]);
  assert.equal(remoteOk.length, 1, "the legal notice is not a job");
  assert.equal(remoteOk[0].url, "https://remoteok.com/remote-jobs/platform-engineer-beta-77");
  assert.equal(remoteOk[0].locationScope, "non_us", "a Europe-only role is not offered as a US job");

  const [himalayas] = parseHimalayasList({ jobs: [{ title: "ML Engineer", companyName: "Gamma", applicationLink: "https://himalayas.app/companies/gamma/jobs/ml-engineer", locationRestrictions: [], pubDate: 1795400000, minSalary: 150000, maxSalary: 180000, currency: "USD", salaryPeriod: "annual" }] });
  assert.equal(himalayas.locationScope, "unknown", "worldwide remote is kept, not labeled US");
  assert.equal(himalayas.compensation, "$150,000–$180,000 per year");

  const [jobicy] = parseJobicyList({ jobs: [{ id: 5, jobTitle: "AI Engineer", companyName: "Delta", url: "https://jobicy.com/jobs/5-ai-engineer", jobGeo: "USA", pubDate: "2026-11-17T10:00:00+00:00" }] });
  assert.equal(jobicy.location, "Remote (United States)");

  const [federal] = parseUsaJobsList({ SearchResult: { SearchResultItems: [{ MatchedObjectDescriptor: { PositionID: "P1", PositionTitle: "IT Specialist", PositionURI: "https://www.usajobs.gov/job/812345678", OrganizationName: "NASA", PositionLocationDisplay: "Houston, Texas", PublicationStartDate: "2026-11-15", ApplicationCloseDate: "2099-01-01" } }] } });
  assert.equal(federal.sourceJobId, "812345678");
  assert.equal(federal.company, "NASA");
  assert.equal(federal.closed, false);

  const source = JOB_SOURCES.find((item) => item.type === "jobicy");
  const feed = await refreshJobFeed({
    sources: [source],
    wait: noWait,
    now: () => NOW,
    fetchImpl: respond({ "jobicy.com": { jobs: [{ id: 5, jobTitle: "Software Engineer", companyName: "Delta", url: "https://jobicy.com/jobs/5-software-engineer", jobGeo: "USA", pubDate: "2026-11-17T10:00:00+00:00", jobDescription: DESCRIPTION }] } })
  });
  assert.equal(feed.jobs[0].company, "Delta", "the employer, not the board, is the company");
  assert.equal(feed.jobs[0].ats, "Jobicy", "the board is credited as the source");
  assert.ok(hasExactPostingUrl(feed.jobs[0]));
});

test("new source endpoints are allowlisted exactly, and nothing else on those hosts", () => {
  assert.ok(isAllowedSourceUrl("https://www.amazon.jobs/en/search.json?base_query=software%20engineer"));
  assert.ok(isAllowedSourceUrl("https://remotive.com/api/remote-jobs?category=software-dev&limit=100"));
  assert.ok(isAllowedSourceUrl("https://himalayas.app/jobs/api/search?q=x&country=US"));
  assert.equal(isAllowedSourceUrl("https://www.amazon.jobs/en/internal/jobs"), false);
  assert.equal(isAllowedSourceUrl("https://remotive.com/admin"), false);
  assert.equal(isAllowedSourceUrl("http://remoteok.com/api"), false);
  const sourceFile = fs.readFileSync(path.join(ROOT, "backend/server.py"), "utf8");
  assert.ok(isAllowedSourceUrl("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=10"));
  assert.ok(isAllowedSourceUrl("https://hn.algolia.com/api/v1/items/50338728"));
  assert.equal(isAllowedSourceUrl("https://hn.algolia.com/api/v1/users/pg"), false);
  assert.equal(isAllowedSourceUrl("https://hn.algolia.com/api/v1/items/1/../users/pg"), false);
  for (const host of ["remotive.com", "remoteok.com", "jobicy.com", "www.amazon.jobs", "himalayas.app", "data.usajobs.gov", "hn.algolia.com"]) {
    assert.ok(sourceFile.includes(`"${host}"`), `server.py allowlists ${host}`);
  }
});

test("a 429 waits for the board's Retry-After before trying again", async () => {
  const waits = [];
  let calls = 0;
  const payload = await fetchJson("https://boards-api.greenhouse.io/v1/boards/acme/jobs", {
    wait: async (ms) => waits.push(ms),
    fetchImpl: async () => (++calls === 1 ? new Response("{}", { status: 429, headers: { "Retry-After": "3" } }) : Response.json({ ok: true }))
  });
  assert.deepEqual(payload, { ok: true });
  assert.deepEqual(waits, [3000]);
});

test("Remotive is read at most every six hours, and USAJobs stays off without a key", async () => {
  const remotive = JOB_SOURCES.find((item) => item.type === "remotive");
  const usajobs = JOB_SOURCES.find((item) => item.type === "usajobs");
  // Reads are counted per site: the employer-board lookup for Remotive listings is a separate request.
  let reads = 0;
  let usajobsReads = 0;
  const fetchImpl = async (url) => {
    const host = new URL(String(url)).hostname;
    if (host.endsWith("remotive.com")) reads += 1;
    if (host.endsWith("usajobs.gov")) usajobsReads += 1;
    return Response.json({ jobs: [{ id: 9, title: "Backend Engineer", company_name: "Acme Remote", url: "https://remotive.com/remote-jobs/software-development/backend-engineer-9", candidate_required_location: "USA", publication_date: "2026-11-17T10:00:00", description: DESCRIPTION }] });
  };
  const first = await refreshJobFeed({ sources: [remotive, usajobs], fetchImpl, wait: noWait, now: () => NOW });
  assert.equal(usajobsReads, 0, "USAJobs made no request without a key");
  assert.equal(reads, 1, "Remotive was read once");
  assert.equal(first.health.find((h) => h.sourceId === usajobs.id).status, "disabled");
  const second = await refreshJobFeed({ sources: [remotive], previous: first, fetchImpl, wait: noWait, now: () => new Date(NOW.getTime() + 60 * 60000) });
  assert.equal(reads, 1, "an hour later the last Remotive read is reused");
  assert.equal(second.jobs.length, 1);
  await refreshJobFeed({ sources: [remotive], previous: second, fetchImpl, wait: noWait, now: () => new Date(NOW.getTime() + 7 * 60 * 60000) });
  assert.equal(reads, 2, "after six hours Remotive is read again");
});

test("a first load streams partial feeds, and a partial feed is never treated as fresh", async () => {
  const beta = { id: "greenhouse:beta", type: "greenhouse", slug: "beta", company: "Beta" };
  const betaPayload = { jobs: [{ ...greenhousePayload.jobs[0], id: 12, absolute_url: "https://job-boards.greenhouse.io/beta/jobs/12" }] };
  const fetchImpl = respond({ "/acme/jobs?content=false": greenhousePayload, "/beta/jobs?content=false": betaPayload, "/jobs/11": { content: DESCRIPTION }, "/jobs/12": { content: DESCRIPTION } });
  const partials = [];
  const full = await refreshJobFeed({ sources: [gh, beta], concurrency: 1, partialEveryMs: 0, wait: noWait, now: () => NOW, fetchImpl, onPartial: (feed) => partials.push(feed) });
  assert.equal(partials.length, 1, "one partial after the first of two sources, none after the last");
  assert.equal(partials[0].partial, true);
  assert.deepEqual(partials[0].progress, { completed: 1, total: 2 });
  assert.deepEqual(partials[0].health.map((h) => h.sourceId), ["greenhouse:acme"]);
  assert.equal(full.partial, undefined, "the finished feed is not marked partial");
  assert.equal(full.jobs.length, 2);

  resetJobFeedForTests();
  const seen = [];
  await getJobFeed({ forceRefresh: true, sources: [gh, beta], concurrency: 1, partialEveryMs: 0, wait: noWait, fetchImpl, onPartial: (feed) => seen.push(feed) });
  assert.equal(seen.length, 1, "the store forwards partials on a first fill");
  // A refresh cut short leaves the partial feed cached; the next read must refresh it.
  resetJobFeedForTests();
  let lists = 0;
  let release;
  const held = new Promise((r) => { release = () => r(Response.json(betaPayload)); });
  const hang = () => held;
  const counting = async (url, init) => (String(url).includes("/beta/") ? hang() : (String(url).includes("content=false") && lists++, fetchImpl(url, init)));
  const cut = getJobFeed({ forceRefresh: true, sources: [gh, beta], concurrency: 1, partialEveryMs: 0, wait: noWait, timeoutMs: 60000, fetchImpl: counting });
  await new Promise((r) => setTimeout(r, 50));
  const during = await getJobFeed({ sources: [gh, beta], fetchImpl: counting, wait: noWait });
  assert.equal(during.feed.partial, true, "readers see the partial feed while the first load runs");
  assert.equal(during.stale, true, "a partial feed is stale, never fresh");
  assert.equal(during.refreshing, true);
  assert.equal(lists, 1, "no second refresh starts while one is running");
  release();
  const finished = await cut;
  assert.equal(finished.feed.partial, undefined, "the finished first load replaces the partial feed");
  resetJobFeedForTests();
});

test("Greenhouse descriptions are reused while a posting is unedited, and refetched once it changes", async () => {
  const sponsorText = `${DESCRIPTION} We sponsor H-1B visas for this role.`;
  const posting = (updated) => ({ jobs: [{ ...greenhousePayload.jobs[0], updated_at: updated }] });
  let details = 0;
  const routes = (updated, content) => respond({ "/jobs?content=false": posting(updated), "/jobs/11": () => { details++; return { content }; } });
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: routes("2026-11-17T09:00:00Z", sponsorText) });
  assert.equal(details, 1);
  assert.equal(first.jobs[0].sourceUpdatedAt, "2026-11-17T09:00:00Z");
  assert.equal(first.jobs[0].sponsorship.status, "sponsors");

  const later = () => new Date("2026-11-18T14:00:00Z");
  const second = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: later, fetchImpl: routes("2026-11-17T09:00:00Z", "should not be read") });
  assert.equal(details, 1, "an unedited posting is not fetched again");
  assert.equal(second.health[0].detailsReused, 1);
  assert.equal(second.jobs[0].description, first.jobs[0].description);
  assert.equal(second.jobs[0].sponsorship.status, "sponsors", "sponsorship read from the full text carries over");
  assert.equal(second.jobs[0].descriptionStatus, "full");

  const edited = await refreshJobFeed({ sources: [gh], previous: second, wait: noWait, now: () => new Date("2026-11-18T15:00:00Z"), fetchImpl: routes("2026-11-18T13:00:00Z", `${DESCRIPTION} We are unable to sponsor visas.`) });
  assert.equal(details, 2, "an edited posting is fetched again");
  assert.equal(edited.health[0].detailsReused, 0);
  assert.equal(edited.jobs[0].sponsorship.status, "does_not_sponsor");
});

test("a bot-protection challenge is reported as such and never retried", async () => {
  let calls = 0;
  const challenged = async () => { calls++; return new Response("<html>challenge</html>", { status: 429, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } }); };
  const result = await fetchSource(workday, { wait: noWait, fetchImpl: challenged });
  assert.equal(calls, 1, "one request, no retries against a challenge");
  assert.equal(result.health.status, "failed");
  assert.equal(result.health.lastError.type, "bot_check");
  assert.match(result.health.lastError.message, /bot protection/);
});

test("a challenged board rests for an hour and keeps its last jobs, then is read again", async () => {
  let calls = 0;
  const challenged = async () => { calls++; return new Response("<html>challenge</html>", { status: 429, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } }); };
  const listed = { id: "workday:acme:R1", sourceId: workday.id, source: "workday", company: "Acme", title: "Software Engineer", url: "https://acme.wd1.myworkdayjobs.com/Careers/job/R1", location: "Remote", postedAt: { ageHours: 1, label: "1h ago" }, sponsorship: { status: "unknown", label: "" }, minimumYears: null };
  const before = { jobs: [listed], health: [{ sourceId: workday.id, status: "ok", lastSuccessAt: "2026-11-18T09:00:00Z", checkedAt: "2026-11-18T09:00:00Z" }] };
  const first = await refreshJobFeed({ sources: [workday], previous: before, fetchImpl: challenged, wait: noWait, now: () => NOW, linkEmployers: false });
  assert.equal(calls, 1);
  assert.equal(first.health[0].lastError.type, "bot_check");
  // 20 minutes later: no request, and the last jobs are still listed, marked stale.
  const second = await refreshJobFeed({ sources: [workday], previous: first, fetchImpl: challenged, wait: noWait, now: () => new Date(NOW.getTime() + 20 * 60000), linkEmployers: false });
  assert.equal(calls, 1, "no read while cooling off");
  assert.equal(second.jobs.length, 1);
  assert.ok(second.jobs[0].staleSince);
  // An hour after the challenge the board is tried again.
  await refreshJobFeed({ sources: [workday], previous: second, fetchImpl: challenged, wait: noWait, now: () => new Date(NOW.getTime() + 61 * 60000), linkEmployers: false });
  assert.equal(calls, 2);
});

test("a board's first read fetches 8 descriptions, and the next refresh fills in the rest", async () => {
  const jobs = Array.from({ length: 20 }, (_, i) => ({ ...greenhousePayload.jobs[0], id: 100 + i, title: `Software Engineer ${i}`, absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${100 + i}` }));
  let details = 0;
  const fetchImpl = respond({ "/jobs?content=false": { jobs }, "/jobs/1": () => { details++; return { content: DESCRIPTION }; } });
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl });
  assert.equal(details, 8);
  assert.equal(first.jobs.filter((j) => j.descriptionStatus === "full").length, 8);
  assert.equal(first.jobs.length, 20, "jobs without a description are still listed");
  details = 0;
  const second = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: () => new Date(NOW.getTime() + 3600000), fetchImpl });
  assert.equal(details, 12, "only the 12 undescribed postings are fetched");
  assert.equal(second.health[0].detailsReused, 8);
  assert.equal(second.jobs.filter((j) => j.descriptionStatus === "full").length, 20);
});

test("sources are fetched round-robin across types, and the feed keeps the list order", async () => {
  const beta = { id: "greenhouse:beta", type: "greenhouse", slug: "beta", company: "Beta" };
  const seen = [];
  const fetchImpl = async (url) => {
    const host = new URL(url).hostname;
    if (String(url).includes("content=false") || host === "api.lever.co") seen.push(host === "api.lever.co" ? "lever" : String(url).includes("/beta/") ? "beta" : "acme");
    return Response.json(host === "api.lever.co" ? [] : { jobs: [] });
  };
  const feed = await refreshJobFeed({ sources: [gh, beta, lever], concurrency: 1, wait: noWait, now: () => NOW, fetchImpl });
  assert.deepEqual(seen, ["acme", "lever", "beta"], "the Lever board is not queued behind every Greenhouse board");
  assert.deepEqual(feed.health.map((h) => h.sourceId), ["greenhouse:acme", "greenhouse:beta", "lever:acme"]);
});

test("each refresh adds at most 12 new descriptions per board, up to the 24 most recent postings", async () => {
  const jobs = Array.from({ length: 40 }, (_, i) => ({ ...greenhousePayload.jobs[0], id: 200 + i, title: `Software Engineer ${i}`, absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${200 + i}` }));
  let details = 0;
  const fetchImpl = respond({ "/jobs?content=false": { jobs }, "/jobs/2": () => { details++; return { content: DESCRIPTION }; } });
  const counts = [];
  let feed = null;
  for (let round = 0; round < 4; round++) {
    details = 0;
    feed = await refreshJobFeed({ sources: [gh], previous: feed, wait: noWait, now: () => new Date(NOW.getTime() + round * 3600000), fetchImpl });
    counts.push([details, feed.jobs.filter((j) => j.descriptionStatus === "full").length]);
  }
  assert.deepEqual(counts, [[8, 8], [12, 20], [4, 24], [0, 24]]);
});

test("a board read in the last 5 minutes is reused, even on a forced refresh", async () => {
  let lists = 0;
  const fetchImpl = respond({ "/jobs?content=false": () => { lists++; return greenhousePayload; }, "/jobs/11": { content: DESCRIPTION } });
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl });
  const soon = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: () => new Date(NOW.getTime() + 4 * 60000), fetchImpl });
  assert.equal(lists, 1, "not read again within 5 minutes");
  assert.equal(soon.health[0].reusedFromLastRead, true);
  assert.equal(soon.jobs.length, 1);
  await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: () => new Date(NOW.getTime() + 6 * 60000), fetchImpl });
  assert.equal(lists, 2, "read again after 5 minutes");
  const failed = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: async () => new Response("{}", { status: 404 }) });
  await refreshJobFeed({ sources: [gh], previous: failed, wait: noWait, now: () => new Date(NOW.getTime() + 60000), fetchImpl });
  assert.equal(lists, 3, "a board that failed is retried right away");
});

test("HN Who is hiring posts become jobs that link to the post, and other comments are skipped", async () => {
  const thread = { children: [
    { id: 501, author: "acme", created_at: "2026-11-17T10:00:00Z", text: "Acme Robotics | Senior Backend Engineer | San Francisco, CA | ONSITE | Full-time | $180k-$220k<p>We build robots. We sponsor H-1B visas for this role.</p>" },
    { id: 502, author: "bob", created_at: "2026-11-17T11:00:00Z", text: "Is anyone hiring juniors this month?" },
    { id: 503, author: null, text: "[deleted]" },
    { id: 504, author: "beta", created_at: "2026-11-17T12:00:00Z", text: "Beta | Marketing Lead, Platform Engineer | REMOTE (worldwide) | Contract<p>Details.</p>" }
  ] };
  const parsed = parseHnHiringThread(thread);
  assert.equal(parsed.length, 2, "only posts with a Company | Role | ... header");
  assert.deepEqual([parsed[0].company, parsed[0].title, parsed[0].location, parsed[0].locationScope], ["Acme Robotics", "Senior Backend Engineer", "San Francisco, CA • ONSITE", "us"]);
  assert.equal(parsed[0].url, "https://news.ycombinator.com/item?id=501");
  assert.equal(parsed[0].compensation, "$180k-$220k");
  assert.equal(parsed[1].title, "Marketing Lead, Platform Engineer");
  assert.equal(parsed[1].locationScope, "unknown", "worldwide remote is kept, not labeled US");

  const hn = JOB_SOURCES.find((source) => source.id === "hn:whoishiring");
  const fetchImpl = respond({
    "search_by_date": { hits: [{ objectID: "900", title: "Ask HN: Who wants to be hired? (November 2026)" }, { objectID: "901", title: "Ask HN: Who is hiring? (November 2026)" }] },
    "/items/901": thread
  });
  const result = await fetchSource(hn, { wait: noWait, now: () => NOW, fetchImpl });
  assert.equal(result.health.status, "ok");
  assert.deepEqual(result.jobs.map((job) => job.sourceJobId), ["501"], "the Marketing-titled post is dropped by the usual title rules");
  const acme = result.jobs.find((job) => job.sourceJobId === "501");
  assert.equal(acme.ats, "HN Who's Hiring");
  assert.equal(acme.sponsorship.status, "sponsors", "sponsorship comes from the post's own words");
  assert.ok(hasExactPostingUrl(acme));
});

test("expanded job registry has 230+ unique sources, missing-source feeds refresh automatically, and Workday subdomains share a host limit", async () => {
  assert.ok(JOB_SOURCES.length >= 230, `expected >= 230 sources, got ${JOB_SOURCES.length}`);
  assert.equal(new Set(JOB_SOURCES.map((s) => s.id)).size, JOB_SOURCES.length, "source ids must be unique");

  // Shared Workday host gate: concurrent fetches across different *.myworkdayjobs.com subdomains never exceed limit=2
  let activeWd = 0;
  let maxWd = 0;
  await Promise.all(
    ["nvidia.wd5", "salesforce.wd12", "adobe.wd5", "cisco.wd5", "paypal.wd1"].map((sub) =>
      fetchJson(`https://${sub}.myworkdayjobs.com/wday/cxs/co/Site/jobs`, {
        wait: noWait,
        fetchImpl: async () => {
          activeWd += 1;
          maxWd = Math.max(maxWd, activeWd);
          await new Promise((r) => setTimeout(r, 15));
          activeWd -= 1;
          return Response.json({ jobPostings: [] });
        }
      })
    )
  );
  assert.ok(maxWd <= 2, `Workday subdomains should share cap=2, observed max=${maxWd}`);

  // Missing-source freshness check: a recent cached feed with fewer health entries than sources still refreshes in background
  resetJobFeedForTests();
  const beta = { id: "greenhouse:beta", type: "greenhouse", slug: "beta", company: "Beta" };
  const betaPayload = { jobs: [{ ...greenhousePayload.jobs[0], id: 22, absolute_url: "https://job-boards.greenhouse.io/beta/jobs/22" }] };
  const routes = respond({ "/acme/jobs?content=false": greenhousePayload, "/beta/jobs?content=false": betaPayload, "/jobs/11": { content: DESCRIPTION }, "/jobs/22": { content: DESCRIPTION } });
  const oneSource = await getJobFeed({ sources: [gh], fetchImpl: routes, wait: noWait, now: () => NOW.getTime() });
  assert.equal(oneSource.feed.health.length, 1);
  const expanded = await getJobFeed({ sources: [gh, beta], fetchImpl: routes, wait: noWait, now: () => NOW.getTime() + 5000 });
  assert.equal(expanded.stale, true, "cache missing new sources must be treated as stale");
  assert.equal(expanded.refreshing, true, "cache missing new sources must start a background refresh");
  await new Promise((r) => setTimeout(r, 40));
  const after = await getJobFeed({ sources: [gh, beta], fetchImpl: routes, wait: noWait, now: () => NOW.getTime() + 6000 });
  assert.equal(after.feed.health.length, 2, "background refresh populated all sources");
  resetJobFeedForTests();
});

test("Auto Apply lanes share one daily limit, best matches first, and run at set times", async () => {
  const { normalizeAutoConfig, nextRunAt, pickAcrossLanes, MAX_LANES } = await import("../extension/shared/auto_lanes.js");
  // An old single-filter config becomes the Default lane.
  const old = normalizeAutoConfig({ minScore: 72, filters: { workMode: "Remote" } });
  assert.equal(old.lanes.length, 1);
  assert.deepEqual(old.lanes[0], { id: "default", name: "Default", enabled: true, minScore: 72, resumeFocus: "", filters: { workMode: "Remote" } });
  assert.equal(normalizeAutoConfig({ lanes: [{ resumeFocus: "  Lead with <b>evaluation</b>   work " }] }).lanes[0].resumeFocus, "Lead with bevaluation/b work");
  // At most five lanes and four run times; bad hours are dropped and duplicates merged.
  const many = normalizeAutoConfig({ lanes: Array.from({ length: 8 }, (_, i) => ({ id: "same", name: `L${i}`, minScore: 500 })), runHours: [23, 5, 5, 11, 17, 25, -1, "x", 2] });
  assert.equal(many.lanes.length, MAX_LANES);
  assert.equal(new Set(many.lanes.map((l) => l.id)).size, MAX_LANES);
  assert.ok(many.lanes.every((l) => l.minScore === 100));
  assert.deepEqual(many.runHours, [2, 5, 11, 17]);

  const job = (id, score, age = 1) => ({ id, matchScore: score, postedAt: { ageHours: age } });
  const remote = { id: "r", name: "Remote", enabled: true, minScore: 80 };
  const bay = { id: "b", name: "Bay Area", enabled: true, minScore: 60 };
  const off = { id: "o", name: "Off", enabled: false, minScore: 0 };
  const picks = pickAcrossLanes([
    { lane: remote, jobs: [job("a", 95), job("b", 79), job("c", 85)] },
    { lane: bay, jobs: [job("a", 95), job("d", 70), job("e", 88, 5), job("f", 88, 2)] },
    { lane: off, jobs: [job("z", 99)] }
  ], 4);
  assert.deepEqual(picks.map((p) => p.job.id), ["a", "f", "e", "c"], "shared cap, best first, newer wins a tie, disabled lane skipped");
  assert.equal(picks[0].lane.id, "r", "a job found by two lanes counts once, under the first lane");
  assert.equal(pickAcrossLanes([{ lane: remote, jobs: [job("b", 79)] }], 5).length, 0, "below the lane's score");
  assert.equal(pickAcrossLanes([{ lane: bay, jobs: [job("d", 70)] }], 0).length, 0, "no room left today");

  const now = new Date(2026, 10, 30, 12, 30);
  assert.equal(nextRunAt([], now), null);
  assert.equal(nextRunAt([5, 17], now).getHours(), 17);
  const tomorrow = nextRunAt([5, 11], now);
  assert.equal(tomorrow.getDate(), 1);
  assert.equal(tomorrow.getHours(), 5);
});

test("Inbox: job emails are sorted by meaning, matched to the right application, and only move the tracker forward", async () => {
  const { classifyEmail, matchApplication, trackerUpdateFor } = await import("../extension/shared/email_classify.js");
  const c = (subject, snippet = "", from = "Recruiting <no-reply@greenhouse.io>") => classifyEmail({ from, subject, snippet });
  assert.equal(c("Your application to Acme", "Thank you for applying. Unfortunately we have decided to move forward with other candidates."), "Rejection");
  assert.equal(c("Thanks for applying to Acme!", "We received your application and will review it."), "Applied");
  assert.equal(c("Acme: next step", "We'd like to schedule a phone screen. Please share your availability."), "Interview");
  assert.equal(c("Acme coding challenge", "Please complete the HackerRank assessment within 5 days."), "Assessment");
  assert.equal(c("Your offer from Acme", "We are pleased to offer you the position."), "Offer");
  assert.equal(c("Verify your email", "Your verification code is 123456"), "Verification");
  assert.equal(c("20 new jobs for you", "", "LinkedIn <jobs-noreply@linkedin.com>"), "Job alerts");
  assert.equal(c("Lunch on Friday?", "See you there"), null);

  const apps = [
    { id: "a1", company: "Scale", status: "Applied", createdAt: "2026-11-01T00:00:00Z" },
    { id: "a2", company: "Scale AI", status: "Applied", createdAt: "2026-11-01T00:00:00Z" },
    { id: "a3", company: "Box", status: "Applied", createdAt: "2026-11-01T00:00:00Z" }
  ];
  assert.equal(matchApplication({ from: "Scale AI Recruiting <jobs@scale.com>", subject: "Update" }, apps).id, "a2", "longest name wins");
  assert.equal(matchApplication({ from: "x@y.com", subject: "Your inbox is full" }, apps), null, "short names need a whole word");
  assert.equal(matchApplication({ from: "Talent <t@box.com>", subject: "Box: next steps" }, apps).id, "a3");

  const applied = { status: "Applied", pipelineStage: "submitted", createdAt: "2026-11-01T00:00:00Z" };
  assert.deepEqual(trackerUpdateFor("Rejection", applied, "2026-11-10T00:00:00Z"), { status: "Rejected", pipelineStage: "rejected" });
  assert.deepEqual(trackerUpdateFor("Interview", applied, "2026-11-10T00:00:00Z"), { status: "Recruiter Screen", pipelineStage: "interview" });
  assert.equal(trackerUpdateFor("Rejection", applied, "2026-10-01T00:00:00Z"), null, "mail older than the application");
  assert.equal(trackerUpdateFor("Applied", applied, "2026-11-10T00:00:00Z"), null);
  assert.equal(trackerUpdateFor("Interview", { status: "Offer", pipelineStage: "offer", createdAt: applied.createdAt }, "2026-11-10T00:00:00Z"), null, "never moves backward");
  assert.equal(trackerUpdateFor("Rejection", { status: "Needs You", pipelineStage: "needs_you", createdAt: applied.createdAt }, "2026-11-10T00:00:00Z"), null, "only submitted applications move");
});

test("Tiered polling: boards with recent postings are re-read after 5 minutes, quiet boards after 20", async () => {
  const at = (min) => new Date(NOW.getTime() + min * 60000);
  const hot = { id: "greenhouse:hotco", type: "greenhouse", slug: "hotco", company: "HotCo" };
  const quiet = { id: "greenhouse:quietco", type: "greenhouse", slug: "quietco", company: "QuietCo" };
  const posting = (slug, id, published) => ({ jobs: [{ id, title: "Software Engineer", absolute_url: `https://job-boards.greenhouse.io/${slug}/jobs/${id}`, location: { name: "Remote - United States" }, first_published: published, updated_at: published }] });
  const routes = {
    "/hotco/jobs?content=false": posting("hotco", 21, "2026-11-18T08:00:00Z"),
    "/hotco/jobs/21": { content: DESCRIPTION },
    "/quietco/jobs?content=false": posting("quietco", 31, "2026-10-01T08:00:00Z"),
    "/quietco/jobs/31": { content: DESCRIPTION }
  };
  const first = await refreshJobFeed({ sources: [hot, quiet], now: () => at(0), wait: noWait, fetchImpl: respond(routes) });
  assert.equal(first.jobs.length, 2);
  const read = [];
  const tracking = async (url) => { read.push(String(url)); return respond(routes)(url); };
  await refreshJobFeed({ sources: [hot, quiet], previous: first, now: () => at(10), wait: noWait, fetchImpl: tracking });
  assert.ok(read.some((u) => u.includes("/hotco/")), "active board read again after 10 minutes");
  assert.ok(!read.some((u) => u.includes("/quietco/")), "quiet board reused for now");
  read.length = 0;
  await refreshJobFeed({ sources: [hot, quiet], previous: first, now: () => at(25), wait: noWait, fetchImpl: tracking });
  assert.ok(read.some((u) => u.includes("/quietco/")), "quiet board read after 20 minutes");
});

test("Hide company hides every job from that company, and only that company", () => {
  const job = (company, id) => ({ id, company, title: "Software Engineer", url: `https://boards.greenhouse.io/x/jobs/${id}` });
  const ctx = { applications: [], hiddenCompanies: ["Example Co"] };
  assert.equal(isJobExcluded(job("Example Co", "1"), ctx).reason, "hidden");
  assert.equal(isJobExcluded(job("  example co ", "2"), ctx).reason, "hidden");
  assert.equal(isJobExcluded(job("Example Company", "3"), ctx).excluded, false);
  assert.equal(isJobExcluded(job("Other Co", "4"), ctx).excluded, false);
  assert.equal(isJobExcluded(job("Example Co", "5"), { applications: [] }).excluded, false);
});

test("A board that 404s twice in a row is parked as moved or closed, rechecked daily, and comes back on a good read", async () => {
  let reads = 0;
  const gone = async () => { reads += 1; return new Response("{}", { status: 404 }); };
  const at = (h) => () => new Date(NOW.getTime() + h * 3600000);
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: at(0), fetchImpl: gone });
  assert.equal(first.health[0].status, "failed", "one 404 is still a failure");
  assert.equal(first.health[0].notFoundStreak, 1);
  const second = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: at(1), fetchImpl: gone });
  assert.equal(second.health[0].status, "disabled");
  assert.equal(second.health[0].lastError.type, "board_gone");
  assert.equal(feedSummary(second).failed.length, 0, "a parked board is not counted as failing");
  const readsBefore = reads;
  const third = await refreshJobFeed({ sources: [gh], previous: second, wait: noWait, now: at(5), fetchImpl: gone });
  assert.equal(reads, readsBefore, "a parked board is not read again within a day");
  assert.equal(third.health[0].status, "disabled");
  const back = await refreshJobFeed({ sources: [gh], previous: third, wait: noWait, now: at(26), fetchImpl: respond({ "/jobs?content=false": greenhousePayload, "/jobs/11": { content: `<p>${DESCRIPTION}</p>` } }) });
  assert.equal(back.health[0].status, "ok", "the daily recheck brings a revived board straight back");
  assert.equal(back.health[0].notFoundStreak, 0);
  assert.equal(back.jobs.length, 1);
});

test("job-board listings are matched to the employer's own posting only by company and exact title", async () => {
  const { companyKey, linkAggregatorJobs, sameJobTitle, slugCandidates } = await import("../extension/shared/jobs/employer_link.js");
  const { isAggregatorJob, needsOwnSignIn } = await import("../extension/shared/jobs/registry.js");
  const listing = (id, company, title) => ({ id, source: "himalayas", sourceId: "himalayas", ats: "Himalayas", company, title, url: `https://himalayas.app/companies/x/jobs/${id}` });
  const feed = {
    jobs: [
      { id: "gh:1", source: "greenhouse", sourceId: "greenhouse:acme", ats: "Greenhouse", company: "Acme", title: "Backend Engineer", url: "https://job-boards.greenhouse.io/acme/jobs/1" },
      listing("h1", "Acme", "Backend Engineer (Remote, US)"),
      listing("h2", "Leland", "Software Engineering Coach"),
      listing("h3", "Leland", "Senior Software Engineering Coach"),
      listing("h4", "Other Co", "Platform Engineer"),
      listing("h5", "Offline Co", "Data Engineer")
    ]
  };
  const requests = [];
  const http = async (url) => {
    requests.push(url);
    if (url.includes("boards-api.greenhouse.io/v1/boards/otherco/")) return { jobs: [{ id: 5, title: "Platform Engineer", absolute_url: "https://job-boards.greenhouse.io/otherco/jobs/5", company_name: "A Different Company" }] };
    if (url.includes("api.ashbyhq.com/posting-api/job-board/leland")) return { jobs: [{ id: "c0ach", title: "Software Engineering Coach", jobUrl: "https://jobs.ashbyhq.com/leland/c0ach", applyUrl: "https://jobs.ashbyhq.com/leland/c0ach/application", isListed: true, location: "Remote" }] };
    if (url.includes("offline")) throw Object.assign(new Error("offline"), { type: "network" });
    throw Object.assign(new Error("HTTP 404"), { type: "not_found", httpStatus: 404 });
  };
  const now = Date.parse("2026-12-02T12:00:00Z");
  const out = await linkAggregatorJobs(feed, { http, isAggregator: isAggregatorJob, now });
  const byId = Object.fromEntries(out.jobs.map((job) => [job.id, job]));

  // Already read from the employer directly: the copy is dropped and the board credited.
  assert.equal(byId.h1, undefined);
  assert.deepEqual(byId["gh:1"].listedOn, { name: "Himalayas", url: "https://himalayas.app/companies/x/jobs/h1" });
  // Found on the employer's Ashby board: applied to there, like any other job.
  assert.equal(byId.h2.employerLinked, true);
  assert.equal(byId.h2.employerJobId, "c0ach");
  assert.equal(byId.h2.ats, "Ashby");
  assert.match(byId.h2.url, /^https:\/\/jobs\.ashbyhq\.com\/leland\//);
  assert.equal(hasExactPostingUrl(byId.h2), true);
  assert.equal(isAggregatorJob(byId.h2), false);
  // A different level is a different job.
  assert.equal(byId.h3.employerLinked, undefined);
  assert.equal(isAggregatorJob(byId.h3), true);
  // A board with that slug that belongs to another company is never used.
  assert.equal(byId.h4.employerLinked, undefined);
  // A network error is not remembered, so the next refresh tries again; a miss is remembered.
  assert.equal(out.employerLinks[companyKey("Offline Co")], undefined);
  assert.equal(out.employerLinks[companyKey("Other Co")].board, null);
  assert.equal(out.employerLinks[companyKey("Leland")].board.type, "ashby");

  // The next refresh reuses what it learned and makes no new requests for those companies.
  const before = requests.length;
  const again = await linkAggregatorJobs({ jobs: feed.jobs.filter((job) => job.id !== "h5") }, { http, isAggregator: isAggregatorJob, cache: out.employerLinks, now: now + 60 * 60000 });
  assert.equal(requests.length, before);
  assert.equal(again.jobs.find((job) => job.id === "h2").employerLinked, true);
  // New lookups are capped per refresh.
  const many = { jobs: Array.from({ length: 30 }, (_, i) => listing(`m${i}`, `Company ${i}`, "Platform Engineer")) };
  const capped = [];
  await linkAggregatorJobs(many, { http: async (url) => { capped.push(url); throw Object.assign(new Error("404"), { type: "not_found" }); }, isAggregator: isAggregatorJob, now, maxLookups: 5 });
  // Each company may be tried under two slugs (company0, company-0); only five companies are looked up.
  assert.equal(new Set(capped.map((u) => u.match(/(?:boards|job-board|postings)\/([^/?]+)/)[1].replace(/-/g, ""))).size, 5);

  assert.equal(sameJobTitle("Senior Backend Engineer - Remote", "Sr. Backend Engineer"), true);
  assert.equal(sameJobTitle("Backend Engineer II", "Backend Engineer III"), false);
  assert.deepEqual(slugCandidates("Red Canyon Engineering & Software"), ["redcanyonengineeringsoftware", "red-canyon-engineering-software"]);
  // Amazon applications need the user's own amazon.jobs sign-in: opened, never auto-applied.
  assert.equal(needsOwnSignIn({ url: "https://www.amazon.jobs/en/jobs/10611925/software-dev-engineer-ii" }), true);
  assert.equal(needsOwnSignIn({ source: "amazon", url: "" }), true);
  assert.equal(needsOwnSignIn({ url: "https://job-boards.greenhouse.io/acme/jobs/1" }), false);
});

test("Today numbers come only from the tracker, and a notice fires only for jobs that newly need the user", () => {
  const now = new Date("2026-11-18T15:00:00").getTime();
  const today = new Date("2026-11-18T09:00:00").toISOString();
  const yesterday = new Date("2026-11-17T09:00:00").toISOString();
  const apps = [
    { id: "a", company: "Acme", role: "Engineer", status: "Applied", appliedAt: today, elapsedSeconds: 120 },
    { id: "b", company: "Beta", role: "Engineer", status: "Applied", appliedAt: today, elapsedSeconds: 360 },
    { id: "c", company: "Gamma", role: "Engineer", status: "Applied", appliedAt: yesterday },
    { id: "d", company: "Delta", role: "Engineer", status: "Needs You", consentItems: [{ label: "I agree" }], updatedAt: today },
    { id: "e", company: "Echo", role: "Engineer", status: "Needs You", errorFields: [{ label: "Why us?", input: "textarea" }], updatedAt: today },
    { id: "f", company: "Fox", role: "Engineer", status: "Needs You", errorFields: [{ label: "Resume", input: "file" }], holdReason: "run_timed_out", updatedAt: today },
    { id: "g", company: "Golf", role: "Engineer", status: "In Flight", createdAt: today },
    { id: "h", company: "Hotel", role: "Engineer", status: "Skipped", updatedAt: today }
  ];
  const stats = applicationStats(apps, { now, holdText: { run_timed_out: "Run timed out" } });
  assert.equal(stats.submittedToday, 2);
  assert.equal(stats.submittedWeek, 3);
  assert.equal(stats.needsYou, 3);
  assert.equal(stats.inFlight, 1);
  assert.equal(stats.startedToday, 1);
  // Only runs with a measured time count; the hand-marked row has none.
  assert.equal(stats.runsMeasured, 2);
  assert.equal(stats.medianRunMinutes, 2);
  // Skips are not counted against the share sent.
  assert.equal(stats.sentShareWeek, 50);
  assert.deepEqual(stats.topReasons.map((r) => r.label).sort(), ["Consent needed", "Questions to answer", "Run timed out"]);
  assert.equal(waitingReason({ holdReason: "captcha_blocked" }), "Captcha blocked");
  assert.deepEqual(applicationStats([]), { submittedToday: 0, submittedWeek: 0, startedToday: 0, needsYou: 0, inFlight: 0, topReasons: [], medianRunMinutes: null, runsMeasured: 0, sentShareWeek: null });

  assert.equal(needsYouCount(apps), 3);
  assert.equal(needsYouCount(null), 0);
  const before = [{ id: "d", status: "Needs You" }, { id: "e", status: "In Flight" }];
  const fresh = newlyWaiting(before, apps);
  assert.deepEqual(fresh.map((a) => a.id), ["e", "f"]);
  assert.deepEqual(newlyWaiting(apps, apps), []);
  const one = needsYouNotice([apps[4]]);
  assert.equal(one.title, "Echo needs you");
  assert.match(one.message, /^Engineer: Questions to answer\./);
  // The notice names companies and reasons, never answers or field values.
  assert.ok(!/Why us/.test(one.message));
  const many = needsYouNotice(apps.slice(3, 8).map((a) => ({ ...a, status: "Needs You" })));
  assert.equal(many.title, "5 applications need you");
  assert.match(many.message, /^Delta, Echo, Fox and 2 more\./);
  assert.equal(needsYouNotice([]), null);
});

test("Workable boards are read from the public careers widget with descriptions, US scope and exact links", async () => {
  const acme = { id: "workable:acme", type: "workable", slug: "acme", company: "Acme" };
  const payload = {
    name: "Acme",
    jobs: [
      { title: "Backend Engineer", shortcode: "AB12CD34EF", published_on: "2026-11-17", telecommuting: false, employment_type: "Full-time", description: `<p>${DESCRIPTION}</p>`, locations: [{ city: "Austin", region: "Texas", country: "United States", countryCode: "US", hidden: false }] },
      { title: "Platform Engineer", shortcode: "ZZ99", published_on: "2026-11-16", telecommuting: true, description: "<p>Role</p>", locations: [{ city: "London", region: "England", country: "United Kingdom", countryCode: "GB", hidden: false }] },
      { title: "", shortcode: "NOPE" },
      { title: "No code" }
    ]
  };
  const [us, uk, ...rest] = parseWorkableList(payload, acme);
  assert.equal(rest.length, 0);
  assert.equal(us.url, "https://apply.workable.com/acme/j/AB12CD34EF/");
  assert.equal(us.locationScope, "us");
  assert.equal(us.location, "Austin, Texas, United States");
  assert.match(us.descriptionText, /Python and TypeScript/);
  assert.equal(uk.locationScope, "non_us");
  assert.equal(uk.workMode, "Remote");
  assert.throws(() => parseWorkableList({ name: "Acme" }, acme), /not a list/);
  assert.equal(parseWorkableDetail({ state: "closed", description: "<p>x</p>" }).closed, true);
  assert.match(parseWorkableDetail({ state: "published", description: "<p>Role</p>", requirements: "<p>Python</p>" }).descriptionText, /Role[\s\S]*Python/);

  assert.equal(sourceListUrl(acme), "https://apply.workable.com/api/v1/widget/accounts/acme?details=true");
  const listed = JOB_SOURCES.find((s) => s.type === "workable");
  assert.ok(listed, "at least one Workable board is registered");
  assert.equal(isAllowedSourceUrl(`https://apply.workable.com/api/v1/widget/accounts/${listed.slug}?details=true`), true);
  assert.equal(isAllowedSourceUrl(`https://apply.workable.com/api/v2/accounts/${listed.slug}/jobs/ABC`), true);
  assert.equal(isAllowedSourceUrl("https://apply.workable.com/api/v1/widget/accounts/not-a-listed-board"), false);
  assert.equal(isAllowedSourceUrl(`http://apply.workable.com/api/v1/widget/accounts/${listed.slug}`), false);

  const result = await fetchSource(acme, { wait: noWait, now: () => NOW, fetchImpl: respond({ "/widget/accounts/acme": payload }) });
  assert.equal(result.health.status, "ok");
  assert.ok(result.jobs.some((j) => j.url === "https://apply.workable.com/acme/j/AB12CD34EF/" && j.descriptionStatus === "full" && j.ats === "Workable"));
});

test("a first fill stores at most one partial feed per interval, then the finished feed last", async () => {
  const boards = Array.from({ length: 6 }, (_, i) => ({ id: `greenhouse:b${i}`, type: "greenhouse", slug: `b${i}`, company: `B${i}` }));
  const fetchImpl = async (url) => {
    const m = String(url).match(/boards\/(b\d)\/jobs\?content=false/);
    if (m) return Response.json({ jobs: [{ ...greenhousePayload.jobs[0], id: 100 + Number(m[1][1]), absolute_url: `https://job-boards.greenhouse.io/${m[1]}/jobs/${100 + Number(m[1][1])}` }] });
    return Response.json({ content: DESCRIPTION });
  };
  const writes = [];
  let stored = null;
  const storageKeysWritten = [];
  const hadChrome = "chrome" in globalThis;
  const before = globalThis.chrome;
  // The feed goes to the feed store; chrome.storage only gets the small change note.
  setFeedBackendForTests({
    read: () => stored,
    write: async (feed) => {
      writes.push(feed?.partial === true ? "partial" : "full");
      await new Promise((r) => setTimeout(r, 5));
      stored = feed;
    }
  });
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async (obj) => { storageKeysWritten.push(...Object.keys(obj)); }
      }
    }
  };
  try {
    resetJobFeedForTests();
    const partials = [];
    const result = await getJobFeed({ forceRefresh: true, sources: boards, concurrency: 1, partialEveryMs: 0, wait: noWait, credentials: {}, fetchImpl, onPartial: (feed) => partials.push(feed) });
    assert.ok(partials.length >= 4, "the page still hears every partial feed");
    assert.deepEqual(writes, ["partial", "full"], "one partial write inside the interval, and the finished feed is written last");
    assert.equal(stored.partial, undefined);
    assert.equal(result.feed.jobs.length, 6);
    assert.ok(storageKeysWritten.includes("jobify_job_feed_meta"), "pages are told the feed changed");
    assert.ok(!storageKeysWritten.includes("jobify_job_feed_v2"), "the 30+ MB feed itself never goes through chrome.storage");
  } finally {
    setFeedBackendForTests(null);
    resetJobFeedForTests();
    if (hadChrome) globalThis.chrome = before;
    else delete globalThis.chrome;
  }
});

test("Best match puts fresh postings first among equal matches and spreads companies, without changing the shown score", async () => {
  const { bestMatchOrder, agePenalty } = await import("../extension/shared/jobs/rank.js");
  const job = (id, company, score, days, blockers = []) => ({ id, company, matchScore: score, match: { blockers }, postedAt: { ageHours: days === null ? null : days * 24 } });
  // The real first page: ten near-identical Sierra roles, several two months old, above fresh matches.
  const jobs = [
    ...Array.from({ length: 6 }, (_, i) => job(`sierra${i}`, "Sierra", 80, 71)),
    job("fresh_ai", "HeyGen", 78, 2),
    job("fresh_eval", "Mercor", 76, 1),
    ...["Braintrust", "LangChain", "Decagon", "Notion"].map((co, i) => job(`other${i}`, co, 70, 10)),
    job("ancient", "Woongjin", 81, 600),
    job("blocked", "Acme", 95, 1, ["Posting requires 5+ years of experience"]),
    job("unscored", "Quiet", null, 1)
  ];
  const order = bestMatchOrder(jobs).map((j) => j.id);
  assert.deepEqual(order.slice(0, 2), ["fresh_ai", "fresh_eval"], order.join(","));
  assert.ok(order.indexOf("ancient") > order.indexOf("fresh_eval"), "a 600-day-old posting doesn't top fresh matches");
  assert.ok(order.slice(0, 8).filter((id) => id.startsWith("sierra")).length <= 2, `one company doesn't fill the top: ${order.join(",")}`);
  assert.ok(order.indexOf("sierra0") < order.indexOf("ancient"), "a two-month-old match still beats a 600-day-old one");
  assert.equal(order.at(-1), "blocked", "jobs with blockers still come last");
  assert.ok(order.indexOf("unscored") > order.indexOf("sierra5"), "unscored jobs come after scored ones");
  assert.equal(jobs.find((j) => j.id === "ancient").matchScore, 81, "the shown score is unchanged");
  assert.equal(agePenalty(24), 0);
  assert.ok(agePenalty(60 * 24) > agePenalty(20 * 24) && agePenalty(2000 * 24) <= 30);
  // Equal score and age: order is stable by age, nothing is dropped.
  assert.equal(bestMatchOrder(jobs).length, jobs.length);
});

test("A title that asks for a spoken language is a blocker unless the profile lists it", async () => {
  const { languageBlocker, scoreJob } = await import("../extension/shared/jobs/pipeline.js");
  assert.match(languageBlocker({ title: "Software Engineer, Agent (Spanish speaking)" }, {}), /Spanish speaker/);
  assert.match(languageBlocker({ title: "Software Engineer, Agent (Brazilian Portuguese speaking)" }, {}), /Portuguese/);
  assert.match(languageBlocker({ title: "Bilingual (Japanese) Solutions Engineer" }, {}), /Japanese/);
  assert.equal(languageBlocker({ title: "Software Engineer, Agent (Spanish speaking)" }, { personal: { spokenLanguages: ["Spanish"] } }), "");
  assert.equal(languageBlocker({ title: "Brazilian Portuguese speaking Engineer" }, { personal: { spokenLanguages: "Portuguese, English" } }), "");
  for (const title of ["Software Engineer, Agent", "Speaker Recognition ML Engineer", "Software Engineer (Japan)", "Python Engineer"]) {
    assert.equal(languageBlocker({ title }, {}), "", title);
  }
  const scored = scoreJob({ title: "Software Engineer (French speaking)", descriptionStatus: "missing", description: "", sponsorship: { status: "unknown" } }, {});
  assert.ok(scored.blockers.some((b) => /French speaker/.test(b)), JSON.stringify(scored.blockers));
});

test("Workday detail fetches short-circuit on bot_check instead of hammering all jobs", async () => {
  const jobPostings = Array.from({ length: 10 }, (_, i) => ({
    title: `Software Engineer ${i}`,
    externalPath: `/job/Remote/Software-Engineer-${i}_R${i}`,
    locationsText: "Remote - US",
    postedOn: "Posted Today"
  }));
  let detailCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/jobs")) return Response.json({ jobPostings: url.includes("AI") ? [] : jobPostings });
    detailCalls += 1;
    return new Response("<html>challenge</html>", { status: 429, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } });
  };
  const result = await fetchSource(workday, { wait: noWait, now: () => NOW, fetchImpl });
  assert.equal(result.health.status, "ok");
  assert.equal(result.jobs.length, 10);
  assert.ok(detailCalls <= 2, `expected detail short-circuit <= 2 calls, got ${detailCalls}`);
});

test("Workday and SmartRecruiters reuse full descriptions when postings are unchanged", async () => {
  let wdDetails = 0;
  const wdPostings = Array.from({ length: 3 }, (_, i) => ({
    title: `Backend Engineer ${i}`,
    externalPath: `/job/US/Backend-Engineer-${i}_R${i}`,
    locationsText: "Austin, TX",
    postedOn: "Posted Today"
  }));
  const wdFetch = async (url) => {
    if (String(url).endsWith("/jobs")) return Response.json({ jobPostings: wdPostings });
    wdDetails += 1;
    return Response.json({ jobPostingInfo: { jobDescription: DESCRIPTION, startDate: "2026-11-18T00:00:00Z" } });
  };
  const firstWd = await refreshJobFeed({ sources: [workday], wait: noWait, now: () => NOW, fetchImpl: wdFetch });
  assert.equal(wdDetails, 3);
  wdDetails = 0;
  const secondWd = await refreshJobFeed({ sources: [workday], previous: firstWd, wait: noWait, now: () => new Date(NOW.getTime() + 3600000), fetchImpl: wdFetch });
  assert.equal(wdDetails, 0, "unchanged Workday postings should reuse cached descriptions");
  assert.equal(secondWd.health[0].detailsReused, 3);

  const sr = { id: "smartrecruiters:acme", type: "smartrecruiters", slug: "acme", company: "Acme" };
  let srDetails = 0;
  const srFetch = async (url) => {
    if (String(url).includes("/postings?")) {
      return Response.json({
        content: [{ id: "sr1", name: "Software Engineer", ref: "https://api.smartrecruiters.com/v1/companies/acme/postings/sr1", location: { city: "Seattle", region: "WA", country: "us" }, releasedDate: "2026-11-18T10:00:00Z" }]
      });
    }
    srDetails += 1;
    return Response.json({ id: "sr1", name: "Software Engineer", jobAd: { sections: { jobDescription: { text: `<p>${DESCRIPTION}</p>` } } } });
  };
  const firstSr = await refreshJobFeed({ sources: [sr], wait: noWait, now: () => NOW, fetchImpl: srFetch });
  assert.equal(srDetails, 1);
  srDetails = 0;
  const secondSr = await refreshJobFeed({ sources: [sr], previous: firstSr, wait: noWait, now: () => new Date(NOW.getTime() + 3600000), fetchImpl: srFetch });
  assert.equal(srDetails, 0, "unchanged SmartRecruiters postings should reuse cached descriptions");
  assert.equal(secondSr.health[0].detailsReused, 1);
});

test("hydrateJob hydrates custom Greenhouse boards missing from static JOB_SOURCES", async () => {
  const customJob = {
    id: "greenhouse:customco:999",
    sourceId: "greenhouse:customco",
    source: "greenhouse",
    sourceJobId: "999",
    company: "CustomCo",
    title: "Software Engineer",
    url: "https://job-boards.greenhouse.io/customco/jobs/999",
    location: "Remote - US",
    locationScope: "us_remote",
    workMode: "Remote",
    employmentType: "Full-time",
    postedAt: { kind: "updated", value: "2026-11-18T10:00:00Z" },
    descriptionStatus: "missing",
    description: ""
  };
  const fetchImpl = async () => Response.json({ content: `<p>${DESCRIPTION}</p>`, updated_at: "2026-11-18T10:00:00Z" });
  const hydrated = await hydrateJob(customJob, { wait: noWait, now: () => NOW, fetchImpl });
  assert.equal(hydrated.descriptionStatus, "full");
  assert.match(hydrated.description, /Python and TypeScript/);

  const customSr = await hydrateJob(
    { ...customJob, id: "smartrecruiters:customsr:sr1", sourceId: "smartrecruiters:customsr", source: "smartrecruiters", sourceJobId: "sr1", url: "https://jobs.smartrecruiters.com/customsr/sr1-eng" },
    { wait: noWait, now: () => NOW, fetchImpl: async () => Response.json({ active: true, postingUrl: "https://jobs.smartrecruiters.com/customsr/sr1-eng", jobAd: { sections: { jobDescription: { text: `<p>${DESCRIPTION}</p>` } } } }) }
  );
  assert.equal(customSr.descriptionStatus, "full");

  const customWk = await hydrateJob(
    { ...customJob, id: "workable:customwk:WK123", sourceId: "workable:customwk", source: "workable", sourceJobId: "WK123", url: "https://apply.workable.com/customwk/j/WK123/" },
    { wait: noWait, now: () => NOW, fetchImpl: async () => Response.json({ state: "published", description: `<p>${DESCRIPTION}</p>` }) }
  );
  assert.equal(customWk.descriptionStatus, "full");
});

test("Eightfold, Oracle HCM, Atlassian, and Rippling parsers handle list/detail shapes, US scope, and exact URLs", () => {
  const efSource = { id: "eightfold:nvidia", type: "eightfold", api: "pcsx", slug: "nvidia", company: "NVIDIA", host: "https://nvidia.eightfold.ai", domain: "nvidia.com" };
  const [ef] = parseEightfoldPcsxList({
    data: {
      positions: [{
        id: 893399093850,
        name: "Applied AI Engineer",
        standardizedLocations: ["Santa Clara, CA, US"],
        postedTs: 1796256000,
        workLocationOption: "hybrid",
        positionUrl: "/careers/job/893399093850"
      }]
    }
  }, efSource);
  assert.equal(ef.sourceJobId, "893399093850");
  assert.equal(ef.locationScope, "us");
  assert.equal(ef.url, "https://nvidia.eightfold.ai/careers/job/893399093850");
  assert.ok(hasExactPostingUrl({ url: ef.url, sourceJobId: ef.sourceJobId }));
  const efDet = parseEightfoldPcsxDetail({ data: { jobDescription: `<p>${DESCRIPTION}</p>`, efcustomTextTimeType: "Full time" } });
  assert.equal(efDet.employmentType, "Full time");
  assert.match(efDet.descriptionText, /Python and TypeScript/);

  const efV2Source = { id: "eightfold:netflix", type: "eightfold", api: "v2", slug: "netflix", company: "Netflix", host: "https://explore.jobs.netflix.net", domain: "netflix.com" };
  const [nf] = parseEightfoldV2List({
    positions: [{
      id: 790319878697,
      name: "Software Engineer (L5)",
      locations: ["Remote, United States"],
      canonicalPositionUrl: "https://explore.jobs.netflix.net/careers/job/790319878697?microsite=netflix.com",
      t_create: 1796256000
    }]
  }, efV2Source);
  assert.equal(nf.url, "https://explore.jobs.netflix.net/careers/job/790319878697");
  assert.equal(nf.locationScope, "us");
  assert.ok(hasExactPostingUrl({ url: nf.url, sourceJobId: nf.sourceJobId }));
  assert.match(parseEightfoldV2Detail({ job_description: `<p>${DESCRIPTION}</p>` }).descriptionText, /Python and TypeScript/);

  const oraSource = { id: "oraclehcm:oracle", type: "oraclehcm", slug: "oracle", company: "Oracle", host: "https://eeho.fa.us2.oraclecloud.com", site: "CX_45001" };
  const [ora] = parseOracleHcmList({
    items: [{
      requisitionList: [{
        Id: "352060",
        Title: "Software Engineer",
        PrimaryLocation: "Seattle, WA, United States",
        PrimaryLocationCountry: "US",
        PostedDate: "2026-12-04"
      }]
    }]
  }, oraSource);
  assert.equal(ora.url, "https://eeho.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_45001/job/352060");
  assert.equal(ora.locationScope, "us");
  assert.ok(hasExactPostingUrl({ url: ora.url, sourceJobId: ora.sourceJobId }));
  assert.match(parseOracleHcmDetail({ items: [{ ExternalDescriptionStr: `<p>${DESCRIPTION}</p>` }] }).descriptionText, /Python and TypeScript/);

  const [atl] = parseAtlassianList([{
    id: 25813,
    title: "Software Engineer",
    locations: ["Sydney - Australia", "San Francisco - United States - San Francisco, CA"],
    overview: `<p>${DESCRIPTION}</p>`,
    portalJobPost: { portalUrl: "https://campus-americas.icims.com/jobs/25813/software-engineer/job", updatedDate: "2026-12-03" }
  }]);
  assert.equal(atl.locationScope, "us");
  assert.equal(atl.location, "San Francisco - United States - San Francisco, CA");
  assert.ok(hasExactPostingUrl({ url: atl.url, sourceJobId: atl.sourceJobId }));

  const ripSource = { id: "rippling:rippling", type: "rippling", slug: "rippling", company: "Rippling" };
  const ripList = parseRipplingList([
    { uuid: "96601a74-e7b6-469d-8c69-6fdfd1c83bc0", name: "Backend Software Engineer", url: "https://ats.rippling.com/rippling/jobs/96601a74-e7b6-469d-8c69-6fdfd1c83bc0", workLocation: { label: "San Francisco, CA" } },
    { uuid: "96601a74-e7b6-469d-8c69-6fdfd1c83bc0", name: "Backend Software Engineer", url: "https://ats.rippling.com/rippling/jobs/96601a74-e7b6-469d-8c69-6fdfd1c83bc0", workLocation: { label: "New York, NY" } }
  ], ripSource);
  assert.equal(ripList.length, 1);
  assert.equal(ripList[0].location, "San Francisco, CA • New York, NY");
  assert.equal(ripList[0].locationScope, "us");
  assert.ok(hasExactPostingUrl({ url: ripList[0].url, sourceJobId: ripList[0].sourceJobId }));
  assert.match(parseRipplingDetail({ description: { role: `<p>${DESCRIPTION}</p>` }, employmentType: { id: "Full-time" } }).descriptionText, /Python and TypeScript/);
});

test("JS and Python source allowlists match for new board types, Eightfold shares host limit, and tightened filter drops off-target titles", async () => {
  const allowedUrls = [
    "https://nvidia.eightfold.ai/api/pcsx/search?domain=nvidia.com&query=software+engineer&start=0",
    "https://nvidia.eightfold.ai/api/pcsx/position_details?position_id=123&domain=nvidia.com&hl=en",
    "https://explore.jobs.netflix.net/api/apply/v2/jobs/790319878697?domain=netflix.com",
    "https://eeho.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true",
    "https://jpmc.fa.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all",
    "https://www.atlassian.com/endpoint/careers/listings",
    "https://api.rippling.com/platform/api/ats/v1/board/rippling/jobs/96601a74-e7b6-469d-8c69-6fdfd1c83bc0"
  ];
  const blockedUrls = [
    "https://nvidia.eightfold.ai/api/internal/secret",
    "https://unknown.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions",
    "https://www.atlassian.com/other/endpoint",
    "https://api.rippling.com/platform/api/ats/v1/board/other/jobs"
  ];
  for (const url of allowedUrls) assert.equal(isAllowedSourceUrl(url), true, url);
  for (const url of blockedUrls) assert.equal(isAllowedSourceUrl(url), false, url);

  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      "import json, sys; sys.path.insert(0, 'backend'); from server import is_allowed_source_url; data = json.loads(sys.argv[1]); print(json.dumps([[is_allowed_source_url(u) for u in data['allow']], [is_allowed_source_url(u) for u in data['block']]]))",
      JSON.stringify({ allow: allowedUrls, block: blockedUrls })
    ],
    { cwd: ROOT, encoding: "utf8" }
  );
  const [pyAllowed, pyBlocked] = JSON.parse(pyOut);
  assert.ok(pyAllowed.every(Boolean), JSON.stringify(pyAllowed));
  assert.ok(pyBlocked.every((x) => x === false), JSON.stringify(pyBlocked));

  let activeEf = 0;
  let maxEf = 0;
  await Promise.all(
    [
      "https://nvidia.eightfold.ai/api/pcsx/search",
      "https://apply.careers.microsoft.com/api/pcsx/search",
      "https://careers.qualcomm.com/api/pcsx/search",
      "https://explore.jobs.netflix.net/api/apply/v2/jobs"
    ].map((url) =>
      fetchJson(url, {
        wait: noWait,
        fetchImpl: async () => {
          activeEf += 1;
          maxEf = Math.max(maxEf, activeEf);
          await new Promise((r) => setTimeout(r, 15));
          activeEf -= 1;
          return Response.json({ ok: true });
        }
      })
    )
  );
  assert.ok(maxEf <= 1, `Eightfold portals must share limit=1, observed max=${maxEf}`);

  const titles = [
    "Software Engineer",
    "AI Engineer",
    "ML Platform Engineer",
    "Backend Software Engineer",
    "Solutions Engineer, Enterprise",
    "Forward Deployed Enablement Engineer - Customer Success",
    "Formal Verification Engineer",
    "Software R&D Engineer, Static Timing Analysis",
    "Risk & Compliance Engineer",
    "Forward Deployed Software Engineer - Germany Forward Deployed",
    "Software Development Engineer in Test (SDET)"
  ];
  const payload = {
    jobs: titles.map((title, index) => ({
      id: index + 1,
      title,
      absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${index + 1}`,
      location: { name: "San Francisco, CA" }
    }))
  };
  const feed = await refreshJobFeed({
    sources: [gh],
    wait: noWait,
    now: () => NOW,
    fetchImpl: respond({ "/jobs?content=false": payload, "/jobs/": { content: DESCRIPTION } })
  });
  assert.deepEqual(
    feed.jobs.map((j) => j.title).sort(),
    ["AI Engineer", "Backend Software Engineer", "ML Platform Engineer", "Software Engineer"]
  );
});

test("expanded 850+ job registry has clean metadata and matching JS/Python allowlists", () => {
  assert.ok(JOB_SOURCES.length >= 850, `expected >= 850 sources, got ${JOB_SOURCES.length}`);
  assert.equal(new Set(JOB_SOURCES.map((s) => s.id.toLowerCase())).size, JOB_SOURCES.length, "source ids must be unique case-insensitively");
  for (const s of JOB_SOURCES) {
    assert.ok(s.company && s.company.trim() === s.company, `untrimmed or empty company on ${s.id}`);
  }
  const sampled = ["greenhouse", "ashby", "lever", "smartrecruiters", "workable", "rippling", "eightfold", "oraclehcm", "atlassian", "workday"]
    .map((t) => JOB_SOURCES.find((s) => s.type === t && (t !== "eightfold" || s.id === "eightfold:citi")))
    .filter(Boolean)
    .map((s) => sourceListUrl(s));
  for (const u of sampled) assert.equal(isAllowedSourceUrl(u), true, `JS allowlist rejected ${u}`);
  const pyOut = execFileSync(
    "python3",
    ["-c", "import json, sys; sys.path.insert(0, 'backend'); from server import is_allowed_source_url, JOB_SOURCES; urls = json.loads(sys.argv[1]); print(json.dumps([len(JOB_SOURCES), [is_allowed_source_url(u) for u in urls]]))", JSON.stringify(sampled)],
    { cwd: ROOT, encoding: "utf8" }
  );
  const [pyCount, pyAllowed] = JSON.parse(pyOut);
  assert.equal(pyCount, JOB_SOURCES.length);
  assert.ok(pyAllowed.every(Boolean), JSON.stringify(pyAllowed));
});

test("Match-score bench: every job is labelled and the score is no worse than the saved baseline", async () => {
  const { runBench, predictedLabel } = await import("./score_bench/run_bench.mjs");
  assert.equal(predictedLabel({ score: 70, blockers: [] }), "strong");
  assert.equal(predictedLabel({ score: 50, blockers: [] }), "maybe");
  assert.equal(predictedLabel({ score: 10, blockers: [] }), "poor");
  assert.equal(predictedLabel({ score: 90, blockers: ["x"] }), "blocked");
  assert.equal(predictedLabel({ score: null, blockers: [] }), "unscored");
  const { rows, summary } = runBench();
  assert.equal(rows.length, 53);
  const candidate = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/bench_candidate.json"), "utf8"));
  assert.match(JSON.stringify(candidate), /fictional/i, "bench candidate must stay fictional");
  assert.ok(candidate.profile.allSkillsFlat?.length > 10, "bench skills must sit where the real profile keeps them");
  const base = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/reports/baseline.json"), "utf8")).summary;
  assert.ok(summary.agreementPct >= base.agreementPct, `label agreement fell: ${base.agreementPct}% -> ${summary.agreementPct}%`);
  assert.ok(summary.pairOrderPct >= base.pairOrderPct, `pair order fell: ${base.pairOrderPct}% -> ${summary.pairOrderPct}%`);
  assert.ok(summary.wrongBlocks.length <= base.wrongBlocks.length, `more applicable jobs hidden: ${summary.wrongBlocks.join(", ")}`);
  assert.ok(summary.missedBlocks.length <= base.missedBlocks.length, `more missed blocks: ${summary.missedBlocks.join(", ")}`);
});

test("Match score: a short experience gap lowers the score, unclear export wording and clearance eligibility are judged right, specialist titles are not plain SWE", async () => {
  const { analyzeJobPosting, classifyJobSponsorshipAndWorkAuth } = await import("../extension/shared/verified_tailor.js");
  const { matchTargetRole } = await import("../extension/shared/ats_analyzer.js");
  const bank = {
    experienceSummary: { totalYearsText: "about 4 years" },
    skills: ["Python", "TypeScript", "PostgreSQL", "AWS", "Docker", "Kubernetes"],
    workAuthorization: { status: "confirmed", requiresSponsorship: true, isUSCitizenOrPR: false }
  };
  const profile = { allSkillsFlat: bank.skills, preferences: { targetRoles: ["Software Engineer", "Backend Engineer"] } };
  const body = (years, extra = "") => `About the role. We build backend services for payments at scale. You will design APIs and own services in production.
Requirements:
- ${years}+ years of software engineering experience
- Strong Python and TypeScript
- Experience with PostgreSQL and AWS
- Docker and Kubernetes in production
${extra}
We value ownership, clear writing and kindness. Benefits include health care and a learning budget for every engineer on the team.`;
  const job = (title, description) => ({ title, company: "Acme", location: "Remote, US", descriptionStatus: "full", description, sponsorship: classifySponsorship(description) });

  // One year short: still applicable, scored lower than a job asking for the years the user has.
  const fits = scoreJob(job("Backend Engineer", body(3)), profile, bank);
  const oneShort = scoreJob(job("Backend Engineer", body(5)), profile, bank);
  const threeShort = scoreJob(job("Backend Engineer", body(7)), profile, bank);
  assert.deepEqual(oneShort.blockers, []);
  assert.ok(oneShort.score < fits.score && threeShort.score < oneShort.score, `${fits.score} > ${oneShort.score} > ${threeShort.score}`);
  assert.match(oneShort.note, /1 more year/);
  // Apply-time holds are unchanged: the posting analysis still holds the gap and a Senior title.
  assert.ok(analyzeJobPosting(job("Backend Engineer", body(5)), bank).knockouts.some((k) => k.code === "minimum_years_conflict"));
  const senior = scoreJob(job("Senior Backend Engineer", body(3)), profile, bank);
  assert.deepEqual(senior.blockers, []);
  assert.ok(analyzeJobPosting(job("Senior Backend Engineer", body(3)), bank).knockouts.some((k) => k.code === "seniority_review"));
  assert.ok(scoreJob(job("Staff Backend Engineer", body(3)), profile, bank).blockers.some((b) => /above the verified experience/.test(b)));

  // "without sponsorship for an export license" is not a visa refusal, but still holds for review when applying.
  const exportLine = "Applicants must be able to work under export laws without sponsorship for an export license.";
  const exportJob = job("Backend Engineer", body(3, exportLine));
  assert.notEqual(exportJob.sponsorship.status, "does_not_sponsor");
  assert.deepEqual(scoreJob(exportJob, profile, bank).blockers, []);
  assert.equal(classifyJobSponsorshipAndWorkAuth(exportLine, bank.workAuthorization)?.code, "sponsorship_ambiguous");
  assert.equal(classifySponsorship("We do not sponsor visas for this role.").status, "does_not_sponsor");

  // Clearance "or eligibility to obtain one" needs citizenship: a blocker only for a non-citizen.
  const clearance = job("Backend Engineer", body(3, "- Active US Security clearance or eligibility and willingness to obtain a US Security clearance"));
  assert.ok(scoreJob(clearance, profile, bank).blockers.some((b) => /security clearance/i.test(b)));
  const citizen = { ...bank, workAuthorization: { status: "confirmed", requiresSponsorship: false, isUSCitizenOrPR: true } };
  assert.ok(!scoreJob(clearance, profile, citizen).blockers.some((b) => /security clearance/i.test(b)));

  // Specialist tracks and new-grad roles.
  assert.equal(matchTargetRole("iOS Engineer, Identity", ["Software Engineer"]).matched, false);
  assert.equal(matchTargetRole("Product Security Engineer", ["Software Engineer", "Backend Engineer"]).matched, false);
  assert.equal(matchTargetRole("iOS Engineer", ["iOS Engineer"]).matched, true);
  assert.equal(matchTargetRole("Software Engineer, Backend", ["Software Engineer"]).matched, true);
  assert.equal(matchTargetRole("Full Stack Engineer", ["Software Engineer"]).matched, true);
  const newGrad = scoreJob(job("Software Engineer, New Grad", body(0)), profile, bank);
  assert.ok(newGrad.score <= 35 && /new-grad/.test(newGrad.note));
});

test("Web Hub scores jobs itself with the extension's own scoreJob, from the scoring-only profile", async () => {
  const shared = new URL("../extension/shared/", import.meta.url).href;
  const src = fs.readFileSync(path.join(process.cwd(), "extension/hub/local_score.js"), "utf8").replaceAll('"/shared/', `"${shared}`);
  const tmp = path.join(process.cwd(), "backend", `.tmp_local_score_${process.pid}.mjs`);
  fs.writeFileSync(tmp, src);
  try {
    const { loadScoreProfile, scoreJobsLocally } = await import(`file://${tmp}`);
    const { buildJob } = await import("../extension/shared/jobs/normalize.js");
    const { capturedAt, jobs } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/jobs.json"), "utf8"));
    const candidate = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/bench_candidate.json"), "utf8"));
    const feed = jobs.map((e) => buildJob(e.raw, e.source, capturedAt));
    feed.push({ ...feed[0], id: "no-description", descriptionStatus: "summary", description: "" });

    let asked = null;
    const fakeFetch = async (url, init) => {
      asked = { url, init };
      return { ok: true, json: async () => ({ ok: true, profile: candidate.profile, evidenceBank: candidate.evidenceBank }) };
    };
    const scoreProfile = await loadScoreProfile({ fetchImpl: fakeFetch, force: true });
    assert.equal(asked.url, "/api/score-profile");
    assert.equal(asked.init.cache, "no-store");
    const scores = await scoreJobsLocally(feed, scoreProfile, { chunk: 7 });
    assert.equal(scores.size, jobs.length, "every job with a full description is scored; others are left to the Hub");
    assert.equal(scores.has("no-description"), false);
    for (const job of feed.slice(0, jobs.length)) {
      assert.deepEqual(scores.get(job.id), scoreJob(job, candidate.profile, candidate.evidenceBank), job.title);
    }
    assert.equal(await scoreJobsLocally(feed, scoreProfile, { chunk: 7, isCancelled: () => true }), null);
    const failing = await loadScoreProfile({ fetchImpl: async () => ({ ok: false }), force: true });
    assert.equal(failing, null);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test("salary minimum also reads the posting's pay field, not only the description text", async () => {
  const { buildJob } = await import("../extension/shared/jobs/normalize.js");
  const candidate = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/bench_candidate.json"), "utf8"));
  const profile = { ...candidate.profile, preferences: { ...candidate.profile.preferences, minSalary: 120000 } };
  const description = [
    "We are hiring a Software Engineer to build Python and FastAPI backend services on PostgreSQL.",
    "You will ship React and TypeScript features, run Docker on Kubernetes in AWS, and own CI/CD.",
    "Requirements: 2+ years of software engineering experience, strong Python, SQL and REST APIs."
  ].join("\n");
  const raw = { sourceJobId: "pay-1", title: "Software Engineer", company: "Example", url: "https://example.com/jobs/1", location: "San Francisco, CA", locationScope: "us", descriptionText: description, posted: { published: null, updated: null } };
  const source = { id: "greenhouse:example", type: "greenhouse", company: "Example" };
  const low = scoreJob(buildJob({ ...raw, compensation: "$90,000 - $112,000 per year" }, source, "2026-12-09T00:00:00Z"), profile, candidate.evidenceBank);
  assert.ok(low.blockers.some((b) => /below your \$120,000 minimum/.test(b)), JSON.stringify(low.blockers));
  const ok = scoreJob(buildJob({ ...raw, compensation: "$150,000 - $180,000 per year" }, source, "2026-12-09T00:00:00Z"), profile, candidate.evidenceBank);
  assert.ok(!ok.blockers.some((b) => /minimum/.test(b)), JSON.stringify(ok.blockers));
});

test("matching: excluded locations, focus keywords, AI Builder titles, PhD wording, monitoring", async () => {
  const { excludedLocationHit, focusKeywordMiss, FOCUS_MISS_CAP, evaluateJobMatch } = await import("../extension/shared/ats_analyzer.js");
  const { classifyRoleFit } = await import("../extension/shared/verified_tailor.js");
  const prefs = { excludedLocations: ["NJ", "New Jersey"], preferredLocations: ["San Francisco", "Newark, CA"], focusKeywords: ["LLM", "agents", "ML"] };
  const profile = { preferences: prefs };
  assert.equal(excludedLocationHit({ location: "Newark", title: "Software Engineer (Hybrid - Newark, NJ)" }, profile), "NJ");
  assert.equal(excludedLocationHit({ location: "Newark, CA", title: "Software Engineer" }, profile), null);
  assert.equal(excludedLocationHit({ location: "San Francisco; Jersey City, NJ", title: "Engineer" }, profile), null, "a preferred location listed too keeps the job");
  assert.equal(excludedLocationHit({ location: "Newark, NJ" }, { preferences: {} }), null, "no rule saved, no block");
  assert.equal(focusKeywordMiss({ title: "Software Engineer", description: "Build LLM tools and agents." }, profile), false);
  assert.equal(focusKeywordMiss({ title: "Software Engineer", description: "Partner with ML teams on payments." }, profile), true, "one passing mention is not enough");
  assert.equal(focusKeywordMiss({ title: "ML Engineer", description: "Payments." }, profile), false, "a focus word in the title is enough");
  assert.equal(focusKeywordMiss({ title: "Software Engineer", description: "PHP and Hack web apps. HTML forms." }, profile), true, "ML must not match inside HTML");
  assert.equal(focusKeywordMiss({ title: "x", description: "anything" }, { preferences: {} }), false);
  assert.equal(FOCUS_MISS_CAP, 64);
  const bank = { experienceSummary: { totalYearsText: "about 3 years" } };
  assert.equal(classifyRoleFit("AI Builder, Emerging Talent", bank), null);
  assert.equal(classifyRoleFit("Media Monitoring Analyst II", bank)?.code, "role_mismatch");
  const desc = (extra) => `We build backend services in Python and SQL with Docker and Kubernetes on AWS.\nRequirements: strong Python, REST APIs, CI/CD.\n${extra}`;
  const phd = (text) => evaluateJobMatch({ title: "Applied Scientist", description: desc(text) }, {}, null).dealbreakers?.some?.((d) => /PhD/.test(d));
  for (const t of ["PhD in Computer Science required.", "Ph.D. required.", "Must have a PhD.", "A PhD degree is required."]) assert.ok(phd(t), t);
  for (const t of ["Master's or PhD preferred.", "PhD a plus."]) assert.ok(!phd(t), t);
  const mon = evaluateJobMatch({ title: "Software Engineer", description: desc("You will handle monitoring of customer accounts.") }, {}, null);
  assert.ok(!JSON.stringify(mon.keywords || {}).includes("Observability"), "plain 'monitoring' is not an observability skill");
});

test("matching: SRE titles are engineering; any years gap caps the score", async () => {
  const { classifyRoleFit } = await import("../extension/shared/verified_tailor.js");
  const { evaluateJobMatch, YEARS_STRETCH_CAP, YEARS_OUT_OF_REACH_CAP } = await import("../extension/shared/ats_analyzer.js");
  const bank3 = { experienceSummary: { totalYearsText: "about 3 years" } };
  assert.equal(classifyRoleFit("Forward Deployed SRE (SRE-FDE)", bank3), null);
  assert.equal(classifyRoleFit("Site Reliability Engineer", bank3), null);
  const candidate = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/bench_candidate.json"), "utf8"));
  const bank = { ...candidate.evidenceBank, experienceSummary: { ...candidate.evidenceBank.experienceSummary, totalYearsText: "about 3 years" } };
  const desc = (years) => [
    "We are hiring a Backend Engineer to build Python and FastAPI services on PostgreSQL, with React and TypeScript.",
    "You will run Docker on Kubernetes in AWS, own CI/CD, REST APIs and SQL, and build LLM evaluation and RAG features.",
    `Requirements: ${years}+ years of software engineering experience with Python, SQL, Docker and Kubernetes.`
  ].join("\n");
  const score = (years) => evaluateJobMatch({ title: "Backend Engineer", description: desc(years) }, candidate.profile, bank).matchScore;
  assert.ok(score(3) > YEARS_STRETCH_CAP, `no gap stays strong (${score(3)})`);
  assert.ok(score(4) <= YEARS_STRETCH_CAP, `one year short is at most a stretch (${score(4)})`);
  assert.ok(score(6) <= YEARS_OUT_OF_REACH_CAP, `three or more years short is out of reach (${score(6)})`);
});

test("matching: a specialist domain the posting requires and the profile lacks keeps the job below strong", async () => {
  const { evaluateJobMatch, missingRequiredDomains, DOMAIN_GAP_CAP } = await import("../extension/shared/ats_analyzer.js");
  const candidate = JSON.parse(fs.readFileSync(path.join(process.cwd(), "backend/score_bench/bench_candidate.json"), "utf8"));
  const { profile, evidenceBank } = candidate;
  const base = [
    "We are hiring a Backend Engineer to build Python and FastAPI services on PostgreSQL, with React and TypeScript.",
    "You will run Docker on Kubernetes in AWS, own CI/CD, REST APIs and SQL, and build LLM evaluation and RAG features.",
    "Requirements:",
    "- 3+ years of software engineering experience with Python, SQL, Docker and Kubernetes."
  ];
  const fraud = [...base, "- You have hands-on experience detecting and mitigating fraud and abuse."].join("\n");
  assert.deepEqual(missingRequiredDomains(fraud, profile, evidenceBank), ["fraud and abuse detection"]);
  const plain = evaluateJobMatch({ title: "Backend Engineer", description: base.join("\n") }, profile, evidenceBank);
  const withGap = evaluateJobMatch({ title: "Backend Engineer", description: fraud }, profile, evidenceBank);
  assert.ok(plain.matchScore > DOMAIN_GAP_CAP, `no domain gap stays strong (${plain.matchScore})`);
  assert.ok(withGap.matchScore <= DOMAIN_GAP_CAP, `a missing required domain is at most a stretch (${withGap.matchScore})`);
  assert.deepEqual(withGap.domainGaps, ["fraud and abuse detection"]);
  // Only requirement sentences count: the company blurb and nice-to-haves don't.
  const blurb = ["Our product helps businesses stop fraud.", ...base].join("\n");
  assert.deepEqual(missingRequiredDomains(blurb, profile, evidenceBank), []);
  const nice = [...base, "Nice to have:", "- Experience with statistics and A/B testing."].join("\n");
  assert.deepEqual(missingRequiredDomains(nice, profile, evidenceBank), []);
  assert.deepEqual(missingRequiredDomains([...base, "- Experience with fraud systems is a plus."].join("\n"), profile, evidenceBank), []);
  // Evidence of the domain anywhere in the profile counts: the bench candidate trained ranking models.
  const recs = [...base, "- Experience with recommendation systems or ranking models."].join("\n");
  assert.deepEqual(missingRequiredDomains(recs, profile, evidenceBank), []);
  assert.deepEqual(missingRequiredDomains(recs, { allSkillsFlat: ["Python"] }, null), ["recommendation systems"]);
});
