/**
 * Deterministic HTML/text → plain text conversion for message bodies, plus a
 * UTF-8 byte-bounded truncation that never splits a character.
 *
 * The output is meant to be read by a model or a terminal, never rendered, so
 * the goal is to drop everything that is not visible text (scripts, styles,
 * comments, markup) and every character that can hide or reorder text
 * (bidi overrides, zero-width characters, control characters).
 */

export const PLAIN_TEXT_DEFAULT_MAX_BYTES = 12 * 1024;
export const PLAIN_TEXT_HARD_MAX_BYTES = 16 * 1024;
export const AUTH_RESULTS_MAX_HEADERS = 5;
export const AUTH_RESULTS_MAX_BYTES = 1024;
export const AUTH_RESULTS_MAX_TOTAL_BYTES = 2048;

const AUTH_RESULTS_HEADER_NAME = 'authentication-results';

// An unclosed block, or an opening tag without ">", is dropped through the end
// of the input: the alternative would leave script/style source in the output
// as if it were text. Matching the end of input inside the opening tag keeps
// repeated unterminated openings linear instead of rescanning the tail.
const SCRIPT_STYLE_BLOCK_RE = /<(script|style)\b[^>]*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$)/gi;
const COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
// "<" is excluded inside the tag so a run of unterminated "<br" openings fails
// fast at the next "<" instead of rescanning the rest of the input.
const LINE_BREAK_TAG_RE = /<br\b[^<>]*>|<\/(?:p|div|tr|li|h[1-6])\s*>/gi;
const CELL_END_TAG_RE = /<\/t[dh]\s*>/gi;
// Only "<" followed by a letter, "/", "!" or "?" opens a tag, so "1 < 2" survives.
const TAG_RE = /<[/!?]?[a-zA-Z][^>]*(?:>|$)|<[!?][^>]*(?:>|$)/g;
const ENTITY_RE = /&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

// Built from an escaped string so the source never holds the invisible characters
// it removes: bidi controls (including the Arabic letter mark), zero-width
// characters, the word joiner, BOM and C0/C1 controls
// other than tab and newline (carriage returns are normalized away first).
const INVISIBLE_RE = new RegExp(
  '[\\u061C\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u200B-\\u200D\\u2060\\uFEFF' +
    '\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F]',
  'g'
);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function decodeCodePoint(match: string, codePoint: number): string {
  if (
    !Number.isInteger(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return match;
  }
  return String.fromCodePoint(codePoint);
}

// One regex pass: a decoded "&" can never start a second decode.
function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) return decodeCodePoint(match, Number.parseInt(dec, 10));
    if (hex !== undefined) return decodeCodePoint(match, Number.parseInt(hex, 16));
    return NAMED_ENTITIES[named as string] ?? match;
  });
}

function stripMarkup(text: string): string {
  return text
    .replace(COMMENT_RE, '')
    .replace(SCRIPT_STYLE_BLOCK_RE, '')
    .replace(LINE_BREAK_TAG_RE, '\n')
    .replace(CELL_END_TAG_RE, ' ')
    .replace(TAG_RE, '');
}

function removeInvisible(text: string): string {
  return text.replace(LONE_SURROGATE_RE, '').replace(INVISIBLE_RE, '');
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export interface PlainTextOptions {
  /** True when the source is HTML (Graph `body.contentType === 'html'`). */
  isHtml: boolean;
}

/**
 * Convert a message body to plain text. Markup is stripped from plain-text
 * bodies as well, so a text body cannot smuggle tags through; entities are
 * only decoded for HTML, where they are markup rather than literal text.
 */
export function sanitizeToPlainText(content: string, options: PlainTextOptions): string {
  let text = content;

  if (options.isHtml) {
    // Source line breaks are insignificant whitespace in HTML; only the
    // structural tags below produce line breaks.
    text = text.replace(/[\r\n]+/g, ' ');
    text = stripMarkup(text);
    text = decodeEntities(text);
  } else {
    text = stripMarkup(normalizeNewlines(text));
  }

  text = removeInvisible(normalizeNewlines(text));

  // Lines are trimmed one by one: a multiline "[ \t]+$" rescans every run of
  // tabs from each of its positions, which is quadratic on a long run.
  return text
    .replace(/[^\S\n\t]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

export interface Utf8TruncateResult {
  text: string;
  truncated: boolean;
  returnedBytes: number;
  totalBytes: number;
}

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes on a code point boundary.
 * The input must be well-formed (no lone surrogates), which
 * `sanitizeToPlainText` guarantees; a surrogate pair is one 4-byte sequence,
 * so backing off continuation bytes never splits it.
 */
export function truncateUtf8(text: string, maxBytes: number): Utf8TruncateResult {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > PLAIN_TEXT_HARD_MAX_BYTES) {
    throw new RangeError(`maxBytes must be an integer between 1 and ${PLAIN_TEXT_HARD_MAX_BYTES}`);
  }

  const bytes = Buffer.from(text, 'utf8');
  const totalBytes = bytes.length;
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, returnedBytes: totalBytes, totalBytes };
  }

  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }

  const cut = bytes.subarray(0, end).toString('utf8');
  return { text: cut, truncated: true, returnedBytes: end, totalBytes };
}

/**
 * Single-line metadata (subject, sender): invisible characters removed, all
 * whitespace collapsed to single spaces, bounded in UTF-8 bytes.
 */
export function sanitizeInlineText(value: unknown, maxBytes: number): string | null {
  if (value === undefined || value === null) return null;
  const flat = removeInvisible(normalizeNewlines(String(value)))
    .replace(/\s+/g, ' ')
    .trim();
  return truncateUtf8(flat, maxBytes).text;
}

/**
 * Extract only `Authentication-Results` headers from Graph's
 * `internetMessageHeaders`, sanitizing each value in linear time and enforcing
 * strict entry count, per-entry UTF-8 byte, and aggregate UTF-8 byte ceilings.
 * Every other header (Received, X-*, DKIM-Signature, Return-Path, ARC-*, etc.)
 * is discarded.
 */
export function extractAuthenticationResults(headers: unknown): string[] {
  if (!Array.isArray(headers)) return [];

  const results: string[] = [];
  let remainingTotalBytes = AUTH_RESULTS_MAX_TOTAL_BYTES;

  for (const entry of headers) {
    if (results.length >= AUTH_RESULTS_MAX_HEADERS || remainingTotalBytes <= 0) {
      break;
    }
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const { name, value } = entry as { name?: unknown; value?: unknown };
    if (typeof name !== 'string' || name.toLowerCase() !== AUTH_RESULTS_HEADER_NAME) {
      continue;
    }
    if (typeof value !== 'string') {
      continue;
    }

    const flat = removeInvisible(normalizeNewlines(value)).replace(/\s+/g, ' ').trim();
    if (flat.length === 0) {
      continue;
    }

    const entryBudget = Math.min(AUTH_RESULTS_MAX_BYTES, remainingTotalBytes);
    const bounded = truncateUtf8(flat, entryBudget);
    if (bounded.returnedBytes === 0) {
      break;
    }

    const hitTotalBudget = bounded.truncated && remainingTotalBytes <= AUTH_RESULTS_MAX_BYTES;
    results.push(bounded.text);
    remainingTotalBytes -= bounded.returnedBytes;
    if (hitTotalBudget) {
      break;
    }
  }

  return results;
}
