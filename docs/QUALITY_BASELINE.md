# Quality baseline

Captured on branch `feat/live-feed-reliability-ui` at `88397f6` with the extension loaded in a clean Chrome profile. Live career sites were not opened for extension checks. Offline tests load a copy of the extension without local secrets.

## Commands

| Check | Result |
|---|---|
| `python3 backend/check_static.py` | Exit 1: `backend/server.py: undefined name: html_lib` |
| `node --test backend/test_verified_tailoring.mjs` | Exit 0, 25 of 25 |
| `JOBIFY_SKIP_LIVE=1 node backend/verify_e2e.mjs` | Exit 0 |
| `node backend/check_extension_smoke.mjs` | Exit 0 for load, restart and console checks; findings below |

## Findings

| Area | Symptom | Reproduce | Root cause | Planned proof |
|---|---|---|---|---|
| Live jobs | Greenhouse and LinkedIn return no server jobs | Call the server fetchers | `html_lib` is not imported and the exception is swallowed | Static check, parser fixtures |
| Live jobs | Lever can return nothing | Run the server fetcher repeatedly | 2.2s timeout on large responses | Timeout and retry tests, live feed check |
| Live jobs | "Live" lists contain non-postings | `/api/jobs`, `FETCH_RECOMMENDED_JOBS` | Seeded jobs are merged with fetched jobs | Seed exclusion tests, exact URL check |
| Live jobs | All 80 jobs in the clean profile claim H-1B support | Smoke `jobs.h1bTrue` | Sponsorship defaults to true | Unknown-by-default tests |
| Live jobs | Dates and salaries are invented | Read feed normalization | Index arrays and title-based salary defaults | No-fake-date tests |
| Tests | Feed failures pass E2E section 12 | Section 12 only counts at least 30 jobs | Seed data satisfies the count | Replace with source-level assertions |
| Side panel | Page overflows horizontally | Smoke `surfaces.sidepanel.overflow` | Fixed-width layout | Responsive smoke check |
| Web app | Page overflows at 420px | Headless screenshot at 420px | Header and action rows do not wrap | Viewport audit |
| Content scripts | Full adapter and widget code loads on unrelated pages | Manifest matches all HTTP(S) frames | Static all-site injection | Plain-page smoke check |
| Service worker | Worker restart answers status, but in-memory run state is lost | Stop worker with CDP; inspect module state | Running, abort and queue state live in memory | Restart and idempotency tests |
| Errors | 87 empty catches hide failures | Search source | No shared handling | Static catch check |
| Copy | Competitor names and overclaims appear in product text | Search UI and README | Old positioning | Copy check |

The popup, side panel, dashboard, plain page and ATS sandbox showed no uncaught exceptions in this run. Issues that only happen with the user's real Chrome profile were not available here.
