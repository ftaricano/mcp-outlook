import {
  Client,
  RetryHandlerOptions,
  RedirectHandlerOptions,
} from '@microsoft/microsoft-graph-client';
import { GraphAuthProvider } from '../auth/graphAuth.js';
import { Message } from '@microsoft/microsoft-graph-types';
import {
  emailTemplateEngine,
  EmailTemplateOptions,
  EmailContent,
} from '../templates/emailTemplates.js';
import { FileManager, MAX_FILE_ATTACHMENT_BYTES } from './fileManager.js';
import { CacheManager } from './cacheManager.js';
import { GraphOptimizer } from './graphOptimizer.js';
import { ParallelProcessor } from './parallelProcessor.js';
import { PathGuard } from '../security/pathGuard.js';
import {
  BccNotAllowedError,
  RecipientNotAllowedError,
  SenderPolicy,
} from '../security/senderPolicy.js';

/**
 * Same marker as `DRAFT_RECIPIENT_POLICY_CAPABILITY`, as its own literal next to
 * the code that enforces it: a mixed build (new senderPolicy, old emailService)
 * lacks this one, so it is not reported — nor accepted by a pinned launcher —
 * as supported.
 */
export const DRAFT_RECIPIENT_POLICY_ENFORCED = 'draft-recipient-policy-v1';
import {
  buildSenderContainsFilter,
  buildSenderExactFilter,
  escapeODataString,
  encodeGraphSegment,
} from './odataFilters.js';
import {
  collectGraphPages,
  GraphPaginationResult,
  validateGraphNextLink,
} from './graphPagination.js';
import { bodyFragment, HIDES_HISTORY, prependToReplyBody } from '../utils/replyDraftBody.js';
import { ReliableSearchResult, runReliableTextSearch, SearchStatus } from './reliableSearch.js';
import { SavedSearchStore } from './savedSearchStore.js';

export interface EmailListOptions {
  maxResults?: number;
  filter?: string;
  search?: string;
  folder?: string;
}

export interface GetEmailByIdOptions {
  includeInternetMessageHeaders?: boolean;
}

export interface AdvancedSearchOptions {
  query?: string;
  sender?: string;
  subject?: string;
  dateFrom?: string;
  dateTo?: string;
  hasAttachments?: boolean;
  isRead?: boolean;
  folder?: string;
  maxResults?: number;
  maxPages?: number;
  scanLimit?: number;
  includeFullContent?: boolean;
  includeAttachmentNames?: boolean;
  sortBy?: string;
  sortOrder?: string;
}

export interface EmailAttachment {
  name: string;
  contentType: string;
  content: string; // Base64 encoded content
  size?: number;
}

export interface EnhancedEmailOptions {
  useTemplate?: boolean;
  templateOptions?: EmailTemplateOptions;
  emailContent?: {
    title?: string;
    signature?: string;
  };
}

export interface EmailServiceOptions {
  targetUserEmail?: string;
  preloadCache?: boolean;
  ensureDownloadDirectory?: boolean;
  senderPolicy?: SenderPolicy;
}

export interface EmailSummaryData {
  id: string;
  subject: string;
  from: string;
  date: string;
  body: string;
  attachments?: string[];
}

/** The reply draft exists in the mailbox, but the new text did not get into it. */
export class ReplyDraftIncompleteError extends Error {
  constructor(
    readonly draftId: string,
    reason: string
  ) {
    super(
      `Rascunho de resposta criado SEM o texto novo (id ${draftId}). ` +
        `Confira a pasta Rascunhos antes de tentar de novo. Causa: ${reason}`
    );
    this.name = 'ReplyDraftIncompleteError';
  }
}

/**
 * A reply draft refused by the draft recipient policy could not be removed (or
 * could not be confirmed as the draft this call created), so it may still be
 * in the mailbox. Carries the id so the operator can find and delete it.
 */
export class ReplyDraftCleanupError extends Error {
  constructor(
    readonly draftId: string,
    reason: string
  ) {
    super(
      `Rascunho de resposta não aprovado pela política de destinatários e NÃO removido (id ${draftId}). ` +
        `Apague-o na pasta Rascunhos antes de qualquer envio. Causa: ${reason}`
    );
    this.name = 'ReplyDraftCleanupError';
  }
}

/**
 * The draft recipient policy could not confirm that the item Graph returned is
 * a new draft created by this call — it may be the original message, or an
 * item that was already sent. Nothing was deleted, and the operator must NOT
 * delete it blindly either.
 */
export class ReplyDraftNotConfirmedError extends Error {
  constructor(
    readonly itemId: string,
    reason: string
  ) {
    super(
      `Rascunho de resposta não confirmado; nada foi apagado (item ${itemId}). ` +
        `Não apague esse item sem conferir: pode ser a mensagem original ou um item já enviado. ` +
        `Causa: ${reason}`
    );
    this.name = 'ReplyDraftNotConfirmedError';
  }
}

/** Refused before Graph is called, so no draft is left behind. */
export class ReplyDraftBodyError extends Error {
  constructor() {
    super(
      'Corpo recusado: rascunho de resposta não aceita "<!--", "<style" nem "<script", ' +
        'que podem esconder o histórico citado. Remova o trecho (estilos vão no atributo style).'
    );
    this.name = 'ReplyDraftBodyError';
  }
}

type GraphRecipientEntry = {
  emailAddress?: { name?: string | null; address?: string | null } | null;
};

interface PreparedDraftAttachment {
  name: string;
  contentType: string;
  buffer: Buffer;
  base64?: string;
}

// 3 MB decimal keeps Base64 (4,000,000 B) + JSON envelope below Graph's 4 MiB request cap.
export const MAX_INLINE_ATTACHMENT_BYTES = 3_000_000;
export const MAX_SEND_FILE_ATTACHMENTS = 10;
export const MAX_TOTAL_FILE_ATTACHMENTS_BYTES = 25 * 1024 * 1024; // 25MB aggregate limit
// Graph upload sessions require chunk sizes to be a multiple of 320 KiB and <= 4 MiB.
const UPLOAD_SESSION_CHUNK_BYTES = 9 * 320 * 1024;
const UPLOAD_SESSION_CHUNK_TIMEOUT_MS = 60_000;
const ALLOWED_UPLOAD_HOST_SUFFIXES = [
  '.office.com',
  '.office365.com',
  '.microsoft.com',
  '.microsoftonline.com',
];

function validateUploadSessionUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('o Graph não devolveu uploadUrl para a sessão de anexo');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('uploadUrl de anexo inválida');
  }
  const host = parsed.hostname.toLowerCase();
  const hasEmptyLabel = host.startsWith('.') || host.endsWith('.') || host.includes('..');
  const allowedHost =
    !hasEmptyLabel &&
    ALLOWED_UPLOAD_HOST_SUFFIXES.some(
      (suffix) => host.length > suffix.length && host.endsWith(suffix)
    );
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username ||
    parsed.password ||
    !allowedHost
  ) {
    throw new Error('uploadUrl de anexo fora dos domínios Microsoft permitidos');
  }
  return parsed.toString();
}

function isDefinitePreSendRejection(error: unknown): boolean {
  const err = error as { statusCode?: unknown; status?: unknown };
  const status = typeof err?.statusCode === 'number' ? err.statusCode : err?.status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 404 &&
    status !== 408 &&
    status !== 429
  );
}

function mergeCcRecipients(
  existing: readonly GraphRecipientEntry[],
  requested: readonly string[]
): GraphRecipientEntry[] {
  const merged: GraphRecipientEntry[] = [...existing];
  const seen = new Set<string>();
  for (const entry of existing) {
    const address = entry?.emailAddress?.address;
    if (typeof address === 'string' && address.trim()) {
      seen.add(address.trim().toLowerCase());
    }
  }
  for (const raw of requested) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push({ emailAddress: { address: trimmed } });
    }
  }
  return merged;
}

function extractRecipientAddressesForPolicy(entries: unknown): string[] {
  if (entries === undefined || entries === null) return [];
  if (!Array.isArray(entries)) {
    throw new Error('o Graph devolveu destinatários em formato inválido');
  }
  return entries.map((entry) => {
    const address = (entry as { emailAddress?: { address?: unknown } })?.emailAddress?.address;
    return typeof address === 'string' ? address : '';
  });
}

export class EmailService {
  private client: Client;
  private fileManager: FileManager;
  private cacheManager: CacheManager;
  private graphOptimizer: GraphOptimizer;
  private parallelProcessor: ParallelProcessor<any, any>;
  private savedSearchStore: SavedSearchStore;
  private readonly targetUserEmail?: string;
  private readonly senderPolicy: SenderPolicy;

  constructor(
    private authProvider: GraphAuthProvider,
    pathGuard: PathGuard,
    options: EmailServiceOptions = {}
  ) {
    this.client = authProvider.getGraphClient();
    this.fileManager = new FileManager(pathGuard, {
      ensureDownloadDirectory: options.ensureDownloadDirectory,
    });
    this.targetUserEmail = options.targetUserEmail ?? process.env.TARGET_USER_EMAIL;
    // Pinned at construction, like the mailbox itself: an outbound gate that
    // could be re-read per call would be a gate that a later env change moves.
    this.senderPolicy = options.senderPolicy ?? new SenderPolicy();

    // Initialize performance optimization systems
    this.cacheManager = new CacheManager({
      defaultTtl: 5 * 60 * 1000, // 5 minutes
      maxSize: 1000,
      enableStats: true,
    });

    this.graphOptimizer = new GraphOptimizer(
      this.client,
      this.cacheManager,
      {
        enableBatching: true,
        batchSize: 20,
        enableSelectiveFields: true,
        enableCompression: true,
      },
      this.targetUserEmail
    );
    this.savedSearchStore = new SavedSearchStore();

    this.parallelProcessor = new ParallelProcessor(
      async (data: any) => data, // Default identity function
      {
        maxConcurrency: 5,
        adaptiveConcurrency: true,
        priorityQueuing: true,
      }
    );

    if (options.preloadCache !== false) {
      this.initializeOptimizations();
    }
  }

  /**
   * Initialize performance optimizations
   */
  private async initializeOptimizations(): Promise<void> {
    try {
      // Preload common cache patterns after a short delay
      setTimeout(async () => {
        await this.cacheManager.preloadCommonPatterns(this);
      }, 2000);

      console.error('⚡ EmailService optimizations initialized');
    } catch (error) {
      console.warn('⚠️ Failed to initialize optimizations:', error);
    }
  }

  async listEmails(options: EmailListOptions = {}): Promise<Message[]> {
    const { maxResults = 10, filter, search, folder = 'inbox' } = options;

    try {
      // Use GraphOptimizer for optimized email fetching with caching
      const optimizedOptions = {
        folder,
        maxResults,
        search,
        filter,
        enableCache: true,
        select: this.graphOptimizer.getOptimalFields('list'),
        orderBy: search ? undefined : 'receivedDateTime desc', // OData compatibility
      };

      console.error(`📧 Listando emails otimizado: ${maxResults} resultados, pasta: ${folder}`);

      if (search || filter) {
        console.error(`🔍 Query: search="${search || 'none'}", filter="${filter || 'none'}"`);
      }

      const emails = await this.graphOptimizer.getOptimizedEmails(optimizedOptions);

      console.error(`✅ Encontrados ${emails.length} emails (com cache/otimização)`);
      return emails;
    } catch (error) {
      console.error('❌ Erro ao listar emails otimizado:', error);

      // Fallback to original implementation if optimization fails
      console.error('🔄 Fallback para implementação original...');

      try {
        const userEmail = this.targetUserEmail || 'me';
        const apiEndpoint =
          userEmail === 'me'
            ? `/me/mailFolders/${encodeGraphSegment(folder)}/messages`
            : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folder)}/messages`;

        const queryParams: string[] = [
          `$top=${Math.min(maxResults, 100)}`,
          `$select=id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview,body`,
        ];

        if (!search) {
          queryParams.push(`$orderby=receivedDateTime desc`);
        }

        if (filter) {
          queryParams.push(`$filter=${encodeURIComponent(filter)}`);
        }

        if (search) {
          const cleanSearch = search.replace(/['"]/g, '');
          queryParams.push(`$search="${encodeURIComponent(cleanSearch)}"`);
        }

        const queryString = queryParams.join('&');
        const fullEndpoint = `${apiEndpoint}?${queryString}`;

        const response = await this.client.api(fullEndpoint).get();

        console.error(`✅ Fallback concluído: ${response.value?.length || 0} emails`);
        return response.value || [];
      } catch (fallbackError) {
        const errorMessage =
          fallbackError instanceof Error ? fallbackError.message : 'Erro desconhecido';

        if (errorMessage.includes('$orderBy') && errorMessage.includes('$search')) {
          throw new Error(
            `Erro de compatibilidade OData corrigido. Tente novamente - o $orderBy foi removido ao usar $search.`
          );
        }

        if (errorMessage.includes('$search')) {
          throw new Error(
            `Erro de busca: ${errorMessage}. Verifique o termo de busca e tente novamente.`
          );
        }

        if (errorMessage.includes('$filter')) {
          throw new Error(`Erro de filtro: ${errorMessage}. Verifique a sintaxe do filtro OData.`);
        }

        throw new Error(`Falha ao listar emails: ${errorMessage}`);
      }
    }
  }

  async listOrgUsers(
    options: { limit?: number; search?: string } = {}
  ): Promise<
    Array<{ id: string; displayName?: string; userPrincipalName?: string; mail?: string }>
  > {
    const { limit = 10, search } = options;
    let req = this.client
      .api('/users')
      .top(Math.min(limit, 100))
      .select('id,displayName,userPrincipalName,mail');
    if (search) {
      req = req.filter(
        `startswith(displayName,'${search.replace(/'/g, "''")}') or startswith(userPrincipalName,'${search.replace(/'/g, "''")}')`
      );
    }
    const response = await req.get();
    return response.value ?? [];
  }

  async getEmailById(emailId: string, options: GetEmailByIdOptions = {}): Promise<Message> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}`;

      const selectFields =
        options.includeInternetMessageHeaders === true
          ? 'id,subject,from,receivedDateTime,isRead,hasAttachments,body,attachments,internetMessageHeaders'
          : 'id,subject,from,receivedDateTime,isRead,hasAttachments,body,attachments';

      const email = await this.client.api(apiPath).select(selectFields).get();

      return email;
    } catch (error) {
      console.error(`Erro ao obter email ${emailId}:`, error);
      throw new Error(
        `Falha ao obter email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  async searchEmails(query: string, maxResults: number = 10): Promise<Message[]> {
    return this.listEmails({
      search: query,
      maxResults,
    });
  }

  async getUnreadEmails(maxResults: number = 10): Promise<Message[]> {
    return this.listEmails({
      filter: 'isRead eq false',
      maxResults,
    });
  }

  async getEmailsFromSender(senderEmail: string, maxResults: number = 10): Promise<Message[]> {
    return this.listEmails({
      filter: buildSenderExactFilter(senderEmail),
      maxResults,
    });
  }

  async getEmailsFromToday(): Promise<Message[]> {
    const today = new Date().toISOString().split('T')[0];
    return this.listEmails({
      filter: `receivedDateTime ge ${today}T00:00:00Z`,
      maxResults: 50,
    });
  }

  async getEmailsByDateRange(
    startDate: string,
    endDate: string,
    maxResults: number = 50
  ): Promise<Message[]> {
    return this.listEmails({
      filter: `receivedDateTime ge ${startDate}T00:00:00Z and receivedDateTime le ${endDate}T23:59:59Z`,
      maxResults,
    });
  }

  extractEmailContent(email: Message): EmailSummaryData {
    const bodyContent = email.body?.content || '';

    // Remove HTML tags para obter texto puro
    const plainTextBody = bodyContent
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Extrair informações de anexos se existirem
    const attachments = email.attachments?.map((att: any) => att.name).filter(Boolean) || [];

    return {
      id: email.id || '',
      subject: email.subject || 'Sem assunto',
      from: email.from?.emailAddress?.address || 'Remetente desconhecido',
      date: email.receivedDateTime || '',
      body: plainTextBody,
      attachments: attachments.length > 0 ? attachments : undefined,
    };
  }

  async validateConnection(): Promise<boolean> {
    try {
      const userEmail = this.targetUserEmail;

      if (!userEmail) {
        console.error('TARGET_USER_EMAIL não configurado no .env');
        return false;
      }

      // Usar endpoint específico do usuário ao invés de /me
      // /me só funciona com delegated authentication
      await this.client.api(`/users/${userEmail}`).select('id,mail').get();
      return true;
    } catch (error) {
      console.error('Erro ao validar conexão com Microsoft Graph:', error);
      return false;
    }
  }

  private async deleteDraftBestEffort(draftPath: string, label: string): Promise<void> {
    try {
      await this.client.api(draftPath).delete();
    } catch (cleanupError) {
      console.error(
        `Erro ao remover ${label}:`,
        cleanupError instanceof Error ? cleanupError.message : 'Erro desconhecido'
      );
    }
  }

  private async deleteDraftIfStillDraft(draftPath: string, label: string): Promise<void> {
    try {
      const state = await this.client.api(`${draftPath}?$select=isDraft`).get();
      if (state?.isDraft !== true) {
        return;
      }
    } catch {
      // Fail-closed: if we cannot prove the item is still a draft, never delete it
      // because under ImmutableId it may already have moved to Sent Items.
      return;
    }
    await this.deleteDraftBestEffort(draftPath, label);
  }

  /** Only call after senderPolicy has authorized mailbox and recipients. */
  private async dispatchDraftSend(draftPath: string, noRetry = false): Promise<void> {
    const request = this.client.api(`${draftPath}/send`);
    if (noRetry && typeof request.middlewareOptions === 'function') {
      request.middlewareOptions([
        new RetryHandlerOptions(undefined, 0),
        new RedirectHandlerOptions(0),
      ]);
    }
    await request.post({});
  }

  private async attachPreparedToDraft(
    draftPath: string,
    attachment: PreparedDraftAttachment
  ): Promise<void> {
    if (attachment.buffer.length <= MAX_INLINE_ATTACHMENT_BYTES) {
      await this.client.api(`${draftPath}/attachments`).post({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: attachment.name,
        contentType: attachment.contentType,
        contentBytes: attachment.base64 ?? attachment.buffer.toString('base64'),
      });
      return;
    }

    const session = await this.client.api(`${draftPath}/attachments/createUploadSession`).post({
      AttachmentItem: {
        attachmentType: 'file',
        name: attachment.name,
        size: attachment.buffer.length,
        contentType: attachment.contentType,
      },
    });
    const uploadUrl = validateUploadSessionUrl(session?.uploadUrl);
    const total = attachment.buffer.length;
    for (let start = 0; start < total; start += UPLOAD_SESSION_CHUNK_BYTES) {
      const end = Math.min(start + UPLOAD_SESSION_CHUNK_BYTES, total) - 1;
      const chunk = attachment.buffer.subarray(start, end + 1);
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(chunk.length),
          'Content-Range': `bytes ${start}-${end}/${total}`,
        },
        body: new Uint8Array(chunk),
        redirect: 'error',
        signal: AbortSignal.timeout(UPLOAD_SESSION_CHUNK_TIMEOUT_MS),
      });
      try {
        if (!res.ok) {
          throw new Error(`Upload session falhou no bloco ${start}-${end} (HTTP ${res.status})`);
        }
      } finally {
        await res.body?.cancel().catch(() => undefined);
      }
    }
  }

  private buildNewMessagePayload(
    to: string[],
    subject: string,
    body: string,
    cc?: string[],
    bcc?: string[],
    enhancedOptions?: EnhancedEmailOptions,
    attachmentNames?: string[]
  ): Record<string, unknown> {
    let emailBody = body;

    if (enhancedOptions?.useTemplate) {
      console.error('🎨 Aplicando template HTML elegante...');
      const emailContent: EmailContent = {
        title: enhancedOptions.emailContent?.title,
        body,
        signature: enhancedOptions.emailContent?.signature,
        attachmentList: attachmentNames,
      };
      emailBody = emailTemplateEngine.formatNewEmail(
        emailContent,
        enhancedOptions.templateOptions || {}
      );
      const validation = emailTemplateEngine.validateTemplate(emailBody);
      if (!validation.valid) {
        console.warn('⚠️  Template warnings:', validation.warnings.join(', '));
      } else {
        console.error('✅ Template validado com sucesso');
      }
    }

    return {
      subject,
      body: { contentType: 'HTML', content: emailBody },
      toRecipients: to.map((email) => ({ emailAddress: { address: email } })),
      ccRecipients: cc ? cc.map((email) => ({ emailAddress: { address: email } })) : [],
      bccRecipients: bcc ? bcc.map((email) => ({ emailAddress: { address: email } })) : [],
    };
  }

  /**
   * Stage a draft with ImmutableId, attach all payloads, and dispatch it.
   * Any attachment failure deletes the draft before throwing so no partial
   * email is sent and no orphan draft remains.
   */
  private async sendDraftWithAttachments(
    userEmail: string,
    draftPayload: Record<string, unknown>,
    attachments: PreparedDraftAttachment[]
  ): Promise<string> {
    const root = userEmail === 'me' ? '/me/messages' : `/users/${userEmail}/messages`;
    const baseRequest = this.client.api(root);
    const createRequest =
      typeof baseRequest.header === 'function'
        ? baseRequest.header('Prefer', 'IdType="ImmutableId"')
        : baseRequest;
    const draft = await createRequest.post(draftPayload);
    const draftId = typeof draft?.id === 'string' && draft.id.length > 0 ? draft.id : undefined;
    if (!draftId || draft.isDraft === false) {
      throw new Error('o Graph não devolveu um rascunho válido para envio');
    }

    const draftPath = `${root}/${encodeGraphSegment(draftId)}`;
    if (attachments.length > 0) {
      try {
        for (const attachment of attachments) {
          await this.attachPreparedToDraft(draftPath, attachment);
        }
      } catch (error) {
        await this.deleteDraftBestEffort(draftPath, 'rascunho com falha de anexo');
        throw error;
      }
    }

    try {
      await this.dispatchDraftSend(draftPath, true);
      return draftId;
    } catch (error) {
      // Only delete on definite 4xx pre-send rejection AND after confirming via
      // Graph that isDraft is still true (under ImmutableId, an already-sent
      // item in Sent Items shares the same id with isDraft === false).
      if (isDefinitePreSendRejection(error)) {
        await this.deleteDraftIfStillDraft(draftPath, 'rascunho rejeitado no envio');
      }
      throw error;
    }
  }

  // Funcionalidades de Envio de Email
  async sendEmail(
    to: string[],
    subject: string,
    body: string,
    cc?: string[],
    bcc?: string[],
    attachments?: EmailAttachment[],
    enhancedOptions?: EnhancedEmailOptions,
    transportOptions?: { noRetry?: boolean; directSend?: boolean }
  ): Promise<any> {
    // Outside the try on purpose: the catch below rewrites errors into attachment
    // and transport advice, which would disguise a refused sender as a transient
    // failure worth retrying.
    const userEmail = this.senderPolicy.resolveSendMailbox(this.targetUserEmail);
    this.senderPolicy.assertRecipients([to, cc, bcc]);

    try {
      const baseMessage = this.buildNewMessagePayload(
        to,
        subject,
        body,
        cc,
        bcc,
        enhancedOptions,
        attachments?.map((att) => att.name)
      );

      const preparedAttachments: PreparedDraftAttachment[] = [];
      if (attachments && attachments.length > 0) {
        console.error(`📎 Processando ${attachments.length} anexo(s) para Microsoft Graph...`);
        for (let i = 0; i < attachments.length; i++) {
          const attachment = attachments[i];
          const cleanBase64 = this.cleanBase64ForMSGraph(attachment.content);
          let buffer: Buffer;
          try {
            buffer = Buffer.from(cleanBase64, 'base64');
          } catch (error) {
            throw new Error(
              `Anexo "${attachment.name}" tem Base64 inválido: ${error instanceof Error ? error.message : 'formato incorreto'}`
            );
          }
          if (buffer.length > MAX_FILE_ATTACHMENT_BYTES) {
            throw new Error(
              `Anexo "${attachment.name}" muito grande: ${(buffer.length / (1024 * 1024)).toFixed(2)}MB. Limite: 15MB`
            );
          }
          preparedAttachments.push({
            name: attachment.name,
            contentType: attachment.contentType,
            buffer,
            base64: cleanBase64,
          });
        }
      }

      if (transportOptions?.noRetry === true || transportOptions?.directSend === true) {
        const apiPath = userEmail === 'me' ? '/me/sendMail' : `/users/${userEmail}/sendMail`;
        const message: Record<string, unknown> = {
          message: {
            ...baseMessage,
            ...(preparedAttachments.length > 0
              ? {
                  attachments: preparedAttachments.map((att) => ({
                    '@odata.type': '#microsoft.graph.fileAttachment',
                    name: att.name,
                    contentType: att.contentType,
                    contentBytes: att.base64 ?? att.buffer.toString('base64'),
                  })),
                }
              : {}),
          },
        };
        console.error('📧 Enviando email...');
        const request = this.client.api(apiPath);
        if (transportOptions?.noRetry === true) {
          request.middlewareOptions([
            new RetryHandlerOptions(undefined, 0),
            new RedirectHandlerOptions(0),
          ]);
        }
        const response = await request.post(message);
        console.error('✅ Email enviado com sucesso');
        return {
          success: true,
          messageId: response?.id,
          attachmentsCount: preparedAttachments.length,
        };
      }

      console.error('📧 Enviando email via rascunho...');
      const draftId = await this.sendDraftWithAttachments(
        userEmail,
        baseMessage,
        preparedAttachments
      );
      console.error('✅ Email enviado com sucesso');

      return {
        success: true,
        messageId: draftId,
        attachmentsCount: preparedAttachments.length,
      };
    } catch (error) {
      console.error('❌ Erro ao enviar email:', error);

      const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';

      // Detectar erros específicos de anexo
      const lowerErrorMsg = errorMsg.toLowerCase();

      if (lowerErrorMsg.includes('edm.binary') || lowerErrorMsg.includes('cannot convert')) {
        throw new Error(
          `❌ Erro de formato Base64: ${errorMsg}\n\n🔧 Este erro foi corrigido! Tente novamente:\n- O Base64 agora é limpo automaticamente\n- Caracteres inválidos são removidos\n- Padding é corrigido automaticamente\n- Teste com: node attachment-debug-test.js <arquivo>`
        );
      }

      if (
        lowerErrorMsg.includes('attachment') ||
        lowerErrorMsg.includes('content') ||
        lowerErrorMsg.includes('base64') ||
        lowerErrorMsg.includes('size') ||
        lowerErrorMsg.includes('malformed')
      ) {
        throw new Error(
          `Erro de anexo: ${errorMsg}\n\n🔧 Dicas:\n- Verifique se o arquivo não está corrompido\n- Use tamanho menor que 15MB\n- Para boletos PDF use contentType 'application/pdf'\n- Teste com: node attachment-debug-test.js <arquivo>`
        );
      }

      throw new Error(`Falha ao enviar email: ${errorMsg}`);
    }
  }

  /**
   * Create a draft message in the mailbox without sending it.
   *
   * Requires only `Mail.ReadWrite` (not `Mail.Send`) — useful when the tenant
   * policy restricts the app-only sendMail scope but still allows message
   * creation. The draft lands in the user's Drafts folder and can be reviewed
   * or sent manually from Outlook.
   *
   * Accepts the same payload shape as `sendEmail` (recipients, body, CC/BCC,
   * attachments, HTML template options) and returns the created draft's id so
   * callers can chain follow-up operations (update, attach, send).
   */
  async createDraft(
    to: string[],
    subject: string,
    body: string,
    cc?: string[],
    bcc?: string[],
    attachments?: EmailAttachment[],
    enhancedOptions?: EnhancedEmailOptions
  ): Promise<{
    success: boolean;
    draftId: string;
    webLink?: string;
    attachmentsCount: number;
  }> {
    // Outside the try: the catch below rewrites errors, and a refusal must
    // reach the caller as a refusal, before Graph is ever called.
    this.senderPolicy.assertDraftRecipients(to, cc, bcc);
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath = userEmail === 'me' ? '/me/messages' : `/users/${userEmail}/messages`;

      let emailBody = body;
      if (enhancedOptions?.useTemplate) {
        console.error('🎨 Aplicando template HTML ao rascunho...');
        const emailContent: EmailContent = {
          title: enhancedOptions.emailContent?.title,
          body,
          signature: enhancedOptions.emailContent?.signature,
          attachmentList: attachments?.map((att) => att.name),
        };
        emailBody = emailTemplateEngine.formatNewEmail(
          emailContent,
          enhancedOptions.templateOptions || {}
        );
      }

      const draft: any = {
        subject,
        body: { contentType: 'HTML', content: emailBody },
        toRecipients: to.map((email) => ({ emailAddress: { address: email } })),
        ccRecipients: cc ? cc.map((email) => ({ emailAddress: { address: email } })) : [],
        bccRecipients: bcc ? bcc.map((email) => ({ emailAddress: { address: email } })) : [],
      };

      if (attachments && attachments.length > 0) {
        console.error(`📎 Anexando ${attachments.length} arquivo(s) ao rascunho...`);
        draft.attachments = attachments.map((att) => {
          const clean = this.cleanBase64ForMSGraph(att.content);
          let size: number;
          try {
            size = Buffer.from(clean, 'base64').length;
          } catch (e) {
            throw new Error(
              `Anexo "${att.name}" tem Base64 inválido: ${e instanceof Error ? e.message : 'formato incorreto'}`
            );
          }
          if (size > 15 * 1024 * 1024) {
            throw new Error(
              `Anexo "${att.name}" muito grande: ${(size / 1024 / 1024).toFixed(2)}MB. Limite: 15MB`
            );
          }
          return {
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: att.name,
            contentType: att.contentType,
            contentBytes: clean,
          };
        });
      }

      console.error('📝 Criando rascunho no Microsoft Graph...');
      const response = await this.client.api(apiPath).post(draft);
      console.error(`✅ Rascunho criado (id len=${response?.id?.length ?? 0})`);

      return {
        success: true,
        draftId: response?.id,
        webLink: response?.webLink,
        attachmentsCount: attachments?.length ?? 0,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
      console.error('❌ Erro ao criar rascunho:', errorMsg);
      throw new Error(`Falha ao criar rascunho: ${errorMsg}`);
    }
  }

  private renderReplyDraftAddition(body: string, enhancedOptions?: EnhancedEmailOptions): string {
    return enhancedOptions?.useTemplate
      ? bodyFragment(
          emailTemplateEngine.formatNewEmail(
            {
              title: enhancedOptions.emailContent?.title,
              body,
              signature: enhancedOptions.emailContent?.signature,
            },
            enhancedOptions.templateOptions || {}
          )
        )
      : body;
  }

  private async createReplyDraftMessage(
    root: string,
    emailId: string,
    replyAll: boolean
  ): Promise<Message> {
    const action = replyAll ? 'createReplyAll' : 'createReply';
    return await this.client.api(`${root}/${encodeGraphSegment(emailId)}/${action}`).post({});
  }

  /**
   * Create a reply draft inside the original conversation. Never sends.
   *
   * Graph builds the draft (recipients, subject, quoted history) from an empty
   * `createReply` request. `comment`/`message.body` are not used: the docs do
   * not say the latter keeps the history, so the new text is PATCHed in above it.
   *
   * Like `createDraft`, this sits outside the sender and send-recipient gates.
   * The recipients come from the original message, so they are returned for
   * the caller to show before a person sends.
   *
   * When the draft recipient policy is on (`restrictsDrafts`), the recipients
   * Graph copied from the original message cannot be checked before the draft
   * exists. So the draft is read back and validated right after creation, and
   * a refused draft is deleted — only the id this call created — before the
   * error is thrown. If that delete fails, `ReplyDraftCleanupError` names the
   * id so it can be removed by hand.
   */
  async createReplyDraft(
    emailId: string,
    body: string,
    replyAll: boolean = false,
    enhancedOptions?: EnhancedEmailOptions
  ): Promise<{
    success: boolean;
    draftId: string;
    webLink?: string;
    conversationId?: string;
    to: string[];
    cc: string[];
  }> {
    // The template escapes the body; without it the text goes in as raw HTML.
    if (!enhancedOptions?.useTemplate && HIDES_HISTORY.test(body)) {
      throw new ReplyDraftBodyError();
    }

    const userEmail = this.targetUserEmail || 'me';
    const root = userEmail === 'me' ? '/me/messages' : `/users/${userEmail}/messages`;
    let draft: Message;
    try {
      draft = await this.createReplyDraftMessage(root, emailId, replyAll);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
      throw new Error(`Falha ao criar rascunho de resposta: ${errorMsg}`);
    }

    const draftId = draft?.id;
    if (!draftId) {
      throw new Error('Falha ao criar rascunho de resposta: o Graph não devolveu o id');
    }

    if (this.senderPolicy.restrictsDrafts) {
      await this.assertReplyDraftRecipients(root, emailId, draft, draftId);
    }

    try {
      // Only ever PATCH the draft this call created, never an existing message.
      if (draftId === emailId || draft.isDraft !== true) {
        throw new Error('o Graph não devolveu um rascunho novo');
      }
      const draftPath = `${root}/${encodeGraphSegment(draftId)}`;
      let history = draft.body;
      if (typeof history?.content !== 'string') {
        history = (await this.client.api(`${draftPath}?$select=body`).get())?.body;
      }
      // Without the history in hand, a PATCH would replace it.
      if (typeof history?.content !== 'string') {
        throw new Error('o Graph não devolveu o corpo do rascunho');
      }

      const addition = this.renderReplyDraftAddition(body, enhancedOptions);

      await this.client.api(draftPath).patch({
        body: {
          contentType: 'HTML',
          content: prependToReplyBody(
            { contentType: history.contentType, content: history.content },
            addition
          ),
        },
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
      throw new ReplyDraftIncompleteError(draftId, errorMsg);
    }

    const addresses = (recipients: Message['toRecipients']): string[] =>
      (recipients ?? []).flatMap((entry) => entry.emailAddress?.address ?? []);
    return {
      success: true,
      draftId,
      webLink: draft.webLink ?? undefined,
      conversationId: draft.conversationId ?? undefined,
      to: addresses(draft.toRecipients),
      cc: addresses(draft.ccRecipients),
    };
  }

  /**
   * Validate a freshly created reply draft against the draft recipient policy.
   * On refusal (or when the recipients cannot be read back), delete exactly the
   * draft this call created and rethrow; never delete anything that is not
   * provably that new draft.
   */
  private async assertReplyDraftRecipients(
    root: string,
    emailId: string,
    draft: Message,
    draftId: string
  ): Promise<void> {
    if (draftId === emailId || draft.isDraft !== true) {
      throw new ReplyDraftNotConfirmedError(
        draftId,
        'o Graph não devolveu um rascunho novo; os destinatários não foram validados'
      );
    }
    const draftPath = `${root}/${encodeGraphSegment(draftId)}`;
    try {
      const verified = await this.client
        .api(`${draftPath}?$select=id,isDraft,toRecipients,ccRecipients,bccRecipients`)
        .get();
      if (verified?.id === draftId && verified.isDraft === false) {
        // It stopped being a draft (someone sent it): deleting now would
        // remove a sent message.
        throw new ReplyDraftNotConfirmedError(
          draftId,
          'o item deixou de ser rascunho antes da validação'
        );
      }
      if (!verified || verified.id !== draftId || verified.isDraft !== true) {
        throw new Error('o Graph não confirmou o rascunho de resposta para validação');
      }
      // A list Graph did not return is unknown, not empty.
      if (
        ![verified.toRecipients, verified.ccRecipients, verified.bccRecipients].every(Array.isArray)
      ) {
        throw new Error('o Graph não devolveu todos os destinatários para validação');
      }
      this.senderPolicy.assertDraftRecipients(
        extractRecipientAddressesForPolicy(verified.toRecipients),
        extractRecipientAddressesForPolicy(verified.ccRecipients),
        extractRecipientAddressesForPolicy(verified.bccRecipients)
      );
    } catch (error) {
      if (error instanceof ReplyDraftNotConfirmedError) throw error;
      try {
        await this.client.api(draftPath).delete();
      } catch (cleanupError) {
        throw new ReplyDraftCleanupError(
          draftId,
          cleanupError instanceof Error ? cleanupError.message : 'Erro desconhecido'
        );
      }
      if (error instanceof RecipientNotAllowedError || error instanceof BccNotAllowedError) {
        throw error;
      }
      throw new Error(
        `Falha ao criar rascunho de resposta: rascunho removido sem validar os destinatários (${
          error instanceof Error ? error.message : 'Erro desconhecido'
        })`
      );
    }
  }

  private async replyToEmailValidated(
    userEmail: string,
    emailId: string,
    body: string,
    replyAll: boolean,
    enhancedOptions?: EnhancedEmailOptions,
    cc?: string[]
  ): Promise<{ success: true; messageId: string }> {
    const requestedCc = cc && cc.length > 0 ? cc : undefined;
    // Validate caller-supplied CC and body markup before touching Graph so
    // refused inputs never create a draft in the mailbox.
    if (requestedCc) {
      this.senderPolicy.assertRecipients([requestedCc]);
    }
    if (!enhancedOptions?.useTemplate && HIDES_HISTORY.test(body)) {
      throw new ReplyDraftBodyError();
    }
    encodeGraphSegment(emailId);

    const root = userEmail === 'me' ? '/me/messages' : `/users/${userEmail}/messages`;
    let draft: Message;
    try {
      draft = await this.createReplyDraftMessage(root, emailId, replyAll);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
      throw new Error(`Falha ao responder email: ${errorMsg}`);
    }

    const draftId = draft?.id;
    if (!draftId || draftId === emailId || draft.isDraft !== true) {
      throw new Error(
        'Falha ao responder email: o Graph não devolveu um rascunho novo para validação'
      );
    }

    const draftPath = `${root}/${encodeGraphSegment(draftId)}`;

    try {
      let history = draft.body;
      let existingCc = draft.ccRecipients;
      const needBody = typeof history?.content !== 'string';
      const needCc = Boolean(requestedCc && !Array.isArray(existingCc));
      if (needBody || needCc) {
        const selectFields = [needBody ? 'body' : null, needCc ? 'ccRecipients' : null]
          .filter(Boolean)
          .join(',');
        const fetched = await this.client.api(`${draftPath}?$select=${selectFields}`).get();
        if (needBody) history = fetched?.body;
        if (needCc) existingCc = fetched?.ccRecipients;
      }

      if (typeof history?.content !== 'string') {
        throw new Error('o Graph não devolveu o corpo do rascunho');
      }

      const patchPayload: Record<string, unknown> = {
        body: {
          contentType: 'HTML',
          content: prependToReplyBody(
            { contentType: history.contentType, content: history.content },
            this.renderReplyDraftAddition(body, enhancedOptions)
          ),
        },
      };

      if (requestedCc) {
        if (existingCc !== undefined && existingCc !== null && !Array.isArray(existingCc)) {
          throw new Error('o Graph devolveu ccRecipients em formato inválido');
        }
        patchPayload.ccRecipients = mergeCcRecipients(existingCc ?? [], requestedCc);
      }

      await this.client.api(draftPath).patch(patchPayload);

      // Always read the draft back from Graph right before sending so the
      // policy evaluates the exact recipient lists Graph will deliver to.
      const verifiedDraft = await this.client
        .api(`${draftPath}?$select=id,isDraft,toRecipients,ccRecipients,bccRecipients`)
        .get();

      if (!verifiedDraft || verifiedDraft.id !== draftId || verifiedDraft.isDraft !== true) {
        throw new Error('o Graph não confirmou o rascunho de resposta antes do envio');
      }

      const toAddresses = extractRecipientAddressesForPolicy(verifiedDraft.toRecipients);
      const ccAddresses = extractRecipientAddressesForPolicy(verifiedDraft.ccRecipients);
      const bccAddresses = extractRecipientAddressesForPolicy(verifiedDraft.bccRecipients);

      this.senderPolicy.assertRecipients([toAddresses, ccAddresses, bccAddresses]);
    } catch (error) {
      await this.deleteDraftBestEffort(draftPath, 'rascunho de resposta rejeitado');
      if (error instanceof RecipientNotAllowedError) {
        throw error;
      }
      throw new Error(
        `Falha ao responder email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }

    try {
      await this.dispatchDraftSend(draftPath);
      return { success: true, messageId: draftId };
    } catch (error) {
      console.error('Erro ao responder email:', error);
      throw new Error(
        `Falha ao responder email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  async replyToEmail(
    emailId: string,
    body: string,
    replyAll: boolean = false,
    enhancedOptions?: EnhancedEmailOptions,
    cc?: string[]
  ): Promise<any> {
    // See sendEmail: the gate must not be reachable through the catch below.
    const userEmail = this.senderPolicy.assertReplyMailbox(this.targetUserEmail);
    // When a recipient allowlist is configured, stage a reply draft in the
    // original conversation, read back every resolved recipient, and send that
    // exact draft only if all of to/cc/bcc pass the allowlist.
    if (this.senderPolicy.restrictsRecipients) {
      return this.replyToEmailValidated(userEmail, emailId, body, replyAll, enhancedOptions, cc);
    }

    try {
      const action = replyAll ? 'replyAll' : 'reply';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}/${action}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/${action}`;

      // Preparar conteúdo da resposta com template se solicitado
      let replyBody = body;

      if (enhancedOptions?.useTemplate) {
        console.error('🎨 Aplicando template HTML para resposta...');

        try {
          // Buscar email original para incluir no template
          const originalEmail = await this.getEmailById(emailId);

          const replyContent: EmailContent = {
            title: enhancedOptions.emailContent?.title,
            body: body,
            signature: enhancedOptions.emailContent?.signature,
          };

          const originalContent: EmailContent = {
            body: originalEmail.body?.content || '',
            metadata: {
              sender: originalEmail.from?.emailAddress?.address || undefined,
              date: originalEmail.receivedDateTime || undefined,
              originalSubject: originalEmail.subject || undefined,
            },
            attachmentList: originalEmail.attachments?.map((att: any) => att.name).filter(Boolean),
          };

          replyBody = emailTemplateEngine.formatReplyEmail(
            replyContent,
            originalContent,
            enhancedOptions.templateOptions || {}
          );

          console.error('✅ Template de resposta aplicado com sucesso');
        } catch (templateError) {
          console.warn('⚠️  Erro ao aplicar template, usando formato simples:', templateError);
          replyBody = emailTemplateEngine.formatSimpleEmail(body);
        }
      }

      const replyMessage: {
        message: {
          body: { contentType: string; content: string };
          ccRecipients?: Array<{ emailAddress: { address: string } }>;
        };
      } = {
        message: {
          body: {
            contentType: 'HTML',
            content: replyBody,
          },
          ...(cc && cc.length > 0
            ? { ccRecipients: cc.map((address) => ({ emailAddress: { address } })) }
            : {}),
        },
      };

      const response = await this.client.api(apiPath).post(replyMessage);
      return { success: true, messageId: response?.id };
    } catch (error) {
      console.error('Erro ao responder email:', error);
      throw new Error(
        `Falha ao responder email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  // Funcionalidades de Gestão de Status
  async markAsRead(emailId: string): Promise<boolean> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}`;

      await this.client.api(apiPath).patch({ isRead: true });
      return true;
    } catch (error) {
      console.error('Erro ao marcar como lido:', error);
      throw new Error(
        `Falha ao marcar como lido: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  async markAsUnread(emailId: string): Promise<boolean> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}`;

      await this.client.api(apiPath).patch({ isRead: false });
      return true;
    } catch (error) {
      console.error('Erro ao marcar como não lido:', error);
      throw new Error(
        `Falha ao marcar como não lido: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  async deleteEmail(emailId: string): Promise<boolean> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}`;

      await this.client.api(apiPath).delete();
      return true;
    } catch (error) {
      console.error('Erro ao deletar email:', error);
      throw new Error(
        `Falha ao deletar email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  // Funcionalidades de Anexos
  async listAttachments(emailId: string): Promise<any[]> {
    const result = await this.listAttachmentsDetailed(emailId);
    return result.items;
  }

  async listAttachmentsDetailed(
    emailId: string,
    options: { maxItems?: number; maxPages?: number; metadataOnly?: boolean } = {}
  ): Promise<{ items: any[]; pagesScanned: number; truncated: boolean }> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}/attachments`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/attachments`;

      const request = this.client.api(apiPath);
      const firstPage = options.metadataOnly
        ? await request
            .select('id,name,contentType,size,isInline')
            .top(Math.min(Math.max(options.maxItems ?? 1_000, 1), 100))
            .get()
        : await request.get();
      const pagination = await collectGraphPages({
        firstPage,
        fetchNext: (nextLink) => this.client.api(validateGraphNextLink(nextLink)).get(),
        maxItems: options.maxItems ?? 1_000,
        maxPages: options.maxPages ?? 20,
      });

      return {
        items: pagination.items.map((attachment: any) => ({
          id: attachment.id,
          name: attachment.name,
          contentType: attachment.contentType,
          size: attachment.size,
          isInline: attachment.isInline,
          attachmentType: attachment['@odata.type'],
        })),
        pagesScanned: pagination.pagesScanned,
        truncated: pagination.truncated,
      };
    } catch (error) {
      console.error('Erro ao listar anexos:', error);
      throw new Error(
        `Falha ao listar anexos: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  async downloadAttachment(
    emailId: string,
    attachmentId: string
  ): Promise<{
    name: string;
    contentType: string;
    content: string;
    attachmentType?: string;
    size?: number;
  }> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiPath =
        userEmail === 'me'
          ? `/me/messages/${encodeGraphSegment(emailId)}/attachments/${encodeGraphSegment(attachmentId)}`
          : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/attachments/${encodeGraphSegment(attachmentId)}`;

      console.error(`📥 Baixando anexo...`);

      // Obter informações completas do anexo incluindo conteúdo
      const attachment = await this.client.api(apiPath).get();
      const attachmentType = attachment['@odata.type'];

      console.error(`   Nome: ${attachment.name}`);
      console.error(`   Tipo: ${attachment.contentType}`);
      console.error(`   Tamanho reportado: ${attachment.size} bytes`);

      let content = '';
      let actualSize = 0;

      // Tratar diferentes tipos de anexo
      if (attachmentType === '#microsoft.graph.fileAttachment') {
        // FileAttachment - conteúdo em contentBytes (já em Base64)
        content = attachment.contentBytes || '';

        if (!content) {
          console.warn('⚠️  contentBytes vazio, tentando método alternativo...');

          // Tentar buscar com $value (retorna o conteúdo bruto)
          try {
            const rawContent = await this.client.api(`${apiPath}/$value`).get();

            // O $value retorna o conteúdo binário, precisamos converter para Base64
            if (rawContent instanceof ArrayBuffer) {
              const uint8Array = new Uint8Array(rawContent);
              content = Buffer.from(uint8Array).toString('base64');
            } else if (rawContent instanceof Uint8Array) {
              content = Buffer.from(rawContent).toString('base64');
            } else if (typeof rawContent === 'string') {
              // Se já for string, assumir que está em Base64
              content = rawContent;
            } else if (Buffer.isBuffer(rawContent)) {
              content = rawContent.toString('base64');
            } else {
              console.error('Tipo de conteúdo desconhecido:', typeof rawContent);
              throw new Error('Formato de conteúdo não reconhecido');
            }
          } catch (valueError) {
            console.error('Erro ao obter conteúdo via /$value:', valueError);
            throw valueError;
          }
        }

        // Validar e limpar o Base64
        if (content) {
          // Remover espaços, quebras de linha e caracteres invisíveis
          const originalLength = content.length;
          content = content.replace(/[\s\r\n\t]+/g, '');

          if (originalLength !== content.length) {
            console.error(`   🧹 Limpeza: removidos ${originalLength - content.length} caracteres`);
          }

          // Corrigir padding se necessário
          const remainder = content.length % 4;
          if (remainder !== 0) {
            const paddingNeeded = 4 - remainder;
            content += '='.repeat(paddingNeeded);
            console.error(`   🔧 Padding corrigido: adicionados ${paddingNeeded} caracteres`);
          }

          // Verificar se é Base64 válido e obter tamanho real
          try {
            const testBuffer = Buffer.from(content, 'base64');
            actualSize = testBuffer.length;
            console.error(`   ✅ Base64 válido: ${(actualSize / 1024).toFixed(2)}KB decodificado`);

            // Verificar discrepância com tamanho reportado
            if (attachment.size && Math.abs(actualSize - attachment.size) > 1000) {
              console.warn(
                `   ⚠️  Discrepância de tamanho: reportado ${attachment.size} bytes, real ${actualSize} bytes`
              );

              // Se o arquivo está significativamente menor, pode estar truncado
              if (actualSize < attachment.size * 0.9) {
                console.warn(
                  `   ⚠️  Possível truncamento: apenas ${((actualSize / attachment.size) * 100).toFixed(1)}% do arquivo`
                );
              }
            }
          } catch (b64Error) {
            const errorMessage = b64Error instanceof Error ? b64Error.message : 'Erro desconhecido';
            console.error('   ❌ Base64 inválido:', errorMessage);
            throw new Error(`Conteúdo do anexo não é Base64 válido: ${errorMessage}`);
          }
        }
      } else if (attachmentType === '#microsoft.graph.itemAttachment') {
        // ItemAttachment - email anexado
        console.error('   📧 ItemAttachment detectado (email anexado)');
        content = attachment.item
          ? Buffer.from(JSON.stringify(attachment.item)).toString('base64')
          : '';
        if (content) {
          actualSize = Buffer.from(content, 'base64').length;
        }
      } else if (attachmentType === '#microsoft.graph.referenceAttachment') {
        // ReferenceAttachment - link para arquivo na nuvem
        console.warn(
          '   ⚠️  ReferenceAttachment (link para nuvem) - não pode ser baixado diretamente'
        );
        throw new Error(
          'Anexos de referência (links para arquivos na nuvem) não podem ser baixados diretamente. Use o link: ' +
            (attachment.sourceUrl || 'não disponível')
        );
      } else {
        // Tipo desconhecido - tentar contentBytes como fallback
        console.warn(`   ⚠️  Tipo desconhecido: ${attachmentType}, tentando contentBytes...`);
        content = attachment.contentBytes || '';
        if (content) {
          actualSize = Buffer.from(content, 'base64').length;
        }
      }

      if (!content) {
        throw new Error('Conteúdo do anexo não encontrado ou está vazio');
      }

      console.error(`   📦 Download concluído: ${content.length} caracteres Base64`);

      return {
        name: attachment.name || 'anexo_sem_nome',
        contentType: attachment.contentType || 'application/octet-stream',
        content: content,
        attachmentType: attachmentType,
        size: actualSize,
      };
    } catch (error) {
      console.error('❌ Erro ao baixar anexo:', error);
      throw new Error(
        `Falha ao baixar anexo: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  /**
   * Valida e prepara Base64 para Microsoft Graph API
   * Garante que o Base64 seja válido e esteja no formato correto para Microsoft Graph
   */
  private cleanBase64ForMSGraph(base64Content: string): string {
    const originalSize = base64Content.length;
    console.error(`   📏 Base64 original: ${originalSize} caracteres`);

    // 1. Remover prefixo data: URI se presente
    let cleanContent = base64Content;
    const dataUriMatch = base64Content.match(/^data:[^;]+;base64,(.*)$/);
    if (dataUriMatch) {
      cleanContent = dataUriMatch[1];
      console.error(`   🔧 Removido prefixo data: URI - agora: ${cleanContent.length} caracteres`);
    }

    // 2. Remover espaços em branco, quebras de linha e caracteres invisíveis
    cleanContent = cleanContent.replace(/[\s\r\n\t]+/g, '');

    // 3. Remover caracteres não-Base64 que possam ter sido introduzidos
    cleanContent = cleanContent.replace(/[^A-Za-z0-9+/=]/g, '');

    const afterCleanSize = cleanContent.length;
    console.error(`   🧹 Após limpeza: ${afterCleanSize} caracteres`);

    // 4. Corrigir padding se necessário
    const remainder = cleanContent.length % 4;
    if (remainder !== 0) {
      const paddingNeeded = 4 - remainder;
      cleanContent += '='.repeat(paddingNeeded);
      console.error(`   🔧 Adicionado ${paddingNeeded} caractere(s) de padding`);
    }

    // 5. Validar que o Base64 é válido
    try {
      const testBuffer = Buffer.from(cleanContent, 'base64');
      const decodedSize = testBuffer.length;
      console.error(`   ✅ Base64 válido - arquivo de ${(decodedSize / 1024).toFixed(1)}KB`);

      return cleanContent;
    } catch (error) {
      throw new Error(
        `Base64 inválido mesmo após correções: ${error instanceof Error ? error.message : 'formato incorreto'}`
      );
    }
  }

  /**
   * Download otimizado de anexos grandes - salva diretamente no disco
   * Evita limitações de token do MCP retornando apenas metadados
   */
  async downloadAttachmentToFile(
    emailId: string,
    attachmentId: string,
    options: {
      targetDirectory?: string;
      filename?: string;
      overwrite?: boolean;
      validateIntegrity?: boolean;
      maxBytes?: number;
    } = {}
  ): Promise<{
    success: boolean;
    filename: string;
    filePath: string;
    relativePath: string;
    originalSize: number;
    savedSize: number;
    contentType: string;
    integrity: boolean;
    downloadTime: number;
    errorCode?: 'BYTE_BUDGET_EXCEEDED' | 'FILE_WRITE_FAILED' | 'DOWNLOAD_FAILED';
    error?: string;
  }> {
    const startTime = Date.now();

    try {
      console.error('🚀 Iniciando download otimizado...');
      console.error(`   Email ID: ${emailId.substring(0, 30)}...`);
      console.error(`   Attachment ID: ${attachmentId.substring(0, 30)}...`);

      // 1. Baixar anexo usando método existente
      const attachment = await this.downloadAttachment(emailId, attachmentId);

      console.error('📦 Anexo obtido via Graph API');
      console.error(`   Nome: ${attachment.name}`);
      console.error(`   Tipo: ${attachment.contentType}`);
      console.error(`   Tamanho: ${attachment.size || 0} bytes`);

      const decodedSize = Buffer.byteLength(attachment.content, 'base64');
      if (options.maxBytes !== undefined && decodedSize > options.maxBytes) {
        return {
          success: false,
          filename: attachment.name,
          filePath: '',
          relativePath: '',
          originalSize: decodedSize,
          savedSize: 0,
          contentType: attachment.contentType,
          integrity: false,
          downloadTime: Date.now() - startTime,
          errorCode: 'BYTE_BUDGET_EXCEEDED',
          error: 'Attachment exceeds the remaining download byte budget',
        };
      }

      // 2. Preparar dados para o FileManager
      const attachmentData = {
        name: attachment.name,
        contentType: attachment.contentType,
        contentBytes: attachment.content, // Base64
        size: decodedSize,
        id: attachmentId,
      };

      // 3. Salvar usando FileManager otimizado
      const saveResult = await this.fileManager.saveAttachmentToDisk(attachmentData, options);

      const downloadTime = Date.now() - startTime;

      console.error(`✅ Download concluído em ${downloadTime}ms`);
      console.error(`   Arquivo: ${saveResult.filePath}`);
      console.error(`   Tamanho salvo: ${saveResult.savedSize} bytes`);
      console.error(`   Integridade: ${saveResult.integrity ? '✅' : '⚠️'}`);

      return {
        success: saveResult.success,
        filename: saveResult.filename,
        filePath: saveResult.filePath,
        relativePath: saveResult.relativePath,
        originalSize: saveResult.originalSize,
        savedSize: saveResult.savedSize,
        contentType: attachment.contentType,
        integrity: saveResult.integrity,
        downloadTime,
        errorCode: saveResult.errorCode,
        error: saveResult.error,
      };
    } catch (error) {
      const downloadTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';

      console.error(`❌ Falha no download após ${downloadTime}ms:`, errorMessage);

      return {
        success: false,
        filename: '',
        filePath: '',
        relativePath: '',
        originalSize: 0,
        savedSize: 0,
        contentType: '',
        integrity: false,
        downloadTime,
        errorCode: 'DOWNLOAD_FAILED',
        error: errorMessage,
      };
    }
  }

  /**
   * Lista todos os arquivos baixados pelo FileManager
   */
  getDownloadedFiles(): Array<{
    name: string;
    path: string;
    size: number;
    modified: Date;
  }> {
    return this.fileManager.listDownloadedFiles();
  }

  /**
   * Limpa arquivos antigos baixados
   */
  cleanupOldDownloads(maxAgeHours: number = 24, dryRun = false): number {
    return this.fileManager.cleanupOldFiles(maxAgeHours, dryRun);
  }

  /**
   * Obtém informações sobre o diretório de downloads
   */
  getDownloadDirectoryInfo(): {
    path: string;
    exists: boolean;
    fileCount: number;
    totalSize: number;
  } {
    return this.fileManager.getDownloadDirInfo();
  }

  /**
   * Download em lote de múltiplos anexos de um email
   */
  async downloadAllAttachmentsFromEmail(
    emailId: string,
    options: {
      targetDirectory?: string;
      overwrite?: boolean;
      validateIntegrity?: boolean;
      maxConcurrent?: number;
    } = {}
  ): Promise<{
    success: boolean;
    totalFiles: number;
    successfulDownloads: number;
    failedDownloads: number;
    downloadTime: number;
    results: Array<{
      filename: string;
      success: boolean;
      filePath?: string;
      error?: string;
    }>;
  }> {
    const startTime = Date.now();
    const maxConcurrent = options.maxConcurrent || 3;

    try {
      console.error('📦 Iniciando download em lote...');

      // 1. Listar todos os anexos do email
      const attachments = await this.listAttachments(emailId);

      if (attachments.length === 0) {
        console.error('📭 Nenhum anexo encontrado no email');
        return {
          success: true,
          totalFiles: 0,
          successfulDownloads: 0,
          failedDownloads: 0,
          downloadTime: Date.now() - startTime,
          results: [],
        };
      }

      console.error(`📎 ${attachments.length} anexos encontrados`);

      // 2. Download com controle de concorrência
      const results = [];
      let successfulDownloads = 0;
      let failedDownloads = 0;

      // Processar em lotes para evitar sobrecarga
      for (let i = 0; i < attachments.length; i += maxConcurrent) {
        const batch = attachments.slice(i, i + maxConcurrent);

        const batchPromises = batch.map(async (attachment) => {
          try {
            const result = await this.downloadAttachmentToFile(emailId, attachment.id, {
              ...options,
              filename: attachment.name,
            });

            if (result.success) {
              successfulDownloads++;
              return {
                filename: attachment.name,
                success: true,
                filePath: result.filePath,
              };
            } else {
              failedDownloads++;
              return {
                filename: attachment.name,
                success: false,
                error: result.error,
              };
            }
          } catch (error) {
            failedDownloads++;
            return {
              filename: attachment.name,
              success: false,
              error: error instanceof Error ? error.message : 'Erro desconhecido',
            };
          }
        });

        const batchResults = await Promise.all(batchPromises);
        results.push(...batchResults);

        console.error(
          `📊 Lote ${i / maxConcurrent + 1} processado: ${batchResults.length} arquivos`
        );
      }

      const downloadTime = Date.now() - startTime;

      console.error(`✅ Download em lote concluído em ${downloadTime}ms`);
      console.error(`   Total: ${attachments.length} arquivos`);
      console.error(`   Sucessos: ${successfulDownloads}`);
      console.error(`   Falhas: ${failedDownloads}`);

      return {
        success: failedDownloads === 0,
        totalFiles: attachments.length,
        successfulDownloads,
        failedDownloads,
        downloadTime,
        results,
      };
    } catch (error) {
      const downloadTime = Date.now() - startTime;
      console.error('❌ Erro no download em lote:', error);

      return {
        success: false,
        totalFiles: 0,
        successfulDownloads: 0,
        failedDownloads: 0,
        downloadTime,
        results: [],
      };
    }
  }

  /**
   * Exporta um email como anexo EML para usar em outro email
   */
  async exportEmailAsAttachment(emailId: string): Promise<EmailAttachment> {
    try {
      console.error(`📧 Exportando email ${emailId.substring(0, 30)}... como anexo EML`);

      // 1. Buscar dados básicos do email
      const userEmail = this.targetUserEmail;
      const baseUrl = userEmail
        ? `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}`
        : `/me/messages/${encodeGraphSegment(emailId)}`;

      const client = this.authProvider.getGraphClient();
      const emailData = await client.api(baseUrl).get();

      // 2. Buscar o conteúdo MIME completo do email
      const mimeUrl = userEmail
        ? `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/$value`
        : `/me/messages/${encodeGraphSegment(emailId)}/$value`;

      console.error('🔄 Obtendo conteúdo MIME completo...');
      const mimeContent = await client.api(mimeUrl).get();

      // 3. Gerar nome do arquivo baseado no assunto e data
      const subject = emailData.subject || 'Email sem assunto';
      const receivedDate = new Date(emailData.receivedDateTime);
      const dateStr = receivedDate.toISOString().split('T')[0]; // YYYY-MM-DD

      // Limpar caracteres especiais do nome do arquivo
      const cleanSubject = subject.replace(/[<>:"/\\|?*]/g, '_').substring(0, 50);

      const fileName = `${dateStr}_${cleanSubject}.eml`;

      // 4. Converter conteúdo MIME para Base64
      const base64Content = Buffer.from(mimeContent, 'utf8').toString('base64');

      console.error('✅ Email exportado com sucesso');
      console.error(`   Arquivo: ${fileName}`);
      console.error(`   Tamanho: ${(base64Content.length / 1024).toFixed(1)}KB (Base64)`);
      console.error(`   Assunto original: ${subject}`);

      return {
        name: fileName,
        contentType: 'message/rfc822', // MIME type padrão para emails
        content: base64Content,
        size: Buffer.from(base64Content, 'base64').length, // tamanho real do arquivo
      };
    } catch (error) {
      console.error('❌ Erro ao exportar email como anexo:', error);
      throw new Error(
        `Falha ao exportar email: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      );
    }
  }

  /**
   * Codifica um arquivo do sistema de arquivos para uso como anexo de email
   * Método de conveniência que usa o FileManager interno
   */
  async encodeFileForAttachment(filePath: string): Promise<{
    success: boolean;
    name: string;
    contentType: string;
    content: string; // Base64 encoded
    size: number;
    error?: string;
  }> {
    return await this.fileManager.encodeFileForEmailAttachment(filePath);
  }

  /**
   * Função híbrida: baixa anexo e envia email automaticamente
   * Soluciona limitações do MCP para arquivos grandes
   *
   * Unlike every other failure here, a sender refused by `senderPolicy` is
   * *thrown* rather than reported through the `error` field of the result: the
   * gate runs before the try block so it cannot be mistaken for a partial send.
   * Only reachable when an allowlist is configured. `HybridHandler` catches it.
   */
  async sendEmailFromAttachment(
    sourceEmailId: string,
    attachmentId: string,
    to: string[],
    subject: string,
    body: string,
    options: {
      cc?: string[];
      bcc?: string[];
      replyAll?: boolean;
      enhancedOptions?: EnhancedEmailOptions;
      keepOriginalFile?: boolean;
      customFilename?: string;
    } = {}
  ): Promise<{
    success: boolean;
    downloadResult: any;
    sendResult: any;
    attachmentInfo: {
      name: string;
      size: number;
      contentType: string;
      filePath: string;
    };
    totalTime: number;
    error?: string;
  }> {
    const startTime = Date.now();

    // sendEmail() gates again at the point of no return; refusing here as well
    // avoids downloading a multi-megabyte attachment for a send that cannot
    // happen. Both catches below swallow into a result object, so the gate has
    // to run before them to stay visible.
    this.senderPolicy.resolveSendMailbox(this.targetUserEmail);
    this.senderPolicy.assertRecipients([to, options.cc, options.bcc]);

    try {
      console.error('🚀 Iniciando envio híbrido de email com anexo...');
      console.error(`   Email origem: ${sourceEmailId.substring(0, 30)}...`);
      console.error(`   Anexo: ${attachmentId.substring(0, 30)}...`);
      console.error(`   Destinatários: ${to.join(', ')}`);

      // 1. Baixar anexo para disco
      console.error('📥 Fase 1: Baixando anexo...');
      const downloadResult = await this.downloadAttachmentToFile(sourceEmailId, attachmentId, {
        filename: options.customFilename,
        overwrite: true,
        validateIntegrity: true,
      });

      if (!downloadResult.success) {
        throw new Error(`Falha no download: ${downloadResult.error}`);
      }

      console.error('✅ Download concluído');
      console.error(`   Arquivo: ${downloadResult.filename}`);
      console.error(`   Tamanho: ${(downloadResult.savedSize / 1024).toFixed(1)}KB`);
      console.error(`   Local: ${downloadResult.filePath}`);

      // 2. Codificar arquivo para anexo
      console.error('🔄 Fase 2: Codificando para anexo...');
      const encodingResult = await this.fileManager.encodeFileForEmailAttachment(
        downloadResult.filePath
      );

      if (!encodingResult.success) {
        throw new Error(`Falha na codificação: ${encodingResult.error}`);
      }

      console.error('✅ Codificação concluída');
      console.error(`   Base64: ${encodingResult.content.length} caracteres`);

      // 3. Preparar anexo para envio
      const attachmentForEmail: EmailAttachment = {
        name: encodingResult.name,
        contentType: encodingResult.contentType,
        content: encodingResult.content,
        size: encodingResult.size,
      };

      // 4. Enviar email
      console.error('📧 Fase 3: Enviando email...');
      const sendResult = await this.sendEmail(
        to,
        subject,
        body,
        options.cc,
        options.bcc,
        [attachmentForEmail],
        options.enhancedOptions
      );

      if (!sendResult.success) {
        throw new Error(`Falha no envio: ${sendResult}`);
      }

      // 5. Limpeza opcional
      if (!options.keepOriginalFile) {
        try {
          const fs = await import('fs');
          fs.default.unlinkSync(downloadResult.filePath);
          console.error('🗑️  Arquivo temporário removido');
        } catch (cleanupError) {
          console.warn('⚠️  Erro ao remover arquivo temporário:', cleanupError);
        }
      }

      const totalTime = Date.now() - startTime;

      console.error('🎉 Envio híbrido concluído com sucesso!');
      console.error(`   Tempo total: ${totalTime}ms`);
      console.error(`   Message ID: ${sendResult.messageId || 'N/A'}`);

      return {
        success: true,
        downloadResult,
        sendResult,
        attachmentInfo: {
          name: downloadResult.filename,
          size: downloadResult.savedSize,
          contentType: downloadResult.contentType,
          filePath: downloadResult.filePath,
        },
        totalTime,
      };
    } catch (error) {
      const totalTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';

      console.error(`❌ Falha no envio híbrido após ${totalTime}ms:`, errorMessage);

      return {
        success: false,
        downloadResult: null,
        sendResult: null,
        attachmentInfo: {
          name: '',
          size: 0,
          contentType: '',
          filePath: '',
        },
        totalTime,
        error: errorMessage,
      };
    }
  }

  /**
   * Função híbrida: envia email com um ou mais anexos lidos do disco.
   *
   * Fail-closed: valida senderPolicy e TODOS os arquivos via pathGuard + limites
   * antes de criar rascunho ou chamar o Graph; se algum anexo falhar após criar
   * o rascunho, remove o rascunho e não envia e-mail parcial.
   */
  async sendEmailWithFileAttachment(
    filePathOrPaths: string | string[],
    to: string[],
    subject: string,
    body: string,
    options: {
      cc?: string[];
      bcc?: string[];
      enhancedOptions?: EnhancedEmailOptions;
      customFilename?: string;
    } = {}
  ): Promise<{
    success: boolean;
    sendResult: any;
    attachmentInfo: {
      name: string;
      size: number;
      contentType: string;
    };
    attachments?: Array<{
      filePath: string;
      name: string;
      size: number;
      contentType: string;
    }>;
    error?: string;
  }> {
    // See sendEmailFromAttachment: fail before reading any file we may not send.
    const userEmail = this.senderPolicy.resolveSendMailbox(this.targetUserEmail);
    this.senderPolicy.assertRecipients([to, options.cc, options.bcc]);

    try {
      const requestedPaths = Array.isArray(filePathOrPaths) ? filePathOrPaths : [filePathOrPaths];
      if (requestedPaths.length === 0) {
        throw new Error('Informe ao menos um arquivo para anexar');
      }
      if (requestedPaths.length > MAX_SEND_FILE_ATTACHMENTS) {
        throw new Error(
          `Muitos arquivos: ${requestedPaths.length}. Limite máximo: ${MAX_SEND_FILE_ATTACHMENTS}`
        );
      }
      if (requestedPaths.length > 1 && options.customFilename) {
        throw new Error('customFilename não pode ser usado com múltiplos arquivos');
      }

      // 1. Preflight ALL files via pathGuard + O_NOFOLLOW + O_NONBLOCK + limits BEFORE touching Graph.
      const seenFiles = new Set<string>();
      const prepared: Array<PreparedDraftAttachment & { filePath: string; size: number }> = [];
      let totalBytes = 0;

      for (const requestedPath of requestedPaths) {
        const remainingBudget = MAX_TOTAL_FILE_ATTACHMENTS_BYTES - totalBytes;
        const file = this.fileManager.readFileForAttachment(requestedPath, remainingBudget);
        if (seenFiles.has(file.fileIdentity)) {
          throw new Error(`Arquivo duplicado na lista de anexos: ${file.name}`);
        }
        seenFiles.add(file.fileIdentity);
        totalBytes += file.size;
        if (totalBytes > MAX_TOTAL_FILE_ATTACHMENTS_BYTES) {
          throw new Error(
            `Tamanho total dos anexos (${(totalBytes / (1024 * 1024)).toFixed(2)}MB) excede o limite de 25MB`
          );
        }
        prepared.push({
          filePath: requestedPath,
          name:
            requestedPaths.length === 1 && options.customFilename
              ? options.customFilename
              : file.name,
          contentType: file.contentType,
          size: file.size,
          buffer: file.buffer,
        });
      }

      // 2. Stage draft, attach all files (inline <=3MB, upload session >3MB), and send.
      const baseMessage = this.buildNewMessagePayload(
        to,
        subject,
        body,
        options.cc,
        options.bcc,
        options.enhancedOptions,
        prepared.map((att) => att.name)
      );
      const draftId = await this.sendDraftWithAttachments(userEmail, baseMessage, prepared);
      const sendResult = {
        success: true,
        messageId: draftId,
        attachmentsCount: prepared.length,
      };

      console.error(`✅ Email enviado com ${prepared.length} anexo(s) do disco`);

      const attachmentsMeta = prepared.map(({ filePath, name, size, contentType }) => ({
        filePath,
        name,
        size,
        contentType,
      }));
      return {
        success: true,
        sendResult,
        attachmentInfo: {
          name: attachmentsMeta[0].name,
          size: attachmentsMeta[0].size,
          contentType: attachmentsMeta[0].contentType,
        },
        attachments: attachmentsMeta,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';
      console.error('❌ Erro no envio com arquivo do disco:', errorMessage);

      return {
        success: false,
        sendResult: null,
        attachmentInfo: {
          name: '',
          size: 0,
          contentType: '',
        },
        error: errorMessage,
      };
    }
  }

  // ===============================
  // FOLDER MANAGEMENT METHODS
  // ===============================

  /**
   * List email folders with optional subfolder inclusion. Thin wrapper over
   * listFoldersDetailed for callers that only need the array.
   */
  async listFolders(includeSubfolders: boolean = true, maxDepth: number = 3): Promise<any[]> {
    const result = await this.listFoldersDetailed(includeSubfolders, maxDepth);
    return result.items;
  }

  /**
   * List email folders with pagination evidence. Follows @odata.nextLink in
   * both the optimized path and the non-optimized fallback instead of
   * trusting a single Graph page, and reports whether the returned tree is
   * complete.
   */
  async listFoldersDetailed(
    includeSubfolders: boolean = true,
    maxDepth: number = 3
  ): Promise<{ items: any[]; truncated: boolean }> {
    try {
      console.error(
        `📁 Listando pastas otimizado${includeSubfolders ? ' (incluindo subpastas)' : ''}`
      );

      // Use GraphOptimizer for optimized folder fetching with caching
      const result = await this.graphOptimizer.getOptimizedFoldersDetailed({
        includeSubfolders,
        maxDepth,
        enableCache: true,
        select: ['id', 'displayName', 'totalItemCount', 'unreadItemCount', 'parentFolderId'],
      });

      console.error(`✅ Encontradas ${result.items.length} pastas (com cache/otimização)`);
      return { items: result.items, truncated: result.truncated };
    } catch (error) {
      console.error('❌ Erro ao listar pastas otimizado:', error);

      // Fallback to original implementation
      console.error('🔄 Fallback para implementação original de pastas...');

      try {
        const userEmail = this.targetUserEmail || 'me';
        const apiEndpoint =
          userEmail === 'me' ? '/me/mailFolders' : `/users/${userEmail}/mailFolders`;

        const firstPage = await this.client
          .api(apiEndpoint)
          .select('id,displayName,totalItemCount,unreadItemCount,parentFolderId')
          .top(100)
          .get();

        const pagination = await collectGraphPages({
          firstPage,
          fetchNext: (nextLink) => this.client.api(validateGraphNextLink(nextLink)).get(),
          maxItems: 1000,
          maxPages: 20,
        });

        let allFolders: any[] = pagination.items;
        let truncated = pagination.truncated;

        if (includeSubfolders && maxDepth > 1) {
          const budget = { remaining: Math.max(0, 1000 - allFolders.length) };
          // Recursively get subfolders
          for (const folder of [...allFolders]) {
            if (budget.remaining <= 0) {
              truncated = true;
              break;
            }
            const subfolders = await this.getSubfoldersDetailed(folder.id, maxDepth - 1, budget);
            allFolders = allFolders.concat(subfolders.items);
            if (subfolders.truncated) truncated = true;
          }
        }

        console.error(`✅ Fallback concluído: ${allFolders.length} pastas`);
        return { items: allFolders, truncated };
      } catch (fallbackError) {
        console.error('❌ Erro no fallback de pastas:', fallbackError);
        throw fallbackError;
      }
    }
  }

  /**
   * Get subfolders recursively. Thin wrapper over getSubfoldersDetailed for
   * the one internal caller (getFolderStatistics) that only needs the array.
   */
  private async getSubfolders(parentFolderId: string, maxDepth: number): Promise<any[]> {
    const result = await this.getSubfoldersDetailed(parentFolderId, maxDepth);
    return result.items;
  }

  /**
   * Get subfolders recursively with pagination evidence, used by the
   * non-optimized listFolders fallback.
   */
  private async getSubfoldersDetailed(
    parentFolderId: string,
    maxDepth: number,
    budget: { remaining: number } = { remaining: 1000 }
  ): Promise<{ items: any[]; truncated: boolean }> {
    if (maxDepth <= 0) return { items: [], truncated: false };
    if (budget.remaining <= 0) return { items: [], truncated: true };

    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(parentFolderId)}/childFolders`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(parentFolderId)}/childFolders`;

      const firstPage = await this.client
        .api(apiEndpoint)
        .select('id,displayName,totalItemCount,unreadItemCount,parentFolderId')
        .top(Math.min(budget.remaining, 100))
        .get();

      const pagination = await collectGraphPages({
        firstPage,
        fetchNext: (nextLink) => this.client.api(validateGraphNextLink(nextLink)).get(),
        maxItems: budget.remaining,
        maxPages: 20,
      });
      budget.remaining -= pagination.items.length;

      let subfolders: any[] = pagination.items;
      let truncated = pagination.truncated;

      if (maxDepth > 1) {
        for (const subfolder of [...subfolders]) {
          if (budget.remaining <= 0) {
            truncated = true;
            break;
          }
          const deeperSubfolders = await this.getSubfoldersDetailed(
            subfolder.id,
            maxDepth - 1,
            budget
          );
          subfolders = subfolders.concat(deeperSubfolders.items);
          if (deeperSubfolders.truncated) truncated = true;
        }
      }

      return { items: subfolders, truncated };
    } catch (error) {
      console.error(`❌ Erro ao obter subpastas de ${parentFolderId}:`, error);
      return { items: [], truncated: true };
    }
  }

  /**
   * Create a new email folder
   */
  async createFolder(folderName: string, parentFolderId?: string): Promise<any> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const apiEndpoint = parentFolderId
        ? userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(parentFolderId)}/childFolders`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(parentFolderId)}/childFolders`
        : userEmail === 'me'
          ? '/me/mailFolders'
          : `/users/${userEmail}/mailFolders`;

      console.error(
        `📁 Criando pasta: ${folderName}${parentFolderId ? ` (pai: ${parentFolderId})` : ''}`
      );

      const folder = await this.client.api(apiEndpoint).post({
        displayName: folderName,
      });

      console.error(`✅ Pasta criada: ${folder.displayName} (ID: ${folder.id})`);
      return folder;
    } catch (error) {
      console.error('❌ Erro ao criar pasta:', error);
      throw error;
    }
  }

  /**
   * Move emails to a specific folder
   */
  async moveEmailsToFolder(emailIds: string[], targetFolderId: string): Promise<any[]> {
    const results = [];

    for (const emailId of emailIds) {
      try {
        const userEmail = this.targetUserEmail || 'me';
        const apiEndpoint =
          userEmail === 'me'
            ? `/me/messages/${encodeGraphSegment(emailId)}/move`
            : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/move`;

        console.error(
          `📦 Movendo email ${emailId.substring(0, 8)}... para pasta ${targetFolderId}`
        );

        const result = await this.client.api(apiEndpoint).post({
          destinationId: targetFolderId,
        });

        results.push({
          emailId,
          success: true,
          newId: result.id,
          newLocation: result.parentFolderId,
        });

        console.error(`✅ Email movido com sucesso (novo id len=${result?.id?.length ?? 0})`);
      } catch (error) {
        console.error(`❌ Erro ao mover email ${emailId}:`, error);
        results.push({
          emailId,
          success: false,
          error: error instanceof Error ? error.message : 'Erro desconhecido',
        });
      }
    }

    return results;
  }

  /**
   * Copy emails to a specific folder
   */
  async copyEmailsToFolder(emailIds: string[], targetFolderId: string): Promise<any[]> {
    const results = [];

    for (const emailId of emailIds) {
      try {
        const userEmail = this.targetUserEmail || 'me';
        const apiEndpoint =
          userEmail === 'me'
            ? `/me/messages/${encodeGraphSegment(emailId)}/copy`
            : `/users/${userEmail}/messages/${encodeGraphSegment(emailId)}/copy`;

        console.error(
          `📋 Copiando email ${emailId.substring(0, 8)}... para pasta ${targetFolderId}`
        );

        const result = await this.client.api(apiEndpoint).post({
          destinationId: targetFolderId,
        });

        results.push({
          emailId,
          success: true,
          copiedId: result.id,
        });

        console.error(`✅ Email copiado com sucesso`);
      } catch (error) {
        console.error(`❌ Erro ao copiar email ${emailId}:`, error);
        results.push({
          emailId,
          success: false,
          error: error instanceof Error ? error.message : 'Erro desconhecido',
        });
      }
    }

    return results;
  }

  /**
   * Delete a folder
   */
  async deleteFolder(folderId: string, permanent: boolean = false): Promise<any> {
    try {
      const userEmail = this.targetUserEmail || 'me';

      // First get folder info
      const folderEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(folderId)}`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folderId)}`;

      const folder = await this.client.api(folderEndpoint).get();

      console.error(
        `🗑️ Deletando pasta: ${folder.displayName} (${permanent ? 'permanente' : 'para lixeira'})`
      );

      // Delete the folder
      await this.client.api(folderEndpoint).delete();

      console.error(`✅ Pasta deletada com sucesso`);

      return {
        success: true,
        folderName: folder.displayName,
        emailsAffected: folder.totalItemCount,
        subfoldersAffected: folder.childFolderCount || 0,
      };
    } catch (error) {
      console.error('❌ Erro ao deletar pasta:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Erro desconhecido',
      };
    }
  }

  /**
   * Get folder statistics
   */
  async getFolderStatistics(folderId: string, includeSubfolders: boolean = false): Promise<any> {
    try {
      const userEmail = this.targetUserEmail || 'me';
      const folderEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(folderId)}`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folderId)}`;

      console.error(
        `📊 Obtendo estatísticas da pasta ${folderId}${includeSubfolders ? ' (incluindo subpastas)' : ''}`
      );

      const folder = await this.client.api(folderEndpoint).get();

      // Get emails for date range analysis
      const messagesEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(folderId)}/messages`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folderId)}/messages`;

      const firstMessagesPage = await this.client
        .api(messagesEndpoint)
        .select('receivedDateTime,hasAttachments')
        .top(100)
        .get();
      const messagePagination = await collectGraphPages({
        firstPage: firstMessagesPage,
        fetchNext: (nextLink) => this.client.api(validateGraphNextLink(nextLink)).get(),
        maxItems: 1000,
        maxPages: 20,
      });

      const emails = messagePagination.items;

      // Calculate statistics
      const unreadEmails = folder.unreadItemCount || 0;
      const totalEmails = folder.totalItemCount || 0;
      const readEmails = totalEmails - unreadEmails;
      const emailsWithAttachments = emails.filter((e: any) => e.hasAttachments).length;

      // Date range analysis
      let dateRange = null;
      if (emails.length > 0) {
        const dates = emails
          .map((e: any) => new Date(e.receivedDateTime))
          .sort((a: Date, b: Date) => a.getTime() - b.getTime());

        dateRange = {
          oldest: dates[0].toLocaleString('pt-BR'),
          newest: dates[dates.length - 1].toLocaleString('pt-BR'),
        };
      }

      const stats: any = {
        folderName: folder.displayName,
        totalEmails,
        unreadEmails,
        readEmails,
        emailsWithAttachments,
        dateRange,
        messagesScanned: messagePagination.itemsScanned,
        pagesScanned: messagePagination.pagesScanned,
        truncated: messagePagination.truncated,
      };

      // Include subfolders if requested
      if (includeSubfolders) {
        const subfolders = await this.getSubfolders(folderId, 1);
        stats.subfolders = subfolders.map((sf: any) => ({
          name: sf.displayName,
          emailCount: sf.totalItemCount || 0,
        }));
      }

      console.error(`✅ Estatísticas obtidas para pasta ${folder.displayName}`);
      return stats;
    } catch (error) {
      console.error('❌ Erro ao obter estatísticas da pasta:', error);
      throw error;
    }
  }

  /**
   * Organize emails by predefined rules
   */
  async organizeEmailsByRules(
    sourceFolderId: string,
    rules: any[],
    options: { dryRun?: boolean; maxEmails?: number } = {}
  ): Promise<any> {
    const { dryRun = true, maxEmails = 100 } = options;

    try {
      console.error(`🗂️ Organizando emails por regras (${dryRun ? 'simulação' : 'execução'})`);

      const userEmail = this.targetUserEmail || 'me';
      const messagesEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(sourceFolderId)}/messages`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(sourceFolderId)}/messages`;

      // Get emails to organize
      const response = await this.client
        .api(messagesEndpoint)
        .select('id,subject,from,body,receivedDateTime')
        .top(maxEmails)
        .get();

      const emails = response.value || [];
      const ruleResults = [];
      let emailsOrganized = 0;

      // Apply each rule
      for (const rule of rules) {
        const matchingEmails = this.findEmailsMatchingRule(emails, rule);

        if (matchingEmails.length > 0) {
          ruleResults.push({
            ruleName: rule.name,
            emailsMatched: matchingEmails.length,
            targetFolder: rule.targetFolderId,
          });

          if (!dryRun) {
            // Actually move the emails
            const emailIds = matchingEmails.map((e) => e.id);
            await this.moveEmailsToFolder(emailIds, rule.targetFolderId);
          }

          emailsOrganized += matchingEmails.length;
        }
      }

      console.error(
        `✅ Organização concluída: ${emailsOrganized}/${emails.length} emails processados`
      );

      return {
        emailsProcessed: emails.length,
        emailsOrganized,
        rulesApplied: ruleResults.length,
        ruleResults,
      };
    } catch (error) {
      console.error('❌ Erro ao organizar emails:', error);
      throw error;
    }
  }

  /**
   * Find emails matching a specific rule
   */
  private findEmailsMatchingRule(emails: any[], rule: any): any[] {
    return emails.filter((email) => {
      // Subject-based rules
      if (rule.subjectContains) {
        const subject = email.subject?.toLowerCase() || '';
        return rule.subjectContains.some((keyword: string) =>
          subject.includes(keyword.toLowerCase())
        );
      }

      // Sender-based rules
      if (rule.fromContains) {
        const from = email.from?.emailAddress?.address?.toLowerCase() || '';
        return rule.fromContains.some((domain: string) => from.includes(domain.toLowerCase()));
      }

      // Date-based rules
      if (rule.olderThanDays) {
        const emailDate = new Date(email.receivedDateTime);
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - rule.olderThanDays);
        return emailDate < cutoffDate;
      }

      return false;
    });
  }

  // ===============================
  // ADVANCED SEARCH METHODS
  // ===============================

  async advancedSearchEmailsDetailed(
    options: AdvancedSearchOptions
  ): Promise<ReliableSearchResult<Message>> {
    const {
      query,
      sender,
      subject,
      dateFrom,
      dateTo,
      hasAttachments,
      isRead,
      folder = 'inbox',
      maxResults = 20,
      maxPages = 10,
      scanLimit = 500,
      includeFullContent = true,
      includeAttachmentNames = false,
      sortBy = 'receivedDateTime',
      sortOrder = 'desc',
    } = options;

    const apiEndpoint = this.messagesEndpoint(folder);
    const effectiveFrom = dateFrom;
    const searchFields =
      'id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview' +
      (includeFullContent ? ',body' : '');
    const attachmentExpand = includeAttachmentNames
      ? '&$expand=attachments($select=name,contentType,size)'
      : '';

    if (query) {
      const searchResult = await runReliableTextSearch({
        query,
        maxResults: scanLimit,
        executeSearch: async (term) => {
          const cleanTerm = term.replace(/['"]/g, '');
          const endpoint =
            `${apiEndpoint}?$search="${encodeURIComponent(cleanTerm)}"` +
            `&$top=${Math.min(scanLimit, Math.max(maxResults * 3, 50), 100)}` +
            `&$select=${searchFields}` +
            attachmentExpand;
          const page = await this.collectMessagePages(endpoint, scanLimit, maxPages);
          return {
            ...page,
            items: this.filterAdvancedMessages(page.items, {
              sender,
              subject,
              dateFrom: effectiveFrom,
              dateTo,
              hasAttachments,
              isRead,
            }),
          };
        },
        executeFallback: async () => {
          const filter = this.buildAdvancedFilter({
            sender,
            subject,
            dateFrom: effectiveFrom,
            dateTo,
            hasAttachments,
            isRead,
          });
          const params = [`$top=${Math.min(scanLimit, 100)}`, `$select=${searchFields}`];
          if (includeFullContent || includeAttachmentNames) {
            params.push('$expand=attachments($select=name,contentType,size)');
          }
          if (filter) params.push(`$filter=${encodeURIComponent(filter)}`);
          return this.collectMessagePages(
            `${apiEndpoint}?${params.join('&')}`,
            scanLimit,
            maxPages
          );
        },
      });
      if (searchResult.messages.length === 0) return searchResult;

      const sortedMessages = this.sortAdvancedMessages(searchResult.messages, sortBy, sortOrder);
      const truncated = searchResult.truncated || sortedMessages.length > maxResults;
      return {
        ...searchResult,
        messages: sortedMessages.slice(0, maxResults),
        truncated,
        confidence:
          truncated && searchResult.confidence === 'high' ? 'medium' : searchResult.confidence,
      };
    }

    try {
      const combinedFilter = this.buildAdvancedFilter({
        sender,
        subject,
        dateFrom: effectiveFrom,
        dateTo,
        hasAttachments,
        isRead,
      });
      const page = includeAttachmentNames
        ? await this.collectMessagePages(
            `${apiEndpoint}?${[
              `$top=${Math.min(scanLimit, 100)}`,
              `$select=${searchFields}`,
              '$expand=attachments($select=name,contentType,size)',
              ...(combinedFilter ? [`$filter=${encodeURIComponent(combinedFilter)}`] : []),
              // Same condition as the graphOptimizer branch below: without this,
              // Graph returns an arbitrary order, we paginate a bounded window of
              // it, and only then sort locally — "most recent N" silently becomes
              // "N arbitrary, then sorted".
              ...(sortBy === 'receivedDateTime'
                ? [`$orderby=${encodeURIComponent(`${sortBy} ${sortOrder}`)}`]
                : []),
            ].join('&')}`,
            scanLimit,
            maxPages
          )
        : await this.graphOptimizer.getOptimizedEmailsDetailed({
            folder,
            maxResults: scanLimit,
            maxPages,
            filter: combinedFilter,
            enableCache: false,
            select: this.graphOptimizer.getOptimalFields('search'),
            orderBy: sortBy === 'receivedDateTime' ? `${sortBy} ${sortOrder}` : undefined,
          });
      const sortedMessages = this.sortAdvancedMessages(
        this.filterAdvancedMessages(page.items, {
          sender,
          subject,
          dateFrom: effectiveFrom,
          dateTo,
          hasAttachments,
          isRead,
        }),
        sortBy,
        sortOrder
      );
      const messages = sortedMessages.slice(0, maxResults);
      const resultTruncated = page.truncated || sortedMessages.length > maxResults;
      const status: SearchStatus =
        messages.length > 0 ? 'FOUND' : resultTruncated ? 'SEARCH_INCOMPLETE' : 'NOT_FOUND';
      return {
        status,
        strategy: 'local_scan',
        confidence:
          status === 'FOUND'
            ? resultTruncated
              ? 'medium'
              : 'high'
            : resultTruncated
              ? 'low'
              : 'high',
        messages,
        pagesScanned: page.pagesScanned,
        candidatesScanned: page.itemsScanned,
        truncated: resultTruncated,
        canaryMatched: false,
        warnings: [],
      };
    } catch {
      return {
        status: 'SEARCH_FAILED',
        strategy: 'local_scan',
        confidence: 'low',
        messages: [],
        pagesScanned: 0,
        candidatesScanned: 0,
        truncated: true,
        canaryMatched: false,
        warnings: ['graph_filter_failed'],
      };
    }
  }

  private messagesEndpoint(folder: string): string {
    const userEmail = this.targetUserEmail || 'me';
    return userEmail === 'me'
      ? `/me/mailFolders/${encodeGraphSegment(folder)}/messages`
      : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folder)}/messages`;
  }

  private async collectMessagePages(
    endpoint: string,
    maxItems: number,
    maxPages: number
  ): Promise<GraphPaginationResult<Message>> {
    const firstPage = await this.client.api(endpoint).get();
    return collectGraphPages({
      firstPage,
      fetchNext: (nextLink) => this.client.api(validateGraphNextLink(nextLink)).get(),
      maxItems,
      maxPages,
    });
  }

  private buildAdvancedFilter(options: {
    sender?: string;
    subject?: string;
    dateFrom?: string;
    dateTo?: string;
    hasAttachments?: boolean;
    isRead?: boolean;
  }): string {
    const conditions: string[] = [];
    if (options.dateFrom) conditions.push(`receivedDateTime ge ${options.dateFrom}`);
    if (options.dateTo) conditions.push(`receivedDateTime le ${options.dateTo}`);
    if (options.sender) conditions.push(buildSenderContainsFilter(options.sender));
    if (options.subject) {
      conditions.push(`contains(subject,'${escapeODataString(options.subject)}')`);
    }
    if (options.hasAttachments !== undefined) {
      conditions.push(`hasAttachments eq ${options.hasAttachments}`);
    }
    if (options.isRead !== undefined) conditions.push(`isRead eq ${options.isRead}`);
    return conditions.join(' and ');
  }

  private filterAdvancedMessages(
    messages: Message[],
    options: {
      sender?: string;
      subject?: string;
      dateFrom?: string;
      dateTo?: string;
      hasAttachments?: boolean;
      isRead?: boolean;
    }
  ): Message[] {
    const sender = options.sender?.toLowerCase();
    const subject = options.subject?.toLowerCase();
    const fromTime = options.dateFrom ? new Date(options.dateFrom).getTime() : undefined;
    const toTime = options.dateTo ? new Date(options.dateTo).getTime() : undefined;

    return messages.filter((message) => {
      if (sender && !message.from?.emailAddress?.address?.toLowerCase().includes(sender)) {
        return false;
      }
      if (subject && !message.subject?.toLowerCase().includes(subject)) return false;
      if (
        options.hasAttachments !== undefined &&
        message.hasAttachments !== options.hasAttachments
      ) {
        return false;
      }
      if (options.isRead !== undefined && message.isRead !== options.isRead) return false;
      if (message.receivedDateTime) {
        const received = new Date(message.receivedDateTime).getTime();
        if (fromTime !== undefined && received < fromTime) return false;
        if (toTime !== undefined && received > toTime) return false;
      }
      return true;
    });
  }

  private sortAdvancedMessages(messages: Message[], sortBy: string, sortOrder: string): Message[] {
    const direction = sortOrder === 'asc' ? 1 : -1;
    return [...messages].sort((left, right) => {
      const leftValue =
        sortBy === 'from'
          ? left.from?.emailAddress?.address
          : sortBy === 'subject'
            ? left.subject
            : left.receivedDateTime;
      const rightValue =
        sortBy === 'from'
          ? right.from?.emailAddress?.address
          : sortBy === 'subject'
            ? right.subject
            : right.receivedDateTime;
      return String(leftValue ?? '').localeCompare(String(rightValue ?? '')) * direction;
    });
  }

  /**
   * Calculate search complexity for cache TTL optimization
   */
  private calculateSearchComplexity(options: any): 'simple' | 'moderate' | 'complex' {
    let complexity = 0;

    if (options.query) complexity += 2;
    if (options.sender) complexity += 1;
    if (options.subject) complexity += 1;
    if (options.dateFrom || options.dateTo) complexity += 1;
    if (options.hasAttachments !== undefined) complexity += 1;
    if (options.isRead !== undefined) complexity += 1;
    if (options.maxResults > 50) complexity += 1;

    if (complexity <= 2) return 'simple';
    if (complexity <= 4) return 'moderate';
    return 'complex';
  }

  /**
   * Search emails by sender domain
   */
  async searchEmailsBySenderDomain(
    domain: string,
    options: {
      maxResults?: number;
      includeSubdomains?: boolean;
      folder?: string;
      dateRange?: { from: string; to: string };
      maxPages?: number;
      scanLimit?: number;
    } = {}
  ): Promise<Message[]> {
    try {
      const {
        maxResults = 20,
        includeSubdomains = true,
        folder = 'inbox',
        maxPages = 10,
        scanLimit = Math.max(maxResults * 10, 100),
      } = options;
      // Inject 90-day receivedDateTime narrow when caller didn't pass a date
      // range, so Graph accepts the filter on large mailboxes.
      const dateRange = options.dateRange ?? {
        from: new Date(Date.now() - 90 * 86_400_000).toISOString(),
        to: new Date().toISOString(),
      };

      const userEmail = this.targetUserEmail || 'me';
      const apiEndpoint =
        userEmail === 'me'
          ? `/me/mailFolders/${encodeGraphSegment(folder)}/messages`
          : `/users/${userEmail}/mailFolders/${encodeGraphSegment(folder)}/messages`;

      console.error(`🏢 Buscando emails do domínio: ${domain}`);

      // Graph `$filter=endswith(from/emailAddress/address,…)` combined with an
      // `$orderby` on a different field is rejected on mailbox endpoints.
      // KQL `$search="from:<domain>"` is index-backed, handles subdomains
      // naturally, and allows the client-side date narrow applied below.
      const queryParams: string[] = [
        `$top=${Math.min(scanLimit, 100)}`,
        `$select=id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview`,
        `$search="from:${encodeURIComponent(domain)}"`,
      ];

      const fullEndpoint = `${apiEndpoint}?${queryParams.join('&')}`;
      const pagination = await this.collectMessagePages(fullEndpoint, scanLimit, maxPages);

      // Apply client-side filters because $search cannot be combined with $filter.
      let emails: Message[] = pagination.items;
      const fromLower = new Date(dateRange.from).getTime();
      const toUpper = new Date(dateRange.to).getTime();
      emails = emails.filter((m) => {
        const addr = m.from?.emailAddress?.address?.toLowerCase();
        if (!addr) return false;
        // Subdomain match requires the domain to appear as the host suffix.
        const matchesDomain = includeSubdomains
          ? addr.endsWith(`@${domain.toLowerCase()}`) || addr.endsWith(`.${domain.toLowerCase()}`)
          : addr.endsWith(`@${domain.toLowerCase()}`);
        if (!matchesDomain) return false;
        if (m.receivedDateTime) {
          const t = new Date(m.receivedDateTime).getTime();
          if (t < fromLower || t > toUpper) return false;
        }
        return true;
      });
      emails.sort((a, b) => {
        const ta = a.receivedDateTime ? new Date(a.receivedDateTime).getTime() : 0;
        const tb = b.receivedDateTime ? new Date(b.receivedDateTime).getTime() : 0;
        return tb - ta;
      });
      emails = emails.slice(0, maxResults);

      console.error(`✅ Encontrados ${emails.length} emails do domínio ${domain}`);
      return emails;
    } catch (error) {
      console.error(`❌ Erro na busca por domínio ${domain}:`, error);
      throw error;
    }
  }

  /**
   * Search emails by attachment type
   */
  async searchEmailsByAttachmentType(
    fileTypes: string[],
    options: {
      maxResults?: number;
      folder?: string;
      sizeLimit?: number;
      dateRange?: { from: string; to: string };
    } = {}
  ): Promise<Message[]> {
    try {
      const { maxResults = 20, folder = 'inbox', sizeLimit, dateRange } = options;

      console.error(`📎 Buscando emails com anexos dos tipos: ${fileTypes.join(', ')}`);

      // Graph rejects bare `hasAttachments eq true` on large folders. Narrow
      // by receivedDateTime first. Use the caller's range if provided;
      // otherwise default to the last 90 days.
      const fromIso = dateRange?.from ?? new Date(Date.now() - 90 * 86_400_000).toISOString();
      const toIso = dateRange?.to ?? new Date().toISOString();
      const attachmentFilter = `receivedDateTime ge ${fromIso} and receivedDateTime le ${toIso} and hasAttachments eq true`;

      const emailsWithAttachments = await this.listEmails({
        maxResults: maxResults * 2, // Get more to filter by attachment type
        folder,
        filter: attachmentFilter,
      });

      const matchingEmails: Message[] = [];

      for (const email of emailsWithAttachments) {
        if (matchingEmails.length >= maxResults) break;

        try {
          const attachments = await this.listAttachments(email.id!);

          const hasMatchingType = attachments.some((att) =>
            fileTypes.some(
              (type) =>
                att.contentType?.toLowerCase().includes(type.toLowerCase()) ||
                att.name?.toLowerCase().endsWith(`.${type.toLowerCase()}`)
            )
          );

          if (hasMatchingType) {
            // Check size limit if specified
            if (sizeLimit) {
              const totalSize = attachments.reduce((sum, att) => sum + (att.size || 0), 0);
              const sizeMB = totalSize / (1024 * 1024);
              if (sizeMB > sizeLimit) continue;
            }

            // Check date range if specified
            if (dateRange && email.receivedDateTime) {
              const emailDate = new Date(email.receivedDateTime);
              const fromDate = new Date(dateRange.from);
              const toDate = new Date(dateRange.to);
              if (emailDate < fromDate || emailDate > toDate) continue;
            }

            matchingEmails.push(email);
          }
        } catch (attachmentError) {
          console.warn(`⚠️ Erro ao verificar anexos do email ${email.id}:`, attachmentError);
          continue;
        }
      }

      console.error(
        `✅ Encontrados ${matchingEmails.length} emails com anexos dos tipos especificados`
      );
      return matchingEmails;
    } catch (error) {
      console.error('❌ Erro na busca por tipo de anexo:', error);
      throw error;
    }
  }

  /**
   * Find duplicate emails
   */
  async findDuplicateEmails(options: {
    criteria: 'subject' | 'sender' | 'subject+sender';
    folder?: string;
    maxResults?: number;
    includeRead?: boolean;
    dateRange?: { from: string; to: string };
  }): Promise<any[]> {
    try {
      const {
        criteria,
        folder = 'inbox',
        maxResults = 50,
        includeRead = true,
        dateRange,
      } = options;

      console.error(`🔄 Procurando emails duplicados por: ${criteria}`);

      // Get emails for analysis
      const emails = await this.listEmails({
        maxResults: maxResults * 2,
        folder,
      });

      // Group emails by criteria
      const groups = new Map<string, Message[]>();

      emails.forEach((email) => {
        if (!includeRead && email.isRead) return;

        if (dateRange && email.receivedDateTime) {
          const emailDate = new Date(email.receivedDateTime);
          const fromDate = new Date(dateRange.from);
          const toDate = new Date(dateRange.to);
          if (emailDate < fromDate || emailDate > toDate) return;
        }

        let key = '';
        switch (criteria) {
          case 'subject':
            key = email.subject?.trim().toLowerCase() || '';
            break;
          case 'sender':
            key = email.from?.emailAddress?.address?.toLowerCase() || '';
            break;
          case 'subject+sender':
            const subject = email.subject?.trim().toLowerCase() || '';
            const sender = email.from?.emailAddress?.address?.toLowerCase() || '';
            key = `${subject}|${sender}`;
            break;
        }

        if (key) {
          if (!groups.has(key)) {
            groups.set(key, []);
          }
          groups.get(key)!.push(email);
        }
      });

      // Filter groups with duplicates
      const duplicates = Array.from(groups.entries())
        .filter(([_, emails]) => emails.length > 1)
        .map(([key, emails]) => ({
          key: key.length > 100 ? key.substring(0, 100) + '...' : key,
          emails: emails.sort(
            (a, b) =>
              new Date(b.receivedDateTime || 0).getTime() -
              new Date(a.receivedDateTime || 0).getTime()
          ),
        }))
        .sort((a, b) => b.emails.length - a.emails.length);

      console.error(`✅ Encontrados ${duplicates.length} grupos de emails duplicados`);
      return duplicates;
    } catch (error) {
      console.error('❌ Erro na busca por duplicados:', error);
      throw error;
    }
  }

  /**
   * Search emails by size range
   */
  async searchEmailsBySize(options: {
    minSizeMB?: number;
    maxSizeMB?: number;
    folder?: string;
    maxResults?: number;
    includeAttachments?: boolean;
  }): Promise<Message[]> {
    try {
      const {
        minSizeMB,
        maxSizeMB,
        folder = 'inbox',
        maxResults = 20,
        includeAttachments = true,
      } = options;

      console.error(`📏 Buscando emails por tamanho: ${minSizeMB || 0}MB - ${maxSizeMB || '∞'}MB`);

      // Note: Microsoft Graph API doesn't support filtering by size directly
      // We need to get emails and filter them locally
      const emails = await this.listEmails({
        maxResults: maxResults * 3, // Get more to filter by size
        folder,
      });

      const filteredEmails: Message[] = [];

      for (const email of emails) {
        if (filteredEmails.length >= maxResults) break;

        // Estimate email size (Graph API doesn't always provide size)
        let emailSize = 0;

        // Base email size estimation
        const subjectSize = (email.subject?.length || 0) * 2;
        const bodySize = (email.body?.content?.length || email.bodyPreview?.length || 0) * 2;
        emailSize = subjectSize + bodySize;

        // Add attachment sizes if requested
        if (includeAttachments && email.hasAttachments) {
          try {
            const attachments = await this.listAttachments(email.id!);
            const attachmentSize = attachments.reduce((sum, att) => sum + (att.size || 0), 0);
            emailSize += attachmentSize;
          } catch (attachmentError) {
            console.warn(
              `⚠️ Erro ao obter tamanho dos anexos do email ${email.id}:`,
              attachmentError
            );
          }
        }

        const emailSizeMB = emailSize / (1024 * 1024);

        // Apply size filters
        if (minSizeMB && emailSizeMB < minSizeMB) continue;
        if (maxSizeMB && emailSizeMB > maxSizeMB) continue;

        // Add size to email object for display
        (email as any).size = emailSize;
        filteredEmails.push(email);
      }

      console.error(
        `✅ Encontrados ${filteredEmails.length} emails no intervalo de tamanho especificado`
      );
      return filteredEmails;
    } catch (error) {
      console.error('❌ Erro na busca por tamanho:', error);
      throw error;
    }
  }

  /**
   * Save search criteria for later use
   */
  async saveSearchCriteria(name: string, criteria: any): Promise<boolean> {
    try {
      await this.savedSearchStore.save(name, criteria);
      console.error(`💾 Busca salva: ${name}`);
      return true;
    } catch (error) {
      console.error('❌ Erro ao salvar busca:', error);
      throw error;
    }
  }

  /**
   * List saved searches
   */
  async listSavedSearches(): Promise<any[]> {
    try {
      return await this.savedSearchStore.list();
    } catch (error) {
      console.error('❌ Erro ao listar buscas salvas:', error);
      throw error;
    }
  }

  /**
   * Execute a saved search
   */
  async executeSavedSearch(name: string): Promise<{
    emails: Message[];
    criteria: any;
    evidence: ReliableSearchResult<Message>;
  } | null> {
    try {
      const savedSearch = await this.savedSearchStore.get(name);
      if (!savedSearch) return null;
      const evidence = await this.advancedSearchEmailsDetailed(savedSearch.criteria);
      const emails = evidence.messages;

      console.error(`🔍 Executada busca salva "${name}": ${emails.length} emails encontrados`);

      return {
        emails,
        criteria: savedSearch.criteria,
        evidence,
      };
    } catch (error) {
      console.error(`❌ Erro ao executar busca salva "${name}":`, error);
      throw error;
    }
  }

  /**
   * Delete a saved search
   */
  async deleteSavedSearch(name: string): Promise<boolean> {
    try {
      const deleted = await this.savedSearchStore.delete(name);
      if (deleted) console.error(`🗑️ Busca salva deletada: ${name}`);
      return deleted;
    } catch (error) {
      console.error(`❌ Erro ao deletar busca salva "${name}":`, error);
      throw error;
    }
  }

  // ===============================
  // BATCH OPERATIONS
  // ===============================

  /**
   * Batch mark emails as read
   */
  async batchMarkAsRead(
    emailIds: string[],
    options: { maxConcurrent?: number } = {}
  ): Promise<Array<{ success: boolean; error?: string }>> {
    const { maxConcurrent = 5 } = options;

    console.error(`📖 Iniciando marcação em lote otimizada como lidos: ${emailIds.length} emails`);

    try {
      // Use ParallelProcessor for optimized batch processing
      const results = await this.parallelProcessor.processEmailsBatch(
        emailIds.map((id) => ({ id })),
        async (emailData) => {
          await this.markAsRead(emailData.id);
          return { success: true };
        },
        {
          priority: 'normal',
          batchSize: maxConcurrent,
          timeout: 10000,
        }
      );

      // Convert ParallelProcessor results to expected format
      const formattedResults = results.map((result) => ({
        success: result.success,
        error: result.error?.message,
      }));

      const successCount = formattedResults.filter((r) => r.success).length;
      console.error(
        `✅ Marcação em lote otimizada concluída: ${successCount}/${emailIds.length} sucessos`
      );

      // Invalidate email cache after bulk operations
      this.cacheManager.invalidateEmailCache();

      return formattedResults;
    } catch (error) {
      console.error('❌ Erro no processamento paralelo, usando fallback:', error);

      // Fallback to original implementation
      const results: Array<{ success: boolean; error?: string }> = [];

      for (let i = 0; i < emailIds.length; i += maxConcurrent) {
        const batch = emailIds.slice(i, i + maxConcurrent);

        const batchPromises = batch.map(async (emailId) => {
          try {
            await this.markAsRead(emailId);
            return { success: true };
          } catch (error) {
            console.warn(`⚠️ Falha ao marcar email ${emailId} como lido:`, error);
            return {
              success: false,
              error: error instanceof Error ? error.message : 'Erro desconhecido',
            };
          }
        });

        const batchResults = await Promise.all(batchPromises);
        results.push(...batchResults);

        if (i + maxConcurrent < emailIds.length) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }

      const successCount = results.filter((r) => r.success).length;
      console.error(
        `✅ Fallback de marcação concluído: ${successCount}/${emailIds.length} sucessos`
      );

      return results;
    }
  }

  /**
   * Batch mark emails as unread
   */
  async batchMarkAsUnread(
    emailIds: string[],
    options: { maxConcurrent?: number } = {}
  ): Promise<Array<{ success: boolean; error?: string }>> {
    const { maxConcurrent = 5 } = options;

    console.error(
      `📬 Iniciando marcação em lote otimizada como não lidos: ${emailIds.length} emails`
    );

    try {
      // Use ParallelProcessor for optimized batch processing
      const results = await this.parallelProcessor.processEmailsBatch(
        emailIds.map((id) => ({ id })),
        async (emailData) => {
          await this.markAsUnread(emailData.id);
          return { success: true };
        },
        {
          priority: 'normal',
          batchSize: maxConcurrent,
          timeout: 10000,
        }
      );

      // Convert ParallelProcessor results to expected format
      const formattedResults = results.map((result) => ({
        success: result.success,
        error: result.error?.message,
      }));

      const successCount = formattedResults.filter((r) => r.success).length;
      console.error(
        `✅ Marcação em lote otimizada concluída: ${successCount}/${emailIds.length} sucessos`
      );

      // Invalidate email cache after bulk operations
      this.cacheManager.invalidateEmailCache();

      return formattedResults;
    } catch (error) {
      console.error('❌ Erro no processamento paralelo, usando fallback:', error);

      // Fallback to original implementation
      const results: Array<{ success: boolean; error?: string }> = [];

      for (let i = 0; i < emailIds.length; i += maxConcurrent) {
        const batch = emailIds.slice(i, i + maxConcurrent);

        const batchPromises = batch.map(async (emailId) => {
          try {
            await this.markAsUnread(emailId);
            return { success: true };
          } catch (error) {
            console.warn(`⚠️ Falha ao marcar email ${emailId} como não lido:`, error);
            return {
              success: false,
              error: error instanceof Error ? error.message : 'Erro desconhecido',
            };
          }
        });

        const batchResults = await Promise.all(batchPromises);
        results.push(...batchResults);

        if (i + maxConcurrent < emailIds.length) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }

      const successCount = results.filter((r) => r.success).length;
      console.error(
        `✅ Fallback de marcação concluído: ${successCount}/${emailIds.length} sucessos`
      );

      return results;
    }
  }

  /**
   * Batch delete emails
   */
  async batchDeleteEmails(
    emailIds: string[],
    options: { permanent?: boolean; maxConcurrent?: number } = {}
  ): Promise<Array<{ success: boolean; error?: string }>> {
    const { permanent = false, maxConcurrent = 3 } = options; // Lower concurrency for delete operations
    const results: Array<{ success: boolean; error?: string }> = [];

    console.error(
      `🗑️ Iniciando deleção em lote: ${emailIds.length} emails (${permanent ? 'permanente' : 'para lixeira'})`
    );

    // Process in batches with lower concurrency for delete operations
    for (let i = 0; i < emailIds.length; i += maxConcurrent) {
      const batch = emailIds.slice(i, i + maxConcurrent);

      const batchPromises = batch.map(async (emailId) => {
        try {
          await this.deleteEmail(emailId);
          return { success: true };
        } catch (error) {
          console.warn(`⚠️ Falha ao deletar email ${emailId}:`, error);
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Erro desconhecido',
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);

      // Longer delay between batches for delete operations
      if (i + maxConcurrent < emailIds.length) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    const successCount = results.filter((r) => r.success).length;
    console.error(`✅ Deleção em lote concluída: ${successCount}/${emailIds.length} sucessos`);

    return results;
  }

  /**
   * Batch move emails to folder
   */
  async batchMoveEmails(
    emailIds: string[],
    targetFolderId: string,
    options: { maxConcurrent?: number } = {}
  ): Promise<Array<{ success: boolean; error?: string }>> {
    const { maxConcurrent = 5 } = options;
    const results: Array<{ success: boolean; error?: string }> = [];

    console.error(
      `📦 Iniciando movimentação em lote: ${emailIds.length} emails para pasta ${targetFolderId}`
    );

    // Process in batches
    for (let i = 0; i < emailIds.length; i += maxConcurrent) {
      const batch = emailIds.slice(i, i + maxConcurrent);

      const batchPromises = batch.map(async (emailId) => {
        try {
          await this.moveEmailsToFolder([emailId], targetFolderId);
          return { success: true };
        } catch (error) {
          console.warn(`⚠️ Falha ao mover email ${emailId}:`, error);
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Erro desconhecido',
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);

      // Small delay between batches
      if (i + maxConcurrent < emailIds.length) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    const successCount = results.filter((r) => r.success).length;
    console.error(`✅ Movimentação em lote concluída: ${successCount}/${emailIds.length} sucessos`);

    return results;
  }

  /**
   * Batch download all attachments from multiple emails
   */
  async batchDownloadAllAttachments(
    emailIds: string[],
    options: {
      targetDirectory?: string;
      maxConcurrent?: number;
      overwrite?: boolean;
      validateIntegrity?: boolean;
      sizeLimit?: number;
    } = {}
  ): Promise<
    Array<{
      success: boolean;
      filesDownloaded: number;
      totalSizeMB: number;
      fileNames?: string[];
      error?: string;
    }>
  > {
    const { maxConcurrent = 3, sizeLimit: _sizeLimit = 25 } = options;
    const results: Array<{
      success: boolean;
      filesDownloaded: number;
      totalSizeMB: number;
      fileNames?: string[];
      error?: string;
    }> = [];

    console.error(`📎 Iniciando download em lote de anexos: ${emailIds.length} emails`);

    // Process in batches with low concurrency for downloads
    for (let i = 0; i < emailIds.length; i += maxConcurrent) {
      const batch = emailIds.slice(i, i + maxConcurrent);

      const batchPromises = batch.map(async (emailId) => {
        try {
          const downloadResult = await this.downloadAllAttachmentsFromEmail(emailId, options);

          // Calculate total size from successful downloads
          const successfulResults = downloadResult.results.filter((r) => r.success);
          const totalSizeMB = successfulResults.length * 0.5; // Estimate 500KB per file
          const fileNames = successfulResults.map((r) => r.filename);

          return {
            success: true,
            filesDownloaded: downloadResult.successfulDownloads,
            totalSizeMB,
            fileNames,
          };
        } catch (error) {
          console.warn(`⚠️ Falha no download dos anexos do email ${emailId}:`, error);
          return {
            success: false,
            filesDownloaded: 0,
            totalSizeMB: 0,
            error: error instanceof Error ? error.message : 'Erro desconhecido',
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);

      // Longer delay between batches for download operations
      if (i + maxConcurrent < emailIds.length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    const successCount = results.filter((r) => r.success).length;
    const totalFiles = results.reduce((sum, r) => sum + r.filesDownloaded, 0);
    console.error(
      `✅ Download em lote concluído: ${successCount}/${emailIds.length} emails, ${totalFiles} arquivos`
    );

    return results;
  }

  // ===============================
  // PERFORMANCE OPTIMIZATION METHODS
  // ===============================

  /**
   * Optimized email listing with caching and intelligent field selection
   */
  async listEmailsOptimized(options: EmailListOptions = {}): Promise<Message[]> {
    const { maxResults = 10, filter, search, folder = 'inbox' } = options;

    try {
      // Generate cache key for this request
      const cacheKey = this.cacheManager.generateEmailKey('list', {
        folder,
        maxResults,
        filter,
        search,
      });

      // Try cache first for better performance
      const cached = this.cacheManager.get<Message[]>(cacheKey);
      if (cached) {
        console.error(`⚡ Cache hit: emails from ${folder} (${cached.length} emails)`);
        return cached;
      }

      // Use GraphOptimizer for enhanced performance
      const optimizedOptions = {
        folder,
        maxResults,
        search,
        filter,
        enableCache: false, // We handle caching manually
        select: this.graphOptimizer.getOptimalFields('list'),
        orderBy: search ? undefined : 'receivedDateTime desc',
      };

      console.error(`📧 Listing emails: ${maxResults} results, folder: ${folder} (optimized)`);

      const emails = await this.graphOptimizer.getOptimizedEmails(optimizedOptions);

      // Cache the results
      this.cacheManager.cacheEmails(cacheKey, emails, folder);

      console.error(`✅ Found ${emails.length} emails (with optimization)`);
      return emails;
    } catch (error) {
      console.error('❌ Error in optimized email listing:', error);
      throw error;
    }
  }

  /**
   * Optimized folder listing with caching
   */
  async listFoldersOptimized(
    includeSubfolders: boolean = true,
    maxDepth: number = 3
  ): Promise<any[]> {
    try {
      const cacheKey = `folders:optimized:${includeSubfolders}:${maxDepth}`;

      // Try cache first
      const cached = this.cacheManager.get<any[]>(cacheKey);
      if (cached) {
        console.error(`⚡ Cache hit: folder structure (${cached.length} folders)`);
        return cached;
      }

      console.error(`📁 Fetching folder structure (optimized, depth: ${maxDepth})`);

      const folders = await this.graphOptimizer.getOptimizedFolders({
        includeSubfolders,
        maxDepth,
        enableCache: false,
        select: ['id', 'displayName', 'totalItemCount', 'unreadItemCount', 'parentFolderId'],
      });

      // Cache with longer TTL for folders
      this.cacheManager.cacheFolders(cacheKey, folders);

      console.error(`✅ Found ${folders.length} folders (optimized)`);
      return folders;
    } catch (error) {
      console.error('❌ Error in optimized folder listing:', error);
      throw error;
    }
  }

  /**
   * Parallel batch email processing with intelligent concurrency
   */
  async processBatchEmailsParallel(
    emails: any[],
    operation: (email: any) => Promise<any>,
    options: {
      batchSize?: number;
      priority?: 'low' | 'normal' | 'high' | 'critical';
      timeout?: number;
    } = {}
  ): Promise<any[]> {
    const { batchSize = 10, priority = 'normal', timeout = 15000 } = options;

    console.error(`🔄 Processing ${emails.length} emails in parallel (batch: ${batchSize})`);

    try {
      const results = await this.parallelProcessor.processEmailsBatch(emails, operation, {
        priority,
        batchSize,
        timeout,
      });

      const successCount = results.filter((r) => r.success).length;
      console.error(
        `✅ Parallel processing completed: ${successCount}/${emails.length} successful`
      );

      return results.filter((r) => r.success).map((r) => r.result);
    } catch (error) {
      console.error('❌ Error in parallel email processing:', error);
      throw error;
    }
  }

  /**
   * Advanced search with optimization and result caching
   */
  async advancedSearchOptimized(options: {
    query: string;
    folders?: string[];
    searchIn?: ('subject' | 'body' | 'from' | 'to')[];
    dateRange?: { start: string; end: string };
    importance?: 'low' | 'normal' | 'high';
    hasAttachments?: boolean;
    isRead?: boolean;
    maxResults?: number;
  }): Promise<Message[]> {
    const {
      query,
      folders = ['inbox'],
      searchIn = ['subject', 'from'],
      dateRange,
      importance,
      hasAttachments,
      isRead,
      maxResults = 50,
    } = options;

    try {
      // Generate cache key for search
      const cacheKey = this.cacheManager.generateEmailKey('search', {
        query,
        folders,
        searchIn,
        dateRange,
        importance,
        hasAttachments,
        isRead,
        maxResults,
      });

      // Try cache first
      const cached = this.cacheManager.get<Message[]>(cacheKey);
      if (cached) {
        console.error(`⚡ Cache hit: search results (${cached.length} emails)`);
        return cached;
      }

      console.error(`🔍 Advanced search: "${query}" in ${folders.length} folder(s)`);

      // Build optimized search filter
      const searchFilter = this.graphOptimizer.optimizeSearchQuery(query, {
        searchIn,
        dateRange,
        importance,
        hasAttachments,
        isRead,
      });

      // Execute search across folders in parallel
      const searchQueries = folders.map((folder) => ({
        query: searchFilter,
        folder,
        options: { maxResults: Math.ceil(maxResults / folders.length) },
      }));

      const allResults = await this.parallelProcessor.processSearchQueriesBatch(
        searchQueries,
        async (queryData: any) => {
          return await this.graphOptimizer.getOptimizedEmails({
            folder: queryData.folder,
            filter: queryData.query,
            maxResults: queryData.options.maxResults,
            select: this.graphOptimizer.getOptimalFields('search'),
          });
        },
        {
          mergeResults: true,
          deduplicate: true,
          maxResultsPerQuery: maxResults,
        }
      );

      // Limit final results
      const limitedResults = allResults.slice(0, maxResults);

      // Cache results with complexity-based TTL
      const complexity = folders.length > 2 || searchIn.length > 2 ? 'complex' : 'moderate';
      this.cacheManager.cacheSearchResults(cacheKey, limitedResults, complexity);

      console.error(`✅ Advanced search completed: ${limitedResults.length} results`);
      return limitedResults;
    } catch (error) {
      console.error('❌ Error in advanced optimized search:', error);
      throw error;
    }
  }

  /**
   * Intelligent cache invalidation based on operations
   */
  invalidateRelevantCache(operation: 'email' | 'folder' | 'all', context?: string): void {
    switch (operation) {
      case 'email':
        this.cacheManager.invalidateEmailCache(context);
        break;
      case 'folder':
        this.cacheManager.invalidateFolderCache();
        break;
      case 'all':
        this.cacheManager.clear();
        break;
    }
  }

  /**
   * Get performance statistics
   */
  getPerformanceStats(): {
    cache: any;
    graphOptimizer: any;
    parallelProcessor: any;
  } {
    return {
      cache: this.cacheManager.getStats(),
      graphOptimizer: this.graphOptimizer.getOptimizationStats(),
      parallelProcessor: this.parallelProcessor.getMetrics(),
    };
  }

  /**
   * Email cleanup wizard
   */
  async emailCleanupWizard(
    options: {
      dryRun?: boolean;
      olderThanDays?: number;
      deleteRead?: boolean;
      deleteLargeAttachments?: boolean;
      attachmentSizeLimitMB?: number;
      excludeFolders?: string[];
      maxEmails?: number;
    } = {}
  ): Promise<{
    emailsAnalyzed: number;
    emailsToClean: number;
    emailsDeleted: number;
    spaceSavedMB: number;
    categories: Record<string, number>;
    warnings: string[];
  }> {
    const {
      dryRun = true,
      olderThanDays = 30,
      deleteRead = false,
      deleteLargeAttachments = false,
      attachmentSizeLimitMB = 10,
      excludeFolders = ['sent', 'drafts'],
      maxEmails = 100,
    } = options;

    console.error(`🧹 Iniciando assistente de limpeza (${dryRun ? 'simulação' : 'execução'})`);

    const result = {
      emailsAnalyzed: 0,
      emailsToClean: 0,
      emailsDeleted: 0,
      spaceSavedMB: 0,
      categories: {} as Record<string, number>,
      warnings: [] as string[],
    };

    try {
      // Get all folders
      const folders = await this.listFolders(false, 1);
      const targetFolders = folders.filter(
        (folder) =>
          !excludeFolders.some(
            (excluded) =>
              folder.displayName?.toLowerCase().includes(excluded) ||
              folder.id?.toLowerCase().includes(excluded)
          )
      );

      if (targetFolders.length === 0) {
        result.warnings.push('Nenhuma pasta encontrada para limpeza');
        return result;
      }

      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

      for (const folder of targetFolders) {
        if (result.emailsAnalyzed >= maxEmails) break;

        try {
          const emails = await this.listEmails({
            maxResults: Math.min(50, maxEmails - result.emailsAnalyzed),
            folder: folder.displayName,
          });

          for (const email of emails) {
            if (result.emailsAnalyzed >= maxEmails) break;

            result.emailsAnalyzed++;

            let shouldClean = false;
            let category = 'outros';

            // Check age
            if (email.receivedDateTime) {
              const emailDate = new Date(email.receivedDateTime);
              if (emailDate < cutoffDate) {
                shouldClean = true;
                category = 'antigos';
              }
            }

            // Check read status
            if (deleteRead && email.isRead) {
              shouldClean = true;
              category = 'lidos';
            }

            // Check attachment size
            if (deleteLargeAttachments && email.hasAttachments) {
              try {
                const attachments = await this.listAttachments(email.id!);
                const totalSize = attachments.reduce((sum, att) => sum + (att.size || 0), 0);
                const sizeMB = totalSize / (1024 * 1024);

                if (sizeMB > attachmentSizeLimitMB) {
                  shouldClean = true;
                  category = 'anexos_grandes';
                }
              } catch (attachmentError) {
                console.warn(`⚠️ Erro ao verificar anexos do email ${email.id}:`, attachmentError);
              }
            }

            if (shouldClean) {
              result.emailsToClean++;
              result.categories[category] = (result.categories[category] || 0) + 1;

              // Estimate space saved (rough calculation)
              const bodySize = (email.body?.content?.length || email.bodyPreview?.length || 0) * 2;
              result.spaceSavedMB += bodySize / (1024 * 1024);

              if (!dryRun) {
                try {
                  await this.deleteEmail(email.id!);
                  result.emailsDeleted++;
                } catch (deleteError) {
                  console.warn(`⚠️ Falha ao deletar email ${email.id}:`, deleteError);
                  result.warnings.push(`Falha ao deletar email: ${email.subject || 'sem assunto'}`);
                }
              }
            }
          }
        } catch (folderError) {
          console.warn(`⚠️ Erro ao processar pasta ${folder.displayName}:`, folderError);
          result.warnings.push(`Erro ao processar pasta: ${folder.displayName}`);
        }
      }

      if (!dryRun) {
        result.emailsDeleted = result.emailsToClean;
      }

      console.error(
        `✅ Assistente de limpeza concluído: ${result.emailsToClean} emails ${dryRun ? 'identificados' : 'deletados'}`
      );
      return result;
    } catch (error) {
      console.error('❌ Erro no assistente de limpeza:', error);
      throw error;
    }
  }

  /**
   * Get comprehensive optimization statistics
   */
  getOptimizationReport(): {
    performance: any;
    cacheEfficiency: any;
    recommendations: string[];
  } {
    const stats = this.getPerformanceStats();
    const recommendations: string[] = [];

    // Analyze cache efficiency
    if (stats.cache.hitRate < 50) {
      recommendations.push(
        'Cache hit rate is low. Consider warming up cache with common operations.'
      );
    }

    if (stats.parallelProcessor.averageProcessingTime > 5000) {
      recommendations.push(
        'High processing times detected. Consider reducing batch sizes or optimizing operations.'
      );
    }

    if (stats.graphOptimizer.queuedRequests > 20) {
      recommendations.push(
        'High request queue detected. Consider enabling more aggressive batching.'
      );
    }

    return {
      performance: stats,
      cacheEfficiency: {
        ...stats.cache,
        efficiency:
          stats.cache.hitRate > 70
            ? 'excellent'
            : stats.cache.hitRate > 50
              ? 'good'
              : 'needs_improvement',
      },
      recommendations,
    };
  }

  /**
   * Warm up cache with common patterns
   */
  async warmUpCache(): Promise<void> {
    console.error('🔥 Warming up cache with common patterns...');
    await this.cacheManager.preloadCommonPatterns(this);
    console.error('✅ Cache warm-up completed');
  }

  /**
   * Reset all optimizations and clear caches
   */
  resetOptimizations(): void {
    console.error('🔄 Resetting all optimizations...');
    this.cacheManager.clear();
    this.graphOptimizer.reset();
    this.parallelProcessor.clear();
    console.error('✅ Optimizations reset completed');
  }

  /**
   * Graceful shutdown and cleanup of resources
   */
  destroy(): void {
    console.error('💥 Shutting down EmailService optimizations...');

    try {
      this.cacheManager.destroy();
      this.graphOptimizer.reset();
      this.parallelProcessor.destroy();

      console.error('✅ EmailService cleanup completed');
    } catch (error) {
      console.error('❌ Error during EmailService cleanup:', error);
    }
  }
}
