# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Opt-in draft recipient gate for `create_draft` and `create_reply_draft` (original server and
  plugin): `OUTLOOK_DRAFT_RECIPIENT_DOMAINS` bounds `to`/`cc`/`bcc` by exact domain and
  `OUTLOOK_DRAFT_DENY_BCC=1` refuses any bcc. `create_draft` is checked before Graph is called;
  `create_reply_draft` reads the new draft back, validates the inherited recipients, and deletes
  exactly that draft on refusal (`ReplyDraftCleanupError` names the id if the delete fails). If
  Graph does not confirm a new draft (the original message id, an item that is not a draft, or one
  that stopped being a draft before the read-back), nothing is deleted and
  `ReplyDraftNotConfirmedError` names the item without asking anyone to delete it. A read-back
  missing a recipient list is refused, not read as empty. `OUTLOOK_DRAFT_DENY_BCC` set to
  whitespace only fails startup. Both unset keeps the historical, unrestricted behaviour. `capabilities --output=json` reports
  `draftRecipientPolicy`, and the built `dist/security/senderPolicy.js` carries the marker
  `draft-recipient-policy-v1` so a pinned launcher can refuse an older build; `emailService.js`
  carries its own copy, so a mixed build is not reported as supported.

### Changed

- **Recipient domain allowlists are stricter on the local part.** While
  `OUTLOOK_ALLOWED_RECIPIENT_DOMAINS` (send) or `OUTLOOK_DRAFT_RECIPIENT_DOMAINS` (drafts) is set,
  an address whose local part contains `%`, starts with `IMCEA` (case-insensitive) or has any
  non-ASCII character is refused even when its domain is allowed: each can encapsulate or route to
  another destination. Without the variables nothing changes.
- `get_email_text` now also returns `authenticationResults: string[]` (`[]` when absent), selecting
  only `Authentication-Results` headers from Graph's `internetMessageHeaders` (same `Mail.Read`
  scope; all other headers are discarded), sanitized in linear time and bounded to at most 5
  entries, 1024 UTF-8 bytes per entry, and 2048 UTF-8 bytes total on UTF-8 character boundaries.
- `get_email_text` (original server, now 42 tools): read-only tool that returns one message body
  as sanitized plain text, cut to `maxBytes` UTF-8 bytes (default 12288, hard maximum 16384)
  without splitting a character, with `id`, `subject`, `from`, `date`, `truncated`,
  `returnedBytes` and `totalBytes`. Scripts, styles, markup, bidi controls, zero-width and control
  characters are removed; raw HTML and attachments are never returned.

### Fixed

- `send_email` now creates a draft with `Prefer: IdType="ImmutableId"` and dispatches it via
  `POST /messages/{id}/send` (preserving direct `/sendMail` for single-attempt `noRetry: true`
  and plugin `Mail.Send`-only sends) so it returns a real Graph `messageId` instead of printing
  `Message ID: undefined`. When a direct Graph send returns no ID, handlers explicitly report it
  as unavailable without printing `undefined`.
- `send_email_with_file` now accepts `filePaths` (up to 10 distinct local files, 15 MB per file,
  25 MB aggregate) alongside backwards-compatible `filePath`. Every path is validated fail-closed
  through `pathGuard` and `O_NOFOLLOW` before calling Graph, attachments >3 MB use Microsoft Graph
  upload sessions with HTTPS Microsoft-host validation, and any attachment upload failure deletes
  the staged draft without sending a partial email.

- Plugin tools now return their data in `content` as a final JSON text block, identical to
  `structuredContent`, so MCP clients that only read `content` receive message ids, folders,
  attachments and receipts instead of just the summary. `get_message` leaves the body out of
  that block because it already has its own, and attachment text keeps its own block. The summary
  text, the untrusted-data marker and `structuredContent` are unchanged.

- The server lock moved out of the install directory, so the server starts when that directory
  is read-only. It goes to `OUTLOOK_STATE_DIR`, else `XDG_RUNTIME_DIR`, else a private folder
  in the system temp directory. That folder must belong to the current user with mode `0700`;
  anything else, including a symlink, stops startup.
- A lock is replaced only when its holder is proven dead: same host, and an earlier boot, a PID
  that is gone or reused in the same PID namespace, or, from another namespace, the holder's own
  liveness FIFO with no reader. A live PID outweighs an unread FIFO. An unreadable lock, another
  host or a holder that cannot be inspected keeps it; the error names the file to remove.
- Lock publication and takeover are atomic. Copies of the server now exclude each other per lock
  directory, not per install directory.
- On Windows the lock does not exclude: none is taken, and several copies of the server can run
  at once. A leftover lock there never blocks startup.

### Security

- Scoped `overrides` move the vulnerable transitive dependencies of `exceljs` to fixed
  releases: `unzipper` 0.12.5, `uuid` 11.1.1 and `glob` 14.0.9 (under `archiver-utils`).
- MCP startup pins the cwd `.env` file, preserves explicit environment values and suppresses
  dotenv debug output during the dotenv 18 upgrade.
- The loopback HTTP server refuses to start without `OUTLOOK_HTTP_BEARER_TOKEN`, unless
  `OUTLOOK_HTTP_ALLOW_NO_AUTH=true` is set explicitly. A blank token counts as missing.
- The stdio plugin warns on stderr when the send gate is on and
  `OUTLOOK_ALLOWED_RECIPIENT_DOMAINS` is unset.

### Added

- `reply_to_email` now accepts an optional `cc` list and works when
  `OUTLOOK_ALLOWED_RECIPIENT_DOMAINS` is set: it creates a reply draft in the original
  conversation (`createReply` / `createReplyAll`), applies the body (refusing history-hiding
  markup without a template) and requested `cc`, reads the draft back from Graph, validates
  every `to`, `cc`, and `bcc` recipient (refusing empty recipient lists), and sends that exact
  draft only if all pass — otherwise deleting the draft without sending and throwing
  `RecipientNotAllowedError(count)` without citing addresses. `ReplyDisabledError` has been
  removed.
- `create_reply_draft`: drafts a reply in the original conversation, keeping the quoted history,
  without sending. In the plugin it follows the draft gate, so deployments that already set
  `PLUGIN_ALLOW_DRAFTS` or `PLUGIN_ALLOW_WRITES` (and, over HTTP, `OUTLOOK_HTTP_ALLOW_DRAFTS`)
  get it on upgrade. A body containing `<!--`, `<style` or `<script` is refused without the
  template, and the text is only written to a new draft (`isDraft`, id other than `emailId`).
- Draft-only gate `PLUGIN_ALLOW_DRAFTS`: registers just `create_draft` without `attachmentPaths`
  (no filesystem reads), independent of `PLUGIN_ALLOW_WRITES`. Over loopback HTTP it also needs
  `OUTLOOK_HTTP_ALLOW_DRAFTS=true`; every other effectful tool stays off over HTTP.
- Strict optional `send_email.noRetry` disables retries and redirects for one send request;
  the CLI verifies the effective server schema before opting in.
- Offline `outlook capabilities --output=json` reports built installation identity and the
  single-attempt/child-cleanup contract without environment or credential bootstrap.
- The CLI reaps its MCP child on completion, timeout, SIGTERM, and SIGINT, with a bounded
  TERM grace period and KILL escalation before output or exit.

- `CHANGELOG.md`, `CONTRIBUTING.md`, and issue and pull request templates.
- README: a one-line summary, a demo captured from the CLI with fictional data, and credits.

### Changed

- PDF extraction uses pdf.js 6 and releases its loading task after success or failure.
- Node.js 22.13 or newer is required; CI covers the minimum supported version and Node 24.

- `AGENTS.md` is organized into Commands, Layout, Conventions and Don'ts.
- CI: secret scan with gitleaks, actions pinned to commit SHAs, and a manual
  `workflow_dispatch` trigger. Test files and scripts pass `npm run format:check` again.
- The default root for local attachment handoffs is now `~/.mcp-outlook/handoffs`. Bundles
  under the previous root are not migrated; handoffs are off unless
  `PLUGIN_ALLOW_LOCAL_HANDOFFS=true`.
- `author` in `package.json` and the plugin manifest is the GitHub handle. Examples and test
  fixtures use fictional names and `example.com` addresses.

### Removed

- The workflow that auto-merged Dependabot pull requests. Dependency updates are merged by a
  maintainer after CI.
- Internal planning documents under `docs/plans`, `docs/specs` and `docs/superpowers`;
  `docs/specs` is no longer part of the npm package.

## [2.3.0] - 2026-09-24

First tagged release. It covers the changes merged after 2.2.0; earlier history is in the
git log.

### Added

- Multi-mailbox plugin: attachment listing and content extraction, ZIP handling, batch
  search, folder statistics, and mailbox-write tools behind an opt-in gate (#61).
- Private local attachment handoffs, behind a separate opt-in gate (#69).
- Plugin tools for document investigation and attachment evidence inspection (#72).
- Outbound sender and recipient allowlists: `OUTLOOK_ALLOWED_SENDERS`, `OUTLOOK_SEND_FROM`
  and `OUTLOOK_ALLOWED_RECIPIENT_DOMAINS` (#74).

### Changed

- `@modelcontextprotocol/sdk` 1.30.0, plus `@azure/msal-node`, `mammoth` and development
  dependency updates (#64, #65, #71, #73).
- `AGENTS.md` is the single source of instructions for coding agents (#86).

### Fixed

- CLI: a closed stdin (`EPIPE`) is reported as an error instead of crashing (#62).
- The loopback HTTP entrypoint always serves the read-only catalog (#76).
- The private plugin configuration is read without re-opening its path, which closes a
  file-swap race (#77).
- Error logs written to stderr are redacted (#85).

[Unreleased]: https://github.com/ftaricano/mcp-outlook/compare/v2.3.0...HEAD
[2.3.0]: https://github.com/ftaricano/mcp-outlook/releases/tag/v2.3.0
