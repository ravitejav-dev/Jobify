# Jobify

Jobify finds live job postings, checks them against your verified evidence, prepares applications, and stops whenever a decision needs you. Dry run is on by default.

## What it does

- **Finds jobs** from public ATS boards and job feeds: Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, USAJOBS, Remotive, Himalayas, Jobicy and RemoteOK.
- **Matches them against verified evidence**: resume content is tailored only from facts in your profile, and anything that isn't in it is dropped.
- **Fills application forms** in Chrome with ATS-specific adapters, and holds consent boxes, signatures and questions it can't answer for you (**Needs You**).
- **Tracks every application** in a local Hub, with a duplicate-application guard and a safe stop on uncertain submissions.

```mermaid
flowchart LR
  A[Job feeds and ATS boards] --> B[Normalize and dedupe]
  B --> C[Match against verified profile]
  C --> D[Tailor resume from evidence only]
  D --> E[Chrome extension fills the form]
  E -->|unsure, consent or sign-in| F[Needs You]
  E -->|dry run| G[Review in Hub]
  F --> G
  G -->|Auto-Submit on| H[Submit and track]
```

## Form-filling benchmark

Measured on real Greenhouse and Lever application forms, each field hand-labeled with the expected answer (`backend/form_bench`). Rules only, no AI key.

| Set | Forms | Fields scored | Accuracy | Wrong fills |
|---|---|---|---|---|
| Development | 40 | 753 | 99.7% | 0 |
| Held-out (unseen) | 20 | 374 | 92.5% | 12 (5 on sensitive fields) |

The held-out misses are mostly location and relocation questions, EEO dropdowns with unusual wording, and two signature fields that should have waited for the user. Reports: `backend/form_bench/reports/`.

## Built with

JavaScript Chrome extension (Manifest V3, service worker, content scripts, side panel), a Python local server, Node test and verification scripts, and optional Gemini for resume import.

## Run locally

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and select `extension`.
2. Optional: copy `extension/shared/local_secrets.example.json` to `extension/shared/local_secrets.json` and add your own keys. It is gitignored.
   Copy `extension/shared/local_profile.example.json` to `extension/shared/local_profile.json` and fill in your own profile. It is gitignored, and tracked code only contains a fictional sample.
3. Start the web app:

```bash
python3 backend/server.py
```

4. Open `http://127.0.0.1:18765`.

To pull new commits from `origin/main` automatically while testing, run the watcher instead of step 3:

```bash
node backend/dev_sync.mjs --server
```

It polls `origin/main` every 5 seconds and fast-forwards when new commits land. With `--server` it also runs `backend/server.py` and restarts it when a pull changes `backend/`. After each update it says what to reload: refresh the web app tab, or click `↻` in the popup when the extension changed. It only works on a branch that `origin/main` can fast-forward.

5. Fill your profile: **Profile → Import resume** reads a PDF, Word (.docx) or pasted resume on your computer and shows a draft to review before anything is saved. Fix or extend it later in **Profile → Experience & skills**.

## Safety defaults

- No job, date, salary, sponsorship status or match score is invented.
- Agreement buttons and consent checkboxes hold unless you confirmed that exact consent.
- Worker restarts stop safely, and an uncertain submission is not retried.
- Other sites require per-site permission.
- The portal password is typed only on known ATS hosts, local sandboxes, or sites you approve. Never on Google, Microsoft, Apple or other sign-in provider pages: when a portal sends you there, the run pauses as **Needs You** and you sign in yourself.
- An email verification link is opened only when it points at the portal's own site, a known ATS, or a site you approved. On an unknown site the run pauses as **Needs You**, and **Open & Fix** opens the drawer to approve it.
- A Yes/No question your profile can't answer is left blank and the run pauses as **Needs You**. Once you answer it, Jobify clicks Submit only if Auto-Submit is on.
- Launching, queueing or running Autopilot on a job you already applied to (same posting, or same company and title within 90 days) is skipped, and an Applied record never flips back to In Flight. Turn this off in **Hub → Settings → Duplicate-application guard**.
- Resume import never adds anything that isn't in your resume. The optional Gemini reading sends the text to Google with your own key, and any value it returns that doesn't appear in the resume is dropped and listed. The imported file is not used for applications; those still use your verified resume.
- The Gmail app password (optional, **Profile → Portal logins**) stays in Chrome on this computer and is only sent to the local Jobify server to read verification codes. **Test Gmail reader** reports only whether sign-in worked, and **Remove** keeps it from being copied back from `local_secrets.json`.
- If Google rejects your Gemini key, the Hub shows a warning. Use **Vault → Test Key** after saving a new one.

## Verification

```bash
python3 backend/check_static.py
node --test backend/test_verified_tailoring.mjs backend/test_job_pipeline.mjs
JOBIFY_SKIP_LIVE=1 node backend/verify_e2e.mjs
node backend/check_extension_smoke.mjs
node backend/check_web_quality.mjs
node backend/check_live_feeds.mjs
```

`JOBIFY_SKIP_LIVE=1` skips the gates that drive real career sites, so nothing is typed into third-party forms. `CHROME_PATH` overrides the Chrome binary. A Gemini key in `extension/shared/local_secrets.json` (or `GEMINI_API_KEY`) enables the live Gemini gates; a key Google rejects is reported and those gates are skipped.

See `docs/JOB_SCHEMA.md`, `docs/PERMISSIONS.md` and `docs/QUALITY_BASELINE.md`.
