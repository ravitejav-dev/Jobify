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
import email.header
import email.utils
import hashlib
import html
import http.client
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SANDBOX_CANDIDATE_EMAIL = "candidate@example.com"


def load_local_candidate_email() -> str:
    """Read the candidate email from gitignored local files, in the extension's priority order."""
    shared = Path(__file__).resolve().parent.parent / "extension" / "shared"
    sources = (
        (("local_evidence.json", lambda data: (data.get("identity") or {}).get("email")),)
        if os.environ.get("JOBIFY_SKIP_LIVE") == "1"
        else (
            ("local_secrets.json", lambda data: data.get("portalEmail")),
            ("local_evidence.json", lambda data: (data.get("identity") or {}).get("email")),
        )
    )
    for filename, read_email in sources:
        try:
            value = str(read_email(json.loads((shared / filename).read_text(encoding="utf-8"))) or "").strip()
        except (OSError, ValueError, AttributeError):
            continue
        if value:
            return value
    return SANDBOX_CANDIDATE_EMAIL


LOCAL_CANDIDATE_EMAIL = load_local_candidate_email()
SAMPLE_IDENTITY = {"fullName": "Jordan Example", "firstName": "Jordan", "lastName": "Example", "postalCode": "62701"}


def load_local_identity() -> dict:
    """Read the private profile's personal block, falling back to the fictional sample."""
    path = Path(__file__).resolve().parent.parent / "extension" / "shared" / "local_profile.json"
    try:
        personal = (json.loads(path.read_text(encoding="utf-8")).get("profile") or {}).get("personal") or {}
    except (OSError, ValueError, AttributeError):
        personal = {}
    identity = {key: str(personal.get(key) or SAMPLE_IDENTITY[key]) for key in SAMPLE_IDENTITY}
    first = re.sub(r"[^A-Za-z0-9]+", "", identity["firstName"])
    last = re.sub(r"[^A-Za-z0-9]+", "", identity["lastName"]).lower()
    identity["filePrefix"] = f"{first}_{last}" if first and last else "Candidate"
    return identity


LOCAL_IDENTITY = load_local_identity()


def personalize_sandbox_html(html: str) -> str:
    """Sandbox pages ship with the fictional sample identity; show the local user's own values instead."""
    for sample, real in (
        (SANDBOX_CANDIDATE_EMAIL, LOCAL_CANDIDATE_EMAIL),
        ("Jordan Example", LOCAL_IDENTITY["fullName"]),
        ("Jordan_example_", f"{LOCAL_IDENTITY['filePrefix']}_"),
        ('"Jordan"', f'"{LOCAL_IDENTITY["firstName"]}"'),
        ('"Example"', f'"{LOCAL_IDENTITY["lastName"]}"'),
    ):
        html = html.replace(sample, real)
    return html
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
    r"|about\s+60%"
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
    r"|about\s+3\s+years"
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


def _bullet_text(b) -> str:
    if isinstance(b, dict):
        return str(b.get("text") or "")
    return str(b or "")


def build_resume_latex(tailored: dict, profile: dict) -> str:
    personal = profile.get("personal") or {}
    identity = tailored.get("identity") or {}
    p = {**personal, **identity}
    name = tex_escape(p.get("fullName") or "")
    target_title = tex_escape((tailored.get("targetJobTitle") or "").strip())
    city_state_raw = p.get("location") or ", ".join([x for x in [p.get("city", ""), p.get("stateCode", "")] if x])
    li_raw = re.sub(r"^https?://(www\.)?", "", p.get("linkedin") or "").rstrip("/")
    gh_raw = re.sub(r"^https?://(www\.)?", "", p.get("github") or "").rstrip("/")
    contact_parts = [
        tex_escape(x)
        for x in [city_state_raw, p.get("phone") or "", p.get("email") or "", li_raw, gh_raw]
        if x
    ]
    contact_tex = " $|$ ".join(contact_parts)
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
        sub_projects = exp.get("subProjects") or []
        if sub_projects:
            sp_blocks = []
            for sp in sub_projects:
                sp_name = tex_escape(sp.get("name", ""))
                sp_period = tex_escape(sp.get("period", ""))
                sp_bullets = "\n".join(
                    [rf"  \item {tex_escape_with_bold_metrics(_bullet_text(b))}" for b in (sp.get("bullets") or [])]
                )
                sp_blocks.append(
                    rf"\noindent\textit{{Project: {sp_name}}} \hfill {{\footnotesize {sp_period}}}\par"
                    "\n"
                    r"\begin{itemize}"
                    "\n"
                    f"{sp_bullets}\n"
                    r"\end{itemize}"
                )
            body_inner = "\n".join(sp_blocks)
        else:
            bullets = "\n".join(
                [rf"  \item {tex_escape_with_bold_metrics(_bullet_text(b))}" for b in (exp.get("bullets") or [])]
            )
            body_inner = r"\begin{itemize}" + "\n" + f"{bullets}\n" + r"\end{itemize}"
        exp_blocks.append(
            rf"\noindent\textbf{{{comp}}} --- \textbf{{{title}}} \hfill {{\footnotesize {loc} $|$ {period}}}\par"
            "\n"
            f"{body_inner}"
        )
    exp_tex = "\n\\vspace{1.8pt}\n".join(exp_blocks)

    proj_list = (tailored.get("projects") or profile.get("projects") or [])[:2]
    proj_blocks = []
    for pr in proj_list:
        pname = tex_escape(pr.get("name", ""))
        pstack = tex_escape(pr.get("stack", ""))
        stack_suffix = rf" {{\footnotesize ({pstack})}}" if pstack else ""
        pbullets = "\n".join(
            [rf"  \item {tex_escape_with_bold_metrics(_bullet_text(b))}" for b in (pr.get("bullets") or [])]
        )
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
    for ed in tailored.get("education") or profile.get("education", []):
        sch = tex_escape(ed.get("school", ""))
        deg = tex_escape(ed.get("degree") or ed.get("degreeShort", ""))
        fos = tex_escape(ed.get("fieldOfStudy", ""))
        deg_str = f"{deg}, {fos}" if fos and fos not in deg else deg
        gpa_val = ed.get("gpa", "")
        gpa_str = f" (GPA {tex_escape(str(gpa_val))})" if gpa_val else ""
        yrs = tex_escape(ed.get("period") or f"{ed.get('startYear', '')} -- {ed.get('endYear', '')}")
        edu_lines.append(rf"\noindent\textbf{{{sch}}} --- {deg_str}{gpa_str} \hfill {{\footnotesize {yrs}}}\par")
    edu_tex = "\n".join(edu_lines)

    certs_raw = tailored.get("certifications") or profile.get("certifications") or []
    certs_tex = r" $\bullet$ ".join([tex_escape(c) for c in certs_raw if c])
    certs_section = (
        "\n\\secHdr{Certifications}\n" + rf"{{\footnotesize {certs_tex}}}\par" if certs_tex else ""
    )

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
  {title_line_tex}{{\footnotesize {contact_tex}}}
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
{edu_tex}{certs_section}
\end{{document}}
"""


def build_cover_letter_latex(cl_text: str, meta: dict, profile: dict) -> str:
    p = profile.get("personal") or {}
    name = tex_escape(p.get("fullName") or "")
    city_state = p.get("location") or ", ".join([x for x in [p.get("city", ""), p.get("stateCode", "")] if x])
    contact = tex_escape(" | ".join([x for x in [city_state, p.get("email") or "", p.get("phone") or ""] if x]))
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
        if re.search(r"\d", cand) and cand != LOCAL_IDENTITY["postalCode"]:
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


def _decode_header(value: str) -> str:
    try:
        return str(email.header.make_header(email.header.decode_header(value or "")))
    except Exception:
        return value or ""


def _message_parts(msg) -> tuple:
    """The plain-text and HTML parts of a message, decoded."""
    texts, htmls = [], []
    parts = msg.walk() if msg.is_multipart() else [msg]
    for part in parts:
        if part.get_content_maintype() == "multipart":
            continue
        try:
            payload = part.get_payload(decode=True)
        except Exception:
            payload = None
        if not payload:
            continue
        decoded = payload.decode(part.get_content_charset() or "utf-8", errors="ignore")
        if part.get_content_type() == "text/plain":
            texts.append(decoded)
        elif part.get_content_type() == "text/html":
            htmls.append(re.sub(r"(?is)<(style|script)[^>]*>.*?</\1>", " ", decoded))
    return "\n".join(texts), "\n".join(htmls)


def _message_text(msg, limit: int = 3000) -> str:
    """Readable body text with paragraph breaks kept, for the Hub's reading pane."""
    text, html_body = _message_parts(msg)
    if not text and html_body:
        text = re.sub(r"(?i)<br\s*/?>|</(p|div|tr|li|h\d)>", "\n", html_body)
        text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"https?://\S{60,}", "[link]", text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r" ?\n ?", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()[:limit]


def _message_snippet(msg, limit: int = 600) -> str:
    return re.sub(r"\s+", " ", _message_text(msg, 4000)).strip()[:limit]


LINKEDIN_ALERT_SENDER = re.compile(r"(jobalerts-noreply|jobs-listings|jobs-noreply)@linkedin\.com(?=>|\s|$)", re.I)
LINKEDIN_JOB_ID = re.compile(r"linkedin\.com/(?:comm/)?jobs/view/(?:[^/?\s\"']*-)?(\d{6,12})", re.I)


def linkedin_alert_jobs(msg, limit: int = 40) -> list:
    """Jobs listed in a LinkedIn job-alert email you received: title, company, location and the
    posting link. Only the email's own text is read; nothing is fetched from LinkedIn."""
    text, html_body = _message_parts(msg)
    jobs, seen = [], set()

    def add(job_id, title, company="", location=""):
        title = re.sub(r"\s+", " ", html.unescape(title or "")).strip()
        if not job_id or job_id in seen or not title or len(title) > 160:
            return
        if re.search(r"(?i)^(view job|see all jobs|apply|unsubscribe|linkedin|easy apply)", title):
            return
        seen.add(job_id)
        jobs.append({
            "jobId": job_id,
            "title": title[:160],
            "company": re.sub(r"\s+", " ", html.unescape(company or "")).strip()[:120],
            "location": re.sub(r"\s+", " ", html.unescape(location or "")).strip()[:120],
            "url": f"https://www.linkedin.com/jobs/view/{job_id}/",
        })

    # Plain-text alerts list each job as title, company, location, then a "View job: <link>" line.
    lines = [ln.strip() for ln in text.splitlines()]
    for i, line in enumerate(lines):
        m = LINKEDIN_JOB_ID.search(line)
        if not m:
            continue
        before = [ln for ln in lines[max(0, i - 6):i] if ln and not LINKEDIN_JOB_ID.search(ln) and not re.match(r"(?i)^(-+|view job:?.*)$", ln)]
        before = [ln for ln in before if not re.search(r"(?i)(actively recruiting|easy apply|applicants?|promoted|school alumni|connections?|^new$|ago$)", ln)]
        if not before:
            continue
        tail = before[-3:]
        if len(tail) == 3:
            add(m.group(1), tail[0], tail[1], tail[2])
        elif len(tail) == 2:
            add(m.group(1), tail[0], tail[1])
        else:
            add(m.group(1), tail[0])
    # HTML-only alerts: the job title is the link text.
    if not jobs and html_body:
        for m in re.finditer(r"(?is)<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", html_body):
            idm = LINKEDIN_JOB_ID.search(m.group(1))
            label = re.sub(r"<[^>]+>", " ", m.group(2))
            if idm:
                add(idm.group(1), label)
    return jobs[:limit]


def fetch_recent_inbox(email_addr: str, app_password: str, days: int = 45, limit: int = 150) -> dict:
    """Read-only: recent INBOX messages as sender, subject, date and a short text snippet."""
    clean_pw = (app_password or "").replace(" ", "")
    mail = imaplib.IMAP4_SSL("imap.gmail.com", timeout=15)
    try:
        mail.login(email_addr, clean_pw)
        mail.select("INBOX", readonly=True)
        since = time.strftime("%d-%b-%Y", time.gmtime(time.time() - max(1, min(180, days)) * 86400))
        _, data = mail.search(None, f'(SINCE "{since}")')
        ids = data[0].split()[-max(1, min(400, limit)):]
        ids.reverse()
        out = []
        for mid in ids:
            # BODY.PEEK leaves messages unread; the first 24 KB is enough for headers and a snippet.
            _, msg_data = mail.fetch(mid, "(BODY.PEEK[]<0.24000>)")
            raw = next((part[1] for part in msg_data if isinstance(part, tuple)), b"")
            if not raw:
                continue
            msg = email.message_from_bytes(raw)
            sender = _decode_header(msg.get("From", ""))
            if LINKEDIN_ALERT_SENDER.search(sender):
                # Alert emails are long; read the whole message (still read-only) to list every job.
                _, full_data = mail.fetch(mid, "(BODY.PEEK[]<0.400000>)")
                full_raw = next((part[1] for part in full_data if isinstance(part, tuple)), b"")
                if full_raw:
                    msg = email.message_from_bytes(full_raw)
            msg_id = (msg.get("Message-ID") or "").strip() or f"uid-{mid.decode()}"
            date_iso = ""
            try:
                date_iso = email.utils.parsedate_to_datetime(msg.get("Date", "")).isoformat()
            except Exception:
                pass
            out.append({
                "id": hashlib.sha1(msg_id.encode("utf-8", "ignore")).hexdigest()[:16],
                "from": sender[:200],
                "subject": _decode_header(msg.get("Subject", ""))[:300],
                "date": date_iso,
                "snippet": _message_snippet(msg),
                "body": _message_text(msg),
                "alertJobs": linkedin_alert_jobs(msg) if LINKEDIN_ALERT_SENDER.search(sender) else [],
            })
        return {"messages": out}
    finally:
        try:
            mail.logout()
        except Exception:
            pass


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
      <p><strong>Key Qualifications:</strong> Python, TypeScript, React, LangGraph or multi-agent frameworks, Docker, Kubernetes, PyTorch, Playwright browser automation, RAG, OpenTelemetry, and CI/CD.</p>
      <p><strong>Nice to have:</strong> GCP, BigQuery, AWS, Vector Databases.</p>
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
    if (location.search.includes("ineligible=1")) {
      const jdBox = document.querySelector(".section-wrapper.section");
      if (jdBox) {
        jdBox.textContent =
          "Required: at least 8 years of experience with Rust, Terraform, PySpark, MLflow, BigQuery, and Cobol. Active Top Secret TS/SCI clearance required.";
      }
    }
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
      <p><strong>Tech Stack:</strong> Python, TypeScript, React, LangGraph, Playwright, Docker, Kubernetes, PyTorch, RAG, and OpenTelemetry.</p>
      <p><strong>Nice to have:</strong> GCP, BigQuery, Vector Databases.</p>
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
    <p style="font-size:13.5px;color:#475569;">We sent a 6-digit verification code to <strong>candidate@example.com</strong>. Enter the code below to continue.</p>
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
      Architect real-time web retrieval agents, browser execution sandboxes, LLM evaluation harnesses, and distributed Python/TypeScript/React inference services on Kubernetes. Nice to have: AWS, GCP.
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
      Mistral AI is hiring an AI Platform Engineer to architect distributed LLM serving, automated evaluation pipelines,
      high-throughput Python &amp; FastAPI microservices, Kubernetes GPU orchestration, and production telemetry.
      Nice to have: GCP, AWS. Compensation Range: $180,000 - $210,000 USD base salary plus equity.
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

    <!-- Trap 1: Rejects a formatted phone number with pure CSS-in-JS red text (NO .error class, NO aria-invalid!) -->
    <div class="field-box">
      <label for="mh_phone">Mobile Phone *</label>
      <input id="mh_phone" type="tel" required />
      <p id="mh_phone_err" style="display:none;color:rgb(220, 38, 38);font-size:12px;margin:5px 0 0;">
        Phone number must be 10 digits only with no spaces, parentheses, or dashes (e.g. 5550100100)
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

      <div role="link" tabindex="0" class="acct-tile" data-identifier="candidate@example.com" data-email="candidate@example.com" id="google-tile-ravi">
        <span class="acct-name">Jordan Example</span>
        <span class="acct-email">candidate@example.com</span>
      </div>

      <div role="link" tabindex="0" class="acct-tile" data-identifier="other_account" id="google-tile-other">
        <span class="acct-name">Use another account</span>
      </div>
    </div>

    <!-- STEP 2: GOOGLE OAUTH CONSENT / CONTINUE -->
    <div id="oauth-step-consent" style="display:none;">
      <h1>Sign in to Microsoft Careers</h1>
      <div class="sub">Google will share your name and email address (<strong>candidate@example.com</strong>) with Microsoft Careers.</div>
      <div class="btn-row">
        <button type="button" class="btn" id="oauth-consent-cancel">Cancel</button>
        <button type="button" class="btn btn-primary" id="oauth-consent-continue">Continue</button>
      </div>
    </div>
  </div>

  <script>
    let chosenEmail = "";
    document.getElementById("google-tile-ravi").addEventListener("click", () => {
      chosenEmail = "candidate@example.com";
      document.getElementById("oauth-step-chooser").style.display = "none";
      document.getElementById("oauth-step-consent").style.display = "block";
    });

    document.getElementById("oauth-consent-continue").addEventListener("click", () => {
      const payload = {
        type: "MS_GOOGLE_OAUTH_SUCCESS",
        email: chosenEmail || "candidate@example.com",
        name: "Jordan Example",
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
        Signed in with Google as <strong id="ms-authed-user-badge">candidate@example.com</strong>. Before starting your application, please review and accept the Microsoft Candidate Privacy Statement.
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
      window.__MS_SSO_AUDIT__.oauthCompletedEmail = email || "candidate@example.com";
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

LIVE_JOBS_CACHE = {"timestamp": 0.0, "jobs": []}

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
        "resumeFileName": f"{LOCAL_IDENTITY['filePrefix']}_{safe_comp}.pdf",
        "insiderConnections": [
            {
                "role": f"Engineering Manager, {archetype.split('&')[0].strip()}",
                "company": company,
                "badge": "Hiring Team Lead",
                "hook": "Direct team alignment on autonomous agent evaluation & LLM infrastructure",
            },
            {
                "role": "Senior Software Engineer (alumni connection)",
                "company": company,
                "badge": "Alumni Connection",
                "hook": "Shared school background and a similar technical stack",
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
    ]

    # --- Multi-Platform Curated Live Portals (Clean Unfiltered Root Career URLs) ---
    multi_platform_rows = [
        # WORKDAY
        ("AI Agent Runtime & Inference Engineer", "NVIDIA", "Santa Clara, CA • Hybrid", "Workday", "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite", "Architect autonomous agent runtimes, NIM inference microservices in Python & C++, LangGraph workflows, and Kubernetes GPU telemetry.", 1.2, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "2-3", "Hybrid", "$185K - $240K", False),
        ("Software Engineer, Agentforce AI Platform", "Salesforce", "San Francisco, CA • Hybrid", "Workday", "https://salesforce.wd12.myworkdayjobs.com/External_Career_Site", "Build Agentforce multi-agent orchestration, RAG grounding pipelines, TypeScript/React studio components, and Python FastAPI services.", 3.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$170K - $215K", False),
        ("Senior GenAI Platform & Now Assist Engineer", "ServiceNow", "Santa Clara, CA • Hybrid", "Workday", "https://careers.servicenow.com/jobs/", "Design enterprise LLM agents, automated evaluation harnesses, Python/FastAPI inference routers, and distributed cloud workflows.", 6.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$175K - $220K", False),
        ("Machine Learning Engineer, Firefly & GenAI Agents", "Adobe", "San Jose, CA • Hybrid", "Workday", "https://adobe.wd5.myworkdayjobs.com/external_experienced", "Develop multimodal generative AI agents, evaluation benchmarks, PyTorch serving pipelines, and React/TypeScript creative tools.", 10.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$160K - $205K", False),
        ("Full-Stack AI Product Engineer (Illuminate)", "Workday", "Pleasanton, CA • Hybrid", "Workday", "https://workday.wd5.myworkdayjobs.com/Workday", "Build Workday Illuminate AI copilot experiences using React, TypeScript, Python, FastAPI, and Kubernetes microservices.", 16.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$165K - $208K", False),
        ("AI/ML Platform Engineer, Cloud Security & Agents", "Cisco", "San Jose, CA • Remote", "Workday", "https://jobs.cisco.com/jobs/SearchJobs/", "Build AI security copilots, multi-agent telemetry pipelines, Python/Go backends, and Kubernetes cloud deployments.", 26.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "3-4", "Remote", "$168K - $210K", False),
        ("Software Engineer II, GenAI Financial Assistants", "Intuit", "Mountain View, CA • Hybrid", "Workday", "https://intuit.wd1.myworkdayjobs.com/Intuit_Careers", "Engineer GenAI financial agent workflows, LLM evaluation frameworks, Python/TypeScript microservices, and AWS/Kubernetes infra.", 34.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$158K - $195K", False),

        # LINKEDIN JOBS
        ("Software Engineer III, AI Agents & Gemini Platform", "Google (via LinkedIn)", "Mountain View, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/jobs/", "Build agentic evaluation sandboxes, synthetic data generation pipelines, high-throughput Python/TypeScript services, and GCP tooling.", 1.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "2-3", "Hybrid", "$188K - $245K", False),
        ("Software Engineer, Applied AI & Llama Agents", "Meta (via LinkedIn)", "Menlo Park, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/company/meta/jobs/", "Scale Llama agent orchestration, tool-use evaluation harnesses, PyTorch/Python services, and React internal developer tooling.", 2.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$190K - $250K", False),
        ("Software Development Engineer II, Bedrock Agents", "Amazon Web Services (via LinkedIn)", "Seattle, WA • Hybrid", "LinkedIn", "https://www.linkedin.com/company/amazon-web-services/jobs/", "Build AWS Bedrock multi-agent runtime, RAG knowledge bases, Python/TypeScript SDKs, and distributed cloud services.", 5.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "1-2", "Hybrid", "$168K - $218K", False),
        ("AIML Software Engineer, Siri & Agentic Workflows", "Apple (via LinkedIn)", "Cupertino, CA • On-Site", "LinkedIn", "https://www.linkedin.com/company/apple/jobs/", "Architect on-device and cloud LLM agent evaluation, synthetic data pipelines, Python/FastAPI tooling, and full-stack dashboards.", 9.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "On-Site", "$185K - $240K", False),
        ("Senior AI Evaluation & LLM Ops Engineer (Part-Time / Flex)", "Scale AI (via LinkedIn)", "Remote, US", "LinkedIn", "https://www.linkedin.com/company/scaleai/jobs/", "Design coding and browser-agent evaluation rubrics, Python verification scripts, and synthetic persona tasks on a flexible schedule.", 7.0, True, "STEM OPT / W2 Friendly", "Part-Time", "1-2", "Remote", "$75/hr - $110/hr", False),
        ("Machine Learning Platform Engineer, Cortex AI", "Snowflake (via LinkedIn)", "Bellevue, WA • Hybrid", "LinkedIn", "https://www.linkedin.com/company/snowflake-computing/jobs/", "Build Snowflake Cortex LLM functions, multi-agent SQL/RAG pipelines, Python connectors, and Kubernetes distributed compute.", 20.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$180K - $230K", False),
        ("Associate Software Engineer, AI & Cloud Platform", "LinkedIn Corp", "Sunnyvale, CA • Hybrid", "LinkedIn", "https://www.linkedin.com/company/linkedin/jobs/", "Build AI-powered recruiter & jobseeker matching pipelines, Python/Java microservices, and React/TypeScript web applications.", 28.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "0-1", "Hybrid", "$148K - $182K", False),

        # DICE TECH MARKETPLACE
        ("Generative AI & LangGraph Agent Engineer (W2 / C2C / H-1B Transfer)", "Dice Featured — FinTech AI Cloud", "Remote, US", "Dice", "https://www.dice.com/jobs", "Immediate opening for a Generative AI & Multi-Agent Engineer with Python, FastAPI, LangGraph, React, TypeScript, and GCP/AWS. Full H-1B Transfer & STEM OPT sponsorship.", 0.8, True, "H-1B Transfer / W2 / C2C / STEM OPT", "Contract / W2", "2-3", "Remote", "$90/hr - $115/hr W2/C2C", False),
        ("Full-Stack Python & React AI Solutions Engineer", "Dice Direct — Enterprise Cloud Systems", "Sunnyvale, CA • Hybrid", "Dice", "https://www.dice.com/jobs#enterprise-ai", "Build enterprise AI agent sandboxes, synthetic test data pipelines, React/TypeScript UIs, FastAPI backends, and Docker/Kubernetes deployments.", 4.0, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "1-2", "Hybrid", "$155K - $188K", False),
        ("LLM Evaluation & Synthetic Data Pipeline Engineer (C2C / W2)", "Dice Featured — Frontier AI Partner", "San Francisco, CA • Remote", "Dice", "https://www.dice.com/jobs#llm-eval", "Design multi-service synthetic data pipelines, browser agent evaluation harnesses (Playwright), and Python/TypeScript microservices. C2C, W2, and H-1B supported.", 8.0, True, "W2 / C2C / H-1B / OPT Sponsor", "C2C / Corp-to-Corp", "3-4", "Remote", "$95/hr - $125/hr C2C", False),
        ("Part-Time AI Red-Teaming & Python Automation Engineer", "Dice Direct — AI Safety Lab", "Remote, US", "Dice", "https://www.dice.com/jobs#parttime-ai", "20-25 hrs/week part-time role building automated Python test suites, Playwright browser agent benchmarks, and LLM evaluation prompts.", 11.0, True, "F-1 OPT / STEM OPT / W2 Friendly", "Part-Time", "1-2", "Remote", "$70/hr - $95/hr", False),
        ("Senior Cloud & Kubernetes Platform Engineer (AI Infra)", "Dice Featured — Hyperscale Cloud", "Austin, TX • Remote", "Dice", "https://www.dice.com/jobs#cloud-k8s", "Scale GPU/TPU Kubernetes clusters, FastAPI model gateways, Terraform IaC, and distributed observability on GCP and AWS.", 22.0, True, "H-1B Transfer & W2 / C2C Sponsor", "Contract-to-Hire", "4-6", "Remote", "$170K - $205K", False),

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
        ("Senior AI Engineer, Copilot Studio & Multi-Agent Runtime", "Microsoft", "Redmond, WA • Hybrid", "Microsoft Careers", "https://jobs.careers.microsoft.com/global/en/search", "Architect Copilot Studio autonomous agents, Python/C#/TypeScript services, evaluation harnesses, and Azure/Kubernetes runtime.", 1.5, True, "H-1B Transfer & Cap Sponsor (E-Verify)", "Full-Time", "3-4", "Hybrid", "$182K - $238K", False),
        ("Founding AI Agent & Evaluation Engineer", "Wellfound AI Unicorn", "San Francisco, CA • Hybrid", "Wellfound / BuiltIn", "https://wellfound.com/jobs", "Build autonomous browser agents, Playwright execution sandboxes, LangGraph orchestrators, and React/TypeScript developer consoles.", 3.0, True, "H-1B Transfer & O-1 / STEM OPT", "Full-Time", "2-3", "Hybrid", "$175K - $220K + Equity", False),
        ("Full-Stack AI Product Engineer (Python + TypeScript)", "BuiltIn SF — Series B AI Lab", "San Francisco, CA • Remote", "BuiltIn", "https://builtin.com/jobs", "Ship customer-facing AI agent workflows, FastAPI backends, Next.js/React interfaces, and automated LLM evaluation pipelines.", 8.0, True, "H-1B Sponsor & STEM OPT E-Verify", "Full-Time", "1-2", "Remote", "$160K - $195K", False),
        ("AI Infrastructure & Distributed Systems Engineer", "Palantir / Lever Partner", "Palo Alto, CA • Hybrid", "Lever", "https://jobs.lever.co/palantir", "Build mission-critical AIP agent workflows, distributed Python/TypeScript services, Kubernetes orchestration, and evaluation telemetry.", 12.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "2-3", "Hybrid", "$180K - $230K", False),
        ("Applied AI & RAG Pipeline Engineer", "Indeed Featured Tech", "Austin, TX • Remote", "Indeed / iCIMS", "https://www.indeed.com/", "Design production RAG & LLM pipelines, Python FastAPI microservices, React analytics UIs, and Docker/Kubernetes deployments.", 36.0, True, "H-1B Transfer & STEM OPT E-Verify", "Full-Time", "3-4", "Remote", "$162K - $196K", False),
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


REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_ROOT = REPO_ROOT / "extension" / "hub"
SHARED_ROOT = REPO_ROOT / "extension" / "shared"
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
}


def safe_child(root: Path, relative: str) -> Path | None:
    target = (root / urllib.parse.unquote(relative)).resolve()
    return target if target.is_relative_to(root.resolve()) else None


def safe_shared_asset(relative: str) -> Path | None:
    target = safe_child(SHARED_ROOT, relative)
    if target is None or target.name.startswith("local_") or target.suffix not in {".js", ".css"}:
        return None
    return target


# Only what the match score reads. Name, contact details, address, EEO answers, education,
# saved answers, secrets and resume files never leave the machine through this endpoint.
SCORE_PROFILE_KEYS = ("preferences", "summary", "summaryShort", "skillsCategories", "allSkillsFlat", "certifications", "userEditedAt", "userEditedSections")
SCORE_PERSONAL_KEYS = ("totalYearsNumeric", "yearsOfExperienceRange", "spokenLanguages")
SCORE_WORK_AUTH_KEYS = ("workAuthConfirmed", "authorizedUS", "requireSponsorship", "visaStatus", "requiresH1BTransfer", "citizenship")
SCORE_EVIDENCE_KEYS = ("workAuthorization", "experienceSummary", "forbiddenTitleTerms", "skills", "evidence", "certifications")


def build_score_profile(shared_root: Path | None = None) -> dict:
    """The scoring-only slice of the local profile and evidence bank, for the web Hub to score jobs itself."""
    root = shared_root or SHARED_ROOT

    def read(name: str) -> dict:
        try:
            data = json.loads((root / name).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    raw_profile = read("local_profile.json")
    prof = raw_profile.get("profile") if isinstance(raw_profile.get("profile"), dict) else raw_profile
    bank = read("local_evidence.json")
    if not prof and not bank:
        return {"ok": False, "reason": "no_local_profile"}
    profile = {key: prof[key] for key in SCORE_PROFILE_KEYS if key in prof}
    personal = prof.get("personal") or {}
    profile["personal"] = {key: personal[key] for key in SCORE_PERSONAL_KEYS if key in personal}
    work_auth = prof.get("workAuthAndEEO") or {}
    profile["workAuthAndEEO"] = {key: work_auth[key] for key in SCORE_WORK_AUTH_KEYS if key in work_auth}
    profile["workExperience"] = [
        {"company": w.get("company"), "title": w.get("title"), "highlights": w.get("highlights") or [], "subRoles": w.get("subRoles") or []}
        for w in prof.get("workExperience") or []
        if isinstance(w, dict)
    ]
    profile["projects"] = [
        {"name": p.get("name"), "stack": p.get("stack"), "bullets": p.get("bullets") or []} for p in prof.get("projects") or [] if isinstance(p, dict)
    ]
    evidence_bank = {key: bank[key] for key in SCORE_EVIDENCE_KEYS if key in bank}
    evidence_bank["roles"] = [
        {"id": r.get("id"), "company": r.get("company"), "title": r.get("title"), "period": r.get("period"), "projects": r.get("projects") or []}
        for r in bank.get("roles") or []
        if isinstance(r, dict)
    ]
    evidence_bank["personalProjects"] = [
        {"id": p.get("id"), "name": p.get("name"), "tools": p.get("tools") or [], "affiliationStatus": p.get("affiliationStatus")}
        for p in bank.get("personalProjects") or []
        if isinstance(p, dict)
    ]
    return {"ok": True, "profile": profile, "evidenceBank": evidence_bank}


def seed_jobs_enabled() -> bool:
    return os.environ.get("JOBIFY_SEED_JOBS") == "1"


def development_seed_jobs() -> list:
    """Sandbox fixtures for offline development. They are never live jobs."""
    if not seed_jobs_enabled():
        return []
    if not LIVE_JOBS_CACHE["jobs"]:
        jobs = _build_seeded_multi_platform_jobs()
        for job in jobs:
            job["seeded"] = True
            job["badge"] = "Development fixture"
        LIVE_JOBS_CACHE["jobs"] = jobs
    return LIVE_JOBS_CACHE["jobs"]


JOB_SOURCES_PATH = Path(__file__).resolve().parent.parent / "extension" / "shared" / "jobs" / "sources.js"
JOB_SOURCES = json.loads(JOB_SOURCES_PATH.read_text(encoding="utf-8").split("export default ", 1)[1].rstrip().rstrip(";"))


def is_allowed_source_url(raw_url: str) -> bool:
    parsed = urllib.parse.urlsplit(raw_url)
    if parsed.scheme != "https" or parsed.username or parsed.password:
        return False
    # Keep in step with isAllowedSourceUrl in extension/shared/jobs/registry.js.
    fixed_paths = {
        "remotive": ("remotive.com", "/api/remote-jobs"),
        "remoteok": ("remoteok.com", "/api"),
        "jobicy": ("jobicy.com", "/api/v2/remote-jobs"),
        "amazon": ("www.amazon.jobs", "/en/search.json"),
        "himalayas": ("himalayas.app", "/jobs/api/search"),
        "usajobs": ("data.usajobs.gov", "/api/search"),
        "atlassian": ("www.atlassian.com", "/endpoint/careers/listings"),
    }
    for source in JOB_SOURCES:
        kind, slug = source["type"], source.get("slug", "")
        if kind in fixed_paths:
            if (parsed.netloc, parsed.path) == fixed_paths[kind]:
                return True
            continue
        if kind == "hn" and parsed.netloc == "hn.algolia.com" and (
            parsed.path == "/api/v1/search_by_date" or re.fullmatch(r"/api/v1/items/\d+", parsed.path)
        ):
            return True
        if kind == "greenhouse" and parsed.netloc == "boards-api.greenhouse.io" and parsed.path.startswith(f"/v1/boards/{slug}/"):
            return True
        if kind == "ashby" and parsed.netloc == "api.ashbyhq.com" and parsed.path == f"/posting-api/job-board/{slug}":
            return True
        if kind == "lever" and parsed.netloc == "api.lever.co" and parsed.path == f"/v0/postings/{slug}":
            return True
        if kind == "smartrecruiters" and parsed.netloc == "api.smartrecruiters.com" and parsed.path.startswith(f"/v1/companies/{slug}/postings"):
            return True
        if kind == "workable" and parsed.netloc == "apply.workable.com" and (
            parsed.path == f"/api/v1/widget/accounts/{slug}" or parsed.path.startswith(f"/api/v2/accounts/{slug}/jobs/")
        ):
            return True
        if kind == "workday" and f"https://{parsed.netloc}" == source["host"] and parsed.path.startswith(f"/wday/cxs/{source['tenant']}/{source['site']}/"):
            return True
        if kind == "eightfold" and f"https://{parsed.netloc}" == source["host"] and (
            parsed.path in {"/api/pcsx/search", "/api/pcsx/position_details", "/api/apply/v2/jobs"}
            or re.fullmatch(r"/api/apply/v2/jobs/\d+", parsed.path)
        ):
            return True
        if kind == "oraclehcm" and f"https://{parsed.netloc}" == source["host"] and parsed.path in {
            "/hcmRestApi/resources/latest/recruitingCEJobRequisitions",
            "/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails",
        }:
            return True
        if kind == "rippling" and parsed.netloc == "api.rippling.com" and (
            parsed.path == f"/platform/api/ats/v1/board/{slug}/jobs"
            or parsed.path.startswith(f"/platform/api/ats/v1/board/{slug}/jobs/")
        ):
            return True
    return False


# Idle keep-alive connections per board host. Each request runs on its own thread, so the pool
# is shared under a lock; reusing a TLS connection roughly halves a proxied board request.
_PROXY_POOL: dict[str, list[tuple[http.client.HTTPSConnection, float]]] = {}
_PROXY_POOL_LOCK = threading.Lock()
_PROXY_POOL_MAX_IDLE = 8
_PROXY_POOL_IDLE_SECONDS = 15  # boards may drop idle connections silently; never reuse old ones


def _passthrough_proxy_headers(headers_obj) -> dict[str, str]:
    if not headers_obj:
        return {}
    out: dict[str, str] = {}
    for canonical, key in (("Cf-Mitigated", "cf-mitigated"), ("Retry-After", "retry-after")):
        val = headers_obj.get(key)
        if val:
            out[canonical] = str(val).strip()
    return out


def _pooled_request(raw_url: str, body: bytes | None, headers: dict) -> tuple[int, bytes, dict[str, str]] | None:
    """Sends the request over a pooled connection. Returns None for a redirect, so the caller
    can let urllib follow it."""
    parts = urllib.parse.urlsplit(raw_url)
    if parts.scheme != "https" or not parts.hostname:
        return None
    host = parts.netloc
    target = parts.path + (f"?{parts.query}" if parts.query else "")
    method = "POST" if body is not None else "GET"
    for attempt in range(2):
        conn = None
        with _PROXY_POOL_LOCK:
            idle = _PROXY_POOL.get(host) or []
            while idle and conn is None:
                candidate, last_used = idle.pop()
                if time.monotonic() - last_used <= _PROXY_POOL_IDLE_SECONDS:
                    conn = candidate
                else:
                    candidate.close()
        reused = conn is not None
        conn = conn or http.client.HTTPSConnection(host, timeout=12)
        try:
            conn.request(method, target, body=body, headers=headers)
            response = conn.getresponse()
            data = response.read()
        except (http.client.HTTPException, ConnectionError, TimeoutError, OSError):
            conn.close()
            if reused and attempt == 0:
                continue  # the board closed an idle connection; try once on a fresh one
            raise
        if response.will_close:
            conn.close()
        else:
            with _PROXY_POOL_LOCK:
                idle = _PROXY_POOL.setdefault(host, [])
                if len(idle) < _PROXY_POOL_MAX_IDLE:
                    idle.append((conn, time.monotonic()))
                else:
                    conn.close()
        if 300 <= response.status < 400:
            return None
        passthrough = _passthrough_proxy_headers(response.headers)
        return response.status, data if response.status < 400 else data[:2000], passthrough
    return None


def proxy_source_request(raw_url: str, body: bytes | None = None) -> tuple[int, bytes, dict[str, str]]:
    headers = {"Accept": "application/json", "Cache-Control": "no-cache", "Pragma": "no-cache", "User-Agent": "JobifyLocal/2.0"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        pooled = _pooled_request(raw_url, body, headers)
        if pooled is not None:
            return pooled
        request = urllib.request.Request(raw_url, data=body, headers=headers, method="POST" if body is not None else "GET")
        with urllib.request.urlopen(request, timeout=12) as response:
            return response.status, response.read(), _passthrough_proxy_headers(response.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read()[:2000], _passthrough_proxy_headers(getattr(err, "headers", None))
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, ConnectionError, OSError) as exc:
        is_timeout = isinstance(exc, TimeoutError) or isinstance(getattr(exc, "reason", None), TimeoutError)
        code = 504 if is_timeout else 502
        return code, json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}).encode("utf-8"), {}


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
    <div style="font-size:13px;color:#475569;margin-bottom:10px;">San Francisco, CA • Full-Time • $190,000 - $230,000</div>
    <p data-jobify-jd style="font-size:13px;color:#475569;margin:0 0 16px;">Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation and agent sandbox pipelines.</p>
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

    if (scenario === "workday_beecatcher_dup" || scenario === "manual_autofill_auth_wall" || scenario === "workday_create_rejected") {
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
          if (scenario === "workday_create_rejected") {
            // The site refuses every account (like a password rule the saved password can't meet).
            window.__GAUNTLET_AUDIT__.rejectedAttempts = (window.__GAUNTLET_AUDIT__.rejectedAttempts || 0) + 1;
            const errEl = document.getElementById("wd-err");
            errEl.textContent = "Account creation is unavailable for this email address. Contact the recruiting team.";
            errEl.style.display = "block";
            return;
          }
          window.__GAUNTLET_AUDIT__.sawDuplicateAccountError = true;
          const errEl = document.getElementById("wd-err");
          errEl.textContent = "An account already exists with this email address. Please sign in.";
          errEl.style.display = "block";
        } else {
          if (!em || !pw) return;
          if (scenario === "workday_create_rejected") {
            window.__GAUNTLET_AUDIT__.rejectedAttempts = (window.__GAUNTLET_AUDIT__.rejectedAttempts || 0) + 1;
            const errEl = document.getElementById("wd-err");
            errEl.textContent = "Wrong email address or password. Try again.";
            errEl.style.display = "block";
            return;
          }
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
        document.getElementById("sap-open-privacy").textContent = "Data privacy statement accepted";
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
    <p data-jobify-jd style="font-size:13px;color:#475569;margin-bottom:16px;">Build Python, TypeScript, React, FastAPI, Docker, and Kubernetes LLM evaluation and agent sandbox pipelines.</p>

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
        self.send_header("Access-Control-Expose-Headers", "Cf-Mitigated, Retry-After")

    def do_OPTIONS(self):
        if self._reject_if_untrusted():
            return
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def _write_body(self, raw: bytes):
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, code: int, payload: dict):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self._write_body(raw)

    def _send_proxy_response(self, code: int, raw: bytes, passthrough: dict[str, str]):
        self.send_response(code)
        self._send_cors()
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        for key, value in passthrough.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self._write_body(raw)

    def _send_static(self, target: Path | None):
        if target is None or not target.is_file() or target.suffix not in STATIC_TYPES:
            return self._send_json(404, {"ok": False, "error": "Not found"})
        raw = target.read_bytes()
        self.send_response(200)
        self._send_cors()
        self.send_header("Content-Type", STATIC_TYPES[target.suffix])
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self._write_body(raw)

    def _send_html(self, html: str):
        raw = personalize_sandbox_html(html).encode("utf-8")
        self.send_response(200)
        self._send_cors()
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self._write_body(raw)

    def do_GET(self):
        if self._reject_if_untrusted():
            return
        path = self.path.split("?")[0]
        query = self.path.split("?")[1] if "?" in self.path else ""
        if path in ("/", "/app"):
            return self._send_static(WEB_ROOT / "index.html")
        if path.startswith("/hub/"):
            return self._send_static(safe_child(WEB_ROOT, path[len("/hub/"):]))
        if path.startswith("/shared/"):
            return self._send_static(safe_shared_asset(path[len("/shared/"):]))
        if path in ("/health", "/api/health"):
            return self._send_json(200, {"status": "ok", "pdflatex": bool(shutil.which("pdflatex"))})
        if path == "/api/score-profile":
            # Only this Hub page may read it: browsers mark another site's request cross-site.
            if (self.headers.get("Sec-Fetch-Site") or "same-origin") not in ("same-origin", "none"):
                return self._send_json(403, {"ok": False, "error": "Origin not allowed"})
            payload = build_score_profile()
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self._write_body(raw)
            return
        if path == "/api/resume/standard":
            params = urllib.parse.parse_qs(query)
            variant = (params.get("variant", ["1page"])[0] or "1page").strip().lower()
            download = (params.get("download", ["0"])[0] or "0").strip() == "1"
            assets_dir = Path(__file__).resolve().parent.parent / "extension" / "assets"
            fname = "standard_resume_master.pdf" if variant == "master" else "standard_resume_1page.pdf"
            pdf_path = assets_dir / fname
            if not pdf_path.exists():
                fallback = assets_dir / "standard_resume_1page.pdf"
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
            self._write_body(raw_pdf)
            return
        if path == "/api/jobs":
            all_jobs = development_seed_jobs()
            filtered = filter_jobs_list(all_jobs, query)
            return self._send_json(
                200,
                {
                    "ok": True,
                    "count": len(filtered),
                    "totalPool": len(all_jobs),
                    "seedMode": seed_jobs_enabled(),
                    "staffingAgenciesCount": len(STAFFING_AGENCIES_DIRECTORY),
                    "jobs": filtered,
                },
            )
        if path == "/api/source-proxy":
            target = (urllib.parse.parse_qs(query).get("url") or [""])[0]
            if not is_allowed_source_url(target):
                return self._send_json(403, {"ok": False, "error": "Source URL is not allowed"})
            status, raw, passthrough = proxy_source_request(target)
            self._send_proxy_response(status, raw, passthrough)
            return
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
        if route == "/api/source-proxy":
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            target = (urllib.parse.parse_qs(query).get("url") or [""])[0]
            if not is_allowed_source_url(target) or "/wday/cxs/" not in target:
                return self._send_json(403, {"ok": False, "error": "Source URL is not allowed"})
            length = min(int(self.headers.get("Content-Length") or 0), 4096)
            status, raw, passthrough = proxy_source_request(target, self.rfile.read(length))
            self._send_proxy_response(status, raw, passthrough)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length < 0 or length > MAX_POST_BYTES:
                return self._send_json(413, {"ok": False, "error": "Request body too large"})
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            if not isinstance(body, dict):
                raise ValueError("JSON body must be an object")
        except (ValueError, UnicodeDecodeError) as exc:
            return self._send_json(400, {"ok": False, "error": f"Invalid JSON body: {exc}"})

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

        if route == "/api/imap-inbox":
            try:
                res = fetch_recent_inbox(
                    body.get("email", ""),
                    body.get("appPassword", ""),
                    int(body.get("days") or 45),
                    int(body.get("limit") or 150),
                )
                return self._send_json(200, {"ok": True, **res})
            except Exception as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)[:200]})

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
                            if len(GEMINI_MODEL_COOLDOWN) > 250:
                                stale = [
                                    k for k, v in list(GEMINI_MODEL_COOLDOWN.items())
                                    if (isinstance(v, dict) and now_s - v.get("ts", 0) >= 900)
                                    or (isinstance(v, (int, float)) and v <= now_s)
                                ]
                                for k in stale:
                                    GEMINI_MODEL_COOLDOWN.pop(k, None)
                                if len(GEMINI_MODEL_COOLDOWN) > 250:
                                    for k in list(GEMINI_MODEL_COOLDOWN.keys())[: len(GEMINI_MODEL_COOLDOWN) - 200]:
                                        GEMINI_MODEL_COOLDOWN.pop(k, None)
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


if __name__ == "__main__":
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), JobifyHandler)
    except OSError as exc:
        raise SystemExit(f"Jobify Companion Server could not bind 127.0.0.1:{PORT} ({exc}). Is another copy already running?")
    print(f"⚡ Jobify Companion Server listening on http://127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass  # Ctrl+C: exit quietly instead of printing a traceback.
    finally:
        server.server_close()

