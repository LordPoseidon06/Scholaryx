import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { extractLegacyOfficeDocument, extractOoxmlText, extractSvgText } from './_officeExtract.js';

const PRIMARY_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const PUBLIC_API_FALLBACK_MODEL = 'gemini-2.5-flash';
const PUBLIC_API_LITE_FALLBACK_MODEL = 'gemini-2.5-flash-lite';
const INLINE_BINARY_CHAR_LIMIT = 16_000_000; // ~12 MB binary -> use Gemini Files API above this

export interface AiHandlerResult {
  status: number;
  data: Record<string, unknown>;
}

export interface NodeReqLike {
  method?: string;
  body?: unknown;
  on?: (event: string, listener: (chunk: Buffer | string) => void) => void;
}

export interface NodeResLike {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  end: (chunk?: string) => void;
}

export function getConfiguredApiKey(): string | null {
  const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return key;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = getConfiguredApiKey();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add GEMINI_API_KEY in Vercel Settings -> Environment Variables (or Settings -> Secrets in AI Studio) and redeploy.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseApiError(error: unknown): {
  status: number;
  message: string;
  retryable: boolean;
  modelNotFound: boolean;
} {
  const fallback = {
    status: 500,
    message: 'AI request failed. Please try again.',
    retryable: false,
    modelNotFound: false,
  };

  if (!error) return fallback;

  let rawMessage = error instanceof Error ? error.message : String(error);
  let status =
    typeof (error as { status?: number })?.status === 'number'
      ? (error as { status: number }).status
      : 500;

  for (let depth = 0; depth < 3; depth++) {
    const trimmed = rawMessage.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as {
          error?: { code?: number; message?: string; status?: string };
          message?: string;
          code?: number;
        };
        if (parsed.error) {
          if (typeof parsed.error.code === 'number') status = parsed.error.code;
          if (parsed.error.message) {
            rawMessage = parsed.error.message;
            continue;
          }
        } else if (parsed.message) {
          if (typeof parsed.code === 'number') status = parsed.code;
          rawMessage = parsed.message;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }

  const lower = rawMessage.toLowerCase();
  const modelNotFound =
    status === 404 ||
    lower.includes('not found') ||
    lower.includes('is not supported for generatecontent') ||
    lower.includes('unknown model') ||
    lower.includes('invalid model') ||
    lower.includes('model not found') ||
    (status === 400 && lower.includes('thinking'));

  const isTimeout =
    (error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
    lower.includes('timeout') ||
    lower.includes('aborted');

  const retryable =
    modelNotFound ||
    isTimeout ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 429 ||
    lower.includes('high demand') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('rate limit') ||
    lower.includes('resource_exhausted') ||
    lower.includes('internal') ||
    lower.includes('empty response') ||
    lower.includes('temporarily');

  if (status === 503 || lower.includes('high demand') || lower.includes('unavailable')) {
    return {
      status: 503,
      message: 'The AI study engine is temporarily busy. Please try again in a few seconds.',
      retryable: true,
      modelNotFound: false,
    };
  }

  if (status === 429 || lower.includes('rate limit') || lower.includes('quota')) {
    return {
      status: 429,
      message: 'Too many AI requests right now. Wait a few seconds and try again.',
      retryable: true,
      modelNotFound: false,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api key') ||
    lower.includes('api_key') ||
    lower.includes('permission') ||
    lower.includes('gemini_api_key')
  ) {
    return {
      status: 403,
      message: rawMessage.includes('GEMINI_API_KEY')
        ? rawMessage
        : 'Gemini API key is missing or unauthorized. Check GEMINI_API_KEY in your environment variables.',
      retryable: false,
      modelNotFound: false,
    };
  }

  return {
    status: status >= 400 && status < 600 ? status : 500,
    message: rawMessage || fallback.message,
    retryable,
    modelNotFound,
  };
}

type GeminiContentPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { fileUri: string; mimeType: string } };

const MAX_PROMPT_TEXT_CHARS = 150_000;

function sampleBalancedPromptText(text: string, maxChars = MAX_PROMPT_TEXT_CHARS): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const sep1 = '\n\n[... middle section excerpt ...]\n\n';
  const sep2 = '\n\n[... later section excerpt ...]\n\n';
  const usable = maxChars - sep1.length - sep2.length;
  const headLen = Math.floor(usable * 0.38);
  const midLen = Math.floor(usable * 0.32);
  const tailLen = usable - headLen - midLen;
  const midStart = Math.max(
    headLen,
    Math.floor((clean.length - tailLen - headLen) / 2) + headLen - Math.floor(midLen / 2)
  );
  const tailStart = Math.max(midStart + midLen, clean.length - tailLen);
  return (
    clean.slice(0, headLen).trimEnd() +
    sep1 +
    clean.slice(midStart, midStart + midLen).trim() +
    sep2 +
    clean.slice(tailStart).trimStart()
  ).slice(0, maxChars);
}

type ThinkingPreference = 'xhigh' | 'high' | 'medium' | 'low';

interface ModelAttempt {
  model: string;
  thinking?: ThinkingPreference | 'none';
  delayMs: number;
  skipOnNotFound?: boolean;
  isFinalRetry?: boolean;
}

function supportsThinkingLevel(model: string): boolean {
  return model.startsWith('gemini-4') || model.startsWith('gemini-3');
}

function supportsXHighThinking(model: string): boolean {
  return model === 'gemini-4-hydrogen' || model === 'gemini-4-neon';
}

function toThinkingEnum(pref: ThinkingPreference, model: string): ThinkingLevel {
  if (pref === 'xhigh') {
    return supportsXHighThinking(model) ? ThinkingLevel.XHIGH : ThinkingLevel.HIGH;
  }
  if (pref === 'high') return ThinkingLevel.HIGH;
  if (pref === 'low') return ThinkingLevel.LOW;
  return ThinkingLevel.MEDIUM;
}

function withJitter(baseMs: number): number {
  return Math.round(baseMs + Math.random() * Math.min(450, baseMs * 0.4));
}

async function generateWithRetryAndFallback(
  ai: GoogleGenAI,
  request: {
    contents: { parts: GeminiContentPart[] };
    config?: Record<string, unknown>;
    timeoutMs?: number;
    maxTotalMs?: number;
    thinkingLevel?: ThinkingPreference;
  }
) {
  const customModel = process.env.GEMINI_MODEL?.trim();
  const preferredThinking: ThinkingPreference = request.thinkingLevel ?? 'medium';
  const stepDownThinking: ThinkingPreference =
    preferredThinking === 'xhigh'
      ? 'high'
      : preferredThinking === 'high'
      ? 'medium'
      : 'low';

  const attempts: ModelAttempt[] = [
    ...(customModel
      ? [{ model: customModel, thinking: preferredThinking, delayMs: 0 }]
      : []),
    { model: PRIMARY_MODEL, thinking: preferredThinking, delayMs: 0, skipOnNotFound: true },
    {
      model: PRIMARY_MODEL,
      thinking: stepDownThinking,
      delayMs: 550,
      skipOnNotFound: true,
    },
    ...(preferredThinking === 'xhigh'
      ? [{ model: PRIMARY_MODEL, thinking: 'medium' as const, delayMs: 450, skipOnNotFound: true }]
      : []),
    { model: FALLBACK_MODEL, thinking: 'low', delayMs: 450, skipOnNotFound: true },
    { model: PUBLIC_API_FALLBACK_MODEL, thinking: 'none', delayMs: 450, skipOnNotFound: true },
    { model: PUBLIC_API_LITE_FALLBACK_MODEL, thinking: 'none', delayMs: 550, skipOnNotFound: true },
    { model: PRIMARY_MODEL, thinking: 'low', delayMs: 1200, skipOnNotFound: true, isFinalRetry: true },
  ];

  let lastError: unknown;
  const unavailableModels = new Set<string>();
  const busyModels = new Set<string>();
  const startedAt = Date.now();
  const maxTotalMs = request.maxTotalMs ?? 54_000;
  const baseTimeoutMs =
    request.timeoutMs ?? (preferredThinking === 'xhigh' ? 28_000 : 26_000);

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    if (attempt.skipOnNotFound && unavailableModels.has(attempt.model)) {
      continue;
    }
    if (!attempt.isFinalRetry && busyModels.has(attempt.model)) {
      continue;
    }

    const elapsed = Date.now() - startedAt;
    const remainingBudget = maxTotalMs - elapsed;
    if (remainingBudget < 3_000) {
      break;
    }

    if (attempt.delayMs > 0 && i > 0) {
      const waitMs = Math.min(withJitter(attempt.delayMs), Math.max(0, remainingBudget - 4_000));
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }

    const attemptTimeoutMs = Math.max(
      4_500,
      Math.min(baseTimeoutMs, maxTotalMs - (Date.now() - startedAt) - 500)
    );

    try {
      const config: Record<string, unknown> = { ...(request.config || {}) };
      if (attempt.thinking && attempt.thinking !== 'none' && supportsThinkingLevel(attempt.model)) {
        config.thinkingConfig = { thinkingLevel: toThinkingEnum(attempt.thinking, attempt.model) };
      } else {
        delete config.thinkingConfig;
      }

      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        config.abortSignal = AbortSignal.timeout(attemptTimeoutMs);
      }

      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: request.contents,
        config,
      });

      if (response.text && response.text.trim()) {
        return response;
      }
      lastError = new Error('Empty response received from AI.');
    } catch (err) {
      lastError = err;
      const parsed = parseApiError(err);
      const rawMsg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();

      if (parsed.modelNotFound) {
        if (!rawMsg.includes('thinking')) {
          unavailableModels.add(attempt.model);
        } else if (supportsThinkingLevel(attempt.model)) {
          // Retry same model once without thinkingConfig if thinking config triggered 400
          try {
            const strippedConfig: Record<string, unknown> = { ...(request.config || {}) };
            delete strippedConfig.thinkingConfig;
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              strippedConfig.abortSignal = AbortSignal.timeout(attemptTimeoutMs);
            }
            const fallbackResp = await ai.models.generateContent({
              model: attempt.model,
              contents: request.contents,
              config: strippedConfig,
            });
            if (fallbackResp.text && fallbackResp.text.trim()) {
              return fallbackResp;
            }
          } catch (innerErr) {
            lastError = innerErr;
          }
        }
        continue;
      }

      const isTimeout =
        (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
        rawMsg.includes('timeout') ||
        rawMsg.includes('aborted');

      if (isTimeout) {
        // Move straight to next lighter/faster thinking tier or model without marking model busy
        continue;
      }

      if (parsed.status === 503 || parsed.status === 429) {
        busyModels.add(attempt.model);
      }

      if (!parsed.retryable) {
        throw err;
      }
    }
  }

  throw lastError;
}

const GEMINI_NATIVE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
]);

function normalizeMime(mime: string): string {
  const lower = mime.trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  return lower;
}

function inferMimeType(rawMime: string, fallbackMime?: string, fileName?: string): string {
  const lowerName = (fileName || '').toLowerCase();
  const cleanRaw = normalizeMime(rawMime || '');
  const cleanFallback = normalizeMime(fallbackMime || '');

  if (cleanRaw && cleanRaw !== 'application/octet-stream' && cleanRaw !== 'binary/octet-stream') {
    return cleanRaw;
  }
  if (cleanFallback && cleanFallback !== 'application/octet-stream' && cleanFallback !== 'binary/octet-stream') {
    return cleanFallback;
  }
  if (lowerName.endsWith('.pdf')) return 'application/pdf';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg') || lowerName.endsWith('.jfif')) {
    return 'image/jpeg';
  }
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.gif')) return 'image/gif';
  if (lowerName.endsWith('.heic')) return 'image/heic';
  if (lowerName.endsWith('.heif')) return 'image/heif';
  if (lowerName.endsWith('.avif')) return 'image/avif';
  if (lowerName.endsWith('.bmp')) return 'image/bmp';
  if (lowerName.endsWith('.tif') || lowerName.endsWith('.tiff')) return 'image/tiff';
  if (lowerName.endsWith('.svg')) return 'image/svg+xml';
  if (lowerName.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lowerName.endsWith('.pptx')) {
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  if (lowerName.endsWith('.doc')) return 'application/msword';
  if (lowerName.endsWith('.ppt')) return 'application/vnd.ms-powerpoint';
  if (lowerName.endsWith('.rtf')) return 'application/rtf';
  if (/\.(txt|md|markdown|csv|json|tex|py|ts|tsx|js|java|c|cpp|sql)$/i.test(lowerName)) {
    return 'text/plain';
  }
  return cleanRaw || 'application/octet-stream';
}

function stripSyntheticPlaceholder(text: string): string {
  const trimmed = text.trim();
  if (/^(Uploaded resource|Attached file):\s.+$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

interface PreparedMaterial {
  textContent: string;
  mediaParts: GeminiContentPart[];
  uploadedFileName?: string;
  unsupportedReason?: string;
}

async function buildMediaPartForBinary(
  ai: GoogleGenAI,
  data: string,
  mimeType: string,
  fileName?: string
): Promise<{ mediaPart: GeminiContentPart; uploadedFileName?: string }> {
  if (data.length > INLINE_BINARY_CHAR_LIMIT) {
    const buffer = Buffer.from(data, 'base64');
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
    let uploaded = await ai.files.upload({
      file: blob,
      config: {
        mimeType,
        displayName: (fileName || 'study_material').slice(0, 120),
      },
    });
    const uploadedFileName = uploaded.name;

    for (let wait = 0; wait < 15 && uploaded.state === 'PROCESSING'; wait++) {
      await sleep(1000);
      if (!uploaded.name) break;
      uploaded = await ai.files.get({ name: uploaded.name });
    }

    if (uploaded.state === 'FAILED' || !uploaded.uri) {
      throw new Error('Uploaded file could not be processed by Gemini.');
    }
    return {
      uploadedFileName,
      mediaPart: {
        fileData: {
          fileUri: uploaded.uri,
          mimeType: uploaded.mimeType || mimeType,
        },
      },
    };
  }

  return {
    mediaPart: { inlineData: { mimeType, data } },
  };
}

async function prepareMaterialInput(
  ai: GoogleGenAI,
  input: {
    contentText?: string;
    fileDataUrl?: string;
    fileMimeType?: string;
    fileName?: string;
    attachmentImages?: unknown;
  }
): Promise<PreparedMaterial> {
  const userText = stripSyntheticPlaceholder(input.contentText || '');
  let extractedFromFile = '';
  const mediaParts: GeminiContentPart[] = [];
  let uploadedFileName: string | undefined;

  if (Array.isArray(input.attachmentImages)) {
    let totalImageChars = 0;
    const MAX_IMAGES = 24;
    const MAX_TOTAL_IMAGE_CHARS = 3_200_000;
    for (const rawItem of input.attachmentImages.slice(0, MAX_IMAGES)) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as { mimeType?: unknown; data?: unknown };
      if (typeof item.mimeType !== 'string' || typeof item.data !== 'string') continue;
      const mime = normalizeMime(item.mimeType);
      if (!GEMINI_NATIVE_IMAGE_MIMES.has(mime)) continue;
      const cleanData = item.data.replace(/\s+/g, '');
      if (cleanData.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(cleanData)) continue;
      if (totalImageChars + cleanData.length > MAX_TOTAL_IMAGE_CHARS) break;
      totalImageChars += cleanData.length;
      mediaParts.push({ inlineData: { mimeType: mime, data: cleanData } });
    }
  }

  if (input.fileDataUrl && typeof input.fileDataUrl === 'string') {
    const match = input.fileDataUrl.match(/^data:([^,;]*)(?:;[^,]*)?;base64,([\s\S]+)$/i);
    if (match) {
      const mimeType = inferMimeType(match[1], input.fileMimeType, input.fileName);
      const data = match[2].replace(/\s+/g, '');
      const lowerName = (input.fileName || '').toLowerCase();

      if (
        mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        lowerName.endsWith('.docx')
      ) {
        const buffer = Buffer.from(data, 'base64');
        try {
          const ooxml = await extractOoxmlText(buffer, 'docx');
          extractedFromFile = ooxml.text;
          if ((!extractedFromFile || extractedFromFile.length < 400) && ooxml.embeddedImages?.length) {
            for (const img of ooxml.embeddedImages.slice(0, 12)) {
              mediaParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
            }
          }
        } catch {
          const legacy = await extractLegacyOfficeDocument(buffer, 'doc');
          if (legacy.detectedMimeType === 'application/pdf') {
            const uploaded = await buildMediaPartForBinary(ai, data, 'application/pdf', input.fileName);
            mediaParts.push(uploaded.mediaPart);
            uploadedFileName = uploaded.uploadedFileName;
          } else {
            extractedFromFile = legacy.text;
          }
        }
        if (!extractedFromFile && mediaParts.length === 0 && !userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason: 'Could not extract readable text or images from this .docx document.',
          };
        }
      } else if (
        mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
        lowerName.endsWith('.pptx')
      ) {
        const buffer = Buffer.from(data, 'base64');
        try {
          const ooxml = await extractOoxmlText(buffer, 'pptx');
          extractedFromFile = ooxml.text;
          if ((!extractedFromFile || extractedFromFile.length < 600) && ooxml.embeddedImages?.length) {
            for (const img of ooxml.embeddedImages.slice(0, 12)) {
              mediaParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
            }
          }
        } catch {
          const legacy = await extractLegacyOfficeDocument(buffer, 'ppt');
          if (legacy.detectedMimeType === 'application/pdf') {
            const uploaded = await buildMediaPartForBinary(ai, data, 'application/pdf', input.fileName);
            mediaParts.push(uploaded.mediaPart);
            uploadedFileName = uploaded.uploadedFileName;
          } else {
            extractedFromFile = legacy.text;
          }
        }
        if (!extractedFromFile && mediaParts.length === 0 && !userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason:
              'This .pptx deck appears to be empty or uses an unsupported embedded format. Export as PDF for AI analysis.',
          };
        }
      } else if (
        mimeType === 'application/msword' ||
        mimeType === 'application/vnd.ms-powerpoint' ||
        mimeType === 'application/rtf' ||
        mimeType === 'text/rtf' ||
        lowerName.endsWith('.doc') ||
        lowerName.endsWith('.ppt') ||
        lowerName.endsWith('.rtf')
      ) {
        const buffer = Buffer.from(data, 'base64');
        const hintKind: 'doc' | 'ppt' =
          mimeType === 'application/vnd.ms-powerpoint' || lowerName.endsWith('.ppt') ? 'ppt' : 'doc';
        const legacy = await extractLegacyOfficeDocument(buffer, hintKind);

        if (legacy.detectedMimeType === 'application/pdf') {
          const uploaded = await buildMediaPartForBinary(ai, data, 'application/pdf', input.fileName);
          mediaParts.push(uploaded.mediaPart);
          uploadedFileName = uploaded.uploadedFileName;
        } else if (legacy.text) {
          extractedFromFile = legacy.text;
        } else if (legacy.embeddedImages?.length) {
          for (const img of legacy.embeddedImages) {
            mediaParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
          }
        } else if (!userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason:
              legacy.errorHint ||
              `Could not extract readable text from this .${hintKind} file. If it contains only scanned images or is password-protected, export it as PDF or paste the text.`,
          };
        }
      } else if (mimeType === 'image/svg+xml' || lowerName.endsWith('.svg')) {
        const svgStr = Buffer.from(data, 'base64').toString('utf-8');
        extractedFromFile = extractSvgText(svgStr);
        if (!extractedFromFile && !userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason:
              'This SVG contains only vector shapes with no readable text. Re-upload it from your device (auto-converts to PNG) or export as PNG/PDF.',
          };
        }
      } else if (mimeType.startsWith('text/') || mimeType === 'application/json') {
        extractedFromFile = Buffer.from(data, 'base64').toString('utf-8').trim();
      } else if (mimeType === 'application/pdf' || GEMINI_NATIVE_IMAGE_MIMES.has(mimeType)) {
        const uploaded = await buildMediaPartForBinary(ai, data, mimeType, input.fileName);
        mediaParts.push(uploaded.mediaPart);
        uploadedFileName = uploaded.uploadedFileName;
      } else if (mimeType.startsWith('image/')) {
        if (!userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason: `Image format (${mimeType}) cannot be analyzed directly. Re-upload the file (GIF, BMP, AVIF, and SVG auto-convert in the browser) or convert it to PNG, JPEG, WebP, or HEIC.`,
          };
        }
      } else {
        // Sniff unknown/octet-stream payloads by content signature before rejecting
        const buffer = Buffer.from(data, 'base64');
        const sniffed = await extractLegacyOfficeDocument(buffer, 'doc');
        if (sniffed.detectedMimeType === 'application/pdf') {
          const uploaded = await buildMediaPartForBinary(ai, data, 'application/pdf', input.fileName);
          mediaParts.push(uploaded.mediaPart);
          uploadedFileName = uploaded.uploadedFileName;
        } else if (sniffed.text) {
          extractedFromFile = sniffed.text;
        } else if (!userText) {
          return {
            textContent: '',
            mediaParts: [],
            unsupportedReason:
              sniffed.errorHint ||
              `Unsupported file format (${mimeType}). Attach a PDF, image (PNG, JPEG, WebP, HEIC/HEIF, GIF, BMP, AVIF, SVG), .doc/.docx, .ppt/.pptx, or text file.`,
          };
        }
      }
    }
  }

  const combinedText = [userText, extractedFromFile]
    .filter((part, index, arr) => part && arr.indexOf(part) === index)
    .join('\n\n')
    .trim();

  return {
    textContent: combinedText,
    mediaParts,
    uploadedFileName,
  };
}

function stripJsonFences(rawText: string): string {
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return cleaned;
}

function extractBalancedObjects(arrayBody: string): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  for (let i = 0; i < arrayBody.length; i++) {
    const ch = arrayBody[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && objStart !== -1) {
          const slice = arrayBody.slice(objStart, i + 1);
          try {
            const parsed = JSON.parse(slice) as Record<string, unknown>;
            items.push(parsed);
          } catch {
            // Skip malformed trailing object
          }
          objStart = -1;
        }
      }
    }
  }
  return items;
}

function parseJsonResponse<T>(rawText: string): T {
  const cleaned = stripJsonFences(rawText);
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        // Fall through to partial recovery below
      }
    }

    // Attempt partial recovery for truncated quiz/flashcard payloads
    const titleMatch = cleaned.match(/"quizTitle"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const questionsIdx = cleaned.indexOf('"questions"');
    if (questionsIdx !== -1) {
      const bracketIdx = cleaned.indexOf('[', questionsIdx);
      if (bracketIdx !== -1) {
        const salvaged = extractBalancedObjects(cleaned.slice(bracketIdx + 1));
        if (salvaged.length > 0) {
          return {
            quizTitle: titleMatch ? titleMatch[1] : undefined,
            questions: salvaged,
          } as unknown as T;
        }
      }
    }

    const cardsIdx = cleaned.indexOf('"cards"');
    if (cardsIdx !== -1) {
      const bracketIdx = cleaned.indexOf('[', cardsIdx);
      if (bracketIdx !== -1) {
        const salvaged = extractBalancedObjects(cleaned.slice(bracketIdx + 1));
        if (salvaged.length > 0) {
          return { cards: salvaged } as unknown as T;
        }
      }
    }

    throw new Error('AI returned an incomplete response. Please try again.');
  }
}

export async function processSummarize(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const { title, courseCode, contentText, fileDataUrl, fileMimeType, fileName, attachmentImages, focusMode } = body as {
      title?: string;
      courseCode?: string;
      contentText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
      focusMode?: string;
    };

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }
    if (!prepared.textContent && prepared.mediaParts.length === 0) {
      return {
        status: 400,
        data: {
          error: 'Provide lecture notes text or attach a supported file (.pdf, .doc/.docx, .ppt/.pptx, .txt, .md, or image).',
        },
      };
    }

    const modeInstruction =
      focusMode === 'exam'
        ? 'Focus on high-yield exam mastery: include explicit formulas with variable meanings & units, boundary/edge-case conditions, likely synthesis/essay prompts with structured answer outlines, and side-by-side comparison tables for easily confused concepts.'
        : focusMode === 'brief'
        ? 'Keep the summary crisp and scannable as a 2-minute rapid pre-class or pre-exam revision sheet without losing technical accuracy.'
        : 'Produce a comprehensive, university-honors level study guide that builds deep conceptual intuition alongside rigorous technical precision, mechanisms, and worked applications.';

    const promptText = [
      courseCode ? `Course: ${courseCode}` : '',
      title ? `Material Title: ${title}` : '',
      modeInstruction,
      'Structure your output cleanly in Markdown with these sections:',
      '## 1. Core Overview',
      '2-3 precise sentences framing the central thesis, scope, and how this topic connects to broader course principles.',
      '## 2. Key Concepts, Definitions & Distinctions',
      'Sharp definitions, governing assumptions, and relationships (use Markdown tables to contrast two or more related concepts, methods, or models).',
      '## 3. Mechanisms, Formulas & Worked Examples',
      'Explain how mechanisms/algorithms/derivations actually work step by step, define every symbol/unit in key formulas, and include at least one concrete worked numerical or applied example grounded in the material.',
      '## 4. Common Pitfalls & Exam Traps',
      '3-5 subtle misconceptions, invalid assumptions, or sign/unit/edge-case mistakes commonly tested in exams.',
      '## 5. High-Yield Exam Takeaways & Self-Check Questions',
      '3-5 actionable revision checkpoints plus 2 quick self-test prompts with brief answers.',
      prepared.textContent
        ? `\nStudy Material Content:\n${sampleBalancedPromptText(prepared.textContent, MAX_PROMPT_TEXT_CHARS)}`
        : '\nSummarize the attached study document thoroughly.',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];
    const isHeavyPayload = prepared.mediaParts.length >= 5 || prepared.textContent.length > 50_000;

    const response = await generateWithRetryAndFallback(ai, {
      contents: { parts },
      thinkingLevel: focusMode === 'brief' ? 'low' : isHeavyPayload ? 'medium' : 'high',
      timeoutMs: isHeavyPayload ? 23_000 : 28_000,
      maxTotalMs: 46_000,
      config: {
        systemInstruction:
          'You are a top-tier university professor and academic study strategist. Deliver accurate, rigorous, deeply synthesized study guides grounded strictly in the provided material with zero fluff, filler, or vague generalities. Verify every equation, fact, and worked example internally before writing. Format formulas using plain text and Unicode math symbols (×, ÷, ≤, ≥, ≈, ≠, √, ∑, ∫, →, ⇒, x², nᵢ) instead of raw LaTeX delimiters like $$...$$ or \\frac{}{}.',
      },
    });

    const summary = response.text?.trim() || '';
    if (!summary) {
      return { status: 502, data: { error: 'Empty response received from AI.' } };
    }

    return { status: 200, data: { summary } };
  } catch (error) {
    console.error('AI summarize error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

interface RawQuizQuestion {
  question?: string;
  options?: string[];
  correctIndex?: number;
  explanation?: string;
}

const QUIZ_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    quizTitle: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          question: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          correctIndex: { type: Type.INTEGER },
          explanation: { type: Type.STRING },
        },
        required: ['question', 'options', 'correctIndex', 'explanation'],
      },
    },
  },
  required: ['quizTitle', 'questions'],
};

function normalizeAndBalanceQuestions(
  rawList: RawQuizQuestion[],
  limit: number,
  excludeStems: string[] = []
): Array<{ question: string; options: string[]; correctIndex: number; explanation: string }> {
  const seen = new Set<string>(
    excludeStems
      .map((s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim())
      .filter(Boolean)
  );
  const normalized: Array<{
    question: string;
    options: string[];
    correctIndex: number;
    explanation: string;
  }> = [];

  for (const q of rawList) {
    if (!q || !q.question || !Array.isArray(q.options) || q.options.length < 2) continue;
    const questionText = String(q.question).trim().slice(0, 1800);
    const dedupeKey = questionText.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!dedupeKey || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const opts = q.options.slice(0, 4).map((o) => String(o).trim());
    const rawIdx = Number.isFinite(q.correctIndex) ? Math.round(Number(q.correctIndex)) : 0;
    let clampedIdx = Math.max(0, Math.min(opts.length - 1, rawIdx));

    // Prevent positional-reference distortion ("Both A and B", "All of the above") before balancing
    const hasPositionalOption = opts.some((o) =>
      /\b(all of the above|none of the above|both [a-d] and [a-d]|above)\b/i.test(o)
    );
    if (!hasPositionalOption && opts.length === 4) {
      const targetIdx = normalized.length % 4;
      if (targetIdx !== clampedIdx) {
        const swapped = [...opts];
        const tmp = swapped[targetIdx];
        swapped[targetIdx] = swapped[clampedIdx];
        swapped[clampedIdx] = tmp;
        clampedIdx = targetIdx;
        opts.splice(0, 4, ...swapped);
      }
    }

    normalized.push({
      question: questionText,
      options: opts,
      correctIndex: clampedIdx,
      explanation: String(
        q.explanation || 'Review the corresponding concept and derivation in your course notes.'
      )
        .trim()
        .slice(0, 1200),
    });

    if (normalized.length >= limit) break;
  }

  return normalized;
}

export async function processQuiz(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const {
      title,
      courseCode,
      contentText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
      questionCount,
      difficulty,
      excludeQuestions,
      batchFocusOffset,
    } = body as {
      title?: string;
      courseCode?: string;
      contentText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
      questionCount?: number;
      difficulty?: string;
      excludeQuestions?: unknown;
      batchFocusOffset?: number;
    };

    const initialExcludeStems = Array.isArray(excludeQuestions)
      ? excludeQuestions
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 80)
          .map((item) => item.trim().slice(0, 140))
      : [];
    const focusOffset = Number.isFinite(batchFocusOffset) ? Math.max(0, Math.round(Number(batchFocusOffset))) : 0;

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }
    if (!prepared.textContent && prepared.mediaParts.length === 0) {
      return {
        status: 400,
        data: { error: 'Provide notes, past questions, or a supported file to generate a quiz.' },
      };
    }

    const count = Math.min(50, Math.max(3, Number(questionCount) || 5));
    const level = difficulty || 'Exam Standard';
    const quizStartedAt = Date.now();
    const TOTAL_QUIZ_BUDGET_MS = 52_000;

    const difficultyRubric =
      level === 'Challenging'
        ? 'Make every question genuinely demanding: require multi-step reasoning, edge-case analysis, synthesis across concepts, quantitative calculations, or subtle fault diagnosis—avoid trivial recall.'
        : level === 'Foundational'
        ? 'Test core definitions, conceptual intuition, cause-and-effect understanding, and clean introductory applications.'
        : 'Match authentic university midterm/final rigor: blend conceptual understanding (~35%), applied problem-solving/calculations (~40%), and error/edge-case diagnosis (~25%).';

    // Split larger quizzes (>14 questions) into <=13-question batches and run in waves of <=3 concurrent calls
    const batchAngles = [
      'Focus on core theoretical principles, mechanisms, definitions, and conceptual misconceptions.',
      'Focus on applied scenarios, numerical/quantitative problems, and boundary/edge cases.',
      'Focus on multi-step synthesis, experimental/code/proof diagnosis, and exam transfer questions.',
      'Focus on comparisons, trade-offs, system/process stages, and exception conditions.',
      'Focus on deeper implications, subtle distinctions, and non-obvious problem variations.',
    ];

    const batchSizes: number[] = [];
    if (count <= 14) {
      batchSizes.push(count);
    } else {
      const batchCountTotal = Math.ceil(count / 13);
      let remaining = count;
      for (let i = 0; i < batchCountTotal; i++) {
        const leftBatches = batchCountTotal - i;
        const size = Math.ceil(remaining / leftBatches);
        batchSizes.push(size);
        remaining -= size;
      }
    }

    const thinkingPref: ThinkingPreference =
      count > 14 ? 'low' : level === 'Challenging' ? 'high' : 'medium';

    const runBatch = async (
      batchCount: number,
      batchIdx: number,
      totalBatches: number,
      avoidStems: string[] = initialExcludeStems
    ) => {
      if (batchIdx > 0) {
        await sleep(Math.min(batchIdx, 2) * 200);
      }

      const remainingBudget = TOTAL_QUIZ_BUDGET_MS - (Date.now() - quizStartedAt);
      if (remainingBudget < 5_000) {
        throw new Error('Quiz generation time budget reached.');
      }

      const angleIdx = (batchIdx + focusOffset) % batchAngles.length;
      const angleInstruction =
        totalBatches > 1 || focusOffset > 0
          ? `Focus area: ${batchAngles[angleIdx]} Ensure completely distinct questions from any prior batch.`
          : 'Cover a balanced cognitive mix of conceptual reasoning (~35%), applied problem-solving/calculations (~40%), and edge-case/error diagnosis (~25%).';

      const explanationGuidance =
        count >= 20 || batchCount >= 10
          ? 'Keep explanations crisp yet illuminating (1-2 concise sentences proving why the correct choice holds and what misconception the top distractor reflects).'
          : 'Write thorough explanations (2 sentences: prove why the correct option holds and explain why the closest distractor fails).';

      const avoidBlock =
        avoidStems.length > 0
          ? `\nDo NOT repeat or rephrase any of these already-generated questions:\n${avoidStems
              .slice(-60)
              .map((s, idx) => `${idx + 1}. ${s}`)
              .join('\n')}`
          : '';

      const promptText = [
        `Create exactly ${batchCount} distinct, non-overlapping multiple-choice university questions at "${level}" difficulty.`,
        courseCode ? `Course: ${courseCode}` : '',
        title ? `Topic/Source: ${title}` : '',
        difficultyRubric,
        angleInstruction,
        'Quality & accuracy rules:',
        '- Solve and verify every calculation, logical condition, sign, and unit BEFORE setting correctIndex.',
        '- Each question must have 4 plausible, parallel options of similar specificity and length. Craft distractors from realistic student mistakes (e.g., wrong sign, inverted ratio, missing boundary condition, confused theorem)—never absurd fillers or "All/None of the above".',
        '- Exactly 1 option is unambiguously true (zero-based correctIndex 0-3). Vary correctIndex evenly across 0, 1, 2, 3.',
        `- ${explanationGuidance}`,
        '- Format any math using readable Unicode symbols (×, ÷, ≤, ≥, ≈, ≠, √, ∑, →, x², nᵢ) instead of raw LaTeX.',
        avoidBlock,
        prepared.textContent
          ? `\nSource Material:\n${prepared.textContent.slice(0, MAX_PROMPT_TEXT_CHARS)}`
          : '\nGenerate questions directly from the attached document.',
      ]
        .filter(Boolean)
        .join('\n');

      const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];

      const response = await generateWithRetryAndFallback(ai, {
        contents: { parts },
        thinkingLevel: thinkingPref,
        timeoutMs: Math.min(thinkingPref === 'high' ? 26_000 : 22_000, Math.max(8_000, remainingBudget - 1_500)),
        maxTotalMs: Math.min(totalBatches === 1 ? 45_000 : 30_000, remainingBudget),
        config: {
          systemInstruction:
            'You are a senior university professor writing rigorous, unambiguous, calculation-verified exam questions. Double-check every numerical answer and option match before emitting JSON. Always return valid JSON matching the schema.',
          responseMimeType: 'application/json',
          responseSchema: QUIZ_SCHEMA,
        },
      });

      return parseJsonResponse<{
        quizTitle?: string;
        questions?: RawQuizQuestion[];
      }>(response.text || '{}');
    };

    const collectedRaw: RawQuizQuestion[] = [];
    const collectedTitles: string[] = [];
    let lastRejection: unknown = null;

    // Run batches in controlled waves of up to 3 concurrent requests to avoid 429 burst failures
    const WAVE_SIZE = 3;
    for (let waveStart = 0; waveStart < batchSizes.length; waveStart += WAVE_SIZE) {
      if (Date.now() - quizStartedAt > TOTAL_QUIZ_BUDGET_MS - 5_000) break;
      const wave = batchSizes.slice(waveStart, waveStart + WAVE_SIZE);
      const settled = await Promise.allSettled(
        wave.map((size, offset) =>
          runBatch(size, waveStart + offset, batchSizes.length)
        )
      );
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          if (res.value.quizTitle && res.value.quizTitle.trim()) {
            collectedTitles.push(res.value.quizTitle.trim());
          }
          if (Array.isArray(res.value.questions)) {
            collectedRaw.push(...res.value.questions);
          }
        } else {
          lastRejection = res.reason;
        }
      }
    }

    let normalizedQuestions = normalizeAndBalanceQuestions(collectedRaw, count, initialExcludeStems);

    // Deficit top-up loop: if partial batches failed or duplicates reduced count below target, top up cleanly
    let topUpRound = 0;
    while (
      normalizedQuestions.length < count &&
      topUpRound < 2 &&
      Date.now() - quizStartedAt < TOTAL_QUIZ_BUDGET_MS - 6_000
    ) {
      topUpRound += 1;
      const missing = count - normalizedQuestions.length;
      const requestSize = Math.min(12, missing + 2);
      const avoidStems = [
        ...initialExcludeStems,
        ...normalizedQuestions.map((q) => q.question.slice(0, 95)),
      ];

      try {
        if (missing <= 10) {
          const topUpRes = await runBatch(
            requestSize,
            batchSizes.length + topUpRound,
            batchSizes.length + topUpRound + 1,
            avoidStems
          );
          if (Array.isArray(topUpRes.questions)) {
            collectedRaw.push(...topUpRes.questions);
          }
        } else {
          const splitA = Math.min(10, Math.ceil(missing / 2) + 1);
          const splitB = Math.min(10, missing - splitA + 2);
          const topSettled = await Promise.allSettled([
            runBatch(splitA, batchSizes.length + topUpRound, batchSizes.length + 3, avoidStems),
            runBatch(splitB, batchSizes.length + topUpRound + 1, batchSizes.length + 3, avoidStems),
          ]);
          for (const res of topSettled) {
            if (res.status === 'fulfilled' && Array.isArray(res.value.questions)) {
              collectedRaw.push(...res.value.questions);
            } else if (res.status === 'rejected') {
              lastRejection = res.reason;
            }
          }
        }
        normalizedQuestions = normalizeAndBalanceQuestions(collectedRaw, count, initialExcludeStems);
      } catch (topErr) {
        lastRejection = topErr;
        break;
      }
    }

    if (normalizedQuestions.length === 0) {
      if (lastRejection) {
        throw lastRejection;
      }
      return {
        status: 502,
        data: { error: 'Could not generate structured quiz questions from this input. Try adding more detail.' },
      };
    }

    const chosenTitle = collectedTitles[0] || title || 'Practice Quiz';

    return {
      status: 200,
      data: {
        quizTitle: chosenTitle,
        questions: normalizedQuestions,
      },
    };
  } catch (error) {
    console.error('AI quiz error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

export async function processFlashcards(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const { title, courseCode, contentText, fileDataUrl, fileMimeType, fileName, attachmentImages, cardCount } = body as {
      title?: string;
      courseCode?: string;
      contentText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
      cardCount?: number;
    };

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }
    if (!prepared.textContent && prepared.mediaParts.length === 0) {
      return { status: 400, data: { error: 'Provide notes or a supported file to generate flashcards.' } };
    }

    const count = Math.min(24, Math.max(4, Number(cardCount) || 8));

    const promptText = [
      `Generate exactly ${count} high-retention active-recall flashcards for university exam mastery.`,
      courseCode ? `Course: ${courseCode}` : '',
      title ? `Topic: ${title}` : '',
      'Cover the full breadth of the material: prioritize causal mechanisms, boundary/validity conditions, key contrasts between similar concepts, "what happens if X changes?" prompts, and formulas with units—avoid shallow trivia.',
      'Each card needs an unambiguous, focused prompt on the front (1-2 sentences), a precise yet complete answer on the back, and an insightful memory cue/hint that nudges recall without giving away the whole answer. Use readable Unicode math symbols instead of raw LaTeX.',
      prepared.textContent
        ? `\nSource Notes:\n${prepared.textContent.slice(0, MAX_PROMPT_TEXT_CHARS)}`
        : '\nExtract flashcards from the attached document.',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];

    const response = await generateWithRetryAndFallback(ai, {
      contents: { parts },
      thinkingLevel: 'high',
      timeoutMs: 30_000,
      maxTotalMs: 54_000,
      config: {
        systemInstruction:
          'You create crisp, deep, high-retention active-recall flashcards for university honors students. Always return valid JSON matching the schema.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cards: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  front: { type: Type.STRING },
                  back: { type: Type.STRING },
                  hint: { type: Type.STRING },
                },
                required: ['front', 'back', 'hint'],
              },
            },
          },
          required: ['cards'],
        },
      },
    });

    const parsed = parseJsonResponse<{
      cards?: Array<{ front?: string; back?: string; hint?: string }>;
    }>(response.text || '{}');

    const normalizedCards = (Array.isArray(parsed.cards) ? parsed.cards : [])
      .filter((c) => c && c.front && c.back)
      .map((c) => ({
        front: String(c.front).trim(),
        back: String(c.back).trim(),
        hint: String(c.hint || 'Recall the underlying principle or condition.').trim(),
      }));

    if (normalizedCards.length === 0) {
      return {
        status: 502,
        data: { error: 'Could not generate flashcards from this material. Try providing fuller notes.' },
      };
    }

    return { status: 200, data: { cards: normalizedCards } };
  } catch (error) {
    console.error('AI flashcards error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

export async function processExplain(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const { courseCode, title, questionText, fileDataUrl, fileMimeType, fileName, attachmentImages } = body as {
      courseCode?: string;
      title?: string;
      questionText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
    };

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText: questionText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }
    if (!prepared.textContent && prepared.mediaParts.length === 0) {
      return {
        status: 400,
        data: { error: 'Provide the past question text or attach a supported file to explain.' },
      };
    }

    const promptText = [
      courseCode ? `Course: ${courseCode}` : '',
      title ? `Past Paper: ${title}` : '',
      'Walk through this past exam question in clean Markdown using these sections:',
      '## 1. Problem Breakdown & Governing Principles',
      'Identify exactly what is asked, given parameters/units, constraints/assumptions, and the governing theorems or principles.',
      '## 2. Step-by-Step Worked Solution & Verification',
      'Show every logical or mathematical step clearly with justification (handle sub-parts (a), (b), (c)... explicitly if present), verify the final answer by checking units/bounds or substituting back, and note an alternative valid method briefly if one exists.',
      '## 3. Examiner Marking Rubric Points',
      'Bullet the exact method, intermediate, and final answer checkpoints that earn full marks.',
      '## 4. Common Mistakes & Traps to Avoid',
      'Highlight typical errors students lose marks on for this question.',
      prepared.textContent
        ? `\nQuestion Content:\n${prepared.textContent.slice(0, MAX_PROMPT_TEXT_CHARS)}`
        : '\nAnalyze the attached past exam paper thoroughly.',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];

    const response = await generateWithRetryAndFallback(ai, {
      contents: { parts },
      thinkingLevel: 'high',
      timeoutMs: 32_000,
      maxTotalMs: 55_000,
      config: {
        systemInstruction:
          'You are an experienced university teaching fellow and chief exam grader walking a student through a past paper with complete mathematical and logical rigor. Solve and double-check every step, arithmetic calculation, sign, and unit before writing. Format math using plain readable text and Unicode symbols (×, ÷, ≤, ≥, ≈, ≠, √, ∑, ∫, →, ⇒, x², nᵢ) rather than raw LaTeX delimiters.',
      },
    });

    const explanation = (response.text || '').trim();
    if (!explanation) {
      return { status: 502, data: { error: 'Empty response received from AI.' } };
    }

    return { status: 200, data: { explanation } };
  } catch (error) {
    console.error('AI explain error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

const VALID_SOLVE_STYLES = new Set(['step-by-step', 'exam-rubric', 'concise']);

export async function processSolve(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const {
      courseCode,
      title,
      contentText,
      questionText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
      specificQuestion,
      solveStyle,
    } = body as {
      courseCode?: string;
      title?: string;
      contentText?: string;
      questionText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
      specificQuestion?: string;
      solveStyle?: string;
    };

    const safeCourse = typeof courseCode === 'string' ? courseCode.trim().slice(0, 24) : '';
    const safeTitle = typeof title === 'string' ? title.trim().slice(0, 180) : '';
    const safeSpecific =
      typeof specificQuestion === 'string' ? specificQuestion.trim().slice(0, 500) : '';
    const safeStyle =
      typeof solveStyle === 'string' && VALID_SOLVE_STYLES.has(solveStyle)
        ? solveStyle
        : 'step-by-step';
    const rawText =
      typeof contentText === 'string' && contentText.trim()
        ? contentText
        : typeof questionText === 'string'
        ? questionText
        : '';

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText: rawText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }
    if (!prepared.textContent && prepared.mediaParts.length === 0) {
      return {
        status: 400,
        data: {
          error:
            'Provide question text or attach a supported file (.pdf, .doc/.docx, .ppt/.pptx, .txt, .md, or image) to solve.',
        },
      };
    }

    const styleGuidance =
      safeStyle === 'exam-rubric'
        ? 'Format the output like an official university Examiner Marking Scheme: for every question and sub-part (a), (b), (c)..., show the worked solution steps with clear mark-allocation checkpoints (e.g., [Method], [Substitution], [Final Answer]) and common pitfalls examiners penalize.'
        : safeStyle === 'concise'
        ? 'Keep each solution focused and fast to verify: state the question/part, give the final answer clearly up front, and list the essential formulas, equations, or reasoning steps concisely.'
        : 'Provide complete, easy-to-follow Step-by-Step Worked Solutions: for every question and sub-part (a), (b), (c)..., state the question clearly, list given values/assumptions and governing theorems or formulas, show every intermediate calculation or logical step explicitly, and box/bold the Final Answer.';

    const scopeInstruction = safeSpecific
      ? `Target focus requested by student: "${safeSpecific}". Solve this specific question, section, or sub-part completely using the full uploaded material as context.`
      : 'Identify and solve EVERY question, problem, exercise, or sub-part present in the uploaded material or past paper in order. If the material contains lecture notes/slides with embedded practice problems or tutorial questions, solve every question found. If the material contains only theory/lecture content with no explicit questions printed, state that briefly at the top and create and solve 4 representative exam-style worked problems grounded strictly in the material.';

    const promptText = [
      safeCourse ? `Course: ${safeCourse}` : '',
      safeTitle ? `Material / Past Paper: ${safeTitle}` : '',
      scopeInstruction,
      styleGuidance,
      'Accuracy, verification & formatting rules:',
      '- Use clean Markdown headings (`## Question 1`, `### Part (a)`, etc.) and bullet lists or tables where helpful.',
      '- For multiple-choice questions, evaluate all options, state the correct option letter/text, prove why it is correct, and explain why key distractors are wrong.',
      '- Format all mathematics using readable plain text and Unicode symbols (×, ÷, ≤, ≥, ≈, ≠, √, ∑, ∫, →, ⇒, x², nᵢ, π, θ, Δ) instead of raw LaTeX delimiters like $$...$$ or \\frac{}{}.',
      '- Perform an explicit Sanity Check / Verification on every solved problem (check physical/math units, substitute results back into original equations, verify boundary cases, and trace code/logic line by line) before presenting the Final Answer.',
      '- If any sub-question depends on a blurred or missing diagram detail, state the exact missing piece honestly instead of guessing.',
      prepared.textContent
        ? `\nUploaded Material / Questions Content:\n${prepared.textContent.slice(0, MAX_PROMPT_TEXT_CHARS)}`
        : '\nRead and solve the questions directly from the attached document or image.',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];

    const response = await generateWithRetryAndFallback(ai, {
      contents: { parts },
      thinkingLevel: safeStyle === 'concise' ? 'medium' : 'xhigh',
      timeoutMs: 28_000,
      maxTotalMs: 55_000,
      config: {
        systemInstruction:
          'You are an expert university professor, problem-solver, and chief exam marker. Solve questions from past papers, problem sets, lecture slides, and uploaded images with complete analytical precision. Independently verify every derivation, numerical step, unit, proof transition, and edge case before writing your final answer.',
      },
    });

    const solution = (response.text || '').trim();
    if (!solution) {
      return { status: 502, data: { error: 'Empty response received from AI.' } };
    }

    return { status: 200, data: { solution } };
  } catch (error) {
    console.error('AI solve error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

const VALID_FOLLOWUP_MODES = new Set([
  'summary',
  'solve',
  'explain',
  'quiz-review',
  'flashcards',
  'general',
]);

export async function processFollowup(body: Record<string, unknown>): Promise<AiHandlerResult> {
  let uploadedFileName: string | undefined;
  let aiClient: GoogleGenAI | null = null;
  try {
    const {
      mode,
      courseCode,
      title,
      contentText,
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
      aiOutput,
      history,
      question,
    } = body as {
      mode?: string;
      courseCode?: string;
      title?: string;
      contentText?: string;
      fileDataUrl?: string;
      fileMimeType?: string;
      fileName?: string;
      attachmentImages?: unknown;
      aiOutput?: string;
      history?: unknown;
      question?: string;
    };

    const safeQuestion = typeof question === 'string' ? question.trim().slice(0, 4_000) : '';
    if (!safeQuestion) {
      return {
        status: 400,
        data: { error: 'Enter a follow-up question for the AI tutor.' },
      };
    }

    const safeMode =
      typeof mode === 'string' && VALID_FOLLOWUP_MODES.has(mode) ? mode : 'general';
    const safeCourse = typeof courseCode === 'string' ? courseCode.trim().slice(0, 24) : '';
    const safeTitle = typeof title === 'string' ? title.trim().slice(0, 180) : '';
    const safeOutput = typeof aiOutput === 'string' ? aiOutput.trim().slice(0, 45_000) : '';

    const sanitizedHistory: Array<{ role: 'user' | 'assistant'; text: string }> = [];
    if (Array.isArray(history)) {
      for (const entry of history.slice(-12)) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as { role?: unknown; text?: unknown };
        const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
        const text = typeof item.text === 'string' ? item.text.trim().slice(0, 4_000) : '';
        if (role && text) {
          sanitizedHistory.push({ role, text });
        }
      }
    }

    const ai = getGeminiClient();
    aiClient = ai;
    const prepared = await prepareMaterialInput(ai, {
      contentText: typeof contentText === 'string' ? contentText : '',
      fileDataUrl,
      fileMimeType,
      fileName,
      attachmentImages,
    });
    uploadedFileName = prepared.uploadedFileName;

    if (prepared.unsupportedReason && !safeOutput) {
      return { status: 400, data: { error: prepared.unsupportedReason } };
    }

    const modeRoleLabel =
      safeMode === 'solve'
        ? 'Worked Solutions Follow-Up'
        : safeMode === 'explain'
        ? 'Past Question Walkthrough Follow-Up'
        : safeMode === 'quiz-review'
        ? 'Quiz Review & Wrong-Answer Diagnostic Coach'
        : safeMode === 'summary'
        ? 'Study Guide Follow-Up Tutor'
        : safeMode === 'flashcards'
        ? 'Active-Recall Flashcard Coach'
        : 'Study Tutor Follow-Up';

    const historyBlock =
      sanitizedHistory.length > 0
        ? `\nPrior Tutor Conversation:\n${sanitizedHistory
            .map((h) => `${h.role === 'user' ? 'Student' : 'AI Tutor'}: ${h.text}`)
            .join('\n\n')}`
        : '';

    const promptText = [
      `Session Context: ${modeRoleLabel}`,
      safeCourse ? `Course: ${safeCourse}` : '',
      safeTitle ? `Topic / Document: ${safeTitle}` : '',
      prepared.textContent
        ? `\nOriginal Study Material / Source Text:\n${prepared.textContent.slice(0, MAX_PROMPT_TEXT_CHARS)}`
        : '',
      safeOutput
        ? `\nCurrent Generated Study Output / Quiz Results Under Discussion:\n${safeOutput}`
        : '',
      historyBlock,
      `\nStudent's Follow-Up Request:\n${safeQuestion}`,
      '\nInstructions:',
      '- Answer directly, thoroughly, and clearly in clean Markdown grounded in the source material and prior output above.',
      '- If clarifying a solution step or missed quiz question, pinpoint the exact reasoning gap, show the corrected step-by-step derivation or logic, and explain how to avoid that trap next time.',
      '- Format all math using readable plain text and Unicode symbols (×, ÷, ≤, ≥, ≈, ≠, √, ∑, ∫, →, ⇒, x², nᵢ) instead of raw LaTeX delimiters.',
    ]
      .filter(Boolean)
      .join('\n');

    const parts: GeminiContentPart[] = [...prepared.mediaParts, { text: promptText }];

    const needsDeepReasoning =
      safeMode === 'solve' ||
      safeMode === 'explain' ||
      safeMode === 'quiz-review' ||
      /\b(prove|derive|verify|calculate|solve|why|missed|mistake|alternative|step)\b/i.test(safeQuestion);

    const response = await generateWithRetryAndFallback(ai, {
      contents: { parts },
      thinkingLevel: needsDeepReasoning ? 'high' : 'medium',
      timeoutMs: 28_000,
      maxTotalMs: 52_000,
      config: {
        systemInstruction:
          'You are a brilliant, patient university tutor and chief exam marker continuing an interactive study session. Ground every explanation in the uploaded material and prior generated work. Verify every step, calculation, and factual claim before responding.',
      },
    });

    const answer = (response.text || '').trim();
    if (!answer) {
      return { status: 502, data: { error: 'Empty response received from AI.' } };
    }

    return { status: 200, data: { answer } };
  } catch (error) {
    console.error('AI followup error:', error);
    const parsed = parseApiError(error);
    return { status: parsed.status, data: { error: parsed.message } };
  } finally {
    if (uploadedFileName && aiClient) {
      await aiClient.files.delete({ name: uploadedFileName }).catch(() => {});
    }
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

export async function handleVercelAiEndpoint(
  req: NodeReqLike,
  res: NodeResLike,
  handler: (body: Record<string, unknown>) => Promise<AiHandlerResult>
) {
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
    const result = await handler(body);
    res.statusCode = result.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result.data));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid request payload.';
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: message }));
  }
}
