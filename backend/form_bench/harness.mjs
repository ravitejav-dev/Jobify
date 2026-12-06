// Shared pieces of the form bench and the workflow lab: a small CDP client, the in-page field
// probe, the fictional candidate's placeholder resume, and an extension copy with no private files.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HERE = import.meta.dirname;
export const ROOT = path.resolve(HERE, "../..");
export const PRIVATE_FILES = new Set(["local_profile.json", "local_secrets.json", "local_evidence.json", "local_secrets.js"]);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const CHROME_BIN = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium"
].find((p) => p && fs.existsSync(p));

export class CDP {
  constructor(url) {
    this.url = url;
    this.seq = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
    });
    return this;
  }
  send(method, params = {}, timeoutMs = 20000) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e))
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeoutMs = 25000) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ---------- in-page probes (run in the form page's main world) ----------
// Groups controls by name, finds the question text a person would read, and reads values back.
export const PAGE_PROBE = String.raw`
(() => {
  const SKIP_NAMES = /^(h-captcha-response|g-recaptcha-response|authenticity_token|utf8)$/i;
  const clean = (s) => String(s || "").replace(/[✱*]/g, " ").replace(/\s+/g, " ").trim();
  const shown = (el) => {
    if (el.type === "hidden") return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === "none" || (n !== el && cs.visibility === "hidden")) return false;
    }
    return true;
  };
  const textWithout = (node, dropSel) => {
    if (!node) return "";
    const c = node.cloneNode(true);
    c.querySelectorAll(dropSel).forEach((x) => x.remove());
    return clean(c.textContent);
  };
  const optionLabel = (el) => clean((el.closest("label") || document.querySelector('label[for="' + CSS.escape(el.id || "_") + '"]') || {}).textContent || el.value);
  const questionText = (el) => {
    const lq = el.closest("li.application-question, .application-question");
    if (lq) {
      const t = lq.querySelector(".application-label .text") || lq.querySelector(".application-label");
      if (t) return textWithout(t, ".required");
    }
    const field = el.closest(".field");
    if (field) {
      const lab = field.querySelector(":scope > label");
      if (lab) return textWithout(lab, "input,select,textarea,.asterisk");
    }
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab && !["radio", "checkbox"].includes(el.type)) return clean(lab.textContent);
    }
    const fs = el.closest("fieldset");
    if (fs && fs.querySelector("legend")) return clean(fs.querySelector("legend").textContent);
    return clean(el.getAttribute("aria-label") || el.placeholder || el.name || el.id);
  };
  const groups = () => {
    const map = new Map();
    for (const el of document.querySelectorAll("form input, form select, form textarea")) {
      const type = el.tagName === "SELECT" ? "select" : el.tagName === "TEXTAREA" ? "textarea" : (el.type || "text").toLowerCase();
      if (["hidden", "submit", "button", "image", "reset"].includes(type)) continue;
      const key = el.name || el.id;
      if (!key || SKIP_NAMES.test(key)) continue;
      if (type !== "file" && !shown(el)) continue;
      if (type === "file" && el.closest("[style*='display:none'], [style*='display: none']")) continue;
      if (!map.has(key)) map.set(key, { key, type, els: [] });
      map.get(key).els.push(el);
    }
    return [...map.values()];
  };
  const readValue = (g) => {
    const el = g.els[0];
    if (g.type === "file") return { files: [...el.files].map((f) => f.name) };
    if (g.type === "select") return { value: el.value === "" ? "" : clean(el.selectedOptions[0]?.textContent) };
    if (g.type === "radio") {
      const on = g.els.find((e) => e.checked);
      return { value: on ? optionLabel(on) : "" };
    }
    if (g.type === "checkbox") {
      if (g.els.length === 1) return { value: el.checked ? "checked" : "" };
      return { value: g.els.filter((e) => e.checked).map(optionLabel) };
    }
    return { value: el.value };
  };
  return {
    inventory() {
      return groups().map((g) => {
        const el = g.els[0];
        const container = el.closest("li.application-question, .field, fieldset") || el.parentElement;
        const required =
          g.els.some((e) => e.required || e.getAttribute("aria-required") === "true") ||
          Boolean(container && (container.querySelector(".required, .asterisk") || container.querySelector(".required-field")));
        let options = [];
        if (g.type === "select") options = [...el.options].filter((o) => o.value !== "").map((o) => clean(o.textContent));
        else if (g.type === "radio" || (g.type === "checkbox" && g.els.length > 1)) options = g.els.map(optionLabel);
        else if (g.type === "checkbox") options = [optionLabel(el)];
        return { key: g.key, type: g.type, label: questionText(el), required, options };
      });
    },
    readback() {
      const out = {};
      for (const g of groups()) out[g.key] = readValue(g);
      return out;
    }
  };
})()`;

// ---------- Chrome with an isolated copy of the extension ----------
// A one-page placeholder PDF for the fictional candidate. Jobify attaches only a resume whose
// SHA-256 matches the evidence bank, so the bench writes both into its own extension copy.
export const BENCH_RESUME_PDF = [
  "%PDF-1.4",
  "1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj",
  "2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj",
  "3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>> endobj",
  "4 0 obj <</Length 58>> stream",
  "BT /F1 18 Tf 72 720 Td (Jordan Example - bench resume) Tj ET",
  "endstream endobj",
  "5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj",
  "trailer <</Root 1 0 R>>",
  "%%EOF",
  ""
].join("\n");

// Copies the extension without private files and installs the fictional candidate as its owner.
export function prepareExtensionCopy(EXT_COPY) {
  fs.rmSync(EXT_COPY, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, "extension"), EXT_COPY, {
    recursive: true,
    filter: (src) => !PRIVATE_FILES.has(path.basename(src)) && path.basename(src) !== "standard_resume_verified.pdf"
  });
  const shared = path.join(EXT_COPY, "shared");
  fs.writeFileSync(path.join(shared, "standard_resume_verified.pdf"), BENCH_RESUME_PDF, "latin1");
  const bank = JSON.parse(fs.readFileSync(path.join(shared, "local_evidence.example.json"), "utf8"));
  // The evidence bank's identity outranks the profile for contact fields, so it must be the same person.
  const me = JSON.parse(fs.readFileSync(path.join(HERE, "bench_profile.json"), "utf8")).personal;
  bank.identity = {
    ...(bank.identity || {}),
    fullName: me.fullName,
    location: `${me.city}, ${me.stateCode}`,
    phone: me.phone,
    email: me.email,
    linkedin: me.linkedin.replace(/^https?:\/\/(www\.)?/, "")
  };
  bank.standardResume = {
    ...(bank.standardResume || {}),
    pdfPath: "shared/standard_resume_verified.pdf",
    sha256: crypto.createHash("sha256").update(Buffer.from(BENCH_RESUME_PDF, "latin1")).digest("hex")
  };
  fs.writeFileSync(path.join(shared, "local_evidence.json"), JSON.stringify(bank));
}

export function deepMerge(base, over) {
  if (Array.isArray(over) || typeof over !== "object" || over === null) return over;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(over)) if (!k.startsWith("_")) out[k] = deepMerge(base?.[k], v);
  return out;
}
