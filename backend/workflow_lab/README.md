# Workflow lab

The real Jobify extension and the real Hub, run end to end against saved copies of real application forms (`backend/form_bench/forms`), with nothing reaching a live site.

```bash
node backend/workflow_lab/run_lab.mjs                 # every scenario
node backend/workflow_lab/run_lab.mjs --only prepare  # scenarios whose name starts with this
node backend/workflow_lab/run_lab.mjs --keep          # leave it running to inspect (Ctrl+C to stop)
```

Each run writes `reports/latest.json` (gitignored): every scenario's result, the requests the lab blocked, console errors, and any submit attempts (there should be none).

## How it stays isolated

- **One way out.** The lab Chrome sends every request through the lab's proxy. Only the lab Hub (`localhost:18777`) and the saved forms (served under their real ATS hostnames) get through. Everything else gets a 403 and is counted in the report, including your live Hub on port 18765, Gemini and every job board. The lab server's own outbound requests go through the same proxy.
- **No private data.** The extension and `server.py` run from copies in `.tmp_workflow_lab/` with none of your `local_*.json` files. The candidate is the fictional Jordan Example from `form_bench/bench_profile.json`, with a placeholder resume.
- **Nothing can be submitted.** The forms server refuses every POST, dry run stays on and auto-submit is off.
- **Your Hub keeps running.** The lab uses its own ports (18776–18798). The extension trusts the web Hub only on port 18765, so the lab changes that one number in its own copy of the extension and nowhere else.

## Scenarios

| Name | Checks |
|---|---|
| `prepare-one` | Prepare on the Hub's Jobs page opens the job, fills the form (scored against the bench labels), and the application settles in a clear state. |
| `needs-you-sync` | Answering the held questions yourself in the job tab clears "Needs You" in the Hub. |

The first run (Dec 6) passed `prepare-one` (19/19 fields right on Affirm, held for pronouns and "how did you hear") and failed `needs-you-sync`: the Hub kept showing "Needs You" with 2 open questions after both were answered in the tab.

## Click-everything robot

`node backend/workflow_lab/run_lab.mjs --only click [--surface web-hub,ext-hub,popup,sidepanel,job-card] [--route jobs,profile]`

Clicks every visible button, link, tab, toggle and option on each surface (two of each
kind, plus what a click reveals one level deep) and records whether the page reacted (DOM,
state, message, scroll, new tab, download, file chooser, the browser's required-field
prompt) and whether anything threw. Dialogs are always cancelled. "Reload extension" is not
clicked. After every click the robot puts dry run back on and live submit back off. A whole
run of all surfaces takes about 50 minutes; run one surface or a few routes while working.

`profile-roundtrip` saves the Profile without edits (nothing may change), then edits a few
fields, saves, reloads and reads them back.
