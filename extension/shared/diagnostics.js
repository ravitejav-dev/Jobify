// Local-only diagnostics. Messages are redacted before they are kept or displayed.
const MAX_ENTRIES = 80;
const entries = [];

export function redactDiagnosticText(value = "") {
  return String(value)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\+?\d[\d ().-]{7,}\d/g, "[number]")
    .replace(/\b(?:AIza[\w-]{20,}|AQ\.[\w.-]{20,}|sk-[\w-]{16,}|Bearer\s+[\w.-]+)\b/g, "[secret]")
    .replace(/([?&](?:key|token|password|code)=)[^&\s]+/gi, "$1[secret]")
    .slice(0, 300);
}

export function noteIgnoredError(scope, error) {
  entries.push({ at: new Date().toISOString(), scope, message: redactDiagnosticText(error?.message || error || "Unknown error") });
  if (entries.length > MAX_ENTRIES) entries.shift();
}

export function getIgnoredErrors() {
  return [...entries];
}
