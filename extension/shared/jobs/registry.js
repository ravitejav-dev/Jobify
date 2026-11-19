// Public job sources live in sources.json so the extension and local server share one list.
// A source belongs there only if its read endpoint is public and needs no login.
import sources from "./sources.json" with { type: "json" };

export const JOB_SOURCES = Object.freeze(sources);

export function sourceListUrl(source) {
  if (source.type === "greenhouse") return `https://boards-api.greenhouse.io/v1/boards/${source.slug}/jobs?content=false`;
  if (source.type === "ashby") return `https://api.ashbyhq.com/posting-api/job-board/${source.slug}?includeCompensation=true`;
  if (source.type === "lever") return `https://api.lever.co/v0/postings/${source.slug}?mode=json`;
  if (source.type === "smartrecruiters") return `https://api.smartrecruiters.com/v1/companies/${source.slug}/postings?limit=100&country=us`;
  if (source.type === "workday") return `${source.host}/wday/cxs/${source.tenant}/${source.site}/jobs`;
  throw new Error(`Unknown source type: ${source.type}`);
}

export function isAllowedSourceUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return JOB_SOURCES.some((source) => {
    if (source.type === "greenhouse") return url.hostname === "boards-api.greenhouse.io" && url.pathname.startsWith(`/v1/boards/${source.slug}/`);
    if (source.type === "ashby") return url.hostname === "api.ashbyhq.com" && url.pathname === `/posting-api/job-board/${source.slug}`;
    if (source.type === "lever") return url.hostname === "api.lever.co" && url.pathname === `/v0/postings/${source.slug}`;
    if (source.type === "smartrecruiters") return url.hostname === "api.smartrecruiters.com" && url.pathname.startsWith(`/v1/companies/${source.slug}/postings`);
    return url.origin === source.host && url.pathname.startsWith(`/wday/cxs/${source.tenant}/${source.site}/`);
  });
}
