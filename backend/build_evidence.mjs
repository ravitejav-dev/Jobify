#!/usr/bin/env node
// Build gitignored extension/shared/local_evidence.json and extension/shared/standard_resume_verified.pdf
// from a local profile JSON file. Contains zero personal data in tracked source.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPureJsResumePdfBase64 } from "../extension/shared/pdf_generator.js";
import {
  buildTechRegistry,
  countPdfPages,
  extractNumericClaims,
  findTechMentions,
  FORBIDDEN_SENIORITY_RE,
  normalizeWhitespace,
  verifyTailoredResume
} from "../extension/shared/resume_verifier.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARED_DIR = path.join(ROOT, "extension", "shared");
const FORBIDDEN_TITLE_TERMS = ["Senior", "Sr", "Staff", "Principal", "Lead", "Architect", "Manager", "Director", "VP"];

function inferOwnership(text) {
  const src = String(text || "").trim();
  if (/^(led|managed|directed|headed|supervised)\b/i.test(src)) return "led";
  if (/^(architected|owned|built|created|designed|founded|pioneered)\b/i.test(src)) return "solo";
  return "contributed";
}

function toNumbersArray(text) {
  return extractNumericClaims(text).map((c) => ({
    text: c.raw,
    value: c.value,
    unit: c.unit || "",
    hasPlus: Boolean(c.hasPlus),
    kind: /\b(?:about|approximately|roughly|nearly|around)\s+$/i.test(c.prefix || "") ? "approximate" : "exact"
  }));
}

function cleanTargetTitle(title) {
  const stripped = String(title || "Software Engineer")
    .replace(FORBIDDEN_SENIORITY_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || "Software Engineer";
}

export function buildEvidenceArtifacts(profileInput, { rawProfileText = "", verifiedWorkAuth = false } = {}) {
  const profile = profileInput?.profile && typeof profileInput.profile === "object" ? profileInput.profile : profileInput || {};
  const p = profile.personal || {};
  const wa = profile.workAuthAndEEO || {};
  const sourceSha256 = crypto
    .createHash("sha256")
    .update(rawProfileText || JSON.stringify(profileInput || {}))
    .digest("hex");

  const identity = {
    fullName: normalizeWhitespace(p.fullName || [p.firstName, p.lastName].filter(Boolean).join(" ") || "Candidate"),
    location: normalizeWhitespace(p.locationDisplay || [p.city, p.stateCode || p.state].filter(Boolean).join(", ") || "United States"),
    phone: normalizeWhitespace(p.phone || ""),
    email: normalizeWhitespace(p.email || ""),
    linkedin: normalizeWhitespace(p.linkedin || ""),
    linkedinStatus: p.linkedin ? "confirmed" : "unconfirmed",
    undergradCollegeStatus: "unconfirmed"
  };

  const workAuthorization =
    verifiedWorkAuth && wa.workAuthConfirmed === true
      ? {
          status: "confirmed",
          authorizedToWorkInUS: wa.authorizedUS !== "No",
          requiresSponsorship: wa.requireSponsorship === "Yes",
          currentVisaStatus: wa.visaStatus || null,
          requiresH1BTransfer: Boolean(wa.requiresH1BTransfer)
        }
      : { status: "unconfirmed" };

  const yearsNum = Number(p.totalYearsNumeric || p.yearsOfExperience || 3);
  const experienceSummary = {
    totalYearsText: normalizeWhitespace(
      p.yearsOfExperienceRange || (Number.isFinite(yearsNum) ? `about ${yearsNum} years` : "about 3 years")
    ),
    llmEvalYears: Number(p.llmEvalYears || 0)
  };

  const roles = [];
  const evidence = [];
  const rawSkills = new Set([
    ...(Array.isArray(profile.allSkillsFlat) ? profile.allSkillsFlat : []),
    ...Object.values(profile.skillsCategories || {}).flat()
  ]);

  const baseRegistry = buildTechRegistry({ skills: [...rawSkills].map((name) => ({ name, status: "confirmed" })) });
  for (const exp of profile.workExperience || []) {
    for (const h of exp.highlights || []) {
      for (const m of findTechMentions(h, baseRegistry)) rawSkills.add(m.canonical);
    }
    for (const sp of exp.subProjects || []) {
      for (const h of sp.bullets || sp.highlights || []) {
        const txt = typeof h === "string" ? h : h?.text || "";
        for (const m of findTechMentions(txt, baseRegistry)) rawSkills.add(m.canonical);
      }
    }
  }
  for (const pr of profile.projects || []) {
    for (const s of String(pr.stack || "").split(",")) {
      if (s.trim()) rawSkills.add(s.trim());
    }
    for (const b of pr.bullets || []) {
      const txt = typeof b === "string" ? b : b?.text || "";
      for (const m of findTechMentions(txt, baseRegistry)) rawSkills.add(m.canonical);
    }
  }

  const skills = [...rawSkills]
    .map((name) => normalizeWhitespace(name))
    .filter(Boolean)
    .map((name) => ({ name, aliases: [], depth: "daily", status: "confirmed" }));
  const registry = buildTechRegistry({ skills });

  const resumeExperience = [];
  let evIdx = 1;
  for (let ri = 0; ri < (profile.workExperience || []).length; ri++) {
    const exp = profile.workExperience[ri];
    const roleId = exp.id || `role_${ri + 1}`;
    const rolePeriod =
      normalizeWhitespace(exp.period) ||
      [exp.startDateDisplay || exp.startYear, exp.currentlyWorking ? "Present" : exp.endDateDisplay || exp.endYear]
        .filter(Boolean)
        .join(" - ");
    const subProjects = Array.isArray(exp.subProjects) && exp.subProjects.length > 0 ? exp.subProjects : null;
    const roleObj = {
      id: roleId,
      company: normalizeWhitespace(exp.company || "Company"),
      title: normalizeWhitespace(exp.title || "Software Engineer"),
      location: normalizeWhitespace(exp.location || identity.location),
      period: rolePeriod,
      requiredOnEveryResume: ri === 0
    };

    if (subProjects) {
      roleObj.projects = [];
      const resumeSubProjects = [];
      for (let si = 0; si < subProjects.length; si++) {
        const sp = subProjects[si];
        const projectId = sp.id || sp.projectId || `${roleId}_proj_${si + 1}`;
        const spName = normalizeWhitespace(sp.name || `Project ${si + 1}`);
        const spPeriod = normalizeWhitespace(sp.period || rolePeriod);
        roleObj.projects.push({ id: projectId, name: spName, period: spPeriod });
        const bullets = [];
        for (const rawBullet of sp.bullets || sp.highlights || []) {
          const text = normalizeWhitespace(typeof rawBullet === "string" ? rawBullet : rawBullet?.text || "");
          if (!text) continue;
          const id = `ev_${String(evIdx++).padStart(3, "0")}`;
          const tools = [...new Set(findTechMentions(text, registry).map((m) => m.canonical))];
          evidence.push({
            id,
            roleId,
            projectId,
            text,
            numbers: toNumbersArray(text),
            tools,
            keywords: tools.slice(0, 4),
            ownership: inferOwnership(text),
            defaultBullet: text,
            status: "confirmed"
          });
          bullets.push({ roleId, projectId, text, evidenceIds: [id] });
        }
        resumeSubProjects.push({ projectId, name: spName, period: spPeriod, bullets });
      }
      roles.push(roleObj);
      resumeExperience.push({
        roleId,
        company: roleObj.company,
        title: roleObj.title,
        location: roleObj.location,
        period: rolePeriod,
        subProjects: resumeSubProjects
      });
    } else {
      const bullets = [];
      for (const rawBullet of exp.highlights || []) {
        const text = normalizeWhitespace(typeof rawBullet === "string" ? rawBullet : rawBullet?.text || "");
        if (!text) continue;
        const id = `ev_${String(evIdx++).padStart(3, "0")}`;
        const tools = [...new Set(findTechMentions(text, registry).map((m) => m.canonical))];
        evidence.push({
          id,
          roleId,
          projectId: null,
          text,
          numbers: toNumbersArray(text),
          tools,
          keywords: tools.slice(0, 4),
          ownership: inferOwnership(text),
          defaultBullet: text,
          status: "confirmed"
        });
        bullets.push({ roleId, projectId: null, text, evidenceIds: [id] });
      }
      roles.push(roleObj);
      resumeExperience.push({
        roleId,
        company: roleObj.company,
        title: roleObj.title,
        location: roleObj.location,
        period: rolePeriod,
        bullets
      });
    }
  }

  const personalProjects = [];
  const resumeProjects = [];
  for (let pi = 0; pi < (profile.projects || []).length; pi++) {
    const pr = profile.projects[pi];
    const projectId = pr.id || `proj_${pi + 1}`;
    const name = normalizeWhitespace(pr.name || `Project ${pi + 1}`);
    const tools = String(pr.stack || "")
      .split(",")
      .map((s) => normalizeWhitespace(s))
      .filter(Boolean);
    personalProjects.push({ id: projectId, name, tools, affiliationStatus: "unconfirmed" });
    const bullets = [];
    for (const rawBullet of pr.bullets || []) {
      const text = normalizeWhitespace(typeof rawBullet === "string" ? rawBullet : rawBullet?.text || "");
      if (!text) continue;
      const id = `ev_${String(evIdx++).padStart(3, "0")}`;
      const bTools = [...new Set([...tools, ...findTechMentions(text, registry).map((m) => m.canonical)])];
      evidence.push({
        id,
        roleId: "projects",
        projectId,
        text,
        numbers: toNumbersArray(text),
        tools: bTools,
        keywords: bTools.slice(0, 4),
        ownership: inferOwnership(text),
        defaultBullet: text,
        status: "confirmed"
      });
      bullets.push({ roleId: "projects", projectId, text, evidenceIds: [id] });
    }
    if (bullets.length) {
      resumeProjects.push({ projectId, name, stack: tools.join(", "), bullets });
    }
  }

  const education = (profile.education || []).map((ed, ei) => ({
    id: ed.id || `edu_${ei + 1}`,
    school: normalizeWhitespace(ed.school || ""),
    degree: normalizeWhitespace([ed.degreeShort || ed.degree, ed.fieldOfStudy].filter(Boolean).join(", ") || ed.degree || ""),
    period: normalizeWhitespace(ed.period || [ed.startYear, ed.endYear].filter(Boolean).join(" - ")),
    gpa: ed.gpa ? String(ed.gpa) : ""
  }));
  const certifications = (profile.certifications || []).map((c) => normalizeWhitespace(c)).filter(Boolean);

  const skillsCategories =
    profile.skillsCategories && Object.keys(profile.skillsCategories).length
      ? profile.skillsCategories
      : { Technical: skills.map((s) => s.name) };

  const stdResume = {
    targetJobTitle: cleanTargetTitle(p.currentTitle),
    summary: normalizeWhitespace(
      profile.summary || `${cleanTargetTitle(p.currentTitle)} with ${experienceSummary.totalYearsText} building reliable systems.`
    ),
    skillsCategories,
    experience: resumeExperience,
    projects: resumeProjects,
    education,
    certifications,
    identity
  };

  const pdfBase64 = buildPureJsResumePdfBase64(stdResume, { personal: p, education });
  const pdfBuffer = Buffer.from(pdfBase64, "base64");
  const stdSha = crypto.createHash("sha256").update(pdfBuffer).digest("hex");

  const evidenceBank = {
    version: 1,
    sourceSha256,
    identity,
    workAuthorization,
    experienceSummary,
    forbiddenTitleTerms: FORBIDDEN_TITLE_TERMS,
    roles,
    personalProjects,
    evidence,
    skills,
    education,
    certifications,
    standardResume: {
      pdfPath: "shared/standard_resume_verified.pdf",
      sha256: stdSha,
      pageCount: countPdfPages(pdfBase64) || 1,
      tailored: stdResume
    }
  };

  const verification = verifyTailoredResume(stdResume, evidenceBank);
  return { evidenceBank, stdResume, pdfBuffer, pdfBase64, sha256: stdSha, verification };
}

function parseCliArgs(argv) {
  const opts = { profilePath: path.join(SHARED_DIR, "local_profile.json"), outDir: SHARED_DIR, useExample: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile" && argv[i + 1]) opts.profilePath = path.resolve(argv[++i]);
    else if (argv[i] === "--out-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (argv[i] === "--example") opts.useExample = true;
  }
  if (opts.useExample && opts.profilePath === path.join(SHARED_DIR, "local_profile.json")) {
    opts.profilePath = path.join(SHARED_DIR, "local_profile.example.json");
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.profilePath)) {
    console.error(
      `Profile file not found at ${opts.profilePath}. Copy extension/shared/local_profile.example.json to extension/shared/local_profile.json or pass --profile <path>.`
    );
    process.exit(1);
  }
  const rawText = fs.readFileSync(opts.profilePath, "utf8");
  const parsed = JSON.parse(rawText);
  const { evidenceBank, pdfBuffer, sha256, verification } = buildEvidenceArtifacts(parsed, { rawProfileText: rawText });
  fs.mkdirSync(opts.outDir, { recursive: true });
  const pdfOutPath = path.join(opts.outDir, "standard_resume_verified.pdf");
  const evOutPath = path.join(opts.outDir, "local_evidence.json");
  fs.writeFileSync(pdfOutPath, pdfBuffer);
  fs.writeFileSync(evOutPath, JSON.stringify(evidenceBank, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        ok: verification.passed,
        outDir: opts.outDir,
        evidenceCount: evidenceBank.evidence.length,
        skillCount: evidenceBank.skills.length,
        pageCount: evidenceBank.standardResume.pageCount,
        sha256,
        blockers: verification.blockers
      },
      null,
      2
    )
  );
  if (!verification.passed) process.exit(2);
}
