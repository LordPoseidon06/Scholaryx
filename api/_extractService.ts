import {
  extractLegacyOfficeDocument,
  extractOoxmlText,
  extractSvgText,
} from './_officeExtract.js';
import type { AiHandlerResult, NodeReqLike, NodeResLike } from './_aiService.js';

function normalizeMime(mime: string): string {
  const lower = mime.trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  return lower;
}

function inferMime(rawMime: string, fallbackMime?: string, fileName?: string): string {
  const cleanRaw = normalizeMime(rawMime || '');
  const cleanFallback = normalizeMime(fallbackMime || '');
  if (cleanRaw && cleanRaw !== 'application/octet-stream' && cleanRaw !== 'binary/octet-stream') {
    return cleanRaw;
  }
  if (cleanFallback && cleanFallback !== 'application/octet-stream' && cleanFallback !== 'binary/octet-stream') {
    return cleanFallback;
  }
  const lower = (fileName || '').toLowerCase();
  if (/\.(docx|docm|dotx)$/i.test(lower)) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (/\.(pptx|ppsx|pptm|potx)$/i.test(lower)) {
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  if (lower.endsWith('.doc')) return 'application/msword';
  if (/\.(ppt|pps|pot)$/i.test(lower)) return 'application/vnd.ms-powerpoint';
  if (lower.endsWith('.rtf')) return 'application/rtf';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (/\.(txt|md|markdown|csv|json|tex|py|ts|tsx|js|java|c|cpp|sql)$/i.test(lower)) {
    return 'text/plain';
  }
  return cleanRaw || 'application/octet-stream';
}

export async function processExtractPreview(
  body: Record<string, unknown>
): Promise<AiHandlerResult> {
  try {
    const { fileDataUrl, fileMimeType, fileName } = body as {
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
    };

    if (!fileDataUrl || typeof fileDataUrl !== 'string') {
      return { status: 400, data: { error: 'No file payload provided.' } };
    }

    const match = fileDataUrl.match(/^data:([^,]*);base64,([\s\S]+)$/i);
    if (!match) {
      return { status: 400, data: { error: 'Invalid file data URL.' } };
    }

    const headerMime = (match[1].split(';')[0] || '').trim();
    const mimeType = inferMime(headerMime, fileMimeType, fileName);
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    const lowerName = (fileName || '').toLowerCase();

    if (
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      /\.(docx|docm|dotx)$/i.test(lowerName)
    ) {
      try {
        const res = await extractOoxmlText(buffer, 'docx');
        return { status: 200, data: { ...res } };
      } catch {
        const fallback = await extractLegacyOfficeDocument(buffer, 'doc');
        return { status: 200, data: { ...fallback } };
      }
    }

    if (
      mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.slideshow' ||
      mimeType === 'application/vnd.ms-powerpoint.presentation.macroenabled.12' ||
      /\.(pptx|ppsx|pptm|potx)$/i.test(lowerName)
    ) {
      try {
        const res = await extractOoxmlText(buffer, 'pptx');
        return { status: 200, data: { ...res } };
      } catch {
        const fallback = await extractLegacyOfficeDocument(buffer, 'ppt');
        return { status: 200, data: { ...fallback } };
      }
    }

    if (
      mimeType === 'application/msword' ||
      mimeType === 'application/vnd.ms-powerpoint' ||
      mimeType === 'application/powerpoint' ||
      mimeType === 'application/x-mspowerpoint' ||
      mimeType === 'application/rtf' ||
      mimeType === 'text/rtf' ||
      /\.(doc|ppt|pps|pot|rtf)$/i.test(lowerName)
    ) {
      const hintKind: 'doc' | 'ppt' =
        mimeType.includes('powerpoint') || /\.(ppt|pps|pot)$/i.test(lowerName) ? 'ppt' : 'doc';
      const res = await extractLegacyOfficeDocument(buffer, hintKind);
      return { status: 200, data: { ...res } };
    }

    if (mimeType === 'image/svg+xml' || lowerName.endsWith('.svg')) {
      return {
        status: 200,
        data: { text: extractSvgText(buffer.toString('utf-8')), detectedMimeType: 'image/svg+xml' },
      };
    }

    if (mimeType.startsWith('text/') || mimeType === 'application/json') {
      return {
        status: 200,
        data: { text: buffer.toString('utf-8').trim(), detectedMimeType: mimeType },
      };
    }

    const sniffed = await extractLegacyOfficeDocument(buffer, 'doc');
    return { status: 200, data: { ...sniffed } };
  } catch (err) {
    console.error('File preview extract error:', err);
    return {
      status: 500,
      data: { error: err instanceof Error ? err.message : 'Unable to extract file preview.' },
    };
  }
}

async function readJsonBody(req: NodeReqLike): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string') {
    return req.body.trim() ? (JSON.parse(req.body) as Record<string, unknown>) : {};
  }
  if (!req.on) return {};
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    req.on!('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on!('end', () => resolve());
    req.on!('error', (err) => reject(err as unknown as Error));
  });
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export async function handleVercelExtractEndpoint(req: NodeReqLike, res: NodeResLike) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Method not allowed. Use POST.' }));
    return;
  }
  try {
    const body = await readJsonBody(req);
    const result = await processExtractPreview(body);
    res.statusCode = result.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result.data));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid request payload.' })
    );
  }
}
