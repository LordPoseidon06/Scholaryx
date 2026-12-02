import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Layers,
  Maximize2,
  RotateCw,
  Search,
  ZoomIn,
  ZoomOut,
  X,
} from 'lucide-react';
import { extractMaterialForPreview, type ClientMaterialPreview } from '../lib/clientExtract';
import { formatFileSize } from '../lib/utils';
import { MarkdownView } from './MarkdownView';
import { ModalShell } from './MotionPrimitives';

const PdfAnnotator = React.lazy(() =>
  import('./PdfAnnotator').then((mod) => ({ default: mod.PdfAnnotator }))
);

interface MaterialAttachmentViewerProps {
  dataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  fileSizeBytes?: number;
  contentText?: string;
  materialId?: string;
  readOnlyPdf?: boolean;
  fullHeight?: boolean;
  loadingAttachment?: boolean;
  attachmentError?: string | null;
  onRetryAttachment?: () => void;
  onExpandModal?: () => void;
}

type ReaderFontSize = 'sm' | 'md' | 'lg';

const READER_FONT_CLASS: Record<ReaderFontSize, string> = {
  sm: 'text-xs leading-relaxed',
  md: 'text-sm leading-relaxed',
  lg: 'text-base leading-loose',
};

function renderHighlightedLine(line: string, queryText: string): React.ReactNode {
  const q = queryText.trim();
  if (!q) return line;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = line.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={idx}
        className="rounded bg-amber-200/80 px-0.5 text-slate-900 dark:bg-amber-500/35 dark:text-amber-100"
      >
        {part}
      </mark>
    ) : (
      part
    )
  );
}

export function MaterialAttachmentViewer({
  dataUrl,
  fileMimeType,
  fileName,
  fileSizeBytes,
  contentText,
  materialId,
  readOnlyPdf = true,
  fullHeight = false,
  loadingAttachment = false,
  attachmentError = null,
  onRetryAttachment,
  onExpandModal,
}: MaterialAttachmentViewerProps) {
  const [preview, setPreview] = useState<ClientMaterialPreview | null>(null);
  const [parsing, setParsing] = useState(false);
  const [slideIdx, setSlideIdx] = useState(0);
  const [slideJumpInput, setSlideJumpInput] = useState('1');
  const [showAllSlides, setShowAllSlides] = useState(false);
  const [docSearch, setDocSearch] = useState('');
  const [fontSize, setFontSize] = useState<ReaderFontSize>('md');
  const [copied, setCopied] = useState(false);

  // Image zoom & rotate controls
  const [imageZoom, setImageZoom] = useState(1);
  const [imageRotate, setImageRotate] = useState(0);

  useEffect(() => {
    setSlideIdx(0);
    setShowAllSlides(false);
    setDocSearch('');
    setImageZoom(1);
    setImageRotate(0);
  }, [dataUrl, fileName, contentText]);

  useEffect(() => {
    if (loadingAttachment) return;
    if (!dataUrl && !contentText?.trim()) {
      setPreview(null);
      return;
    }

    let cancelled = false;
    setParsing(true);
    void extractMaterialForPreview({
      dataUrl,
      fileMimeType,
      fileName,
      contentText,
    })
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .finally(() => {
        if (!cancelled) setParsing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [dataUrl, fileMimeType, fileName, contentText, loadingAttachment]);

  // Keyboard navigation for slides
  useEffect(() => {
    if (preview?.kind !== 'slides' || !preview.slides?.length || showAllSlides) return;
    const total = preview.slides.length;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowRight') {
        setSlideIdx((i) => Math.min(total - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        setSlideIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [preview, showAllSlides]);

  const filteredLines = useMemo(() => {
    if (!preview?.text) return [];
    const q = docSearch.trim().toLowerCase();
    const lines = preview.text.split('\n');
    if (!q) return lines;
    return lines.filter((line) => line.toLowerCase().includes(q));
  }, [preview?.text, docSearch]);

  const searchMatchCount = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    if (!q || !preview?.text) return 0;
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = preview.text.match(new RegExp(escaped, 'gi'));
    return matches ? matches.length : 0;
  }, [preview?.text, docSearch]);

  const handleCopyText = async (textToCopy: string) => {
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures cleanly
    }
  };

  useEffect(() => {
    setSlideJumpInput(String(slideIdx + 1));
  }, [slideIdx]);

  if (loadingAttachment || parsing) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-3">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600 dark:border-slate-700 dark:border-t-indigo-400" />
          <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
            Preparing {fileName || 'study material'} preview...
          </p>
        </div>
        <div className="mt-4 space-y-2.5">
          <div className="skeleton-shimmer h-4 w-1/3 rounded" />
          <div className="skeleton-shimmer h-3 w-full rounded" />
          <div className="skeleton-shimmer h-3 w-5/6 rounded" />
        </div>
      </div>
    );
  }

  if (attachmentError && !dataUrl && !contentText?.trim()) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-5 text-center dark:border-amber-900/50 dark:bg-amber-950/30">
        <p className="text-xs font-medium text-amber-900 dark:text-amber-200">{attachmentError}</p>
        {onRetryAttachment && (
          <button
            type="button"
            onClick={onRetryAttachment}
            className="mt-3 rounded-lg border border-amber-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-50 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
          >
            Retry Loading File
          </button>
        )}
      </div>
    );
  }

  if (!preview) {
    return null;
  }

  // 1. PDF Document -> Existing interactive PdfAnnotator (with highlights & sticky notes when materialId provided)
  if (preview.kind === 'pdf' && dataUrl) {
    return (
      <div className="space-y-2">
        {onExpandModal && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={onExpandModal}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Maximize2 className="h-3 w-3" />
              Full View
            </button>
          </div>
        )}
        <React.Suspense
          fallback={
            <div className="flex min-h-[260px] items-center justify-center rounded-xl border border-slate-200 bg-slate-50 p-6 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
              Loading interactive PDF reader...
            </div>
          }
        >
          <PdfAnnotator
            dataUrl={dataUrl}
            materialId={materialId || `preview_${fileName || 'doc'}`}
            fileName={fileName}
            readOnly={readOnlyPdf || !materialId}
            fullHeight={fullHeight}
          />
        </React.Suspense>
      </div>
    );
  }

  // 2. Image Viewer (zoom + rotate + fullscreen)
  if (preview.kind === 'image' && dataUrl) {
    return (
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2 dark:border-slate-800 dark:bg-slate-950/70">
          <div className="flex min-w-0 items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <span className="truncate font-medium">{fileName || 'Image Attachment'}</span>
            {fileSizeBytes ? (
              <span className="shrink-0 font-mono text-[11px] text-slate-400">
                ({formatFileSize(fileSizeBytes)})
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setImageZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              title="Zoom out"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setImageZoom(1);
                setImageRotate(0);
              }}
              className="rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              title="Reset zoom & rotation"
            >
              {Math.round(imageZoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setImageZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              title="Zoom in"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setImageRotate((r) => (r + 90) % 360)}
              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              title="Rotate 90°"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            {onExpandModal && (
              <button
                type="button"
                onClick={onExpandModal}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Maximize2 className="h-3 w-3" />
                Full View
              </button>
            )}
          </div>
        </div>

        <div className={`flex ${fullHeight ? 'max-h-[calc(94vh-11rem)] min-h-[340px]' : 'max-h-[65vh] min-h-[240px]'} items-center justify-center overflow-auto bg-slate-100/70 p-4 dark:bg-slate-950`}>
          <img
            src={dataUrl}
            alt={fileName || 'Uploaded study image'}
            referrerPolicy="no-referrer"
            style={{
              transform: `scale(${imageZoom}) rotate(${imageRotate}deg)`,
              transformOrigin: 'center center',
            }}
            className={`${fullHeight ? 'max-h-[calc(94vh-13rem)]' : 'max-h-[58vh]'} rounded-lg object-contain shadow-sm transition-transform duration-150`}
          />
        </div>
      </div>
    );
  }

  // 3. Slide Deck Viewer (.ppt / .pptx / .pps / .ppsx)
  if (preview.kind === 'slides' && preview.slides && preview.slides.length > 0) {
    const slides = preview.slides;
    const qSlide = docSearch.trim().toLowerCase();
    const visibleSlides =
      showAllSlides && qSlide
        ? slides.filter(
            (s) =>
              s.text.toLowerCase().includes(qSlide) ||
              (s.notes || '').toLowerCase().includes(qSlide)
          )
        : slides;
    const safeIdx = Math.min(slideIdx, slides.length - 1);
    const activeSlide = slides[safeIdx];

    const renderSlideContent = (rawText: string) => {
      const blocks = rawText
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (blocks.length === 0) return null;
      const [firstLine, ...restLines] = blocks;
      const treatFirstAsHeading = restLines.length > 0 && firstLine.length <= 120;
      const bodyLines = treatFirstAsHeading ? restLines : blocks;

      return (
        <div className="space-y-2.5">
          {treatFirstAsHeading && (
            <h3 className="font-display text-base font-bold tracking-tight text-slate-900 sm:text-lg dark:text-slate-100">
              {renderHighlightedLine(firstLine, docSearch)}
            </h3>
          )}
          <div className={`space-y-1.5 text-slate-800 dark:text-slate-200 ${READER_FONT_CLASS[fontSize]}`}>
            {bodyLines.map((line, i) => (
              <p key={i} className="whitespace-pre-wrap break-words">
                {renderHighlightedLine(line, docSearch)}
              </p>
            ))}
          </div>
        </div>
      );
    };

    const handleSlideJumpSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      const target = Number(slideJumpInput);
      if (!Number.isFinite(target)) return;
      const clamped = Math.min(slides.length, Math.max(1, Math.round(target)));
      setSlideIdx(clamped - 1);
      setSlideJumpInput(String(clamped));
    };

    return (
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-950/70">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <Layers className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="truncate font-semibold text-slate-900 dark:text-slate-100">
              {fileName || 'Lecture Slides'}
            </span>
            <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
            <span className="shrink-0 font-mono text-[11px] font-medium text-amber-700 tabular-nums dark:text-amber-300">
              {slides.length} {slides.length === 1 ? 'Slide' : 'Slides'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={docSearch}
                onChange={(e) => {
                  const val = e.target.value;
                  setDocSearch(val);
                  const trimmed = val.trim().toLowerCase();
                  if (trimmed && !showAllSlides) {
                    const hitIdx = slides.findIndex(
                      (s) =>
                        s.text.toLowerCase().includes(trimmed) ||
                        (s.notes || '').toLowerCase().includes(trimmed)
                    );
                    if (hitIdx >= 0) setSlideIdx(hitIdx);
                  }
                }}
                placeholder="Find in slides..."
                className="w-28 rounded-md border border-slate-200 bg-white py-1 pl-6 pr-2 text-[11px] text-slate-800 focus:border-indigo-500 focus:outline-none sm:w-36 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
            <div className="inline-flex items-center rounded-md border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setFontSize((f) => (f === 'lg' ? 'md' : 'sm'))}
                className="px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
                title="Smaller text"
              >
                A-
              </button>
              <button
                type="button"
                onClick={() => setFontSize((f) => (f === 'sm' ? 'md' : 'lg'))}
                className="border-l border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700"
                title="Larger text"
              >
                A+
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowAllSlides((s) => !s)}
              className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                showAllSlides
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
              }`}
            >
              {showAllSlides ? 'Single Slide View' : 'All Slides'}
            </button>
            {preview.text && (
              <button
                type="button"
                onClick={() => void handleCopyText(preview.text)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                {copied ? 'Copied' : 'Copy Text'}
              </button>
            )}
            {onExpandModal && (
              <button
                type="button"
                onClick={onExpandModal}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Maximize2 className="h-3 w-3" />
                Full View
              </button>
            )}
          </div>
        </div>

        {!showAllSlides ? (
          <div className="p-4 sm:p-5">
            <div className="flex items-center justify-between gap-2 pb-3">
              <button
                type="button"
                disabled={safeIdx === 0}
                onClick={() => setSlideIdx((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Prev
              </button>
              <form onSubmit={handleSlideJumpSubmit} className="flex items-center gap-1.5 font-mono text-xs text-slate-600 dark:text-slate-300">
                <span>Slide</span>
                <input
                  type="number"
                  min={1}
                  max={slides.length}
                  value={slideJumpInput}
                  onChange={(e) => setSlideJumpInput(e.target.value)}
                  onBlur={() => setSlideJumpInput(String(safeIdx + 1))}
                  aria-label="Jump to slide number"
                  className="w-11 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-center font-mono text-xs font-semibold text-slate-900 tabular-nums focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <span className="tabular-nums">of {slides.length}</span>
              </form>
              <button
                type="button"
                disabled={safeIdx >= slides.length - 1}
                onClick={() => setSlideIdx((i) => Math.min(slides.length - 1, i + 1))}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-[240px] rounded-xl border border-slate-200 bg-slate-50/80 p-5 sm:p-6 dark:border-slate-800 dark:bg-slate-950">
              <div className="mb-3 flex items-center justify-between">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                  Slide {activeSlide.index}
                </span>
              </div>
              {activeSlide.text ? (
                renderSlideContent(activeSlide.text)
              ) : !activeSlide.images?.length ? (
                <p className="text-xs italic text-slate-500 dark:text-slate-400">
                  (No text content on this slide)
                </p>
              ) : null}

              {activeSlide.images && activeSlide.images.length > 0 && (
                <div className={`${activeSlide.text ? 'mt-4' : ''} grid grid-cols-1 gap-3 ${activeSlide.images.length > 1 ? 'sm:grid-cols-2' : ''}`}>
                  {activeSlide.images.map((imgUrl, idx) => (
                    <img
                      key={idx}
                      src={imgUrl}
                      alt={`Slide ${activeSlide.index} figure ${idx + 1}`}
                      className="max-h-80 w-full rounded-lg border border-slate-200 bg-white object-contain p-1 dark:border-slate-800 dark:bg-slate-900"
                    />
                  ))}
                </div>
              )}

              {activeSlide.notes && (
                <div className="mt-4 rounded-lg border border-amber-200/80 bg-amber-50/60 p-3 text-xs text-amber-950 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                  <p className="font-semibold">Speaker Notes</p>
                  <p className="mt-1 whitespace-pre-wrap leading-relaxed">
                    {renderHighlightedLine(activeSlide.notes, docSearch)}
                  </p>
                </div>
              )}
            </div>

            {preview.embeddedImages && preview.embeddedImages.length > 0 && (
              <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/50 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                <p className="mb-2.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Slide Deck Figures &amp; Media ({preview.embeddedImages.length})
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {preview.embeddedImages.map((imgUrl, idx) => (
                    <img
                      key={idx}
                      src={imgUrl}
                      alt={`Deck figure ${idx + 1}`}
                      className="max-h-64 w-full rounded-lg border border-slate-200 bg-white object-contain p-1 dark:border-slate-800 dark:bg-slate-900"
                    />
                  ))}
                </div>
              </div>
            )}

            {slides.length > 1 && (
              <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
                {slides.map((s, idx) => {
                  const matchesQuery =
                    Boolean(qSlide) &&
                    (s.text.toLowerCase().includes(qSlide) ||
                      (s.notes || '').toLowerCase().includes(qSlide));
                  return (
                    <button
                      key={s.index}
                      type="button"
                      onClick={() => setSlideIdx(idx)}
                      className={`shrink-0 rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                        idx === safeIdx
                          ? 'bg-indigo-600 text-white'
                          : matchesQuery
                          ? 'bg-amber-100 text-amber-900 ring-1 ring-amber-400 dark:bg-amber-950/60 dark:text-amber-200'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {s.index}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className={`${fullHeight ? 'max-h-[calc(94vh-11.5rem)]' : 'max-h-[60vh]'} space-y-4 overflow-y-auto p-4 sm:p-5`}>
            {visibleSlides.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No slides match &ldquo;{docSearch}&rdquo;.
              </p>
            ) : (
              visibleSlides.map((s) => (
                <div
                  key={s.index}
                  className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-950"
                >
                  <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                    Slide {s.index}
                  </p>
                  {s.text && renderSlideContent(s.text)}
                  {s.images && s.images.length > 0 && (
                    <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {s.images.map((imgUrl, idx) => (
                        <img
                          key={idx}
                          src={imgUrl}
                          alt={`Slide ${s.index} visual ${idx + 1}`}
                          className="max-h-56 w-full rounded-lg border border-slate-200 bg-white object-contain p-1 dark:border-slate-800 dark:bg-slate-900"
                        />
                      ))}
                    </div>
                  )}
                  {s.notes && (
                    <div className="mt-3 rounded-lg border border-amber-200/80 bg-amber-50/60 p-2.5 text-xs text-amber-950 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                      <span className="font-semibold">Speaker Notes: </span>
                      <span className="whitespace-pre-wrap">
                        {renderHighlightedLine(s.notes, docSearch)}
                      </span>
                    </div>
                  )}
                </div>
              ))
            )}

            {preview.embeddedImages && preview.embeddedImages.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950">
                <p className="mb-2.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Slide Deck Figures &amp; Media ({preview.embeddedImages.length})
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {preview.embeddedImages.map((imgUrl, idx) => (
                    <img
                      key={idx}
                      src={imgUrl}
                      alt={`Deck figure ${idx + 1}`}
                      className="max-h-64 w-full rounded-lg border border-slate-200 bg-white object-contain p-1 dark:border-slate-800 dark:bg-slate-900"
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // 4. Document / Markdown / Code / Extracted Word Text Reader
  if (
    preview.kind === 'document' ||
    preview.kind === 'markdown' ||
    preview.kind === 'code'
  ) {
    const hasText = Boolean(preview.text);
    const hasImages = Boolean(preview.embeddedImages?.length);

    if (!hasText && !hasImages && preview.errorHint) {
      return (
        <div className="rounded-xl border border-slate-200 bg-white p-5 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-xs text-slate-600 dark:text-slate-300">{preview.errorHint}</p>
          {dataUrl && (
            <a
              href={dataUrl}
              download={fileName || 'study_material'}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Download className="h-3.5 w-3.5" />
              Download File
            </a>
          )}
        </div>
      );
    }

    return (
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-950/70">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <FileText className="h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <span className="truncate font-semibold text-slate-900 dark:text-slate-100">
              {fileName || 'Document Reader'}
            </span>
            {fileSizeBytes ? (
              <span className="shrink-0 font-mono text-[11px] text-slate-400">
                ({formatFileSize(fileSizeBytes)})
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasText && preview.kind !== 'markdown' && (
              <div className="flex items-center gap-1.5">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={docSearch}
                    onChange={(e) => setDocSearch(e.target.value)}
                    placeholder="Find in file..."
                    className="w-32 rounded-md border border-slate-200 bg-white py-1 pl-6 pr-2 text-[11px] text-slate-800 focus:border-indigo-500 focus:outline-none sm:w-44 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                {docSearch.trim() && (
                  <span className="font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                    {searchMatchCount} {searchMatchCount === 1 ? 'match' : 'matches'}
                  </span>
                )}
              </div>
            )}
            {hasText && (
              <div className="inline-flex items-center rounded-md border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
                <button
                  type="button"
                  onClick={() => setFontSize((f) => (f === 'lg' ? 'md' : 'sm'))}
                  className="px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
                  title="Smaller text"
                >
                  A-
                </button>
                <button
                  type="button"
                  onClick={() => setFontSize((f) => (f === 'sm' ? 'md' : 'lg'))}
                  className="border-l border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700"
                  title="Larger text"
                >
                  A+
                </button>
              </div>
            )}
            {hasText && (
              <button
                type="button"
                onClick={() => void handleCopyText(preview.text)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            )}
            {onExpandModal && (
              <button
                type="button"
                onClick={onExpandModal}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Maximize2 className="h-3 w-3" />
                Full View
              </button>
            )}
          </div>
        </div>

        <div className={`${fullHeight ? 'max-h-[calc(94vh-11.5rem)]' : 'max-h-[60vh]'} overflow-y-auto p-5`}>
          {preview.kind === 'markdown' ? (
            <div className={`mx-auto max-w-4xl ${fontSize === 'lg' ? 'text-base' : fontSize === 'sm' ? 'text-xs' : 'text-sm'}`}>
              <MarkdownView content={preview.text} />
            </div>
          ) : preview.kind === 'code' ? (
            <pre className="overflow-x-auto rounded-lg bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
              {filteredLines.length > 0
                ? filteredLines.map((line, i) => (
                    <div key={i}>{renderHighlightedLine(line, docSearch) || ' '}</div>
                  ))
                : 'No matching lines.'}
            </pre>
          ) : (
            hasText && (
              <div className={`mx-auto max-w-4xl space-y-1.5 whitespace-pre-wrap text-slate-800 dark:text-slate-200 ${READER_FONT_CLASS[fontSize]}`}>
                {filteredLines.length > 0
                  ? filteredLines.map((line, i) => (
                      <div key={i}>{renderHighlightedLine(line, docSearch) || '\u00A0'}</div>
                    ))
                  : 'No matching text found.'}
              </div>
            )
          )}

          {hasImages && (
            <div className={`${hasText ? 'mt-5 border-t border-slate-200 pt-4 dark:border-slate-800' : ''} grid grid-cols-1 gap-3 sm:grid-cols-2`}>
              {preview.embeddedImages!.map((imgUrl, idx) => (
                <img
                  key={idx}
                  src={imgUrl}
                  alt={`Embedded figure ${idx + 1}`}
                  className="max-h-72 w-full rounded-lg border border-slate-200 bg-slate-50 object-contain p-1 dark:border-slate-800 dark:bg-slate-950"
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 5. Fallback for unsupported/encrypted binary files
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-800 dark:bg-slate-900">
      <FileText className="mx-auto h-7 w-7 text-slate-400" />
      <p className="mt-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
        {fileName || 'Uploaded Attachment'}
      </p>
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        {preview.errorHint || 'Preview is unavailable for this file format, but you can download it below.'}
      </p>
      {dataUrl && (
        <a
          href={dataUrl}
          download={fileName || 'study_material'}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
        >
          <Download className="h-3.5 w-3.5" />
          Download Original{fileSizeBytes ? ` (${formatFileSize(fileSizeBytes)})` : ''}
        </a>
      )}
    </div>
  );
}

interface MaterialViewerModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  courseCode?: string;
  authorName?: string;
  onAuthorClick?: () => void;
  onOpenStudyTools?: () => void;
  dataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  fileSizeBytes?: number;
  contentText?: string;
  materialId?: string;
  readOnlyPdf?: boolean;
  loadingAttachment?: boolean;
  attachmentError?: string | null;
  onRetryAttachment?: () => void;
}

export function MaterialViewerModal({
  open,
  onClose,
  title,
  courseCode,
  authorName,
  onAuthorClick,
  onOpenStudyTools,
  dataUrl,
  fileMimeType,
  fileName,
  fileSizeBytes,
  contentText,
  materialId,
  readOnlyPdf = true,
  loadingAttachment = false,
  attachmentError = null,
  onRetryAttachment,
}: MaterialViewerModalProps) {
  const downloadableHref = useMemo(() => {
    if (dataUrl) return dataUrl;
    if (contentText?.trim()) {
      return `data:text/plain;charset=utf-8,${encodeURIComponent(contentText)}`;
    }
    return '';
  }, [dataUrl, contentText]);

  return (
    <ModalShell open={open} onClose={onClose} maxWidthClass="max-w-6xl">
      <div className="max-h-[95vh] w-full overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-2xl sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3.5 dark:border-slate-800">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              {courseCode && (
                <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                  {courseCode}
                </span>
              )}
              {courseCode && (fileName || authorName) && (
                <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
              )}
              {fileName && <span className="truncate font-medium">{fileName}</span>}
              {fileSizeBytes ? (
                <span className="font-mono text-[11px] tabular-nums opacity-80">
                  ({formatFileSize(fileSizeBytes)})
                </span>
              ) : null}
              {authorName && (
                <>
                  <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                  {onAuthorClick ? (
                    <button
                      type="button"
                      onClick={onAuthorClick}
                      className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      Uploaded by {authorName}
                    </button>
                  ) : (
                    <span>Uploaded by {authorName}</span>
                  )}
                </>
              )}
            </div>
            <h2 className="mt-1 truncate font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              {title || fileName || 'Online Material Reader'}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {onOpenStudyTools && (
              <button
                type="button"
                onClick={onOpenStudyTools}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300"
              >
                Study &amp; AI Tools
              </button>
            )}
            {downloadableHref && (
              <a
                href={downloadableHref}
                download={fileName || `${courseCode || 'study'}_material.txt`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Download</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              aria-label="Close material viewer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="mt-4">
          <MaterialAttachmentViewer
            dataUrl={dataUrl}
            fileMimeType={fileMimeType}
            fileName={fileName}
            fileSizeBytes={fileSizeBytes}
            contentText={contentText}
            materialId={materialId}
            readOnlyPdf={readOnlyPdf}
            fullHeight
            loadingAttachment={loadingAttachment}
            attachmentError={attachmentError}
            onRetryAttachment={onRetryAttachment}
          />
        </div>
      </div>
    </ModalShell>
  );
}
