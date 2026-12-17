import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EmailService,
  MAX_INLINE_ATTACHMENT_BYTES,
  MAX_TOTAL_FILE_ATTACHMENTS_BYTES,
} from '../../src/services/emailService.js';
import { HybridHandler } from '../../src/handlers/HybridHandler.js';
import { PathGuard } from '../../src/security/pathGuard.js';
import { SenderPolicy } from '../../src/security/senderPolicy.js';

interface RecordedCall {
  method: 'post' | 'get' | 'delete';
  path: string;
  headers: Record<string, string>;
  middlewareOptions?: unknown[];
  payload?: any;
}

function makeMockService(options: {
  uploadDir: string;
  draftResponse?: unknown;
  failAttachmentIndex?: number;
  sendError?: unknown;
  isDraftReadBack?: { isDraft?: boolean } | 'throw';
  uploadSessionUrl?: string;
}) {
  const calls: RecordedCall[] = [];
  let attachmentPosts = 0;

  const client = {
    api: (apiPath: string) => {
      const headers: Record<string, string> = {};
      let middlewareOptions: unknown[] | undefined;
      const req = {
        header(key: string, value: string) {
          headers[key] = value;
          return req;
        },
        middlewareOptions(opts: unknown[]) {
          middlewareOptions = opts;
          return req;
        },
        get: async () => {
          calls.push({ method: 'get', path: apiPath, headers: { ...headers } });
          if (options.isDraftReadBack === 'throw') {
            throw new Error('GET failed');
          }
          return options.isDraftReadBack ?? { isDraft: true };
        },
        post: async (payload: unknown) => {
          calls.push({
            method: 'post',
            path: apiPath,
            headers: { ...headers },
            middlewareOptions,
            payload,
          });
          if (apiPath.endsWith('/messages')) {
            return options.draftResponse !== undefined
              ? options.draftResponse
              : { id: 'AAMkImmutableDraft1', isDraft: true };
          }
          if (apiPath.endsWith('/attachments/createUploadSession')) {
            return {
              uploadUrl:
                options.uploadSessionUrl ?? 'https://outlook.office.com/api/v2.0/upload/session-1',
            };
          }
          if (apiPath.endsWith('/attachments')) {
            attachmentPosts += 1;
            if (options.failAttachmentIndex === attachmentPosts) {
              throw new Error('Graph 500 attachment write failed');
            }
            return { id: `att-${attachmentPosts}` };
          }
          if (apiPath.endsWith('/send')) {
            if (options.sendError) throw options.sendError;
            return undefined;
          }
          return undefined;
        },
        delete: async () => {
          calls.push({ method: 'delete', path: apiPath, headers: { ...headers } });
          return undefined;
        },
      };
      return req;
    },
  };

  const guard = new PathGuard({
    downloadRoot: options.uploadDir,
    uploadRoots: [options.uploadDir],
  });
  const service = new EmailService({ getGraphClient: () => client } as never, guard, {
    targetUserEmail: 'sender@example.test',
    preloadCache: false,
    ensureDownloadDirectory: false,
    senderPolicy: new SenderPolicy(
      { allowedSenders: 'sender@example.test', allowedRecipientDomains: 'example.test' },
      {}
    ),
  });
  return { service, calls, guard };
}

describe('EmailService send_email messageId and send_email_with_file multi-file', () => {
  let tmpRoot: string;
  let uploadDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-outlook-multi-'));
    uploadDir = path.join(tmpRoot, 'uploads');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('sendEmail stages draft with ImmutableId, sends it, and returns real messageId', async () => {
    const { service, calls } = makeMockService({ uploadDir });

    const result = await service.sendEmail(['dest@example.test'], 'Assunto', '<p>Oi</p>');

    expect(result).toEqual({
      success: true,
      messageId: 'AAMkImmutableDraft1',
      attachmentsCount: 0,
    });
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', '/users/sender@example.test/messages'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/send'],
    ]);
    expect(calls[0].headers.Prefer).toBe('IdType="ImmutableId"');
  });

  it('sendEmail disables retry on /send and deletes orphan draft on 403 only after confirming isDraft=true', async () => {
    const err = Object.assign(new Error('ErrorAccessDenied'), { statusCode: 403 });
    const { service, calls } = makeMockService({
      uploadDir,
      sendError: err,
      isDraftReadBack: { isDraft: true },
    });

    await expect(service.sendEmail(['dest@example.test'], 'Assunto', 'Body')).rejects.toThrow(
      'ErrorAccessDenied'
    );
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', '/users/sender@example.test/messages'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/send'],
      ['get', '/users/sender@example.test/messages/AAMkImmutableDraft1?$select=isDraft'],
      ['delete', '/users/sender@example.test/messages/AAMkImmutableDraft1'],
    ]);
    expect(calls[1].middlewareOptions).toHaveLength(2);
  });

  it('sendEmail never deletes message on 400 /send if isDraft is false or read-back fails', async () => {
    for (const readBack of [{ isDraft: false }, 'throw'] as const) {
      const err = Object.assign(new Error('CannotSendNonDraft'), { statusCode: 400 });
      const { service, calls } = makeMockService({
        uploadDir,
        sendError: err,
        isDraftReadBack: readBack,
      });

      await expect(service.sendEmail(['dest@example.test'], 'Assunto', 'Body')).rejects.toThrow(
        'CannotSendNonDraft'
      );
      expect(calls.some((c) => c.method === 'get' && c.path.includes('$select=isDraft'))).toBe(
        true
      );
      expect(calls.some((c) => c.method === 'delete')).toBe(false);
    }
  });

  it('sendEmail keeps draft untouched on ambiguous 503 /send error to avoid deleting sent item', async () => {
    const err = Object.assign(new Error('ServiceUnavailable'), { statusCode: 503 });
    const { service, calls } = makeMockService({ uploadDir, sendError: err });

    await expect(service.sendEmail(['dest@example.test'], 'Assunto', 'Body')).rejects.toThrow(
      'ServiceUnavailable'
    );
    expect(calls.some((c) => c.method === 'delete')).toBe(false);
    expect(calls.filter((c) => c.path.endsWith('/send'))).toHaveLength(1);
  });

  it('sendEmail fails closed when Graph returns an invalid draft payload', async () => {
    const { service, calls } = makeMockService({
      uploadDir,
      draftResponse: { id: 'not-a-draft', isDraft: false },
    });

    await expect(service.sendEmail(['dest@example.test'], 'Assunto', 'Body')).rejects.toThrow(
      'rascunho válido'
    );
    expect(calls).toHaveLength(1);
  });

  it('sendEmailWithFileAttachment supports single filePath and multiple filePaths with real messageId', async () => {
    const f1 = path.join(uploadDir, 'boleto-1.pdf');
    const f2 = path.join(uploadDir, 'nota-2.txt');
    fs.writeFileSync(f1, 'PDF-CONTENT-1');
    fs.writeFileSync(f2, 'TXT-CONTENT-2');

    const { service, calls } = makeMockService({ uploadDir });
    const single = await service.sendEmailWithFileAttachment(f1, ['dest@example.test'], '1', 'B', {
      customFilename: 'custom.pdf',
    });
    expect(single.success).toBe(true);
    expect(single.sendResult.messageId).toBe('AAMkImmutableDraft1');
    expect(single.attachmentInfo.name).toBe('custom.pdf');

    calls.length = 0;
    const multi = await service.sendEmailWithFileAttachment(
      [f1, f2],
      ['dest@example.test'],
      '2',
      'B'
    );
    expect(multi.success).toBe(true);
    expect(multi.sendResult.messageId).toBe('AAMkImmutableDraft1');
    expect(multi.attachments?.map((a) => a.name)).toEqual(['boleto-1.pdf', 'nota-2.txt']);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', '/users/sender@example.test/messages'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/attachments'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/attachments'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/send'],
    ]);

    const handler = new HybridHandler(service as never, {} as never);
    const handled = await handler.handleSendEmailWithFile({
      filePaths: [f1, f2],
      to: ['dest@example.test'],
      subject: 'Docs',
      body: 'Body',
    });
    expect(handled.isError).toBeFalsy();
    expect(handled.content[0].text).toContain('2 arquivos do disco');
    expect(handled.content[0].text).toContain('Message ID: AAMkImmutableDraft1');
    expect(handled.content[0].text).not.toContain('undefined');
  });

  it('rejects fail-closed before calling Graph if 2nd file violates pathGuard, is symlink, missing, hardlink, or duplicate', async () => {
    const valid = path.join(uploadDir, 'ok.pdf');
    const outside = path.join(outsideDir, 'secret.txt');
    const symlink = path.join(uploadDir, 'link.pdf');
    const hardlink = path.join(uploadDir, 'hardlink.pdf');
    const secretName = path.join(uploadDir, '.env');
    fs.writeFileSync(valid, 'OK');
    fs.writeFileSync(outside, 'OUTSIDE');
    fs.writeFileSync(secretName, 'KEY=1');
    fs.symlinkSync(outside, symlink);
    fs.linkSync(valid, hardlink);

    const openSpy = vi.spyOn(fs, 'openSync');
    const { service, calls } = makeMockService({ uploadDir });
    const badSecondFiles = [
      outside,
      symlink,
      secretName,
      path.join(uploadDir, 'missing.pdf'),
      path.join(uploadDir, '.', 'ok.pdf'),
      hardlink,
    ];

    for (const bad of badSecondFiles) {
      const res = await service.sendEmailWithFileAttachment(
        [valid, bad],
        ['dest@example.test'],
        'Subj',
        'Body'
      );
      expect(res.success).toBe(false);
    }
    expect(calls).toHaveLength(0);
    if (process.platform !== 'win32') {
      const flagsUsed = openSpy.mock.calls.map((c) => Number(c[1]));
      expect(flagsUsed.length).toBeGreaterThan(0);
      for (const flags of flagsUsed) {
        expect((flags & fs.constants.O_NONBLOCK) !== 0).toBe(true);
        expect((flags & fs.constants.O_NOFOLLOW) !== 0).toBe(true);
      }
    }
  });

  it('enforces aggregate size limit before touching Graph', async () => {
    const f1 = path.join(uploadDir, 'a.bin');
    const f2 = path.join(uploadDir, 'b.bin');
    const halfPlus = Math.floor(MAX_TOTAL_FILE_ATTACHMENTS_BYTES / 2) + 1024;
    fs.writeFileSync(f1, Buffer.alloc(halfPlus, 1));
    fs.writeFileSync(f2, Buffer.alloc(halfPlus, 2));

    const { service, calls } = makeMockService({ uploadDir });
    const res = await service.sendEmailWithFileAttachment(
      [f1, f2],
      ['dest@example.test'],
      'Big',
      'Body'
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('25MB');
    expect(calls).toHaveLength(0);
  });

  it('deletes draft and never sends when 2nd attachment upload fails on Graph', async () => {
    const f1 = path.join(uploadDir, 'one.pdf');
    const f2 = path.join(uploadDir, 'two.pdf');
    fs.writeFileSync(f1, 'ONE');
    fs.writeFileSync(f2, 'TWO');

    const { service, calls } = makeMockService({ uploadDir, failAttachmentIndex: 2 });
    const res = await service.sendEmailWithFileAttachment(
      [f1, f2],
      ['dest@example.test'],
      'Subj',
      'Body'
    );

    expect(res.success).toBe(false);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', '/users/sender@example.test/messages'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/attachments'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/attachments'],
      ['delete', '/users/sender@example.test/messages/AAMkImmutableDraft1'],
    ]);
    expect(calls.some((c) => c.path.endsWith('/send'))).toBe(false);
  });

  it('uses createUploadSession above 3MB decimal (including 3MiB boundary) with timeout/body cleanup and rejects unsafe uploadUrls', async () => {
    expect(MAX_INLINE_ATTACHMENT_BYTES).toBe(3_000_000);
    const bigFile = path.join(uploadDir, 'large-3mib.pdf');
    // Exactly 3 MiB (3,145,728 B) encodes to 4 MiB in Base64 and must use upload session.
    fs.writeFileSync(bigFile, Buffer.alloc(3 * 1024 * 1024, 0x41));

    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        ({
          ok: true,
          status: 201,
          body: { cancel },
        }) as unknown as Response
    );
    const { service, calls } = makeMockService({ uploadDir });
    const ok = await service.sendEmailWithFileAttachment(
      bigFile,
      ['dest@example.test'],
      'Large',
      'Body'
    );
    expect(ok.success).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/attachments/createUploadSession'))).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/attachments'))).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][1]?.redirect).toBe('error');
    expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)?.path).toBe('/users/sender@example.test/messages/AAMkImmutableDraft1/send');

    const unsafeUrls = [
      'https://evil.example/upload',
      'https://attacker.blob.core.windows.net/upload',
      'https://outlook.office.com:8443/upload',
      'https://.office.com/upload',
      'https://a..office.com/upload',
    ];
    for (const badUrl of unsafeUrls) {
      fetchSpy.mockClear();
      const untrusted = makeMockService({ uploadDir, uploadSessionUrl: badUrl });
      const blocked = await untrusted.service.sendEmailWithFileAttachment(
        bigFile,
        ['dest@example.test'],
        'Large',
        'Body'
      );
      expect(blocked.success).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(untrusted.calls.some((c) => c.method === 'delete')).toBe(true);
      expect(untrusted.calls.some((c) => c.path.endsWith('/send'))).toBe(false);
    }
  });
});
