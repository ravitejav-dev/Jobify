# Live job schema

`extension/shared/jobs/` is the only job pipeline. `sources.json` lists public sources, `parsers.js` reads each API, `normalize.js` creates this schema, `pipeline.js` fetches and ranks, and `store.js` caches. The local web app reuses these modules through `/api/source-proxy`, which only allows URLs from `sources.json`.

| Field | Meaning |
|---|---|
| `id`, `source`, `sourceId`, `sourceJobId` | Stable source identity |
| `url` | Exact posting URL returned by, or built from, the source |
| `fetchedAt` | When Jobify fetched the source |
| `title`, `company`, `location`, `locationScope`, `workMode`, `employmentType` | Source values, or an explicit unknown |
| `description`, `descriptionStatus` | Text plus `full`, `summary` or `missing` |
| `postedAt` | `{ value, kind, ageHours, label }`; kind is `published`, `relative`, `updated` or `unknown` |
| `compensation` | Posted pay text, otherwise `null` |
| `sponsorship` | `{ status, label, evidence }`; status is `sponsors`, `does_not_sponsor`, `citizenship_or_clearance` or `unknown` |
| `match` | Added when ranking: `{ score, matched, gaps, blockers, note }` |
| `seeded`, `staleSince` | Always `false` for live jobs; time a retained job became stale after its source failed |

Rules: unknown dates never pass recency filters, updated dates are never shown as posted dates, sponsorship is never assumed, and development fixtures exist only when the local server runs with `JOBIFY_SEED_JOBS=1`.
