// Connected portals: what Jobify has learned about signing in to each company's
// career site. One row per host (each company's Workday / iCIMS site is its own
// host and its own account). Stores status only: never passwords, codes or emails.

export const PORTAL_ACCOUNTS_KEY = "jobify_portal_accounts_v1";

// Statuses that mean "you have an account here". A later guest visit never downgrades them.
const ACCOUNT_STATUSES = new Set(["signed_in", "account_created", "verify_email"]);

export const PORTAL_EVENTS = {
  guest: "guest",
  signed_in: "signed_in",
  account_created: "account_created",
  verify_email: "verify_email",
  sign_in_attempted: "sign_in_attempted",
  needs_password: "needs_password",
  needs_approval: "needs_approval",
  needs_consent: "needs_consent",
  needs_sign_in: "needs_sign_in",
  captcha: "captcha"
};

// Statuses that need the user to do something on that site.
export const PORTAL_ACTION_STATUSES = new Set(["needs_password", "needs_approval", "needs_consent", "needs_sign_in", "captcha", "verify_email", "sign_in_attempted"]);

export function portalKeyFromUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (!/^https?:$/.test(u.protocol)) return "";
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function portalAtsFromHost(host = "") {
  const h = String(host).toLowerCase();
  if (/myworkdayjobs\.com$|myworkdaysite\.com$|\.workday\.com$/.test(h)) return "Workday";
  if (/icims\.com$/.test(h)) return "iCIMS";
  if (/taleo\.net$/.test(h)) return "Taleo";
  if (/successfactors\.(?:com|eu)$|sapsf\.(?:com|eu)$/.test(h)) return "SuccessFactors";
  if (/oraclecloud\.com$/.test(h)) return "Oracle Cloud";
  if (/greenhouse\.io$/.test(h)) return "Greenhouse";
  if (/lever\.co$/.test(h)) return "Lever";
  if (/ashbyhq\.com$/.test(h)) return "Ashby";
  if (/smartrecruiters\.com$/.test(h)) return "SmartRecruiters";
  return "Company site";
}

// Where the user can open the site to sign in: the job page they last used there,
// without query string or fragment (those can carry tracking or session tokens).
function cleanUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

export function applyPortalEvent(registry = {}, { url, event, company = "", at } = {}) {
  const key = portalKeyFromUrl(url);
  if (!key || !PORTAL_EVENTS[event]) return registry;
  const when = at || new Date().toISOString();
  const prev = registry[key] || { host: key, ats: portalAtsFromHost(key), firstSeenAt: when, companies: [], hasAccount: false };
  const keepAccountStatus = event === "guest" && ACCOUNT_STATUSES.has(prev.status);
  const hasAccount = prev.hasAccount || event === "signed_in" || event === "account_created" || event === "verify_email";
  const name = String(company || "").trim().slice(0, 80);
  const companies = name && !prev.companies.includes(name) ? [...prev.companies, name].slice(-5) : prev.companies;
  return {
    ...registry,
    [key]: {
      ...prev,
      status: keepAccountStatus ? prev.status : event,
      hasAccount,
      companies,
      lastUrl: cleanUrl(url) || prev.lastUrl || "",
      lastEventAt: when,
      ...(event === "signed_in" ? { lastSignedInAt: when } : {})
    }
  };
}

export function forgetPortal(registry = {}, key = "") {
  if (!registry[key]) return registry;
  const next = { ...registry };
  delete next[key];
  return next;
}

// Rows for the Hub, needing-action first, then most recent. `passwordHosts` are hosts
// with a site-specific saved password (booleans only reach the page, never the value).
export function listPortals(registry = {}, { passwordHosts = [], isTrusted = () => false } = {}) {
  const pw = new Set(passwordHosts);
  return Object.values(registry)
    .filter((row) => row && row.host)
    .map((row) => ({ ...row, needsAction: PORTAL_ACTION_STATUSES.has(row.status), hasSitePassword: pw.has(row.host), passwordAllowed: Boolean(isTrusted(row.host)) }))
    .sort((a, b) => Number(b.needsAction) - Number(a.needsAction) || String(b.lastEventAt).localeCompare(String(a.lastEventAt)));
}
