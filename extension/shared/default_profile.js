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
  portalEmail: "candidate@example.com",
  portalPassword: "", // Loaded from gitignored shared/local_secrets.json or entered once in Jobify Vault UI
  gmailAppPassword: "",
  autoFillPortalSignups: true
};

// Fictional sample. Real profiles load from gitignored shared/local_profile.json.
export const DEFAULT_PROFILE = {
  "profileSchemaVersion": 6,
  "personal": {
    "firstName": "Jordan",
    "middleName": "",
    "lastName": "Example",
    "fullName": "Jordan Example",
    "preferredName": "Jordan",
    "pronouns": "",
    "email": "candidate@example.com",
    "phone": "(555) 010-0100",
    "phoneDigits": "5550100100",
    "phoneCountryCode": "+1",
    "streetAddress": "100 Example Street",
    "city": "Springfield",
    "state": "Illinois",
    "stateCode": "IL",
    "postalCode": "62701",
    "country": "United States",
    "locationDisplay": "Springfield, Illinois, United States",
    "linkedin": "https://www.linkedin.com/in/example",
    "linkedinAlt": "",
    "github": "https://github.com/example",
    "portfolio": "https://example.com",
    "currentCompany": "Example Software Co.",
    "currentTitle": "Software Engineer",
    "yearsOfExperience": "3",
    "yearsOfExperienceInt": "3",
    "yearsOfExperienceRange": "about 3 years",
    "totalYearsNumeric": 3,
    "highestDegree": "Bachelor's Degree",
    "headline": "Software Engineer | Web services and data tools"
  },
  "workAuthAndEEO": {
    "workAuthConfirmed": false,
    "authorizedUS": "",
    "requireSponsorship": "",
    "visaStatus": "",
    "requiresH1BTransfer": false,
    "citizenship": "",
    "willingToRelocate": "",
    "workArrangement": "",
    "earliestStartDate": "",
    "noticePeriodWeeks": "",
    "useJdSalaryWhenAvailable": true,
    "desiredSalaryMin": 0,
    "desiredSalaryMax": 0,
    "desiredSalaryTarget": 0,
    "desiredSalaryRangeNumeric": "",
    "desiredSalaryDisplay": "",
    "desiredHourlyMin": 0,
    "desiredHourlyMax": 0,
    "desiredHourlyTarget": 0,
    "desiredHourlyDisplay": "",
    "desiredHourlyRangeDisplay": "",
    "governmentOrClearance": "",
    "securityClearance": "",
    "relativesAtCompany": "",
    "nonCompeteRestriction": "",
    "gender": "",
    "hispanicOrLatino": "",
    "raceEthnicity": "",
    "sexualOrientation": "",
    "lgbtq": "",
    "transgender": "",
    "veteranStatus": "",
    "disabilityStatus": "",
    "howDidYouHear": "",
    "previouslyEmployedAtCompany": "",
    "over18": "",
    "backgroundCheckConsent": "",
    "backgroundCheckConfirmed": false
  },
  "preferences": {
    "targetRoles": [
      "Software Engineer",
      "Backend Engineer"
    ],
    "preferredLocations": [
      "Remote",
      "United States"
    ],
    "minSalary": 0,
    "dealbreakerExcludeKeywords": []
  },
  "summary": "Software engineer who builds reliable web services, internal tools and data pipelines.",
  "summaryShort": "Software engineer focused on web services and data tools.",
  "skillsCategories": {
    "Languages": [
      "Python",
      "TypeScript",
      "SQL"
    ],
    "Frameworks and Tools": [
      "React",
      "FastAPI",
      "Docker"
    ],
    "Cloud and DevOps": [
      "AWS",
      "GitHub Actions"
    ]
  },
  "allSkillsFlat": [
    "Python",
    "TypeScript",
    "SQL",
    "React",
    "FastAPI",
    "Docker",
    "AWS",
    "GitHub Actions"
  ],
  "workExperience": [
    {
      "id": "exp_example",
      "company": "Example Software Co.",
      "title": "Software Engineer",
      "location": "Remote",
      "startMonth": "01",
      "startYear": "2022",
      "startDateDisplay": "Jan 2022",
      "endMonth": "",
      "endYear": "",
      "endDateDisplay": "Present",
      "period": "Jan 2022 – Present",
      "currentlyWorking": true,
      "employmentType": "Full-time",
      "highlights": [
        "Built Python and TypeScript services for internal tools.",
        "Added automated tests and CI checks for a shared web app."
      ],
      "subProjects": []
    }
  ],
  "projects": [
    {
      "id": "proj_example",
      "name": "Example Task Tracker",
      "stack": "TypeScript, React, SQLite",
      "bullets": [
        "Built a small task tracker with offline sync."
      ]
    }
  ],
  "education": [
    {
      "id": "edu_example",
      "school": "Example State University",
      "degree": "Bachelor of Science",
      "degreeShort": "B.S.",
      "fieldOfStudy": "Computer Science",
      "gpa": "",
      "gpaScale": "",
      "location": "Springfield, IL",
      "startMonth": "",
      "startYear": "2016",
      "endMonth": "",
      "endYear": "2020",
      "period": "2016 – 2020",
      "coursework": []
    }
  ],
  "certifications": [],
  "resumes": [
    {
      "id": "one_page",
      "name": "standard_resume_verified.pdf",
      "label": "Verified 1-Page AI Engineer Resume (Standard Fallback)",
      "assetPath": "shared/standard_resume_verified.pdf",
      "isDefault": true
    }
  ]
};

export const SAMPLE_PROFILE_NAME = "Jordan Example";

export const DEFAULT_SAVED_ANSWERS = [
  {
    "id": "sa_why_role",
    "questionPattern": "why are you (interested|excited)|why do you want|what excites you|excited to join",
    "questionLabel": "Why are you interested in this role / company?",
    "answer": "The role matches the kind of reliable software I enjoy building, and I would like to learn more about the team.",
    "tags": [
      "motivation",
      "general"
    ]
  },
  {
    "id": "sa_complex_project",
    "questionPattern": "challenging project|proud of|complex.*(system|platform)|architected|technical (accomplishment|achievement)|exceptional ability|tell us about something you built",
    "questionLabel": "Describe a complex technical project or system you built.",
    "answer": "I built a web service with automated tests and clear monitoring, then improved its reliability with the team.",
    "tags": [
      "technical",
      "architecture",
      "ai"
    ]
  },
  {
    "id": "sa_llm_eval",
    "questionPattern": "llm|genai|generative ai|agent|rag|evaluation|prompt",
    "questionLabel": "Describe your experience with LLMs, Agents, and AI Evaluation.",
    "answer": "Describe only experience you have verified in your profile.",
    "tags": [
      "ai",
      "llm",
      "agents"
    ]
  },
  {
    "id": "sa_salary",
    "questionPattern": "salary|compensation|pay expectation|total comp",
    "questionLabel": "What are your salary / compensation expectations?",
    "answer": "Open to discussing a fair range for the role.",
    "tags": [
      "compensation"
    ]
  },
  {
    "id": "sa_start_date",
    "questionPattern": "when can you start|earliest start date|notice period|availability",
    "questionLabel": "When can you start / what is your notice period?",
    "answer": "I can start within 2 weeks of an offer.",
    "tags": [
      "logistics"
    ]
  },
  {
    "id": "sa_location",
    "questionPattern": "relocat|hybrid|on-site|in office|commute",
    "questionLabel": "Are you comfortable with on-site/hybrid work or relocation?",
    "answer": "I am open to remote and hybrid roles.",
    "tags": [
      "location"
    ]
  },
  {
    "id": "sa_pod_focus",
    "questionPattern": "preferred.*(pod|team|focus area)|engineering pod|systems focus area",
    "questionLabel": "Preferred engineering pod or systems focus area",
    "answer": "Backend services and developer tooling.",
    "tags": [
      "team",
      "pod"
    ]
  }
];
