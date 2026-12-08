import { noteIgnoredError } from "./diagnostics.js";
// Unified Chrome Storage Manager for Jobify Copilot
import {
  PROFILE_SCHEMA_VERSION,
  SETTINGS_SCHEMA_VERSION,
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  DEFAULT_CREDENTIALS_VAULT,
  DEFAULT_SAVED_ANSWERS,
  SAMPLE_PROFILE_NAME
} from "./default_profile.js";
import { formatCompanyResumeFileName } from "./pdf_generator.js";
import { isSignInPageUrl, mergeDuplicateApplications, scrubStoredUrl, trackerJobKey } from "./page_kind.js";
import { isSubmittedApplication, AUTOMATION_STATUSES } from "./application_dedupe.js";

export const STORAGE_KEYS = {
  PROFILE: "jobify_profile",
  SETTINGS: "jobify_settings",
  CREDENTIALS: "jobify_credentials_vault",
  SAVED_ANSWERS: "jobify_saved_answers",
  APPLICATIONS: "jobify_applications",
  TAILORED_RESUMES: "jobify_tailored_resumes",
  COVER_LETTERS: "jobify_cover_letters",
  AUDIT_RECORDS: "jobify_audit_records",
  AUTOPILOT_QUEUE: "jobify_autopilot_queue",
  AUTOPILOT_LOGS: "jobify_autopilot_logs",
  INTERVIEW_PREPS: "jobify_interview_preps",
  AUTO_APPLY_SESSION: "jobify_auto_apply_session",
  GEMINI_KEY_HEALTH: "jobify_gemini_key_health"
};
const KEYS = STORAGE_KEYS;

let cachedLocalSecrets = null;
async function loadOptionalLocalSecrets() {
  if (cachedLocalSecrets !== null) return cachedLocalSecrets;
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      const res = await fetch(chrome.runtime.getURL("shared/local_secrets.json"));
      if (res.ok) {
        cachedLocalSecrets = (await res.json()) || {};
        return cachedLocalSecrets;
      }
    }
  } catch (err) {
  noteIgnoredError("storage:loadOptionalLocalSecrets", err);
}
  cachedLocalSecrets = {};
  return cachedLocalSecrets;
}

let cachedLocalEvidenceIdentity = null;
async function loadOptionalLocalEvidenceIdentity() {
  if (cachedLocalEvidenceIdentity !== null) return cachedLocalEvidenceIdentity;
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      const res = await fetch(chrome.runtime.getURL("shared/local_evidence.json"));
      if (res.ok) {
        const parsed = (await res.json()) || {};
        cachedLocalEvidenceIdentity = parsed?.identity || {};
        return cachedLocalEvidenceIdentity;
      }
    }
  } catch (err) {
  noteIgnoredError("storage:parsed", err);
}
  cachedLocalEvidenceIdentity = {};
  return cachedLocalEvidenceIdentity;
}

let cachedLocalProfile;
async function loadOptionalLocalProfile() {
  if (cachedLocalProfile !== undefined) return cachedLocalProfile;
  cachedLocalProfile = null;
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      const res = await fetch(chrome.runtime.getURL("shared/local_profile.json"));
      if (res.ok) cachedLocalProfile = (await res.json()) || null;
    }
  } catch (err) {
    noteIgnoredError("storage:loadOptionalLocalProfile", err);
  }
  return cachedLocalProfile;
}

// Private profile values replace the fictional sample field by field, so new schema fields keep defaults.
export function buildBaseProfile(localProfile = null) {
  const own = localProfile?.profile;
  if (!own) return DEFAULT_PROFILE;
  const out = { ...DEFAULT_PROFILE, ...own };
  for (const key of ["personal", "workAuthAndEEO", "preferences"]) out[key] = { ...DEFAULT_PROFILE[key], ...(own[key] || {}) };
  return out;
}

/**
 * Pure state migration helper (usable in both MV3 service worker and offline tests).
 * Replaces outdated titles/roles/skills/summaries while preserving user-entered answers and custom uploads.
 */
// Short, stable fingerprint of the private profile's contents (no personal data is stored, only the hash).
export function localProfileFingerprint(localProfile) {
  const text = JSON.stringify(localProfile?.profile || {}) + JSON.stringify(localProfile?.savedAnswers || []);
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = (Math.imul(h2, 33) + c) >>> 0;
  }
  return `${h1.toString(16)}${h2.toString(16)}`;
}

export function migrateStoredState(existing = {}, secrets = {}, localProfile = null) {
  const BASE_PROFILE = buildBaseProfile(localProfile);
  const BASE_SAVED_ANSWERS = Array.isArray(localProfile?.savedAnswers) ? localProfile.savedAnswers : DEFAULT_SAVED_ANSWERS;
  const hasLocalProfile = Boolean(localProfile?.profile);
  const patch = {};
  const localEmail = secrets.portalEmail || secrets.evidenceEmail || "";
  const isPlaceholderEmail = (v) => !v || /^candidate@example\.com$/i.test(String(v).trim());
  const seededProfile = localEmail
    ? {
        ...BASE_PROFILE,
        personal: {
          ...BASE_PROFILE.personal,
          email: isPlaceholderEmail(BASE_PROFILE.personal.email) ? localEmail : BASE_PROFILE.personal.email
        }
      }
    : BASE_PROFILE;
  const seededSettings = {
    ...DEFAULT_SETTINGS,
    ...(secrets.geminiApiKey ? { geminiApiKey: secrets.geminiApiKey } : {})
  };
  const seededCreds = {
    ...DEFAULT_CREDENTIALS_VAULT,
    ...(localEmail ? { portalEmail: localEmail } : {}),
    ...(secrets.portalPassword ? { portalPassword: secrets.portalPassword } : {}),
    ...(secrets.gmailAppPassword ? { gmailAppPassword: secrets.gmailAppPassword } : {})
  };

  const mergePreservingUser = (defaults = {}, userObj = {}) => {
    const out = { ...defaults };
    for (const [k, v] of Object.entries(userObj || {})) {
      if (v !== undefined && v !== null && v !== "") {
        out[k] = v;
      }
    }
    return out;
  };

  const prevProfile = existing[KEYS.PROFILE];
  const prevProfileVer = prevProfile?.profileSchemaVersion || 1;
  // Editing local_profile.json (new resume, corrected dates) must reach the stored profile too,
  // not only a schema bump: refresh the facts whenever the private file's contents change.
  const localFingerprint = hasLocalProfile ? localProfileFingerprint(localProfile) : "";
  const localProfileChanged = Boolean(prevProfile && hasLocalProfile && prevProfile.localProfileFingerprint !== localFingerprint);
  const profileNeedsMigration = Boolean(prevProfile && (prevProfileVer < PROFILE_SCHEMA_VERSION || localProfileChanged));

  const isUntouchedSample = Boolean(prevProfile && hasLocalProfile && prevProfile.personal?.fullName === SAMPLE_PROFILE_NAME);
  if (!prevProfile || isUntouchedSample) {
    patch[KEYS.PROFILE] = hasLocalProfile ? { ...seededProfile, localProfileFingerprint: localFingerprint } : seededProfile;
  } else if (profileNeedsMigration) {
    const customResumes = (prevProfile.resumes || []).filter((r) => r.customBase64);
    const mergedPersonal = mergePreservingUser(BASE_PROFILE.personal, prevProfile.personal);
    if (localEmail && isPlaceholderEmail(mergedPersonal.email)) {
      mergedPersonal.email = localEmail;
    }
    // Corrected employment facts come only from the user's private local profile.
    if (hasLocalProfile) {
    mergedPersonal.currentCompany = BASE_PROFILE.personal.currentCompany;
    mergedPersonal.currentTitle = BASE_PROFILE.personal.currentTitle;
    mergedPersonal.yearsOfExperience = BASE_PROFILE.personal.yearsOfExperience;
    mergedPersonal.yearsOfExperienceInt = BASE_PROFILE.personal.yearsOfExperienceInt;
    mergedPersonal.yearsOfExperienceRange = BASE_PROFILE.personal.yearsOfExperienceRange;
    mergedPersonal.totalYearsNumeric = BASE_PROFILE.personal.totalYearsNumeric;
    mergedPersonal.headline = BASE_PROFILE.personal.headline;
    // When the private file itself changed, its contact and link values win too (a fixed
    // portfolio link must replace the dead one saved earlier).
    if (localProfileChanged) {
      for (const [k, v] of Object.entries(localProfile.profile.personal || {})) {
        if (v !== undefined && v !== null && v !== "" && !(k === "email" && isPlaceholderEmail(v))) mergedPersonal[k] = v;
      }
    }
    }

    const mergedAuth = mergePreservingUser(BASE_PROFILE.workAuthAndEEO, prevProfile.workAuthAndEEO);
    if (hasLocalProfile) {
      for (const key of ["workAuthConfirmed", "authorizedUS", "requireSponsorship", "visaStatus", "requiresH1BTransfer"]) {
        mergedAuth[key] = BASE_PROFILE.workAuthAndEEO[key];
      }
    }
    const prevConfirmedBg = Boolean(prevProfile?.workAuthAndEEO?.backgroundCheckConfirmed);
    mergedAuth.backgroundCheckConfirmed = prevConfirmedBg;
    mergedAuth.backgroundCheckConsent = prevConfirmedBg
      ? prevProfile?.workAuthAndEEO?.backgroundCheckConsent || ""
      : "";

    patch[KEYS.PROFILE] = {
      ...BASE_PROFILE,
      ...prevProfile,
      profileSchemaVersion: PROFILE_SCHEMA_VERSION,
      ...(hasLocalProfile ? { localProfileFingerprint: localFingerprint } : {}),
      personal: mergedPersonal,
      workAuthAndEEO: mergedAuth,
      preferences: mergePreservingUser(BASE_PROFILE.preferences, prevProfile.preferences),
      ...(hasLocalProfile
        ? {
            summary: BASE_PROFILE.summary,
            summaryShort: BASE_PROFILE.summaryShort,
            skillsCategories: BASE_PROFILE.skillsCategories,
            allSkillsFlat: BASE_PROFILE.allSkillsFlat,
            workExperience: BASE_PROFILE.workExperience,
            projects: BASE_PROFILE.projects,
            education: BASE_PROFILE.education,
            certifications: BASE_PROFILE.certifications
          }
        : {}),
      resumes: [...customResumes, ...BASE_PROFILE.resumes]
    };
  } else {
    const needsBgSafetyPatch =
      prevProfile.workAuthAndEEO?.backgroundCheckConfirmed === undefined &&
      prevProfile.workAuthAndEEO?.backgroundCheckConsent !== "";
    const needsEmailSeedPatch = Boolean(localEmail && isPlaceholderEmail(prevProfile.personal?.email));
    if (needsBgSafetyPatch || needsEmailSeedPatch) {
      patch[KEYS.PROFILE] = {
        ...prevProfile,
        ...(needsEmailSeedPatch ? { personal: { ...prevProfile.personal, email: localEmail } } : {}),
        ...(needsBgSafetyPatch
          ? {
              workAuthAndEEO: {
                ...prevProfile.workAuthAndEEO,
                backgroundCheckConsent: "",
                backgroundCheckConfirmed: false
              }
            }
          : {})
      };
    }
  }

  const prevSet = existing[KEYS.SETTINGS];
  if (!prevSet) {
    patch[KEYS.SETTINGS] = seededSettings;
  } else {
    const needsSettingsMigration = (prevSet.settingsSchemaVersion || 1) < SETTINGS_SCHEMA_VERSION;
    const needsSecretKey = !prevSet.geminiApiKey && secrets.geminiApiKey;
    const hasRetiredOrSlowModel = /^gemini-(1\.5|2\.0|2\.5|3\.8-flash|3\.6-flash)/i.test(prevSet.primaryModel || "");
    if (
      needsSettingsMigration ||
      needsSecretKey ||
      hasRetiredOrSlowModel ||
      prevSet.autoSubmitEnabled === undefined ||
      prevSet.tailoringDryRun === undefined
    ) {
      patch[KEYS.SETTINGS] = {
        ...DEFAULT_SETTINGS,
        ...prevSet,
        settingsSchemaVersion: SETTINGS_SCHEMA_VERSION,
        primaryModel: hasRetiredOrSlowModel ? DEFAULT_SETTINGS.primaryModel : prevSet.primaryModel || DEFAULT_SETTINGS.primaryModel,
        proModel: DEFAULT_SETTINGS.proModel,
        fallbackChain: DEFAULT_SETTINGS.fallbackChain,
        autopilotMode: needsSettingsMigration ? "full_auto" : prevSet.autopilotMode || "full_auto",
        autoSubmitEnabled: prevSet.autoSubmitEnabled !== undefined ? prevSet.autoSubmitEnabled : true,
        // Migration must set tailoringDryRun ON for existing installs
        tailoringDryRun: needsSettingsMigration ? true : prevSet.tailoringDryRun !== false,
        minMustHaveCoveragePct: prevSet.minMustHaveCoveragePct ?? DEFAULT_SETTINGS.minMustHaveCoveragePct,
        dailyAutoSubmitCap: prevSet.dailyAutoSubmitCap ?? DEFAULT_SETTINGS.dailyAutoSubmitCap,
        company30DayCap: prevSet.company30DayCap ?? DEFAULT_SETTINGS.company30DayCap,
        maxJobAgeHours: prevSet.maxJobAgeHours ?? DEFAULT_SETTINGS.maxJobAgeHours,
        ...(needsSecretKey ? { geminiApiKey: secrets.geminiApiKey } : {})
      };
    }
  }

  if (!existing[KEYS.CREDENTIALS]) {
    patch[KEYS.CREDENTIALS] = seededCreds;
  } else if (
    (localEmail && isPlaceholderEmail(existing[KEYS.CREDENTIALS].portalEmail)) ||
    (!existing[KEYS.CREDENTIALS].portalPassword && secrets.portalPassword) ||
    (!existing[KEYS.CREDENTIALS].gmailAppPassword && !existing[KEYS.CREDENTIALS].gmailAppPasswordRemoved && secrets.gmailAppPassword)
  ) {
    patch[KEYS.CREDENTIALS] = {
      ...existing[KEYS.CREDENTIALS],
      ...(localEmail && isPlaceholderEmail(existing[KEYS.CREDENTIALS].portalEmail) ? { portalEmail: localEmail } : {}),
      ...(secrets.portalPassword && !existing[KEYS.CREDENTIALS].portalPassword ? { portalPassword: secrets.portalPassword } : {}),
      // A Gmail app password the user removed in the Hub is not copied back from local_secrets.json.
      ...(secrets.gmailAppPassword && !existing[KEYS.CREDENTIALS].gmailAppPassword && !existing[KEYS.CREDENTIALS].gmailAppPasswordRemoved ? { gmailAppPassword: secrets.gmailAppPassword } : {})
    };
  }

  if (!existing[KEYS.SAVED_ANSWERS]) {
    patch[KEYS.SAVED_ANSWERS] = BASE_SAVED_ANSWERS;
  } else if (profileNeedsMigration) {
    const defaultById = new Map(BASE_SAVED_ANSWERS.map((d) => [d.id, d]));
    const updated = existing[KEYS.SAVED_ANSWERS].map((sa) => {
      const defMatch = defaultById.get(sa.id);
      if (!defMatch) return sa; // Preserve all user-entered custom answers untouched
      const retiredClaims = (localProfile?.retiredClaims || []).filter(Boolean);
      const hasOldClaim = retiredClaims.length > 0 && new RegExp(retiredClaims.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i").test(
        sa.answer || ""
      );
      return {
        ...sa,
        questionPattern: defMatch.questionPattern,
        answer: hasOldClaim || sa.id === "sa_salary" ? defMatch.answer : sa.answer
      };
    });
    const seenIds = new Set(updated.map((sa) => sa.id));
    for (const defSa of BASE_SAVED_ANSWERS) {
      if (!seenIds.has(defSa.id)) updated.push(defSa);
    }
    patch[KEYS.SAVED_ANSWERS] = updated;
  }

  if (!existing[KEYS.APPLICATIONS]) patch[KEYS.APPLICATIONS] = [];
  if (!existing[KEYS.TAILORED_RESUMES]) {
    patch[KEYS.TAILORED_RESUMES] = [];
  } else if (profileNeedsMigration || existing[KEYS.TAILORED_RESUMES].some((r) => r?.verification?.passed !== true)) {
    // Invalidate saved tailored resumes that lack a passing verification record
    patch[KEYS.TAILORED_RESUMES] = existing[KEYS.TAILORED_RESUMES].filter((r) => r?.verification?.passed === true);
  }
  if (!existing[KEYS.COVER_LETTERS]) patch[KEYS.COVER_LETTERS] = [];
  if (!existing[KEYS.AUDIT_RECORDS]) patch[KEYS.AUDIT_RECORDS] = [];
  if (!existing[KEYS.INTERVIEW_PREPS]) patch[KEYS.INTERVIEW_PREPS] = [];
  if (!existing[KEYS.AUTOPILOT_QUEUE]) patch[KEYS.AUTOPILOT_QUEUE] = [];
  if (!existing[KEYS.AUTOPILOT_LOGS]) patch[KEYS.AUTOPILOT_LOGS] = [];

  return patch;
}

export async function ensureInitialized() {
  const [secrets, evidenceIdentity, localProfile] = await Promise.all([
    loadOptionalLocalSecrets(),
    loadOptionalLocalEvidenceIdentity(),
    loadOptionalLocalProfile()
  ]);
  const combinedSecrets = {
    ...secrets,
    ...(evidenceIdentity?.email && !secrets?.portalEmail ? { evidenceEmail: evidenceIdentity.email } : {})
  };
  const existing = await chrome.storage.local.get(Object.values(KEYS));
  const patch = migrateStoredState(existing, combinedSecrets, localProfile);
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }
  return { ...existing, ...patch };
}

// The companion server receives the Gemini key and Gmail app password, so it
// must stay on this machine. Any non-loopback URL falls back to the default.
export function sanitizeCompanionServerUrl(url) {
  const raw = String(url || "");
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(raw)) {
    return DEFAULT_SETTINGS.companionServerUrl;
  }
  return raw.replace(/\/$/, "");
}

export async function getAllState() {
  const raw = await ensureInitialized();
  const storedSettings = raw[KEYS.SETTINGS];
  return {
    profile: raw[KEYS.PROFILE],
    // Sanitized on read too, so a URL saved before this rule existed is never used.
    settings: storedSettings
      ? { ...storedSettings, companionServerUrl: sanitizeCompanionServerUrl(storedSettings.companionServerUrl) }
      : storedSettings,
    credentials: raw[KEYS.CREDENTIALS],
    savedAnswers: raw[KEYS.SAVED_ANSWERS],
    applications: raw[KEYS.APPLICATIONS],
    tailoredResumes: raw[KEYS.TAILORED_RESUMES],
    coverLetters: raw[KEYS.COVER_LETTERS],
    auditRecords: raw[KEYS.AUDIT_RECORDS] || [],
    interviewPreps: raw[KEYS.INTERVIEW_PREPS] || [],
    autopilotQueue: raw[KEYS.AUTOPILOT_QUEUE],
    autopilotLogs: raw[KEYS.AUTOPILOT_LOGS],
    // { state: "ok" | "rejected" | "unknown", message, checkedAt } from the last Gemini call.
    geminiKeyHealth: raw[KEYS.GEMINI_KEY_HEALTH] || null
  };
}

const keyWriteQueues = new Map();
function serializeKeyWrite(key, fn) {
  const prev = keyWriteQueues.get(key) || Promise.resolve();
  const next = prev.then(fn);
  keyWriteQueues.set(key, next.catch(() => undefined));
  return next;
}

function upsertKeyedListItem(key, item, { prefix, limit }) {
  return serializeKeyWrite(key, async () => {
    const stored = await chrome.storage.local.get(key);
    const list = Array.isArray(stored?.[key]) ? [...stored[key]] : [];
    const existingIdx = item?.id ? list.findIndex((x) => x.id === item.id) : -1;
    const now = new Date().toISOString();
    const record = {
      ...(existingIdx >= 0 ? list[existingIdx] : {}),
      id: item?.id || `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : now,
      updatedAt: now,
      ...item
    };
    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.unshift(record);
    }
    await chrome.storage.local.set({ [key]: list.slice(0, limit) });
    return record;
  });
}

export function saveAuditRecord(record) {
  return upsertKeyedListItem(KEYS.AUDIT_RECORDS, record, { prefix: "aud", limit: 100 });
}

export async function updateProfile(nextProfile) {
  await chrome.storage.local.set({ [KEYS.PROFILE]: nextProfile });
  return nextProfile;
}

export async function updateSettings(partialSettings) {
  const state = await getAllState();
  const merged = { ...state.settings, ...partialSettings };
  merged.companionServerUrl = sanitizeCompanionServerUrl(merged.companionServerUrl);
  await chrome.storage.local.set({ [KEYS.SETTINGS]: merged });
  return merged;
}

export async function updateCredentials(partialCreds) {
  const state = await getAllState();
  const merged = { ...state.credentials, ...partialCreds };
  await chrome.storage.local.set({ [KEYS.CREDENTIALS]: merged });
  return merged;
}

export function formatRelativeTime(isoStr, { nowMs = Date.now() } = {}) {
  if (!isoStr) return "just now";
  const ts = new Date(isoStr).getTime();
  if (!Number.isFinite(ts) || ts <= 0) return "just now";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins === 1) return "1 minute ago";
  if (mins < 60) return `${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs === 1) return "1 hour ago";
  if (hrs < 24) return `${hrs} hours ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? "1 month ago" : `${months} months ago`;
}

export function formatApplicationRelativeTime(app = {}, { nowMs = Date.now() } = {}) {
  const status = String(app.status || "").trim();
  const stage = String(app.pipelineStage || "").trim().toLowerCase();
  const isApplied =
    status === "Applied" ||
    stage === "submitted" ||
    ["Assessment", "Recruiter Screen", "Technical", "Final Loop", "Offer"].includes(status);
  const isNeedsYou = status === "Needs You" || stage === "needs_you";
  const isInFlight = status === "In Flight" || status === "Filled" || stage === "in_flight" || stage === "filled";
  const isFailed = status === "Failed" || stage === "failed";
  const isSkipped = status === "Skipped" || stage === "skipped";

  const anchorIso = isApplied
    ? app.appliedAt || app.updatedAt || app.createdAt
    : app.updatedAt || app.createdAt || app.appliedAt;
  const rel = formatRelativeTime(anchorIso, { nowMs });

  if (status === "Applied" || stage === "submitted") return `Applied ${rel}`;
  if (isNeedsYou) return `Needs help · ${rel}`;
  if (isInFlight) return `Applying · ${rel}`;
  if (isFailed) return `Failed ${rel}`;
  if (isSkipped) return `Skipped ${rel}`;
  if (status === "Bookmarked" || stage === "saved") return `Saved ${rel}`;
  return `${status || "Updated"} · ${rel}`;
}

// Writes to the tracker run one at a time. Two runs updating at once used to read the same
// list, and the second write dropped the first or added a second row for the same job.
let applicationWrites = Promise.resolve();

export function clearWorkerTabReferences(closedTabId) {
  if (!closedTabId) return Promise.resolve();
  const result = applicationWrites.then(async () => {
    const stored = await chrome.storage.local.get(KEYS.APPLICATIONS);
    const list = Array.isArray(stored?.[KEYS.APPLICATIONS]) ? stored[KEYS.APPLICATIONS] : [];
    let changed = false;
    const nextApps = list.map((app) => {
      if (Number(app.workerTabId) === Number(closedTabId)) {
        changed = true;
        return { ...app, workerTabId: null, workerTabOpen: false };
      }
      return app;
    });
    if (changed) {
      await chrome.storage.local.set({ [KEYS.APPLICATIONS]: nextApps });
    }
  });
  applicationWrites = result.catch(() => undefined);
  return result;
}

export function upsertApplication(rawEntry) {
  const result = applicationWrites.then(() => upsertApplicationNow(rawEntry));
  applicationWrites = result.catch(() => undefined);
  return result;
}

// Folds rows that point at the same job into one (see mergeDuplicateApplications).
export function mergeDuplicateApplicationRows() {
  const result = applicationWrites.then(async () => {
    const state = await getAllState();
    let scrubbed = 0;
    const cleaned = (state.applications || []).map((app) => {
      const url = app.url ? scrubStoredUrl(app.url) : app.url;
      const currentTabUrl = app.currentTabUrl ? scrubStoredUrl(app.currentTabUrl) : app.currentTabUrl;
      if (url === app.url && currentTabUrl === app.currentTabUrl) return app;
      scrubbed++;
      return { ...app, url, currentTabUrl };
    });
    const { applications, removed } = mergeDuplicateApplications(cleaned);
    if (removed > 0 || scrubbed > 0) await chrome.storage.local.set({ [KEYS.APPLICATIONS]: applications });
    return removed;
  });
  applicationWrites = result.catch(() => undefined);
  return result;
}

async function upsertApplicationNow(rawEntry) {
  // allowReapply is a one-off instruction for this write, never stored on the record.
  const { allowReapply = false, ...appEntry } = rawEntry || {};
  // Pause details describe only the status they arrived with; a status update without them clears them.
  if (appEntry.status) {
    if (appEntry.needsYouReason === undefined) appEntry.needsYouReason = null;
    if (appEntry.needsYouHost === undefined) appEntry.needsYouHost = null;
  }
  // Once an application is sent, why it was paused before no longer applies. A submit seen in the
  // job tab (the user pressing Submit) used to keep "Paused before final submit" on a sent row.
  if (appEntry.status === "Applied" || String(appEntry.pipelineStage || "").toLowerCase() === "submitted") {
    if (appEntry.holdReason === undefined) appEntry.holdReason = null;
    if (appEntry.holdAfterAnswers === undefined) appEntry.holdAfterAnswers = null;
    if (appEntry.holdAfterAnswersTruthFailure === undefined) appEntry.holdAfterAnswersTruthFailure = null;
    if (appEntry.isTruthFailure === undefined) appEntry.isTruthFailure = false;
    if (appEntry.consentItems === undefined) appEntry.consentItems = [];
    if (appEntry.pipelineStage === undefined) appEntry.pipelineStage = "submitted";
    if (appEntry.stepLabel === undefined) appEntry.stepLabel = "Submitted";
    if (appEntry.detail === undefined) appEntry.detail = "Sent. Jobify saw the application go through in the job tab.";
  }
  // Links never keep an email address or session value (sign-in pages put them in the query).
  if (appEntry.url) appEntry.url = scrubStoredUrl(appEntry.url);
  if (appEntry.currentTabUrl) appEntry.currentTabUrl = scrubStoredUrl(appEntry.currentTabUrl);
  const state = await getAllState();
  const apps = [...state.applications];
  // Tracking parameters (iframe flags, referral IDs) and the same Greenhouse job reached through a
  // company career site or the embedded form must not create a second row for the same job.
  const keyOf = (url) => trackerJobKey(url);
  const jobKey = appEntry.url && !isSignInPageUrl(appEntry.url) ? keyOf(appEntry.url) : "";
  const idx = apps.findIndex((a) => (appEntry.id && a.id === appEntry.id) || (jobKey && a.url && keyOf(a.url) === jobKey));
  // A sign-in page the run passed through is not the job: keep the row's job link.
  if (idx >= 0 && appEntry.url && apps[idx].url && isSignInPageUrl(appEntry.url)) delete appEntry.url;

  const now = new Date().toISOString();
  const marksApplied =
    appEntry.status === "Applied" || String(appEntry.pipelineStage || "").toLowerCase() === "submitted";

  if (idx >= 0) {
    const prev = apps[idx];
    // Automation never turns an application that already reached the employer back into a
    // draft. Re-launching an applied job used to flip "Applied" to "In Flight" and re-apply.
    if (!allowReapply && isSubmittedApplication(prev) && AUTOMATION_STATUSES.has(appEntry.status)) {
      return prev;
    }
    const timeline = [...(prev.timeline || [])];
    if (appEntry.status && appEntry.status !== prev.status) {
      timeline.unshift({ date: now, event: `Status changed: ${prev.status} -> ${appEntry.status}` });
    }
    const nextWorkerTabId =
      appEntry.workerTabId !== undefined
        ? appEntry.workerTabId
        : marksApplied
          ? null
          : prev.workerTabId ?? null;
    apps[idx] = {
      ...prev,
      ...appEntry,
      workerTabId: nextWorkerTabId,
      workerWindowId:
        appEntry.workerWindowId !== undefined
          ? appEntry.workerWindowId
          : nextWorkerTabId
            ? prev.workerWindowId ?? null
            : null,
      workerTabOpen: Boolean(nextWorkerTabId),
      currentTabUrl: appEntry.currentTabUrl || prev.currentTabUrl || appEntry.url || prev.url || "",
      errorFields: Array.isArray(appEntry.errorFields)
        ? appEntry.errorFields
        : marksApplied
          ? []
          : prev.errorFields || [],
      validationErrors: Array.isArray(appEntry.validationErrors)
        ? appEntry.validationErrors
        : marksApplied
          ? []
          : prev.validationErrors || [],
      appliedAt:
        appEntry.appliedAt ||
        (marksApplied ? prev.appliedAt || now : prev.appliedAt || null),
      updatedAt: appEntry.updatedAt || now,
      timeline
    };
    await chrome.storage.local.set({ [KEYS.APPLICATIONS]: apps });
    return apps[idx];
  } else {
    const nextWorkerTabId = appEntry.workerTabId ?? null;
    const created = {
      ...appEntry,
      id: appEntry.id || `app_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      // No invented role or location: blanks stay blank until the job page is read.
      company: appEntry.company || "Unknown Company",
      role: appEntry.role || "Job posting",
      location: appEntry.location || "",
      salary: appEntry.salary || "",
      ats: appEntry.ats || "Career Portal",
      url: appEntry.url || "",
      currentTabUrl: appEntry.currentTabUrl || appEntry.url || "",
      workerTabId: nextWorkerTabId,
      workerWindowId: appEntry.workerWindowId ?? null,
      workerTabOpen: Boolean(nextWorkerTabId),
      errorFields: Array.isArray(appEntry.errorFields) ? appEntry.errorFields : [],
      validationErrors: Array.isArray(appEntry.validationErrors) ? appEntry.validationErrors : [],
      status: appEntry.status || "Bookmarked",
      pipelineStage: appEntry.pipelineStage || (appEntry.status === "Applied" ? "submitted" : "saved"),
      stepLabel: appEntry.stepLabel || (appEntry.status === "Applied" ? "Submitted" : appEntry.status || "Bookmarked"),
      detail: appEntry.detail || appEntry.notes || "",
      matchScore: appEntry.matchScore ?? 92,
      resumeUsed: appEntry.resumeUsed || formatCompanyResumeFileName(appEntry.company, "Resume", state.profile?.personal),
      resumeStatus: appEntry.resumeStatus || (appEntry.status === "Applied" ? "Attached" : "Ready"),
      coverLetterStatus: appEntry.coverLetterStatus || "Optional",
      fieldsReceipt: Array.isArray(appEntry.fieldsReceipt) ? appEntry.fieldsReceipt : [],
      resumeDiff: Array.isArray(appEntry.resumeDiff) ? appEntry.resumeDiff : [],
      filledCount: Number(appEntry.filledCount || 0),
      elapsedSeconds: Number(appEntry.elapsedSeconds || 0),
      notes: appEntry.notes || "",
      referrals: appEntry.referrals || [],
      appliedAt: appEntry.appliedAt || (marksApplied ? now : null),
      createdAt: appEntry.createdAt || now,
      updatedAt: appEntry.updatedAt || now,
      timeline: [{ date: now, event: `Added as ${appEntry.status || "Bookmarked"}` }]
    };
    apps.unshift(created);
    await chrome.storage.local.set({ [KEYS.APPLICATIONS]: apps });
    return created;
  }
}

export function deleteApplication(appId) {
  const result = applicationWrites.then(async () => {
    const stored = await chrome.storage.local.get(KEYS.APPLICATIONS);
    const list = Array.isArray(stored?.[KEYS.APPLICATIONS]) ? stored[KEYS.APPLICATIONS] : [];
    const filtered = list.filter((a) => a.id !== appId);
    await chrome.storage.local.set({ [KEYS.APPLICATIONS]: filtered });
    return filtered;
  });
  applicationWrites = result.catch(() => undefined);
  return result;
}

export function upsertSavedAnswer(entry) {
  return serializeKeyWrite(KEYS.SAVED_ANSWERS, async () => {
    const stored = await chrome.storage.local.get(KEYS.SAVED_ANSWERS);
    const list = Array.isArray(stored?.[KEYS.SAVED_ANSWERS])
      ? [...stored[KEYS.SAVED_ANSWERS]]
      : [...(await getAllState()).savedAnswers];
    const idx = list.findIndex(
      (x) =>
        (entry.id && x.id === entry.id) ||
        // A legal answer for one company never replaces another company's (answerScope scopes).
        (x.questionLabel.toLowerCase().trim() === (entry.questionLabel || "").toLowerCase().trim() &&
          (x.scopes || []).join(",") === (entry.scopes || []).join(","))
    );
    const item = {
      id: entry.id || `sa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      questionPattern:
        entry.questionPattern ||
        (entry.questionLabel || "")
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, "")
          .split(/\s+/)
          .filter((w) => w.length > 3)
          .slice(0, 5)
          .join("|"),
      questionLabel: entry.questionLabel || "Custom Question",
      answer: entry.answer || "",
      tags: entry.tags || ["custom"],
      ...(Array.isArray(entry.scopes) && entry.scopes.length ? { scopes: entry.scopes.slice(0, 6).map(String) } : {}),
      updatedAt: new Date().toISOString()
    };
    // Only answers the user typed or confirmed are reused on forms, so keep that mark across edits.
    if (entry.userConfirmed === true || (idx >= 0 && list[idx].userConfirmed === true)) item.userConfirmed = true;
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...item };
    } else {
      list.unshift(item);
    }
    await chrome.storage.local.set({ [KEYS.SAVED_ANSWERS]: list });
    return item;
  });
}

export function deleteSavedAnswer(id) {
  return serializeKeyWrite(KEYS.SAVED_ANSWERS, async () => {
    const stored = await chrome.storage.local.get(KEYS.SAVED_ANSWERS);
    const list = Array.isArray(stored?.[KEYS.SAVED_ANSWERS])
      ? stored[KEYS.SAVED_ANSWERS]
      : (await getAllState()).savedAnswers;
    const filtered = list.filter((x) => x.id !== id);
    await chrome.storage.local.set({ [KEYS.SAVED_ANSWERS]: filtered });
    return filtered;
  });
}

export function saveTailoredResume(item) {
  return upsertKeyedListItem(KEYS.TAILORED_RESUMES, item, { prefix: "tr", limit: 30 });
}

export function saveCoverLetter(item) {
  return upsertKeyedListItem(KEYS.COVER_LETTERS, item, { prefix: "cl", limit: 30 });
}

export function saveInterviewPrep(item) {
  return upsertKeyedListItem(KEYS.INTERVIEW_PREPS, item, { prefix: "ip", limit: 30 });
}

export async function restoreStateBackup(backup = {}) {
  if (!backup || typeof backup !== "object") {
    throw new Error("Invalid backup payload");
  }
  const current = await getAllState();
  const patch = {};
  if (backup.profile && typeof backup.profile === "object") {
    patch[KEYS.PROFILE] = { ...current.profile, ...backup.profile };
  }
  if (backup.settings && typeof backup.settings === "object") {
    const restored = { ...current.settings, ...backup.settings };
    restored.companionServerUrl = sanitizeCompanionServerUrl(restored.companionServerUrl);
    patch[KEYS.SETTINGS] = restored;
  }
  if (backup.credentials && typeof backup.credentials === "object") {
    patch[KEYS.CREDENTIALS] = { ...current.credentials, ...backup.credentials };
  }
  if (Array.isArray(backup.savedAnswers)) patch[KEYS.SAVED_ANSWERS] = backup.savedAnswers;
  if (Array.isArray(backup.applications)) patch[KEYS.APPLICATIONS] = backup.applications;
  if (Array.isArray(backup.tailoredResumes)) patch[KEYS.TAILORED_RESUMES] = backup.tailoredResumes.slice(0, 30);
  if (Array.isArray(backup.coverLetters)) patch[KEYS.COVER_LETTERS] = backup.coverLetters.slice(0, 30);
  if (Array.isArray(backup.interviewPreps)) patch[KEYS.INTERVIEW_PREPS] = backup.interviewPreps.slice(0, 30);
  if (Array.isArray(backup.autopilotQueue)) patch[KEYS.AUTOPILOT_QUEUE] = backup.autopilotQueue;
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }
  return getAllState();
}

export async function updateAutopilotQueue(nextQueue) {
  await chrome.storage.local.set({ [KEYS.AUTOPILOT_QUEUE]: nextQueue });
  return nextQueue;
}

export function appendAutopilotLog(message, level = "info") {
  return serializeKeyWrite(KEYS.AUTOPILOT_LOGS, async () => {
    const stored = await chrome.storage.local.get(KEYS.AUTOPILOT_LOGS);
    const existing = Array.isArray(stored?.[KEYS.AUTOPILOT_LOGS]) ? stored[KEYS.AUTOPILOT_LOGS] : [];
    const logs = [
      { ts: new Date().toISOString(), level, message },
      ...existing
    ].slice(0, 150);
    await chrome.storage.local.set({ [KEYS.AUTOPILOT_LOGS]: logs });
    return logs;
  });
}

export { KEYS };
