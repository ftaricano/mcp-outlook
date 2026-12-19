/**
 * Outbound sender policy.
 *
 * With application-permission credentials, a Graph token can send as *any*
 * mailbox in the tenant. "Which mailbox do we send as" is therefore an
 * authorization decision, not a routing detail, and both outbound paths
 * (`sendMail`, `reply`/`replyAll`, and validated reply draft `send`) pass
 * through this single gate.
 *
 * Defence in depth only. The authoritative restriction is an Exchange
 * `ApplicationAccessPolicy` bound to a send-only app registration: a process
 * that can edit its own environment can widen this allowlist, but it cannot
 * widen what Graph itself accepts. Deployments that care about the guarantee
 * must do both.
 */

import { z } from 'zod';

export class SenderNotAllowedError extends Error {
  // The message deliberately names no environment variable. Every error
  // crossing the MCP boundary passes through `redactSecrets`, whose catch-all
  // rule masks any 20+ character identifier — `OUTLOOK_ALLOWED_SENDERS` is 22,
  // so naming it would print `[token]` and tell the operator nothing. Weakening
  // that rule to make one message prettier is the wrong trade; "outbound sender
  // allowlist" survives redaction and is greppable in README and AGENTS.md.
  constructor(public readonly sender: string) {
    super(`Sender not allowed: ${sender} is not in the outbound sender allowlist`);
    this.name = 'SenderNotAllowedError';
  }
}

export class SenderPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SenderPolicyError';
  }
}

// Deliberately the same validator `env.ts` applies to TARGET_USER_EMAIL rather
// than a hand-rolled shape. A looser pattern here would let `a@b.c/../victim`
// or `a@b.c?$select=1` through a module whose whole job is authorization, and
// those values are interpolated straight into a Graph URL segment.
const emailSchema = z.string().email();

function isEmailAddress(value: string): boolean {
  return emailSchema.safeParse(value).success;
}

/**
 * Parse a comma-separated allowlist. Entries are lowercased and de-duplicated.
 *
 * An *absent* value means "unrestricted" — the pre-existing behaviour, and the
 * only sensible default for a public repo that cannot carry a deployment's
 * addresses (invariant 9). A value that is *present but yields no entries*
 * (`" "`, `","`, `",,,"`) is an operator mistake, not consent to send from
 * anywhere, so it fails loudly. Collapsing the two would make the one input
 * that looks like "the gate is on" behave as "the gate is off", silently.
 *
 * The errors report a count rather than the offending values: a malformed
 * allowlist is a config mistake, and echoing its contents would put deployment
 * addresses into whatever captured the error.
 */
export function parseAllowedSenders(raw: string | undefined): readonly string[] {
  if (raw === undefined) return Object.freeze([]);

  const entries = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  if (entries.length === 0) {
    // An empty string is how "unset" reaches us from a shell that exports the
    // variable without a value, so it keeps the unrestricted meaning. Anything
    // the operator actually typed does not.
    if (raw === '') return Object.freeze([]);
    throw new SenderPolicyError(
      'OUTLOOK_ALLOWED_SENDERS is set but contains no addresses; unset it to allow every mailbox'
    );
  }

  const invalid = entries.filter((entry) => !isEmailAddress(entry)).length;
  if (invalid > 0) {
    throw new SenderPolicyError(
      `OUTLOOK_ALLOWED_SENDERS must be a comma-separated list of email addresses; ${invalid} entry/entries are not valid addresses`
    );
  }

  return Object.freeze([...new Set(entries)]);
}

export class RecipientNotAllowedError extends Error {
  // Names no variable, for the same redaction reason as SenderNotAllowedError.
  constructor(public readonly count: number) {
    super(
      count === 0
        ? 'Recipients not allowed: no recipients to validate against the recipient domain allowlist'
        : `Recipients not allowed: ${count} address(es) outside the recipient domain allowlist`
    );
    this.name = 'RecipientNotAllowedError';
  }
}

const DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Parse a comma-separated recipient domain allowlist.
 *
 * Same absent/empty distinction as `parseAllowedSenders`: absent is
 * unrestricted, set-but-empty is an operator mistake and refuses to start.
 *
 * Matching is on the exact domain after `@`. A subdomain does not inherit its
 * parent — `evil.example.com` is not covered by `example.com`. That is the
 * conservative reading, and the one that matters: an attacker who can create a
 * subdomain under a listed domain should not thereby become a valid recipient.
 */
export function parseAllowedRecipientDomains(
  raw: string | undefined,
  name = 'OUTLOOK_ALLOWED_RECIPIENT_DOMAINS'
): readonly string[] {
  if (raw === undefined) return Object.freeze([]);

  const entries = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

  if (entries.length === 0) {
    if (raw === '') return Object.freeze([]);
    throw new SenderPolicyError(
      `${name} is set but contains no domains; unset it to allow every recipient`
    );
  }

  const invalid = entries.filter((entry) => !DOMAIN_PATTERN.test(entry)).length;
  if (invalid > 0) {
    throw new SenderPolicyError(
      `${name} must be a comma-separated list of domains; ${invalid} entry/entries are not valid domains`
    );
  }

  return Object.freeze([...new Set(entries)]);
}

/**
 * Build marker for the draft recipient gate. A launcher that pins this
 * installation and sets `OUTLOOK_DRAFT_RECIPIENT_DOMAINS` /
 * `OUTLOOK_DRAFT_DENY_BCC` can check the built file for this exact string and
 * refuse to run an older build that would silently ignore both variables.
 */
export const DRAFT_RECIPIENT_POLICY_CAPABILITY = 'draft-recipient-policy-v1';

export class BccNotAllowedError extends Error {
  // Names no variable, for the same redaction reason as SenderNotAllowedError.
  constructor(public readonly count: number) {
    super(`Bcc not allowed: ${count} bcc address(es) refused by the draft recipient policy`);
    this.name = 'BccNotAllowedError';
  }
}

/**
 * Parse the draft bcc switch. Absent or empty is off (the historical
 * behaviour); `1`/`true` is on, `0`/`false` is off, anything else (including
 * whitespace only) is an operator mistake and fails loudly rather than guessing.
 */
export function parseDraftDenyBcc(raw: string | undefined): boolean {
  // Same absent/empty distinction as the allowlists: an empty string is how a
  // shell exports "unset", but whitespace is something the operator typed, and
  // a switch that looks set must not turn the gate off in silence.
  if (raw === undefined || raw === '') return false;
  const value = raw.trim().toLowerCase();
  if (value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  throw new SenderPolicyError('OUTLOOK_DRAFT_DENY_BCC must be 1, true, 0 or false');
}

/**
 * A local part that can carry another destination is refused while a domain
 * allowlist is on: `%` (percent-hack source routing), `IMCEA…` (Exchange
 * encapsulation of a foreign address) and any non-ASCII character. Each of
 * these can make an address *look* like it belongs to an allowed domain while
 * the mail system resolves it elsewhere.
 */
function isPlainLocalPart(localPart: string): boolean {
  if (localPart.startsWith('imcea')) return false;
  if (localPart.includes('%')) return false;
  return /^[\x21-\x7e]+$/.test(localPart);
}

function assertDomains(
  allowedDomains: readonly string[],
  recipients: readonly (readonly string[] | undefined)[]
): void {
  if (allowedDomains.length === 0) return;

  const addresses = recipients.flatMap((group) => group ?? []);
  if (addresses.length === 0) throw new RecipientNotAllowedError(0);

  const rejected = addresses.filter((address) => {
    const trimmed = address.trim().toLowerCase();
    const at = trimmed.indexOf('@');
    if (at <= 0 || at !== trimmed.lastIndexOf('@')) return true;
    if (!isPlainLocalPart(trimmed.slice(0, at))) return true;
    const domain = trimmed.slice(at + 1);
    return !allowedDomains.includes(domain);
  });

  if (rejected.length > 0) throw new RecipientNotAllowedError(rejected.length);
}

export interface SenderPolicyOptions {
  readonly sendFrom?: string;
  readonly allowedSenders?: string;
  readonly allowedRecipientDomains?: string;
  readonly draftRecipientDomains?: string;
  readonly draftDenyBcc?: string;
}

export class SenderPolicy {
  private readonly sendFrom: string | undefined;
  private readonly allowed: readonly string[];
  private readonly allowedRecipientDomains: readonly string[];
  private readonly draftRecipientDomains: readonly string[];
  private readonly draftDenyBcc: boolean;

  constructor(options: SenderPolicyOptions = {}, source: NodeJS.ProcessEnv = process.env) {
    const sendFrom = (options.sendFrom ?? source.OUTLOOK_SEND_FROM)?.trim();
    if (sendFrom && !isEmailAddress(sendFrom.toLowerCase())) {
      throw new SenderPolicyError('OUTLOOK_SEND_FROM must be a valid email address');
    }

    this.sendFrom = sendFrom || undefined;
    this.allowed = parseAllowedSenders(options.allowedSenders ?? source.OUTLOOK_ALLOWED_SENDERS);
    this.allowedRecipientDomains = parseAllowedRecipientDomains(
      options.allowedRecipientDomains ?? source.OUTLOOK_ALLOWED_RECIPIENT_DOMAINS
    );
    this.draftRecipientDomains = parseAllowedRecipientDomains(
      options.draftRecipientDomains ?? source.OUTLOOK_DRAFT_RECIPIENT_DOMAINS,
      'OUTLOOK_DRAFT_RECIPIENT_DOMAINS'
    );
    this.draftDenyBcc = parseDraftDenyBcc(options.draftDenyBcc ?? source.OUTLOOK_DRAFT_DENY_BCC);
    Object.freeze(this);
  }

  get restricted(): boolean {
    return this.allowed.length > 0;
  }

  get restrictsRecipients(): boolean {
    return this.allowedRecipientDomains.length > 0;
  }

  /** True when either draft gate is on; reply drafts then read back and validate. */
  get restrictsDrafts(): boolean {
    return this.draftRecipientDomains.length > 0 || this.draftDenyBcc;
  }

  /**
   * Authorize the full recipient set of an outbound message.
   *
   * Pinning the sender defeats impersonation; this defeats exfiltration, which
   * is the larger risk wherever the caller composing the message may be acting
   * on untrusted content. All three recipient classes are checked together —
   * bcc is the one an inattentive reviewer misses, and the one an attacker
   * would reach for.
   */
  assertRecipients(recipients: readonly (readonly string[] | undefined)[]): void {
    assertDomains(this.allowedRecipientDomains, recipients);
  }

  /**
   * Authorize the full recipient set of a draft (`create_draft`,
   * `create_reply_draft`).
   *
   * A draft never sends, but in a shared mailbox anyone with access can send
   * it as-is, so a deployment that lets an agent stage drafts there may need
   * the same exfiltration bound as on the send path. Both gates are opt-in and
   * independent of the send gate: `OUTLOOK_DRAFT_RECIPIENT_DOMAINS` bounds
   * `to`/`cc`/`bcc` by exact domain, and `OUTLOOK_DRAFT_DENY_BCC` refuses any
   * bcc at all — the class a reviewer skimming the draft is least likely to see.
   * With neither set this is a no-op, the historical behaviour.
   */
  assertDraftRecipients(
    to: readonly string[] | undefined,
    cc: readonly string[] | undefined,
    bcc: readonly string[] | undefined
  ): void {
    if (this.draftDenyBcc && bcc && bcc.length > 0) {
      throw new BccNotAllowedError(bcc.length);
    }
    assertDomains(this.draftRecipientDomains, [to, cc, bcc]);
  }

  /**
   * Resolve the mailbox a new outbound message must be sent from.
   *
   * `OUTLOOK_SEND_FROM` wins over the service's reading mailbox so one process
   * can read `reports@` and send as `noreply@` without switching a
   * process-global value mid-flight.
   */
  resolveSendMailbox(readingMailbox: string | undefined): string {
    return this.enforce(this.sendFrom ?? readingMailbox);
  }

  /**
   * Authorize a reply sent from `mailbox`.
   *
   * Unlike a new message, a reply is bound to the mailbox that owns the
   * original message — redirecting it would point at a message id that does
   * not exist in the other mailbox. So `OUTLOOK_SEND_FROM` does not apply
   * here: the allowlist can only permit or refuse. Replying out of a mailbox
   * *is* sending as its owner.
   */
  assertReplyMailbox(mailbox: string | undefined): string {
    return this.enforce(mailbox);
  }

  private enforce(mailbox: string | undefined): string {
    const sender = mailbox?.trim() || 'me';
    if (this.allowed.length === 0) return sender;

    // `me` is resolved server-side from the token. Under app-only credentials
    // it never names a real mailbox, so it cannot be matched against the
    // allowlist — and a restricted deployment must not fall through it.
    if (sender === 'me') throw new SenderNotAllowedError('me');

    if (!this.allowed.includes(sender.toLowerCase())) {
      throw new SenderNotAllowedError(sender);
    }
    return sender;
  }
}
