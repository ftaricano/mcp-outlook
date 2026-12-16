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
  });
});
