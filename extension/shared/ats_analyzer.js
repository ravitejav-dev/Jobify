// Deterministic + Semantic ATS Keyword Scanner, Evidence-Grounded Coverage Scorer & Dealbreaker Engine
import { analyzeJobPosting, mapRequirementsToEvidence } from "./verified_tailor.js";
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
  { canonical: "Hugging Face", aliases: ["hugging face", "huggingface", "transformers"] },
  { canonical: "vLLM & Inference Serving", aliases: ["vllm", "tensorrt", "triton", "model serving", "llm serving", "inference optimization"] },
  { canonical: "Ray", aliases: ["ray", "anyscale"] },
  { canonical: "CUDA & GPU Optimization", aliases: ["cuda", "gpu", "nccl"] },
  { canonical: "MLflow", aliases: ["mlflow", "weights & biases", "wandb", "experiment tracking"] },
  { canonical: "Multimodal AI", aliases: ["multimodal", "multi-modal", "video processing", "vision-language", "audio processing", "ocr"] },
  // Data, Storage & Vector DBs
  { canonical: "Vector Databases", aliases: ["vector database", "vector search", "embeddings", "pinecone", "weaviate", "pgvector", "milvus", "faiss", "qdrant", "chromadb"] },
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
  { canonical: "Observability & Telemetry", aliases: ["observability", "telemetry", "opentelemetry", "prometheus", "grafana", "datadog", "distributed tracing", "monitoring"] }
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

function matchesAlias(haystack, alias) {
  if (alias.startsWith(" ") || alias.endsWith(" ")) {
    return haystack.includes(alias);
  }
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i");
  return re.test(haystack);
}

export function analyzeJobKeywords(jobDescription, profile, customResumeObj = null) {
  const jdLower = ` ${(jobDescription || "").toLowerCase()} `;
  const resumeLower = buildResumeCorpus(profile, customResumeObj);

  const matched = [];
  const missing = [];

  for (const item of TECH_KEYWORD_DICTIONARY) {
    let jdHits = 0;
    for (const alias of item.aliases) {
      if (matchesAlias(jdLower, alias)) {
        const escaped = alias.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const countMatches = jdLower.match(new RegExp(escaped, "gi"));
        jdHits += countMatches ? countMatches.length : 1;
      }
    }
    if (jdHits > 0) {
      const inResume =
        matchesAlias(resumeLower, item.canonical.toLowerCase()) ||
        item.aliases.some((alias) => matchesAlias(resumeLower, alias));
      if (inResume) {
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

function buildEvidenceFromProfileFallback(profile = {}) {
  const skills = (profile.allSkillsFlat || []).map((name) => ({
    name,
    aliases: [],
    status: "confirmed"
  }));
  const expTexts = (profile.workExperience || []).flatMap((w, wi) => [
    ...(w.highlights || []).map((text, bi) => ({ id: `prof_${wi}_${bi}`, roleId: w.id || `role_${wi}`, text })),
    ...(w.subProjects || []).flatMap((sp, si) =>
      (sp.bullets || []).map((text, bi) => ({ id: `prof_${wi}_${si}_${bi}`, roleId: w.id || `role_${wi}`, text }))
    )
  ]);
  const projTexts = (profile.projects || []).flatMap((p, pi) =>
    (p.bullets || []).map((text, bi) => ({ id: `proj_${pi}_${bi}`, roleId: "projects", text: `${text} ${p.stack || ""}` }))
  );
  const expEvidence = [...expTexts, ...projTexts].map((item) => ({
    ...item,
    tools: skills.filter((s) => matchesAlias(` ${item.text.toLowerCase()} `, s.name.toLowerCase())).map((s) => s.name),
    keywords: [],
    status: "confirmed"
  }));
  return {
    workAuthorization: {
      status: profile?.workAuthAndEEO?.workAuthConfirmed === true ? "confirmed" : "unconfirmed",
      requiresSponsorship: profile?.workAuthAndEEO?.requireSponsorship === "Yes"
    },
    skills,
    evidence: expEvidence
  };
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

export function matchTargetRole(title = "", targetRoles = []) {
  const targets = (Array.isArray(targetRoles) ? targetRoles : []).map((r) => String(r || "").trim()).filter(Boolean);
  if (!targets.length || !String(title || "").trim()) return null;
  const family = roleFamily(title);
  const tokens = roleTokens(String(title).replace(/\bpre[- ]sales\b/gi, "presales"));
  const offTrack = offTrackWords(tokens);
  for (const target of targets) {
    const tFamily = roleFamily(target);
    if (tFamily && tFamily !== family) continue;
    const tTokens = roleTokens(String(target).replace(/\bpre[- ]sales\b/gi, "presales"));
    if (tTokens.has("ai") && !tokens.has("ai")) continue;
    if (offTrack.some((w) => !tTokens.has(w))) continue;
    if (tTokens.size === 0 || [...tTokens].some((w) => tokens.has(w))) return { matched: true, role: target };
  }
  return { matched: false, role: null };
}

export function evaluateJobMatch(jobMeta, profile, evidenceBank = null) {
  const title = (jobMeta.title || "").toLowerCase();
  const jd = (jobMeta.description || "").toLowerCase();
  const loc = (jobMeta.location || "").toLowerCase();

  const bank = evidenceBank || buildEvidenceFromProfileFallback(profile);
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
  for (const ko of analysis.knockouts || []) {
    if (ko.code !== "missing_or_short_jd") {
      dealbreakers.push(ko.message);
    }
  }

  // Extract salary range if listed
  let extractedSalaryMax = null;
  const salMatches = [...(jobMeta.description || "").matchAll(/\$\s*(\d{2,3}),(\d{3})/g)];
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
      }
    }
  }

  // Mostly evidence-backed must-have coverage, plus how much of the posting's wider skill list
  // your profile covers. A posting with two must-haves you both have is a good match, not a
  // perfect one, unless the rest of its skills are yours too.
  //
  // A posting that names only a few checkable requirements says little either way, so both parts
  // are pulled toward a neutral 50% until the posting names about six (must-haves count double).
  // Three matched skills out of three is a decent match, not a perfect one; 100 needs a long list
  // that is nearly all yours. Without this, thin postings filled the top of the feed at 100%.
  const PRIOR_WEIGHT = 6;
  const smoothed = (got, total) => ((got + 0.5 * PRIOR_WEIGHT) / (total + PRIOR_WEIGHT)) * 100;
  const mustMaps = reqMap.mustHaveMappings || [];
  const niceMaps = reqMap.niceToHaveMappings || [];
  const reqTotal = mustMaps.length * 2 + niceMaps.length;
  const reqGot = mustMaps.reduce((sum, m) => sum + 2 * (Number(m.weight) || 0), 0) + niceMaps.reduce((sum, m) => sum + (Number(m.weight) || 0), 0);
  const evidencePct = reqTotal ? smoothed(reqGot, reqTotal) : reqMap.mustHaveCoveragePct;
  const kwTotal = Number(kw.totalDetected) || 0;
  const keywordPct = kwTotal ? smoothed((kw.matched || []).length, kwTotal) : evidencePct;
  let matchScore = 0.7 * evidencePct + 0.3 * keywordPct;
  if (kw.totalDetected === 0 && analysis.mustHaves.length === 0) {
    matchScore = 0;
  }
  // A hard blocker (seniority, sponsorship, a dealbreaker phrase, salary below your minimum)
  // means you most likely can't take this job, so it can never look like a strong match.
  if (dealbreakers.length > 0) matchScore = Math.min(matchScore, 20);

  const roleFit = matchTargetRole(jobMeta.title || "", profile?.preferences?.targetRoles);
  if (roleFit && !roleFit.matched) matchScore = Math.min(matchScore, 40);

  const prefLocs = (profile?.preferences?.preferredLocations || []).map((l) => String(l).toLowerCase()).filter(Boolean);
  const scope = loc ? locationScope(jobMeta.location || "") : "unknown";
  const locationMatch = !loc || prefLocs.some((pl) => loc.includes(pl)) || scope === "us" || (scope === "unknown" && /remote|hybrid/i.test(loc));
  if (!locationMatch) matchScore = Math.max(0, matchScore - 15);

  const primaryHoldReason =
    analysis.knockouts?.[0]?.code || (reqMap.mustHaveCoveragePct < 75 ? "low_must_have_coverage" : null);

  return {
    matchScore: Math.min(100, Math.max(0, Math.round(matchScore))),
    roleFit,
    locationMatch,
    mustHaveCoveragePct: reqMap.mustHaveCoveragePct,
    keywordCoveragePct: kw.keywordCoveragePct,
    gaps: reqMap.gaps,
    eligible: dealbreakers.length === 0 && reqMap.mustHaveCoveragePct >= 75,
    holdReason: primaryHoldReason,
    extractedSalaryMax,
    dealbreakers,
    keywords: kw
  };
}
