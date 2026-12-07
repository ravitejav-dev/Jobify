// Needs You helpers for questions Jobify held for the user. Pure, so tests can import them.

// Held questions are any free-text, select or Yes/No fields Jobify refused to guess.
export function answerQuestionsLabel(count) {
  const n = Number(count) || 0;
  return `Answer ${n} question${n === 1 ? "" : "s"}`;
}

// What the tracker should say once the user has answered every held question in the tab.
// Never submits: a job that was armed to auto-submit goes through RESUME_AUTO_APPLY_AFTER_HUMAN_FIX.
export function applicationPatchAfterAnswers(app) {
  const next = app?.holdAfterAnswers || null;
  const base = { needsYouReason: null, errorFields: [], validationErrors: [], holdAfterAnswers: null };
  if (!next || next === "safe_review_mode" || next === "dry_run") {
    return {
      ...base,
      status: "Filled",
      pipelineStage: "filled",
      holdReason: next,
      isTruthFailure: false,
      stepLabel: "Answered, ready for your review",
      detail: "You answered the held questions in the job tab. Review the form, then click the portal's Submit yourself."
    };
  }
  // Another hold (truth check, consent, sponsorship...) still applies after the answers.
  return {
    ...base,
    status: "Needs You",
    pipelineStage: "needs_you",
    holdReason: next,
    needsYouReason: next,
    isTruthFailure: Boolean(app?.holdAfterAnswersTruthFailure),
    stepLabel: "Answered, still on hold",
    detail: "You answered the held questions. Jobify is still holding this job for another reason; see the hold above."
  };
}
