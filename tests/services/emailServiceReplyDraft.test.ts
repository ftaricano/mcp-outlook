import { describe, expect, it } from 'vitest';
import { SenderPolicy } from '../../src/security/senderPolicy.js';
import {
  EmailService,
  ReplyDraftBodyError,
  ReplyDraftIncompleteError,
} from '../../src/services/emailService.js';
import { bodyFragment, prependToReplyBody } from '../../src/utils/replyDraftBody.js';

const HISTORY = '<html><head></head><body dir="ltr"><div>quoted history</div></body></html>';
const DRAFT = {
  id: 'draft-1',
  isDraft: true,
  webLink: 'https://outlook.example.com/draft-1',
  conversationId: 'conversation-1',
  body: { contentType: 'html', content: HISTORY },
  toRecipients: [{ emailAddress: { address: 'sender@example.com' } }],
  ccRecipients: [{ emailAddress: { address: 'peer@example.com' } }],
};

interface Call {
  method: 'post' | 'patch' | 'get';
  path: string;
  payload?: any;
}

function makeService(
  draft: unknown = DRAFT,
  failures: { post?: boolean; patch?: boolean } = {},
  fetched?: unknown
) {
  const calls: Call[] = [];
  const client = {
    api: (path: string) => ({
      post: async (payload: unknown) => {
        calls.push({ method: 'post', path, payload });
        if (failures.post) throw new Error('ErrorItemNotFound');
        return draft;
      },
      patch: async (payload: unknown) => {
        calls.push({ method: 'patch', path, payload });
        if (failures.patch) throw new Error('patch refused');
        return {};
      },
      get: async () => {
        calls.push({ method: 'get', path });
        return fetched;
      },
    }),
  };
  // Both allowlists set, as in a locked-down deployment: a reply draft must
  // still work there, because it never sends.
  const policy = new SenderPolicy(
    { allowedSenders: 'other@example.com', allowedRecipientDomains: 'example.org' },
    {}
  );
  const service = new EmailService(
    { getGraphClient: () => client } as never,
    { getDownloadRoot: () => '/tmp', getUploadRoots: () => ['/tmp'] } as never,
    {
      targetUserEmail: 'owner@example.com',
      preloadCache: false,
      ensureDownloadDirectory: false,
      senderPolicy: policy,
    }
  );
  return { service, calls };
}

const NEVER_SENDS = /\/(send|sendMail|reply|replyAll|forward)$/;

describe('EmailService.createReplyDraft', () => {
  it.each([
    [false, 'createReply'],
    [true, 'createReplyAll'],
  ])('replyAll=%s uses %s and keeps the quoted history', async (replyAll, action) => {
    const { service, calls } = makeService();

    const result = await service.createReplyDraft('message-1', '<p>new text</p>', replyAll);

    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ['post', `/users/owner@example.com/messages/message-1/${action}`],
      ['patch', '/users/owner@example.com/messages/draft-1'],
    ]);
    expect(calls[0].payload).toEqual({});
    expect(calls[1].payload.body).toEqual({
      contentType: 'HTML',
      content:
        '<html><head></head><body dir="ltr"><div><p>new text</p></div><br>' +
        '<div>quoted history</div></body></html>',
    });
    expect(result).toEqual({
      success: true,
      draftId: 'draft-1',
      webLink: DRAFT.webLink,
      conversationId: 'conversation-1',
      to: ['sender@example.com'],
      cc: ['peer@example.com'],
    });
    expect(calls.some((call) => NEVER_SENDS.test(call.path))).toBe(false);
  });

  it('inserts only the template body, without its global style resets', async () => {
    const { service, calls } = makeService();

    await service.createReplyDraft('message-1', 'a < b', false, { useTemplate: true });

    const content: string = calls[1].payload.body.content;
    expect(content).toContain('a &lt; b');
    expect(content).toContain('quoted history');
    expect(content).not.toContain('<!DOCTYPE');
    expect(content).not.toContain('<style');
    expect(content.match(/<body/g)).toHaveLength(1);
  });

  it('fetches the body when createReply does not return it', async () => {
    const { service, calls } = makeService(
      { id: 'draft-1', isDraft: true },
      {},
      { body: DRAFT.body }
    );

    await service.createReplyDraft('message-1', 'new');

    expect(calls[1]).toMatchObject({
      method: 'get',
      path: '/users/owner@example.com/messages/draft-1?$select=body',
    });
    expect(calls[2].payload.body.content).toContain('quoted history');
  });

  it('does not PATCH over a history it could not read, and names the draft', async () => {
    const { service, calls } = makeService({ id: 'draft-1', isDraft: true }, {}, {});

    await expect(service.createReplyDraft('message-1', 'new')).rejects.toThrow(
      ReplyDraftIncompleteError
    );
    expect(calls.some((call) => call.method === 'patch')).toBe(false);
  });

  it('names the leftover draft when the PATCH fails', async () => {
    const { service } = makeService(DRAFT, { patch: true });

    await expect(service.createReplyDraft('message-1', 'new')).rejects.toThrow('draft-1');
  });

  it.each(['a <!-- b', '<STYLE>p{display:none}</style>', 'x <Script src=y>'])(
    'refuses a raw body with %s before calling Graph',
    async (body) => {
      const { service, calls } = makeService();

      await expect(service.createReplyDraft('message-1', body)).rejects.toThrow(
        ReplyDraftBodyError
      );
      expect(calls).toHaveLength(0);
    }
  );

  it('accepts the same text through the template, which escapes it', async () => {
    const { service, calls } = makeService();

    await service.createReplyDraft('message-1', 'a <!-- b', false, { useTemplate: true });

    expect(calls[1].payload.body.content).toContain('a &lt;!-- b');
  });

  it.each([
    ['the original message id', { id: 'message-1', isDraft: true }],
    ['isDraft false', { id: 'draft-1', isDraft: false }],
    ['no isDraft', { id: 'draft-1' }],
  ])('does not PATCH when createReply returns %s', async (_label, returned) => {
    const { service, calls } = makeService({ ...returned, body: DRAFT.body });

    await expect(service.createReplyDraft('message-1', 'new')).rejects.toThrow(`id ${returned.id}`);
    expect(calls.map((call) => call.method)).toEqual(['post']);
  });

  it('stops after a refused emailId', async () => {
    const { service, calls } = makeService(DRAFT, { post: true });

    await expect(service.createReplyDraft('unknown', 'new')).rejects.toThrow('ErrorItemNotFound');
    expect(calls).toHaveLength(1);
  });

  it('rejects a path-traversal emailId before calling Graph', async () => {
    const { service, calls } = makeService();

    await expect(service.createReplyDraft('..', 'new')).rejects.toThrow('unsafe Graph path');
    expect(calls).toHaveLength(0);
  });
});

describe('reply draft body assembly', () => {
  it('ignores a body tag inside a comment or style', () => {
    const content = '<html><!-- <body> --><style>/* <body> */</style><body>old</body></html>';

    expect(prependToReplyBody({ contentType: 'html', content }, 'new')).toBe(
      content.replace('<body>old', '<body><div>new</div><br>old')
    );
  });

  it('escapes a plain-text history and keeps a bodyless fragment', () => {
    expect(prependToReplyBody({ contentType: 'text', content: 'a <b>' }, 'new')).toContain(
      'a &lt;b&gt;'
    );
    expect(prependToReplyBody({ content: '<div>old</div>' }, 'new')).toBe(
      '<div>new</div><br><div>old</div>'
    );
    expect(bodyFragment('<p>x</p>')).toBe('<p>x</p>');
  });
});
