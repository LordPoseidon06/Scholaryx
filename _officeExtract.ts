import * as CFB from 'cfb';
import JSZip from 'jszip';
import WordExtractor from 'word-extractor';

export interface OfficeExtractionResult {
  text: string;
  detectedMimeType?: string;
  encrypted?: boolean;
  errorHint?: string;
  embeddedImages?: Array<{ mimeType: string; data: string }>;
}

const OOXML_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

async function collectOoxmlMediaImages(
  zip: JSZip,
  prefix: 'ppt/media/' | 'word/media/',
  maxImages = 12
): Promise<Array<{ mimeType: string; data: string }>> {
  const paths = Object.keys(zip.files)
    .filter((name) => name.toLowerCase().startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const out: Array<{ mimeType: string; data: string }> = [];
  for (const p of paths) {
    if (out.length >= maxImages) break;
    const ext = p.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
    const mimeType = OOXML_IMAGE_MIME[ext];
    if (!mimeType) continue;
    const buf = await zip.file(p)?.async('nodebuffer');
    if (!buf || buf.length === 0 || buf.length > 4 * 1024 * 1024) continue;
    out.push({ mimeType, data: buf.toString('base64') });
  }
  return out;
}

export function extractSvgText(svgRaw: string): string {
  const withoutStyle = svgRaw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ');
  const textMatches = Array.from(
    withoutStyle.matchAll(/<(?:text|tspan|title|desc)\b[^>]*>([\s\S]*?)<\/(?:text|tspan|title|desc)>/gi)
  )
    .map((m) => normalizeExtractedText(decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' '))))
    .filter(Boolean);
  if (textMatches.length > 0) {
    return normalizeExtractedText(textMatches.join('\n'));
  }
  return '';
}

const WINDOWS_1252_MAP: Record<number, string> = {
  0x80: '€',
  0x82: '‚',
  0x83: 'ƒ',
  0x84: '„',
  0x85: '…',
  0x86: '†',
  0x87: '‡',
  0x88: 'ˆ',
  0x89: '‰',
  0x8a: 'Š',
  0x8b: '‹',
  0x8c: 'Œ',
  0x8e: 'Ž',
  0x91: '‘',
  0x92: '’',
  0x93: '“',
  0x94: '”',
  0x95: '•',
  0x96: '–',
  0x97: '—',
  0x98: '˜',
  0x99: '™',
  0x9a: 'š',
  0x9b: '›',
  0x9c: 'œ',
  0x9e: 'ž',
  0x9f: 'Ÿ',
};

function decodeWindows1252(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b >= 0x80 && b <= 0x9f && WINDOWS_1252_MAP[b]) {
      out += WINDOWS_1252_MAP[b];
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u000b/g, '\n')
    .replace(/\u0007/g, '\t')
    .replace(/[\u0001-\u0008\u000c\u000e-\u001f]/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hasOle2Magic(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  );
}

function hasZipMagic(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function hasPdfMagic(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  return buf.subarray(0, 16).toString('latin1').includes('%PDF-');
}

function stripRtfToText(rtf: string): string {
  const skipDestinations = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'fldinst',
    'datafield',
    'themedata',
    'colorschememapping',
    'latentstyles',
    'datastore',
    'xmlnstbl',
    'listtable',
    'listoverridetable',
    'revtbl',
    'rsidtbl',
  ]);

  const stack: Array<{ uc: number; skip: boolean }> = [{ uc: 1, skip: false }];
  let out = '';
  let i = 0;
  let skipChars = 0;

  while (i < rtf.length) {
    const ch = rtf[i];
    const top = stack[stack.length - 1];

    if (ch === '{') {
      stack.push({ uc: top.uc, skip: top.skip });
      i++;
      continue;
    }

    if (ch === '}') {
      if (stack.length > 1) stack.pop();
      skipChars = 0;
      i++;
      continue;
    }

    if (ch === '\\') {
      const next = rtf[i + 1];
      if (!next) break;

      if (next === '*' && top) {
        top.skip = true;
        i += 2;
        continue;
      }

      if (next === '\\' || next === '{' || next === '}') {
        if (!top.skip) {
          if (skipChars > 0) skipChars--;
          else out += next;
        }
        i += 2;
        continue;
      }

      if (next === "'" && i + 3 < rtf.length) {
        const hex = rtf.slice(i + 2, i + 4);
        const code = parseInt(hex, 16);
        if (!top.skip && Number.isFinite(code)) {
          if (skipChars > 0) {
            skipChars--;
          } else {
            out += decodeWindows1252(new Uint8Array([code]));
          }
        }
        i += 4;
        continue;
      }

      if (next === '~') {
        if (!top.skip) out += ' ';
        i += 2;
        continue;
      }

      if (next === '-' || next === '_') {
        if (!top.skip && next === '_') out += '-';
        i += 2;
        continue;
      }

      if (next === '\r' || next === '\n') {
        if (!top.skip) out += '\n';
        i += 2;
        continue;
      }

      const ctrlMatch = rtf.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/);
      if (ctrlMatch) {
        const word = ctrlMatch[1];
        const param = ctrlMatch[2] !== undefined ? Number(ctrlMatch[2]) : undefined;
        i += 1 + ctrlMatch[0].length;

        if (skipDestinations.has(word)) {
          top.skip = true;
          continue;
        }
        if (top.skip) continue;

        if (word === 'uc' && param !== undefined) {
          top.uc = Math.max(0, param);
        } else if (word === 'u' && param !== undefined) {
          const codePoint = param < 0 ? param + 65536 : param;
          out += String.fromCharCode(codePoint);
          skipChars = top.uc;
        } else if (word === 'par' || word === 'line' || word === 'row') {
          out += '\n';
        } else if (word === 'tab' || word === 'cell') {
          out += '\t';
        } else if (word === 'emdash') {
          out += '—';
        } else if (word === 'endash') {
          out += '–';
        } else if (word === 'lquote') {
          out += '‘';
        } else if (word === 'rquote') {
          out += '’';
        } else if (word === 'ldblquote') {
          out += '“';
        } else if (word === 'rdblquote') {
          out += '”';
        } else if (word === 'bullet') {
          out += '• ';
        }
        continue;
      }

      i += 2;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (!top.skip) {
      if (skipChars > 0) {
        skipChars--;
      } else {
        out += ch;
      }
    }
    i++;
  }

  return normalizeExtractedText(out);
}

function decodeQuotedPrintable(input: string): string {
  const withoutSoftBreaks = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < withoutSoftBreaks.length; i++) {
    if (
      withoutSoftBreaks[i] === '=' &&
      i + 2 < withoutSoftBreaks.length &&
      /^[0-9a-fA-F]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = withoutSoftBreaks.charCodeAt(i);
      if (code < 256) bytes.push(code);
    }
  }
  return Buffer.from(bytes).toString('utf-8');
}

function stripHtmlToText(raw: string): string {
  let content = raw;
  if (/^mime-version:/im.test(content) && /content-transfer-encoding:\s*quoted-printable/im.test(content)) {
    content = decodeQuotedPrintable(content);
  }
  const bodyMatch = content.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    content = bodyMatch[1];
  }
  const cleaned = content
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<xml[\s\S]*?<\/xml>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, '\n')
    .replace(/<(td|th)\b[^>]*>/gi, '\t')
    .replace(/<[^>]+>/g, '');

  return normalizeExtractedText(decodeXmlEntities(cleaned));
}

function extractWordXmlText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return normalizeExtractedText(decodeXmlEntities(withBreaks));
}

export async function extractOoxmlText(
  buffer: Buffer,
  preferredKind?: 'docx' | 'pptx'
): Promise<OfficeExtractionResult> {
  const zip = await JSZip.loadAsync(buffer);
  const fileNames = Object.keys(zip.files);

  const hasDocx = fileNames.some((n) => n === 'word/document.xml');
  const hasPptx = fileNames.some((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));

  const kind: 'docx' | 'pptx' | null =
    hasDocx && !hasPptx
      ? 'docx'
      : hasPptx && !hasDocx
      ? 'pptx'
      : preferredKind || (hasDocx ? 'docx' : hasPptx ? 'pptx' : null);

  if (kind === 'docx') {
    const sections: string[] = [];
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (docXml) {
      const bodyText = extractWordXmlText(docXml);
      if (bodyText) sections.push(bodyText);
    }

    const extraPaths = fileNames
      .filter((n) => /^word\/(footnotes|endnotes|header\d+|footer\d+)\.xml$/i.test(n))
      .sort();
    for (const p of extraPaths) {
      const xml = await zip.file(p)?.async('string');
      if (!xml) continue;
      const t = extractWordXmlText(xml);
      if (t) sections.push(t);
    }

    const text = normalizeExtractedText(sections.join('\n\n'));
    const embeddedImages = !text ? await collectOoxmlMediaImages(zip, 'word/media/') : undefined;
    return {
      text,
      detectedMimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      embeddedImages,
    };
  }

  if (kind === 'pptx') {
    const slideFiles = fileNames
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const numA = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
        const numB = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
        return numA - numB;
      });

    const slideTexts: string[] = [];
    for (const slidePath of slideFiles) {
      const xml = await zip.file(slidePath)?.async('string');
      if (!xml) continue;
      const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || '';

      const paragraphs = xml.split(/<\/a:p>/i).map((p) =>
        Array.from(p.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
          .map((m) => decodeXmlEntities(m[1]))
          .join('')
          .replace(/\s+/g, ' ')
          .trim()
      );
      const cleaned = paragraphs.filter(Boolean).join('\n').trim();

      // Also pull speaker notes if present for this slide
      let notesText = '';
      if (slideNum) {
        const notesXml = await zip
          .file(`ppt/notesSlides/notesSlide${slideNum}.xml`)
          ?.async('string');
        if (notesXml) {
          const noteParas = notesXml.split(/<\/a:p>/i).map((p) =>
            Array.from(p.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
              .map((m) => decodeXmlEntities(m[1]))
              .join('')
              .replace(/\s+/g, ' ')
              .trim()
          );
          const candidateNotes = noteParas
            .filter((line) => line && line !== slideNum)
            .join('\n')
            .trim();
          if (candidateNotes) notesText = candidateNotes;
        }
      }

      if (cleaned || notesText) {
        const combined = [
          cleaned ? `[Slide ${slideNum}]\n${cleaned}` : `[Slide ${slideNum}]`,
          notesText ? `Speaker Notes: ${notesText}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        slideTexts.push(combined);
      }
    }

    // Fallback: SmartArt diagrams if slides alone yielded very little
    if (slideTexts.length === 0) {
      const diagramFiles = fileNames.filter((n) => /^ppt\/diagrams\/data\d+\.xml$/i.test(n)).sort();
      for (const diag of diagramFiles) {
        const xml = await zip.file(diag)?.async('string');
        if (!xml) continue;
        const text = Array.from(xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
          .map((m) => decodeXmlEntities(m[1]).trim())
          .filter(Boolean)
          .join(' ');
        if (text) slideTexts.push(text);
      }
    }

    const text = normalizeExtractedText(slideTexts.join('\n\n'));
    const embeddedImages = !text ? await collectOoxmlMediaImages(zip, 'ppt/media/') : undefined;
    return {
      text,
      detectedMimeType:
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      embeddedImages,
    };
  }

  return { text: '' };
}

function isMasterBoilerplate(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return (
    !lower ||
    lower === '*' ||
    lower === '‹#›' ||
    lower === '<#>' ||
    lower.startsWith('click to edit master') ||
    lower === 'click to add title' ||
    lower === 'click to add subtitle' ||
    lower === 'click to add text' ||
    lower === 'click to add notes'
  );
}

const PPT_REC_DOCUMENT = 0x03e8;
const PPT_REC_SLIDE = 0x03ee;
const PPT_REC_NOTES = 0x03f0;
const PPT_REC_SLIDE_PERSIST_ATOM = 0x03f3;
const PPT_REC_MAIN_MASTER = 0x03f8;
const PPT_REC_SLIDE_LIST_WITH_TEXT = 0x0ff0;
const PPT_REC_TEXT_CHARS_ATOM = 0x0fa0;
const PPT_REC_TEXT_BYTES_ATOM = 0x0fa8;
const PPT_REC_CSTRING = 0x0fba;
const PPT_REC_CRYPT_SESSION = 0x2f14;

function extractPptDocumentStreamText(stream: Buffer): { text: string; encrypted: boolean } {
  const slideBuckets: string[][] = [];
  const otherSlideTexts: string[] = [];
  const notesTexts: string[] = [];
  const seenBlocks = new Set<string>();
  let encrypted = false;

  const pushUnique = (target: string[], rawText: string) => {
    const cleaned = normalizeExtractedText(rawText);
    if (!cleaned || isMasterBoilerplate(cleaned)) return;
    const dedupeKey = cleaned.replace(/\s+/g, ' ').toLowerCase();
    if (seenBlocks.has(dedupeKey)) return;
    seenBlocks.add(dedupeKey);
    target.push(cleaned);
  };

  interface WalkContext {
    inMaster: boolean;
    inSlideListSlides: boolean;
    inNotes: boolean;
    inSlide: boolean;
    currentBucketIdx: number;
  }

  const walk = (start: number, end: number, depth: number, ctx: WalkContext) => {
    if (depth > 32) return;
    let offset = start;
    while (offset + 8 <= end) {
      const verAndInst = stream.readUInt16LE(offset);
      const recVer = verAndInst & 0x0f;
      const recInst = (verAndInst >> 4) & 0x0fff;
      const recType = stream.readUInt16LE(offset + 2);
      const recLen = stream.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      const payloadEnd = payloadStart + recLen;

      if (recLen > end - payloadStart || payloadEnd < payloadStart) {
        break;
      }

      if (recType === PPT_REC_CRYPT_SESSION) {
        encrypted = true;
      }

      if (recVer === 0x0f) {
        if (recType === PPT_REC_MAIN_MASTER) {
          offset = payloadEnd;
          continue;
        }
        const nextCtx: WalkContext = { ...ctx };
        if (recType === PPT_REC_SLIDE_LIST_WITH_TEXT) {
          if (recInst === 1) {
            // Master slide placeholder text
            offset = payloadEnd;
            continue;
          }
          if (recInst === 0) {
            nextCtx.inSlideListSlides = true;
          } else if (recInst === 2) {
            nextCtx.inNotes = true;
          }
        } else if (recType === PPT_REC_SLIDE) {
          nextCtx.inSlide = true;
          nextCtx.inNotes = false;
        } else if (recType === PPT_REC_NOTES) {
          nextCtx.inNotes = true;
          nextCtx.inSlide = false;
        } else if (recType === PPT_REC_DOCUMENT) {
          // root container
        }

        walk(payloadStart, payloadEnd, depth + 1, nextCtx);
        offset = payloadEnd;
        continue;
      }

      if (recType === PPT_REC_SLIDE_PERSIST_ATOM && ctx.inSlideListSlides) {
        slideBuckets.push([]);
        ctx.currentBucketIdx = slideBuckets.length - 1;
      } else if (!ctx.inMaster) {
        let extracted = '';
        if (recType === PPT_REC_TEXT_CHARS_ATOM && recLen >= 2) {
          extracted = stream.subarray(payloadStart, payloadEnd).toString('utf16le');
        } else if (recType === PPT_REC_TEXT_BYTES_ATOM && recLen >= 1) {
          extracted = decodeWindows1252(stream.subarray(payloadStart, payloadEnd));
        } else if (recType === PPT_REC_CSTRING && recLen >= 2 && (ctx.inSlide || ctx.inNotes)) {
          extracted = stream.subarray(payloadStart, payloadEnd).toString('utf16le');
        }

        if (extracted) {
          if (ctx.inSlideListSlides && ctx.currentBucketIdx >= 0) {
            pushUnique(slideBuckets[ctx.currentBucketIdx], extracted);
          } else if (ctx.inNotes) {
            pushUnique(notesTexts, extracted);
          } else {
            pushUnique(otherSlideTexts, extracted);
          }
        }
      }

      offset = payloadEnd;
    }
  };

  walk(0, stream.length, 0, {
    inMaster: false,
    inSlideListSlides: false,
    inNotes: false,
    inSlide: false,
    currentBucketIdx: -1,
  });

  const sections: string[] = [];
  slideBuckets.forEach((bucket, idx) => {
    if (bucket.length > 0) {
      sections.push(`[Slide ${idx + 1}]\n${bucket.join('\n')}`);
    }
  });

  if (otherSlideTexts.length > 0) {
    sections.push(
      sections.length > 0
        ? `[Additional Slide Text]\n${otherSlideTexts.join('\n')}`
        : otherSlideTexts.join('\n\n')
    );
  }

  if (notesTexts.length > 0) {
    sections.push(`[Speaker Notes]\n${notesTexts.join('\n')}`);
  }

  let combined = normalizeExtractedText(sections.join('\n\n'));

  // Fallback linear scan for TextCharsAtom / TextBytesAtom if container walk missed slides
  if (!combined && !encrypted) {
    const fallbackChunks: string[] = [];
    for (let i = 0; i + 8 <= stream.length; i += 2) {
      const verAndInst = stream.readUInt16LE(i);
      const recVer = verAndInst & 0x0f;
      if (recVer !== 0) continue;
      const recType = stream.readUInt16LE(i + 2);
      if (recType !== PPT_REC_TEXT_CHARS_ATOM && recType !== PPT_REC_TEXT_BYTES_ATOM) continue;
      const recLen = stream.readUInt32LE(i + 4);
      if (recLen === 0 || recLen > 512_000 || i + 8 + recLen > stream.length) continue;
      const raw =
        recType === PPT_REC_TEXT_CHARS_ATOM
          ? stream.subarray(i + 8, i + 8 + recLen).toString('utf16le')
          : decodeWindows1252(stream.subarray(i + 8, i + 8 + recLen));
      const cleaned = normalizeExtractedText(raw);
      if (cleaned && /[a-zA-Z0-9]{2,}/.test(cleaned) && !isMasterBoilerplate(cleaned)) {
        pushUnique(fallbackChunks, cleaned);
        i += 6 + recLen - (recLen % 2);
      }
    }
    combined = normalizeExtractedText(fallbackChunks.join('\n\n'));
  }

  return { text: combined, encrypted };
}

function extractFallbackReadableStrings(buf: Buffer): string {
  const chunks: string[] = [];
  // Scan ASCII printable runs (>= 6 chars with letters)
  const asciiText = decodeWindows1252(buf);
  const asciiMatches = asciiText.match(/[A-Za-z0-9][A-Za-z0-9 ,.;:?!'"()/%+\-=]{10,}/g) || [];
  for (const m of asciiMatches) {
    const trimmed = m.trim();
    if (/[a-zA-Z]{3,}/.test(trimmed)) chunks.push(trimmed);
  }
  // Scan UTF-16LE runs
  const utf16Text = buf.toString('utf16le');
  const utf16Matches = utf16Text.match(/[A-Za-z0-9][A-Za-z0-9 ,.;:?!'"()/%+\-=]{10,}/g) || [];
  for (const m of utf16Matches) {
    const trimmed = m.trim();
    if (/[a-zA-Z]{3,}/.test(trimmed) && !chunks.includes(trimmed)) chunks.push(trimmed);
  }
  return normalizeExtractedText(chunks.join('\n')).slice(0, 65_000);
}

async function extractLegacyDocFromOle2(buffer: Buffer, container: CFB.CFB$Container): Promise<OfficeExtractionResult> {
  const hasEncryptionStream = container.FileIndex.some((entry) =>
    /^(EncryptedPackage|EncryptionInfo)$/i.test(entry.name)
  );
  if (hasEncryptionStream) {
    return {
      text: '',
      encrypted: true,
      errorHint:
        'This Word document is password-protected/encrypted. Remove the password or export as PDF before analyzing.',
    };
  }

  try {
    const extractor = new WordExtractor();
    const doc = await extractor.extract(buffer);
    const parts: string[] = [];
    const seen = new Set<string>();

    const addPart = (value?: string) => {
      const cleaned = normalizeExtractedText(value || '');
      if (!cleaned) return;
      const key = cleaned.replace(/\s+/g, ' ').toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      parts.push(cleaned);
    };

    addPart(doc.getBody());
    addPart(doc.getTextboxes({ includeBody: true, includeHeadersAndFooters: false }));
    addPart(doc.getFootnotes());
    addPart(doc.getEndnotes());

    const combined = normalizeExtractedText(parts.join('\n\n'));
    if (combined) {
      return { text: combined, detectedMimeType: 'application/msword' };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    if (msg.includes('encrypt') || msg.includes('password')) {
      return {
        text: '',
        encrypted: true,
        errorHint:
          'This Word document is password-protected/encrypted. Remove the password or export as PDF before analyzing.',
      };
    }
  }

  // Fallback for very old Word 6.0 / Word 95 or unusual OLE2 .doc streams
  const wordStream = container.FileIndex.find(
    (entry) => entry.name.toLowerCase() === 'worddocument' && entry.content
  );
  if (wordStream && wordStream.content) {
    const raw = Buffer.from(wordStream.content);
    const salvaged = extractFallbackReadableStrings(raw);
    if (salvaged) {
      return { text: salvaged, detectedMimeType: 'application/msword' };
    }
  }

  return { text: '', detectedMimeType: 'application/msword' };
}

export async function extractLegacyOfficeDocument(
  buffer: Buffer,
  hintKind: 'doc' | 'ppt'
): Promise<OfficeExtractionResult> {
  if (buffer.length === 0) {
    return { text: '', errorHint: 'The attached file appears to be empty.' };
  }

  // 1. Misnamed PDF saved as .doc/.ppt
  if (hasPdfMagic(buffer)) {
    return { text: '', detectedMimeType: 'application/pdf' };
  }

  // 2. Misnamed OOXML (.docx / .pptx) saved with .doc / .ppt extension
  if (hasZipMagic(buffer)) {
    try {
      return await extractOoxmlText(buffer, hintKind === 'ppt' ? 'pptx' : 'docx');
    } catch {
      // Fall through if corrupted ZIP
    }
  }

  // 3. Text-based disguised .doc files (RTF, HTML, MHTML, XML, plain text)
  const headText = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf-8').trimStart();
  const headLower = headText.toLowerCase();

  if (headLower.startsWith('{\\rtf')) {
    const text = stripRtfToText(buffer.toString('latin1'));
    return { text, detectedMimeType: 'application/rtf' };
  }

  if (
    headLower.startsWith('<!doctype html') ||
    headLower.startsWith('<html') ||
    headLower.includes('<w:worddocument') ||
    (headLower.includes('mime-version:') && headLower.includes('text/html'))
  ) {
    const text = stripHtmlToText(buffer.toString('utf-8'));
    return { text, detectedMimeType: 'text/html' };
  }

  // 4. Genuine OLE2 Compound Binary (.doc or .ppt)
  if (hasOle2Magic(buffer)) {
    let container: CFB.CFB$Container;
    try {
      container = CFB.read(buffer, { type: 'buffer' });
    } catch {
      return {
        text: '',
        errorHint: `Could not read this binary .${hintKind} file. It may be corrupted or in an unsupported format.`,
      };
    }

    const pptEntry = container.FileIndex.find(
      (entry) => entry.name.toLowerCase() === 'powerpoint document' && entry.content
    );
    const wordEntry = container.FileIndex.find(
      (entry) => entry.name.toLowerCase() === 'worddocument' && entry.content
    );

    if (pptEntry && (hintKind === 'ppt' || !wordEntry)) {
      const pptBuf = Buffer.from(pptEntry.content);
      const { text, encrypted } = extractPptDocumentStreamText(pptBuf);
      if (encrypted) {
        return {
          text: '',
          encrypted: true,
          errorHint:
            'This PowerPoint (.ppt) deck is password-protected/encrypted. Remove the password or export as PDF before analyzing.',
        };
      }
      return { text, detectedMimeType: 'application/vnd.ms-powerpoint' };
    }

    if (wordEntry || hintKind === 'doc') {
      return await extractLegacyDocFromOle2(buffer, container);
    }

    // Check if an OOXML EncryptedPackage exists inside OLE2
    if (
      container.FileIndex.some((entry) =>
        /^(EncryptedPackage|EncryptionInfo)$/i.test(entry.name)
      )
    ) {
      return {
        text: '',
        encrypted: true,
        errorHint:
          'This document is password-protected/encrypted. Remove the password or export as PDF before analyzing.',
      };
    }
  }

  // 5. Plain text disguised as .doc
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  const hasNullByte = sample.includes(0x00);
  if (!hasNullByte) {
    const utf8 = normalizeExtractedText(buffer.toString('utf-8'));
    if (utf8 && /[A-Za-z0-9]{3,}/.test(utf8)) {
      return { text: utf8, detectedMimeType: 'text/plain' };
    }
  }

  return {
    text: '',
    errorHint: `Could not extract readable text from this .${hintKind} file. If it contains only scanned images or is encrypted, save it as a PDF and try again.`,
  };
}
