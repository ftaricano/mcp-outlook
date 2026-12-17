import { z } from 'zod';
import { PLAIN_TEXT_HARD_MAX_BYTES } from '../utils/plainTextSanitizer.js';
import { MAX_SEND_FILE_ATTACHMENTS } from '../services/emailService.js';

/**
 * Runtime validation schemas for all 42 MCP tool inputs.
 *
 * These mirror the JSON Schema semantics that were previously declared inline
 * in HandlerRegistry.ts, while adding sensible runtime constraints (email
 * format, non-empty strings, array bounds, integer/nonnegative numerics).
 */

// ---------------------------------------------------------------------------
// Common primitives
// ---------------------------------------------------------------------------

const emailAddress = z.string().email();
const emailAddressList = z.array(emailAddress).min(1);

const nonNegativeInt = z.number().int().nonnegative();
const positiveInt = z.number().int().positive();
// Caller-controlled fan-out. Capped so a single call cannot spawn an unbounded
// number of concurrent Graph requests (socket/throttle exhaustion); 20 matches
// the Graph $batch ceiling.
const boundedConcurrency = z.number().int().positive().max(20);
// Inline base64 attachment payloads are bounded to stop a single request from
// forcing a huge Buffer allocation; large files must go through the hybrid file
// tools (send_email_with_file / send_email_from_attachment).
const MAX_INLINE_ATTACHMENT_CHARS = 50 * 1024 * 1024;

const nonEmptyString = z.string().min(1);

// ISO-8601 date or datetime. Date bounds (dateFrom/dateTo, dateRange) are
// interpolated UNQUOTED into an OData `$filter` (`receivedDateTime ge <value>`),
// so a value like "2025-01-01 or isRead eq false" would inject extra filter
// clauses. Pin to a strict ISO shape so only well-formed dates reach the filter
// builder.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const isoDateString = z
  .string()
  .regex(ISO_DATE_RE, 'must be an ISO-8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)');

const templateTheme = z.enum(['professional', 'modern', 'minimal', 'corporate']);

// Shared optional template customization fields. Kept here as a reusable shape
// so every schema that accepts template rendering can carry them — otherwise
// the zod strip default silently drops branding fields on the way to the
// handler (see EmailHandler.handleSendEmail / handleCreateDraft).
const templateCustomizationShape = {
  companyName: z.string().optional(),
  logoUrl: z.string().optional(),
  emailTitle: z.string().optional(),
  signature: z.string().optional(),
} as const;

const stringOrStringArray = z.union([nonEmptyString, z.array(nonEmptyString).min(1)]);

// Accept either string or number for free-text search fields. The outlook CLI
// (scripts/outlook.js) coerces digit-only flag values to JS numbers, so an
// invoice ID like 100151515 reaches the schema as a number and crashes
// plain z.string() with "expected string, received number".
const searchString = z.union([z.string(), z.number()]).transform((v) => String(v));

const folderName = z.string().min(1);

// Folder reference: a well-known name ("inbox", "sentitems", …) OR a Graph
// folder id. These values are interpolated into the Graph URL *path*
// (`/mailFolders/${folder}/messages`), so they must not carry URL
// metacharacters the Graph SDK would re-parse: a `?` in this segment lets a
// caller smuggle real OData query params (e.g. `$expand=attachments(...)`) and
// pull attachment bytes the server's field projection deliberately omits. We
// reject `? # % whitespace \ NUL` and any `..` segment, while still allowing the
// `/ + = - _` that real base64 folder ids contain. Defense-in-depth on top of
// the pinned `/users/<mailbox>` prefix.
const FOLDER_REF_FORBIDDEN = /[?#%\s\\\x00]|\.\./;
const folderRef = z
  .string()
  .min(1)
  // Reject URL metacharacters and relative-path segments. A bare "." / ".." is
  // rejected too — URL normalization rewrites it into a different Graph route
  // even when percent-encoded.
  .refine((v) => !FOLDER_REF_FORBIDDEN.test(v) && v !== '.', {
    message:
      'folder must not contain URL metacharacters (?, #, %, whitespace, backslash) or "." / ".." segments',
  });
const optionalFolderRef = folderRef.optional();

const attachmentInput = z.object({
  name: nonEmptyString,
  contentType: nonEmptyString,
  content: nonEmptyString.max(
    MAX_INLINE_ATTACHMENT_CHARS,
    'attachment content too large; use send_email_with_file / send_email_from_attachment'
  ),
  size: nonNegativeInt.optional(),
});

const dateRange = z
  .object({
    from: isoDateString.optional(),
    to: isoDateString.optional(),
  })
  .optional();

const organizeRule = z.object({
  name: z.string().optional(),
  targetFolderId: optionalFolderRef,
  subjectContains: z.array(z.string()).optional(),
  fromContains: z.array(z.string()).optional(),
  olderThanDays: z.number().optional(),
});

const searchCriteria = z
  .object({
    query: searchString.optional(),
    sender: z.string().optional(),
    subject: searchString.optional(),
    dateFrom: isoDateString.optional(),
    dateTo: isoDateString.optional(),
    hasAttachments: z.boolean().optional(),
    isRead: z.boolean().optional(),
    folder: optionalFolderRef,
  })
  .optional();

// ---------------------------------------------------------------------------
// 1. Email Management (9 tools)
// ---------------------------------------------------------------------------

const listEmailsSchema = z.object({
  limit: nonNegativeInt.max(50).optional(),
  skip: nonNegativeInt.optional(),
  folder: optionalFolderRef,
  search: searchString.optional(),
});

const sendEmailSchema = z.object({
  noRetry: z.boolean().optional(),
  to: emailAddressList,
  subject: nonEmptyString,
  body: nonEmptyString,
  cc: z.array(emailAddress).optional(),
  bcc: z.array(emailAddress).optional(),
  attachments: z.array(attachmentInput).max(50).optional(),
  useTemplate: z.boolean().optional(),
  templateTheme: templateTheme.optional(),
  ...templateCustomizationShape,
});

const replyToEmailSchema = z.object({
  emailId: nonEmptyString,
  body: nonEmptyString,
  replyAll: z.boolean().optional(),
  cc: z.array(emailAddress).optional(),
});

const createDraftSchema = z.object({
  to: emailAddressList,
  subject: nonEmptyString,
  body: nonEmptyString,
  cc: z.array(emailAddress).optional(),
  bcc: z.array(emailAddress).optional(),
  attachments: z.array(attachmentInput).max(50).optional(),
  useTemplate: z.boolean().optional(),
  templateTheme: templateTheme.optional(),
  ...templateCustomizationShape,
});

const createReplyDraftSchema = z.object({
  emailId: nonEmptyString,
  body: nonEmptyString,
  replyAll: z.boolean().optional(),
  useTemplate: z.boolean().optional(),
  templateTheme: templateTheme.optional(),
  ...templateCustomizationShape,
});

const markAsReadSchema = z.object({ emailId: nonEmptyString });
const markAsUnreadSchema = z.object({ emailId: nonEmptyString });
const deleteEmailSchema = z.object({ emailId: nonEmptyString });
const summarizeEmailSchema = z.object({ emailId: nonEmptyString });

// Strict: an unknown key is refused rather than silently dropped, so a caller
// cannot believe it asked for something (raw HTML, attachments) it did not get.
const getEmailTextSchema = z
  .object({
    emailId: nonEmptyString,
    maxBytes: z.number().int().min(1).max(PLAIN_TEXT_HARD_MAX_BYTES).optional(),
  })
  .strict();

const summarizeEmailsBatchSchema = z.object({
  limit: nonNegativeInt.max(20).optional(),
  skip: nonNegativeInt.optional(),
  folder: optionalFolderRef,
  priorityOnly: z.boolean().optional(),
});

const listUsersSchema = z.object({
  limit: nonNegativeInt.optional(),
  search: searchString.optional(),
});

// ---------------------------------------------------------------------------
// 2. Attachment Management (9 tools, basic + advanced)
// ---------------------------------------------------------------------------

const listAttachmentsSchema = z.object({ emailId: nonEmptyString });

const downloadAttachmentSchema = z.object({
  emailId: nonEmptyString,
  attachmentId: nonEmptyString,
  includeMetadata: z.boolean().optional(),
});

const downloadAttachmentToFileSchema = z.object({
  emailId: nonEmptyString,
  attachmentId: nonEmptyString,
  targetDirectory: z.string().optional(),
  customFilename: z.string().optional(),
  overwrite: z.boolean().optional(),
  validateIntegrity: z.boolean().optional(),
});

const downloadAllAttachmentsSchema = z.object({
  emailId: nonEmptyString,
  targetDirectory: z.string().optional(),
  overwrite: z.boolean().optional(),
  validateIntegrity: z.boolean().optional(),
  maxConcurrent: boundedConcurrency.optional(),
});

const listDownloadedFilesSchema = z.object({}).strict();
const getDownloadDirectoryInfoSchema = z.object({}).strict();

const cleanupOldDownloadsSchema = z.object({
  daysOld: nonNegativeInt.optional(),
  dryRun: z.boolean().optional(),
});

const exportEmailAsAttachmentSchema = z.object({
  emailId: nonEmptyString,
  format: z.enum(['eml', 'msg']).optional(),
});

const encodeFileForAttachmentSchema = z.object({
  filePath: nonEmptyString,
  customFilename: z.string().optional(),
});

// ---------------------------------------------------------------------------
// 3. Hybrid Functions (2 tools)
// ---------------------------------------------------------------------------

const sendEmailFromAttachmentSchema = z.object({
  sourceEmailId: nonEmptyString,
  attachmentId: nonEmptyString,
  to: emailAddressList,
  subject: nonEmptyString,
  body: nonEmptyString,
  cc: z.array(emailAddress).optional(),
  bcc: z.array(emailAddress).optional(),
  useTemplate: z.boolean().optional(),
  templateTheme: templateTheme.optional(),
  // templateCustomizationShape is spread here for schema consistency so zod
  // does not strip these fields in transit. The hybrid handler currently does
  // not forward them to templateOptions; that wiring is a follow-up task.
  ...templateCustomizationShape,
  keepOriginalFile: z.boolean().optional(),
  customFilename: z.string().optional(),
});

const trimmedNonEmptyPath = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, { message: 'file path must not be blank' });

const sendEmailWithFileSchema = z
  .object({
    filePath: trimmedNonEmptyPath.optional(),
    filePaths: z.array(trimmedNonEmptyPath).min(1).max(MAX_SEND_FILE_ATTACHMENTS).optional(),
    to: emailAddressList,
    subject: nonEmptyString,
    body: nonEmptyString,
    cc: z.array(emailAddress).optional(),
    bcc: z.array(emailAddress).optional(),
    useTemplate: z.boolean().optional(),
    templateTheme: templateTheme.optional(),
    // see note on sendEmailFromAttachmentSchema above
    ...templateCustomizationShape,
    customFilename: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const hasSingle = data.filePath !== undefined;
    const hasMany = data.filePaths !== undefined;
    if (hasSingle === hasMany) {
      ctx.addIssue({
        code: 'custom',
        path: hasSingle ? ['filePaths'] : ['filePath'],
        message: hasSingle
          ? 'Provide either filePath or filePaths, not both'
          : 'Either filePath or filePaths is required',
      });
    }
    if (data.filePaths) {
      const seen = new Set<string>();
      for (let i = 0; i < data.filePaths.length; i++) {
        const key = data.filePaths[i].trim();
        if (seen.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['filePaths', i],
            message: 'Duplicate file path in filePaths',
          });
        }
        seen.add(key);
      }
      if (data.filePaths.length > 1 && data.customFilename) {
        ctx.addIssue({
          code: 'custom',
          path: ['customFilename'],
          message: 'customFilename cannot be used with multiple filePaths',
        });
      }
    }
  });

// ---------------------------------------------------------------------------
// 4. Folder Management (7 tools)
// ---------------------------------------------------------------------------

const listFoldersSchema = z.object({
  includeSubfolders: z.boolean().optional(),
  maxDepth: positiveInt.optional(),
});

const createFolderSchema = z.object({
  folderName,
  parentFolderId: optionalFolderRef,
});

const moveEmailsToFolderSchema = z.object({
  emailIds: stringOrStringArray,
  targetFolderId: folderRef,
});

const copyEmailsToFolderSchema = z.object({
  emailIds: stringOrStringArray,
  targetFolderId: folderRef,
});

const deleteFolderSchema = z.object({
  folderId: folderRef,
  permanent: z.boolean().optional(),
});

const getFolderStatsSchema = z.object({
  folderId: folderRef,
  includeSubfolders: z.boolean().optional(),
});

const organizeEmailsByRulesSchema = z.object({
  sourceFolderId: folderRef,
  rules: z.array(organizeRule).optional(),
  dryRun: z.boolean().optional(),
  maxEmails: positiveInt.optional(),
});

// ---------------------------------------------------------------------------
// 5. Advanced Search (6 tools)
// ---------------------------------------------------------------------------

const advancedSearchSchema = z.object({
  query: searchString.optional(),
  sender: z.string().optional(),
  subject: searchString.optional(),
  dateFrom: isoDateString.optional(),
  dateTo: isoDateString.optional(),
  hasAttachments: z.boolean().optional(),
  isRead: z.boolean().optional(),
  folder: optionalFolderRef,
  maxResults: positiveInt.optional(),
  maxPages: positiveInt.optional(),
  scanLimit: positiveInt.optional(),
  sortBy: z.enum(['receivedDateTime', 'subject', 'from']).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
});

const searchBySenderDomainSchema = z.object({
  domain: nonEmptyString,
  maxResults: positiveInt.optional(),
  includeSubdomains: z.boolean().optional(),
  folder: optionalFolderRef,
  dateRange,
});

const searchByAttachmentTypeSchema = z.object({
  fileTypes: stringOrStringArray,
  maxResults: positiveInt.optional(),
  folder: optionalFolderRef,
  sizeLimit: z.number().nonnegative().optional(),
  dateRange,
});

const findDuplicateEmailsSchema = z.object({
  criteria: z.enum(['subject', 'sender', 'subject+sender']).optional(),
  folder: optionalFolderRef,
  maxResults: positiveInt.optional(),
  includeRead: z.boolean().optional(),
  dateRange,
});

const searchBySizeSchema = z.object({
  minSizeMB: z.number().nonnegative().optional(),
  maxSizeMB: z.number().nonnegative().optional(),
  folder: optionalFolderRef,
  maxResults: positiveInt.optional(),
  includeAttachments: z.boolean().optional(),
});

const savedSearchesSchema = z.object({
  action: z.enum(['save', 'list', 'execute', 'delete']),
  name: z
    .string()
    .refine((name) => !['__proto__', 'prototype', 'constructor'].includes(name), {
      message: 'reserved saved-search name',
    })
    .optional(),
  searchCriteria,
});

// ---------------------------------------------------------------------------
// 6. Batch Operations (6 tools)
// ---------------------------------------------------------------------------

const emailIdsBatch = (max: number) =>
  z.union([nonEmptyString, z.array(nonEmptyString).min(1).max(max)]);

const batchMarkAsReadSchema = z.object({
  emailIds: emailIdsBatch(100),
  maxConcurrent: boundedConcurrency.optional(),
});

const batchMarkAsUnreadSchema = z.object({
  emailIds: emailIdsBatch(100),
  maxConcurrent: boundedConcurrency.optional(),
});

const batchDeleteEmailsSchema = z.object({
  emailIds: emailIdsBatch(50),
  permanent: z.boolean().optional(),
  maxConcurrent: boundedConcurrency.optional(),
});

const batchMoveEmailsSchema = z.object({
  emailIds: emailIdsBatch(100),
  targetFolderId: folderRef,
  maxConcurrent: boundedConcurrency.optional(),
  validateTarget: z.boolean().optional(),
});

const batchDownloadAttachmentsSchema = z.object({
  emailIds: emailIdsBatch(20),
  targetDirectory: z.string().optional(),
  maxConcurrent: boundedConcurrency.optional(),
  overwrite: z.boolean().optional(),
  validateIntegrity: z.boolean().optional(),
  sizeLimit: z.number().nonnegative().optional(),
});

const emailCleanupWizardSchema = z.object({
  dryRun: z.boolean().optional(),
  olderThanDays: nonNegativeInt.optional(),
  deleteRead: z.boolean().optional(),
  deleteLargeAttachments: z.boolean().optional(),
  attachmentSizeLimitMB: z.number().nonnegative().optional(),
  excludeFolders: z.array(z.string()).optional(),
  maxEmails: positiveInt.optional(),
});

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const toolSchemas: Record<string, z.ZodTypeAny> = {
  // Email Management
  list_emails: listEmailsSchema,
  send_email: sendEmailSchema,
  create_draft: createDraftSchema,
  reply_to_email: replyToEmailSchema,
  create_reply_draft: createReplyDraftSchema,
  mark_as_read: markAsReadSchema,
  mark_as_unread: markAsUnreadSchema,
  delete_email: deleteEmailSchema,
  summarize_email: summarizeEmailSchema,
  get_email_text: getEmailTextSchema,
  summarize_emails_batch: summarizeEmailsBatchSchema,
  list_users: listUsersSchema,

  // Attachment Management
  list_attachments: listAttachmentsSchema,
  download_attachment: downloadAttachmentSchema,
  download_attachment_to_file: downloadAttachmentToFileSchema,
  download_all_attachments: downloadAllAttachmentsSchema,
  list_downloaded_files: listDownloadedFilesSchema,
  get_download_directory_info: getDownloadDirectoryInfoSchema,
  cleanup_old_downloads: cleanupOldDownloadsSchema,
  export_email_as_attachment: exportEmailAsAttachmentSchema,
  encode_file_for_attachment: encodeFileForAttachmentSchema,

  // Hybrid
  send_email_from_attachment: sendEmailFromAttachmentSchema,
  send_email_with_file: sendEmailWithFileSchema,

  // Folder Management
  list_folders: listFoldersSchema,
  create_folder: createFolderSchema,
  move_emails_to_folder: moveEmailsToFolderSchema,
  copy_emails_to_folder: copyEmailsToFolderSchema,
  delete_folder: deleteFolderSchema,
  get_folder_stats: getFolderStatsSchema,
  organize_emails_by_rules: organizeEmailsByRulesSchema,

  // Advanced Search
  advanced_search: advancedSearchSchema,
  search_by_sender_domain: searchBySenderDomainSchema,
  search_by_attachment_type: searchByAttachmentTypeSchema,
  find_duplicate_emails: findDuplicateEmailsSchema,
  search_by_size: searchBySizeSchema,
  saved_searches: savedSearchesSchema,

  // Batch Operations
  batch_mark_as_read: batchMarkAsReadSchema,
  batch_mark_as_unread: batchMarkAsUnreadSchema,
  batch_delete_emails: batchDeleteEmailsSchema,
  batch_move_emails: batchMoveEmailsSchema,
  batch_download_attachments: batchDownloadAttachmentsSchema,
  email_cleanup_wizard: emailCleanupWizardSchema,
};

/**
 * Validate tool input at runtime using the zod schema registered for the
 * given tool name. Returns a tagged union so callers can pattern-match on
 * success without try/catch on ZodError.
 */
export function validateToolInput(
  toolName: string,
  args: unknown
): { ok: true; data: any } | { ok: false; error: string } {
  const schema = toolSchemas[toolName];
  if (!schema) {
    return { ok: false, error: `Unknown tool: ${toolName}` };
  }

  const parsed = schema.safeParse(args ?? {});
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }

  const flattened = parsed.error.issues
    .map((err) => {
      const path = err.path.length > 0 ? err.path.join('.') : '(root)';
      return `${path}: ${err.message}`;
    })
    .join('; ');

  return { ok: false, error: flattened };
}
