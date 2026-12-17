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
  method: 'post' | 'delete';
  path: string;
  headers: Record<string, string>;
  payload?: any;
}

function makeMockService(options: {
  uploadDir: string;
  draftResponse?: unknown;
  failAttachmentIndex?: number;
  sendError?: unknown;
  uploadSessionUrl?: string;
}) {
  const calls: RecordedCall[] = [];
  let attachmentPosts = 0;

  const client = {
    api: (apiPath: string) => {
      const headers: Record<string, string> = {};
      const req = {
        header(key: string, value: string) {
          headers[key] = value;
          return req;
        },
        post: async (payload: unknown) => {
          calls.push({ method: 'post', path: apiPath, headers: { ...headers }, payload });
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

  it('sendEmail deletes orphan draft on definite 403 rejection on /send and never retries', async () => {
    const err = Object.assign(new Error('ErrorAccessDenied'), { statusCode: 403 });
    const { service, calls } = makeMockService({ uploadDir, sendError: err });

    await expect(service.sendEmail(['dest@example.test'], 'Assunto', 'Body')).rejects.toThrow(
      'ErrorAccessDenied'
    );
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['post', '/users/sender@example.test/messages'],
      ['post', '/users/sender@example.test/messages/AAMkImmutableDraft1/send'],
      ['delete', '/users/sender@example.test/messages/AAMkImmutableDraft1'],
    ]);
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

  it('rejects fail-closed before calling Graph if 2nd file violates pathGuard, is symlink, missing, or duplicate', async () => {
    const valid = path.join(uploadDir, 'ok.pdf');
    const outside = path.join(outsideDir, 'secret.txt');
    const symlink = path.join(uploadDir, 'link.pdf');
    const secretName = path.join(uploadDir, '.env');
    fs.writeFileSync(valid, 'OK');
    fs.writeFileSync(outside, 'OUTSIDE');
    fs.writeFileSync(secretName, 'KEY=1');
    fs.symlinkSync(outside, symlink);

    const { service, calls } = makeMockService({ uploadDir });
    const badSecondFiles = [
      outside,
      symlink,
      secretName,
      path.join(uploadDir, 'missing.pdf'),
      path.join(uploadDir, '.', 'ok.pdf'),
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

  it('uses createUploadSession for files >3MB and rejects untrusted uploadUrl fail-closed', async () => {
    const bigFile = path.join(uploadDir, 'large.pdf');
    const size = MAX_INLINE_ATTACHMENT_BYTES + 64;
    fs.writeFileSync(bigFile, Buffer.alloc(size, 0x41));

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 201 }));
    const { service, calls } = makeMockService({ uploadDir });
    const ok = await service.sendEmailWithFileAttachment(
      bigFile,
      ['dest@example.test'],
      'Large',
      'Body'
    );
    expect(ok.success).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/attachments/createUploadSession'))).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)?.path).toBe('/users/sender@example.test/messages/AAMkImmutableDraft1/send');

    fetchSpy.mockClear();
    const untrusted = makeMockService({
      uploadDir,
      uploadSessionUrl: 'https://evil.example/upload',
    });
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
  });
});
