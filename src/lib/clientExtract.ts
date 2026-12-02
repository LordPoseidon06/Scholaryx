import * as CFB from 'cfb';
import JSZip from 'jszip';
import { inferMimeTypeFromExtension } from './utils';

export interface PreviewSlide {
  index: number;
  text: string;
  notes?: string;
  images?: string[];
}

export interface ClientMaterialPreview {
  kind: 'pdf' | 'image' | 'slides' | 'document' | 'markdown' | 'code' | 'unsupported';
  text: string;
  slides?: PreviewSlide[];
  embeddedImages?: string[];
  detectedMimeType: string;
  errorHint?: string;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  return btoa(binary);
}

function parseDataUrlPayload(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const match = dataUrl.match(/^data:([^,]*);base64,([\s\S]+)$/i);
  if (!match) return null;
  const headerMime = (match[1].split(';')[0] || '').trim().toLowerCase();
  try {
    const bytes = decodeBase64ToBytes(match[2]);
    return { mime: headerMime, bytes };
  } catch {
    return null;
  }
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

function normalizeText(raw: string): string {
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

function hasOle2Magic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

function hasZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 16));
  return head.includes('%PDF-');
}

function decodeUtf16Le(bytes: Uint8Array): string {
  return new TextDecoder('utf-16le').decode(bytes);
}

function decodeWin1252(bytes: Uint8Array): string {
  try {
    return new TextDecoder('windows-1252').decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes);
  }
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

function findBytesSignature(
  bytes: Uint8Array,
  sig: number[],
  from: number,
  to: number
): number {
  const limit = Math.min(to, bytes.length - sig.length);
  for (let i = Math.max(0, from); i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < sig.length; j++) {
      if (bytes[i + j] !== sig[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function wrapDibAsBmpDataUrl(dibBytes: Uint8Array): string | null {
  if (dibBytes.length < 16) return null;
  const view = new DataView(dibBytes.buffer, dibBytes.byteOffset, dibBytes.byteLength);
  const biSize = view.getUint32(0, true);
  if (biSize !== 40 && biSize !== 12 && biSize !== 108 && biSize !== 124) return null;
  const bpp = biSize === 12 ? view.getUint16(10, true) : view.getUint16(14, true);
  let colorsUsed = biSize >= 40 ? view.getUint32(32, true) : 0;
  if (colorsUsed === 0 && bpp > 0 && bpp <= 8) {
    colorsUsed = 1 << bpp;
  }
  const paletteSize = colorsUsed * (biSize === 12 ? 3 : 4);
  const pixelOffset = 14 + biSize + paletteSize;
  const totalSize = 14 + dibBytes.length;

  const bmp = new Uint8Array(totalSize);
  const bmpView = new DataView(bmp.buffer);
  bmp[0] = 0x42; // 'B'
  bmp[1] = 0x4d; // 'M'
  bmpView.setUint32(2, totalSize, true);
  bmpView.setUint32(10, Math.min(totalSize, pixelOffset), true);
  bmp.set(dibBytes, 14);
  return `data:image/bmp;base64,${bytesToBase64(bmp)}`;
}

function decodeOfficeArtBlipAt(
  bytes: Uint8Array,
  recStart: number,
  maxImagesRemaining: number
): { dataUrl: string | null; nextOffset: number } {
  if (recStart + 8 > bytes.length) {
    return { dataUrl: null, nextOffset: bytes.length };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const verAndInst = view.getUint16(recStart, true);
  const recInst = (verAndInst >> 4) & 0x0fff;
  const recType = view.getUint16(recStart + 2, true);
  const recLen = view.getUint32(recStart + 4, true);
  const payloadStart = recStart + 8;
  const payloadEnd = Math.min(bytes.length, payloadStart + recLen);

  if (recLen === 0 || payloadEnd <= payloadStart) {
    return { dataUrl: null, nextOffset: payloadStart };
  }
  if (maxImagesRemaining <= 0) {
    return { dataUrl: null, nextOffset: payloadEnd };
  }

  // OfficeArt Blip types: 0xF01D JPEG, 0xF01E PNG, 0xF01F DIB/BMP, 0xF029 TIFF
  if (recType === 0xf01d) {
    const sigPos = findBytesSignature(bytes, [0xff, 0xd8, 0xff], payloadStart + 16, payloadStart + 48);
    const imgStart = sigPos >= 0 ? sigPos : payloadStart + ((recInst & 0x01) === 1 ? 33 : 17);
    if (imgStart < payloadEnd) {
      const slice = bytes.subarray(imgStart, payloadEnd);
      if (slice.length > 0 && slice.length <= 5 * 1024 * 1024) {
        return {
          dataUrl: `data:image/jpeg;base64,${bytesToBase64(slice)}`,
          nextOffset: payloadEnd,
        };
      }
    }
  } else if (recType === 0xf01e) {
    const sigPos = findBytesSignature(
      bytes,
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      payloadStart + 16,
      payloadStart + 48
    );
    const imgStart = sigPos >= 0 ? sigPos : payloadStart + ((recInst & 0x01) === 1 ? 33 : 17);
    if (imgStart < payloadEnd) {
      const slice = bytes.subarray(imgStart, payloadEnd);
      if (slice.length > 0 && slice.length <= 5 * 1024 * 1024) {
        return {
          dataUrl: `data:image/png;base64,${bytesToBase64(slice)}`,
          nextOffset: payloadEnd,
        };
      }
    }
  } else if (recType === 0xf01f) {
    const skip17 = payloadStart + ((recInst ^ 0x7a8) === 1 ? 33 : 17);
    const dibSlice = skip17 < payloadEnd ? bytes.subarray(skip17, payloadEnd) : null;
    if (dibSlice && dibSlice.length <= 5 * 1024 * 1024) {
      const bmpUrl = wrapDibAsBmpDataUrl(dibSlice);
      if (bmpUrl) {
        return { dataUrl: bmpUrl, nextOffset: payloadEnd };
      }
    }
  }

  return { dataUrl: null, nextOffset: payloadEnd };
}

function extractPptPicturesStream(picturesBytes?: Uint8Array): {
  offsetToUrl: Map<number, string>;
  orderedUrls: string[];
} {
  const offsetToUrl = new Map<number, string>();
  const orderedUrls: string[] = [];
  if (!picturesBytes || picturesBytes.length < 16) {
    return { offsetToUrl, orderedUrls };
  }

  const MAX_PICTURES = 40;
  let offset = 0;
  while (offset + 8 <= picturesBytes.length && orderedUrls.length < MAX_PICTURES) {
    const view = new DataView(
      picturesBytes.buffer,
      picturesBytes.byteOffset,
      picturesBytes.byteLength
    );
    const recType = view.getUint16(offset + 2, true);
    const recLen = view.getUint32(offset + 4, true);
    if (recType < 0xf018 || recType > 0xf02b || recLen === 0 || offset + 8 + recLen > picturesBytes.length) {
      break;
    }
    const { dataUrl, nextOffset } = decodeOfficeArtBlipAt(
      picturesBytes,
      offset,
      MAX_PICTURES - orderedUrls.length
    );
    if (dataUrl) {
      offsetToUrl.set(offset, dataUrl);
      orderedUrls.push(dataUrl);
    }
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return { offsetToUrl, orderedUrls };
}

function shouldDescendPptRecord(recVer: number, recType: number): boolean {
  if (recVer === 0x0f) return true;
  // OfficeArtClientTextbox (0xF00D) and PPDrawing/OfficeArt containers often carry recVer !== 0x0F in real .ppt files
  return (
    recType === 0xf00d ||
    recType === 0x040c ||
    recType === 0xf002 ||
    recType === 0xf003 ||
    recType === 0xf004
  );
}

function extractPibIndexesFromFopt(bytes: Uint8Array, payloadStart: number, payloadEnd: number, propCount: number): number[] {
  const pibs: number[] = [];
  const limit = Math.min(payloadEnd, payloadStart + propCount * 6);
  for (let p = payloadStart; p + 6 <= limit; p += 6) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const opid = view.getUint16(p, true);
    const propId = opid & 0x3fff;
    const isComplex = (opid & 0x8000) !== 0;
    const val = view.getUint32(p + 2, true);
    // 0x0104 = pib (1-based index into OfficeArtBStoreContainer)
    if (propId === 0x0104 && !isComplex && val > 0) {
      pibs.push(val);
    }
  }
  return pibs;
}

function extractClientPptSlides(
  streamBytes: Uint8Array,
  currentUserBytes?: Uint8Array,
  picturesBytes?: Uint8Array
): { slides: PreviewSlide[]; embeddedImages?: string[]; encrypted: boolean } {
  const view = new DataView(streamBytes.buffer, streamBytes.byteOffset, streamBytes.byteLength);
  let encrypted = false;

  // Check Current User stream for encryption token & UserEditAtom pointer
  let offsetToCurrentEdit = 0;
  if (currentUserBytes && currentUserBytes.length >= 24) {
    const cuView = new DataView(
      currentUserBytes.buffer,
      currentUserBytes.byteOffset,
      currentUserBytes.byteLength
    );
    const recType = cuView.getUint16(2, true);
    const recLen = cuView.getUint32(4, true);
    if (recType === 0x0ff6 && recLen >= 12 && 8 + 12 <= currentUserBytes.length) {
      const headerToken = cuView.getUint32(8 + 4, true);
      if (headerToken === 0xf3d1c4df) {
        encrypted = true;
      }
      offsetToCurrentEdit = cuView.getUint32(8 + 8, true);
    }
  }

  // Extract picture stream assets
  const { offsetToUrl: pictureOffsetMap, orderedUrls: allPictureUrls } =
    extractPptPicturesStream(picturesBytes);

  // Resolve PersistDirectoryAtom entries via UserEditAtom chain (newest edit first)
  const persistMap = new Map<number, number>();
  let docPersistIdRef = 0;
  if (offsetToCurrentEdit > 0 && offsetToCurrentEdit + 28 <= streamBytes.length) {
    const visitedEdits = new Set<number>();
    let editOff = offsetToCurrentEdit;
    while (editOff > 0 && editOff + 28 <= streamBytes.length && !visitedEdits.has(editOff)) {
      visitedEdits.add(editOff);
      const recType = view.getUint16(editOff + 2, true);
      const recLen = view.getUint32(editOff + 4, true);
      if (recType !== 0x0ff5 || recLen < 20 || editOff + 8 + recLen > streamBytes.length) break;
      const pStart = editOff + 8;
      const offsetLastEdit = view.getUint32(pStart + 8, true);
      const offsetPersistDirectory = view.getUint32(pStart + 12, true);
      const docRef = view.getUint32(pStart + 16, true);
      if (!docPersistIdRef && docRef > 0) {
        docPersistIdRef = docRef;
      }

      if (offsetPersistDirectory > 0 && offsetPersistDirectory + 8 <= streamBytes.length) {
        const pdType = view.getUint16(offsetPersistDirectory + 2, true);
        const pdLen = view.getUint32(offsetPersistDirectory + 4, true);
        const pdStart = offsetPersistDirectory + 8;
        const pdEnd = Math.min(streamBytes.length, pdStart + pdLen);
        if (pdType === 0x1772 && pdEnd > pdStart) {
          let p = pdStart;
          while (p + 4 <= pdEnd) {
            const hdr = view.getUint32(p, true);
            const persistIdStart = hdr & 0x000fffff;
            const cPersist = (hdr >>> 20) & 0x00000fff;
            p += 4;
            if (cPersist === 0 || p + cPersist * 4 > pdEnd) break;
            for (let k = 0; k < cPersist; k++) {
              const id = persistIdStart + k;
              const targetOffset = view.getUint32(p + k * 4, true);
              if (!persistMap.has(id) && targetOffset < streamBytes.length) {
                persistMap.set(id, targetOffset);
              }
            }
            p += cPersist * 4;
          }
        }
      }

      editOff = offsetLastEdit;
    }
  }

  // Helper to walk any PPT container record at [start, end)
  const pushUniqueToBucket = (bucket: string[], seenInSlide: Set<string>, rawText: string) => {
    const cleaned = normalizeText(rawText);
    if (!cleaned || isMasterBoilerplate(cleaned)) return;
    const key = cleaned.replace(/\s+/g, ' ').toLowerCase();
    if (seenInSlide.has(key)) return;
    seenInSlide.add(key);
    bucket.push(cleaned);
  };

  const extractContainerTextsAndPibs = (
    recOffset: number,
    options?: { skipSlideMaster?: boolean }
  ): { texts: string[]; pibs: number[]; notesIdRef: number } => {
    const texts: string[] = [];
    const seen = new Set<string>();
    const pibs: number[] = [];
    let notesIdRef = 0;

    if (recOffset < 0 || recOffset + 8 > streamBytes.length) {
      return { texts, pibs, notesIdRef };
    }
    const recLen = view.getUint32(recOffset + 4, true);
    const recEnd = Math.min(streamBytes.length, recOffset + 8 + recLen);

    const walkSub = (start: number, end: number, depth: number) => {
      if (depth > 36) return;
      let off = start;
      while (off + 8 <= end) {
        const verAndInst = view.getUint16(off, true);
        const recVer = verAndInst & 0x0f;
        const recInst = (verAndInst >> 4) & 0x0fff;
        const recType = view.getUint16(off + 2, true);
        const len = view.getUint32(off + 4, true);
        const pStart = off + 8;
        const pEnd = pStart + len;
        if (len > end - pStart || pEnd < pStart) break;

        if (recType === 0x2f14) encrypted = true;

        if (options?.skipSlideMaster && recType === 0x03f8) {
          off = pEnd;
          continue;
        }

        if (recType === 0x03ef && len >= 20) {
          // SlideAtom: notesIdRef is at payload offset 16
          const nId = view.getUint32(pStart + 16, true);
          if (nId > 0) notesIdRef = nId;
        } else if ((recType === 0xf00b || recType === 0xf121 || recType === 0xf122) && recInst > 0) {
          pibs.push(...extractPibIndexesFromFopt(streamBytes, pStart, pEnd, recInst));
        }

        if (shouldDescendPptRecord(recVer, recType)) {
          walkSub(pStart, pEnd, depth + 1);
          off = pEnd;
          continue;
        }

        if (recType === 0x0fa0 && len >= 2) {
          pushUniqueToBucket(texts, seen, decodeUtf16Le(streamBytes.subarray(pStart, pEnd)));
        } else if (recType === 0x0fa8 && len >= 1) {
          pushUniqueToBucket(texts, seen, decodeWin1252(streamBytes.subarray(pStart, pEnd)));
        } else if (recType === 0x0fba && len >= 2) {
          pushUniqueToBucket(texts, seen, decodeUtf16Le(streamBytes.subarray(pStart, pEnd)));
        }

        off = pEnd;
      }
    };

    walkSub(recOffset + 8, recEnd, 0);
    return { texts, pibs, notesIdRef };
  };

  // Resolve DocumentContainer offset (newest via PersistDirectory, else last 0x03E8 in stream)
  let docOffset = docPersistIdRef > 0 ? persistMap.get(docPersistIdRef) ?? -1 : -1;
  if (docOffset < 0) {
    let scan = 0;
    while (scan + 8 <= streamBytes.length) {
      const recType = view.getUint16(scan + 2, true);
      const len = view.getUint32(scan + 4, true);
      if (len > streamBytes.length - (scan + 8)) break;
      if (recType === 0x03e8) {
        docOffset = scan;
      }
      scan += 8 + len;
    }
  }

  // Parse BStore images + SlideListWithText + NotesListWithText from DocumentContainer
  const bseImages: Array<string | null> = [];
  const slideListEntries: Array<{ persistIdRef: number; slideId: number; texts: string[] }> = [];
  const notesListEntries: Array<{ persistIdRef: number; slideId: number; texts: string[] }> = [];

  if (docOffset >= 0 && docOffset + 8 <= streamBytes.length) {
    const docLen = view.getUint32(docOffset + 4, true);
    const docEnd = Math.min(streamBytes.length, docOffset + 8 + docLen);

    const walkDoc = (start: number, end: number, depth: number) => {
      if (depth > 20) return;
      let off = start;
      while (off + 8 <= end) {
        const verAndInst = view.getUint16(off, true);
        const recVer = verAndInst & 0x0f;
        const recInst = (verAndInst >> 4) & 0x0fff;
        const recType = view.getUint16(off + 2, true);
        const len = view.getUint32(off + 4, true);
        const pStart = off + 8;
        const pEnd = pStart + len;
        if (len > end - pStart || pEnd < pStart) break;

        if (recType === 0x2f14) encrypted = true;

        if (recType === 0xf007 && len >= 36) {
          // OfficeArtBSE: foDelay at payload offset 28
          const foDelay = view.getUint32(pStart + 28, true);
          let resolved: string | null = pictureOffsetMap.get(foDelay) ?? null;
          if (!resolved && len > 36) {
            const cbName = streamBytes[pStart + 33] || 0;
            const inlineBlipOff = pStart + 36 + cbName;
            if (inlineBlipOff + 8 <= pEnd) {
              resolved = decodeOfficeArtBlipAt(streamBytes, inlineBlipOff, 1).dataUrl;
            }
          }
          bseImages.push(resolved);
          off = pEnd;
          continue;
        }

        if (recType === 0x0ff0) {
          // SlideListWithTextContainer
          if (recInst === 0 || recInst === 2) {
            const targetList = recInst === 0 ? slideListEntries : notesListEntries;
            let currentEntry: { persistIdRef: number; slideId: number; texts: string[] } | null = null;
            let currentSeen = new Set<string>();
            let sub = pStart;
            while (sub + 8 <= pEnd) {
              const sType = view.getUint16(sub + 2, true);
              const sLen = view.getUint32(sub + 4, true);
              const spStart = sub + 8;
              const spEnd = spStart + sLen;
              if (sLen > pEnd - spStart || spEnd < spStart) break;
              if (sType === 0x03f3 && sLen >= 16) {
                currentEntry = {
                  persistIdRef: view.getUint32(spStart, true),
                  slideId: view.getUint32(spStart + 12, true),
                  texts: [],
                };
                currentSeen = new Set<string>();
                targetList.push(currentEntry);
              } else if (currentEntry) {
                if (sType === 0x0fa0 && sLen >= 2) {
                  pushUniqueToBucket(
                    currentEntry.texts,
                    currentSeen,
                    decodeUtf16Le(streamBytes.subarray(spStart, spEnd))
                  );
                } else if (sType === 0x0fa8 && sLen >= 1) {
                  pushUniqueToBucket(
                    currentEntry.texts,
                    currentSeen,
                    decodeWin1252(streamBytes.subarray(spStart, spEnd))
                  );
                } else if (sType === 0x0fba && sLen >= 2) {
                  pushUniqueToBucket(
                    currentEntry.texts,
                    currentSeen,
                    decodeUtf16Le(streamBytes.subarray(spStart, spEnd))
                  );
                }
              }
              sub = spEnd;
            }
          }
          off = pEnd;
          continue;
        }

        if (recVer === 0x0f || recType === 0x040b || recType === 0xf001) {
          walkDoc(pStart, pEnd, depth + 1);
        }
        off = pEnd;
      }
    };

    walkDoc(docOffset + 8, docEnd, 0);
  }

  // Build map for notes lookup by notesSlideId
  const notesBySlideId = new Map<number, { persistIdRef: number; texts: string[] }>();
  for (const n of notesListEntries) {
    notesBySlideId.set(n.slideId, { persistIdRef: n.persistIdRef, texts: n.texts });
  }

  const slides: PreviewSlide[] = [];

  if (slideListEntries.length > 0) {
    slideListEntries.forEach((entry, idx) => {
      const slideOffset = persistMap.get(entry.persistIdRef);
      const mergedTexts: string[] = [];
      const seen = new Set<string>();
      for (const t of entry.texts) {
        pushUniqueToBucket(mergedTexts, seen, t);
      }

      const slideImages: string[] = [];
      const seenImages = new Set<string>();
      let notesText = '';

      if (slideOffset !== undefined && slideOffset >= 0) {
        const containerInfo = extractContainerTextsAndPibs(slideOffset, { skipSlideMaster: true });
        for (const t of containerInfo.texts) {
          pushUniqueToBucket(mergedTexts, seen, t);
        }
        for (const pib of containerInfo.pibs) {
          const url = bseImages[pib - 1];
          if (url && !seenImages.has(url)) {
            seenImages.add(url);
            slideImages.push(url);
          }
        }
        if (containerInfo.notesIdRef > 0) {
          const noteMeta = notesBySlideId.get(containerInfo.notesIdRef);
          const noteTexts: string[] = [];
          const noteSeen = new Set<string>();
          if (noteMeta) {
            noteMeta.texts.forEach((t) => pushUniqueToBucket(noteTexts, noteSeen, t));
          }
          const noteOffset = noteMeta
            ? persistMap.get(noteMeta.persistIdRef)
            : persistMap.get(containerInfo.notesIdRef);
          if (noteOffset !== undefined) {
            const noteContainer = extractContainerTextsAndPibs(noteOffset, { skipSlideMaster: true });
            noteContainer.texts.forEach((t) => pushUniqueToBucket(noteTexts, noteSeen, t));
          }
          notesText = noteTexts.join('\n').trim();
        }
      }

      if (mergedTexts.length > 0 || slideImages.length > 0 || notesText) {
        slides.push({
          index: idx + 1,
          text: mergedTexts.join('\n\n'),
          notes: notesText || undefined,
          images: slideImages.length > 0 ? slideImages : undefined,
        });
      }
    });
  }

  // Fallback walk when SlideListWithText / PersistDirectory didn't produce slides
  if (slides.length === 0 && !encrypted) {
    const fallbackBuckets: string[][] = [];
    const seen = new Set<string>();
    let currentBucket: string[] | null = null;
    let currentSeen = new Set<string>();

    const walkFallback = (start: number, end: number, depth: number, inMaster: boolean, inSlide: boolean) => {
      if (depth > 32) return;
      let off = start;
      while (off + 8 <= end) {
        const verAndInst = view.getUint16(off, true);
        const recVer = verAndInst & 0x0f;
        const recInst = (verAndInst >> 4) & 0x0fff;
        const recType = view.getUint16(off + 2, true);
        const len = view.getUint32(off + 4, true);
        const pStart = off + 8;
        const pEnd = pStart + len;
        if (len > end - pStart || pEnd < pStart) break;

        if (recType === 0x2f14) encrypted = true;

        if (recType === 0x03f8 || (recType === 0x0ff0 && recInst === 1)) {
          off = pEnd;
          continue;
        }

        if (recType === 0x03ee) {
          currentBucket = [];
          currentSeen = new Set<string>();
          fallbackBuckets.push(currentBucket);
          walkFallback(pStart, pEnd, depth + 1, inMaster, true);
          off = pEnd;
          continue;
        }

        if (recType === 0x03f3 && !inSlide) {
          currentBucket = [];
          currentSeen = new Set<string>();
          fallbackBuckets.push(currentBucket);
          off = pEnd;
          continue;
        }

        if (shouldDescendPptRecord(recVer, recType)) {
          walkFallback(pStart, pEnd, depth + 1, inMaster, inSlide);
          off = pEnd;
          continue;
        }

        if (!inMaster) {
          let extracted = '';
          if (recType === 0x0fa0 && len >= 2) {
            extracted = decodeUtf16Le(streamBytes.subarray(pStart, pEnd));
          } else if (recType === 0x0fa8 && len >= 1) {
            extracted = decodeWin1252(streamBytes.subarray(pStart, pEnd));
          } else if (recType === 0x0fba && len >= 2 && inSlide) {
            extracted = decodeUtf16Le(streamBytes.subarray(pStart, pEnd));
          }
          if (extracted) {
            if (!currentBucket) {
              currentBucket = [];
              currentSeen = new Set<string>();
              fallbackBuckets.push(currentBucket);
            }
            const cleaned = normalizeText(extracted);
            const key = cleaned.replace(/\s+/g, ' ').toLowerCase();
            if (cleaned && !isMasterBoilerplate(cleaned) && !seen.has(key)) {
              seen.add(key);
              currentSeen.add(key);
              currentBucket.push(cleaned);
            }
          }
        }
        off = pEnd;
      }
    };

    walkFallback(0, streamBytes.length, 0, false, false);

    fallbackBuckets.forEach((b) => {
      if (b.length > 0) {
        slides.push({ index: slides.length + 1, text: b.join('\n\n') });
      }
    });

    // Linear atom scan rescue if top-level container structure was damaged
    if (slides.length === 0 && !encrypted) {
      const rescued: string[] = [];
      for (let i = 0; i + 8 <= streamBytes.length; i += 2) {
        const verAndInst = view.getUint16(i, true);
        if ((verAndInst & 0x0f) !== 0) continue;
        const recType = view.getUint16(i + 2, true);
        if (recType !== 0x0fa0 && recType !== 0x0fa8) continue;
        const len = view.getUint32(i + 4, true);
        if (len === 0 || len > 512_000 || i + 8 + len > streamBytes.length) continue;
        const raw =
          recType === 0x0fa0
            ? decodeUtf16Le(streamBytes.subarray(i + 8, i + 8 + len))
            : decodeWin1252(streamBytes.subarray(i + 8, i + 8 + len));
        const cleaned = normalizeText(raw);
        const key = cleaned.replace(/\s+/g, ' ').toLowerCase();
        if (cleaned && /[A-Za-z0-9]{2,}/.test(cleaned) && !isMasterBoilerplate(cleaned) && !seen.has(key)) {
          seen.add(key);
          rescued.push(cleaned);
          i += 6 + len - (len % 2);
        }
      }
      if (rescued.length > 0) {
        // Chunk into readable slides (~4 text blocks per slide)
        for (let i = 0; i < rescued.length; i += 4) {
          slides.push({
            index: slides.length + 1,
            text: rescued.slice(i, i + 4).join('\n\n'),
          });
        }
      }
    }
  }

  // Handle image-only .ppt slides or attach unmapped deck pictures cleanly
  const anySlideHasImages = slides.some((s) => s.images && s.images.length > 0);
  let unmappedImages: string[] | undefined;
  if (!anySlideHasImages && allPictureUrls.length > 0) {
    if (slides.length === 0) {
      allPictureUrls.forEach((imgUrl, idx) => {
        slides.push({
          index: idx + 1,
          text: '',
          images: [imgUrl],
        });
      });
    } else if (slides.length === allPictureUrls.length) {
      slides.forEach((s, idx) => {
        s.images = [allPictureUrls[idx]];
      });
    } else {
      unmappedImages = allPictureUrls;
    }
  }

  return { slides, embeddedImages: unmappedImages, encrypted };
}

function cleanWordFieldMarkup(raw: string): string {
  // Strip Word inline field instructions (\x13...\x14display\x15 or \x13...\x15)
  let cleaned = '';
  let depth = 0;
  let inResult = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x13) {
      depth++;
      inResult = false;
      continue;
    }
    if (code === 0x14) {
      if (depth > 0) inResult = true;
      continue;
    }
    if (code === 0x15) {
      if (depth > 0) depth--;
      if (depth === 0) inResult = false;
      continue;
    }
    if (depth === 0 || inResult) {
      cleaned += raw[i];
    }
  }
  return normalizeText(
    cleaned
      .replace(/\u0007/g, '\t')
      .replace(/[\u0001\u0002\u0003\u0004\u0005\u0008\u000c\u000e-\u001f]/g, ' ')
  );
}

function extractReadableWordRuns(bytes: Uint8Array): string {
  // Fallback scan for ASCII / Windows-1252 & UTF-16LE text runs when piece-table metadata is non-standard
  const runs: string[] = [];
  let asciiRun = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 13 || b === 10 || b === 9 || (b >= 32 && b <= 126)) {
      asciiRun += b === 13 ? '\n' : String.fromCharCode(b);
    } else {
      if (asciiRun.trim().length >= 16 && /[A-Za-z]{3}/.test(asciiRun)) {
        runs.push(asciiRun.trim());
      }
      asciiRun = '';
    }
  }
  if (asciiRun.trim().length >= 16 && /[A-Za-z]{3}/.test(asciiRun)) {
    runs.push(asciiRun.trim());
  }

  let utf16Run = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const ch = bytes[i] | (bytes[i + 1] << 8);
    if (ch === 13 || ch === 10 || ch === 9 || (ch >= 32 && ch <= 126)) {
      utf16Run += ch === 13 ? '\n' : String.fromCharCode(ch);
    } else {
      if (utf16Run.trim().length >= 16 && /[A-Za-z]{3}/.test(utf16Run)) {
        runs.push(utf16Run.trim());
      }
      utf16Run = '';
    }
  }
  if (utf16Run.trim().length >= 16 && /[A-Za-z]{3}/.test(utf16Run)) {
    runs.push(utf16Run.trim());
  }

  return normalizeText(runs.join('\n'));
}

function extractClientDocFromOle2(container: CFB.CFB$Container): {
  text: string;
  embeddedImages?: string[];
  encrypted: boolean;
} {
  const toU8 = (c: CFB.CFB$Blob) => (c instanceof Uint8Array ? c : new Uint8Array(c));
  const wordEntry = container.FileIndex.find(
    (e) => e.name.toLowerCase() === 'worddocument' && e.content && e.content.length > 0
  );
  if (!wordEntry?.content) {
    return { text: '', encrypted: false };
  }

  const wordBytes = toU8(wordEntry.content);
  if (wordBytes.length < 64) {
    return { text: '', encrypted: false };
  }

  const wordView = new DataView(wordBytes.buffer, wordBytes.byteOffset, wordBytes.byteLength);
  const wIdent = wordView.getUint16(0, true);
  if (wIdent !== 0xa5ec && wIdent !== 0xa5dc) {
    return { text: extractReadableWordRuns(wordBytes), encrypted: false };
  }

  const flags = wordView.getUint16(0x000a, true);
  const fEncrypted = (flags & 0x0100) !== 0;
  if (fEncrypted) {
    return { text: '', encrypted: true };
  }

  const useTable1 = (flags & 0x0200) !== 0;
  const tableName = useTable1 ? '1table' : '0table';
  const tableEntry =
    container.FileIndex.find((e) => e.name.toLowerCase() === tableName && e.content && e.content.length > 0) ||
    container.FileIndex.find((e) => /^(1table|0table)$/i.test(e.name) && e.content && e.content.length > 0);

  let extracted = '';

  try {
    const fcMin = wordView.getUint32(0x0018, true);
    const fcMac = wordView.getUint32(0x001c, true);
    const csw = wordView.getUint16(32, true);
    const fibRgWEnd = 34 + csw * 2;
    const cslw = fibRgWEnd + 2 <= wordBytes.length ? wordView.getUint16(fibRgWEnd, true) : 0;
    const fibRgLwStart = fibRgWEnd + 2;
    const ccpText =
      cslw > 3 && fibRgLwStart + 16 <= wordBytes.length
        ? wordView.getUint32(fibRgLwStart + 12, true)
        : 0;
    const fibRgLwEnd = fibRgLwStart + cslw * 4;
    const cbRgFcLcb =
      fibRgLwEnd + 2 <= wordBytes.length ? wordView.getUint16(fibRgLwEnd, true) : 0;
    const fibRgFcLcbStart = fibRgLwEnd + 2;

    if (tableEntry?.content && cbRgFcLcb >= 34 && fibRgFcLcbStart + 34 * 8 <= wordBytes.length) {
      const tableBytes = toU8(tableEntry.content);
      const fcClx = wordView.getUint32(fibRgFcLcbStart + 33 * 8, true);
      const lcbClx = wordView.getUint32(fibRgFcLcbStart + 33 * 8 + 4, true);

      if (lcbClx > 0 && fcClx + lcbClx <= tableBytes.length) {
        const tableView = new DataView(tableBytes.buffer, tableBytes.byteOffset, tableBytes.byteLength);
        let pos = fcClx;
        const clxEnd = fcClx + lcbClx;
        while (pos < clxEnd) {
          const clxt = tableBytes[pos];
          if (clxt === 0x01) {
            if (pos + 3 > clxEnd) break;
            const cbGrpprl = tableView.getUint16(pos + 1, true);
            pos += 3 + cbGrpprl;
          } else if (clxt === 0x02) {
            if (pos + 5 > clxEnd) break;
            const pcdtLen = tableView.getUint32(pos + 1, true);
            const plcStart = pos + 5;
            const plcEnd = Math.min(clxEnd, plcStart + pcdtLen);
            const nPieces = Math.floor((plcEnd - plcStart - 4) / 12);
            if (nPieces > 0) {
              const pcdBase = plcStart + (nPieces + 1) * 4;
              const pieces: string[] = [];
              let charsCollected = 0;
              const maxChars = ccpText > 0 ? ccpText + 50_000 : 1_500_000;

              for (let i = 0; i < nPieces && charsCollected < maxChars; i++) {
                const cpStart = tableView.getUint32(plcStart + i * 4, true);
                const cpEnd = tableView.getUint32(plcStart + (i + 1) * 4, true);
                if (cpEnd <= cpStart) continue;
                const cpLen = Math.min(cpEnd - cpStart, 500_000);
                const fcRaw = tableView.getUint32(pcdBase + i * 8 + 2, true);
                const isCompressed = (fcRaw & 0x40000000) !== 0;

                if (isCompressed) {
                  const byteOffset = (fcRaw & ~0x40000000) >>> 1;
                  const byteEnd = Math.min(wordBytes.length, byteOffset + cpLen);
                  if (byteOffset < wordBytes.length && byteEnd > byteOffset) {
                    pieces.push(decodeWin1252(wordBytes.subarray(byteOffset, byteEnd)));
                    charsCollected += byteEnd - byteOffset;
                  }
                } else {
                  const byteOffset = fcRaw & ~0x40000000;
                  const byteEnd = Math.min(wordBytes.length, byteOffset + cpLen * 2);
                  const usableLen = (byteEnd - byteOffset) & ~1;
                  if (byteOffset < wordBytes.length && usableLen >= 2) {
                    pieces.push(decodeUtf16Le(wordBytes.subarray(byteOffset, byteOffset + usableLen)));
                    charsCollected += usableLen / 2;
                  }
                }
              }
              extracted = cleanWordFieldMarkup(pieces.join(''));
            }
            break;
          } else {
            break;
          }
        }
      }
    }

    if (!extracted && fcMac > fcMin && fcMac <= wordBytes.length) {
      extracted = cleanWordFieldMarkup(decodeWin1252(wordBytes.subarray(fcMin, fcMac)));
    }
  } catch {
    // Fall back below
  }

  if (extracted.replace(/\s+/g, '').length < 20) {
    const rescue = extractReadableWordRuns(wordBytes);
    if (rescue.length > extracted.length) {
      extracted = rescue;
    }
  }

  // Extract inline images from Data stream if present (helps scanned-image Word docs)
  const embeddedImages: string[] = [];
  const dataEntry = container.FileIndex.find(
    (e) => e.name.toLowerCase() === 'data' && e.content && e.content.length > 0
  );
  if (dataEntry?.content) {
    const dataBytes = toU8(dataEntry.content);
    for (let i = 0; i + 8 < dataBytes.length && embeddedImages.length < 16; i++) {
      const b0 = dataBytes[i];
      const b1 = dataBytes[i + 1];
      const b2 = dataBytes[i + 2];
      const b3 = dataBytes[i + 3];
      // Look for OfficeArt Blip record headers 0xF01D / 0xF01E / 0xF01F
      if (b2 >= 0x1d && b2 <= 0x1f && b3 === 0xf0 && ((b0 & 0x0f) === 0 || (b0 & 0x0f) === 0x0f || (b1 & 0x0f) >= 0)) {
        const res = decodeOfficeArtBlipAt(dataBytes, i, 16 - embeddedImages.length);
        if (res.dataUrl) {
          embeddedImages.push(res.dataUrl);
          i = Math.max(i, res.nextOffset - 1);
        }
      }
    }
  }

  return {
    text: extracted,
    embeddedImages: embeddedImages.length > 0 ? embeddedImages : undefined,
    encrypted: false,
  };
}

function stripRtfBasic(rtf: string): string {
  const skipDestinations = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'fldinst',
    'themedata',
    'colorschememapping',
    'latentstyles',
    'datastore',
    'xmlnstbl',
    'listtable',
    'listoverridetable',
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
        const code = parseInt(rtf.slice(i + 2, i + 4), 16);
        if (!top.skip && Number.isFinite(code)) {
          if (skipChars > 0) skipChars--;
          else out += decodeWin1252(new Uint8Array([code]));
        }
        i += 4;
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
        if (word === 'uc' && param !== undefined) top.uc = Math.max(0, param);
        else if (word === 'u' && param !== undefined) {
          out += String.fromCharCode(param < 0 ? param + 65536 : param);
          skipChars = top.uc;
        } else if (word === 'par' || word === 'line' || word === 'row') out += '\n';
        else if (word === 'tab' || word === 'cell') out += '\t';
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
      if (skipChars > 0) skipChars--;
      else out += ch;
    }
    i++;
  }
  return normalizeText(out);
}

function stripHtmlBasic(raw: string): string {
  const bodyMatch = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const content = bodyMatch ? bodyMatch[1] : raw;
  const cleaned = content
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<xml[\s\S]*?<\/xml>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, '\n')
    .replace(/<(td|th)\b[^>]*>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeXmlEntities(cleaned));
}

function extractWordXml(xml: string): string {
  const withoutFallback = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/gi, '');
  const withBreaks = withoutFallback
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeXmlEntities(withBreaks));
}

const IMAGE_DATA_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

function findZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const clean = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const exact = zip.file(clean);
  if (exact) return exact;
  const lower = clean.toLowerCase();
  const matchedKey = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
  return matchedKey ? zip.file(matchedKey) : null;
}

function resolveZipRelativePath(baseDir: string, target: string): string | null {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (!cleaned || /^(https?:|mailto:|file:)/i.test(cleaned)) return null;
  if (cleaned.startsWith('/')) {
    return cleaned.slice(1);
  }
  const parts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

async function collectZipMediaUrls(
  zip: JSZip,
  prefix: 'ppt/media/' | 'word/media/',
  maxImages = 20
): Promise<string[]> {
  const paths = Object.keys(zip.files)
    .filter((name) => name.toLowerCase().startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const urls: string[] = [];
  for (const p of paths) {
    if (urls.length >= maxImages) break;
    const ext = p.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
    const mime = IMAGE_DATA_MIME[ext];
    if (!mime) continue;
    const b64 = await zip.file(p)?.async('base64');
    if (b64 && b64.length <= 6_000_000) urls.push(`data:${mime};base64,${b64}`);
  }
  return urls;
}

function extractDrawingXmlLines(xml: string): string[] {
  const withoutFallback = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/gi, '');
  return withoutFallback
    .split(/<\/a:p>/i)
    .map((p) =>
      Array.from(p.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
        .map((m) => decodeXmlEntities(m[1]))
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
}

async function resolveOrderedPptxSlidePaths(zip: JSZip, fileNames: string[]): Promise<string[]> {
  const fallbackSorted = fileNames
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0) - Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0));

  const presXml = await findZipEntry(zip, 'ppt/presentation.xml')?.async('string');
  const presRelsXml = await findZipEntry(zip, 'ppt/_rels/presentation.xml.rels')?.async('string');
  if (!presXml || !presRelsXml) return fallbackSorted;

  const rIdToTarget = new Map<string, string>();
  const relMatches = presRelsXml.matchAll(/<Relationship\b([^>]+?)\/?>(?:<\/Relationship>)?/gi);
  for (const m of relMatches) {
    const attrs = m[1];
    const idMatch = attrs.match(/\bId="([^"]+)"/i);
    const targetMatch = attrs.match(/\bTarget="([^"]+)"/i);
    if (idMatch && targetMatch) {
      const resolved = resolveZipRelativePath('ppt', targetMatch[1]);
      if (resolved) rIdToTarget.set(idMatch[1], resolved);
    }
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  const sldIds = presXml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"[^>]*\/?>/gi);
  for (const m of sldIds) {
    const target = rIdToTarget.get(m[1]);
    if (target && findZipEntry(zip, target) && !seen.has(target.toLowerCase())) {
      seen.add(target.toLowerCase());
      ordered.push(target);
    }
  }

  for (const p of fallbackSorted) {
    if (!seen.has(p.toLowerCase())) {
      seen.add(p.toLowerCase());
      ordered.push(p);
    }
  }

  return ordered;
}

async function parseOoxmlInBrowser(bytes: Uint8Array, preferredKind?: 'docx' | 'pptx'): Promise<ClientMaterialPreview> {
  const zip = await JSZip.loadAsync(bytes);
  const fileNames = Object.keys(zip.files);
  const hasDocx = fileNames.some((n) => n.toLowerCase() === 'word/document.xml');
  const hasPptx = fileNames.some((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
  const kind = hasDocx && !hasPptx ? 'docx' : hasPptx && !hasDocx ? 'pptx' : preferredKind || (hasDocx ? 'docx' : 'pptx');

  if (kind === 'docx') {
    const sections: string[] = [];
    const docXml = await findZipEntry(zip, 'word/document.xml')?.async('string');
    if (docXml) {
      const body = extractWordXml(docXml);
      if (body) sections.push(body);
    }
    const extraPaths = fileNames
      .filter((n) => /^word\/(footnotes|endnotes|header\d+|footer\d+)\.xml$/i.test(n))
      .sort();
    for (const p of extraPaths) {
      const xml = await zip.file(p)?.async('string');
      if (xml) {
        const t = extractWordXml(xml);
        if (t) sections.push(t);
      }
    }
    const text = normalizeText(sections.join('\n\n'));
    const embeddedImages = await collectZipMediaUrls(zip, 'word/media/', 10);
    return {
      kind: 'document',
      text,
      embeddedImages,
      detectedMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      errorHint: !text && embeddedImages.length === 0 ? 'This Word document has no readable text or images.' : undefined,
    };
  }

  const slideFiles = await resolveOrderedPptxSlidePaths(zip, fileNames);

  const slides: PreviewSlide[] = [];
  let totalExtractedSlideImages = 0;
  const maxTotalSlideImages = 24;
  for (let i = 0; i < slideFiles.length; i++) {
    const slidePath = slideFiles[i];
    const xml = await findZipEntry(zip, slidePath)?.async('string');
    if (!xml) continue;

    const slideFileBase = slidePath.split('/').pop() || '';
    const slideDir = slidePath.includes('/') ? slidePath.slice(0, slidePath.lastIndexOf('/')) : 'ppt/slides';
    const slideNumStr = slideFileBase.match(/slide(\d+)\.xml/i)?.[1] || '';

    const textLines = extractDrawingXmlLines(xml);
    const slideImages: string[] = [];
    const seenImages = new Set<string>();
    let notes = '';

    // Inspect slide relationships for linked notes, diagrams (SmartArt), charts, and images
    const relsPath = `${slideDir}/_rels/${slideFileBase}.rels`;
    const relsXml = await findZipEntry(zip, relsPath)?.async('string');
    if (relsXml) {
      const targets = Array.from(relsXml.matchAll(/Target="([^"]+)"/gi)).map((m) => m[1]);
      for (const rawTarget of targets) {
        const normPath = resolveZipRelativePath(slideDir, rawTarget);
        if (!normPath) continue;
        const lowerPath = normPath.toLowerCase();

        if (/\/notesSlides\/notesSlide\d+\.xml$/i.test(normPath)) {
          const notesXml = await findZipEntry(zip, normPath)?.async('string');
          if (notesXml) {
            const noteLines = extractDrawingXmlLines(notesXml).filter((line) => line && line !== slideNumStr);
            if (noteLines.length > 0) {
              notes = noteLines.join('\n');
            }
          }
          continue;
        }

        if (/\/(diagrams\/data|charts\/chart)\d*\.xml$/i.test(lowerPath)) {
          const extraXml = await findZipEntry(zip, normPath)?.async('string');
          if (extraXml) {
            for (const line of extractDrawingXmlLines(extraXml)) {
              if (!textLines.includes(line)) textLines.push(line);
            }
          }
          continue;
        }

        const ext = lowerPath.match(/\.([a-z0-9]+)$/)?.[1] || '';
        const mime = IMAGE_DATA_MIME[ext];
        if (mime && slideImages.length < 4 && totalExtractedSlideImages < maxTotalSlideImages) {
          const entry = findZipEntry(zip, normPath);
          const b64 = await entry?.async('base64');
          if (b64 && b64.length <= 6_000_000) {
            const dataUrl = `data:${mime};base64,${b64}`;
            if (!seenImages.has(dataUrl)) {
              seenImages.add(dataUrl);
              slideImages.push(dataUrl);
              totalExtractedSlideImages += 1;
            }
          }
        }
      }
    }

    if (!notes && slideNumStr) {
      const notesXml = await findZipEntry(zip, `ppt/notesSlides/notesSlide${slideNumStr}.xml`)?.async('string');
      if (notesXml) {
        const noteLines = extractDrawingXmlLines(notesXml).filter((line) => line && line !== slideNumStr);
        if (noteLines.length > 0) {
          notes = noteLines.join('\n');
        }
      }
    }

    slides.push({
      index: i + 1,
      text: textLines.join('\n').trim(),
      notes: notes || undefined,
      images: slideImages.length > 0 ? slideImages : undefined,
    });
  }

  const allText = slides
    .filter((s) => Boolean(s.text || s.notes))
    .map((s) => `[Slide ${s.index}]\n${s.text}${s.notes ? `\nNotes: ${s.notes}` : ''}`)
    .join('\n\n')
    .trim();

  const noImagesOnSlides = slides.every((s) => !s.images || s.images.length === 0);
  const fallbackMedia = noImagesOnSlides ? await collectZipMediaUrls(zip, 'ppt/media/', 20) : undefined;

  if (fallbackMedia && fallbackMedia.length > 0 && slides.length === fallbackMedia.length && slides.every((s) => !s.text)) {
    slides.forEach((s, idx) => {
      s.images = [fallbackMedia[idx]];
    });
  }

  return {
    kind: slides.length > 0 ? 'slides' : 'document',
    text: allText,
    slides: slides.length > 0 ? slides : undefined,
    embeddedImages: slides.some((s) => s.images && s.images.length > 0) ? undefined : fallbackMedia,
    detectedMimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
}

function tryParseSlidesFromExtractedText(rawText: string): PreviewSlide[] | null {
  const matches = Array.from(rawText.matchAll(/\[Slide\s+(\d+)\]\s*\n([\s\S]*?)(?=\n\[(?:Slide\s+\d+|Additional Slide Text|Speaker Notes)\]|$)/gi));
  if (matches.length === 0) return null;
  return matches.map((m, idx) => ({
    index: Number(m[1]) || idx + 1,
    text: m[2].trim(),
  }));
}

export async function extractMaterialForPreview(opts: {
  dataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  contentText?: string;
}): Promise<ClientMaterialPreview> {
  const mimeType = inferMimeTypeFromExtension(opts.fileName || '', opts.fileMimeType);
  const lowerName = (opts.fileName || '').toLowerCase();

  if (!opts.dataUrl) {
    const text = (opts.contentText || '').trim();
    const isMd = lowerName.endsWith('.md') || lowerName.endsWith('.markdown') || mimeType === 'text/markdown';
    return {
      kind: isMd ? 'markdown' : 'document',
      text,
      detectedMimeType: mimeType || 'text/plain',
    };
  }

  if (mimeType === 'application/pdf' || lowerName.endsWith('.pdf') || opts.dataUrl.startsWith('data:application/pdf')) {
    return { kind: 'pdf', text: '', detectedMimeType: 'application/pdf' };
  }

  if (mimeType.startsWith('image/') && mimeType !== 'image/svg+xml') {
    return { kind: 'image', text: '', detectedMimeType: mimeType };
  }

  const parsedPayload = parseDataUrlPayload(opts.dataUrl);
  if (!parsedPayload) {
    return {
      kind: 'unsupported',
      text: '',
      detectedMimeType: mimeType,
      errorHint: 'Attachment preview is unavailable for this format. You can still download the original file.',
    };
  }

  const bytes = parsedPayload.bytes;

  if (hasPdfMagic(bytes)) {
    return { kind: 'pdf', text: '', detectedMimeType: 'application/pdf' };
  }

  if (hasZipMagic(bytes)) {
    try {
      const hint = /\.(ppt|pptx|pps|ppsx|pptm|potx)$/i.test(lowerName) ? 'pptx' : 'docx';
      return await parseOoxmlInBrowser(bytes, hint);
    } catch {
      // Fall through to legacy/server
    }
  }

  // RTF, HTML, MHTML, or XML disguised as .doc/.ppt
  const headText = new TextDecoder('utf-8').decode(bytes.subarray(0, Math.min(bytes.length, 4096))).trimStart();
  const headLower = headText.toLowerCase();
  if (headLower.startsWith('{\\rtf')) {
    return {
      kind: 'document',
      text: stripRtfBasic(new TextDecoder('latin1').decode(bytes)),
      detectedMimeType: 'application/rtf',
    };
  }
  if (
    headLower.startsWith('<!doctype html') ||
    headLower.startsWith('<html') ||
    headLower.includes('<w:worddocument') ||
    (headLower.includes('mime-version:') && headLower.includes('text/html'))
  ) {
    return {
      kind: 'document',
      text: stripHtmlBasic(new TextDecoder('utf-8').decode(bytes)),
      detectedMimeType: 'text/html',
    };
  }

  // Plain text, Markdown, Code, CSV, JSON, SVG
  if (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'image/svg+xml' ||
    /\.(txt|md|markdown|csv|json|tex|py|ts|tsx|js|java|c|cpp|sql|svg)$/i.test(lowerName)
  ) {
    const raw = new TextDecoder('utf-8').decode(bytes).trim();
    if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown') || mimeType === 'text/markdown') {
      return { kind: 'markdown', text: raw, detectedMimeType: 'text/markdown' };
    }
    if (/\.(csv|json|py|ts|tsx|js|java|c|cpp|sql|tex)$/i.test(lowerName) || mimeType === 'application/json') {
      return { kind: 'code', text: raw, detectedMimeType: mimeType };
    }
    return { kind: 'document', text: raw, detectedMimeType: mimeType };
  }

  // OLE2 .ppt directly in browser via CFB + MS-PPT PersistDirectory & Pictures extractor
  if (hasOle2Magic(bytes)) {
    try {
      const cfbRead = CFB.read ?? (CFB as unknown as { default?: typeof CFB }).default?.read;
      if (cfbRead) {
        const container = cfbRead(bytes, { type: 'array' });
        const hasEncryptionStream = container.FileIndex.some((e) =>
          /^(encryptedpackage|encryptioninfo)$/i.test(e.name)
        );
        if (hasEncryptionStream) {
          return {
            kind: 'unsupported',
            text: '',
            detectedMimeType: 'application/vnd.ms-powerpoint',
            errorHint: 'This presentation file is password-protected/encrypted. Remove the password or export as PDF.',
          };
        }

        const pptEntry = container.FileIndex.find(
          (e) => e.name.toLowerCase() === 'powerpoint document' && e.content && e.content.length > 0
        );
        if (pptEntry && pptEntry.content) {
          const currentUserEntry = container.FileIndex.find(
            (e) => e.name.toLowerCase() === 'current user' && e.content && e.content.length > 0
          );
          const picturesEntry = container.FileIndex.find(
            (e) => e.name.toLowerCase() === 'pictures' && e.content && e.content.length > 0
          );

          const toU8 = (c: CFB.CFB$Blob) => (c instanceof Uint8Array ? c : new Uint8Array(c));
          const { slides, embeddedImages, encrypted } = extractClientPptSlides(
            toU8(pptEntry.content),
            currentUserEntry?.content ? toU8(currentUserEntry.content) : undefined,
            picturesEntry?.content ? toU8(picturesEntry.content) : undefined
          );

          if (encrypted) {
            return {
              kind: 'unsupported',
              text: '',
              detectedMimeType: 'application/vnd.ms-powerpoint',
              errorHint: 'This PowerPoint (.ppt) file is password-protected/encrypted.',
            };
          }
          if (slides.length > 0) {
            return {
              kind: 'slides',
              slides,
              embeddedImages,
              text: slides
                .map((s) => `[Slide ${s.index}]\n${s.text}${s.notes ? `\nNotes: ${s.notes}` : ''}`)
                .join('\n\n')
                .trim(),
              detectedMimeType: 'application/vnd.ms-powerpoint',
            };
          }
          if (embeddedImages && embeddedImages.length > 0) {
            return {
              kind: 'slides',
              slides: embeddedImages.map((img, i) => ({ index: i + 1, text: '', images: [img] })),
              text: '',
              detectedMimeType: 'application/vnd.ms-powerpoint',
            };
          }
        }

        const docParsed = extractClientDocFromOle2(container);
        if (docParsed.encrypted) {
          return {
            kind: 'unsupported',
            text: '',
            detectedMimeType: 'application/msword',
            errorHint: 'This Word (.doc) file is password-protected/encrypted. Remove the password or export as PDF.',
          };
        }
        if (docParsed.text || (docParsed.embeddedImages && docParsed.embeddedImages.length > 0)) {
          return {
            kind: 'document',
            text: docParsed.text,
            embeddedImages: docParsed.embeddedImages,
            detectedMimeType: 'application/msword',
          };
        }
      }
    } catch {
      // Fall through to server extractor if size permits
    }
  }

  // Fallback to server /api/extract (handles binary .doc via word-extractor & tricky formats under 4.5MB)
  if (opts.dataUrl.length <= 4_400_000) {
    try {
      const res = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileDataUrl: opts.dataUrl,
          fileMimeType: mimeType,
          fileName: opts.fileName,
        }),
      });
      if (res.ok) {
        const payload = (await res.json()) as {
          text?: string;
          detectedMimeType?: string;
          errorHint?: string;
          embeddedImages?: Array<{ mimeType: string; data: string }>;
        };
        if (payload.detectedMimeType === 'application/pdf') {
          return { kind: 'pdf', text: '', detectedMimeType: 'application/pdf' };
        }
        const extractedImages = payload.embeddedImages?.length
          ? payload.embeddedImages.map((img) => `data:${img.mimeType};base64,${img.data}`)
          : undefined;

        if (payload.text) {
          const parsedSlides =
            /\.(ppt|pptx|pps|ppsx|pptm|pot|potx)$/i.test(lowerName) || mimeType.includes('powerpoint') || mimeType.includes('presentation')
              ? tryParseSlidesFromExtractedText(payload.text)
              : null;
          if (parsedSlides && parsedSlides.length > 0) {
            return {
              kind: 'slides',
              slides: parsedSlides,
              text: payload.text,
              embeddedImages: extractedImages,
              detectedMimeType: payload.detectedMimeType || mimeType,
            };
          }
          return {
            kind: 'document',
            text: payload.text,
            embeddedImages: extractedImages,
            detectedMimeType: payload.detectedMimeType || mimeType,
          };
        }
        if (extractedImages?.length) {
          return {
            kind: 'slides',
            slides: extractedImages.map((img, idx) => ({ index: idx + 1, text: '', images: [img] })),
            text: '',
            detectedMimeType: payload.detectedMimeType || mimeType,
          };
        }
        if (payload.errorHint) {
          return {
            kind: 'unsupported',
            text: '',
            detectedMimeType: payload.detectedMimeType || mimeType,
            errorHint: payload.errorHint,
          };
        }
      }
    } catch {
      // Ignore network error; fall back to download prompt
    }
  }

  return {
    kind: 'unsupported',
    text: '',
    detectedMimeType: mimeType,
    errorHint:
      'Preview could not extract readable text from this file (it may be encrypted or use vector-only shapes). You can still download the original file below.',
  };
}
