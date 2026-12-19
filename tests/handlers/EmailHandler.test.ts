import { describe, it, expect, vi } from 'vitest';
import { EmailHandler } from '../../src/handlers/EmailHandler.js';

// Minimal fakes — handleSummarizeEmailsBatch only calls listEmails() and
// summarizeEmailsBatch().
function makeHandler(emails: any[], batch: { summaries: any[]; failed: string[] }) {
  const emailService: any = { listEmails: async () => emails };
  const emailSummarizer: any = { summarizeEmailsBatch: async () => batch };
  return new EmailHandler(emailService, emailSummarizer);
}

describe('EmailHandler.handleSummarizeEmailsBatch — failure reporting', () => {
  it('returns an error (not a clean success) when every email fails to summarize', async () => {
    const handler = makeHandler([{ id: 'a' }, { id: 'b' }], { summaries: [], failed: ['a', 'b'] });
    const r = await handler.handleSummarizeEmailsBatch({ limit: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('2'); // both failures surfaced
  });

  it('still surfaces the failure note when priority filtering leaves nothing', async () => {
    const handler = makeHandler([{ id: 'a' }, { id: 'b' }, { id: 'c' }], {
      summaries: [{ id: 'a', priority: 'baixa' }],
      failed: ['b', 'c'],
    });
    const r = await handler.handleSummarizeEmailsBatch({ limit: 10, priorityOnly: true });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('não puderam ser resumidos');
  });

  it('reports a clean empty result when there is nothing to summarize and no failures', async () => {
    const handler = makeHandler([], { summaries: [], failed: [] });
    const r = await handler.handleSummarizeEmailsBatch({ limit: 10 });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('Nenhum email encontrado');
  });
});

describe('EmailHandler single-attempt transport', () => {
  it.each([true, false, undefined])(
    'passes validated noRetry %s as transport options',
    async (noRetry) => {
      const sendEmail = vi.fn().mockResolvedValue({ success: true });
      const handler = new EmailHandler({ sendEmail } as never, {} as never);
      await handler.handleSendEmail({
        to: ['recipient@example.test'],
        subject: 'Fixture',
        body: 'Fixture',
        noRetry,
      });
      expect(sendEmail.mock.calls[0][7]).toEqual({ noRetry });
      expect(sendEmail.mock.calls[0][6]).toBeUndefined();
    }
  );
});

describe('EmailHandler.handleReplyToEmail', () => {
  it('forwards optional cc alongside emailId, body and replyAll', async () => {
    const replyToEmail = vi.fn().mockResolvedValue({ success: true, messageId: 'draft-1' });
    const handler = new EmailHandler({ replyToEmail } as never, {} as never);

    const result = await handler.handleReplyToEmail({
      emailId: 'msg-1',
      body: 'Reply body',
      replyAll: true,
      cc: ['peer@example.test'],
    });

    expect(result.isError).toBeFalsy();
    expect(replyToEmail).toHaveBeenCalledWith('msg-1', 'Reply body', true, undefined, [
      'peer@example.test',
    ]);
    expect(result.content[0].text).toContain('Message ID: draft-1');
  });

  it('never prints undefined when send_email or reply_to_email lacks a Graph messageId', async () => {
    const sendEmail = vi.fn().mockResolvedValue({ success: true, messageId: undefined });
    const replyToEmail = vi.fn().mockResolvedValue({ success: true, messageId: undefined });
    const handler = new EmailHandler({ sendEmail, replyToEmail } as never, {} as never);

    const sent = await handler.handleSendEmail({
      to: ['recipient@example.test'],
      subject: 'Fixture',
      body: 'Body',
      noRetry: true,
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.content[0].text).not.toContain('undefined');
    expect(sent.content[0].text).toContain('Message ID: indisponível');

    const replied = await handler.handleReplyToEmail({ emailId: 'msg-1', body: 'Reply' });
    expect(replied.isError).toBeFalsy();
    expect(replied.content[0].text).not.toContain('undefined');
    expect(replied.content[0].text).toContain('Message ID: indisponível');
  });

  it('prints the real Message ID returned by send_email', async () => {
    const sendEmail = vi.fn().mockResolvedValue({ success: true, messageId: 'AAMkRealId123' });
    const handler = new EmailHandler({ sendEmail } as never, {} as never);

    const sent = await handler.handleSendEmail({
      to: ['recipient@example.test'],
      subject: 'Fixture',
      body: 'Body',
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.content[0].text).toContain('Message ID: AAMkRealId123');
    expect(sent.content[0].text).not.toContain('undefined');
  });
});

describe('EmailHandler.handleCreateReplyDraft — draft recipient policy', () => {
  it('names the draft id, unredacted, when a refused draft could not be removed', async () => {
    const { ReplyDraftCleanupError } = await import('../../src/services/emailService.js');
    const draftId = 'AAMkAGI2THVSAAA0123456789abcdefghij=';
    const createReplyDraft = vi.fn(async () => {
      throw new ReplyDraftCleanupError(draftId, 'delete refused for x@outside.test');
    });
    const handler = new EmailHandler({ createReplyDraft } as never, {} as never);

    const result = await handler.handleCreateReplyDraft({ emailId: 'm-1', body: 'hi' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ draftId, removed: false });
    const text = result.content[0].text;
    expect(text).toContain(`NÃO removido (id ${draftId})`);
    // The cause (which may carry an address) stays out of the text.
    expect(text).not.toContain('outside.test');
  });

  it('reports an unconfirmed reply draft without telling anyone to delete it', async () => {
    const { ReplyDraftNotConfirmedError } = await import('../../src/services/emailService.js');
    const itemId = 'AAMkAGI2THVSAAA0123456789abcdefghij=';
    const createReplyDraft = vi.fn(async () => {
      throw new ReplyDraftNotConfirmedError(itemId, 'isDraft false for x@outside.test');
    });
    const handler = new EmailHandler({ createReplyDraft } as never, {} as never);

    const result = await handler.handleCreateReplyDraft({ emailId: 'm-1', body: 'hi' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ itemId, removed: false, confirmedDraft: false });
    const text = result.content[0].text;
    expect(text).toContain(`nada foi apagado (item ${itemId})`);
    expect(text).toContain('Não apague esse item sem conferir');
    expect(text).not.toContain('Apague-o');
    expect(text).not.toContain('outside.test');
  });

  it('keeps redacting every other reply-draft failure', async () => {
    const { RecipientNotAllowedError } = await import('../../src/security/senderPolicy.js');
    const createReplyDraft = vi.fn(async () => {
      throw new RecipientNotAllowedError(1);
    });
    const handler = new EmailHandler({ createReplyDraft } as never, {} as never);

    const result = await handler.handleCreateReplyDraft({ emailId: 'm-1', body: 'hi' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0].text).toContain('outside the recipient domain allowlist');
  });
});
