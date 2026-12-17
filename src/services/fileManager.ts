import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { PathGuard } from '../security/pathGuard.js';

const MAX_FILESYSTEM_NAME_BYTES = 255;
const TEMP_UUID_CHARS = 36;
export const MAX_FILE_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15MB per file

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

/**
 * FileManager - Gerencia downloads e salvamento de arquivos grandes
 * Otimizado para trabalhar com anexos do Microsoft Graph via MCP
 *
 * Every path that enters this class comes from `pathGuard`, which enforces
 * the allowlist / symlink / denylist rules. If you add a new fs entry point,
 * route it through pathGuard.resolveSafe() or pathGuard.resolveTargetDirectory()
 * first. No exceptions.
 */
export class FileManager {
  private readonly downloadDir: string;
  private readonly pathGuard: PathGuard;

  constructor(pathGuard: PathGuard, options: { ensureDownloadDirectory?: boolean } = {}) {
    this.pathGuard = pathGuard;
    this.downloadDir = pathGuard.getDownloadRoot();
    if (options.ensureDownloadDirectory !== false) {
      this.ensureDownloadDirectory();
    }
  }

  /**
   * Garante que o diretório de downloads existe
   */
  private ensureDownloadDirectory(): void {
    if (!fs.existsSync(this.downloadDir)) {
      fs.mkdirSync(this.downloadDir, { recursive: true });
      console.error(`📁 Diretório criado: ${this.downloadDir}`);
    }
  }

  /**
   * Salva um arquivo de forma otimizada, evitando manter todo o conteúdo em memória
   */
  async saveAttachmentToDisk(
    attachment: {
      name: string;
      contentType: string;
      contentBytes: string;
      size: number;
      id?: string;
    },
    options: {
      filename?: string;
      overwrite?: boolean;
      validateIntegrity?: boolean;
      targetDirectory?: string;
    } = {}
  ): Promise<{
    success: boolean;
    filename: string;
    filePath: string;
    relativePath: string;
    originalSize: number;
    savedSize: number;
    integrity: boolean;
    errorCode?: 'FILE_WRITE_FAILED';
    error?: string;
  }> {
    try {
      // pathGuard enforces that targetDirectory lives inside the download
      // root. Without this, an LLM could aim the writer at /tmp, /etc, or
      // anywhere the process can write.
      const targetDir = this.pathGuard.resolveTargetDirectory(options.targetDirectory);
      this.ensureDirectoryExists(targetDir);

      // Sanitize regardless of allowlist as defence-in-depth: an operator
      // who extends the allowlist shouldn't accidentally allow "../" in a
      // filename to escape targetDir either.
      const rawFilename = options.filename || attachment.name;
      const filename = this.sanitizeFilename(rawFilename);
      const candidatePath = path.join(targetDir, filename);
      // Final belt-and-braces: reject if path.join lets us out of targetDir.
      const resolvedCandidate = path.resolve(candidatePath);
      if (
        resolvedCandidate !== path.resolve(targetDir) &&
        !resolvedCandidate.startsWith(path.resolve(targetDir) + path.sep)
      ) {
        throw new Error(`filename escapes targetDir: ${filename}`);
      }
      const temporaryPath = path.join(targetDir, `.${filename}.${process.pid}.${randomUUID()}.tmp`);

      console.error('💾 Iniciando salvamento otimizado...');
      console.error(`   Arquivo: ${filename}`);
      console.error(`   Tamanho original: ${attachment.size} bytes`);
      console.error(`   Destino: ${resolvedCandidate}`);

      // Write completely to a private create-only temp file. Publication is
      // atomic below, so callers never observe a partial attachment.
      const result = await this.saveBase64ToFileOptimized(
        attachment.contentBytes,
        temporaryPath,
        attachment.size
      );
      if (!result.success) {
        return {
          success: false,
          filename: '',
          filePath: '',
          relativePath: '',
          originalSize: attachment.size,
          savedSize: 0,
          integrity: false,
          errorCode: 'FILE_WRITE_FAILED',
          error: result.error,
        };
      }

      let filePath: string;
      try {
        if (options.overwrite) {
          await fs.promises.rename(temporaryPath, resolvedCandidate);
          filePath = resolvedCandidate;
        } else {
          filePath = await this.publishWithoutClobber(temporaryPath, targetDir, filename);
        }
      } catch (error) {
        await fs.promises.unlink(temporaryPath).catch(() => undefined);
        throw error;
      }

      // Validação de integridade opcional
      let integrity = true;
      if (options.validateIntegrity) {
        integrity = await this.validateFileIntegrity(filePath, attachment.size);
        console.error(`🔍 Integridade: ${integrity ? '✅ OK' : '❌ FALHA'}`);
      }

      return {
        success: result.success,
        filename: path.basename(filePath),
        filePath,
        relativePath: path.relative(this.downloadDir, filePath).split(path.sep).join('/'),
        originalSize: attachment.size,
        savedSize: result.fileSize,
        integrity,
        error: result.error,
      };
    } catch (error) {
      console.error('❌ Erro no FileManager:', error);
      return {
        success: false,
        filename: '',
        filePath: '',
        relativePath: '',
        originalSize: attachment.size,
        savedSize: 0,
        integrity: false,
        errorCode: 'FILE_WRITE_FAILED',
        error: error instanceof Error ? error.message : 'Erro desconhecido',
      };
    }
  }

  private async publishWithoutClobber(
    temporaryPath: string,
    targetDirectory: string,
    preferredFilename: string
  ): Promise<string> {
    const extension = path.extname(preferredFilename);
    const stem = path.basename(preferredFilename, extension);

    for (let index = 0; index <= 1_000; index += 1) {
      const candidateName = index === 0 ? preferredFilename : `${stem}_${index}${extension}`;
      const candidatePath = path.join(targetDirectory, candidateName);
      try {
        await fs.promises.link(temporaryPath, candidatePath);
        try {
          await fs.promises.unlink(temporaryPath);
        } catch (error) {
          await fs.promises.unlink(candidatePath).catch(() => undefined);
          throw error;
        }
        return candidatePath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
    }

    throw new Error('Unable to allocate a collision-free attachment filename');
  }

  /** Salva Base64 em blocos para um arquivo temporário create-only. */
  private async saveBase64ToFileOptimized(
    base64Content: string,
    filePath: string,
    _expectedSize: number
  ): Promise<{ success: boolean; fileSize: number; error?: string }> {
    // Base64 arrives as a single string, not a stream, so the chunking
    // below is only about back-pressuring writes — we still hold the full
    // base64 in memory. For attachments under Graph's ~15MB cap this is
    // fine. Callers can swap to a streaming pipeline later if we grow.
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(filePath, 'wx', 0o600);
      const chunkSize = 8192;
      for (let offset = 0; offset < base64Content.length; offset += chunkSize) {
        const buffer = Buffer.from(base64Content.slice(offset, offset + chunkSize), 'base64');
        let written = 0;
        while (written < buffer.length) {
          const result = await handle.write(buffer, written);
          if (result.bytesWritten <= 0) throw new Error('Attachment write made no progress');
          written += result.bytesWritten;
        }
      }
      const stats = await handle.stat();
      await handle.close();
      handle = undefined;
      console.error(`✅ Arquivo preparado: ${stats.size} bytes`);
      return { success: true, fileSize: stats.size };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.promises.unlink(filePath).catch(() => undefined);
      console.error('❌ Erro na escrita atômica:', error);
      return {
        success: false,
        fileSize: 0,
        error: error instanceof Error ? error.message : 'Erro na conversão',
      };
    }
  }

  /**
   * Valida a integridade do arquivo salvo
   */
  private async validateFileIntegrity(filePath: string, expectedSize: number): Promise<boolean> {
    try {
      const stats = fs.statSync(filePath);
      const actualSize = stats.size;

      // Tolerância de 5% para diferenças de encoding
      const tolerance = Math.max(1000, expectedSize * 0.05);
      const sizeDifference = Math.abs(actualSize - expectedSize);

      const isValid = sizeDifference <= tolerance;

      if (!isValid) {
        console.warn(
          `⚠️  Diferença de tamanho: esperado ${expectedSize}, atual ${actualSize} (diferença: ${sizeDifference})`
        );
      }

      return isValid;
    } catch (error) {
      console.error('❌ Erro na validação:', error);
      return false;
    }
  }

  /**
   * Sanitiza nome do arquivo removendo caracteres inválidos
   */
  private sanitizeFilename(filename: string): string {
    const sanitized =
      filename
        .replace(/[<>:"/\\|?*]/g, '_') // Caracteres inválidos
        .replace(/\s+/g, '_') // Espaços múltiplos
        .replace(/_{2,}/g, '_') // Underscores múltiplos
        .replace(/^_+|_+$/g, '') || 'attachment';

    // Temp format: .<filename>.<pid>.<uuid>.tmp. Reserve that exact UTF-8
    // overhead so both the final and private temp basename fit NAME_MAX.
    const tempOverheadBytes = Buffer.byteLength(
      `..${process.pid}.${'0'.repeat(TEMP_UUID_CHARS)}.tmp`,
      'utf8'
    );
    const maxFilenameBytes = MAX_FILESYSTEM_NAME_BYTES - tempOverheadBytes;
    const extension = path.extname(sanitized);
    const extensionBytes = Buffer.byteLength(extension, 'utf8');

    if (extension && extensionBytes < maxFilenameBytes) {
      const stem = path.basename(sanitized, extension);
      const stemBudget = maxFilenameBytes - extensionBytes;
      const boundedStem = truncateUtf8(stem, stemBudget);
      return `${boundedStem || truncateUtf8('attachment', stemBudget)}${extension}`;
    }

    return truncateUtf8(sanitized, maxFilenameBytes) || 'attachment';
  }

  /**
   * Garante que um diretório existe
   */
  private ensureDirectoryExists(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  /**
   * Lista arquivos baixados
   */
  listDownloadedFiles(): Array<{
    name: string;
    path: string;
    size: number;
    modified: Date;
  }> {
    try {
      if (!fs.existsSync(this.downloadDir)) {
        return [];
      }

      const files = fs
        .readdirSync(this.downloadDir)
        .map((filename) => {
          const filePath = path.join(this.downloadDir, filename);
          const stats = fs.statSync(filePath);

          return {
            name: filename,
            path: filePath,
            size: stats.size,
            modified: stats.mtime,
          };
        })
        .filter((file) => fs.statSync(file.path).isFile())
        .sort((a, b) => b.modified.getTime() - a.modified.getTime());

      return files;
    } catch (error) {
      console.error('❌ Erro ao listar arquivos:', error);
      return [];
    }
  }

  /**
   * Limpa arquivos antigos
   */
  cleanupOldFiles(maxAgeHours: number = 24, dryRun = false): number {
    try {
      const files = this.listDownloadedFiles();
      const cutoffTime = Date.now() - maxAgeHours * 60 * 60 * 1000;
      let cleanedCount = 0;

      for (const file of files) {
        if (file.modified.getTime() < cutoffTime) {
          // dryRun counts matches without touching the filesystem — the tool
          // layer reports this as a "simulation". Deleting here while claiming a
          // dry run is silent, irreversible data loss.
          if (!dryRun) {
            fs.unlinkSync(file.path);
            console.error(`🗑️  Removido arquivo antigo: ${file.name}`);
          }
          cleanedCount++;
        }
      }

      return cleanedCount;
    } catch (error) {
      console.error('❌ Erro na limpeza:', error);
      return 0;
    }
  }

  /**
   * Obtém informações sobre o diretório de downloads
   */
  getDownloadDirInfo(): {
    path: string;
    exists: boolean;
    fileCount: number;
    totalSize: number;
  } {
    const files = this.listDownloadedFiles();
    const totalSize = files.reduce((sum, file) => sum + file.size, 0);

    return {
      path: this.downloadDir,
      exists: fs.existsSync(this.downloadDir),
      fileCount: files.length,
      totalSize,
    };
  }

  /**
   * Validates and reads a local file through pathGuard + O_NOFOLLOW + O_NONBLOCK
   * so callers can preflight all attachments fail-closed before contacting Graph.
   */
  readFileForAttachment(
    filePath: string,
    remainingBudgetBytes: number = MAX_FILE_ATTACHMENT_BYTES
  ): {
    safePath: string;
    fileIdentity: string;
    name: string;
    contentType: string;
    size: number;
    buffer: Buffer;
  } {
    const safePath = this.pathGuard.resolveSafe(filePath, 'read');
    const posixFlags =
      process.platform === 'win32'
        ? 0
        : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(safePath, fs.constants.O_RDONLY | posixFlags);
    try {
      const stats = fs.fstatSync(fd, { bigint: true });
      if (!stats.isFile()) {
        throw new Error(`Arquivo inválido (não é arquivo regular): ${path.basename(safePath)}`);
      }
      if (stats.size === 0n) {
        throw new Error(`Arquivo está vazio (0 bytes): ${path.basename(safePath)}`);
      }
      if (stats.size > BigInt(MAX_FILE_ATTACHMENT_BYTES)) {
        const sizeMb = (Number(stats.size) / (1024 * 1024)).toFixed(2);
        throw new Error(
          `Arquivo muito grande (${path.basename(safePath)}): ${sizeMb}MB. Limite: 15MB`
        );
      }
      const fileSize = Number(stats.size);
      if (fileSize > remainingBudgetBytes) {
        throw new Error(
          `Tamanho total dos anexos excede o limite de 25MB ao incluir ${path.basename(safePath)}`
        );
      }
      const buffer = Buffer.alloc(fileSize);
      let offset = 0;
      while (offset < fileSize) {
        const bytesRead = fs.readSync(fd, buffer, offset, fileSize - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      if (offset !== fileSize) {
        throw new Error(`Leitura incompleta do arquivo: ${path.basename(safePath)}`);
      }
      const probe = Buffer.alloc(1);
      if (fs.readSync(fd, probe, 0, 1, fileSize) > 0) {
        throw new Error(`Arquivo alterado durante a leitura: ${path.basename(safePath)}`);
      }
      const fileIdentity = stats.ino !== 0n ? `${stats.dev}:${stats.ino}` : safePath.toLowerCase();
      return {
        safePath,
        fileIdentity,
        name: path.basename(safePath),
        contentType: this.detectContentType(safePath),
        size: fileSize,
        buffer,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Codifica um arquivo do sistema de arquivos para base64 para uso como anexo de email
   * Esta função resolve o problema de anexos chegando com 0KB
   */
  async encodeFileForEmailAttachment(filePath: string): Promise<{
    success: boolean;
    name: string;
    contentType: string;
    content: string; // Base64 encoded
    size: number;
    error?: string;
  }> {
    try {
      // CRITICAL: resolveSafe(read) applies the allowlist + symlink + secret-
      // filename guard. Without this, an LLM-driven prompt injection could
      // read ~/.ssh/id_rsa and exfiltrate via send_email.
      const safePath = this.pathGuard.resolveSafe(filePath, 'read');
      console.error(`📎 Codificando arquivo para anexo: ${safePath}`);

      // 2. Obter informações do arquivo (safePath is already validated as a
      // regular file by pathGuard, so statSync won't surprise us)
      const stats = fs.statSync(safePath);
      const fileSize = stats.size;
      const fileName = path.basename(safePath);

      console.error(`   Nome: ${fileName}`);
      console.error(`   Tamanho: ${(fileSize / 1024).toFixed(1)}KB`);

      // 3. Verificar tamanho (limite de 15MB para Microsoft Graph)
      const maxSize = 15 * 1024 * 1024; // 15MB
      if (fileSize > maxSize) {
        throw new Error(
          `Arquivo muito grande: ${(fileSize / (1024 * 1024)).toFixed(2)}MB. Limite: 15MB`
        );
      }

      // 4. Detectar MIME type baseado na extensão
      const contentType = this.detectContentType(safePath);
      console.error(`   Tipo MIME: ${contentType}`);

      // 5. Ler e codificar arquivo
      console.error('🔄 Lendo e codificando arquivo...');
      const fileBuffer = fs.readFileSync(safePath);
      const base64Content = fileBuffer.toString('base64');

      // 6. Validar codificação
      const decodedSize = Buffer.from(base64Content, 'base64').length;
      if (decodedSize !== fileSize) {
        console.warn(
          `⚠️  Diferença de tamanho após codificação: original=${fileSize}, decodificado=${decodedSize}`
        );
      }

      console.error(`✅ Arquivo codificado com sucesso`);
      console.error(`   Base64 length: ${base64Content.length} caracteres`);
      console.error(`   Tamanho decodificado: ${decodedSize} bytes`);

      return {
        success: true,
        name: fileName,
        contentType,
        content: base64Content,
        size: fileSize,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';
      console.error(`❌ Erro ao codificar arquivo: ${errorMessage}`);

      return {
        success: false,
        name: '',
        contentType: '',
        content: '',
        size: 0,
        error: errorMessage,
      };
    }
  }

  /**
   * Detecta o tipo MIME baseado na extensão do arquivo
   */
  private detectContentType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();

    const mimeTypes: { [key: string]: string } = {
      // Documentos
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.txt': 'text/plain',
      '.rtf': 'application/rtf',

      // Imagens
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',

      // Arquivos comprimidos
      '.zip': 'application/zip',
      '.rar': 'application/x-rar-compressed',
      '.7z': 'application/x-7z-compressed',
      '.tar': 'application/x-tar',
      '.gz': 'application/gzip',

      // Áudio e vídeo
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.mp4': 'video/mp4',
      '.avi': 'video/x-msvideo',
      '.mov': 'video/quicktime',

      // Email
      '.eml': 'message/rfc822',
      '.msg': 'application/vnd.ms-outlook',

      // Desenvolvimento
      '.json': 'application/json',
      '.xml': 'application/xml',
      '.csv': 'text/csv',
      '.html': 'text/html',
      '.css': 'text/css',
      '.js': 'application/javascript',
      '.ts': 'application/typescript',
    };

    return mimeTypes[ext] || 'application/octet-stream';
  }

  /**
   * Valida se um arquivo pode ser usado como anexo de email
   */
  validateFileForAttachment(filePath: string): {
    valid: boolean;
    error?: string;
    warnings: string[];
  } {
    const warnings: string[] = [];

    try {
      // Delegate path safety to pathGuard first — anything it rejects is
      // unreachable by subsequent logic.
      const safePath = this.pathGuard.resolveSafe(filePath, 'read');

      const stats = fs.statSync(safePath);
      const fileSize = stats.size;
      const maxSize = 15 * 1024 * 1024; // 15MB

      if (fileSize === 0) {
        return { valid: false, error: 'Arquivo está vazio (0 bytes)', warnings };
      }
      if (fileSize > maxSize) {
        return {
          valid: false,
          error: `Arquivo muito grande: ${(fileSize / (1024 * 1024)).toFixed(2)}MB. Limite: 15MB`,
          warnings,
        };
      }

      if (fileSize > 1024 * 1024) {
        warnings.push(
          `Arquivo grande: ${(fileSize / (1024 * 1024)).toFixed(2)}MB - pode demorar para processar`
        );
      }

      const ext = path.extname(safePath).toLowerCase();
      const executableExtensions = ['.exe', '.bat', '.cmd', '.scr', '.com', '.pif'];
      if (executableExtensions.includes(ext)) {
        warnings.push('Arquivo executável pode ser bloqueado por filtros de email');
      }

      try {
        fs.accessSync(safePath, fs.constants.R_OK);
      } catch {
        return { valid: false, error: 'Sem permissão para ler o arquivo', warnings };
      }

      return { valid: true, warnings };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : 'Erro ao validar arquivo',
        warnings,
      };
    }
  }
}
