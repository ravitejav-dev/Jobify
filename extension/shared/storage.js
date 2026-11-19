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
import { jobKeyFromUrl } from "./run_ledger.js";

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
  AUTO_APPLY_SESSION: "jobify_auto_apply_session"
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
  const profileNeedsMigration = Boolean(prevProfile && prevProfileVer < PROFILE_SCHEMA_VERSION);

  const isUntouchedSample = Boolean(prevProfile && hasLocalProfile && prevProfile.personal?.fullName === SAMPLE_PROFILE_NAME);
  if (!prevProfile || isUntouchedSample) {
    patch[KEYS.PROFILE] = seededProfile;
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
    (!existing[KEYS.CREDENTIALS].gmailAppPassword && secrets.gmailAppPassword)
  ) {
    patch[KEYS.CREDENTIALS] = {
      ...existing[KEYS.CREDENTIALS],
      ...(localEmail && isPlaceholderEmail(existing[KEYS.CREDENTIALS].portalEmail) ? { portalEmail: localEmail } : {}),
      ...(secrets.portalPassword && !existing[KEYS.CREDENTIALS].portalPassword ? { portalPassword: secrets.portalPassword } : {}),
      ...(secrets.gmailAppPassword && !existing[KEYS.CREDENTIALS].gmailAppPassword ? { gmailAppPassword: secrets.gmailAppPassword } : {})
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

export async function getAllState() {
  const raw = await ensureInitialized();
  return {
    profile: raw[KEYS.PROFILE],
    settings: raw[KEYS.SETTINGS],
    credentials: raw[KEYS.CREDENTIALS],
    savedAnswers: raw[KEYS.SAVED_ANSWERS],
    applications: raw[KEYS.APPLICATIONS],
    tailoredResumes: raw[KEYS.TAILORED_RESUMES],
    coverLetters: raw[KEYS.COVER_LETTERS],
    auditRecords: raw[KEYS.AUDIT_RECORDS] || [],
    interviewPreps: raw[KEYS.INTERVIEW_PREPS] || [],
    autopilotQueue: raw[KEYS.AUTOPILOT_QUEUE],
    autopilotLogs: raw[KEYS.AUTOPILOT_LOGS]
  };
}

export async function saveAuditRecord(record) {
  const state = await getAllState();
  const list = [...(state.auditRecords || [])];
  const existingIdx = record?.id ? list.findIndex((x) => x.id === record.id) : -1;
  const entry = {
    ...(existingIdx >= 0 ? list[existingIdx] : {}),
    id: record?.id || `aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    updatedAt: new Date().toISOString(),
    createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
    ...record
  };
  if (existingIdx >= 0) {
    list[existingIdx] = entry;
  } else {
    list.unshift(entry);
  }
  await chrome.storage.local.set({ [KEYS.AUDIT_RECORDS]: list.slice(0, 100) });
  return entry;
}

export async function updateProfile(nextProfile) {
  await chrome.storage.local.set({ [KEYS.PROFILE]: nextProfile });
  return nextProfile;
}

export async function updateSettings(partialSettings) {
  const state = await getAllState();
  const merged = { ...state.settings, ...partialSettings };
  // The companion server receives the Gemini key and Gmail app password, so it
  // must stay on this machine. Refuse any non-loopback URL.
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(String(merged.companionServerUrl || ""))) {
    merged.companionServerUrl = DEFAULT_SETTINGS.companionServerUrl;
  } else {
    merged.companionServerUrl = merged.companionServerUrl.replace(/\/$/, "");
  }
  await chrome.storage.local.set({ [KEYS.SETTINGS]: merged });
  return merged;
}

export async function updateCredentials(partialCreds) {
  const state = await getAllState();
  const merged = { ...state.credentials, ...partialCreds };
  await chrome.storage.local.set({ [KEYS.CREDENTIALS]: merged });
  return merged;
}

export async function upsertApplication(appEntry) {
  const state = await getAllState();
  const apps = [...state.applications];
  // Tracking parameters (iframe flags, referral IDs) must not create a second row for the same job.
  const keyOf = (url) => jobKeyFromUrl(String(url || "").replace(/\/(?:confirmation|thanks?|submitted)\/?$/i, ""));
  const jobKey = appEntry.url ? keyOf(appEntry.url) : "";
  const idx = apps.findIndex((a) => (appEntry.id && a.id === appEntry.id) || (jobKey && a.url && keyOf(a.url) === jobKey));

  const now = new Date().toISOString();
  if (idx >= 0) {
    const prev = apps[idx];
    const timeline = [...(prev.timeline || [])];
    if (appEntry.status && appEntry.status !== prev.status) {
      timeline.unshift({ date: now, event: `Status changed: ${prev.status} -> ${appEntry.status}` });
    }
    apps[idx] = {
      ...prev,
      ...appEntry,
      updatedAt: now,
      timeline
    };
    await chrome.storage.local.set({ [KEYS.APPLICATIONS]: apps });
    return apps[idx];
  } else {
    const created = {
      ...appEntry,
      id: appEntry.id || `app_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      company: appEntry.company || "Unknown Company",
      role: appEntry.role || "Software / AI Engineer",
      location: appEntry.location || "United States",
      salary: appEntry.salary || "",
      ats: appEntry.ats || "Career Portal",
      url: appEntry.url || "",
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
      createdAt: now,
      updatedAt: now,
      timeline: [{ date: now, event: `Added as ${appEntry.status || "Bookmarked"}` }]
    };
    apps.unshift(created);
    await chrome.storage.local.set({ [KEYS.APPLICATIONS]: apps });
    return created;
  }
}

export async function deleteApplication(appId) {
  const state = await getAllState();
  const filtered = state.applications.filter((a) => a.id !== appId);
  await chrome.storage.local.set({ [KEYS.APPLICATIONS]: filtered });
  return filtered;
}

export async function upsertSavedAnswer(entry) {
  const state = await getAllState();
  const list = [...state.savedAnswers];
  const idx = list.findIndex(
    (x) =>
      (entry.id && x.id === entry.id) ||
      x.questionLabel.toLowerCase().trim() === (entry.questionLabel || "").toLowerCase().trim()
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
    updatedAt: new Date().toISOString()
  };
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...item };
  } else {
    list.unshift(item);
  }
  await chrome.storage.local.set({ [KEYS.SAVED_ANSWERS]: list });
  return item;
}

export async function deleteSavedAnswer(id) {
  const state = await getAllState();
  const filtered = state.savedAnswers.filter((x) => x.id !== id);
  await chrome.storage.local.set({ [KEYS.SAVED_ANSWERS]: filtered });
  return filtered;
}

export async function saveTailoredResume(item) {
  const state = await getAllState();
  const list = [...state.tailoredResumes];
  const existingIdx = item?.id ? list.findIndex((x) => x.id === item.id) : -1;
  const record = {
    ...(existingIdx >= 0 ? list[existingIdx] : {}),
    id: item.id || `tr_${Date.now()}`,
    createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...item
  };
  if (existingIdx >= 0) {
    list[existingIdx] = record;
  } else {
    list.unshift(record);
  }
  await chrome.storage.local.set({ [KEYS.TAILORED_RESUMES]: list.slice(0, 30) });
  return record;
}

export async function saveCoverLetter(item) {
  const state = await getAllState();
  const list = [...state.coverLetters];
  const existingIdx = item?.id ? list.findIndex((x) => x.id === item.id) : -1;
  const record = {
    ...(existingIdx >= 0 ? list[existingIdx] : {}),
    id: item.id || `cl_${Date.now()}`,
    createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...item
  };
  if (existingIdx >= 0) {
    list[existingIdx] = record;
  } else {
    list.unshift(record);
  }
  await chrome.storage.local.set({ [KEYS.COVER_LETTERS]: list.slice(0, 30) });
  return record;
}

export async function saveInterviewPrep(item) {
  const state = await getAllState();
  const list = [...(state.interviewPreps || [])];
  const existingIdx = item?.id ? list.findIndex((x) => x.id === item.id) : -1;
  const record = {
    ...(existingIdx >= 0 ? list[existingIdx] : {}),
    id: item.id || `ip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...item
  };
  if (existingIdx >= 0) {
    list[existingIdx] = record;
  } else {
    list.unshift(record);
  }
  await chrome.storage.local.set({ [KEYS.INTERVIEW_PREPS]: list.slice(0, 30) });
  return record;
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
    patch[KEYS.SETTINGS] = { ...current.settings, ...backup.settings };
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

export async function appendAutopilotLog(message, level = "info") {
  const state = await getAllState();
  const logs = [
    { ts: new Date().toISOString(), level, message },
    ...(state.autopilotLogs || [])
  ].slice(0, 150);
  await chrome.storage.local.set({ [KEYS.AUTOPILOT_LOGS]: logs });
  return logs;
}

export { KEYS };
