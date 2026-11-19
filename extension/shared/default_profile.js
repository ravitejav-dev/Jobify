// Jobify Pre-Analyzed Candidate Profile & Vault (aligned with master-profile.md)

export const PROFILE_SCHEMA_VERSION = 6;
export const SETTINGS_SCHEMA_VERSION = 4;

export const DEFAULT_SETTINGS = {
  settingsSchemaVersion: SETTINGS_SCHEMA_VERSION,
  geminiApiKey: "", // Loaded from gitignored shared/local_secrets.json or entered once in Jobify Vault UI
  primaryModel: "gemini-3.5-flash",
  proModel: "gemini-3-flash-preview",
  enableSmartFallback: true,
  fallbackChain: [
    "gemini-3.5-flash",
    "gemini-3-flash-preview",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest"
  ],
  companionServerUrl: "http://127.0.0.1:18765",
  autoShowCopilotWidget: true,
  autoSaveSubmittedJobs: true,
  autoAttachResumePdf: true,
  autoSubmitEnabled: true,
  tailoringDryRun: true, // Always starts ON: prepares verified resume/answers without submitting until user turns it off
  minMustHaveCoveragePct: 75,
  dailyAutoSubmitCap: 10,
  company30DayCap: 2,
  maxJobAgeHours: 48,
  handsFreePortalAutoApply: false,
  duplicateApplyGuard: true,
  defaultResumeVariant: "one_page", // "one_page" | "master"
  autopilotMode: "full_auto" // "full_auto" | "safe_review"
};

export const DEFAULT_CREDENTIALS_VAULT = {
  portalEmail: "ravitejavelanati11@gmail.com",
  portalPassword: "", // Loaded from gitignored shared/local_secrets.json or entered once in Jobify Vault UI
  gmailAppPassword: "",
  autoFillPortalSignups: true
};

export const DEFAULT_PROFILE = {
  profileSchemaVersion: PROFILE_SCHEMA_VERSION,
  personal: {
    firstName: "Raviteja",
    middleName: "",
    lastName: "Velanati",
    fullName: "Raviteja Velanati",
    preferredName: "Ravi",
    pronouns: "He/Him",
    email: "ravitejavelanati11@gmail.com",
    phone: "(774) 810-8481",
    phoneDigits: "7748108481",
    phoneCountryCode: "+1",
    streetAddress: "39861 Potrero Dr",
    city: "Newark",
    state: "California",
    stateCode: "CA",
    postalCode: "94560",
    country: "United States",
    locationDisplay: "Newark, California, United States",
    linkedin: "https://www.linkedin.com/in/raviteja-velanati/",
    linkedinAlt: "https://www.linkedin.com/in/ravitejavelanati",
    github: "https://github.com/ravitejav-dev",
    portfolio: "https://3-d-portfolio-999a6bwm3-ravitejav-devs-projects.vercel.app",
    currentCompany: "GlobalLogic (Client: Google)",
    currentTitle: "Software Developer",
    yearsOfExperience: "3",
    yearsOfExperienceInt: "3",
    yearsOfExperienceRange: "about 3 years",
    totalYearsNumeric: 3,
    highestDegree: "Master's Degree",
    headline: "AI Engineer | LLM Evaluation, AI Safety and Agentic AI Testing"
  },

  workAuthAndEEO: {
    workAuthConfirmed: true, // Confirmed H-1B requiring employer-sponsored H-1B transfer
    authorizedUS: "Yes",
    requireSponsorship: "Yes",
    visaStatus: "H-1B",
    requiresH1BTransfer: true,
    citizenship: "India",
    willingToRelocate: "Yes",
    workArrangement: "Hybrid / Remote / On-site",
    earliestStartDate: "2 weeks notice",
    noticePeriodWeeks: "2",
    useJdSalaryWhenAvailable: true,
    desiredSalaryMin: 120000,
    desiredSalaryMax: 140000,
    desiredSalaryTarget: 120000,
    desiredSalaryRangeNumeric: "120000-140000",
    desiredSalaryDisplay: "$120,000 - $140,000",
    desiredHourlyMin: 50,
    desiredHourlyMax: 60,
    desiredHourlyTarget: 50,
    desiredHourlyDisplay: "$50/hr",
    desiredHourlyRangeDisplay: "$50/hr - $60/hr",
    governmentOrClearance: "No",
    securityClearance: "No",
    relativesAtCompany: "No",
    nonCompeteRestriction: "No",
    gender: "Male",
    hispanicOrLatino: "No",
    raceEthnicity: "Asian",
    sexualOrientation: "Straight",
    lgbtq: "No",
    transgender: "No",
    veteranStatus: "I am not a protected veteran",
    disabilityStatus: "No, I do not have a disability and have not had one in the past",
    howDidYouHear: "LinkedIn",
    previouslyEmployedAtCompany: "No",
    over18: "Yes",
    backgroundCheckConsent: "",
    backgroundCheckConfirmed: false
  },

  preferences: {
    targetRoles: [
      "AI Engineer",
      "Generative AI Engineer",
      "AI/ML Platform Engineer",
      "Software Engineer (AI)",
      "Machine Learning Engineer",
      "Data Engineer"
    ],
    preferredLocations: [
      "San Francisco",
      "Bay Area",
      "Santa Clara",
      "Sunnyvale",
      "Mountain View",
      "Palo Alto",
      "San Jose",
      "Menlo Park",
      "Newark",
      "California",
      "Remote",
      "Seattle",
      "New York"
    ],
    minSalary: 115000,
    dealbreakerExcludeKeywords: [
      "US Citizens Only",
      "Active Top Secret Clearance",
      "TS/SCI",
      "Principal 12+ years",
      "Unpaid Internship"
    ]
  },

  summary:
    "Software developer with about 3 years of experience, 2 of them building LLM evaluation, AI safety and agent-testing infrastructure for Google AI through GlobalLogic. Built 13 full-stack sandbox web apps for testing browser AI agents, synthetic data pipelines across 48 personas and 9 cloud services, and human evaluation tooling in Python and TypeScript. Ranked #1 of 11 engineers in platform throughput.",

  summaryShort:
    "Software developer with about 3 years of experience, 2 of them building LLM evaluation, AI safety and agent-testing infrastructure for Google AI through GlobalLogic. Built 13 full-stack sandbox web apps, synthetic data pipelines across 48 personas and 9 cloud services, and evaluation tooling in Python and TypeScript. Ranked #1 of 11 engineers in platform throughput.",

  skillsCategories: {
    Languages: ["Python", "TypeScript", "JavaScript", "C++", "Go", "C#", "SQL", "HTML5", "CSS3"],
    "AI and LLM": [
      "LLM Evaluation",
      "Agentic AI Testing",
      "AI Safety",
      "Prompt Engineering",
      "Prompt Injection Testing",
      "RAG",
      "LangGraph",
      "LangChain",
      "PyTorch",
      "promptfoo",
      "Synthetic Data Pipelines",
      "Human-in-the-Loop (HITL) Evaluation"
    ],
    "Frameworks and Tools": [
      "Angular",
      "React",
      "Node.js",
      "FastAPI",
      "Playwright",
      ".NET",
      "Google Apps Script",
      "textproto",
      "Google3",
      "Unity",
      "Git"
    ],
    "Cloud and DevOps": ["Google Cloud Storage (GCS)", "AWS Lambda", "Docker", "Kubernetes", "CI/CD"]
  },

  allSkillsFlat: [
    "Python", "TypeScript", "JavaScript", "C++", "Go", "C#", "SQL", "HTML5", "CSS3",
    "Angular", "React", "Node.js", "FastAPI", "Playwright", ".NET", "Google Apps Script",
    "textproto", "Google3", "Cider", "Piper", "CitC", "Blaze", "Critique", "Unity", "Git",
    "Google Cloud Storage", "GCS", "AWS Lambda", "Docker", "Kubernetes", "CI/CD",
    "PyTorch", "LangGraph", "LangChain", "RAG", "promptfoo", "YAML",
    "LLM Evaluation", "Agentic AI Testing", "AI Safety", "Prompt Engineering",
    "Prompt Injection Testing", "Synthetic Data Pipelines", "Human-in-the-Loop (HITL) Evaluation"
  ],

  workExperience: [
    {
      id: "role_globallogic",
      company: "GlobalLogic (Client: Google)",
      title: "Software Developer",
      location: "Santa Clara, CA",
      startMonth: "10",
      startYear: "2024",
      startDateDisplay: "Oct 2024",
      endMonth: "",
      endYear: "",
      endDateDisplay: "Present",
      period: "Oct 2024 - Present",
      currentlyWorking: true,
      employmentType: "Full-time",
      highlights: [
        "Built and deployed 13 full-stack sandboxed web apps (e-commerce, fintech, food delivery, messaging) in TypeScript and Angular to evaluate autonomous browser AI agents and reproduce edge cases safely.",
        "Created a synthetic data seeding framework that injects longitudinal user histories for 48 multi-modal personas across 9 cloud services, with Playwright automation handling login for every test account.",
        "Built a Python data integrity QA suite auditing post-injection state across all 9 services, confirming 100% numerical accuracy between source datasets and target accounts.",
        "Ranked #1 of 11 developers in platform throughput, delivering 2,000+ ingestion and extraction batches across 460+ evaluation workflows with zero queue backlog.",
        "Built React and TypeScript telemetry dashboards cutting mean time to diagnosis by about 60%, and warm-pool Docker and Kubernetes infrastructure cutting sandbox initialization latency by 70%."
      ],
      subProjects: [
        {
          id: "proj_gl_a",
          name: "Responsible AI and Novel AI Testing",
          period: "Nov 2025 - Present",
          bullets: [
            "Built and deployed 13 full-stack sandboxed web apps in TypeScript and Angular to evaluate autonomous browser AI agents and reproduce edge cases safely.",
            "Created a synthetic data seeding framework injecting longitudinal user histories for 48 multi-modal personas across 9 cloud services with Playwright login automation.",
            "Built a Python data integrity QA suite auditing post-injection state across all 9 services with 100% numerical accuracy.",
            "Built React and TypeScript telemetry dashboards cutting mean time to diagnosis by about 60%, and warm-pool Docker and Kubernetes infrastructure cutting latency by 70%."
          ]
        },
        {
          id: "proj_gl_b",
          name: "Evaluation Plugins and Data Solutions",
          period: "Aug 2025 - Sep 2026",
          bullets: [
            "Ranked #1 of 11 developers in platform throughput, delivering 2,000+ ingestion and extraction batches across 460+ evaluation workflows with zero queue backlog.",
            "Configured Side-by-Side (SxS) human rating interfaces across 19 custom plugin builds using textproto for multi-model comparisons and indirect prompt injection evaluations.",
            "Owned Python ingestion, extraction and deduplication scripts across 80+ multi-stage curation workflows, completing 200+ deliveries including 55 P0 requests."
          ]
        },
        {
          id: "proj_gl_c",
          name: "LLM Serving and Prompt Engineering",
          period: "Oct 2024 - Aug 2025",
          bullets: [
            "Maintained Python and C++ backend services serving large language models at low latency under heavy production load.",
            "Designed automated LLM robustness evaluations to detect prompt injection and instruction-contradiction vulnerabilities.",
            "Built a YAML editor and Promptfoo Analyzer validating promptfoo configurations and aggregating results to guide A/B prompt optimization in CI/CD pipelines."
          ]
        }
      ]
    },
    {
      id: "role_massdigi",
      company: "MassDigi at WPI",
      title: "Game Developer",
      location: "Worcester, MA",
      startMonth: "05",
      startYear: "2023",
      startDateDisplay: "May 2023",
      endMonth: "08",
      endYear: "2023",
      endDateDisplay: "Aug 2023",
      period: "May 2023 - Aug 2023",
      currentlyWorking: false,
      employmentType: "Internship",
      highlights: [
        "Built AI-driven NPC behavior in Unity and C# using finite state machines and behavior trees while collaborating directly with designers.",
        "Created in-editor debugging controllers and logging tools to reproduce AI anomalies quickly.",
        "Profiled and optimized object pooling and memory allocation, sustaining 60+ FPS and resolving 30+ integration defects in agile sprints."
      ]
    },
    {
      id: "role_wipro",
      company: "Wipro",
      title: "Software Engineering Intern (.NET Full-Stack)",
      location: "Hyderabad, India",
      startMonth: "03",
      startYear: "2022",
      startDateDisplay: "Mar 2022",
      endMonth: "08",
      endYear: "2022",
      endDateDisplay: "Aug 2022",
      period: "Mar 2022 - Aug 2022",
      currentlyWorking: false,
      employmentType: "Internship",
      highlights: [
        "Developed web applications and backend services in C# and SQL on the .NET stack under structured mentoring and passed technical assessments."
      ]
    }
  ],

  projects: [
    {
      id: "proj_agentic_eval",
      name: "Agentic AI Evaluation & Trajectory Analysis Platform",
      stack: "Python, LangGraph, LangChain, FastAPI, Docker, Kubernetes, RAG",
      bullets: [
        "Benchmarks LLM and multi-agent behavior across 10K+ test cases daily in containerized sandboxes, preventing capability drift across 12+ model iterations.",
        "Implemented automated retry logic and outcome analysis parsing tool-call sequences and reasoning traces, eliminating 95%+ of silent failures."
      ]
    },
    {
      id: "proj_dev_tooling",
      name: "AI-Native Developer Tooling & Automated Test Harness",
      stack: "Python, React, TypeScript, FastAPI, Docker, AWS Lambda, CI/CD",
      bullets: [
        "Built a backend service turning natural-language specs into structured coding sequences and CI/CD test workflows, cutting feature-to-production time 40%.",
        "Implemented strict output parsing, API-first access, and security guardrails across 30+ automation plugins used by 8+ internal teams."
      ]
    }
  ],

  education: [
    {
      id: "edu_clark",
      school: "Clark University",
      degree: "Master of Science (M.S.)",
      degreeShort: "M.S.",
      fieldOfStudy: "Computer Science",
      gpa: "3.5",
      gpaScale: "4.0",
      location: "Worcester, MA",
      startMonth: "01",
      startYear: "2023",
      endMonth: "12",
      endYear: "2024",
      period: "Jan 2023 - Dec 2024",
      coursework: "Applied Data Analytics, Software Engineering, Design & Analysis of Algorithms, Data Visualization, Cyber Security Fundamentals, Network Architecture & Design"
    },
    {
      id: "edu_mallareddy",
      school: "Malla Reddy Engineering College and Management Sciences",
      degree: "Bachelor of Technology (B.Tech)",
      degreeShort: "B.Tech",
      fieldOfStudy: "Computer Science and Engineering",
      gpa: "3.6",
      gpaScale: "4.0",
      location: "Hyderabad, India",
      startMonth: "08",
      startYear: "2018",
      endMonth: "05",
      endYear: "2022",
      period: "Aug 2018 - May 2022",
      coursework: "Computer Science & Engineering"
    }
  ],

  certifications: [
    "Google Gemini for Developers",
    "Microsoft Azure AI Essentials Professional Certificate (Microsoft and LinkedIn)",
    "Pair Programming with AI",
    "Walmart USA: Advanced Software Engineering (virtual job simulation)",
    "Datacom: Software Development (virtual job simulation)"
  ],

  resumes: [
    {
      id: "one_page",
      name: "standard_resume_verified.pdf",
      label: "Verified 1-Page AI Engineer Resume (Standard Fallback)",
      assetPath: "shared/standard_resume_verified.pdf",
      isDefault: true
    }
  ]
};

export const DEFAULT_SAVED_ANSWERS = [
  {
    id: "sa_why_role",
    questionPattern: "why are you (interested|excited)|why do you want|what excites you|excited to join",
    questionLabel: "Why are you interested in this role / company?",
    answer:
      "I spend my work building LLM evaluation infrastructure, sandboxed web apps for browser AI agents, and synthetic data pipelines for Google AI through GlobalLogic, where I ranked #1 of 11 developers in platform throughput across 2,000+ batches. I want to bring this Python, TypeScript, and evaluation tooling experience to your engineering team.",
    tags: ["motivation", "general"]
  },
  {
    id: "sa_complex_project",
    questionPattern:
      "challenging project|proud of|complex.*(system|platform)|architected|technical (accomplishment|achievement)|exceptional ability|tell us about something you built",
    questionLabel: "Describe a complex technical project or system you built.",
    answer:
      "Supporting Google AI through GlobalLogic, I built 13 full-stack sandboxed web apps in TypeScript and Angular for evaluating autonomous browser AI agents and created a synthetic data seeding framework across 48 multi-modal personas and 9 cloud services backed by a Python data integrity QA suite enforcing 100% numerical accuracy.",
    tags: ["technical", "architecture", "ai"]
  },
  {
    id: "sa_llm_eval",
    questionPattern: "llm|genai|generative ai|agent|rag|evaluation|prompt",
    questionLabel: "Describe your experience with LLMs, Agents, and AI Evaluation.",
    answer:
      "Over 2 years in LLM evaluation at GlobalLogic (Client: Google), I built 13 full-stack browser-agent evaluation sandboxes, Side-by-Side (SxS) human rating interfaces across 19 custom plugin builds, adversarial evaluation suites catching 40+ edge cases in production Gemini models, and promptfoo CI/CD analyzers.",
    tags: ["ai", "llm", "agents"]
  },
  {
    id: "sa_salary",
    questionPattern: "salary|compensation|pay expectation|total comp",
    questionLabel: "What are your salary / compensation expectations?",
    answer: "$120,000 - $140,000",
    tags: ["compensation"]
  },
  {
    id: "sa_start_date",
    questionPattern: "when can you start|earliest start date|notice period|availability",
    questionLabel: "When can you start / what is your notice period?",
    answer: "I can start within 2 weeks of an offer.",
    tags: ["logistics"]
  },
  {
    id: "sa_location",
    questionPattern: "relocat|hybrid|on-site|in office|commute",
    questionLabel: "Are you comfortable with on-site/hybrid work or relocation?",
    answer: "Yes — I am currently based in Newark, CA (San Francisco Bay Area) and open to hybrid, on-site, or remote roles.",
    tags: ["location"]
  },
  {
    id: "sa_pod_focus",
    questionPattern: "preferred.*(pod|team|focus area)|engineering pod|systems focus area",
    questionLabel: "Preferred engineering pod or systems focus area",
    answer: "AI Evaluation, Agent Tooling, and Synthetic Data Infrastructure — building full-stack browser-agent evaluation sandboxes and Python/TypeScript validation pipelines.",
    tags: ["team", "pod"]
  }
];
