import { describe, expect, it } from 'vitest';
import {
  BccNotAllowedError,
  DRAFT_RECIPIENT_POLICY_CAPABILITY,
  parseDraftDenyBcc,
  RecipientNotAllowedError,
  SenderPolicy,
  SenderPolicyError,
} from '../../src/security/senderPolicy.js';
import {
  DRAFT_RECIPIENT_POLICY_ENFORCED,
  EmailService,
  ReplyDraftCleanupError,
  ReplyDraftNotConfirmedError,
} from '../../src/services/emailService.js';
import { loadEnv } from '../../src/config/env.js';

interface Call {
  method: 'post' | 'patch' | 'get' | 'delete';
  path: string;
  payload?: any;
}

const recipients = (...addresses: string[]) =>
  addresses.map((address) => ({ emailAddress: { address } }));

const HISTORY = '<html><body><div>quoted history</div></body></html>';

function replyDraft(overrides: Record<string, unknown> = {}) {
  return {
    id: 'draft-1',
    isDraft: true,
    body: { contentType: 'html', content: HISTORY },
    toRecipients: recipients('sender@example.com'),
    ccRecipients: [],
    bccRecipients: [],
    ...overrides,
  };
}

function makeService(
  policyOptions: ConstructorParameters<typeof SenderPolicy>[0],
  graph: {
    created?: unknown;
    readBack?: unknown;
    readBackFails?: boolean;
    deleteFails?: boolean;
  } = {}
) {
  const calls: Call[] = [];
  const client = {
    api: (path: string) => ({
      post: async (payload: unknown) => {
        calls.push({ method: 'post', path, payload });
        return path.endsWith('/createReply') || path.endsWith('/createReplyAll')
          ? (graph.created ?? replyDraft())
          : { id: 'new-draft', webLink: 'https://outlook.example.com/new-draft' };
      },
      patch: async (payload: unknown) => {
        calls.push({ method: 'patch', path, payload });
        return {};
      },
      get: async () => {
        calls.push({ method: 'get', path });
        if (graph.readBackFails) throw new Error('read-back failed');
        return graph.readBack ?? graph.created ?? replyDraft();
      },
      delete: async () => {
        calls.push({ method: 'delete', path });
        if (graph.deleteFails) throw new Error('delete refused');
        return {};
      },
    }),
  };
  const service = new EmailService(
    { getGraphClient: () => client } as never,
    { getDownloadRoot: () => '/tmp', getUploadRoots: () => ['/tmp'] } as never,
    {
      targetUserEmail: 'shared@example.com',
      preloadCache: false,
      ensureDownloadDirectory: false,
      senderPolicy: new SenderPolicy(policyOptions, {}),
    }
  );
  return { service, calls };
}

const NEVER_SENDS = /\/(send|sendMail|reply|replyAll|forward)$/;
const DOMAINS = 'example.com,partner.example.net';

describe('SenderPolicy draft gate configuration', () => {
  it('exposes the build marker the launcher checks for, in both built files', () => {
    expect(DRAFT_RECIPIENT_POLICY_CAPABILITY).toBe('draft-recipient-policy-v1');
    expect(DRAFT_RECIPIENT_POLICY_ENFORCED).toBe(DRAFT_RECIPIENT_POLICY_CAPABILITY);
  });

  it.each([
    [undefined, false],
    ['', false],
    ['0', false],
    ['false', false],
    ['1', true],
    ['true', true],
    [' TRUE ', true],
  ])('parses the bcc switch %j as %s', (raw, expected) => {
    expect(parseDraftDenyBcc(raw)).toBe(expected);
  });

  it.each(['yes', 'on', '2', 'deny', ' ', '   ', '\t'])(
    'refuses an unknown bcc switch %j',
    (raw) => {
      expect(() => parseDraftDenyBcc(raw)).toThrow(SenderPolicyError);
    }
  );

  it('is inactive when neither variable is set', () => {
    expect(new SenderPolicy({}, {}).restrictsDrafts).toBe(false);
  });

  it('reads both variables from the environment', () => {
    const policy = new SenderPolicy(
      {},
      { OUTLOOK_DRAFT_RECIPIENT_DOMAINS: 'example.com', OUTLOOK_DRAFT_DENY_BCC: '1' }
    );
    expect(policy.restrictsDrafts).toBe(true);
    expect(() => policy.assertDraftRecipients(['a@example.com'], [], ['b@example.com'])).toThrow(
      BccNotAllowedError
    );
  });

  it('does not let the send gate stand in for the draft gate, nor the reverse', () => {
    const sendOnly = new SenderPolicy({ allowedRecipientDomains: 'example.com' }, {});
    expect(sendOnly.restrictsDrafts).toBe(false);
    expect(() => sendOnly.assertDraftRecipients(['x@outside.test'], [], [])).not.toThrow();

    const draftOnly = new SenderPolicy({ draftRecipientDomains: 'example.com' }, {});
    expect(draftOnly.restrictsRecipients).toBe(false);
    expect(() => draftOnly.assertRecipients([['x@outside.test']])).not.toThrow();
  });

  it('fails startup validation on malformed draft variables, naming the variable', () => {
    const base = {
      MICROSOFT_GRAPH_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
      MICROSOFT_GRAPH_CLIENT_SECRET: 'x',
      MICROSOFT_GRAPH_TENANT_ID: '00000000-0000-4000-8000-000000000002',
    };
    expect(() => loadEnv({ ...base, OUTLOOK_DRAFT_RECIPIENT_DOMAINS: ' , ' })).toThrow(
      /OUTLOOK_DRAFT_RECIPIENT_DOMAINS/
    );
    expect(() => loadEnv({ ...base, OUTLOOK_DRAFT_RECIPIENT_DOMAINS: '*.example.com' })).toThrow(
      /OUTLOOK_DRAFT_RECIPIENT_DOMAINS/
    );
    expect(() => loadEnv({ ...base, OUTLOOK_DRAFT_DENY_BCC: 'yes' })).toThrow(
      /OUTLOOK_DRAFT_DENY_BCC/
    );
    expect(() => loadEnv({ ...base, OUTLOOK_DRAFT_DENY_BCC: '  ' })).toThrow(
      /OUTLOOK_DRAFT_DENY_BCC/
    );
    expect(() => loadEnv({ ...base, OUTLOOK_DRAFT_DENY_BCC: '' })).not.toThrow();
    expect(() =>
      loadEnv({ ...base, OUTLOOK_DRAFT_RECIPIENT_DOMAINS: DOMAINS, OUTLOOK_DRAFT_DENY_BCC: '1' })
    ).not.toThrow();
  });
});

describe('EmailService.createDraft with the draft recipient policy', () => {
  it('stays unrestricted when the draft gate is off (historical behaviour)', async () => {
    const { service, calls } = makeService({});
    await service.createDraft(['x@outside.test'], 'S', 'B', ['y@outside.test'], ['z@outside.test']);
    expect(calls.map((call) => call.method)).toEqual(['post']);
    expect(calls[0].payload.bccRecipients).toEqual(recipients('z@outside.test'));
  });

  it('creates the draft when every to/cc/bcc is inside an allowed domain', async () => {
    const { service, calls } = makeService({ draftRecipientDomains: DOMAINS });
    const result = await service.createDraft(
      ['a@partner.example.net'],
      'S',
      'B',
      ['b@example.com'],
      ['c@example.com']
    );
    expect(result.draftId).toBe('new-draft');
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ['post', '/users/shared@example.com/messages'],
    ]);
  });

  it.each([
    ['to', ['x@outside.test'], undefined, undefined],
    ['cc', ['a@example.com'], ['x@outside.test'], undefined],
    ['bcc', ['a@example.com'], undefined, ['x@outside.test']],
    ['subdomain', ['a@sub.example.com'], undefined, undefined],
  ])('refuses an outside %s before calling Graph', async (_label, to, cc, bcc) => {
    const { service, calls } = makeService({ draftRecipientDomains: DOMAINS });
    await expect(service.createDraft(to, 'S', 'B', cc, bcc)).rejects.toBeInstanceOf(
      RecipientNotAllowedError
    );
    expect(calls).toEqual([]);
  });

  it('refuses any bcc, even inside an allowed domain, when bcc is denied', async () => {
    const { service, calls } = makeService({ draftRecipientDomains: DOMAINS, draftDenyBcc: '1' });
    const refusal = service.createDraft(['a@example.com'], 'S', 'B', undefined, ['b@example.com']);
    await expect(refusal).rejects.toBeInstanceOf(BccNotAllowedError);
    await expect(refusal).rejects.not.toThrow(/b@example\.com/);
    expect(calls).toEqual([]);
  });

  it('still creates a bcc-free draft when bcc is denied', async () => {
    const { service, calls } = makeService({ draftRecipientDomains: DOMAINS, draftDenyBcc: '1' });
    await service.createDraft(['a@example.com'], 'S', 'B', ['b@example.com'], []);
    expect(calls).toHaveLength(1);
  });

  it('applies the bcc switch alone, without a domain list', async () => {
    const { service, calls } = makeService({ draftDenyBcc: 'true' });
    await service.createDraft(['x@outside.test'], 'S', 'B');
    await expect(
      service.createDraft(['x@outside.test'], 'S', 'B', undefined, ['y@outside.test'])
    ).rejects.toBeInstanceOf(BccNotAllowedError);
    expect(calls).toHaveLength(1);
  });
});

describe('EmailService.createReplyDraft with the draft recipient policy', () => {
  it('does not read back or delete when the draft gate is off', async () => {
    const { service, calls } = makeService(
      {},
      { created: replyDraft({ bccRecipients: recipients('x@outside.test') }) }
    );
    await service.createReplyDraft('message-1', '<p>hi</p>');
    expect(calls.map((call) => call.method)).toEqual(['post', 'patch']);
  });

  it('reads the draft back, validates, then writes the body', async () => {
    const { service, calls } = makeService({ draftRecipientDomains: DOMAINS, draftDenyBcc: '1' });
    const result = await service.createReplyDraft('message-1', '<p>hi</p>', true);
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ['post', '/users/shared@example.com/messages/message-1/createReplyAll'],
      [
        'get',
        '/users/shared@example.com/messages/draft-1?$select=id,isDraft,toRecipients,ccRecipients,bccRecipients',
      ],
      ['patch', '/users/shared@example.com/messages/draft-1'],
    ]);
    expect(result.draftId).toBe('draft-1');
    expect(calls.some((call) => NEVER_SENDS.test(call.path))).toBe(false);
  });

  it.each([
    ['inherited to', { toRecipients: recipients('x@outside.test') }],
    [
      'inherited cc',
      {
        toRecipients: recipients('a@example.com'),
        ccRecipients: recipients('x@outside.test'),
      },
    ],
    ['inherited bcc', { bccRecipients: recipients('x@outside.test') }],
    ['empty recipients', { toRecipients: [] }],
    ['entry without address', { toRecipients: [{ emailAddress: {} }] }],
  ])(
    'deletes exactly the new draft and refuses on an %s',
    async (_label, overrides: Record<string, unknown>) => {
      const created = replyDraft(overrides);
      const { service, calls } = makeService({ draftRecipientDomains: DOMAINS }, { created });
      await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toBeInstanceOf(
        RecipientNotAllowedError
      );
      expect(calls.map((call) => [call.method, call.path])).toEqual([
        ['post', '/users/shared@example.com/messages/message-1/createReply'],
        [
          'get',
          '/users/shared@example.com/messages/draft-1?$select=id,isDraft,toRecipients,ccRecipients,bccRecipients',
        ],
        ['delete', '/users/shared@example.com/messages/draft-1'],
      ]);
    }
  );

  it('validates what Graph reads back, not what createReply returned', async () => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      {
        created: replyDraft(),
        readBack: replyDraft({ ccRecipients: recipients('x@outside.test') }),
      }
    );
    await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toBeInstanceOf(
      RecipientNotAllowedError
    );
    expect(calls.at(-1)).toEqual({
      method: 'delete',
      path: '/users/shared@example.com/messages/draft-1',
    });
  });

  it('deletes and refuses an inherited bcc when bcc is denied', async () => {
    const { service, calls } = makeService(
      { draftDenyBcc: '1' },
      { created: replyDraft({ bccRecipients: recipients('a@example.com') }) }
    );
    await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toBeInstanceOf(
      BccNotAllowedError
    );
    expect(calls.map((call) => call.method)).toEqual(['post', 'get', 'delete']);
  });

  it('deletes the draft when its recipients cannot be read back', async () => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      { readBackFails: true }
    );
    await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toThrow(
      /rascunho removido sem validar/
    );
    expect(calls.map((call) => call.method)).toEqual(['post', 'get', 'delete']);
  });

  it('reports the id when the refused draft cannot be deleted', async () => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      { created: replyDraft({ toRecipients: recipients('x@outside.test') }), deleteFails: true }
    );
    const refusal = service.createReplyDraft('message-1', '<p>hi</p>');
    await expect(refusal).rejects.toBeInstanceOf(ReplyDraftCleanupError);
    await expect(refusal).rejects.toThrow(/NÃO removido \(id draft-1\)/);
    expect(calls.map((call) => call.method)).toEqual(['post', 'get', 'delete']);
  });

  it.each([
    ['the original message id', { id: 'message-1' }],
    ['a non-draft', { isDraft: false }],
  ])('never deletes when Graph returns %s', async (_label, overrides) => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      { created: replyDraft(overrides) }
    );
    const refusal = service.createReplyDraft('message-1', '<p>hi</p>');
    await expect(refusal).rejects.toBeInstanceOf(ReplyDraftNotConfirmedError);
    // No instruction to delete: the item may be the original message.
    await expect(refusal).rejects.toThrow(/nada foi apagado/);
    await expect(refusal).rejects.not.toThrow(/Apague-o/);
    expect(calls.map((call) => call.method)).toEqual(['post']);
  });

  it('never deletes an item that stopped being a draft before the read-back', async () => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      { created: replyDraft(), readBack: replyDraft({ isDraft: false }) }
    );
    await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toBeInstanceOf(
      ReplyDraftNotConfirmedError
    );
    expect(calls.map((call) => call.method)).toEqual(['post', 'get']);
  });

  it.each(['toRecipients', 'ccRecipients', 'bccRecipients'])(
    'refuses and deletes when the read-back omits %s',
    async (field) => {
      const { service, calls } = makeService(
        { draftDenyBcc: '1' },
        { created: replyDraft(), readBack: replyDraft({ [field]: undefined }) }
      );
      await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toThrow(
        /rascunho removido sem validar/
      );
      expect(calls.map((call) => call.method)).toEqual(['post', 'get', 'delete']);
    }
  );

  it('deletes only the id it created when the read-back names another message', async () => {
    const { service, calls } = makeService(
      { draftRecipientDomains: DOMAINS },
      { readBack: replyDraft({ id: 'other-draft' }) }
    );
    await expect(service.createReplyDraft('message-1', '<p>hi</p>')).rejects.toThrow(
      /rascunho removido sem validar/
    );
    // The delete targets the id this call created, never the read-back id.
    expect(calls.filter((call) => call.method === 'delete')).toEqual([
      { method: 'delete', path: '/users/shared@example.com/messages/draft-1' },
    ]);
  });
});

describe('recipient local-part hardening (shared by the send and draft gates)', () => {
  const SUSPICIOUS = [
    'outside%evil.test@example.com',
    'IMCEASMTP-x+40evil+2Etest@example.com',
    'imceaex-_o=org@example.com',
    'jos\u00e9@example.com',
    'a\u200bb@example.com',
  ];

  it.each(SUSPICIOUS)('refuses %j on the draft gate', (address) => {
    const policy = new SenderPolicy({ draftRecipientDomains: 'example.com' }, {});
    expect(() => policy.assertDraftRecipients([address], [], [])).toThrow(RecipientNotAllowedError);
  });

  it.each(SUSPICIOUS)('refuses %j on the send gate', (address) => {
    const policy = new SenderPolicy({ allowedRecipientDomains: 'example.com' }, {});
    expect(() => policy.assertRecipients([[address]])).toThrow(RecipientNotAllowedError);
  });

  it('still accepts ordinary local parts', () => {
    const policy = new SenderPolicy(
      { allowedRecipientDomains: 'example.com', draftRecipientDomains: 'example.com' },
      {}
    );
    const plain = ['first.last+tag@example.com', "o'brien@example.com", 'a_b-c@example.com'];
    expect(() => policy.assertRecipients([plain])).not.toThrow();
    expect(() => policy.assertDraftRecipients(plain, [], [])).not.toThrow();
  });

  it('changes nothing without an allowlist', () => {
    const policy = new SenderPolicy({}, {});
    expect(() => policy.assertRecipients([SUSPICIOUS])).not.toThrow();
    expect(() => policy.assertDraftRecipients(SUSPICIOUS, [], [])).not.toThrow();
  });
});
