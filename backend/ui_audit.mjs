// Dependency-free UI audit used by the web app and extension checks.
export const AUDIT = `(() => {
  const issues = [];
  const add = (rule, el, detail = "") => issues.push({ rule, node: (el.id ? "#" + el.id : el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0]).slice(0, 50), detail: String(detail).slice(0, 90) });
  const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.05 && r.width > 0 && r.height > 0; };
  const nameOf = (el) => (el.getAttribute("aria-label") || el.innerText || el.value || el.title || (el.labels && [...el.labels].map((l) => l.innerText).join(" ")) || "").trim();
  for (const el of document.querySelectorAll("a[href], button, input, select, textarea, [role=tab], [role=option]")) if (visible(el) && !nameOf(el) && el.type !== "hidden") add("name", el);
  const seen = new Set();
  for (const el of document.querySelectorAll("[id]")) { if (seen.has(el.id)) add("duplicate-id", el, el.id); seen.add(el.id); }
  for (const img of document.images) if (!img.hasAttribute("alt")) add("image-alt", img);
  if (document.querySelectorAll("main").length !== 1) add("landmark", document.body, "main");
  if (document.querySelectorAll("main h1").length !== 1) add("heading", document.body, "h1 count " + document.querySelectorAll("main h1").length);
  if (!document.documentElement.lang) add("lang", document.documentElement);
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; } const s = c.match(/color\\(srgb ([^)]+)\\)/); if (s) { const p = s[1].split(/[ /]+/).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; } return null; };
  const blend = (a, b) => { const t = a[3]; return [a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t), 1]; };
  const bgOf = (el) => { const stack = []; for (let n = el; n; n = n.parentElement) { const st = getComputedStyle(n); const gradient = st.backgroundImage.match(/rgba?\\([^)]+\\)/); const c = gradient ? parse(gradient[0]) : parse(st.backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; } } let out = [255, 255, 255, 1]; for (const c of stack.reverse()) out = blend(c, out); return out; };
  const lum = (c) => { const v = c.slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); const checked = new Set();
  while (walker.nextNode()) { const el = walker.currentNode.parentElement; if (!walker.currentNode.textContent.trim() || checked.has(el) || !visible(el) || el.closest(".sr-only, .skip-link, :disabled, script, style")) continue; checked.add(el); const s = getComputedStyle(el); const fgRaw = parse(s.color); if (!fgRaw) continue; const bg = bgOf(el); const fg = blend(fgRaw, bg); const a = lum(fg), b = lum(bg); const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); const size = parseFloat(s.fontSize); const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700); if (ratio < (large ? 3 : 4.5)) add("contrast", el, ratio.toFixed(2) + " " + walker.currentNode.textContent.trim()); }
  // Text spilling out of a control (a button narrower than its label, a clipped chip or badge).
  for (const el of document.querySelectorAll("button, a.btn, .btn, .badge, .pill, .fchip, [role=tab], label.answer-opt")) {
    if (!visible(el) || el.closest(".sr-only")) continue;
    const s = getComputedStyle(el);
    if (s.overflowX === "auto" || s.overflowX === "scroll" || s.textOverflow === "ellipsis") continue;
    if (el.scrollWidth > el.clientWidth + 2) add("clipped", el, el.scrollWidth + ">" + el.clientWidth + " " + nameOf(el).slice(0, 40));
  }
  const doc = document.documentElement;
  return { issues: issues.slice(0, 30), overflow: Math.max(doc.scrollWidth, document.body.scrollWidth) - innerWidth, h1: document.querySelector("main h1")?.innerText || "" };
})()`;
