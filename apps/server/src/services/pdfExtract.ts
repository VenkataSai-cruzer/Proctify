// ============================================================
// Proctify Server — Packaging-safe PDF text extraction
// ============================================================
// `pdf-parse` evaluates `module.parent` at require() time. When it ends up
// bundled inside dist/bundle.cjs it believes it is being run as a script and
// tries to read its fixture PDF (./test/data/05-versions-space.pdf), which is
// not shipped — the packaged .exe then failed on every upload.
//
// Two-layer strategy:
//   1. Try the real pdf-parse module (it is external, copied into
//      resources/server/node_modules). Any failure — throw at require time,
//      missing fixture, malformed PDF — is swallowed.
//   2. Fall back to a dependency-free extractor that walks the PDF object
//      streams, inflates FlateDecode content streams and decodes the text
//      showing operators (Tj / TJ / ' / "). This is what makes generation work
//      inside the packaged bundle with zero extra resources.
//
// Image-only ("scanned") PDFs produce no text; the caller turns that into a
// clear, actionable error instead of a silent empty question list.
// ============================================================

import zlib from "zlib";

export class PdfTextExtractionError extends Error {
  readonly code: string;
  constructor(message: string, code = "PDF_NO_TEXT") {
    super(message);
    this.name = "PdfTextExtractionError";
    this.code = code;
  }
}

export interface PdfExtraction {
  text: string;
  pages: number;
  wordCount: number;
  method: "pdf-parse" | "builtin";
}

// ── Text hygiene ──────────────────────────────────────────────

function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .replace(/([A-Za-z])-\n([a-z])/g, "$1$2") // de-hyphenate wrapped words
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function letterRatio(text: string): number {
  if (text.length === 0) return 0;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  return letters / text.length;
}

/** Text is usable only when it has enough words and is mostly letters. */
export function isReadableText(text: string): boolean {
  const words = text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
  return words.length >= 10 && letterRatio(text) >= 0.4;
}

// ── pdf-parse (opportunistic) ─────────────────────────────────

type PdfParseFn = (buffer: Buffer) => Promise<{ text?: string; numpages?: number }>;

function loadPdfParse(): PdfParseFn | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("pdf-parse") as unknown;
    const candidate =
      typeof mod === "function"
        ? mod
        : (mod as { default?: unknown } | null)?.default;
    return typeof candidate === "function" ? (candidate as PdfParseFn) : null;
  } catch {
    return null;
  }
}

async function tryPdfParse(buffer: Buffer): Promise<{ text: string; pages: number } | null> {
  const parse = loadPdfParse();
  if (!parse) return null;
  try {
    const result = await parse(buffer);
    const text = normalizeText(result?.text ?? "");
    if (!isReadableText(text)) return null;
    return { text, pages: result?.numpages ?? 0 };
  } catch {
    // Fixture-missing crash, corrupt file, encrypted PDF — fall through.
    return null;
  }
}

// ── Dependency-free extractor ─────────────────────────────────

interface PdfStream {
  raw: Buffer;
  dict: string;
}

function inflate(data: Buffer): Buffer | null {
  for (const attempt of [
    () => zlib.inflateSync(data),
    () => zlib.inflateRawSync(data),
    () => zlib.unzipSync(data),
  ]) {
    try {
      return attempt();
    } catch {
      /* try the next strategy */
    }
  }
  return null;
}

function collectStreams(buffer: Buffer): PdfStream[] {
  const latin = buffer.toString("latin1");
  const streams: PdfStream[] = [];
  let cursor = 0;

  while (cursor < latin.length) {
    const at = latin.indexOf("stream", cursor);
    if (at === -1) break;
    // Skip the "endstream" keyword itself.
    if (latin.slice(at - 3, at) === "end") {
      cursor = at + 6;
      continue;
    }

    let start = at + "stream".length;
    if (latin[start] === "\r") start += 1;
    if (latin[start] === "\n") start += 1;

    const end = latin.indexOf("endstream", start);
    if (end === -1) break;

    streams.push({
      raw: buffer.subarray(start, end),
      dict: latin.slice(Math.max(0, at - 600), at),
    });
    cursor = end + "endstream".length;
  }

  return streams;
}

function hexToString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0) return "";
  // 4 hex digits per glyph → UTF-16BE; otherwise 2 digits → single byte.
  if (clean.length % 4 === 0 && /^(00|0[0-9A-Fa-f])/.test(clean.slice(0, 2))) {
    let out = "";
    for (let i = 0; i + 3 < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (Number.isFinite(code) && code !== 0) out += String.fromCharCode(code);
    }
    return out;
  }
  let out = "";
  const padded = clean.length % 2 === 0 ? clean : `${clean}0`;
  for (let i = 0; i + 1 < padded.length; i += 2) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function readLiteralString(source: string, start: number): { text: string; next: number } {
  let i = start + 1;
  let depth = 1;
  let out = "";

  while (i < source.length && depth > 0) {
    const ch = source[i]!;

    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "n") { out += "\n"; i += 2; continue; }
      if (next === "r") { out += "\r"; i += 2; continue; }
      if (next === "t") { out += "\t"; i += 2; continue; }
      if (next === "b" || next === "f") { i += 2; continue; }
      if (next === "(" || next === ")" || next === "\\") { out += next; i += 2; continue; }
      if (next && /[0-7]/.test(next)) {
        let oct = "";
        let j = i + 1;
        while (j < source.length && oct.length < 3 && /[0-7]/.test(source[j]!)) {
          oct += source[j]!;
          j += 1;
        }
        out += String.fromCharCode(parseInt(oct, 8));
        i = j;
        continue;
      }
      i += 2;
      continue;
    }

    if (ch === "(") { depth += 1; out += ch; i += 1; continue; }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { text: out, next: i };
}

/**
 * Decode a PDF content stream into plain text by walking its text-showing
 * operators. Position operators (Td/TD/T* /' /") become newlines so extracted
 * text keeps its reading order.
 */
function decodeContentStream(content: string): string {
  let out = "";
  let lastWasText = false;
  let i = 0;

  while (i < content.length) {
    const ch = content[i]!;

    if (ch === "(") {
      const { text, next } = readLiteralString(content, i);
      out += text;
      i = next;
      lastWasText = true;
      continue;
    }

    if (ch === "<" && content[i + 1] === "<") {
      // Dictionary — skip it entirely (balanced << >>).
      let depth = 1;
      i += 2;
      while (i < content.length && depth > 0) {
        if (content[i] === "<" && content[i + 1] === "<") { depth += 1; i += 2; continue; }
        if (content[i] === ">" && content[i + 1] === ">") { depth -= 1; i += 2; continue; }
        i += 1;
      }
      continue;
    }

    if (ch === "<") {
      const end = content.indexOf(">", i);
      if (end === -1) break;
      out += hexToString(content.slice(i + 1, end));
      i = end + 1;
      lastWasText = true;
      continue;
    }

    if (ch === "T") {
      if (content.startsWith("Td", i) || content.startsWith("TD", i)) {
        out += "\n";
        i += 2;
        lastWasText = false;
        continue;
      }
      if (content.startsWith("T*", i)) {
        out += "\n";
        i += 2;
        lastWasText = false;
        continue;
      }
      if (content.startsWith("TJ", i) || content.startsWith("Tj", i)) {
        i += 2;
        continue;
      }
      if (content.startsWith("Tm", i)) {
        out += "\n";
        i += 2;
        lastWasText = false;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      out += "\n";
      i += 1;
      lastWasText = false;
      continue;
    }

    if (ch === "-" && lastWasText) {
      // TJ kerning gap: a large negative adjustment is a word space.
      const match = /^-\d+/.exec(content.slice(i, i + 8));
      if (match) {
        const gap = Number(match[0]);
        if (gap <= -100) out += " ";
        i += match[0].length;
        continue;
      }
    }

    i += 1;
  }

  return out;
}

const NON_TEXT_STREAM = /\/Subtype\s*\/(Image|Type0|Type1|Type1C|TrueType|CIDFontType0|CIDFontType2|OpenType|Form)/i;

export function extractTextFromPdfBuffer(buffer: Buffer): { text: string; pages: number } {
  const latin = buffer.toString("latin1");
  const streams = collectStreams(buffer);
  const chunks: string[] = [];

  for (const { raw, dict } of streams) {
    if (NON_TEXT_STREAM.test(dict)) continue;

    let data: Buffer | null = raw;
    if (/FlateDecode/.test(dict)) {
      data = inflate(raw);
      if (!data) continue;
    }

    const content = data.toString("latin1");
    if (!/\b(BT|Tj|TJ)\b/.test(content)) continue;

    const decoded = decodeContentStream(content);
    if (decoded.trim()) chunks.push(decoded);
  }

  const text = normalizeText(chunks.join("\n"));
  const pages = (latin.match(/\/Type\s*\/Page\b/g) ?? []).length || (text ? 1 : 0);

  return { text, pages };
}

// ── Public API ────────────────────────────────────────────────

export async function extractPdfText(buffer: Buffer): Promise<PdfExtraction> {
  if (!buffer || buffer.length === 0) {
    throw new PdfTextExtractionError("The uploaded file is empty.", "PDF_EMPTY");
  }
  if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new PdfTextExtractionError(
      "That file is not a valid PDF (missing %PDF header).",
      "PDF_INVALID"
    );
  }

  const viaPackage = await tryPdfParse(buffer);
  if (viaPackage) {
    const wordCount = viaPackage.text.split(/\s+/).filter(Boolean).length;
    return {
      text: viaPackage.text,
      pages: viaPackage.pages || 1,
      wordCount,
      method: "pdf-parse",
    };
  }

  const builtin = extractTextFromPdfBuffer(buffer);
  if (!isReadableText(builtin.text)) {
    throw new PdfTextExtractionError(
      "No extractable text was found in this PDF. It looks like a scanned or " +
        "image-only document — run OCR on it first, then upload the searchable PDF.",
      "PDF_NO_TEXT"
    );
  }

  return {
    text: builtin.text,
    pages: builtin.pages || 1,
    wordCount: builtin.text.split(/\s+/).filter(Boolean).length,
    method: "builtin",
  };
}

/** Builds a small, valid, uncompressed text PDF (used by self-test + smoke test). */
export function buildTestPdf(lines: string[]): Buffer {
  const escape = (text: string): string =>
    text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

  const body = [
    "BT",
    "/F1 11 Tf",
    "15 TL",
    "40 800 Td",
    ...lines.map((line, index) =>
      index === 0 ? `(${escape(line)}) Tj` : `T*\n(${escape(line)}) Tj`
    ),
    "ET",
  ].join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] " +
      "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];

  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xrefAt = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefAt}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}
