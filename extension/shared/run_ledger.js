// Durable auto-apply state. MV3 can stop the service worker at any time, so anything needed to
// recover safely, or to avoid a second submission, is written here first.
export const RUN_LEDGER_KEY = "jobify_run_ledger";
// activeRuns holds every run in progress (several can run at once); activeRun is the first of
// them, kept for readers that only ask whether anything is running.
const EMPTY = { activeRun: null, activeRuns: {}, lastRunId: null, submitIntents: {}, queue: [] };

function runsOf(ledger) {
  const runs = { ...(ledger.activeRuns || {}) };
  if (ledger.activeRun?.runId && !runs[ledger.activeRun.runId]) runs[ledger.activeRun.runId] = ledger.activeRun;
  return runs;
}

function memoryArea() {
  let value = {};
  return {
    get: async (key) => ({ [key]: value[key] }),
    set: async (patch) => {
      value = { ...value, ...patch };
    }
  };
}

export function jobKeyFromUrl(rawUrl = "") {
  try {
    const url = new URL(rawUrl);
    const keep = ["gh_jid", "jobId", "jid"].filter((name) => url.searchParams.has(name)).map((name) => `${name}=${url.searchParams.get(name)}`);
    return `${url.origin}${url.pathname.replace(/\/(apply|application)\/?$/i, "").replace(/\/$/, "")}${keep.length ? `?${keep.join("&")}` : ""}`.toLowerCase();
  } catch {
    return String(rawUrl).trim().toLowerCase();
  }
}

export function createRunLedger(area = globalThis.chrome?.storage?.local || memoryArea()) {
  let chain = Promise.resolve();
  const read = async () => ({ ...EMPTY, ...((await area.get(RUN_LEDGER_KEY))?.[RUN_LEDGER_KEY] || {}) });
  const update = (change) => {
    const result = chain.then(async () => {
      const ledger = await read();
      const output = await change(ledger);
      await area.set({ [RUN_LEDGER_KEY]: ledger });
      return output;
    });
    chain = result.catch(() => undefined);
    return result;
  };

  return {
    read,
    beginRun: (run) => update((ledger) => {
      const runs = runsOf(ledger);
      runs[run.runId] = { ...run, startedAt: new Date().toISOString() };
      ledger.activeRuns = runs;
      ledger.activeRun = Object.values(runs)[0] || null;
    }),
    finishRun: (runId) => update((ledger) => {
      const runs = runsOf(ledger);
      delete runs[runId];
      ledger.activeRuns = runs;
      ledger.activeRun = Object.values(runs)[0] || null;
      ledger.lastRunId = runId;
      for (const [key, intent] of Object.entries(ledger.submitIntents)) {
        if (intent.runId === runId && intent.status === "pending") delete ledger.submitIntents[key];
      }
    }),
    // A run that saw its submission confirmed. Named by run id: with several runs, the run that
    // finished last may be a different one.
    confirmRun: (runId) => update((ledger) => {
      if (!runId) return;
      for (const [key, intent] of Object.entries(ledger.submitIntents)) {
        if (intent.runId === runId) delete ledger.submitIntents[key];
      }
    }),
    confirmLastRun: () => update((ledger) => {
      for (const [key, intent] of Object.entries(ledger.submitIntents)) {
        if (intent.runId === ledger.lastRunId) delete ledger.submitIntents[key];
      }
    }),
    markSubmitIntent: (runId, jobKey, url = "") => update((ledger) => {
      const existing = ledger.submitIntents[jobKey];
      if (existing && existing.runId !== runId) return { allowed: false, existing };
      ledger.submitIntents[jobKey] = { runId, url, status: existing?.status || "pending", at: new Date().toISOString() };
      return { allowed: true };
    }),
    markSubmitClicked: (runId, jobKey) => update((ledger) => {
      if (ledger.submitIntents[jobKey]?.runId === runId) ledger.submitIntents[jobKey].status = "clicked";
    }),
    clearSubmitIntent: (jobKey) => update((ledger) => {
      delete ledger.submitIntents[jobKey];
    }),
    clearPendingIntent: (runId, jobKey) => update((ledger) => {
      const intent = ledger.submitIntents[jobKey];
      if (intent?.runId === runId && intent.status === "pending") delete ledger.submitIntents[jobKey];
    }),
    enqueue: (item) => update((ledger) => {
      ledger.queue = ledger.queue.filter((queued) => queued.id !== item.id);
      ledger.queue.push({ ...item, status: "queued" });
    }),
    dequeue: (id) => update((ledger) => {
      ledger.queue = ledger.queue.filter((item) => item.id !== id);
    }),
    clearQueue: () => update((ledger) => {
      ledger.queue = [];
    }),
    takePausedQueue: () => update((ledger) => {
      const items = ledger.queue.filter((item) => item.status === "paused");
      ledger.queue = ledger.queue.filter((item) => item.status !== "paused");
      return items;
    }),
    recoverAfterRestart: () => update((ledger) => {
      const interruptedRuns = Object.values(runsOf(ledger));
      const interruptedRun = interruptedRuns[0] || null;
      ledger.activeRun = null;
      ledger.activeRuns = {};
      ledger.queue = ledger.queue.map((item) => ({ ...item, status: "paused" }));
      return {
        interruptedRun,
        interruptedRuns,
        pausedQueue: ledger.queue,
        unresolvedSubmissions: Object.entries(ledger.submitIntents).map(([jobKey, intent]) => ({ jobKey, ...intent }))
      };
    })
  };
}
