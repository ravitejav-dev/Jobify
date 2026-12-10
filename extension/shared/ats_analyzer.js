// Deterministic + Semantic ATS Keyword Scanner, Evidence-Grounded Coverage Scorer & Dealbreaker Engine
import { analyzeJobPosting, extractMinimumYearsRequired, mapRequirementsToEvidence, verifiedExperience } from "./verified_tailor.js";
import { locationScope } from "./jobs/normalize.js";

export const TECH_KEYWORD_DICTIONARY = [
  // Languages
  { canonical: "Python", aliases: ["python", "python3"] },
  { canonical: "TypeScript", aliases: ["typescript", "ts"] },
  { canonical: "JavaScript", aliases: ["javascript", "es6", "ecmascript"] },
  { canonical: "C++", aliases: ["c++", "cpp"] },
  { canonical: "C#", aliases: ["c#", "csharp", ".net"] },
  { canonical: "Go", aliases: ["golang", " go "] },
  { canonical: "Rust", aliases: ["rust"] },
  { canonical: "Java", aliases: ["java"] },
  { canonical: "Ruby", aliases: ["ruby", "ruby on rails"] },
  { canonical: "Scala", aliases: ["scala"] },
  { canonical: "Kotlin", aliases: ["kotlin"] },
  { canonical: "Swift", aliases: ["swift"] },
  { canonical: "SQL", aliases: ["sql", "postgresql", "postgres", "mysql", "sqlite"] },
  { canonical: "Bash & Shell", aliases: ["bash", "shell scripting", "linux", "unix"] },
  { canonical: "HTML5 & CSS3", aliases: ["html5", "css3", "html", "css"] },
  // Frontend & Web Systems
  { canonical: "React", aliases: ["react", "react.js", "reactjs"] },
  { canonical: "Next.js", aliases: ["next.js", "nextjs"] },
  { canonical: "Angular", aliases: ["angular"] },
  { canonical: "Vue.js", aliases: ["vue", "vue.js", "vuejs"] },
  { canonical: "Tailwind CSS", aliases: ["tailwind", "tailwindcss"] },
  { canonical: "WebSockets", aliases: ["websocket", "websockets", "real-time streaming", "sse"] },
  // Backend, APIs & Distributed Systems
  { canonical: "Node.js", aliases: ["node.js", "nodejs", "express.js"] },
  { canonical: "FastAPI", aliases: ["fastapi"] },
  { canonical: "Django", aliases: ["django"] },
  { canonical: "Flask", aliases: ["flask"] },
  { canonical: ".NET Core", aliases: [".net core", "asp.net"] },
  { canonical: "Spring Boot", aliases: ["spring boot", "spring"] },
  { canonical: "GraphQL", aliases: ["graphql"] },
  { canonical: "gRPC", aliases: ["grpc", "protobuf", "protocol buffers"] },
  { canonical: "REST APIs", aliases: ["rest api", "restful", "api design", "rest endpoints"] },
  { canonical: "Microservices", aliases: ["microservices", "service-oriented"] },
  { canonical: "Distributed Systems", aliases: ["distributed systems", "distributed computing", "scalable systems", "high-throughput"] },
  { canonical: "System Design", aliases: ["system design", "architecture design", "fault-tolerant", "high availability"] },
  { canonical: "AsyncIO & Concurrency", aliases: ["asyncio", "asynchronous", "concurrency", "multithreading", "multiprocessing"] },
  { canonical: "Event-Driven Architecture", aliases: ["event-driven", "message queue", "pub/sub", "pubsub", "celery", "rabbitmq"] },
  { canonical: "Low-Latency Systems", aliases: ["low latency", "low-latency", "latency optimization", "high performance"] },
  // AI, LLMs & Agentic Orchestration
  { canonical: "LLM", aliases: ["llm", "llms", "large language model", "foundation model", "frontier model"] },
  { canonical: "Generative AI", aliases: ["generative ai", "genai", "gen ai"] },
  { canonical: "RAG", aliases: ["rag", "retrieval-augmented", "retrieval augmented", "hybrid search", "semantic search"] },
  { canonical: "Agentic AI", aliases: ["agentic", "ai agents", "autonomous agents", "multi-agent", "agent workflows"] },
  { canonical: "LangGraph", aliases: ["langgraph"] },
  { canonical: "LangChain", aliases: ["langchain"] },
  { canonical: "LlamaIndex", aliases: ["llamaindex"] },
  { canonical: "AutoGen", aliases: ["autogen", "crewai"] },
  { canonical: "MCP", aliases: ["model context protocol", " mcp "] },
  { canonical: "Tool Use & Function Calling", aliases: ["tool use", "function calling", "tool-calling", "tool calling", "structured outputs"] },
  { canonical: "Context Engineering", aliases: ["context engineering", "context window", "memory management", "long-context"] },
  { canonical: "Prompt Engineering", aliases: ["prompt engineering", "chain-of-thought", "few-shot", "system prompts"] },
  { canonical: "Model Routing", aliases: ["model routing", "llm gateway", "fallback handling", "inference routing"] },
  // LLM Evaluation, Safety & Post-Training
  { canonical: "LLM Evaluation", aliases: ["llm evaluation", "evals", "model evaluation", "benchmarking", "promptfoo", "llm-as-a-judge"] },
  { canonical: "AI Safety & Red Teaming", aliases: ["ai safety", "red teaming", "red-teaming", "adversarial", "guardrails", "trust & safety", "trust and safety", "prompt injection", "responsible ai"] },
  { canonical: "RLHF & Post-Training", aliases: ["rlhf", "sft", "dpo", "fine-tuning", "fine tuning", "post-training", "preference tuning"] },
  { canonical: "Human-in-the-Loop (HITL)", aliases: ["human-in-the-loop", "hitl", "human rating", "annotation", "data labeling", "side-by-side"] },
  { canonical: "Synthetic Data", aliases: ["synthetic data", "data generation", "data seeding", "persona simulation"] },
  { canonical: "Trajectory Analysis", aliases: ["trajectory", "reasoning traces", "execution traces", "multi-turn evaluation"] },
  // ML, Deep Learning & Inference
  { canonical: "PyTorch", aliases: ["pytorch", "torch"] },
  { canonical: "TensorFlow", aliases: ["tensorflow"] },
  { canonical: "JAX", aliases: ["jax"] },
  { canonical: "Hugging Face", aliases: ["hugging face", "huggingface", "transformers"] },
  { canonical: "vLLM & Inference Serving", aliases: ["vllm", "tensorrt", "tensorrt-llm", "sglang", "triton", "model serving", "llm serving", "inference optimization"] },
  { canonical: "Ray", aliases: ["ray", "anyscale"] },
  { canonical: "CUDA & GPU Optimization", aliases: ["cuda", "gpu", "nccl"] },
  { canonical: "MLflow", aliases: ["mlflow", "weights & biases", "wandb", "experiment tracking"] },
  { canonical: "Multimodal AI", aliases: ["multimodal", "multi-modal", "video processing", "vision-language", "audio processing", "ocr"] },
  // Data, Storage & Vector DBs
  { canonical: "Vector Databases", aliases: ["vector database", "vector search", "embeddings", "pinecone", "weaviate", "pgvector", "milvus", "faiss", "qdrant", "chromadb"] },
  { canonical: "ClickHouse", aliases: ["clickhouse"] },
  { canonical: "Elasticsearch", aliases: ["elasticsearch", "opensearch"] },
  { canonical: "dbt", aliases: ["dbt"] },
  { canonical: "PostgreSQL", aliases: ["postgresql", "postgres", "supabase", "relational database"] },
  { canonical: "Redis", aliases: ["redis", "caching", "in-memory cache"] },
  { canonical: "MongoDB", aliases: ["mongodb", "nosql", "dynamodb"] },
  { canonical: "BigQuery", aliases: ["bigquery"] },
  { canonical: "Snowflake", aliases: ["snowflake"] },
  { canonical: "Apache Spark", aliases: ["spark", "pyspark", "databricks"] },
  { canonical: "Kafka", aliases: ["kafka", "streaming", "kinesis"] },
  { canonical: "Airflow", aliases: ["airflow", "orchestration", "dagster", "prefect", "temporal"] },
  { canonical: "Neo4j", aliases: ["neo4j", "knowledge graph", "graph database"] },
  { canonical: "Data Pipelines & ETL", aliases: ["data pipeline", "data pipelines", "etl", "elt", "data ingestion", "batch processing"] },
  // Cloud, DevOps, Testing & Observability
  { canonical: "GCP", aliases: ["gcp", "google cloud", "vertex ai", "cloud storage", "gcs"] },
  { canonical: "AWS", aliases: ["aws", "amazon web services", "ec2", "s3", "ecs", "lambda", "bedrock", "sagemaker"] },
  { canonical: "Azure", aliases: ["azure", "azure openai"] },
  { canonical: "Docker", aliases: ["docker", "containerization", "containers", "containerized"] },
  { canonical: "Kubernetes", aliases: ["kubernetes", "k8s", "gke", "eks", "helm"] },
  { canonical: "Terraform", aliases: ["terraform", "infrastructure as code", "iac"] },
  { canonical: "CI & CD", aliases: ["ci/cd", "ci & cd", "continuous integration", "continuous delivery", "github actions", "jenkins", "gitlab ci"] },
  { canonical: "Playwright", aliases: ["playwright", "browser automation", "puppeteer", "selenium", "end-to-end testing", "e2e testing"] },
  { canonical: "Observability & Telemetry", aliases: ["observability", "telemetry", "opentelemetry", "prometheus", "grafana", "datadog", "distributed tracing"] }
];

export function detectJobArchetype(jobMeta = {}) {
  const combined = `${jobMeta.title || ""} ${jobMeta.description || ""}`.toLowerCase();
  const scores = {
    eval_safety_rlhf: 0,
    frontier_ai_agents: 0,
    fullstack_product_ai: 0,
    backend_distributed_infra: 0,
    data_ml_pipelines: 0
  };
  if (/eval|evaluation|benchmark|red[- ]?team|safety|alignment|rlhf|post-training|human-in-the-loop|hitl|synthetic data|trust\s*&\s*safety|quality/i.test(combined)) {
    scores.eval_safety_rlhf += 4;
  }
  if (/agent|agentic|langgraph|langchain|mcp|tool[- ]?use|function calling|rag|llm|genai|generative ai|prompt|autonomous/i.test(combined)) {
    scores.frontier_ai_agents += 3;
  }
  if (/full[- ]?stack|frontend|react|next\.js|angular|ui|ux|typescript|product engineer|web application/i.test(combined)) {
    scores.fullstack_product_ai += 3;
  }
  if (/distributed systems|backend|platform|infrastructure|kubernetes|docker|microservices|grpc|c\+\+|go|golang|low[- ]?latency|scalability|reliability|sre|devops/i.test(combined)) {
    scores.backend_distributed_infra += 3;
  }
  if (/data pipeline|etl|spark|pyspark|bigquery|snowflake|kafka|airflow|data engineer|mlops|ml infrastructure|pytorch|vllm|inference/i.test(combined)) {
    scores.data_ml_pipelines += 3;
  }
  const titleLow = (jobMeta.title || "").toLowerCase();
  if (/eval|safety|rlhf|alignment|quality|trust/i.test(titleLow)) scores.eval_safety_rlhf += 5;
  else if (/agent|llm|ai|genai|ml|machine learning/i.test(titleLow)) scores.frontier_ai_agents += 4;
  else if (/full[- ]?stack|frontend|ui|product/i.test(titleLow)) scores.fullstack_product_ai += 5;
  else if (/data|analytics|pipeline/i.test(titleLow)) scores.data_ml_pipelines += 5;
  else if (/backend|platform|infrastructure|systems|software engineer/i.test(titleLow)) scores.backend_distributed_infra += 4;

  return Object.entries(scores).sort((a, b) => b[1] - a[1])[0][0];
}

function buildResumeCorpus(profile, customResumeObj = null) {
  if (customResumeObj) {
    return JSON.stringify(customResumeObj).toLowerCase();
  }
  const parts = [
    profile.summary || "",
    profile.summaryShort || "",
    ...(profile.allSkillsFlat || []),
    ...Object.values(profile.skillsCategories || {}).flat(),
    ...(profile.workExperience || []).flatMap((w) => [
      w.company,
      w.title,
      ...(w.highlights || []),
      ...(w.subRoles || []).flatMap((sr) => [sr.title, ...(sr.bullets || [])])
    ]),
    ...(profile.projects || []).flatMap((p) => [p.name, p.stack, ...(p.bullets || [])]),
    ...(profile.certifications || [])
  ];
  return ` ${parts.join(" ").toLowerCase()} `;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ALIAS_RE_CACHE = new Map();

function matchesAlias(haystack, alias) {
  if (alias.startsWith(" ") || alias.endsWith(" ")) {
    return haystack.includes(alias);
  }
  let re = ALIAS_RE_CACHE.get(alias);
  if (!re) {
    if (ALIAS_RE_CACHE.size >= 4000) ALIAS_RE_CACHE.clear();
    re = new RegExp(`(^|[^a-z0-9])${escapeRegex(alias)}([^a-z0-9]|$)`, "i");
    ALIAS_RE_CACHE.set(alias, re);
  }
  return re.test(haystack);
}

const TECH_KEYWORD_MATCHERS = TECH_KEYWORD_DICTIONARY.map((item) => {
  const canonicalLow = item.canonical.toLowerCase();
  const canonicalPadded = canonicalLow.startsWith(" ") || canonicalLow.endsWith(" ");
  return {
    canonical: item.canonical,
    canonicalLow,
    canonicalPadded,
    canonicalRe: canonicalPadded ? null : new RegExp(`(^|[^a-z0-9])${escapeRegex(canonicalLow)}([^a-z0-9]|$)`, "i"),
    aliases: item.aliases.map((alias) => {
      const padded = alias.startsWith(" ") || alias.endsWith(" ");
      const trimmed = alias.trim();
      return {
        alias,
        padded,
        testRe: padded ? null : new RegExp(`(^|[^a-z0-9])${escapeRegex(alias)}([^a-z0-9]|$)`, "i"),
        countRe: new RegExp(escapeRegex(trimmed), "gi")
      };
    })
  };
});

function matchesPrebuiltItem(haystack, matcher) {
  const hitCanonical = matcher.canonicalPadded
    ? haystack.includes(matcher.canonicalLow)
    : matcher.canonicalRe.test(haystack);
  if (hitCanonical) return true;
  return matcher.aliases.some((a) => (a.padded ? haystack.includes(a.alias) : a.testRe.test(haystack)));
}

const PADDED_ALIAS_ENTRIES = [];
const NON_PADDED_TOKEN_SET = new Set();
TECH_KEYWORD_MATCHERS.forEach((item, itemIndex) => {
  for (const aliasObj of item.aliases) {
    if (aliasObj.padded) PADDED_ALIAS_ENTRIES.push({ itemIndex, aliasObj });
    else NON_PADDED_TOKEN_SET.add(aliasObj.alias.toLowerCase());
  }
});
const NON_PADDED_TOKENS = [...NON_PADDED_TOKEN_SET].sort((a, b) => b.length - a.length);
const TECH_KEYWORD_MASTER_RE = new RegExp(`(?<![a-z0-9])(${NON_PADDED_TOKENS.map(escapeRegex).join("|")})(?![a-z0-9])`, "g");
const TOKEN_TO_ALIAS_ENTRIES = new Map();
for (const tok of NON_PADDED_TOKENS) {
  const sample = ` ${tok} `;
  const list = [];
  TECH_KEYWORD_MATCHERS.forEach((item, itemIndex) => {
    for (const aliasObj of item.aliases) {
      if (!aliasObj.padded && aliasObj.testRe.test(sample)) {
        list.push({ itemIndex, aliasObj });
      }
    }
  });
  TOKEN_TO_ALIAS_ENTRIES.set(tok, list);
}

let lastResumeKwCache = { corpus: "", matchedSet: null };

export function analyzeJobKeywords(jobDescription, profile, customResumeObj = null) {
  const jdLower = ` ${(jobDescription || "").toLowerCase()} `;
  const resumeLower = buildResumeCorpus(profile, customResumeObj);
  let inResumeSet = lastResumeKwCache.corpus === resumeLower ? lastResumeKwCache.matchedSet : null;
  if (!inResumeSet) {
    inResumeSet = new Set();
    for (const item of TECH_KEYWORD_MATCHERS) {
      if (matchesPrebuiltItem(resumeLower, item)) inResumeSet.add(item.canonical);
    }
    lastResumeKwCache = { corpus: resumeLower, matchedSet: inResumeSet };
  }

  const hitAliasesByItem = new Map();
  const addHit = (itemIndex, aliasObj) => {
    let set = hitAliasesByItem.get(itemIndex);
    if (!set) {
      set = new Set();
      hitAliasesByItem.set(itemIndex, set);
    }
    set.add(aliasObj);
  };

  TECH_KEYWORD_MASTER_RE.lastIndex = 0;
  let m;
  while ((m = TECH_KEYWORD_MASTER_RE.exec(jdLower)) !== null) {
    const tok = m[1];
    const entries = TOKEN_TO_ALIAS_ENTRIES.get(tok);
    if (entries) {
      for (const { itemIndex, aliasObj } of entries) addHit(itemIndex, aliasObj);
    }
    // Rewind past only the first word separator on multi-word hits so overlapping phrases
    // (e.g. "generative ai agents", "synthetic data pipelines") are both detected.
    const sep = tok.search(/[\s/-]/);
    if (sep > 0) TECH_KEYWORD_MASTER_RE.lastIndex = m.index + sep + 1;
  }
  for (const { itemIndex, aliasObj } of PADDED_ALIAS_ENTRIES) {
    if (jdLower.includes(aliasObj.alias)) addHit(itemIndex, aliasObj);
  }

  const matched = [];
  const missing = [];

  for (const [itemIndex, aliasSet] of hitAliasesByItem) {
    const item = TECH_KEYWORD_MATCHERS[itemIndex];
    let jdHits = 0;
    for (const aliasObj of aliasSet) {
      const countMatches = jdLower.match(aliasObj.countRe);
      jdHits += countMatches ? countMatches.length : 1;
    }
    if (jdHits > 0) {
      if (inResumeSet.has(item.canonical)) {
        matched.push({ keyword: item.canonical, mentions: jdHits });
      } else {
        missing.push({ keyword: item.canonical, mentions: jdHits, priority: jdHits >= 2 ? "High" : "Medium" });
      }
    }
  }

  matched.sort((a, b) => b.mentions - a.mentions);
  missing.sort((a, b) => b.mentions - a.mentions);

  const total = matched.length + missing.length;
  const keywordCoveragePct = total === 0 ? 0 : Math.round((matched.length / total) * 100);

  return {
    totalDetected: total,
    matched,
    missing,
    keywordCoveragePct
  };
}

let lastFallbackCache = { key: "", bank: null };

function buildEvidenceFromProfileFallback(profile = {}) {
  const cacheKey = JSON.stringify([
    profile?.allSkillsFlat,
    profile?.skillsCategories,
    profile?.workExperience,
    profile?.summary,
    profile?.summaryShort,
    profile?.projects,
    profile?.personal?.totalYearsNumeric,
    profile?.personal?.yearsOfExperienceRange,
    profile?.workAuthAndEEO?.workAuthConfirmed,
    profile?.workAuthAndEEO?.requireSponsorship
  ]);
  if (lastFallbackCache.key === cacheKey && lastFallbackCache.bank) {
    return lastFallbackCache.bank;
  }
  const skillNames = [];
  const seenSkills = new Set();
  for (const raw of [
    ...(Array.isArray(profile.allSkillsFlat) ? profile.allSkillsFlat : []),
    ...Object.values(profile.skillsCategories || {}).flat()
  ]) {
    const name = String(raw || "").trim();
    if (!name) continue;
    const low = name.toLowerCase();
    if (seenSkills.has(low)) continue;
    seenSkills.add(low);
    skillNames.push(name);
  }
  const skills = skillNames.map((name) => ({
    name,
    aliases: [],
    status: "confirmed"
  }));
  const bulletText = (b) => String(typeof b === "string" ? b : b?.text || "").trim();
  const expTexts = (profile.workExperience || []).flatMap((w, wi) => [
    ...(w.highlights || []).map((text, bi) => ({ id: `prof_${wi}_${bi}`, roleId: w.id || `role_${wi}`, text: bulletText(text) })),
    ...(w.subProjects || []).flatMap((sp, si) =>
      (sp.bullets || []).map((text, bi) => ({ id: `prof_${wi}_${si}_${bi}`, roleId: w.id || `role_${wi}`, text: bulletText(text) }))
    ),
    ...(w.subRoles || []).flatMap((sr, si) =>
      (sr.bullets || []).map((text, bi) => ({ id: `prof_${wi}_sr${si}_${bi}`, roleId: w.id || `role_${wi}`, text: bulletText(text) }))
    )
  ]);
  const summaryTexts = [profile.summary, profile.summaryShort]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .map((text, idx) => ({ id: `summary_${idx}`, roleId: "summary", text }));
  const projTexts = (profile.projects || []).flatMap((p, pi) =>
    (p.bullets || []).map((text, bi) => ({ id: `proj_${pi}_${bi}`, roleId: "projects", text: `${bulletText(text)} ${p.stack || ""}`.trim() }))
  );
  const expEvidence = [...summaryTexts, ...expTexts, ...projTexts]
    .filter((item) => item.text)
    .map((item) => ({
      ...item,
      tools: skills.filter((s) => matchesAlias(` ${item.text.toLowerCase()} `, s.name.toLowerCase())).map((s) => s.name),
      keywords: [],
      status: "confirmed"
    }));
  const numYears = Number(profile?.personal?.totalYearsNumeric);
  const totalYearsText = String(profile?.personal?.yearsOfExperienceRange || "").trim() ||
    (Number.isFinite(numYears) ? `about ${numYears} years` : "");
  const bank = {
    workAuthorization: {
      status: profile?.workAuthAndEEO?.workAuthConfirmed === true ? "confirmed" : "unconfirmed",
      requiresSponsorship: profile?.workAuthAndEEO?.requireSponsorship === "Yes"
    },
    ...(totalYearsText ? { experienceSummary: { totalYearsText } } : {}),
    skills,
    evidence: expEvidence
  };
  lastFallbackCache = { key: cacheKey, bank };
  return bank;
}

export function scoreResumeATS(profile, jobDescription = "", tailoredResume = null, evidenceBank = null) {
  // Always compute keyword coverage against verified base profile/evidence (never reward newly added JD keywords).
  const kw = analyzeJobKeywords(jobDescription, profile, null);
  const bank = evidenceBank || buildEvidenceFromProfileFallback(profile);
  const analysis = analyzeJobPosting({ description: jobDescription }, bank);
  const reqMap = mapRequirementsToEvidence(analysis, bank);

  const badExtraction = analysis.knockouts.find(
    (k) => k.code === "missing_or_short_jd" || k.code === "extraction_failed"
  );
  if (badExtraction || kw.totalDetected === 0) {
    return {
      totalScore: 0,
      mustHaveCoveragePct: 0,
      keywordCoveragePct: 0,
      gaps: reqMap.gaps,
      holdReason: badExtraction?.code || "no_keywords_detected",
      breakdown: {
        mustHaveEvidenceCoverage: { score: 0, max: 50, pct: 0 },
        quantifiedImpact: { score: 0, max: 20, quantifiedBullets: 0, totalBullets: 0 },
        actionVerbsAndClarity: { score: 0, max: 15 },
        atsParseability: { score: 0, max: 15 }
      },
      keywords: kw,
      suggestions: [badExtraction?.message || "No verifiable technical requirements detected in job description; holding for review."]
    };
  }

  // 1. Evidence-Based Must-Have Coverage (50 pts)
  const mustHaveScore = Math.round((reqMap.mustHaveCoveragePct / 100) * 50);

  // 2. Quantified Impact & Metrics Density from verified bullets (20 pts)
  const bullets = tailoredResume?.experience
    ? [
        ...tailoredResume.experience.flatMap((e) => [
          ...(e.bullets || []),
          ...(e.subProjects || []).flatMap((sp) => sp.bullets || [])
        ]),
        ...(tailoredResume.projects || []).flatMap((p) => p.bullets || [])
      ].map((b) => (typeof b === "string" ? b : b?.text || ""))
    : [
        ...(profile.workExperience || []).flatMap((w) => w.highlights || []),
        ...(profile.projects || []).flatMap((p) => p.bullets || [])
      ];

  const metricRegex = /(\d+%|\d+x|\d+\+|#\d+|\d{2,})/i;
  const quantifiedCount = bullets.filter((b) => metricRegex.test(b)).length;
  const metricRatio = bullets.length > 0 ? Math.min(1, quantifiedCount / Math.max(4, bullets.length * 0.6)) : 0.7;
  const impactScore = Math.round(metricRatio * 20);

  // 3. Action Verbs & Bullet Clarity (15 pts)
  const strongVerbs =
    /^(architected|engineered|built|designed|orchestrated|optimized|automated|developed|implemented|streamlined|delivered|scaled|accelerated|constructed|integrated|established|hardened|re-engineered|ranked|created|led|reduced|cut|authored|deployed|configured|maintained|ran|wrote|profiled)/i;
  const strongCount = bullets.filter((b) => strongVerbs.test((b || "").trim())).length;
  const verbScore = bullets.length > 0 ? Math.min(15, Math.round((strongCount / bullets.length) * 15) + 2) : 12;

  // 4. ATS Parseability & Section Completeness (15 pts)
  let formatScore = 0;
  if (profile?.personal?.email && profile?.personal?.phone) formatScore += 5;
  if (profile?.personal?.linkedin) formatScore += 3;
  if ((profile?.education || []).length > 0) formatScore += 4;
  if ((profile?.workExperience || []).length > 0) formatScore += 3;

  const totalScore = Math.min(100, mustHaveScore + impactScore + verbScore + formatScore);

  const suggestions = [];
  if (reqMap.gaps.length > 0) {
    suggestions.push(
      `Gaps (excluded from resume unless confirmed in evidence): ${reqMap.gaps.slice(0, 6).join(", ")}.`
    );
  }
  if (analysis.knockouts.length > 0) {
    suggestions.push(...analysis.knockouts.map((k) => k.message));
  }
  if (suggestions.length === 0) {
    suggestions.push("Evidence coverage and resume formatting meet verified auto-submit requirements.");
  }

  return {
    totalScore,
    mustHaveCoveragePct: reqMap.mustHaveCoveragePct,
    keywordCoveragePct: kw.keywordCoveragePct,
    gaps: reqMap.gaps,
    breakdown: {
      mustHaveEvidenceCoverage: { score: mustHaveScore, max: 50, pct: reqMap.mustHaveCoveragePct },
      quantifiedImpact: { score: impactScore, max: 20, quantifiedBullets: quantifiedCount, totalBullets: bullets.length },
      actionVerbsAndClarity: { score: verbScore, max: 15 },
      atsParseability: { score: formatScore, max: 15 }
    },
    keywords: kw,
    suggestions
  };
}

// ---- Target-role fit -------------------------------------------------------------------------
// A job title matches one of the user's target roles when it is the same kind of role (engineer,
// scientist, analyst...) and shares that role's focus. AI/ML targets need an AI/ML signal in the
// title. No target roles saved means no role check (never a guessed default).
const ROLE_NOUN_FAMILIES = [
  ["engineer", /\b(engineer(?:ing)?|developer|programmer|swe|sde|member of technical staff|mts)\b/],
  ["scientist", /\b(scientist|researcher)\b/],
  ["analyst", /\banalyst\b/],
  ["architect", /\barchitect\b/],
  ["designer", /\bdesigner\b/],
  ["manager", /\b(manager|director|head of)\b/]
];
const ROLE_FILLER = new Set(["senior", "sr", "junior", "jr", "staff", "lead", "principal", "i", "ii", "iii", "iv", "v", "the", "of", "and", "for", "with", "a", "an", "to", "in", "on", "at", "new", "grad", "level", "entry", "mid"]);
const ROLE_NOUN_WORD = /^(engineer|engineering|developer|programmer|swe|sde|mts|scientist|researcher|analyst|architect|designer|manager|director)$/;

function roleTokens(text = "") {
  const t = ` ${String(text).toLowerCase()} `
    .replace(/\bfull[- ]?stack\b/g, " fullstack ")
    .replace(/\bback[- ]?end\b/g, " backend ")
    .replace(/\bfront[- ]?end\b/g, " frontend ")
    .replace(/\bdev[- ]?ops\b/g, " devops ")
    .replace(/\bml[- ]?ops\b/g, " mlops ")
    .replace(/\bsite\s+reliability\b/g, " sre ")
    .replace(/artificial intelligence|machine learning|deep learning|fine[- ]?tuning|gen(?:erative)?[- ]?ai\b|\bllms?\b|\bnlp\b|\bml\b|\bagents?\b|\binference\b/g, " ai ")
    .replace(/[^a-z0-9+#]+/g, " ");
  return new Set(t.split(/\s+/).filter((w) => w && !ROLE_FILLER.has(w) && !ROLE_NOUN_WORD.test(w) && !/^\d+$/.test(w)));
}

function roleFamily(text = "") {
  const t = String(text).toLowerCase();
  return ROLE_NOUN_FAMILIES.find(([, re]) => re.test(t))?.[0] || "";
}

// Words that turn an engineering title into a different job (support, sales, testing, IT, ...).
// A title carrying one only matches a target role that carries it too, so "Technical Software
// Support Engineer" is not a "Backend Software Engineer" just because both say "software".
const OFF_TRACK_ROLE_WORDS = new Set(["support", "sales", "presales", "solutions", "solution", "customer", "success", "account", "consultant", "consulting", "recruiter", "recruiting", "writer", "documentation", "qa", "quality", "test", "tester", "testing", "sdet", "it", "helpdesk", "desk", "field", "implementation", "partner", "technician", "administrator", "admin", "operations", "network", "hardware", "mechanical", "electrical", "manufacturing"]);
const offTrackWords = (tokens) => [...tokens].filter((w) => OFF_TRACK_ROLE_WORDS.has(w));
const CORE_SWE_TOKENS = new Set(["backend", "fullstack", "platform", "infrastructure", "infra", "systems", "distributed", "product", "cloud", "application", "applications", "core", "founding", "web", "api", "data", "sre", "devops", "ai"]);
// Specialist tracks: a title carrying one is a different job unless a target role names it too,
// so "iOS Engineer" or "Product Security Engineer" is not a plain "Software Engineer" match.
const SPECIALTY_ROLE_WORDS = new Set(["ios", "android", "mobile", "frontend", "security", "embedded", "firmware", "chip", "silicon", "asic", "fpga", "rtl", "verification", "graphics", "robotics", "camera", "kernel", "compiler"]);

export const FOCUS_MISS_CAP = 64;
export const YEARS_STRETCH_CAP = 64;
export const YEARS_OUT_OF_REACH_CAP = 35;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function termRegExp(term) {
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(String(term).trim())}(?:$|[^a-z0-9])`, "i");
}

// Returns the excluded location named in the job's location or title, or null.
export function excludedLocationHit(jobMeta = {}, profile = {}) {
  const excluded = (profile?.preferences?.excludedLocations || []).map((l) => String(l || "").trim()).filter(Boolean);
  if (!excluded.length) return null;
  const where = `${jobMeta.location || ""} | ${jobMeta.title || ""}`;
  const hit = excluded.find((term) => termRegExp(term).test(where));
  if (!hit) return null;
  const preferred = (profile?.preferences?.preferredLocations || []).map((l) => String(l || "").trim()).filter(Boolean);
  return preferred.some((term) => termRegExp(term).test(String(jobMeta.location || ""))) ? null : hit;
}

// A job is in the user's focus area when its title names a focus keyword, or its description names
// at least FOCUS_MIN_TERMS different ones. One passing mention ("work with ML teams", "we use GenAI")
// is not enough. True means the user saved focus keywords and the job falls short.
export const FOCUS_MIN_TERMS = 2;
export function focusKeywordMiss(jobMeta = {}, profile = {}) {
  const focus = (profile?.preferences?.focusKeywords || []).map((k) => String(k || "").trim()).filter(Boolean);
  if (!focus.length) return false;
  const res = focus.map(termRegExp);
  if (res.some((re) => re.test(String(jobMeta.title || "")))) return false;
  const description = String(jobMeta.description || "");
  return res.filter((re) => re.test(description)).length < FOCUS_MIN_TERMS;
}

// Specialist domains a posting can require on top of a stack: "experience with recommendation
// systems", "expertise mitigating fraud and abuse", "deep foundations in statistics". The skill
// list cannot see these, so a backend/AI engineer looked like a strong fit for a recsys or fraud
// modeling role. Only requirement sentences count (not the company blurb or nice-to-haves), and
// only when nothing in the candidate's profile or evidence shows the domain.
export const DOMAIN_REQUIREMENTS = [
  { domain: "recommendation systems", re: /\b(?:recommend(?:ation|er)s?(?:\s+(?:systems?|engines?|models?))?|recsys|personali[sz]ation|ranking\s+(?:systems?|models?))\b/i },
  { domain: "fraud and abuse detection", re: /\b(?:fraud|abuse|account\s+takeover|anti-?spam)\b/i },
  { domain: "statistics and experiment design", re: /\b(?:statistics|statistical\s+(?:modeling|analysis|methods)|experiment(?:al)?\s+design|a\/b\s+test(?:ing|s)?|causal\s+inference|hypothesis\s+testing)\b/i },
  { domain: "computer vision", re: /\b(?:computer\s+vision|image\s+(?:recognition|segmentation|classification)|object\s+detection)\b/i },
  { domain: "security engineering", re: /\b(?:threat\s+model(?:ing|s)?|penetration\s+test(?:ing)?|vulnerabilit(?:y|ies)\s+(?:research|management|assessment)|application\s+security|appsec)\b/i }
];
export const DOMAIN_GAP_PENALTY = 10;
export const DOMAIN_GAP_CAP = 64;
const REQUIREMENT_LINE_RE =
  /\b(?:experience|expertise|background|knowledge|familiar(?:ity)?|proficien\w*|track\s+record|foundations?|you\s+have|you(?:'|’)ve|must\s+have|required|understanding\s+of)\b/i;
const NICE_HEADER_RE = /^(?:[-•*]\s*)?(?:nice[\s-]+to[\s-]+haves?|preferred(?:\s+(?:qualifications|skills|requirements))?|bonus(?:\s+points)?|pluses|it(?:'|’)s\s+a\s+plus|extra\s+credit)\b[^a-z]*$/i;
const ANY_HEADER_RE = /^[^a-z]*[A-Z][A-Za-z’' ,&/()-]{2,60}:?\s*$/;

function candidateCorpus(profile = {}, evidenceBank = null) {
  const bank = evidenceBank || {};
  const bankText = [
    ...(bank.skills || []).map((s) => (typeof s === "string" ? s : `${s.canonical || ""} ${s.name || ""}`)),
    ...(bank.evidence || []).flatMap((e) => [e.text, e.defaultBullet, ...(e.tools || []), ...(e.keywords || [])]),
    ...(bank.roles || []).flatMap((r) => [r.title, r.summary]),
    ...(bank.personalProjects || []).flatMap((p) => [p.name, p.summary, p.description])
  ];
  return `${buildResumeCorpus(profile)} ${bankText.filter(Boolean).join(" ").toLowerCase()}`;
}

// Domains the posting's requirements ask for that the candidate shows no sign of.
export function missingRequiredDomains(description = "", profile = {}, evidenceBank = null) {
  const lines = String(description || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const required = new Set();
  let inNice = false;
  for (const line of lines) {
    if (NICE_HEADER_RE.test(line)) {
      inNice = true;
      continue;
    }
    // Another short header ends the nice-to-have list.
    if (inNice && ANY_HEADER_RE.test(line) && !/^[-•*]/.test(line)) inNice = false;
    if (inNice || !REQUIREMENT_LINE_RE.test(line)) continue;
    // "Experience using AI to solve fraud problems is a plus" is still a nice-to-have.
    if (/\b(?:a\s+plus|nice\s+to\s+have|bonus|preferred)\b/i.test(line)) continue;
    for (const { domain, re } of DOMAIN_REQUIREMENTS) if (re.test(line)) required.add(domain);
  }
  if (!required.size) return [];
  const corpus = candidateCorpus(profile, evidenceBank);
  return DOMAIN_REQUIREMENTS.filter(({ domain, re }) => required.has(domain) && !re.test(corpus)).map((d) => d.domain);
}

export function matchTargetRole(title = "", targetRoles = []) {
  const targets = (Array.isArray(targetRoles) ? targetRoles : []).map((r) => String(r || "").trim()).filter(Boolean);
  if (!targets.length || !String(title || "").trim()) return null;
  const family = roleFamily(title);
  const tokens = roleTokens(String(title).replace(/\bpre[- ]sales\b/gi, "presales"));
  const offTrack = offTrackWords(tokens);
  const hasMts = /\b(member of technical staff|mts)\b/i.test(title);
  for (const target of targets) {
    const tFamily = roleFamily(target);
    if (tFamily && tFamily !== family) continue;
    const tTokens = roleTokens(String(target).replace(/\bpre[- ]sales\b/gi, "presales"));
    if (tTokens.has("ai") && !tokens.has("ai")) continue;
    if (offTrack.some((w) => !tTokens.has(w))) continue;
    if ([...tokens].some((w) => SPECIALTY_ROLE_WORDS.has(w) && !tTokens.has(w) && !(w === "frontend" && tTokens.has("fullstack")))) continue;
    const matchesCoreSwe = tTokens.size === 1 && tTokens.has("software") && (hasMts || [...tokens].some((w) => CORE_SWE_TOKENS.has(w)));
    if (tTokens.size === 0 || matchesCoreSwe || [...tTokens].some((w) => tokens.has(w))) return { matched: true, role: target };
  }
  return { matched: false, role: null };
}

const OR_ALTERNATIVE_GROUPS = [
  ["Python", "TypeScript", "JavaScript", "C++", "C#", "Go", "Rust", "Java", "Ruby", "Scala", "Kotlin", "Swift"],
  ["AWS", "GCP", "Azure", "AWS EC2", "AWS S3", "AWS ECS", "AWS Lambda", "Google Cloud Storage"],
  ["React", "Angular", "Vue.js", "Next.js"],
  ["FastAPI", "Django", "Flask"],
  ["PostgreSQL", "SQL", "MongoDB", "Redis", "Snowflake", "BigQuery", "ClickHouse"],
  ["PyTorch", "TensorFlow", "JAX"],
  ["OpenTelemetry", "Observability & Telemetry"],
  ["Airflow", "Dagster", "Prefect", "Temporal"],
  ["LangGraph", "LangChain", "LlamaIndex", "AutoGen", "Autogen"]
];

const EXTRA_CANONICAL_ALIASES = {
  "aws ec2": ["aws ec2", "ec2"],
  "aws s3": ["aws s3", "s3"],
  "aws ecs": ["aws ecs", "ecs"],
  "aws lambda": ["aws lambda", "lambda"],
  "google cloud storage": ["google cloud storage", "gcs"],
  opentelemetry: ["opentelemetry", "datadog", "prometheus", "grafana", "observability"],
  autogen: ["autogen", "crewai"]
};

const OR_ALIAS_BY_CANONICAL = (() => {
  const map = new Map();
  for (const item of TECH_KEYWORD_DICTIONARY) {
    map.set(item.canonical.toLowerCase(), item.aliases);
  }
  for (const [key, aliases] of Object.entries(EXTRA_CANONICAL_ALIASES)) {
    map.set(key, aliases);
  }
  return map;
})();

const SENTENCE_SPLIT_RE = /(?<=[.!?])(?<!\be\.g\.)(?<!\bi\.e\.)(?<!\b[A-Z]\.)\s+|\n+/;
const OR_CLAUSE_RE = /\bor\b|\/|\bsuch as\b|\be\.?g\.?\b|\bat least one\b|\bone or more\b|\bany of\b/i;
const OR_GROUPS_LOW = OR_ALTERNATIVE_GROUPS.map((group) => group.map((s) => s.toLowerCase()));
const OR_SKILL_REGEXES = (() => {
  const map = new Map();
  for (const group of OR_GROUPS_LOW) {
    for (const low of group) {
      if (map.has(low)) continue;
      if (low === "go") {
        map.set(low, [/\bgolang\b/i, /(?<![A-Za-z0-9_.+#-])Go(?![A-Za-z0-9_+#-])/]);
      } else if (low === "java") {
        map.set(low, [/(?<![A-Za-z0-9_.+#-])java(?![A-Za-z0-9_+#-])(?!script)/i]);
      } else {
        const aliases = OR_ALIAS_BY_CANONICAL.get(low) || [low];
        map.set(
          low,
          aliases
            .map((alias) => alias.trim())
            .filter(Boolean)
            .map((clean) => new RegExp(`(?<![A-Za-z0-9_.+#-])${escapeRegex(clean)}(?![A-Za-z0-9_+#-])`, "i"))
        );
      }
    }
  }
  return map;
})();

function sentenceHasSkill(sentence, canonicalLow) {
  const regexes = OR_SKILL_REGEXES.get(canonicalLow);
  return regexes ? regexes.some((re) => re.test(sentence)) : false;
}

// Credits alternatives inside "Python, Go, or Rust" / "AWS, GCP, or Azure" OR-clauses when the
// candidate already satisfies a sibling from that group, without excusing standalone/"and" requirements.
function findSatisfiedOrAlternatives(description = "", matchedCanonicals = new Set(), gapCanonicals = null) {
  const matched = new Set([...matchedCanonicals].map((x) => String(x).toLowerCase()));
  if (matched.size === 0) return new Set();

  const gaps = gapCanonicals
    ? new Set([...gapCanonicals].map((x) => String(x).toLowerCase()).filter((x) => x && !matched.has(x)))
    : null;
  if (gaps && gaps.size === 0) return new Set();
  if (!OR_CLAUSE_RE.test(description)) return new Set();

  const relevantGroups = OR_GROUPS_LOW.map((group) => ({
    groupMatched: group.filter((s) => matched.has(s)),
    groupTargets: group.filter((s) => !matched.has(s) && (!gaps || gaps.has(s)))
  })).filter((g) => g.groupMatched.length > 0 && g.groupTargets.length > 0);
  if (!relevantGroups.length) return new Set();

  const satisfiedInOr = new Set();
  const requiredStandalone = new Set();
  const sentences = String(description || "")
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    let hasOrCue = null;
    for (const { groupMatched, groupTargets } of relevantGroups) {
      const presentTargets = groupTargets.filter((s) => sentenceHasSkill(sentence, s));
      if (!presentTargets.length) continue;
      if (hasOrCue === null) hasOrCue = OR_CLAUSE_RE.test(sentence);
      if (hasOrCue && groupMatched.some((s) => sentenceHasSkill(sentence, s))) {
        for (const s of presentTargets) satisfiedInOr.add(s);
      } else {
        for (const s of presentTargets) requiredStandalone.add(s);
      }
    }
  }
  const result = new Set();
  for (const s of satisfiedInOr) {
    if (!requiredStandalone.has(s)) result.add(s);
  }
  return result;
}

export const ROLE_MISMATCH_CAP = 35;

export function evaluateJobMatch(jobMeta, profile, evidenceBank = null) {
  const title = (jobMeta.title || "").toLowerCase();
  const jd = (jobMeta.description || "").toLowerCase();
  const loc = (jobMeta.location || "").toLowerCase();

  const hasEvidenceBankData = Boolean(
    evidenceBank && ((Array.isArray(evidenceBank.skills) && evidenceBank.skills.length) || (Array.isArray(evidenceBank.evidence) && evidenceBank.evidence.length))
  );
  let bank = evidenceBank;
  if (!hasEvidenceBankData) {
    const fallback = buildEvidenceFromProfileFallback(profile);
    bank = {
      ...fallback,
      ...(evidenceBank?.workAuthorization ? { workAuthorization: evidenceBank.workAuthorization } : {}),
      ...(evidenceBank?.experienceSummary?.totalYearsText ? { experienceSummary: evidenceBank.experienceSummary } : {})
    };
  }
  const analysis = analyzeJobPosting(jobMeta, bank);
  const reqMap = mapRequirementsToEvidence(analysis, bank);
  const kw = analyzeJobKeywords(jobMeta.description || title, profile);

  const badExtraction = analysis.knockouts.find(
    (k) => k.code === "missing_or_short_jd" || k.code === "extraction_failed"
  );
  if (badExtraction) {
    return {
      matchScore: 0,
      mustHaveCoveragePct: 0,
      keywordCoveragePct: 0,
      mustHaveCount: 0,
      niceToHaveCount: 0,
      gaps: reqMap.gaps,
      eligible: false,
      holdReason: badExtraction.code,
      extractedSalaryMax: null,
      dealbreakers: [badExtraction.message],
      keywords: kw
    };
  }

  const dealbreakers = [];
  for (const phrase of profile?.preferences?.dealbreakerExcludeKeywords || []) {
    if (jd.includes(phrase.toLowerCase()) || title.includes(phrase.toLowerCase())) {
      dealbreakers.push(`Dealbreaker detected: "${phrase}"`);
    }
  }
  // Knockouts that only say the job asks for more experience are stretches for the score: they
  // lower it instead of sinking the job. Unclear sponsorship wording is shown on the job and held
  // for review at apply time, but does not sink the score. Everything stays in dealbreakers, so
  // apply-time holds are unchanged.
  const STRETCH_CODES = new Set(["minimum_years_conflict", "seniority_review"]);
  const REVIEW_ONLY_CODES = new Set(["sponsorship_ambiguous", "work_authorization_unconfirmed"]);
  const scoreBlockers = [...dealbreakers];
  const stretches = [];
  for (const ko of analysis.knockouts || []) {
    if (ko.code !== "missing_or_short_jd") {
      dealbreakers.push(ko.message);
      if (STRETCH_CODES.has(ko.code)) stretches.push(ko.message);
      else if (!REVIEW_ONLY_CODES.has(ko.code)) scoreBlockers.push(ko.message);
    }
  }

  // Extract salary range if listed
  let extractedSalaryMax = null;
  // The posting's own pay field counts too: many boards keep pay out of the description text.
  const salaryText = `${jobMeta.compensation || ""}\n${jobMeta.description || ""}`;
  const salMatches = [...salaryText.matchAll(/\$\s*(\d{2,3}),(\d{3})/g)];
  if (salMatches.length > 0) {
    const nums = salMatches.map((m) => parseInt(m[1] + m[2], 10)).filter((n) => n >= 50000 && n <= 900000);
    if (nums.length > 0) {
      extractedSalaryMax = Math.max(...nums);
      // Only a minimum the user saved counts; there is no assumed default.
      const minSalary = Number(profile?.preferences?.minSalary) || 0;
      if (minSalary > 0 && extractedSalaryMax < minSalary) {
        dealbreakers.push(
          `Listed max salary ($${extractedSalaryMax.toLocaleString()}) is below your $${minSalary.toLocaleString()} minimum.`
        );
        scoreBlockers.push(dealbreakers[dealbreakers.length - 1]);
      }
    }
  }

  // Mostly evidence-backed must-have coverage, plus how much of the posting's wider skill list
  // your profile covers, without penalizing satisfied OR-choice alternatives ("Python, Go, or Rust").
  const PRIOR_WEIGHT = 2;
  const smoothed = (got, total) => ((got + 0.5 * PRIOR_WEIGHT) / (total + PRIOR_WEIGHT)) * 100;
  const mustMaps = reqMap.mustHaveMappings || [];
  const niceMaps = reqMap.niceToHaveMappings || [];
  const matchedCanonicals = new Set([
    ...[...mustMaps, ...niceMaps].filter((m) => (Number(m.weight) || 0) > 0).map((m) => String(m.canonical || "").toLowerCase()),
    ...(kw.matched || []).map((item) => String(item.keyword || "").toLowerCase())
  ]);
  const gapCanonicals = new Set([
    ...[...mustMaps, ...niceMaps].filter((m) => m.label === "Gap").flatMap((m) => [m.canonical, m.requirement].filter(Boolean)),
    ...(kw.missing || []).map((item) => item.keyword),
    ...(reqMap.gaps || []).map((g) => g?.canonical || g?.requirement || String(g))
  ]);
  const satisfiedOrSet = findSatisfiedOrAlternatives(jobMeta.description || "", matchedCanonicals, gapCanonicals);
  const keepMap = (m) => m.label !== "Gap" || !satisfiedOrSet.has(String(m.canonical || m.requirement || "").toLowerCase());
  const effectiveMustMaps = mustMaps.filter(keepMap);
  const effectiveNiceMaps = niceMaps.filter(keepMap);
  const reqTotal = effectiveMustMaps.length * 2 + effectiveNiceMaps.length;
  const reqGot = effectiveMustMaps.reduce((sum, m) => sum + 2 * (Number(m.weight) || 0), 0) + effectiveNiceMaps.reduce((sum, m) => sum + (Number(m.weight) || 0), 0);
  const effectiveKwMissing = (kw.missing || []).filter((item) => !satisfiedOrSet.has(String(item.keyword || "").toLowerCase()));
  const kwTotal = (kw.matched || []).length + effectiveKwMissing.length;
  const kwPctRaw = kwTotal ? smoothed((kw.matched || []).length, kwTotal) : null;
  // No must-have skills found: the keyword coverage is the only evidence, not a 0% must-have score.
  const evidencePct = reqTotal ? smoothed(reqGot, reqTotal) : kwPctRaw ?? reqMap.mustHaveCoveragePct;
  const keywordPct = kwPctRaw ?? evidencePct;
  let matchScore = 0.7 * evidencePct + 0.3 * keywordPct;
  if (kw.totalDetected === 0 && analysis.mustHaves.length === 0) {
    matchScore = 0;
  }
  // Experience asked above the verified years: one year short is a small stretch, two a big one,
  // three or more puts the job out of reach. A Senior title with no stated bar costs a little.
  const verifiedYears = verifiedExperience(bank).years;
  const askedYears = extractMinimumYearsRequired(jobMeta.description || "").filter((y) => y > 0 && y <= 15);
  const yearsGap = verifiedYears !== null && askedYears.length ? Math.max(...askedYears) - verifiedYears : null;
  if (yearsGap !== null && yearsGap > 0) {
    matchScore -= yearsGap >= 3 ? 40 : yearsGap >= 2 ? 20 : 8;
    // Any stated gap makes the job a stretch at best; three or more years puts it out of reach.
    matchScore = Math.min(matchScore, yearsGap >= 3 ? YEARS_OUT_OF_REACH_CAP : YEARS_STRETCH_CAP);
  } else if (yearsGap === null && stretches.length && verifiedYears !== null && verifiedYears < 5) {
    matchScore -= 5;
  }
  // A location the user ruled out (e.g. "NJ"), named in the job's location or title, blocks the job
  // unless one of the user's preferred locations is also listed.
  const excludedLocHit = excludedLocationHit(jobMeta, profile);
  if (excludedLocHit) {
    dealbreakers.push(`Location is in an area you excluded (${excludedLocHit}).`);
    scoreBlockers.push(dealbreakers[dealbreakers.length - 1]);
  }
  // A hard blocker (seniority, sponsorship, a dealbreaker phrase, salary below your minimum)
  // means you most likely can't take this job, so it can never look like a strong match.
  if (scoreBlockers.length > 0) matchScore = Math.min(matchScore, 20);

  const roleFit = matchTargetRole(jobMeta.title || "", profile?.preferences?.targetRoles);
  if (roleFit && !roleFit.matched) matchScore = Math.min(matchScore, ROLE_MISMATCH_CAP);
  // Focus areas the user saved (e.g. LLM evaluation, agents): a job that mentions none of them can
  // still be a fit, but it should not rank with the jobs that do.
  const focusMiss = focusKeywordMiss(jobMeta, profile);
  if (focusMiss) matchScore = Math.min(matchScore, FOCUS_MISS_CAP);
  // A specialist domain the posting requires and the profile never shows makes it a stretch at best.
  const domainGaps = missingRequiredDomains(jobMeta.description || "", profile, bank);
  if (domainGaps.length) {
    matchScore = Math.min(matchScore - DOMAIN_GAP_PENALTY * domainGaps.length, DOMAIN_GAP_CAP);
  }

  const prefLocs = (profile?.preferences?.preferredLocations || []).map((l) => String(l).toLowerCase()).filter(Boolean);
  const scope = loc ? locationScope(jobMeta.location || "") : "unknown";
  const locationMatch = !loc || prefLocs.some((pl) => loc.includes(pl)) || scope === "us" || (scope === "unknown" && /remote|hybrid/i.test(loc));
  if (!locationMatch) matchScore = Math.max(0, matchScore - 15);

  const primaryHoldReason =
    analysis.knockouts?.[0]?.code || (reqMap.mustHaveCoveragePct < 75 ? "low_must_have_coverage" : null);
  const visibleGaps = (reqMap.gaps || []).filter((g) => !satisfiedOrSet.has(String(g).toLowerCase()));

  return {
    matchScore: Math.min(100, Math.max(0, Math.round(matchScore))),
    roleFit,
    focusMiss,
    domainGaps,
    locationMatch,
    mustHaveCoveragePct: reqMap.mustHaveCoveragePct,
    keywordCoveragePct: kw.keywordCoveragePct,
    mustHaveCount: mustMaps.length,
    niceToHaveCount: niceMaps.length,
    gaps: visibleGaps,
    eligible: dealbreakers.length === 0 && reqMap.mustHaveCoveragePct >= 75,
    holdReason: primaryHoldReason,
    extractedSalaryMax,
    dealbreakers,
    scoreBlockers: [...new Set(scoreBlockers)],
    stretches: [...new Set(stretches)],
    yearsGap,
    keywords: { ...kw, missing: effectiveKwMissing }
  };
}
