// Where Jobify is allowed to type the saved portal password, and what a
// content script is allowed to know about the credentials vault.
//
// The password is typed only on:
//   1. hosts of well-known applicant tracking systems (suffix list below),
//   2. real identity-provider hosts (Google / Microsoft / Okta ... sign-in),
//   3. this machine (local sandboxes),
//   4. hosts that already have their own saved per-site password,
//   5. hosts the user approved by clicking "Login" in the Jobify drawer.
// Everything else gets the email but never the password.

export const TRUSTED_ATS_HOST_SUFFIXES = [
  "myworkdayjobs.com",
  "myworkdaysite.com",
  "myworkday.com",
  "workday.com",
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "smartrecruiters.com",
  "icims.com",
  "rippling.com",
  "bamboohr.com",
  "taleo.net",
  // oraclecloud.com is deliberately absent: Object Storage serves arbitrary
  // customer HTML there, so Oracle HCM portals go through one-time approval.
  "successfactors.com",
  "successfactors.eu",
  "jobvite.com",
  "workable.com",
  "ultipro.com",
  "ukg.com",
  "paylocity.com",
  "dayforcehcm.com",
  "eightfold.ai",
  "avature.net",
  "breezy.hr",
  "recruitee.com",
  "teamtailor.com",
  "applytojob.com",
  "pinpointhq.com",
  "phenompeople.com"
];

// Identity-provider sign-in hosts. Signing in there, picking an account or granting an app
// access is always the user's own step: Jobify never types a password on these hosts and never
// injects into them. They are listed only so a run can recognise them and pause as Needs You.
export const IDENTITY_PROVIDER_HOST_SUFFIXES = [
  "accounts.google.com",
  "login.live.com",
  "login.microsoftonline.com",
  "login.microsoft.com",
  "appleid.apple.com",
  "b2clogin.com",
  "okta.com",
  "auth0.com",
  "onelogin.com"
];

export function isIdentityProviderUrl(url) {
  const raw = String(url || "");
  const host = hostFromUrl(raw);
  if (host && matchesSuffix(host, IDENTITY_PROVIDER_HOST_SUFFIXES)) return true;
  return /^https:\/\/(www\.)?(linkedin\.com\/(uas\/)?oauth|github\.com\/login\/oauth|facebook\.com\/[^?#]*dialog\/oauth)/i.test(raw);
}

export function hostFromUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_) {
    return "";
  }
}

function matchesSuffix(host, suffixes) {
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

export function normalizeApprovedHosts(list) {
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(
      list
        .map((h) => String(h || "").toLowerCase().trim())
        .filter((h) => /^[a-z0-9.-]+$/.test(h) && !matchesSuffix(h, IDENTITY_PROVIDER_HOST_SUFFIXES))
    )
  ];
}

// The lists a content script needs to make the same decision for its own frame.
export function buildPasswordTrust(credentials) {
  return {
    suffixes: [...TRUSTED_ATS_HOST_SUFFIXES],
    blockedSuffixes: [...IDENTITY_PROVIDER_HOST_SUFFIXES],
    approvedHosts: normalizeApprovedHosts(credentials?.trustedPasswordHosts)
  };
}

export function isPasswordTrustedHost(host, credentials) {
  const h = String(host || "").toLowerCase().trim();
  if (!h) return false;
  if (h === "127.0.0.1" || h === "localhost" || h.endsWith(".localhost")) return true;
  if (matchesSuffix(h, IDENTITY_PROVIDER_HOST_SUFFIXES)) return false;
  if (matchesSuffix(h, TRUSTED_ATS_HOST_SUFFIXES)) return true;
  if (matchesSuffix(h, normalizeApprovedHosts(credentials?.trustedPasswordHosts))) return true;
  const domainKeys = Object.keys(credentials?.domainPasswords || {}).map((k) => k.toLowerCase());
  return matchesSuffix(h, domainKeys);
}

function nonSecretFields(credentials = {}) {
  const { portalPassword, gmailAppPassword, domainPasswords, trustedPasswordHosts, ...rest } = credentials;
  return rest;
}

// What a content script in a frame on `host` receives from GET_ALL_STATE.
// Never the Gmail app password; the portal password only on trusted hosts,
// and only the per-site passwords that belong to that host.
export function scopeCredentialsForHost(credentials = {}, host = "") {
  const h = String(host || "").toLowerCase();
  const trusted = isPasswordTrustedHost(h, credentials);
  const ownDomainPasswords = {};
  if (trusted) {
    for (const [k, v] of Object.entries(credentials.domainPasswords || {})) {
      const key = k.toLowerCase();
      if (h === key || h.endsWith(`.${key}`)) ownDomainPasswords[k] = v;
    }
  }
  return {
    ...nonSecretFields(credentials),
    portalPassword: trusted ? String(credentials.portalPassword || "") : "",
    domainPasswords: ownDomainPasswords,
    hasPortalPassword: Boolean(String(credentials.portalPassword || "").trim()),
    passwordHostTrusted: trusted,
    passwordTrust: buildPasswordTrust(credentials)
  };
}

// What the service worker passes when it injects the auth routine into every
// frame of a tab: each frame decides for its own host using `passwordTrust`.
export function credentialsForInjection(credentials = {}) {
  return {
    ...nonSecretFields(credentials),
    portalPassword: String(credentials.portalPassword || ""),
    domainPasswords: { ...(credentials.domainPasswords || {}) },
    hasPortalPassword: Boolean(String(credentials.portalPassword || "").trim()),
    passwordTrust: buildPasswordTrust(credentials)
  };
}

function registrableDomain(host = "") {
  const parts = String(host || "").toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const secondLevel = parts[parts.length - 2];
  const keep = secondLevel.length <= 3 && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-keep).join(".");
}

// An email link is opened only when it points at the portal the run is signing up on (same site),
// a known ATS host, or a host the user approved. Anything else (newsletters, look-alike pages,
// links in unrelated mail) is left for the user.
export function isAllowedVerificationLink(linkUrl = "", portalUrl = "", credentials = {}) {
  let link;
  try {
    link = new URL(String(linkUrl || ""));
  } catch (_) {
    return false;
  }
  const host = link.hostname.toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost";
  if (loopback) return /^https?:$/.test(link.protocol);
  if (link.protocol !== "https:" || isIdentityProviderUrl(link.href)) return false;
  const matches = (list) => list.some((sfx) => host === sfx || host.endsWith(`.${sfx}`));
  if (matches(TRUSTED_ATS_HOST_SUFFIXES)) return true;
  if (matches(normalizeApprovedHosts(credentials?.trustedPasswordHosts))) return true;
  const portalHost = hostFromUrl(portalUrl);
  return Boolean(portalHost) && registrableDomain(portalHost) === registrableDomain(host);
}
