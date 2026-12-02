import { useCallback, useEffect, useRef, useState } from 'react';
import type { GeneratedFlashcard, GeneratedQuizQuestion } from '../types';
import { prepareAiRequestPayload } from './aiPayload';
import { classifyAiError, parseAiResponse } from './utils';

export type AiStudioMode = 'summary' | 'solve' | 'quiz' | 'flashcards';

export type AiQueueItemStatus =
  | 'running'
  | 'waiting'
  | 'paused_offline'
  | 'paused_limit';

export interface AiStudioJobPayload {
  title: string;
  courseCode: string;
  contentText: string;
  fileDataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  focusMode?: 'standard' | 'exam' | 'brief';
  specificQuestion?: string;
  solveStyle?: 'step-by-step' | 'exam-rubric' | 'concise';
  questionCount?: number;
  difficulty?: string;
  cardCount?: number;
  hadOmittedLargeAttachment?: boolean;
}

export interface AiStudioQueueItem {
  id: string;
  mode: AiStudioMode;
  label: string;
  courseCode: string;
  payload: AiStudioJobPayload;
  status: AiQueueItemStatus;
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
  lastReason?: 'offline' | 'busy' | 'rate_limit' | 'timeout' | 'network' | 'non_retryable';
  createdAt: number;
}

export type AiStudioJobResult =
  | { mode: 'summary'; summary: string }
  | { mode: 'solve'; solution: string }
  | { mode: 'quiz'; quizTitle: string; questions: GeneratedQuizQuestion[] }
  | { mode: 'flashcards'; cards: GeneratedFlashcard[] };

const STORAGE_PREFIX = 'scholaryx_ai_queue_';
const MAX_AUTO_ATTEMPTS = 5;
const BACKOFF_STEPS_MS = [4_000, 8_000, 14_000, 22_000, 32_000];
const MAX_PERSISTED_DATA_URL_CHARS = 180_000;

function computeBackoffMs(attempt: number, serverHintMs?: number): number {
  const idx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, attempt - 1));
  const base = BACKOFF_STEPS_MS[idx];
  const jitter = Math.round(Math.random() * 1_200);
  return Math.max(base + jitter, serverHintMs ?? 0);
}

function getStorageKey(uid?: string): string {
  return `${STORAGE_PREFIX}${uid || 'anon'}`;
}

function loadPersistedQueue(uid?: string): AiStudioQueueItem[] {
  if (!uid || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(getStorageKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AiStudioQueueItem[];
    if (!Array.isArray(parsed)) return [];
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return parsed
      .filter((item) => item && item.id && item.mode && item.payload)
      .slice(0, 10)
      .map((item) => ({
        ...item,
        status: offline ? 'paused_offline' : 'waiting',
        nextRetryAt: offline ? null : Date.now() + 1_500,
      }));
  } catch {
    return [];
  }
}

function persistQueue(uid: string | undefined, items: AiStudioQueueItem[]): void {
  if (!uid || typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(getStorageKey(uid));
      return;
    }
    const serializable = items.slice(0, 10).map((item) => {
      const dataUrl = item.payload.fileDataUrl || '';
      const omitDataUrl = dataUrl.length > MAX_PERSISTED_DATA_URL_CHARS;
      return {
        ...item,
        status: item.status === 'running' ? 'waiting' : item.status,
        payload: {
          ...item.payload,
          fileDataUrl: omitDataUrl ? '' : dataUrl,
          hadOmittedLargeAttachment:
            omitDataUrl || Boolean(item.payload.hadOmittedLargeAttachment),
        },
      };
    });
    window.localStorage.setItem(getStorageKey(uid), JSON.stringify(serializable));
  } catch {
    // Ignore localStorage quota failures cleanly
  }
}

async function executeAiStudioJob(
  item: AiStudioQueueItem,
  signal: AbortSignal
): Promise<AiStudioJobResult> {
  const { mode, payload } = item;

  if (
    item.payload.hadOmittedLargeAttachment &&
    !payload.fileDataUrl &&
    !payload.contentText.trim()
  ) {
    throw new Error(
      `Attachment "${payload.fileName || 'file'}" was too large to store across browser reload. Re-attach the file and retry.`
    );
  }

  const preparedPayload = await prepareAiRequestPayload({
    contentText: payload.contentText,
    fileDataUrl: payload.fileDataUrl,
    fileMimeType: payload.fileMimeType,
    fileName: payload.fileName,
  });

  if (mode === 'summary') {
    const res = await fetch('/api/ai/summarize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        title: payload.title,
        courseCode: payload.courseCode,
        contentText: preparedPayload.contentText,
        fileDataUrl: preparedPayload.fileDataUrl,
        fileMimeType: preparedPayload.fileMimeType,
        fileName: preparedPayload.fileName,
        attachmentImages: preparedPayload.attachmentImages,
        focusMode: payload.focusMode || 'standard',
      }),
    });
    const data = await parseAiResponse<{ summary?: string }>(res, 'Summarization failed.');
    if (!data.summary) throw new Error('AI returned an empty summary.');
    return { mode: 'summary', summary: data.summary };
  }

  if (mode === 'solve') {
    const res = await fetch('/api/ai/solve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        title: payload.title,
        courseCode: payload.courseCode,
        contentText: preparedPayload.contentText,
        fileDataUrl: preparedPayload.fileDataUrl,
        fileMimeType: preparedPayload.fileMimeType,
        fileName: preparedPayload.fileName,
        attachmentImages: preparedPayload.attachmentImages,
        specificQuestion: payload.specificQuestion || '',
        solveStyle: payload.solveStyle || 'step-by-step',
      }),
    });
    const data = await parseAiResponse<{ solution?: string }>(res, 'Question solving failed.');
    if (!data.solution) throw new Error('AI returned an empty solution.');
    return { mode: 'solve', solution: data.solution };
  }

  if (mode === 'quiz') {
    const targetCount = Math.min(50, Math.max(3, Number(payload.questionCount) || 10));
    const collected: GeneratedQuizQuestion[] = [];
    const seenStems = new Set<string>();
    let resolvedQuizTitle = payload.title || 'Practice Quiz';
    let lastChunkError: unknown = null;

    const addUniqueQuestions = (incoming: GeneratedQuizQuestion[]) => {
      for (const q of incoming) {
        if (!q || !q.question || !Array.isArray(q.options) || q.options.length < 2) continue;
        const stemKey = q.question.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!stemKey || seenStems.has(stemKey)) continue;
        seenStems.add(stemKey);
        collected.push(q);
        if (collected.length >= targetCount) break;
      }
    };

    const fetchQuizChunk = async (chunkCount: number, focusOffset: number) => {
      const res = await fetch('/api/ai/quiz', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          title: payload.title,
          courseCode: payload.courseCode,
          contentText: preparedPayload.contentText,
          fileDataUrl: preparedPayload.fileDataUrl,
          fileMimeType: preparedPayload.fileMimeType,
          fileName: preparedPayload.fileName,
          attachmentImages: preparedPayload.attachmentImages,
          questionCount: chunkCount,
          difficulty: payload.difficulty || 'Exam Standard',
          excludeQuestions: collected.map((q) => q.question.slice(0, 120)).slice(-70),
          batchFocusOffset: focusOffset,
        }),
      });
      const data = await parseAiResponse<{
        quizTitle?: string;
        questions?: GeneratedQuizQuestion[];
      }>(res, 'Quiz generation failed.');
      if (data.quizTitle && (!resolvedQuizTitle || resolvedQuizTitle === (payload.title || 'Practice Quiz'))) {
        resolvedQuizTitle = data.quizTitle;
      }
      return Array.isArray(data.questions) ? data.questions : [];
    };

    if (targetCount <= 14) {
      const chunkQuestions = await fetchQuizChunk(targetCount, 0);
      addUniqueQuestions(chunkQuestions);
    } else {
      // Request in reliable <=12-question chunks across up to 6 rounds so every 20/30/40/50-question quiz reaches full count without hitting Vercel's 60s limit
      let round = 0;
      while (collected.length < targetCount && round < 6) {
        if (signal.aborted) break;
        const remaining = targetCount - collected.length;
        if (round === 0 && remaining >= 24) {
          const [r1, r2] = await Promise.allSettled([
            fetchQuizChunk(12, 0),
            fetchQuizChunk(12, 1),
          ]);
          if (r1.status === 'fulfilled') addUniqueQuestions(r1.value);
          else lastChunkError = r1.reason;
          if (r2.status === 'fulfilled') addUniqueQuestions(r2.value);
          else lastChunkError = r2.reason;
          round += 2;
          continue;
        }

        const nextSize = Math.min(13, remaining + (remaining > 4 ? 1 : 0));
        try {
          const chunkQuestions = await fetchQuizChunk(nextSize, round);
          addUniqueQuestions(chunkQuestions);
          if (chunkQuestions.length === 0 && collected.length === 0) break;
        } catch (chunkErr) {
          lastChunkError = chunkErr;
          if (collected.length === 0) throw chunkErr;
        }
        round += 1;
      }
    }

    if (collected.length === 0) {
      if (lastChunkError) throw lastChunkError;
      throw new Error(
        'Could not build quiz questions from this input. Try adding more detailed notes.'
      );
    }

    return {
      mode: 'quiz',
      quizTitle: resolvedQuizTitle || payload.title || 'Practice Quiz',
      questions: collected.slice(0, targetCount),
    };
  }

  const res = await fetch('/api/ai/flashcards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      title: payload.title,
      courseCode: payload.courseCode,
      contentText: preparedPayload.contentText,
      fileDataUrl: preparedPayload.fileDataUrl,
      fileMimeType: preparedPayload.fileMimeType,
      fileName: preparedPayload.fileName,
      attachmentImages: preparedPayload.attachmentImages,
      cardCount: payload.cardCount || 8,
    }),
  });
  const data = await parseAiResponse<{ cards?: GeneratedFlashcard[] }>(
    res,
    'Flashcards generation failed.'
  );
  if (!data.cards || data.cards.length === 0) {
    throw new Error(
      'Could not build flashcards from this input. Try adding more detailed notes.'
    );
  }
  return { mode: 'flashcards', cards: data.cards };
}

export function useAiStudioQueue({
  uid,
  onSuccess,
  onFatalError,
}: {
  uid?: string;
  onSuccess: (job: AiStudioQueueItem, result: AiStudioJobResult) => void;
  onFatalError: (job: AiStudioQueueItem, message: string) => void;
}) {
  const [queue, setQueue] = useState<AiStudioQueueItem[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  );

  const queueRef = useRef<AiStudioQueueItem[]>(queue);
  const runningJobIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const onSuccessRef = useRef(onSuccess);
  const onFatalErrorRef = useRef(onFatalError);

  onSuccessRef.current = onSuccess;
  onFatalErrorRef.current = onFatalError;

  const updateQueue = useCallback(
    (updater: (prev: AiStudioQueueItem[]) => AiStudioQueueItem[]) => {
      setQueue((prev) => {
        const next = updater(prev);
        queueRef.current = next;
        persistQueue(uid, next);
        return next;
      });
    },
    [uid]
  );

  // Restore any queued items from localStorage for this user
  useEffect(() => {
    const restored = loadPersistedQueue(uid);
    queueRef.current = restored;
    setQueue(restored);
  }, [uid]);

  const pumpQueue = useCallback(async () => {
    if (runningJobIdRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const now = Date.now();
    const nextJob = queueRef.current.find(
      (item) =>
        item.status === 'waiting' && (item.nextRetryAt === null || item.nextRetryAt <= now)
    );
    if (!nextJob) return;

    runningJobIdRef.current = nextJob.id;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    updateQueue((prev) =>
      prev.map((item) =>
        item.id === nextJob.id
          ? { ...item, status: 'running', nextRetryAt: null }
          : item
      )
    );

    try {
      const result = await executeAiStudioJob(nextJob, controller.signal);
      // Only apply result if job was not manually cancelled while running
      const stillPresent = queueRef.current.some((item) => item.id === nextJob.id);
      if (stillPresent) {
        updateQueue((prev) => prev.filter((item) => item.id !== nextJob.id));
        onSuccessRef.current(nextJob, result);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const stillPresent = queueRef.current.some((item) => item.id === nextJob.id);
      if (!stillPresent) return;

      const classified = classifyAiError(err);
      if (!classified.retryable) {
        updateQueue((prev) => prev.filter((item) => item.id !== nextJob.id));
        onFatalErrorRef.current(nextJob, classified.message);
      } else if (classified.reason === 'offline') {
        updateQueue((prev) =>
          prev.map((item) =>
            item.id === nextJob.id
              ? {
                  ...item,
                  status: 'paused_offline',
                  nextRetryAt: null,
                  lastError: classified.message,
                  lastReason: classified.reason,
                }
              : item
          )
        );
      } else if (nextJob.attempt < nextJob.maxAttempts) {
        const delayMs = computeBackoffMs(nextJob.attempt, classified.retryAfterMs);
        updateQueue((prev) =>
          prev.map((item) =>
            item.id === nextJob.id
              ? {
                  ...item,
                  status: 'waiting',
                  attempt: item.attempt + 1,
                  nextRetryAt: Date.now() + delayMs,
                  lastError: classified.message,
                  lastReason: classified.reason,
                }
              : item
          )
        );
      } else {
        updateQueue((prev) =>
          prev.map((item) =>
            item.id === nextJob.id
              ? {
                  ...item,
                  status: 'paused_limit',
                  nextRetryAt: null,
                  lastError: classified.message,
                  lastReason: classified.reason,
                }
              : item
          )
        );
      }
    } finally {
      if (runningJobIdRef.current === nextJob.id) {
        runningJobIdRef.current = null;
        abortControllerRef.current = null;
      }
    }
  }, [updateQueue]);

  // 1-second timer to update countdowns and dispatch due queued jobs
  useEffect(() => {
    const hasPending = queue.some((item) => item.status === 'waiting');
    if (!hasPending) return;

    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      const due = queueRef.current.some(
        (item) =>
          item.status === 'waiting' && (item.nextRetryAt === null || item.nextRetryAt <= now)
      );
      if (due) {
        void pumpQueue();
      }
    }, 500);

    return () => window.clearInterval(timer);
  }, [queue, pumpQueue]);

  // Trigger pump immediately whenever queue adds an immediately-due item
  useEffect(() => {
    const now = Date.now();
    const due = queue.some(
      (item) =>
        item.status === 'waiting' && (item.nextRetryAt === null || item.nextRetryAt <= now)
    );
    if (due) {
      void pumpQueue();
    }
  }, [queue, pumpQueue]);

  // Automatically resume offline or waiting requests when connection/tab returns
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setNowMs(Date.now());
      updateQueue((prev) =>
        prev.map((item) =>
          item.status === 'paused_offline' || item.status === 'paused_limit'
            ? {
                ...item,
                status: 'waiting',
                attempt: item.status === 'paused_limit' ? 1 : item.attempt,
                nextRetryAt: Date.now(),
              }
            : item.status === 'waiting'
            ? { ...item, nextRetryAt: Date.now() }
            : item
        )
      );
    };

    const handleOffline = () => {
      setIsOnline(false);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void pumpQueue();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [updateQueue, pumpQueue]);

  // Abort in-flight request only on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const enqueue = useCallback(
    (mode: AiStudioMode, payload: AiStudioJobPayload) => {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const newJob: AiStudioQueueItem = {
        id: `${mode}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        mode,
        label: payload.title.trim() || payload.courseCode.trim() || 'Study Notes',
        courseCode: payload.courseCode.trim(),
        payload,
        status: offline ? 'paused_offline' : 'waiting',
        attempt: 1,
        maxAttempts: MAX_AUTO_ATTEMPTS,
        nextRetryAt: offline ? null : Date.now(),
        lastError: offline
          ? 'You are offline. Queued to run automatically once your connection returns.'
          : null,
        lastReason: offline ? 'offline' : undefined,
        createdAt: Date.now(),
      };

      updateQueue((prev) => {
        // Keep running job untouched; replace any pending waiting/paused job for the same mode
        const filtered = prev.filter(
          (item) => item.mode !== mode || item.status === 'running'
        );
        return [...filtered, newJob];
      });
      setNowMs(Date.now());
    },
    [updateQueue]
  );

  const retryNow = useCallback(
    (jobId: string) => {
      setNowMs(Date.now());
      updateQueue((prev) =>
        prev.map((item) =>
          item.id === jobId
            ? {
                ...item,
                status: 'waiting',
                attempt: item.status === 'paused_limit' ? 1 : item.attempt,
                nextRetryAt: Date.now(),
              }
            : item
        )
      );
    },
    [updateQueue]
  );

  const cancelJob = useCallback(
    (jobId: string) => {
      if (runningJobIdRef.current === jobId) {
        abortControllerRef.current?.abort();
        runningJobIdRef.current = null;
        abortControllerRef.current = null;
      }
      updateQueue((prev) => prev.filter((item) => item.id !== jobId));
    },
    [updateQueue]
  );

  const clearQueuedNonRunning = useCallback(() => {
    updateQueue((prev) => prev.filter((item) => item.status === 'running'));
  }, [updateQueue]);

  return {
    queue,
    nowMs,
    isOnline,
    enqueue,
    retryNow,
    cancelJob,
    clearQueuedNonRunning,
  };
}
