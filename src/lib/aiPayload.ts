import { extractMaterialForPreview } from './clientExtract';
import { inferMimeTypeFromExtension, isPdfAttachment } from './utils';

export interface InlineAiImage {
  mimeType: string;
  data: string;
}

export interface PreparedAiRequestPayload {
  contentText: string;
  fileDataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  attachmentImages?: InlineAiImage[];
}

// Keep serialized request bodies well below Vercel's 4.5 MB serverless payload limit
const DIRECT_FILE_MAX_CHARS = 1_800_000;
const TOTAL_MEDIA_BUDGET_CHARS = 2_500_000;
const MAX_TEXT_CHARS = 150_000;

const GEMINI_NATIVE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
]);

function stripSyntheticPlaceholder(text: string): string {
  const trimmed = text.trim();
  if (/^(Uploaded resource|Attached file):\s.+$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function mergeDistinctText(primary: string | undefined, extracted: string | undefined): string {
  const cleanPrimary = stripSyntheticPlaceholder(primary || '');
  const cleanExtracted = (extracted || '').trim();
  if (!cleanPrimary) return cleanExtracted.slice(0, MAX_TEXT_CHARS);
  if (!cleanExtracted) return cleanPrimary.slice(0, MAX_TEXT_CHARS);
  if (cleanPrimary.includes(cleanExtracted.slice(0, 120))) {
    return cleanPrimary.slice(0, MAX_TEXT_CHARS);
  }
  return `${cleanPrimary}\n\n${cleanExtracted}`.slice(0, MAX_TEXT_CHARS);
}

function parseDataUrlParts(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = dataUrl.match(/^data:([^,;]*)(?:;[^,]*)?;base64,([\s\S]+)$/i);
  if (!match) return null;
  let mime = match[1].trim().toLowerCase();
  if (mime === 'image/jpg' || mime === 'image/pjpeg') mime = 'image/jpeg';
  return {
    mimeType: mime,
    base64: match[2].replace(/\s+/g, ''),
  };
}

async function compressImageDataUrlToJpeg(
  dataUrl: string,
  maxBytesChars = 1_600_000,
  preferredMaxDim = 1800
): Promise<{ dataUrl: string; mimeType: string; base64: string } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;

  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = dataUrl;
  });
  if (!img) return null;

  const rawW = img.naturalWidth || img.width || 1200;
  const rawH = img.naturalHeight || img.height || 900;

  const profiles = [
    { maxDim: preferredMaxDim, quality: 0.84 },
    { maxDim: Math.min(preferredMaxDim, 1400), quality: 0.74 },
    { maxDim: Math.min(preferredMaxDim, 1100), quality: 0.64 },
    { maxDim: 900, quality: 0.54 },
  ];

  for (const profile of profiles) {
    const scale = Math.min(1, profile.maxDim / Math.max(rawW, rawH));
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const encoded = canvas.toDataURL('image/jpeg', profile.quality);
    const parsed = parseDataUrlParts(encoded);
    if (parsed && encoded.length <= maxBytesChars) {
      return {
        dataUrl: encoded,
        mimeType: 'image/jpeg',
        base64: parsed.base64,
      };
    }
  }

  // Last-resort smallest encoding
  const scale = Math.min(1, 800 / Math.max(rawW, rawH));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rawW * scale));
  canvas.height = Math.max(1, Math.round(rawH * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const encoded = canvas.toDataURL('image/jpeg', 0.45);
  const parsed = parseDataUrlParts(encoded);
  if (!parsed) return null;
  return {
    dataUrl: encoded,
    mimeType: 'image/jpeg',
    base64: parsed.base64,
  };
}

async function packImagesWithinBudget(
  candidateDataUrls: string[],
  budgetChars: number,
  maxCount: number
): Promise<InlineAiImage[]> {
  const uniqueUrls = Array.from(new Set(candidateDataUrls.filter(Boolean))).slice(0, maxCount);
  const packed: InlineAiImage[] = [];
  let usedChars = 0;

  for (const url of uniqueUrls) {
    if (usedChars >= budgetChars) break;
    const remaining = budgetChars - usedChars;
    const parsed = parseDataUrlParts(url);

    if (
      parsed &&
      GEMINI_NATIVE_IMAGE_MIMES.has(parsed.mimeType) &&
      parsed.base64.length <= Math.min(450_000, remaining)
    ) {
      packed.push({ mimeType: parsed.mimeType, data: parsed.base64 });
      usedChars += parsed.base64.length;
      continue;
    }

    const compressed = await compressImageDataUrlToJpeg(
      url,
      Math.min(420_000, remaining),
      1250
    );
    if (compressed && compressed.base64.length <= remaining) {
      packed.push({ mimeType: compressed.mimeType, data: compressed.base64 });
      usedChars += compressed.base64.length;
    }
  }

  return packed;
}

function selectRepresentativePageNumbers(totalPages: number, maxPages: number): number[] {
  if (totalPages <= maxPages) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const chosen = new Set<number>();
  const headCount = Math.min(6, Math.floor(maxPages / 2));
  for (let p = 1; p <= headCount; p++) chosen.add(p);

  const remainingSlots = maxPages - chosen.size;
  const span = totalPages - headCount;
  for (let i = 0; i < remainingSlots; i++) {
    const p = headCount + Math.max(1, Math.round(((i + 0.5) * span) / remainingSlots));
    if (p <= totalPages) chosen.add(p);
  }
  return Array.from(chosen).sort((a, b) => a - b);
}

async function prepareLargePdfPayload(
  fileDataUrl: string,
  userContentText: string,
  fileName?: string
): Promise<PreparedAiRequestPayload> {
  const { dataUrlToPdfBytes, pdfjsLib } = await import('./pdfjsClient');
  const bytes = dataUrlToPdfBytes(fileDataUrl);
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  const pdfDoc = await loadingTask.promise;

  try {
    const totalPages = pdfDoc.numPages || 0;
    const maxTextPages = Math.min(totalPages, 180);
    const pageSections: string[] = [];
    const sparsePages: number[] = [];
    let totalExtractedChars = 0;

    for (let p = 1; p <= maxTextPages; p++) {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      const strings = tc.items
        .map((item) => ('str' in item ? String(item.str || '') : ''))
        .filter(Boolean);
      const pageText = strings.join(' ').replace(/[ \t]+/g, ' ').trim();
      const nonSpaceLen = pageText.replace(/\s+/g, '').length;

      if (nonSpaceLen < 60 && p <= 60) {
        sparsePages.push(p);
      }

      if (pageText && totalExtractedChars < MAX_TEXT_CHARS) {
        const chunk = `[Page ${p}]\n${pageText}`;
        pageSections.push(chunk);
        totalExtractedChars += chunk.length + 2;
      }
    }

    const extractedText = pageSections.join('\n\n').slice(0, MAX_TEXT_CHARS).trim();
    const meaningfulChars = extractedText.replace(/\s+/g, '').length;
    const attachmentImages: InlineAiImage[] = [];

    const renderPageToJpeg = async (
      pageNum: number,
      targetMaxDim: number,
      quality: number
    ): Promise<InlineAiImage | null> => {
      if (typeof document === 'undefined') return null;
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(2, targetMaxDim / Math.max(baseViewport.width || 612, baseViewport.height || 792));
      const viewport = page.getViewport({ scale: Math.max(0.5, scale) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvas,
        canvasContext: ctx,
        viewport,
      }).promise;

      const encoded = canvas.toDataURL('image/jpeg', quality);
      const parsed = parseDataUrlParts(encoded);
      if (!parsed) return null;
      return { mimeType: 'image/jpeg', data: parsed.base64 };
    };

    if (meaningfulChars >= 180) {
      // Text-rich PDF: send full extracted text, plus rendered snapshots of up to 8 sparse/diagram pages
      let imageBudgetUsed = 0;
      const imageBudgetCap = 1_650_000;
      for (const p of sparsePages.slice(0, 8)) {
        if (imageBudgetUsed >= imageBudgetCap) break;
        try {
          const rendered = await renderPageToJpeg(p, 1150, 0.74);
          if (rendered && imageBudgetUsed + rendered.data.length <= imageBudgetCap) {
            attachmentImages.push(rendered);
            imageBudgetUsed += rendered.data.length;
          }
        } catch {
          // Skip individual page render failure
        }
      }

      return {
        contentText: mergeDistinctText(userContentText, extractedText),
        fileMimeType: 'application/pdf',
        fileName,
        ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
      };
    }

    // Scanned / handwritten / image-only PDF (> 2 MB): rasterize representative pages within payload budget
    const pagesToRender = selectRepresentativePageNumbers(totalPages, 20);
    let budgetUsed = 0;
    const perPageTarget = Math.max(120_000, Math.floor(TOTAL_MEDIA_BUDGET_CHARS / Math.max(1, pagesToRender.length)));
    const quality = perPageTarget > 220_000 ? 0.74 : 0.64;
    const maxDim = perPageTarget > 220_000 ? 1320 : 1120;

    for (const p of pagesToRender) {
      if (budgetUsed >= TOTAL_MEDIA_BUDGET_CHARS) break;
      try {
        let rendered = await renderPageToJpeg(p, maxDim, quality);
        if (rendered && budgetUsed + rendered.data.length > TOTAL_MEDIA_BUDGET_CHARS) {
          rendered = await renderPageToJpeg(p, 920, 0.52);
        }
        if (rendered && budgetUsed + rendered.data.length <= TOTAL_MEDIA_BUDGET_CHARS) {
          attachmentImages.push(rendered);
          budgetUsed += rendered.data.length;
        }
      } catch {
        // Continue rendering remaining pages
      }
    }

    if (attachmentImages.length === 0 && !stripSyntheticPlaceholder(userContentText)) {
      throw new Error(
        `Could not read pages from "${fileName || 'this PDF'}". Export a smaller or text-searchable copy and retry.`
      );
    }

    return {
      contentText: mergeDistinctText(userContentText, extractedText),
      fileMimeType: 'application/pdf',
      fileName,
      ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
    };
  } finally {
    void loadingTask.destroy();
  }
}

export async function prepareAiRequestPayload(input: {
  contentText?: string;
  fileDataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
}): Promise<PreparedAiRequestPayload> {
  const cleanUserText = stripSyntheticPlaceholder(input.contentText || '');
  const rawUrl = input.fileDataUrl?.trim() || '';
  if (!rawUrl) {
    return {
      contentText: cleanUserText,
      fileMimeType: input.fileMimeType,
      fileName: input.fileName,
    };
  }

  const parsedHeader = parseDataUrlParts(rawUrl);
  const resolvedMime = inferMimeTypeFromExtension(
    input.fileName || '',
    parsedHeader?.mimeType || input.fileMimeType
  );

  // Small native PDF / image / text files pass straight through without client overhead
  const isSmallDirectFile = rawUrl.length <= DIRECT_FILE_MAX_CHARS;
  const isNativeGeminiMedia =
    resolvedMime === 'application/pdf' || GEMINI_NATIVE_IMAGE_MIMES.has(resolvedMime);

  if (isSmallDirectFile && (isNativeGeminiMedia || resolvedMime.startsWith('text/') || resolvedMime === 'application/json')) {
    return {
      contentText: cleanUserText,
      fileDataUrl: rawUrl,
      fileMimeType: resolvedMime,
      fileName: input.fileName,
    };
  }

  // Images that are oversized (> ~1.35 MB binary) or non-native formats (GIF/BMP/SVG/AVIF/TIFF)
  if (resolvedMime.startsWith('image/')) {
    if (resolvedMime === 'image/svg+xml' && isSmallDirectFile) {
      return {
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      };
    }
    const compressed = await compressImageDataUrlToJpeg(rawUrl, DIRECT_FILE_MAX_CHARS, 1900);
    if (compressed) {
      return {
        contentText: cleanUserText,
        fileDataUrl: compressed.dataUrl,
        fileMimeType: compressed.mimeType,
        fileName: input.fileName,
      };
    }
    if (isSmallDirectFile) {
      return {
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      };
    }
  }

  // Large PDFs (> ~1.35 MB) -> extract text and/or compact page snapshots under the 4.5 MB limit
  if (
    isPdfAttachment({
      fileMimeType: resolvedMime,
      fileName: input.fileName,
      dataUrl: rawUrl,
    })
  ) {
    return await prepareLargePdfPayload(rawUrl, cleanUserText, input.fileName);
  }

  // Office documents (.pptx, .ppt, .docx, .doc, .rtf) and other oversized text/HTML/SVG files:
  // Extract text & embedded slide/document images in browser so multi-MB PowerPoint/Word decks work reliably!
  const preview = await extractMaterialForPreview({
    dataUrl: rawUrl,
    fileMimeType: resolvedMime,
    fileName: input.fileName,
    contentText: cleanUserText,
  });

  // Legacy binary wrapped as PDF inside clientExtract
  if (preview.kind === 'pdf') {
    return await prepareLargePdfPayload(rawUrl, cleanUserText, input.fileName);
  }

  const mergedText = mergeDistinctText(cleanUserText, preview.text);
  const candidateImages: string[] = [
    ...(preview.embeddedImages || []),
    ...(preview.slides?.flatMap((s) => s.images || []) || []),
  ];

  // Attach compressed embedded diagrams/slide figures if text is sparse or figures exist
  const attachmentImages =
    candidateImages.length > 0
      ? await packImagesWithinBudget(
          candidateImages,
          TOTAL_MEDIA_BUDGET_CHARS - Math.min(mergedText.length * 2, 400_000),
          12
        )
      : [];

  if (!mergedText && attachmentImages.length === 0) {
    if (isSmallDirectFile) {
      return {
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      };
    }
    throw new Error(
      preview.errorHint ||
        `Could not extract readable text or images from "${input.fileName || 'this large file'}". Export it as PDF or paste key notes.`
    );
  }

  return {
    contentText: mergedText,
    fileMimeType: resolvedMime,
    fileName: input.fileName,
    ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
  };
}
