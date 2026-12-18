import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  AUTH_RESULTS_MAX_BYTES,
  AUTH_RESULTS_MAX_HEADERS,
  AUTH_RESULTS_MAX_TOTAL_BYTES,
  extractAuthenticationResults,
  PLAIN_TEXT_DEFAULT_MAX_BYTES,
  PLAIN_TEXT_HARD_MAX_BYTES,
  sanitizeInlineText,
  sanitizeToPlainText,
  truncateUtf8,
} from '../../src/utils/plainTextSanitizer.js';

const ch = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

describe('plain text limits', () => {
  it('defaults to 12 KiB with a 16 KiB hard ceiling', () => {
    expect(PLAIN_TEXT_DEFAULT_MAX_BYTES).toBe(12288);
    expect(PLAIN_TEXT_HARD_MAX_BYTES).toBe(16384);
  });
});

describe('sanitizeToPlainText — HTML', () => {
  it('drops <script> and <style> blocks with their content, case-insensitively and across lines', () => {
    const html =
      '<html><head><STYLE type="text/css">\n.a { color: red; }\n</STYLE></head>' +
      '<body><p>Hello</p><ScRiPt>\nalert("x");\n</sCrIpT ><p>World</p></body></html>';
    const out = sanitizeToPlainText(html, { isHtml: true });
    expect(out).toBe('Hello\nWorld');
    expect(out).not.toMatch(/alert|color|script|style/i);
  });

  it('drops an unclosed <script> block through the end of the input', () => {
    const out = sanitizeToPlainText('<p>Visible</p><script>steal(document.cookie)', {
      isHtml: true,
    });
    expect(out).toBe('Visible');
  });

  it('drops HTML comments, including ones that contain ">"', () => {
    const out = sanitizeToPlainText('<p>A<!-- hidden > text -->B</p>', { isHtml: true });
    expect(out).toBe('AB');
  });

  it('turns structural tags into line breaks and strips every other tag', () => {
    const html =
      '<h1>Title</h1><div>Line one<br>Line two<br/>Line three<BR /></div>' +
      '<ul><li>first</li><li>second</li></ul>' +
      '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>' +
      '<p><a href="https://example.com/x"><b>bold</b> link</a></p>';
    const out = sanitizeToPlainText(html, { isHtml: true });
    expect(out).toBe('Title\nLine one\nLine two\nLine three\n\nfirst\nsecond\na b\nc\nbold link');
    expect(out).not.toMatch(/[<>]/);
  });

  it('leaves no tag-shaped markup behind, even an unterminated one', () => {
    const out = sanitizeToPlainText('<!DOCTYPE html><p>ok</p><img src="x" onerror="y"', {
      isHtml: true,
    });
    expect(out).toBe('ok');
  });

  it('treats source line breaks in HTML as spaces, like a renderer would', () => {
    expect(sanitizeToPlainText('<p>Hello\r\n  world</p>\r\n<p>Next</p>', { isHtml: true })).toBe(
      'Hello world\nNext'
    );
  });

  it('keeps at most one blank line between blocks', () => {
    expect(sanitizeToPlainText('<p>A</p><br><br><br><br><p>B</p>', { isHtml: true })).toBe(
      'A\n\nB'
    );
  });

  it('keeps a bare "<" that does not open a tag', () => {
    expect(sanitizeToPlainText('<p>1 < 2 and 3 > 2</p>', { isHtml: true })).toBe('1 < 2 and 3 > 2');
  });

  it('decodes basic, decimal and hex entities exactly once', () => {
    const html =
      '<p>&amp; &lt;tag&gt; &quot;q&quot; &#39;s&#39; &apos;a&apos; x&nbsp;y &#233; &#xE9; &#x1F600;</p>';
    expect(sanitizeToPlainText(html, { isHtml: true })).toBe("& <tag> \"q\" 's' 'a' x y é é 😀");
  });

  it('does not double-decode (&amp;lt; stays &lt;)', () => {
    expect(sanitizeToPlainText('<p>&amp;lt;b&amp;gt;</p>', { isHtml: true })).toBe('&lt;b&gt;');
  });

  it('leaves invalid or out-of-range numeric entities untouched', () => {
    const out = sanitizeToPlainText('<p>&#0; &#xD800; &#x110000; &#99999999999; &bogus;</p>', {
      isHtml: true,
    });
    expect(out).toBe('&#0; &#xD800; &#x110000; &#99999999999; &bogus;');
  });

  it('removes bidi and zero-width characters smuggled in through entities', () => {
    expect(sanitizeToPlainText('<p>a&#x202E;b&#8203;c&#xFEFF;d</p>', { isHtml: true })).toBe(
      'abcd'
    );
  });
});

describe('sanitizeToPlainText — Unicode and whitespace', () => {
  it('removes bidi controls, zero-width characters and BOM', () => {
    const bidi =
      ch(0x202a) +
      ch(0x202b) +
      ch(0x202c) +
      ch(0x202d) +
      ch(0x202e) +
      ch(0x2066) +
      ch(0x2067) +
      ch(0x2068) +
      ch(0x2069) +
      ch(0x200e) +
      ch(0x200f);
    const zeroWidth = ch(0x200b) + ch(0x200c) + ch(0x200d) + ch(0xfeff);
    const out = sanitizeToPlainText(`in${bidi}voice${zeroWidth}.pdf`, { isHtml: false });
    expect(out).toBe('invoice.pdf');
  });

  it('removes the Arabic letter mark and the word joiner', () => {
    const out = sanitizeToPlainText(`in${ch(0x061c)}voi${ch(0x2060)}ce.pdf`, { isHtml: false });
    expect(out).toBe('invoice.pdf');
    expect(sanitizeToPlainText('<p>a&#x61C;b&#8288;c</p>', { isHtml: true })).toBe('abc');
  });

  it('removes C0/C1 control characters but keeps \\n and \\t', () => {
    const controls = '\u0000\u0001\u0007\u0008\u000B\u000C\u001B\u007F\u0080\u009F';
    const out = sanitizeToPlainText(`a${controls}b\tc\nd`, { isHtml: false });
    expect(out).toBe('ab\tc\nd');
  });

  it('removes lone surrogates so the result is well-formed UTF-16', () => {
    const out = sanitizeToPlainText('a\uD800b\uDC00c😀', { isHtml: false });
    expect(out).toBe('abc😀');
    expect(out.isWellFormed()).toBe(true);
  });

  it('normalizes CRLF/CR to LF and collapses runs of blank lines and spaces', () => {
    const out = sanitizeToPlainText('  one   two \r\nthree\r\r\r\n\n\nfour  \n', {
      isHtml: false,
    });
    expect(out).toBe('one two\nthree\n\nfour');
  });

  it('does not strip entities or decode them in plain-text bodies', () => {
    expect(sanitizeToPlainText('Fish &amp; chips', { isHtml: false })).toBe('Fish &amp; chips');
  });

  it('still strips markup from a plain-text body (fail-closed)', () => {
    const out = sanitizeToPlainText('Hi<script>run()</script> there <b>x</b>', { isHtml: false });
    expect(out).toBe('Hi there x');
  });

  it('returns an empty string for empty input', () => {
    expect(sanitizeToPlainText('', { isHtml: true })).toBe('');
  });
});

describe('truncateUtf8', () => {
  it('returns the text untouched when it fits', () => {
    const r = truncateUtf8('héllo', 100);
    expect(r).toEqual({ text: 'héllo', truncated: false, returnedBytes: 6, totalBytes: 6 });
  });

  it('keeps text that fits exactly', () => {
    const r = truncateUtf8('abc', 3);
    expect(r).toEqual({ text: 'abc', truncated: false, returnedBytes: 3, totalBytes: 3 });
  });

  it('never splits a two-byte character at the boundary', () => {
    // 'é' is 2 bytes: 'aé' = 3 bytes; a 2-byte budget must drop the whole 'é'.
    const r = truncateUtf8('aéb', 2);
    expect(r).toEqual({ text: 'a', truncated: true, returnedBytes: 1, totalBytes: 4 });
  });

  it('never splits a three-byte character at the boundary', () => {
    const r = truncateUtf8('a€', 3);
    expect(r.text).toBe('a');
    expect(r.truncated).toBe(true);
    expect(r.returnedBytes).toBe(1);
  });

  it('never splits a surrogate pair / four-byte emoji at the boundary', () => {
    for (const budget of [1, 2, 3, 4]) {
      const r = truncateUtf8('a😀b', budget);
      expect(r.text).toBe('a');
      expect(r.text.isWellFormed()).toBe(true);
      expect(r.returnedBytes).toBe(1);
    }
    expect(truncateUtf8('a😀b', 5).text).toBe('a😀');
  });

  it('returns exactly maxBytes when the cut lands on a character boundary', () => {
    const text = 'é'.repeat(10_000);
    const r = truncateUtf8(text, 12288);
    expect(r.truncated).toBe(true);
    expect(r.returnedBytes).toBe(12288);
    expect(Buffer.byteLength(r.text, 'utf8')).toBe(12288);
    expect(r.totalBytes).toBe(20_000);
  });

  it('stays within budget for multibyte text whatever the budget', () => {
    const text = 'aé€😀'.repeat(50);
    for (let budget = 1; budget <= 60; budget++) {
      const r = truncateUtf8(text, budget);
      expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThanOrEqual(budget);
      expect(Buffer.byteLength(r.text, 'utf8')).toBeGreaterThan(budget - 4);
      expect(r.text.isWellFormed()).toBe(true);
      expect(text.startsWith(r.text)).toBe(true);
    }
  });

  it.each([0, -1, 1.5, Number.NaN, PLAIN_TEXT_HARD_MAX_BYTES + 1])(
    'refuses an out-of-range budget (%s)',
    (budget) => {
      expect(() => truncateUtf8('abc', budget)).toThrow(RangeError);
    }
  );

  it('accepts the hard ceiling itself', () => {
    const r = truncateUtf8('x'.repeat(20_000), PLAIN_TEXT_HARD_MAX_BYTES);
    expect(r.returnedBytes).toBe(PLAIN_TEXT_HARD_MAX_BYTES);
    expect(r.truncated).toBe(true);
  });
});

describe('sanitizeInlineText', () => {
  it('flattens to a single line without invisible characters', () => {
    expect(
      sanitizeInlineText('  Re:' + ch(0x202e) + ' Quote\r\n  #12' + ch(0x200b) + ' ', 256)
    ).toBe('Re: Quote #12');
  });

  it('bounds the value in UTF-8 bytes', () => {
    const out = sanitizeInlineText('é'.repeat(1000), 11);
    expect(out).toBe('é'.repeat(5));
  });

  it('returns null for missing values', () => {
    expect(sanitizeInlineText(undefined, 256)).toBeNull();
    expect(sanitizeInlineText(null, 256)).toBeNull();
  });
});

describe('sanitizeToPlainText — linear time on adversarial input', () => {
  // The old patterns backtracked quadratically on these inputs (seconds to
  // minutes); the bound is generous so a slow runner does not flake.
  const LINEAR_TIME_BUDGET_MS = 1000;

  it.each([
    ['unclosed <script openings', '<script'.repeat(50_000), true],
    // 20k openings already take ~0.4 s with the old pattern; 60k makes it ~4 s.
    ['unclosed <br openings', '<br'.repeat(60_000), true],
    ['a long run of tabs between two words', 'a' + '\t'.repeat(50_000) + 'b', false],
  ])('handles %s in linear time', (_label, input, isHtml) => {
    const started = performance.now();
    sanitizeToPlainText(input, { isHtml });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });

  it('still drops an unclosed <script opening without ">" through the end of the input', () => {
    expect(sanitizeToPlainText('<p>Visible</p><script src="x"', { isHtml: true })).toBe('Visible');
    expect(sanitizeToPlainText('Visible<script', { isHtml: true })).toBe('Visible');
  });

  it('trims spaces and tabs at both ends of every line', () => {
    expect(sanitizeToPlainText(' \t a \t\n\tb\t \n  c', { isHtml: false })).toBe('a\nb\nc');
    const inner = 'a' + '\t'.repeat(50) + 'b';
    expect(sanitizeToPlainText(inner, { isHtml: false })).toBe(inner);
  });
});

describe('extractAuthenticationResults', () => {
  it('enforces the documented ceiling constants', () => {
    expect(AUTH_RESULTS_MAX_HEADERS).toBe(5);
    expect(AUTH_RESULTS_MAX_BYTES).toBe(1024);
    expect(AUTH_RESULTS_MAX_TOTAL_BYTES).toBe(2048);
  });

  it('returns an empty array when headers are missing, empty, or non-array', () => {
    expect(extractAuthenticationResults(undefined)).toEqual([]);
    expect(extractAuthenticationResults(null)).toEqual([]);
    expect(extractAuthenticationResults([])).toEqual([]);
    expect(extractAuthenticationResults('Authentication-Results: spf=pass')).toEqual([]);
    expect(
      extractAuthenticationResults({ name: 'Authentication-Results', value: 'spf=pass' })
    ).toEqual([]);
  });

  it('extracts single and multiple Authentication-Results headers across casings', () => {
    const single = extractAuthenticationResults([
      {
        name: 'Authentication-Results',
        value: 'mx.example.org; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com',
      },
    ]);
    expect(single).toEqual([
      'mx.example.org; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com',
    ]);

    const multiple = extractAuthenticationResults([
      { name: 'authentication-results', value: 'mx1.example.org; spf=pass' },
      { name: 'AUTHENTICATION-RESULTS', value: 'mx2.example.org; dkim=pass' },
      { name: 'AuThEnTiCaTiOn-ReSuLtS', value: 'mx3.example.org; dmarc=pass' },
    ]);
    expect(multiple).toEqual([
      'mx1.example.org; spf=pass',
      'mx2.example.org; dkim=pass',
      'mx3.example.org; dmarc=pass',
    ]);
  });

  it('strictly discards all other headers and malformed entries', () => {
    const out = extractAuthenticationResults([
      null,
      undefined,
      'raw-string',
      { name: 123, value: 'bad-name' },
      { name: 'Authentication-Results', value: 456 },
      { name: 'Authentication-Results', value: null },
      { name: 'Authentication-Results', value: '  \r\n\t ' + ch(0x200b) },
      { name: 'Received', value: 'from mail.example.net by mx.example.org' },
      { name: 'X-Custom-Header', value: 'secret-token' },
      { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=example.com; b=abc' },
      { name: 'Return-Path', value: '<bounce@example.com>' },
      { name: 'ARC-Authentication-Results', value: 'i=1; mx.example.org; spf=pass' },
      { name: 'ARC-Seal', value: 'i=1; a=rsa-sha256' },
      { name: 'Authentication-Results-Original', value: 'mx.example.org; spf=pass' },
      { name: 'X-Authentication-Results', value: 'mx.example.org; spf=pass' },
      { name: ' Authentication-Results ', value: 'mx.example.org; spf=pass' },
      { name: 'Authentication-Results', value: 'mx.example.org; spf=pass' },
    ]);

    expect(out).toEqual(['mx.example.org; spf=pass']);
  });

  it('sanitizes control chars, bidi controls, zero-width chars, BOM, lone surrogates and folding whitespace', () => {
    const raw =
      ' \uFEFFmx.example.org;\r\n\tspf=pa' +
      ch(0x202e) +
      'ss' +
      ch(0x061c) +
      ';\n  dkim=pa' +
      ch(0x200b) +
      ch(0x2060) +
      'ss\u0000\u0007\u001B\u007F\u009F;\r   dmarc=\uD800pass\uDC00 😀  ';
    const out = extractAuthenticationResults([{ name: 'Authentication-Results', value: raw }]);
    expect(out).toEqual(['mx.example.org; spf=pass; dkim=pass; dmarc=pass 😀']);
    expect(out[0].isWellFormed()).toBe(true);
  });

  it('enforces the maximum header count', () => {
    const headers = Array.from({ length: AUTH_RESULTS_MAX_HEADERS + 4 }, (_, i) => ({
      name: 'Authentication-Results',
      value: `mx${i}.example.org; spf=pass`,
    }));
    const out = extractAuthenticationResults(headers);
    expect(out).toHaveLength(AUTH_RESULTS_MAX_HEADERS);
    expect(out.map((v, i) => v === `mx${i}.example.org; spf=pass`).every(Boolean)).toBe(true);
  });

  it('truncates individual entries on UTF-8 character boundaries at AUTH_RESULTS_MAX_BYTES', () => {
    // 'a' (1 byte) + 511 * 'é' (1022 bytes) + '😀' (4 bytes) -> 1023 bytes fit (a + 511*'é'), emoji dropped
    const value = 'a' + 'é'.repeat(511) + '😀' + 'z'.repeat(100);
    const out = extractAuthenticationResults([{ name: 'Authentication-Results', value }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe('a' + 'é'.repeat(511));
    expect(Buffer.byteLength(out[0], 'utf8')).toBe(1023);
    expect(out[0].isWellFormed()).toBe(true);
  });

  it('enforces AUTH_RESULTS_MAX_TOTAL_BYTES across multiple headers without splitting UTF-8 characters', () => {
    // 3 entries of 1000 ASCII bytes -> 1000 + 1000 + 48 = 2048 bytes total
    const out = extractAuthenticationResults([
      { name: 'Authentication-Results', value: 'a'.repeat(1000) },
      { name: 'Authentication-Results', value: 'b'.repeat(1000) },
      { name: 'Authentication-Results', value: 'c'.repeat(47) + 'é' + 'd'.repeat(50) },
      { name: 'Authentication-Results', value: 'e'.repeat(100) },
    ]);
    expect(out).toHaveLength(3);
    expect(Buffer.byteLength(out[0], 'utf8')).toBe(1000);
    expect(Buffer.byteLength(out[1], 'utf8')).toBe(1000);
    // 48 bytes left; 'c'*47 (47B) + 'é' (2B) would be 49B, so 'é' is dropped -> 47B
    expect(out[2]).toBe('c'.repeat(47));
    expect(out[2].isWellFormed()).toBe(true);
    const totalBytes = out.reduce((sum, item) => sum + Buffer.byteLength(item, 'utf8'), 0);
    expect(totalBytes).toBeLessThanOrEqual(AUTH_RESULTS_MAX_TOTAL_BYTES);
  });

  it('continues to subsequent entries when an earlier entry hits only the per-entry ceiling', () => {
    const out = extractAuthenticationResults([
      { name: 'Authentication-Results', value: 'a'.repeat(3000) },
      { name: 'Authentication-Results', value: 'mx2.example.org; dkim=pass' },
    ]);
    expect(out).toHaveLength(2);
    expect(Buffer.byteLength(out[0], 'utf8')).toBe(AUTH_RESULTS_MAX_BYTES);
    expect(out[1]).toBe('mx2.example.org; dkim=pass');
  });

  it('stops cleanly without emitting an empty entry when remaining budget cannot fit the first multibyte char', () => {
    // 1024 + 1022 = 2046 bytes used -> 2 bytes left; next starts with 4-byte emoji
    const out = extractAuthenticationResults([
      { name: 'Authentication-Results', value: 'a'.repeat(1024) },
      { name: 'Authentication-Results', value: 'b'.repeat(1022) },
      { name: 'Authentication-Results', value: '😀spf=pass' },
    ]);
    expect(out).toHaveLength(2);
    expect(out.every((entry) => entry.length > 0)).toBe(true);
  });

  it('handles adversarial header lists and values in linear time', () => {
    const LINEAR_TIME_BUDGET_MS = 1000;
    const filler = Array.from({ length: 50_000 }, (_, i) => ({
      name: `X-Filler-${i}`,
      value: 'v'.repeat(32),
    }));
    const adversarialValue =
      ' \t\r\n'.repeat(50_000) + 'mx.example.org; spf=pass' + '\u200B\t '.repeat(50_000);
    const headers = [...filler, { name: 'Authentication-Results', value: adversarialValue }];

    const started = performance.now();
    const out = extractAuthenticationResults(headers);
    const elapsed = performance.now() - started;

    expect(out).toEqual(['mx.example.org; spf=pass']);
    expect(elapsed).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });
});

describe('source hygiene', () => {
  it('keeps the characters it strips out of its own source and tests (escaped only)', () => {
    const invisible = new RegExp(
      '[\\u061C\\u202A-\\u202E\\u2066-\\u2069\\u200B-\\u200F\\u2060\\uFEFF]'
    );
    for (const file of [
      'src/utils/plainTextSanitizer.ts',
      'tests/utils/plainTextSanitizer.test.ts',
      'tests/handlers/EmailHandlerGetEmailText.test.ts',
    ]) {
      expect(invisible.test(readFileSync(file, 'utf8')), file).toBe(false);
    }
  });
});
