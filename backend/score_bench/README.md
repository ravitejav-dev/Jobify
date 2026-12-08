# Match-score bench

Checks how well the feed's match score ranks real postings, with no browser and no network.

- `jobs.json`: 53 real postings saved from public job boards (Greenhouse, Ashby, Lever, USAJOBS, Remotive).
  Re-capture with `node backend/score_bench/capture_jobs.mjs --force` only on purpose: the labels are tied to these exact jobs.
- `bench_candidate.json`: a fictional candidate (4 years, backend/AI engineer, H-1B needing sponsorship).
  No real person's data.
- `labels.json`: a hand label per job, written before any scores were run:
  `strong` (apply), `maybe` (a stretch), `poor` (wrong field or level), `blocked` (the posting rules the candidate out).
- `run_bench.mjs`: scores every job with the same `buildJob` + `scoreJob` the feed uses and compares to the labels.

```bash
node backend/score_bench/run_bench.mjs            # report + reports/latest.json, compared to the baseline
node backend/score_bench/run_bench.mjs --verbose  # every job, not only disagreements
```

What the numbers mean:
- **Label agreement**: score bucket (65+ strong, 40–64 maybe, under 40 poor, any blocker = blocked) equals the label.
- **Better job ranked higher**: of every pair with different labels, how often the better one sorts higher. 50% is a coin flip.
- **Wrongly blocked**: applicable jobs the feed would hide. The costliest mistake.
- **Missed blocks**: jobs that rule the candidate out (clearance, citizenship, no sponsorship) but still look applicable.

Move the baseline (`--save-baseline`) only after a scoring change that the report shows is better.
`test_job_pipeline.mjs` fails if a change makes the bench worse than `reports/baseline.json`.
