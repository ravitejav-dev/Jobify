// Dual-Engine ATS PDF Generator:
// 1. Uses local Companion Server (pdflatex) at http://127.0.0.1:18765/api/compile-pdf when running.
// 2. Falls back automatically to a built-in pure-JS PDF 1.4 writer (Helvetica + Helvetica-Bold, selectable text, single-column ATS layout).

function sanitizePdfText(str) {
  return String(str || "")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2022/g, "-")
    .replace(/\u2192/g, "->")
    .replace(/\u00A0/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

// Times is narrower than Helvetica; widths are averages, so wrapping stays a little conservative.
let widthFactor = 1;
function estimateTextWidth(text, fontSize, isBold = false) {
  const avgFactor = (isBold ? 0.53 : 0.49) * widthFactor;
  return String(text || "").length * fontSize * avgFactor;
}

// Resume looks. All use built-in PDF fonts, one column and selectable text, so ATS parsing is unchanged.
export const RESUME_TEMPLATES = {
  classic: { label: "Classic", font: "Helvetica", header: "center", rule: true },
  modern: { label: "Modern", font: "Helvetica", header: "left", rule: false },
  serif: { label: "Serif", font: "Times", header: "center", rule: true }
};
export const RESUME_TEXT_SIZES = { small: 0.95, normal: 1, large: 1.06 };
const FONT_NAMES = { Helvetica: ["Helvetica", "Helvetica-Bold"], Times: ["Times-Roman", "Times-Bold"] };

export function resumeStyleFrom(settings = {}) {
  const template = RESUME_TEMPLATES[settings?.resumeTemplate] ? settings.resumeTemplate : "classic";
  const size = RESUME_TEXT_SIZES[settings?.resumeTextSize] ? settings.resumeTextSize : "normal";
  return { template, size, ...RESUME_TEMPLATES[template], sizeScale: RESUME_TEXT_SIZES[size] };
}

function wrapTextLines(text, maxWidthPts, fontSize, isBold = false) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const words = clean.split(" ");
  const lines = [];
  let current = "";
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (estimateTextWidth(candidate, fontSize, isBold) <= maxWidthPts) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function bulletText(b) {
  return typeof b === "string" ? b : String(b?.text || "");
}

export function formatCompanyResumeFileName(companyName, fallbackSuffix = "Resume", personal = null) {
  const raw = String(companyName || "").trim();
  const isGeneric =
    !raw ||
    /^(target(\s+company)?|company|unknown|job\s*portal|career\s*portal|careers?|active\s+browser\s+tab|application)$/i.test(
      raw
    );
  const cleanComp = isGeneric
    ? ""
    : raw
        .replace(/&/g, "and")
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 32);
  const first = String(personal?.firstName || "").replace(/[^a-zA-Z0-9]+/g, "");
  const last = String(personal?.lastName || "").replace(/[^a-zA-Z0-9]+/g, "");
  const prefix = first && last ? `${first}_${last.toLowerCase()}` : first || "Candidate";
  return `${prefix}_${cleanComp || fallbackSuffix}.pdf`;
}

export function buildPureJsResumePdfBase64(tailored, profile = {}, style = resumeStyleFrom()) {
  const p = { ...(profile.personal || {}), ...(tailored?.identity || {}) };
  widthFactor = style.font === "Times" ? 0.9 : 1;
  const centered = style.header !== "left";
  const PAGE_W = 612; // 8.5 in
  const PAGE_H = 792; // 11 in
  const MARGIN_X = 34;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;

  const renderAtScale = (scale) => {
    const pages = [[]];
    let y = PAGE_H - 26;
    const currentOps = () => pages[pages.length - 1];
    const ensureSpace = (needed) => {
      if (y - needed < 22) {
        pages.push([]);
        y = PAGE_H - 28;
      }
    };

    const sz = (base) => Number((base * scale * style.sizeScale).toFixed(2));

    const drawText = (txt, x, yPos, size, bold = false) => {
      const fontRef = bold ? "/F2" : "/F1";
      currentOps().push(`BT ${fontRef} ${size.toFixed(1)} Tf 1 0 0 1 ${x.toFixed(1)} ${yPos.toFixed(1)} Tm (${sanitizePdfText(txt)}) Tj ET`);
    };

    const drawRightText = (txt, yPos, size, bold = false) => {
      const w = estimateTextWidth(txt, size, bold);
      drawText(txt, Math.max(MARGIN_X + 180, PAGE_W - MARGIN_X - w), yPos, size, bold);
    };

    const drawSectionHeader = (title) => {
      ensureSpace(16 * scale);
      y -= 3.2 * scale;
      drawText(title.toUpperCase(), MARGIN_X, y, sz(8.8), true);
      y -= 2.4 * scale;
      if (style.rule !== false) currentOps().push(`0.2 0.25 0.35 RG 0.6 w ${MARGIN_X} ${y.toFixed(1)} m ${PAGE_W - MARGIN_X} ${y.toFixed(1)} l S`);
      else y += 1.4 * scale;
      y -= 8.4 * scale;
    };

    // Header Name + Target Job Title + Contact (zero hardcoded personal defaults)
    const fullName = String(p.fullName || "").trim();
    if (fullName) {
      const nameSize = sz(14.5);
      const nameW = estimateTextWidth(fullName, nameSize, true);
      drawText(fullName, centered ? Math.max(MARGIN_X, (PAGE_W - nameW) / 2) : MARGIN_X, y, nameSize, true);
      y -= 10.5 * scale;
    }

    const targetJobTitle = String(tailored?.targetJobTitle || "").trim();
    if (targetJobTitle) {
      const roleSize = sz(9.4);
      const roleW = estimateTextWidth(targetJobTitle, roleSize, true);
      drawText(targetJobTitle, centered ? Math.max(MARGIN_X, (PAGE_W - roleW) / 2) : MARGIN_X, y, roleSize, true);
      y -= 9.5 * scale;
    }

    const cityState = p.location || [p.city, p.stateCode].filter(Boolean).join(", ");
    const linkedinClean = String(p.linkedin || "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
    const githubClean = String(p.github || "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
    const contactParts = [cityState, p.phone, p.email, linkedinClean, githubClean].filter(Boolean);
    if (contactParts.length > 0) {
      const contactLine = contactParts.join("  |  ");
      const cSize = sz(7.9);
      const contactW = estimateTextWidth(contactLine, cSize, false);
      drawText(contactLine, centered ? Math.max(MARGIN_X, (PAGE_W - contactW) / 2) : MARGIN_X, y, cSize, false);
      y -= 6 * scale;
    }

    // Summary
    const summaryText = tailored?.summary || profile.summaryShort || profile.summary || "";
    if (summaryText) {
      drawSectionHeader("Summary");
      const sSize = sz(8.0);
      for (const line of wrapTextLines(summaryText, CONTENT_W, sSize, false)) {
        ensureSpace(9 * scale);
        drawText(line, MARGIN_X, y, sSize, false);
        y -= 8.9 * scale;
      }
    }

    // Skills
    const skillCats = tailored?.skillsCategories || profile.skillsCategories || {};
    if (Object.keys(skillCats).length > 0) {
      drawSectionHeader("Skills");
      const skSize = sz(7.9);
      for (const [cat, items] of Object.entries(skillCats)) {
        const lineStr = `${cat}: ${Array.isArray(items) ? items.join(", ") : items}`;
        const wrapped = wrapTextLines(lineStr, CONTENT_W, skSize, false);
        for (let i = 0; i < wrapped.length; i++) {
          ensureSpace(9 * scale);
          drawText(wrapped[i], MARGIN_X, y, skSize, false);
          y -= 8.7 * scale;
        }
      }
    }

    // Experience (renders dated subProjects under a single role when present)
    const expList =
      tailored?.experience ||
      (profile.workExperience || []).map((w) => ({
        company: w.company,
        title: w.title,
        location: w.location,
        period: w.period || `${w.startDateDisplay || ""} - ${w.endDateDisplay || ""}`.trim(),
        subProjects: w.subProjects || null,
        bullets: w.highlights || w.bullets || []
      }));

    if (expList.length > 0) {
      drawSectionHeader("Experience");
      const bSize = sz(7.9);
      for (const exp of expList) {
        ensureSpace(16 * scale);
        const hdr = [exp.company, exp.title].filter(Boolean).join(" - ");
        drawText(hdr, MARGIN_X, y, sz(8.4), true);
        const rightMeta = [exp.location, exp.period].filter(Boolean).join(" | ");
        if (rightMeta) drawRightText(rightMeta, y, sz(7.9), false);
        y -= 9.0 * scale;

        if (Array.isArray(exp.subProjects) && exp.subProjects.length > 0) {
          for (const sp of exp.subProjects) {
            ensureSpace(12 * scale);
            drawText(`Project: ${sp.name}`, MARGIN_X + 4, y, sz(8.0), true);
            if (sp.period) drawRightText(sp.period, y, sz(7.8), false);
            y -= 8.6 * scale;
            for (const b of sp.bullets || []) {
              const wrapped = wrapTextLines(bulletText(b), CONTENT_W - 14, bSize, false);
              for (let i = 0; i < wrapped.length; i++) {
                ensureSpace(8.8 * scale);
                if (i === 0) drawText("-", MARGIN_X + 4, y, bSize, true);
                drawText(wrapped[i], MARGIN_X + 12, y, bSize, false);
                y -= 8.5 * scale;
              }
            }
            y -= 1.0 * scale;
          }
        } else {
          for (const b of exp.bullets || []) {
            const wrapped = wrapTextLines(bulletText(b), CONTENT_W - 12, bSize, false);
            for (let i = 0; i < wrapped.length; i++) {
              ensureSpace(8.8 * scale);
              if (i === 0) drawText("-", MARGIN_X + 2, y, bSize, true);
              drawText(wrapped[i], MARGIN_X + 10, y, bSize, false);
              y -= 8.5 * scale;
            }
          }
        }
        y -= 1.5 * scale;
      }
    }

    // Projects
    const projList = (tailored?.projects || profile.projects || []).slice(0, 2);
    if (projList.length > 0) {
      drawSectionHeader("Projects");
      const pbSize = sz(7.8);
      for (const proj of projList) {
        ensureSpace(14 * scale);
        drawText(`${proj.name}${proj.stack ? ` (${proj.stack})` : ""}`, MARGIN_X, y, sz(8.1), true);
        y -= 8.6 * scale;
        for (const b of proj.bullets || []) {
          const wrapped = wrapTextLines(bulletText(b), CONTENT_W - 12, pbSize, false);
          for (let i = 0; i < wrapped.length; i++) {
            ensureSpace(8.8 * scale);
            if (i === 0) drawText("-", MARGIN_X + 2, y, pbSize, true);
            drawText(wrapped[i], MARGIN_X + 10, y, pbSize, false);
            y -= 8.4 * scale;
          }
        }
        y -= 1.2 * scale;
      }
    }

    // Education
    const eduList = tailored?.education || profile.education || [];
    if (eduList.length > 0) {
      drawSectionHeader("Education");
      for (const edu of eduList) {
        ensureSpace(10 * scale);
        const degText = edu.degreeShort
          ? `${edu.degreeShort}, ${edu.fieldOfStudy || ""}`
          : edu.degree || "";
        const gpaText = edu.gpa ? ` (GPA ${edu.gpa}${edu.gpaScale ? `/${edu.gpaScale}` : ""})` : "";
        drawText(`${edu.school} - ${degText}${gpaText}`, MARGIN_X, y, sz(8.0), true);
        const eduPeriod = edu.period || (edu.startYear && edu.endYear ? `${edu.startYear} - ${edu.endYear}` : "");
        if (eduPeriod) drawRightText(eduPeriod, y, sz(7.8), false);
        y -= 8.8 * scale;
      }
    }

    // Certifications
    const certList = tailored?.certifications || profile.certifications || [];
    if (certList.length > 0) {
      drawSectionHeader("Certifications");
      const cText = certList.join(" | ");
      const cSize = sz(7.8);
      for (const line of wrapTextLines(cText, CONTENT_W, cSize, false)) {
        ensureSpace(8.8 * scale);
        drawText(line, MARGIN_X, y, cSize, false);
        y -= 8.4 * scale;
      }
    }

    return pages;
  };

  // Try standard scale first; gently tighten to 0.90 only if slightly over 1 page.
  // Excessively bloated resumes still spill onto page 2 so the verifier catches them.
  const fonts = FONT_NAMES[style.font] || FONT_NAMES.Helvetica;
  try {
    for (const scale of [1.0, 0.94, 0.90]) {
      const pages = renderAtScale(scale);
      if (pages.length === 1) {
        return assemblePdfFromPages(pages, PAGE_W, PAGE_H, fonts);
      }
    }
    return assemblePdfFromPages(renderAtScale(1.0), PAGE_W, PAGE_H, fonts);
  } finally {
    widthFactor = 1;
  }
}

export function buildPureJsCoverLetterPdfBase64(coverLetterText, meta = {}, profile = {}) {
  const p = profile.personal || {};
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 54;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;
  const pages = [[]];
  let y = PAGE_H - 54;

  const currentOps = () => pages[pages.length - 1];
  const ensureSpace = (needed) => {
    if (y - needed < 48) {
      pages.push([]);
      y = PAGE_H - 54;
    }
  };
  const drawText = (txt, x, yPos, size = 10.5, bold = false) => {
    const fontRef = bold ? "/F2" : "/F1";
    currentOps().push(`BT ${fontRef} ${size.toFixed(1)} Tf 1 0 0 1 ${x.toFixed(1)} ${yPos.toFixed(1)} Tm (${sanitizePdfText(txt)}) Tj ET`);
  };

  if (p.fullName) {
    drawText(p.fullName, MARGIN_X, y, 15, true);
    y -= 14;
  }
  const cityState = p.location || [p.city, p.stateCode].filter(Boolean).join(", ");
  const contactLine = [cityState, p.email, p.phone].filter(Boolean).join(" | ");
  if (contactLine) {
    drawText(contactLine, MARGIN_X, y, 9.5, false);
    y -= 8;
  }
  currentOps().push(`0.2 0.25 0.35 RG 0.7 w ${MARGIN_X} ${y.toFixed(1)} m ${PAGE_W - MARGIN_X} ${y.toFixed(1)} l S`);
  y -= 22;

  const dateStr = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  drawText(dateStr, MARGIN_X, y, 10, false);
  y -= 18;
  if (meta?.company) {
    drawText(`Hiring Team - ${meta.company}`, MARGIN_X, y, 10.5, true);
    y -= 14;
  }
  if (meta?.role) {
    drawText(`Re: ${meta.role}`, MARGIN_X, y, 10, false);
    y -= 20;
  }

  const paragraphs = String(coverLetterText || "").split(/\n\s*\n/);
  for (const para of paragraphs) {
    const lines = wrapTextLines(para, CONTENT_W, 10.2, false);
    for (const line of lines) {
      ensureSpace(15);
      drawText(line, MARGIN_X, y, 10.2, false);
      y -= 14;
    }
    y -= 8;
  }

  return assemblePdfFromPages(pages, PAGE_W, PAGE_H);
}

function assemblePdfFromPages(pages, pageW, pageH, fonts = FONT_NAMES.Helvetica) {
  const objects = [];
  const pageIds = pages.map((_, idx) => 5 + idx * 2);

  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /${fonts[0]} /Encoding /WinAnsiEncoding >>`;
  objects[4] = `<< /Type /Font /Subtype /Type1 /BaseFont /${fonts[1]} /Encoding /WinAnsiEncoding >>`;

  pages.forEach((ops, idx) => {
    const pageObjId = 5 + idx * 2;
    const contentObjId = 6 + idx * 2;
    const streamStr = ops.join("\n");
    objects[pageObjId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>`;
    objects[contentObjId] = `<< /Length ${streamStr.length} >>\nstream\n${streamStr}\nendstream`;
  });

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;

  return btoa(pdf);
}

export async function generateTailoredResumePdf(tailored, profile, settings) {
  const companionUrl = settings?.companionServerUrl || "http://127.0.0.1:18765";
  const style = resumeStyleFrom(settings);
  // The LaTeX engine has one fixed look; any other template or size uses the built-in writer.
  if (style.template === "classic" && style.size === "normal") try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const resp = await fetch(`${companionUrl}/api/compile-pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "resume", tailored, profile }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (resp.ok) {
      const data = await resp.json();
      if (data?.pdfBase64) {
        return { pdfBase64: data.pdfBase64, engine: "pdflatex" };
      }
    }
  } catch (_) {
    // Companion server offline — use pure-JS native PDF generator seamlessly
  }
  return {
    pdfBase64: buildPureJsResumePdfBase64(tailored, profile, style),
    engine: style.template === "classic" ? "jobify-native-pdf" : `jobify-native-pdf:${style.template}`
  };
}

export async function generateCoverLetterPdf(coverLetterText, meta, profile, settings) {
  const companionUrl = settings?.companionServerUrl || "http://127.0.0.1:18765";
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const resp = await fetch(`${companionUrl}/api/compile-pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "cover_letter", coverLetterText, meta, profile }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (resp.ok) {
      const data = await resp.json();
      if (data?.pdfBase64) {
        return { pdfBase64: data.pdfBase64, engine: "pdflatex" };
      }
    }
  } catch (_) {
    // Fallback to pure-JS PDF generator
  }
  return {
    pdfBase64: buildPureJsCoverLetterPdfBase64(coverLetterText, meta, profile),
    engine: "jobify-native-pdf"
  };
}
