import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bell,
  BellOff,
  CalendarRange,
  CheckCheck,
  Clock,
  ListChecks,
  Megaphone,
  MessagesSquare,
  Settings,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { EASE_OUT_EXPO } from './MotionPrimitives';
import {
  type NotificationCategory,
  type NotificationUrgency,
  useNotifications,
} from '../context/NotificationsContext';
import type { NavSection } from '../types';

function getCategoryMeta(category: NotificationCategory, urgency: NotificationUrgency) {
  switch (category) {
    case 'task':
      return {
        Icon: ListChecks,
        iconBox:
          urgency === 'overdue'
            ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400'
            : 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400',
      };
    case 'event':
      return {
        Icon: CalendarRange,
        iconBox:
          urgency === 'now'
            ? 'bg-amber-50 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400'
            : 'bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400',
      };
    case 'message':
      return {
        Icon: MessagesSquare,
        iconBox: 'bg-teal-50 text-teal-600 dark:bg-teal-950/60 dark:text-teal-400',
      };
    case 'focus':
      return {
        Icon: Clock,
        iconBox: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400',
      };
    case 'announcement':
    default:
      return {
        Icon: Megaphone,
        iconBox: 'bg-sky-50 text-sky-600 dark:bg-sky-950/60 dark:text-sky-400',
      };
  }
}

interface NotificationBellButtonProps {
  onNavigate: (
    section: NavSection,
    opts?: { peerUid?: string | null; groupId?: string | null }
  ) => void;
}

export function NotificationBellButton({ onNavigate }: NotificationBellButtonProps) {
  const {
    reminders,
    unreadCount,
    preferences,
    permission,
    updatePreferences,
    requestBrowserPermission,
    markAsRead,
    markAllRead,
    dismissReminder,
    clearAllReminders,
    sendTestNotification,
  } = useNotifications();

  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleEnableBrowser = async () => {
    setStatusNotice(null);
    const result = await requestBrowserPermission();
    if (result === 'granted') {
      setStatusNotice('Desktop notifications enabled.');
    } else if (result === 'denied') {
      setStatusNotice('Notifications are blocked in browser settings. In-app reminders remain active.');
    } else if (result === 'unsupported') {
      setStatusNotice('Desktop popups are unsupported here. In-app alerts & sound chimes remain active.');
    }
  };

  const handleSendTest = async () => {
    setTesting(true);
    setStatusNotice(null);
    try {
      const res = await sendTestNotification();
      setStatusNotice(
        res.browserSent
          ? 'Test desktop & in-app reminder sent.'
          : res.reason || 'Test in-app reminder sent.'
      );
    } finally {
      setTesting(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setStatusNotice(null);
        }}
        aria-label={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ''}`}
        aria-expanded={open}
        className="relative inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-indigo-300 hover:bg-indigo-50/70 hover:text-indigo-700 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-indigo-700 dark:hover:bg-indigo-950/50 dark:hover:text-indigo-300"
      >
        <Bell className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
        <span className="hidden md:inline">Alerts</span>
        {unreadCount > 0 && (
          <span className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-indigo-600 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-white tabular-nums dark:bg-indigo-500">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
            role="dialog"
            aria-label="Notifications and Reminders"
            className="fixed inset-x-3 top-14 z-50 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-96 dark:border-slate-800 dark:bg-slate-900"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
              <div className="min-w-0">
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                  Study Reminders
                </h3>
                <p className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                  {unreadCount > 0 ? `${unreadCount} unread` : `${reminders.length} active`}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => updatePreferences({ soundEnabled: !preferences.soundEnabled })}
                  title={preferences.soundEnabled ? 'Mute alert chime' : 'Enable alert chime'}
                  aria-label={preferences.soundEnabled ? 'Mute alert chime' : 'Enable alert chime'}
                  className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                >
                  {preferences.soundEnabled ? (
                    <Volume2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  ) : (
                    <VolumeX className="h-3.5 w-3.5" />
                  )}
                </button>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllRead}
                    title="Mark all as read"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-indigo-600 transition-colors hover:bg-indigo-50 whitespace-nowrap dark:text-indigo-400 dark:hover:bg-indigo-950/50"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    <span>Read all</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onNavigate('profile');
                  }}
                  title="Notification preferences"
                  aria-label="Notification preferences"
                  className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Browser Alerts Status Bar */}
            <div className="border-b border-slate-200 bg-slate-50/80 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 text-[11px] leading-snug text-slate-600 dark:text-slate-300">
                  {permission === 'granted' && preferences.browserAlerts
                    ? 'Desktop & in-app alerts are active.'
                    : permission === 'denied'
                    ? 'Browser popups blocked; in-app alerts active.'
                    : permission === 'unsupported'
                    ? 'In-app alerts & sound chimes active.'
                    : 'Allow desktop notifications for exams, tasks & DMs.'}
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  {permission === 'default' && (
                    <button
                      type="button"
                      onClick={handleEnableBrowser}
                      className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap"
                    >
                      Enable
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={testing}
                    onClick={handleSendTest}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-60 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {testing ? 'Sending...' : 'Test'}
                  </button>
                </div>
              </div>
              {statusNotice && (
                <p className="mt-1.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                  {statusNotice}
                </p>
              )}
            </div>

            {/* Reminders List */}
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
              {reminders.length === 0 ? (
                <div className="px-6 py-10 text-center">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                    <BellOff className="h-5 w-5" />
                  </div>
                  <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    You&apos;re all caught up
                  </p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Upcoming study tasks, exams, classes, focus sessions, and new classmate messages will appear here.
                  </p>
                </div>
              ) : (
                reminders.map((item) => {
                  const { Icon, iconBox } = getCategoryMeta(item.category, item.urgency);
                  return (
                    <div
                      key={item.id}
                      className={`group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50 ${
                        !item.read ? 'bg-indigo-50/35 dark:bg-indigo-950/20' : ''
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          markAsRead(item.id);
                          setOpen(false);
                          onNavigate(item.navSection, {
                            peerUid: item.peerUid ?? null,
                            groupId: item.groupId ?? null,
                          });
                        }}
                        className="flex min-w-0 flex-1 items-start gap-3 text-left"
                      >
                        <span
                          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${iconBox}`}
                        >
                          <Icon className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <p
                              className={`text-xs leading-snug ${
                                !item.read
                                  ? 'font-bold text-slate-900 dark:text-slate-100'
                                  : 'font-semibold text-slate-800 dark:text-slate-200'
                              }`}
                            >
                              {item.title}
                            </p>
                          </div>
                          {item.detail && (
                            <p className="mt-0.5 line-clamp-2 text-xs text-slate-600 dark:text-slate-300">
                              {item.detail}
                            </p>
                          )}
                          {item.meta && (
                            <p className="mt-1 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {item.meta}
                            </p>
                          )}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => dismissReminder(item.id)}
                        title="Dismiss reminder"
                        aria-label="Dismiss reminder"
                        className="mt-0.5 rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer */}
            {reminders.length > 0 && (
              <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5 text-[11px] dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onNavigate('profile');
                  }}
                  className="font-medium text-slate-600 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400"
                >
                  Reminder Settings
                </button>
                <button
                  type="button"
                  onClick={clearAllReminders}
                  className="font-medium text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400"
                >
                  Clear all
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

interface NotificationToastStackProps {
  onNavigate: (
    section: NavSection,
    opts?: { peerUid?: string | null; groupId?: string | null }
  ) => void;
}

export function NotificationToastStack({ onNavigate }: NotificationToastStackProps) {
  const { toasts, dismissToast, markAsRead } = useNotifications();

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 top-14 z-50 flex flex-col gap-2 sm:inset-x-auto sm:top-auto sm:bottom-5 sm:right-5 sm:w-96"
    >
      <AnimatePresence>
        {toasts.map((toast) => {
          const { Icon, iconBox } = getCategoryMeta(toast.category, toast.urgency);
          return (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0, y: 12, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.97 }}
              transition={{ duration: 0.18, ease: EASE_OUT_EXPO }}
              className="pointer-events-auto flex items-start gap-3 rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 shadow-lg backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
            >
              <span
                className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${iconBox}`}
              >
                <Icon className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold leading-snug text-slate-900 dark:text-slate-100">
                  {toast.title}
                </p>
                {toast.detail && (
                  <p className="mt-0.5 line-clamp-2 text-xs text-slate-600 dark:text-slate-300">
                    {toast.detail}
                  </p>
                )}
                <div className="mt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      if (toast.reminderId) {
                        markAsRead(toast.reminderId);
                      }
                      dismissToast(toast.id);
                      onNavigate(toast.navSection, {
                        peerUid: toast.peerUid ?? null,
                        groupId: toast.groupId ?? null,
                      });
                    }}
                    className="text-[11px] font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    onClick={() => dismissToast(toast.id)}
                    className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                aria-label="Close notification"
                className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
