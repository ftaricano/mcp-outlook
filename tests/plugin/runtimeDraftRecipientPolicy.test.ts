import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * End to end through the plugin runtime: the per-mailbox EmailService it builds
 * must read OUTLOOK_DRAFT_RECIPIENT_DOMAINS and OUTLOOK_DRAFT_DENY_BCC from the
 * process environment, so the draft gate cannot be bypassed by reaching the
 * draft tools through the plugin instead of the original server.
 */

const calls: Array<{ method: string; path: string }> = [];
let replyDraftRecipients: Record<string, unknown> = {};

vi.mock('../../src/auth/graphAuth.js', () => ({
  GraphAuthProvider: class {
    getGraphClient() {
      return {
        api: (path: string) => ({
          post: async () => {
            calls.push({ method: 'post', path });
            return path.endsWith('/createReply')
              ? { id: 'draft-1', isDraft: true, ...replyDraftRecipients }
              : { id: 'new-draft' };
          },
          get: async () => {
            calls.push({ method: 'get', path });
            return { id: 'draft-1', isDraft: true, ...replyDraftRecipients };
          },
          patch: async () => {
            calls.push({ method: 'patch', path });
            return {};
          },
          delete: async () => {
            calls.push({ method: 'delete', path });
            return {};
          },
        }),
      };
    }
    async validateConnection() {
      return true;
    }
  },
}));

const recipients = (...addresses: string[]) =>
  addresses.map((address) => ({ emailAddress: { address } }));

const ENV_KEYS = ['OUTLOOK_DRAFT_RECIPIENT_DOMAINS', 'OUTLOOK_DRAFT_DENY_BCC'] as const;
let saved: Record<string, string | undefined>;
let directory: string;

function writeConfig(): string {
  directory = mkdtempSync(join(tmpdir(), 'mcp-outlook-runtime-draft-'));
  const path = join(directory, 'config.json');
  writeFileSync(
    path,
    JSON.stringify({ mailboxes: [{ alias: 'shared', address: 'shared@example.com' }] }),
    { mode: 0o600 }
  );
  chmodSync(path, 0o600);
  return path;
}

async function runtime() {
  const { createOutlookPluginRuntime } = await import('../../src/plugin/runtime.js');
  return createOutlookPluginRuntime({} as never, writeConfig());
}

beforeEach(() => {
  calls.length = 0;
  replyDraftRecipients = {
    toRecipients: recipients('a@example.com'),
    ccRecipients: [],
    bccRecipients: [],
    body: { contentType: 'html', content: '<html><body></body></html>' },
  };
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(directory, { recursive: true, force: true });
});

describe('plugin runtime reads the draft recipient policy from the environment', () => {
  it('refuses an outside recipient and any bcc on create_draft before Graph', async () => {
    process.env.OUTLOOK_DRAFT_RECIPIENT_DOMAINS = 'example.com';
    process.env.OUTLOOK_DRAFT_DENY_BCC = '1';
    const { service } = await runtime();

    await expect(
      service.createDraftMessage('shared', {
        to: ['x@outside.test'],
        subject: 'S',
        body: 'B',
      })
    ).rejects.toThrow();
    await expect(
      service.createDraftMessage('shared', {
        to: ['a@example.com'],
        bcc: ['b@example.com'],
        subject: 'S',
        body: 'B',
      })
    ).rejects.toThrow();
    expect(calls).toEqual([]);

    await service.createDraftMessage('shared', { to: ['a@example.com'], subject: 'S', body: 'B' });
    expect(calls).toEqual([{ method: 'post', path: '/users/shared@example.com/messages' }]);
  });

  it('deletes a reply draft whose inherited bcc the policy refuses', async () => {
    process.env.OUTLOOK_DRAFT_DENY_BCC = 'true';
    replyDraftRecipients.bccRecipients = recipients('b@example.com');
    const { service } = await runtime();

    await expect(
      service.createReplyDraftMessage('shared', { messageId: 'm1', body: 'hi' })
    ).rejects.toThrow();
    expect(calls.map((call) => call.method)).toEqual(['post', 'get', 'delete']);
  });

  it('stays unrestricted without the variables', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const { service } = await runtime();

    await service.createDraftMessage('shared', {
      to: ['x@outside.test'],
      bcc: ['y@outside.test'],
      subject: 'S',
      body: 'B',
    });
    expect(calls.map((call) => call.method)).toEqual(['post']);
  });
});
