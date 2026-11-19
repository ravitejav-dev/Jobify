# Jobify

Jobify finds live job postings, checks them against your verified evidence, prepares applications, and stops whenever a decision needs you. Dry run is on by default.

## Run locally

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and select `extension`.
2. Optional: copy `extension/shared/local_secrets.example.json` to `extension/shared/local_secrets.json` and add your own keys. It is gitignored.
   Copy `extension/shared/local_profile.example.json` to `extension/shared/local_profile.json` and fill in your own profile. It is gitignored, and tracked code only contains a fictional sample.
3. Start the web app:

```bash
python3 backend/server.py
```

4. Open `http://127.0.0.1:18765`.

## Safety defaults

- No job, date, salary, sponsorship status or match score is invented.
- Agreement buttons and consent checkboxes hold unless you confirmed that exact consent.
- Worker restarts stop safely, and an uncertain submission is not retried.
- Other sites require per-site permission.

## Verification

```bash
python3 backend/check_static.py
node --test backend/test_verified_tailoring.mjs backend/test_job_pipeline.mjs
JOBIFY_SKIP_LIVE=1 node backend/verify_e2e.mjs
node backend/check_extension_smoke.mjs
node backend/check_web_quality.mjs
node backend/check_live_feeds.mjs
```

See `docs/JOB_SCHEMA.md`, `docs/PERMISSIONS.md` and `docs/QUALITY_BASELINE.md`.
