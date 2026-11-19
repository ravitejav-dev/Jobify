import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { classifySponsorship, hasExactPostingUrl, htmlToText, locationScope, makePostedAt } from "../extension/shared/jobs/normalize.js";
import { parseAshbyList, parseGreenhouseDetail, parseGreenhouseList, parseLeverList, parseSmartRecruitersDetail, parseSmartRecruitersList, parseWorkdayDetail, parseWorkdayList } from "../extension/shared/jobs/parsers.js";
import { explainEmptyQuery, fetchJson, fetchSource, mergeJobs, queryJobs, refreshJobFeed, scoreJob } from "../extension/shared/jobs/pipeline.js";
import { getJobFeed, resetJobFeedForTests } from "../extension/shared/jobs/store.js";
import { isAllowedSourceUrl, JOB_SOURCES } from "../extension/shared/jobs/registry.js";
import { canonicalJobUrl, findTrackedApplication, isJobExcluded } from "../extension/shared/jobs/applied_match.js";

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

test("closed jobs disappear and duplicates merge", async () => {
  const first = await refreshJobFeed({ sources: [gh], wait: noWait, now: () => NOW, fetchImpl: respond({ "/jobs?content=false": greenhousePayload, "/jobs/11": { content: DESCRIPTION } }) });
  const second = await refreshJobFeed({ sources: [gh], previous: first, wait: noWait, now: () => NOW, fetchImpl: respond({ "/jobs?content=false": { jobs: [] } }) });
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


