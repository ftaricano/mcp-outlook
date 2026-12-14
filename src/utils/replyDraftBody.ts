/** Body assembly for reply drafts: the new text goes above Graph's quoted history. */

// Blanked (same length) before looking for tags: a `<body>` inside one of these is
// not the document body, and inserting there would hide the new text.
const NON_MARKUP = /<!--[\s\S]*?-->|<style\b[\s\S]*?<\/style>|<script\b[\s\S]*?<\/script>/gi;
const BODY_OPEN = /<body\b[^>]*>/i;

/** Left open in the new text, any of these swallows the quoted history below it. */
export const HIDES_HISTORY = /<!--|<style|<script/i;

function maskNonMarkup(html: string): string {
  return html.replace(NON_MARKUP, (match) => ' '.repeat(match.length));
}

function escapeText(text: string): string {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="white-space: pre-wrap;">${escaped}</div>`;
}

/**
 * Reduce a full HTML document (a rendered template) to its body markup. The
 * template's `<style>` is dropped on purpose: its global resets would restyle
 * the quoted history.
 */
export function bodyFragment(html: string): string {
  const masked = maskNonMarkup(html);
  const open = BODY_OPEN.exec(masked);
  if (!open) return html;
  const start = open.index + open[0].length;
  const end = masked.toLowerCase().lastIndexOf('</body>');
  return html.slice(start, end >= start ? end : html.length);
}

/** Insert `addition` above the existing body, keeping every byte of the history. */
export function prependToReplyBody(
  history: { contentType?: string | null; content: string },
  addition: string
): string {
  const block = `<div>${addition}</div><br>`;
  if (history.contentType?.toLowerCase() === 'text') {
    return block + escapeText(history.content);
  }
  const open = BODY_OPEN.exec(maskNonMarkup(history.content));
  const at = open ? open.index + open[0].length : 0;
  return history.content.slice(0, at) + block + history.content.slice(at);
}
