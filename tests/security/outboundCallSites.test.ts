import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Guard for invariant 14: outbound mail goes through `senderPolicy`.
 *
 * The gate itself is two lines of convention in `emailService`. Without this
 * test, a later `forward_email` or `send_draft` would compile, lint, and pass
 * every other suite while sending from any mailbox in the tenant — the exact
 * way this class of gate historically rots. Modelled on the
 * `EXPECTED_TOOL_COUNT` check in `scripts/smoke-test.js`: pin the surface, so
 * growing it is a deliberate edit rather than an accident.
 */

const SRC_ROOT = new URL('../../src', import.meta.url).pathname;

// Graph routes that put a message on the wire. `/send` covers the
// `messages/{id}/send` endpoint used by the recipient-validated reply path
// after asserting every draft recipient against `senderPolicy`.
// The reply path builds its route from a variable (`replyAll ? 'replyAll' :
// 'reply'`), so the literal `/reply` never appears in the source — matching on
// the path shape alone would leave half the gated surface unguarded. Match the
// quoted action words too.
// A quoted `send` is the same hole for `/messages/{id}/${action}`. The plugin's
// `MailboxOperationError('send')` is an error label, not a route.
const OUTBOUND_ROUTE =
  /(?<!MailboxOperationError\()['"`]send['"`]|sendMail|['"`]reply(All)?['"`]|\/forward\b|['"`]forward['"`]|createReply(All)?\b|createForward|\/send\b/;

// `createReply` / `createReplyAll` only stage a draft. They are scanned above so
// they stay in the service, and counted apart from the routes that send.
const DRAFT_ONLY_ROUTE = /^createReply(All)?$/;

// Every outbound route literal must live in this file, behind the gate.
const GATED_FILE = 'services/emailService.ts';

function listTypeScriptFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return listTypeScriptFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

/** Comments name these routes when explaining the gate; only code counts. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('outbound call sites', () => {
  const files = listTypeScriptFiles(SRC_ROOT);

  it('catches a quoted send action but not the error label', () => {
    expect(OUTBOUND_ROUTE.test("const action = 'send';")).toBe(true);
    expect(OUTBOUND_ROUTE.test("throw new MailboxOperationError('send');")).toBe(false);
  });

  it('finds source to scan', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('keeps every Graph outbound route inside the gated file', () => {
    const offenders = files
      .filter((file) => OUTBOUND_ROUTE.test(stripComments(readFileSync(file, 'utf8'))))
      .map((file) => relative(SRC_ROOT, file))
      .filter((file) => file !== GATED_FILE);

    expect(offenders).toEqual([]);
  });

  it('pins the number of outbound routes so a new one cannot slip in unnoticed', () => {
    const source = stripComments(readFileSync(join(SRC_ROOT, GATED_FILE), 'utf8'));
    const matches = source.match(new RegExp(OUTBOUND_ROUTE, 'g')) ?? [];

    // Send routes in EmailService: sendMail x2 (`me` and `/users/{mailbox}`),
    // reply/replyAll x2 (unrestricted reply), and `/send` x1 (validated reply
    // draft dispatch after `assertReplyMailbox` and `assertRecipients`).
    // Changing this number means adding an outbound path — route it through
    // `senderPolicy` before updating the count.
    expect(matches.filter((match) => !DRAFT_ONLY_ROUTE.test(match))).toHaveLength(5);
    expect(matches.filter((match) => DRAFT_ONLY_ROUTE.test(match))).toHaveLength(2);
  });

  it('builds no Graph route of its own in the plugin', () => {
    const pluginFiles = files.filter((file) => relative(SRC_ROOT, file).startsWith('plugin/'));

    expect(pluginFiles.length).toBeGreaterThan(5);
    for (const file of pluginFiles) {
      expect(OUTBOUND_ROUTE.test(stripComments(readFileSync(file, 'utf8')))).toBe(false);
    }
  });

  it('pins the plugin to exactly one outbound call, which the route scan cannot see', () => {
    // The plugin reaches the wire through `emailService.sendEmail(...)`, not
    // through a route literal, so the scan above is blind to it. Widening
    // MailboxEmailService with `sendEmail` made the method callable from every
    // method of MultiMailboxService; this is what stops a second caller from
    // appearing quietly.
    const pluginSource = files
      .filter((file) => relative(SRC_ROOT, file).startsWith('plugin/'))
      .map((file) => stripComments(readFileSync(file, 'utf8')))
      .join('\n');

    const calls = pluginSource.match(/\.sendEmail\(/g) ?? [];
    expect(calls).toHaveLength(1);
  });
});
