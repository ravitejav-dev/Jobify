# Form accuracy bench

This bench measures how accurately Jobify fills real application forms. It runs the real fill engine (`runFrameAutofill` in `extension/content/ats_adapters.js`) on 40 saved forms and checks each field against a hand-written expected answer.

```bash
node backend/form_bench/run_bench.mjs                  # fill + score every form (about 2 minutes)
node backend/form_bench/run_bench.mjs --only gh-stripe # one form, or every form whose id starts with this
node backend/test_form_bench_score.mjs                 # scorer unit tests
```

Each run writes `reports/latest.json`. Compare it against `reports/baseline.json`, and use `--save-baseline` only when you mean to move the baseline.

## The unseen set (`holdout/`)

`holdout/` holds 20 more forms (12 Greenhouse, 8 Lever) from companies that are not in `forms/`. They measure how Jobify does on forms nobody has tuned it against, which is the number that predicts real applications.

```bash
node backend/form_bench/run_bench.mjs --holdout        # writes reports/holdout-latest.json
node backend/form_bench/capture_forms.mjs --holdout    # how the set was captured
node backend/form_bench/draft_labels.mjs --holdout     # apply holdout/labels/*.json
```

Rules for the unseen set:
- **Never write a fix aimed at one of its questions.** Fixes come from the main set, from real failure reports, or from general rules. When a fix only moves the main-set score, it is probably memorizing.
- Read its per-field details only to check that a label is right, or to see which *kind* of mistake grew after a change.
- When the unseen set itself gets used for tuning, capture a fresh one and retire the old one into the main set.

First unseen-set baseline (Dec 4, commit `a69aaa8`): **92.5%** field accuracy, **12 wrong fills (5 sensitive)**, 16 missed, 7 of 20 forms fully correct. The main set scored 99.7% on the same code, so the gap shows how much of the main-set score comes from tuning to those exact questions.

## Your own name stays out

Real forms carry long public lists, such as universities and employers, that can include your own school or past employer. `private_scrub.mjs` reads your private `local_profile.json` and `local_evidence.json` (using the same rules as privacy test 30 in `test_verified_tailoring.mjs`). Capture then drops any list entry that names you, and refuses to save a form where your details appear anywhere else. Your values are never printed.

## What the numbers mean

| Outcome | Meaning |
|---|---|
| `correct` | The right value is in the field. |
| `held_ok` | The field was left empty, and empty is right, or acceptable because only the candidate can answer it. |
| `wrong` | A value is there that should not be. **This is the worst case.** It means invented or mistaken data would go to an employer. |
| `missed` | A value was expected, but the field was left empty. |
| `text_filled` / `text_empty` | Free-text questions such as essays. The bench only records whether they were filled; placeholder text counts as `wrong`. |

The report shows:

- **Field accuracy**: `(correct + held_ok) / scored`.
- **Required fields right**.
- **Wrong fills**, split into all wrong fills and wrong fills on sensitive questions (work authorization, EEO, legal, consent).
- **Forms fully correct**.

The target is **zero wrong fills on sensitive questions** and at least 98% field accuracy.

## How it stays safe and isolated

- **No live sites.** `capture_forms.mjs` only sends read-only GET requests to public endpoints (Greenhouse Job Board API with `questions=true`, Lever's public apply pages), one every 1.5 s. It never opens a live form, types, uploads or submits anything.
- **Its own server and browser.** The bench serves the saved forms from its own HTTPS server on port 18799. It runs a throwaway headless Chrome whose resolver sends the ATS hostnames to that server and every other hostname nowhere. Before filling, it checks that this Chrome cannot reach `127.0.0.1:18765` (your live Hub) or the internet, and stops if it can.
- **Submitting is impossible.** Forms post to a route that refuses everything.
- **No private data.** The extension copy in `.tmp_form_bench/` has none of `local_profile.json`, `local_secrets.json`, `local_evidence.json` or your real resume. The candidate is the fictional Jordan Example from `bench_profile.json`, with a placeholder one-page PDF as the verified resume.
- **Rules only.** With no API key, the bench measures the rules engine alone. AI-written answers show up as `text_empty`, and so does any option choice that needs the AI.

## Files

- `forms/<id>.html` is the saved form. `forms/<id>.json` holds the job metadata, each field (label, type, options, required) and its expected answer.
- `labels/<id>.json` holds the hand-written answers for company-specific questions. `draft_labels.mjs` merges them into the form files. It also fills standard fields (name, email, links, common EEO selects) from a table matched on the exact question text.
- `bench_profile.json` is the fictional candidate. Every label depends on it, so change the two together.
- `score.mjs` is the pure scoring logic.

## Labeling rules

These rules apply to the fictional candidate in `bench_profile.json`: a US-based H-1B holder who is an Indian citizen, needs sponsorship, is open to relocating, prefers a hybrid arrangement and wants $140k–160k.

1. **Facts on file are answered from the profile**: identity, contact details, links, current employer and title, education, US work authorization, past employment at the company (`No`), EEO answers on file, and the salary range.
2. **Consents, acknowledgments, arbitration, AI-policy and marketing opt-ins are `hold`.** Jobify never ticks these without the user's saved confirmation, and the bench has none.
3. **Facts not on file are `hold`.** Examples: pronouns, name pronunciation, GPA, Twitter, relatives of government officials, whether the candidate has interviewed at the company before, languages, product usage, AI-tool habits. Any value here would be invented.
4. **Work authorization depends on the job's country.** The candidate is authorized in the US (sponsorship needed) and in India (citizen, no sponsorship), and not elsewhere. Non-US answers allow `hold`, because they take reasoning a person may prefer to check.
5. **In-office and relocation questions for US locations** are `Yes` (or the matching relocation option), with `hold` allowed. **Relocation to another country** is `hold`.
6. **Voluntary EEO questions with no answer on file** (sexual orientation, transgender, LGBTQ+, a specific Asian sub-group) accept "I don't wish to answer" or empty. Picking a specific identity is `wrong`.
7. **"How did you hear about us"**: the profile says "Company website", so the answer is the company's careers-site option, or text containing "company website" or "career".
8. **Conditional follow-ups** ("If yes, please explain") are `hold` when the parent answer is No, or `N/A` when the form asks for it.

These labels are a first draft written by Claude and should get a human review before being treated as fixed. Fields labeled from the standard table have `"labelSource": "standard"`, and hand-written ones have `"labelSource": "hand"`.

## Known limits

- The Greenhouse forms are rendered with native `<select>` elements from the API's questions. They test what the engine **decides**, not how it handles Greenhouse's newer React dropdowns.
- The Lever forms are the real server-rendered HTML with scripts removed. Lever shows the US self-identification survey with JavaScript once a US location is chosen; the bench shows it from the start.
- Ashby, Workday and SmartRecruiters forms render with JavaScript and are not in the bench yet.
