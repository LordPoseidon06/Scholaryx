import React, { useEffect, useRef, useState } from 'react';
import { MessageSquare, RotateCcw, Send, Sparkles } from 'lucide-react';
import { prepareAiRequestPayload, type PreparedAiRequestPayload } from '../lib/aiPayload';
import { classifyAiError, parseAiResponse } from '../lib/utils';
import { MarkdownView } from './MarkdownView';
import { AiErrorBanner } from './MotionPrimitives';

export type AiFollowupMode =
  | 'summary'
  | 'solve'
  | 'explain'
  | 'quiz-review'
  | 'flashcards'
  | 'general';

interface FollowupMessage {
  role: 'user' | 'assistant';
  text: string;
}

interface AiFollowupChatProps {
  mode: AiFollowupMode;
  title?: string;
  courseCode?: string;
  contentText?: string;
  fileDataUrl?: string;
  fileMimeType?: string;
  fileName?: string;
  aiOutput: string;
  contextKey: string;
  heading?: string;
  subtitle?: string;
  placeholder?: string;
  quickPrompts: string[];
}

export function AiFollowupChat({
  mode,
  title,
  courseCode,
  contentText,
  fileDataUrl,
  fileMimeType,
  fileName,
  aiOutput,
  contextKey,
  heading = 'Ask AI Tutor Follow-Up',
  subtitle = 'Clarify a step, request an easier explanation, or generate another practice example grounded in this material.',
  placeholder = 'Ask a follow-up question (e.g. "Explain step 2 more simply" or "Check an edge case")...',
  quickPrompts,
}: AiFollowupChatProps) {
  const [messages, setMessages] = useState<FollowupMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFailedQuestion, setLastFailedQuestion] = useState<string | null>(null);
  const preparedCacheRef = useRef<{ signature: string; payload: PreparedAiRequestPayload } | null>(null);

  useEffect(() => {
    setMessages([]);
    setInput('');
    setError(null);
    setLastFailedQuestion(null);
    preparedCacheRef.current = null;
  }, [contextKey]);

  const sendQuestion = async (rawQuestion: string, isRetry = false) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || loading) return;

    setError(null);
    setLastFailedQuestion(null);

    const priorHistory = messages;
    const nextHistory = isRetry ? priorHistory : [...priorHistory, { role: 'user' as const, text: trimmed }];
    if (!isRetry) {
      setMessages(nextHistory);
      setInput('');
    }
    setLoading(true);

    try {
      const signature = `${contextKey}::${fileName || ''}::${fileDataUrl?.length || 0}::${contentText?.length || 0}`;
      let prepared = preparedCacheRef.current?.signature === signature
        ? preparedCacheRef.current.payload
        : null;

      if (!prepared) {
        prepared = await prepareAiRequestPayload({
          contentText: contentText || '',
          fileDataUrl: fileDataUrl || undefined,
          fileMimeType,
          fileName,
        });
        preparedCacheRef.current = { signature, payload: prepared };
      }

      const historyForServer = isRetry
        ? priorHistory.slice(0, -1).slice(-12)
        : priorHistory.slice(-12);

      const res = await fetch('/api/ai/followup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          title,
          courseCode,
          contentText: prepared.contentText,
          fileDataUrl: prepared.fileDataUrl,
          fileMimeType: prepared.fileMimeType,
          fileName: prepared.fileName,
          attachmentImages: prepared.attachmentImages,
          aiOutput,
          history: historyForServer,
          question: trimmed,
        }),
      });

      const data = await parseAiResponse<{ answer?: string }>(res, 'Follow-up request failed.');
      const answer = data.answer?.trim();
      if (!answer) {
        throw new Error('AI returned an empty follow-up answer. Please try again.');
      }

      setMessages((prev) => [...prev, { role: 'assistant', text: answer }]);
    } catch (err) {
      const classified = classifyAiError(err);
      setError(classified.message);
      setLastFailedQuestion(trimmed);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendQuestion(input);
  };

  return (
    <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50/80 p-4 dark:border-slate-800 dark:bg-slate-950/60">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-blue-700/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-400">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <div>
            <h3 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
              {heading}
            </h3>
            <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              {subtitle}
            </p>
          </div>
        </div>

        {messages.length > 0 && (
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setMessages([]);
              setError(null);
              setLastFailedQuestion(null);
            }}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RotateCcw className="h-3 w-3" />
            Reset Thread
          </button>
        )}
      </div>

      {quickPrompts.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              disabled={loading}
              onClick={() => void sendQuestion(prompt)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50/70 hover:text-blue-800 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-blue-700 dark:hover:bg-blue-950/40 dark:hover:text-blue-300"
            >
              {prompt}
            </button>
          ))}
        </div>
      )}

      {messages.length > 0 && (
        <div className="mt-4 max-h-96 space-y-3 overflow-y-auto pr-1">
          {messages.map((msg, idx) => (
            <div
              key={idx}
              className={
                msg.role === 'user'
                  ? 'ml-auto max-w-[88%] rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs leading-relaxed text-slate-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-slate-100'
                  : 'rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900'
              }
            >
              <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <MessageSquare className="h-3 w-3" />
                {msg.role === 'user' ? 'You' : 'AI Tutor'}
              </div>
              {msg.role === 'user' ? (
                <p className="whitespace-pre-wrap text-xs text-slate-800 dark:text-slate-200">
                  {msg.text}
                </p>
              ) : (
                <MarkdownView content={msg.text} />
              )}
            </div>
          ))}

          {loading && (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-[11px] font-medium text-blue-700 dark:text-blue-400">
                Thinking through your follow-up...
              </p>
              <div className="skeleton-shimmer h-3 w-5/6 rounded" />
              <div className="skeleton-shimmer h-3 w-2/3 rounded" />
            </div>
          )}
        </div>
      )}

      {messages.length === 0 && loading && (
        <div className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-blue-700 dark:text-blue-400">
            Analyzing your question against the material...
          </p>
          <div className="skeleton-shimmer h-3 w-5/6 rounded" />
          <div className="skeleton-shimmer h-3 w-2/3 rounded" />
        </div>
      )}

      {error && (
        <div className="mt-3">
          <AiErrorBanner
            message={error}
            retrying={loading}
            onRetry={lastFailedQuestion ? () => void sendQuestion(lastFailedQuestion, true) : undefined}
          />
        </div>
      )}

      <form onSubmit={handleSubmit} className="mt-3 flex gap-2">
        <input
          type="text"
          value={input}
          disabled={loading}
          onChange={(e) => setInput(e.target.value)}
          placeholder={placeholder}
          className="flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
        >
          <Send className="h-3.5 w-3.5" />
          Ask
        </button>
      </form>
    </div>
  );
}
