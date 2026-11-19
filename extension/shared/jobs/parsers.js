// Pure parsers: public API payload in, normalized raw postings out.
import { decodeEntities, htmlToText, locationScope } from "./normalize.js";

export class FeedError extends Error {
  constructor(type, message, httpStatus = null) {
    super(message);
    this.name = "FeedError";
    this.type = type;
    this.httpStatus = httpStatus;
  }
}

function expectArray(value, label) {
  if (!Array.isArray(value)) throw new FeedError("invalid_response", `${label} was not a list`);
  return value;
}

export function parseGreenhouseList(payload) {
  return expectArray(payload?.jobs, "Greenhouse jobs").filter((j) => j?.id && j?.title && j?.absolute_url).map((j) => {
    const location = j.location?.name || "";
    return {
      sourceJobId: String(j.id),
      title: decodeEntities(j.title),
      url: j.absolute_url,
      location,
      locationScope: locationScope(location),
      posted: { published: j.first_published, updated: j.updated_at },
      descriptionText: j.content ? htmlToText(j.content) : ""
    };
  });
}

export function parseGreenhouseDetail(payload) {
  return { descriptionText: htmlToText(payload?.content || "") };
}

export function parseAshbyList(payload) {
  return expectArray(payload?.jobs, "Ashby jobs").filter((j) => j?.id && j?.title && j?.jobUrl && j.isListed !== false).map((j) => {
    const secondary = (j.secondaryLocations || []).map((l) => l?.location).filter(Boolean);
    const location = [j.location, ...secondary].filter(Boolean).join(" • ");
    const countries = [j.address?.postalAddress?.addressCountry, ...(j.secondaryLocations || []).map((l) => l?.address?.addressCountry)].filter(Boolean);
    const isUs = countries.some((c) => locationScope("", c) === "us");
    return {
      sourceJobId: j.id,
      title: j.title,
      url: j.jobUrl,
      location,
      locationScope: isUs ? "us" : countries.length ? "non_us" : locationScope(location),
      workMode: j.workplaceType || (j.isRemote ? "Remote" : ""),
      employmentType: humanType(j.employmentType),
      posted: { published: j.publishedAt },
      compensation: j.shouldDisplayCompensationOnJobPostings === false ? "" : j.compensation?.compensationTierSummary || "",
      descriptionText: j.descriptionPlain || htmlToText(j.descriptionHtml || "")
    };
  });
}

export function parseLeverList(payload) {
  return expectArray(payload, "Lever postings").filter((j) => j?.id && j?.text && j?.hostedUrl).map((j) => {
    const location = (j.categories?.allLocations || []).join(" • ") || j.categories?.location || "";
    const salary = j.salaryRange;
    return {
      sourceJobId: j.id,
      title: j.text,
      url: j.hostedUrl,
      location,
      locationScope: j.country ? locationScope("", j.country) : locationScope(location),
      workMode: j.workplaceType || "",
      employmentType: j.categories?.commitment || "",
      posted: { published: j.createdAt },
      compensation: salary?.min && salary?.max ? `${salary.currency || ""} ${salary.min}–${salary.max} ${salary.interval || ""}`.trim() : "",
      descriptionText: [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text}\n${htmlToText(l.content || "")}`), j.additionalPlain].filter(Boolean).join("\n\n")
    };
  });
}

export function parseSmartRecruitersList(payload, source) {
  return expectArray(payload?.content, "SmartRecruiters postings").filter((j) => j?.id && j?.name).map((j) => {
    const location = j.location?.fullLocation || [j.location?.city, j.location?.region, j.location?.country].filter(Boolean).join(", ");
    const slug = String(j.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return {
      sourceJobId: String(j.id),
      title: j.name,
      url: `https://jobs.smartrecruiters.com/${source.slug}/${j.id}-${slug}`,
      detailUrl: j.ref,
      location,
      locationScope: j.location?.country ? locationScope("", j.location.country) : locationScope(location),
      workMode: j.location?.remote ? "Remote" : j.location?.hybrid ? "Hybrid" : "",
      employmentType: j.typeOfEmployment?.label || "",
      posted: { published: j.releasedDate },
      descriptionText: ""
    };
  });
}

export function parseSmartRecruitersDetail(payload) {
  const sections = payload?.jobAd?.sections || {};
  return {
    closed: payload?.active === false,
    url: payload?.postingUrl || "",
    descriptionText: ["jobDescription", "qualifications", "additionalInformation"].map((key) => htmlToText(sections[key]?.text || "")).filter(Boolean).join("\n\n")
  };
}

export function parseWorkdayList(payload, source) {
  return expectArray(payload?.jobPostings, "Workday postings").filter((j) => j?.title && j?.externalPath).map((j) => {
    const location = j.locationsText || "";
    return {
      sourceJobId: j.externalPath.split("/").pop(),
      title: j.title,
      url: `${source.host}/${source.site}${j.externalPath}`,
      detailUrl: `${source.host}/wday/cxs/${source.tenant}/${source.site}${j.externalPath}`,
      location,
      locationScope: locationScope(location),
      posted: { relative: j.postedOn },
      descriptionText: ""
    };
  });
}

export function parseWorkdayDetail(payload) {
  const info = payload?.jobPostingInfo;
  if (!info) throw new FeedError("invalid_response", "Workday detail had no jobPostingInfo");
  return {
    closed: info.posted === false || info.canApply === false,
    url: info.externalUrl || "",
    location: info.location || "",
    locationScope: info.country?.descriptor ? locationScope("", info.country.descriptor) : undefined,
    employmentType: info.timeType || "",
    posted: { published: info.startDate, relative: info.postedOn },
    descriptionText: htmlToText(info.jobDescription || "")
  };
}

function humanType(value = "") {
  return String(value).replace(/([a-z])([A-Z])/g, "$1-$2");
}
