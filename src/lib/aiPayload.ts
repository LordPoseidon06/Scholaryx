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
const TOTAL_MEDIA_BUDGET_CHARS = 2_400_000;
const MAX_TEXT_CHARS = 150_000;
const MAX_SERIALIZED_PAYLOAD_CHARS = 3_800_000;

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

function sampleTextBalanced(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars < 1200) return clean.slice(0, maxChars);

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

function mergeDistinctText(primary: string | undefined, extracted: string | undefined): string {
  const cleanPrimary = stripSyntheticPlaceholder(primary || '');
  const cleanExtracted = (extracted || '').trim();
  if (!cleanPrimary) return sampleTextBalanced(cleanExtracted, MAX_TEXT_CHARS);
  if (!cleanExtracted) return sampleTextBalanced(cleanPrimary, MAX_TEXT_CHARS);

  const primaryHead = cleanPrimary.slice(0, Math.min(cleanPrimary.length, 140));
  const extractedHead = cleanExtracted.slice(0, Math.min(cleanExtracted.length, 140));

  if (cleanExtracted.length >= cleanPrimary.length && cleanExtracted.includes(primaryHead)) {
    return sampleTextBalanced(cleanExtracted, MAX_TEXT_CHARS);
  }
  if (cleanPrimary.length >= cleanExtracted.length && cleanPrimary.includes(extractedHead)) {
    return sampleTextBalanced(cleanPrimary, MAX_TEXT_CHARS);
  }
  return sampleTextBalanced(`${cleanPrimary}\n\n${cleanExtracted}`, MAX_TEXT_CHARS);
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
  const safeMaxDim = Math.min(preferredMaxDim, 1900);

  const profiles = [
    { maxDim: safeMaxDim, quality: 0.84 },
    { maxDim: Math.min(safeMaxDim, 1400), quality: 0.74 },
    { maxDim: Math.min(safeMaxDim, 1100), quality: 0.64 },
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
  const scale = Math.min(1, 760 / Math.max(rawW, rawH));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rawW * scale));
  canvas.height = Math.max(1, Math.round(rawH * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const encoded = canvas.toDataURL('image/jpeg', 0.44);
  const parsed = parseDataUrlParts(encoded);
  if (!parsed) return null;
  return {
    dataUrl: encoded,
    mimeType: 'image/jpeg',
    base64: parsed.base64,
  };
}

function sampleEvenly<T>(items: T[], maxCount: number): T[] {
  if (items.length <= maxCount) return items;
  if (maxCount <= 1) return items.slice(0, maxCount);
  const sampled: T[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (items.length - 1)) / (maxCount - 1));
    sampled.push(items[idx]);
  }
  return sampled;
}

async function packImagesWithinBudget(
  candidateDataUrls: string[],
  budgetChars: number,
  maxCount: number
): Promise<InlineAiImage[]> {
  const uniqueUrls = sampleEvenly(
    Array.from(new Set(candidateDataUrls.filter(Boolean))),
    maxCount
  );
  const packed: InlineAiImage[] = [];
  let usedChars = 0;

  for (let idx = 0; idx < uniqueUrls.length; idx++) {
    if (usedChars >= budgetChars) break;
    const remaining = budgetChars - usedChars;
    const remainingSlots = Math.max(1, uniqueUrls.length - idx);
    const slotCap = Math.max(85_000, Math.min(380_000, Math.floor(remaining / remainingSlots)));
    const url = uniqueUrls[idx];
    const parsed = parseDataUrlParts(url);

    if (
      parsed &&
      GEMINI_NATIVE_IMAGE_MIMES.has(parsed.mimeType) &&
      parsed.base64.length <= Math.min(slotCap, remaining)
    ) {
      packed.push({ mimeType: parsed.mimeType, data: parsed.base64 });
      usedChars += parsed.base64.length;
      continue;
    }

    const compressed = await compressImageDataUrlToJpeg(
      url,
      Math.min(slotCap, remaining),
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
  const headCount = Math.min(4, Math.floor(maxPages / 3));
  for (let p = 1; p <= headCount; p++) chosen.add(p);

  const remainingSlots = maxPages - chosen.size;
  const span = totalPages - headCount;
  for (let i = 0; i < remainingSlots; i++) {
    const p = headCount + Math.max(1, Math.round(((i + 0.5) * span) / remainingSlots));
    if (p <= totalPages) chosen.add(p);
  }
  return Array.from(chosen).sort((a, b) => a - b);
}

function enforceSerializedPayloadLimit(payload: PreparedAiRequestPayload): PreparedAiRequestPayload {
  const estimateSize = (candidate: PreparedAiRequestPayload): number => {
    try {
      return JSON.stringify(candidate).length;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  };

  if (estimateSize(payload) <= MAX_SERIALIZED_PAYLOAD_CHARS) {
    return payload;
  }

  const adjusted: PreparedAiRequestPayload = {
    ...payload,
    attachmentImages: payload.attachmentImages ? [...payload.attachmentImages] : undefined,
  };

  if (adjusted.attachmentImages && adjusted.attachmentImages.length > 0) {
    while (adjusted.attachmentImages.length > 1 && estimateSize(adjusted) > MAX_SERIALIZED_PAYLOAD_CHARS) {
      // Drop from middle/alternating slots before touching page 1
      const removeIdx = adjusted.attachmentImages.length > 2
        ? Math.floor(adjusted.attachmentImages.length / 2)
        : adjusted.attachmentImages.length - 1;
      adjusted.attachmentImages.splice(removeIdx, 1);
    }
    if (adjusted.attachmentImages.length === 0) {
      delete adjusted.attachmentImages;
    }
  }

  if (estimateSize(adjusted) > MAX_SERIALIZED_PAYLOAD_CHARS && adjusted.contentText.length > 40_000) {
    const excess = estimateSize(adjusted) - MAX_SERIALIZED_PAYLOAD_CHARS;
    const nextMax = Math.max(30_000, adjusted.contentText.length - excess - 25_000);
    adjusted.contentText = sampleTextBalanced(adjusted.contentText, nextMax);
  }

  return adjusted;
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
    const maxTextPages = Math.min(totalPages, 220);
    const pageSections: string[] = [];
    const sparsePages: number[] = [];
    let totalCollectedChars = 0;
    const MAX_RAW_COLLECT_CHARS = 450_000;

    for (let p = 1; p <= maxTextPages; p++) {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      const strings = tc.items
        .map((item) => ('str' in item ? String(item.str || '') : ''))
        .filter(Boolean);
      const pageText = strings.join(' ').replace(/[ \t]+/g, ' ').trim();
      const nonSpaceLen = pageText.replace(/\s+/g, '').length;

      if (nonSpaceLen < 140 && p <= 80) {
        sparsePages.push(p);
      }

      if (pageText && totalCollectedChars < MAX_RAW_COLLECT_CHARS) {
        const chunk = `[Page ${p}]\n${pageText}`;
        pageSections.push(chunk);
        totalCollectedChars += chunk.length + 2;
      }
    }

    const rawJoinedText = pageSections.join('\n\n').trim();
    const extractedText = sampleTextBalanced(rawJoinedText, MAX_TEXT_CHARS);
    const meaningfulChars = rawJoinedText.replace(/\s+/g, '').length;
    const avgCharsPerPage = meaningfulChars / Math.max(1, maxTextPages);
    const isSparseOrSlideDeck =
      meaningfulChars < 180 ||
      (totalPages >= 3 && avgCharsPerPage < 220) ||
      sparsePages.length >= Math.max(3, Math.ceil(Math.min(maxTextPages, 80) * 0.4));

    const attachmentImages: InlineAiImage[] = [];

    const renderPageToJpeg = async (
      pageNum: number,
      targetMaxDim: number,
      quality: number
    ): Promise<InlineAiImage | null> => {
      if (typeof document === 'undefined') return null;
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const maxEdge = Math.max(baseViewport.width || 612, baseViewport.height || 792);
      const scale = Math.min(2, Math.min(targetMaxDim, 1800) / maxEdge);
      const viewport = page.getViewport({ scale: Math.max(0.45, scale) });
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

    const renderPageWithinSlot = async (
      pageNum: number,
      slotBudget: number
    ): Promise<InlineAiImage | null> => {
      const tiers =
        slotBudget >= 220_000
          ? [
              { dim: 1300, q: 0.74 },
              { dim: 1080, q: 0.62 },
              { dim: 880, q: 0.5 },
              { dim: 720, q: 0.42 },
            ]
          : slotBudget >= 140_000
          ? [
              { dim: 1120, q: 0.66 },
              { dim: 920, q: 0.54 },
              { dim: 740, q: 0.44 },
            ]
          : [
              { dim: 960, q: 0.56 },
              { dim: 780, q: 0.46 },
              { dim: 660, q: 0.38 },
            ];

      let best: InlineAiImage | null = null;
      for (const tier of tiers) {
        const rendered = await renderPageToJpeg(pageNum, tier.dim, tier.q);
        if (!rendered) continue;
        best = rendered;
        if (rendered.data.length <= slotBudget) {
          return rendered;
        }
      }
      return best;
    };

    if (!isSparseOrSlideDeck) {
      // Text-rich PDF: send balanced extracted text, plus rendered snapshots of up to 8 sparse/diagram pages
      let imageBudgetUsed = 0;
      const imageBudgetCap = 1_550_000;
      const targetSparse = sampleEvenly(sparsePages, 8);
      for (let i = 0; i < targetSparse.length; i++) {
        if (imageBudgetUsed >= imageBudgetCap) break;
        const remainingBudget = imageBudgetCap - imageBudgetUsed;
        const slotBudget = Math.max(95_000, Math.floor(remainingBudget / (targetSparse.length - i)));
        try {
          const rendered = await renderPageWithinSlot(targetSparse[i], slotBudget);
          if (rendered && imageBudgetUsed + rendered.data.length <= imageBudgetCap) {
            attachmentImages.push(rendered);
            imageBudgetUsed += rendered.data.length;
          }
        } catch {
          // Skip individual page render failure
        }
      }

      return enforceSerializedPayloadLimit({
        contentText: mergeDistinctText(userContentText, extractedText),
        fileMimeType: 'application/pdf',
        fileName,
        ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
      });
    }

    // Scanned, image-only, or slide/diagram-heavy PDF: rasterize representative pages evenly across entire PDF
    const pagesToRender = selectRepresentativePageNumbers(totalPages, 18);
    const mergedText = mergeDistinctText(userContentText, extractedText);
    const mediaBudget = Math.max(
      1_400_000,
      TOTAL_MEDIA_BUDGET_CHARS - Math.min(mergedText.length, 300_000)
    );
    let budgetUsed = 0;

    for (let i = 0; i < pagesToRender.length; i++) {
      if (budgetUsed >= mediaBudget) break;
      const remainingBudget = mediaBudget - budgetUsed;
      const remainingSlots = Math.max(1, pagesToRender.length - i);
      const slotBudget = Math.max(85_000, Math.floor(remainingBudget / remainingSlots));

      try {
        const rendered = await renderPageWithinSlot(pagesToRender[i], slotBudget);
        if (rendered && budgetUsed + rendered.data.length <= mediaBudget) {
          attachmentImages.push(rendered);
          budgetUsed += rendered.data.length;
        }
      } catch {
        // Continue rendering remaining pages
      }
    }

    if (attachmentImages.length === 0 && !mergedText) {
      throw new Error(
        `Could not read pages from "${fileName || 'this PDF'}". Export a smaller or text-searchable copy and retry.`
      );
    }

    return enforceSerializedPayloadLimit({
      contentText: mergedText,
      fileMimeType: 'application/pdf',
      fileName,
      ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
    });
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
    return enforceSerializedPayloadLimit({
      contentText: sampleTextBalanced(cleanUserText, MAX_TEXT_CHARS),
      fileMimeType: input.fileMimeType,
      fileName: input.fileName,
    });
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
    return enforceSerializedPayloadLimit({
      contentText: sampleTextBalanced(cleanUserText, MAX_TEXT_CHARS),
      fileDataUrl: rawUrl,
      fileMimeType: resolvedMime,
      fileName: input.fileName,
    });
  }

  // Images that are oversized (> ~1.35 MB binary) or non-native formats (GIF/BMP/SVG/AVIF/TIFF)
  if (resolvedMime.startsWith('image/')) {
    if (resolvedMime === 'image/svg+xml' && isSmallDirectFile) {
      return enforceSerializedPayloadLimit({
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      });
    }
    const compressed = await compressImageDataUrlToJpeg(rawUrl, DIRECT_FILE_MAX_CHARS, 1900);
    if (compressed) {
      return enforceSerializedPayloadLimit({
        contentText: cleanUserText,
        fileDataUrl: compressed.dataUrl,
        fileMimeType: compressed.mimeType,
        fileName: input.fileName,
      });
    }
    if (GEMINI_NATIVE_IMAGE_MIMES.has(resolvedMime) && rawUrl.length <= 3_400_000) {
      return enforceSerializedPayloadLimit({
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      });
    }
    if (!cleanUserText) {
      throw new Error(
        `Could not process large image "${input.fileName || 'image'}" in browser. Convert or resize it under 3 MB as JPEG/PNG and retry.`
      );
    }
    return enforceSerializedPayloadLimit({
      contentText: sampleTextBalanced(cleanUserText, MAX_TEXT_CHARS),
      fileMimeType: resolvedMime,
      fileName: input.fileName,
    });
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

  // Attach compressed embedded diagrams/slide figures evenly across deck within budget
  const attachmentImages =
    candidateImages.length > 0
      ? await packImagesWithinBudget(
          candidateImages,
          Math.max(1_400_000, TOTAL_MEDIA_BUDGET_CHARS - Math.min(mergedText.length * 2, 500_000)),
          16
        )
      : [];

  if (!mergedText && attachmentImages.length === 0) {
    if (isSmallDirectFile) {
      return enforceSerializedPayloadLimit({
        contentText: cleanUserText,
        fileDataUrl: rawUrl,
        fileMimeType: resolvedMime,
        fileName: input.fileName,
      });
    }
    throw new Error(
      preview.errorHint ||
        `Could not extract readable text or images from "${input.fileName || 'this large file'}". Export it as PDF or paste key notes.`
    );
  }

  return enforceSerializedPayloadLimit({
    contentText: mergedText,
    fileMimeType: resolvedMime,
    fileName: input.fileName,
    ...(attachmentImages.length > 0 ? { attachmentImages } : {}),
  });
}
