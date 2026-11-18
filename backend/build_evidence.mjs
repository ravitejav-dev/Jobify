#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  buildTechRegistry,
  countPdfPages,
  extractNumericClaims,
  findTechMentions,
  normalizePeriod,
  normalizeWhitespace
} from "../extension/shared/resume_verifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const DEFAULT_MASTER_PROFILE = path.resolve(ROOT, "..", "Documents/Projects/job-search/master-profile.md");
const ALT_MASTER_PROFILE = "/Users/tejareddy/Documents/Projects/job-search/master-profile.md";
const DEFAULT_RESUME_HTML = "/Users/tejareddy/Documents/Projects/job-search/standard-resume/resume.html";
const DEFAULT_RESUME_PDF = "/Users/tejareddy/Documents/Projects/job-search/standard-resume/Raviteja_Velanati_AI_Engineer_Resume.pdf";
const OUT_EVIDENCE_JSON = path.join(ROOT, "extension/shared/local_evidence.json");
const OUT_STANDARD_PDF = path.join(ROOT, "extension/shared/standard_resume_verified.pdf");

function sha256(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function fail(msg) {
  console.error(`[build_evidence] ERROR: ${msg}`);
  process.exit(1);
}

function stripTags(html) {
  return normalizeWhitespace(String(html || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
}

function splitMarkdownSections(md) {
  const lines = md.split(/\r?\n/);
  const h2 = {};
  let current = null;
  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      current = m[1].trim();
      h2[current] = [];
    } else if (current) {
      h2[current].push(line);
    }
  }
  return h2;
}

function parseSkillsTable(lines) {
  const skills = [];
  const rows = lines.filter((l) => l.trim().startsWith("|") && !l.includes("---") && !/\|\s*Skill\s*\|/i.test(l));
  if (rows.length === 0) {
    fail("Skills inventory table could not be parsed from master-profile.md");
  }

  const expandSkillEntry = (rawName, depth, status) => {
    const clean = normalizeWhitespace(rawName);
    if (!clean) return;

    // Handle grouped strings like "textproto, Google3 toolchain (Cider, Piper, CitC, Blaze, Critique)"
    const parenMatch = clean.match(/^([^(]+)\(([^)]+)\)$/);
    if (parenMatch) {
      const head = normalizeWhitespace(parenMatch[1]);
      const inner = parenMatch[2].split(",").map((x) => normalizeWhitespace(x)).filter(Boolean);
      if (/google3/i.test(head)) {
        skills.push({
          name: "Google3",
          aliases: ["google3", "google3 toolchain", ...inner.map((x) => x.toLowerCase())],
          depth,
          status
        });
        for (const sub of inner) {
          skills.push({ name: sub, aliases: [], depth, status });
        }
        return;
      }
      if (/aws\s*ec2/i.test(clean) || /\//.test(head)) {
        // fall through to slash splitter
      }
    }

    // Handle "AWS EC2/ECS/S3" -> individual unconfirmed entries + general AWS unconfirmed
    if (/^AWS\s+EC2\/ECS\/S3$/i.test(clean)) {
      skills.push({ name: "AWS EC2", aliases: ["ec2"], depth, status });
      skills.push({ name: "AWS ECS", aliases: ["ecs"], depth, status });
      skills.push({ name: "AWS S3", aliases: ["s3"], depth, status });
      skills.push({ name: "AWS", aliases: ["amazon web services"], depth, status });
      return;
    }

    // Handle "C#, .NET" or "TypeScript, JavaScript, HTML5, CSS3"
    skills.push({
      name: clean,
      aliases: clean === "Go" ? ["golang"] : clean === ".NET" ? [".net core", "asp.net"] : clean === "C#" ? ["csharp"] : clean === "C++" ? ["cpp"] : [],
      caseSensitiveAliases: clean === "Go" ? ["Go"] : [],
      depth,
      status
    });
  };

  for (const row of rows) {
    const cols = row
      .split("|")
      .slice(1, -1)
      .map((c) => normalizeWhitespace(c));
    if (cols.length < 3) continue;
    const [skillCol, , depthCol] = cols;
    const isAsk = /\[ASK\]/i.test(depthCol) || /\[ASK\]/i.test(skillCol);
    const status = isAsk ? "unconfirmed" : "confirmed";
    const depth = depthCol.replace(/`/g, "").replace(/\[ASK\]/i, "").trim().toLowerCase() || (isAsk ? "ask" : "project");

    // Split top-level commas outside parentheses
    const tokens = [];
    let buf = "";
    let depthParen = 0;
    for (const ch of skillCol) {
      if (ch === "(") depthParen++;
      else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
      if (ch === "," && depthParen === 0) {
        if (buf.trim()) tokens.push(buf.trim());
        buf = "";
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) tokens.push(buf.trim());

    for (const tok of tokens) {
      expandSkillEntry(tok, depth, status);
    }
  }

  // Ensure derived confirmed concepts mentioned across confirmed evidence / standard resume are registered explicitly
  const derivedConfirmed = [
    { name: "LLM Evaluation", aliases: ["llm evaluation", "llm evaluations", "evaluation frameworks", "evals", "model evaluation"], depth: "daily" },
    { name: "Agentic AI Testing", aliases: ["agentic ai testing", "agentic evaluation", "agent-testing", "agent testing", "autonomous browser ai agents", "browser ai agents"], depth: "daily" },
    { name: "AI Safety", aliases: ["ai safety", "responsible ai", "trust and safety", "trust & safety"], depth: "daily" },
    { name: "Synthetic Data Pipelines", aliases: ["synthetic data pipelines", "synthetic data", "synthetic data seeding"], depth: "daily" },
    { name: "Human-in-the-Loop (HITL) Evaluation", aliases: ["human-in-the-loop", "hitl", "human evaluation", "side-by-side", "sxs", "human rating"], depth: "daily" },
    { name: "Prompt Injection Testing", aliases: ["prompt injection testing", "indirect prompt injection", "ipi", "adversarial", "robustness evaluations"], depth: "daily" },
    { name: "Git", aliases: ["git"], depth: "daily" },
    { name: "Gemini", aliases: ["gemini", "gemini models", "gemini fallback"], depth: "daily" }
  ];
  const seenNames = new Set(skills.map((s) => s.name.toLowerCase()));
  for (const dc of derivedConfirmed) {
    if (!seenNames.has(dc.name.toLowerCase())) {
      skills.push({ ...dc, status: "confirmed" });
      seenNames.add(dc.name.toLowerCase());
    }
  }

  // Ensure "GCP", "Linux", and "OpenTelemetry" / "RLHF" / "Vector Databases" are explicitly marked unconfirmed unless confirmed
  const explicitUnconfirmed = [
    { name: "GCP", aliases: ["google cloud platform", "vertex ai"] },
    { name: "Linux", aliases: ["linux"] }
  ];
  for (const uc of explicitUnconfirmed) {
    if (!seenNames.has(uc.name.toLowerCase())) {
      skills.push({ ...uc, depth: "ask", status: "unconfirmed" });
      seenNames.add(uc.name.toLowerCase());
    }
  }

  return skills;
}

function parseBasics(lines, resumeHtmlText) {
  const map = {};
  for (const line of lines) {
    const m = line.match(/^-\s*([^:]+):\s*(.+)$/);
    if (m) map[m[1].trim().toLowerCase()] = m[2].trim();
  }
  const contactHtml = resumeHtmlText.match(/<p class="contact">([\s\S]*?)<\/p>/)?.[1] || "";
  const contactParts = stripTags(contactHtml).split("|").map((s) => s.trim());
  const nameMatch = resumeHtmlText.match(/<h1>([\s\S]*?)<\/h1>/);
  const fullName = nameMatch ? stripTags(nameMatch[1]) : "";
  if (!fullName || !map.location || !map.phone || !map.email) {
    fail("Missing required Basics fields (name, location, phone, or email) in master-profile.md / resume.html");
  }
  const linkedinHtml = contactParts.find((c) => /linkedin\.com/i.test(c)) || "";
  const workAuthLine = map["work authorisation and sponsorship needs"] || map["work authorization and sponsorship needs"] || "";
  const workAuthStatus = /\[ASK\]/i.test(workAuthLine) || !workAuthLine ? "unconfirmed" : "confirmed";
  const isConfirmedH1b = workAuthStatus === "confirmed" && /\bh-?1b\b/i.test(workAuthLine);
  const requiresSponsorship = workAuthStatus === "confirmed" ? /require|sponsor|transfer/i.test(workAuthLine) : null;

  return {
    identity: {
      fullName,
      location: map.location.replace(/\s*\([^)]*\)\s*/g, "").trim(),
      phone: map.phone,
      email: map.email,
      linkedin: linkedinHtml || "linkedin.com/in/raviteja-velanati",
      linkedinStatus: /\[ASK\]/i.test(map.linkedin || "") ? "unconfirmed" : "confirmed",
      undergradCollegeStatus: "unconfirmed"
    },
    workAuthorization: {
      status: workAuthStatus,
      authorizedToWorkInUS: isConfirmedH1b ? true : null,
      requiresSponsorship: isConfirmedH1b ? true : requiresSponsorship,
      currentVisaStatus: isConfirmedH1b ? "H-1B" : null,
      requiresH1BTransfer: Boolean(isConfirmedH1b && /transfer/i.test(workAuthLine)),
      isUSCitizenOrPR: isConfirmedH1b ? false : null
    }
  };
}

function buildNumberRecords(rawText) {
  // Strip deprecated "do not use" remarks before extracting allowed numbers
  const sanitized = String(rawText || "")
    .replace(/LI's\s+"[^"]*900\+[^"]*"[^.;]*[.;]?/gi, "")
    .replace(/Fitbit is extra data[^.;]*[.;]?/gi, "")
    .replace(/Nov 2024 is not used[^.;]*[.;]?/gi, "");

  const isApproxSentence = /approximate|about\s+60%/i.test(sanitized);
  const rawClaims = extractNumericClaims(sanitized);
  const seen = new Set();
  const numbers = [];

  for (const c of rawClaims) {
    // Skip ordinal item labels or pure formatting artifacts
    const key = `${c.value}|${c.unit}|${Boolean(c.hasPlus)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isApprox = isApproxSentence && /\b(about|approximately|roughly|nearly|around)\s+$/i.test(c.prefix);
    numbers.push({
      text: isApprox ? `about ${c.raw}` : c.raw,
      value: c.value,
      unit: c.unit,
      hasPlus: Boolean(c.hasPlus),
      kind: isApprox ? "approximate" : "exact"
    });
  }
  return numbers;
}

function inferOwnership(text, defaultOwnership = "unspecified") {
  const low = String(text || "").toLowerCase();
  if (/ownership:\s*solo\/led|owned\s+(?:it|an\s+"owned|"owned)|designed,\s*built\s+from\s+scratch|created\s+a/i.test(low)) {
    return "solo";
  }
  if (/under\s+structured\s+mentoring|working\s+directly\s+with|worked\s+with/i.test(low)) {
    return "contributed";
  }
  if (/ranked\s+#1|architected|engineered|built|designed|refactored|configured|wrote|resolved/i.test(low)) {
    return defaultOwnership === "contributed" ? "contributed" : "led";
  }
  return defaultOwnership;
}

function parseExperienceAndProjects(expLines, projLines, skills) {
  const registry = buildTechRegistry({ skills });
  const roles = [];
  const evidence = [];
  const personalProjects = [];

  const expText = expLines.join("\n");
  // Split H3 headings inside Experience
  const roleBlocks = expText.split(/^###\s+/m).slice(1);
  if (roleBlocks.length < 3) {
    fail(`Expected at least 3 roles in ## Experience, found ${roleBlocks.length}`);
  }

  for (const block of roleBlocks) {
    const lines = block.split(/\r?\n/);
    const header = lines[0].trim();
    const parts = header.split("|").map((x) => normalizeWhitespace(x));

    if (/^GlobalLogic/i.test(parts[0])) {
      const company = parts[0];
      const location = parts[1];
      const period = normalizePeriod(parts[2]);
      const titleLine = lines.find((l) => /Official internal title/i.test(l));
      const titleMatch = titleLine?.match(/\*\*([^*]+)\*\*/);
      const title = titleMatch ? normalizeWhitespace(titleMatch[1]) : "";
      if (!company || !title || !period) fail("Could not parse GlobalLogic role header/title in master-profile.md");

      const subBlocks = block.split(/^####\s+/m).slice(1);
      if (subBlocks.length !== 3) fail(`Expected 3 GlobalLogic sub-projects, found ${subBlocks.length}`);

      const subProjects = [];
      for (let si = 0; si < subBlocks.length; si++) {
        const sbLines = subBlocks[si].split(/\r?\n/);
        const sbHeader = sbLines[0].trim();
        const sbParts = sbHeader.split("|").map((x) => normalizeWhitespace(x));
        // Strip "Project A: " / "Project B: " / "Project C: " and "(CrowdCompute)" per brief section 4
        const projName = sbParts[0].replace(/^Project\s+[A-C]:\s*/i, "").replace(/\s*\(CrowdCompute\)\s*$/i, "").trim();
        const projPeriod = normalizePeriod(sbParts[1]);
        const projId = ["proj_gl_a", "proj_gl_b", "proj_gl_c"][si];
        subProjects.push({ id: projId, name: projName, period: projPeriod });

        // Collect numbered items inside this sub-project
        let curItem = null;
        const items = [];
        for (const l of sbLines.slice(1)) {
          const nm = l.match(/^(\d+)\.\s+(.*)$/);
          if (nm) {
            if (curItem) items.push(curItem);
            curItem = { num: Number(nm[1]), lines: [nm[2]] };
          } else if (curItem && l.trim()) {
            curItem.lines.push(l.trim());
          }
        }
        if (curItem) items.push(curItem);
        if (items.length === 0) fail(`No numbered evidence items found in GlobalLogic ${projName}`);

        for (const it of items) {
          const cleanBody = it.lines
            .map((x) => x.replace(/`\[ASK:[^\]]*\]`/gi, "").replace(/\[ASK:[^\]]*\]/gi, "").replace(/\*\*/g, "").trim())
            .filter(Boolean)
            .join(" ");
          const tools = findTechMentions(cleanBody, registry)
            .filter((t) => t.status === "confirmed")
            .map((t) => t.canonical);
          evidence.push({
            id: `ev_gl_${["a", "b", "c"][si]}${it.num}`,
            roleId: "role_globallogic",
            projectId: projId,
            text: normalizeWhitespace(cleanBody),
            numbers: buildNumberRecords(cleanBody),
            tools: [...new Set(tools)],
            keywords: extractKeywordsForEvidence(cleanBody),
            ownership: inferOwnership(cleanBody, "led"),
            status: "confirmed"
          });
        }
      }

      roles.push({
        id: "role_globallogic",
        company,
        title,
        location,
        period,
        requiredOnEveryResume: true,
        projects: subProjects
      });
    } else if (/^MassDigi/i.test(parts[0])) {
      const [company, title, rawPeriod, location] = parts;
      if (!company || !title || !rawPeriod) fail("Could not parse MassDigi role in master-profile.md");
      roles.push({
        id: "role_massdigi",
        company,
        title,
        location: location || "Worcester, MA",
        period: normalizePeriod(rawPeriod),
        requiredOnEveryResume: false
      });
      const bullets = lines.slice(1).filter((l) => l.trim().startsWith("- ")).map((l) => l.replace(/^-\s+/, "").trim());
      if (bullets.length === 0) fail("No bullets parsed for MassDigi in master-profile.md");
      bullets.forEach((b, idx) => {
        const tools = findTechMentions(b, registry)
          .filter((t) => t.status === "confirmed")
          .map((t) => t.canonical);
        evidence.push({
          id: `ev_md_${idx + 1}`,
          roleId: "role_massdigi",
          projectId: null,
          text: normalizeWhitespace(b),
          numbers: buildNumberRecords(b),
          tools: [...new Set(tools)],
          keywords: extractKeywordsForEvidence(b),
          ownership: inferOwnership(b, "contributed"),
          status: "confirmed"
        });
      });
    } else if (/^Wipro/i.test(parts[0])) {
      const [company, title, rawPeriod, location] = parts;
      if (!company || !title || !rawPeriod) fail("Could not parse Wipro role in master-profile.md");
      roles.push({
        id: "role_wipro",
        company,
        title,
        location: location || "Hyderabad, India",
        period: normalizePeriod(rawPeriod),
        requiredOnEveryResume: true
      });
      const bullets = lines.slice(1).filter((l) => l.trim().startsWith("- ")).map((l) => l.replace(/^-\s+/, "").trim());
      if (bullets.length === 0) fail("No bullets parsed for Wipro in master-profile.md");
      bullets.forEach((b, idx) => {
        const tools = findTechMentions(b, registry)
          .filter((t) => t.status === "confirmed")
          .map((t) => t.canonical);
        evidence.push({
          id: `ev_wipro_${idx + 1}`,
          roleId: "role_wipro",
          projectId: null,
          text: normalizeWhitespace(b),
          numbers: buildNumberRecords(b),
          tools: [...new Set(tools)],
          keywords: extractKeywordsForEvidence(b),
          ownership: "contributed",
          status: "confirmed"
        });
      });
    }
  }

  // Personal projects
  const projText = projLines.join("\n");
  const projBlocks = projText.split(/^###\s+/m).slice(1);
  if (projBlocks.length < 2) fail(`Expected 2 standalone projects, found ${projBlocks.length}`);
  projBlocks.forEach((pb, pi) => {
    const pLines = pb.split(/\r?\n/);
    const name = normalizeWhitespace(pLines[0]);
    const projId = pi === 0 ? "proj_agentic_eval" : "proj_dev_tooling";
    const bodyBullets = pLines
      .slice(1)
      .filter((l) => l.trim().startsWith("- "))
      .map((l) => l.replace(/^-\s+/, "").trim());
    const askAffiliation = bodyBullets.some((b) => /\[ASK:.*personal project or work/i.test(b) || /\[ASK:.*same question/i.test(b));
    const factLines = bodyBullets.filter((b) => !/^`?\[ASK:/i.test(b));
    const stackLine = factLines[0] || "";
    const tools = findTechMentions(stackLine, registry)
      .filter((t) => t.status === "confirmed")
      .map((t) => t.canonical);

    personalProjects.push({
      id: projId,
      name,
      tools: [...new Set(tools)],
      affiliationStatus: askAffiliation ? "unconfirmed" : "confirmed"
    });

    factLines.slice(1).forEach((fl, fi) => {
      const combined = `${fl} (${stackLine})`;
      const itemTools = findTechMentions(combined, registry)
        .filter((t) => t.status === "confirmed")
        .map((t) => t.canonical);
      evidence.push({
        id: `ev_proj_${pi + 1}_${fi + 1}`,
        roleId: "projects",
        projectId: projId,
        text: normalizeWhitespace(fl),
        numbers: buildNumberRecords(fl),
        tools: [...new Set([...itemTools, ...tools])],
        keywords: extractKeywordsForEvidence(fl),
        ownership: "solo",
        status: "confirmed"
      });
    });
  });

  return { roles, evidence, personalProjects };
}

function extractKeywordsForEvidence(text) {
  const candidates = [
    "sandboxed web apps",
    "browser AI agents",
    "autonomous agents",
    "synthetic data",
    "multi-modal",
    "user personas",
    "cloud services",
    "data integrity",
    "QA",
    "video segmentation",
    "multi-language",
    "telemetry",
    "diagnosis",
    "warm-pool",
    "initialization latency",
    "adversarial evaluation",
    "multi-turn",
    "Gemini",
    "CI/CD",
    "regression",
    "throughput",
    "Side-by-Side",
    "SxS",
    "human-in-the-loop",
    "HITL",
    "prompt injection",
    "deduplication",
    "evidence retrieval",
    "LLM",
    "prompt engineering",
    "NPC",
    "behavior trees",
    "backend services",
    "test cases",
    "silent failures"
  ];
  const low = String(text || "").toLowerCase();
  return candidates.filter((k) => low.includes(k.toLowerCase()));
}

function parseEducation(eduLines) {
  const items = eduLines.filter((l) => l.trim().startsWith("- "));
  if (items.length < 2) fail("Expected 2 education entries in master-profile.md");
  return items.map((line, idx) => {
    const clean = line.replace(/^-\s+/, "").replace(/`?\[ASK:[^\]]*\]`?/gi, "").trim();
    const parts = clean.split(".").map((x) => normalizeWhitespace(x)).filter(Boolean);
    const school = parts[0].split(",")[0].trim();
    const degMatch = clean.match(/\b(M\.S\.|B\.Tech),\s*([^,]+),\s*([A-Za-z]{3}\s+\d{4}\s+to\s+[A-Za-z]{3}\s+\d{4})/i);
    const gpaMatch = clean.match(/GPA\s+(\d\.\d)/i);
    return {
      id: idx === 0 ? "edu_ms" : "edu_bs",
      school,
      degree: degMatch ? `${degMatch[1]}, ${degMatch[2]}` : "",
      period: degMatch ? normalizePeriod(degMatch[3]) : "",
      gpa: gpaMatch ? gpaMatch[1] : ""
    };
  });
}

function parseCertifications(certLines) {
  return certLines
    .filter((l) => l.trim().startsWith("- "))
    .map((l) => normalizeWhitespace(l.replace(/^-\s+/, "")))
    .filter(Boolean);
}

function buildStandardResumeStruct(htmlText, evidence, identity, education, certifications, skills = []) {
  const titleMatch = htmlText.match(/<p class="target">([\s\S]*?)<\/p>/);
  const sumMatch = htmlText.match(/<h2>Summary<\/h2>\s*<p>([\s\S]*?)<\/p>/);
  const skillsSection = htmlText.match(/<h2>Skills<\/h2>([\s\S]*?)<h2>Experience<\/h2>/)?.[1] || "";
  const unconfirmedNames = new Set(
    (skills || [])
      .filter((s) => s.status !== "confirmed")
      .flatMap((s) => [s.name.toLowerCase(), ...(s.aliases || []).map((a) => a.toLowerCase())])
  );
  const skillCats = {};
  for (const m of skillsSection.matchAll(/<p><b>([^:<]+):<\/b>\s*([\s\S]*?)<\/p>/g)) {
    skillCats[m[1].trim()] = stripTags(m[2])
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x && !unconfirmedNames.has(x.toLowerCase()));
  }

  const pickEv = (roleId, projectId, needle) =>
    evidence.filter((e) => e.roleId === roleId && (!projectId || e.projectId === projectId) && e.text.toLowerCase().includes(needle.toLowerCase())).map((e) => e.id);

  const glSection = htmlText.match(/<h2>Experience<\/h2>([\s\S]*?)<h2>Projects<\/h2>/)?.[1] || "";
  const ulMatches = [...glSection.matchAll(/<ul>([\s\S]*?)<\/ul>/g)].map((m) =>
    [...m[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((li) => stripTags(li[1]))
  );
  if (ulMatches.length < 5) fail(`Expected 5 experience bullet lists in standard-resume/resume.html, got ${ulMatches.length}`);

  const mapBullet = (roleId, projectId, text) => {
    let evIds = [];
    if (projectId === "proj_gl_a") {
      if (/13\s+full-stack/i.test(text)) evIds = pickEv(roleId, projectId, "13 full-stack");
      else if (/48\s+multi-modal/i.test(text)) evIds = [...pickEv(roleId, projectId, "48 multi-modal"), ...pickEv(roleId, projectId, "Playwright")];
      else if (/100%/i.test(text)) evIds = pickEv(roleId, projectId, "100% numerical accuracy");
      else if (/40\+/i.test(text)) evIds = pickEv(roleId, projectId, "40+ edge cases");
      else if (/1,800\+/i.test(text)) evIds = pickEv(roleId, projectId, "1,800+");
      else if (/70%/i.test(text)) evIds = pickEv(roleId, projectId, "70%");
    } else if (projectId === "proj_gl_b") {
      if (/2,000\+/i.test(text)) evIds = pickEv(roleId, projectId, "2,000+");
      else if (/19\s+custom/i.test(text)) evIds = pickEv(roleId, projectId, "19 custom");
      else if (/80\+/i.test(text)) evIds = pickEv(roleId, projectId, "80+ multi-stage");
      else if (/Google3/i.test(text)) evIds = pickEv(roleId, projectId, "Google3");
    } else if (projectId === "proj_gl_c") {
      if (/low latency/i.test(text)) evIds = pickEv(roleId, projectId, "low latency");
      else if (/robustness/i.test(text)) evIds = pickEv(roleId, projectId, "robustness evaluations");
      else if (/Promptfoo Analyzer/i.test(text)) evIds = [...pickEv(roleId, projectId, "YAML Editor"), ...pickEv(roleId, projectId, "Promptfoo Analyzer")];
    } else if (roleId === "role_massdigi") {
      evIds = [...pickEv(roleId, null, "NPC"), ...pickEv(roleId, null, "60+ FPS")];
    } else if (roleId === "role_wipro") {
      evIds = pickEv(roleId, null, ".NET stack");
    }
    return { roleId, projectId, text, evidenceIds: [...new Set(evIds)] };
  };

  return {
    targetJobTitle: titleMatch ? stripTags(titleMatch[1]) : "AI Engineer",
    summary: sumMatch ? stripTags(sumMatch[1]) : "",
    skillsCategories: skillCats,
    experience: [
      {
        roleId: "role_globallogic",
        company: "GlobalLogic (Client: Google)",
        title: "Software Developer",
        location: "Santa Clara, CA",
        period: "Oct 2024 - Present",
        subProjects: [
          {
            projectId: "proj_gl_a",
            name: "Responsible AI and Novel AI Testing",
            period: "Nov 2025 - Present",
            bullets: ulMatches[0].map((t) => mapBullet("role_globallogic", "proj_gl_a", t))
          },
          {
            projectId: "proj_gl_b",
            name: "Evaluation Plugins and Data Solutions",
            period: "Aug 2025 - Sep 2026",
            bullets: ulMatches[1].map((t) => mapBullet("role_globallogic", "proj_gl_b", t))
          },
          {
            projectId: "proj_gl_c",
            name: "LLM Serving and Prompt Engineering",
            period: "Oct 2024 - Aug 2025",
            bullets: ulMatches[2].map((t) => mapBullet("role_globallogic", "proj_gl_c", t))
          }
        ]
      },
      {
        roleId: "role_massdigi",
        company: "MassDigi at WPI",
        title: "Game Developer",
        location: "Worcester, MA",
        period: "May 2023 - Aug 2023",
        bullets: ulMatches[3].map((t) => mapBullet("role_massdigi", null, t))
      },
      {
        roleId: "role_wipro",
        company: "Wipro",
        title: "Software Engineering Intern (.NET Full-Stack)",
        location: "Hyderabad, India",
        period: "Mar 2022 - Aug 2022",
        bullets: ulMatches[4].map((t) => mapBullet("role_wipro", null, t))
      }
    ],
    projects: [
      {
        projectId: "proj_agentic_eval",
        name: "Agentic AI Evaluation & Trajectory Analysis Platform",
        stack: "Python, LangGraph, FastAPI, Docker, Kubernetes",
        bullets: [
          {
            roleId: "projects",
            projectId: "proj_agentic_eval",
            text: "Benchmarks LLM and multi-agent behavior on 10K+ test cases daily; automated retry logic and trace analysis eliminated 95%+ of silent failures.",
            evidenceIds: evidence.filter((e) => e.projectId === "proj_agentic_eval").map((e) => e.id)
          }
        ]
      },
      {
        projectId: "proj_dev_tooling",
        name: "AI-Native Developer Tooling & Automated Test Harness",
        stack: "Python, React, FastAPI, AWS Lambda",
        bullets: [
          {
            roleId: "projects",
            projectId: "proj_dev_tooling",
            text: "Translates natural-language specs into CI/CD test workflows, cutting feature-to-production time 40% across 8+ teams.",
            evidenceIds: evidence.filter((e) => e.projectId === "proj_dev_tooling").map((e) => e.id)
          }
        ]
      }
    ],
    education: education.map((e) => ({ id: e.id, school: e.school, degree: e.degree, period: e.period, gpa: e.gpa })),
    certifications,
    identity
  };
}

export function buildEvidence({
  masterProfilePath = fs.existsSync(DEFAULT_MASTER_PROFILE) ? DEFAULT_MASTER_PROFILE : ALT_MASTER_PROFILE,
  resumeHtmlPath = DEFAULT_RESUME_HTML,
  resumePdfPath = DEFAULT_RESUME_PDF,
  outEvidencePath = OUT_EVIDENCE_JSON,
  outPdfPath = OUT_STANDARD_PDF
} = {}) {
  if (!fs.existsSync(masterProfilePath)) fail(`Master profile not found: ${masterProfilePath}`);
  if (!fs.existsSync(resumeHtmlPath)) fail(`Standard resume HTML not found: ${resumeHtmlPath}`);
  if (!fs.existsSync(resumePdfPath)) fail(`Standard resume PDF not found: ${resumePdfPath}`);

  const md = fs.readFileSync(masterProfilePath, "utf8");
  const html = fs.readFileSync(resumeHtmlPath, "utf8");
  const pdfBuf = fs.readFileSync(resumePdfPath);
  const pdfBase64 = pdfBuf.toString("base64");
  const pdfPages = countPdfPages(pdfBase64);
  if (pdfPages !== 1) fail(`Standard resume PDF must be 1 page, got ${pdfPages}`);

  const sections = splitMarkdownSections(md);
  for (const reqSec of ["Basics", "Experience", "Projects (MR; CONFIRMED real)", "Skills inventory", "Education", "Certifications"]) {
    if (!sections[reqSec]) fail(`Required section "## ${reqSec}" missing in ${masterProfilePath}`);
  }

  const { identity, workAuthorization } = parseBasics(sections["Basics"], html);
  const skills = parseSkillsTable(sections["Skills inventory"]);
  const { roles, evidence, personalProjects } = parseExperienceAndProjects(
    sections["Experience"],
    sections["Projects (MR; CONFIRMED real)"],
    skills
  );
  const education = parseEducation(sections["Education"]);
  const certifications = parseCertifications(sections["Certifications"]);
  const standardTailored = buildStandardResumeStruct(html, evidence, identity, education, certifications, skills);

  const pdfSha256 = sha256(pdfBuf);
  const evidenceBank = {
    version: 1,
    sourceSha256: sha256(md),
    identity,
    workAuthorization,
    experienceSummary: {
      totalYearsText: "about 3 years",
      llmEvalYears: 2
    },
    forbiddenTitleTerms: ["Senior", "Sr", "Staff", "Principal", "Lead", "Architect", "Manager", "Director", "VP", "Chief"],
    roles,
    personalProjects,
    evidence,
    skills,
    education,
    certifications,
    standardResume: {
      pdfPath: "shared/standard_resume_verified.pdf",
      sha256: pdfSha256,
      pageCount: pdfPages,
      tailored: standardTailored
    }
  };

  fs.mkdirSync(path.dirname(outPdfPath), { recursive: true });
  fs.copyFileSync(resumePdfPath, outPdfPath);
  fs.writeFileSync(outEvidencePath, JSON.stringify(evidenceBank, null, 2) + "\n", "utf8");

  return {
    outEvidencePath,
    outPdfPath,
    pdfSha256,
    rolesCount: roles.length,
    evidenceCount: evidence.length,
    confirmedSkillsCount: skills.filter((s) => s.status === "confirmed").length,
    unconfirmedSkillsCount: skills.filter((s) => s.status === "unconfirmed").length
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--input");
  const masterProfilePath = idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
  const summary = buildEvidence(masterProfilePath ? { masterProfilePath } : {});
  console.log("✅ Built local evidence bank:", JSON.stringify(summary, null, 2));
}
