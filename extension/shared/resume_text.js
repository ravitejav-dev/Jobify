// Reads the plain text out of a resume file (PDF, DOCX or TXT) entirely on this machine.
// No upload, no server, no third-party library. Covers the PDFs that Word, Google Docs,
// Chrome/Skia, LaTeX and most resume builders produce: Flate streams, object streams,
// ToUnicode maps, WinAnsi and /Differences encodings. A scanned (image-only) PDF has no
// text to read; the caller then asks the user to paste the text instead.

const latin1 = new TextDecoder("latin1");

async function inflate(bytes) {
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (_) {
      // try the next format
    }
  }
  return null;
}

// ---------- PDF object model ----------

function findStreamData(raw, bytes, objStart, objEnd) {
  const sIdx = raw.indexOf("stream", objStart);
  if (sIdx < 0 || sIdx > objEnd) return null;
  let dataStart = sIdx + 6;
  if (raw[dataStart] === "\r") dataStart++;
  if (raw[dataStart] === "\n") dataStart++;
  const dict = raw.slice(objStart, sIdx);
  const lenMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
  let dataEnd = lenMatch ? dataStart + Number(lenMatch[1]) : -1;
  if (dataEnd < 0 || raw.slice(dataEnd, dataEnd + 12).indexOf("endstream") < 0) {
    dataEnd = raw.indexOf("endstream", dataStart);
    if (dataEnd < 0) return null;
    while (dataEnd > dataStart && (raw[dataEnd - 1] === "\n" || raw[dataEnd - 1] === "\r")) dataEnd--;
  }
  return { dict, data: bytes.subarray(dataStart, dataEnd) };
}

function ascii85Decode(bytes) {
  const src = latin1.decode(bytes).replace(/\s+/g, "").replace(/^<~/, "");
  const end = src.indexOf("~>");
  const body = end >= 0 ? src.slice(0, end) : src;
  const out = [];
  let group = [];
  const emit = (vals, count) => {
    let n = 0;
    for (const v of vals) n = n * 85 + v;
    const b = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    out.push(...b.slice(0, count));
  };
  for (const ch of body) {
    if (ch === "z" && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    const v = ch.charCodeAt(0) - 33;
    if (v < 0 || v > 84) continue;
    group.push(v);
    if (group.length === 5) { emit(group, 4); group = []; }
  }
  if (group.length > 1) {
    const count = group.length - 1;
    while (group.length < 5) group.push(84);
    emit(group, count);
  }
  return new Uint8Array(out);
}

function asciiHexDecode(bytes) {
  const hex = latin1.decode(bytes).replace(/[^0-9A-Fa-f]/g, "");
  const out = new Uint8Array(Math.ceil(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2).padEnd(2, "0"), 16);
  return out;
}

async function decodeStream(stream) {
  if (!stream) return null;
  const filterVal = (stream.dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [])[1] || "";
  const filters = filterVal.match(/\/\w+/g) || [];
  let data = stream.data;
  for (const f of filters) {
    if (f === "/FlateDecode" || f === "/Fl") data = await inflate(data);
    else if (f === "/ASCII85Decode" || f === "/A85") data = ascii85Decode(data);
    else if (f === "/ASCIIHexDecode" || f === "/AHx") data = asciiHexDecode(data);
    else return null; // images (DCT, JPX...) and rare filters carry no text
    if (!data) return null;
  }
  return data;
}

async function loadPdfObjects(bytes) {
  const raw = latin1.decode(bytes);
  const objects = new Map(); // objNum -> { body: string, stream: {dict,data}|null }
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = objRe.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endobj", start);
    if (end < 0) break;
    const stream = findStreamData(raw, bytes, start, end);
    const body = stream ? stream.dict : raw.slice(start, end);
    objects.set(Number(m[1]), { body, stream });
    objRe.lastIndex = end;
  }
  // Objects packed inside compressed object streams (PDF 1.5+, Word and Chrome use these).
  for (const [, obj] of [...objects]) {
    if (!/\/Type\s*\/ObjStm\b/.test(obj.body)) continue;
    const data = await decodeStream(obj.stream);
    if (!data) continue;
    const text = latin1.decode(data);
    const first = Number((obj.body.match(/\/First\s+(\d+)/) || [])[1] || 0);
    const n = Number((obj.body.match(/\/N\s+(\d+)/) || [])[1] || 0);
    const header = text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const num = header[i * 2];
      const off = first + header[i * 2 + 1];
      const next = i + 1 < n ? first + header[(i + 1) * 2 + 1] : text.length;
      if (!objects.has(num)) objects.set(num, { body: text.slice(off, next), stream: null });
    }
  }
  return objects;
}

const refNum = (s) => {
  const m = String(s || "").match(/^\s*(\d+)\s+\d+\s+R/);
  return m ? Number(m[1]) : null;
};

// Returns the text of a "<< ... >>" dictionary that starts at `from`.
function readDict(s, from) {
  const start = s.indexOf("<<", from);
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < s.length - 1; i++) {
    if (s[i] === "<" && s[i + 1] === "<") { depth++; i++; }
    else if (s[i] === ">" && s[i + 1] === ">") { depth--; i++; if (depth === 0) return s.slice(start, i + 1); }
  }
  return s.slice(start);
}

// The value of /Key in a dictionary: an inline dictionary, an array, or an indirect reference.
function dictValue(objects, body, key) {
  const re = new RegExp(`/${key}(?![A-Za-z0-9])\\s*`);
  const m = re.exec(body);
  if (!m) return "";
  const at = m.index + m[0].length;
  if (body.startsWith("<<", at)) return readDict(body, at);
  if (body[at] === "[") return body.slice(at, body.indexOf("]", at) + 1);
  const r = refNum(body.slice(at));
  if (r !== null) return objects.get(r)?.body || "";
  return body.slice(at).split(/[\s/>]/)[0];
}

// ---------- Fonts & encodings ----------

const WIN_ANSI_EXTRA = {
  0x7f: "•", 0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰", 0x8a: "Š",
  0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—",
  0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ"
};
const GLYPH_NAMES = {
  space: " ", fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl", quoteright: "’", quoteleft: "‘",
  quotedblleft: "“", quotedblright: "”", quotesingle: "'", quotedbl: "\"", bullet: "•", endash: "–", emdash: "—",
  hyphen: "-", minus: "-", periodcentered: "·", ellipsis: "…", copyright: "©", registered: "®", trademark: "™",
  period: ".", comma: ",", colon: ":", semicolon: ";", slash: "/", backslash: "\\", parenleft: "(", parenright: ")",
  bracketleft: "[", bracketright: "]", braceleft: "{", braceright: "}", at: "@", ampersand: "&", percent: "%",
  dollar: "$", numbersign: "#", plus: "+", equal: "=", less: "<", greater: ">", question: "?", exclam: "!",
  asterisk: "*", underscore: "_", bar: "|", asciitilde: "~", asciicircum: "^", grave: "`", dotlessi: "ı",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9"
};

function glyphToChar(name) {
  if (GLYPH_NAMES[name] !== undefined) return GLYPH_NAMES[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  const uni = name.match(/^uni([0-9A-Fa-f]{4,6})$/) || name.match(/^u([0-9A-Fa-f]{4,6})$/);
  if (uni) return String.fromCodePoint(parseInt(uni[1], 16));
  return "";
}

function parseToUnicode(text) {
  const map = new Map();
  let codeBytes = 1;
  const cs = text.match(/begincodespacerange\s*<([0-9A-Fa-f]+)>/);
  if (cs) codeBytes = Math.max(1, cs[1].length / 2);
  const hexToStr = (hex) => {
    let out = "";
    for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    if (hex.length % 4 === 2) out += String.fromCharCode(parseInt(hex.slice(-2), 16));
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) map.set(parseInt(pair[1], 16), hexToStr(pair[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(r[1], 16);
      const hi = parseInt(r[2], 16);
      if (hi - lo > 65535) continue;
      if (r[3].startsWith("[")) {
        const items = [...r[3].matchAll(/<([0-9A-Fa-f]*)>/g)].map((x) => hexToStr(x[1]));
        for (let c = lo; c <= hi; c++) map.set(c, items[c - lo] || "");
      } else {
        const base = r[3].slice(1, -1);
        const start = hexToStr(base);
        const lastCode = start.charCodeAt(start.length - 1);
        for (let c = lo; c <= hi; c++) map.set(c, start.slice(0, -1) + String.fromCharCode(lastCode + (c - lo)));
      }
    }
  }
  return { map, codeBytes };
}

function numberArray(objects, body, key) {
  const v = dictValue(objects, body, key);
  return (v.match(/-?\d+\.?\d*/g) || []).map(Number);
}

// Glyph advance widths (in 1/1000 of the font size) so word gaps can be told from kerning.
function readWidths(objects, fontBody) {
  const widths = new Map();
  let fallback = 500;
  if (/\/Subtype\s*\/Type0/.test(fontBody)) {
    const desc = dictValue(objects, fontBody, "DescendantFonts");
    const descRef = refNum((desc.match(/(\d+\s+\d+\s+R)/) || [])[1]);
    const descBody = descRef !== null ? objects.get(descRef)?.body || "" : readDict(desc, 0);
    const dw = descBody.match(/\/DW\s+(\d+)/);
    fallback = dw ? Number(dw[1]) : 1000;
    let w = dictValue(objects, descBody, "W");
    if (w.startsWith("[")) {
      // dictValue stops at the first "]", so read the nested array by hand.
      const at = descBody.indexOf("/W");
      let depth = 0;
      let end = at;
      for (let i = descBody.indexOf("[", at); i < descBody.length; i++) {
        if (descBody[i] === "[") depth++;
        else if (descBody[i] === "]" && --depth === 0) { end = i; break; }
      }
      w = descBody.slice(descBody.indexOf("[", at) + 1, end);
    }
    const toks = w.match(/\[|\]|-?\d+\.?\d*/g) || [];
    for (let i = 0; i < toks.length; ) {
      const first = Number(toks[i]);
      if (toks[i + 1] === "[") {
        let c = first;
        i += 2;
        while (i < toks.length && toks[i] !== "]") widths.set(c++, Number(toks[i++]));
        i++;
      } else {
        const last = Number(toks[i + 1]);
        const width = Number(toks[i + 2]);
        if (last - first < 70000) for (let c = first; c <= last; c++) widths.set(c, width);
        i += 3;
      }
    }
  } else {
    const firstChar = Number((fontBody.match(/\/FirstChar\s+(\d+)/) || [])[1] || 0);
    numberArray(objects, fontBody, "Widths").forEach((width, idx) => widths.set(firstChar + idx, width));
    const missing = fontBody.match(/\/MissingWidth\s+(\d+)/);
    if (missing) fallback = Number(missing[1]);
  }
  return { widths, fallback };
}

async function buildFont(objects, fontBody) {
  const font = { cmap: null, codeBytes: 1, differences: new Map(), ...readWidths(objects, fontBody) };
  const tuRef = refNum((fontBody.match(/\/ToUnicode\s+(\d+\s+\d+\s+R)/) || [])[1]);
  if (tuRef !== null) {
    const data = await decodeStream(objects.get(tuRef)?.stream);
    if (data) {
      const parsed = parseToUnicode(latin1.decode(data));
      font.cmap = parsed.map;
      font.codeBytes = parsed.codeBytes;
    }
  }
  if (!font.cmap && /\/Subtype\s*\/Type0/.test(fontBody)) font.codeBytes = 2;
  const enc = dictValue(objects, fontBody, "Encoding");
  const diffs = (enc.match(/\/Differences\s*\[([^\]]*)\]/) || [])[1];
  if (diffs) {
    let code = 0;
    for (const tok of diffs.match(/\d+|\/[^\s/\[\]]+/g) || []) {
      if (/^\d+$/.test(tok)) code = Number(tok);
      else font.differences.set(code++, glyphToChar(tok.slice(1)));
    }
  }
  return font;
}

// Returns the shown text and its advance in 1/1000 units of the font size.
function decodeShown(font, byteStr) {
  let text = "";
  let advance = 0;
  const widthOf = (code) => (font?.widths?.has(code) ? font.widths.get(code) : font?.fallback ?? 500);
  if (font?.cmap) {
    const step = font.codeBytes;
    for (let i = 0; i + step <= byteStr.length; i += step) {
      let code = 0;
      for (let k = 0; k < step; k++) code = (code << 8) | byteStr.charCodeAt(i + k);
      text += font.cmap.get(code) ?? "";
      advance += widthOf(code);
    }
    return { text, advance };
  }
  if (font?.codeBytes === 2) return { text: "", advance: 0 }; // CID font with no map: nothing readable
  for (let i = 0; i < byteStr.length; i++) {
    const c = byteStr.charCodeAt(i);
    if (font?.differences?.has(c)) text += font.differences.get(c);
    else if (WIN_ANSI_EXTRA[c]) text += WIN_ANSI_EXTRA[c];
    else text += String.fromCharCode(c);
    advance += widthOf(c);
  }
  return { text, advance };
}

// ---------- Content stream ----------

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  const isWs = (c) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0";
  const isDelim = (c) => "()<>[]{}/%".includes(c);
  while (i < n) {
    const c = src[i];
    if (isWs(c)) { i++; continue; }
    if (c === "%") { while (i < n && src[i] !== "\n" && src[i] !== "\r") i++; continue; }
    if (c === "(") {
      let depth = 1;
      let s = "";
      i++;
      while (i < n && depth > 0) {
        const ch = src[i];
        if (ch === "\\") {
          const nx = src[i + 1];
          const esc = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
          if (esc[nx] !== undefined) { s += esc[nx]; i += 2; }
          else if (/[0-7]/.test(nx)) {
            const oct = src.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
            s += String.fromCharCode(parseInt(oct, 8) & 0xff);
            i += 1 + oct.length;
          } else if (nx === "\r" || nx === "\n") { i += nx === "\r" && src[i + 2] === "\n" ? 3 : 2; }
          else { s += nx || ""; i += 2; }
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") { depth--; if (depth === 0) { i++; break; } }
        s += ch;
        i++;
      }
      tokens.push({ t: "str", v: s });
      continue;
    }
    if (c === "<" && src[i + 1] !== "<") {
      const end = src.indexOf(">", i);
      const hex = src.slice(i + 1, end < 0 ? n : end).replace(/\s+/g, "");
      let s = "";
      const h = hex.length % 2 ? `${hex}0` : hex;
      for (let k = 0; k < h.length; k += 2) s += String.fromCharCode(parseInt(h.slice(k, k + 2), 16));
      tokens.push({ t: "str", v: s });
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === "<" || c === ">") { tokens.push({ t: "op", v: src.slice(i, i + 2) }); i += 2; continue; }
    if (c === "[" || c === "]") { tokens.push({ t: c }); i++; continue; }
    if (c === "/") {
      let j = i + 1;
      while (j < n && !isWs(src[j]) && !isDelim(src[j])) j++;
      tokens.push({ t: "name", v: src.slice(i + 1, j) });
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !isWs(src[j]) && !isDelim(src[j])) j++;
    if (j === i) { i++; continue; }
    const word = src.slice(i, j);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) tokens.push({ t: "num", v: Number(word) });
    else tokens.push({ t: "op", v: word });
    i = j;
  }
  return tokens;
}

function contentToText(src, fonts) {
  const tokens = tokenize(src);
  const lines = [];
  let line = "";
  let operands = [];
  let font = null;
  let fontSize = 10;
  let sx = 1; // text-matrix scale (text space -> page space)
  let sy = 1;
  let lineX = 0; // start of the current text line (user space before the CTM)
  let lineY = 0;
  let x = 0; // current pen position (user space before the CTM)
  let endX = null; // where the previous run ended
  let leading = 0;
  let inArray = false;
  let arr = [];
  // Graphics state: q/Q save and restore, cm moves everything that follows (ReportLab and
  // many generators place each block this way, outside the text object).
  let ctm = [1, 0, 0, 1, 0, 0];
  const ctmStack = [];
  const multiply = (m, n) => [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]
  ];
  const pageX = (tx, ty) => ctm[0] * tx + ctm[2] * ty + ctm[4];
  const pageY = (tx, ty) => ctm[1] * tx + ctm[3] * ty + ctm[5];
  const ctmScale = () => Math.hypot(ctm[0], ctm[1]) || 1;
  const em = () => fontSize * sx * ctmScale();
  let lastPageY = null;
  const flush = () => {
    lines.push(line);
    line = "";
    endX = null;
  };
  const show = (pieces) => {
    // pieces: [{ text, advance }] or numbers (TJ adjustments, 1/1000 em, positive moves left)
    for (const piece of pieces) {
      if (typeof piece === "number") {
        const shift = (-piece / 1000) * fontSize * sx;
        if (shift > fontSize * sx * 0.2 && line && !/\s$/.test(line)) line += " ";
        x += shift;
        continue;
      }
      const { text, advance } = piece;
      if (!text) { x += (advance / 1000) * fontSize * sx; continue; }
      const px = pageX(x, lineY);
      const py = pageY(x, lineY);
      if (lastPageY !== null && Math.abs(py - lastPageY) > Math.max(0.5, em() * 0.5)) flush();
      else if (endX !== null && line && !/\s$/.test(line) && !/^[\s,.;:)\]]/.test(text)) {
        const gap = px - endX;
        if (gap > em() * 0.18 || gap < -em() * 2) line += " ";
      }
      line += text;
      lastPageY = py;
      x += (advance / 1000) * fontSize * sx;
      endX = pageX(x, lineY);
    }
  };
  for (const tok of tokens) {
    if (tok.t === "[") { inArray = true; arr = []; continue; }
    if (tok.t === "]") { inArray = false; operands.push({ t: "arr", v: arr }); continue; }
    if (inArray) { arr.push(tok); continue; }
    if (tok.t !== "op") { operands.push(tok); continue; }
    const op = tok.v;
    const nums = operands.filter((o) => o.t === "num").map((o) => o.v);
    switch (op) {
      case "q": ctmStack.push(ctm); break;
      case "Q": ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0]; break;
      case "cm": if (nums.length >= 6) ctm = multiply(nums.slice(-6), ctm); break;
      case "BT": sx = sy = 1; x = lineX = 0; lineY = 0; break;
      case "Tf": {
        const name = operands.find((o) => o.t === "name")?.v;
        font = fonts.get(name) || null;
        fontSize = Math.abs(nums[nums.length - 1] ?? fontSize) || 10;
        break;
      }
      case "Tm": {
        const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = nums;
        sx = Math.hypot(a, b) || 1;
        sy = Math.hypot(c, d) || 1;
        x = lineX = e;
        lineY = f;
        break;
      }
      case "Td":
      case "TD":
        lineX += (nums[0] || 0) * sx;
        lineY += (nums[1] || 0) * sy;
        if (op === "TD") leading = -(nums[1] || 0);
        x = lineX;
        break;
      case "TL": leading = nums[0] || 0; break;
      case "T*": lineY -= (leading || fontSize) * sy; x = lineX; break;
      case "Tj": show([decodeShown(font, operands.find((o) => o.t === "str")?.v || "")]); break;
      case "'":
      case "\"":
        lineY -= (leading || fontSize) * sy;
        x = lineX;
        show([decodeShown(font, operands.filter((o) => o.t === "str").pop()?.v || "")]);
        break;
      case "TJ": {
        const items = operands.find((o) => o.t === "arr")?.v || [];
        show(items.map((it) => (it.t === "str" ? decodeShown(font, it.v) : it.t === "num" ? it.v : 0)));
        break;
      }
      default: break;
    }
    operands = [];
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function pageTree(objects) {
  const pages = [];
  const root = [...objects.entries()].find(([, o]) => /\/Type\s*\/Pages\b/.test(o.body) && !/\/Parent\s+\d+/.test(o.body));
  const seen = new Set();
  const walk = (num) => {
    if (seen.has(num)) return;
    seen.add(num);
    const body = objects.get(num)?.body || "";
    if (/\/Type\s*\/Pages\b/.test(body)) {
      const kids = (body.match(/\/Kids\s*\[([^\]]*)\]/) || [])[1] || "";
      for (const k of kids.matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(k[1]));
    } else if (/\/Type\s*\/Page\b/.test(body)) {
      pages.push(num);
    }
  };
  if (root) walk(root[0]);
  if (!pages.length) {
    for (const [num, o] of objects) if (/\/Type\s*\/Page\b/.test(o.body)) pages.push(num);
  }
  return pages;
}

function inheritedResources(objects, pageNum) {
  let num = pageNum;
  for (let depth = 0; depth < 12 && num !== null; depth++) {
    const body = objects.get(num)?.body || "";
    const res = dictValue(objects, body, "Resources");
    if (res) return res;
    num = refNum((body.match(/\/Parent\s+(\d+\s+\d+\s+R)/) || [])[1]);
  }
  return "";
}

export async function extractPdfText(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (latin1.decode(bytes.subarray(0, 1024)).indexOf("%PDF") < 0) throw new Error("This file is not a PDF.");
  if (/\/Encrypt\s/.test(latin1.decode(bytes.subarray(Math.max(0, bytes.length - 4096))))) {
    throw new Error("This PDF is password-protected or encrypted. Export it again without protection, or paste the text.");
  }
  const objects = await loadPdfObjects(bytes);
  const fontCache = new Map();
  const pageTexts = [];
  for (const pageNum of pageTree(objects)) {
    const body = objects.get(pageNum)?.body || "";
    const resources = inheritedResources(objects, pageNum);
    const fontDict = dictValue(objects, resources, "Font");
    const fonts = new Map();
    for (const f of fontDict.matchAll(/\/([^\s/<>\[\]]+)\s+(\d+)\s+\d+\s+R/g)) {
      const objNum = Number(f[2]);
      if (!fontCache.has(objNum)) fontCache.set(objNum, await buildFont(objects, objects.get(objNum)?.body || ""));
      fonts.set(f[1], fontCache.get(objNum));
    }
    const contentsVal = (body.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/) || [])[1] || "";
    let src = "";
    for (const r of contentsVal.matchAll(/(\d+)\s+\d+\s+R/g)) {
      const data = await decodeStream(objects.get(Number(r[1]))?.stream);
      if (data) src += `${latin1.decode(data)}\n`;
    }
    pageTexts.push(contentToText(src, fonts));
  }
  return cleanResumeText(pageTexts.join("\n\n"));
}

// ---------- DOCX ----------

async function readZipEntry(bytes, wanted) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("This Word file looks damaged.");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const utf8 = new TextDecoder();
  for (let k = 0; k < count && p + 46 <= bytes.length; k++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOff = view.getUint32(p + 42, true);
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (name === wanted) {
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const data = bytes.subarray(start, start + compSize);
      if (method === 0) return data;
      if (method === 8) {
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      throw new Error("This Word file uses an unsupported compression method.");
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
function decodeXmlText(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return XML_ENTITIES[e.toLowerCase()] || "";
  });
}

export async function extractDocxText(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const xmlBytes = await readZipEntry(bytes, "word/document.xml");
  if (!xmlBytes) throw new Error("This file is not a Word .docx document.");
  const xml = new TextDecoder().decode(xmlBytes);
  // Walk only the tags that carry text or layout: paragraph ends, tabs, breaks, list markers, runs.
  let text = "";
  const re = /<\/w:p>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>|<w:numPr>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  for (const m of xml.matchAll(re)) {
    const tag = m[0];
    if (tag === "</w:p>") text += "\n";
    else if (tag === "<w:tab/>") text += "\t";
    else if (tag === "<w:numPr>") text += "• ";
    else if (m[1] !== undefined) text += m[1];
    else text += "\n";
  }
  return cleanResumeText(decodeXmlText(text));
}

// ---------- Shared ----------

export function cleanResumeText(text = "") {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/ﬁ/g, "fi")
    .replace(/ﬂ/g, "fl")
    .replace(/ﬀ/g, "ff")
    .replace(/ﬃ/g, "ffi")
    .replace(/ﬄ/g, "ffl")
    .replace(/[   ]/g, " ")
    .replace(/[​-‍﻿]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/^[ \t]*[▪●◦■□➢➤►‣⁃∙·*]\s*/gm, "• ")
    .replace(/[ \t]+/g, " ")
    .replace(/ +\n/g, "\n")
    .replace(/^ +/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractResumeText(fileName = "", bytes) {
  const name = String(fileName).toLowerCase();
  const head = latin1.decode((bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).subarray(0, 8));
  if (name.endsWith(".pdf") || head.startsWith("%PDF")) return extractPdfText(bytes);
  if (name.endsWith(".docx") || head.startsWith("PK")) return extractDocxText(bytes);
  if (name.endsWith(".doc")) throw new Error("Old .doc files can't be read. Save it as .docx or PDF, or paste the text.");
  return cleanResumeText(new TextDecoder().decode(bytes));
}
