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

// Workable's public careers widget (apply.workable.com/api/v1/widget/accounts/{slug}?details=true)
// returns every open role with its description, so no per-job call is needed.
export function parseWorkableList(payload, source) {
  return expectArray(payload?.jobs, "Workable jobs").filter((j) => j?.shortcode && j?.title).map((j) => {
    const places = (j.locations || []).filter((l) => l && !l.hidden);
    const label = (l) => [l.city, l.region, l.country].filter(Boolean).join(", ");
    const location = places.length ? places.map(label).filter(Boolean).join(" • ") : [j.city, j.state, j.country].filter(Boolean).join(", ");
    const countries = places.length ? places.map((l) => l.countryCode || l.country).filter(Boolean) : [j.country].filter(Boolean);
    const isUs = countries.some((c) => c === "US" || locationScope("", c) === "us");
    return {
      sourceJobId: String(j.shortcode),
      title: decodeEntities(j.title),
      url: `https://apply.workable.com/${source.slug}/j/${j.shortcode}/`,
      location: j.telecommuting && !/remote/i.test(location) ? [location, "Remote"].filter(Boolean).join(" • ") : location,
      locationScope: isUs ? "us" : countries.length ? "non_us" : locationScope(location),
      workMode: j.telecommuting ? "Remote" : "",
      employmentType: j.employment_type || "",
      posted: { published: j.published_on || j.created_at },
      descriptionText: j.description ? htmlToText(j.description) : ""
    };
  });
}

export function parseWorkableDetail(payload) {
  return {
    closed: Boolean(payload?.state) && payload.state !== "published",
    descriptionText: ["description", "requirements", "benefits"].map((key) => htmlToText(payload?.[key] || "")).filter(Boolean).join("\n\n")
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

// Remote boards list jobs from many employers, so each posting carries its own company.
// A posting open to the US, or worldwide, is kept; one limited to other countries is not.
function remoteScope(regions) {
  const list = (Array.isArray(regions) ? regions : String(regions || "").split(/[,;/|]+/)).map((r) => String(r).trim()).filter(Boolean);
  if (!list.length) return "unknown";
  if (list.some((r) => /^(us|usa|u\.s\.a?\.?|united states(?: of america)?|americas?|north america|us only|usa only)$|\b(usa|united states|north america|americas)\b|\bus only\b|\bus timezones?\b/i.test(r))) return "us";
  if (list.some((r) => /worldwide|anywhere|global|remote$/i.test(r))) return "unknown";
  return "non_us";
}

function remoteLocation(regions) {
  const list = (Array.isArray(regions) ? regions : [regions]).map((r) => String(r || "").trim()).filter(Boolean);
  if (!list.length) return "Remote (anywhere)";
  const isUs = (r) => /^(united states(?: of america)?|u\.?s\.?a?\.?|us only|usa only)$/i.test(r);
  const usFirst = list.some(isUs) ? ["United States"] : [];
  const shown = [...new Set([...usFirst, ...list.filter((r) => !isUs(r))])];
  return `Remote (${shown.length > 3 ? `${shown.slice(0, 3).join(", ")} +${shown.length - 3} more` : shown.join(", ")})`;
}

function salaryRange(min, max, currency = "USD", period = "") {
  const lo = Number(min) || 0;
  const hi = Number(max) || 0;
  if (!lo && !hi) return "";
  const fmt = (n) => `${currency === "USD" ? "$" : `${currency} `}${Math.round(n).toLocaleString("en-US")}`;
  const span = lo && hi && lo !== hi ? `${fmt(lo)}–${fmt(hi)}` : fmt(lo || hi);
  return period ? `${span} ${String(period).replace(/^yearly|annual$/i, "per year")}` : span;
}

export function parseAmazonList(payload) {
  return expectArray(payload?.jobs, "Amazon jobs").filter((j) => j?.id_icims && j?.title && j?.job_path).map((j) => ({
    sourceJobId: String(j.id_icims),
    title: decodeEntities(j.title),
    url: `https://www.amazon.jobs${j.job_path}`,
    location: j.normalized_location || j.location || "",
    locationScope: j.country_code ? locationScope("", j.country_code) : locationScope(j.location || ""),
    employmentType: j.job_schedule_type ? humanType(String(j.job_schedule_type).replace(/-/g, " ")) : "",
    posted: { published: j.posted_date },
    descriptionText: [j.description, j.basic_qualifications && `Basic qualifications\n${j.basic_qualifications}`, j.preferred_qualifications && `Preferred qualifications\n${j.preferred_qualifications}`]
      .filter(Boolean)
      .map((part) => htmlToText(part))
      .join("\n\n")
  }));
}

export function parseRemotiveList(payload) {
  return expectArray(payload?.jobs, "Remotive jobs").filter((j) => j?.id && j?.title && j?.url).map((j) => ({
    sourceJobId: String(j.id),
    title: decodeEntities(j.title),
    company: decodeEntities(j.company_name || ""),
    url: j.url,
    location: remoteLocation(String(j.candidate_required_location || "").split(/,\s*/)),
    locationScope: remoteScope(j.candidate_required_location),
    workMode: "Remote",
    employmentType: humanType(String(j.job_type || "").replace(/_/g, " ")),
    posted: { published: j.publication_date ? `${j.publication_date}Z`.replace(/Z+$/, "Z") : null },
    compensation: String(j.salary || "").trim(),
    descriptionText: htmlToText(j.description || "")
  }));
}

export function parseRemoteOkList(payload) {
  // The first element is RemoteOK's legal notice, not a job.
  return expectArray(payload, "Remote OK jobs").filter((j) => j?.id && j?.position && j?.url).map((j) => ({
    sourceJobId: String(j.id),
    title: decodeEntities(j.position),
    company: decodeEntities(j.company || ""),
    url: String(j.url).replace(/^https:\/\/remoteOK\.com/i, "https://remoteok.com"),
    location: remoteLocation(String(j.location || "").split(/,\s*/)),
    locationScope: remoteScope(j.location),
    workMode: "Remote",
    posted: { published: j.date || (j.epoch ? j.epoch * 1000 : null) },
    compensation: salaryRange(j.salary_min, j.salary_max, "USD", "per year"),
    descriptionText: htmlToText(j.description || "")
  }));
}

export function parseHimalayasList(payload) {
  return expectArray(payload?.jobs, "Himalayas jobs").filter((j) => j?.title && (j?.applicationLink || j?.guid)).map((j) => {
    const url = j.applicationLink || j.guid;
    return {
      sourceJobId: String(url).replace(/\/+$/, "").split("/").pop(),
      title: decodeEntities(j.title),
      company: decodeEntities(j.companyName || ""),
      url,
      location: remoteLocation(j.locationRestrictions || []),
      locationScope: remoteScope(j.locationRestrictions || []),
      workMode: "Remote",
      employmentType: j.employmentType || "",
      posted: { published: j.pubDate ? j.pubDate * 1000 : null },
      compensation: salaryRange(j.minSalary, j.maxSalary, j.currency || "USD", j.salaryPeriod === "annual" ? "per year" : j.salaryPeriod || ""),
      descriptionText: htmlToText(j.description || "")
    };
  });
}

export function parseJobicyList(payload) {
  return expectArray(payload?.jobs, "Jobicy jobs").filter((j) => j?.id && j?.jobTitle && j?.url).map((j) => ({
    sourceJobId: String(j.id),
    title: decodeEntities(j.jobTitle),
    company: decodeEntities(j.companyName || ""),
    url: j.url,
    location: remoteLocation(String(j.jobGeo || "").split(/,\s*/)),
    locationScope: remoteScope(j.jobGeo),
    workMode: "Remote",
    employmentType: (Array.isArray(j.jobType) ? j.jobType : [j.jobType]).filter(Boolean).join(", "),
    posted: { published: j.pubDate },
    compensation: salaryRange(j.salaryMin ?? j.annualSalaryMin, j.salaryMax ?? j.annualSalaryMax, j.salaryCurrency || "USD", j.salaryPeriod === "yearly" ? "per year" : j.salaryPeriod || ""),
    descriptionText: htmlToText(j.jobDescription || "")
  }));
}

export function parseUsaJobsList(payload) {
  const items = expectArray(payload?.SearchResult?.SearchResultItems, "USAJobs results");
  return items.map((item) => item?.MatchedObjectDescriptor).filter((d) => d?.PositionID && d?.PositionTitle && d?.PositionURI).map((d) => {
    const pay = d.PositionRemuneration?.[0];
    const details = d.UserArea?.Details || {};
    return {
      sourceJobId: String(d.PositionURI).split("/").filter(Boolean).pop(),
      title: decodeEntities(d.PositionTitle),
      company: decodeEntities(d.OrganizationName || d.DepartmentName || "US Government"),
      url: d.PositionURI,
      location: d.PositionLocationDisplay || "",
      locationScope: "us",
      employmentType: (d.PositionSchedule || []).map((s) => s?.Name).filter(Boolean).join(", "),
      posted: { published: d.PublicationStartDate },
      closed: d.ApplicationCloseDate ? new Date(d.ApplicationCloseDate).getTime() < Date.now() : false,
      compensation: pay ? salaryRange(pay.MinimumRange, pay.MaximumRange, "USD", pay.Description || "") : "",
      descriptionText: [d.QualificationSummary, details.JobSummary, ...(details.MajorDuties || [])].filter(Boolean).map((t) => htmlToText(String(t))).join("\n\n")
    };
  });
}

// One "Who is hiring?" thread: each top-level comment is one employer's post, conventionally
// opening with "Company | Role | Location | ...". Replies and posts without that header are
// skipped. The posting URL is the HN comment itself.
const HN_ROLE_RE = /engineer|developer|scientist|\bsre\b|devops|\bswe\b|\bsde\b|programmer|architect/i;
const HN_PLACE_RE = /remote|on-?site|hybrid|in[- ]office|,/i;
const HN_NOT_PLACE_RE = /[$€£]\s?\d|\d+\s?k\b|full[- ]?time|part[- ]?time|contract|visa|equity|https?:/i;
export function parseHnHiringThread(payload) {
  return expectArray(payload?.children, "HN thread comments")
    .filter((c) => c?.id && c?.text && c.author)
    .map((c) => {
      const header = htmlToText(String(c.text).split(/<p>/i)[0]).replace(/\s+/g, " ").trim();
      const parts = header.split("|").map((part) => decodeEntities(part).trim()).filter(Boolean);
      if (parts.length < 3) return null;
      const [company, ...rest] = parts;
      const title = rest.find((part) => HN_ROLE_RE.test(part)) || rest[0];
      const location = rest.filter((part) => part !== title && HN_PLACE_RE.test(part) && !HN_NOT_PLACE_RE.test(part)).join(" • ");
      return {
        sourceJobId: String(c.id),
        title: title.slice(0, 140),
        company: company.slice(0, 80),
        url: `https://news.ycombinator.com/item?id=${c.id}`,
        location,
        locationScope: location ? locationScope(location) : "unknown",
        employmentType: rest.find((part) => /full[- ]?time|part[- ]?time|contract|intern/i.test(part)) || "",
        posted: { published: c.created_at || null },
        compensation: rest.find((part) => /[$€£]\s?\d/.test(part)) || "",
        descriptionText: htmlToText(c.text)
      };
    })
    .filter(Boolean);
}

const exactPostingHref = (candidateUrl, id, fallbackUrl) => {
  const token = String(id).slice(0, 12);
  return candidateUrl && String(candidateUrl).includes(token) ? candidateUrl : fallbackUrl;
};

const scopeFromList = (locs = [], countryHint = "") => {
  if (locs.some((loc) => locationScope(loc) === "us")) return "us";
  if (countryHint) return locationScope("", countryHint);
  if (locs.some((loc) => locationScope(loc) === "non_us")) return "non_us";
  return locs.length ? locationScope(locs.join(" • ")) : "unknown";
};

export function parseEightfoldPcsxList(payload, source) {
  return expectArray(payload?.data?.positions, "Eightfold positions")
    .filter((p) => p?.id && p?.name)
    .map((p) => {
      const id = String(p.id);
      const locs = (Array.isArray(p.standardizedLocations) && p.standardizedLocations.length ? p.standardizedLocations : p.locations || []).filter(Boolean);
      const fallbackUrl = `${source.host}/careers/job/${id}`;
      let resolvedUrl = fallbackUrl;
      if (p.positionUrl) {
        try {
          resolvedUrl = new URL(p.positionUrl, source.host).href;
        } catch {
          resolvedUrl = fallbackUrl;
        }
      }
      const ts = p.postedTs || p.creationTs;
      return {
        sourceJobId: id,
        title: decodeEntities(p.name),
        url: exactPostingHref(resolvedUrl, id, fallbackUrl),
        detailUrl: `${source.host}/api/pcsx/position_details?position_id=${encodeURIComponent(id)}&domain=${encodeURIComponent(source.domain)}&hl=en`,
        location: locs.join(" • "),
        locationScope: scopeFromList(locs),
        workMode: p.workLocationOption || "",
        posted: { published: ts ? Number(ts) * 1000 : null },
        descriptionText: ""
      };
    });
}

export function parseEightfoldPcsxDetail(payload) {
  const d = payload?.data || {};
  return {
    descriptionText: htmlToText(d.jobDescription || ""),
    employmentType: d.efcustomTextTimeType || "",
    workMode: d.workLocationOption || "",
    posted: { published: d.postedTs ? Number(d.postedTs) * 1000 : null }
  };
}

export function parseEightfoldV2List(payload, source) {
  return expectArray(payload?.positions, "Eightfold v2 positions")
    .filter((p) => p?.id && (p?.name || p?.posting_name))
    .map((p) => {
      const id = String(p.id);
      const locs = (Array.isArray(p.locations) && p.locations.length ? p.locations : p.location ? [p.location] : []).filter(Boolean);
      const fallbackUrl = `${source.host}/careers/job/${id}`;
      const cleanCanonical = p.canonicalPositionUrl ? String(p.canonicalPositionUrl).split("?")[0] : "";
      return {
        sourceJobId: id,
        title: decodeEntities(p.name || p.posting_name),
        url: exactPostingHref(cleanCanonical, id, fallbackUrl),
        detailUrl: `${source.host}/api/apply/v2/jobs/${encodeURIComponent(id)}?domain=${encodeURIComponent(source.domain)}`,
        location: locs.join(" • "),
        locationScope: scopeFromList(locs),
        workMode: p.work_location_option || "",
        posted: {
          published: p.t_create ? Number(p.t_create) * 1000 : null,
          updated: p.t_update ? Number(p.t_update) * 1000 : null
        },
        descriptionText: ""
      };
    });
}

export function parseEightfoldV2Detail(payload) {
  return {
    descriptionText: htmlToText(payload?.job_description || ""),
    workMode: payload?.work_location_option || ""
  };
}

export function parseOracleHcmList(payload, source) {
  return expectArray(payload?.items?.[0]?.requisitionList, "Oracle HCM postings")
    .filter((j) => j?.Id && j?.Title)
    .map((j) => {
      const id = String(j.Id);
      const locs = [j.PrimaryLocation, ...(j.secondaryLocations || []).map((l) => l?.Name)].filter(Boolean);
      return {
        sourceJobId: id,
        title: decodeEntities(j.Title),
        url: `${source.host}/hcmUI/CandidateExperience/en/sites/${source.site}/job/${id}`,
        detailUrl: `${source.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22${encodeURIComponent(id)}%22,siteNumber=${encodeURIComponent(source.site)}`,
        location: locs.join(" • "),
        locationScope: scopeFromList(locs, j.PrimaryLocationCountry || ""),
        workMode: j.WorkplaceType || "",
        posted: { published: j.PostedDate || null },
        descriptionText: ""
      };
    });
}

export function parseOracleHcmDetail(payload) {
  const d = payload?.items?.[0];
  if (!d) throw new FeedError("invalid_response", "Oracle HCM detail had no item");
  const descriptionText = [d.ExternalDescriptionStr, d.ExternalResponsibilitiesStr, d.ExternalQualificationsStr]
    .filter(Boolean)
    .map((part) => htmlToText(part))
    .join("\n\n");
  return {
    descriptionText,
    workMode: d.WorkplaceType || "",
    posted: { published: d.ExternalPostedStartDate || null }
  };
}

export function parseAtlassianList(payload) {
  return expectArray(payload, "Atlassian jobs")
    .filter((j) => j?.id && j?.title)
    .map((j) => {
      const id = String(j.id);
      const locs = (j.locations || []).map((l) => String(l || "").replace(/\s+/g, " ").trim()).filter(Boolean);
      const usLocs = locs.filter((l) => locationScope(l) === "us");
      const isUs = usLocs.length > 0;
      const shownLocs = isUs ? usLocs : locs;
      const fallbackUrl = `https://www.atlassian.com/company/careers/details/${id}`;
      const rawUrl = j.portalJobPost?.portalUrl || j.applyUrl || fallbackUrl;
      return {
        sourceJobId: id,
        title: decodeEntities(j.title),
        url: exactPostingHref(rawUrl, id, fallbackUrl),
        location: shownLocs.slice(0, 4).join(" • "),
        locationScope: isUs ? "us" : locs.length ? "non_us" : "unknown",
        workMode: locs.some((l) => /\bremote\b/i.test(l)) ? "Remote" : "",
        posted: { updated: j.portalJobPost?.updatedDate || null },
        descriptionText: [
          j.overview,
          j.responsibilities && `Responsibilities\n${j.responsibilities}`,
          j.qualifications && `Qualifications\n${j.qualifications}`
        ]
          .filter(Boolean)
          .map((part) => htmlToText(part))
          .join("\n\n")
      };
    });
}

export function parseRipplingList(payload, source) {
  const rows = expectArray(payload, "Rippling jobs").filter((j) => j?.uuid && j?.name);
  const grouped = new Map();
  for (const j of rows) {
    const id = String(j.uuid);
    const locLabel = String(j.workLocation?.label || "").trim();
    const existing = grouped.get(id);
    if (existing) {
      if (locLabel && !existing.locs.includes(locLabel)) existing.locs.push(locLabel);
      continue;
    }
    const fallbackUrl = `https://ats.rippling.com/${source.slug}/jobs/${id}`;
    grouped.set(id, {
      sourceJobId: id,
      title: decodeEntities(j.name),
      url: exactPostingHref(j.url, id, fallbackUrl),
      detailUrl: `https://api.rippling.com/platform/api/ats/v1/board/${source.slug}/jobs/${id}`,
      locs: locLabel ? [locLabel] : []
    });
  }
  return [...grouped.values()].map(({ locs, ...rest }) => ({
    ...rest,
    location: locs.join(" • "),
    locationScope: scopeFromList(locs),
    descriptionText: ""
  }));
}

export function parseRipplingDetail(payload) {
  const descriptionText = [payload?.description?.role, payload?.description?.company]
    .filter(Boolean)
    .map((part) => htmlToText(part))
    .join("\n\n");
  const emp = payload?.employmentType;
  const employmentType = typeof emp === "object" && emp !== null ? String(emp.id || emp.label || "") : String(emp || "");
  return {
    closed: Boolean(payload?.unlistedFromSearch),
    descriptionText,
    employmentType,
    posted: { published: payload?.createdOn || null }
  };
}
