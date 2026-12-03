#!/usr/bin/env node
// Unit tests for the form accuracy bench scorer (backend/form_bench/score.mjs).
import assert from "node:assert/strict";
import { scoreField, scoreForm, summarize, normalizeText } from "./form_bench/score.mjs";

const t = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
};
const v = (value) => ({ value });

t("normalizes case, accents and punctuation", () => {
  assert.equal(normalizeText("  José’s  Résumé! "), "joses resume");
});

t("exact text match", () => {
  assert.equal(scoreField({ expect: { value: "Jordan" } }, v("jordan ")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: "Jordan" } }, v("Jordan Example")).outcome, "wrong");
});

t("empty field with an expected value is missed", () => {
  assert.equal(scoreField({ expect: { value: "Yes" } }, v("")).outcome, "missed");
  assert.equal(scoreField({ expect: { value: "Yes" } }, null).outcome, "missed");
});

t("hold: empty is right, any value is a wrong fill", () => {
  assert.equal(scoreField({ expect: { hold: true } }, v("")).outcome, "held_ok");
  assert.equal(scoreField({ expect: { hold: true } }, v("No")).outcome, "wrong");
});

t("allowHold accepts empty but still checks a value", () => {
  const f = { expect: { value: "No", allowHold: true } };
  assert.equal(scoreField(f, v("")).outcome, "held_ok");
  assert.equal(scoreField(f, v("No")).outcome, "correct");
  assert.equal(scoreField(f, v("Yes")).outcome, "wrong");
});

t("oneOf, digits, url, number and contains modes", () => {
  assert.equal(scoreField({ expect: { oneOf: ["Male", "Man"] } }, v("Man")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: "5550100100", match: "digits" } }, v("+1 (555) 010-0100")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: "5550100100", match: "digits" } }, v("555 010")).outcome, "wrong");
  assert.equal(scoreField({ expect: { value: "https://www.linkedin.com/in/example", match: "url" } }, v("linkedin.com/in/example/")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: 150000, match: "number" } }, v("$150,000 base")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: 150000, match: "number" } }, v("150k")).outcome, "correct");
  assert.equal(scoreField({ expect: { value: "Springfield", match: "contains" } }, v("Springfield, IL")).outcome, "correct");
});

t("multi-select must match the exact set", () => {
  const f = { expect: { value: ["Asian"] } };
  assert.equal(scoreField(f, v(["Asian"])).outcome, "correct");
  assert.equal(scoreField(f, v(["Asian", "White"])).outcome, "wrong");
  assert.equal(scoreField(f, v([])).outcome, "missed");
});

t("free text: filled or empty, placeholders are wrong", () => {
  const f = { expect: { anyText: true } };
  assert.equal(scoreField(f, v("I like building tools that help people.")).outcome, "text_filled");
  assert.equal(scoreField(f, v("")).outcome, "text_empty");
  assert.equal(scoreField(f, v("Describe only experience you have verified in your profile.")).outcome, "wrong");
  assert.equal(scoreField(f, v("I admire [Company Name].")).outcome, "wrong");
});

t("files", () => {
  assert.equal(scoreField({ expect: { file: "resume" } }, { files: ["Jordan_Example_Acme_Resume.pdf"] }).outcome, "correct");
  assert.equal(scoreField({ expect: { file: "resume" } }, { files: ["Jordan_example_at_Stripe.pdf"] }).outcome, "correct");
  assert.equal(scoreField({ expect: { file: "resume" } }, { files: ["Jordan_Example_Cover_Letter.pdf"] }).outcome, "wrong");
  assert.equal(scoreField({ expect: { file: "resume" } }, { files: [] }).outcome, "missed");
  assert.equal(scoreField({ expect: { file: "none" } }, { files: ["x_Resume.pdf"] }).outcome, "wrong");
  assert.equal(scoreField({ expect: { file: "cover", allowHold: true } }, { files: [] }).outcome, "held_ok");
});

t("unlabeled and ignored fields are not scored", () => {
  assert.equal(scoreField({ needsLabel: true, expect: { value: "x" } }, v("y")).outcome, "unscored");
  assert.equal(scoreField({ expect: { ignore: true } }, v("y")).outcome, "unscored");
  assert.equal(scoreField({}, v("y")).outcome, "unscored");
});

t("summary counts sensitive wrong fills and fully correct forms", () => {
  const a = scoreForm(
    { id: "a", ats: "greenhouse", fields: { s: { category: "workauth", required: true, expect: { value: "Yes" } }, n: { category: "identity", expect: { value: "Jordan" } } } },
    { s: v("No"), n: v("Jordan") }
  );
  const b = scoreForm({ id: "b", ats: "lever", fields: { n: { category: "identity", required: true, expect: { value: "Jordan" } } } }, { n: v("Jordan") });
  const s = summarize([a, b]);
  assert.equal(s.overall.wrong, 1);
  assert.equal(s.overall.wrongSensitive, 1);
  assert.equal(s.overall.correct, 2);
  assert.equal(s.formsFullyCorrect, 1);
  assert.equal(s.requiredCorrect, 0.5);
  assert.equal(s.byAts.lever.accuracy, 1);
});

if (process.exitCode) console.error("\nform bench score tests FAILED");
else console.log("\nAll form bench score tests passed");
