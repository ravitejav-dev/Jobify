// Canonical job matching and exclusion helpers so applied, skipped, or hidden roles stay out of live job lists.

export function canonicalJobUrl(rawUrl = "") {
  const input = String(rawUrl || "").trim();
  if (!input) return "";
  try {
    const parsed = new URL(input);
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^www\./, "")
      .replace(/^boards\.greenhouse\.io$/, "job-boards.greenhouse.io")
      .replace(/^boards\.eu\.greenhouse\.io$/, "job-boards.eu.greenhouse.io");
    const ghJid = parsed.searchParams.get("gh_jid");
    let pathname = parsed.pathname.replace(/\/+$/, "");
    // Strip trailing form/apply suffixes across Greenhouse, Lever, Ashby, Workday, and SmartRecruiters.
    pathname = pathname
      .replace(/^\/[a-z]{2}-[a-z]{2}(?=\/)/i, "")
      .replace(/\/(?:apply|application|job-application)$/i, "");
    if (ghJid) {
      return `${host}${pathname}#gh_jid=${ghJid}`;
    }
    // HN postings differ only by ?id=, so keep it or every HN job would match.
    if (host === "news.ycombinator.com" && parsed.searchParams.get("id")) {
      return `${host}${pathname}?id=${parsed.searchParams.get("id")}`;
    }
    if (host === "jobs.smartrecruiters.com") {
      const m = pathname.match(/^(\/[^/]+\/\d+)/);
      if (m) return `${host}${m[1]}`;
    }
    return `${host}${pathname || "/"}`;
  } catch {
    return input.toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "");
  }
}

export function canonicalCompanyTitle(company = "", title = "") {
  const cleanCo = String(company || "")
    .toLowerCase()
    .replace(/\b(inc|llc|corp|corporation|ltd|co|ai|technologies|technology)\b\.?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const cleanTitle = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return cleanCo && cleanTitle ? `${cleanCo}::${cleanTitle}` : "";
}

export function isTrackedAppliedOrSkipped(app = {}) {
  const combined = `${app.status || ""} ${app.pipelineStage || ""}`.toLowerCase();
  if (/(applied|submitted|interview|screen|assessment|final round|offer|rejected)/.test(combined)) {
    return "applied";
  }
  if (/skip/.test(combined)) {
    return "skipped";
  }
  // Jobs Jobify is already preparing or holding should not be offered again.
  if (/flight|queued|started|tailor|fill|needs|held|hold|dry|fail/.test(combined)) {
    return "in_progress";
  }
  return null;
}

export function findTrackedApplication(job, applications = []) {
  if (!job || !Array.isArray(applications) || !applications.length) return null;
  const targetUrl = canonicalJobUrl(job.url);
  if (targetUrl) {
    const byUrl = applications.find((app) => {
      const appUrl = canonicalJobUrl(app?.url);
      return Boolean(appUrl && appUrl === targetUrl);
    });
    if (byUrl) return byUrl;
  }
  const targetKey = canonicalCompanyTitle(job.company, job.title || job.role);
  if (targetKey) {
    return applications.find((app) => canonicalCompanyTitle(app?.company, app?.role || app?.title) === targetKey) || null;
  }
  return null;
}

export function isJobExcluded(job, { applications = [], manualApplied = [], hiddenIds = [], hiddenCompanies = [] } = {}) {
  if (!job) return { excluded: false, reason: null, trackedApp: null };
  const hiddenSet = hiddenIds instanceof Set ? hiddenIds : new Set(hiddenIds || []);
  const targetUrl = canonicalJobUrl(job.url);
  const targetKey = canonicalCompanyTitle(job.company, job.title || job.role);

  if (hiddenSet.has(job.id) || (targetUrl && hiddenSet.has(targetUrl))) {
    return { excluded: true, reason: "hidden", trackedApp: null };
  }
  // A hidden company hides all of its jobs ("Hide company" in the Hub).
  const companyName = String(job.company || "").trim().toLowerCase();
  if (companyName && (hiddenCompanies || []).some((name) => String(name || "").trim().toLowerCase() === companyName)) {
    return { excluded: true, reason: "hidden", trackedApp: null };
  }

  for (const entry of manualApplied || []) {
    const entryId = typeof entry === "string" ? entry : entry?.id;
    const entryUrl = typeof entry === "object" ? canonicalJobUrl(entry?.url) : canonicalJobUrl(entry);
    const entryKey = typeof entry === "object" ? canonicalCompanyTitle(entry?.company, entry?.title) : "";
    if ((entryId && entryId === job.id) || (targetUrl && entryUrl && targetUrl === entryUrl) || (targetKey && entryKey && targetKey === entryKey)) {
      return { excluded: true, reason: "applied", trackedApp: null };
    }
  }

  const trackedApp = findTrackedApplication(job, applications);
  if (trackedApp) {
    const reason = isTrackedAppliedOrSkipped(trackedApp);
    if (reason) return { excluded: true, reason, trackedApp };
  }

  return { excluded: false, reason: null, trackedApp };
}
