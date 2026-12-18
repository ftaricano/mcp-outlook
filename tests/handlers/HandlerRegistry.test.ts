import { describe, it, expect, vi } from 'vitest';
import { HandlerRegistry } from '../../src/handlers/HandlerRegistry.js';

/**
 * Build a minimal mock set that is enough for HandlerRegistry construction +
 * dispatch of simple tools. The handlers themselves only call emailService
 * and emailSummarizer — we stub the bits they touch.
 */
function makeMocks() {
  const emailSummarizer: any = {
    summarizeEmail: vi.fn(),
    summarizeEmailsBatch: vi.fn(),
  };

  const emailService: any = {
    listEmails: vi.fn().mockResolvedValue([]),
    createFolder: vi.fn(),
    moveEmailsToFolder: vi.fn(),
    sendEmail: vi.fn(),
    getEmailById: vi.fn(),
  };

  return { emailService, emailSummarizer };
}

describe('HandlerRegistry.handleTool', () => {
  it('dispatches list_emails to EmailHandler and returns its result', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('list_emails', { limit: 5 });
    expect(mocks.emailService.listEmails).toHaveBeenCalledTimes(1);
    expect(mocks.emailService.listEmails).toHaveBeenCalledWith(
      expect.objectContaining({ maxResults: 5, folder: 'inbox' })
    );
    expect(result).toHaveProperty('content');
    expect(Array.isArray(result.content)).toBe(true);
  });

  it('returns a structured error (not throw) for invalid args', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('list_emails', { limit: -1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments for list_emails/);
    expect(mocks.emailService.listEmails).not.toHaveBeenCalled();
  });

  it('returns a structured error for unknown tool names', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('does_not_exist', {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Unknown tool|Invalid arguments/);
  });

  it('propagates the parsed/defaulted args into the handler', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    await registry.handleTool('list_emails', {});
    // With empty input, defaults kick in inside EmailHandler (limit=10).
    expect(mocks.emailService.listEmails).toHaveBeenCalledWith(
      expect.objectContaining({ maxResults: 10, folder: 'inbox' })
    );
  });
});

describe('HandlerRegistry.handleTool - empty required fields rejected at the gate', () => {
  // The removed per-handler required-args helper used to reject '' / null.
  // Zod is now the single gate: assert dispatch is refused (no service call)
  // for empty-string and empty-array required fields, via the real handleTool.
  it('rejects empty-string folderName (create_folder) without dispatching', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('create_folder', { folderName: '' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments for create_folder/);
    expect(mocks.emailService.createFolder).not.toHaveBeenCalled();
  });

  it('rejects empty-array emailIds (move_emails_to_folder) without dispatching', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('move_emails_to_folder', {
      emailIds: [],
      targetFolderId: 'f1',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments for move_emails_to_folder/);
    expect(mocks.emailService.moveEmailsToFolder).not.toHaveBeenCalled();
  });

  it('rejects empty body (send_email) without dispatching', async () => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('send_email', {
      to: ['a@b.com'],
      subject: 's',
      body: '',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments for send_email/);
    expect(mocks.emailService.sendEmail).not.toHaveBeenCalled();
  });
});

describe('HandlerRegistry.handleTool - get_email_text', () => {
  it('dispatches to EmailHandler through getEmailById', async () => {
    const mocks = makeMocks();
    mocks.emailService.getEmailById.mockResolvedValue({
      id: 'msg-1',
      subject: 'Subject',
      from: { emailAddress: { address: 'sender@example.com' } },
      receivedDateTime: '2026-01-02T03:04:05Z',
      body: { contentType: 'html', content: '<p>Body</p>' },
    });
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('get_email_text', { emailId: 'msg-1', maxBytes: 64 });
    expect(result.isError).toBeFalsy();
    expect(mocks.emailService.getEmailById).toHaveBeenCalledWith('msg-1', {
      includeInternetMessageHeaders: true,
    });
    expect(JSON.parse(result.content[0].text).text).toBe('Body');
  });

  it.each([0, -5, 16385, 1.5])('rejects maxBytes %s without fetching the message', async (n) => {
    const mocks = makeMocks();
    const registry = new HandlerRegistry(mocks.emailService, mocks.emailSummarizer);

    const result = await registry.handleTool('get_email_text', { emailId: 'msg-1', maxBytes: n });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments for get_email_text/);
    expect(mocks.emailService.getEmailById).not.toHaveBeenCalled();
  });
});

describe('HandlerRegistry.getToolSchemas (static)', () => {
  it('exposes the 42-entry schema list', () => {
    const schemas = HandlerRegistry.getToolSchemas();
    expect(schemas.length).toBe(42);
  });
});
