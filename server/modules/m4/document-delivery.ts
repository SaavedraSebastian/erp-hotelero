import { ServiceUnavailableError } from '../../shared/errors/app-error.ts';

export type EmailAttachment = {
  filename: string;
  contentType: string;
  content: Buffer;
};

function pdfText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function createTextPdf(title: string, lines: string[]): Buffer {
  const pageLines = 43;
  const pages: string[][] = [];
  const normalized = [title, '', ...lines];
  for (let i = 0; i < normalized.length; i += pageLines) pages.push(normalized.slice(i, i + pageLines));
  if (pages.length === 0) pages.push([title]);

  const objects = new Map<number, string>();
  const pageIds: number[] = [];
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((page, index) => {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    const commands = page.map((line, lineIndex) => {
      const size = lineIndex === 0 && index === 0 ? 15 : 9;
      const y = 800 - lineIndex * 17;
      return `BT /F1 ${size} Tf 50 ${y} Td (${pdfText(line)}) Tj ET`;
    }).join('\n');
    objects.set(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.set(contentId, `<< /Length ${Buffer.byteLength(commands, 'latin1')} >>\nstream\n${commands}\nendstream`);
  });
  objects.set(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);

  const maxId = Math.max(...objects.keys());
  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [0];
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${id} 0 obj\n${objects.get(id)}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

export function escapeEmailHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}

export async function sendTransactionalEmail(input: {
  to: string;
  subject: string;
  html: string;
  idempotencyKey: string;
  attachments: EmailAttachment[];
}): Promise<{ providerId: string | null; raw: unknown }> {
  const url = process.env.EMAIL_API_URL?.trim();
  const token = process.env.EMAIL_API_TOKEN?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!url || !token || !from) {
    throw new ServiceUnavailableError(
      'El correo transaccional no está configurado. Define EMAIL_API_URL, EMAIL_API_TOKEN y EMAIL_FROM.',
      'EMAIL_NOT_CONFIGURED'
    );
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': input.idempotencyKey,
    },
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      html: input.html,
      attachments: input.attachments.map((attachment) => ({
        filename: attachment.filename,
        content: attachment.content.toString('base64'),
        content_type: attachment.contentType,
      })),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.json().catch(() => ({ message: `Respuesta HTTP ${response.status}` }));
  if (!response.ok) {
    const detail = raw && typeof raw === 'object' && 'message' in raw
      ? String(raw.message)
      : `El proveedor de correo respondió HTTP ${response.status}.`;
    throw new ServiceUnavailableError(detail, 'EMAIL_PROVIDER_ERROR');
  }
  const body = raw as Record<string, unknown>;
  return { providerId: body.id == null ? null : String(body.id), raw };
}
