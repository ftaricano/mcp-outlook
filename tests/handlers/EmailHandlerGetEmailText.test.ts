import { describe, it, expect, vi } from 'vitest';
import { EmailHandler } from '../../src/handlers/EmailHandler.js';

const ch = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

const SECRET_BODY = 'confidential-body-marker-7f3a';
const SECRET_HEADER = 'confidential-header-marker-9c4e';

function makeHandler(getEmailById: (id: string, options?: unknown) => Promise<unknown>) {
  const emailService: any = {
    getEmailById: vi.fn(getEmailById),
    downloadAttachment: vi.fn(),
    downloadAttachmentToFile: vi.fn(),
    listAttachments: vi.fn(),
    markAsRead: vi.fn(),
    sendEmail: vi.fn(),
  };
  return { handler: new EmailHandler(emailService, {} as never), emailService };
}

function htmlEmail(
  content: string,
  internetMessageHeaders?: Array<{ name?: unknown; value?: unknown }>
) {
  return {
    id: 'msg-1',
    subject: 'Quarterly report',
    from: { emailAddress: { name: 'Sender', address: 'sender@example.com' } },
    receivedDateTime: '2026-01-02T03:04:05Z',
    hasAttachments: true,
    attachments: [{ id: 'att-1', name: 'secret.pdf', contentBytes: 'QUJD' }],
    body: { contentType: 'html', content },
    ...(internetMessageHeaders !== undefined ? { internetMessageHeaders } : {}),
  };
}

describe('EmailHandler.handleGetEmailText', () => {
  it('returns sanitized plain text plus minimal metadata and empty authenticationResults by default', async () => {
    const { handler, emailService } = makeHandler(async () =>
      htmlEmail('<style>p{}</style><p>Hello&nbsp;<b>world</b></p><script>x()</script>')
    );

    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });

    expect(r.isError).toBeFalsy();
    expect(emailService.getEmailById).toHaveBeenCalledWith('msg-1', {
      includeInternetMessageHeaders: true,
    });
    const payload = JSON.parse(r.content[0].text);
    expect(payload).toEqual({
      id: 'msg-1',
      subject: 'Quarterly report',
      from: 'sender@example.com',
      date: '2026-01-02T03:04:05Z',
      authenticationResults: [],
      truncated: false,
      returnedBytes: 11,
      totalBytes: 11,
      text: 'Hello world',
    });
    expect(r.structuredContent).toEqual(payload);
  });

  it('is read-only: touches nothing but getEmailById and never returns attachment data', async () => {
    const { handler, emailService } = makeHandler(async () => htmlEmail('<p>Body</p>'));

    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });

    expect(emailService.downloadAttachment).not.toHaveBeenCalled();
    expect(emailService.downloadAttachmentToFile).not.toHaveBeenCalled();
    expect(emailService.listAttachments).not.toHaveBeenCalled();
    expect(emailService.markAsRead).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(r.content[0].text).not.toContain('secret.pdf');
    expect(r.content[0].text).not.toContain('QUJD');
    expect(Object.keys(r.structuredContent as object).sort()).toEqual(
      [
        'authenticationResults',
        'date',
        'from',
        'id',
        'returnedBytes',
        'subject',
        'text',
        'totalBytes',
        'truncated',
      ].sort()
    );
  });

  it('never returns raw HTML', async () => {
    const { handler } = makeHandler(async () =>
      htmlEmail('<div onclick="evil()"><img src="https://example.com/t.gif">Text</div>')
    );
    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
    const payload = JSON.parse(r.content[0].text);
    expect(payload.text).toBe('Text');
    expect(r.content[0].text).not.toMatch(/<div|<img|onclick/);
  });

  it('defaults to a 12 KiB budget and reports truncation', async () => {
    const { handler } = makeHandler(async () => htmlEmail(`<p>${'é'.repeat(10_000)}</p>`));
    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
    const payload = JSON.parse(r.content[0].text);
    expect(payload.truncated).toBe(true);
    expect(payload.returnedBytes).toBe(12288);
    expect(payload.totalBytes).toBe(20_000);
    expect(Buffer.byteLength(payload.text, 'utf8')).toBe(12288);
  });

  it('honours a caller-supplied maxBytes without splitting a multibyte character', async () => {
    const { handler } = makeHandler(async () => htmlEmail('<p>a😀b</p>'));
    const r = await handler.handleGetEmailText({ emailId: 'msg-1', maxBytes: 3 });
    const payload = JSON.parse(r.content[0].text);
    expect(payload).toMatchObject({ text: 'a', truncated: true, returnedBytes: 1, totalBytes: 6 });
  });

  it('sanitizes subject and sender metadata too', async () => {
    const email = htmlEmail('<p>x</p>');
    email.subject = 'Pay' + ch(0x202e) + 'men' + ch(0x200b) + 't\r\ndue';
    email.from.emailAddress.address = 'sender' + ch(0x200f) + '@example.com';
    const { handler } = makeHandler(async () => email);
    const payload = JSON.parse(
      (await handler.handleGetEmailText({ emailId: 'msg-1' })).content[0].text
    );
    expect(payload.subject).toBe('Payment due');
    expect(payload.from).toBe('sender@example.com');
  });

  it('handles a plain-text body and a missing body', async () => {
    const textEmail = { ...htmlEmail(''), body: { contentType: 'text', content: 'A &amp; B' } };
    const { handler } = makeHandler(async () => textEmail);
    const p1 = JSON.parse((await handler.handleGetEmailText({ emailId: 'msg-1' })).content[0].text);
    expect(p1.text).toBe('A &amp; B');

    const noBody = { ...htmlEmail(''), body: undefined };
    const { handler: h2 } = makeHandler(async () => noBody);
    const p2 = JSON.parse((await h2.handleGetEmailText({ emailId: 'msg-1' })).content[0].text);
    expect(p2).toMatchObject({ text: '', truncated: false, returnedBytes: 0, totalBytes: 0 });
  });

  it('reports a missing message as an error', async () => {
    const { handler } = makeHandler(async () => null);
    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
    expect(r.isError).toBe(true);
  });

  it('does not leak body content when sanitizing fails', async () => {
    const email: any = htmlEmail('');
    email.body = {
      contentType: 'html',
      get content() {
        throw new Error(`boom ${SECRET_BODY}`);
      },
    };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { handler } = makeHandler(async () => email);
      const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain(SECRET_BODY);
      for (const spy of [consoleError, consoleWarn, consoleLog]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET_BODY);
      }
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      consoleLog.mockRestore();
    }
  });

  it('exposes only sanitized Authentication-Results headers and discards all other headers', async () => {
    const email = htmlEmail('<p>Body</p>', [
      { name: 'Received', value: 'from relay.example.net by mx.example.org' },
      { name: 'X-Custom', value: 'internal-only-value' },
      { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=example.com; b=sig' },
      { name: 'Return-Path', value: '<bounce@example.com>' },
      { name: 'ARC-Authentication-Results', value: 'i=1; mx.example.org; spf=pass' },
      {
        name: 'Authentication-Results',
        value:
          'mx.example.org;\r\n\tspf=pa' +
          ch(0x202e) +
          'ss smtp.mailfrom=example.com;' +
          ch(0x200b) +
          ' dkim=pass',
      },
      {
        name: 'AUTHENTICATION-RESULTS',
        value: 'mx2.example.org; dmarc=pass action=none header.from=example.com',
      },
    ]);
    const { handler } = makeHandler(async () => email);

    const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
    expect(r.isError).toBeFalsy();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.authenticationResults).toEqual([
      'mx.example.org; spf=pass smtp.mailfrom=example.com; dkim=pass',
      'mx2.example.org; dmarc=pass action=none header.from=example.com',
    ]);
    expect(r.content[0].text).not.toContain('relay.example.net');
    expect(r.content[0].text).not.toContain('internal-only-value');
    expect(r.content[0].text).not.toContain('rsa-sha256');
    expect(r.content[0].text).not.toContain('bounce@example.com');
    expect(r.content[0].text).not.toContain('i=1;');
  });

  it('does not leak header content when extracting internetMessageHeaders fails', async () => {
    const email: any = htmlEmail('<p>Body</p>');
    Object.defineProperty(email, 'internetMessageHeaders', {
      get() {
        throw new Error(`boom ${SECRET_HEADER}`);
      },
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { handler } = makeHandler(async () => email);
      const r = await handler.handleGetEmailText({ emailId: 'msg-1' });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain(SECRET_HEADER);
      for (const spy of [consoleError, consoleWarn, consoleLog]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET_HEADER);
      }
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      consoleLog.mockRestore();
    }
  });

  it('fails closed when an out-of-range maxBytes reaches the handler directly', async () => {
    const { handler } = makeHandler(async () => htmlEmail(`<p>${'x'.repeat(20_000)}</p>`));
    const r = await handler.handleGetEmailText({ emailId: 'msg-1', maxBytes: 16385 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain('xxxx');
  });
});
