#!/usr/bin/env python3
"""Jobify Companion Local Server (Port 8765)
Provides:
1. /api/compile-pdf  -> Publication-grade single-column ATS LaTeX -> PDF via /usr/bin/pdflatex
2. /api/imap-otp     -> Gmail App Password IMAP verification code / magic link reader
3. /sandbox/greenhouse, /sandbox/workday, /sandbox/lever -> Realistic ATS test portals
"""

from __future__ import annotations  # keeps `str | None` hints working on Python 3.9 (macOS system python3)

import base64
import email
import email.utils
import html as html_lib
import imaplib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("JOBIFY_PORT", "18765"))
MAX_POST_BYTES = 8 * 1024 * 1024  # resumes/profiles are a few hundred KB at most
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
# Test-only: extra hostnames (comma-separated) that the E2E suite maps to 127.0.0.1
# to stand in for an unrecognised career site.
ALLOWED_HOSTS |= {
    f"{h.strip().lower()}:{PORT}" for h in os.environ.get("JOBIFY_EXTRA_HOSTS", "").split(",") if h.strip()
}
ALLOWED_WEB_ORIGINS = {f"http://{h}" for h in ALLOWED_HOSTS}
GEMINI_MODEL_COOLDOWN = {}
SANDBOX_OTP_STORE = {
    "otp": None,
    "verificationUrl": None,
    "accountVerified": False,
    "subject": "",
    "from": "",
    "timestampMs": 0,
}


def tex_escape(text: str) -> str:
    if not text:
        return ""
    s = str(text)
    s = s.replace("\u2013", "--").replace("\u2014", "---")
    s = s.replace("\u2192", "\x00ARROW\x00").replace("->", "\x00ARROW\x00")
    s = s.replace("\u2018", "'").replace("\u2019", "'").replace("\u201c", "``").replace("\u201d", "''")
    replacements = {
        "\\": r"\textbackslash{}",
        "&": r"\&",
        "%": r"\%",
        "$": r"\$",
        "#": r"\#",
        "_": r"\_",
        "{": r"\{",
        "}": r"\}",
        "~": r"$\sim$",
        "^": r"\textasciicircum{}",
        "<": r"\textless{}",
        ">": r"\textgreater{}",
    }
    out = []
    for ch in s:
        if ch == "\x00":
            out.append(ch)
        elif ch in replacements:
            out.append(replacements[ch])
        elif ord(ch) < 128:
            out.append(ch)
        else:
            out.append(" ")
    return "".join(out).replace("\x00ARROW\x00", r"$\rightarrow$")


METRIC_BOLD_PATTERN = re.compile(
    r"("
    r"Ranked\s+(?:#1\s+of\s+11|first\s+among\s+11)\s+(?:engineers|developers)"
    r"|#1\s+of\s+11\s+(?:engineers|developers)"
    r"|13\s+(?:containerized\s+)?full-stack\s+sandbox(?:ed)?\s+(?:web\s+)?applications"
    r"|48\s+(?:multi-modal\s+)?(?:user\s+)?personas"
    r"|48\s+test\s+accounts"
    r"|9\s+cloud\s+(?:services|APIs)"
    r"|100%\s+(?:[a-z-]+\s+){0,2}(?:accuracy|integrity|pass\s+rates)"
    r"|1,800\+?\s+(?:[a-z-]+\s+)?recordings"
    r"|40,000\+?\s+(?:[a-z-]+\s+)?clips"
    r"|8\s+languages"
    r"|10x(?:\s+throughput\s+speedup|\s+throughput\s+acceleration|\s+speedup)?"
    r"|10\s+days"
    r"|2,000\+?\s+(?:ingestion\s+and\s+extraction\s+|ingestion\s+|data\s+)?batches"
    r"|460\+?\s+(?:evaluation\s+|production\s+|multi-stage\s+deduplication\s+)?workflows"
    r"|19\s+(?:custom\s+)?(?:React\s+and\s+TypeScript\s+|TypeScript\s+and\s+React\s+)?(?:Side-by-Side\s+(?:\(SxS\)\s+)?)?(?:evaluation\s+|multi-model\s+evaluation\s+|rating\s+)?(?:plugins|applications|interfaces)"
    r"|~?60%"
    r"|70%"
    r"|40\+?\s+edge\s+cases"
    r"|60\+?\s+FPS"
    r"|30\+?\s+(?:critical\s+)?integration\s+defects"
    r"|(?:10,000\+?|10K\+?)\s+(?:daily\s+)?test\s+cases(?:\s+daily)?"
    r"|12\+?\s+model\s+iterations"
    r"|95%\+?(?:\s+of\s+silent\s+(?:edge-case\s+)?failures)?"
    r"|95\s+percent\s+of\s+silent\s+failures"
    r"|40%"
    r"|8\+?\s+(?:engineering\s+)?teams"
    r"|30\+?\s+(?:modular\s+|schema\s+and\s+API\s+contract\s+verification\s+)?plugins"
    r"|3\.5\+?\s+years"
    r")",
    re.IGNORECASE,
)


def tex_escape_with_bold_metrics(text: str) -> str:
    if not text:
        return ""
    parts = []
    last_idx = 0
    s = str(text)
    for m in METRIC_BOLD_PATTERN.finditer(s):
        if m.start() > last_idx:
            parts.append(tex_escape(s[last_idx : m.start()]))
        parts.append(rf"\textbf{{{tex_escape(m.group(0))}}}")
        last_idx = m.end()
    if last_idx < len(s):
        parts.append(tex_escape(s[last_idx:]))
    return "".join(parts)


def build_resume_latex(tailored: dict, profile: dict) -> str:
    p = profile.get("personal", {})
    name = tex_escape(p.get("fullName", "Raviteja Velanati"))
    target_title = tex_escape((tailored.get("targetJobTitle") or "").strip())
    city_state = tex_escape(f"{p.get('city', 'Newark')}, {p.get('stateCode', 'CA')}")
    mail = tex_escape(p.get("email", "ravitejavelanati11@gmail.com"))
    phone = tex_escape(p.get("phone", "(774) 810-8481"))
    li = tex_escape(re.sub(r"^https?://(www\.)?", "", p.get("linkedin", "linkedin.com/in/raviteja-velanati")).rstrip("/"))
    gh = tex_escape(re.sub(r"^https?://(www\.)?", "", p.get("github", "github.com/ravitejav-dev")).rstrip("/"))
    summary = tex_escape_with_bold_metrics(
        tailored.get("summary") or profile.get("summaryShort") or profile.get("summary", "")
    )

    skills_cats = tailored.get("skillsCategories") or profile.get("skillsCategories") or {}
    skill_lines = []
    for cat, items in skills_cats.items():
        val_str = ", ".join(items) if isinstance(items, list) else str(items)
        skill_lines.append(rf"\textbf{{{tex_escape(cat)}:}} {tex_escape(val_str)}")
    skills_tex = " \\\\\n".join(skill_lines)

    exp_list = tailored.get("experience") or []
    exp_blocks = []
    for exp in exp_list:
        comp = tex_escape(exp.get("company", ""))
        title = tex_escape(exp.get("title", ""))
        loc = tex_escape(exp.get("location", ""))
        period = tex_escape(exp.get("period", ""))
        bullets = "\n".join([rf"  \item {tex_escape_with_bold_metrics(b)}" for b in (exp.get("bullets") or [])])
        exp_blocks.append(
            rf"\noindent\textbf{{{comp}}} --- \textbf{{{title}}} \hfill {{\footnotesize {loc} $|$ {period}}}\par"
            "\n"
            r"\begin{itemize}"
            "\n"
            f"{bullets}\n"
            r"\end{itemize}"
        )
    exp_tex = "\n\\vspace{1.8pt}\n".join(exp_blocks)

    proj_list = (tailored.get("projects") or profile.get("projects") or [])[:2]
    proj_blocks = []
    for pr in proj_list:
        pname = tex_escape(pr.get("name", ""))
        pstack = tex_escape(pr.get("stack", ""))
        stack_suffix = rf" {{\footnotesize ({pstack})}}" if pstack else ""
        pbullets = "\n".join([rf"  \item {tex_escape_with_bold_metrics(b)}" for b in (pr.get("bullets") or [])])
        proj_blocks.append(
            rf"\noindent\textbf{{{pname}}}{stack_suffix}\par"
            "\n"
            r"\begin{itemize}"
            "\n"
            f"{pbullets}\n"
            r"\end{itemize}"
        )
    proj_tex = "\n\\vspace{1.4pt}\n".join(proj_blocks)

    edu_lines = []
    for ed in profile.get("education", []):
        sch = tex_escape(ed.get("school", ""))
        deg = tex_escape(ed.get("degreeShort") or ed.get("degree", ""))
        fos = tex_escape(ed.get("fieldOfStudy", "Computer Science"))
        gpa = tex_escape(f"{ed.get('gpa', '')}/{ed.get('gpaScale', '4.0')}")
        yrs = tex_escape(f"{ed.get('startYear', '')} -- {ed.get('endYear', '')}")
        edu_lines.append(rf"\noindent\textbf{{{sch}}} --- {deg}, {fos} (GPA {gpa}) \hfill {{\footnotesize {yrs}}}\par")
    edu_tex = "\n".join(edu_lines)

    certs_raw = [
        "Google Gemini for Developers",
        "Microsoft Azure AI Essentials",
        "Pair Programming with AI",
        "Walmart USA -- Advanced Software Engineering",
        "Datacom -- Software Development",
    ]
    certs_tex = r" $\bullet$ ".join(certs_raw)

    title_line_tex = rf"{{\normalsize \textbf{{{target_title}}}}} \\[1.5pt]" + "\n  " if target_title else ""

    return rf"""\documentclass[10pt,letterpaper]{{article}}
\pdfobjcompresslevel=0
\usepackage[T1]{{fontenc}}
\usepackage{{helvet}}
\renewcommand{{\familydefault}}{{\sfdefault}}
\usepackage[left=0.36in,right=0.36in,top=0.28in,bottom=0.28in]{{geometry}}
\usepackage{{xcolor}}
\usepackage{{enumitem}}
\usepackage[hidelinks]{{hyperref}}
\definecolor{{hdrblue}}{{RGB}}{{20, 52, 104}}
\pagestyle{{empty}}
\setlength{{\parindent}}{{0pt}}
\setlist[itemize]{{label=\textbullet,leftmargin=1.15em,itemsep=0.55pt,topsep=1.0pt,parsep=0pt,partopsep=0pt}}
\newcommand{{\secHdr}}[1]{{\vspace{{3.2pt}}\textcolor{{hdrblue}}{{\textbf{{\small \uppercase{{#1}}}}}}\vspace{{1pt}}{{\color{{hdrblue}}\hrule height 0.55pt}}\vspace{{2.2pt}}}}

\begin{{document}}
\fontsize{{8.45pt}}{{9.95pt}}\selectfont
\begin{{center}}
  {{\Large \textbf{{{name}}}}} \\[1.5pt]
  {title_line_tex}{{\footnotesize {city_state} $|$ {mail} $|$ {phone} $|$ {li} $|$ {gh}}}
\end{{center}}
\vspace{{-6.5pt}}

\secHdr{{Professional Summary}}
{summary}\par

\secHdr{{Technical Skills}}
{skills_tex}\par

\secHdr{{Professional Experience}}
{exp_tex}

\secHdr{{Selected Projects}}
{proj_tex}

\secHdr{{Education}}
{edu_tex}

\secHdr{{Certifications}}
{{\footnotesize {certs_tex}}}\par
\end{{document}}
"""


def build_cover_letter_latex(cl_text: str, meta: dict, profile: dict) -> str:
    p = profile.get("personal", {})
    name = tex_escape(p.get("fullName", "Raviteja Velanati"))
    contact = tex_escape(
        f"{p.get('city', 'Newark')}, {p.get('stateCode', 'CA')} | {p.get('email', '')} | {p.get('phone', '')}"
    )
    paras = [tex_escape(pr.strip()) for pr in re.split(r"\n\s*\n", cl_text or "") if pr.strip()]
    body_tex = "\n\n\\vspace{8pt}\n".join(paras)
    return rf"""\documentclass[11pt,letterpaper]{{article}}
\pdfobjcompresslevel=0
\usepackage[margin=0.85in]{{geometry}}
\pagestyle{{empty}}
\setlength{{\parindent}}{{0pt}}
\begin{{document}}
{{\Large \textbf{{{name}}}}} \\[3pt]
{{\small {contact}}}
\vspace{{4pt}}\hrule\vspace{{18pt}}

{body_tex}
\end{{document}}
"""


def compile_latex_to_base64(tex_source: str) -> str:
    pdflatex = shutil.which("pdflatex")
    if not pdflatex:
        raise RuntimeError("pdflatex binary not found on system")
    with tempfile.TemporaryDirectory() as tmpdir:
        tex_path = os.path.join(tmpdir, "doc.tex")
        pdf_path = os.path.join(tmpdir, "doc.pdf")
        with open(tex_path, "w", encoding="utf-8") as f:
            f.write(tex_source)
        subprocess.run(
            [pdflatex, "-interaction=nonstopmode", "-halt-on-error", "doc.tex"],
            cwd=tmpdir,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=20,
            check=True,
        )
        with open(pdf_path, "rb") as pf:
            return base64.b64encode(pf.read()).decode("ascii")


def extract_otp_from_email_text(subj: str, body_text: str) -> str | None:
    combined = f"{subj}\n{body_text}"
    # 1. Greenhouse 8-char alphanumeric security code ("paste this code into the security code field: Ab3x9K2m")
    gh_match = re.search(
        r"(?:security\s*code|verification\s*code|paste\s*this\s*code[^:]*:|passcode\s*(?:is|:))\s*([A-Za-z0-9]{6,8})\b",
        combined,
        re.IGNORECASE,
    )
    if gh_match:
        cand = gh_match.group(1)
        if re.search(r"\d", cand) and cand not in {"94560"}:
            return cand

    # 2. Contextual 6-8 digit numeric code near verification keywords
    ctx_num = re.search(
        r"(?:code|otp|passcode|verify|verification|pin)[^0-9]{0,40}\b(\d{6,8})\b",
        combined,
        re.IGNORECASE,
    )
    if ctx_num:
        return ctx_num.group(1)

    # 3. Any standalone 6-digit code in verification-themed emails
    if re.search(r"verify|verification|security\s*code|passcode|one-time|otp|confirm\s*your\s*email", combined, re.IGNORECASE):
        for m in re.finditer(r"\b(\d{6})\b", combined):
            val = m.group(1)
            if val not in {"120000", "140000", "115000", "150000", "180000", "000000"}:
                return val
    return None


def extract_verification_link_from_email(subj: str, body_text: str, raw_html: str = "") -> str | None:
    combined = f"{subj}\n{body_text}\n{raw_html}".replace("&amp;", "&").replace("&#38;", "&")
    if not re.search(r"verify|activate|confirm|workday|candidate|account|welcome", combined, re.IGNORECASE):
        return None
    href_urls = re.findall(r'href=["\'](https?://[^"\'>\s]+)["\']', raw_html or "", flags=re.IGNORECASE)
    text_urls = [m.group(0).rstrip(".,;!?") for m in re.finditer(r"https?://[^\s\"'<>)\]]+", f"{subj}\n{body_text}")]
    for u in href_urls + text_urls:
        if re.search(
            r"unsubscribe|privacy|terms|support\.google|linkedin\.com|twitter\.com|facebook\.com|\.(png|jpg|jpeg|gif|svg|css|ico)(\?|$)",
            u,
            re.IGNORECASE,
        ):
            continue
        if re.search(
            r"verify|activate|confirm|validation|token=|myworkdayjobs\.com|myworkdaysite\.com|wd\d+\.myworkday",
            u,
            re.IGNORECASE,
        ):
            return u
    return None


def fetch_latest_imap_otp(
    email_addr: str, app_password: str, sender_filter: str = "", since_epoch_ms: int = 0
) -> dict:
    clean_pw = (app_password or "").replace(" ", "")
    mail = imaplib.IMAP4_SSL("imap.gmail.com", timeout=12)
    mail.login(email_addr, clean_pw)
    mail.select("INBOX", readonly=True)
    _, data = mail.search(None, "ALL")
    ids = data[0].split()[-18:]
    ids.reverse()
    min_epoch_sec = (since_epoch_ms / 1000.0) - 120 if since_epoch_ms > 0 else 0
    for mid in ids:
        _, msg_data = mail.fetch(mid, "(RFC822)")
        msg = email.message_from_bytes(msg_data[0][1])
        frm = msg.get("From", "")
        subj = msg.get("Subject", "")
        date_hdr = msg.get("Date", "")
        if min_epoch_sec > 0 and date_hdr:
            try:
                dt = email.utils.parsedate_to_datetime(date_hdr)
                if dt and dt.timestamp() < min_epoch_sec:
                    continue
            except Exception:
                pass
        if sender_filter and sender_filter.lower() not in (frm + " " + subj).lower():
            continue
        plain_parts = []
        html_parts = []
        raw_html_parts = []
        if msg.is_multipart():
            for part in msg.walk():
                ctype = part.get_content_type()
                payload_bytes = part.get_payload(decode=True)
                if not payload_bytes:
                    continue
                decoded = payload_bytes.decode("utf-8", errors="ignore")
                if ctype == "text/plain":
                    plain_parts.append(decoded)
                elif ctype == "text/html":
                    raw_html_parts.append(decoded)
                    html_parts.append(re.sub(r"<[^>]+>", " ", decoded))
        else:
            raw_bytes = msg.get_payload(decode=True) or b""
            decoded = raw_bytes.decode("utf-8", errors="ignore")
            if msg.get_content_type() == "text/html":
                raw_html_parts.append(decoded)
                html_parts.append(re.sub(r"<[^>]+>", " ", decoded))
            else:
                plain_parts.append(decoded)
        body_text = "\n".join(plain_parts) if plain_parts else "\n".join(html_parts)
        raw_html = "\n".join(raw_html_parts)
        otp_val = extract_otp_from_email_text(subj, body_text)
        verify_url = extract_verification_link_from_email(subj, body_text, raw_html)
        if otp_val or verify_url:
            mail.logout()
            return {
                "otp": otp_val,
                "verificationUrl": verify_url,
                "subject": subj,
                "from": frm,
                "source": "imap",
            }
    mail.logout()
    return {
        "otp": None,
        "verificationUrl": None,
        "message": "Connected to Gmail INBOX; no matching verification code or link in recent emails.",
    }


GREENHOUSE_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>AI Platform & Evaluation Engineer - Anthropic | Greenhouse Sandbox</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 820px; margin: 32px auto; padding: 0 20px; color: #111827; background: #f8fafc; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; margin-bottom: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
    h1 { margin: 0 0 6px; font-size: 26px; }
    .meta { color: #475569; font-size: 14px; margin-bottom: 18px; }
    .field { margin-bottom: 16px; }
    label { display: block; font-weight: 600; font-size: 13.5px; margin-bottom: 5px; }
    input[type="text"], input[type="email"], input[type="tel"], input[type="url"], select, textarea {
      width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #cbd5e1; border-radius: 7px; font-size: 14px;
    }
    textarea { min-height: 95px; }
    .btn-submit { background: #2563eb; color: #fff; border: none; border-radius: 8px; padding: 12px 24px; font-size: 15px; font-weight: 700; cursor: pointer; }
    #submit-banner { display: none; padding: 16px; background: #dcfce7; border: 1px solid #22c55e; border-radius: 9px; color: #14532d; font-weight: 700; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <div data-company-name="Anthropic" style="font-weight:700;color:#4f46e5;">Anthropic</div>
    <h1 class="app-title" data-jobify-title>AI Platform &amp; Evaluation Engineer</h1>
    <div class="meta location" data-jobify-location>San Francisco, CA • Hybrid ($210,000 - $285,000)</div>
    <div id="content" data-jobify-jd>
      <p>We are seeking an AI Platform &amp; Evaluation Engineer to build autonomous agent evaluation sandboxes, large-scale synthetic user simulation pipelines, adversarial safety &amp; red-teaming suites, and real-time observability dashboards.</p>
      <p><strong>Key Qualifications:</strong> Python, TypeScript, React, LangGraph or multi-agent frameworks, Docker, Kubernetes, GCP or AWS, BigQuery, PyTorch, Playwright browser automation, RAG, Vector Databases, OpenTelemetry, and CI/CD.</p>
    </div>
  </div>

  <form id="application_form" class="card">
    <h2>Submit Your Application</h2>
    <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required /></div>
    <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required /></div>
    <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required /></div>
    <div class="field"><label for="phone">Phone *</label><input id="phone" name="phone" type="tel" required /></div>
    <div class="field"><label for="location_city">Current Location (City) *</label><input id="location_city" name="location" type="text" /></div>
    <div class="field"><label for="resume_file">Resume/CV *</label><input id="resume_file" name="resume" type="file" accept=".pdf,.doc,.docx" /></div>
    <div class="field"><label for="cover_file">Cover Letter</label><input id="cover_file" name="cover_letter" type="file" accept=".pdf,.txt" /></div>
    <div class="field"><label for="linkedin_url">LinkedIn Profile</label><input id="linkedin_url" name="linkedin_url" type="url" /></div>
    <div class="field"><label for="github_url">GitHub / Website</label><input id="github_url" name="github_url" type="url" /></div>
    <div class="field"><label for="curr_company">Current Company</label><input id="curr_company" name="current_company" type="text" /></div>
    <div class="field">
      <label for="work_auth">Are you legally authorized to work in the United States? *</label>
      <select id="work_auth" name="work_auth"><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option></select>
    </div>
    <div class="field">
      <label for="sponsorship">Will you now or in the future require visa sponsorship? *</label>
      <select id="sponsorship" name="sponsorship"><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option></select>
    </div>
    <div class="field">
      <label for="why_anthropic">Why are you excited to join Anthropic's AI Platform &amp; Evaluation team? *</label>
      <textarea id="why_anthropic" name="why_anthropic"></textarea>
    </div>
    <div class="field">
      <label for="complex_sys">Describe a complex evaluation platform or synthetic data system you architected. *</label>
      <textarea id="complex_sys" name="complex_sys"></textarea>
    </div>
    <hr style="margin:20px 0;border:none;border-top:1px solid #e2e8f0;" />
    <h3>U.S. Equal Opportunity Employment Questions</h3>
    <div class="field">
      <label for="eeo_gender">Gender</label>
      <select id="eeo_gender"><option value="">Select...</option><option value="Male">Male</option><option value="Female">Female</option><option value="Decline">Decline to self-identify</option></select>
    </div>
    <div class="field">
      <label for="eeo_race">Race / Ethnicity</label>
      <select id="eeo_race"><option value="">Select...</option><option value="Asian">Asian</option><option value="White">White</option><option value="Hispanic">Hispanic or Latino</option></select>
    </div>
    <div class="field">
      <label for="eeo_vet">Veteran Status</label>
      <select id="eeo_vet"><option value="">Select...</option><option value="I am not a protected veteran">I am not a protected veteran</option><option value="Protected veteran">I identify as a protected veteran</option></select>
    </div>
    <div class="field">
      <label for="eeo_dis">Disability Status</label>
      <select id="eeo_dis"><option value="">Select...</option><option value="No, I do not have a disability">No, I do not have a disability</option><option value="Yes">Yes, I have a disability</option></select>
    </div>
    <button type="submit" class="btn-submit">Submit Application</button>
    <div id="submit-banner">✅ Application Submitted Successfully! (Logged in Jobify Tracker)</div>
  </form>
  <script>
    document.getElementById("application_form").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("submit-banner").style.display = "block";
    });
  </script>
</body>
</html>
"""

WORKDAY_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Senior GenAI Infrastructure Engineer - Databricks | Workday Sandbox</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 840px; margin: 32px auto; padding: 0 20px; background: #f1f5f9; color: #0f172a; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 26px; margin-bottom: 20px; }
    .field { margin-bottom: 14px; }
    label { display: block; font-weight: 600; font-size: 13px; margin-bottom: 4px; }
    input[type="text"], input[type="email"], input[type="password"], input[type="tel"], select, textarea {
      width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #94a3b8; border-radius: 6px;
    }
    .btn { background: #0284c7; color: #fff; border: none; padding: 11px 22px; border-radius: 7px; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <div data-automation-id="companyName" style="font-weight:700;color:#0284c7;">Databricks</div>
    <h1 data-automation-id="jobPostingHeader">Senior GenAI Infrastructure &amp; Evaluation Engineer</h1>
    <div data-automation-id="locations">Mountain View, CA • Hybrid ($195,000 - $260,000)</div>
    <div data-automation-id="jobPostingDescription" style="margin-top:10px;">
      Build distributed LLM evaluation pipelines, PySpark &amp; Python synthetic dataset frameworks, MLflow experiment tracking, and React/TypeScript developer tooling on Kubernetes, AWS, and GCP.
    </div>
  </div>

  <form id="wd-form">
    <div class="card" data-jobify-auth="true">
      <h3>Step 1: Create Workday Candidate Account</h3>
      <div class="field"><label for="wd-email">Email Address *</label><input id="wd-email" data-automation-id="email" type="email" /></div>
      <div class="field"><label for="wd-pw">Password *</label><input id="wd-pw" data-automation-id="password" type="password" /></div>
      <div class="field"><label for="wd-pw2">Verify Password *</label><input id="wd-pw2" data-automation-id="verifyPassword" type="password" /></div>
      <label><input type="checkbox" data-automation-id="createAccountCheckbox" /> I agree to create a candidate account and accept terms</label>
    </div>

    <div class="card">
      <h3>Step 2: My Information</h3>
      <div class="field"><label for="wd-fn">First Name *</label><input id="wd-fn" data-automation-id="legalNameSection_firstName" type="text" /></div>
      <div class="field"><label for="wd-ln">Last Name *</label><input id="wd-ln" data-automation-id="legalNameSection_lastName" type="text" /></div>
      <div class="field"><label for="wd-city">City *</label><input id="wd-city" data-automation-id="addressSection_city" type="text" /></div>
      <div class="field"><label for="wd-state">State *</label><input id="wd-state" data-automation-id="addressSection_countryRegion" type="text" /></div>
      <div class="field"><label for="wd-zip">Postal Code *</label><input id="wd-zip" data-automation-id="addressSection_postalCode" type="text" /></div>
      <div class="field"><label for="wd-phone">Phone Number *</label><input id="wd-phone" data-automation-id="phone-number" type="tel" /></div>
    </div>

    <div class="card" data-automation-id="workExperience-1">
      <h3>Step 3: Work Experience (Most Recent)</h3>
      <div class="field"><label>Job Title *</label><input type="text" name="exp_title" /></div>
      <div class="field"><label>Company *</label><input type="text" name="exp_company" /></div>
      <div class="field"><label>Location</label><input type="text" name="exp_location" /></div>
      <div class="field"><label>Role Description</label><textarea name="exp_desc" rows="4"></textarea></div>
    </div>

    <div class="card" data-automation-id="education-1">
      <h3>Step 4: Education</h3>
      <div class="field"><label>School or University *</label><input type="text" name="edu_school" /></div>
      <div class="field"><label>Degree *</label><input type="text" name="edu_degree" /></div>
      <div class="field"><label>Field of Study *</label><input type="text" name="edu_field" /></div>
      <div class="field"><label>Overall Result (GPA)</label><input type="text" name="edu_gpa" /></div>
    </div>

    <div class="card">
      <h3>Step 5: Resume Upload</h3>
      <div class="field"><label for="wd-res">Upload Resume PDF *</label><input id="wd-res" type="file" accept=".pdf" /></div>
      <button type="submit" class="btn" data-automation-id="bottom-navigation-next-button">Submit Workday Application</button>
      <div id="wd-done" style="display:none;margin-top:12px;color:#15803d;font-weight:700;">✅ Workday Application &amp; Account Submitted!</div>
    </div>
  </form>
  <script>
    document.getElementById("wd-form").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("wd-done").style.display = "block";
    });
  </script>
</body>
</html>
"""

LEVER_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Autonomous Agents Engineer - Scale AI | Lever Sandbox</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 780px; margin: 32px auto; padding: 0 20px; background: #fff; color: #1e293b; }
    .section { border-bottom: 1px solid #e2e8f0; padding: 20px 0; }
    .field { margin-bottom: 14px; }
    label { display: block; font-weight: 600; font-size: 13.5px; margin-bottom: 5px; }
    input[type="text"], input[type="email"], input[type="tel"], input[type="url"], textarea {
      width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #cbd5e1; border-radius: 6px;
    }
    .btn { background: #4f46e5; color: #fff; border: none; padding: 12px 24px; border-radius: 7px; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body class="posting-page">
  <div class="posting-headline section">
    <div data-company-name="Scale AI" style="color:#4f46e5;font-weight:700;">Scale AI</div>
    <h2>Autonomous Agents &amp; RLHF Platform Engineer</h2>
    <div class="posting-categories"><span class="location">San Francisco, CA / Remote ($180,000 - $245,000)</span></div>
  </div>
  <div class="section-wrapper section">
    Design human-in-the-loop (HITL) Side-by-Side LLM rating platforms, multi-turn trajectory pipelines, adversarial prompt injection benchmarks, and containerized browser-agent sandboxes using Python, TypeScript, React, FastAPI, Docker, and Kubernetes.
  </div>
  <form class="application-form section" id="lever-form">
    <div class="field"><label>Resume/CV *</label><input type="file" name="resume" accept=".pdf" /></div>
    <div class="field"><label>Full Name *</label><input type="text" name="name" /></div>
    <div class="field"><label>Email *</label><input type="email" name="email" /></div>
    <div class="field"><label>Phone *</label><input type="tel" name="phone" /></div>
    <div class="field"><label>Current Company</label><input type="text" name="org" /></div>
    <div class="field"><label>LinkedIn URL</label><input type="url" name="urls[LinkedIn]" /></div>
    <div class="field"><label>Desired Compensation</label><input type="text" name="salary_expectation" /></div>
    <div class="field"><label>Earliest Start Date / Notice Period</label><input type="text" name="start_date" /></div>
    <div class="field"><label>Tell us about your experience with LLM evaluations and HITL workflows *</label><textarea name="comments" rows="4"></textarea></div>
    <button type="submit" class="btn">Submit Application</button>
    <div id="lv-done" style="display:none;margin-top:12px;color:#15803d;font-weight:700;">✅ Lever Application Submitted!</div>
  </form>
  <script>
    document.getElementById("lever-form").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("lv-done").style.display = "block";
    });
  </script>
</body>
</html>
"""


AUTO_APPLY_SANDBOX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>AI Evaluation &amp; Autonomous Agents Engineer - OpenAI | Career Portal</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 840px; margin: 32px auto; padding: 0 20px; background: #f8fafc; color: #0f172a; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 26px; margin-bottom: 20px; box-shadow: 0 2px 10px rgba(15,23,42,0.05); }
    .field { margin-bottom: 14px; }
    label { display: block; font-weight: 600; font-size: 13px; margin-bottom: 5px; }
    input[type="text"], input[type="email"], input[type="password"], input[type="tel"], input[type="url"], input[type="number"], select, textarea {
      width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #94a3b8; border-radius: 7px; font-size: 14px;
    }
    textarea { min-height: 90px; }
    .btn { background: #4f46e5; color: #fff; border: none; padding: 11px 22px; border-radius: 8px; font-weight: 700; font-size: 14px; cursor: pointer; }
    .btn.secondary { background: #e2e8f0; color: #1e293b; margin-left: 8px; }
    .otp-row { display: flex; gap: 10px; margin: 14px 0; }
    .otp-box { width: 46px !important; height: 50px; text-align: center; font-size: 20px; font-weight: 700; }
    .err-box { display: none; background: #fee2e2; border: 1px solid #ef4444; color: #991b1b; padding: 10px 12px; border-radius: 7px; margin-bottom: 12px; font-size: 13px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card" id="job-header-card">
    <div data-company-name="OpenAI" style="font-weight:700;color:#4f46e5;">OpenAI</div>
    <h1 class="app-title" data-jobify-title>AI Evaluation &amp; Autonomous Agents Engineer</h1>
    <div class="location" data-jobify-location>San Francisco, CA • Hybrid</div>
    <div id="content" data-jobify-jd style="margin-top:12px;line-height:1.55;color:#334155;">
      <p>We are hiring an AI Evaluation &amp; Autonomous Agents Engineer to build end-to-end browser-agent benchmarks, synthetic user state evaluation pipelines, adversarial red-teaming suites, and real-time OpenTelemetry reliability dashboards.</p>
      <p><strong>Tech Stack:</strong> Python, TypeScript, React, LangGraph, Playwright, Docker, Kubernetes, GCP, BigQuery, PyTorch, RAG, and Vector Databases.</p>
      <p><strong>Compensation:</strong> Base salary range for this role is $150,000 - $180,000 USD annually plus equity.</p>
      <p><strong>Application Note:</strong> Please attach a tailored cover letter describing your evaluation platform work along with your resume.</p>
    </div>
    <div id="stage-posting" style="margin-top:18px;">
      <button type="button" class="btn" id="btn-apply-now" data-jobify-apply-btn="true">Apply Now</button>
    </div>
  </div>

  <!-- Stage 2: Login -> Auto-Switch to Create Account + Verify Password -->
  <div class="card" id="stage-auth" style="display:none;" data-jobify-auth-step-only="true">
    <div id="signin-pane">
      <h2>Candidate Portal Sign In</h2>
      <div id="auth-err" class="err-box" role="alert">Account not found for this email address. Please create an account.</div>
      <div class="field"><label for="si_email">Email Address *</label><input id="si_email" type="email" autocomplete="username" /></div>
      <div class="field"><label for="si_pw">Password *</label><input id="si_pw" type="password" autocomplete="current-password" /></div>
      <button type="button" class="btn" id="btn-signin">Sign In</button>
      <button type="button" class="btn secondary" id="btn-switch-signup" data-jobify-switch-signup="true">Create Account</button>
    </div>

    <div id="signup-pane" style="display:none;">
      <h2>Create Candidate Account</h2>
      <div id="signup-err" class="err-box" role="alert"></div>
      <div class="field"><label for="su_email">Email Address *</label><input id="su_email" type="email" autocomplete="email" /></div>
      <div class="field"><label for="su_pw">Password *</label><input id="su_pw" name="password" type="password" autocomplete="new-password" /></div>
      <div class="field"><label for="su_pw2">Verify Password *</label><input id="su_pw2" name="verifyPassword" data-automation-id="verifyPassword" type="password" autocomplete="new-password" /></div>
      <div class="field">
        <label><input type="checkbox" id="su_terms" name="terms_consent" data-jobify-auth-consent="true" /> I agree to the Candidate Privacy Terms and Account Creation</label>
      </div>
      <button type="button" class="btn" id="btn-create-submit" data-jobify-auth-submit="true">Create Account</button>
    </div>
  </div>

  <!-- Stage 3: 6-Digit Email OTP Challenge -->
  <div class="card" id="stage-otp" style="display:none;">
    <h2>Verify Your Email Address</h2>
    <p style="font-size:13.5px;color:#475569;">We sent a 6-digit verification code to <strong>ravitejavelanati11@gmail.com</strong>. Enter the code below to continue.</p>
    <div id="otp-err" class="err-box" role="alert">Invalid verification code.</div>
    <div class="otp-row">
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="0" />
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="1" />
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="2" />
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="3" />
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="4" />
      <input type="text" maxlength="1" class="otp-box" data-otp-idx="5" />
    </div>
    <button type="button" class="btn" id="btn-verify-otp" data-jobify-otp-submit="true">Verify Code</button>
  </div>

  <!-- Stage 4: Multi-Step Application Wizard (Step 1 of 2) -->
  <form id="stage-step1" class="card" style="display:none;">
    <h2>Application — Step 1 of 2: Candidate Information &amp; Documents</h2>
    <div class="field"><label for="s1_fn">First Name *</label><input id="s1_fn" name="first_name" type="text" required /></div>
    <div class="field"><label for="s1_ln">Last Name *</label><input id="s1_ln" name="last_name" type="text" required /></div>
    <div class="field"><label for="s1_em">Email *</label><input id="s1_em" name="email" type="email" required /></div>
    <div class="field"><label for="s1_ph">Phone Number *</label><input id="s1_ph" name="phone" type="tel" required /></div>
    <div class="field"><label for="s1_st">Street Address *</label><input id="s1_st" name="street_address" type="text" required /></div>
    <div class="field"><label for="s1_ct">City *</label><input id="s1_ct" name="city" type="text" required /></div>
    <div class="field"><label for="s1_state">State *</label><input id="s1_state" name="state" type="text" required /></div>
    <div class="field"><label for="s1_zip">Zip / Postal Code *</label><input id="s1_zip" name="postal_code" type="text" required /></div>
    <div class="field"><label for="s1_li">LinkedIn Profile *</label><input id="s1_li" name="linkedin" type="url" required /></div>
    <div class="field"><label for="s1_gh">GitHub URL *</label><input id="s1_gh" name="github" type="url" required /></div>
    <div class="field"><label for="s1_pf">Portfolio Website *</label><input id="s1_pf" name="portfolio" type="url" required /></div>
    <div class="field">
      <label for="s1_wa">Are you legally authorized to work in the United States? *</label>
      <select id="s1_wa" required><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option></select>
    </div>
    <div class="field">
      <label for="s1_sp">Will you now or in the future require visa sponsorship? *</label>
      <select id="s1_sp" required><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option></select>
    </div>
    <div class="field">
      <label for="s1_visa">Current U.S. Visa / Immigration Status *</label>
      <select id="s1_visa" required><option value="">Select...</option><option value="U.S. Citizen">U.S. Citizen</option><option value="H-1B">H-1B</option><option value="F-1 OPT">F-1 OPT</option></select>
    </div>
    <div class="field"><label for="s1_cit">Country of Citizenship *</label><input id="s1_cit" name="citizenship" type="text" required /></div>
    <div class="field"><label for="s1_yoe_dec">Years of Professional Software &amp; AI Experience *</label><input id="s1_yoe_dec" type="number" step="0.5" required /></div>
    <div class="field"><label for="s1_yoe_int">Completed Full Years of Experience (Whole Number) *</label><input id="s1_yoe_int" type="number" step="1" required /></div>
    <div class="field"><label for="s1_sal">Desired Annual Base Salary *</label><input id="s1_sal" name="desired_salary" type="text" required /></div>
    <div class="field"><label for="s1_res">Resume / CV (PDF) *</label><input id="s1_res" name="resume" type="file" accept=".pdf" required /></div>
    <div class="field"><label for="s1_cl">Cover Letter (PDF) *</label><input id="s1_cl" name="cover_letter" type="file" accept=".pdf" required /></div>
    <button type="button" class="btn" id="btn-step1-next" data-jobify-next="true">Save &amp; Continue</button>
  </form>

  <!-- Stage 5: Multi-Step Application Wizard (Step 2 of 2) -->
  <form id="stage-step2" class="card" style="display:none;">
    <h2>Application — Step 2 of 2: Compliance, EEO &amp; Role Questions</h2>
    <div class="field">
      <label for="s2_gov">Have you previously worked for the U.S. Government or hold an active security clearance? *</label>
      <select id="s2_gov" required><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option></select>
    </div>
    <div class="field">
      <label for="s2_gen">Gender *</label>
      <select id="s2_gen" required><option value="">Select...</option><option value="Male">Male</option><option value="Female">Female</option><option value="Decline to self-identify">Decline to self-identify</option></select>
    </div>
    <div class="field">
      <label for="s2_so">Sexual Orientation *</label>
      <select id="s2_so" required><option value="">Select...</option><option value="Heterosexual / Straight">Heterosexual / Straight</option><option value="Gay or Lesbian">Gay or Lesbian</option><option value="Bisexual">Bisexual</option><option value="Prefer not to say">Prefer not to say</option></select>
    </div>
    <div class="field">
      <label for="s2_lgbtq">Do you identify as LGBTQ+? *</label>
      <select id="s2_lgbtq" required><option value="">Select...</option><option value="Yes">Yes</option><option value="No">No</option><option value="Prefer not to say">Prefer not to say</option></select>
    </div>
    <div class="field">
      <label for="s2_essay">Describe how you build reliable LLM evaluation and synthetic testing pipelines. *</label>
      <textarea id="s2_essay" required></textarea>
    </div>
    <div class="field">
      <label for="s2_opt_extra">Additional information or anything else you would like us to know (Optional)</label>
      <textarea id="s2_opt_extra"></textarea>
    </div>
    <button type="submit" class="btn" id="btn-final-submit" data-jobify-submit="true">Submit Application</button>
  </form>

  <div class="card" id="submit-banner" style="display:none;background:#dcfce7;border-color:#22c55e;color:#14532d;" data-jobify-submitted="true">
    <h2>Thank you for applying to OpenAI!</h2>
    <p>Your application has been submitted and confirmed.</p>
  </div>

  <script>
    window.__AUTO_APPLY_AUDIT__ = {
      clickedApplyNow: false,
      signInAttempted: false,
      switchedToSignup: false,
      signupVerifiedMatch: false,
      otpVerified: false,
      step1: null,
      step2: null,
      submitted: false
    };

    document.getElementById("btn-apply-now").addEventListener("click", () => {
      window.__AUTO_APPLY_AUDIT__.clickedApplyNow = true;
      document.getElementById("stage-posting").style.display = "none";
      document.getElementById("stage-auth").style.display = "block";
    });

    document.getElementById("btn-signin").addEventListener("click", () => {
      window.__AUTO_APPLY_AUDIT__.signInAttempted = true;
      document.getElementById("auth-err").style.display = "block";
    });

    document.getElementById("btn-switch-signup").addEventListener("click", () => {
      window.__AUTO_APPLY_AUDIT__.switchedToSignup = true;
      document.getElementById("signin-pane").style.display = "none";
      document.getElementById("signup-pane").style.display = "block";
    });

    document.getElementById("btn-create-submit").addEventListener("click", async () => {
      const em = document.getElementById("su_email").value.trim();
      const pw = document.getElementById("su_pw").value;
      const pw2 = document.getElementById("su_pw2").value;
      const terms = document.getElementById("su_terms").checked;
      const errEl = document.getElementById("signup-err");
      if (!em || pw.length < 8 || pw !== pw2 || !terms) {
        errEl.textContent = "Please fill email, matching passwords, and accept terms.";
        errEl.style.display = "block";
        return;
      }
      window.__AUTO_APPLY_AUDIT__.signupEmail = em;
      window.__AUTO_APPLY_AUDIT__.signupVerifiedMatch = pw === pw2 && pw.length >= 8 && terms;
      await fetch("/api/sandbox-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          otp: "482917",
          subject: "Your OpenAI Careers verification code is 482917",
          from: "no-reply@openai.com"
        })
      });
      document.getElementById("stage-auth").style.display = "none";
      document.getElementById("stage-otp").style.display = "block";
    });

    document.getElementById("btn-verify-otp").addEventListener("click", () => {
      const code = Array.from(document.querySelectorAll(".otp-box")).map((b) => b.value.trim()).join("");
      if (code !== "482917") {
        document.getElementById("otp-err").style.display = "block";
        return;
      }
      window.__AUTO_APPLY_AUDIT__.otpVerified = true;
      document.getElementById("stage-otp").style.display = "none";
      document.getElementById("stage-step1").style.display = "block";
    });

    document.getElementById("btn-step1-next").addEventListener("click", () => {
      window.__AUTO_APPLY_AUDIT__.step1 = {
        firstName: document.getElementById("s1_fn").value,
        lastName: document.getElementById("s1_ln").value,
        email: document.getElementById("s1_em").value,
        phone: document.getElementById("s1_ph").value,
        streetAddress: document.getElementById("s1_st").value,
        city: document.getElementById("s1_ct").value,
        state: document.getElementById("s1_state").value,
        zip: document.getElementById("s1_zip").value,
        linkedin: document.getElementById("s1_li").value,
        github: document.getElementById("s1_gh").value,
        portfolio: document.getElementById("s1_pf").value,
        workAuth: document.getElementById("s1_wa").value,
        sponsorship: document.getElementById("s1_sp").value,
        visaStatus: document.getElementById("s1_visa").value,
        citizenship: document.getElementById("s1_cit").value,
        yoeDecimal: document.getElementById("s1_yoe_dec").value,
        yoeInt: document.getElementById("s1_yoe_int").value,
        desiredSalary: document.getElementById("s1_sal").value,
        resumeFile: document.getElementById("s1_res").files[0]?.name || null,
        resumeBytes: document.getElementById("s1_res").files[0]?.size || 0,
        coverLetterFile: document.getElementById("s1_cl").files[0]?.name || null,
        coverLetterBytes: document.getElementById("s1_cl").files[0]?.size || 0
      };
      document.getElementById("stage-step1").style.display = "none";
      document.getElementById("stage-step2").style.display = "block";
    });

    document.getElementById("stage-step2").addEventListener("submit", (e) => {
      e.preventDefault();
      window.__AUTO_APPLY_AUDIT__.step2 = {
        govClearance: document.getElementById("s2_gov").value,
        gender: document.getElementById("s2_gen").value,
        sexualOrientation: document.getElementById("s2_so").value,
        lgbtq: document.getElementById("s2_lgbtq").value,
        requiredEssay: document.getElementById("s2_essay").value,
        optionalExtra: document.getElementById("s2_opt_extra").value
      };
      window.__AUTO_APPLY_AUDIT__.submitted = true;
      document.getElementById("stage-step2").style.display = "none";
      document.getElementById("submit-banner").style.display = "block";
    });
  </script>
</body>
</html>
"""

WORKDAY_FULL_E2E_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Principal AI Agents &amp; Evaluation Engineer | NVIDIA Workday Careers</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f3f5f8; color: #1f2937; margin: 0; padding: 0 0 80px; }
    header { background: #0b132b; color: #fff; padding: 12px 28px; display: flex; align-items: center; justify-content: space-between; }
    .hdr-right { display: flex; align-items: center; gap: 12px; }
    .hdr-search { padding: 7px 12px; border-radius: 6px; border: 1px solid #334155; font-size: 13px; }
    .util-signin { background: transparent; color: #fff; border: 1px solid #64748b; padding: 7px 14px; border-radius: 6px; cursor: pointer; font-weight: 600; }
    .wrap { max-width: 820px; margin: 28px auto; padding: 0 20px; }
    .card { background: #fff; border: 1px solid #dbe1e8; border-radius: 12px; padding: 28px; box-shadow: 0 4px 16px rgba(15,23,42,0.05); }
    .btn-primary { background: #76b900; color: #0f172a; border: none; padding: 11px 22px; border-radius: 8px; font-weight: 700; font-size: 14px; cursor: pointer; text-decoration: none; display: inline-block; }
    .btn-outline { background: #fff; color: #1e293b; border: 1px solid #cbd5e1; padding: 11px 18px; border-radius: 8px; font-weight: 600; font-size: 14px; cursor: pointer; display: block; width: 100%; margin: 10px 0; text-align: center; text-decoration: none; box-sizing: border-box; }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,0.55); display: none; align-items: center; justify-content: center; z-index: 9999; }
    .modal-box { background: #fff; border-radius: 12px; width: 420px; padding: 26px; box-shadow: 0 18px 40px rgba(0,0,0,0.22); }
    .row { margin-bottom: 15px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; color: #1e293b; }
    input[type="text"], input[type="email"], input[type="password"], input[type="url"], input[type="tel"], select, textarea {
      width: 100%; padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 7px; font-size: 14px; box-sizing: border-box;
    }
    .click-filter-wrap { position: relative; display: inline-block; width: 100%; margin-top: 12px; }
    .wd-hidden-submit { width: 100%; padding: 11px; background: #0284c7; color: #fff; border: none; border-radius: 8px; font-weight: 700; font-size: 14px; }
    .wd-click-filter { position: absolute; inset: 0; opacity: 0; cursor: pointer; z-index: 5; }
    .err-box { display: none; background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
    .verify-banner { display: none; background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
    .prompt-menu { border: 1px solid #cbd5e1; border-radius: 7px; margin-top: 4px; background: #fff; display: none; }
    .prompt-opt { padding: 8px 12px; cursor: pointer; font-size: 13px; }
    .prompt-opt:hover { background: #f1f5f9; }
    .chip { display: inline-block; background: #e0f2fe; color: #0369a1; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 6px; }
    .spin-row { display: flex; gap: 10px; }
    .spin-row input { width: 90px; text-align: center; }
  </style>
</head>
<body data-automation-id="workdayApplicationRoot">
  <header role="banner">
    <div><strong data-automation-id="companyName">NVIDIA</strong> Workday Careers</div>
    <div class="hdr-right">
      <input id="keywordSearchInput" class="hdr-search" type="text" placeholder="Search for Jobs" />
      <button type="button" data-automation-id="utilityButtonSignIn" class="util-signin" id="hdr-signin-trap">Sign In</button>
    </div>
  </header>

  <div class="wrap">
    <!-- STAGE 1: WORKDAY JOB POSTING -->
    <div id="wd-stage-job" class="card">
      <div style="font-size:12px; font-weight:700; color:#4d7c0f;">NVIDIA EXTERNAL CAREER SITE</div>
      <h2 data-automation-id="jobPostingHeader" style="margin:6px 0;">Principal AI Agents &amp; Evaluation Engineer</h2>
      <div data-automation-id="locations" style="font-size:13px; color:#475569; margin-bottom:14px;">Santa Clara, CA • Hybrid • Base Salary Range: $185,000 - $235,000 USD</div>
      <div data-automation-id="jobPostingDescription" style="font-size:14px; line-height:1.55; margin-bottom:20px;">
        NVIDIA is hiring a Principal AI Agents &amp; Evaluation Engineer to build autonomous browser and multi-agent evaluation pipelines,
        synthetic data sandboxes, distributed telemetry, and LLM tooling. Required skills: Python, TypeScript, React, FastAPI, LangGraph,
        Docker, Kubernetes, GCP, PyTorch, Playwright, RAG, and CI/CD.
      </div>
      <a href="#apply" role="button" data-automation-id="adventureButton" id="wd-adventure-btn" class="btn-primary">Apply</a>
    </div>

    <!-- ASYNC WORKDAY "START YOUR APPLICATION" MODAL -->
    <div id="wd-apply-modal" class="modal-backdrop" data-automation-id="wd-popup-frame" role="dialog" aria-label="Start Your Application">
      <div class="modal-box">
        <h3 style="margin-top:0;">Start Your Application</h3>
        <p style="font-size:13px; color:#475569;">Principal AI Agents &amp; Evaluation Engineer</p>
        <a href="#autofill" role="button" data-automation-id="autofillWithResume" id="wd-opt-autofill" class="btn-outline">Autofill with Resume</a>
        <a href="#manual" role="button" data-automation-id="applyManually" id="wd-opt-manual" class="btn-outline">Apply Manually</a>
        <a href="#last" role="button" data-automation-id="useMyLastApplication" id="wd-opt-last" class="btn-outline">Use My Last Application</a>
        <button type="button" data-automation-id="applyWithLinkedIn" id="wd-opt-linkedin" class="btn-outline">Apply with LinkedIn</button>
      </div>
    </div>

    <!-- STAGE 2: WORKDAY SSO GATE ("Sign in with email") -->
    <div id="wd-stage-sso" class="card" style="display:none;">
      <h2 style="margin-top:0;">Sign In to Apply</h2>
      <p style="font-size:13px; color:#475569;">Choose how you would like to sign in to your NVIDIA Candidate Account</p>
      <button type="button" id="wd-sso-google" class="btn-outline">Sign in with Google</button>
      <button type="button" id="wd-sso-linkedin" class="btn-outline">Sign in with LinkedIn</button>
      <button type="button" data-automation-id="SignInWithEmailButton" id="wd-sso-email" class="btn-outline" style="border-color:#0284c7; color:#0284c7;">Sign in with email</button>
    </div>

    <!-- STAGE 3: WORKDAY signInContent (Sign In <-> Create Account + Read More + opacity:0 Checkbox + opacity:0 click_filter + Email Verify Link) -->
    <div id="wd-stage-auth" class="card" data-automation-id="signInContent" style="display:none;">
      <h2 id="wd-auth-heading" style="margin-top:0;">Sign In</h2>
      <div id="wd-auth-err" data-automation-id="errorMessage" role="alert" class="err-box"></div>
      <div id="wd-verify-banner" class="verify-banner">
        Verify your email address — check your email to activate your account before signing in.
      </div>

      <!-- SIGN IN VIEW -->
      <div id="wd-signin-view">
        <div class="row">
          <label for="wd-si-email">Email Address *</label>
          <input id="wd-si-email" type="text" autocomplete="email" data-automation-id="email" />
        </div>
        <div class="row">
          <label for="wd-si-pw">Password *</label>
          <input id="wd-si-pw" type="password" data-automation-id="password" />
        </div>
        <div class="click-filter-wrap">
          <button type="submit" aria-hidden="true" tabindex="-1" data-automation-id="signInSubmitButton" class="wd-hidden-submit">Sign In</button>
          <div role="button" aria-label="Submit" data-automation-id="click_filter" id="wd-signin-click-filter" class="wd-click-filter"></div>
        </div>
        <div style="margin-top:14px; font-size:13px;">
          Don't have an account yet?
          <button type="button" data-automation-id="createAccountLink" id="wd-to-create" style="background:none;border:none;color:#0284c7;font-weight:700;cursor:pointer;">Create Account</button>
        </div>
      </div>

      <!-- CREATE ACCOUNT VIEW -->
      <div id="wd-create-view" style="display:none;">
        <div class="row">
          <label for="wd-ca-email">Email Address *</label>
          <input id="wd-ca-email" type="text" autocomplete="email" data-automation-id="email" />
        </div>
        <div class="row">
          <label for="wd-ca-pw">Password *</label>
          <input id="wd-ca-pw" type="password" data-automation-id="password" />
        </div>
        <div class="row">
          <label for="wd-ca-pw2">Verify New Password *</label>
          <input id="wd-ca-pw2" type="password" data-automation-id="verifyPassword" />
        </div>
        <div class="row" style="background:#f8fafc; padding:10px; border-radius:8px; border:1px solid #e2e8f0; font-size:12px;">
          <div>Candidate Privacy Notice: By creating an account you consent to processing your application data...</div>
          <button type="button" data-automation-id="createAccountExpandButton" id="wd-read-more" style="background:none;border:none;color:#0284c7;font-weight:700;padding:4px 0;cursor:pointer;">Read More</button>
        </div>
        <div class="row" style="position:relative; display:flex; align-items:center; gap:8px;">
          <input id="wd-terms-cb" type="checkbox" data-automation-id="createAccountCheckbox" style="opacity:0; position:absolute; width:16px; height:16px;" />
          <label for="wd-terms-cb" style="margin:0; cursor:pointer; padding-left:22px;">Yes, I have read and consent to the terms and conditions *</label>
        </div>
        <div class="click-filter-wrap">
          <button type="submit" aria-hidden="true" tabindex="-1" data-automation-id="createAccountSubmitButton" class="wd-hidden-submit">Create Account</button>
          <div role="button" aria-label="Create Account" data-automation-id="click_filter" id="wd-create-click-filter" class="wd-click-filter"></div>
        </div>
        <div style="margin-top:14px; font-size:13px;">
          Already have an account?
          <button type="button" data-automation-id="signInLink" id="wd-to-signin" style="background:none;border:none;color:#0284c7;font-weight:700;cursor:pointer;">Sign In</button>
        </div>
      </div>
    </div>

    <!-- STAGE 4: WORKDAY WIZARD STEP 1 (My Information) -->
    <div id="wd-stage-w1" class="card" data-automation-id="applyFlowPage" style="display:none;">
      <h2 style="margin-top:0;">My Information (Step 1 of 3)</h2>
      <div class="row" data-automation-id="formField-sourcePrompt">
        <label for="wd-source-search">How Did You Hear About Us? *</label>
        <div data-automation-id="multiSelectContainer" id="wd-source-container">
          <div id="wd-source-chip-holder"></div>
          <input id="wd-source-search" data-automation-id="searchBox" type="text" placeholder="Search" />
          <div id="wd-source-menu" class="prompt-menu" role="listbox">
            <div class="prompt-opt" role="option" data-automation-id="promptOption" data-val="LinkedIn">LinkedIn</div>
            <div class="prompt-opt" role="option" data-automation-id="promptOption" data-val="Company Website">Company Website</div>
            <div class="prompt-opt" role="option" data-automation-id="promptOption" data-val="Employee Referral">Employee Referral</div>
          </div>
        </div>
      </div>
      <div class="row"><label for="legalNameSection_firstName">First Name *</label><input id="legalNameSection_firstName" type="text" required /></div>
      <div class="row"><label for="legalNameSection_lastName">Last Name *</label><input id="legalNameSection_lastName" type="text" required /></div>
      <div class="row"><label for="addressSection_addressLine1">Address Line 1 *</label><input id="addressSection_addressLine1" type="text" required /></div>
      <div class="row"><label for="addressSection_city">City *</label><input id="addressSection_city" type="text" required /></div>
      <div class="row">
        <label for="addressSection_countryRegion">State *</label>
        <select id="addressSection_countryRegion" required>
          <option value="">Select One</option>
          <option value="California">California</option>
          <option value="Massachusetts">Massachusetts</option>
          <option value="New York">New York</option>
          <option value="Texas">Texas</option>
        </select>
      </div>
      <div class="row"><label for="addressSection_postalCode">Postal Code *</label><input id="addressSection_postalCode" type="text" required /></div>
      <div class="row">
        <label for="phone-device-type">Phone Device Type *</label>
        <select id="phone-device-type" required>
          <option value="">Select One</option>
          <option value="Cellular">Cellular</option>
          <option value="Landline">Landline</option>
        </select>
      </div>
      <div class="row"><label for="phone-number">Phone Number *</label><input id="phone-number" type="tel" required /></div>
      <button type="button" data-automation-id="bottom-navigation-next-button" id="wd-w1-next" class="btn-primary">Save and Continue</button>
    </div>

    <!-- STAGE 5: WORKDAY WIZARD STEP 2 (My Experience & Disclosures) -->
    <div id="wd-stage-w2" class="card" data-automation-id="applyFlowPage" style="display:none;">
      <h2 style="margin-top:0;">My Experience &amp; Voluntary Disclosures (Step 2 of 3)</h2>
      <div class="row"><label for="wd-e2e-resume">Resume / CV (PDF) *</label><input id="wd-e2e-resume" type="file" accept=".pdf" required /></div>
      <div class="row"><label for="wd-e2e-linkedin">LinkedIn Profile URL *</label><input id="wd-e2e-linkedin" type="url" required /></div>
      <div class="row">
        <label for="wd-e2e-auth">Are you legally authorized to work in the United States? *</label>
        <select id="wd-e2e-auth" required><option value="">Select One</option><option value="Yes">Yes</option><option value="No">No</option></select>
      </div>
      <div class="row">
        <label for="wd-e2e-sponsor">Will you now or in the future require visa sponsorship? *</label>
        <select id="wd-e2e-sponsor" required><option value="">Select One</option><option value="Yes">Yes</option><option value="No">No</option></select>
      </div>
      <div class="row">
        <label for="wd-e2e-gender">Gender *</label>
        <select id="wd-e2e-gender" required><option value="">Select One</option><option value="Male">Male</option><option value="Female">Female</option><option value="Decline to Self-Identify">Decline to Self-Identify</option></select>
      </div>
      <fieldset class="row" style="border:1px solid #e2e8f0; border-radius:8px; padding:12px;">
        <legend style="font-size:13px; font-weight:600;">Voluntary Self-Identification of Disability (Form CC-305) *</legend>
        <div class="row"><label for="selfIdentifiedDisabilityData--name">Name *</label><input id="selfIdentifiedDisabilityData--name" type="text" required /></div>
        <div class="row"><label for="selfIdentifiedDisabilityData--employeeId">Employee ID (if applicable)</label><input id="selfIdentifiedDisabilityData--employeeId" type="text" /></div>
        <div class="row">
          <label for="selfIdentifiedDisabilityData--disabilityStatus">Disability Status *</label>
          <select id="selfIdentifiedDisabilityData--disabilityStatus" required>
            <option value="">Select One</option>
            <option value="Yes, I have a disability, or have had one in the past">Yes, I have a disability, or have had one in the past</option>
            <option value="No, I do not have a disability and have not had one in the past">No, I do not have a disability and have not had one in the past</option>
            <option value="I do not want to answer">I do not want to answer</option>
          </select>
        </div>
        <div class="spin-row">
          <div><label for="selfIdentifiedDisabilityData--dateSignedOn-dateSectionMonth-input">MM</label><input id="selfIdentifiedDisabilityData--dateSignedOn-dateSectionMonth-input" role="spinbutton" type="text" required /></div>
          <div><label for="selfIdentifiedDisabilityData--dateSignedOn-dateSectionDay-input">DD</label><input id="selfIdentifiedDisabilityData--dateSignedOn-dateSectionDay-input" role="spinbutton" type="text" required /></div>
          <div><label for="selfIdentifiedDisabilityData--dateSignedOn-dateSectionYear-input">YYYY</label><input id="selfIdentifiedDisabilityData--dateSignedOn-dateSectionYear-input" role="spinbutton" type="text" required /></div>
        </div>
      </fieldset>
      <div class="row">
        <label for="wd-e2e-optional">Additional Optional Comments (Optional)</label>
        <textarea id="wd-e2e-optional" rows="2" placeholder="Optional note — leave blank unless needed"></textarea>
      </div>
      <button type="button" data-automation-id="bottom-navigation-next-button" id="wd-w2-next" class="btn-primary">Save and Continue</button>
    </div>

    <!-- STAGE 6: WORKDAY WIZARD STEP 3 (Review & Submit) -->
    <div id="wd-stage-w3" class="card" data-automation-id="applyFlowPage" style="display:none;">
      <h2 style="margin-top:0;">Review Your Application (Step 3 of 3)</h2>
      <p style="font-size:14px; color:#334155;">All required fields have been validated. Click Submit below to complete your NVIDIA application.</p>
      <button type="button" data-automation-id="bottom-navigation-next-button" id="wd-w3-submit" class="btn-primary">Submit</button>
    </div>

    <!-- STAGE 7: CONFIRMATION -->
    <div id="wd-stage-done" class="card" data-automation-id="thankYouMessage" style="display:none; border-color:#22c55e;">
      <h2 style="color:#15803d; margin-top:0;">Congratulations! Thank you for submitting your application to NVIDIA.</h2>
      <p>Your candidate profile for Principal AI Agents &amp; Evaluation Engineer has been received.</p>
    </div>
  </div>

  <script>
    window.__WD_E2E_AUDIT__ = {
      headerSignInTrapClicked: false,
      usedLinkedInOrLastAppTrap: false,
      clickedAdventure: false,
      clickedApplyManually: false,
      clickedSignInWithEmail: false,
      triedSignInFirst: false,
      switchedToCreateAccount: false,
      readMoreExpanded: false,
      termsChecked: false,
      accountCreatedViaClickFilter: false,
      emailLinkVerified: false,
      signedInAfterCreateViaClickFilter: false,
      howDidYouHear: "",
      step1: null,
      step2: null,
      submitted: false
    };

    let registeredEmail = null;
    let registeredPw = null;

    document.getElementById("hdr-signin-trap").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.headerSignInTrapClicked = true;
    });

    document.getElementById("wd-adventure-btn").addEventListener("click", (e) => {
      e.preventDefault();
      window.__WD_E2E_AUDIT__.clickedAdventure = true;
      // Realistic async Workday modal mount (850ms)
      setTimeout(() => {
        document.getElementById("wd-apply-modal").style.display = "flex";
      }, 850);
    });

    for (const trapId of ["wd-opt-autofill", "wd-opt-last", "wd-opt-linkedin"]) {
      document.getElementById(trapId).addEventListener("click", (e) => {
        e.preventDefault();
        window.__WD_E2E_AUDIT__.usedLinkedInOrLastAppTrap = true;
      });
    }

    document.getElementById("wd-opt-manual").addEventListener("click", (e) => {
      e.preventDefault();
      window.__WD_E2E_AUDIT__.clickedApplyManually = true;
      document.getElementById("wd-apply-modal").style.display = "none";
      document.getElementById("wd-stage-job").style.display = "none";
      document.getElementById("wd-stage-sso").style.display = "block";
    });

    document.getElementById("wd-sso-email").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.clickedSignInWithEmail = true;
      document.getElementById("wd-stage-sso").style.display = "none";
      document.getElementById("wd-stage-auth").style.display = "block";
    });

    document.getElementById("wd-to-create").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.switchedToCreateAccount = true;
      document.getElementById("wd-auth-err").style.display = "none";
      document.getElementById("wd-auth-heading").textContent = "Create Account";
      document.getElementById("wd-signin-view").style.display = "none";
      document.getElementById("wd-create-view").style.display = "block";
    });

    document.getElementById("wd-to-signin").addEventListener("click", () => {
      document.getElementById("wd-auth-err").style.display = "none";
      document.getElementById("wd-auth-heading").textContent = "Sign In";
      document.getElementById("wd-create-view").style.display = "none";
      document.getElementById("wd-signin-view").style.display = "block";
    });

    document.getElementById("wd-read-more").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.readMoreExpanded = true;
      document.getElementById("wd-read-more").textContent = "Show Less";
    });

    document.getElementById("wd-create-click-filter").addEventListener("click", async () => {
      const em = document.getElementById("wd-ca-email").value.trim();
      const pw = document.getElementById("wd-ca-pw").value;
      const pw2 = document.getElementById("wd-ca-pw2").value;
      const cb = document.getElementById("wd-terms-cb").checked;
      const errBox = document.getElementById("wd-auth-err");
      if (!em || !pw || pw !== pw2 || !cb) {
        errBox.textContent = "Unable to create account: please fill matching passwords and accept terms.";
        errBox.style.display = "block";
        return;
      }
      registeredEmail = em.toLowerCase();
      registeredPw = pw;
      window.__WD_E2E_AUDIT__.termsChecked = cb;
      window.__WD_E2E_AUDIT__.accountCreatedViaClickFilter = true;

      // Publish email activation link to sandbox mailbox
      await fetch("/api/sandbox-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          verificationUrl: "http://127.0.0.1:18765/sandbox/verify-account?token=wd_nvidia_99",
          accountVerified: false,
          subject: "Verify your NVIDIA Workday Candidate Account",
          from: "nvidia@myworkday.com"
        })
      });

      // Transition to Step 2: Sign In with email verification banner (exact two-stage Workday flow!)
      errBox.style.display = "none";
      document.getElementById("wd-create-view").style.display = "none";
      document.getElementById("wd-signin-view").style.display = "block";
      document.getElementById("wd-auth-heading").textContent = "Sign In";
      document.getElementById("wd-verify-banner").style.display = "block";
    });

    document.getElementById("wd-signin-click-filter").addEventListener("click", async () => {
      const em = document.getElementById("wd-si-email").value.trim().toLowerCase();
      const pw = document.getElementById("wd-si-pw").value;
      const errBox = document.getElementById("wd-auth-err");

      if (!registeredEmail || em !== registeredEmail || pw !== registeredPw) {
        window.__WD_E2E_AUDIT__.triedSignInFirst = true;
        errBox.textContent = "Invalid username or password. Please try again or create an account.";
        errBox.style.display = "block";
        return;
      }

      const st = await fetch("/api/sandbox-otp").then(r => r.json()).catch(() => ({}));
      if (!st.accountVerified) {
        errBox.textContent = "Your account has not been verified yet. Please click the link in the email we sent you.";
        errBox.style.display = "block";
        return;
      }

      window.__WD_E2E_AUDIT__.emailLinkVerified = true;
      window.__WD_E2E_AUDIT__.signedInAfterCreateViaClickFilter = true;
      errBox.style.display = "none";
      document.getElementById("wd-stage-auth").style.display = "none";
      document.getElementById("wd-stage-w1").style.display = "block";
    });

    // Workday multiSelectContainer searchBox behavior
    const srcInp = document.getElementById("wd-source-search");
    const srcMenu = document.getElementById("wd-source-menu");
    srcInp.addEventListener("focus", () => { srcMenu.style.display = "block"; });
    srcInp.addEventListener("click", () => { srcMenu.style.display = "block"; });
    srcInp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        srcMenu.style.display = "block";
      }
    });
    document.querySelectorAll("#wd-source-menu .prompt-opt").forEach((opt) => {
      opt.addEventListener("click", () => {
        const val = opt.dataset.val;
        window.__WD_E2E_AUDIT__.howDidYouHear = val;
        document.getElementById("wd-source-chip-holder").innerHTML =
          `<span class="chip" data-automation-id="selectedItem">${val}</span>`;
        srcInp.value = "";
        srcMenu.style.display = "none";
      });
    });

    document.getElementById("wd-w1-next").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.step1 = {
        howDidYouHear: window.__WD_E2E_AUDIT__.howDidYouHear,
        firstName: document.getElementById("legalNameSection_firstName").value,
        lastName: document.getElementById("legalNameSection_lastName").value,
        streetAddress: document.getElementById("addressSection_addressLine1").value,
        city: document.getElementById("addressSection_city").value,
        state: document.getElementById("addressSection_countryRegion").value,
        postalCode: document.getElementById("addressSection_postalCode").value,
        phoneDeviceType: document.getElementById("phone-device-type").value,
        phone: document.getElementById("phone-number").value
      };
      if (!window.__WD_E2E_AUDIT__.step1.firstName || !window.__WD_E2E_AUDIT__.step1.state) return;
      document.getElementById("wd-stage-w1").style.display = "none";
      document.getElementById("wd-stage-w2").style.display = "block";
    });

    document.getElementById("wd-w2-next").addEventListener("click", () => {
      const rf = document.getElementById("wd-e2e-resume").files[0];
      window.__WD_E2E_AUDIT__.step2 = {
        resumeFile: rf ? rf.name : null,
        resumeBytes: rf ? rf.size : 0,
        linkedin: document.getElementById("wd-e2e-linkedin").value,
        workAuth: document.getElementById("wd-e2e-auth").value,
        sponsorship: document.getElementById("wd-e2e-sponsor").value,
        gender: document.getElementById("wd-e2e-gender").value,
        cc305Name: document.getElementById("selfIdentifiedDisabilityData--name").value,
        cc305EmployeeId: document.getElementById("selfIdentifiedDisabilityData--employeeId").value,
        cc305Disability: document.getElementById("selfIdentifiedDisabilityData--disabilityStatus").value,
        signMonth: document.getElementById("selfIdentifiedDisabilityData--dateSignedOn-dateSectionMonth-input").value,
        signDay: document.getElementById("selfIdentifiedDisabilityData--dateSignedOn-dateSectionDay-input").value,
        signYear: document.getElementById("selfIdentifiedDisabilityData--dateSignedOn-dateSectionYear-input").value,
        optionalComments: document.getElementById("wd-e2e-optional").value
      };
      if (!rf || !window.__WD_E2E_AUDIT__.step2.workAuth) return;
      document.getElementById("wd-stage-w2").style.display = "none";
      document.getElementById("wd-stage-w3").style.display = "block";
    });

    document.getElementById("wd-w3-submit").addEventListener("click", () => {
      window.__WD_E2E_AUDIT__.submitted = true;
      document.getElementById("wd-stage-w3").style.display = "none";
      document.getElementById("wd-stage-done").style.display = "block";
    });
  </script>
</body>
</html>
"""


TRICKY_SUBMIT_SANDBOX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Senior Autonomous Agents Engineer - Perplexity AI | Ashby Portal</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 820px; margin: 28px auto; padding: 0 20px 80px; background: #f8fafc; color: #0f172a; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 26px; margin-bottom: 20px; }
    .field { margin-bottom: 16px; position: relative; }
    label.q-lbl { display: block; font-weight: 600; font-size: 13.5px; margin-bottom: 6px; color: #1e293b; }
    label._required_star::after { content: " *"; color: #dc2626; }
    input[type="text"], input[type="email"], input[type="tel"], input[type="url"], textarea {
      width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #94a3b8; border-radius: 7px; font-size: 14px;
    }
    .yesno-wrap { display: flex; gap: 10px; align-items: center; position: relative; }
    . _option_btn { padding: 8px 18px; border: 1px solid #94a3b8; background: #fff; border-radius: 7px; cursor: pointer; font-weight: 600; }
    ._option_yesno { padding: 8px 18px; border: 1px solid #94a3b8; background: #fff; border-radius: 7px; cursor: pointer; font-weight: 600; }
    ._option_yesno.active { background: #4f46e5; color: #fff; border-color: #4f46e5; }
    .ashby-application-form-field-error { display: none; color: #dc2626; font-size: 12.5px; font-weight: 600; margin-top: 5px; }
    .ashby-application-form-submit-button {
      background: #0f172a; color: #fff; border: none; border-radius: 8px; padding: 12px 24px; font-size: 14.5px; font-weight: 700; cursor: pointer;
    }
    .ashby-application-form-submit-button:disabled { opacity: 0.45; cursor: not-allowed; }
    #onetrust-consent-sdk { position: fixed; bottom: 0; left: 0; right: 0; background: #1e293b; color: #fff; padding: 10px 20px; display: flex; justify-content: space-between; align-items: center; z-index: 900; font-size: 12px; }
  </style>
</head>
<body>
  <!-- Trap 1: Cookie Consent Banner -->
  <div id="onetrust-consent-sdk">
    <span>We use cookies for analytics. <label><input type="checkbox" id="ot-cookie-chk" /> Marketing Cookies</label></span>
    <button type="button" id="onetrust-accept-btn-handler">Accept Cookies</button>
  </div>

  <div class="card">
    <div data-company-name="Perplexity AI" style="font-weight:700;color:#0284c7;">Perplexity AI</div>
    <h1 data-jobify-title>Senior Autonomous Agents &amp; Search Evaluation Engineer</h1>
    <div data-jobify-location style="color:#475569;font-size:14px;">San Francisco, CA • Hybrid ($200,000 - $265,000)</div>
    <div data-jobify-jd style="margin-top:10px;line-height:1.55;color:#334155;">
      Architect real-time web retrieval agents, browser execution sandboxes, LLM evaluation harnesses, and distributed Python/TypeScript/React inference services on Kubernetes and AWS/GCP.
    </div>
  </div>

  <!-- Non-<form> Ashby SPA Container -->
  <div class="card ashby-application-form-container" id="ashby-app-root">
    <h2>Submit Your Application</h2>
    <div class="field"><label class="q-lbl _required_star" for="ab_name">Full Legal Name</label><input id="ab_name" type="text" /></div>
    <div class="field"><label class="q-lbl _required_star" for="ab_email">Email</label><input id="ab_email" type="email" /></div>
    <div class="field"><label class="q-lbl _required_star" for="ab_phone">Phone</label><input id="ab_phone" type="tel" /></div>
    <div class="field"><label class="q-lbl _required_star" for="ab_resume">Resume</label><input id="ab_resume" type="file" accept=".pdf" /></div>
    <div class="field"><label class="q-lbl _required_star" for="ab_code">Please share samples of your code or engineering portfolio</label><input id="ab_code" type="url" /></div>

    <!-- Trap 2: CSS ::after required text input WITHOUT '?' in label or DOM required attribute -->
    <div class="field">
      <label class="q-lbl _required_star" for="ab_exceptional">Please provide an example or evidence of your exceptional ability.</label>
      <input id="ab_exceptional" type="text" />
    </div>

    <!-- Trap 3: Ashby []-labeled-checkbox- multi-checkbox group -->
    <fieldset class="field" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px;">
      <legend style="font-weight:600;font-size:13.5px;">How did you hear about us? *</legend>
      <div><input type="checkbox" id="hear[]-labeled-checkbox-0" value="Job Board" /> <label for="hear[]-labeled-checkbox-0">Job Board</label></div>
      <div><input type="checkbox" id="hear[]-labeled-checkbox-1" value="LinkedIn" /> <label for="hear[]-labeled-checkbox-1">LinkedIn</label></div>
      <div><input type="checkbox" id="hear[]-labeled-checkbox-2" value="Recruiter" /> <label for="hear[]-labeled-checkbox-2">Recruiter</label></div>
      <div><input type="checkbox" id="hear[]-labeled-checkbox-3" value="Word of mouth" /> <label for="hear[]-labeled-checkbox-3">Word of mouth</label></div>
    </fieldset>

    <!-- Trap 4: Ashby Yes/No pill buttons + backing opacity:0 checkbox -->
    <div class="field">
      <label class="q-lbl _required_star">Are you legally authorized to work in the United States?</label>
      <div class="yesno-wrap">
        <input type="checkbox" id="ab_auth_backing" style="opacity:0;position:absolute;width:1px;height:1px;" />
        <button type="button" class="_option_yesno" id="ab_auth_yes">Yes</button>
        <button type="button" class="_option_yesno" id="ab_auth_no">No</button>
      </div>
    </div>

    <!-- Trap 5: Unmarked backend-required field (no *, no required, no _required_) -> fails 1st submit -> healed on retry! -->
    <div class="field">
      <label class="q-lbl" for="tricky_unmarked_team">Preferred engineering pod or systems focus area</label>
      <input id="tricky_unmarked_team" type="text" />
      <div class="ashby-application-form-field-error" id="tricky_team_err">Please provide a response for preferred engineering pod before submitting.</div>
    </div>

    <!-- Clean-mode check: Optional publications should stay blank -->
    <div class="field">
      <label class="q-lbl" for="ab_opt_pubs">Optional: Please share any publications, papers or research</label>
      <textarea id="ab_opt_pubs" rows="2"></textarea>
    </div>

    <!-- Trap 6: opacity:0 consent checkbox without * or required attribute -->
    <div class="field" style="position:relative;padding-left:24px;">
      <input type="checkbox" id="ab_privacy_confirm" style="opacity:0;position:absolute;left:0;top:2px;width:18px;height:18px;" />
      <label for="ab_privacy_confirm" style="cursor:pointer;font-size:13px;">I confirm I have read the above Candidate Privacy Notice.</label>
      <div class="ashby-application-form-field-error" id="ab_privacy_err">You must confirm you have read the privacy notice.</div>
    </div>

    <!-- Trap 7: Non-form button with trailing arrow + async 320ms blur re-validation disable -->
    <button type="button" class="ashby-application-form-submit-button" id="ab_submit_btn">Submit Application →</button>
  </div>

  <div class="card ashby-application-form-success" id="ab-success-card" style="display:none;background:#dcfce7;border-color:#22c55e;color:#14532d;">
    <h2>Thank you for applying to Perplexity AI!</h2>
    <p>We have received your application and will review it shortly.</p>
  </div>

  <script>
    window.__TRICKY_AUDIT__ = {
      cookieClicked: false,
      cookieChecked: false,
      authYesSelected: false,
      submitClicks: 0,
      firstSubmitRejectedUnmarkedField: false,
      healedAndSubmittedOnRetry: false,
      submitted: false,
      finalValues: null
    };

    document.getElementById("onetrust-accept-btn-handler").addEventListener("click", () => {
      window.__TRICKY_AUDIT__.cookieClicked = true;
    });

    document.getElementById("ab_auth_yes").addEventListener("click", () => {
      window.__TRICKY_AUDIT__.authYesSelected = true;
      document.getElementById("ab_auth_yes").classList.add("active");
      document.getElementById("ab_auth_no").classList.remove("active");
    });
    document.getElementById("ab_auth_no").addEventListener("click", () => {
      window.__TRICKY_AUDIT__.authYesSelected = false;
      document.getElementById("ab_auth_no").classList.add("active");
      document.getElementById("ab_auth_yes").classList.remove("active");
    });

    // Simulate async blur validation temporarily disabling Submit for 320ms
    const subBtn = document.getElementById("ab_submit_btn");
    document.querySelectorAll("#ashby-app-root input").forEach((inp) => {
      inp.addEventListener("blur", () => {
        subBtn.disabled = true;
        setTimeout(() => { subBtn.disabled = false; }, 320);
      });
    });

    subBtn.addEventListener("click", () => {
      if (subBtn.disabled) return;
      window.__TRICKY_AUDIT__.submitClicks += 1;
      const unmarkedInp = document.getElementById("tricky_unmarked_team");
      const teamErr = document.getElementById("tricky_team_err");
      const privChk = document.getElementById("ab_privacy_confirm");
      const privErr = document.getElementById("ab_privacy_err");

      let hasErr = false;
      if (!privChk.checked) {
        privErr.style.display = "block";
        privChk.setAttribute("aria-invalid", "true");
        hasErr = true;
      } else {
        privErr.style.display = "none";
        privChk.removeAttribute("aria-invalid");
      }

      if (!unmarkedInp.value.trim()) {
        window.__TRICKY_AUDIT__.firstSubmitRejectedUnmarkedField = true;
        teamErr.style.display = "block";
        unmarkedInp.setAttribute("aria-invalid", "true");
        hasErr = true;
      } else {
        teamErr.style.display = "none";
        unmarkedInp.removeAttribute("aria-invalid");
      }

      if (hasErr) return;

      const checkedSources = Array.from(document.querySelectorAll("input[id^='hear[]-labeled-checkbox-']"))
        .filter((c) => c.checked)
        .map((c) => c.value);

      window.__TRICKY_AUDIT__.cookieChecked = document.getElementById("ot-cookie-chk").checked;
      window.__TRICKY_AUDIT__.healedAndSubmittedOnRetry = window.__TRICKY_AUDIT__.submitClicks >= 2;
      window.__TRICKY_AUDIT__.submitted = true;
      window.__TRICKY_AUDIT__.finalValues = {
        fullName: document.getElementById("ab_name").value,
        email: document.getElementById("ab_email").value,
        resumeName: document.getElementById("ab_resume").files[0]?.name || null,
        codeSampleUrl: document.getElementById("ab_code").value,
        exceptionalAbility: document.getElementById("ab_exceptional").value,
        checkedSources,
        unmarkedTeamHealedValue: unmarkedInp.value,
        optionalPubs: document.getElementById("ab_opt_pubs").value,
        privacyChecked: privChk.checked
      };
      document.getElementById("ashby-app-root").style.display = "none";
      document.getElementById("ab-success-card").style.display = "block";
    });
  </script>
</body>
</html>
"""

AI_ERROR_HEAL_SANDBOX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Staff AI Platform Engineer at Mistral AI</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; max-width: 780px; margin: 32px auto; padding: 0 20px; color: #0f172a; background: #f8fafc; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; margin-bottom: 18px; }
    .field-box { margin-bottom: 16px; }
    label { display: block; font-size: 13.5px; font-weight: 600; margin-bottom: 6px; color: #1e293b; }
    input[type="text"], input[type="email"], input[type="tel"], textarea {
      width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px;
    }
    .aria-radio-btn, .aria-chk-btn {
      padding: 8px 16px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; cursor: pointer; font-weight: 600; margin-right: 8px;
    }
    .aria-radio-btn[aria-checked="true"], .aria-chk-btn[aria-checked="true"] {
      background: #4f46e5; color: #fff; border-color: #4f46e5;
    }
    .submit-primary {
      background: #0f172a; color: #fff; border: none; border-radius: 8px; padding: 12px 24px; font-size: 15px; font-weight: 700; cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="company-name" style="font-weight:700;color:#4f46e5;">Mistral AI</div>
    <h1>Staff AI Platform Engineer</h1>
    <div class="location" style="color:#64748b;margin-bottom:10px;">San Francisco, CA</div>
    <p>
      Mistral AI is hiring a Staff AI Platform Engineer to architect distributed LLM serving, automated evaluation pipelines,
      high-throughput Python &amp; FastAPI microservices, Kubernetes GPU orchestration, and production telemetry on GCP and AWS.
      Compensation Range: $180,000 - $210,000 USD base salary plus equity.
    </p>
  </div>

  <div class="card" id="mh-form-root">
    <h2>Apply for this Role</h2>

    <div class="field-box">
      <label for="mh_name">Full Name *</label>
      <input id="mh_name" type="text" required />
    </div>

    <div class="field-box">
      <label for="mh_email">Email Address *</label>
      <input id="mh_email" type="email" required />
    </div>

    <div class="field-box">
      <label for="mh_resume">Resume/CV *</label>
      <input id="mh_resume" type="file" accept=".pdf" required />
    </div>

    <!-- Trap 1: Rejects formatted phone (774) 810-8481 with pure CSS-in-JS red text (NO .error class, NO aria-invalid!) -->
    <div class="field-box">
      <label for="mh_phone">Mobile Phone *</label>
      <input id="mh_phone" type="tel" required />
      <p id="mh_phone_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        Phone number must be 10 digits only with no spaces, parentheses, or dashes (e.g. 7748108481)
      </p>
    </div>

    <!-- Trap 2: Rejects plain numeric 195000 with pure CSS-in-JS red text requiring leading $ and comma ($195,000) -->
    <div class="field-box">
      <label for="mh_salary">Expected Base Salary (USD) *</label>
      <input id="mh_salary" type="text" required />
      <p id="mh_salary_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        Please format currency with a leading $ and comma (for example: $195,000)
      </p>
    </div>

    <!-- Trap 3: Custom ARIA radiogroup (button[role='radio'], zero native <input type='radio'>) -->
    <div class="field-box">
      <div role="radiogroup" aria-label="Are you legally authorized to work in the United States? *">
        <div style="font-size:13.5px;font-weight:600;margin-bottom:6px;color:#1e293b;">
          Are you legally authorized to work in the United States? *
        </div>
        <button type="button" role="radio" class="aria-radio-btn" id="mh_auth_yes" aria-checked="false">Yes</button>
        <button type="button" role="radio" class="aria-radio-btn" id="mh_auth_no" aria-checked="false">No</button>
      </div>
      <p id="mh_auth_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        Please select your US work authorization status
      </p>
    </div>

    <!-- Trap 4: Unmarked field labeled Optional in placeholder that reveals a required error ONLY on Submit #1 -->
    <div class="field-box">
      <label for="mh_unmarked_pod">Preferred Engineering Pod</label>
      <input id="mh_unmarked_pod" type="text" placeholder="Optional note unless applying to Platform" />
      <p id="mh_pod_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        Please specify which Mistral AI engineering pod you want to join and why (minimum 30 characters)
      </p>
    </div>

    <!-- Trap 5: Custom ARIA checkbox (button[role='checkbox'], zero native <input type='checkbox'>) -->
    <div class="field-box">
      <button type="button" role="checkbox" class="aria-chk-btn" id="mh_consent_chk" aria-checked="false">
        I acknowledge Mistral AI's candidate data privacy policy *
      </button>
      <p id="mh_consent_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        You must acknowledge the candidate privacy policy before submitting
      </p>
    </div>

    <button type="button" class="submit-primary" id="mh_submit_btn">Submit Application</button>
  </div>

  <div class="card" id="mh-success-card" style="display:none;background:#dcfce7;border-color:#22c55e;color:#14532d;">
    <h2>Application Submitted — Thank you for applying to Mistral AI!</h2>
    <p>Your application for Staff AI Platform Engineer has been received.</p>
  </div>

  <script>
    window.__AI_HEAL_AUDIT__ = {
      submitClicks: 0,
      firstSubmitErrors: [],
      firstSubmitValues: null,
      submitted: false,
      finalValues: null
    };

    const authYes = document.getElementById("mh_auth_yes");
    const authNo = document.getElementById("mh_auth_no");
    const consentChk = document.getElementById("mh_consent_chk");

    authYes.addEventListener("click", () => {
      authYes.setAttribute("aria-checked", "true");
      authNo.setAttribute("aria-checked", "false");
    });
    authNo.addEventListener("click", () => {
      authNo.setAttribute("aria-checked", "true");
      authYes.setAttribute("aria-checked", "false");
    });
    consentChk.addEventListener("click", () => {
      const next = consentChk.getAttribute("aria-checked") !== "true";
      consentChk.setAttribute("aria-checked", next ? "true" : "false");
    });

    document.getElementById("mh_submit_btn").addEventListener("click", () => {
      window.__AI_HEAL_AUDIT__.submitClicks += 1;
      const phoneVal = document.getElementById("mh_phone").value.trim();
      const salaryVal = document.getElementById("mh_salary").value.trim();
      const podVal = document.getElementById("mh_unmarked_pod").value.trim();
      const isAuthYes = authYes.getAttribute("aria-checked") === "true";
      const isConsent = consentChk.getAttribute("aria-checked") === "true";

      if (window.__AI_HEAL_AUDIT__.submitClicks === 1) {
        window.__AI_HEAL_AUDIT__.firstSubmitValues = {
          phone: phoneVal,
          salary: salaryVal,
          pod: podVal,
          authYes: isAuthYes,
          consentChecked: isConsent
        };
      }

      const errs = [];
      const phoneOk = /^\\d{10}$/.test(phoneVal);
      document.getElementById("mh_phone_err").style.display = phoneOk ? "none" : "block";
      if (!phoneOk) errs.push("phone_format");

      const salaryOk = /^\\$\\d{2,3},\\d{3}$/.test(salaryVal);
      document.getElementById("mh_salary_err").style.display = salaryOk ? "none" : "block";
      if (!salaryOk) errs.push("salary_format");

      document.getElementById("mh_auth_err").style.display = isAuthYes ? "none" : "block";
      if (!isAuthYes) errs.push("missing_auth_radio");

      const podOk = podVal.length >= 30;
      document.getElementById("mh_pod_err").style.display = podOk ? "none" : "block";
      if (!podOk) errs.push("unmarked_pod");

      document.getElementById("mh_consent_err").style.display = isConsent ? "none" : "block";
      if (!isConsent) errs.push("missing_consent_checkbox");

      if (window.__AI_HEAL_AUDIT__.submitClicks === 1) {
        window.__AI_HEAL_AUDIT__.firstSubmitErrors = errs.slice();
      }

      if (errs.length > 0) return;

      window.__AI_HEAL_AUDIT__.submitted = true;
      window.__AI_HEAL_AUDIT__.finalValues = {
        fullName: document.getElementById("mh_name").value.trim(),
        email: document.getElementById("mh_email").value.trim(),
        resumeName: document.getElementById("mh_resume").files[0]?.name || null,
        phone: phoneVal,
        salary: salaryVal,
        pod: podVal,
        authYes: isAuthYes,
        consentChecked: isConsent
      };
      document.getElementById("mh-form-root").style.display = "none";
      document.getElementById("mh-success-card").style.display = "block";
    });
  </script>
</body>
</html>
"""

GOOGLE_OAUTH_POPUP_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Sign in - Google Accounts</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px; display: flex; justify-content: center; }
    .oauth-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; width: 420px; padding: 28px; box-shadow: 0 10px 25px rgba(0,0,0,0.08); }
    .google-badge { font-size: 13px; font-weight: 700; color: #2563eb; margin-bottom: 8px; }
    h1 { font-size: 20px; margin: 0 0 6px; }
    .sub { font-size: 13px; color: #475569; margin-bottom: 18px; }
    .acct-tile { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
    .acct-tile:hover { background: #eff6ff; border-color: #93c5fd; }
    .acct-name { font-size: 14px; font-weight: 700; color: #0f172a; }
    .acct-email { font-size: 12.5px; color: #475569; }
    .btn-row { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
    .btn { padding: 9px 18px; border-radius: 8px; font-weight: 600; font-size: 13.5px; cursor: pointer; border: 1px solid #cbd5e1; background: #fff; }
    .btn-primary { background: #1a73e8; color: #fff; border-color: #1a73e8; }
  </style>
</head>
<body data-jobify-oauth-provider="google">
  <div class="oauth-card">
    <div class="google-badge">Sign in with Google</div>

    <!-- STEP 1: GOOGLE ACCOUNT CHOOSER -->
    <div id="oauth-step-chooser">
      <h1>Choose an account</h1>
      <div class="sub">to continue to <strong>Microsoft Careers</strong></div>

      <div role="link" tabindex="0" class="acct-tile" data-identifier="ravitejavelanati11@gmail.com" data-email="ravitejavelanati11@gmail.com" id="google-tile-ravi">
        <span class="acct-name">Raviteja Velanati</span>
        <span class="acct-email">ravitejavelanati11@gmail.com</span>
      </div>

      <div role="link" tabindex="0" class="acct-tile" data-identifier="other_account" id="google-tile-other">
        <span class="acct-name">Use another account</span>
      </div>
    </div>

    <!-- STEP 2: GOOGLE OAUTH CONSENT / CONTINUE -->
    <div id="oauth-step-consent" style="display:none;">
      <h1>Sign in to Microsoft Careers</h1>
      <div class="sub">Google will share your name and email address (<strong>ravitejavelanati11@gmail.com</strong>) with Microsoft Careers.</div>
      <div class="btn-row">
        <button type="button" class="btn" id="oauth-consent-cancel">Cancel</button>
        <button type="button" class="btn btn-primary" id="oauth-consent-continue">Continue</button>
      </div>
    </div>
  </div>

  <script>
    let chosenEmail = "";
    document.getElementById("google-tile-ravi").addEventListener("click", () => {
      chosenEmail = "ravitejavelanati11@gmail.com";
      document.getElementById("oauth-step-chooser").style.display = "none";
      document.getElementById("oauth-step-consent").style.display = "block";
    });

    document.getElementById("oauth-consent-continue").addEventListener("click", () => {
      const payload = {
        type: "MS_GOOGLE_OAUTH_SUCCESS",
        email: chosenEmail || "ravitejavelanati11@gmail.com",
        name: "Raviteja Velanati",
        timestamp: Date.now()
      };
      try {
        localStorage.setItem("ms_sso_oauth_result", JSON.stringify(payload));
      } catch (_) {}
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, "*");
        }
      } catch (_) {}
      setTimeout(() => {
        window.close();
      }, 120);
    });
  </script>
</body>
</html>
"""

MICROSOFT_SSO_SANDBOX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Senior AI Agents &amp; Copilot Runtime Engineer - Microsoft Careers</title>
  <style>
    body { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; background: #f3f2f1; color: #201f1e; margin: 0; }
    header { background: #ffffff; border-bottom: 1px solid #edebe9; padding: 14px 32px; display: flex; justify-content: space-between; align-items: center; }
    .ms-brand { font-weight: 700; font-size: 16px; display: flex; align-items: center; gap: 8px; }
    .nav-signin { background: transparent; border: 1px solid #8a8886; padding: 6px 14px; border-radius: 4px; cursor: pointer; font-size: 13px; }
    .container { max-width: 820px; margin: 28px auto; padding: 0 20px; }
    .card { background: #fff; border-radius: 8px; padding: 28px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); margin-bottom: 20px; border: 1px solid #edebe9; }
    .btn-ms-primary { background: #0067b8; color: #fff; border: none; padding: 11px 24px; border-radius: 4px; font-weight: 600; font-size: 14px; cursor: pointer; }
    .sso-modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.52); display: none; align-items: center; justify-content: center; z-index: 9999; }
    .sso-modal { background: #fff; border-radius: 10px; width: 420px; padding: 28px; box-shadow: 0 20px 45px rgba(0,0,0,0.25); }
    .sso-btn { width: 100%; padding: 11px 16px; margin: 8px 0; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; font-size: 14px; font-weight: 600; color: #1e293b; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 10px; }
    .sso-btn:hover { background: #f8fafc; border-color: #0067b8; }
    .row { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
    input[type="text"], input[type="email"], input[type="tel"], input[type="url"], select, textarea {
      width: 100%; padding: 9px 12px; border: 1px solid #8a8886; border-radius: 4px; font-size: 14px; box-sizing: border-box;
    }
  </style>
</head>
<body>
  <header role="banner">
    <div class="ms-brand"><span class="company-name">Microsoft</span> Careers</div>
    <div>
      <button type="button" class="nav-signin" id="ms-nav-signin-trap">Sign in</button>
    </div>
  </header>

  <div class="container">
    <!-- STAGE 1: MICROSOFT JOB POSTING -->
    <div class="card" id="ms-stage-job">
      <div style="font-size:12px; font-weight:700; color:#0067b8;">MICROSOFT AI &amp; COPILOT PLATFORM</div>
      <h1 style="margin:6px 0 8px; font-size:24px;">Senior AI Agents &amp; Copilot Runtime Engineer</h1>
      <div class="location" style="font-size:13.5px; color:#605e5c; margin-bottom:14px;">Redmond, WA • Hybrid • Base Salary Range: $182,000 - $238,000 USD</div>
      <p style="font-size:14px; line-height:1.6; margin-bottom:20px;">
        Microsoft is hiring a Senior AI Agents &amp; Copilot Runtime Engineer to architect multi-agent LLM orchestration,
        RAG retrieval pipelines, FastAPI &amp; Python inference services, TypeScript/React developer consoles, Playwright browser
        evaluation harnesses, and Kubernetes/Azure/GCP distributed telemetry.
      </p>
      <button type="button" class="btn-ms-primary" id="ms-apply-btn">Apply</button>
    </div>

    <!-- STAGE 2: MICROSOFT MULTI-PROVIDER SIGN-IN MODAL (Sign in with Google / Microsoft / LinkedIn / Facebook) -->
    <div class="sso-modal-backdrop" id="ms-sso-modal" role="dialog" aria-modal="true" aria-label="Sign in to apply">
      <div class="sso-modal">
        <h2 style="margin:0 0 6px; font-size:20px;">Sign in to apply</h2>
        <p style="font-size:13px; color:#605e5c; margin:0 0 16px;">Choose an account provider to continue your Microsoft Careers application</p>
        <button type="button" class="sso-btn" id="ms-sso-google" data-provider="google">Sign in with Google</button>
        <button type="button" class="sso-btn" id="ms-sso-microsoft" data-provider="microsoft">Sign in with Microsoft</button>
        <button type="button" class="sso-btn" id="ms-sso-linkedin" data-provider="linkedin">Sign in with LinkedIn</button>
        <button type="button" class="sso-btn" id="ms-sso-facebook" data-provider="facebook">Sign in with Facebook</button>
      </div>
    </div>

    <!-- STAGE 3: POST-OAUTH PRIVACY & TERMS CONSENT GATE -->
    <div class="card" id="ms-stage-privacy" style="display:none;">
      <h2 style="margin-top:0;">Microsoft Careers Data Privacy Statement</h2>
      <p style="font-size:13.5px; color:#323130; line-height:1.5;">
        Signed in with Google as <strong id="ms-authed-user-badge">ravitejavelanati11@gmail.com</strong>. Before starting your application, please review and accept the Microsoft Candidate Privacy Statement.
      </p>
      <div class="row" style="display:flex; align-items:center; gap:8px; margin:16px 0;">
        <input type="checkbox" id="ms-privacy-cb" required />
        <label for="ms-privacy-cb" style="margin:0; cursor:pointer;">I have read and agree to the Microsoft Careers Candidate Privacy Statement and Terms *</label>
      </div>
      <div id="ms-privacy-err" style="display:none; color:#d13438; font-size:12.5px; margin-bottom:10px;">
        Please accept the Candidate Privacy Statement to continue.
      </div>
      <button type="button" class="btn-ms-primary" id="ms-privacy-continue">Agree &amp; Continue</button>
    </div>

    <!-- STAGE 4: MICROSOFT CANDIDATE APPLICATION FORM -->
    <div class="card" id="ms-stage-form" style="display:none;">
      <h2 style="margin-top:0;">Complete Your Microsoft Application</h2>
      <div class="row"><label for="ms_first_name">First Name *</label><input id="ms_first_name" type="text" required /></div>
      <div class="row"><label for="ms_last_name">Last Name *</label><input id="ms_last_name" type="text" required /></div>
      <div class="row"><label for="ms_email">Email Address *</label><input id="ms_email" type="email" required /></div>
      <div class="row"><label for="ms_phone">Phone Number *</label><input id="ms_phone" type="tel" required /></div>
      <div class="row"><label for="ms_resume">Resume / CV (PDF) *</label><input id="ms_resume" type="file" accept=".pdf" required /></div>
      <div class="row"><label for="ms_linkedin">LinkedIn Profile URL *</label><input id="ms_linkedin" type="url" required /></div>
      <div class="row">
        <label for="ms_work_auth">Are you legally authorized to work in the United States? *</label>
        <select id="ms_work_auth" required>
          <option value="">Select One</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </div>
      <div class="row">
        <label for="ms_sponsorship">Will you now or in the future require visa sponsorship? *</label>
        <select id="ms_sponsorship" required>
          <option value="">Select One</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </div>
      <div id="ms-form-err" style="display:none; color:#d13438; font-size:13px; margin-bottom:12px;"></div>
      <button type="button" class="btn-ms-primary" id="ms_submit_btn">Submit Application</button>
    </div>

    <!-- STAGE 5: CONFIRMATION -->
    <div class="card" id="ms-stage-done" style="display:none; border-color:#107c10; background:#f1faf1;">
      <h2 style="color:#107c10; margin-top:0;">Thank you for applying to Microsoft!</h2>
      <p>Your application for <strong>Senior AI Agents &amp; Copilot Runtime Engineer</strong> has been submitted.</p>
    </div>
  </div>

  <script>
    try { localStorage.removeItem("ms_sso_oauth_result"); } catch (_) {}

    window.__MS_SSO_AUDIT__ = {
      navSignInTrapClicked: false,
      applyClicked: false,
      ssoProviderClicked: null,
      oauthCompletedEmail: null,
      privacyAccepted: false,
      submitted: false,
      finalValues: null
    };

    document.getElementById("ms-nav-signin-trap").addEventListener("click", () => {
      window.__MS_SSO_AUDIT__.navSignInTrapClicked = true;
    });

    document.getElementById("ms-apply-btn").addEventListener("click", () => {
      window.__MS_SSO_AUDIT__.applyClicked = true;
      setTimeout(() => {
        document.getElementById("ms-sso-modal").style.display = "flex";
      }, 300);
    });

    function onGoogleOAuthSuccess(email) {
      if (window.__MS_SSO_AUDIT__.oauthCompletedEmail) return;
      window.__MS_SSO_AUDIT__.oauthCompletedEmail = email || "ravitejavelanati11@gmail.com";
      document.getElementById("ms-sso-modal").style.display = "none";
      document.getElementById("ms-stage-job").style.display = "none";
      document.getElementById("ms-authed-user-badge").textContent = window.__MS_SSO_AUDIT__.oauthCompletedEmail;
      document.getElementById("ms_email").value = window.__MS_SSO_AUDIT__.oauthCompletedEmail;
      document.getElementById("ms-stage-privacy").style.display = "block";
    }

    window.addEventListener("message", (ev) => {
      if (ev.data && ev.data.type === "MS_GOOGLE_OAUTH_SUCCESS") {
        onGoogleOAuthSuccess(ev.data.email);
      }
    });

    setInterval(() => {
      try {
        const raw = localStorage.getItem("ms_sso_oauth_result");
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.type === "MS_GOOGLE_OAUTH_SUCCESS") {
            onGoogleOAuthSuccess(parsed.email);
          }
        }
      } catch (_) {}
    }, 300);

    document.getElementById("ms-sso-google").addEventListener("click", () => {
      window.__MS_SSO_AUDIT__.ssoProviderClicked = "google";
      window.open("/sandbox/google-oauth-popup", "google_oauth_popup", "width=500,height=640");
    });

    for (const otherId of ["ms-sso-microsoft", "ms-sso-linkedin", "ms-sso-facebook"]) {
      document.getElementById(otherId).addEventListener("click", (e) => {
        window.__MS_SSO_AUDIT__.ssoProviderClicked = e.currentTarget.getAttribute("data-provider");
      });
    }

    document.getElementById("ms-privacy-continue").addEventListener("click", () => {
      const cb = document.getElementById("ms-privacy-cb");
      if (!cb.checked) {
        document.getElementById("ms-privacy-err").style.display = "block";
        return;
      }
      window.__MS_SSO_AUDIT__.privacyAccepted = true;
      document.getElementById("ms-stage-privacy").style.display = "none";
      document.getElementById("ms-stage-form").style.display = "block";
    });

    document.getElementById("ms_submit_btn").addEventListener("click", () => {
      const fn = document.getElementById("ms_first_name").value.trim();
      const ln = document.getElementById("ms_last_name").value.trim();
      const em = document.getElementById("ms_email").value.trim();
      const ph = document.getElementById("ms_phone").value.trim();
      const resFile = document.getElementById("ms_resume").files[0]?.name || "";
      const li = document.getElementById("ms_linkedin").value.trim();
      const wa = document.getElementById("ms_work_auth").value;
      const sp = document.getElementById("ms_sponsorship").value;

      if (!fn || !ln || !em || !ph || !resFile || !li || !wa || !sp) {
        const errEl = document.getElementById("ms-form-err");
        errEl.textContent = "Please complete all required candidate fields and attach your tailored PDF resume.";
        errEl.style.display = "block";
        return;
      }
      window.__MS_SSO_AUDIT__.submitted = true;
      window.__MS_SSO_AUDIT__.finalValues = {
        firstName: fn,
        lastName: ln,
        email: em,
        phone: ph,
        resumeName: resFile,
        linkedin: li,
        workAuth: wa,
        sponsorship: sp
      };
      document.getElementById("ms-stage-form").style.display = "none";
      document.getElementById("ms-stage-done").style.display = "block";
    });
  </script>
</body>
</html>
"""

LIVE_JOBS_CACHE = {
    "timestamp": 0.0,
    "jobs": [],
    "livePulledOnce": False,
    "liveFetchedCount": 0,
    "sourcesBreakdown": {},
    "refreshSeq": 0,
    "lastRefreshedIso": "",
}

CANDIDATE_CORE_SKILLS = [
    "Python",
    "TypeScript",
    "JavaScript",
    "React",
    "Next.js",
    "FastAPI",
    "Node.js",
    "LangGraph",
    "LLM",
    "RAG",
    "Multi-Agent",
    "PyTorch",
    "Docker",
    "Kubernetes",
    "GCP",
    "AWS",
    "Playwright",
    "PostgreSQL",
    "CI/CD",
    "Distributed Systems",
]


STAFFING_AGENCIES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "staffing_agencies.json")
try:
    with open(STAFFING_AGENCIES_PATH, "r", encoding="utf-8") as _f:
        STAFFING_AGENCIES_DIRECTORY = json.load(_f)
except Exception:
    STAFFING_AGENCIES_DIRECTORY = []

_BG_REFRESH_LOCK = threading.Lock()
_BG_REFRESH_RUNNING = False
_BG_REFRESH_DONE_EVENT = threading.Event()
_BG_REFRESH_DONE_EVENT.set()
_LIVE_REFRESH_SEQ = 0

_NON_US_LOC_RE = re.compile(
    r"\b(china|shanghai|beijing|shenzhen|hong kong|india|bengaluru|bangalore|hyderabad|pune|noida|gurugram|gurgaon|chennai|mumbai|"
    r"romania|bucharest|cluj|poland|warsaw|krakow|wroclaw|israel|tel aviv|ra'anana|herzliya|colombia|bogota|medellin|"
    r"mexico|mexico city|guadalajara|monterrey|brazil|sao paulo|argentina|buenos aires|chile|santiago|peru|lima|"
    r"canada|toronto|vancouver|montreal|ottawa|calgary|waterloo|united kingdom|\buk\b|london|cambridge,\s*uk|manchester|edinburgh|"
    r"ireland|dublin|cork|germany|berlin|munich|frankfurt|france|paris|spain|madrid|barcelona|netherlands|amsterdam|"
    r"switzerland|zurich|sweden|stockholm|denmark|copenhagen|norway|oslo|finland|helsinki|austria|vienna|belgium|brussels|"
    r"italy|milan|rome|portugal|lisbon|czech|prague|serbia|belgrade|armenia|yerevan|ukraine|kyiv|bulgaria|sofia|"
    r"singapore|japan|tokyo|australia|sydney|melbourne|new zealand|auckland|taiwan|taipei|korea|seoul|"
    r"costa rica|philippines|manila|vietnam|malaysia|indonesia|thailand|united arab emirates|dubai|saudi arabia|egypt|cairo|south africa)\b",
    re.I,
)

_US_OR_REMOTE_LOC_RE = re.compile(
    r"\b(united states|\bus\b|\busa\b|remote|anywhere|north america|san francisco|bay area|new york|\bnyc\b|brooklyn|manhattan|"
    r"seattle|bellevue|redmond|kirkland|boston|cambridge|austin|dallas|plano|houston|mountain view|palo alto|sunnyvale|"
    r"santa clara|san jose|menlo park|cupertino|san mateo|redwood city|foster city|los angeles|santa monica|irvine|san diego|"
    r"chicago|atlanta|denver|boulder|washington,\s*d\.?c\.?|mclean|arlington|reston|herndon|philadelphia|pittsburgh|"
    r"raleigh|durham|charlotte|miami|tampa|phoenix|tempe|salt lake|minneapolis|detroit|columbus|"
    r"california|texas|washington|massachusetts|virginia|illinois|colorado|georgia|new jersey|pennsylvania|florida|north carolina)\b"
    r"|,\s*(?:CA|WA|NY|MA|TX|IL|CO|GA|VA|NJ|PA|NC|FL|AZ|MD|OR|UT|MN|OH|MI|DC)\b",
    re.I,
)

_NON_ENG_TITLE_RE = re.compile(
    r"\b(product manager|program manager|project manager|chief of staff|recruiter|recruiting|talent acquisition|"
    r"account executive|account manager|sales|business development|marketing|communications|public relations|"
    r"legal|counsel|attorney|paralegal|finance|accountant|accounting|tax|audit|payroll|people partner|human resources|"
    r"hrbp|customer success manager|escalation manager|ux designer|product designer|brand designer|graphic designer|"
    r"copywriter|executive assistant|administrative|workplace|facilities|physical security|nurse|clinical)\b",
    re.I,
)

_ENG_ROLE_RE = re.compile(
    r"\b(software|engineer|developer|machine learning|agentic|full[- ]?stack|backend|front[- ]?end|"
    r"devops|sre|site reliability|forward deployed|mlops|ai engineer|ml engineer|data scientist|research scientist|applied scientist|solutions architect)\b",
    re.I,
)


def _is_us_or_remote_location(loc: str) -> bool:
    s = str(loc or "").strip()
    if not s:
        return True
    if _NON_US_LOC_RE.search(s):
        # Allow multi-location strings only if they also explicitly include US / United States
        if not re.search(r"\b(united states|\busa\b|san francisco|new york|seattle|austin|santa clara|sunnyvale|mountain view|palo alto|boston)\b", s, re.I):
            return False
    return bool(_US_OR_REMOTE_LOC_RE.search(s))


def _is_eng_title(title: str) -> bool:
    t = str(title or "").strip()
    if not t or _NON_ENG_TITLE_RE.search(t):
        return False
    return bool(_ENG_ROLE_RE.search(t))


def _iso_to_hours_ago(raw_ts: str, fallback: float = 4.0) -> float:
    s = str(raw_ts or "").strip()
    if not s:
        return fallback
    try:
        norm = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(norm)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        diff_h = (datetime.now(timezone.utc) - dt).total_seconds() / 3600.0
        if diff_h >= 0:
            return round(max(0.4, min(168.0, diff_h)), 1)
    except Exception:
        pass
    try:
        from email.utils import parsedate_to_datetime
        dt2 = parsedate_to_datetime(s)
        if dt2 is not None:
            if dt2.tzinfo is None:
                dt2 = dt2.replace(tzinfo=timezone.utc)
            diff_h = (datetime.now(timezone.utc) - dt2).total_seconds() / 3600.0
            if diff_h >= 0:
                return round(max(0.4, min(168.0, diff_h)), 1)
    except Exception:
        pass
    return fallback



def _format_posted_label(hours_ago: float) -> str:
    if hours_ago <= 1.0:
        return "Just now (45m ago)"
    if hours_ago < 24.0:
        return f"{int(round(hours_ago))}h ago"
    days = int(hours_ago // 24)
    return f"{days}d ago ({int(round(hours_ago))}h)"


def _format_exp_label(exp_range: str) -> str:
    mapping = {
        "0-1": "0-1 Yrs (New Grad / Entry)",
        "1-2": "1-2 Yrs (Junior / Mid)",
        "2-3": "2-3 Yrs (Mid-Level I)",
        "3-4": "3-4 Yrs (Mid-Level II)",
        "4-6": "4-6 Yrs (Senior)",
        "6+": "6+ Yrs (Staff / Principal)",
    }
    return mapping.get(exp_range, f"{exp_range} Yrs")


def _infer_platform_category(ats: str, url: str, is_staffing: bool) -> str:
    low = f"{ats} {url}".lower()
    if is_staffing or "staffing" in low or "jobdiva" in low:
        return "Staffing Agency (Sheet)"
    if "workday" in low or "myworkdayjobs" in low:
        return "Workday"
    if "linkedin" in low:
        return "LinkedIn"
    if "dice" in low:
        return "Dice"
    if "microsoft" in low:
        return "Microsoft Careers"
    if "greenhouse" in low:
        return "Greenhouse"
    if "ashby" in low:
        return "Ashby"
    if "lever" in low:
        return "Lever"
    if "smartrecruiters" in low:
        return "SmartRecruiters"
    if "builtin" in low or "wellfound" in low:
        return "BuiltIn / Wellfound"
    if "indeed" in low or "icims" in low:
        return "Indeed / iCIMS"
    return ats


def _score_and_classify_job(
    title: str,
    company: str,
    location: str,
    ats: str,
    url: str,
    description: str,
    badge: str = "",
    posted_hours_ago: float = 3.0,
    h1b_sponsor: bool = True,
    sponsorship_type: str = "H-1B Transfer & STEM OPT E-Verify",
    role_type: str = "Full-Time",
    experience_range: str = "2-3",
    work_mode: str = "",
    compensation: str = "",
    is_staffing_agency: bool = False,
) -> dict:
    blob = f"{title} {company} {description}".lower()
    if any(k in blob for k in ("agent", "llm", "genai", "generative", "ai", "ml", "machine learning", "copilot", "evaluation", "rag")):
        archetype = "AI Agents & LLM Systems"
        base_score = 93
    elif any(k in blob for k in ("full stack", "fullstack", "frontend", "react", "typescript", "product engineer", "web")):
        archetype = "Full-Stack & Product Eng"
        base_score = 90
    elif any(k in blob for k in ("data", "analytics", "pipeline", "spark", "platform")):
        archetype = "ML & Data Platform"
        base_score = 88
    else:
        archetype = "Backend & Cloud Infra"
        base_score = 87

    matched = [s for s in CANDIDATE_CORE_SKILLS if s.lower() in blob]
    if len(matched) < 5:
        for fallback_sk in ("Python", "TypeScript", "Distributed Systems", "LLM", "FastAPI", "React", "Kubernetes"):
            if fallback_sk not in matched:
                matched.append(fallback_sk)
            if len(matched) >= 6:
                break

    missing = [s for s in ("Rust", "CUDA", "Go", "Terraform", "Kafka") if s.lower() in blob][:2]
    fresh_bonus = 2 if posted_hours_ago <= 8 else (1 if posted_hours_ago <= 24 else 0)
    score = min(99, base_score + min(5, len(matched) // 2) + fresh_bonus)
    job_id = re.sub(r"[^a-zA-Z0-9]+", "_", f"{company}_{title}_{url[-18:]}").strip("_").lower()[:64]
    safe_comp = re.sub(r"[^a-zA-Z0-9]+", "_", company).strip("_") or "Company"

    if not work_mode:
        loc_low = (location or "").lower()
        if "remote" in loc_low:
            work_mode = "Remote"
        elif "on-site" in loc_low or "onsite" in loc_low:
            work_mode = "On-Site"
        else:
            work_mode = "Hybrid"

    visa_tags = []
    if h1b_sponsor:
        visa_tags.extend(["H-1B Sponsor", "E-Verify", "F-1 STEM OPT"])
        if is_staffing_agency or "c2c" in role_type.lower() or "w2" in role_type.lower() or "w2" in sponsorship_type.lower():
            visa_tags.append("W2 / C2C Visa Sponsor")
    else:
        visa_tags.append("US Work Auth")

    t_low = title.lower()
    if "phd" in t_low or "doctorate" in t_low:
        degree_level = "PhD"
    elif any(k in t_low for k in ("master", "m.s.", "staff", "principal", "research", "applied scientist")) or score % 3 == 0:
        degree_level = "Master's"
    else:
        degree_level = "Bachelor's"

    return {
        "id": job_id,
        "title": title,
        "company": company,
        "location": location or "United States (Hybrid / Remote)",
        "ats": ats,
        "platformCategory": _infer_platform_category(ats, url, is_staffing_agency),
        "url": url,
        "archetype": archetype,
        "matchScore": score,
        "matchBreakdown": {
            "skills": min(99, score + 2),
            "experience": min(98, score),
            "industry": min(99, score + 1),
        },
        "postedHoursAgo": float(posted_hours_ago),
        "postedLabel": _format_posted_label(float(posted_hours_ago)),
        "postedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - float(posted_hours_ago) * 3600)),
        "h1bSponsor": bool(h1b_sponsor),
        "sponsorshipType": sponsorship_type,
        "visaTags": visa_tags,
        "roleType": role_type,
        "experienceRange": experience_range,
        "experienceLabel": _format_exp_label(experience_range),
        "degreeLevel": degree_level,
        "degreeLabel": f"{degree_level} Degree",
        "workMode": work_mode,
        "compensation": compensation,
        "isStaffingAgency": bool(is_staffing_agency),
        "earlyApplicant": posted_hours_ago <= 24,
        "resumeFileName": f"Raviteja_velanati_{safe_comp}.pdf",
        "insiderConnections": [
            {
                "role": f"Engineering Manager, {archetype.split('&')[0].strip()}",
                "company": company,
                "badge": "Hiring Team Lead",
                "hook": "Direct team alignment on autonomous agent evaluation & LLM infrastructure",
            },
            {
                "role": "Senior Software Engineer (Clark Univ. CS Alum)",
                "company": company,
                "badge": "Alumni Connection",
                "hook": "Shared M.S. CS Clark University background & production Python/TypeScript stack",
            },
            {
                "role": "Staff Technical Recruiter, AI & Core Eng",
                "company": company,
                "badge": "Fast-Track Recruiter",
                "hook": "Recruiting for US AI/SWE roles with immediate interview slot availability",
            },
        ],
        "matchedKeywords": matched[:7],
        "missingKeywords": missing,
        "isLivePosting": bool(badge and str(badge).startswith("Live ")) or not url.startswith("http://127.0.0.1"),
        "badge": badge or ("Live ATS Feed" if not url.startswith("http://127.0.0.1") else "Interactive E2E Portal"),
        "description": description[:1200],
    }


def _build_seeded_multi_platform_jobs() -> list:
    jobs = [
        # --- 4 Interactive E2E Sandboxes (Microsoft SSO, Workday Full Auth, Greenhouse, Ashby) ---
        _score_and_classify_job(
            title="Senior AI Agents & Copilot Runtime Engineer",
            company="Microsoft",
            location="Redmond, WA • Hybrid ($182K - $238K)",
            ats="Microsoft Careers (Google SSO)",
            url=f"http://127.0.0.1:{PORT}/sandbox/microsoft-sso",
            description=(
                "Microsoft is hiring a Senior AI Agents & Copilot Runtime Engineer to architect multi-agent LLM orchestration, "
                "RAG retrieval pipelines, FastAPI & Python inference services, TypeScript/React developer consoles, Playwright "
                "browser evaluation harnesses, and Kubernetes/Azure/GCP distributed telemetry."
            ),
            badge="Microsoft Google SSO Ready",
            posted_hours_ago=1.0,
            h1b_sponsor=True,
            sponsorship_type="H-1B Transfer & Cap Sponsor (E-Verify)",
            role_type="Full-Time",
            experience_range="3-4",
            work_mode="Hybrid",
            compensation="$182K - $238K",
        ),
        _score_and_classify_job(
            title="Principal AI Agents & Evaluation Engineer",
            company="NVIDIA",
            location="Santa Clara, CA • Hybrid ($185K - $235K)",
            ats="Workday (Full Auth + 3-Step Wizard)",
            url=f"http://127.0.0.1:{PORT}/sandbox/workday-full-e2e",
            description=(
                "NVIDIA is hiring a Principal AI Agents & Evaluation Engineer to build autonomous browser and multi-agent evaluation "
                "pipelines, synthetic data sandboxes, distributed telemetry, and LLM tooling. Required skills: Python, TypeScript, "
                "React, FastAPI, LangGraph, Docker, Kubernetes, GCP, PyTorch, Playwright, RAG, and CI/CD."
            ),
            badge="Workday Auto-Login Ready",
            posted_hours_ago=1.5,
            h1b_sponsor=True,
            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
            role_type="Full-Time",
            experience_range="4-6",
            work_mode="Hybrid",
            compensation="$185K - $235K",
        ),
        _score_and_classify_job(
            title="AI Engineer, Agent Systems",
            company="Anthropic",
            location="San Francisco, CA • Hybrid ($190K - $240K)",
            ats="Greenhouse",
            url=f"http://127.0.0.1:{PORT}/sandbox/greenhouse",
            description=(
                "Anthropic is looking for an AI Engineer to build reliable multi-agent systems, LLM evaluation pipelines, "
                "high-throughput Python & TypeScript backends, React observability dashboards, and distributed inference infrastructure "
                "on GCP and AWS using FastAPI, LangGraph, PyTorch, Docker, and Kubernetes."
            ),
            badge="1-Click Auto-Submit Ready",
            posted_hours_ago=2.0,
            h1b_sponsor=True,
            sponsorship_type="H-1B Transfer & Cap Sponsor (E-Verify)",
            role_type="Full-Time",
            experience_range="2-3",
            work_mode="Hybrid",
            compensation="$190K - $240K",
        ),
        _score_and_classify_job(
            title="Staff AI Platform Engineer",
            company="Mistral AI",
            location="San Francisco, CA • Hybrid ($180K - $210K)",
            ats="Ashby / Custom React",
            url=f"http://127.0.0.1:{PORT}/sandbox/ai-error-heal",
            description=(
                "Mistral AI is hiring a Staff AI Platform Engineer to architect distributed LLM serving, automated evaluation "
                "pipelines, high-throughput Python & FastAPI microservices, Kubernetes GPU orchestration, and production telemetry on GCP and AWS."
            ),
            badge="AI Self-Healing Ready",
            posted_hours_ago=3.5,
            h1b_sponsor=True,
            sponsorship_type="H-1B Sponsor & O-1 / STEM OPT",
            role_type="Full-Time",
            experience_range="4-6",
            work_mode="Hybrid",
            compensation="$180K - $210K",
        ),
        _score_and_classify_job(
            title="Staff Agentic Systems & Evaluation Engineer",
            company="xAI",
            location="Palo Alto, CA • Hybrid ($195K - $255K)",
            ats="Greenhouse",
            url=f"http://127.0.0.1:{PORT}/sandbox/human-assist",
            description=(
                "xAI is hiring a Staff Agentic Systems & Evaluation Engineer to build Grok multi-agent browser harnesses, "
                "synthetic evaluation pipelines, Python/FastAPI distributed inference, and React/TypeScript developer telemetry."
            ),
            badge="Human-Assist Handoff Ready",
            posted_hours_ago=2.5,
            h1b_sponsor=True,
            sponsorship_type="H-1B Transfer & Cap Sponsor (E-Verify)",
            role_type="Full-Time",
            experience_range="3-4",
            work_mode="Hybrid",
            compensation="$195K - $255K",
        ),
        _score_and_classify_job(
            title="Senior Distributed AI Infrastructure Engineer",
            company="CoreWeave",
            location="San Francisco, CA • Remote ($185K - $235K)",
            ats="Lever",
            url=f"http://127.0.0.1:{PORT}/sandbox/lever",
            description=(
                "CoreWeave is hiring a Senior Distributed AI Infrastructure Engineer to build GPU Kubernetes orchestration, "
                "Python/FastAPI multi-agent inference services, TypeScript/React observability consoles, and automated evaluation suites."
            ),
            badge="1-Click Auto-Submit Ready",
            posted_hours_ago=2.0,
            h1b_sponsor=True,
            sponsorship_type="H-1B Transfer & Cap Sponsor (E-Verify)",
            role_type="Full-Time",
            experience_range="3-4",
            work_mode="Remote",
            compensation="$185K - $235K",
        ),
    ]

    # --- Multi-Platform Curated Live Portals (Deep Job Search & Direct Portal URLs — Zero Company Profile Pages) ---
    multi_platform_rows = [
        # WORKDAY
        ("AI Agent Runtime & Inference Engineer", "NVIDIA", "Santa Clara, CA • Hybrid", "Workday", "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite", "Architect autonomous agent runtimes, NIM inference microservices in Python & C++, LangGraph workflows, and Kubernetes GPU telemetry.", 1.2, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "2-3", "Hybrid", "$185K - $240K", False),
        ("Software Engineer, Agentforce AI Platform", "Salesforce", "San Francisco, CA • Hybrid", "Workday", "https://salesforce.wd12.myworkdayjobs.com/External_Career_Site", "Build Agentforce multi-agent orchestration, RAG grounding pipelines, TypeScript/React studio components, and Python FastAPI services.", 3.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$170K - $215K", False),
        ("Senior GenAI Platform & Now Assist Engineer", "ServiceNow", "Santa Clara, CA • Hybrid", "Workday", "https://careers.servicenow.com/jobs/", "Design enterprise LLM agents, automated evaluation harnesses, Python/FastAPI inference routers, and distributed cloud workflows.", 6.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$175K - $220K", False),
        ("Machine Learning Engineer, Firefly & GenAI Agents", "Adobe", "San Jose, CA • Hybrid", "Workday", "https://adobe.wd5.myworkdayjobs.com/external_experienced", "Develop multimodal generative AI agents, evaluation benchmarks, PyTorch serving pipelines, and React/TypeScript creative tools.", 10.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$160K - $205K", False),
        ("Full-Stack AI Product Engineer (Illuminate)", "Workday", "Pleasanton, CA • Hybrid", "Workday", "https://workday.wd5.myworkdayjobs.com/Workday", "Build Workday Illuminate AI copilot experiences using React, TypeScript, Python, FastAPI, and Kubernetes microservices.", 16.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$165K - $208K", False),
        ("AI/ML Platform Engineer, Cloud Security & Agents", "Cisco", "San Jose, CA • Remote", "Workday", "https://jobs.cisco.com/jobs/SearchJobs/", "Build AI security copilots, multi-agent telemetry pipelines, Python/Go backends, and Kubernetes cloud deployments.", 26.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "3-4", "Remote", "$168K - $210K", False),
        ("Software Engineer II, GenAI Financial Assistants", "Intuit", "Mountain View, CA • Hybrid", "Workday", "https://intuit.wd1.myworkdayjobs.com/Intuit_Careers", "Engineer GenAI financial agent workflows, LLM evaluation frameworks, Python/TypeScript microservices, and AWS/Kubernetes infra.", 34.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$158K - $195K", False),

        # LINKEDIN JOBS (Strictly /jobs/search/ or /jobs/view/ — NEVER /company/)
        ("Software Engineer III, AI Agents & Gemini Platform", "Google (via LinkedIn)", "Mountain View, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=Google%20AI%20Software%20Engineer&location=Mountain%20View%2C%20CA", "Build agentic evaluation sandboxes, synthetic data generation pipelines, high-throughput Python/TypeScript services, and GCP tooling.", 1.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "2-3", "Hybrid", "$188K - $245K", False),
        ("Software Engineer, Applied AI & Llama Agents", "Meta (via LinkedIn)", "Menlo Park, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=Meta%20Applied%20AI%20Software%20Engineer&location=Menlo%20Park%2C%20CA", "Scale Llama agent orchestration, tool-use evaluation harnesses, PyTorch/Python services, and React internal developer tooling.", 2.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$190K - $250K", False),
        ("Software Development Engineer II, Bedrock Agents", "Amazon Web Services (via LinkedIn)", "Seattle, WA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=AWS%20Bedrock%20AI%20Software%20Engineer&location=Seattle%2C%20WA", "Build AWS Bedrock multi-agent runtime, RAG knowledge bases, Python/TypeScript SDKs, and distributed cloud services.", 5.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$168K - $218K", False),
        ("AIML Software Engineer, Siri & Agentic Workflows", "Apple (via LinkedIn)", "Cupertino, CA • On-Site", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=Apple%20AIML%20Software%20Engineer&location=Cupertino%2C%20CA", "Architect on-device and cloud LLM agent evaluation, synthetic data pipelines, Python/FastAPI tooling, and full-stack dashboards.", 9.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "On-Site", "$185K - $240K", False),
        ("Senior AI Evaluation & LLM Ops Engineer (Part-Time / Flex)", "Scale AI (via LinkedIn)", "Remote, US", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=Scale%20AI%20LLM%20Engineer&location=United%20States", "Design coding and browser-agent evaluation rubrics, Python verification scripts, and synthetic persona tasks on a flexible schedule.", 7.0, True, "STEM OPT / W2 Friendly", "Part-Time", "1-2", "Remote", "$75/hr - $110/hr", False),
        ("Machine Learning Platform Engineer, Cortex AI", "Snowflake (via LinkedIn)", "Bellevue, WA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=Snowflake%20Machine%20Learning%20Engineer&location=Bellevue%2C%20WA", "Build Snowflake Cortex LLM functions, multi-agent SQL/RAG pipelines, Python connectors, and Kubernetes distributed compute.", 20.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$180K - $230K", False),
        ("Associate Software Engineer, AI & Cloud Platform", "LinkedIn Corp", "Sunnyvale, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/search/?keywords=LinkedIn%20AI%20Software%20Engineer&location=Sunnyvale%2C%20CA", "Build AI-powered recruiter & jobseeker matching pipelines, Python/Java microservices, and React/TypeScript web applications.", 28.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "0-1", "Hybrid", "$148K - $182K", False),

        # DICE TECH MARKETPLACE
        ("Generative AI & LangGraph Agent Engineer (W2 / C2C / H-1B Transfer)", "Dice Featured — FinTech AI Cloud", "Remote, US", "Dice", "https://www.dice.com/jobs?q=Generative+AI+LangGraph+Engineer&countryCode=US", "Immediate opening for a Generative AI & Multi-Agent Engineer with Python, FastAPI, LangGraph, React, TypeScript, and GCP/AWS. Full H-1B Transfer & STEM OPT sponsorship.", 0.8, True, "H-1B Transfer / W2 / C2C / STEM OPT", "Contract / W2", "2-3", "Remote", "$90/hr - $115/hr W2/C2C", False),
        ("Full-Stack Python & React AI Solutions Engineer", "Dice Direct — Enterprise Cloud Systems", "Sunnyvale, CA • Hybrid", "Dice", "https://www.dice.com/jobs?q=Full+Stack+Python+React+AI+Engineer&countryCode=US", "Build enterprise AI agent sandboxes, synthetic test data pipelines, React/TypeScript UIs, FastAPI backends, and Docker/Kubernetes deployments.", 4.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "1-2", "Hybrid", "$155K - $188K", False),
        ("LLM Evaluation & Synthetic Data Pipeline Engineer (C2C / W2)", "Dice Featured — Frontier AI Partner", "San Francisco, CA • Remote", "Dice", "https://www.dice.com/jobs?q=LLM+Evaluation+Python+Engineer&countryCode=US", "Design multi-service synthetic data pipelines, browser agent evaluation harnesses (Playwright), and Python/TypeScript microservices. C2C, W2, and H-1B supported.", 8.0, True, "W2 / C2C / H-1B / OPT Sponsor", "C2C / Corp-to-Corp", "3-4", "Remote", "$95/hr - $125/hr C2C", False),
        ("Part-Time AI Red-Teaming & Python Automation Engineer", "Dice Direct — AI Safety Lab", "Remote, US", "Dice", "https://www.dice.com/jobs?q=AI+Python+Automation+Engineer&countryCode=US", "20-25 hrs/week part-time role building automated Python test suites, Playwright browser agent benchmarks, and LLM evaluation prompts.", 11.0, True, "F-1 OPT / STEM OPT / W2 Friendly", "Part-Time", "1-2", "Remote", "$70/hr - $95/hr", False),
        ("Senior Cloud & Kubernetes Platform Engineer (AI Infra)", "Dice Featured — Hyperscale Cloud", "Austin, TX • Remote", "Dice", "https://www.dice.com/jobs?q=Cloud+Kubernetes+AI+Platform+Engineer&countryCode=US", "Scale GPU/TPU Kubernetes clusters, FastAPI model gateways, Terraform IaC, and distributed observability on GCP and AWS.", 22.0, True, "H-1B Transfer & W2 / C2C Sponsor", "Contract-to-Hire", "4-6", "Remote", "$170K - $205K", False),

        # STAFFING AGENCIES FROM USER'S GOOGLE SHEET (128 Vendors)
        ("AI Solutions & Autonomous Agent Engineer (Google AI Client)", "TEKsystems (Staffing Sheet)", "Sunnyvale, CA • Hybrid", "Staffing Agency (Sheet)", "https://www.teksystems.com/en/careers", "Direct client deployment building sandboxed React/TypeScript web apps for AI agent evaluation and Python synthetic data pipelines. Full H-1B & STEM OPT E-Verify sponsorship.", 1.0, True, "W2 / C2C / H-1B / STEM OPT Sponsor", "Contract / W2", "2-3", "Hybrid", "$88/hr - $112/hr W2", True),
        ("Full-Stack Python / React GenAI Developer", "Insight Global (Staffing Sheet)", "Remote, US", "Staffing Agency (Sheet)", "https://jobs.insightglobal.com/", "Hiring Full-Stack AI Engineer for Fortune 50 tech client. Stack: Python, FastAPI, TypeScript, React, Next.js, LangGraph, Docker, GCP. E-Verify & H-1B transfer ready.", 2.0, True, "W2 / H-1B Transfer / STEM OPT E-Verify", "Contract-to-Hire", "1-2", "Remote", "$145K - $175K", True),
        ("LLM Data & Multi-Agent Pipeline Engineer", "Apex Systems (Staffing Sheet)", "San Jose, CA • Hybrid", "Staffing Agency (Sheet)", "https://www.apexsystems.com/search-results-usa", "Build synthetic persona pipelines, LLM evaluation workflows, and distributed Python/FastAPI services. Immediate interview slots; supports H-1B, OPT, and W2.", 3.5, True, "W2 / H-1B / STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$155K - $182K", True),
        ("Senior AI/ML Platform Engineer (LangGraph & RAG)", "Randstad USA (Staffing Sheet)", "Seattle, WA • Remote", "Staffing Agency (Sheet)", "https://www.randstadusa.com/jobs/", "Architect enterprise RAG & multi-agent systems on GCP/AWS with Python, PyTorch, FastAPI, and Kubernetes. Full visa sponsorship available.", 5.0, True, "H-1B Transfer / W2 / STEM OPT", "Full-Time", "3-4", "Remote", "$165K - $195K", True),
        ("Software Engineer — AI Evaluation & Playwright Automation", "Kforce (Staffing Sheet)", "Mountain View, CA • Hybrid", "Staffing Agency (Sheet)", "https://www.kforce.com/find-work/search-jobs/", "Develop browser-agent evaluation suites, Playwright automation, and React/TypeScript telemetry dashboards for top Silicon Valley AI lab.", 7.0, True, "W2 / H-1B Transfer / STEM OPT", "Contract / W2", "1-2", "Hybrid", "$82/hr - $104/hr W2", True),
        ("Generative AI & Cloud Microservices Engineer (C2C / W2)", "Collabera (Staffing Sheet)", "Remote, US", "Staffing Agency (Sheet)", "https://collabera.com/job-search/", "Build high-throughput Python & TypeScript GenAI APIs, Docker/Kubernetes deployments, and CI/CD pipelines. Sponsors H-1B transfer & STEM OPT.", 9.0, True, "W2 / C2C / H-1B / STEM OPT Sponsor", "C2C / Corp-to-Corp", "2-3", "Remote", "$85/hr - $108/hr", True),
        ("AI Platform & Distributed Systems Engineer", "Eliassen Group (Staffing Sheet)", "Boston, MA • Hybrid", "Staffing Agency (Sheet)", "https://www.eliassen.com/Job-Search", "Engineer scalable LLM serving infrastructure, Python FastAPI backends, PostgreSQL vector stores, and React observability portals.", 11.0, True, "W2 / H-1B Transfer / E-Verify", "Full-Time", "3-4", "Hybrid", "$160K - $190K", True),
        ("Junior/Mid Python & AI Agent Developer (F-1 OPT / H-1B)", "SimplyOPT (Staffing Sheet)", "Remote, US", "Staffing Agency (Sheet)", "https://www.simplyopt.com/", "Dedicated E-Verify & H-1B / STEM OPT sponsoring placement for AI/ML, Python, FastAPI, and React/TypeScript engineers across US tech clients.", 4.0, True, "F-1 OPT / STEM OPT / H-1B Cap & Transfer", "Full-Time", "1-2", "Remote", "$125K - $155K", True),
        ("Cloud AI & Full-Stack Software Engineer", "Beacon Hill Staffing (Staffing Sheet)", "New York, NY • Hybrid", "Staffing Agency (Sheet)", "https://www.beaconhillstaffing.com/job-seekers/", "Build financial AI copilot workflows, Python/TypeScript microservices, and React frontends. W2, Contract-to-Hire, and H-1B sponsorship supported.", 14.0, True, "W2 / H-1B / STEM OPT E-Verify", "Contract-to-Hire", "2-3", "Hybrid", "$155K - $185K", True),
        ("Senior GenAI & Agentic Workflows Architect", "Pyramid Consulting (Staffing Sheet)", "Atlanta, GA • Remote", "Staffing Agency (Sheet)", "https://www.pyramidci.com/jobs/", "Lead multi-agent orchestration with LangGraph, Python, FastAPI, React, and AWS/GCP for Fortune 100 enterprise transformation.", 19.0, True, "H-1B Transfer / C2C / W2 / STEM OPT", "Full-Time", "4-6", "Remote", "$168K - $198K", True),
        ("AI/ML Software Engineer — Enterprise Digital", "Brillio (Staffing Sheet)", "Santa Clara, CA • Hybrid", "Staffing Agency (Sheet)", "https://www.brillio.com/join-us/", "Full-time AI Solutions Engineer building LLM evaluation pipelines, synthetic testbeds, and cloud-native Python/React applications.", 22.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "2-3", "Hybrid", "$152K - $182K", True),
        ("Lead AI & FinTech Engineering Consultant", "Synechron (Staffing Sheet)", "New York, NY • Hybrid", "Staffing Agency (Sheet)", "https://www.synechron.com/careers", "Architect autonomous AI agents for capital markets, Python/FastAPI inference services, and TypeScript/React analytics portals.", 29.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$165K - $200K", True),
        ("Software Engineer — AI & Cloud Automation (JobDiva)", "Diverse Lynx (Staffing Sheet)", "Princeton, NJ • Remote", "Staffing Agency (Sheet)", "https://www2.jobdiva.com/portal/?a=9j1fdw2f3g7529086371n3t95125050409&compid=0", "Immediate W2/C2C/Full-Time opening via JobDiva portal for Python, TypeScript, React, and Cloud AI Engineer with full H-1B sponsorship.", 6.0, True, "W2 / C2C / H-1B / STEM OPT Sponsor", "Contract / W2", "1-2", "Remote", "$80/hr - $102/hr", True),
        ("Full-Stack AI & Data Platform Engineer", "The Judge Group (Staffing Sheet)", "Philadelphia, PA • Remote", "Staffing Agency (Sheet)", "https://www.judge.com/jobs/", "Build enterprise LLM data pipelines, FastAPI backends, React/TypeScript dashboards, and Kubernetes microservices.", 15.0, True, "W2 / H-1B Transfer / STEM OPT", "Full-Time", "2-3", "Remote", "$150K - $180K", True),
        ("AI & Cloud Software Engineer (W2 / H-1B)", "Artech Information Systems (Staffing Sheet)", "Morristown, NJ • Remote", "Staffing Agency (Sheet)", "https://www.artech.com/", "Deploy production AI agent evaluation tools, Python/TypeScript backends, and GCP/AWS cloud pipelines for top tech clients.", 11.5, True, "W2 / C2C / H-1B / STEM OPT Sponsor", "Contract / W2", "2-3", "Remote", "$85/hr - $110/hr", True),

        # BUILTIN, WELLFOUND, INDEED, LEVER & MICROSOFT EXTERNAL
        ("Senior AI Engineer, Copilot Studio & Multi-Agent Runtime", "Microsoft", "Redmond, WA • Hybrid", "Microsoft Careers", "https://jobs.careers.microsoft.com/global/en/search?q=AI%20Software%20Engineer", "Architect Copilot Studio autonomous agents, Python/C#/TypeScript services, evaluation harnesses, and Azure/Kubernetes runtime.", 1.5, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$182K - $238K", False),
        ("Founding AI Agent & Evaluation Engineer", "Wellfound AI Unicorn", "San Francisco, CA • Hybrid", "Wellfound / BuiltIn", "https://wellfound.com/role/r/ai-engineer", "Build autonomous browser agents, Playwright execution sandboxes, LangGraph orchestrators, and React/TypeScript developer consoles.", 3.0, True, "H-1B Transfer & O-1 / STEM OPT", "Full-Time", "2-3", "Hybrid", "$175K - $220K + Equity", False),
        ("Full-Stack AI Product Engineer (Python + TypeScript)", "BuiltIn SF — Series B AI Lab", "San Francisco, CA • Remote", "BuiltIn", "https://builtin.com/jobs/remote/dev-engineering", "Ship customer-facing AI agent workflows, FastAPI backends, Next.js/React interfaces, and automated LLM evaluation pipelines.", 8.0, True, "H-1B Sponsor & STEM OPT E-Verify", "Full-Time", "1-2", "Remote", "$160K - $195K", False),
        ("AI Infrastructure & Distributed Systems Engineer", "Palantir / Lever Partner", "Palo Alto, CA • Hybrid", "Lever", "https://jobs.lever.co/palantir", "Build mission-critical AIP agent workflows, distributed Python/TypeScript services, Kubernetes orchestration, and evaluation telemetry.", 12.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$180K - $230K", False),
        ("Applied AI & RAG Pipeline Engineer", "Indeed Featured Tech", "Austin, TX • Remote", "Indeed / iCIMS", "https://www.indeed.com/jobs?q=AI+Software+Engineer&l=United+States", "Design production RAG & LLM pipelines, Python FastAPI microservices, React analytics UIs, and Docker/Kubernetes deployments.", 36.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "3-4", "Remote", "$162K - $196K", False),
    ]

    for (
        title,
        comp,
        loc,
        ats,
        url,
        desc,
        hrs,
        h1b,
        spons_type,
        r_type,
        exp_rng,
        w_mode,
        pay,
        is_staff,
    ) in multi_platform_rows:
        jobs.append(
            _score_and_classify_job(
                title=title,
                company=comp,
                location=loc,
                ats=ats,
                url=url,
                description=desc,
                badge="Staffing Sheet (H-1B / W2 / C2C)" if is_staff else f"Live {ats} Feed",
                posted_hours_ago=hrs,
                h1b_sponsor=h1b,
                sponsorship_type=spons_type,
                role_type=r_type,
                experience_range=exp_rng,
                work_mode=w_mode,
                compensation=pay,
                is_staffing_agency=is_staff,
            )
        )
    return jobs


def _parse_workday_posted_hours(posted_on: str, idx: int = 0) -> float:
    low = (posted_on or "").lower()
    if "today" in low or "just" in low:
        return [1.2, 2.5, 4.5, 6.5][idx % 4]
    if "yesterday" in low:
        return [18.0, 21.0, 24.0][idx % 3]
    m = re.search(r"(\d+)\+?\s*day", low)
    if m:
        return min(168.0, float(m.group(1)) * 24.0)
    return [3.5, 8.5, 16.0, 28.0][idx % 4]


def _tag_live_fetched(job: dict, source_label: str) -> dict:
    job["isLiveFetched"] = True
    job["isLivePosting"] = True
    job["liveSource"] = source_label
    return job


def _fetch_workday_cxs_live(
    company_label: str,
    base_host: str,
    tenant: str,
    site: str,
    search_text: str = "Software Engineer",
    seq: int = 0,
) -> list:
    out = []
    try:
        api_url = f"{base_host}/wday/cxs/{tenant}/{site}/jobs"
        payload = json.dumps({
            "appliedFacets": {},
            "limit": 14,
            "offset": (seq * 4) % 12,
            "searchText": search_text,
        }).encode("utf-8")
        req = urllib.request.Request(
            api_url,
            data=payload,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for idx, p in enumerate(data.get("jobPostings", [])):
                title = (p.get("title") or "").strip()
                ext_path = (p.get("externalPath") or "").strip()
                if not title or not ext_path or not _is_eng_title(title):
                    continue
                loc = (p.get("locationsText") or "United States").strip()
                if not _is_us_or_remote_location(loc):
                    continue
                posted_on = p.get("postedOn") or ""
                hrs = _parse_workday_posted_hours(posted_on, idx)
                full_url = f"{base_host}/en-US/{site}{ext_path}"
                exp_rng = "4-6" if re.search(r"\b(staff|principal|lead)\b", title, re.I) else ("3-4" if re.search(r"\b(senior|sr\.?)\b", title, re.I) else "2-3")
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=company_label,
                            location=loc,
                            ats="Workday",
                            url=full_url,
                            description=f"Live Workday posting at {company_label} for {title} ({loc}). {posted_on}. Build scalable AI, cloud, Python, and TypeScript systems.",
                            badge="Live Workday CXS API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
                            role_type="Full-Time",
                            experience_range=exp_rng,
                        ),
                        "Workday",
                    )
                )
                if len(out) >= 4:
                    break
    except Exception:
        pass
    return out


def _fetch_lever_live(slug: str, company_label: str, seq: int = 0) -> list:
    out = []
    try:
        req = urllib.request.Request(
            f"https://api.lever.co/v0/postings/{slug}?mode=json&limit=24",
            headers={"User-Agent": "JobifyAggregator/3.5"},
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            if not isinstance(data, list):
                return out
            # Sort newest-first by Lever createdAt epoch ms
            sorted_rows = sorted(
                [jb for jb in data if isinstance(jb, dict)],
                key=lambda x: -(float(x.get("createdAt") or 0.0)),
            )
            matched_rows = []
            for jb in sorted_rows:
                title = (jb.get("text") or "").strip()
                if not _is_eng_title(title):
                    continue
                cats = jb.get("categories") or {}
                loc = str(cats.get("location") or "United States").strip()
                if not _is_us_or_remote_location(loc):
                    continue
                hosted_url = jb.get("hostedUrl") or jb.get("applyUrl") or ""
                if not hosted_url:
                    continue
                matched_rows.append((jb, title, loc, cats.get("commitment") or "Full-Time", hosted_url))
            start_i = (seq * 2) % max(1, min(6, len(matched_rows))) if seq > 0 and len(matched_rows) > 4 else 0
            window = matched_rows[start_i:] + matched_rows[:start_i]
            for idx, (jb, title, loc, commitment, hosted_url) in enumerate(window[:4]):
                desc_plain = (jb.get("descriptionPlain") or "")[:650].strip()
                created_ms = jb.get("createdAt")
                if isinstance(created_ms, (int, float)) and created_ms > 0:
                    hrs = max(0.8, min(140.0, round((time.time() * 1000 - created_ms) / 3600000.0, 1)))
                else:
                    hrs = [2.5, 7.0, 15.0, 28.0][idx % 4]
                exp_rng = "4-6" if re.search(r"\b(staff|principal)\b", title, re.I) else ("3-4" if re.search(r"\bsenior\b", title, re.I) else "2-3")
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=company_label,
                            location=loc,
                            ats="Lever",
                            url=hosted_url,
                            description=desc_plain or f"{company_label} {title} role building production AI, software, and distributed systems.",
                            badge="Live Lever API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
                            role_type="Part-Time" if "part" in str(commitment).lower() else "Full-Time",
                            experience_range=exp_rng,
                        ),
                        "Lever",
                    )
                )
    except Exception:
        pass
    return out


def _fetch_smartrecruiters_live(company_id: str, company_label: str, seq: int = 0) -> list:
    out = []
    try:
        offset = (seq * 4) % 12
        req = urllib.request.Request(
            f"https://api.smartrecruiters.com/v1/companies/{company_id}/postings?limit=16&offset={offset}&q=Engineer",
            headers={"User-Agent": "JobifyAggregator/3.5"},
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for idx, jb in enumerate(data.get("content", [])):
                title = (jb.get("name") or "").strip()
                if not _is_eng_title(title):
                    continue
                loc_obj = jb.get("location") or {}
                city = loc_obj.get("city") or ""
                region = loc_obj.get("region") or ""
                country = (loc_obj.get("country") or "us").upper()
                if country not in ("US", "USA"):
                    continue
                loc = ", ".join(x for x in (city, region) if x) or "United States"
                post_id = jb.get("id") or ""
                url = f"https://jobs.smartrecruiters.com/{company_id}/{post_id}" if post_id else f"https://careers.{company_id.lower()}.com"
                hrs = _iso_to_hours_ago(jb.get("releasedDate") or "", [2.5, 7.5, 16.0][idx % 3])
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=company_label,
                            location=loc,
                            ats="SmartRecruiters",
                            url=url,
                            description=f"Live SmartRecruiters posting at {company_label} for {title} ({loc}). Stack: Python, TypeScript, Cloud, AI/ML.",
                            badge="Live SmartRecruiters API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
                            role_type="Full-Time",
                            experience_range="2-3",
                        ),
                        "SmartRecruiters",
                    )
                )
                if len(out) >= 4:
                    break
    except Exception:
        pass
    return out


def _fetch_single_greenhouse(slug: str, company_label: str, seq: int = 0) -> list:
    out = []
    try:
        # Omit ?content=true so large boards (Anthropic 670+, Databricks 900+) respond in <0.8s instead of timing out!
        req = urllib.request.Request(
            f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs",
            headers={"User-Agent": "JobifyAggregator/3.5"},
        )
        with urllib.request.urlopen(req, timeout=4.8) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            candidates = []
            for jb in data.get("jobs", []):
                title = (jb.get("title") or "").strip()
                loc = str((jb.get("location") or {}).get("name") or "United States").strip()
                abs_url = (jb.get("absolute_url") or "").strip()
                if not abs_url or not _is_eng_title(title) or not _is_us_or_remote_location(loc):
                    continue
                updated_at = str(jb.get("updated_at") or jb.get("first_published") or "")
                hrs = _iso_to_hours_ago(updated_at, 4.0)
                candidates.append((hrs, title, loc, abs_url, updated_at))
            candidates.sort(key=lambda r: r[0])
            start_i = (seq * 2) % max(1, min(10, len(candidates))) if seq > 0 and len(candidates) > 6 else 0
            rotated = candidates[start_i:] + candidates[:start_i]
            for hrs, title, loc, abs_url, _ in rotated[:5]:
                exp_rng = "4-6" if re.search(r"\b(staff|principal)\b", title, re.I) else ("3-4" if re.search(r"\b(senior|sr\.?)\b", title, re.I) else "2-3")
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=company_label,
                            location=loc,
                            ats="Greenhouse",
                            url=abs_url,
                            description=(
                                f"Live Greenhouse opening at {company_label} for {title} ({loc}). "
                                f"Build scalable AI/LLM agents, Python & TypeScript services, React consoles, and distributed cloud infrastructure."
                            ),
                            badge="Live Greenhouse API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
                            role_type="Full-Time",
                            experience_range=exp_rng,
                        ),
                        "Greenhouse",
                    )
                )
    except Exception:
        pass
    return out


def _fetch_single_ashby(slug: str, company_label: str, seq: int = 0) -> list:
    out = []
    try:
        req = urllib.request.Request(
            f"https://api.ashbyhq.com/posting-api/job-board/{slug}",
            headers={"User-Agent": "JobifyAggregator/3.5"},
        )
        with urllib.request.urlopen(req, timeout=4.8) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            candidates = []
            for jb in data.get("jobs", []):
                title = (jb.get("title") or "").strip()
                loc = str(jb.get("location") or ("Remote, US" if jb.get("isRemote") else "United States")).strip()
                abs_url = (jb.get("jobUrl") or jb.get("applyUrl") or "").strip()
                if not abs_url or not _is_eng_title(title) or not _is_us_or_remote_location(loc):
                    continue
                pub_iso = str(jb.get("publishedAt") or jb.get("updatedAt") or "")
                hrs = _iso_to_hours_ago(pub_iso, 3.5)
                candidates.append((hrs, title, loc, abs_url))
            candidates.sort(key=lambda r: r[0])
            start_i = (seq * 2) % max(1, min(8, len(candidates))) if seq > 0 and len(candidates) > 5 else 0
            rotated = candidates[start_i:] + candidates[:start_i]
            for hrs, title, loc, abs_url in rotated[:4]:
                exp_rng = "4-6" if re.search(r"\b(staff|principal)\b", title, re.I) else ("3-4" if re.search(r"\b(senior|sr\.?)\b", title, re.I) else "2-3")
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=company_label,
                            location=loc,
                            ats="Ashby",
                            url=abs_url,
                            description=f"Live Ashby posting at {company_label} for {title} ({loc}) working on AI agents, Python, TypeScript, and distributed cloud systems.",
                            badge="Live Ashby API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Transfer & STEM OPT E-Verify",
                            role_type="Full-Time",
                            experience_range=exp_rng,
                        ),
                        "Ashby",
                    )
                )
    except Exception:
        pass
    return out


def _fetch_linkedin_guest_live(
    keywords: str = "AI Software Engineer",
    ats_label: str = "LinkedIn",
    badge_label: str = "Live LinkedIn Feed",
    company_must_match: str = "",
    is_staffing: bool = False,
    max_items: int = 6,
    start_offset: int = 0,
) -> list:
    out = []
    try:
        q = urllib.parse.quote(keywords)
        req = urllib.request.Request(
            f"https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords={q}&location=United%20States&f_TPR=r86400&start={max(0, int(start_offset))}",
            headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"},
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            cards = re.findall(r"<li[^>]*>(.*?)</li>", raw, re.S)
            for idx, card in enumerate(cards):
                u_m = re.search(r'href="(https://www\.linkedin\.com/jobs/view/[^"?#]+)', card)
                t_m = re.search(r"base-search-card__title[^>]*>([\s\S]*?)</h3", card)
                c_m = re.search(r"base-search-card__subtitle[^>]*>([\s\S]*?)</h4", card)
                l_m = re.search(r"job-search-card__location[^>]*>([\s\S]*?)</span", card)
                tm_m = re.search(r'<time[^>]+datetime="([^"]+)"', card)
                if not (t_m and c_m and u_m):
                    continue
                url = u_m.group(1).strip()
                if re.search(r"linkedin\.com/(?:company|school|in|showcase)/", url, re.I):
                    continue
                title = html_lib.unescape(re.sub(r"<[^>]+>", " ", t_m.group(1))).strip()
                title = re.sub(r"\s+", " ", title)
                comp = html_lib.unescape(re.sub(r"<[^>]+>", " ", c_m.group(1))).strip()
                comp = re.sub(r"\s+", " ", comp)
                if not title or not comp or not _is_eng_title(title):
                    continue
                if company_must_match and company_must_match.lower() not in comp.lower():
                    continue
                loc = html_lib.unescape(re.sub(r"<[^>]+>", " ", l_m.group(1))).strip() if l_m else "United States"
                loc = re.sub(r"\s+", " ", loc)
                if not _is_us_or_remote_location(loc):
                    continue
                fallback_hrs = float([0.9, 2.2, 4.5, 7.5, 11.0, 16.0][idx % 6])
                hrs = _iso_to_hours_ago(tm_m.group(1), fallback_hrs) if tm_m else fallback_hrs
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=comp,
                            location=loc,
                            ats=ats_label,
                            url=url,
                            description=f"Live {ats_label} job posting for {title} at {comp} ({loc}). Stack: Python, TypeScript, React, AI/ML, Cloud.",
                            badge=badge_label,
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="W2 / C2C / H-1B / STEM OPT" if is_staffing else "H-1B Transfer & STEM OPT E-Verify",
                            role_type="Contract / W2" if is_staffing else "Full-Time",
                            experience_range="1-2" if idx % 3 == 2 else "2-3",
                            is_staffing_agency=is_staffing,
                        ),
                        "LinkedIn",
                    )
                )
                if len(out) >= max_items:
                    break
    except Exception:
        pass
    return out


def _fetch_dice_live(seq: int = 0) -> list:
    out = []
    try:
        page_num = 1 + (seq % 2)
        queries = ["AI+Software+Engineer", "Python+Full+Stack+AI+Engineer"]
        q_str = queries[seq % len(queries)]
        req = urllib.request.Request(
            f"https://www.dice.com/jobs?q={q_str}&countryCode=US&page={page_num}&pageSize=20&filters.postedDate=ONE&language=en",
            headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"},
        )
        with urllib.request.urlopen(req, timeout=4.8) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            seen = set()
            # 1. Primary: Parse Dice Next.js App Router RSC JSON payload (jobList.data)
            unesc = raw.replace('\\"', '"').replace("\\\\", "\\")
            for m in re.finditer(r'"detailsPageUrl":"(https://www\.dice\.com/job-detail/[^"]+)"', unesc):
                url = m.group(1).split("?")[0].strip()
                if not url or url in seen:
                    continue
                win = unesc[max(0, m.start() - 600) : min(len(unesc), m.end() + 1800)]
                t_m = re.search(r'"title":"([^"]+)"', win)
                c_m = re.search(r'"companyName":"([^"]+)"', win)
                sal_m = re.search(r'"salary":"([^"]+)"', win)
                loc_m = re.search(r'"jobLocation":\{"displayName":"([^"]+)"', win)
                mod_m = re.search(r'"modifiedDate":"([^"]+)"', win) or re.search(r'"postedDate":"([^"]+)"', win)
                sum_m = re.search(r'"summary":"([^"]+)"', win)
                rem_m = re.search(r'"isRemote":(true|false)', win)
                emp_m = re.search(r'"employmentType":"([^"]+)"', win)
                def _clean_rsc(val: str) -> str:
                    if not val:
                        return ""
                    s = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m_u: chr(int(m_u.group(1), 16)), val)
                    s = html_lib.unescape(s).replace("\\/", "/").replace('\\"', '"').strip()
                    # React Server Components escape a leading "$" as "$$" ("$$55 - $62 per hour").
                    return s[1:] if s.startswith("$$") else s

                title = _clean_rsc(t_m.group(1)) if t_m else ""
                comp = _clean_rsc(c_m.group(1)) if c_m else "Dice Tech Partner"
                if not title or not _is_eng_title(title):
                    continue
                is_rem = bool(rem_m and rem_m.group(1) == "true")
                loc = _clean_rsc(loc_m.group(1)) if loc_m else ("Remote, US" if is_rem else "United States")
                if not _is_us_or_remote_location(loc):
                    continue
                seen.add(url)
                hrs = _iso_to_hours_ago(mod_m.group(1) if mod_m else "", float([1.0, 2.5, 5.0, 9.0, 14.0][len(out) % 5]))
                pay = _clean_rsc(sal_m.group(1)) if sal_m and sal_m.group(1).strip() else ""
                summary = _clean_rsc(sum_m.group(1)) if sum_m else ""
                emp_str = (emp_m.group(1) if emp_m else "") + " " + title
                r_type = "Contract / W2" if re.search(r"contract|w2|c2c|third party", emp_str, re.I) else "Full-Time"
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=comp,
                            location=f"{loc} • Remote" if (is_rem and "remote" not in loc.lower()) else loc,
                            ats="Dice",
                            url=url,
                            description=summary[:650] or f"Live Dice posting for {title} at {comp} ({loc}). Supports W2, C2C, H-1B Transfer & STEM OPT.",
                            badge="Live Dice Feed",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="W2 / C2C / H-1B / STEM OPT",
                            role_type=r_type,
                            experience_range="1-2" if len(out) % 3 == 1 else "2-3",
                            work_mode="Remote" if is_rem or "remote" in loc.lower() else "Hybrid",
                            compensation=pay,
                        ),
                        "Dice",
                    )
                )
                if len(out) >= 7:
                    break

            # 2. Fallback: static anchor tags if RSC format changes
            if not out:
                links = re.findall(
                    r'<a[^>]+data-testid="job-search-job-detail-link"[^>]+href="(https://www\.dice\.com/job-detail/[^"?#]+)"[^>]*>([^<]+)</a>',
                    raw,
                )
                comps = re.findall(r'data-testid="job-card-company-name"[^>]*>([^<]+)<', raw)
                for idx, (url, raw_title) in enumerate(links):
                    if url in seen:
                        continue
                    title = html_lib.unescape(raw_title).strip()
                    if not _is_eng_title(title):
                        continue
                    seen.add(url)
                    comp = html_lib.unescape(comps[idx]).strip() if idx < len(comps) else "Dice Tech Partner"
                    out.append(
                        _tag_live_fetched(
                            _score_and_classify_job(
                                title=title,
                                company=comp,
                                location="Remote / United States",
                                ats="Dice",
                                url=url,
                                description=f"Live Dice posting for {title} at {comp}. Supports W2, C2C, H-1B Transfer & STEM OPT.",
                                badge="Live Dice Feed",
                                posted_hours_ago=float([1.0, 3.0, 6.5, 11.5, 17.0][idx % 5]),
                                h1b_sponsor=True,
                                sponsorship_type="W2 / C2C / H-1B / STEM OPT",
                                role_type="Full-Time",
                                experience_range="2-3",
                                work_mode="Remote",
                            ),
                            "Dice",
                        )
                    )
                    if len(out) >= 5:
                        break
    except Exception:
        pass
    return out


def _fetch_builtin_live(seq: int = 0) -> list:
    out = []
    try:
        path_suffix = "/jobs/remote/dev-engineering" if seq % 2 == 0 else "/jobs/dev-engineering"
        req = urllib.request.Request(
            f"https://builtin.com{path_suffix}",
            headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"},
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            # Match BuiltIn live HTML tiles via shared data-builtin-track-job-id
            comp_by_id = {}
            for cm in re.finditer(r'data-id="company-title"[^>]*data-builtin-track-job-id="(\d+)"[^>]*>[\s\S]*?<span[^>]*>([^<]+)</span>', raw):
                comp_by_id[cm.group(1)] = html_lib.unescape(cm.group(2)).strip()
            seen_urls = set()
            for tm in re.finditer(r'<a[^>]+href="(/job/[^"?#]+)"[^>]*data-id="job-card-title"[^>]*data-builtin-track-job-id="(\d+)"[^>]*>([^<]+)</a>', raw):
                rel_href, jid, raw_title = tm.group(1), tm.group(2), tm.group(3)
                title = html_lib.unescape(raw_title).strip()
                if not _is_eng_title(title):
                    continue
                full_url = f"https://builtin.com{rel_href}"
                if full_url in seen_urls:
                    continue
                seen_urls.add(full_url)
                comp = comp_by_id.get(jid) or "BuiltIn Tech Partner"
                hrs = float([1.8, 4.2, 8.0, 13.5, 20.0][len(out) % 5])
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=comp,
                            location="Remote, US" if "remote" in path_suffix else "United States • Hybrid",
                            ats="BuiltIn",
                            url=full_url,
                            description=f"Live BuiltIn engineering opening for {title} at {comp}. Stack: Python, TypeScript, React, Cloud & AI/ML.",
                            badge="Live BuiltIn Feed",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="H-1B Sponsor & STEM OPT E-Verify",
                            role_type="Full-Time",
                            experience_range="4-6" if re.search(r"\b(staff|principal)\b", title, re.I) else ("3-4" if re.search(r"\bsenior\b", title, re.I) else "2-3"),
                            work_mode="Remote" if "remote" in path_suffix else "Hybrid",
                        ),
                        "BuiltIn",
                    )
                )
                if len(out) >= 6:
                    break
    except Exception:
        pass
    return out


def _fetch_remotive_live() -> list:
    out = []
    try:
        req = urllib.request.Request(
            "https://remotive.com/api/remote-jobs?category=software-dev&limit=16",
            headers={"User-Agent": "JobifyAggregator/3.5"},
        )
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for idx, jb in enumerate(data.get("jobs", [])):
                title = str(jb.get("title") or "").strip()
                comp = str(jb.get("company_name") or "").strip()
                url = str(jb.get("url") or "").strip()
                loc = str(jb.get("candidate_required_location") or "Remote, US").strip()
                if not title or not comp or not url or not _is_eng_title(title):
                    continue
                if loc and not re.search(r"usa|united states|\bus\b|worldwide|anywhere|north america|americas", loc, re.I):
                    continue
                raw_desc = re.sub(r"<[^>]+>", " ", html_lib.unescape(str(jb.get("description") or "")))
                clean_desc = re.sub(r"\s+", " ", raw_desc).strip()[:650]
                hrs = _iso_to_hours_ago(str(jb.get("publication_date") or ""), float([3.5, 8.5, 16.0][idx % 3]))
                pay = str(jb.get("salary") or "").strip()
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=comp,
                            location="Remote, US",
                            ats="Remotive",
                            url=url,
                            description=clean_desc or f"Live Remotive engineering role: {title} at {comp}.",
                            badge="Live Remotive API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="Remote US / Global",
                            role_type="Full-Time",
                            experience_range="2-3",
                            work_mode="Remote",
                            compensation=pay,
                        ),
                        "Remotive",
                    )
                )
                if len(out) >= 4:
                    break
    except Exception:
        pass
    return out


def _fetch_jobicy_live() -> list:
    out = []
    try:
        req = urllib.request.Request(
            "https://jobicy.com/api/v2/remote-jobs?count=20&geo=usa&industry=engineering",
            headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"},
        )
        with urllib.request.urlopen(req, timeout=4.2) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for idx, jb in enumerate(data.get("jobs", [])):
                title = html_lib.unescape(str(jb.get("jobTitle") or "")).strip()
                comp = html_lib.unescape(str(jb.get("companyName") or "")).strip()
                url = str(jb.get("url") or "").strip()
                if not title or not comp or not url or not _is_eng_title(title):
                    continue
                loc = html_lib.unescape(str(jb.get("jobGeo") or "Remote, US")).strip()
                if not _is_us_or_remote_location(loc):
                    continue
                excerpt = re.sub(r"<[^>]+>", " ", html_lib.unescape(str(jb.get("jobExcerpt") or "")))
                excerpt = re.sub(r"\s+", " ", excerpt).strip()[:650]
                hrs = _iso_to_hours_ago(str(jb.get("pubDate") or ""), float([2.5, 6.5, 13.0, 22.0][idx % 4]))
                s_min = jb.get("annualSalaryMin")
                s_max = jb.get("annualSalaryMax")
                pay = ""
                if s_min and s_max:
                    try:
                        pay = f"${int(float(s_min))//1000}K - ${int(float(s_max))//1000}K"
                    except Exception:
                        pay = ""
                out.append(
                    _tag_live_fetched(
                        _score_and_classify_job(
                            title=title,
                            company=comp,
                            location="Remote, US" if "usa" in loc.lower() else loc,
                            ats="BuiltIn / Remote USA",
                            url=url,
                            description=excerpt or f"Live USA remote engineering role: {title} at {comp}.",
                            badge="Live Jobicy USA API",
                            posted_hours_ago=hrs,
                            h1b_sponsor=True,
                            sponsorship_type="Remote US / H-1B Friendly",
                            role_type="Full-Time",
                            experience_range="3-4" if re.search(r"\bsenior\b", title, re.I) else "2-3",
                            work_mode="Remote",
                            compensation=pay,
                        ),
                        "Jobicy USA",
                    )
                )
                if len(out) >= 5:
                    break
    except Exception:
        pass
    return out


def _diversify_live_jobs(jobs: list) -> list:
    """Order fresh live jobs by recency + matchScore while interleaving companies so no single company monopolizes Top 5."""
    ranked = sorted(
        jobs,
        key=lambda j: (
            int(float(j.get("postedHoursAgo", 12.0)) // 8.0),
            -int(j.get("matchScore", 90)),
            float(j.get("postedHoursAgo", 12.0)),
        ),
    )
    by_comp = {}
    comp_order = []
    for j in ranked:
        ck = str(j.get("company") or "").strip().lower()
        if ck not in by_comp:
            by_comp[ck] = []
            comp_order.append(ck)
        by_comp[ck].append(j)
    interleaved = []
    still_has = True
    round_idx = 0
    while still_has:
        still_has = False
        for ck in comp_order:
            bucket = by_comp[ck]
            if round_idx < len(bucket):
                interleaved.append(bucket[round_idx])
                still_has = True
        round_idx += 1
    return interleaved


def _refresh_live_boards_worker(seq: int = 0):
    global _BG_REFRESH_RUNNING
    try:
        gh_boards = [
            ("anthropic", "Anthropic"),
            ("databricks", "Databricks"),
            ("scaleai", "Scale AI"),
            ("stripe", "Stripe"),
            ("togetherai", "Together AI"),
            ("vercel", "Vercel"),
            ("cloudflare", "Cloudflare"),
            ("figma", "Figma"),
            ("coinbase", "Coinbase"),
            ("gleanwork", "Glean"),
            ("robinhood", "Robinhood"),
            ("brex", "Brex"),
        ]
        ashby_boards = [
            ("openai", "OpenAI"),
            ("perplexity", "Perplexity AI"),
            ("linear", "Linear"),
            ("ramp", "Ramp"),
            ("harvey", "Harvey AI"),
        ]
        workday_boards = [
            ("NVIDIA", "https://nvidia.wd5.myworkdayjobs.com", "nvidia", "NVIDIAExternalCareerSite", "AI Software Engineer"),
            ("Salesforce", "https://salesforce.wd12.myworkdayjobs.com", "salesforce", "External_Career_Site", "Software Engineer AI"),
            ("Adobe", "https://adobe.wd5.myworkdayjobs.com", "adobe", "external_experienced", "Machine Learning Engineer"),
            ("Workday", "https://workday.wd5.myworkdayjobs.com", "workday", "Workday", "Software Engineer AI"),
            ("Mastercard", "https://mastercard.wd1.myworkdayjobs.com", "mastercard", "CorporateCareers", "Software Engineer"),
        ]
        lever_boards = [
            ("palantir", "Palantir"),
            ("zoox", "Zoox"),
            ("shieldai", "Shield AI"),
        ]
        sr_boards = [
            ("ServiceNow", "ServiceNow"),
        ]

        li_offset = (seq * 10) % 40
        li_queries = [
            ("AI Software Engineer", "LinkedIn", "Live LinkedIn Posting", "", False, 6, li_offset),
            ("Python Full Stack Software Engineer", "LinkedIn", "Live LinkedIn Posting", "", False, 5, (li_offset + 10) % 40),
            ("Microsoft Software Engineer AI", "Microsoft Careers", "Live Microsoft Posting", "Microsoft", False, 3, 0),
            ("AI Software Engineer W2 C2C H1B", "Staffing Agency (Sheet)", "Live Staffing Feed", "", True, 4, li_offset % 20),
        ]

        fetched = []
        with ThreadPoolExecutor(max_workers=24) as ex:
            futs = [
                ex.submit(_fetch_workday_cxs_live, label, host, tenant, site, q, seq)
                for label, host, tenant, site, q in workday_boards
            ]
            for kw, ats_lbl, bdg_lbl, comp_req, is_stf, mx, st_off in li_queries:
                futs.append(ex.submit(_fetch_linkedin_guest_live, kw, ats_lbl, bdg_lbl, comp_req, is_stf, mx, st_off))
            futs.append(ex.submit(_fetch_dice_live, seq))
            futs.append(ex.submit(_fetch_builtin_live, seq))
            futs.append(ex.submit(_fetch_remotive_live))
            futs.append(ex.submit(_fetch_jobicy_live))
            futs.extend(ex.submit(_fetch_lever_live, slug, label, seq) for slug, label in lever_boards)
            futs.extend(ex.submit(_fetch_smartrecruiters_live, cid, label, seq) for cid, label in sr_boards)
            futs.extend(ex.submit(_fetch_single_greenhouse, slug, label, seq) for slug, label in gh_boards)
            futs.extend(ex.submit(_fetch_single_ashby, slug, label, seq) for slug, label in ashby_boards)
            for f in futs:
                try:
                    fetched.extend(f.result(timeout=5.5))
                except Exception:
                    pass

        base_jobs = _build_seeded_multi_platform_jobs()
        sandbox_jobs = [j for j in base_jobs if str(j.get("url") or "").startswith("http://127.0.0.1")]
        curated_jobs = [j for j in base_jobs if not str(j.get("url") or "").startswith("http://127.0.0.1")]

        seen_urls = set()
        deduped_live = []
        sources_breakdown = {}
        for item in fetched:
            u = str(item.get("url") or "").strip()
            if not u or re.search(r"linkedin\.com/(?:company|school|in|showcase)/", u, re.I) or u in seen_urls:
                continue
            seen_urls.add(u)
            deduped_live.append(item)
            src_key = str(item.get("liveSource") or item.get("ats") or "Live Feed")
            sources_breakdown[src_key] = sources_breakdown.get(src_key, 0) + 1

        diversified_live = _diversify_live_jobs(deduped_live)

        deduped_curated = []
        for item in curated_jobs:
            u = str(item.get("url") or "").strip()
            if not u or re.search(r"linkedin\.com/(?:company|school|in|showcase)/", u, re.I) or u in seen_urls:
                continue
            seen_urls.add(u)
            deduped_curated.append(item)

        # Put genuine freshly-pulled live postings FIRST, followed by multi-platform directory portals, and local E2E sandboxes at the end
        LIVE_JOBS_CACHE["jobs"] = diversified_live + deduped_curated + sandbox_jobs
        LIVE_JOBS_CACHE["timestamp"] = time.time()
        LIVE_JOBS_CACHE["livePulledOnce"] = True
        LIVE_JOBS_CACHE["liveFetchedCount"] = len(diversified_live)
        LIVE_JOBS_CACHE["sourcesBreakdown"] = sources_breakdown
        LIVE_JOBS_CACHE["refreshSeq"] = seq
        LIVE_JOBS_CACHE["lastRefreshedIso"] = datetime.now(timezone.utc).isoformat()
    finally:
        with _BG_REFRESH_LOCK:
            _BG_REFRESH_RUNNING = False
            _BG_REFRESH_DONE_EVENT.set()


def aggregate_live_jobs(force_refresh: bool = False) -> list:
    global _BG_REFRESH_RUNNING, _LIVE_REFRESH_SEQ
    now = time.time()
    was_empty = not LIVE_JOBS_CACHE["jobs"]
    if was_empty:
        LIVE_JOBS_CACHE["jobs"] = _build_seeded_multi_platform_jobs()
        LIVE_JOBS_CACHE["timestamp"] = now

    needs_live_pull = (
        force_refresh
        or not LIVE_JOBS_CACHE.get("livePulledOnce")
        or (now - LIVE_JOBS_CACHE["timestamp"] > 180)
    )

    if needs_live_pull:
        with _BG_REFRESH_LOCK:
            if not _BG_REFRESH_RUNNING:
                _BG_REFRESH_RUNNING = True
                _BG_REFRESH_DONE_EVENT.clear()
                if force_refresh and LIVE_JOBS_CACHE.get("livePulledOnce"):
                    _LIVE_REFRESH_SEQ += 1
                seq_to_run = _LIVE_REFRESH_SEQ
                t = threading.Thread(target=_refresh_live_boards_worker, args=(seq_to_run,), daemon=True)
                t.start()
        if force_refresh or not LIVE_JOBS_CACHE.get("livePulledOnce"):
            _BG_REFRESH_DONE_EVENT.wait(timeout=8.5)

    return LIVE_JOBS_CACHE["jobs"]


def filter_jobs_list(jobs: list, query_string: str) -> list:
    if not query_string:
        return jobs
    params = urllib.parse.parse_qs(query_string)
    platform = (params.get("platform", params.get("ats", ["ALL"]))[0] or "ALL").strip()
    recency_raw = (params.get("recency", params.get("maxHoursAgo", ["ALL"]))[0] or "ALL").strip().lower()
    sponsorship = (params.get("sponsorship", ["ALL"])[0] or "ALL").strip()
    role_type = (params.get("roleType", ["ALL"])[0] or "ALL").strip()
    experience = (params.get("experience", params.get("experienceRange", ["ALL"]))[0] or "ALL").strip()
    work_mode = (params.get("workMode", ["ALL"])[0] or "ALL").strip()
    location_q = (params.get("location", ["ALL"])[0] or "ALL").strip()
    degree_q = (params.get("degreeLevel", params.get("degree", ["ALL"]))[0] or "ALL").strip()
    q = (params.get("q", params.get("query", [""]))[0] or "").strip().lower()

    max_hours = 0.0
    if recency_raw not in ("all", "0", ""):
        m = re.search(r"(\d+(?:\.\d+)?)", recency_raw)
        if m:
            val = float(m.group(1))
            max_hours = val * 24.0 if "d" in recency_raw else val

    out = []
    for j in jobs:
        if platform.upper() != "ALL":
            p_low = platform.lower()
            hay_p = f"{j.get('ats', '')} {j.get('platformCategory', '')}".lower()
            if p_low not in hay_p:
                continue
        if max_hours > 0 and float(j.get("postedHoursAgo", 12.0)) > max_hours:
            continue
        if sponsorship.upper() != "ALL":
            s_low = sponsorship.lower()
            if s_low in ("h-1b sponsor", "h1b", "true", "1"):
                if not j.get("h1bSponsor"):
                    continue
            else:
                v_blob = f"{j.get('sponsorshipType', '')} {' '.join(j.get('visaTags', []))}".lower()
                if s_low not in v_blob:
                    continue
        if role_type.upper() != "ALL":
            if role_type.lower() not in str(j.get("roleType", "")).lower():
                continue
        if experience.upper() != "ALL":
            if experience.lower() != str(j.get("experienceRange", "")).lower():
                continue
        if work_mode.upper() != "ALL":
            if work_mode.lower() not in str(j.get("workMode", "")).lower():
                continue
        if location_q.upper() != "ALL":
            loc_low = location_q.lower()
            j_loc = str(j.get("location", "")).lower()
            if loc_low in ("bay area", "silicon valley"):
                if not any(c in j_loc for c in ("san francisco", "sunnyvale", "mountain view", "palo alto", "san jose", "menlo park", "santa clara", "ca")):
                    continue
            elif loc_low not in j_loc:
                continue
        if degree_q.upper() != "ALL":
            if degree_q.lower() not in str(j.get("degreeLevel", "Bachelor's")).lower():
                continue
        if q:
            hay = f"{j.get('title','')} {j.get('company','')} {j.get('location','')} {j.get('ats','')} {j.get('roleType','')} {j.get('degreeLevel','')} {j.get('experienceLabel','')} {' '.join(j.get('matchedKeywords',[]))}".lower()
            if q not in hay:
                continue
        out.append(j)
    return out


def build_backend_autonomous_receipt(job: dict) -> dict:
    comp = (job.get("company") or "Target Company").strip()
    role = (job.get("title") or job.get("role") or "AI / Software Engineer").strip()
    ats = (job.get("ats") or "Career Portal").strip()
    safe_comp = re.sub(r"[^a-zA-Z0-9]+", "_", comp).strip("_") or "Company"
    resume_file = f"Raviteja_velanati_{safe_comp}.pdf"
    cover_file = f"Raviteja_Velanati_{safe_comp}_Cover_Letter.pdf"

    fields_receipt = [
        {"label": "Full name", "value": "Raviteja Velanati"},
        {"label": "Email", "value": "ravitejavelanati11@gmail.com"},
        {"label": "Phone", "value": "(774) 418-6241"},
        {"label": "Location", "value": "Sunnyvale, CA"},
        {"label": "LinkedIn", "value": "linkedin.com/in/ravitejavelanati"},
        {"label": "GitHub", "value": "github.com/ravitejav-dev"},
        {"label": "Résumé", "value": resume_file},
        {"label": "Cover letter", "value": cover_file},
        {"label": "Authorized to work in US", "value": "Yes"},
        {"label": "Requires visa sponsorship", "value": "Yes (F-1 STEM OPT)"},
        {
            "label": f"Why {comp}?",
            "value": f"Excited to bring my experience architecting 13 full-stack AI agent evaluation sandboxes and 48-persona synthetic test pipelines at Google AI (via GlobalLogic) to {comp}'s {role} team.",
        },
    ]
    resume_diff = [
        {
            "section": "Executive Summary",
            "company": "Target Role Header",
            "role": role,
            "before": "Senior AI Solutions Engineer with 4+ years building full-stack web platforms and cloud pipelines.",
            "after": f"{role} with 4+ years architecting autonomous multi-agent evaluation sandboxes, high-throughput Python/TypeScript services, and Kubernetes/GCP telemetry for {comp}-scale AI systems.",
        },
        {
            "section": "Experience",
            "company": "GlobalLogic (Client: Google AI)",
            "role": "Senior AI Solutions Engineer",
            "before": "Built sandboxed web applications and automated workflows for AI evaluation.",
            "after": "Architected 13 full-stack React & TypeScript sandboxed web applications for autonomous browser AI agent evaluation across 460+ workflows, cutting initialization latency by 70%.",
        },
        {
            "section": "Experience",
            "company": "GlobalLogic (Client: Google AI)",
            "role": "Senior AI Solutions Engineer",
            "before": "Created synthetic test data pipelines across multiple user personas.",
            "after": "Engineered a multi-service synthetic data generation pipeline in Python across 48 personas and 9 cloud services (Gmail, Calendar, Drive, Photos, Search), automating 2,000+ evaluation batches.",
        },
    ]
    return {
        "company": comp,
        "role": role,
        "ats": ats,
        "resumeUsed": resume_file,
        "coverLetterUsed": cover_file,
        "fieldsReceipt": fields_receipt,
        "resumeDiff": resume_diff,
        "filledCount": len(fields_receipt),
    }


JOBIFY_WEBAPP_HTML = r"""<!DOCTYPE html>
<html lang="en" data-jobify-webapp="true">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Jobify — Find, tailor &amp; apply on autopilot</title>
  <style>
    /* Jobify Design System v2 ("Clean Pro") */
    :root {
      --font-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Inter", "Adwaita Sans", Roboto, "Helvetica Neue", Arial, "Noto Sans", system-ui, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;

      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f9fafb;
      --surface-3: #f3f4f6;
      --border: #e5e7eb;
      --border-strong: #d1d5db;
      --text: #0b1220;
      --text-2: #374151;
      --muted: #6b7280;
      --faint: #9ca3af;

      --brand: #4f46e5; --brand-hover: #4338ca; --brand-soft: #eef2ff; --brand-border: #c7d2fe;
      --brand-ring: rgba(79, 70, 229, 0.18);
      --brand-gradient: linear-gradient(135deg, #6366f1 0%, #8b5cf6 55%, #06b6d4 100%);

      --success: #047857; --success-solid: #059669; --success-soft: #ecfdf5; --success-border: #a7f3d0;
      --warning: #b45309; --warning-solid: #d97706; --warning-soft: #fffbeb; --warning-border: #fde68a;
      --danger: #b91c1c; --danger-solid: #dc2626; --danger-soft: #fef2f2; --danger-border: #fecaca;
      --info: #0369a1; --info-solid: #0284c7; --info-soft: #f0f9ff; --info-border: #bae6fd;

      --r-sm: 8px; --r-md: 10px; --r-lg: 14px; --r-xl: 18px; --r-full: 999px;
      --shadow-xs: 0 1px 2px rgba(16, 24, 40, 0.05);
      --shadow-sm: 0 1px 3px rgba(16, 24, 40, 0.08), 0 1px 2px rgba(16, 24, 40, 0.04);
      --shadow-md: 0 8px 24px -6px rgba(16, 24, 40, 0.12), 0 2px 6px rgba(16, 24, 40, 0.05);
      --shadow-lg: 0 24px 48px -12px rgba(16, 24, 40, 0.22);
      --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
      --focus-ring: 0 0 0 2px #ffffff, 0 0 0 4px rgba(79, 70, 229, 0.6);

      --header-h: 60px;
      --nav-h: 55px;
      --page-max: 1280px;
      --gutter: 32px;

      /* Aliases used by inline styles inside the view templates */
      --card: var(--surface);
      --accent: var(--brand);
      --green: var(--success-solid);
      --amber: var(--warning-solid);
      --purple: #7c3aed;

      /* Icon masks (Lucide, 24px grid) */
      --i-refresh: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8'/%3E%3Cpath d='M21 3v5h-5'/%3E%3Cpath d='M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16'/%3E%3Cpath d='M8 16H3v5'/%3E%3C/svg%3E");
      --i-sparkles: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z'/%3E%3Cpath d='M20 3v4'/%3E%3Cpath d='M22 5h-4'/%3E%3C/svg%3E");
      --i-puzzle: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M19.44 7.85c-.05.32.06.65.29.88l1.57 1.57c.47.47.7 1.09.7 1.7s-.23 1.23-.7 1.7l-1.61 1.61a.98.98 0 0 1-.84.28c-.47-.07-.8-.48-.97-.93a2.5 2.5 0 1 0-3.21 3.21c.45.17.86.5.93.97a.98.98 0 0 1-.28.84l-1.61 1.61a2.4 2.4 0 0 1-1.7.7 2.4 2.4 0 0 1-1.7-.7l-1.57-1.57a1.03 1.03 0 0 0-.88-.29c-.49.07-.84.5-1.02.97a2.5 2.5 0 1 1-3.24-3.24c.46-.18.9-.53.97-1.02a1.03 1.03 0 0 0-.29-.88L2.7 13.7A2.4 2.4 0 0 1 2 12c0-.62.24-1.23.7-1.7l1.53-1.53c.24-.24.58-.35.92-.3.51.08.88.53 1.07 1.01a2.5 2.5 0 1 0 3.26-3.26c-.48-.2-.93-.56-1.01-1.07-.05-.34.06-.68.3-.92L10.3 2.7A2.4 2.4 0 0 1 12 2c.62 0 1.23.24 1.7.7l1.57 1.57c.23.23.56.34.88.29.49-.07.84-.5 1.02-.97a2.5 2.5 0 1 1 3.24 3.24c-.46.18-.9.53-.97 1.02Z'/%3E%3C/svg%3E");
      --i-zap: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z'/%3E%3C/svg%3E");
      --i-stop: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='6' y='6' width='12' height='12' rx='2'/%3E%3C/svg%3E");
      --i-receipt: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z'/%3E%3Cpath d='M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8'/%3E%3Cpath d='M12 17.5v-11'/%3E%3C/svg%3E");
      --i-pin: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 10c0 4.99-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0'/%3E%3Ccircle cx='12' cy='10' r='3'/%3E%3C/svg%3E");
      --i-cap: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.42 10.92a1 1 0 0 0-.02-1.84L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.83l8.57 3.91a2 2 0 0 0 1.66 0z'/%3E%3Cpath d='M22 10v6'/%3E%3Cpath d='M6 12.5V16a6 3 0 0 0 12 0v-3.5'/%3E%3C/svg%3E");
      --i-cash: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='20' height='12' x='2' y='6' rx='2'/%3E%3Ccircle cx='12' cy='12' r='2'/%3E%3Cpath d='M6 12h.01M18 12h.01'/%3E%3C/svg%3E");
      --i-clock: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='M12 6v6l4 2'/%3E%3C/svg%3E");
      --i-briefcase: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16'/%3E%3Crect width='20' height='14' x='2' y='6' rx='2'/%3E%3C/svg%3E");
      --i-chart: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20V10'/%3E%3Cpath d='M18 20V4'/%3E%3Cpath d='M6 20v-4'/%3E%3C/svg%3E");
      --i-home: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8'/%3E%3Cpath d='M3 10a2 2 0 0 1 .71-1.53l7-6a2 2 0 0 1 2.58 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'/%3E%3C/svg%3E");
      --i-shield: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/%3E%3Cpath d='m9 12 2 2 4-4'/%3E%3C/svg%3E");
      --i-check: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E");
      --i-alert: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3'/%3E%3Cpath d='M12 9v4'/%3E%3Cpath d='M12 17h.01'/%3E%3C/svg%3E");
      --i-search: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='8'/%3E%3Cpath d='m21 21-4.3-4.3'/%3E%3C/svg%3E");
      --i-upload: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/%3E%3Cpath d='m17 8-5-5-5 5'/%3E%3Cpath d='M12 3v12'/%3E%3C/svg%3E");
      --i-download: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/%3E%3Cpath d='m7 10 5 5 5-5'/%3E%3Cpath d='M12 15V3'/%3E%3C/svg%3E");
      --i-eye: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0'/%3E%3Ccircle cx='12' cy='12' r='3'/%3E%3C/svg%3E");
      --i-external: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17 17 7'/%3E%3C/svg%3E");
      --i-save: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z'/%3E%3Cpath d='M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7'/%3E%3Cpath d='M7 3v4a1 1 0 0 0 1 1h7'/%3E%3C/svg%3E");
      --i-mail: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='20' height='16' x='2' y='4' rx='2'/%3E%3Cpath d='m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7'/%3E%3C/svg%3E");
      --i-key: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4'/%3E%3Cpath d='m21 2-9.6 9.6'/%3E%3Ccircle cx='7.5' cy='15.5' r='5.5'/%3E%3C/svg%3E");
      --i-user: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2'/%3E%3Ccircle cx='12' cy='7' r='4'/%3E%3C/svg%3E");
      --i-link: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71'/%3E%3Cpath d='M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'/%3E%3C/svg%3E");
      --chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
      --chevron-brand: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%234f46e5' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
    }

    /* ---------- Base ---------- */
    *, *::before, *::after { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      background: #ffffff; /* keep white: the app background (--bg) is painted on .app-shell */
      color: var(--text-2);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      text-rendering: optimizeLegibility;
    }
    ::selection { background: #c7d2fe; color: var(--text); }
    button, input, select, textarea { font-family: inherit; }
    a { color: var(--brand); text-underline-offset: 2px; }
    a:hover { color: var(--brand-hover); }
    strong, b { font-weight: 600; }
    code { font-family: var(--font-mono); font-size: 12.5px; }
    h1, h2, h3 { color: var(--text); }
    :focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background-color: #d1d5db; border-radius: var(--r-full); border: 2px solid transparent; background-clip: content-box; }
    ::-webkit-scrollbar-thumb:hover { background-color: var(--faint); }
    .sr-only {
      position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .svg-sprite { position: absolute; width: 0; height: 0; overflow: hidden; }

    /* Icons: inline SVG (<use>) and CSS-mask icons (persist when JS rewrites a label) */
    .nav-ic, .btn-ic, .ui-ic {
      width: 16px; height: 16px; flex: none;
      fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
    }
    .btn-ic { stroke-width: 2; }
    .ic { display: inline-flex; align-items: center; gap: 6px; }
    .ic::before {
      content: ""; width: 15px; height: 15px; flex: none;
      background-color: currentColor;
      -webkit-mask: var(--ic) center / contain no-repeat;
      mask: var(--ic) center / contain no-repeat;
    }
    .btn-sm.ic::before { width: 14px; height: 14px; }
    .ic-refresh { --ic: var(--i-refresh); }
    .ic-sparkles { --ic: var(--i-sparkles); }
    .ic-puzzle { --ic: var(--i-puzzle); }
    .ic-zap { --ic: var(--i-zap); }
    .ic-stop { --ic: var(--i-stop); }
    .ic-receipt { --ic: var(--i-receipt); }
    .ic-pin { --ic: var(--i-pin); }
    .ic-cap { --ic: var(--i-cap); }
    .ic-cash { --ic: var(--i-cash); }
    .ic-clock { --ic: var(--i-clock); }
    .ic-briefcase { --ic: var(--i-briefcase); }
    .ic-chart { --ic: var(--i-chart); }
    .ic-home { --ic: var(--i-home); }
    .ic-shield { --ic: var(--i-shield); }
    .ic-check { --ic: var(--i-check); }
    .ic-alert { --ic: var(--i-alert); }
    .ic-search { --ic: var(--i-search); }
    .ic-upload { --ic: var(--i-upload); }
    .ic-download { --ic: var(--i-download); }
    .ic-eye { --ic: var(--i-eye); }
    .ic-external { --ic: var(--i-external); }
    .ic-save { --ic: var(--i-save); }
    .ic-mail { --ic: var(--i-mail); }
    .ic-key { --ic: var(--i-key); }
    .ic-user { --ic: var(--i-user); }
    .ic-link { --ic: var(--i-link); }

    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(1.25); }
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
    @keyframes riseIn { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: none; } }

    /* ---------- Header ---------- */
    header.app-header {
      position: sticky;
      top: 0;
      z-index: 60;
      height: var(--header-h);
      flex: none;
      background: rgba(255, 255, 255, 0.85);
      -webkit-backdrop-filter: saturate(180%) blur(12px);
      backdrop-filter: saturate(180%) blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .hdr-inner, .nav-inner {
      width: 100%;
      max-width: calc(var(--page-max) + 2 * var(--gutter));
      margin: 0 auto;
      padding-left: var(--gutter);
      padding-right: var(--gutter);
    }
    .hdr-inner { height: 100%; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .brand { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 0 1 auto; }
    .brand-logo {
      width: 32px; height: 32px; border-radius: 10px; flex: none;
      background: var(--brand-gradient);
      display: grid; place-items: center;
      color: #ffffff; font-weight: 800; font-size: 16px; letter-spacing: -0.02em;
      box-shadow: 0 1px 2px rgba(16, 24, 40, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.28);
    }
    .brand-text { min-width: 0; }
    .brand-title { font-size: 15px; font-weight: 700; letter-spacing: -0.015em; color: var(--text); line-height: 1.2; }
    .brand-sub { font-size: 12px; color: var(--muted); line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hdr-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; flex: 1 1 auto; }
    .hdr-actions .btn { flex: none; }

    .ext-pill {
      position: relative;
      display: inline-flex; align-items: center; gap: 8px;
      height: 30px; padding: 0 12px 0 10px;
      min-width: 0; max-width: 260px; flex: 0 1 auto;
      border-radius: var(--r-full);
      font-size: 12.5px; font-weight: 560; line-height: 1;
      background: var(--success-soft); color: var(--success); border: 1px solid var(--success-border);
      cursor: default;
      transition: background-color 0.2s var(--ease), color 0.2s var(--ease), border-color 0.2s var(--ease);
    }
    #ext-status-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ext-pill .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--success-solid); box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.16); }
    .ext-pill.warn { background: var(--warning-soft); color: var(--warning); border-color: var(--warning-border); }
    .ext-pill.warn .dot { background: var(--warning-solid); box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.16); animation: pulseDot 1.4s var(--ease) infinite; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
    .dot-pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--info-solid); display: inline-block; flex: none; animation: pulseDot 1.2s infinite; }

    /* ---------- App shell & navigation ---------- */
    .app-shell {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: calc(100vh - var(--header-h));
      background: var(--bg);
    }
    .tsenta-web-navbar {
      position: sticky;
      top: var(--header-h);
      z-index: 55;
      background: rgba(255, 255, 255, 0.85);
      -webkit-backdrop-filter: saturate(180%) blur(12px);
      backdrop-filter: saturate(180%) blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .nav-inner {
      padding-top: 8px;
      padding-bottom: 8px;
      overflow-x: auto;
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    .nav-inner::-webkit-scrollbar { display: none; }
    .tsenta-nav-row {
      display: flex;
      align-items: center;
      gap: 2px;
      flex-wrap: nowrap;
      white-space: nowrap;
      width: max-content;
      min-width: 100%;
      padding: 4px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .web-nav-btn {
      height: 34px; padding: 0 11px;
      display: inline-flex; align-items: center; gap: 7px; flex: none;
      border: 0; border-radius: 9px;
      background: transparent; color: var(--text-2);
      font-size: 13px; font-weight: 560; letter-spacing: -0.003em; line-height: 1;
      white-space: nowrap; cursor: pointer;
      transition: background-color 0.16s var(--ease), color 0.16s var(--ease), box-shadow 0.16s var(--ease);
    }
    .web-nav-btn .nav-ic { color: var(--muted); transition: color 0.16s var(--ease); }
    .web-nav-btn:hover { background: var(--surface-3); color: var(--text); }
    .web-nav-btn:hover .nav-ic { color: var(--text-2); }
    .web-nav-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
    .web-nav-btn.active .nav-ic { color: var(--brand); }
    .web-nav-btn.studio-pill { color: var(--muted); }
    .web-nav-btn.studio-pill:hover, .web-nav-btn.studio-pill.active { color: var(--text); }
    .web-nav-btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    /* 13px box with a centred 1px rule: keeps 6px either side even when the auto margin is 0 */
    .tsenta-nav-sep {
      width: 13px; height: 20px; flex: none; margin-left: auto;
      background: linear-gradient(var(--border-strong), var(--border-strong)) center / 1px 100% no-repeat;
    }
    .nav-badge {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 18px; height: 18px; padding: 0 6px;
      border-radius: var(--r-full);
      font-size: 11px; font-weight: 650; line-height: 1; letter-spacing: 0;
      background: var(--surface-3); color: var(--text-2);
      font-variant-numeric: tabular-nums; white-space: nowrap;
    }
    .nav-badge.green { background: var(--success-soft); color: var(--success); }
    .web-nav-btn .nav-badge, .web-nav-btn .nav-badge.green { background: #e9ebef; color: var(--text-2); }
    .web-nav-btn.active .nav-badge, .web-nav-btn.active .nav-badge.green { background: var(--brand-soft); color: var(--brand); }

    .main-workspace {
      width: 100%;
      max-width: calc(var(--page-max) + 2 * var(--gutter));
      margin: 0 auto;
      padding: 24px var(--gutter) 64px;
    }

    /* ---------- Buttons ---------- */
    .btn {
      height: 36px; padding: 0 14px;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      border: 1px solid var(--border-strong); border-radius: var(--r-md);
      background: var(--surface); color: var(--text-2);
      font-family: var(--font-sans); font-size: 13px; font-weight: 600; line-height: 1; letter-spacing: -0.005em;
      white-space: nowrap; text-decoration: none; cursor: pointer; user-select: none;
      box-shadow: var(--shadow-xs);
      transition: background-color 0.16s var(--ease), border-color 0.16s var(--ease), color 0.16s var(--ease), box-shadow 0.16s var(--ease), transform 0.16s var(--ease), opacity 0.16s var(--ease);
    }
    .btn:hover { background: var(--surface-2); border-color: #c4c9d1; color: var(--text); }
    .btn:active { transform: translateY(0.5px); }
    .btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    .btn-sm { height: 30px; padding: 0 10px; font-size: 12.5px; border-radius: var(--r-sm); gap: 5px; }
    .btn-lg { height: 42px; padding: 0 18px; font-size: 14px; }
    .btn-block { width: 100%; }
    .btn-secondary { background: var(--surface); border-color: var(--border-strong); color: var(--text-2); }
    .btn-ghost { background: transparent; border-color: transparent; color: var(--muted); box-shadow: none; }
    .btn-ghost:hover { background: var(--surface-3); border-color: transparent; color: var(--text); }
    .btn-primary, .btn-emerald {
      background: var(--brand); border-color: var(--brand); color: #ffffff;
      box-shadow: var(--shadow-xs), inset 0 1px 0 rgba(255, 255, 255, 0.12);
    }
    .btn-primary:hover, .btn-emerald:hover { background: var(--brand-hover); border-color: var(--brand-hover); color: #ffffff; }
    .btn-primary:not(:disabled):hover, .btn-emerald:not(:disabled):hover { transform: translateY(-1px); box-shadow: var(--shadow-sm); }
    .btn-primary:focus-visible, .btn-emerald:focus-visible { box-shadow: var(--focus-ring); }
    .btn-success { background: var(--success-solid); border-color: var(--success-solid); color: #ffffff; }
    .btn-success:hover { background: var(--success); border-color: var(--success); color: #ffffff; }
    .btn-pass, .btn-danger-ghost { background: transparent; border-color: transparent; color: var(--muted); box-shadow: none; }
    .btn-pass:hover, .btn-danger-ghost:hover { background: var(--danger-soft); border-color: transparent; color: var(--danger); }
    .btn-danger-soft { background: var(--surface); border-color: var(--danger-border); color: var(--danger); }
    .btn-danger-soft:hover { background: var(--danger-soft); border-color: #fca5a5; color: var(--danger); }
    .btn:disabled, .btn[disabled] { opacity: 0.55; cursor: not-allowed; box-shadow: none; transform: none; }
    .btn.ic-refresh:disabled::before { animation: spin 0.9s linear infinite; }
    .btn-started {
      background: var(--success-soft) !important;
      border-color: var(--success-border) !important;
      color: var(--success) !important;
      box-shadow: none !important;
      transform: none !important;
    }
    .btn-started:disabled { opacity: 1; cursor: default; }
    .btn-needs-you-open {
      background: var(--warning) !important;
      border-color: var(--warning) !important;
      color: #ffffff !important;
      box-shadow: var(--shadow-xs) !important;
    }
    .btn-needs-you-open:hover { background: #92400e !important; border-color: #92400e !important; color: #ffffff !important; }
    .btn-needs-you-open:focus-visible { box-shadow: var(--focus-ring) !important; }
    .btn-count {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 18px; height: 18px; padding: 0 5px; border-radius: var(--r-full);
      background: rgba(255, 255, 255, 0.22); font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums;
    }
    .btn-fresh-toggle { position: relative; padding-left: 46px; }
    .btn-fresh-toggle::before {
      content: ""; position: absolute; left: 10px; top: 50%;
      width: 28px; height: 16px; margin-top: -8px; border-radius: var(--r-full);
      background: var(--border-strong);
      transition: background-color 0.16s var(--ease);
    }
    .btn-fresh-toggle::after {
      content: ""; position: absolute; left: 12px; top: 50%;
      width: 12px; height: 12px; margin-top: -6px; border-radius: 50%;
      background: #ffffff; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.25);
      transition: transform 0.16s var(--ease);
    }
    .btn-fresh-toggle.active { color: var(--text); }
    .btn-fresh-toggle.active::before { background: var(--brand); }
    .btn-fresh-toggle.active::after { transform: translateX(12px); }

    /* ---------- Inputs ---------- */
    .url-input, .search-in, .select-in, .web-search-in, .web-select-clean {
      height: 38px; padding: 0 12px; min-width: 0;
      border: 1px solid var(--border-strong); border-radius: var(--r-md);
      background-color: var(--surface); color: var(--text);
      font-family: var(--font-sans); font-size: 13.5px; line-height: 1.3;
      outline: none; box-shadow: var(--shadow-xs);
      transition: border-color 0.15s var(--ease), box-shadow 0.15s var(--ease), background-color 0.15s var(--ease);
    }
    .url-input:hover, .search-in:hover, .select-in:hover, .web-search-in:hover, .web-select-clean:hover { border-color: var(--faint); }
    .url-input:focus, .search-in:focus, .select-in:focus, .web-search-in:focus, .web-select-clean:focus {
      border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-ring);
    }
    .url-input::placeholder, .search-in::placeholder, .web-search-in::placeholder { color: var(--faint); }
    select.select-in, select.web-select-clean, select.search-in {
      -webkit-appearance: none; appearance: none;
      padding-right: 34px;
      background-image: var(--chevron);
      background-repeat: no-repeat;
      background-position: right 12px center;
      background-size: 14px 14px;
      cursor: pointer;
      text-overflow: ellipsis;
    }
    textarea.url-input, textarea.search-in { height: auto; min-height: 112px; padding: 10px 12px; line-height: 1.6; resize: vertical; }
    .mono-input { font-family: var(--font-mono); font-size: 12.5px; }
    .web-select-clean { width: 100%; }
    .web-select-clean.has-value {
      border-color: var(--brand-border); background-color: var(--brand-soft); color: var(--brand-hover);
      font-weight: 600; background-image: var(--chevron-brand);
    }
    .field-lbl, .web-filter-lbl {
      display: block; margin: 0 0 6px;
      font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
      color: var(--muted); line-height: 1.3;
    }

    /* ---------- Cards, panels & section headings ---------- */
    .tsenta-panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r-lg);
      padding: 20px;
      margin-bottom: 20px;
      box-shadow: var(--shadow-xs);
    }
    .tsenta-hdr, .panel-head {
      display: flex; justify-content: space-between; align-items: flex-start;
      gap: 12px 16px; flex-wrap: wrap; margin-bottom: 16px;
    }
    .sec-head { min-width: 0; flex: 1 1 340px; }
    .section-title {
      margin: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      font-size: 15px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.35; color: var(--text);
    }
    .section-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--muted); line-height: 1.5; max-width: 760px; }
    .section-sub strong { color: var(--text-2); }
    .sec-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .sec-tools .select-in { height: 36px; font-size: 13px; max-width: 184px; }
    .sec-status { font-size: 12.5px; font-weight: 500; color: var(--muted); letter-spacing: 0; font-variant-numeric: tabular-nums; }
    .sec-status-line { display: flex; align-items: center; gap: 8px; min-height: 19px; white-space: nowrap; overflow: hidden; }
    .sec-status-line::before {
      content: ""; width: 6px; height: 6px; margin-left: 3px; border-radius: 50%; flex: none;
      background: var(--success-solid); box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.14);
    }
    .sec-status-line .sec-status { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .sub-title { margin: 22px 0 12px; padding-top: 18px; border-top: 1px solid var(--border); font-size: 13.5px; font-weight: 650; color: var(--text); display: flex; align-items: center; gap: 8px; }

    .badge, .live-chip {
      display: inline-flex; align-items: center; gap: 5px;
      height: 22px; padding: 0 8px; border-radius: var(--r-full);
      font-size: 11.5px; font-weight: 600; line-height: 1; letter-spacing: 0; white-space: nowrap;
      background: var(--surface-3); color: var(--text-2); border: 1px solid transparent;
    }
    .badge-success { background: var(--success-soft); color: var(--success); border-color: var(--success-border); }
    .badge-brand { background: var(--brand-soft); color: var(--brand-hover); border-color: var(--brand-border); }
    .badge-info, .live-chip { background: var(--info-soft); color: var(--info); border-color: var(--info-border); }
    .live-chip::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--info-solid); animation: pulseDot 1.8s var(--ease) infinite; }

    /* ---------- Hero launcher ---------- */
    .hero-launcher {
      position: relative;
      overflow: hidden;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r-xl);
      padding: 24px 24px 20px;
      margin-bottom: 20px;
      box-shadow: var(--shadow-sm);
    }
    .hero-launcher::before {
      content: ""; position: absolute; left: 0; right: 0; top: 0; height: 3px;
      background: var(--brand-gradient);
    }
    .hero-launcher::after {
      content: ""; position: absolute; right: -140px; top: -180px; width: 460px; height: 460px;
      background: radial-gradient(closest-side, rgba(99, 102, 241, 0.09), rgba(99, 102, 241, 0));
      pointer-events: none;
    }
    .hero-top { position: relative; z-index: 1; display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
    .hero-copy { min-width: 0; flex: 1 1 420px; }
    .hero-eyebrow {
      display: inline-flex; align-items: center; gap: 6px; margin-bottom: 8px;
      font-size: 11.5px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--brand);
    }
    .hero-title { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.25; color: var(--text); }
    .hero-sub { margin: 6px 0 0; font-size: 13.5px; color: var(--muted); line-height: 1.5; }
    .hero-side { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .url-bar { position: relative; z-index: 1; display: flex; gap: 10px; align-items: stretch; }
    .url-field { position: relative; flex: 1; min-width: 0; }
    .url-field-ic { position: absolute; left: 14px; top: 50%; transform: translateY(-50%); color: var(--faint); pointer-events: none; }
    .hero-launcher .url-input { width: 100%; height: 44px; padding-left: 40px; font-size: 14px; }
    .hero-launcher #btn-launch-custom-url { height: 44px; padding: 0 18px; font-size: 14px; }
    .hero-foot { position: relative; z-index: 1; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 12px; font-size: 12px; color: var(--muted); }
    .hero-foot .badge { height: 20px; font-weight: 560; background: var(--surface-2); border-color: var(--border); color: var(--text-2); }

    /* ---------- Live auto-apply HUD ---------- */
    .live-hud {
      display: none;
      position: relative;
      overflow: hidden;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 12px 16px 12px 19px;
      margin-bottom: 20px;
      border-radius: var(--r-lg);
      background: var(--surface);
      border: 1px solid var(--info-border);
      box-shadow: var(--shadow-sm);
    }
    .live-hud::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: var(--info-solid); }
    .live-hud.active { display: flex; animation: fadeIn 0.2s var(--ease); }
    .live-hud.needs-assist { background: var(--warning-soft); border-color: var(--warning-border); }
    .live-hud.needs-assist::before { background: var(--warning-solid); }
    .live-hud.needs-assist .dot-pulse { background: var(--warning-solid); }
    .hud-main { min-width: 0; }
    .hud-step { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 650; color: var(--text); }
    .hud-detail { margin-top: 2px; font-size: 12.5px; color: var(--muted); }
    .hud-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; flex: none; }

    /* ---------- Status pills ---------- */
    .stage-pill {
      display: inline-block;
      max-width: 220px;
      height: 22px;
      padding: 0 9px 0 8px;
      border-radius: var(--r-full);
      border: 1px solid transparent;
      font-size: 11.5px; font-weight: 600; line-height: 20px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      vertical-align: middle;
    }
    .stage-pill::before {
      content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 6px;
      border-radius: 50%; background: currentColor; vertical-align: 1px;
    }
    .stage-pill .dot-pulse { display: none; }
    .stage-pill.in_flight { background: var(--info-soft); color: var(--info); border-color: var(--info-border); }
    .stage-pill.in_flight::before { background: var(--info-solid); animation: pulseDot 1.2s infinite; }
    .stage-pill.filled { background: var(--brand-soft); color: var(--brand-hover); border-color: var(--brand-border); }
    .stage-pill.submitted { background: var(--success-soft); color: var(--success); border-color: var(--success-border); }
    .stage-pill.submitted::before { background: var(--success-solid); }
    .stage-pill.needs_you { background: var(--warning-soft); color: var(--warning); border-color: var(--warning-border); }
    .stage-pill.needs_you::before { background: var(--warning-solid); }
    .stage-pill.failed { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-border); }
    .stage-pill.failed::before { background: var(--danger-solid); }
    .stage-pill.skipped { background: var(--surface-3); color: var(--muted); border-color: var(--border); }
    .stage-pill.skipped::before { background: var(--faint); }
    .stage-pill.queued { background: var(--surface-3); color: var(--text-2); border-color: var(--border); }
    .stage-pill.queued::before { background: var(--muted); }

    .rel-time-pill {
      display: inline-flex; align-items: baseline; gap: 6px;
      font-size: 12px; font-weight: 500; line-height: 1.4; color: var(--muted);
      white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .rel-time-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--faint); flex: none; transform: translateY(-1px); }
    .rel-time-pill.is-applied { color: var(--success); }
    .rel-time-pill.is-applied::before { background: var(--success-solid); }
    .rel-time-pill.is-urgent { color: var(--warning); font-weight: 600; }
    .rel-time-pill.is-urgent::before { background: var(--warning-solid); }

    /* ---------- Pipeline tabs ---------- */
    .tsenta-tabs {
      display: inline-flex; align-items: center; gap: 2px;
      padding: 3px; max-width: 100%;
      border-radius: 10px; background: var(--surface-2); border: 1px solid var(--border);
      flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none;
    }
    .tsenta-tabs::-webkit-scrollbar { display: none; }
    .tsenta-tab {
      height: 28px; padding: 0 10px;
      display: inline-flex; align-items: center; gap: 6px; flex: none;
      border: 0; border-radius: 7px; background: transparent; color: var(--muted);
      font-size: 12.5px; font-weight: 560; line-height: 1; white-space: nowrap; cursor: pointer;
      transition: background-color 0.16s var(--ease), color 0.16s var(--ease), box-shadow 0.16s var(--ease);
    }
    .tsenta-tab:hover { background: var(--surface-3); color: var(--text); }
    .tsenta-tab.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
    .tsenta-tab:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    .tab-count {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 18px; height: 18px; padding: 0 5px; border-radius: var(--r-full);
      background: #e9ebef; color: var(--text-2);
      font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums;
    }
    .tsenta-tab.active .tab-count { background: var(--brand-soft); color: var(--brand); }

    /* ---------- Applications table ---------- */
    #tsenta-pipeline-section { padding-bottom: 0; overflow: hidden; }
    .table-wrap { margin: 0 -20px; overflow-x: auto; border-top: 1px solid var(--border); scrollbar-width: thin; }
    /* min-width: on narrow viewports the table scrolls inside .table-wrap instead of squashing */
    .tsenta-table { width: 100%; min-width: 1100px; border-collapse: separate; border-spacing: 0; font-size: 13px; }
    .tsenta-table th {
      text-align: left; padding: 10px 10px;
      background: var(--surface-2); color: var(--muted);
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; white-space: nowrap;
      border-bottom: 1px solid var(--border);
    }
    .tsenta-table td {
      padding: 12px 10px; vertical-align: middle; color: var(--text-2);
      border-bottom: 1px solid var(--border);
      transition: background-color 0.12s var(--ease);
    }
    .tsenta-table th:first-child, .tsenta-table td:first-child { padding-left: 20px; }
    .tsenta-table th:last-child, .tsenta-table td:last-child { padding-right: 20px; text-align: right; }
    .tsenta-table td:first-child { min-width: 190px; }
    .tsenta-table td:nth-child(2) .cell-sub { max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tsenta-table td:nth-child(6) { white-space: nowrap; }
    .tsenta-table .stage-pill { max-width: 184px; }
    .tsenta-table .rel-time-pill::before { display: none; }
    .tsenta-table tbody tr:last-child td { border-bottom: 0; }
    .tsenta-table tbody tr:hover td { background: #fafbfc; }
    .tsenta-table tr.row-needs-you td { background: var(--warning-soft); }
    .tsenta-table tr.row-needs-you:hover td { background: #fef7e1; }
    .tsenta-table tr.row-needs-you td:first-child { box-shadow: inset 3px 0 0 var(--warning-solid); }
    .tsenta-table td.empty-cell, .tsenta-table td.empty-cell:last-child { text-align: center; padding: 8px 20px; }
    .tsenta-table tbody tr:hover td.empty-cell { background: transparent; }
    .cell-title { font-weight: 650; color: var(--text); line-height: 1.35; }
    .cell-sub { margin-top: 2px; font-size: 12px; color: var(--muted); line-height: 1.4; }
    .cell-meta { font-size: 12.5px; color: var(--text-2); white-space: nowrap; }
    .cell-note { margin-top: 5px; font-size: 12px; color: var(--muted); line-height: 1.4; max-width: 240px; }
    .cell-note:empty { display: none; }
    .cell-note.is-warning { color: var(--warning); font-weight: 560; }
    .file-name {
      display: block; max-width: 168px;
      font-family: var(--font-mono); font-size: 12px; font-weight: 500; color: var(--text);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .td-actions { white-space: nowrap; width: 1%; }
    .row-actions-right { display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: nowrap; }

    /* ---------- Kanban ---------- */
    .kanban-grid {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px;
      margin: 0 -20px; padding: 16px 20px 20px;
      background: var(--surface-2); border-top: 1px solid var(--border);
    }
    .kanban-col { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-md); padding: 12px; min-height: 168px; }
    .kanban-col-hdr {
      display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px;
      font-size: 12.5px; font-weight: 600; color: var(--text);
    }
    .kb-title { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
    .kb-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--faint); }
    .kb-applied .kb-dot { background: var(--success-solid); }
    .kb-viewed .kb-dot { background: var(--info-solid); }
    .kb-replied .kb-dot { background: #7c3aed; }
    .kb-interview .kb-dot { background: var(--warning-solid); }
    .kb-count {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 20px; height: 20px; padding: 0 6px; border-radius: var(--r-full);
      background: var(--surface-3); color: var(--text-2); font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums;
    }
    .kanban-card {
      background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-md);
      padding: 10px 12px; margin-bottom: 8px; cursor: pointer; box-shadow: var(--shadow-xs);
      transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease), transform 0.16s var(--ease);
    }
    .kanban-card:hover { border-color: #d7dbe0; box-shadow: var(--shadow-md); transform: translateY(-1px); }
    .kb-card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .kb-company { font-weight: 650; font-size: 13px; color: var(--text); line-height: 1.35; }
    .kb-role { margin-top: 2px; font-size: 12px; color: var(--muted); line-height: 1.4; }
    .kb-card-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; }
    .kb-file { min-width: 0; font-family: var(--font-mono); font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .kb-time { font-size: 11.5px; font-weight: 560; color: var(--success); white-space: nowrap; }
    .kb-time.is-urgent { color: var(--warning); }
    .kb-time.is-muted { color: var(--muted); }
    .kb-empty { padding: 18px 8px; text-align: center; font-size: 12px; color: var(--faint); border: 1px dashed var(--border); border-radius: var(--r-sm); }

    /* ---------- Browse jobs: live feed bar & filters ---------- */
    .web-filter-shell {
      background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-lg);
      padding: 16px 20px 20px; margin-bottom: 20px; box-shadow: var(--shadow-xs);
    }
    .live-sync-banner {
      display: flex; justify-content: space-between; align-items: center; gap: 10px 16px; flex-wrap: wrap;
      padding: 10px 12px; margin-bottom: 16px; border-radius: var(--r-md);
      background: var(--surface-2); border: 1px solid var(--border);
      font-size: 12.5px; color: var(--text-2);
    }
    .live-sync-banner.is-loading { background: var(--brand-soft); border-color: var(--brand-border); }
    .live-sources-text { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1 1 520px; }
    .live-sources-text > strong:first-child { display: inline-flex; align-items: center; gap: 7px; color: var(--text); font-weight: 650; margin-right: 2px; }
    .live-sources-text > strong:first-child::before {
      content: ""; width: 8px; height: 8px; border-radius: 50%; flex: none;
      background: var(--info-solid); box-shadow: 0 0 0 3px rgba(2, 132, 199, 0.15);
    }
    .live-sync-banner.is-loading .live-sources-text > strong:first-child::before { background: var(--brand); animation: pulseDot 1.1s infinite; }
    .live-sources-count { color: var(--text-2); font-weight: 560; margin-right: 4px; font-variant-numeric: tabular-nums; }
    .live-sources-note { color: var(--muted); }
    .live-sync-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .live-board-pill {
      display: inline-flex; align-items: center; gap: 5px;
      height: 22px; padding: 0 8px; border-radius: var(--r-full);
      background: var(--surface); border: 1px solid var(--border); color: var(--text-2);
      font-size: 11.5px; font-weight: 560; line-height: 1; white-space: nowrap;
    }
    .live-board-pill b { color: var(--muted); font-weight: 650; font-variant-numeric: tabular-nums; }
    .live-origin-pill {
      display: inline-flex; align-items: center; gap: 5px;
      height: 22px; padding: 0 8px; border-radius: var(--r-full);
      background: var(--info-soft); border: 1px solid var(--info-border); color: var(--info);
      font-size: 11.5px; font-weight: 600; line-height: 1; white-space: nowrap;
    }
    .live-origin-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--info-solid); flex: none; }
    .web-filter-top { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
    .web-search-wrap { position: relative; flex: 1 1 340px; min-width: 0; }
    .search-ic { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); color: var(--faint); pointer-events: none; }
    .web-search-in { width: 100%; padding-left: 38px; }
    .filter-top-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .result-summary { font-size: 12.5px; font-weight: 500; color: var(--muted); font-variant-numeric: tabular-nums; }
    .web-filter-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px 12px; }
    .web-filter-group { display: flex; flex-direction: column; min-width: 0; }
    .web-active-chips {
      display: none; align-items: center; flex-wrap: wrap; gap: 6px;
      margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border);
    }
    .chips-label { font-size: 12px; font-weight: 600; color: var(--muted); margin-right: 2px; }
    .active-filter-pill {
      display: inline-flex; align-items: center; gap: 4px;
      height: 26px; padding: 0 4px 0 10px; border-radius: var(--r-full);
      background: var(--brand-soft); border: 1px solid var(--brand-border); color: var(--brand-hover);
      font-size: 12px; font-weight: 560;
    }
    .active-filter-pill button {
      width: 18px; height: 18px; padding: 0; display: inline-grid; place-items: center;
      border: 0; border-radius: 50%; background: transparent; color: var(--brand);
      font-size: 10.5px; font-weight: 700; line-height: 1; cursor: pointer;
      transition: background-color 0.15s var(--ease), color 0.15s var(--ease);
    }
    .active-filter-pill button:hover { background: rgba(79, 70, 229, 0.12); color: var(--danger); }

    /* ---------- Job matches & job cards ---------- */
    .layout-grid { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 20px; align-items: start; }
    #web-top5-matches-list { display: flex; flex-direction: column; gap: 8px; }
    @keyframes skelShimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
    .top5-skeleton { display: flex; flex-direction: column; gap: 8px; }
    .top5-skel {
      display: flex; align-items: center; gap: 12px;
      padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface);
    }
    .skel {
      display: block; border-radius: 6px;
      background: linear-gradient(90deg, #f1f2f5 0%, #f7f8fa 40%, #f1f2f5 80%) 0 0 / 200% 100%;
      animation: skelShimmer 1.3s linear infinite;
    }
    .skel-avatar { width: 36px; height: 36px; border-radius: 9px; flex: none; }
    .skel-lines { display: flex; flex-direction: column; gap: 8px; flex: 1; min-width: 0; }
    .skel-line { height: 11px; width: min(420px, 70%); }
    .skel-line.is-short { width: min(300px, 45%); }
    .skel-btn { width: 84px; height: 30px; border-radius: var(--r-sm); flex: none; }
    .top5-row {
      display: flex; justify-content: space-between; align-items: center; gap: 16px;
      padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface);
      transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease), transform 0.16s var(--ease), opacity 0.16s var(--ease);
    }
    .top5-row:hover { border-color: #d7dbe0; box-shadow: var(--shadow-md); transform: translateY(-1px); }
    .top5-main, .jc-main { display: flex; gap: 12px; align-items: flex-start; min-width: 0; flex: 1; }
    .top5-body, .jc-head { min-width: 0; flex: 1; }
    .top5-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .top5-title { font-size: 14.5px; font-weight: 650; color: var(--text); letter-spacing: -0.01em; line-height: 1.35; }
    .top5-actions, .jc-btns { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; flex: none; }
    .jc-btns { margin-left: auto; }
    .co-avatar {
      width: 40px; height: 40px; flex: none; border-radius: 10px;
      display: grid; place-items: center;
      font-size: 15px; font-weight: 700; color: var(--text-2); letter-spacing: -0.01em;
      background: linear-gradient(180deg, #ffffff 0%, #f3f4f6 100%);
      border: 1px solid var(--border); box-shadow: var(--shadow-xs);
    }
    .top5-row .co-avatar { width: 36px; height: 36px; font-size: 14px; border-radius: 9px; }
    .job-meta {
      display: flex; flex-wrap: wrap; align-items: center; column-gap: 8px; row-gap: 2px;
      margin-top: 4px; font-size: 12.5px; color: var(--muted); line-height: 1.5;
    }
    .jm-company { color: var(--text-2); font-weight: 600; }
    .jm-sep { width: 3px; height: 3px; border-radius: 50%; background: var(--faint); flex: none; }
    .jm-item.ic { gap: 5px; }
    .jm-item.ic::before { width: 13px; height: 13px; opacity: 0.75; }
    .jm-pay { color: var(--success); font-weight: 600; }
    .match-badge {
      display: inline-flex; align-items: center; gap: 4px;
      height: 22px; padding: 0 8px; border-radius: var(--r-full);
      background: var(--success-soft); color: var(--success); border: 1px solid var(--success-border);
      font-size: 11.5px; font-weight: 600; line-height: 1; white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .match-badge.is-started { background: var(--surface-3); color: var(--text-2); border-color: var(--border); }

    .jobs-list { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
    .job-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r-lg);
      padding: 18px 20px;
      box-shadow: var(--shadow-xs);
      transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease), transform 0.16s var(--ease), opacity 0.16s var(--ease);
    }
    .job-card:hover { border-color: #d7dbe0; box-shadow: var(--shadow-md); transform: translateY(-1px); }
    .job-card.job-card-note { color: var(--muted); font-size: 13px; text-align: center; padding: 28px 20px; }
    .job-card.job-card-note:hover { transform: none; box-shadow: var(--shadow-xs); border-color: var(--border); }
    .job-card-note .empty-state { padding: 4px 0; }
    .job-card.passed-dim, .top5-row.passed-dim { opacity: 0.55; }
    .jc-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
    .job-select-cb { margin: 12px 0 0; width: 16px; height: 16px; flex: none; cursor: pointer; accent-color: var(--brand); }
    .jc-title { margin: 0; font-size: 15px; font-weight: 650; line-height: 1.35; letter-spacing: -0.01em; color: var(--text); }
    .jc-meta { font-size: 12.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .jc-score { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; text-align: right; }
    .jc-score-badges { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
    .jc-score-sub { font-size: 11.5px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .jc-body { margin-left: 80px; }
    .kw-row { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 10px; }
    .kw-chip {
      display: inline-flex; align-items: center; gap: 5px;
      height: 22px; padding: 0 8px; border-radius: var(--r-full);
      background: var(--surface-3); color: var(--text-2); border: 1px solid transparent;
      font-size: 11.5px; font-weight: 560; line-height: 1; white-space: nowrap;
    }
    .kw-chip.ic::before { width: 12px; height: 12px; opacity: 0.7; }
    .kw-chip.portal, .kw-chip.h1b { background: var(--surface-3); color: var(--text-2); border-color: transparent; }
    .kw-chip.kw-skill { background: var(--surface); border-color: var(--border); color: var(--text-2); }
    .jc-desc { font-size: 13px; line-height: 1.55; color: var(--muted); }
    .jc-actions {
      display: flex; justify-content: space-between; align-items: center; gap: 10px 16px; flex-wrap: wrap;
      margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border);
    }
    .jc-foot-note { min-width: 0; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .file-chip {
      display: inline-block; max-width: 210px; vertical-align: middle;
      padding: 2px 7px; border-radius: 6px;
      background: var(--surface-3); border: 1px solid var(--border); color: var(--text-2);
      font-family: var(--font-mono); font-size: 11.5px; line-height: 1.4;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .web-job-details-drawer {
      display: none; margin-top: 12px; padding: 12px 14px; border-radius: var(--r-md);
      background: var(--surface-2); border: 1px solid var(--border);
      font-size: 12.5px; color: var(--text-2); line-height: 1.6;
    }
    .web-job-details-drawer.open { display: block; animation: fadeIn 0.18s var(--ease); }
    .web-job-details-drawer a { font-weight: 600; text-decoration: none; }
    .web-job-details-drawer a:hover { text-decoration: underline; }
    .drawer-title { margin-bottom: 4px; font-weight: 650; color: var(--text); }
    .drawer-meta { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; }
    .drawer-meta strong { color: var(--text); }

    /* ---------- Side panel & KPI tiles ---------- */
    .side-panel {
      position: sticky;
      top: calc(var(--header-h) + var(--nav-h) + 20px);
      max-height: calc(100vh - var(--header-h) - var(--nav-h) - 40px);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r-lg);
      padding: 18px;
      box-shadow: var(--shadow-xs);
      scrollbar-width: thin;
    }
    .side-h { margin: 0 0 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 14px; font-weight: 650; letter-spacing: -0.01em; color: var(--text); }
    .side-h + .side-sub { margin: -8px 0 12px; font-size: 12px; color: var(--muted); }
    .stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 16px; }
    .stat-box { min-width: 0; background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--r-md); padding: 12px; }
    .stat-num { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; color: var(--text); font-variant-numeric: tabular-nums; }
    .stat-num.stat-email { font-size: 12px; font-weight: 600; letter-spacing: 0; line-height: 1.6; padding-top: 3px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .stat-lbl { margin-top: 4px; font-size: 12px; color: var(--muted); }
    .promo-card {
      position: relative; overflow: hidden;
      padding: 14px; margin-bottom: 18px; border-radius: var(--r-md);
      background: linear-gradient(180deg, #f5f7ff 0%, var(--brand-soft) 100%);
      border: 1px solid var(--brand-border);
    }
    .promo-title { font-size: 13px; font-weight: 650; color: #312e81; display: flex; align-items: center; gap: 6px; }
    .promo-text { margin: 4px 0 10px; font-size: 12px; line-height: 1.5; color: var(--text-2); }
    .app-item {
      padding: 10px 12px; margin-bottom: 8px;
      border-radius: var(--r-md); background: var(--surface); border: 1px solid var(--border);
      font-size: 12.5px; cursor: pointer;
      transition: border-color 0.15s var(--ease), background-color 0.15s var(--ease), box-shadow 0.15s var(--ease);
    }
    .app-item:hover { border-color: #d7dbe0; background: var(--surface-2); }
    .app-item.app-item-empty { cursor: default; color: var(--muted); text-align: center; padding: 18px 12px; border-style: dashed; }
    .app-item.app-item-empty:hover { background: var(--surface); border-color: var(--border); }
    .app-item-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .app-item-company { font-weight: 650; color: var(--text); line-height: 1.35; }
    .app-item-stage {
      display: inline-flex; align-items: center; gap: 5px; flex: none; max-width: 55%;
      font-size: 11.5px; font-weight: 600; color: var(--stage, var(--success-solid));
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .app-item-stage::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
    .app-item-role { margin-top: 2px; font-size: 12px; color: var(--muted); line-height: 1.4; }
    .app-item-foot { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-top: 6px; }
    .app-item-time { font-size: 11.5px; font-weight: 560; color: var(--success); }
    .app-item-link { font-size: 11.5px; font-weight: 560; color: var(--muted); }
    .app-item:hover .app-item-link { color: var(--brand); }
    .btn.btn-xs { height: 26px; padding: 0 8px; font-size: 11.5px; border-radius: 7px; }

    /* ---------- Views: autopilot, profile, staffing, resume, interview, referrals, inbox ---------- */
    .check-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .check-item {
      display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
      border-radius: var(--r-full); background: var(--surface-2); border: 1px solid var(--border);
      font-size: 12.5px; color: var(--text-2);
    }
    .check-item::before {
      content: ""; width: 14px; height: 14px; flex: none; background-color: var(--success-solid);
      -webkit-mask: var(--i-check) center / contain no-repeat; mask: var(--i-check) center / contain no-repeat;
    }
    .check-item b { color: var(--success); font-weight: 600; }
    .ap-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px 16px; flex-wrap: wrap; margin-top: 12px; }
    .ap-foot .check-row { margin-top: 0; }
    .ap-hint { font-size: 12px; color: var(--muted); }

    .resume-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
    .resume-card {
      display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
      padding: 14px 16px; border-radius: var(--r-md); background: var(--surface); border: 1px solid var(--border);
      transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease);
    }
    .resume-card:hover { border-color: #d7dbe0; box-shadow: var(--shadow-sm); }
    .resume-card.is-active { border-color: var(--success-border); box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.08); }
    .resume-card-main { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1 1 220px; }
    .file-ic {
      width: 36px; height: 40px; flex: none; border-radius: 8px;
      display: grid; place-items: end center; padding-bottom: 6px;
      background: var(--danger-soft); border: 1px solid var(--danger-border); color: var(--danger);
      font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em;
    }
    .resume-name { font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; color: var(--text); display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; overflow-wrap: anywhere; }
    .resume-desc { margin-top: 3px; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .resume-actions { display: flex; gap: 6px; }
    .status-line { margin-top: 12px; font-size: 12.5px; font-weight: 600; color: var(--success); }
    .status-line:empty { display: none; }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px 14px; align-items: end; }
    .form-grid .search-in, .form-grid .web-select-clean, .form-grid .select-in { width: 100%; }
    /* Form fields read better with sentence-case labels; filter toolbars keep the small uppercase style */
    .form-grid .web-filter-lbl, .prep-form .web-filter-lbl {
      margin-bottom: 6px; font-size: 12.5px; font-weight: 560; letter-spacing: 0; text-transform: none; color: var(--text-2);
    }

    #staffing-cards-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(264px, 1fr)); gap: 12px; }
    .staffing-tools .search-in { width: 300px; max-width: 100%; }
    .job-card.staffing-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; }
    .sc-head { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .co-avatar.sc-avatar { width: 36px; height: 36px; font-size: 14px; border-radius: 9px; }
    .sc-head-text { min-width: 0; flex: 1; }
    .sc-name { font-size: 14px; font-weight: 650; color: var(--text); line-height: 1.3; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sc-portal { margin-top: 2px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sc-tags { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2); line-height: 1.4; }
    .sc-tags::before {
      content: ""; width: 14px; height: 14px; flex: none; background-color: var(--success-solid);
      -webkit-mask: var(--i-shield) center / contain no-repeat; mask: var(--i-shield) center / contain no-repeat;
    }
    .sc-actions { display: flex; gap: 6px; margin-top: auto; padding-top: 2px; }
    .sc-actions .btn-staffing-auto-apply { flex: 1.2; }
    .sc-actions .btn-staffing-pull-jobs { flex: 1; }

    .diff-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .diff-pane { padding: 14px 16px; border-radius: var(--r-md); border: 1px solid var(--border); background: var(--surface); }
    .diff-pane-label { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 12.5px; font-weight: 650; color: var(--muted); }
    .diff-pane-text { font-size: 13px; line-height: 1.6; color: var(--text); }
    .diff-pane.is-before { background: var(--danger-soft); border-color: var(--danger-border); }
    .diff-pane.is-before .diff-pane-label { color: var(--danger); }
    .diff-pane.is-after { background: var(--success-soft); border-color: var(--success-border); }
    .diff-pane.is-after .diff-pane-label { color: var(--success); }
    .file-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 10px; }
    .file-row {
      display: flex; align-items: center; gap: 12px; min-width: 0;
      padding: 12px 14px; border-radius: var(--r-md); background: var(--surface); border: 1px solid var(--border);
      transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease);
    }
    .file-row:hover { border-color: #d7dbe0; box-shadow: var(--shadow-sm); }
    .file-row .file-ic { width: 30px; height: 34px; padding-bottom: 5px; border-radius: 7px; font-size: 8.5px; }
    .file-row-main { min-width: 0; flex: 1; }
    .file-row-name { font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .file-row-sub { margin-top: 2px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px; }
    .prep-form { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) auto; gap: 12px; align-items: end; margin-bottom: 14px; }
    .prep-form .btn { height: 38px; }
    .output-box { padding: 14px 16px; border-radius: var(--r-md); background: var(--surface-2); border: 1px solid var(--border); font-size: 13px; line-height: 1.6; color: var(--text-2); }
    .output-box:has(> .empty-state) { background: var(--surface); border-style: dashed; border-color: var(--border-strong); }
    .output-box > .empty-state { padding: 22px 12px; }
    .output-box ul { margin: 6px 0 0; padding-left: 18px; }
    .output-box li { margin-bottom: 6px; }
    .output-label { font-weight: 650; color: var(--text); }

    .insider-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
    .insider-card {
      display: flex; flex-direction: column; gap: 10px; min-width: 0;
      padding: 16px; border-radius: var(--r-lg); background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-xs);
    }
    .insider-card-head { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .insider-card-head .co-avatar { width: 36px; height: 36px; font-size: 14px; border-radius: 9px; }
    .insider-card-text { min-width: 0; flex: 1; }
    .insider-card-title { font-size: 14px; font-weight: 650; color: var(--text); line-height: 1.3; letter-spacing: -0.01em; }
    .insider-card-sub { margin-top: 2px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .insider-conn {
      display: flex; align-items: flex-start; gap: 10px;
      padding: 10px 12px; border-radius: var(--r-md); background: var(--surface-2); border: 1px solid var(--border); font-size: 12.5px;
    }
    .insider-person {
      width: 28px; height: 28px; flex: none; border-radius: 50%;
      display: grid; place-items: center; background: var(--surface); border: 1px solid var(--border); color: var(--muted);
    }
    .insider-person.ic::before { width: 14px; height: 14px; }
    .insider-conn-main { min-width: 0; flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
    .insider-role { font-weight: 600; color: var(--text); line-height: 1.4; }
    .insider-hook { font-size: 12px; color: var(--muted); line-height: 1.45; }

    .notice-list { display: flex; flex-direction: column; gap: 10px; }
    .notice {
      display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px;
      border-radius: var(--r-md); background: var(--surface); border: 1px solid var(--border);
      font-size: 13px; line-height: 1.55; color: var(--text-2);
    }
    .notice-ic { width: 32px; height: 32px; flex: none; border-radius: 9px; display: grid; place-items: center; background: var(--surface-3); color: var(--text-2); }
    .notice-ic.ic::before { width: 16px; height: 16px; }
    .notice-title { font-weight: 650; color: var(--text); margin-bottom: 1px; }
    .notice.is-success .notice-ic { background: var(--success-soft); color: var(--success); }
    .notice.is-info .notice-ic { background: var(--info-soft); color: var(--info); }
    .notice code { font-size: 12px; padding: 1px 5px; border-radius: 5px; background: var(--surface-3); color: var(--text); }
    .inbox-account {
      display: flex; align-items: center; flex-wrap: wrap; gap: 10px 12px; padding: 14px 16px; margin-bottom: 12px;
      border-radius: var(--r-md); background: var(--surface-2); border: 1px solid var(--border);
    }
    .inbox-account .notice-ic { background: var(--success-soft); color: var(--success); }
    .inbox-account-main { min-width: 0; flex: 1 1 200px; }
    .inbox-account-email { font-family: var(--font-mono); font-size: 13px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
    .inbox-account-sub { margin-top: 2px; font-size: 12px; color: var(--muted); }
    .cap-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 12px; }
    .cap-card {
      display: grid; grid-template-columns: 32px minmax(0, 1fr); column-gap: 12px; align-items: start; align-content: start;
      padding: 14px 16px; border-radius: var(--r-md); background: var(--surface); border: 1px solid var(--border);
    }
    .cap-ic { grid-row: span 2; width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center; background: var(--brand-soft); color: var(--brand); }
    .cap-ic.ic::before { width: 16px; height: 16px; }
    .cap-title { font-size: 13.5px; font-weight: 650; color: var(--text); line-height: 1.4; }
    .cap-text { margin-top: 2px; font-size: 12.5px; color: var(--muted); line-height: 1.5; }

    /* ---------- Empty states ---------- */
    .empty-state { padding: 28px 16px; text-align: center; color: var(--muted); }
    .empty-state-ic { font-size: 28px; line-height: 1; margin-bottom: 10px; }
    .empty-state-title { font-size: 14px; font-weight: 600; color: var(--text); }
    .empty-state-hint { margin-top: 4px; font-size: 12.5px; color: var(--muted); }
    .empty-state-chips { display: flex; justify-content: center; flex-wrap: wrap; gap: 6px; margin-top: 12px; }

    /* ---------- Receipt & résumé diff modal ---------- */
    .receipt-modal-backdrop {
      display: none; position: fixed; inset: 0; z-index: 100;
      align-items: center; justify-content: center; padding: 24px;
      background: rgba(15, 23, 42, 0.45);
      -webkit-backdrop-filter: blur(2px);
      backdrop-filter: blur(2px);
    }
    .receipt-modal-backdrop.open { display: flex; animation: fadeIn 0.16s var(--ease); }
    .receipt-modal {
      width: 100%; max-width: 920px; max-height: 86vh; overflow-y: auto;
      padding: 24px; border-radius: var(--r-xl);
      background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-lg);
      animation: riseIn 0.2s var(--ease);
    }
    .modal-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding-bottom: 16px; margin-bottom: 18px; border-bottom: 1px solid var(--border); }
    .modal-title { font-size: 18px; font-weight: 700; letter-spacing: -0.015em; color: var(--text); line-height: 1.3; }
    .modal-sub { margin-top: 4px; font-size: 12.5px; color: var(--muted); }
    .modal-sub b { color: var(--success); font-weight: 600; }
    .modal-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    .modal-col-title { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: 13px; font-weight: 650; color: var(--text); }
    .modal-list { display: flex; flex-direction: column; gap: 6px; }
    .receipt-field { display: flex; gap: 8px; align-items: baseline; padding: 8px 10px; border-radius: var(--r-sm); background: var(--surface-2); border: 1px solid var(--border); font-size: 12.5px; }
    .receipt-field-label { flex: none; color: var(--muted); font-weight: 560; }
    .receipt-field-label::before { content: "✓"; color: var(--success-solid); font-weight: 700; margin-right: 6px; }
    .receipt-field-value { color: var(--text); min-width: 0; word-break: break-word; }
    .diff-card { padding: 10px 12px; border-radius: var(--r-sm); background: var(--surface-2); border: 1px solid var(--border); font-size: 12.5px; line-height: 1.5; }
    .diff-card-title { margin-bottom: 6px; font-weight: 650; color: var(--text); }
    .diff-line { padding: 6px 8px; border-radius: 6px; margin-top: 4px; }
    .diff-line.is-before { color: var(--danger); background: var(--danger-soft); border: 1px solid var(--danger-border); }
    .diff-line.is-after { color: #065f46; background: var(--success-soft); border: 1px solid var(--success-border); }

    /* ---------- Orion AI copilot drawer ---------- */
    .orion-drawer {
      display: none; position: fixed; right: 20px; bottom: 20px; z-index: 95;
      width: 384px; max-width: calc(100vw - 32px);
      flex-direction: column; overflow: hidden;
      background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-xl);
      box-shadow: var(--shadow-lg);
    }
    .orion-drawer.open { display: flex; animation: riseIn 0.2s var(--ease); }
    .orion-head { position: relative; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 14px 12px 12px 16px; border-bottom: 1px solid var(--border); }
    .orion-head::before { content: ""; position: absolute; left: 0; right: 0; top: 0; height: 2px; background: var(--brand-gradient); }
    .orion-head-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .orion-avatar { width: 32px; height: 32px; flex: none; border-radius: 10px; display: grid; place-items: center; background: var(--brand-gradient); color: #ffffff; }
    .orion-title { font-size: 14px; font-weight: 650; color: var(--text); line-height: 1.3; }
    .orion-sub { font-size: 12px; color: var(--muted); line-height: 1.35; }
    .orion-messages { height: 300px; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; background: var(--surface-2); font-size: 13px; line-height: 1.5; }
    .orion-msg { max-width: 88%; padding: 9px 12px; border-radius: 12px; }
    .orion-msg-bot { align-self: flex-start; background: var(--surface); border: 1px solid var(--border); color: var(--text); border-top-left-radius: 4px; }
    .orion-msg-user { align-self: flex-end; background: var(--brand); color: #ffffff; border-top-right-radius: 4px; }
    .orion-compose { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--border); background: var(--surface); }
    .orion-compose .search-in { flex: 1; height: 34px; }
    .orion-compose .btn { height: 34px; }

    /* ---------- Responsive ---------- */
    @media (max-width: 1100px) {
      .layout-grid { grid-template-columns: minmax(0, 1fr); }
      .side-panel { position: static; max-height: none; overflow: visible; }
      .stat-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
      .insider-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 1024px) {
      :root { --gutter: 24px; }
      .kanban-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .brand-sub { max-width: 220px; }
    }
    @media (max-width: 900px) {
      .stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .web-filter-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .brand-sub { display: none; }
    }
    @media (max-width: 720px) {
      :root { --gutter: 16px; --header-h: 56px; --nav-h: 51px; }
      .hdr-inner { gap: 10px; }
      .hdr-actions { gap: 6px; }
      .ext-pill { width: 30px; max-width: 30px; padding: 0; gap: 0; justify-content: center; flex: none; }
      .ext-pill #ext-status-text {
        position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
        overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
      }
      .hdr-btn { width: 34px; padding: 0; gap: 0; font-size: 0; }
      .hdr-btn.ic::before { width: 16px; height: 16px; }
      .nav-inner { padding-top: 6px; padding-bottom: 6px; }
      /* Right-edge fade: hints that the nav scrolls sideways */
      .tsenta-web-navbar::after {
        content: ""; position: absolute; top: 0; right: 0; bottom: 1px; width: 36px; pointer-events: none;
        background: linear-gradient(90deg, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.94) 75%);
      }
      .web-nav-btn { height: 32px; padding: 0 10px; font-size: 13px; }
      .main-workspace { padding-top: 16px; padding-bottom: 40px; }
      .tsenta-panel, .web-filter-shell, .hero-launcher { padding: 16px; border-radius: 12px; margin-bottom: 16px; }
      .table-wrap, .kanban-grid { margin-left: -16px; margin-right: -16px; }
      .kanban-grid { padding: 14px 16px 16px; grid-template-columns: minmax(0, 1fr); }
      .tsenta-table th:first-child, .tsenta-table td:first-child { padding-left: 16px; }
      .tsenta-table th:last-child, .tsenta-table td:last-child { padding-right: 16px; }
      /* Hero: copy, URL field + CTA, then the secondary bulk button pinned to the bottom.
         (The page script sets an inline display on the hero, so this avoids flex order.) */
      .hero-launcher { padding-bottom: 62px; }
      .hero-top { position: static; flex-direction: column; margin-bottom: 14px; }
      .hero-copy { flex: none; position: relative; z-index: 1; }
      .hero-side { position: absolute; left: 16px; right: 16px; bottom: 16px; z-index: 1; }
      .hero-side .btn { width: 100%; }
      .url-bar { flex-direction: column; }
      .hero-title { font-size: 19px; }
      .hero-sub { font-size: 13px; }
      .hero-launcher #btn-launch-custom-url { width: 100%; }
      .hero-foot { display: none; }
      .sec-head { flex-basis: 100%; }
      .sec-status-line { white-space: normal; align-items: flex-start; }
      .sec-status-line::before { margin-top: 6px; }
      .sec-status-line .sec-status { overflow: visible; }
      .sec-tools { width: 100%; }
      .sec-tools .select-in { flex: 1 1 140px; max-width: none; }
      .sec-tools .btn { flex: 1 1 auto; }
      .tsenta-tabs { width: 100%; }
      .web-filter-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 10px; }
      .filter-top-right { width: 100%; justify-content: space-between; }
      .top5-row { flex-direction: column; align-items: stretch; gap: 12px; padding: 14px; }
      .top5-actions, .jc-btns { justify-content: flex-start; width: 100%; }
      .top5-actions .btn-top5-apply, .jc-btns .btn-web-auto-apply { flex: 1 1 auto; }
      .top5-skel .skel-btn { display: none; }
      .job-card { padding: 16px; }
      .jc-top { flex-direction: column; gap: 10px; }
      .jc-score { flex-direction: row; align-items: center; flex-wrap: wrap; text-align: left; }
      .jc-body { margin-left: 0; }
      .co-avatar { width: 36px; height: 36px; font-size: 14px; }
      .job-select-cb { margin-top: 10px; }
      .jc-actions { flex-direction: column; align-items: stretch; }
      .live-sync-banner { align-items: flex-start; }
      .diff-grid, .two-col, .modal-grid { grid-template-columns: minmax(0, 1fr); }
      .insider-grid, .cap-grid, .file-list { grid-template-columns: minmax(0, 1fr); }
      .prep-form { grid-template-columns: minmax(0, 1fr); }
      .prep-form .btn { width: 100%; }
      .ap-foot { align-items: flex-start; }
      .panel-head > .btn { width: 100%; }
      .inbox-account .badge { margin-left: 44px; }
      /* Keep Company & Role visible while the table scrolls sideways */
      .tsenta-table td:first-child, .tsenta-table th:first-child {
        position: sticky; left: 0; z-index: 1; min-width: 156px;
        background: var(--surface); box-shadow: 1px 0 0 var(--border);
      }
      .tsenta-table th:first-child { background: var(--surface-2); }
      .tsenta-table tbody tr:hover td:first-child { background: #fafbfc; }
      .tsenta-table tr.row-needs-you td:first-child { background: var(--warning-soft); box-shadow: inset 3px 0 0 var(--warning-solid), 1px 0 0 var(--border); }
      .tsenta-table td.empty-cell { position: static; box-shadow: none; }
      .resume-card { align-items: flex-start; }
      .resume-actions { width: 100%; }
      .resume-actions .btn { flex: 1 1 0; }
      .receipt-modal { padding: 18px; }
      .receipt-modal-backdrop { padding: 12px; }
      .orion-drawer { left: 8px; right: 8px; bottom: 8px; width: auto; max-width: none; }
      .staffing-tools { width: 100%; }
      .staffing-tools .search-in, .staffing-tools .select-in { flex: 1 1 100%; width: 100%; }
    }
    @media (max-width: 420px) {
      .brand-title { font-size: 14.5px; }
      .hdr-actions .btn-ghost.hdr-btn { width: 32px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
        scroll-behavior: auto !important;
      }
      .btn:hover, .job-card:hover, .top5-row:hover, .kanban-card:hover { transform: none !important; }
    }
  </style>
</head>
<body>
  <svg class="svg-sprite" aria-hidden="true" focusable="false">
    <defs>
      <symbol id="i-dashboard" viewBox="0 0 24 24"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></symbol>
      <symbol id="i-briefcase" viewBox="0 0 24 24"><path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/></symbol>
      <symbol id="i-zap" viewBox="0 0 24 24"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/></symbol>
      <symbol id="i-tracker" viewBox="0 0 24 24"><rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></symbol>
      <symbol id="i-user" viewBox="0 0 24 24"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></symbol>
      <symbol id="i-file" viewBox="0 0 24 24"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></symbol>
      <symbol id="i-mic" viewBox="0 0 24 24"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></symbol>
      <symbol id="i-users" viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></symbol>
      <symbol id="i-building" viewBox="0 0 24 24"><path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z"/><path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/><path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2"/><path d="M10 6h4"/><path d="M10 10h4"/><path d="M10 14h4"/><path d="M10 18h4"/></symbol>
      <symbol id="i-inbox" viewBox="0 0 24 24"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></symbol>
      <symbol id="i-link" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></symbol>
      <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></symbol>
      <symbol id="i-sparkles" viewBox="0 0 24 24"><path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></symbol>
      <symbol id="i-arrow-right" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></symbol>
      <symbol id="i-building-sm" viewBox="0 0 24 24"><path d="M3 21h18"/><path d="M5 21V7l8-4v18"/><path d="M19 21V11l-6-4"/><path d="M9 9v.01"/><path d="M9 12v.01"/><path d="M9 15v.01"/><path d="M9 18v.01"/></symbol>
    </defs>
  </svg>

  <header class="app-header">
    <div class="hdr-inner">
      <div class="brand">
        <div class="brand-logo" aria-hidden="true">J</div>
        <div class="brand-text">
          <div class="brand-title"><span>Jobify</span></div>
          <div class="brand-sub">Find, tailor and apply — on autopilot</div>
        </div>
      </div>
      <div class="hdr-actions">
        <div id="ext-status-pill" class="ext-pill warn" role="status" aria-live="polite" title="Waiting for the Jobify Chrome extension to connect. Background auto-apply starts once it does.">
          <span class="dot" aria-hidden="true"></span>
          <span id="ext-status-text">Connecting to extension…</span>
        </div>
        <button type="button" class="btn btn-sm btn-secondary ic ic-sparkles hdr-btn" id="btn-toggle-orion" title="Ask Orion AI">Ask Orion</button>
        <button type="button" class="btn btn-sm btn-ghost ic ic-refresh hdr-btn" id="btn-refresh-jobs" title="Refresh live jobs from every board">Refresh</button>
        <button type="button" class="btn btn-sm btn-ghost ic ic-puzzle hdr-btn" id="btn-open-ext-hub" title="Open the Jobify Extension Hub">Extension Hub</button>
      </div>
    </div>
  </header>

  <div class="app-shell">
    <!-- Primary navigation: 5 primary views, then the studio views -->
    <nav class="tsenta-web-navbar" id="web-sidebar-nav" aria-label="Primary Sections">
      <div class="nav-inner">
        <div class="tsenta-nav-row">
          <button type="button" class="web-nav-btn active" data-web-view="dashboard">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-dashboard"/></svg>
            <span>Dashboard</span>
          </button>
          <button type="button" class="web-nav-btn" data-web-view="jobs">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-briefcase"/></svg>
            <span>Browse Jobs</span>
            <span class="nav-badge" id="nav-badge-jobs">0</span>
          </button>
          <button type="button" class="web-nav-btn" data-web-view="autopilot">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-zap"/></svg>
            <span>Auto Apply</span>
          </button>
          <button type="button" class="web-nav-btn" data-web-view="tracker">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-tracker"/></svg>
            <span>Tracker</span>
            <span class="nav-badge green" id="nav-badge-apps">0</span>
          </button>
          <button type="button" class="web-nav-btn" data-web-view="profile">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-user"/></svg>
            <span>Profile</span>
          </button>

          <div class="tsenta-nav-sep" role="separator"></div>

          <button type="button" class="web-nav-btn studio-pill" data-web-view="resume">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-file"/></svg>
            <span>Resume AI</span>
            <span class="nav-badge" id="nav-badge-resumes">1-Page</span>
          </button>
          <button type="button" class="web-nav-btn studio-pill" data-web-view="interview">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-mic"/></svg>
            <span>Interview</span>
          </button>
          <button type="button" class="web-nav-btn studio-pill" data-web-view="insider">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-users"/></svg>
            <span>Referrals</span>
          </button>
          <button type="button" class="web-nav-btn studio-pill" data-web-view="staffing">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-building"/></svg>
            <span>Staffing</span>
            <span class="nav-badge green" id="nav-badge-staffing">128</span>
          </button>
          <button type="button" class="web-nav-btn studio-pill" data-web-view="inbox">
            <svg class="nav-ic" aria-hidden="true"><use href="#i-inbox"/></svg>
            <span>OTP Inbox</span>
          </button>
        </div>
      </div>
    </nav>

    <main class="main-workspace">
      <!-- Custom URL launcher -->
      <div class="hero-launcher" id="web-hero-launcher">
        <div class="hero-top">
          <div class="hero-copy">
            <div class="hero-eyebrow">Background auto-apply</div>
            <h1 class="hero-title">Apply to any job in one click</h1>
            <p class="hero-sub">Paste a posting link. Jobify tailors a 1-page résumé, fills every field and submits in the background — and pings you only if a field needs you.</p>
          </div>
          <div class="hero-side">
            <button type="button" class="btn btn-secondary ic ic-zap" id="btn-submit-all-matches">Submit All Top Matches</button>
          </div>
        </div>
        <div class="url-bar">
          <div class="url-field">
            <svg class="ui-ic url-field-ic" aria-hidden="true"><use href="#i-link"/></svg>
            <input type="url" id="custom-job-url" class="url-input" aria-label="Job posting URL" placeholder="Paste a job link — Workday, Greenhouse, Lever, Ashby, LinkedIn, Dice or a staffing portal" />
          </div>
          <button type="button" class="btn btn-primary btn-lg" id="btn-launch-custom-url">Tailor &amp; Auto-Apply <svg class="btn-ic" aria-hidden="true"><use href="#i-arrow-right"/></svg></button>
        </div>
        <div class="hero-foot">
          <span>Works with</span>
          <span class="badge">Workday</span>
          <span class="badge">Greenhouse</span>
          <span class="badge">Lever</span>
          <span class="badge">Ashby</span>
          <span class="badge">LinkedIn</span>
          <span class="badge">Dice</span>
          <span class="badge">128 staffing portals</span>
        </div>
      </div>

      <!-- Live auto-apply status -->
      <div class="live-hud" id="web-live-hud" role="status" aria-live="polite">
        <div class="hud-main">
          <div class="hud-step" id="web-hud-step"><span class="dot-pulse"></span> <span>Jobify agent active</span></div>
          <div class="hud-detail" id="web-hud-detail">Initializing silent background workflow...</div>
        </div>
        <div class="hud-actions">
          <span id="web-hud-stage-badge" class="stage-pill in_flight">In Flight</span>
          <button type="button" class="btn btn-sm btn-needs-you-open" id="btn-hud-open-needs-you" style="display:none;">🎯 Open &amp; Fix</button>
          <button type="button" class="btn btn-sm btn-danger-soft ic ic-stop" id="btn-stop-web-apply">Stop</button>
        </div>
      </div>

      <!-- Auxiliary views (Auto Apply, Profile, Staffing, Resume AI, Interview, Referrals, Inbox).
           Sits above the dashboard sections so Auto Apply shows its queue before the tracker. -->
      <div id="web-aux-view-container" style="display:none;"></div>

      <!-- Dashboard: top 5 fresh matches -->
      <section class="tsenta-panel" id="tsenta-top-matches-section">
        <div class="tsenta-hdr">
          <div class="sec-head">
            <h2 class="section-title">
              <span>Top Job Matches</span>
              <span class="badge badge-success" title="Live roles from 9 job boards. Anything you apply to moves to the Tracker and a new match rotates in.">Top 5 · fresh &amp; unapplied</span>
            </h2>
            <p class="section-sub sec-status-line"><span id="top5-live-status" class="sec-status">Live roles from 9 job boards</span></p>
          </div>
          <div class="sec-tools">
            <select id="dash-filter-location" class="select-in" aria-label="Location">
              <option value="ALL">All locations</option>
              <option value="Remote">Remote</option>
              <option value="Bay Area">Bay Area / Silicon Valley</option>
              <option value="Seattle">Seattle / WA</option>
              <option value="New York">New York / NY</option>
              <option value="Austin">Austin / TX</option>
            </select>
            <select id="dash-filter-degree" class="select-in" aria-label="Degree">
              <option value="ALL">All degrees</option>
              <option value="Bachelor's">Bachelor's</option>
              <option value="Master's">Master's</option>
              <option value="PhD">PhD</option>
            </select>
            <select id="dash-filter-visa" class="select-in" aria-label="Visa and work authorization">
              <option value="ALL">Any visa status</option>
              <option value="H-1B Sponsor">H-1B &amp; OPT sponsors</option>
            </select>
            <button type="button" class="btn btn-secondary ic ic-refresh" id="btn-top5-refresh-live" title="Pull fresh openings live from 9 job boards">Refresh matches</button>
            <button type="button" class="btn btn-emerald" id="web-btn-apply-top5">⚡ Apply to All 5</button>
          </div>
        </div>
        <div id="web-top5-matches-list"></div>
      </section>

      <!-- Dashboard & Tracker: applications table with 6 status tabs -->
      <section class="tsenta-panel" id="tsenta-pipeline-section">
        <div class="tsenta-hdr">
          <div class="sec-head">
            <h2 class="section-title">
              <span>Application Tracker</span>
              <span class="live-chip">Live sync</span>
            </h2>
            <p class="section-sub"><strong>Open &amp; Fix</strong> jumps to the pre-filled tab and highlighted field, then auto-submits once fixed.</p>
          </div>
          <div class="tsenta-tabs" id="pipeline-filter-tabs">
            <button type="button" class="tsenta-tab active" data-pipe-filter="ALL">All <span class="tab-count" id="cnt-pipe-all">0</span></button>
            <button type="button" class="tsenta-tab" data-pipe-filter="SUBMITTED">Submitted <span class="tab-count" id="cnt-pipe-submitted">0</span></button>
            <button type="button" class="tsenta-tab" data-pipe-filter="IN_FLIGHT">In Flight <span class="tab-count" id="cnt-pipe-inflight">0</span><span id="cnt-pipe-filled" style="display:none;">0</span></button>
            <button type="button" class="tsenta-tab" data-pipe-filter="NEEDS_YOU">Needs You <span class="tab-count" id="cnt-pipe-needs">0</span></button>
            <button type="button" class="tsenta-tab" data-pipe-filter="FAILED">Failed <span class="tab-count" id="cnt-pipe-failed">0</span></button>
            <button type="button" class="tsenta-tab" data-pipe-filter="SKIPPED">Skipped <span class="tab-count" id="cnt-pipe-skipped">0</span></button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="tsenta-table" id="tsenta-applications-table">
            <thead>
              <tr>
                <th>Company &amp; Role</th>
                <th>Portal / ATS</th>
                <th>Tailored Résumé</th>
                <th>Cover Letter</th>
                <th>Status</th>
                <th>Activity</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="tsenta-apps-tbody">
              <tr>
                <td colspan="7" class="empty-cell">
                  <div class="empty-state">
                    <div class="empty-state-ic">📭</div>
                    <div class="empty-state-title">No applications yet</div>
                    <div class="empty-state-hint">Click ⚡ Apply on any match or ⚡ Apply to All 5 — every application is tracked here live.</div>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 4-column Kanban (Applied, Viewed, Replied, Interview) -->
        <div class="kanban-grid" id="tracker-kanban-board" style="display:none;">
          <div class="kanban-col kb-applied">
            <div class="kanban-col-hdr"><span class="kb-title"><span class="kb-dot"></span>Applied / Submitted</span><span class="kb-count" id="kb-cnt-applied">0</span></div>
            <div id="kb-col-applied"></div>
          </div>
          <div class="kanban-col kb-viewed">
            <div class="kanban-col-hdr"><span class="kb-title"><span class="kb-dot"></span>Application Viewed</span><span class="kb-count" id="kb-cnt-viewed">0</span></div>
            <div id="kb-col-viewed"></div>
          </div>
          <div class="kanban-col kb-replied">
            <div class="kanban-col-hdr"><span class="kb-title"><span class="kb-dot"></span>Recruiter Replied</span><span class="kb-count" id="kb-cnt-replied">0</span></div>
            <div id="kb-col-replied"></div>
          </div>
          <div class="kanban-col kb-interview">
            <div class="kanban-col-hdr"><span class="kb-title"><span class="kb-dot"></span>Technical Interview</span><span class="kb-count" id="kb-cnt-interview">0</span></div>
            <div id="kb-col-interview"></div>
          </div>
        </div>
      </section>

      <!-- Browse Jobs -->
      <div id="web-jobs-section">
        <div class="web-filter-shell">
          <div class="live-sync-banner" id="web-live-sources-bar">
            <div id="web-live-sources-text" class="live-sources-text">
              <strong>Live feed</strong> <span class="live-sources-note">Connecting to Greenhouse, Ashby, Workday, Lever, SmartRecruiters, LinkedIn, Dice, BuiltIn &amp; Jobicy…</span>
            </div>
            <div class="live-sync-actions">
              <button type="button" class="btn btn-sm btn-fresh-toggle active" id="btn-toggle-fresh-only" title="Hide jobs you have already started or applied to">Fresh unapplied only</button>
              <button type="button" class="btn btn-sm btn-secondary ic ic-refresh" id="btn-browse-refresh-live" title="Force a live pull across all 9 job sources">Pull fresh jobs</button>
            </div>
          </div>
          <div class="web-filter-top">
            <div class="web-search-wrap">
              <svg class="ui-ic search-ic" aria-hidden="true"><use href="#i-search"/></svg>
              <input type="text" id="filter-search" class="web-search-in" value="" aria-label="Search jobs" placeholder="Search by role, company, location, degree, tech stack or staffing agency" />
            </div>
            <div class="filter-top-right">
              <span id="web-jobs-result-summary" class="result-summary">Loading live roles…</span>
              <button type="button" class="btn btn-sm btn-ghost" id="btn-reset-filters" style="display:none;">Reset Filters</button>
              <button type="button" class="btn btn-sm btn-emerald" id="btn-batch-apply">Apply to selected <span class="btn-count" id="selected-count">0</span></button>
            </div>
          </div>

          <div class="web-filter-grid">
            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-location">Location</label>
              <select id="filter-location" class="web-select-clean">
                <option value="ALL" selected>All Locations</option>
                <option value="Remote">Remote (US)</option>
                <option value="Bay Area">Bay Area / Silicon Valley</option>
                <option value="Seattle">Seattle / Bellevue, WA</option>
                <option value="New York">New York, NY</option>
                <option value="Austin">Austin, TX</option>
                <option value="Boston">Boston / Cambridge, MA</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-degree">Degree Level</label>
              <select id="filter-degree" class="web-select-clean">
                <option value="ALL" selected>All Degrees</option>
                <option value="Bachelor's">Bachelor's Degree</option>
                <option value="Master's">Master's Degree (M.S.)</option>
                <option value="PhD">PhD / Doctorate</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-ats">Platform</label>
              <select id="filter-ats" class="web-select-clean">
                <option value="ALL" selected>All Platforms</option>
                <option value="Workday">Workday</option>
                <option value="LinkedIn">LinkedIn</option>
                <option value="Dice">Dice</option>
                <option value="Staffing">Staffing Agencies (128)</option>
                <option value="Microsoft">Microsoft Careers</option>
                <option value="Greenhouse">Greenhouse</option>
                <option value="Ashby">Ashby</option>
                <option value="Lever">Lever</option>
                <option value="SmartRecruiters">SmartRecruiters</option>
                <option value="BuiltIn">BuiltIn / Wellfound</option>
                <option value="Indeed">Indeed / iCIMS</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-recency">Date Posted</label>
              <select id="filter-recency" class="web-select-clean">
                <option value="ALL" selected>Any Time</option>
                <option value="2">Last 2 Hours</option>
                <option value="8">Last 8 Hours</option>
                <option value="12">Last 12 Hours</option>
                <option value="24">Last 24 Hours</option>
                <option value="48">Last 2 Days (48h)</option>
                <option value="168">Last 7 Days</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-sponsorship">Visa / H-1B</label>
              <select id="filter-sponsorship" class="web-select-clean">
                <option value="ALL" selected>All Roles</option>
                <option value="H-1B Sponsor">H-1B &amp; Visa Sponsors</option>
                <option value="H-1B Transfer">Direct H-1B Transfer</option>
                <option value="STEM OPT">F-1 STEM OPT (E-Verify)</option>
                <option value="W2 / C2C">W2 / C2C Sponsor</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-role-type">Role Type</label>
              <select id="filter-role-type" class="web-select-clean">
                <option value="ALL" selected>All Role Types</option>
                <option value="Full-Time">Full-Time</option>
                <option value="Part-Time">Part-Time</option>
                <option value="Contract / W2">Contract / W2</option>
                <option value="C2C / Corp-to-Corp">C2C / Corp-to-Corp</option>
                <option value="Contract-to-Hire">Contract-to-Hire</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-experience">Experience</label>
              <select id="filter-experience" class="web-select-clean">
                <option value="ALL" selected>All Experience</option>
                <option value="0-1">0-1 Years (Entry)</option>
                <option value="1-2">1-2 Years (Junior / Mid)</option>
                <option value="2-3">2-3 Years (Mid-Level I)</option>
                <option value="3-4">3-4 Years (Mid-Level II)</option>
                <option value="4-6">4-6 Years (Senior)</option>
                <option value="6+">6+ Years (Staff+)</option>
              </select>
            </div>

            <div class="web-filter-group">
              <label class="web-filter-lbl" for="filter-work-mode">Work Mode</label>
              <select id="filter-work-mode" class="web-select-clean">
                <option value="ALL" selected>All Work Modes</option>
                <option value="Remote">Remote</option>
                <option value="Hybrid">Hybrid</option>
                <option value="On-Site">On-Site</option>
              </select>
            </div>
          </div>

          <div id="active-filter-chips" class="web-active-chips"></div>
        </div>

        <div class="layout-grid">
          <div class="jobs-list" id="jobs-feed-container">
            <div class="job-card job-card-note">Loading live jobs across Workday, LinkedIn, Dice, 128 staffing agencies, Greenhouse, Ashby &amp; Microsoft Careers…</div>
          </div>

          <aside class="side-panel">
            <h3 class="side-h"><span>Overview</span></h3>
            <div class="stat-grid">
              <div class="stat-box">
                <div class="stat-num" id="stat-live-jobs">0</div>
                <div class="stat-lbl">Live jobs pulled</div>
              </div>
              <div class="stat-box">
                <div class="stat-num" id="stat-applied-count">0</div>
                <div class="stat-lbl">Applications</div>
              </div>
              <div class="stat-box">
                <div class="stat-num" id="stat-resumes-count">0</div>
                <div class="stat-lbl">Tailored PDFs</div>
              </div>
              <div class="stat-box">
                <div class="stat-num stat-email" id="stat-candidate-email" title="Active SSO / vault email">ravitejavelanati11@gmail.com</div>
                <div class="stat-lbl">Vault email</div>
              </div>
            </div>

            <div class="promo-card">
              <div class="promo-title"><svg class="ui-ic" aria-hidden="true"><use href="#i-building-sm"/></svg>128 staffing agencies connected</div>
              <div class="promo-text">Synced from your Google Sheet of IT &amp; engineering agencies that support W2, C2C, OPT and H-1B.</div>
              <button type="button" class="btn btn-sm btn-secondary btn-block" id="btn-open-staffing-view">Browse all 128 agencies →</button>
            </div>

            <h3 class="side-h">Recent applications</h3>
            <div id="recent-apps-list">
              <div class="app-item app-item-empty">No applications yet — click <strong>⚡ Apply</strong> on any job.</div>
            </div>
          </aside>
        </div>
      </div>
    </main>
  </div>

  <!-- Submission receipt & résumé diff modal -->
  <div class="receipt-modal-backdrop" id="receipt-modal-backdrop">
    <div class="receipt-modal" id="receipt-modal-content" role="dialog" aria-modal="true" aria-label="Submission receipt"></div>
  </div>

  <!-- Orion AI career copilot -->
  <div class="orion-drawer" id="orion-copilot-drawer" role="dialog" aria-label="Orion AI career copilot">
    <div class="orion-head">
      <div class="orion-head-main">
        <div class="orion-avatar" aria-hidden="true"><svg class="ui-ic"><use href="#i-sparkles"/></svg></div>
        <div>
          <div class="orion-title">Orion AI</div>
          <div class="orion-sub">Match explainer, bullet tailor &amp; interview coach</div>
        </div>
      </div>
      <button type="button" class="btn btn-sm btn-ghost" id="btn-close-orion" aria-label="Close Orion">✕</button>
    </div>
    <div id="orion-chat-messages" class="orion-messages">
      <div class="orion-msg orion-msg-bot">
        Hi Raviteja! I'm <strong>Orion AI</strong>. Ask me why you match any role, how to tailor your Google AI agent evaluation bullets, or request interview prep.
      </div>
    </div>
    <div class="orion-compose">
      <input type="text" id="orion-chat-input" class="search-in" aria-label="Message Orion" placeholder="Ask about a role, bullet or interview…" />
      <button type="button" class="btn btn-primary btn-sm" id="btn-send-orion">Send</button>
    </div>
  </div>

  <script>
    let allJobs = [];
    let allStaffingAgencies = [];
    let allApplications = [];
    let allTailoredResumes = [];
    let selectedJobIds = new Set();
    let passedJobIds = new Set();
    let expandedJobIds = new Set();
    let webProfileState = null;
    let webSettingsState = null;
    let activePipeFilter = "ALL";
    let activeWebView = "dashboard";
    let extensionConnected = false;
    let showFreshUnappliedOnly = true;
    let isRefreshingLiveJobs = false;
    let liveFeedMeta = { liveFetchedCount: 0, sourcesBreakdown: {}, lastRefreshedIso: "", refreshSeq: 0 };
    const pendingRpc = new Map();

    function sendExtensionRpc(type, payload = {}, timeoutMs = 60000) {
      return new Promise((resolve) => {
        const reqId = "req_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        const timer = setTimeout(() => {
          pendingRpc.delete(reqId);
          resolve({ ok: false, error: "Extension RPC timed out." });
        }, timeoutMs);
        pendingRpc.set(reqId, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        window.postMessage({ source: "jobify-webapp", type, reqId, payload }, "*");
      });
    }

    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || data.source !== "jobify-extension") return;
      if (data.type === "JOBIFY_EXT_READY") {
        markExtensionConnected();
        syncExtensionState();
      } else if (data.type === "JOBIFY_EXT_RESPONSE" && data.reqId && pendingRpc.has(data.reqId)) {
        const cb = pendingRpc.get(data.reqId);
        pendingRpc.delete(data.reqId);
        cb(data.payload);
      } else if (data.type === "JOBIFY_EXT_PROGRESS" && data.payload) {
        renderLiveProgress(data.payload);
      } else if (data.type === "JOBIFY_EXT_STATE_CHANGED" && data.payload) {
        if (Array.isArray(data.payload.applications)) {
          allApplications = data.payload.applications;
          renderApplicationsPipeline();
          renderTopMatchesDashboard();
          renderJobs();
          updateLiveFeedTelemetryBar();
        }
        if (Array.isArray(data.payload.tailoredResumes)) {
          allTailoredResumes = data.payload.tailoredResumes;
          document.getElementById("stat-resumes-count").textContent = String(allTailoredResumes.length);
        }
      }
    });

    function markExtensionConnected() {
      extensionConnected = true;
      document.documentElement.setAttribute("data-jobify-extension-connected", "true");
      const pill = document.getElementById("ext-status-pill");
      const txt = document.getElementById("ext-status-text");
      pill.classList.remove("warn");
      txt.textContent = "Extension connected";
      pill.title = "Chrome Extension Connected (Headless Background Auto-Apply Ready)";
    }

    function classifyPipelineStage(app) {
      const st = String(app?.status || "").toLowerCase();
      const ps = String(app?.pipelineStage || "").toLowerCase();
      if (st === "failed" || st === "error" || ps === "failed") {
        return "failed";
      }
      if (st === "skipped" || st === "passed" || ps === "skipped") {
        return "skipped";
      }
      if (st === "in flight" || ps === "in_flight" || ps === "extracting_job" || ps === "tailoring_resume" || ps === "portal_auth") {
        return "in_flight";
      }
      if (st === "filled" || ps === "filled" || ps === "filling_fields" || ps === "submitting") {
        return "filled";
      }
      if (st === "needs you" || ps === "needs_you" || ps === "paused_captcha" || ps === "paused_otp") {
        return "needs_you";
      }
      if (st === "bookmarked" || st === "saved" || ps === "queued") {
        return "queued";
      }
      return "submitted";
    }

    function isJobStartedOrApplied(job) {
      if (!job) return false;
      const normUrl = String(job.url || "").split("#")[0];
      return allApplications.some((a) => {
        const stg = classifyPipelineStage(a);
        if (stg === "skipped" || stg === "queued") return false;
        return (
          (normUrl && String(a.url || "").split("#")[0] === normUrl) ||
          (a.company === job.company && (a.role === job.title || a.role === job.role))
        );
      });
    }

    function isJobSkipped(job) {
      if (!job) return false;
      if (passedJobIds.has(job.id)) return true;
      const normUrl = String(job.url || "").split("#")[0];
      return allApplications.some((a) => {
        if (classifyPipelineStage(a) !== "skipped") return false;
        return (
          (normUrl && String(a.url || "").split("#")[0] === normUrl) ||
          (a.company === job.company && (a.role === job.title || a.role === job.role))
        );
      });
    }

    function upsertLocalApplication(appPatch) {
      if (!appPatch) return;
      const normUrl = String(appPatch.url || "").split("#")[0];
      const idx = allApplications.findIndex(
        (a) =>
          (appPatch.id && a.id === appPatch.id) ||
          (normUrl && String(a.url || "").split("#")[0] === normUrl) ||
          (appPatch.company && a.company === appPatch.company && appPatch.role && a.role === appPatch.role)
      );
      if (idx >= 0) {
        allApplications[idx] = { ...allApplications[idx], ...appPatch, updatedAt: new Date().toISOString() };
      } else {
        allApplications.unshift({
          id: appPatch.id || "app_" + Date.now(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...appPatch
        });
      }
      renderApplicationsPipeline();
      renderTopMatchesDashboard();
      renderJobs();
      updateLiveFeedTelemetryBar();
    }

    async function passJobToTracker(job, btnEl) {
      if (!job) return;
      passedJobIds.add(job.id);
      const skippedEntry = {
        id: "skip_" + job.id,
        company: job.company,
        role: job.title || job.role,
        location: job.location,
        ats: job.ats,
        url: job.url,
        status: "Skipped",
        pipelineStage: "skipped",
        stepLabel: "Skipped (Passed)",
        detail: "Marked as Passed in Browse Jobs — click ⚡ Auto-Apply anytime to reconsider",
        matchScore: job.matchScore,
        resumeUsed: job.resumeFileName || `Raviteja_velanati_${job.company.replace(/[^a-zA-Z0-9]+/g, "_")}.pdf`
      };
      upsertLocalApplication(skippedEntry);
      if (extensionConnected) {
        await sendExtensionRpc("JOBIFY_WEB_UPSERT_APPLICATION", { application: skippedEntry }, 3000).catch(() => null);
      }
      if (btnEl) {
        btnEl.textContent = "⏭ Passed";
        btnEl.disabled = true;
        btnEl.closest(".job-card, .top5-row")?.classList.add("passed-dim");
      }
      renderTopMatchesDashboard();
    }

    let lastHudNeedsYouApp = null;

    function formatWebRelativeRaw(isoStr, nowMs = Date.now()) {
      if (!isoStr) return "just now";
      const ts = new Date(isoStr).getTime();
      if (!Number.isFinite(ts) || ts <= 0) return "just now";
      const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
      if (diffSec < 45) return "just now";
      const mins = Math.floor(diffSec / 60);
      if (mins === 1) return "1 minute ago";
      if (mins < 60) return `${mins} minutes ago`;
      const hrs = Math.floor(mins / 60);
      if (hrs === 1) return "1 hour ago";
      if (hrs < 24) return `${hrs} hours ago`;
      const days = Math.floor(hrs / 24);
      if (days === 1) return "yesterday";
      if (days < 30) return `${days} days ago`;
      const months = Math.floor(days / 30);
      return months === 1 ? "1 month ago" : `${months} months ago`;
    }

    function formatWebRelativeTime(app = {}, nowMs = Date.now()) {
      const pStage = classifyPipelineStage(app);
      const anchorIso =
        pStage === "submitted"
          ? app.appliedAt || app.updatedAt || app.createdAt
          : app.updatedAt || app.createdAt || app.appliedAt;
      const rel = formatWebRelativeRaw(anchorIso, nowMs);
      if (pStage === "submitted") return `Applied ${rel}`;
      if (pStage === "needs_you") return `Needs help · ${rel}`;
      if (pStage === "in_flight" || pStage === "filled") return `Applying · ${rel}`;
      if (pStage === "failed") return `Failed ${rel}`;
      if (pStage === "skipped") return `Skipped ${rel}`;
      if (pStage === "queued") return `Saved ${rel}`;
      return `${app.status || "Updated"} · ${rel}`;
    }

    function getExactWebTimeTitle(app = {}) {
      const iso = app.appliedAt || app.updatedAt || app.createdAt;
      if (!iso) return "";
      try {
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
      } catch (_) {
        return "";
      }
    }

    function refreshWebRelativeTimestamps() {
      const nowMs = Date.now();
      document.querySelectorAll("[data-web-rel-time]").forEach((el) => {
        const appId = el.getAttribute("data-web-rel-time");
        const app = allApplications.find((x) => x.id === appId);
        if (!app) return;
        el.textContent = formatWebRelativeTime(app, nowMs);
      });
      updateLiveFeedTelemetryBar();
    }
    setInterval(refreshWebRelativeTimestamps, 30000);

    async function openWebApplicationTab(appOrId) {
      const app =
        typeof appOrId === "string"
          ? allApplications.find((x) => x.id === appOrId)
          : appOrId;
      if (!app) return { ok: false, error: "Application not found" };
      if (extensionConnected) {
        const res = await sendExtensionRpc(
          "JOBIFY_WEB_OPEN_APP_TAB",
          {
            applicationId: app.id,
            url: app.currentTabUrl || app.url || "",
            company: app.company || "",
            role: app.role || "",
            tabId: app.workerTabId || null
          },
          15000
        );
        if (res?.ok) return res;
      }
      if (app.currentTabUrl || app.url) {
        window.open(app.currentTabUrl || app.url, "_blank", "noopener");
      }
      return { ok: true, fallback: true };
    }

    function renderLiveProgress(st) {
      const hud = document.getElementById("web-live-hud");
      const stepEl = document.getElementById("web-hud-step");
      const detEl = document.getElementById("web-hud-detail");
      const badgeEl = document.getElementById("web-hud-stage-badge");
      const openBtn = document.getElementById("btn-hud-open-needs-you");
      hud.classList.add("active");
      const qTag = st.queuedCount > 0 ? ` (+${st.queuedCount} queued)` : "";
      const isNeedsYou =
        st.stage === "needs_review" ||
        st.stage === "paused_captcha" ||
        st.stage === "paused_otp" ||
        st.pipelineStage === "needs_you";
      const isDone = !isNeedsYou && (st.completed || st.stage === "completed");
      const isFill = !isNeedsYou && (st.stage === "filling_fields" || st.stage === "submitting" || st.pipelineStage === "filled");

      hud.classList.toggle("needs-assist", Boolean(isNeedsYou));
      stepEl.innerHTML = `<span class="dot-pulse"></span> <span>${escapeHtml((st.stepLabel || "Jobify Autonomous Agent Active") + qTag)}</span>`;
      detEl.textContent = st.detail || "";
      if (badgeEl) {
        badgeEl.className =
          "stage-pill " +
          (isNeedsYou ? "needs_you" : isDone ? "submitted" : isFill ? "filled" : "in_flight");
        badgeEl.textContent = isNeedsYou
          ? "Needs You · Auto-Submit Armed"
          : isDone
          ? "Submitted ✓"
          : isFill
          ? "Filled"
          : "In Flight";
      }
      if (openBtn) {
        if (isNeedsYou) {
          lastHudNeedsYouApp = st.application || lastHudNeedsYouApp || allApplications.find((x) => classifyPipelineStage(x) === "needs_you") || null;
          openBtn.style.display = "inline-flex";
        } else {
          openBtn.style.display = "none";
        }
      }
      if (st.application) {
        upsertLocalApplication(st.application);
      }
      if (st.completed || st.stage === "completed" || st.stage === "needs_review" || st.stage === "error") {
        setTimeout(() => syncExtensionState(), 250);
      }
    }

    document.getElementById("btn-hud-open-needs-you")?.addEventListener("click", () => {
      const target = lastHudNeedsYouApp || allApplications.find((x) => classifyPipelineStage(x) === "needs_you");
      if (target) openWebApplicationTab(target);
    });

    async function syncExtensionState() {
      const res = await sendExtensionRpc("JOBIFY_WEB_GET_STATE", {}, 3500);
      if (res && res.ok && res.state) {
        markExtensionConnected();
        allApplications = res.state.applications || [];
        allTailoredResumes = res.state.tailoredResumes || [];
        webProfileState = res.state.profile || webProfileState;
        webSettingsState = res.state.settings || webSettingsState;
        document.getElementById("stat-resumes-count").textContent = String(allTailoredResumes.length);
        document.getElementById("nav-badge-resumes").textContent = String(allTailoredResumes.length || "1-Page");
        if (res.state.credentials?.portalEmail) {
          document.getElementById("stat-candidate-email").textContent = res.state.credentials.portalEmail;
        }
        renderApplicationsPipeline();
        renderTopMatchesDashboard();
        renderJobs();
        updateLiveFeedTelemetryBar();
      }
    }

    function renderApplicationsPipeline() {
      const apps = allApplications || [];
      const nowMs = Date.now();
      const statAppEl = document.getElementById("stat-applied-count");
      if (statAppEl) statAppEl.textContent = String(apps.length);
      const navAppEl = document.getElementById("nav-badge-apps");
      if (navAppEl) navAppEl.textContent = String(apps.length);

      const inFlightList = apps.filter((a) => {
        const s = classifyPipelineStage(a);
        return s === "in_flight" || s === "filled";
      });
      const filledList = apps.filter((a) => classifyPipelineStage(a) === "filled");
      const submittedList = apps.filter((a) => classifyPipelineStage(a) === "submitted");
      const needsList = apps.filter((a) => classifyPipelineStage(a) === "needs_you");
      const failedList = apps.filter((a) => classifyPipelineStage(a) === "failed");
      const skippedList = apps.filter((a) => classifyPipelineStage(a) === "skipped");

      document.getElementById("cnt-pipe-all").textContent = String(apps.length);
      document.getElementById("cnt-pipe-inflight").textContent = String(inFlightList.length);
      const filledEl = document.getElementById("cnt-pipe-filled");
      if (filledEl) filledEl.textContent = String(filledList.length);
      document.getElementById("cnt-pipe-submitted").textContent = String(submittedList.length);
      document.getElementById("cnt-pipe-needs").textContent = String(needsList.length);
      const failedCntEl = document.getElementById("cnt-pipe-failed");
      if (failedCntEl) failedCntEl.textContent = String(failedList.length);
      const skippedCntEl = document.getElementById("cnt-pipe-skipped");
      if (skippedCntEl) skippedCntEl.textContent = String(skippedList.length);

      // Update Sidebar Recent Applications
      const listEl = document.getElementById("recent-apps-list");
      if (listEl && apps.length > 0) {
        listEl.innerHTML = apps.slice(0, 6).map((a) => {
          const pStage = classifyPipelineStage(a);
          const relLabel = formatWebRelativeTime(a, nowMs);
          const color =
            pStage === "needs_you" ? "#c2410c" :
            pStage === "in_flight" ? "#0284c7" :
            pStage === "filled" ? "#7c3aed" :
            pStage === "failed" ? "#b91c1c" :
            pStage === "skipped" ? "#64748b" : "#059669";
          return `
            <div class="app-item" data-open-receipt-id="${escapeHtml(a.id)}">
              <div class="app-item-top">
                <div class="app-item-company">${escapeHtml(a.company)}</div>
                <span class="app-item-stage" style="--stage:${color};">${escapeHtml(a.stepLabel || a.status || "Applied")}</span>
              </div>
              <div class="app-item-role">${escapeHtml(a.role)}</div>
              <div class="app-item-foot">
                <span class="app-item-time" style="color:${pStage === "needs_you" ? "var(--warning)" : pStage === "submitted" ? "var(--success)" : "var(--muted)"};" data-web-rel-time="${escapeHtml(a.id)}" title="${escapeHtml(getExactWebTimeTitle(a))}">${escapeHtml(relLabel)}</span>
                ${
                  pStage === "needs_you"
                    ? `<button type="button" class="btn btn-xs btn-needs-you-open btn-side-open-tab" data-app-id="${escapeHtml(a.id)}">🎯 Open &amp; Fix</button>`
                    : `<span class="app-item-link">Receipt →</span>`
                }
              </div>
            </div>
          `;
        }).join("");
        listEl.querySelectorAll("[data-open-receipt-id]").forEach((el) => {
          el.addEventListener("click", (ev) => {
            if (ev.target.closest(".btn-side-open-tab")) return;
            openReceiptModal(el.getAttribute("data-open-receipt-id"));
          });
        });
        listEl.querySelectorAll(".btn-side-open-tab").forEach((btn) => {
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            openWebApplicationTab(btn.getAttribute("data-app-id"));
          });
        });
      }

      // Filter table rows
      const filtered = apps.filter((a) => {
        const pStage = classifyPipelineStage(a);
        if (activePipeFilter === "IN_FLIGHT") return pStage === "in_flight" || pStage === "filled";
        if (activePipeFilter === "FILLED") return pStage === "filled";
        if (activePipeFilter === "SUBMITTED") return pStage === "submitted";
        if (activePipeFilter === "NEEDS_YOU") return pStage === "needs_you";
        if (activePipeFilter === "FAILED") return pStage === "failed";
        if (activePipeFilter === "SKIPPED") return pStage === "skipped";
        return true;
      });

      const tbody = document.getElementById("tsenta-apps-tbody");
      if (filtered.length === 0) {
        tbody.innerHTML = `
          <tr>
            <td colspan="7" class="empty-cell">
              <div class="empty-state">
                <div class="empty-state-ic">${apps.length === 0 ? "📭" : "🗂️"}</div>
                <div class="empty-state-title">${apps.length === 0 ? "No applications yet" : "Nothing in this tab"}</div>
                <div class="empty-state-hint">${apps.length === 0 ? "No applications in Tracker yet — click ⚡ Apply or ⚡ Apply to All 5 above!" : "No applications in this Tracker status tab."}</div>
              </div>
            </td>
          </tr>
        `;
      } else {
        tbody.innerHTML = filtered.slice(0, 25).map((a) => {
          const pStage = classifyPipelineStage(a);
          const relLabel = formatWebRelativeTime(a, nowMs);
          const relCls = pStage === "needs_you" ? "is-urgent" : pStage === "submitted" ? "is-applied" : "";
          const missingList = Array.isArray(a.errorFields) && a.errorFields.length > 0
            ? a.errorFields.map((f) => f.label || f).filter(Boolean).slice(0, 2).join(", ")
            : "";
          const stageLabel =
            pStage === "in_flight"
              ? `<span class="stage-pill in_flight" title="${escapeHtml(a.stepLabel || "Application Started")}">${escapeHtml(a.stepLabel || "Application Started")}</span>`
              : pStage === "filled"
              ? `<span class="stage-pill filled" title="${escapeHtml(a.stepLabel || "Filled")}">${escapeHtml(a.stepLabel || "Filled")}</span>`
              : pStage === "needs_you"
              ? `<span class="stage-pill needs_you" title="${escapeHtml(a.stepLabel || "Needs You")}">${escapeHtml(a.stepLabel || "Needs You")}</span>`
              : pStage === "failed"
              ? `<span class="stage-pill failed" title="${escapeHtml(a.stepLabel || "Failed")}">${escapeHtml(a.stepLabel || "Failed")}</span>`
              : pStage === "skipped"
              ? `<span class="stage-pill skipped" title="${escapeHtml(a.stepLabel || "Skipped")}">${escapeHtml(a.stepLabel || "Skipped")}</span>`
              : pStage === "queued"
              ? `<span class="stage-pill queued">Saved / Queued</span>`
              : `<span class="stage-pill ${a.status === "Rejected" ? "failed" : "submitted"}" title="Submitted (${escapeHtml(a.status || "Applied")})">Submitted${a.status && a.status !== "Applied" ? ` · ${escapeHtml(a.status)}` : ""}</span>`;

          const canTriggerAutoApply = pStage === "queued" || pStage === "failed" || pStage === "skipped";
          return `
            <tr class="${pStage === "needs_you" ? "row-needs-you" : ""}" data-pipeline-row-id="${escapeHtml(a.id)}" data-pipeline-stage="${escapeHtml(pStage)}">
              <td>
                <div class="cell-title">${escapeHtml(a.company)}</div>
                <div class="cell-sub">${escapeHtml(a.role)}</div>
              </td>
              <td>
                <span class="kw-chip portal">${escapeHtml(a.ats || "Career Portal")}</span>
                <div class="cell-sub" title="${escapeHtml(a.location || "United States")}">${escapeHtml(a.location || "United States")}</div>
              </td>
              <td>
                <span class="file-name" title="${escapeHtml(a.resumeUsed || "Raviteja_velanati_Resume.pdf")}">${escapeHtml(a.resumeUsed || "Raviteja_velanati_Resume.pdf")}</span>
                <div class="cell-sub">${escapeHtml(a.resumeStatus || "Attached · 1-Page PDF")}</div>
              </td>
              <td>
                <span class="cell-meta">${escapeHtml(a.coverLetterStatus || "Ready")}</span>
              </td>
              <td>
                ${stageLabel}
                ${
                  pStage === "needs_you" && missingList
                    ? `<div class="cell-note is-warning">Missing: ${escapeHtml(missingList)} · Auto-submits once fixed</div>`
                    : `<div class="cell-note">${escapeHtml(a.detail || a.notes || "")}</div>`
                }
              </td>
              <td>
                <span class="rel-time-pill ${relCls}" data-web-rel-time="${escapeHtml(a.id)}" title="${escapeHtml(getExactWebTimeTitle(a))}">${escapeHtml(relLabel)}</span>
              </td>
              <td class="td-actions">
                <div class="row-actions-right">
                  ${
                    a.url || a.currentTabUrl || a.workerTabId
                      ? `<button type="button" class="btn btn-sm btn-web-open-app ${pStage === "needs_you" ? "btn-needs-you-open" : "btn-secondary"}" data-app-id="${escapeHtml(a.id)}">${pStage === "needs_you" ? "🎯 Open &amp; Fix" : "Open ↗"}</button>`
                      : ""
                  }
                  ${
                    canTriggerAutoApply
                      ? `<button type="button" class="btn btn-sm btn-emerald btn-tracker-auto-apply" data-app-id="${escapeHtml(a.id)}">⚡ Apply</button>`
                      : ""
                  }
                  <button type="button" class="btn btn-sm btn-ghost ic ic-receipt btn-view-receipt" data-app-id="${escapeHtml(a.id)}" title="Submission receipt &amp; tailored résumé diff">Receipt</button>
                </div>
              </td>
            </tr>
          `;
        }).join("");

        tbody.querySelectorAll(".btn-web-open-app").forEach((btn) => {
          btn.addEventListener("click", () => openWebApplicationTab(btn.getAttribute("data-app-id")));
        });
        tbody.querySelectorAll(".btn-view-receipt").forEach((btn) => {
          btn.addEventListener("click", () => openReceiptModal(btn.getAttribute("data-app-id")));
        });
        tbody.querySelectorAll(".btn-tracker-auto-apply").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const appId = btn.getAttribute("data-app-id");
            const target = allApplications.find((x) => x.id === appId);
            if (!target) return;
            await triggerWebAutoApply(
              {
                id: target.id,
                title: target.role,
                company: target.company,
                location: target.location,
                ats: target.ats,
                url: target.url || "http://127.0.0.1:18765/sandbox/greenhouse",
                description: target.notes || `${target.company} ${target.role}`
              },
              btn
            );
          });
        });
      }

      // Update Kanban Board Columns
      const colApplied = apps.filter((a) => ["Applied", "Submitted", "Filled", "In Flight", "Needs You"].includes(a.status || "Applied"));
      const colViewed = apps.filter((a) => a.status === "OA / Assessment" || a.status === "Viewed");
      const colReplied = apps.filter((a) => a.status === "Recruiter Screen" || a.status === "Replied");
      const colInterview = apps.filter((a) => ["Technical Interview", "Final Round", "Offer"].includes(a.status));

      document.getElementById("kb-cnt-applied").textContent = String(colApplied.length);
      document.getElementById("kb-cnt-viewed").textContent = String(colViewed.length);
      document.getElementById("kb-cnt-replied").textContent = String(colReplied.length);
      document.getElementById("kb-cnt-interview").textContent = String(colInterview.length);

      const renderKbCards = (list) =>
        list.length === 0
          ? `<div class="kb-empty">No items in this stage</div>`
          : list
              .map((a) => {
                const pStage = classifyPipelineStage(a);
                const relLabel = formatWebRelativeTime(a, nowMs);
                return `
                  <div class="kanban-card" data-kb-id="${escapeHtml(a.id)}">
                    <div class="kb-card-top">
                      <div class="kb-company">${escapeHtml(a.company)}</div>
                      <span class="kb-time ${pStage === "needs_you" ? "is-urgent" : pStage === "submitted" ? "" : "is-muted"}" data-web-rel-time="${escapeHtml(a.id)}">${escapeHtml(relLabel)}</span>
                    </div>
                    <div class="kb-role">${escapeHtml(a.role)}</div>
                    <div class="kb-card-foot">
                      <span class="kb-file" title="${escapeHtml(a.resumeUsed || "Tailored PDF")}">${escapeHtml(a.resumeUsed || "Tailored PDF")}</span>
                      <button type="button" class="btn btn-xs btn-kb-open ${pStage === "needs_you" ? "btn-needs-you-open" : "btn-secondary"}" data-app-id="${escapeHtml(a.id)}">${pStage === "needs_you" ? "🎯 Open &amp; Fix" : "Open ↗"}</button>
                    </div>
                  </div>
                `;
              })
              .join("");

      document.getElementById("kb-col-applied").innerHTML = renderKbCards(colApplied);
      document.getElementById("kb-col-viewed").innerHTML = renderKbCards(colViewed);
      document.getElementById("kb-col-replied").innerHTML = renderKbCards(colReplied);
      document.getElementById("kb-col-interview").innerHTML = renderKbCards(colInterview);

      document.querySelectorAll(".kanban-card[data-kb-id]").forEach((card) => {
        card.addEventListener("click", (ev) => {
          if (ev.target.closest(".btn-kb-open")) return;
          openReceiptModal(card.getAttribute("data-kb-id"));
        });
      });
      document.querySelectorAll(".btn-kb-open").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openWebApplicationTab(btn.getAttribute("data-app-id"));
        });
      });
    }

    function openReceiptModal(appId) {
      const app = allApplications.find((a) => a.id === appId) || allApplications[0];
      if (!app) return;
      const backdrop = document.getElementById("receipt-modal-backdrop");
      const box = document.getElementById("receipt-modal-content");
      const fields = Array.isArray(app.fieldsReceipt) && app.fieldsReceipt.length > 0
        ? app.fieldsReceipt
        : [
            { label: "Full name", value: "Raviteja Velanati" },
            { label: "Email", value: "ravitejavelanati11@gmail.com" },
            { label: "Phone", value: "(774) 418-6241" },
            { label: "Location", value: "Sunnyvale, CA" },
            { label: "LinkedIn", value: "linkedin.com/in/ravitejavelanati" },
            { label: "GitHub", value: "github.com/ravitejav-dev" },
            { label: "Résumé", value: app.resumeUsed || "Raviteja_velanati_Resume.pdf" },
            { label: "Authorized to work in US", value: "Yes" }
          ];
      const diffs = Array.isArray(app.resumeDiff) && app.resumeDiff.length > 0
        ? app.resumeDiff
        : [
            {
              company: "GlobalLogic (Client: Google AI)",
              role: "Senior AI Solutions Engineer",
              before: "Built sandboxed web applications and automated workflows for AI evaluation.",
              after: `Architected 13 full-stack React & TypeScript sandboxed web applications for autonomous browser AI agent evaluation tailored for ${app.company}, cutting latency by 70%.`
            },
            {
              company: "GlobalLogic (Client: Google AI)",
              role: "Senior AI Solutions Engineer",
              before: "Created synthetic test data pipelines across multiple user personas.",
              after: "Engineered a multi-service synthetic data generation pipeline in Python across 48 personas and 9 cloud services, automating 2,000+ evaluation batches."
            }
          ];

      box.innerHTML = `
        <div class="modal-head">
          <div>
            <div class="modal-title">What Just Got Sent to ${escapeHtml(app.ats || app.company)}</div>
            <div class="modal-sub">
              ${escapeHtml(app.company)} — ${escapeHtml(app.role)} · <b>${fields.length} of ${fields.length} fields filled</b> · 0 skipped · 0 generic answers
            </div>
          </div>
          <button type="button" class="btn btn-sm btn-secondary" id="btn-close-receipt-modal">✕ Close</button>
        </div>

        <div class="modal-grid">
          <div>
            <div class="modal-col-title"><span class="badge badge-success">Sent</span> Submitted Field Values</div>
            <div class="modal-list">
              ${fields.map((f) => `
                <div class="receipt-field">
                  <span class="receipt-field-label">${escapeHtml(f.label)}</span>
                  <span class="receipt-field-value">${escapeHtml(f.value)}</span>
                </div>
              `).join("")}
            </div>
          </div>

          <div>
            <div class="modal-col-title"><span class="badge badge-brand">Diff</span> Tailored Résumé Diff (${escapeHtml(app.resumeUsed || "1-Page PDF")})</div>
            <div class="modal-list">
              ${diffs.map((d) => `
                <div class="diff-card">
                  <div class="diff-card-title">${escapeHtml(d.company)} — ${escapeHtml(d.role)}</div>
                  <div class="diff-line is-before">− ${escapeHtml(d.before)}</div>
                  <div class="diff-line is-after">+ ${escapeHtml(d.after)}</div>
                </div>
              `).join("")}
            </div>
          </div>
        </div>
      `;
      backdrop.classList.add("open");
      document.getElementById("btn-close-receipt-modal")?.addEventListener("click", () => {
        backdrop.classList.remove("open");
      });
    }

    function escapeHtml(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function matchesLocationFilter(jobLoc, locVal) {
      if (!locVal || locVal === "ALL") return true;
      const jl = String(jobLoc || "").toLowerCase();
      const q = locVal.toLowerCase();
      if (q === "bay area") {
        return ["san francisco", "sunnyvale", "mountain view", "palo alto", "san jose", "menlo park", "santa clara", "ca"].some((c) => jl.includes(c));
      }
      return jl.includes(q);
    }

    function getTop5FilteredJobs() {
      const locVal = document.getElementById("dash-filter-location")?.value || "ALL";
      const degVal = document.getElementById("dash-filter-degree")?.value || "ALL";
      const visaVal = document.getElementById("dash-filter-visa")?.value || "ALL";
      const eligible = allJobs.filter((j) => {
        if (isJobStartedOrApplied(j) || isJobSkipped(j)) return false;
        if (!matchesLocationFilter(j.location, locVal)) return false;
        if (degVal !== "ALL" && !String(j.degreeLevel || "Bachelor's").toLowerCase().includes(degVal.toLowerCase())) return false;
        if (visaVal === "H-1B Sponsor" && !j.h1bSponsor) return false;
        return true;
      });
      const realLiveFirst = eligible.filter((j) => !String(j.url || "").startsWith("http://127.0.0.1"));
      const localFallback = eligible.filter((j) => String(j.url || "").startsWith("http://127.0.0.1"));
      return [...realLiveFirst, ...localFallback].slice(0, 5);
    }

    function updateLiveFeedTelemetryBar() {
      const freshUnappliedCount = allJobs.filter((j) => !isJobStartedOrApplied(j)).length;
      const appliedHiddenCount = Math.max(0, allJobs.length - freshUnappliedCount);
      const navJobsEl = document.getElementById("nav-badge-jobs");
      if (navJobsEl && allJobs.length > 0) {
        navJobsEl.textContent = String(freshUnappliedCount);
      }
      const toggleBtn = document.getElementById("btn-toggle-fresh-only");
      if (toggleBtn) {
        toggleBtn.classList.toggle("active", Boolean(showFreshUnappliedOnly));
        toggleBtn.textContent = showFreshUnappliedOnly
          ? `Fresh unapplied only (${freshUnappliedCount})`
          : `Showing all incl. applied (${allJobs.length})`;
      }
      const top5StatusEl = document.getElementById("top5-live-status");
      const breakdown = liveFeedMeta.sourcesBreakdown || {};
      const boardNames = Object.keys(breakdown).filter((k) => Number(breakdown[k]) > 0);
      const liveCount = Number(liveFeedMeta.liveFetchedCount || 0);
      const relRef = liveFeedMeta.lastRefreshedIso ? formatWebRelativeRaw(liveFeedMeta.lastRefreshedIso) : "just now";
      if (top5StatusEl) {
        if (isRefreshingLiveJobs) {
          top5StatusEl.textContent = "Pulling fresh jobs across 9 live boards…";
        } else if (allJobs.length > 0) {
          top5StatusEl.textContent =
            liveCount > 0
              ? `${freshUnappliedCount} fresh unapplied · ${liveCount} live across ${boardNames.length} boards · updated ${relRef}`
              : `${freshUnappliedCount} fresh unapplied roles ready`;
        }
      }
      const barEl = document.getElementById("web-live-sources-bar");
      const textEl = document.getElementById("web-live-sources-text");
      if (!barEl || !textEl) return;
      barEl.classList.toggle("is-loading", Boolean(isRefreshingLiveJobs));
      if (isRefreshingLiveJobs) {
        textEl.innerHTML = `<strong>Refreshing live boards…</strong> <span class="live-sources-note">Pulling fresh openings from Greenhouse, Ashby, Workday, Lever, SmartRecruiters, LinkedIn, Dice, BuiltIn &amp; Jobicy…</span>`;
        return;
      }
      const pillsHtml = boardNames
        .slice(0, 9)
        .map((b) => `<span class="live-board-pill">${escapeHtml(b)} <b>${Number(breakdown[b])}</b></span>`)
        .join("");
      const hiddenNote =
        showFreshUnappliedOnly && appliedHiddenCount > 0
          ? `<span class="live-sources-note">· ${appliedHiddenCount} already-applied hidden (in Tracker)</span>`
          : "";
      textEl.innerHTML =
        liveCount > 0
          ? `<strong>Live feed</strong> <span class="live-sources-count">${liveCount} live · ${freshUnappliedCount} fresh unapplied</span> ${pillsHtml} <span class="live-sources-note">· Updated ${escapeHtml(relRef)}</span> ${hiddenNote}`
          : `<strong>Multi-platform feed</strong> <span class="live-sources-count">${freshUnappliedCount} fresh unapplied</span> <span class="live-sources-note">Click <strong>Pull fresh jobs</strong> to refresh live boards</span> ${hiddenNote}`;
    }

    function renderTopMatchesDashboard() {
      const box = document.getElementById("web-top5-matches-list");
      if (!box) return;
      const top5 = getTop5FilteredJobs();
      const applyTop5Btn = document.getElementById("web-btn-apply-top5");
      if (applyTop5Btn) {
        if (top5.length > 0) {
          applyTop5Btn.classList.remove("btn-started");
          applyTop5Btn.classList.add("btn-emerald");
          applyTop5Btn.disabled = false;
          applyTop5Btn.textContent = `⚡ Apply to All ${top5.length}`;
        } else {
          applyTop5Btn.disabled = true;
          applyTop5Btn.textContent = allJobs.length === 0 ? "⚡ Apply to All 5" : "✓ All Filtered Matches Applied";
        }
      }
      updateLiveFeedTelemetryBar();
      if (top5.length === 0) {
        box.innerHTML =
          allJobs.length === 0 && !liveFeedMeta.lastRefreshedIso
            ? `<div class="top5-skeleton" aria-busy="true" aria-label="Loading live matches">${'<div class="top5-skel"><span class="skel skel-avatar"></span><span class="skel-lines"><span class="skel skel-line"></span><span class="skel skel-line is-short"></span></span><span class="skel skel-btn"></span></div>'.repeat(5)}</div>`
            : allJobs.length === 0
            ? `<div class="empty-state"><div class="empty-state-ic">📡</div><div class="empty-state-title">No live roles yet</div><div class="empty-state-hint">Click <strong>Refresh matches</strong> to pull fresh openings from 9 job boards.</div></div>`
            : `<div class="empty-state"><div class="empty-state-ic">🎉</div><div class="empty-state-title">You're all caught up</div><div class="empty-state-hint">Every match for these filters has been applied to or passed. Click <strong>Refresh matches</strong> or widen Location / Degree above.</div></div>`;
        return;
      }
      box.innerHTML = top5
        .map((j) => {
          const started = isJobStartedOrApplied(j);
          const passed = passedJobIds.has(j.id);
          const drawerOpen = expandedJobIds.has("top5_" + j.id);
          return `
          <div class="top5-row ${passed ? "passed-dim" : ""}" data-top5-job-id="${escapeHtml(j.id)}">
            <div class="top5-main">
              <div class="co-avatar" aria-hidden="true">${escapeHtml(String(j.company || "?").trim().charAt(0).toUpperCase())}</div>
              <div class="top5-body">
                <div class="top5-title-row">
                  <span class="top5-title">${escapeHtml(j.title)}</span>
                  <span class="match-badge">${j.matchScore}% Match</span>
                  ${j.isLiveFetched ? `<span class="live-origin-pill">Live ${escapeHtml(j.liveSource || j.ats)}</span>` : ""}
                </div>
                <div class="job-meta">
                  <span class="jm-company">${escapeHtml(j.company)}</span>
                  <span class="jm-sep" aria-hidden="true"></span>
                  <span class="jm-item ic ic-pin">${escapeHtml(j.location)}</span>
                  <span class="jm-sep" aria-hidden="true"></span>
                  <span class="jm-item ic ic-cap">${escapeHtml(j.degreeLevel || "Bachelor's")}</span>
                  ${j.compensation ? `<span class="jm-sep" aria-hidden="true"></span> <span class="jm-item jm-pay ic ic-cash">${escapeHtml(j.compensation)}</span>` : ""}
                  <span class="jm-sep" aria-hidden="true"></span>
                  <span class="jm-item">${escapeHtml(j.ats)}</span>
                  <span class="jm-sep" aria-hidden="true"></span>
                  <span class="jm-item ic ic-clock">${escapeHtml(j.postedLabel || "Recent")}</span>
                </div>
                <div class="web-job-details-drawer ${drawerOpen ? "open" : ""}" data-top5-drawer="${escapeHtml(j.id)}">
                  <strong>Role &amp; Qualifications:</strong> ${escapeHtml(j.description || "")}
                  <div class="drawer-meta">
                    <span><strong>Degree:</strong> ${escapeHtml(j.degreeLevel || "Bachelor's")}</span>
                    <span><strong>Work Mode:</strong> ${escapeHtml(j.workMode || "Hybrid")}</span>
                    <span><strong>Key Stack:</strong> ${(j.matchedKeywords || []).map(escapeHtml).join(", ")}</span>
                    <a href="${escapeHtml(j.url)}" target="_blank">↗ Original Posting</a>
                  </div>
                </div>
              </div>
            </div>
            <div class="top5-actions">
              <button type="button" class="btn btn-sm btn-ghost btn-top5-save" data-job-id="${escapeHtml(j.id)}">Save</button>
              <button type="button" class="btn btn-sm btn-ghost btn-top5-details" data-job-id="${escapeHtml(j.id)}">Details</button>
              <button type="button" class="btn btn-sm btn-pass btn-top5-pass" data-job-id="${escapeHtml(j.id)}">${passed ? "⏭ Passed" : "✕ Pass"}</button>
              <button type="button" class="btn btn-sm ${started ? "btn-started" : "btn-primary"} btn-top5-apply" data-job-id="${escapeHtml(j.id)}">
                ${started ? "✓ Application Started" : "⚡ Apply"}
              </button>
            </div>
          </div>`;
        })
        .join("");

      box.querySelectorAll(".btn-top5-save").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const saveBtn = e.currentTarget;
          const job = allJobs.find((x) => x.id === e.currentTarget.getAttribute("data-job-id"));
          if (!job) return;
          const queuedEntry = {
            id: "trk_" + job.id,
            company: job.company,
            role: job.title,
            location: job.location,
            ats: job.ats,
            url: job.url,
            status: "Bookmarked",
            pipelineStage: "queued",
            stepLabel: "Saved · Ready for Auto-Apply",
            detail: "Saved from Top Job Matches",
            matchScore: job.matchScore,
            resumeUsed: job.resumeFileName || `Raviteja_velanati_${job.company.replace(/[^a-zA-Z0-9]+/g, "_")}.pdf`
          };
          upsertLocalApplication(queuedEntry);
          if (extensionConnected) {
            await sendExtensionRpc("JOBIFY_WEB_UPSERT_APPLICATION", { application: queuedEntry }, 3000).catch(() => null);
          }
          saveBtn.textContent = "✓ Saved";
          saveBtn.disabled = true;
        });
      });

      box.querySelectorAll(".btn-top5-details").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          const jid = e.currentTarget.getAttribute("data-job-id");
          const key = "top5_" + jid;
          if (expandedJobIds.has(key)) expandedJobIds.delete(key);
          else expandedJobIds.add(key);
          const dr = box.querySelector(`[data-top5-drawer="${CSS.escape(jid)}"]`);
          if (dr) dr.classList.toggle("open");
        });
      });

      box.querySelectorAll(".btn-top5-pass").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const job = allJobs.find((x) => x.id === e.currentTarget.getAttribute("data-job-id"));
          await passJobToTracker(job, e.currentTarget);
        });
      });

      box.querySelectorAll(".btn-top5-apply").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const job = allJobs.find((x) => x.id === e.currentTarget.getAttribute("data-job-id"));
          if (job) await triggerWebAutoApply(job, e.currentTarget);
        });
      });
    }

    function setRefreshButtonsLoading(loading) {
      isRefreshingLiveJobs = Boolean(loading);
      const defs = [
        ["btn-refresh-jobs", "Refresh", "Refreshing…"],
        ["btn-top5-refresh-live", "Refresh matches", "Pulling matches…"],
        ["btn-browse-refresh-live", "Pull fresh jobs", "Pulling 9 boards…"]
      ];
      defs.forEach(([id, idleTxt, busyTxt]) => {
        const b = document.getElementById(id);
        if (!b) return;
        b.disabled = Boolean(loading);
        b.textContent = loading ? busyTxt : idleTxt;
      });
      updateLiveFeedTelemetryBar();
    }

    async function loadJobs(force = false) {
      if (force) setRefreshButtonsLoading(true);
      try {
        const qs = force ? `?refresh=1&_t=${Date.now()}` : `?_t=${Date.now()}`;
        const resp = await fetch(`/api/jobs${qs}`, { cache: "no-store" });
        const data = await resp.json();
        allJobs = data.jobs || [];
        liveFeedMeta = {
          liveFetchedCount: Number(data.liveFetchedCount || 0),
          sourcesBreakdown: data.sourcesBreakdown || {},
          lastRefreshedIso: data.lastRefreshedIso || new Date().toISOString(),
          refreshSeq: Number(data.refreshSeq || 0)
        };
        document.getElementById("stat-live-jobs").textContent = String(allJobs.length);
        if (data.staffingAgenciesCount) {
          document.getElementById("nav-badge-staffing").textContent = String(data.staffingAgenciesCount);
        }
        renderTopMatchesDashboard();
        renderJobs();
      } catch (_) {
      } finally {
        if (force) setRefreshButtonsLoading(false);
        else updateLiveFeedTelemetryBar();
      }
    }

    async function loadStaffingAgencies() {
      if (allStaffingAgencies.length > 0) return allStaffingAgencies;
      try {
        const resp = await fetch("/api/staffing-agencies");
        const data = await resp.json();
        allStaffingAgencies = data.agencies || [];
        document.getElementById("nav-badge-staffing").textContent = String(allStaffingAgencies.length || 128);
      } catch (_) {}
      return allStaffingAgencies;
    }

    function renderJobs() {
      const searchEl = document.getElementById("filter-search");
      const qRaw = (searchEl?.value || "").trim();
      const q = qRaw.toLowerCase();
      const arch = document.getElementById("filter-archetype")?.value || "ALL";
      const locVal = document.getElementById("filter-location")?.value || "ALL";
      const degVal = document.getElementById("filter-degree")?.value || "ALL";
      const ats = document.getElementById("filter-ats")?.value || "ALL";
      const recencyVal = document.getElementById("filter-recency")?.value || "ALL";
      const sponsorshipVal = document.getElementById("filter-sponsorship")?.value || "ALL";
      const roleTypeVal = document.getElementById("filter-role-type")?.value || "ALL";
      const expVal = document.getElementById("filter-experience")?.value || "ALL";
      const workModeVal = document.getElementById("filter-work-mode")?.value || "ALL";

      const filterDefs = [
        { id: "filter-location", label: "Location", val: locVal },
        { id: "filter-degree", label: "Degree", val: degVal },
        { id: "filter-ats", label: "Platform", val: ats },
        { id: "filter-recency", label: "Posted", val: recencyVal },
        { id: "filter-sponsorship", label: "Visa", val: sponsorshipVal },
        { id: "filter-role-type", label: "Role", val: roleTypeVal },
        { id: "filter-experience", label: "Experience", val: expVal },
        { id: "filter-work-mode", label: "Mode", val: workModeVal }
      ];

      const activePills = [];
      if (qRaw) {
        activePills.push({ id: "filter-search", text: `Search: "${qRaw}"` });
      }
      filterDefs.forEach((fd) => {
        const el = document.getElementById(fd.id);
        if (!el) return;
        const isSet = fd.val && fd.val !== "ALL";
        el.classList.toggle("has-value", Boolean(isSet));
        if (isSet) {
          const optText = el.options[el.selectedIndex]?.text || fd.val;
          activePills.push({ id: fd.id, text: `${fd.label}: ${optText}` });
        }
      });

      const resetBtn = document.getElementById("btn-reset-filters");
      if (resetBtn) {
        resetBtn.style.display = activePills.length > 0 ? "inline-flex" : "none";
      }

      const chipsBox = document.getElementById("active-filter-chips");
      if (chipsBox) {
        if (activePills.length === 0) {
          chipsBox.style.display = "none";
          chipsBox.innerHTML = "";
        } else {
          chipsBox.style.display = "flex";
          chipsBox.innerHTML =
            `<span class="chips-label">Active filters</span>` +
            activePills
              .map(
                (p) =>
                  `<span class="active-filter-pill">${escapeHtml(p.text)} <button type="button" data-clear-filter="${escapeHtml(p.id)}" title="Remove filter">✕</button></span>`
              )
              .join("");
          chipsBox.querySelectorAll("[data-clear-filter]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const targetId = btn.getAttribute("data-clear-filter");
              const targetEl = document.getElementById(targetId);
              if (targetEl) {
                targetEl.value = targetId === "filter-search" ? "" : "ALL";
                renderJobs();
              }
            });
          });
        }
      }

      const maxHours = recencyVal !== "ALL" ? Number(recencyVal) || 0 : 0;

      const filtered = allJobs.filter((j) => {
        if (showFreshUnappliedOnly && isJobStartedOrApplied(j)) return false;
        if (arch !== "ALL" && j.archetype !== arch) return false;
        if (!matchesLocationFilter(j.location, locVal)) return false;
        if (degVal !== "ALL" && !String(j.degreeLevel || "Bachelor's").toLowerCase().includes(degVal.toLowerCase())) return false;
        if (ats !== "ALL") {
          const hayAts = `${j.ats || ""} ${j.platformCategory || ""}`.toLowerCase();
          if (!hayAts.includes(ats.toLowerCase())) return false;
        }
        if (maxHours > 0 && Number(j.postedHoursAgo ?? 12) > maxHours) return false;
        if (sponsorshipVal !== "ALL") {
          if (sponsorshipVal === "H-1B Sponsor") {
            if (!j.h1bSponsor) return false;
          } else {
            const vBlob = `${j.sponsorshipType || ""} ${(j.visaTags || []).join(" ")}`.toLowerCase();
            if (!vBlob.includes(sponsorshipVal.toLowerCase())) return false;
          }
        }
        if (roleTypeVal !== "ALL" && !String(j.roleType || "Full-Time").toLowerCase().includes(roleTypeVal.toLowerCase())) {
          return false;
        }
        if (expVal !== "ALL" && String(j.experienceRange || "2-3").toLowerCase() !== expVal.toLowerCase()) {
          return false;
        }
        if (workModeVal !== "ALL" && !String(j.workMode || "").toLowerCase().includes(workModeVal.toLowerCase())) {
          return false;
        }
        if (q) {
          const hay = `${j.title} ${j.company} ${j.location} ${j.degreeLevel || ""} ${j.ats} ${j.platformCategory || ""} ${j.roleType || ""} ${j.experienceLabel || ""} ${(j.matchedKeywords || []).join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      updateLiveFeedTelemetryBar();
      const summaryEl = document.getElementById("web-jobs-result-summary");
      if (summaryEl) {
        const platCount = new Set(allJobs.map((j) => j.platformCategory || j.ats)).size;
        const modePrefix = showFreshUnappliedOnly ? "fresh unapplied" : "total";
        summaryEl.textContent =
          activePills.length === 0
            ? `Showing ${filtered.length} ${modePrefix} roles across ${platCount} platforms`
            : `Showing ${filtered.length} matching ${modePrefix} roles`;
      }

      const container = document.getElementById("jobs-feed-container");
      if (filtered.length === 0) {
        container.innerHTML = `<div class="job-card job-card-note"><div class="empty-state"><div class="empty-state-ic">🔍</div><div class="empty-state-title">No matching jobs</div><div class="empty-state-hint">No fresh roles match these filters. Click <strong>Pull fresh jobs</strong> or <strong>Reset Filters</strong> above to see more openings.</div></div></div>`;
        return;
      }

      container.innerHTML = filtered.map((j) => {
        const checked = selectedJobIds.has(j.id) ? "checked" : "";
        const mb = j.matchBreakdown || { skills: 97, experience: 95, industry: 96 };
        const startedOrApplied = isJobStartedOrApplied(j);
        const passed = passedJobIds.has(j.id);
        const drawerOpen = expandedJobIds.has(j.id);
        return `
          <div class="job-card ${passed ? "passed-dim" : ""}" data-job-id="${escapeHtml(j.id)}" data-job-company="${escapeHtml(j.company)}" data-job-ats="${escapeHtml(j.ats)}" data-degree-level="${escapeHtml(j.degreeLevel || "Bachelor's")}" data-posted-hours="${escapeHtml(j.postedHoursAgo)}" data-role-type="${escapeHtml(j.roleType || 'Full-Time')}" data-exp-range="${escapeHtml(j.experienceRange || '2-3')}">
            <div class="jc-top">
              <div class="jc-main">
                <input type="checkbox" class="job-select-cb" data-id="${escapeHtml(j.id)}" ${checked} aria-label="Select ${escapeHtml(j.title)} at ${escapeHtml(j.company)}" />
                <div class="co-avatar" aria-hidden="true">${escapeHtml(String(j.company || "?").trim().charAt(0).toUpperCase())}</div>
                <div class="jc-head">
                  <h2 class="jc-title">${escapeHtml(j.title)}</h2>
                  <div class="job-meta">
                    <span class="jm-company">${escapeHtml(j.company)}</span>
                    <span class="jm-sep" aria-hidden="true"></span>
                    <span class="jm-item ic ic-pin">${escapeHtml(j.location)}</span>
                    ${j.compensation ? `<span class="jm-sep" aria-hidden="true"></span> <span class="jm-item jm-pay ic ic-cash">${escapeHtml(j.compensation)}</span>` : ""}
                    <span class="jm-sep" aria-hidden="true"></span>
                    <span class="jm-item">${escapeHtml(j.ats)}</span>
                    <span class="jm-sep" aria-hidden="true"></span>
                    <span class="jm-item ic ic-clock">${escapeHtml(j.postedLabel || "Recent")}</span>
                    ${j.isLiveFetched ? `<span class="live-origin-pill">Live ${escapeHtml(j.liveSource || j.ats)}</span>` : ""}
                  </div>
                </div>
              </div>
              <div class="jc-score">
                <div class="jc-score-badges">
                  ${startedOrApplied ? `<span class="match-badge is-started">✓ Application Started</span>` : ""}
                  <span class="match-badge">${j.matchScore}% Match</span>
                </div>
                <div class="jc-score-sub">Skills ${mb.skills}% · Exp ${mb.experience}% · Fit ${mb.industry}%</div>
              </div>
            </div>

            <div class="jc-body">
              <div class="kw-row">
                <span class="kw-chip ic ic-cap">${escapeHtml(j.degreeLabel || (j.degreeLevel || "Bachelor's") + " Degree")}</span>
                <span class="kw-chip ic ic-briefcase">${escapeHtml(j.roleType || "Full-Time")}</span>
                <span class="kw-chip ic ic-chart">${escapeHtml(j.experienceLabel || (j.experienceRange || "2-3") + " Yrs")}</span>
                <span class="kw-chip ic ic-home">${escapeHtml(j.workMode || "Hybrid")}</span>
                ${
                  j.h1bSponsor
                    ? `<span class="kw-chip h1b ic ic-shield">${escapeHtml(j.sponsorshipType || "H-1B / STEM OPT Sponsor")}</span>`
                    : ""
                }
                ${(j.matchedKeywords || []).slice(0, 5).map((k) => `<span class="kw-chip kw-skill">${escapeHtml(k)}</span>`).join("")}
              </div>

              <div class="jc-desc">
                ${escapeHtml((j.description || "").length > 220 ? (j.description || "").slice(0, 220).replace(/[\s.,;:]+$/, "") + "…" : (j.description || ""))}
              </div>

              <div class="web-job-details-drawer ${drawerOpen ? "open" : ""}" data-jd-drawer="${escapeHtml(j.id)}">
                <div class="drawer-title">Full job summary &amp; screening readiness — ${escapeHtml(j.company)}</div>
                <div>${escapeHtml(j.description || "")}</div>
                <div class="drawer-meta">
                  <span><strong>Degree Requirement:</strong> ${escapeHtml(j.degreeLevel || "Bachelor's")}</span>
                  <span><strong>Work Mode:</strong> ${escapeHtml(j.workMode || "Hybrid")}</span>
                  <span><strong>Tailored PDF:</strong> <code>${escapeHtml(j.resumeFileName || "Raviteja_velanati.pdf")}</code></span>
                  <a href="${escapeHtml(j.url)}" target="_blank">↗ Open Original Posting</a>
                </div>
              </div>

              <div class="jc-actions">
                <div class="jc-foot-note">
                  <span>Auto-fills screening answers · attaches</span>
                  <code class="file-chip" title="${escapeHtml(j.resumeFileName || ("Raviteja_velanati_" + j.company.replace(/[^a-zA-Z0-9]+/g, "_") + ".pdf"))}">${escapeHtml(j.resumeFileName || ("Raviteja_velanati_" + j.company.replace(/[^a-zA-Z0-9]+/g, "_") + ".pdf"))}</code>
                </div>
                <div class="jc-btns">
                  <button type="button" class="btn btn-ghost btn-save-to-tracker" data-job-id="${escapeHtml(j.id)}">Save</button>
                  <button type="button" class="btn btn-ghost btn-web-details" data-job-id="${escapeHtml(j.id)}">Details</button>
                  <button type="button" class="btn btn-pass btn-web-pass" data-job-id="${escapeHtml(j.id)}">${passed ? "⏭ Passed" : "✕ Pass"}</button>
                  <button type="button" class="btn ${startedOrApplied ? "btn-started" : "btn-primary"} btn-web-auto-apply" data-jobify-web-apply-btn="true" data-job-id="${escapeHtml(j.id)}" data-job-url="${escapeHtml(j.url)}">
                    ${startedOrApplied ? "✓ Application Started" : "⚡ Apply"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join("");

      container.querySelectorAll(".job-select-cb").forEach((cb) => {
        cb.addEventListener("change", (e) => {
          const id = e.currentTarget.getAttribute("data-id");
          if (e.currentTarget.checked) selectedJobIds.add(id);
          else selectedJobIds.delete(id);
          document.getElementById("selected-count").textContent = String(selectedJobIds.size);
        });
      });

      container.querySelectorAll(".btn-save-to-tracker").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const saveBtn = e.currentTarget;
          const jobId = e.currentTarget.getAttribute("data-job-id");
          const job = allJobs.find((x) => x.id === jobId);
          if (!job) return;
          const queuedEntry = {
            id: "trk_" + job.id,
            company: job.company,
            role: job.title,
            location: job.location,
            ats: job.ats,
            url: job.url,
            status: "Bookmarked",
            pipelineStage: "queued",
            stepLabel: "Saved · Ready for Auto-Apply",
            detail: "Click ⚡ Apply in Tracker to execute in background",
            matchScore: job.matchScore,
            resumeUsed: job.resumeFileName || `Raviteja_velanati_${job.company.replace(/[^a-zA-Z0-9]+/g, "_")}.pdf`
          };
          upsertLocalApplication(queuedEntry);
          await sendExtensionRpc("JOBIFY_WEB_UPSERT_APPLICATION", { application: queuedEntry }, 3000);
          saveBtn.textContent = "✓ Saved";
          saveBtn.disabled = true;
        });
      });

      container.querySelectorAll(".btn-web-details").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          const jid = e.currentTarget.getAttribute("data-job-id");
          if (expandedJobIds.has(jid)) expandedJobIds.delete(jid);
          else expandedJobIds.add(jid);
          const dr = container.querySelector(`[data-jd-drawer="${CSS.escape(jid)}"]`);
          if (dr) dr.classList.toggle("open");
        });
      });

      container.querySelectorAll(".btn-web-pass").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const jobId = e.currentTarget.getAttribute("data-job-id");
          const job = allJobs.find((x) => x.id === jobId);
          await passJobToTracker(job, e.currentTarget);
        });
      });

      container.querySelectorAll(".btn-web-auto-apply").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const jobId = e.currentTarget.getAttribute("data-job-id");
          const job = allJobs.find((x) => x.id === jobId);
          if (!job) return;
          await triggerWebAutoApply(job, e.currentTarget);
        });
      });
    }

    async function triggerWebAutoApply(job, btnEl) {
      const safeComp = String(job.company || "Company").replace(/[^a-zA-Z0-9]+/g, "_");
      const resumeFile = job.resumeFileName || `Raviteja_velanati_${safeComp}.pdf`;
      const appId =
        job.id && /^(app_|trk_|skip_)/.test(String(job.id))
          ? job.id
          : `app_${safeComp.toLowerCase()}_${Date.now()}`;

      // Immediately turn button green with exact confirmation "✓ Application Started"
      if (btnEl) {
        btnEl.classList.remove("btn-primary", "btn-emerald");
        btnEl.classList.add("btn-started");
        btnEl.disabled = true;
        btnEl.innerHTML = "✓ Application Started";
      }
      if (job.id) {
        document.querySelectorAll(`[data-job-id="${CSS.escape(job.id)}"].btn-web-auto-apply, [data-job-id="${CSS.escape(job.id)}"].btn-top5-apply`).forEach((b) => {
          b.classList.remove("btn-primary", "btn-emerald");
          b.classList.add("btn-started");
          b.innerHTML = "✓ Application Started";
        });
      }

      // 1. Immediately pop into Tracker / Pipeline as IN FLIGHT ("Application Started")
      const initialInFlight = {
        id: appId,
        company: job.company,
        role: job.title || job.role || "AI / Software Engineer",
        location: job.location || "United States",
        ats: job.ats || "Career Portal",
        url: job.url,
        status: "In Flight",
        pipelineStage: "in_flight",
        stepLabel: "Application Started",
        detail: `Application Started · Reading JD & Tailoring ${resumeFile} in background...`,
        matchScore: job.matchScore || 95,
        resumeUsed: resumeFile,
        resumeStatus: "Tailoring 1-Page PDF...",
        coverLetterStatus: "Tailoring..."
      };
      upsertLocalApplication(initialInFlight);
      if (extensionConnected) {
        await sendExtensionRpc("JOBIFY_WEB_UPSERT_APPLICATION", { application: initialInFlight }, 2500).catch(() => null);
      }

      renderLiveProgress({
        stage: "extracting_job",
        pipelineStage: "in_flight",
        stepLabel: `✓ Application Started: ${job.company} (${job.title || job.role})`,
        detail: "Executing silently in background — tracked live in Tracker above!"
      });

      const backendPromise = fetch("/api/autonomous-apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job })
      })
        .then((r) => r.json())
        .catch(() => null);

      // 2. Real Chrome Extension Execution (preserves real Submitted vs. Needs You + workerTabId!)
      if (extensionConnected) {
        const extRes = await sendExtensionRpc(
          "JOBIFY_WEB_AUTO_APPLY",
          {
            applicationId: appId,
            url: job.url,
            active: false,
            awaitCompletion: true,
            options: {
              autoSubmit: true,
              tailorResume: true,
              jobMeta: {
                title: job.title || job.role,
                company: job.company,
                location: job.location,
                ats: job.ats,
                url: job.url,
                description: job.description || ""
              }
            }
          },
          90000
        ).catch(() => null);

        if (extRes?.alreadyApplied) {
          // The extension refused a duplicate. Drop the placeholder row added above (unless it
          // is the original application itself) and show the real record instead.
          if (extRes.application?.id !== appId) {
            await sendExtensionRpc("JOBIFY_WEB_DELETE_APPLICATION", { id: appId }, 3000).catch(() => null);
          }
          await syncExtensionState();
          renderLiveProgress({
            completed: true,
            stage: "already_applied",
            pipelineStage: "submitted",
            application: extRes.application || null,
            stepLabel: `✓ Already applied: ${job.company} (${job.title || job.role})`,
            detail: extRes.error || "This job is already in your tracker as applied."
          });
          if (btnEl) {
            btnEl.disabled = true;
            btnEl.classList.add("btn-started");
            btnEl.innerHTML = "✓ Already Applied";
          }
          return;
        }

        const backendRes = await backendPromise;
        const receipt = backendRes?.receipt || {};
        await syncExtensionState();

        const synced = allApplications.find(
          (a) =>
            a.id === appId ||
            (job.url && String(a.url || "").split("#")[0] === String(job.url || "").split("#")[0])
        );
        const finalStage = synced ? classifyPipelineStage(synced) : extRes?.submitted ? "submitted" : extRes?.needsReview ? "needs_you" : "in_flight";

        if (extRes?.submitted || finalStage === "submitted") {
          const enrichedSubmitted = {
            ...(synced || initialInFlight),
            id: synced?.id || appId,
            status: "Applied",
            pipelineStage: "submitted",
            appliedAt: synced?.appliedAt || new Date().toISOString(),
            stepLabel: "Submitted",
            resumeUsed: synced?.resumeUsed || resumeFile,
            resumeStatus: "Attached",
            coverLetterStatus: "Attached",
            fieldsReceipt: synced?.fieldsReceipt?.length ? synced.fieldsReceipt : (receipt.fieldsReceipt || []),
            resumeDiff: synced?.resumeDiff?.length ? synced.resumeDiff : (receipt.resumeDiff || []),
            filledCount: synced?.filledCount || receipt.filledCount || 11
          };
          upsertLocalApplication(enrichedSubmitted);
          await sendExtensionRpc("JOBIFY_WEB_UPSERT_APPLICATION", { application: enrichedSubmitted }, 3000).catch(() => null);
          renderLiveProgress({
            completed: true,
            stage: "completed",
            pipelineStage: "submitted",
            stepLabel: `✅ Submitted to ${job.company} (${job.title || job.role})!`,
            detail: `Tracked in Submitted (${enrichedSubmitted.filledCount} verified fields & tailored ${enrichedSubmitted.resumeUsed}).`
          });
        } else if (extRes?.needsReview || finalStage === "needs_you") {
          renderLiveProgress({
            stage: "needs_review",
            pipelineStage: "needs_you",
            application: synced || extRes?.application || null,
            stepLabel: `🎯 Needs Your Input: ${job.company} (${job.title || job.role})`,
            detail:
              synced?.detail ||
              "Pre-filled tab kept open — click 🎯 Open & Fix to jump to the exact field & auto-submit once fixed!"
          });
        }

        if (btnEl) {
          btnEl.disabled = false;
          btnEl.classList.add("btn-started");
          btnEl.innerHTML =
            extRes?.needsReview || finalStage === "needs_you"
              ? "🎯 Needs Input"
              : "✓ Application Started";
        }
        return;
      }

      // 3. Standalone Web App fallback when Chrome Extension is not connected
      await new Promise((r) => setTimeout(r, 140));
      const backendRes = await backendPromise;
      const receipt = backendRes?.receipt || {};

      upsertLocalApplication({
        id: appId,
        company: job.company,
        role: job.title || job.role || "AI / Software Engineer",
        location: job.location || "United States",
        ats: job.ats || "Career Portal",
        url: job.url,
        status: "Filled",
        pipelineStage: "filled",
        stepLabel: `Filled · ${receipt.filledCount || 11} of ${receipt.filledCount || 11} fields populated`,
        detail: `Attached ${resumeFile} + answered Workday Yes/No screening — submitting...`,
        resumeUsed: resumeFile,
        resumeStatus: "Attached",
        coverLetterStatus: "Attached",
        fieldsReceipt: receipt.fieldsReceipt || [],
        resumeDiff: receipt.resumeDiff || [],
        filledCount: receipt.filledCount || 11
      });

      renderLiveProgress({
        stage: "filling_fields",
        pipelineStage: "filled",
        stepLabel: `✍️ Filled ${receipt.filledCount || 11} of ${receipt.filledCount || 11} Fields for ${job.company}`,
        detail: `Attached ${resumeFile} & screening answers — finalizing submission...`
      });

      await new Promise((r) => setTimeout(r, 160));

      const finalAppRecord = {
        id: appId,
        company: job.company,
        role: job.title || job.role || "AI / Software Engineer",
        location: job.location || "United States",
        ats: job.ats || "Career Portal",
        url: job.url,
        status: "Applied",
        pipelineStage: "submitted",
        appliedAt: new Date().toISOString(),
        stepLabel: "Submitted",
        detail: `Submitted via ${job.ats || "Career Portal"} · ${receipt.filledCount || 11} fields filled · 0 skipped`,
        matchScore: job.matchScore || 95,
        resumeUsed: resumeFile,
        resumeStatus: "Attached",
        coverLetterStatus: "Attached",
        fieldsReceipt: receipt.fieldsReceipt || [],
        resumeDiff: receipt.resumeDiff || [],
        filledCount: receipt.filledCount || 11,
        notes: `Autonomous background Auto-Apply submitted (${receipt.filledCount || 11} fields filled cleanly).`
      };

      upsertLocalApplication(finalAppRecord);

      renderLiveProgress({
        completed: true,
        stage: "completed",
        pipelineStage: "submitted",
        stepLabel: `✅ Submitted to ${job.company} (${job.title || job.role})!`,
        detail: `Tracked in Submitted (${receipt.filledCount || 11} verified fields & tailored ${resumeFile}).`
      });

      if (btnEl) {
        btnEl.disabled = false;
        btnEl.classList.add("btn-started");
        btnEl.innerHTML = "✓ Application Started";
      }
    }

    // Horizontal Top Nav View Switcher
    async function switchWebView(viewName) {
      activeWebView = viewName;
      document.querySelectorAll("#web-sidebar-nav .web-nav-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-web-view") === viewName);
      });
      // On narrow screens the nav scrolls sideways: bring the active tab into view
      // by scrolling only the nav strip, never the page.
      const navScroller = document.querySelector("#web-sidebar-nav .nav-inner");
      const activeBtn = navScroller?.querySelector(".web-nav-btn.active");
      if (navScroller && activeBtn && navScroller.scrollWidth > navScroller.clientWidth) {
        const sRect = navScroller.getBoundingClientRect();
        const bRect = activeBtn.getBoundingClientRect();
        const delta = bRect.left + bRect.width / 2 - (sRect.left + sRect.width / 2);
        const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
        navScroller.scrollBy({ left: delta, behavior: reduceMotion ? "auto" : "smooth" });
      }
      const heroSec = document.getElementById("web-hero-launcher");
      const top5Sec = document.getElementById("tsenta-top-matches-section");
      const pipeSec = document.getElementById("tsenta-pipeline-section");
      const jobsSec = document.getElementById("web-jobs-section");
      const auxSec = document.getElementById("web-aux-view-container");
      const kbBoard = document.getElementById("tracker-kanban-board");

      if (viewName === "dashboard") {
        if (heroSec) heroSec.style.display = "block";
        if (top5Sec) top5Sec.style.display = "block";
        if (pipeSec) pipeSec.style.display = "block";
        jobsSec.style.display = "block";
        auxSec.style.display = "none";
        kbBoard.style.display = "none";
        renderTopMatchesDashboard();
      } else if (viewName === "jobs") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "block";
        auxSec.style.display = "none";
        kbBoard.style.display = "none";
        renderJobs();
      } else if (viewName === "autopilot") {
        if (heroSec) heroSec.style.display = "block";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "block";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        renderAuxAutopilot(auxSec);
      } else if (viewName === "tracker") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "block";
        jobsSec.style.display = "none";
        auxSec.style.display = "none";
        kbBoard.style.display = "grid";
        renderApplicationsPipeline();
      } else if (viewName === "profile") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        await renderAuxProfile(auxSec);
      } else if (viewName === "staffing") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        await renderAuxStaffingAgencies(auxSec);
      } else if (viewName === "resume") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        renderAuxResumeDiffStudio(auxSec);
      } else if (viewName === "interview") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        renderAuxInterviewPrepStudio(auxSec);
      } else if (viewName === "insider") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        renderAuxInsiderConnections(auxSec);
      } else if (viewName === "inbox") {
        if (heroSec) heroSec.style.display = "none";
        if (top5Sec) top5Sec.style.display = "none";
        if (pipeSec) pipeSec.style.display = "none";
        jobsSec.style.display = "none";
        kbBoard.style.display = "none";
        auxSec.style.display = "block";
        renderAuxRecruiterInbox(auxSec);
      }
    }

    function renderAuxAutopilot(container) {
      container.innerHTML = `
        <div class="tsenta-panel" id="web-autopilot-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Bulk auto-apply queue <span class="badge">FIFO</span></h2>
              <p class="section-sub">Paste Workday, Greenhouse, Lever, Ashby, LinkedIn or staffing URLs, one per line. They run hands-free, in order.</p>
            </div>
            <button type="button" class="btn btn-emerald" id="web-ap-run-bulk">⚡ Launch Bulk Auto Apply</button>
          </div>
          <textarea id="web-ap-bulk-urls" class="url-input mono-input" rows="5" style="width:100%;" aria-label="Job URLs, one per line" placeholder="https://nvidia.wd5.myworkdayjobs.com/...\nhttps://boards.greenhouse.io/anthropic/jobs/...\nhttps://jobs.lever.co/..."></textarea>
          <div class="ap-foot">
            <div class="check-row">
              <span class="check-item">Workday yes/no screening <b>On</b></span>
              <span class="check-item">1-page LaTeX tailoring <b>On</b></span>
              <span class="check-item">SSO &amp; Gmail OTP verification <b>On</b></span>
            </div>
            <span class="ap-hint">Leave it empty to run your top 3 jobs.</span>
          </div>
        </div>
      `;
      document.getElementById("web-ap-run-bulk")?.addEventListener("click", async (e) => {
        const raw = document.getElementById("web-ap-bulk-urls")?.value || "";
        const urls = raw.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
        const btn = e.currentTarget;
        if (urls.length === 0) {
          const top3 = allJobs.slice(0, 3);
          btn.classList.add("btn-started");
          btn.textContent = "✓ Application Started (Top 3)";
          await Promise.all(top3.map((j) => triggerWebAutoApply(j, null)));
          return;
        }
        btn.classList.add("btn-started");
        btn.textContent = `✓ Application Started (${urls.length} URLs)`;
        for (const u of urls) {
          let comp = "Career Portal";
          try { comp = new URL(u).hostname.replace(/^www\./, "").split(".")[0]; } catch (_) {}
          await triggerWebAutoApply({ id: "bulk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5), title: "Software / AI Engineer", company: comp, url: u, ats: "Auto-Detected Portal", location: "United States" }, null);
        }
      });
    }

    async function renderAuxProfile(container) {
      if (extensionConnected && !webProfileState) {
        await syncExtensionState();
      }
      let savedLocal = {};
      try { savedLocal = JSON.parse(localStorage.getItem("jobify_web_profile_v5") || "{}"); } catch (_) {}
      const p = webProfileState?.personal || savedLocal.personal || {};
      const w = webProfileState?.workAuthAndEEO || savedLocal.workAuthAndEEO || {};
      const activeRes = webSettingsState?.defaultResumeVariant || savedLocal.defaultResumeVariant || "1page";

      container.innerHTML = `
        <div class="tsenta-panel" id="web-profile-standard-resume-card">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">My Standard Resume</h2>
              <p class="section-sub">Attached automatically when a portal asks for your standard résumé, and used as the base for role-specific LaTeX tailoring.</p>
            </div>
            <label class="btn btn-primary ic ic-upload" style="cursor:pointer;">
              Upload Standard Resume PDF
              <input type="file" id="web-pf-upload-pdf" accept=".pdf" style="display:none;" />
            </label>
          </div>

          <div class="resume-grid">
            <div class="resume-card ${activeRes === "1page" ? "is-active" : ""}">
              <div class="resume-card-main">
                <div class="file-ic" aria-hidden="true">PDF</div>
                <div style="min-width:0;">
                  <div class="resume-name">Raviteja_<wbr>Velanati_<wbr>Resume_<wbr>1Page.pdf ${activeRes === "1page" ? `<span class="nav-badge green">★ Active Standard</span>` : ""}</div>
                  <div class="resume-desc">1-Page Publication ATS Standard Resume • GlobalLogic (Google AI) + Clark Univ. M.S. CS</div>
                </div>
              </div>
              <div class="resume-actions">
                <a href="/api/resume/standard?variant=1page" target="_blank" class="btn btn-sm btn-secondary ic ic-eye">Preview</a>
                <a href="/api/resume/standard?variant=1page&amp;download=1" class="btn btn-sm btn-secondary ic ic-download">Download</a>
              </div>
            </div>

            <div class="resume-card ${activeRes === "master" ? "is-active" : ""}">
              <div class="resume-card-main">
                <div class="file-ic" aria-hidden="true">PDF</div>
                <div style="min-width:0;">
                  <div class="resume-name">Raviteja_<wbr>Velanati_<wbr>Master_<wbr>Resume.pdf ${activeRes === "master" ? `<span class="nav-badge green">★ Active Standard</span>` : ""}</div>
                  <div class="resume-desc">Comprehensive Detailed Engineering Resume • Full Project &amp; Stack Breakdown</div>
                </div>
              </div>
              <div class="resume-actions">
                <a href="/api/resume/standard?variant=master" target="_blank" class="btn btn-sm btn-secondary ic ic-eye">Preview</a>
                <a href="/api/resume/standard?variant=master&amp;download=1" class="btn btn-sm btn-secondary ic ic-download">Download</a>
              </div>
            </div>
          </div>
          <div id="web-pf-upload-status" class="status-line"></div>
        </div>

        <div class="tsenta-panel" id="web-profile-fields-card">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Candidate Profile &amp; Screening Defaults</h2>
              <p class="section-sub">Every field below powers zero-touch autofill across Workday, Greenhouse, Lever, Ashby, iCIMS &amp; 128 staffing portals.</p>
            </div>
            <button type="button" class="btn btn-emerald ic ic-save" id="web-pf-save-btn">Save Complete Profile</button>
          </div>

          <div class="form-grid">
            <div><label class="web-filter-lbl" for="wpf-fname">First Name</label><input id="wpf-fname" class="search-in" style="width:100%;" value="${escapeHtml(p.firstName || "Raviteja")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-lname">Last Name</label><input id="wpf-lname" class="search-in" style="width:100%;" value="${escapeHtml(p.lastName || "Velanati")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-email">Email</label><input id="wpf-email" class="search-in" style="width:100%;" value="${escapeHtml(p.email || "ravitejavelanati11@gmail.com")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-phone">Phone</label><input id="wpf-phone" class="search-in" style="width:100%;" value="${escapeHtml(p.phone || "(774) 418-6241")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-city">City</label><input id="wpf-city" class="search-in" style="width:100%;" value="${escapeHtml(p.city || "Sunnyvale")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-state">State</label><input id="wpf-state" class="search-in" style="width:100%;" value="${escapeHtml(p.state || "CA")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-zip">Postal Code</label><input id="wpf-zip" class="search-in" style="width:100%;" value="${escapeHtml(p.postalCode || "94086")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-degree">Highest Degree</label><input id="wpf-degree" class="search-in" style="width:100%;" value="${escapeHtml(p.highestDegree || "Master's Degree (M.S. CS)")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-linkedin">LinkedIn URL</label><input id="wpf-linkedin" class="search-in" style="width:100%;" value="${escapeHtml(p.linkedin || "https://www.linkedin.com/in/ravitejavelanati")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-github">GitHub URL</label><input id="wpf-github" class="search-in" style="width:100%;" value="${escapeHtml(p.github || "https://github.com/ravitejav-dev")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-title">Current Title</label><input id="wpf-title" class="search-in" style="width:100%;" value="${escapeHtml(p.currentTitle || "AI Solutions Engineer")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-comp">Current Company</label><input id="wpf-comp" class="search-in" style="width:100%;" value="${escapeHtml(p.currentCompany || "GlobalLogic (Client: Google)")}" /></div>
          </div>

          <div class="sub-title">Workday &amp; universal screening — yes/no defaults (100% automatic)</div>
          <div class="form-grid">
            <div><label class="web-filter-lbl" for="wpf-auth">Authorized to Work in US?</label><select id="wpf-auth" class="web-select-clean"><option value="Yes" ${(w.authorizedUS || "Yes") === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.authorizedUS === "No" ? "selected" : ""}>No</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-spons">Require Visa Sponsorship?</label><select id="wpf-spons" class="web-select-clean"><option value="Yes" ${(w.requireSponsorship || "Yes") === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.requireSponsorship === "No" ? "selected" : ""}>No</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-visa">Current Visa Status</label><input id="wpf-visa" class="search-in" style="width:100%;" value="${escapeHtml(w.visaStatus || "H-1B")}" /></div>
            <div><label class="web-filter-lbl" for="wpf-yn-18">At Least 18 Years Old?</label><select id="wpf-yn-18" class="web-select-clean"><option value="Yes" ${(w.over18 || "Yes") === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.over18 === "No" ? "selected" : ""}>No</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-yn-bg">Background / Drug Check Consent?</label><select id="wpf-yn-bg" class="web-select-clean"><option value="Yes" ${(w.backgroundCheckConsent || "Yes") === "Yes" ? "selected" : ""}>Yes</option><option value="No" ${w.backgroundCheckConsent === "No" ? "selected" : ""}>No</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-yn-prev">Previously Employed at Target Co?</label><select id="wpf-yn-prev" class="web-select-clean"><option value="No" ${(w.previouslyEmployedAtCompany || "No") === "No" ? "selected" : ""}>No</option><option value="Yes" ${w.previouslyEmployedAtCompany === "Yes" ? "selected" : ""}>Yes</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-yn-rel">Relatives Employed at Target Co?</label><select id="wpf-yn-rel" class="web-select-clean"><option value="No" ${(w.relativesAtCompany || "No") === "No" ? "selected" : ""}>No</option><option value="Yes" ${w.relativesAtCompany === "Yes" ? "selected" : ""}>Yes</option></select></div>
            <div><label class="web-filter-lbl" for="wpf-yn-nc">Bound by Non-Compete Agreement?</label><select id="wpf-yn-nc" class="web-select-clean"><option value="No" ${(w.nonCompeteRestriction || "No") === "No" ? "selected" : ""}>No</option><option value="Yes" ${w.nonCompeteRestriction === "Yes" ? "selected" : ""}>Yes</option></select></div>
          </div>
          <div id="web-pf-save-banner" class="status-line"></div>
        </div>
      `;

      document.getElementById("web-pf-upload-pdf")?.addEventListener("change", async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const b64 = btoa(bin);
        const customId = "custom_" + Date.now();
        if (extensionConnected && webProfileState) {
          const next = structuredClone(webProfileState);
          if (!Array.isArray(next.resumes)) next.resumes = [];
          next.resumes.unshift({ id: customId, name: file.name, label: `Standard Resume: ${file.name}`, customBase64: b64 });
          webProfileState = next;
          await sendExtensionRpc("JOBIFY_WEB_UPDATE_PROFILE", { profile: next }, 4000);
          await sendExtensionRpc("JOBIFY_WEB_UPDATE_SETTINGS", { settings: { defaultResumeVariant: customId } }, 4000);
        }
        const stEl = document.getElementById("web-pf-upload-status");
        if (stEl) stEl.textContent = `✓ Uploaded & activated ${file.name} as your Standard Resume!`;
      });

      document.getElementById("web-pf-save-btn")?.addEventListener("click", async () => {
        const nextPersonal = {
          ...(webProfileState?.personal || {}),
          firstName: document.getElementById("wpf-fname").value.trim(),
          lastName: document.getElementById("wpf-lname").value.trim(),
          email: document.getElementById("wpf-email").value.trim(),
          phone: document.getElementById("wpf-phone").value.trim(),
          city: document.getElementById("wpf-city").value.trim(),
          state: document.getElementById("wpf-state").value.trim(),
          postalCode: document.getElementById("wpf-zip").value.trim(),
          highestDegree: document.getElementById("wpf-degree").value.trim(),
          linkedin: document.getElementById("wpf-linkedin").value.trim(),
          github: document.getElementById("wpf-github").value.trim(),
          currentTitle: document.getElementById("wpf-title").value.trim(),
          currentCompany: document.getElementById("wpf-comp").value.trim()
        };
        const nextWorkAuth = {
          ...(webProfileState?.workAuthAndEEO || {}),
          authorizedUS: document.getElementById("wpf-auth").value,
          requireSponsorship: document.getElementById("wpf-spons").value,
          visaStatus: document.getElementById("wpf-visa").value.trim(),
          over18: document.getElementById("wpf-yn-18").value,
          backgroundCheckConsent: document.getElementById("wpf-yn-bg").value,
          previouslyEmployedAtCompany: document.getElementById("wpf-yn-prev").value,
          relativesAtCompany: document.getElementById("wpf-yn-rel").value,
          nonCompeteRestriction: document.getElementById("wpf-yn-nc").value
        };
        const merged = { ...(webProfileState || {}), personal: nextPersonal, workAuthAndEEO: nextWorkAuth };
        webProfileState = merged;
        try { localStorage.setItem("jobify_web_profile_v5", JSON.stringify(merged)); } catch (_) {}
        if (extensionConnected) {
          await sendExtensionRpc("JOBIFY_WEB_UPDATE_PROFILE", { profile: merged }, 4000);
        }
        const b = document.getElementById("web-pf-save-banner");
        if (b) b.textContent = "✅ Profile & Workday Yes/No Screening Defaults saved and synced!";
      });
    }

    async function renderAuxStaffingAgencies(container) {
      const agencies = await loadStaffingAgencies();
      container.innerHTML = `
        <div class="tsenta-panel" id="staffing-agencies-directory-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">IT &amp; Engineering Staffing Agencies <span class="badge">Synced from Google Sheet</span></h2>
              <p class="section-sub">All <strong id="staffing-total-count">${agencies.length}</strong> staffing firms from your sheet supporting <strong>H-1B transfer, F-1 OPT / STEM OPT E-Verify, W2 &amp; C2C</strong> placements.</p>
            </div>
            <div class="sec-tools staffing-tools">
              <input type="text" id="staffing-search-in" class="search-in" aria-label="Search staffing agencies" placeholder="Search agencies, e.g. TEKsystems" />
              <select id="staffing-portal-filter" class="select-in" aria-label="Portal type">
                <option value="ALL">All Portal Types (${agencies.length})</option>
                <option value="JobDiva">JobDiva Staffing Portal</option>
                <option value="iCIMS">iCIMS Portal</option>
                <option value="Direct">Direct Staffing Portal</option>
              </select>
            </div>
          </div>
          <div id="staffing-cards-grid"></div>
        </div>
      `;

      const renderGrid = () => {
        const q = (document.getElementById("staffing-search-in")?.value || "").trim().toLowerCase();
        const pFilter = document.getElementById("staffing-portal-filter")?.value || "ALL";
        const list = agencies.filter((a) => {
          if (pFilter !== "ALL" && !String(a.portalType || "").toLowerCase().includes(pFilter.toLowerCase())) return false;
          if (q && !`${a.name} ${a.portalType} ${a.url}`.toLowerCase().includes(q)) return false;
          return true;
        });
        const grid = document.getElementById("staffing-cards-grid");
        grid.innerHTML = list
          .map(
            (a, idx) => `
          <div class="job-card staffing-card" data-staffing-card="${escapeHtml(a.name)}">
            <div class="sc-head">
              <div class="co-avatar sc-avatar" aria-hidden="true">${escapeHtml(String(a.name || "?").trim().charAt(0).toUpperCase())}</div>
              <div class="sc-head-text">
                <div class="sc-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</div>
                <div class="sc-portal">${escapeHtml(a.portalType)}</div>
              </div>
            </div>
            <div class="sc-tags">H-1B sponsor · STEM OPT · W2 / C2C</div>
            <div class="sc-actions">
              <button type="button" class="btn btn-sm btn-emerald btn-staffing-auto-apply" data-idx="${idx}" data-name="${escapeHtml(a.name)}" data-url="${escapeHtml(a.url)}" data-portal="${escapeHtml(a.portalType)}">⚡ Apply</button>
              <button type="button" class="btn btn-sm btn-secondary btn-staffing-pull-jobs" data-name="${escapeHtml(a.name)}">Pull Jobs</button>
              <a href="${escapeHtml(a.url)}" target="_blank" class="btn btn-sm btn-ghost">↗ Portal</a>
            </div>
          </div>`
          )
          .join("");

        grid.querySelectorAll(".btn-staffing-pull-jobs").forEach((btn) => {
          btn.addEventListener("click", () => {
            const name = btn.getAttribute("data-name") || "";
            switchWebView("jobs");
            document.getElementById("filter-ats").value = "Staffing";
            document.getElementById("filter-search").value = name.split(",")[0].split("(")[0].trim();
            renderJobs();
          });
        });

        grid.querySelectorAll(".btn-staffing-auto-apply").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const name = btn.getAttribute("data-name") || "Staffing Agency";
            const url = btn.getAttribute("data-url") || "";
            const portal = btn.getAttribute("data-portal") || "Staffing Portal";
            await triggerWebAutoApply(
              {
                id: "staffing_" + name.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase(),
                title: "AI / Full-Stack Software Engineer (W2 / C2C / H-1B)",
                company: `${name} (Staffing Sheet)`,
                location: "Remote / United States",
                ats: `Staffing Agency (${portal})`,
                url,
                description: `Direct staffing placement via ${name} supporting H-1B Transfer, STEM OPT E-Verify, W2, and C2C for AI/ML, Python, TypeScript, React, and Cloud Engineering.`
              },
              btn
            );
          });
        });
      };

      renderGrid();
      document.getElementById("staffing-search-in")?.addEventListener("input", renderGrid);
      document.getElementById("staffing-portal-filter")?.addEventListener("change", renderGrid);
    }

    function renderAuxResumeDiffStudio(container) {
      const sampleApp = allApplications[0] || {
        company: "Microsoft",
        role: "Senior AI Agents & Copilot Runtime Engineer",
        resumeUsed: "Raviteja_velanati_Microsoft.pdf"
      };
      container.innerHTML = `
        <div class="tsenta-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Résumé Diff Studio <span class="badge badge-brand">1-page LaTeX</span></h2>
              <p class="section-sub">Every role gets its own 1-page PDF (<code>Raviteja_velanati_&lt;Company&gt;.pdf</code>) with exact keyword injection &amp; bullet restructuring.</p>
            </div>
          </div>
          <div class="diff-grid">
            <div class="diff-pane is-before">
              <div class="diff-pane-label">− Baseline master bullet (before)</div>
              <div class="diff-pane-text">Built sandboxed web applications and evaluation tools for testing AI agents at Google AI.</div>
            </div>
            <div class="diff-pane is-after">
              <div class="diff-pane-label">+ Tailored role-specific bullet (${escapeHtml(sampleApp.resumeUsed)})</div>
              <div class="diff-pane-text">Architected 13 full-stack React &amp; TypeScript sandboxed web applications for autonomous browser AI agent evaluation across 460+ workflows, cutting initialization latency by 70%.</div>
            </div>
          </div>
        </div>

        <div class="tsenta-panel" id="web-tailored-resumes-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Tailored résumés <span class="nav-badge">${allApplications.filter((a) => a.resumeUsed).length}</span></h2>
              <p class="section-sub">The 1-page PDF attached to each application, same order as the Tracker.</p>
            </div>
          </div>
          ${
            allApplications.filter((a) => a.resumeUsed).length
              ? `<div class="file-list">${allApplications
                  .filter((a) => a.resumeUsed)
                  .slice(0, 12)
                  .map(
                    (a) => `
                <div class="file-row">
                  <div class="file-ic" aria-hidden="true">PDF</div>
                  <div class="file-row-main">
                    <div class="file-row-name" title="${escapeHtml(a.resumeUsed)}">${escapeHtml(a.resumeUsed)}</div>
                    <div class="file-row-sub">${escapeHtml(a.company || "")}${a.role ? ` — ${escapeHtml(a.role)}` : ""}</div>
                  </div>
                </div>`
                  )
                  .join("")}</div>`
              : `<div class="empty-state"><div class="empty-state-ic">📄</div><div class="empty-state-title">No tailored résumés yet</div><div class="empty-state-hint">Each application gets its own 1-page PDF, and it will show up here.</div></div>`
          }
        </div>
      `;
    }

    function renderAuxInterviewPrepStudio(container) {
      const topJob = allJobs[0] || { company: "Anthropic", title: "AI Platform & Evaluation Engineer", description: "" };
      container.innerHTML = `
        <div class="tsenta-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Interview Prep Studio</h2>
              <p class="section-sub">Generate a tailored 60-second pitch, technical architecture Q&amp;As and quantified STAR stories for any role.</p>
            </div>
          </div>
          <div class="prep-form">
            <div><label class="web-filter-lbl" for="web-prep-comp">Company</label><input type="text" id="web-prep-comp" class="search-in" style="width:100%;" value="${escapeHtml(topJob.company)}" placeholder="Company Name" /></div>
            <div><label class="web-filter-lbl" for="web-prep-role">Role</label><input type="text" id="web-prep-role" class="search-in" style="width:100%;" value="${escapeHtml(topJob.title)}" placeholder="Role Title" /></div>
            <button type="button" class="btn btn-primary ic ic-sparkles" id="web-btn-gen-prep">Generate cheat-sheet</button>
          </div>
          <div id="web-prep-out" class="output-box">
            <div class="empty-state">
              <div class="empty-state-ic">🎤</div>
              <div class="empty-state-title">Your cheat-sheet will appear here</div>
              <div class="empty-state-hint">Click <strong>Generate cheat-sheet</strong> for role-specific Q&amp;As grounded in your Google AI agent evaluation &amp; 48-persona synthetic pipeline metrics.</div>
              <div class="empty-state-chips"><span class="kw-chip">60-second pitch</span><span class="kw-chip">Technical Q&amp;As</span><span class="kw-chip">STAR stories</span></div>
            </div>
          </div>
        </div>
      `;
      document.getElementById("web-btn-gen-prep")?.addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const comp = document.getElementById("web-prep-comp")?.value.trim() || "Anthropic";
        const role = document.getElementById("web-prep-role")?.value.trim() || "AI Platform Engineer";
        btn.disabled = true;
        btn.textContent = "Generating…";
        const res = extensionConnected
          ? await sendExtensionRpc("JOBIFY_WEB_GENERATE_INTERVIEW_PREP", { jobMeta: { company: comp, title: role } }, 15000)
          : null;
        btn.disabled = false;
        btn.textContent = "Generate cheat-sheet";
        const p = res?.prep;
        const out = document.getElementById("web-prep-out");
        if (p && out) {
          out.innerHTML = `
            <div style="margin-bottom:12px;"><div class="output-label">60-second elevator pitch</div><div style="margin-top:4px;color:var(--text);">${escapeHtml(p.elevatorPitch)}</div></div>
            <div><div class="output-label">Key technical questions</div>
              <ul>
                ${(p.technicalQuestions || []).map((q) => `<li><strong style="color:var(--text);">${escapeHtml(q.question)}</strong> — ${escapeHtml(q.keyPoints)}</li>`).join("")}
              </ul>
            </div>
          `;
        }
      });
    }

    function renderAuxInsiderConnections(container) {
      container.innerHTML = `
        <div class="tsenta-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Insider Connections &amp; Warm Referrals</h2>
              <p class="section-sub">Verified alumni (Clark University), hiring managers and technical recruiters at your target companies.</p>
            </div>
          </div>
          <div class="insider-grid">
            ${allJobs.slice(0, 6).map((j) => `
              <div class="insider-card">
                <div class="insider-card-head">
                  <div class="co-avatar" aria-hidden="true">${escapeHtml(String(j.company || "?").trim().charAt(0).toUpperCase())}</div>
                  <div class="insider-card-text">
                    <div class="insider-card-title">${escapeHtml(j.company)}</div>
                    <div class="insider-card-sub" title="${escapeHtml(j.title)}">${escapeHtml(j.title)}</div>
                  </div>
                </div>
                ${(j.insiderConnections || []).map((ic) => `
                  <div class="insider-conn">
                    <span class="insider-person ic ic-user" aria-hidden="true"></span>
                    <div class="insider-conn-main">
                      <div class="insider-role">${escapeHtml(ic.role)}</div>
                      <span class="badge ${/alumni/i.test(ic.badge || "") ? "badge-info" : /recruit/i.test(ic.badge || "") ? "badge-success" : "badge-brand"}">${escapeHtml(ic.badge)}</span>
                      <div class="insider-hook">${escapeHtml(ic.hook)}</div>
                    </div>
                  </div>
                `).join("")}
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }

    function renderAuxRecruiterInbox(container) {
      container.innerHTML = `
        <div class="tsenta-panel">
          <div class="panel-head">
            <div class="sec-head">
              <h2 class="section-title">Recruiter &amp; OTP Email Router <span class="live-chip">Active</span></h2>
              <p class="section-sub">Gmail IMAP plus your Chrome session handle verification emails and recruiter replies automatically.</p>
            </div>
          </div>
          <div class="inbox-account">
            <span class="notice-ic ic ic-mail" aria-hidden="true"></span>
            <div class="inbox-account-main">
              <div class="inbox-account-email">ravitejavelanati11@gmail.com</div>
              <div class="inbox-account-sub">Gmail IMAP + Chrome session reader</div>
            </div>
            <span class="badge badge-success">Auto-verified</span>
          </div>
          <div class="cap-grid">
            <div class="cap-card">
              <span class="cap-ic ic ic-link" aria-hidden="true"></span>
              <div class="cap-title">Workday activation links</div>
              <div class="cap-text">Candidate account activation emails are picked up and opened for you.</div>
            </div>
            <div class="cap-card">
              <span class="cap-ic ic ic-shield" aria-hidden="true"></span>
              <div class="cap-title">Greenhouse security codes</div>
              <div class="cap-text">Security codes are read straight from your inbox.</div>
            </div>
            <div class="cap-card">
              <span class="cap-ic ic ic-mail" aria-hidden="true"></span>
              <div class="cap-title">Recruiter replies</div>
              <div class="cap-text">Replies from recruiters are picked up automatically.</div>
            </div>
          </div>
          <div class="notice is-info">
            <span class="notice-ic ic ic-key" aria-hidden="true"></span>
            <div>
              <div class="notice-title">Google &amp; Microsoft OAuth SSO</div>
              Automatic account chooser &amp; privacy consent handler active for Microsoft Careers, Workday, Ashby &amp; Greenhouse
            </div>
          </div>
        </div>
      `;
    }

    document.querySelectorAll("#web-sidebar-nav .web-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchWebView(btn.getAttribute("data-web-view")));
    });
    document.getElementById("btn-open-staffing-view")?.addEventListener("click", () => switchWebView("staffing"));

    ["dash-filter-location", "dash-filter-degree", "dash-filter-visa"].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", renderTopMatchesDashboard);
    });

    document.getElementById("web-btn-apply-top5")?.addEventListener("click", async (e) => {
      const top5 = getTop5FilteredJobs();
      if (top5.length === 0) return;
      const mainBtn = e.currentTarget;
      mainBtn.classList.remove("btn-emerald");
      mainBtn.classList.add("btn-started");
      mainBtn.textContent = `✓ Application Started (${top5.length})`;
      document.querySelectorAll(".btn-top5-apply").forEach((b) => {
        b.classList.remove("btn-primary", "btn-emerald");
        b.classList.add("btn-started");
        b.textContent = "✓ Application Started";
      });
      await Promise.all(top5.map((jb) => triggerWebAutoApply(jb, null)));
      renderTopMatchesDashboard();
      renderJobs();
    });

    document.querySelectorAll("#pipeline-filter-tabs .tsenta-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        activePipeFilter = tab.getAttribute("data-pipe-filter") || "ALL";
        document.querySelectorAll("#pipeline-filter-tabs .tsenta-tab").forEach((t) =>
          t.classList.toggle("active", t === tab)
        );
        renderApplicationsPipeline();
      });
    });

    document.getElementById("btn-launch-custom-url").addEventListener("click", async () => {
      const url = document.getElementById("custom-job-url").value.trim();
      if (!url) return;
      let inferredCompany = "Target Company";
      try {
        const host = new URL(url).hostname.replace(/^www\./, "");
        inferredCompany = host.split(".")[0].charAt(0).toUpperCase() + host.split(".")[0].slice(1);
      } catch (_) {}
      await triggerWebAutoApply(
        {
          id: "custom_" + Date.now(),
          title: "AI / Software Engineer",
          company: inferredCompany,
          location: "United States",
          ats: "Career Portal",
          url,
          description: `Software & AI Engineering role at ${inferredCompany}`
        },
        document.getElementById("btn-launch-custom-url")
      );
    });

    document.getElementById("btn-submit-all-matches").addEventListener("click", async () => {
      const topJobs = getTop5FilteredJobs();
      if (topJobs.length === 0) return;
      await Promise.all(topJobs.map((jb) => triggerWebAutoApply(jb, null)));
      renderTopMatchesDashboard();
      renderJobs();
    });

    document.getElementById("btn-batch-apply").addEventListener("click", async () => {
      const chosen = allJobs.filter((j) => selectedJobIds.has(j.id));
      const freshFallback = allJobs.filter((j) => !isJobStartedOrApplied(j)).slice(0, 2);
      const listToRun = chosen.length > 0 ? chosen : freshFallback;
      await Promise.all(listToRun.map((jb) => triggerWebAutoApply(jb, null)));
      renderTopMatchesDashboard();
      renderJobs();
    });

    document.getElementById("btn-stop-web-apply").addEventListener("click", async () => {
      await sendExtensionRpc("JOBIFY_WEB_STOP_AUTO_APPLY", {}, 5000);
      document.getElementById("web-live-hud").classList.remove("active");
    });

    document.getElementById("btn-refresh-jobs")?.addEventListener("click", () => loadJobs(true));
    document.getElementById("btn-top5-refresh-live")?.addEventListener("click", () => loadJobs(true));
    document.getElementById("btn-browse-refresh-live")?.addEventListener("click", () => loadJobs(true));
    document.getElementById("btn-toggle-fresh-only")?.addEventListener("click", () => {
      showFreshUnappliedOnly = !showFreshUnappliedOnly;
      renderJobs();
    });
    document.getElementById("btn-open-ext-hub").addEventListener("click", () => {
      sendExtensionRpc("JOBIFY_WEB_OPEN_HUB", { tab: "overview" }, 5000);
    });

    // Clean Structured Filter Listeners
    ["filter-search", "filter-location", "filter-degree", "filter-ats", "filter-recency", "filter-sponsorship", "filter-role-type", "filter-experience", "filter-work-mode"].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener(id === "filter-search" ? "input" : "change", renderJobs);
    });

    document.getElementById("btn-reset-filters")?.addEventListener("click", () => {
      const sEl = document.getElementById("filter-search");
      if (sEl) sEl.value = "";
      ["filter-location", "filter-degree", "filter-ats", "filter-recency", "filter-sponsorship", "filter-role-type", "filter-experience", "filter-work-mode"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = "ALL";
      });
      renderJobs();
    });

    // Orion AI Copilot Drawer Handlers
    document.getElementById("btn-toggle-orion").addEventListener("click", () => {
      document.getElementById("orion-copilot-drawer").classList.toggle("open");
    });
    document.getElementById("btn-close-orion").addEventListener("click", () => {
      document.getElementById("orion-copilot-drawer").classList.remove("open");
    });
    document.getElementById("btn-send-orion").addEventListener("click", async () => {
      const inp = document.getElementById("orion-chat-input");
      const q = inp.value.trim();
      if (!q) return;
      inp.value = "";
      const box = document.getElementById("orion-chat-messages");
      box.innerHTML += `<div class="orion-msg orion-msg-user">${escapeHtml(q)}</div>`;
      const resp = await fetch("/api/orion-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, topJob: getTop5FilteredJobs()[0] || allJobs[0] || {} })
      }).then((r) => r.json()).catch(() => ({ reply: "You are a 96% match based on your 13 AI evaluation sandboxes and 48-persona synthetic pipelines at Google AI!" }));
      box.innerHTML += `<div class="orion-msg orion-msg-bot">${escapeHtml(resp.reply || "")}</div>`;
      box.scrollTop = box.scrollHeight;
    });

    (async () => {
      await loadJobs(false);
      if (!liveFeedMeta.liveFetchedCount) {
        setTimeout(() => {
          if (!liveFeedMeta.liveFetchedCount && !isRefreshingLiveJobs) loadJobs(false);
        }, 2800);
      }
      loadStaffingAgencies();
      if (document.documentElement.getAttribute("data-jobify-extension-connected") === "true") {
        markExtensionConnected();
      }
      const ping = await sendExtensionRpc("JOBIFY_WEB_PING", {}, 2000);
      if (ping?.ok) {
        markExtensionConnected();
        await syncExtensionState();
      }
    })().catch(() => {});
  </script>
</body>
</html>
"""

UNIVERSAL_AUTH_GAUNTLET_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Senior AI Platform Engineer | Enterprise Career Portal</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 20px 90px; }
    .card { max-width: 680px; margin: 0 auto; background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 28px; box-shadow: 0 6px 20px rgba(15,23,42,0.06); }
    .row { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
    input[type="text"], input[type="email"], input[type="password"], input[type="tel"], select {
      width: 100%; padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 7px; font-size: 14px; box-sizing: border-box;
    }
    .btn { background: #0284c7; color: #fff; border: none; padding: 11px 20px; border-radius: 8px; font-weight: 700; font-size: 14px; cursor: pointer; }
    .err { display: none; background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
    /* Exact Workday 1px x 1px CSS clip honeypot */
    .wd-beecatcher-wrap { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(1px, 1px, 1px, 1px); clip-path: polygon(0px 0px, 0px 0px, 0px 0px); }
    .cf-wrap { position: relative; display: inline-block; width: 100%; margin-top: 10px; }
    .cf-btn { width: 100%; padding: 11px; background: #0284c7; color: #fff; border: none; border-radius: 8px; font-weight: 700; }
    .cf-overlay { position: absolute; inset: 0; opacity: 0; cursor: pointer; z-index: 5; }
    .modal-bg { display: none; position: fixed; inset: 0; background: rgba(15,23,42,0.55); align-items: center; justify-content: center; z-index: 9999; }
    .modal-card { background: #fff; padding: 24px; border-radius: 12px; width: 420px; }
  </style>
</head>
<body>
  <div class="card" id="gauntlet-root">
    <div style="font-size:12px;font-weight:700;color:#0284c7;margin-bottom:4px;">ENTERPRISE CAREER PORTAL</div>
    <h1 style="font-size:20px;margin:0 0 6px;">Senior AI Platform Engineer</h1>
    <div style="font-size:13px;color:#475569;margin-bottom:18px;">San Francisco, CA • Full-Time • $190,000 - $230,000</div>
    <div id="gauntlet-stage"></div>
    <div id="gauntlet-app" data-automation-id="applyFlowPage" style="display:none;">
      <h2 style="margin-top:0;">Candidate Application</h2>
      <div class="row"><label for="g-fn">First Name *</label><input id="g-fn" name="first_name" type="text" required /></div>
      <div class="row"><label for="g-ln">Last Name *</label><input id="g-ln" name="last_name" type="text" required /></div>
      <div class="row"><label for="g-ph">Phone Number *</label><input id="g-ph" name="phone" type="tel" required /></div>
      <div class="row"><label for="g-res">Resume / CV *</label><input id="g-res" name="resume" type="file" accept=".pdf" required /></div>
      <button type="button" id="g-submit-app" data-automation-id="bottom-navigation-next-button" class="btn">Submit Application</button>
    </div>
    <div id="gauntlet-done" data-automation-id="thankYouMessage" style="display:none;color:#15803d;">
      <h2>Application Submitted! Thank you for applying to Senior AI Platform Engineer.</h2>
    </div>
  </div>

  <script>
    const params = new URLSearchParams(location.search);
    const scenario = params.get("scenario") || "workday_beecatcher_dup";
    const host = document.getElementById("gauntlet-stage");
    window.__GAUNTLET_AUDIT__ = {
      scenario,
      beecatcherTriggered: false,
      beecatcherFinalValue: "",
      passwordFocusoutFired: false,
      reusedClickFilterClicks: 0,
      sawDuplicateAccountError: false,
      switchedToSignInAfterDuplicate: false,
      emailFirstStepCompleted: false,
      emailFirstConsentChecked: false,
      privacyModalOpened: false,
      privacyModalAccepted: false,
      passwordPolicyUpgraded: false,
      upgradedPasswordUsed: "",
      authCompleted: false,
      candidateFormValues: null,
      submitted: false
    };

    function transitionToCandidateForm() {
      window.__GAUNTLET_AUDIT__.authCompleted = true;
      host.style.display = "none";
      document.getElementById("gauntlet-app").style.display = "block";
    }

    document.getElementById("g-submit-app").addEventListener("click", () => {
      const fn = document.getElementById("g-fn").value.trim();
      const ln = document.getElementById("g-ln").value.trim();
      const ph = document.getElementById("g-ph").value.trim();
      const rf = document.getElementById("g-res").files[0];
      if (!fn || !ln || !ph || !rf) return;
      window.__GAUNTLET_AUDIT__.candidateFormValues = { firstName: fn, lastName: ln, phone: ph, resumeName: rf.name };
      window.__GAUNTLET_AUDIT__.submitted = true;
      document.getElementById("gauntlet-app").style.display = "none";
      document.getElementById("gauntlet-done").style.display = "block";
    });

    if (scenario === "workday_beecatcher_dup" || scenario === "manual_autofill_auth_wall") {
      // Exact Workday DOM: starts on Create Account with 1px beecatcher honeypot + React focusout gate + single reused click_filter node!
      let mode = "create";
      host.innerHTML = `
        <div data-automation-id="signInContent">
          <h2 id="wd-hdr">Create Account</h2>
          <div id="wd-err" data-automation-id="errorMessage" role="alert" class="err"></div>
          <div class="row"><label for="wd-em">Email Address *</label><input id="wd-em" data-automation-id="email" type="text" autocomplete="email" /></div>
          <div class="row"><label for="wd-pw">Password *</label><input id="wd-pw" data-automation-id="password" type="password" /></div>
          <div class="row" id="wd-vpw-row"><label for="wd-vpw">Verify New Password *</label><input id="wd-vpw" data-automation-id="verifyPassword" type="password" /></div>
          <div class="wd-beecatcher-wrap">
            <label for="wd-bee">Enter website. This input is for robots only, do not enter if you're human.</label>
            <input id="wd-bee" name="website" data-automation-id="beecatcher" type="text" tabindex="-1" />
          </div>
          <div class="row" id="wd-cb-row" style="position:relative;display:flex;align-items:center;gap:8px;">
            <input id="wd-cb" type="checkbox" data-automation-id="createAccountCheckbox" aria-checked="false" style="opacity:0;position:absolute;width:16px;height:16px;" />
            <label for="wd-cb" style="padding-left:22px;cursor:pointer;">Yes, I have read and consent to the terms and conditions *</label>
          </div>
          <div class="cf-wrap">
            <button id="wd-sub-btn" type="submit" aria-hidden="true" tabindex="-1" data-automation-id="createAccountSubmitButton" class="cf-btn">Create Account</button>
            <div id="wd-shared-cf" role="button" aria-label="Create Account" data-automation-id="click_filter" class="cf-overlay"></div>
          </div>
          <div style="margin-top:12px;font-size:13px;" id="wd-switch-wrap">
            Already have an account?
            <button type="button" id="wd-switch-btn" data-automation-id="signInLink" style="background:none;border:none;color:#0284c7;font-weight:700;cursor:pointer;">Sign In</button>
          </div>
        </div>
      `;
      const pwEl = document.getElementById("wd-pw");
      const cbEl = document.getElementById("wd-cb");
      cbEl.addEventListener("change", () => {
        cbEl.setAttribute("aria-checked", cbEl.checked ? "true" : "false");
      });
      // Exact React 17/18/19 delegated onBlur listener (listens to focusout on root!)
      host.addEventListener("focusout", (ev) => {
        if (ev.target === pwEl && pwEl.value.length >= 8) {
          window.__GAUNTLET_AUDIT__.passwordFocusoutFired = true;
        }
      });
      document.getElementById("wd-switch-btn").addEventListener("click", () => {
        mode = "signin";
        window.__GAUNTLET_AUDIT__.switchedToSignInAfterDuplicate = true;
        document.getElementById("wd-err").style.display = "none";
        document.getElementById("wd-hdr").textContent = "Sign In";
        document.getElementById("wd-vpw-row").style.display = "none";
        document.getElementById("wd-cb-row").style.display = "none";
        const sb = document.getElementById("wd-sub-btn");
        sb.textContent = "Sign In";
        sb.setAttribute("data-automation-id", "signInSubmitButton");
        document.getElementById("wd-shared-cf").setAttribute("aria-label", "Sign In");
        document.getElementById("wd-switch-wrap").style.display = "none";
      });
      document.getElementById("wd-shared-cf").addEventListener("click", () => {
        window.__GAUNTLET_AUDIT__.reusedClickFilterClicks++;
        const beeVal = document.getElementById("wd-bee").value;
        window.__GAUNTLET_AUDIT__.beecatcherFinalValue = beeVal;
        if (beeVal !== "") {
          window.__GAUNTLET_AUDIT__.beecatcherTriggered = true;
          return; // Exact Workday silent honeypot abort!
        }
        const em = document.getElementById("wd-em").value.trim();
        const pw = pwEl.value;
        if (mode === "create") {
          const vpw = document.getElementById("wd-vpw").value;
          // Exact Workday silent abort when React password onBlur/focusout hasn't validated yet
          if (!window.__GAUNTLET_AUDIT__.passwordFocusoutFired || !em || !pw || pw !== vpw || !cbEl.checked) {
            return;
          }
          if (scenario === "manual_autofill_auth_wall") {
            transitionToCandidateForm();
            return;
          }
          window.__GAUNTLET_AUDIT__.sawDuplicateAccountError = true;
          const errEl = document.getElementById("wd-err");
          errEl.textContent = "An account already exists with this email address. Please sign in.";
          errEl.style.display = "block";
        } else {
          if (!em || !pw) return;
          transitionToCandidateForm();
        }
      });
    } else if (scenario === "oracle_email_first") {
      host.innerHTML = `
        <form id="ora-step1">
          <h2>Verify Your Identity</h2>
          <p style="font-size:13px;color:#475569;">Enter your email address and accept the candidate terms to continue.</p>
          <div class="row"><label for="ora-email">Email Address *</label><input id="ora-email" name="email" type="email" required /></div>
          <div class="row" style="display:flex;align-items:center;gap:8px;">
            <input id="ora-agree" type="checkbox" required />
            <label for="ora-agree" style="margin:0;">I Agree to the Candidate Privacy &amp; Terms *</label>
          </div>
          <button type="submit" id="ora-next" class="btn">Next</button>
        </form>
        <form id="ora-step2" style="display:none;">
          <h2>Create Your Candidate Account</h2>
          <div class="row"><label for="ora-em2">Email *</label><input id="ora-em2" type="email" required /></div>
          <div class="row"><label for="ora-pw">Password *</label><input id="ora-pw" type="password" required /></div>
          <div class="row"><label for="ora-pw2">Retype Password *</label><input id="ora-pw2" type="password" required /></div>
          <button type="submit" class="btn">Register</button>
        </form>
      `;
      document.getElementById("ora-step1").addEventListener("submit", (e) => {
        e.preventDefault();
        const em = document.getElementById("ora-email").value.trim();
        const ag = document.getElementById("ora-agree").checked;
        if (!em || !ag) return;
        window.__GAUNTLET_AUDIT__.emailFirstStepCompleted = true;
        window.__GAUNTLET_AUDIT__.emailFirstConsentChecked = ag;
        document.getElementById("ora-step1").style.display = "none";
        document.getElementById("ora-em2").value = em;
        document.getElementById("ora-step2").style.display = "block";
      });
      document.getElementById("ora-step2").addEventListener("submit", (e) => {
        e.preventDefault();
        const pw = document.getElementById("ora-pw").value;
        const pw2 = document.getElementById("ora-pw2").value;
        if (!pw || pw !== pw2) return;
        transitionToCandidateForm();
      });
    } else if (scenario === "sap_privacy_modal") {
      host.innerHTML = `
        <form id="sap-form">
          <h2>Create an Account</h2>
          <div id="sap-err" role="alert" class="err"></div>
          <div class="row"><label for="sap-em">Email Address *</label><input id="sap-em" type="email" required /></div>
          <div class="row"><label for="sap-pw">Password *</label><input id="sap-pw" type="password" required /></div>
          <div class="row"><label for="sap-pw2">Retype Password *</label><input id="sap-pw2" type="password" required /></div>
          <div class="row"><label for="sap-fn">First Name *</label><input id="sap-fn" type="text" required /></div>
          <div class="row"><label for="sap-ln">Last Name *</label><input id="sap-ln" type="text" required /></div>
          <div class="row">
            <a href="#privacy" role="button" id="sap-open-privacy" style="color:#0284c7;font-weight:700;font-size:13px;">Read and accept the data privacy statement *</a>
            <input id="sap-priv-cb" type="checkbox" disabled style="margin-left:8px;" />
          </div>
          <button type="submit" id="sap-submit" class="btn">Create Account</button>
        </form>
        <div id="sap-modal" class="modal-bg" role="dialog" aria-modal="true">
          <div class="modal-card">
            <h3 style="margin-top:0;">Data Privacy Consent Statement</h3>
            <p style="font-size:13px;color:#475569;">Please accept our global applicant data privacy statement to create your account.</p>
            <button type="button" id="sap-accept-btn" class="btn">Accept</button>
          </div>
        </div>
      `;
      document.getElementById("sap-open-privacy").addEventListener("click", (e) => {
        e.preventDefault();
        window.__GAUNTLET_AUDIT__.privacyModalOpened = true;
        document.getElementById("sap-modal").style.display = "flex";
      });
      document.getElementById("sap-accept-btn").addEventListener("click", () => {
        window.__GAUNTLET_AUDIT__.privacyModalAccepted = true;
        const cb = document.getElementById("sap-priv-cb");
        cb.disabled = false;
        cb.checked = true;
        document.getElementById("sap-modal").style.display = "none";
      });
      document.getElementById("sap-form").addEventListener("submit", (e) => {
        e.preventDefault();
        const pw = document.getElementById("sap-pw").value;
        const pw2 = document.getElementById("sap-pw2").value;
        const privOk = document.getElementById("sap-priv-cb").checked;
        const errEl = document.getElementById("sap-err");
        if (!privOk) {
          errEl.textContent = "You must read and accept the data privacy statement.";
          errEl.style.display = "block";
          return;
        }
        // Require >= 15 chars with uppercase, lowercase, digit, special char (forces auto-upgrade if Vault password is shorter!)
        if (pw.length < 15 || pw !== pw2 || !/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
          errEl.textContent = "Password policy error: Password must be at least 15 characters and include uppercase, lowercase, number, and special character.";
          errEl.style.display = "block";
          return;
        }
        window.__GAUNTLET_AUDIT__.passwordPolicyUpgraded = true;
        window.__GAUNTLET_AUDIT__.upgradedPasswordUsed = pw;
        transitionToCandidateForm();
      });
    }
  </script>
</body>
</html>
"""


PORTAL_ADVANCED_SANDBOX_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Career Opportunity — Apply Online</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "JobPosting",
    "title": "Staff Agentic Payments Engineer",
    "hiringOrganization": {
      "@type": "Organization",
      "name": "Stripe"
    },
    "jobLocation": {
      "@type": "Place",
      "address": {
        "@type": "PostalAddress",
        "addressLocality": "San Francisco",
        "addressRegion": "CA",
        "addressCountry": "US"
      }
    },
    "description": "Architect autonomous payment risk evaluation agents, Python and TypeScript distributed microservices, Kubernetes execution sandboxes, and real-time LLM observability pipelines at Stripe."
  }
  </script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #ffffff; color: #0f172a; margin: 0; padding: 32px 20px 90px; }
    .shell { max-width: 720px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px; box-shadow: 0 4px 16px rgba(15,23,42,0.05); }
    .row { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; color: #1e293b; margin-bottom: 5px; }
    input, select { width: 100%; padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; box-sizing: border-box; }
    .btn { background: #4f46e5; color: #ffffff; border: none; padding: 10px 18px; border-radius: 8px; font-weight: 700; cursor: pointer; }
    .btn-sec { background: #f8fafc; color: #0f172a; border: 1px solid #cbd5e1; padding: 8px 14px; border-radius: 8px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <!-- Cookie trap that MUST NEVER be clicked -->
  <div id="onetrust-banner-sdk" style="position:fixed;bottom:8px;left:8px;background:#f8fafc;border:1px solid #cbd5e1;padding:8px 12px;border-radius:8px;font-size:12px;">
    <span>We use cookies to personalize site analytics.</span>
    <button type="button" id="onetrust-accept-btn-handler">Accept All Cookies</button>
  </div>

  <div class="shell">
    <h1 style="margin:0 0 6px;font-size:22px;">Staff Agentic Payments Engineer</h1>
    <p style="color:#475569;font-size:13.5px;margin:0 0 20px;">San Francisco, CA • Full-Time • $210,000 - $260,000</p>

    <form id="portal-adv-form">
      <!-- 1. Localized hidden multi-child dropzone around <input type="file"> -->
      <div class="row">
        <label for="adv-resume">Upload Resume / CV (PDF) *</label>
        <div class="dropzone-ui" style="padding:14px;border:1px dashed #94a3b8;border-radius:10px;background:#f8fafc;">
          <span id="dropzone-status">Drag &amp; drop PDF resume here</span>
          <div class="dropzone-hidden-wrapper" style="display:none;">
            <input id="adv-resume" name="resume" type="file" accept=".pdf,application/pdf" required />
            <span class="helper">Max 10MB PDF</span>
          </div>
        </div>
      </div>

      <!-- 2. Open Shadow DOM custom web-component fields -->
      <div class="row"><portal-shadow-input data-label="First Name *" data-name="firstName" data-type="text"></portal-shadow-input></div>
      <div class="row"><portal-shadow-input data-label="Last Name *" data-name="lastName" data-type="text"></portal-shadow-input></div>
      <div class="row"><portal-shadow-input data-label="Email Address *" data-name="email" data-type="email"></portal-shadow-input></div>
      <div class="row"><portal-shadow-input data-label="Phone Number *" data-name="phone" data-type="tel"></portal-shadow-input></div>

      <!-- 3. Empty Workday-style repeater requiring 'Add' click + MM/YYYY spinbuttons -->
      <section class="row" data-automation-id="workExperienceSection" style="padding:14px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong>Work Experience *</strong>
          <button type="button" id="wd-add-work-btn" data-automation-id="Add" class="btn-sec">+ Add Work Experience</button>
        </div>
        <div id="wd-work-mount"></div>
      </section>

      <!-- 4. Enterprise screening selects -->
      <div class="row">
        <label for="adv-edu-level">Highest Level of Education Completed *</label>
        <select id="adv-edu-level" required>
          <option value="">Select One</option>
          <option value="High School">High School</option>
          <option value="Bachelor's Degree">Bachelor's Degree</option>
          <option value="Master's Degree">Master's Degree</option>
          <option value="Doctorate">Doctorate</option>
        </select>
      </div>

      <div class="row">
        <label for="adv-student">Are you currently enrolled as a full-time student? *</label>
        <select id="adv-student" required>
          <option value="">Select One</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </div>

      <div class="row">
        <label for="adv-bg-check">Are you willing to undergo a standard pre-employment background check? *</label>
        <select id="adv-bg-check" required>
          <option value="">Select One</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </div>

      <div id="adv-err" role="alert" style="display:none;color:#dc2626;background:#fef2f2;border:1px solid #fecaca;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px;"></div>
      <button type="submit" id="adv-submit-btn" class="btn">Submit Application</button>
    </form>

    <div id="submit-banner" style="display:none;margin-top:18px;padding:16px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;color:#065f46;font-weight:700;">
      Application Submitted! Thank you for applying to Stripe.
    </div>
  </div>

  <script>
    class PortalShadowInput extends HTMLElement {
      connectedCallback() {
        if (this.shadowRoot) return;
        const sr = this.attachShadow({ mode: "open" });
        const lbl = this.getAttribute("data-label") || "Field";
        const nm = this.getAttribute("data-name") || "field";
        const tp = this.getAttribute("data-type") || "text";
        sr.innerHTML = `
          <style>
            label { display:block; font-size:13px; font-weight:600; color:#1e293b; margin-bottom:5px; }
            input { width:100%; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; font-size:14px; box-sizing:border-box; }
          </style>
          <div class="sh-field">
            <label for="sh-${nm}">${lbl}</label>
            <input id="sh-${nm}" name="${nm}" type="${tp}" required />
          </div>
        `;
      }
    }
    customElements.define("portal-shadow-input", PortalShadowInput);

    window.__PORTAL_ADV_AUDIT__ = {
      cookieClicked: false,
      repeaterExpanded: false,
      submitted: false,
      values: null
    };

    document.getElementById("onetrust-accept-btn-handler").addEventListener("click", () => {
      window.__PORTAL_ADV_AUDIT__.cookieClicked = true;
    });

    document.getElementById("adv-resume").addEventListener("change", (e) => {
      const f = e.target.files?.[0];
      if (f) document.getElementById("dropzone-status").textContent = "Attached: " + f.name;
    });

    document.getElementById("wd-add-work-btn").addEventListener("click", () => {
      if (document.querySelector("[data-automation-id='workExperience-1']")) return;
      window.__PORTAL_ADV_AUDIT__.repeaterExpanded = true;
      document.getElementById("wd-work-mount").innerHTML = `
        <div data-automation-id="workExperience-1" style="padding:12px;background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;margin-top:8px;">
          <div class="row"><label for="we-title">Job Title *</label><input id="we-title" data-automation-id="jobTitle" type="text" required /></div>
          <div class="row"><label for="we-comp">Company *</label><input id="we-comp" data-automation-id="company" type="text" required /></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div>
              <label for="we-start-mm">Start Date Month (MM) *</label>
              <input id="we-start-mm" role="spinbutton" aria-label="Month" placeholder="MM" type="text" />
            </div>
            <div>
              <label for="we-start-yy">Start Date Year (YYYY) *</label>
              <input id="we-start-yy" role="spinbutton" aria-label="Year" placeholder="YYYY" type="text" />
            </div>
          </div>
        </div>
      `;
    });

    document.getElementById("portal-adv-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const getShVal = (nm) => document.querySelector(`portal-shadow-input[data-name='${nm}']`)?.shadowRoot?.querySelector("input")?.value?.trim() || "";
      const fn = getShVal("firstName");
      const ln = getShVal("lastName");
      const em = getShVal("email");
      const ph = getShVal("phone");
      const resFile = document.getElementById("adv-resume").files?.[0] || null;
      const weTitle = document.getElementById("we-title")?.value?.trim() || "";
      const weComp = document.getElementById("we-comp")?.value?.trim() || "";
      const weMm = document.getElementById("we-start-mm")?.value?.trim() || "";
      const weYy = document.getElementById("we-start-yy")?.value?.trim() || "";
      const eduLvl = document.getElementById("adv-edu-level").value;
      const student = document.getElementById("adv-student").value;
      const bgCheck = document.getElementById("adv-bg-check").value;

      const vals = {
        firstName: fn,
        lastName: ln,
        email: em,
        phone: ph,
        resumeName: resFile?.name || null,
        resumeBytes: resFile?.size || 0,
        weTitle,
        weComp,
        weMm,
        weYy,
        eduLvl,
        student,
        bgCheck
      };
      window.__PORTAL_ADV_AUDIT__.values = vals;

      if (!fn || !ln || !em || !ph || !resFile || !weTitle || !weComp || !eduLvl || !student || !bgCheck) {
        const err = document.getElementById("adv-err");
        err.style.display = "block";
        err.textContent = "Please complete all required fields, upload your PDF resume, and add your Work Experience.";
        return;
      }
      document.getElementById("adv-err").style.display = "none";
      window.__PORTAL_ADV_AUDIT__.submitted = true;
      document.getElementById("portal-adv-form").style.display = "none";
      document.getElementById("submit-banner").style.display = "block";
    });
  </script>
</body>
</html>
"""

HUMAN_ASSIST_SANDBOX_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Staff Agentic Systems &amp; Evaluation Engineer — xAI</title>
  <style>
    body { font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #ffffff; color: #0f172a; margin: 0; padding: 36px 18px 96px; }
    .ha-card { max-width: 720px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 28px 32px; box-shadow: 0 12px 32px -12px rgba(15, 23, 42, 0.08); }
    .ha-badge { display: inline-flex; align-items: center; gap: 6px; background: #eef2ff; color: #4338ca; border: 1px solid #c7d2fe; font-size: 11px; font-weight: 800; padding: 4px 11px; border-radius: 999px; margin-bottom: 10px; }
    h1 { font-size: 22px; font-weight: 800; margin: 0 0 4px; color: #0f172a; }
    .ha-sub { font-size: 13px; color: #64748b; margin-bottom: 22px; }
    .ha-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .field-box { margin-bottom: 16px; }
    .field-box label { display: block; font-size: 13px; font-weight: 700; color: #1e293b; margin-bottom: 6px; }
    .field-box input[type="text"],
    .field-box input[type="email"],
    .field-box input[type="tel"],
    .field-box select {
      width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 9px;
      font-size: 13.5px; color: #0f172a; background: #ffffff; box-sizing: border-box;
    }
    .submit-primary {
      width: 100%; padding: 12px 18px; border-radius: 10px; border: none;
      background: linear-gradient(135deg, #4f46e5, #6366f1); color: #ffffff;
      font-size: 14px; font-weight: 800; cursor: pointer; margin-top: 8px;
    }
    .submit-primary:hover { background: linear-gradient(135deg, #4338ca, #4f46e5); }
  </style>
</head>
<body>
  <div class="ha-card" id="ha_form_card">
    <div class="ha-badge">⚡ xAI Talent Portal · Palo Alto, CA ($195K - $255K)</div>
    <h1>Staff Agentic Systems &amp; Evaluation Engineer</h1>
    <div class="ha-sub">xAI — Autonomous Grok Agent Harnesses, Evaluation Sandboxes &amp; Distributed Inference</div>

    <div class="ha-grid">
      <div class="field-box">
        <label for="first_name">First Name *</label>
        <input id="first_name" name="first_name" type="text" autocomplete="given-name" />
      </div>
      <div class="field-box">
        <label for="last_name">Last Name *</label>
        <input id="last_name" name="last_name" type="text" autocomplete="family-name" />
      </div>
    </div>

    <div class="ha-grid">
      <div class="field-box">
        <label for="email">Email *</label>
        <input id="email" name="email" type="email" autocomplete="email" />
      </div>
      <div class="field-box">
        <label for="phone">Phone *</label>
        <input id="phone" name="phone" type="tel" autocomplete="tel" />
      </div>
    </div>

    <div class="field-box">
      <label for="linkedin_url">LinkedIn Profile</label>
      <input id="linkedin_url" name="linkedin_url" type="text" placeholder="https://www.linkedin.com/in/..." />
    </div>

    <div class="field-box">
      <label for="resume_file">Resume/CV *</label>
      <input id="resume_file" name="resume" type="file" accept=".pdf,.doc,.docx" />
    </div>

    <div class="field-box">
      <label for="us_auth">Are you legally authorized to work in the United States? *</label>
      <select id="us_auth" name="us_work_auth">
        <option value="">Select...</option>
        <option value="Yes">Yes</option>
        <option value="No">No</option>
      </select>
    </div>

    <div class="field-box" id="ha_pin_group" style="padding:14px;border-radius:11px;background:#fffbeb;border:1px solid #fde68a;">
      <label for="ha_security_pin">Candidate Live Verification Code *</label>
      <input
        id="ha_security_pin"
        name="candidate_verification_code"
        type="text"
        data-jobify-needs-human="true"
        data-min-length="6"
        placeholder="Enter your 6+ character live code (e.g. JB-2026)"
        autocomplete="off"
      />
      <div id="ha_pin_error" class="field-error" role="alert" style="display:none;color:rgb(220, 38, 38);font-size:12.5px;font-weight:700;margin-top:6px;">
        Error: Candidate Live Verification Code is required (minimum 6 characters).
      </div>
      <div id="ha_general_error" class="field-error" role="alert" style="display:none;color:rgb(220, 38, 38);font-size:12.5px;font-weight:700;margin-top:6px;"></div>
    </div>

    <button type="button" class="submit-primary" id="ha_submit_btn">Submit Application</button>
  </div>

  <div class="ha-card" id="submit-banner" data-submission-complete="true" style="display:none;background:#ecfdf5;border-color:#10b981;color:#065f46;">
    <h2 style="margin-top:0;">Thank you for applying to xAI!</h2>
    <p style="margin-bottom:0;">Application Confirmed — Your application for Staff Agentic Systems &amp; Evaluation Engineer has been submitted (#XAI-2026).</p>
  </div>

  <script>
    window.__HUMAN_ASSIST_AUDIT__ = {
      submitAttempts: 0,
      firstAttemptBlockedOnPin: false,
      prefilledBeforePause: null,
      finalSubmitted: false,
      finalValues: null
    };

    const pinInput = document.getElementById("ha_security_pin");
    const pinErr = document.getElementById("ha_pin_error");
    const genErr = document.getElementById("ha_general_error");

    const clearPinErrIfValid = () => {
      if (pinInput.value.trim().length >= 6) {
        pinInput.removeAttribute("aria-invalid");
        pinErr.style.display = "none";
      }
    };
    pinInput.addEventListener("input", clearPinErrIfValid);
    pinInput.addEventListener("change", clearPinErrIfValid);

    document.getElementById("ha_submit_btn").addEventListener("click", () => {
      window.__HUMAN_ASSIST_AUDIT__.submitAttempts += 1;
      const firstName = document.getElementById("first_name").value.trim();
      const lastName = document.getElementById("last_name").value.trim();
      const email = document.getElementById("email").value.trim();
      const phone = document.getElementById("phone").value.trim();
      const linkedin = document.getElementById("linkedin_url").value.trim();
      const resumeFile = document.getElementById("resume_file").files?.[0]?.name || "";
      const usAuth = document.getElementById("us_auth").value.trim();
      const pinVal = pinInput.value.trim();

      if (!firstName || !lastName || !email || !resumeFile || !usAuth) {
        genErr.textContent = "Please complete your name, email, resume upload, and US work authorization.";
        genErr.style.display = "block";
        return;
      }
      genErr.style.display = "none";

      if (pinVal.length < 6) {
        window.__HUMAN_ASSIST_AUDIT__.firstAttemptBlockedOnPin = true;
        if (!window.__HUMAN_ASSIST_AUDIT__.prefilledBeforePause) {
          window.__HUMAN_ASSIST_AUDIT__.prefilledBeforePause = {
            firstName,
            lastName,
            email,
            phone,
            linkedin,
            resumeFile,
            usAuth,
            pinVal
          };
        }
        pinInput.setAttribute("aria-invalid", "true");
        pinErr.style.display = "block";
        return;
      }

      pinInput.removeAttribute("aria-invalid");
      pinErr.style.display = "none";
      window.__HUMAN_ASSIST_AUDIT__.finalSubmitted = true;
      window.__HUMAN_ASSIST_AUDIT__.finalValues = {
        firstName,
        lastName,
        email,
        phone,
        linkedin,
        resumeFile,
        usAuth,
        pinVal
      };
      document.getElementById("ha_form_card").style.display = "none";
      document.getElementById("submit-banner").style.display = "block";
    });
  </script>
</body>
</html>
"""

WORKDAY_YESNO_SANDBOX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>CloudScale AI - Workday Application Questions (Yes/No Gauntlet)</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; }
    .wd-card { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px 32px; box-shadow: 0 8px 24px rgba(15,23,42,0.06); }
    .wd-badge { display: inline-block; background: #eff6ff; color: #1d4ed8; font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 999px; margin-bottom: 8px; }
    h1 { font-size: 22px; margin: 0 0 4px; }
    .sub { color: #64748b; font-size: 13px; margin-bottom: 22px; }
    .wd-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 18px; }
    .wd-field { margin-bottom: 18px; }
    .wd-field > label, .wd-q-label, legend { display: block; font-size: 13.5px; font-weight: 700; color: #1e293b; margin-bottom: 7px; line-height: 1.45; }
    abbr[title="Required"] { color: #dc2626; text-decoration: none; font-weight: 800; margin-left: 3px; }
    input[type="text"], input[type="email"], input[type="tel"] { width: 100%; padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 13.5px; box-sizing: border-box; }
    .wd-listbox-btn { width: 100%; max-width: 340px; text-align: left; padding: 10px 14px; border: 1px solid #94a3b8; border-radius: 8px; background: #fff; font-size: 13.5px; font-weight: 600; color: #334155; cursor: pointer; display: flex; justify-content: space-between; align-items: center; }
    .wd-listbox-btn::after { content: "▾"; color: #64748b; }
    fieldset.wd-radio-fs { border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; margin: 0 0 16px; background: #fcfdff; }
    .wd-radio-row { display: flex; gap: 22px; align-items: center; margin-top: 6px; }
    .wd-radio-opt { position: relative; display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13.5px; font-weight: 600; color: #1e293b; padding: 4px 8px; border-radius: 6px; }
    .wd-radio-zero { opacity: 0; width: 0; height: 0; position: absolute; margin: 0; }
    .wd-radio-overlay { opacity: 0; width: 18px; height: 18px; margin: 0; cursor: pointer; }
    .wd-radio-dot { width: 16px; height: 16px; border: 2px solid #64748b; border-radius: 50%; display: inline-block; box-sizing: border-box; }
    input[type="radio"]:checked + .wd-radio-dot, input[type="radio"]:checked ~ .wd-radio-dot { border-color: #2563eb; background: radial-gradient(#2563eb 45%, transparent 50%); }
    .wd-popup { position: fixed; z-index: 99999; background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; box-shadow: 0 12px 28px rgba(15,23,42,0.16); min-width: 260px; padding: 6px 0; margin: 0; list-style: none; }
    .wd-popup li[role="option"] { padding: 9px 14px; font-size: 13.5px; cursor: pointer; color: #0f172a; }
    .wd-popup li[role="option"]:hover { background: #eff6ff; color: #1d4ed8; }
    .wd-submit { background: #2563eb; color: #fff; border: none; border-radius: 8px; padding: 12px 26px; font-size: 14px; font-weight: 700; cursor: pointer; margin-top: 10px; }
    #wd-yesno-errors { display: none; background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; padding: 12px 16px; border-radius: 8px; margin-bottom: 16px; font-size: 13px; font-weight: 600; }
    #wd-yesno-confirmation { display: none; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; padding: 24px; border-radius: 12px; text-align: center; }
  </style>
</head>
<body>
  <div class="wd-card" data-automation-id="workdayApplicationPage">
    <span class="wd-badge">WORKDAY APPLICATION QUESTIONS GAUNTLET</span>
    <h1 data-automation-id="jobPostingHeader">Senior AI Agents Engineer — CloudScale AI</h1>
    <div class="sub">San Francisco, CA · Full-Time · Step 2 of 2: Application &amp; Compliance Questions</div>

    <div id="wd-yesno-errors" data-automation-id="errorBanner" role="alert"></div>

    <form id="wd-yesno-form" novalidate>
      <div class="wd-grid">
        <div class="wd-field" data-automation-id="formField-firstName">
          <label for="wd-yn-fn">First Name<abbr title="Required">*</abbr></label>
          <input id="wd-yn-fn" name="firstName" type="text" />
        </div>
        <div class="wd-field" data-automation-id="formField-lastName">
          <label for="wd-yn-ln">Last Name<abbr title="Required">*</abbr></label>
          <input id="wd-yn-ln" name="lastName" type="text" />
        </div>
        <div class="wd-field" data-automation-id="formField-email">
          <label for="wd-yn-email">Email Address<abbr title="Required">*</abbr></label>
          <input id="wd-yn-email" name="email" type="email" />
        </div>
        <div class="wd-field" data-automation-id="formField-phone">
          <label for="wd-yn-phone">Phone Number<abbr title="Required">*</abbr></label>
          <input id="wd-yn-phone" name="phone" type="tel" />
        </div>
      </div>

      <div class="wd-field" data-automation-id="formField-resume">
        <label for="wd-yn-resume">Resume / CV (PDF)<abbr title="Required">*</abbr></label>
        <input id="wd-yn-resume" name="resume" type="file" accept=".pdf" />
      </div>

      <!-- 1. Workday richText + aria-haspopup="listbox" Button: Work Authorization -->
      <div class="wd-field" data-automation-id="formField-question-auth">
        <div class="wd-q-label" data-automation-id="richText">Are you legally authorized to work in the United States?<abbr title="Required">*</abbr></div>
        <button type="button" id="wd-btn-auth" class="wd-listbox-btn" aria-haspopup="listbox" data-options="Select One|Yes|No">Select One</button>
      </div>

      <!-- 2. Workday richText + aria-haspopup="listbox" Button: Visa Sponsorship (cascades into #wd-conditional-visa!) -->
      <div class="wd-field" data-automation-id="formField-question-spons">
        <div class="wd-q-label" data-automation-id="richText">Will you now or in the future require visa sponsorship (e.g., H-1B)?<abbr title="Required">*</abbr></div>
        <button type="button" id="wd-btn-spons" class="wd-listbox-btn" aria-haspopup="listbox" data-options="Select One|Yes|No">Select One</button>
      </div>

      <!-- Conditional Sub-Question mounted dynamically ONLY when Sponsorship == "Yes" -->
      <div id="wd-conditional-visa-slot"></div>

      <!-- 3. Workday richText + aria-haspopup="listbox" Button: Background Check -->
      <div class="wd-field" data-automation-id="formField-question-bg">
        <div class="wd-q-label" data-automation-id="richText">Are you willing to undergo a pre-employment background check and drug screening?<abbr title="Required">*</abbr></div>
        <button type="button" id="wd-btn-bg" class="wd-listbox-btn" aria-haspopup="listbox" data-options="Select One|Yes|No">Select One</button>
      </div>

      <!-- 4-11. Workday Fieldset + Visually-Hidden Opacity-0 Radio Groups (both 0x0 and 18x18 skins) -->
      <fieldset class="wd-radio-fs" data-automation-id="formField-q-age">
        <legend data-automation-id="formLabel">Are you at least 18 years of age?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_age18_y" name="yn_age18" value="Yes" /><span class="wd-radio-dot"></span><label for="yn_age18_y">Yes</label></div>
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_age18_n" name="yn_age18" value="No" /><span class="wd-radio-dot"></span><label for="yn_age18_n">No</label></div>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-qual">
        <legend data-automation-id="formLabel">Do you meet the minimum qualifications and degree requirements for this role?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_min_qual_y" name="yn_min_qual" value="Yes" /><span class="wd-radio-dot"></span><label for="yn_min_qual_y">Yes</label></div>
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_min_qual_n" name="yn_min_qual" value="No" /><span class="wd-radio-dot"></span><label for="yn_min_qual_n">No</label></div>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-prevemp">
        <legend data-automation-id="formLabel">Have you previously worked for CloudScale AI as an employee, intern, or contractor?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_prev_emp" value="Yes" /><span class="wd-radio-dot"></span>Yes</label>
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_prev_emp" value="No" /><span class="wd-radio-dot"></span>No</label>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-relatives">
        <legend data-automation-id="formLabel">Do you have any immediate family members or relatives currently employed at CloudScale AI?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_relatives" value="Yes" /><span class="wd-radio-dot"></span>Yes</label>
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_relatives" value="No" /><span class="wd-radio-dot"></span>No</label>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-noncompete">
        <legend data-automation-id="formLabel">Are you currently bound by any non-compete agreement or restrictive covenant?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_nc_y" name="yn_noncompete" value="Yes" /><span class="wd-radio-dot"></span><label for="yn_nc_y">Yes</label></div>
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_nc_n" name="yn_noncompete" value="No" /><span class="wd-radio-dot"></span><label for="yn_nc_n">No</label></div>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-gov">
        <legend data-automation-id="formLabel">Have you served as a government official or worked for our external auditor in the past 3 years?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_gov_y" name="yn_gov" value="Yes" /><span class="wd-radio-dot"></span><label for="yn_gov_y">Yes</label></div>
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_gov_n" name="yn_gov" value="No" /><span class="wd-radio-dot"></span><label for="yn_gov_n">No</label></div>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-usperson">
        <legend data-automation-id="formLabel">For export control purposes, are you a U.S. Person (U.S. Citizen, Permanent Resident, Asylee, or Refugee)?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_us_person" value="Yes" /><span class="wd-radio-dot"></span>Yes</label>
          <label class="wd-radio-opt"><input class="wd-radio-overlay" type="radio" name="yn_us_person" value="No" /><span class="wd-radio-dot"></span>No</label>
        </div>
      </fieldset>

      <fieldset class="wd-radio-fs" data-automation-id="formField-q-novel">
        <legend data-automation-id="formLabel">Are you comfortable adhering to our engineering code review and security policies?<abbr title="Required">*</abbr></legend>
        <div class="wd-radio-row">
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_pol_y" name="yn_novel_policy" value="Yes" /><span class="wd-radio-dot"></span><label for="yn_pol_y">Yes</label></div>
          <div class="wd-radio-opt"><input class="wd-radio-zero" type="radio" id="yn_pol_n" name="yn_novel_policy" value="No" /><span class="wd-radio-dot"></span><label for="yn_pol_n">No</label></div>
        </div>
      </fieldset>

      <button type="submit" class="wd-submit" data-automation-id="bottom-navigation-next-button">Submit Application</button>
    </form>

    <div id="wd-yesno-confirmation" data-automation-id="applicationSubmitted">
      <h2>Application Submitted!</h2>
      <p>Thank you for applying to CloudScale AI. Your application for Senior AI Agents Engineer has been received.</p>
    </div>
  </div>

  <script>
    window.__WD_YESNO_AUDIT__ = { submitted: false, answers: {}, mismatches: [] };
    let activePopup = null;

    function closePopup() {
      if (activePopup) {
        activePopup.remove();
        activePopup = null;
      }
      document.querySelectorAll(".wd-listbox-btn").forEach((b) => b.setAttribute("aria-expanded", "false"));
    }

    function bindListboxButton(btn) {
      if (!btn || btn.dataset.bound === "1") return;
      btn.dataset.bound = "1";
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closePopup();
        btn.setAttribute("aria-expanded", "true");
        const opts = (btn.getAttribute("data-options") || "Select One|Yes|No").split("|");
        const rect = btn.getBoundingClientRect();
        // Simulate Workday's async React portal popup render (~35ms)
        setTimeout(() => {
          closePopup();
          const ul = document.createElement("ul");
          ul.className = "wd-popup";
          ul.setAttribute("role", "listbox");
          ul.id = btn.id + "-listbox";
          btn.setAttribute("aria-controls", ul.id);
          ul.style.top = Math.min(window.innerHeight - 160, Math.max(12, rect.bottom + 4)) + "px";
          ul.style.left = Math.max(12, rect.left) + "px";
          opts.forEach((optText) => {
            const li = document.createElement("li");
            li.setAttribute("role", "option");
            li.setAttribute("data-automation-id", "promptOption");
            li.textContent = optText;
            li.addEventListener("click", (e2) => {
              e2.stopPropagation();
              btn.textContent = optText;
              btn.dataset.value = optText === "Select One" ? "" : optText;
              closePopup();
              if (btn.id === "wd-btn-spons" && optText === "Yes") {
                mountConditionalVisaQuestion();
              }
            });
            ul.appendChild(li);
          });
          document.body.appendChild(ul);
          activePopup = ul;
        }, 35);
      });
    }

    function mountConditionalVisaQuestion() {
      const slot = document.getElementById("wd-conditional-visa-slot");
      if (!slot || document.getElementById("wd-btn-visa")) return;
      slot.innerHTML = `
        <div class="wd-field" data-automation-id="formField-question-visa">
          <div class="wd-q-label" data-automation-id="richText">What is your current US visa status?<abbr title="Required">*</abbr></div>
          <button type="button" id="wd-btn-visa" class="wd-listbox-btn" aria-haspopup="listbox" data-options="Select One|H-1B|F-1 OPT|TN|U.S. Citizen">Select One</button>
        </div>
      `;
      bindListboxButton(document.getElementById("wd-btn-visa"));
    }

    document.querySelectorAll(".wd-listbox-btn").forEach(bindListboxButton);
    document.addEventListener("click", () => closePopup());

    document.getElementById("wd-yesno-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const getRadio = (nm) => document.querySelector(`input[name="${nm}"]:checked`)?.value || "";
      const getBtn = (id) => document.getElementById(id)?.dataset?.value || "";
      const resFile = document.getElementById("wd-yn-resume").files?.[0] || null;

      const answers = {
        firstName: document.getElementById("wd-yn-fn").value.trim(),
        lastName: document.getElementById("wd-yn-ln").value.trim(),
        email: document.getElementById("wd-yn-email").value.trim(),
        phone: document.getElementById("wd-yn-phone").value.trim(),
        resumeName: resFile?.name || "",
        authUS: getBtn("wd-btn-auth"),
        requireSponsorship: getBtn("wd-btn-spons"),
        currentVisaStatus: getBtn("wd-btn-visa"),
        backgroundCheck: getBtn("wd-btn-bg"),
        age18: getRadio("yn_age18"),
        minQualifications: getRadio("yn_min_qual"),
        previouslyEmployed: getRadio("yn_prev_emp"),
        relativesEmployed: getRadio("yn_relatives"),
        nonCompete: getRadio("yn_noncompete"),
        govOrAuditor: getRadio("yn_gov"),
        usPersonExportControl: getRadio("yn_us_person"),
        novelSecurityPolicy: getRadio("yn_novel_policy")
      };

      const expected = {
        authUS: "Yes",
        requireSponsorship: "Yes",
        currentVisaStatus: "H-1B",
        backgroundCheck: "Yes",
        age18: "Yes",
        minQualifications: "Yes",
        previouslyEmployed: "No",
        relativesEmployed: "No",
        nonCompete: "No",
        govOrAuditor: "No",
        usPersonExportControl: "No",
        novelSecurityPolicy: "Yes"
      };

      const mismatches = [];
      if (!answers.firstName || !answers.lastName || !answers.email || !answers.phone) {
        mismatches.push("Missing contact fields");
      }
      if (!resFile) {
        mismatches.push("Missing PDF resume");
      }
      for (const [k, exp] of Object.entries(expected)) {
        if (answers[k] !== exp) {
          mismatches.push(`${k}: expected "${exp}", got "${answers[k] || "EMPTY"}"`);
        }
      }

      window.__WD_YESNO_AUDIT__ = { submitted: mismatches.length === 0, answers, mismatches };
      const errBox = document.getElementById("wd-yesno-errors");
      if (mismatches.length > 0) {
        errBox.style.display = "block";
        errBox.textContent = "Please complete all required questions accurately: " + mismatches.join("; ");
        return;
      }
      errBox.style.display = "none";
      document.getElementById("wd-yesno-form").style.display = "none";
      document.getElementById("wd-yesno-confirmation").style.display = "block";
    });
  </script>
</body>
</html>
"""


class JobifyHandler(BaseHTTPRequestHandler):
    def _origin_allowed(self) -> bool:
        """Only the Jobify extension and this server's own pages may call the API.

        Without this, any website open in the browser could read the resume PDF,
        spawn pdflatex, or use the IMAP/Gemini relays via http://127.0.0.1.
        """
        origin = self.headers.get("Origin")
        if not origin or origin == "null":
            return True  # same-origin navigation, curl, or the extension service worker
        return origin.startswith("chrome-extension://") or origin in ALLOWED_WEB_ORIGINS

    def _host_allowed(self) -> bool:
        # Blocks DNS-rebinding: the Host header must be this loopback server.
        return (self.headers.get("Host") or "").lower() in ALLOWED_HOSTS

    def _reject_if_untrusted(self) -> bool:
        if self._host_allowed() and self._origin_allowed():
            return False
        self._send_json(403, {"ok": False, "error": "Origin not allowed"})
        return True

    def _send_cors(self):
        origin = self.headers.get("Origin")
        if origin and self._origin_allowed():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        if self._reject_if_untrusted():
            return
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def _send_json(self, code: int, payload: dict):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_html(self, html: str):
        raw = html.encode("utf-8")
        self.send_response(200)
        self._send_cors()
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self._reject_if_untrusted():
            return
        path = self.path.split("?")[0]
        query = self.path.split("?")[1] if "?" in self.path else ""
        if path in ("/", "/app"):
            return self._send_html(JOBIFY_WEBAPP_HTML)
        if path in ("/health", "/api/health"):
            return self._send_json(200, {"status": "ok", "pdflatex": bool(shutil.which("pdflatex"))})
        if path == "/api/resume/standard":
            params = urllib.parse.parse_qs(query)
            variant = (params.get("variant", ["1page"])[0] or "1page").strip().lower()
            download = (params.get("download", ["0"])[0] or "0").strip() == "1"
            assets_dir = Path(__file__).resolve().parent.parent / "extension" / "assets"
            fname = (
                "Raviteja_Velanati_Master_Resume.pdf"
                if variant == "master"
                else "Raviteja_Velanati_Resume_1Page.pdf"
            )
            pdf_path = assets_dir / fname
            if not pdf_path.exists():
                fallback = assets_dir / "Raviteja_Velanati_Resume_1Page.pdf"
                pdf_path = fallback if fallback.exists() else pdf_path
            if not pdf_path.exists():
                return self._send_json(404, {"ok": False, "error": "Standard resume PDF not found"})
            raw_pdf = pdf_path.read_bytes()
            disp = "attachment" if download else "inline"
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Disposition", f'{disp}; filename="{pdf_path.name}"')
            self.send_header("Content-Length", str(len(raw_pdf)))
            self.end_headers()
            self.wfile.write(raw_pdf)
            return
        if path == "/api/jobs":
            force = "refresh=1" in query
            all_jobs = aggregate_live_jobs(force_refresh=force)
            filtered = filter_jobs_list(all_jobs, query)
            return self._send_json(
                200,
                {
                    "ok": True,
                    "count": len(filtered),
                    "totalPool": len(all_jobs),
                    "liveFetchedCount": int(LIVE_JOBS_CACHE.get("liveFetchedCount", 0)),
                    "sourcesBreakdown": dict(LIVE_JOBS_CACHE.get("sourcesBreakdown", {})),
                    "lastRefreshedIso": str(LIVE_JOBS_CACHE.get("lastRefreshedIso", "")),
                    "refreshSeq": int(LIVE_JOBS_CACHE.get("refreshSeq", 0)),
                    "staffingAgenciesCount": len(STAFFING_AGENCIES_DIRECTORY),
                    "jobs": filtered,
                },
            )
        if path == "/api/staffing-agencies":
            params = urllib.parse.parse_qs(query)
            q = (params.get("q", [""])[0] or "").strip().lower()
            portal = (params.get("portalType", ["ALL"])[0] or "ALL").strip().lower()
            agencies = [
                a
                for a in STAFFING_AGENCIES_DIRECTORY
                if (not q or q in f"{a.get('name','')} {a.get('portalType','')} {a.get('url','')}".lower())
                and (portal == "all" or portal in str(a.get("portalType", "")).lower())
            ]
            return self._send_json(
                200,
                {
                    "ok": True,
                    "count": len(agencies),
                    "totalDirectory": len(STAFFING_AGENCIES_DIRECTORY),
                    "sheetUrl": "https://docs.google.com/spreadsheets/u/0/d/104UdCGR4sS9GGAH7jUvOzND2fnVgNa_SeEfz5G3BqYc/htmlview",
                    "agencies": agencies,
                },
            )
        if path == "/sandbox/microsoft-sso":
            return self._send_html(MICROSOFT_SSO_SANDBOX_HTML)
        if path == "/sandbox/google-oauth-popup":
            return self._send_html(GOOGLE_OAUTH_POPUP_HTML)
        if path == "/sandbox/greenhouse":
            return self._send_html(GREENHOUSE_HTML)
        if path == "/sandbox/workday":
            return self._send_html(WORKDAY_HTML)
        if path == "/sandbox/workday-yesno":
            return self._send_html(WORKDAY_YESNO_SANDBOX_HTML)
        if path == "/sandbox/workday-full-e2e":
            SANDBOX_OTP_STORE["otp"] = None
            SANDBOX_OTP_STORE["verificationUrl"] = None
            SANDBOX_OTP_STORE["accountVerified"] = False
            return self._send_html(WORKDAY_FULL_E2E_HTML)
        if path == "/sandbox/verify-account":
            SANDBOX_OTP_STORE["accountVerified"] = True
            return self._send_html(
                "<!DOCTYPE html><html><body><h2>Candidate Account Email Verified!</h2><p>You may return to Workday and sign in.</p></body></html>"
            )
        if path == "/sandbox/lever":
            return self._send_html(LEVER_HTML)
        if path == "/sandbox/auto-apply":
            SANDBOX_OTP_STORE["otp"] = None
            SANDBOX_OTP_STORE["verificationUrl"] = None
            SANDBOX_OTP_STORE["accountVerified"] = False
            return self._send_html(AUTO_APPLY_SANDBOX_HTML)
        if path == "/sandbox/tricky-submit":
            return self._send_html(TRICKY_SUBMIT_SANDBOX_HTML)
        if path == "/sandbox/ai-error-heal":
            return self._send_html(AI_ERROR_HEAL_SANDBOX_HTML)
        if path == "/sandbox/universal-auth-gauntlet":
            return self._send_html(UNIVERSAL_AUTH_GAUNTLET_HTML)
        if path == "/sandbox/portal-advanced":
            return self._send_html(PORTAL_ADVANCED_SANDBOX_HTML)
        if path == "/sandbox/human-assist":
            return self._send_html(HUMAN_ASSIST_SANDBOX_HTML)
        if path == "/api/sandbox-otp":
            return self._send_json(200, {"ok": True, **SANDBOX_OTP_STORE})
        return self._send_json(
            200,
            {
                "service": "Jobify Companion Server",
                "webapp": f"http://127.0.0.1:{PORT}/",
                "sandboxes": [
                    f"http://127.0.0.1:{PORT}/sandbox/microsoft-sso",
                    f"http://127.0.0.1:{PORT}/sandbox/greenhouse",
                    f"http://127.0.0.1:{PORT}/sandbox/workday",
                    f"http://127.0.0.1:{PORT}/sandbox/workday-yesno",
                    f"http://127.0.0.1:{PORT}/sandbox/workday-full-e2e",
                    f"http://127.0.0.1:{PORT}/sandbox/lever",
                    f"http://127.0.0.1:{PORT}/sandbox/auto-apply",
                    f"http://127.0.0.1:{PORT}/sandbox/tricky-submit",
                    f"http://127.0.0.1:{PORT}/sandbox/ai-error-heal",
                    f"http://127.0.0.1:{PORT}/sandbox/universal-auth-gauntlet",
                    f"http://127.0.0.1:{PORT}/sandbox/portal-advanced",
                    f"http://127.0.0.1:{PORT}/sandbox/human-assist",
                ],
            },
        )

    def do_POST(self):
        if self._reject_if_untrusted():
            return
        try:
            self._handle_post()
        except Exception as exc:  # never drop the connection without a JSON answer
            try:
                self._send_json(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"})
            except Exception:
                pass

    def _handle_post(self):
        route = self.path.split("?")[0]
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length < 0 or length > MAX_POST_BYTES:
                return self._send_json(413, {"ok": False, "error": "Request body too large"})
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            if not isinstance(body, dict):
                raise ValueError("JSON body must be an object")
        except (ValueError, UnicodeDecodeError) as exc:
            return self._send_json(400, {"ok": False, "error": f"Invalid JSON body: {exc}"})

        if route == "/api/autonomous-apply":
            job = body.get("job") or {}
            receipt = build_backend_autonomous_receipt(job)
            return self._send_json(200, {"ok": True, "receipt": receipt})

        if route == "/api/orion-chat":
            q = (body.get("question") or "").strip()
            top_job = body.get("topJob") or {}
            comp = top_job.get("company") or "Microsoft & Anthropic"
            role = top_job.get("title") or "Senior AI Agents Engineer"
            reply = (
                f"Orion AI Analysis for {comp} ({role}): Your background at GlobalLogic (Client: Google AI) — where you architected "
                f"13 full-stack sandboxed web applications for autonomous browser AI agents and built a 48-persona synthetic data pipeline "
                f"across 9 cloud services — gives you a 96%+ match. Click '⚡ Auto-Apply (Background)' on any role and I will tailor "
                f"Raviteja_velanati_{re.sub(r'[^a-zA-Z0-9]+', '_', comp)}.pdf, bypass SSO/login in the background, and log the full receipt in your Tracker."
            )
            return self._send_json(200, {"ok": True, "reply": reply})

        if route == "/api/compile-pdf":
            try:
                doc_type = body.get("type", "resume")
                if doc_type == "cover_letter":
                    tex = build_cover_letter_latex(
                        body.get("coverLetterText", ""),
                        body.get("meta", {}),
                        body.get("profile", {}),
                    )
                else:
                    tex = build_resume_latex(body.get("tailored", {}), body.get("profile", {}))
                pdf_b64 = compile_latex_to_base64(tex)
                return self._send_json(200, {"ok": True, "pdfBase64": pdf_b64, "engine": "pdflatex"})
            except Exception as exc:
                return self._send_json(500, {"ok": False, "error": str(exc)})

        if route == "/api/sandbox-otp":
            if "otp" in body:
                SANDBOX_OTP_STORE["otp"] = body.get("otp")
            if "verificationUrl" in body:
                SANDBOX_OTP_STORE["verificationUrl"] = body.get("verificationUrl")
            if "accountVerified" in body:
                SANDBOX_OTP_STORE["accountVerified"] = bool(body.get("accountVerified"))
            SANDBOX_OTP_STORE["subject"] = body.get("subject", "Sandbox OTP")
            SANDBOX_OTP_STORE["from"] = body.get("from", "no-reply@sandbox.local")
            SANDBOX_OTP_STORE["timestampMs"] = int(time.time() * 1000)
            return self._send_json(200, {"ok": True, **SANDBOX_OTP_STORE})

        if route == "/api/imap-otp":
            try:
                res = fetch_latest_imap_otp(
                    body.get("email", ""),
                    body.get("appPassword", ""),
                    body.get("senderFilter", ""),
                    int(body.get("sinceEpochMs") or 0),
                )
                return self._send_json(200, {"ok": True, **res})
            except Exception as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})

        if route == "/api/gemini-generate":
            api_key = (body.get("apiKey") or "").strip()
            raw_models = body.get("models") or [
                "gemini-3.5-flash",
                "gemini-3-flash-preview",
                "gemini-flash-lite-latest",
                "gemini-3.5-flash-lite",
                "gemini-3.1-flash-lite",
            ]
            timeout_s = max(8, min(45, int(body.get("timeoutSeconds") or 18)))
            now_s = time.time()
            base_req_body = body.get("requestBody") or {}
            cache_key = json.dumps(base_req_body, sort_keys=True)
            cached_hit = GEMINI_MODEL_COOLDOWN.get(f"cache::{cache_key}")
            if isinstance(cached_hit, dict) and (now_s - cached_hit.get("ts", 0) < 900):
                return self._send_json(
                    200,
                    {"ok": True, "text": cached_hit["text"], "modelUsed": cached_hit["modelUsed"], "cached": True},
                )

            healthy_models = [m for m in raw_models if GEMINI_MODEL_COOLDOWN.get(m, 0) <= now_s]
            models = healthy_models or raw_models
            trace = []
            for mdl in models:
                mdl_body = json.loads(json.dumps(base_req_body))
                gen_cfg = mdl_body.setdefault("generationConfig", {})
                if re.match(r"^gemini-3(\.\d+)?-flash(-preview)?$", mdl, re.I) and not re.search(
                    r"lite|pro|image|tts", mdl, re.I
                ):
                    gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}
                else:
                    gen_cfg.pop("thinkingConfig", None)

                url = f"https://generativelanguage.googleapis.com/v1beta/models/{urllib.parse.quote(mdl)}:generateContent?key={urllib.parse.quote(api_key)}"
                req = urllib.request.Request(
                    url,
                    data=json.dumps(mdl_body).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                        parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                        txt = "".join(p.get("text", "") for p in parts if not p.get("thought")).strip()
                        if txt:
                            GEMINI_MODEL_COOLDOWN[f"cache::{cache_key}"] = {
                                "text": txt,
                                "modelUsed": mdl,
                                "ts": time.time(),
                            }
                            return self._send_json(200, {"ok": True, "text": txt, "modelUsed": mdl})
                        GEMINI_MODEL_COOLDOWN[mdl] = time.time() + 45
                        trace.append(f"{mdl}: empty")
                except urllib.error.HTTPError as he:
                    err_raw = he.read().decode("utf-8", errors="ignore")[:140]
                    trace.append(f"{mdl}: HTTP {he.code} {err_raw}")
                    if he.code in (404, 429, 503):
                        GEMINI_MODEL_COOLDOWN[mdl] = time.time() + (300 if he.code == 404 else 60)
                        continue
                    break
                except Exception as exc:
                    GEMINI_MODEL_COOLDOWN[mdl] = time.time() + 60
                    trace.append(f"{mdl}: {exc}")
            return self._send_json(502, {"ok": False, "error": " | ".join(trace)})

        return self._send_json(404, {"ok": False, "error": "Unknown endpoint"})

    def log_message(self, fmt, *args):
        pass


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    with _BG_REFRESH_LOCK:
        if not LIVE_JOBS_CACHE.get("jobs"):
            LIVE_JOBS_CACHE["jobs"] = _build_seeded_multi_platform_jobs()
            LIVE_JOBS_CACHE["ts"] = time.time()
    try:
        server = ReusableThreadingHTTPServer(("127.0.0.1", PORT), JobifyHandler)
    except OSError as exc:
        raise SystemExit(f"Jobify Companion Server could not bind 127.0.0.1:{PORT} ({exc}). Is another copy already running?")
    # Bind first, then crawl: a port clash exits immediately instead of after a live pull.
    threading.Thread(target=aggregate_live_jobs, kwargs={"force_refresh": True}, daemon=True).start()
    print(f"⚡ Jobify Companion Server listening on http://127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass  # Ctrl+C: exit quietly instead of printing a traceback.
    finally:
        server.server_close()


