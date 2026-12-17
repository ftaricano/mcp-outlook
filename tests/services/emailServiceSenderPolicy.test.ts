import { describe, expect, it, vi } from 'vitest';
import { EmailService, ReplyDraftBodyError } from '../../src/services/emailService.js';
import {
  RecipientNotAllowedError,
  SenderNotAllowedError,
  SenderPolicy,
} from '../../src/security/senderPolicy.js';

function makeService(targetUserEmail: string | undefined, senderPolicy: SenderPolicy) {
  const posts: Array<{ path: string; payload: unknown }> = [];
  const chain = (path: string): any => ({
    select: () => chain(path),
    get: async () => ({ id: 'message', body: { content: '' } }),
    post: async (payload: unknown) => {
      posts.push({ path, payload });
      return { id: 'sent-id' };
    },
  });

  const authProvider = {
    getGraphClient: () => ({ api: (path: string) => chain(path) }),
  };
  const pathGuard = {
    getDownloadRoot: () => '/tmp',
    getUploadRoots: () => ['/tmp'],
  };

  const service = new EmailService(authProvider as never, pathGuard as never, {
    targetUserEmail,
    preloadCache: false,
    ensureDownloadDirectory: false,
    senderPolicy,
  });

  return { service, posts };
}

const ALLOWED = 'reports@example.com';

describe('EmailService outbound sender gate', () => {
  it('sends from the allowlisted mailbox', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService(ALLOWED, policy);

    const result = await service.sendEmail(['someone@example.com'], 'Report', 'Body');

    expect(result.messageId).toBe('sent-id');
    expect(posts.map((p) => p.path)).toEqual([
      `/users/${ALLOWED}/messages`,
      `/users/${ALLOWED}/messages/sent-id/send`,
    ]);
  });

  it('redirects the outbound mailbox when send-from is pinned', async () => {
    const policy = new SenderPolicy({ sendFrom: ALLOWED, allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService('invoices@example.com', policy);

    await service.sendEmail(['someone@example.com'], 'Report', 'Body');

    expect(posts.map((p) => p.path)).toEqual([
      `/users/${ALLOWED}/messages`,
      `/users/${ALLOWED}/messages/sent-id/send`,
    ]);
  });

  it('refuses to send from a mailbox outside the allowlist, without calling Graph', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService('owner@example.com', policy);

    await expect(service.sendEmail(['someone@example.com'], 'Report', 'Body')).rejects.toThrow(
      SenderNotAllowedError
    );
    expect(posts).toHaveLength(0);
  });

  it('surfaces the refusal as SenderNotAllowedError, not as a generic send failure', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service } = makeService('owner@example.com', policy);

    const error = await service
      .sendEmail(['someone@example.com'], 'Report', 'Body')
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SenderNotAllowedError);
    expect((error as Error).message).not.toContain('Falha ao enviar email');
  });

  it('refuses to reply out of a mailbox outside the allowlist', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService('owner@example.com', policy);

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(SenderNotAllowedError);
    expect(posts).toHaveLength(0);
  });

  it('does not let send-from redirect a reply into the allowed mailbox', async () => {
    const policy = new SenderPolicy({ sendFrom: ALLOWED, allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService('owner@example.com', policy);

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(SenderNotAllowedError);
    expect(posts).toHaveLength(0);
  });

  it('refuses the hybrid attachment send before the attachment is downloaded', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service } = makeService('owner@example.com', policy);
    // The pre-gate exists to avoid pulling a multi-megabyte attachment for a
    // send that cannot happen. Asserting only that it throws would keep passing
    // if someone moved the gate below the download, which is the whole point.
    const download = vi.spyOn(service, 'downloadAttachmentToFile');

    await expect(
      service.sendEmailFromAttachment('msg-1', 'att-1', ['someone@example.com'], 'S', 'B')
    ).rejects.toThrow(SenderNotAllowedError);
    expect(download).not.toHaveBeenCalled();
  });

  it('refuses the hybrid file send before the file is read', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service } = makeService('owner@example.com', policy);

    await expect(
      service.sendEmailWithFileAttachment('/tmp/nope.pdf', ['someone@example.com'], 'S', 'B')
    ).rejects.toThrow(SenderNotAllowedError);
  });

  it('leaves drafts unrestricted, so any mailbox can still stage a message', async () => {
    const policy = new SenderPolicy({ allowedSenders: ALLOWED }, {});
    const { service, posts } = makeService('owner@example.com', policy);

    await service.createDraft(['someone@example.com'], 'Draft', 'Body');

    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe('/users/owner@example.com/messages');
  });

  it('keeps sending unrestricted when no allowlist is configured', async () => {
    const policy = new SenderPolicy({}, {});
    const { service, posts } = makeService('owner@example.com', policy);

    await service.sendEmail(['someone@example.com'], 'Report', 'Body');

    expect(posts.map((p) => p.path)).toEqual([
      '/users/owner@example.com/messages',
      '/users/owner@example.com/messages/sent-id/send',
    ]);
  });
});

describe('EmailService recipient gate', () => {
  const policyOptions = { allowedSenders: ALLOWED, allowedRecipientDomains: 'example.com' };

  it('sends when every recipient is inside an allowed domain', async () => {
    const { service, posts } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));

    await service.sendEmail(['ok@example.com'], 'S', 'B', ['cc@example.com']);

    expect(posts.map((p) => p.path)).toEqual([
      `/users/${ALLOWED}/messages`,
      `/users/${ALLOWED}/messages/sent-id/send`,
    ]);
  });

  it('refuses an outside recipient without calling Graph', async () => {
    const { service, posts } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));

    await expect(service.sendEmail(['leak@evil.test'], 'S', 'B')).rejects.toThrow(
      RecipientNotAllowedError
    );
    expect(posts).toHaveLength(0);
  });

  it('refuses an outside bcc even when to and cc are clean', async () => {
    const { service, posts } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));

    await expect(
      service.sendEmail(['ok@example.com'], 'S', 'B', ['cc@example.com'], ['leak@evil.test'])
    ).rejects.toThrow(RecipientNotAllowedError);
    expect(posts).toHaveLength(0);
  });

  it('refuses the hybrid attachment send before the attachment is downloaded', async () => {
    const { service } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));
    const download = vi.spyOn(service, 'downloadAttachmentToFile');

    await expect(
      service.sendEmailFromAttachment('msg-1', 'att-1', ['leak@evil.test'], 'S', 'B')
    ).rejects.toThrow(RecipientNotAllowedError);
    expect(download).not.toHaveBeenCalled();
  });

  it('still allows replying directly when no recipient allowlist is configured', async () => {
    const { service, posts } = makeService(
      ALLOWED,
      new SenderPolicy({ allowedSenders: ALLOWED }, {})
    );

    await service.replyToEmail('message-1', 'Body');

    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe(`/users/${ALLOWED}/messages/message-1/reply`);
    expect(posts[0].payload).toEqual({
      message: {
        body: {
          contentType: 'HTML',
          content: 'Body',
        },
      },
    });
  });

  it('includes ccRecipients on unrestricted reply when cc is provided', async () => {
    const { service, posts } = makeService(
      ALLOWED,
      new SenderPolicy({ allowedSenders: ALLOWED }, {})
    );

    await service.replyToEmail('message-1', 'Body', false, undefined, ['peer@example.com']);

    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe(`/users/${ALLOWED}/messages/message-1/reply`);
    expect(posts[0].payload).toEqual({
      message: {
        body: {
          contentType: 'HTML',
          content: 'Body',
        },
        ccRecipients: [{ emailAddress: { address: 'peer@example.com' } }],
      },
    });
  });

  it('refuses the hybrid file send before the file is read', async () => {
    const { service } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));
    // Asserting only that it throws would keep passing if the gate moved below
    // the encode, which is exactly what the gate's placement is for.
    const fileManager = (service as unknown as { fileManager: Record<string, unknown> })
      .fileManager;
    const encode = vi.spyOn(fileManager as never, 'encodeFileForEmailAttachment' as never);

    await expect(
      service.sendEmailWithFileAttachment('/tmp/nope.pdf', ['leak@evil.test'], 'S', 'B')
    ).rejects.toThrow(RecipientNotAllowedError);
    expect(encode).not.toHaveBeenCalled();
  });

  it('leaves drafts unrestricted, so a human can still be handed an outside message', async () => {
    const { service, posts } = makeService(ALLOWED, new SenderPolicy(policyOptions, {}));

    await service.createDraft(['outside@evil.test'], 'Draft', 'Body');

    expect(posts).toHaveLength(1);
  });
});

interface ReplyCall {
  method: 'post' | 'patch' | 'get' | 'delete';
  path: string;
  payload?: any;
}

const QUOTED_HISTORY = '<html><body><div>previous thread</div></body></html>';

function makeReplyDraftService(options: {
  targetUserEmail?: string;
  policy?: SenderPolicy;
  createDraftResponse?: unknown;
  readBackOverride?: unknown;
  fetchDraftResponse?: unknown;
  failDelete?: boolean;
}) {
  const calls: ReplyCall[] = [];
  const defaultDraft = {
    id: 'draft-1',
    isDraft: true,
    body: { contentType: 'html', content: QUOTED_HISTORY },
    toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
    ccRecipients: [] as Array<{ emailAddress?: { address?: string; name?: string } }>,
    bccRecipients: [] as Array<{ emailAddress?: { address?: string; name?: string } }>,
  };

  let state: any =
    options.createDraftResponse !== undefined
      ? structuredClone(options.createDraftResponse)
      : structuredClone(defaultDraft);

  const client = {
    api: (path: string) => ({
      post: async (payload: unknown) => {
        calls.push({ method: 'post', path, payload });
        if (path.endsWith('/createReply') || path.endsWith('/createReplyAll')) {
          return structuredClone(state);
        }
        return {};
      },
      patch: async (payload: any) => {
        calls.push({ method: 'patch', path, payload });
        if (state && typeof state === 'object') {
          if (payload?.body) state.body = payload.body;
          if (payload?.ccRecipients) state.ccRecipients = payload.ccRecipients;
        }
        return {};
      },
      get: async () => {
        calls.push({ method: 'get', path });
        if (path.includes('$select=body') && options.fetchDraftResponse !== undefined) {
          return structuredClone(options.fetchDraftResponse);
        }
        if (options.readBackOverride !== undefined) {
          return structuredClone(options.readBackOverride);
        }
        return structuredClone(state);
      },
      delete: async () => {
        calls.push({ method: 'delete', path });
        if (options.failDelete) {
          throw new Error('delete failed');
        }
        return {};
      },
    }),
  };

  const service = new EmailService(
    { getGraphClient: () => client } as never,
    { getDownloadRoot: () => '/tmp', getUploadRoots: () => ['/tmp'] } as never,
    {
      targetUserEmail: options.targetUserEmail ?? ALLOWED,
      preloadCache: false,
      ensureDownloadDirectory: false,
      senderPolicy:
        options.policy ??
        new SenderPolicy({ allowedSenders: ALLOWED, allowedRecipientDomains: 'example.com' }, {}),
    }
  );

  return { service, calls };
}

describe('EmailService.replyToEmail with recipient domain allowlist', () => {
  it('stages, validates, and sends an internal reply draft in the original thread', async () => {
    const { service, calls } = makeReplyDraftService({});

    const result = await service.replyToEmail('message-1', '<p>Internal reply</p>');

    expect(result).toEqual({ success: true, messageId: 'draft-1' });
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', `/users/${ALLOWED}/messages/message-1/createReply`],
      ['patch', `/users/${ALLOWED}/messages/draft-1`],
      [
        'get',
        `/users/${ALLOWED}/messages/draft-1?$select=id,isDraft,toRecipients,ccRecipients,bccRecipients`,
      ],
      ['post', `/users/${ALLOWED}/messages/draft-1/send`],
    ]);
    expect(calls[1].payload.body.content).toContain('<p>Internal reply</p>');
    expect(calls[1].payload.body.content).toContain('previous thread');
    expect(calls[1].payload.ccRecipients).toBeUndefined();
    expect(calls.some((c) => c.method === 'delete')).toBe(false);
  });

  it('supports replyAll and merges requested internal cc without duplicating existing cc', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
        ccRecipients: [{ emailAddress: { address: 'peer@example.com' } }],
        bccRecipients: [],
      },
    });

    const result = await service.replyToEmail('message-1', 'Reply all', true, undefined, [
      'PEER@example.com',
      'added@example.com',
    ]);

    expect(result).toEqual({ success: true, messageId: 'draft-1' });
    expect(calls[0].path).toBe(`/users/${ALLOWED}/messages/message-1/createReplyAll`);
    expect(calls[1].payload.ccRecipients).toEqual([
      { emailAddress: { address: 'peer@example.com' } },
      { emailAddress: { address: 'added@example.com' } },
    ]);
    expect(calls[3]).toEqual({
      method: 'post',
      path: `/users/${ALLOWED}/messages/draft-1/send`,
      payload: {},
    });
  });

  it('refuses an external sender, deletes the draft, never calls send, and leaks no address', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'outsider@evil.test' } }],
        ccRecipients: [],
        bccRecipients: [],
      },
    });

    const error = await service
      .replyToEmail('message-1', 'Body')
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecipientNotAllowedError);
    expect((error as RecipientNotAllowedError).count).toBe(1);
    expect((error as Error).message).not.toContain('outsider');
    expect((error as Error).message).not.toContain('evil.test');
    expect((error as Error).message).not.toContain('Falha ao responder email');
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('refuses replyAll when any existing cc is external, deletes the draft, and never sends', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
        ccRecipients: [
          { emailAddress: { address: 'peer@example.com' } },
          { emailAddress: { address: 'external-cc@evil.test' } },
        ],
        bccRecipients: [],
      },
    });

    const error = await service
      .replyToEmail('message-1', 'Body', true)
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecipientNotAllowedError);
    expect((error as RecipientNotAllowedError).count).toBe(1);
    expect((error as Error).message).not.toContain('external-cc');
    expect((error as Error).message).not.toContain('evil.test');
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('refuses an external bcc on read-back, deletes the draft, and never sends', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
        ccRecipients: [],
        bccRecipients: [{ emailAddress: { address: 'leak@evil.test' } }],
      },
    });

    const error = await service
      .replyToEmail('message-1', 'Body')
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecipientNotAllowedError);
    expect((error as RecipientNotAllowedError).count).toBe(1);
    expect((error as Error).message).not.toContain('leak@evil.test');
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('refuses an added external cc before calling Graph and leaks no address', async () => {
    const { service, calls } = makeReplyDraftService({});

    const error = await service
      .replyToEmail('message-1', 'Body', false, undefined, ['added-ext@evil.test'])
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecipientNotAllowedError);
    expect((error as RecipientNotAllowedError).count).toBe(1);
    expect((error as Error).message).not.toContain('added-ext');
    expect((error as Error).message).not.toContain('evil.test');
    expect(calls).toHaveLength(0);
  });

  it('refuses an empty recipient list on read-back, deletes the draft, and never sends', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [],
        ccRecipients: [],
        bccRecipients: [],
      },
    });

    const error = await service
      .replyToEmail('message-1', 'Body')
      .then(() => null)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecipientNotAllowedError);
    expect((error as RecipientNotAllowedError).count).toBe(0);
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('refuses a recipient entry missing an email address and deletes the draft', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [
          { emailAddress: { address: 'alice@example.com' } },
          { emailAddress: { name: 'Unresolved' } },
        ],
        ccRecipients: [],
        bccRecipients: [],
      },
    });

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(
      RecipientNotAllowedError
    );
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it.each(['a <!-- b', '<STYLE>div{display:none}</style>', '<script>x</script>'])(
    'refuses history-hiding markup %s before calling Graph',
    async (body) => {
      const { service, calls } = makeReplyDraftService({});

      await expect(service.replyToEmail('message-1', body)).rejects.toThrow(ReplyDraftBodyError);
      expect(calls).toHaveLength(0);
    }
  );

  it.each([
    ['same id as original message', { id: 'message-1', isDraft: true }],
    ['isDraft false', { id: 'draft-1', isDraft: false }],
    ['missing isDraft', { id: 'draft-1' }],
  ])('does not patch, delete, or send when createReply returns %s', async (_label, returned) => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        ...returned,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
      },
    });

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(
      'não devolveu um rascunho novo'
    );
    expect(calls.map((c) => c.method)).toEqual(['post']);
  });

  it('deletes the draft and refuses to send when read-back does not confirm draft identity', async () => {
    const { service, calls } = makeReplyDraftService({
      readBackOverride: {
        id: 'draft-1',
        isDraft: false,
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
      },
    });

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(
      'não confirmou o rascunho'
    );
    expect(calls.some((c) => c.method === 'delete' && c.path.endsWith('/draft-1'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('still throws RecipientNotAllowedError and never sends even if cleanup delete fails', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        body: { contentType: 'html', content: QUOTED_HISTORY },
        toRecipients: [{ emailAddress: { address: 'outsider@evil.test' } }],
      },
      failDelete: true,
    });

    await expect(service.replyToEmail('message-1', 'Body')).rejects.toThrow(
      RecipientNotAllowedError
    );
    expect(calls.some((c) => c.method === 'delete')).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('fetches body and ccRecipients when createReply omits them', async () => {
    const { service, calls } = makeReplyDraftService({
      createDraftResponse: {
        id: 'draft-1',
        isDraft: true,
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
      },
      fetchDraftResponse: {
        body: { contentType: 'html', content: QUOTED_HISTORY },
        ccRecipients: [{ emailAddress: { address: 'peer@example.com' } }],
      },
    });

    await service.replyToEmail('message-1', 'Reply', true, undefined, ['extra@example.com']);

    expect(calls[1]).toEqual({
      method: 'get',
      path: `/users/${ALLOWED}/messages/draft-1?$select=body,ccRecipients`,
    });
    expect(calls[2].payload.ccRecipients).toEqual([
      { emailAddress: { address: 'peer@example.com' } },
      { emailAddress: { address: 'extra@example.com' } },
    ]);
    expect(calls.at(-1)?.path).toBe(`/users/${ALLOWED}/messages/draft-1/send`);
  });

  it('enforces assertReplyMailbox before recipient checks and before any Graph call', async () => {
    const { service, calls } = makeReplyDraftService({
      targetUserEmail: 'owner@example.com',
    });

    await expect(
      service.replyToEmail('message-1', '<!-- hidden', false, undefined, ['ext@evil.test'])
    ).rejects.toThrow(SenderNotAllowedError);
    expect(calls).toHaveLength(0);
  });
});
