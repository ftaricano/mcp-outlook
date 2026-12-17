import { BaseHandler, HandlerResult } from './BaseHandler.js';

export class HybridHandler extends BaseHandler {
  /**
   * Handler for sending email from attachment
   * This is a hybrid function that downloads an attachment and sends it with a new email
   */
  async handleSendEmailFromAttachment(args: any): Promise<HandlerResult> {
    const {
      sourceEmailId,
      attachmentId,
      to,
      subject,
      body,
      cc,
      bcc,
      useTemplate = false,
      templateTheme = 'professional',
      keepOriginalFile = false,
      customFilename,
    } = args;

    console.error(`🚀 Iniciando envio híbrido de anexo...`);
    console.error(`   Email origem: ${sourceEmailId.substring(0, 30)}...`);
    console.error(`   Anexo: ${attachmentId.substring(0, 30)}...`);

    try {
      const result = await this.emailService.sendEmailFromAttachment(
        sourceEmailId,
        attachmentId,
        to,
        subject,
        body,
        {
          cc,
          bcc,
          enhancedOptions: useTemplate
            ? {
                useTemplate: true,
                templateOptions: { theme: templateTheme },
              }
            : undefined,
          keepOriginalFile,
          customFilename,
        }
      );

      if (!result.success) {
        return this.formatError(`Erro no envio híbrido: ${result.error}`);
      }

      let resultText = `✅ Email enviado com anexo transferido!\n\n`;
      resultText += `📧 Detalhes do envio:\n`;
      resultText += `   Para: ${Array.isArray(to) ? to.join(', ') : to}\n`;
      resultText += `   Assunto: ${subject}\n`;
      if (cc) resultText += `   CC: ${Array.isArray(cc) ? cc.join(', ') : cc}\n`;
      if (bcc) resultText += `   BCC: ${Array.isArray(bcc) ? bcc.join(', ') : bcc}\n\n`;

      if (result.attachmentInfo) {
        resultText += `📎 Anexo transferido:\n`;
        resultText += `   Nome: ${result.attachmentInfo.name}\n`;
        resultText += `   Tamanho: ${(result.attachmentInfo.size / 1024).toFixed(2)}KB\n`;
        resultText += `   Tipo: ${result.attachmentInfo.contentType}\n\n`;
      }

      resultText += `🔄 Processo híbrido:\n`;
      resultText += `   1. Download do anexo original ✅\n`;
      resultText += `   2. Processamento e validação ✅\n`;
      resultText += `   3. Envio com novo email ✅\n\n`;

      if (result.sendResult?.messageId) {
        resultText += `📬 Message ID: ${result.sendResult.messageId}\n`;
      }

      if (result.attachmentInfo?.filePath && !keepOriginalFile) {
        resultText += `\n🗑️ Arquivo temporário limpo automaticamente`;
      } else if (result.attachmentInfo?.filePath && keepOriginalFile) {
        resultText += `\n💾 Arquivo mantido em: ${result.attachmentInfo.filePath}`;
      }

      return this.formatSuccess(resultText);
    } catch (error) {
      return this.formatError('Erro no envio híbrido', error);
    }
  }

  /**
   * Handler for sending email with file from disk
   * This function reads a file from disk and sends it as an attachment
   */
  async handleSendEmailWithFile(args: any): Promise<HandlerResult> {
    const {
      filePath,
      filePaths,
      to,
      subject,
      body,
      cc,
      bcc,
      useTemplate = false,
      templateTheme = 'professional',
      customFilename,
    } = args;

    const filesInput: string | string[] = filePaths ?? filePath;
    const filesCount = Array.isArray(filesInput) ? filesInput.length : 1;
    console.error(`📎 Enviando email com ${filesCount} arquivo(s) do disco`);

    try {
      const result = await this.emailService.sendEmailWithFileAttachment(
        filesInput,
        to,
        subject,
        body,
        {
          cc,
          bcc,
          enhancedOptions: useTemplate
            ? {
                useTemplate: true,
                templateOptions: { theme: templateTheme },
              }
            : undefined,
          customFilename,
        }
      );

      if (!result.success) {
        return this.formatError(`Erro no envio com arquivo: ${result.error}`);
      }

      const attachments =
        result.attachments && result.attachments.length > 0
          ? result.attachments
          : result.attachmentInfo?.name
            ? [
                {
                  filePath: typeof filesInput === 'string' ? filesInput : filesInput[0],
                  ...result.attachmentInfo,
                },
              ]
            : [];

      let resultText =
        attachments.length > 1
          ? `✅ Email enviado com ${attachments.length} arquivos do disco!\n\n`
          : `✅ Email enviado com arquivo do disco!\n\n`;
      resultText += `📧 Detalhes do envio:\n`;
      resultText += `   Para: ${Array.isArray(to) ? to.join(', ') : to}\n`;
      resultText += `   Assunto: ${subject}\n`;
      if (cc) resultText += `   CC: ${Array.isArray(cc) ? cc.join(', ') : cc}\n`;
      if (bcc) resultText += `   BCC: ${Array.isArray(bcc) ? bcc.join(', ') : bcc}\n\n`;

      if (attachments.length === 1) {
        const [att] = attachments;
        resultText += `📎 Arquivo anexado:\n`;
        resultText += `   Origem: ${att.filePath}\n`;
        resultText += `   Nome: ${att.name}\n`;
        resultText += `   Tamanho: ${(att.size / 1024).toFixed(2)}KB\n`;
        resultText += `   Tipo: ${att.contentType}\n\n`;
      } else if (attachments.length > 1) {
        const totalKb = attachments.reduce((sum, att) => sum + att.size, 0) / 1024;
        resultText += `📎 Arquivos anexados (${attachments.length}, ${totalKb.toFixed(2)}KB total):\n`;
        for (const att of attachments) {
          resultText += `   • ${att.name} (${(att.size / 1024).toFixed(2)}KB, ${att.contentType})\n`;
        }
        resultText += '\n';
      }

      const msgId = result.sendResult?.messageId;
      resultText +=
        typeof msgId === 'string' && msgId.trim().length > 0
          ? `📬 Message ID: ${msgId}`
          : `📬 Message ID: indisponível (Graph API não retornou ID)`;

      return this.formatSuccess(resultText);
    } catch (error) {
      return this.formatError('Erro no envio com arquivo', error);
    }
  }
}
