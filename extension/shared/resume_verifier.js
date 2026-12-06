// Pure deterministic resume, cover letter, and screening answer verifier.
// Zero network, Chrome, or LLM dependencies.

const PERIOD_DASH_RE = /\s*(?:\u2013|\u2014|--|-|\bto\b)\s*/gi;

export const FORBIDDEN_SENIORITY_RE =
  /\b(senior|sr\.?|staff|principal|lead|distinguished|fellow|architect|director|vp|vice\s+president|head\s+of|chief|manager)\b/i;

export const FORBIDDEN_EXPERIENCE_YEARS_RE =
  /\b(?:3\.5\+?|[4-9](?:\.\d+)?\+?|\d{2,}(?:\.\d+)?\+?)\s*(?:years?|yrs?)\b|\b3\+\s*(?:years?|yrs?)\b|\b(?:over|more\s+than)\s+3\s+(?:years?|yrs?)\b/i;

export const OUTDATED_CLAIMS_RE =
  /\b900\+\s*(?:batches|pipeline\s*tasks|tasks|workflows)\b|\b10\s+cloud\s+services\b|\bten\s+cloud\s+services\b/i;

const SOLO_LEAD_OWNERSHIP_VERBS_RE =
  /^(led|owned|architected|spearheaded|directed|managed|headed|pioneered|founded|designed\s+from\s+scratch|built\s+from\s+scratch)\b/i;

const SOLO_LEAD_PHRASE_RE =
  /\b(architected|spearheaded|owned\s+(?:the|all|end-to-end)|led\s+(?:the|a\s+team|an?\s+effort)|solely\s+(?:built|led|owned|designed)|from\s+scratch)\b/i;

const SCOPE_UPGRADE_RE =
  /\b(company-wide|enterprise-wide|org-wide|organization-wide|p&l|profit\s+and\s+loss|managed\s+a\s+team\s+of|hired\s+\d+|direct\s+reports?)\b/i;

const BANNED_VOICE_TERMS = [
  "leveraged",
  "utilized",
  "spearheaded",
  "delve",
  "pivotal",
  "multifaceted",
  "tapestry",
  "seamless",
  "seamlessly",
  "robust",
  "cutting-edge",
  "results-driven",
  "passionate",
  "dynamic",
  "synergy",
  "demonstrating ability to",
  "showcasing expertise in",
  "spanning"
];

const APPROXIMATION_PREFIX_RE = /\b(about|approximately|roughly|nearly|around)\s+$/i;

// Known tools/technologies dictionary used for explicit word-boundary detection.
// Similar tools are NEVER treated as equivalent (e.g. GCS != GCP, AWS Lambda != AWS/EC2/S3).
const BASE_TECH_ALIASES = [
  { canonical: "Python", aliases: ["python", "python3"] },
  { canonical: "TypeScript", aliases: ["typescript"] },
  { canonical: "JavaScript", aliases: ["javascript", "ecmascript", "es6"] },
  { canonical: "C++", aliases: ["c++", "cpp"] },
  { canonical: "C#", aliases: ["c#", "csharp"] },
  { canonical: "Go", aliases: ["golang"], caseSensitiveAliases: ["Go"] },
  { canonical: "Rust", aliases: ["rust"] },
  { canonical: "Java", aliases: ["java"], excludeFollowing: "script" },
  { canonical: "SQL", aliases: ["sql"] },
  { canonical: "HTML5", aliases: ["html5", "html"] },
  { canonical: "CSS3", aliases: ["css3", "css"] },
  { canonical: "Angular", aliases: ["angular"] },
  { canonical: "React", aliases: ["react", "react.js", "reactjs"] },
  { canonical: "Node.js", aliases: ["node.js", "nodejs"] },
  { canonical: "FastAPI", aliases: ["fastapi"] },
  { canonical: "Django", aliases: ["django"] },
  { canonical: "Flask", aliases: ["flask"] },
  { canonical: ".NET", aliases: [".net", ".net core", "asp.net"] },
  { canonical: "Spring Boot", aliases: ["spring boot"] },
  { canonical: "Next.js", aliases: ["next.js", "nextjs"] },
  { canonical: "Vue.js", aliases: ["vue.js", "vuejs", "vue"] },
  { canonical: "Tailwind CSS", aliases: ["tailwind", "tailwindcss", "tailwind css"] },
  { canonical: "GraphQL", aliases: ["graphql"] },
  { canonical: "gRPC", aliases: ["grpc"] },
  { canonical: "Playwright", aliases: ["playwright"] },
  { canonical: "Puppeteer", aliases: ["puppeteer"] },
  { canonical: "Selenium", aliases: ["selenium"] },
  { canonical: "Google Apps Script", aliases: ["google apps script", "apps script"] },
  { canonical: "textproto", aliases: ["textproto"] },
  { canonical: "Google3", aliases: ["google3", "cider", "piper", "citc", "blaze", "critique"] },
  { canonical: "Google Cloud Storage", aliases: ["google cloud storage", "gcs"] },
  { canonical: "BigQuery", aliases: ["bigquery"] },
  { canonical: "GCP", aliases: ["gcp", "google cloud platform", "vertex ai"] },
  { canonical: "AWS Lambda", aliases: ["aws lambda", "lambda"] },
  { canonical: "AWS EC2", aliases: ["aws ec2", "ec2"] },
  { canonical: "AWS ECS", aliases: ["aws ecs", "ecs"] },
  { canonical: "AWS S3", aliases: ["aws s3", "s3"] },
  { canonical: "AWS", aliases: ["aws", "amazon web services", "bedrock", "sagemaker"], excludeFollowing: "lambda" },
  { canonical: "Azure", aliases: ["azure", "azure openai"] },
  { canonical: "Terraform", aliases: ["terraform"] },
  { canonical: "Jenkins", aliases: ["jenkins"] },
  { canonical: "GitHub Actions", aliases: ["github actions"] },
  { canonical: "CI/CD", aliases: ["ci/cd", "ci and cd", "ci & cd"] },
  { canonical: "Docker", aliases: ["docker"] },
  { canonical: "Kubernetes", aliases: ["kubernetes", "k8s", "gke", "eks"] },
  { canonical: "PyTorch", aliases: ["pytorch"] },
  { canonical: "TensorFlow", aliases: ["tensorflow"] },
  { canonical: "Hugging Face", aliases: ["hugging face", "huggingface"] },
  { canonical: "vLLM", aliases: ["vllm"] },
  // Separate tools: TensorRT and Triton are NVIDIA's, not vLLM. Folding them in made a confirmed
  // TensorRT claim read as an unconfirmed vLLM claim.
  { canonical: "TensorRT", aliases: ["tensorrt"] },
  { canonical: "Triton Inference Server", aliases: ["triton inference server", "triton"] },
  { canonical: "ONNX", aliases: ["onnx", "onnx runtime"] },
  { canonical: "Ray", aliases: ["ray"], caseSensitiveAliases: ["Ray"] },
  { canonical: "CUDA", aliases: ["cuda"] },
  { canonical: "LangGraph", aliases: ["langgraph"] },
  { canonical: "LangChain", aliases: ["langchain"] },
  { canonical: "LlamaIndex", aliases: ["llamaindex"] },
  { canonical: "RAG", aliases: ["rag", "retrieval-augmented", "retrieval augmented"] },
  { canonical: "Vector Databases", aliases: ["vector database", "vector databases", "vector db", "pinecone", "weaviate", "milvus", "faiss", "qdrant", "chromadb"] },
  { canonical: "promptfoo", aliases: ["promptfoo"] },
  { canonical: "YAML", aliases: ["yaml"] },
  { canonical: "MLflow", aliases: ["mlflow", "wandb", "weights & biases"] },
  { canonical: "Autogen", aliases: ["autogen", "crewai"] },
  { canonical: "MCP", aliases: ["model context protocol"], caseSensitiveAliases: ["MCP"] },
  { canonical: "RLHF", aliases: ["rlhf", "sft", "dpo"] },
  { canonical: "OpenTelemetry", aliases: ["opentelemetry", "datadog", "prometheus", "grafana"] },
  { canonical: "PySpark", aliases: ["pyspark", "apache spark"] },
  { canonical: "Kafka", aliases: ["kafka", "kinesis"] },
  { canonical: "Airflow", aliases: ["airflow", "dagster", "prefect", "temporal"] },
  { canonical: "Snowflake", aliases: ["snowflake"] },
  { canonical: "PostgreSQL", aliases: ["postgresql", "postgres", "mysql", "supabase"] },
  { canonical: "Redis", aliases: ["redis"] },
  { canonical: "MongoDB", aliases: ["mongodb", "dynamodb"] },
  { canonical: "Neo4j", aliases: ["neo4j"] },
  { canonical: "Bash", aliases: ["bash", "shell scripting"] },
  { canonical: "Linux administration", aliases: ["linux administration", "linux admin"] },
  { canonical: "Linux", aliases: ["linux"] },
  { canonical: "Unity", aliases: ["unity"] },
  { canonical: "Blockchain", aliases: ["blockchain"] },
  { canonical: "Augmented Reality", aliases: ["augmented reality"] },
  { canonical: "Git", aliases: ["git"], excludeFollowing: "hub" }
];

export function normalizePeriod(period) {
  return String(period || "")
    .replace(PERIOD_DASH_RE, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeWhitespace(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BASE_TOKEN_LIST = [
  ...new Set(
    BASE_TECH_ALIASES.flatMap((b) =>
      [...(b.aliases || []), ...(b.caseSensitiveAliases || [])].map((a) => String(a || "").toLowerCase()).filter(Boolean)
    )
  )
].sort((a, b) => b.length - a.length);
const BASE_PREFILTER_RE = new RegExp(`(${BASE_TOKEN_LIST.map(escapeRegex).join("|")})`, "gi");
const BASE_TOKEN_TO_KEYS = new Map();
for (const tok of BASE_TOKEN_LIST) {
  const keys = [];
  for (const b of BASE_TECH_ALIASES) {
    const all = [...(b.aliases || []), ...(b.caseSensitiveAliases || [])].map((a) => String(a || "").toLowerCase());
    if (all.some((a) => tok.includes(a))) keys.push(b.canonical.toLowerCase());
  }
  BASE_TOKEN_TO_KEYS.set(tok, keys);
}

const WORD_BOUNDARY_RE_CACHE = new Map();

function testWordBoundaryAlias(text, alias, opts = {}) {
  const flags = opts.caseSensitive ? "" : "i";
  const excl = opts.excludeFollowing || "";
  const cacheKey = `${flags}|${excl}|${alias}`;
  let re = WORD_BOUNDARY_RE_CACHE.get(cacheKey);
  if (!re) {
    if (WORD_BOUNDARY_RE_CACHE.size >= 4000) WORD_BOUNDARY_RE_CACHE.clear();
    const escaped = escapeRegex(alias);
    const tail = excl ? `(?![A-Za-z0-9_+#-]|\\s*${excl})` : "(?![A-Za-z0-9_+#-])";
    re = new RegExp(`(?<![A-Za-z0-9_.+#-])${escaped}${tail}`, flags);
    WORD_BOUNDARY_RE_CACHE.set(cacheKey, re);
  }
  return re.test(text);
}

/**
 * Build canonical skill status and alias matchers from the evidence bank.
 */
export function buildTechRegistry(evidenceBank = {}) {
  const skills = Array.isArray(evidenceBank.skills) ? evidenceBank.skills : [];
  const byCanonical = new Map();

  for (const base of BASE_TECH_ALIASES) {
    const key = base.canonical.toLowerCase();
    byCanonical.set(key, {
      canonical: base.canonical,
      aliases: [...(base.aliases || [])],
      caseSensitiveAliases: [...(base.caseSensitiveAliases || [])],
      excludeFollowing: base.excludeFollowing || "",
      status: "unknown",
      _key: key,
      _baseOnly: true
    });
  }

  for (const sk of skills) {
    const name = normalizeWhitespace(sk?.name);
    if (!name) continue;
    const key = name.toLowerCase();
    const prev = byCanonical.get(key);
    const existing = prev || {
      canonical: name,
      aliases: [name.toLowerCase()],
      caseSensitiveAliases: [],
      excludeFollowing: "",
      status: "unknown",
      _key: key,
      _baseOnly: false
    };
    const prevNormalSet = new Set((existing.aliases || []).map((a) => a.toLowerCase()));
    const prevCsSet = new Set(existing.caseSensitiveAliases || []);
    existing.canonical = name;
    existing.status = sk.status || "confirmed";
    const extraAliases = (Array.isArray(sk.aliases) ? sk.aliases : []).map((a) => String(a).toLowerCase().trim()).filter(Boolean);
    const addedNormal = [name.toLowerCase(), ...extraAliases];
    if (existing._baseOnly && addedNormal.some((a) => !prevNormalSet.has(a) && !prevCsSet.has(a) && ![...prevCsSet].some((cs) => cs.toLowerCase() === a))) {
      existing._baseOnly = false;
    }
    existing.aliases = [...new Set([...(existing.aliases || []), ...addedNormal])];
    if (Array.isArray(sk.caseSensitiveAliases)) {
      if (existing._baseOnly && sk.caseSensitiveAliases.some((cs) => !prevCsSet.has(cs))) {
        existing._baseOnly = false;
      }
      existing.caseSensitiveAliases = [...new Set([...(existing.caseSensitiveAliases || []), ...sk.caseSensitiveAliases])];
    }
    byCanonical.set(key, existing);
  }

  // Also register any tools explicitly listed in confirmed evidence as confirmed if not marked unconfirmed
  for (const ev of evidenceBank.evidence || []) {
    if (ev?.status !== "confirmed") continue;
    for (const t of ev.tools || []) {
      const clean = normalizeWhitespace(t);
      if (!clean) continue;
      const key = clean.toLowerCase();
      const entry = byCanonical.get(key);
      if (!entry) {
        byCanonical.set(key, {
          canonical: clean,
          aliases: [key],
          caseSensitiveAliases: [],
          excludeFollowing: "",
          status: "confirmed",
          _key: key,
          _baseOnly: false
        });
      } else if (entry.status === "unknown") {
        entry.status = "confirmed";
      }
    }
  }

  return byCanonical;
}

export function resolveSkillEntry(rawSkill, registry) {
  const clean = normalizeWhitespace(rawSkill);
  if (!clean) return null;
  const low = clean.toLowerCase();
  if (registry.has(low)) return registry.get(low);
  for (const entry of registry.values()) {
    if ((entry.aliases || []).includes(low)) return entry;
    if ((entry.caseSensitiveAliases || []).includes(clean)) return entry;
  }
  // Check substring compound forms like "Google Cloud Storage (GCS)" or "AWS EC2/ECS/S3"
  const matchedEntries = [];
  for (const entry of registry.values()) {
    const hitsNormal = (entry.aliases || []).some((a) =>
      testWordBoundaryAlias(clean, a, { excludeFollowing: entry.excludeFollowing })
    );
    const hitsCs = (entry.caseSensitiveAliases || []).some((a) =>
      testWordBoundaryAlias(clean, a, { caseSensitive: true, excludeFollowing: entry.excludeFollowing })
    );
    if (hitsNormal || hitsCs) matchedEntries.push(entry);
  }
  if (matchedEntries.length === 1) return matchedEntries[0];
  // If compound string hits multiple (e.g. "AWS EC2/S3"), prioritize unconfirmed if any part is unconfirmed
  const unconf = matchedEntries.find((e) => e.status === "unconfirmed");
  if (unconf) return unconf;
  return matchedEntries[0] || null;
}

export function findTechMentions(text, registry) {
  const src = String(text || "");
  if (!src) return [];
  const candidateBaseKeys = new Set();
  BASE_PREFILTER_RE.lastIndex = 0;
  let m;
  while ((m = BASE_PREFILTER_RE.exec(src)) !== null) {
    const tokLow = m[1].toLowerCase();
    const keys = BASE_TOKEN_TO_KEYS.get(tokLow);
    if (keys) {
      for (const k of keys) candidateBaseKeys.add(k);
    }
    const sep = tokLow.search(/[\s/-]/);
    if (sep > 0) BASE_PREFILTER_RE.lastIndex = m.index + sep + 1;
  }
  const found = [];
  for (const entry of registry.values()) {
    if (entry._baseOnly && !candidateBaseKeys.has(entry._key)) continue;
    // Skip short/ambiguous case-sensitive aliases unless matched case-sensitively
    const normalAliases = (entry.aliases || []).filter(
      (a) => !(entry.caseSensitiveAliases || []).some((cs) => cs.toLowerCase() === a.toLowerCase())
    );
    const hitNormal = normalAliases.some((a) =>
      testWordBoundaryAlias(src, a, { excludeFollowing: entry.excludeFollowing })
    );
    const hitCs = (entry.caseSensitiveAliases || []).some((a) =>
      testWordBoundaryAlias(src, a, { caseSensitive: true, excludeFollowing: entry.excludeFollowing })
    );
    if (hitNormal || hitCs) {
      found.push(entry);
    }
  }
  return found;
}

/**
 * Extract numeric claim tokens from a bullet or summary.
 * Excludes non-metric technical identifiers (HTML5, CSS3, Google3, P0, Stage 1/2, 0-to-1, 2D/3D, S3, EC2).
 */
export function extractNumericClaims(text) {
  let cleaned = String(text || "");
  // Strip technical identifiers whose digits are part of a product/format name, not a metric
  cleaned = cleaned
    .replace(/\b(?:HTML5|CSS3|Google3|P0|EC2|S3|2D|3D|Web3|ES6|GPT-\d+(?:\.\d+)?)\b/gi, " ")
    .replace(/\bStage\s+[12]\b/gi, " ")
    .replace(/\b0-to-1\b/gi, " ")
    .replace(/\b(?:two|2)-minute\b/gi, " 2minute ")
    .replace(/\bGPA\s+\d(?:\.\d+)?(?:\/\d(?:\.\d+)?)?\b/gi, " ");

  const claims = [];
  // Match tokens like 2,000+, 10K+, 95%+, 60%, 10x, #1, 3.5+, 13, 48, 2minute
  const re = /(#?\d[\d,]*(?:\.\d+)?\s*[Kk]?\s*%?\s*(?:x|\+|minute)?)(?![A-Za-z0-9])/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const raw = m[1].trim();
    const idx = m.index;
    const prefix = cleaned.slice(Math.max(0, idx - 32), idx);
    const hasHash = raw.startsWith("#");
    const hasPlus = raw.includes("+");
    const isPct = raw.includes("%");
    const isMultiplier = /x$/i.test(raw);
    const isK = /k/i.test(raw);
    const isMinute = /minute$/i.test(raw);
    const numMatch = raw.match(/\d[\d,]*(?:\.\d+)?/);
    if (!numMatch) continue;
    let value = parseFloat(numMatch[0].replace(/,/g, ""));
    if (isK) value *= 1000;
    const unit = hasHash ? "#" : isPct ? "%" : isMultiplier ? "x" : isMinute ? "minute" : "";
    claims.push({
      raw: isMinute ? (text.match(/\b(?:two|2)-minute\b/i)?.[0] || "2-minute") : raw,
      value,
      unit,
      hasPlus,
      prefix
    });
  }
  return claims;
}

function numberMatchesEvidence(claim, evNum) {
  if (!evNum) return false;
  if (typeof evNum.value === "number") {
    if (claim.value !== evNum.value) return false;
    const evUnit = evNum.unit || "";
    if (claim.unit !== evUnit) return false;
    const evPlus = Boolean(evNum.hasPlus || /\+$/.test(String(evNum.text || "")));
    if (Boolean(claim.hasPlus) !== evPlus) return false;
    return true;
  }
  const evNorm = String(evNum.text || "").toLowerCase().replace(/,/g, "").trim();
  const claimNorm = claim.raw.toLowerCase().replace(/,/g, "").trim();
  return evNorm === claimNorm;
}

function resolveRoleForEntry(exp, roles = []) {
  if (exp?.roleId) {
    const byId = roles.find((r) => r.id === exp.roleId);
    if (byId) return byId;
  }
  const compLow = normalizeWhitespace(exp?.company).toLowerCase();
  return roles.find((r) => normalizeWhitespace(r.company).toLowerCase() === compLow) || null;
}

function resolveSubProjectForEntry(sp, roleProjects = []) {
  if (sp?.projectId) {
    const byId = roleProjects.find((p) => p.id === sp.projectId);
    if (byId) return byId;
  }
  const nameLow = normalizeWhitespace(sp?.name).toLowerCase();
  return roleProjects.find((p) => normalizeWhitespace(p.name).toLowerCase() === nameLow) || null;
}

function checkSentenceCopyFromJd(text, jdWordsSet) {
  if (!jdWordsSet || jdWordsSet.size === 0) return null;
  const sentences = String(text || "")
    .split(/[.!?]+/)
    .map((s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim())
    .filter((s) => s.split(" ").length >= 8);
  for (const sent of sentences) {
    if (jdWordsSet.has(sent)) return sent;
  }
  return null;
}

function collectBulletEntries(resume) {
  const entries = [];
  for (let ri = 0; ri < (resume.experience || []).length; ri++) {
    const exp = resume.experience[ri];
    if (Array.isArray(exp.subProjects) && exp.subProjects.length > 0) {
      for (let si = 0; si < exp.subProjects.length; si++) {
        const sp = exp.subProjects[si];
        for (let bi = 0; bi < (sp.bullets || []).length; bi++) {
          entries.push({
            section: "experience",
            roleIndex: ri,
            subProjectIndex: si,
            bulletIndex: bi,
            expectedRoleId: exp.roleId || null,
            expectedProjectId: sp.projectId || null,
            roleObj: exp,
            subProjectObj: sp,
            bullet: sp.bullets[bi]
          });
        }
      }
    } else {
      for (let bi = 0; bi < (exp.bullets || []).length; bi++) {
        entries.push({
          section: "experience",
          roleIndex: ri,
          subProjectIndex: null,
          bulletIndex: bi,
          expectedRoleId: exp.roleId || null,
          expectedProjectId: null,
          roleObj: exp,
          subProjectObj: null,
          bullet: exp.bullets[bi]
        });
      }
    }
  }
  for (let pi = 0; pi < (resume.projects || []).length; pi++) {
    const proj = resume.projects[pi];
    for (let bi = 0; bi < (proj.bullets || []).length; bi++) {
      entries.push({
        section: "projects",
        projectIndex: pi,
        bulletIndex: bi,
        expectedRoleId: "projects",
        expectedProjectId: proj.projectId || null,
        projectObj: proj,
        bullet: proj.bullets[bi]
      });
    }
  }
  return entries;
}

/**
 * Deterministic page count estimator calibrated to pdf_generator.js Letter layout.
 */
export function estimateResumePageCount(resume = {}, evidenceBank = {}) {
  const PAGE_H = 792;
  const TOP_Y = PAGE_H - 30;
  const MIN_Y = 26;
  const CONTENT_W = 612 - 34 * 2;
  const wrapCount = (text, maxW, fontSize, isBold = false) => {
    const clean = normalizeWhitespace(text);
    if (!clean) return 0;
    const factor = isBold ? 0.53 : 0.49;
    const words = clean.split(" ");
    let lines = 1;
    let cur = "";
    for (const w of words) {
      const cand = cur ? `${cur} ${w}` : w;
      if (cand.length * fontSize * factor <= maxW) {
        cur = cand;
      } else {
        if (cur) lines++;
        cur = w;
      }
    }
    return lines;
  };

  let pages = 1;
  let y = TOP_Y;
  const consume = (pts) => {
    if (y - pts < MIN_Y) {
      pages++;
      y = PAGE_H - 32;
    }
    y -= pts;
  };

  // Header
  consume(11.5);
  if (resume.targetJobTitle) consume(10.5);
  consume(7);

  // Summary
  consume(20);
  const sumLines = wrapCount(resume.summary || "", CONTENT_W, 8.3, false);
  for (let i = 0; i < sumLines; i++) consume(9.5);

  // Skills
  consume(20);
  for (const [cat, items] of Object.entries(resume.skillsCategories || {})) {
    const str = `${cat}: ${Array.isArray(items) ? items.join(", ") : items}`;
    const lines = wrapCount(str, CONTENT_W, 8.2, false);
    for (let i = 0; i < lines; i++) consume(9.3);
  }

  // Experience
  consume(20);
  for (const exp of resume.experience || []) {
    consume(10.0);
    if (Array.isArray(exp.subProjects) && exp.subProjects.length > 0) {
      for (const sp of exp.subProjects) {
        consume(9.6);
        for (const b of sp.bullets || []) {
          const txt = typeof b === "string" ? b : b?.text || "";
          const lines = wrapCount(txt, CONTENT_W - 12, 8.2, false);
          for (let i = 0; i < lines; i++) consume(9.2);
        }
        consume(1.5);
      }
    } else {
      for (const b of exp.bullets || []) {
        const txt = typeof b === "string" ? b : b?.text || "";
        const lines = wrapCount(txt, CONTENT_W - 12, 8.2, false);
        for (let i = 0; i < lines; i++) consume(9.2);
      }
    }
    consume(2);
  }

  // Projects
  const projList = resume.projects || [];
  if (projList.length > 0) {
    consume(20);
    for (const pr of projList) {
      consume(9.6);
      for (const b of pr.bullets || []) {
        const txt = typeof b === "string" ? b : b?.text || "";
        const lines = wrapCount(txt, CONTENT_W - 12, 8.1, false);
        for (let i = 0; i < lines; i++) consume(9.1);
      }
      consume(1.8);
    }
  }

  // Education + Certifications
  const edus = resume.education || evidenceBank.education || [];
  if (edus.length > 0) {
    consume(20);
    for (let i = 0; i < edus.length; i++) consume(9.8);
  }
  const certs = resume.certifications || evidenceBank.certifications || [];
  if (certs.length > 0) {
    consume(16);
    const lines = wrapCount(`Certifications: ${certs.join(" | ")}`, CONTENT_W, 8.1, false);
    for (let i = 0; i < lines; i++) consume(9.2);
  }

  return pages;
}

/**
 * Count physical pages inside a base64-encoded PDF generated by pdf_generator or pdflatex.
 */
export function countPdfPages(pdfBase64) {
  if (!pdfBase64 || typeof pdfBase64 !== "string") return 0;
  let ascii = "";
  try {
    ascii = typeof Buffer !== "undefined" ? Buffer.from(pdfBase64, "base64").toString("latin1") : atob(pdfBase64);
  } catch (_) {
    return 0;
  }
  const pagesDictMatch = ascii.match(/\/Type\s*\/Pages\b[^]*?\/Count\s+(\d+)/);
  if (pagesDictMatch) {
    return parseInt(pagesDictMatch[1], 10) || 0;
  }
  const leafPages = ascii.match(/\/Type\s*\/Page\b(?!s)/g);
  return leafPages ? leafPages.length : 0;
}

function verifiedYears(evidenceBank) {
  const years = Number(String(evidenceBank?.experienceSummary?.totalYearsText || "").match(/\d+(?:\.\d+)?/)?.[0]);
  return Number.isFinite(years) ? years : null;
}

// Returns the first years-of-experience claim that goes beyond the verified total.
export function findExcessYearsClaim(text = "", evidenceBank = null) {
  const limit = verifiedYears(evidenceBank);
  if (limit === null) return FORBIDDEN_EXPERIENCE_YEARS_RE.exec(text)?.[0] || null;
  const re = /\b(?:(over|more\s+than)\s+)?(\d+(?:\.\d+)?)\s*(\+)?\s*(?:years?|yrs?)\b/gi;
  for (const match of String(text).matchAll(re)) {
    const value = Number(match[2]);
    if (value > limit || ((match[1] || match[3]) && value >= limit)) return match[0];
  }
  return null;
}

function employerPairs(evidenceBank) {
  return (evidenceBank?.roles || [])
    .map((role) => String(role.company || "").match(/^(.+?)\s*\(Client:\s*(.+?)\)\s*$/i))
    .filter(Boolean)
    .map((match) => ({ employer: match[1].trim(), client: match[2].trim() }));
}

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function checkForbiddenTextClaims(text, location, blockers, opts = {}) {
  const src = String(text || "");
  if (!src) return;
  const excessYears = findExcessYearsClaim(src, opts.evidenceBank);
  if (excessYears) {
    blockers.push({
      code: "forbidden_seniority_or_years_claim",
      message: `Unsupported experience duration claim in ${location}: "${excessYears}"`,
      location
    });
  }
  if (OUTDATED_CLAIMS_RE.test(src)) {
    blockers.push({
      code: "outdated_or_contradicted_claim",
      message: `Outdated or contradicted metric in ${location}: "${src.match(OUTDATED_CLAIMS_RE)[0]}"`,
      location
    });
  }
  if (SCOPE_UPGRADE_RE.test(src)) {
    blockers.push({
      code: "upgraded_scope",
      message: `Scope upgraded beyond evidence in ${location}: "${src.match(SCOPE_UPGRADE_RE)[0]}"`,
      location
    });
  }
  if (opts.checkSeniorityWords && FORBIDDEN_SENIORITY_RE.test(src)) {
    blockers.push({
      code: "forbidden_seniority_or_years_claim",
      message: `Forbidden seniority or level claim in ${location}: "${src.match(FORBIDDEN_SENIORITY_RE)[0]}"`,
      location
    });
  }
  // Never imply a client is the employer ("at Client" without naming the real employer).
  for (const pair of employerPairs(opts.evidenceBank)) {
    if (new RegExp(`\\b(?:at|with)\\s+${escapeRe(pair.client)}\\b`, "i").test(src) && !new RegExp(escapeRe(pair.employer), "i").test(src)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Employer attribution in ${location} implies ${pair.client} instead of ${pair.employer} (Client: ${pair.client}).`,
        location
      });
    }
  }
  const wa = opts.evidenceBank?.workAuthorization;
  if (wa?.status === "confirmed" && /^h-?1b$/i.test(String(wa.currentVisaStatus || ""))) {
    const contradictedWaRe =
      /\b(u\.?s\.?\s*citizen(?:ship)?|permanent\s+resident|green\s+card|f-?1|stem\s+opt|\bopt\b|no\s+sponsorship\s+(?:required|needed)|without\s+(?:visa\s+)?sponsorship)\b/i;
    const matchWa = src.match(contradictedWaRe);
    if (matchWa && !/\b(?:not\s+a\s+|no\s+(?:u\.?s\.?\s*citizen|permanent\s+resident|green\s+card)|require\s+sponsorship)\b/i.test(src)) {
      blockers.push({
        code: "contradicted_work_authorization",
        message: `Claim "${matchWa[0]}" in ${location} contradicts confirmed H-1B visa requiring H-1B transfer sponsorship.`,
        location
      });
    }
  }
}

function checkVoiceWarnings(text, location, warnings, jdSentencesSet) {
  const src = String(text || "");
  if (!src) return;
  for (const term of BANNED_VOICE_TERMS) {
    const re = new RegExp(`\\b${escapeRegex(term)}\\b`, "i");
    if (re.test(src)) {
      warnings.push({
        code: "banned_voice_term",
        message: `Banned voice term "${term}" in ${location}`,
        location
      });
    }
  }
  if (/\u2014/.test(src)) {
    warnings.push({ code: "em_dash", message: `Em dash used in ${location}`, location });
  }
  if (/\b[A-Za-z]+\/[A-Za-z]+\b/.test(src.replace(/\b(?:CI\/CD|A\/B)\b/gi, ""))) {
    warnings.push({ code: "slash_joined_words", message: `Slash-joined words in ${location}`, location });
  }
  const copied = checkSentenceCopyFromJd(src, jdSentencesSet);
  if (copied) {
    warnings.push({ code: "copied_jd_sentence", message: `Copied JD sentence in ${location}`, location });
  }
}

/**
 * Verify a tailored resume object against the candidate's evidence bank.
 * Returns { passed, blockers, warnings, repairs }.
 */
export function verifyTailoredResume(resume, evidenceBank, options = {}) {
  const blockers = [];
  const warnings = [];
  const repairs = [];

  if (!resume || typeof resume !== "object" || !evidenceBank || typeof evidenceBank !== "object") {
    blockers.push({ code: "invalid_schema", message: "Resume or evidence bank missing.", location: "root" });
    return { passed: false, blockers, warnings, repairs };
  }

  if (
    !normalizeWhitespace(resume.targetJobTitle) ||
    !normalizeWhitespace(resume.summary) ||
    !resume.skillsCategories ||
    typeof resume.skillsCategories !== "object" ||
    !Array.isArray(resume.experience) ||
    resume.experience.length === 0
  ) {
    blockers.push({
      code: "invalid_schema",
      message: "Resume JSON missing required top-level fields (targetJobTitle, summary, skillsCategories, experience).",
      location: "root"
    });
    return { passed: false, blockers, warnings, repairs };
  }

  const registry = buildTechRegistry(evidenceBank);
  const evidenceById = new Map((evidenceBank.evidence || []).map((e) => [e.id, e]));
  const roles = evidenceBank.roles || [];
  const personalProjects = evidenceBank.personalProjects || [];

  const jdSentencesSet = new Set(
    String(options.jobDescription || "")
      .split(/[.!?\n]+/)
      .map((s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim())
      .filter((s) => s.split(" ").length >= 8)
  );

  // 1. Identity checks (if identity block is included on resume)
  if (resume.identity && evidenceBank.identity) {
    const idCheckFields = ["fullName", "email", "phone", "location", "linkedin"];
    for (const fld of idCheckFields) {
      if (resume.identity[fld] !== undefined && evidenceBank.identity[fld] !== undefined) {
        const got = normalizeWhitespace(resume.identity[fld]).replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
        const exp = normalizeWhitespace(evidenceBank.identity[fld]).replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
        if (got !== exp) {
          blockers.push({
            code: "identity_or_role_fact_mismatch",
            message: `Identity field "${fld}" mismatch: got "${resume.identity[fld]}", expected "${evidenceBank.identity[fld]}"`,
            location: `identity.${fld}`
          });
        }
      }
    }
  }

  // 2. Target job title level check
  const titleStr = normalizeWhitespace(resume.targetJobTitle);
  if (FORBIDDEN_SENIORITY_RE.test(titleStr)) {
    blockers.push({
      code: "unsupported_target_title_level",
      message: `Target job title "${titleStr}" claims seniority/level not supported by evidence.`,
      location: "targetJobTitle"
    });
  }
  const forbiddenTitleTerms = Array.isArray(evidenceBank.forbiddenTitleTerms) ? evidenceBank.forbiddenTitleTerms : [];
  for (const term of forbiddenTitleTerms) {
    if (new RegExp(`\\b${escapeRegex(term)}\\b`, "i").test(titleStr)) {
      blockers.push({
        code: "unsupported_target_title_level",
        message: `Target job title "${titleStr}" contains unsupported term "${term}".`,
        location: "targetJobTitle"
      });
    }
  }

  // 3. Summary checks
  const summary = normalizeWhitespace(resume.summary);
  checkForbiddenTextClaims(summary, "summary", blockers, { checkSeniorityWords: true, evidenceBank });
  checkVoiceWarnings(summary, "summary", warnings, jdSentencesSet);
  if (/\b(I|my|me)\b/.test(summary)) {
    warnings.push({ code: "first_person_in_summary", message: "Summary contains first-person pronoun.", location: "summary" });
  }
  const summaryWordCount = summary.split(/\s+/).filter(Boolean).length;
  if (summaryWordCount > 75) {
    warnings.push({
      code: "summary_too_long",
      message: `Summary is ${summaryWordCount} words (limit ~75).`,
      location: "summary"
    });
  }

  // Check numbers and tools inside summary
  const allConfirmedNums = (evidenceBank.evidence || [])
    .filter((e) => e.status === "confirmed")
    .flatMap((e) => (e.numbers || []).map((n) => ({ ...n, evidenceId: e.id })));
  for (const claim of extractNumericClaims(summary)) {
    // Allow "about 3" (years of experience) and "2" (years in LLM evaluation)
    const isAbout3Years = claim.value === 3 && !claim.unit && !claim.hasPlus && APPROXIMATION_PREFIX_RE.test(claim.prefix);
    const isTwoYearsEval = claim.value === 2 && !claim.unit && !claim.hasPlus;
    if (isAbout3Years || isTwoYearsEval) continue;
    const matched = allConfirmedNums.filter((n) => numberMatchesEvidence(claim, n));
    if (matched.length === 0) {
      blockers.push({
        code: "unverified_number",
        message: `Unverified number "${claim.raw}" in summary.`,
        location: "summary"
      });
    } else if (matched.every((n) => n.kind === "approximate") && !APPROXIMATION_PREFIX_RE.test(claim.prefix)) {
      blockers.push({
        code: "approximate_number_written_as_exact",
        message: `Approximate number "${claim.raw}" in summary must retain an approximation qualifier (e.g. "about").`,
        location: "summary"
      });
    }
  }
  for (const tech of findTechMentions(summary, registry)) {
    if (tech.status !== "confirmed") {
      blockers.push({
        code: tech.status === "unconfirmed" ? "unconfirmed_skill" : "unsupported_tool_in_summary",
        message: `Summary mentions ${tech.status} skill/tool "${tech.canonical}".`,
        location: "summary"
      });
    }
  }

  // 4. Skills section checks
  const skillMentionsCount = new Map();
  for (const [catName, items] of Object.entries(resume.skillsCategories || {})) {
    const arr = Array.isArray(items) ? items : String(items || "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const rawSk of arr) {
      const resolved = resolveSkillEntry(rawSk, registry);
      if (!resolved || resolved.status !== "confirmed") {
        const isUnconfirmed = resolved?.status === "unconfirmed";
        blockers.push({
          code: isUnconfirmed ? "unconfirmed_skill" : "unsupported_skill",
          message: `Skill "${rawSk}" in "${catName}" is ${isUnconfirmed ? "unconfirmed ([ASK])" : "absent from confirmed skills"}.`,
          location: `skillsCategories.${catName}`,
          item: rawSk
        });
        repairs.push({ type: "remove_skill", category: catName, skill: rawSk });
      } else {
        skillMentionsCount.set(resolved.canonical, (skillMentionsCount.get(resolved.canonical) || 0) + 1);
      }
    }
  }

  // 5. Experience role checks + required roles
  const seenRoleIds = new Set();
  for (let ri = 0; ri < resume.experience.length; ri++) {
    const exp = resume.experience[ri];
    const loc = `experience[${ri}]`;
    const role = resolveRoleForEntry(exp, roles);
    if (!role) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Unknown employer/role "${exp.company || ""} / ${exp.title || ""}" at ${loc}.`,
        location: loc
      });
      continue;
    }
    seenRoleIds.add(role.id);

    if (normalizeWhitespace(exp.company) !== normalizeWhitespace(role.company)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Company mismatch at ${loc}: got "${exp.company}", expected "${role.company}".`,
        location: `${loc}.company`
      });
    }
    if (normalizeWhitespace(exp.title) !== normalizeWhitespace(role.title)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Title mismatch at ${loc}: got "${exp.title}", expected "${role.title}".`,
        location: `${loc}.title`
      });
    }
    if (normalizePeriod(exp.period) !== normalizePeriod(role.period)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Date period mismatch at ${loc}: got "${exp.period}", expected "${role.period}".`,
        location: `${loc}.period`
      });
    }
    if (role.location && exp.location && normalizeWhitespace(exp.location) !== normalizeWhitespace(role.location)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Location mismatch at ${loc}: got "${exp.location}", expected "${role.location}".`,
        location: `${loc}.location`
      });
    }

    if (Array.isArray(role.projects) && role.projects.length > 0) {
      if (!Array.isArray(exp.subProjects) || exp.subProjects.length === 0) {
        blockers.push({
          code: "identity_or_role_fact_mismatch",
          message: `Role "${role.company}" must present work under its dated projects.`,
          location: `${loc}.subProjects`
        });
      } else {
        for (let si = 0; si < exp.subProjects.length; si++) {
          const sp = exp.subProjects[si];
          const spLoc = `${loc}.subProjects[${si}]`;
          const refProj = resolveSubProjectForEntry(sp, role.projects);
          if (!refProj) {
            blockers.push({
              code: "identity_or_role_fact_mismatch",
              message: `Unknown project "${sp.name || ""}" under "${role.company}".`,
              location: spLoc
            });
            continue;
          }
          if (normalizeWhitespace(sp.name) !== normalizeWhitespace(refProj.name)) {
            blockers.push({
              code: "identity_or_role_fact_mismatch",
              message: `Project name mismatch at ${spLoc}: got "${sp.name}", expected "${refProj.name}".`,
              location: `${spLoc}.name`
            });
          }
          if (normalizePeriod(sp.period) !== normalizePeriod(refProj.period)) {
            blockers.push({
              code: "identity_or_role_fact_mismatch",
              message: `Project date mismatch at ${spLoc}: got "${sp.period}", expected "${refProj.period}".`,
              location: `${spLoc}.period`
            });
          }
          if (FORBIDDEN_SENIORITY_RE.test(sp.name || "")) {
            blockers.push({
              code: "forbidden_seniority_or_years_claim",
              message: `Project name "${sp.name}" contains forbidden seniority claim.`,
              location: `${spLoc}.name`
            });
          }
        }
      }
      if (Array.isArray(exp.bullets) && exp.bullets.length > 0) {
        blockers.push({
          code: "identity_or_role_fact_mismatch",
          message: `Role "${role.company}" has flat bullets outside dated subProjects.`,
          location: `${loc}.bullets`
        });
      }
    } else if (!Array.isArray(exp.bullets) || exp.bullets.length === 0) {
      blockers.push({
        code: "missing_role_bullets",
        message: `Role "${role.company}" must include at least one bullet.`,
        location: `${loc}.bullets`
      });
    }
  }

  for (const role of roles) {
    if ((role.requiredOnEveryResume || options.requireAllRoles) && !seenRoleIds.has(role.id)) {
      blockers.push({
        code: "missing_required_role",
        message: `Required role "${role.company}" (${role.title}) is missing.`,
        location: "experience"
      });
    }
  }

  // 6. Personal Projects section checks
  for (let pi = 0; pi < (resume.projects || []).length; pi++) {
    const pr = resume.projects[pi];
    const pLoc = `projects[${pi}]`;
    const refPr = personalProjects.find(
      (p) =>
        (pr.projectId && p.id === pr.projectId) ||
        normalizeWhitespace(p.name).toLowerCase() === normalizeWhitespace(pr.name).toLowerCase()
    );
    if (!refPr) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Unknown project "${pr.name || ""}" in projects section.`,
        location: pLoc
      });
      continue;
    }
    if (normalizeWhitespace(pr.name) !== normalizeWhitespace(refPr.name)) {
      blockers.push({
        code: "identity_or_role_fact_mismatch",
        message: `Project name mismatch at ${pLoc}: got "${pr.name}", expected "${refPr.name}".`,
        location: `${pLoc}.name`
      });
    }
    if (pr.stack) {
      for (const rawTool of String(pr.stack).split(",").map((x) => x.trim()).filter(Boolean)) {
        const resolved = resolveSkillEntry(rawTool, registry);
        const allowedTools = (refPr.tools || []).map((t) => t.toLowerCase());
        const resolvedCanon = resolved?.canonical?.toLowerCase();
        const isAllowedInProj =
          resolved &&
          resolved.status === "confirmed" &&
          (allowedTools.includes(resolvedCanon) || allowedTools.includes(rawTool.toLowerCase()));
        if (!isAllowedInProj) {
          blockers.push({
            code: resolved?.status === "unconfirmed" ? "unconfirmed_skill" : "unsupported_tool_in_bullet",
            message: `Project stack tool "${rawTool}" on "${pr.name}" is not supported by that project's evidence.`,
            location: `${pLoc}.stack`,
            item: rawTool
          });
        }
      }
    }
    // A project confirmed as personal is held to the same rule as an unconfirmed one:
    // it must never be presented as employer or client work.
    if (refPr.affiliationStatus === "unconfirmed" || refPr.affiliation === "personal") {
      const prText = [pr.name, pr.stack, ...(pr.bullets || []).map((b) => (typeof b === "string" ? b : b?.text || ""))].join(" ");
      const employerNames = (evidenceBank?.roles || []).flatMap((role) => String(role.company || "").split(/\s*\(Client:\s*|\)/i)).map((name) => name.trim()).filter((name) => name.length > 1);
      const affiliationRe = new RegExp(`\\b(${[...employerNames.map(escapeRe), "at work", "work project"].join("|")})\\b`, "i");
      if (affiliationRe.test(prText)) {
        blockers.push({
          code: "unconfirmed_project_affiliation",
          message: `Project "${pr.name}" affiliation is unconfirmed and may not imply work for an employer or client.`,
          location: pLoc
        });
      }
    }
  }

  // 7. Education & Certifications checks
  if (Array.isArray(resume.education) && Array.isArray(evidenceBank.education)) {
    for (let ei = 0; ei < resume.education.length; ei++) {
      const edu = resume.education[ei];
      const match = evidenceBank.education.find((e) => e.id === edu.id || normalizeWhitespace(e.school) === normalizeWhitespace(edu.school));
      if (!match) {
        blockers.push({
          code: "identity_or_role_fact_mismatch",
          message: `Education entry "${edu.school || ""}" does not match evidence bank.`,
          location: `education[${ei}]`
        });
        continue;
      }
      if (
        normalizeWhitespace(edu.school) !== normalizeWhitespace(match.school) ||
        (edu.degree && normalizeWhitespace(edu.degree) !== normalizeWhitespace(match.degree)) ||
        (edu.period && normalizePeriod(edu.period) !== normalizePeriod(match.period)) ||
        (edu.gpa && String(edu.gpa) !== String(match.gpa))
      ) {
        blockers.push({
          code: "identity_or_role_fact_mismatch",
          message: `Education details for "${match.school}" differ from evidence bank.`,
          location: `education[${ei}]`
        });
      }
    }
  }

  if (Array.isArray(resume.certifications) && Array.isArray(evidenceBank.certifications)) {
    const allowedCerts = new Set(evidenceBank.certifications.map((c) => normalizeWhitespace(c).toLowerCase()));
    for (const cert of resume.certifications) {
      if (!allowedCerts.has(normalizeWhitespace(cert).toLowerCase())) {
        blockers.push({
          code: "identity_or_role_fact_mismatch",
          message: `Certification "${cert}" is absent from evidence bank.`,
          location: "certifications"
        });
      }
    }
  }

  // 8. Per-bullet evidence, numbers, tools, ownership, and voice audit
  const openingVerbsByRole = new Map();
  const bulletEntries = collectBulletEntries(resume);

  for (const entry of bulletEntries) {
    const bLoc =
      entry.section === "projects"
        ? `projects[${entry.projectIndex}].bullets[${entry.bulletIndex}]`
        : entry.subProjectIndex !== null
        ? `experience[${entry.roleIndex}].subProjects[${entry.subProjectIndex}].bullets[${entry.bulletIndex}]`
        : `experience[${entry.roleIndex}].bullets[${entry.bulletIndex}]`;

    const bulletObj = entry.bullet;
    const text = normalizeWhitespace(typeof bulletObj === "string" ? bulletObj : bulletObj?.text);
    if (!text) {
      blockers.push({ code: "invalid_schema", message: `Empty bullet at ${bLoc}.`, location: bLoc });
      continue;
    }

    const evIds = typeof bulletObj === "object" && Array.isArray(bulletObj?.evidenceIds) ? bulletObj.evidenceIds : [];
    if (evIds.length === 0) {
      blockers.push({
        code: "invalid_evidence_id",
        message: `Bullet at ${bLoc} has no evidenceIds.`,
        location: bLoc
      });
      continue;
    }

    const citedEvidence = [];
    let allIdsValid = true;
    const expectedRole = entry.roleObj ? resolveRoleForEntry(entry.roleObj, roles) : null;
    const expectedRoleId = expectedRole?.id || entry.expectedRoleId;

    for (const evId of evIds) {
      const ev = evidenceById.get(evId);
      if (!ev) {
        blockers.push({
          code: "invalid_evidence_id",
          message: `Bullet at ${bLoc} cites unknown evidence ID "${evId}".`,
          location: bLoc
        });
        allIdsValid = false;
        continue;
      }
      if (ev.status !== "confirmed") {
        blockers.push({
          code: "unconfirmed_evidence",
          message: `Bullet at ${bLoc} cites unconfirmed evidence "${evId}".`,
          location: bLoc
        });
        allIdsValid = false;
        continue;
      }
      if (expectedRoleId && ev.roleId !== expectedRoleId) {
        blockers.push({
          code: "wrong_role_evidence",
          message: `Bullet at ${bLoc} (role "${expectedRoleId}") cites evidence "${evId}" from role "${ev.roleId}".`,
          location: bLoc
        });
        allIdsValid = false;
        continue;
      }
      if (entry.expectedProjectId && ev.projectId && ev.projectId !== entry.expectedProjectId) {
        blockers.push({
          code: "wrong_role_evidence",
          message: `Bullet at ${bLoc} (project "${entry.expectedProjectId}") cites evidence "${evId}" from project "${ev.projectId}".`,
          location: bLoc
        });
        allIdsValid = false;
        continue;
      }
      citedEvidence.push(ev);
    }

    if (!allIdsValid || citedEvidence.length === 0) continue;

    // Forbidden text / seniority / scope checks inside bullet
    checkForbiddenTextClaims(text, bLoc, blockers, { checkSeniorityWords: false, evidenceBank });
    if (/\b(?:Senior|Staff|Principal)\s+(?:AI|Software|Engineer|Developer|Architect)/i.test(text)) {
      blockers.push({
        code: "forbidden_seniority_or_years_claim",
        message: `Bullet at ${bLoc} claims a forbidden Senior/Staff/Principal title.`,
        location: bLoc
      });
    }

    // Number check against union of cited evidence numbers
    const allowedNumbers = citedEvidence.flatMap((e) => e.numbers || []);
    for (const claim of extractNumericClaims(text)) {
      const matched = allowedNumbers.filter((n) => numberMatchesEvidence(claim, n));
      if (matched.length === 0) {
        blockers.push({
          code: "unverified_number",
          message: `Number "${claim.raw}" at ${bLoc} is absent from or differs from cited evidence [${evIds.join(", ")}].`,
          location: bLoc
        });
      } else if (matched.every((n) => n.kind === "approximate") && !APPROXIMATION_PREFIX_RE.test(claim.prefix)) {
        blockers.push({
          code: "approximate_number_written_as_exact",
          message: `Approximate number "${claim.raw}" at ${bLoc} must be qualified (e.g. "about ${claim.raw}").`,
          location: bLoc
        });
      }
    }

    // Tool / skill check against cited evidence + confirmed status
    const allowedToolNames = new Set(
      citedEvidence.flatMap((e) => [...(e.tools || []), ...(e.keywords || [])]).map((t) => String(t).toLowerCase())
    );
    const mentionedTools = findTechMentions(text, registry);
    for (const toolEntry of mentionedTools) {
      if (toolEntry.status === "unconfirmed") {
        blockers.push({
          code: "unconfirmed_skill",
          message: `Unconfirmed skill "${toolEntry.canonical}" mentioned at ${bLoc}.`,
          location: bLoc
        });
        continue;
      }
      if (toolEntry.status !== "confirmed") {
        blockers.push({
          code: "unsupported_tool_in_bullet",
          message: `Unsupported tool "${toolEntry.canonical}" mentioned at ${bLoc}.`,
          location: bLoc
        });
        continue;
      }
      const toolTerms = [toolEntry.canonical.toLowerCase(), ...(toolEntry.aliases || [])];
      if (!toolTerms.some((t) => allowedToolNames.has(t))) {
        blockers.push({
          code: "unsupported_tool_in_bullet",
          message: `Tool "${toolEntry.canonical}" at ${bLoc} is absent from cited evidence [${evIds.join(", ")}].`,
          location: bLoc
        });
      }
      skillMentionsCount.set(toolEntry.canonical, (skillMentionsCount.get(toolEntry.canonical) || 0) + 1);
    }

    // Ownership check: contributed-only evidence cannot use solo/led verbs
    const allContributed = citedEvidence.every((e) => e.ownership === "contributed");
    if (allContributed && (SOLO_LEAD_OWNERSHIP_VERBS_RE.test(text) || SOLO_LEAD_PHRASE_RE.test(text))) {
      blockers.push({
        code: "overstated_ownership",
        message: `Overstated ownership at ${bLoc}: "contributed" evidence cannot use solo/leadership verbs.`,
        location: bLoc
      });
    }

    // Voice & formatting warnings
    checkVoiceWarnings(text, bLoc, warnings, jdSentencesSet);
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length < 15 || words.length > 30) {
      warnings.push({
        code: "bullet_length",
        message: `Bullet at ${bLoc} has ${words.length} words (target 15-30).`,
        location: bLoc
      });
    }
    const openVerb = (words[0] || "").replace(/[^A-Za-z-]/g, "").toLowerCase();
    const roleGroupKey = expectedRoleId || entry.section;
    if (!openingVerbsByRole.has(roleGroupKey)) openingVerbsByRole.set(roleGroupKey, new Set());
    const usedSet = openingVerbsByRole.get(roleGroupKey);
    if (openVerb && usedSet.has(openVerb)) {
      warnings.push({
        code: "repeated_opening_verb",
        message: `Repeated opening verb "${openVerb}" in ${roleGroupKey} at ${bLoc}.`,
        location: bLoc
      });
    }
    if (openVerb) usedSet.add(openVerb);
  }

  for (const [techName, count] of skillMentionsCount.entries()) {
    if (count > 5) {
      warnings.push({
        code: "keyword_stuffing",
        message: `Keyword "${techName}" appears ${count} times across the resume (> 5).`,
        location: "resume"
      });
    }
  }

  // 9. One-page check (estimator + optional compiled PDF page count)
  const estimatedPages = estimateResumePageCount(resume, evidenceBank);
  if (estimatedPages !== 1) {
    blockers.push({
      code: "page_count_exceeded",
      message: `Estimated resume page count is ${estimatedPages} (must be exactly 1 page).`,
      location: "layout"
    });
  }
  if (options.pdfBase64) {
    const pdfPages = countPdfPages(options.pdfBase64);
    if (pdfPages !== 1) {
      blockers.push({
        code: "page_count_exceeded",
        message: `Compiled PDF page count is ${pdfPages} (must be exactly 1 page).`,
        location: "pdf"
      });
    }
  }

  return {
    passed: blockers.length === 0,
    blockers,
    warnings,
    repairs
  };
}

/**
 * Verify a tailored cover letter against the evidence bank.
 */
export function verifyCoverLetter(coverLetterPayload, evidenceBank, options = {}) {
  const blockers = [];
  const warnings = [];
  const repairs = [];

  const text =
    typeof coverLetterPayload === "string"
      ? coverLetterPayload
      : normalizeWhitespace(coverLetterPayload?.text || coverLetterPayload?.coverLetter || "");

  if (!text || text.length < 80) {
    blockers.push({
      code: "invalid_schema",
      message: "Cover letter text is missing or too short.",
      location: "coverLetter"
    });
    return { passed: false, blockers, warnings, repairs };
  }

  const registry = buildTechRegistry(evidenceBank);
  const evidenceById = new Map((evidenceBank.evidence || []).map((e) => [e.id, e]));
  const evidenceIds = Array.isArray(coverLetterPayload?.evidenceIds) ? coverLetterPayload.evidenceIds : [];

  if (typeof coverLetterPayload === "object" && evidenceIds.length === 0) {
    blockers.push({
      code: "invalid_evidence_id",
      message: "Cover letter must cite evidenceIds from the evidence bank.",
      location: "coverLetter"
    });
  }

  const citedEvidence = [];
  for (const evId of evidenceIds) {
    const ev = evidenceById.get(evId);
    if (!ev || ev.status !== "confirmed") {
      blockers.push({
        code: "invalid_evidence_id",
        message: `Cover letter cites invalid or unconfirmed evidence ID "${evId}".`,
        location: "coverLetter"
      });
    } else {
      citedEvidence.push(ev);
    }
  }

  checkForbiddenTextClaims(text, "coverLetter", blockers, { checkSeniorityWords: true, evidenceBank });
  checkVoiceWarnings(text, "coverLetter", warnings, new Set());

  for (const tech of findTechMentions(text, registry)) {
    if (tech.status !== "confirmed") {
      blockers.push({
        code: tech.status === "unconfirmed" ? "unconfirmed_skill" : "unsupported_tool_in_cover_letter",
        message: `Cover letter mentions ${tech.status} skill/tool "${tech.canonical}".`,
        location: "coverLetter"
      });
    }
  }

  const allowedNums =
    citedEvidence.length > 0
      ? citedEvidence.flatMap((e) => e.numbers || [])
      : (evidenceBank.evidence || []).filter((e) => e.status === "confirmed").flatMap((e) => e.numbers || []);

  for (const claim of extractNumericClaims(text)) {
    const isAbout3 = claim.value === 3 && !claim.unit && !claim.hasPlus && APPROXIMATION_PREFIX_RE.test(claim.prefix);
    const isTwo = claim.value === 2 && !claim.unit && !claim.hasPlus;
    if (isAbout3 || isTwo) continue;
    const matched = allowedNums.filter((n) => numberMatchesEvidence(claim, n));
    if (matched.length === 0) {
      blockers.push({
        code: "unverified_number",
        message: `Unverified number "${claim.raw}" in cover letter.`,
        location: "coverLetter"
      });
    } else if (matched.every((n) => n.kind === "approximate") && !APPROXIMATION_PREFIX_RE.test(claim.prefix)) {
      blockers.push({
        code: "approximate_number_written_as_exact",
        message: `Approximate number "${claim.raw}" in cover letter must keep approximation wording.`,
        location: "coverLetter"
      });
    }
  }

  // Check work authorization mentions if unconfirmed
  if (
    evidenceBank.workAuthorization?.status !== "confirmed" &&
    /\b(citizen|permanent\s+resident|h-?1b|opt|require\s+sponsorship|authorized\s+to\s+work)\b/i.test(text)
  ) {
    blockers.push({
      code: "work_authorization_unconfirmed",
      message: "Cover letter mentions work authorization/visa status while it is unconfirmed.",
      location: "coverLetter"
    });
  }

  return {
    passed: blockers.length === 0,
    blockers,
    warnings,
    repairs
  };
}

/**
 * Single shared classifier for work authorization, sponsorship, visa status, citizenship,
 * and employer-restriction screening questions across QA generation, verification, and form autofill.
 */
export function detectJobCountry(locationText = "", questionText = "", citizenship = "") {
  const q = String(questionText || "").toLowerCase();
  if (/\b(?:in|for|within)\s+the\s+(?:u\.?s\.?a?\.?|united\s+states(?:\s+of\s+america)?)\b|\bu\.?s\.?\s+work\s+authori[sz]/i.test(q)) {
    return "us";
  }
  const citLow = String(citizenship || "").trim().toLowerCase();
  if (
    citLow &&
    (new RegExp(`\\b(?:in|based\\s+in|relocate\\s+to)\\s+${escapeRegex(citLow)}\\b`, "i").test(q) ||
      (citLow === "india" && /\b(?:in|based\s+in|relocate\s+to)\s+(?:india|bengaluru|bangalore|hyderabad|mumbai|pune|chennai)\b/i.test(q)))
  ) {
    return "citizenship";
  }
  if (
    /\b(?:in|based\s+in|relocate\s+to|living\s+in)\s+(?:china|beijing|shanghai|shenzhen|warsaw|poland|london|england|the\s+uk|united\s+kingdom|costa\s+rica|paris|france|stockholm|sweden|barcelona|spain|madrid|kitchener|canada|toronto|vancouver|montreal|germany|berlin|munich|ireland|dublin|netherlands|amsterdam|switzerland|zurich|singapore|japan|tokyo|australia|sydney|israel|tel\s+aviv)\b/i.test(
      q
    )
  ) {
    return "other_foreign";
  }
  const loc = String(locationText || "").trim();
  if (!loc) return "unknown";
  const locLow = loc.toLowerCase();
  const hasUsLoc =
    /\b(united\s+states|u\.?s\.?a?\.?|us,\s*remote|remote\s*[-,]\s*us|san\s+francisco|palo\s+alto|foster\s+city|menlo\s+park|mountain\s+view|sunnyvale|santa\s+clara|san\s+jose|chicago|seattle|bellevue|new\s+york|nyc|austin|boston|los\s+angeles|pittsburgh|atlanta|denver|dallas|houston|miami|raleigh|durham|portland|phoenix|california|washington|illinois|texas|massachusetts|virginia|colorado|georgia)\b/i.test(
      loc
    ) ||
    /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/.test(
      loc
    );
  const hasCitLoc =
    Boolean(citLow) &&
    (locLow.includes(citLow) ||
      (citLow === "india" &&
        /\b(india|bengaluru|bangalore|hyderabad|mumbai|pune|chennai|gurgaon|gurugram|noida|new\s+delhi)\b/i.test(locLow)));
  const hasForeignLoc =
    /\b(china|beijing|shanghai|shenzhen|warsaw|poland|london|england|united\s+kingdom|\buk\b|costa\s+rica|paris|france|stockholm|sweden|barcelona|spain|madrid|kitchener|toronto|vancouver|montreal|canada|berlin|munich|germany|dublin|ireland|amsterdam|netherlands|zurich|switzerland|singapore|tokyo|japan|sydney|australia|tel\s+aviv|israel|mexico|brazil)\b/i.test(
      locLow
    );
  if (hasForeignLoc && !hasUsLoc) return "other_foreign";
  if (hasCitLoc && !hasUsLoc) return "citizenship";
  if (hasUsLoc) return "us";
  return "unknown";
}

export function classifyWorkAuthorizationQuestion(labelRaw, workAuth = {}, opts = {}) {
  const { hasOptions = true, isTextInput = false, jobLocation = "" } = opts || {};
  const label = normalizeWhitespace(labelRaw || "");
  if (!label) return { matched: false };

  const isQuestion =
    /\b(work\s*authori[sz]\w*|(?:legally|lawfully)\s*(?:authori[sz]\w*|permitted|eligible|allowed|able)|(?:authorized|eligible|able|permitted)\s+to\s+work|allowed\s+to\s+work\s+in\b|authori[sz]ation\s+to\s+work|(?:can|could|may)\s+you\s+(?:legally|lawfully)\s+work|(?:can|will)\s+you\s+(?:be\s+able\s+to\s+)?work\b[^?.;]{0,60}\b(?:without\s+.*sponsorship|in\s+the\s+(?:u\.?s\.?|united\s+states))|without\b[^?.;]{0,60}\b(?:sponsorship|visa\s+sponsorship|employer\s+sponsorship)|sponsorship|sponsor\b[^?.;]{0,40}\b(?:immigration|visa|work\s+(?:visa|permit|authori[sz]ation)|employment\b)|commence\s*(?:\(\s*sponsor\s*\)|sponsorship)|\brequire\s+(?:renewal\s+or\s+)?sponsorship\b|immigration\s+(?:case|petition|sponsorship|benefit)|visa|h-?1b|opt|cpt|green\s*card|citizenship|citizen|permanent\s*resident|\bu\.?s\.?\s*person\b|export\s+control[^?.;]{0,40}(?:citizen|permanent\s*resident|asylee|refugee)|right\s*to\s*work|unrestricted\s+(?:u\.?s\.?\s*)?work\s*authori[sz]\w*|work\s+for\s+any\s+employer|without\s+employer\s+restriction)\b/i.test(
      label
    );
  if (!isQuestion) return { matched: false };

  const wa = workAuth && typeof workAuth === "object" ? workAuth : {};
  const confirmed = wa.status === "confirmed" || wa.workAuthConfirmed === true;
  if (!confirmed) {
    return {
      matched: true,
      action: "hold",
      holdReason: "work_authorization_unconfirmed",
      answer: null,
      candidates: null,
      detail: `Work authorization / sponsorship status is unconfirmed ([ASK]) for "${label}".`
    };
  }

  const visaStatus = String(wa.currentVisaStatus || wa.visaStatus || "").trim();
  const isH1b = /^h-?1b$/i.test(visaStatus);
  const requiresSponsorship =
    wa.requiresSponsorship === true ||
    wa.requireSponsorship === "Yes" ||
    wa.requiresVisaSponsorship === "Yes" ||
    isH1b;
  const authorizedUS = wa.authorizedToWorkInUS === true || wa.authorizedUS === "Yes" || isH1b;
  const citizenship = String(wa.citizenship || "India").trim();
  const jobCountry = detectJobCountry(jobLocation, label, citizenship);

  if (/(?:list|specify|indicate|provide)\s+(?:any\s+)?countries\s+of\s+which\s+you\s+are\s+a\s+citizen/i.test(label)) {
    return {
      matched: true,
      action: "answer",
      category: "citizenship_country",
      answer: citizenship || "India",
      candidates: [citizenship || "India", "India", "Indian"]
    };
  }

  // Finding 2: Employer-restricted / unrestricted work authorization -> HOLD on H-1B
  if (
    requiresSponsorship &&
    /\b(unrestricted\s+(?:u\.?s\.?\s*)?work\s*authori[sz]\w*|(?:authori[sz]\w*|eligible|permitted|able)\s+to\s+work\s+for\s+any\s+employer|work\s+for\s+any\s+employer|without\s+employer\s+restriction)\b/i.test(
      label
    )
  ) {
    if (jobCountry === "other_foreign") {
      return {
        matched: true,
        action: "answer",
        category: "work_authorized",
        answer: "No",
        candidates: ["No"]
      };
    }
    return {
      matched: true,
      action: "hold",
      holdReason: "employer_restricted_work_authorization",
      answer: null,
      candidates: null,
      detail: `Employer-unrestricted work authorization is held for "${label}" because H-1B status is tied to the sponsoring employer.`
    };
  }

  if (
    isTextInput &&
    !/^(yes|no)\b/i.test(label) &&
    (/\bif\s+(?:you'?re|you\s+are)\s+not\s+(?:legally\s+)?authori[sz]ed\b/i.test(label) ||
      /\b(?:list|specify|describe|what)\s+(?:the\s+)?(?:type\s+of\s+)?(?:support|sponsorship|visa)\b|\bwhat\s+sponsorship\b/i.test(label))
  ) {
    const condNotAuth = /\bif\s+(?:you'?re|you\s+are)\s+not\s+(?:legally\s+)?authori[sz]ed\b/i.test(label);
    const authorizedHere = jobCountry === "citizenship" || (jobCountry !== "other_foreign" && authorizedUS);
    if (condNotAuth && authorizedHere) {
      return { matched: true, action: "skip", answer: null, candidates: null };
    }
    if (jobCountry === "citizenship") {
      return { matched: true, action: "skip", answer: null, candidates: null };
    }
    if (requiresSponsorship) {
      const v = visaStatus || "H-1B";
      return {
        matched: true,
        action: "answer",
        category: "visa_status",
        answer: v,
        candidates: [v, "H-1B", "H-1B Transfer"]
      };
    }
  }

  // Finding 1: Any "without sponsorship" wording or US Citizen / PR / Green Card / US Person -> "No"
  if (
    requiresSponsorship &&
    ((!/\bwith\s+or\s+without\b/i.test(label) &&
      /\bwithout\b[^?.;]{0,60}\b(?:sponsorship|visa|petition|transfer)\b/i.test(label)) ||
      /\b(are\s+you\s+a\s+(?:u\.?s\.?\s*|united\s+states\s*)?(?:citizen|permanent\s+resident|national|green\s+card(?:\s+holder)?)|\bu\.?s\.?\s*person\b|export\s+control[^?.;]{0,40}(?:citizen|permanent\s*resident|asylee|refugee))\b/i.test(
        label
      ))
  ) {
    return {
      matched: true,
      action: "answer",
      category: "without_sponsorship_or_citizen",
      answer: "No",
      candidates: ["No"]
    };
  }

  // Country of citizenship / nationality
  if (
    /\b(country\s+of\s+(?:citizenship|origin|nationality)|what\s+is\s+your\s+(?:citizenship|nationality)|citizenship|citizen\s+of|nationality)\b/i.test(
      label
    ) &&
    !/\b(are\s+you\s+a|u\.?s\.?\s*citizen|united\s+states\s+citizen)\b/i.test(label)
  ) {
    return {
      matched: true,
      action: "answer",
      category: "citizenship_country",
      answer: citizenship || "India",
      candidates: [citizenship || "India", "India", "Indian"]
    };
  }

  // Current visa type / status
  if (
    /\b(what\s*is\s*your\s*(?:current\s*)?(?:u\.?s\.?\s*)?(?:visa|immigration|work\s*authorization)\s*(?:type|status|classification|category)|current\s*(?:u\.?s\.?\s*)?visa|visa\s*(?:type|category|classification|status)|select\s*your\s*(?:current\s*)?visa|immigration\s*status|work\s+authorization\s+status\s+in\s+the\s+united\s+states)\b/i.test(
      label
    ) &&
    !/\b(sponsorship|require|need|future|will\s*you)\b/i.test(label)
  ) {
    const v = visaStatus || "H-1B";
    return {
      matched: true,
      action: "answer",
      category: "visa_status",
      answer: v,
      candidates: [
        v,
        "H-1B",
        "H1B",
        "H-1B Visa",
        "H-1B Specialty Occupation",
        ...(requiresSponsorship || isH1b ? ["US Work Visa Holder", "Work Visa Holder", "Visa Holder"] : [])
      ]
    };
  }

  // Sponsorship / H-1B transfer requirement
  if (
    /\b(sponsorship|sponsor\b[^?.;]{0,40}\b(?:immigration|visa|work\s+(?:visa|permit|authori[sz]ation)|employment\b)|commence\s*(?:\(\s*sponsor\s*\)|sponsorship)|\brequire\s+(?:renewal\s+or\s+)?sponsorship\b|immigration\s+(?:case|petition|sponsorship|benefit)|require.*visa|need.*visa|future.*visa|immigration\s*support|employer\s*petition|h-?1b\s*transfer|opt\s*status)\b/i.test(
      label
    )
  ) {
    if (jobCountry === "citizenship") {
      return {
        matched: true,
        action: "answer",
        category: "requires_sponsorship",
        answer: "No",
        candidates: ["No"]
      };
    }
    const wantsProse =
      !hasOptions &&
      /\b(describe|explain|detail|elaborate|please\s+(?:provide|indicate|specify)|if\s+so\b|what\s+(?:is\s+your\s+)?(?:current\s+)?(?:status|sponsorship|visa)|current\s+visa\s+status\s+and\s+sponsorship)\b/i.test(
        label
      );
    const proseAns = `Yes — currently on an ${visaStatus || "H-1B"} visa and will require an employer-sponsored H-1B transfer.`;
    const ans = requiresSponsorship ? (wantsProse ? proseAns : "Yes") : "No";
    return {
      matched: true,
      action: "answer",
      category: "requires_sponsorship",
      answer: ans,
      candidates: requiresSponsorship
        ? wantsProse
          ? [proseAns, visaStatus || "H-1B", "Yes"]
          : ["Yes", visaStatus || "H-1B"]
        : ["No"]
    };
  }

  // General US work authorization
  if (
    /\b(work\s*authori[sz]\w*|(?:legally|lawfully)\s*(?:authori[sz]\w*|permitted|eligible|allowed|able)|(?:authorized|eligible|able|permitted)\s+to\s+work|allowed\s+to\s+work\s+in\b|authori[sz]ation\s+to\s+work|(?:can|could|may)\s+you\s+(?:legally|lawfully)\s+work|right\s+to\s+work)\b/i.test(
      label
    )
  ) {
    if (jobCountry === "other_foreign") {
      return {
        matched: true,
        action: "answer",
        category: "work_authorized",
        answer: "No",
        candidates: ["No, I need sponsorship now.", "No, I am not currently legally authorized", "No"]
      };
    }
    if (jobCountry === "citizenship") {
      return {
        matched: true,
        action: "answer",
        category: "work_authorized",
        answer: "Yes",
        candidates: ["Yes"]
      };
    }
    const ans = authorizedUS ? "Yes" : "No";
    return {
      matched: true,
      action: "answer",
      category: "work_authorized",
      answer: ans,
      candidates: [ans]
    };
  }

  return {
    matched: true,
    action: "hold",
    holdReason: "ambiguous_work_authorization_question",
    answer: null,
    candidates: null,
    detail: `Ambiguous work-authorization question "${label}" held for manual review.`
  };
}

/**
 * Verify a screening / application question answer against the evidence bank and saved user answers.
 */
export function verifyScreeningAnswer(answerPayload, questionCtx = {}, evidenceBank = {}, savedAnswers = []) {
  const blockers = [];
  const warnings = [];

  const answerText =
    typeof answerPayload === "string"
      ? answerPayload.trim()
      : normalizeWhitespace(answerPayload?.answer || "");
  const label = normalizeWhitespace(questionCtx?.label || "");

  if (!answerText) {
    blockers.push({
      code: "empty_answer",
      message: `No answer provided for "${label || "question"}".`,
      location: "answer"
    });
    return { passed: false, blockers, warnings };
  }

  const hasOpts = Array.isArray(questionCtx?.options) && questionCtx.options.length > 0;
  const waClass = classifyWorkAuthorizationQuestion(label, evidenceBank?.workAuthorization, { hasOptions: hasOpts });
  if (waClass.matched) {
    if (waClass.action === "hold") {
      blockers.push({
        code: waClass.holdReason || "work_authorization_unconfirmed",
        message: waClass.detail || `Work authorization question held for "${label}".`,
        location: "answer"
      });
      return { passed: false, blockers, warnings };
    }
    const lowAns = answerText.toLowerCase();
    if (waClass.category === "without_sponsorship_or_citizen") {
      if (/^(yes|true)\b/i.test(lowAns) || /\b(?:u\.?s\.?\s*citizen|permanent\s+resident|without\s+sponsorship)\b/i.test(lowAns)) {
        blockers.push({
          code: "sponsorship_answer_contradicts_evidence",
          message: `Answer "${answerText}" contradicts confirmed H-1B status requiring employer H-1B transfer.`,
          location: "answer"
        });
      }
    } else if (waClass.category === "requires_sponsorship") {
      if (/^no\b|\b(do\s+not\s+require|don'?t\s+require|no\s+sponsorship|not\s+need)\b/i.test(lowAns)) {
        blockers.push({
          code: "sponsorship_answer_contradicts_evidence",
          message: `Answer "${answerText}" falsely denies sponsorship need; confirmed status is H-1B requiring transfer sponsorship.`,
          location: "answer"
        });
      }
    } else if (waClass.category === "visa_status") {
      if (!/\bh-?1b\b/i.test(lowAns) || /\b(f-?1|opt|stem\s+opt|citizen|permanent\s+resident|green\s+card)\b/i.test(lowAns)) {
        blockers.push({
          code: "contradicted_work_authorization",
          message: `Visa status answer "${answerText}" must reflect confirmed H-1B status.`,
          location: "answer"
        });
      }
    } else if (waClass.category === "work_authorized") {
      if (/^no\b/i.test(lowAns)) {
        blockers.push({
          code: "work_auth_answer_contradicts_evidence",
          message: `Work authorization answer "${answerText}" contradicts confirmed H-1B work authorization.`,
          location: "answer"
        });
      }
    }
  }

  const isFromSavedUserVault = answerPayload?.source === "saved_vault" && (savedAnswers || []).some((s) => s.answer === answerText);
  if (isFromSavedUserVault && !FORBIDDEN_EXPERIENCE_YEARS_RE.test(answerText) && !FORBIDDEN_SENIORITY_RE.test(answerText)) {
    return { passed: blockers.length === 0, blockers, warnings };
  }

  const registry = buildTechRegistry(evidenceBank);
  checkForbiddenTextClaims(answerText, "answer", blockers, { checkSeniorityWords: true, evidenceBank });

  for (const tech of findTechMentions(answerText, registry)) {
    if (tech.status !== "confirmed") {
      blockers.push({
        code: tech.status === "unconfirmed" ? "unconfirmed_skill" : "unsupported_tool_in_answer",
        message: `Screening answer mentions ${tech.status} skill "${tech.canonical}".`,
        location: "answer"
      });
    }
  }

  // If answering a years-of-experience numeric input
  if (/years?.*experience|how\s+many\s+years/i.test(label) && FORBIDDEN_EXPERIENCE_YEARS_RE.test(answerText)) {
    blockers.push({
      code: "forbidden_seniority_or_years_claim",
      message: `Experience answer "${answerText}" exceeds verified ~3 years.`,
      location: "answer"
    });
  }

  const allConfirmedNums = (evidenceBank.evidence || [])
    .filter((e) => e.status === "confirmed")
    .flatMap((e) => e.numbers || []);

  // Only audit numbers in multi-word prose answers (short numeric salary/year fields have their own rules)
  if (answerText.split(/\s+/).length >= 5) {
    for (const claim of extractNumericClaims(answerText)) {
      const isAbout3 = claim.value === 3 && !claim.unit && !claim.hasPlus && APPROXIMATION_PREFIX_RE.test(claim.prefix);
      const isTwo = claim.value === 2 && !claim.unit && !claim.hasPlus;
      if (isAbout3 || isTwo) continue;
      const matched = allConfirmedNums.filter((n) => numberMatchesEvidence(claim, n));
      if (matched.length === 0) {
        blockers.push({
          code: "unverified_number",
          message: `Unverified number "${claim.raw}" in screening answer.`,
          location: "answer"
        });
      } else if (matched.every((n) => n.kind === "approximate") && !APPROXIMATION_PREFIX_RE.test(claim.prefix)) {
        blockers.push({
          code: "approximate_number_written_as_exact",
          message: `Approximate number "${claim.raw}" in screening answer must stay approximate.`,
          location: "answer"
        });
      }
    }
  }

  return {
    passed: blockers.length === 0,
    blockers,
    warnings
  };
}
