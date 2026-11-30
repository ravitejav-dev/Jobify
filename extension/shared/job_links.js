// Pasted job links: pull every http(s) link out of free text, and name a job from its link
// before its page has been read (so the tracker never shows a made-up company).

export const MAX_PASTED_LINKS = 25;

// Returns { links, invalid, duplicates, overLimit }. Accepts one link per line, or links
// separated by spaces, commas or semicolons, with or without surrounding text.
export function parseJobLinks(text = "", { max = MAX_PASTED_LINKS } = {}) {
  const tokens = String(text)
    .split(/[\s,;<>"'()[\]]+/)
    .map((t) => t.replace(/[.,;:!?]+$/, "").trim())
    .filter(Boolean);
  const links = [];
  const seen = new Set();
  const invalid = [];
  let duplicates = 0;
  for (const token of tokens) {
    const candidate = /^www\./i.test(token) ? `https://${token}` : token;
    if (!/^https?:\/\//i.test(candidate)) {
      if (/\.[a-z]{2,}\//i.test(token)) invalid.push(token);
      continue;
    }
    let url;
    try {
      url = new URL(candidate);
    } catch (_) {
      invalid.push(token);
      continue;
    }
    if (!url.hostname.includes(".")) {
      invalid.push(token);
      continue;
    }
    url.hash = "";
    const key = url.href.replace(/\/$/, "").toLowerCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    links.push(url.href);
  }
  return { links: links.slice(0, max), invalid, duplicates, overLimit: Math.max(0, links.length - max) };
}

const titleCase = (slug) =>
  String(slug)
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());

// The company as written in the link (board slug or subdomain), else the site's host.
export function labelFromJobUrl(rawUrl = "") {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    return "";
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const first = url.pathname.split("/").filter(Boolean)[0] || "";
  const slugHosts = ["boards.greenhouse.io", "job-boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com", "jobs.smartrecruiters.com", "apply.workable.com", "jobs.jobvite.com"];
  if (slugHosts.includes(host) && first && !/^(embed|jobs?|careers?|j)$/i.test(first)) return titleCase(decodeURIComponent(first));
  const sub = host.match(/^([a-z0-9-]+)\.(?:wd\d+\.myworkdayjobs\.com|bamboohr\.com|breezy\.hr|recruitee\.com|teamtailor\.com)$/);
  if (sub) return titleCase(sub[1]);
  const icims = host.match(/^(?:careers?-)?([a-z0-9-]+?)(?:-careers?)?\.icims\.com$/);
  if (icims) return titleCase(icims[1]);
  return host;
}
