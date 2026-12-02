import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from './AuthContext';
import { db, handleSnapshotError, OperationType } from '../lib/firebase';
import {
  formatReadableDate,
  getConversationId,
  getDaysUntil,
  getTimestampMillis,
  getTodayIsoDate,
} from '../lib/utils';
import type { CalendarEvent, Conversation, NavSection, StudyGroup, StudyTask } from '../types';

export type NotificationCategory = 'task' | 'event' | 'message' | 'focus' | 'announcement';
export type NotificationUrgency = 'overdue' | 'now' | 'soon' | 'info';
export type BrowserNotificationPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export interface NotificationPreferences {
  browserAlerts: boolean;
  soundEnabled: boolean;
  tasksEnabled: boolean;
  eventsEnabled: boolean;
  messagesEnabled: boolean;
  focusEnabled: boolean;
  announcementsEnabled: boolean;
  eventMinutesBefore: 15 | 30 | 60;
  leadDays: 1 | 2 | 3;
}

export interface ReminderItem {
  id: string;
  category: NotificationCategory;
  urgency: NotificationUrgency;
  title: string;
  detail: string;
  meta: string;
  navSection: NavSection;
  peerUid?: string;
  groupId?: string;
  createdAtMs: number;
  read: boolean;
}

export interface InAppToast {
  id: string;
  reminderId?: string;
  category: NotificationCategory;
  urgency: NotificationUrgency;
  title: string;
  detail: string;
  navSection: NavSection;
  peerUid?: string;
  groupId?: string;
  createdAtMs: number;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  browserAlerts: true,
  soundEnabled: true,
  tasksEnabled: true,
  eventsEnabled: true,
  messagesEnabled: true,
  focusEnabled: true,
  announcementsEnabled: true,
  eventMinutesBefore: 30,
  leadDays: 2,
};

const STORAGE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const URGENCY_RANK: Record<NotificationUrgency, number> = {
  overdue: 0,
  now: 1,
  soon: 2,
  info: 3,
};

function readStorageJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as T;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function pruneTimestampMap(map: Record<string, number>, maxAgeMs = STORAGE_TTL_MS): Record<string, number> {
  const cutoff = Date.now() - maxAgeMs;
  const next: Record<string, number> = {};
  for (const [k, ts] of Object.entries(map)) {
    if (typeof ts === 'number' && ts >= cutoff) {
      next[k] = ts;
    }
  }
  return next;
}

function getResolvedTimestampMillis(ts: unknown): number {
  if (!ts) return 0;
  if (
    typeof ts === 'object' &&
    ts !== null &&
    'toMillis' in ts &&
    typeof (ts as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (
    typeof ts === 'object' &&
    ts !== null &&
    'toDate' in ts &&
    typeof (ts as { toDate: () => Date }).toDate === 'function'
  ) {
    return (ts as { toDate: () => Date }).toDate().getTime();
  }
  return 0;
}

function getBrowserPermissionState(): BrowserNotificationPermission {
  try {
    if (typeof window === 'undefined' || !('Notification' in window) || !window.Notification) {
      return 'unsupported';
    }
    const p = window.Notification.permission;
    if (p === 'granted' || p === 'denied' || p === 'default') return p;
    return 'default';
  } catch {
    return 'unsupported';
  }
}

function parseEventDateTime(dateStr: string, timeStr?: string): Date | null {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  if (!timeStr) return null;

  const trimmed = timeStr.trim();
  const match24 = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  let hours: number | null = null;
  let minutes: number | null = null;

  if (match24) {
    hours = Number(match24[1]);
    minutes = Number(match24[2]);
  } else {
    const match12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (match12) {
      hours = Number(match12[1]);
      minutes = Number(match12[2]);
      const meridiem = match12[3].toUpperCase();
      if (meridiem === 'PM' && hours < 12) hours += 12;
      if (meridiem === 'AM' && hours === 12) hours = 0;
    }
  }

  if (
    hours === null ||
    minutes === null ||
    Number.isNaN(hours) ||
    Number.isNaN(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return null;
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d, hours, minutes, 0, 0);
}

function playNotificationChime(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const playNote = (freq: number, startOffset: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.075, now + startOffset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration);
    };

    playNote(783.99, 0, 0.18); // G5
    playNote(987.77, 0.11, 0.28); // B5

    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 600);
  } catch {
    // Ignore Web Audio restrictions when user hasn't interacted yet
  }
}

interface NotificationsContextValue {
  reminders: ReminderItem[];
  unreadCount: number;
  unreadMessageCount: number;
  toasts: InAppToast[];
  preferences: NotificationPreferences;
  permission: BrowserNotificationPermission;
  updatePreferences: (patch: Partial<NotificationPreferences>) => void;
  requestBrowserPermission: () => Promise<BrowserNotificationPermission>;
  markAsRead: (id: string) => void;
  markAllRead: () => void;
  dismissReminder: (id: string) => void;
  clearAllReminders: () => void;
  dismissToast: (toastId: string) => void;
  notifyFocusComplete: (courseCode: string, minutes: number) => void;
  sendTestNotification: () => Promise<{ browserSent: boolean; reason?: string }>;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

interface NotificationsProviderProps {
  children: React.ReactNode;
  activeSection: NavSection;
  activePeerUid: string | null;
  activeGroupId?: string | null;
  activeGroupChatOpen?: boolean;
  onNavigateRequest?: (
    section: NavSection,
    opts?: { peerUid?: string | null; groupId?: string | null }
  ) => void;
}

export function NotificationsProvider({
  children,
  activeSection,
  activePeerUid,
  activeGroupId = null,
  activeGroupChatOpen = true,
  onNavigateRequest,
}: NotificationsProviderProps) {
  const { user, isAdmin, blockedRecord, platformConfig } = useAuth();
  const uid = user?.uid || null;
  const canListen = Boolean(user && user.emailVerified && (!blockedRecord || isAdmin));

  const [preferences, setPreferences] = useState<NotificationPreferences>(DEFAULT_PREFERENCES);
  const [dismissedMap, setDismissedMap] = useState<Record<string, number>>({});
  const [readMap, setReadMap] = useState<Record<string, number>>({});
  const [firedMap, setFiredMap] = useState<Record<string, number>>({});
  const [seenMsgMap, setSeenMsgMap] = useState<Record<string, number>>({});
  const [permission, setPermission] = useState<BrowserNotificationPermission>(getBrowserPermissionState);

  const [tasks, setTasks] = useState<StudyTask[]>([]);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [studyGroups, setStudyGroups] = useState<StudyGroup[]>([]);
  const [ephemeralReminders, setEphemeralReminders] = useState<ReminderItem[]>([]);
  const [toasts, setToasts] = useState<InAppToast[]>([]);
  const [clockTick, setClockTick] = useState(() => Date.now());

  const activeSectionRef = useRef(activeSection);
  const activePeerUidRef = useRef(activePeerUid);
  const activeGroupIdRef = useRef(activeGroupId);
  const activeGroupChatOpenRef = useRef(activeGroupChatOpen);
  const onNavigateRef = useRef(onNavigateRequest);
  const preferencesRef = useRef(preferences);
  const seenConvSnapRef = useRef<Record<string, { updatedMs: number; lastMessage: string }> | null>(null);
  const seenGroupSnapRef = useRef<Record<string, { updatedMs: number; lastMessage: string }> | null>(null);
  const lastChimeMsRef = useRef(0);

  useEffect(() => {
    activeSectionRef.current = activeSection;
    activePeerUidRef.current = activePeerUid;
    activeGroupIdRef.current = activeGroupId;
    activeGroupChatOpenRef.current = activeGroupChatOpen;
  }, [activeSection, activePeerUid, activeGroupId, activeGroupChatOpen]);

  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);

  useEffect(() => {
    onNavigateRef.current = onNavigateRequest;
  }, [onNavigateRequest]);

  // Load persisted notification settings & read/dismissed state per user
  useEffect(() => {
    seenConvSnapRef.current = null;
    seenGroupSnapRef.current = null;
    setEphemeralReminders([]);
    setToasts([]);

    if (!uid) {
      setPreferences(DEFAULT_PREFERENCES);
      setDismissedMap({});
      setReadMap({});
      setFiredMap({});
      setSeenMsgMap({});
      return;
    }

    const storedPrefs = readStorageJson<Partial<NotificationPreferences>>(
      `scholaryx_notif_prefs_${uid}`,
      {}
    );
    setPreferences({
      ...DEFAULT_PREFERENCES,
      ...storedPrefs,
      eventMinutesBefore:
        storedPrefs.eventMinutesBefore === 15 ||
        storedPrefs.eventMinutesBefore === 30 ||
        storedPrefs.eventMinutesBefore === 60
          ? storedPrefs.eventMinutesBefore
          : DEFAULT_PREFERENCES.eventMinutesBefore,
      leadDays:
        storedPrefs.leadDays === 1 || storedPrefs.leadDays === 2 || storedPrefs.leadDays === 3
          ? storedPrefs.leadDays
          : DEFAULT_PREFERENCES.leadDays,
    });

    setDismissedMap(
      pruneTimestampMap(readStorageJson<Record<string, number>>(`scholaryx_notif_dismissed_${uid}`, {}))
    );
    setReadMap(
      pruneTimestampMap(readStorageJson<Record<string, number>>(`scholaryx_notif_read_${uid}`, {}))
    );
    setFiredMap(
      pruneTimestampMap(readStorageJson<Record<string, number>>(`scholaryx_notif_fired_${uid}`, {}))
    );
    setSeenMsgMap(
      pruneTimestampMap(readStorageJson<Record<string, number>>(`scholaryx_msg_seen_${uid}`, {}))
    );
    setPermission(getBrowserPermissionState());
  }, [uid]);

  const markMsgThreadSeen = useCallback(
    (threadKey: string, timestampMs?: number) => {
      if (!uid) return;
      const seenAt = Math.max(Date.now(), timestampMs || 0);
      setSeenMsgMap((prev) => {
        if ((prev[threadKey] ?? 0) >= seenAt) return prev;
        const next = pruneTimestampMap({ ...prev, [threadKey]: seenAt });
        writeStorageJson(`scholaryx_msg_seen_${uid}`, next);
        return next;
      });
    },
    [uid]
  );

  // Automatically clear DM or Study Group unread alerts when the user opens that chat
  useEffect(() => {
    if (!uid) return;
    if (activeSection === 'peers' && activePeerUid) {
      const convId = getConversationId(uid, activePeerUid);
      const conv = conversations.find((c) => c.id === convId);
      const updatedMs = conv ? getResolvedTimestampMillis(conv.updatedAt) : 0;
      markMsgThreadSeen(`dm:${convId}`, updatedMs);
      setEphemeralReminders((prev) =>
        prev.filter((r) => !(r.navSection === 'peers' && r.peerUid === activePeerUid))
      );
    }
  }, [uid, activeSection, activePeerUid, conversations, markMsgThreadSeen]);

  useEffect(() => {
    if (!uid) return;
    if (activeSection === 'study-groups' && activeGroupId && activeGroupChatOpen) {
      const group = studyGroups.find((g) => g.id === activeGroupId);
      const updatedMs = group ? getResolvedTimestampMillis(group.updatedAt) : 0;
      markMsgThreadSeen(`group:${activeGroupId}`, updatedMs);
      setEphemeralReminders((prev) =>
        prev.filter((r) => !(r.navSection === 'study-groups' && r.groupId === activeGroupId))
      );
    }
  }, [uid, activeSection, activeGroupId, activeGroupChatOpen, studyGroups, markMsgThreadSeen]);

  // Sync browser notification permission when window regains focus
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncPermission = () => setPermission(getBrowserPermissionState());
    window.addEventListener('focus', syncPermission);
    document.addEventListener('visibilitychange', syncPermission);
    return () => {
      window.removeEventListener('focus', syncPermission);
      document.removeEventListener('visibilitychange', syncPermission);
    };
  }, []);

  // Minute-level clock tick to detect upcoming scheduled activities/events
  useEffect(() => {
    const interval = window.setInterval(() => {
      setClockTick(Date.now());
    }, 30_000);
    return () => window.clearInterval(interval);
  }, []);

  const updatePreferences = useCallback(
    (patch: Partial<NotificationPreferences>) => {
      setPreferences((prev) => {
        const next = { ...prev, ...patch };
        if (uid) {
          writeStorageJson(`scholaryx_notif_prefs_${uid}`, next);
        }
        return next;
      });
    },
    [uid]
  );

  const requestBrowserPermission = useCallback(async (): Promise<BrowserNotificationPermission> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setPermission('unsupported');
      return 'unsupported';
    }
    try {
      const result = await window.Notification.requestPermission();
      const mapped: BrowserNotificationPermission =
        result === 'granted' || result === 'denied' ? result : 'default';
      setPermission(mapped);
      if (mapped === 'granted') {
        updatePreferences({ browserAlerts: true });
      }
      return mapped;
    } catch {
      const current = getBrowserPermissionState();
      setPermission(current);
      return current;
    }
  }, [updatePreferences]);

  const dismissToast = useCallback((toastId: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== toastId));
  }, []);

  const enqueueToast = useCallback((toast: Omit<InAppToast, 'id' | 'createdAtMs'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const nextToast: InAppToast = {
      ...toast,
      id,
      createdAtMs: Date.now(),
    };
    setToasts((prev) => [nextToast, ...prev].slice(0, 3));
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 8500);
  }, []);

  const dispatchExternalAlert = useCallback(
    (payload: {
      title: string;
      body: string;
      tag: string;
      navSection: NavSection;
      peerUid?: string;
      groupId?: string;
      category: NotificationCategory;
      urgency: NotificationUrgency;
      reminderId?: string;
    }) => {
      const currentPrefs = preferencesRef.current;

      enqueueToast({
        reminderId: payload.reminderId,
        category: payload.category,
        urgency: payload.urgency,
        title: payload.title,
        detail: payload.body,
        navSection: payload.navSection,
        peerUid: payload.peerUid,
        groupId: payload.groupId,
      });

      if (currentPrefs.soundEnabled && Date.now() - lastChimeMsRef.current > 2500) {
        lastChimeMsRef.current = Date.now();
        playNotificationChime();
      }

      if (
        currentPrefs.browserAlerts &&
        typeof window !== 'undefined' &&
        'Notification' in window &&
        window.Notification.permission === 'granted'
      ) {
        try {
          const notif = new window.Notification(payload.title, {
            body: payload.body,
            tag: payload.tag,
          });
          notif.onclick = () => {
            try {
              window.focus();
            } catch {
              // Ignore
            }
            if (onNavigateRef.current) {
              onNavigateRef.current(payload.navSection, {
                peerUid: payload.peerUid ?? null,
                groupId: payload.groupId ?? null,
              });
            }
            notif.close();
          };
        } catch {
          // Embedded browser frames may block Notification constructor
        }
      }
    },
    [enqueueToast]
  );

  // Real-time listeners matching existing workspace queries to minimize extra Firestore reads
  useEffect(() => {
    if (!uid || !canListen) {
      setTasks([]);
      setEvents([]);
      setConversations([]);
      setStudyGroups([]);
      return;
    }

    const unsubTasks = onSnapshot(
      query(collection(db, 'users', uid, 'tasks'), where('ownerId', '==', uid)),
      (snap) => {
        const docs = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as StudyTask))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
        setTasks(docs);
      },
      (err) => handleSnapshotError(err, OperationType.LIST, `users/${uid}/tasks`)
    );

    const unsubEvents = onSnapshot(
      query(collection(db, 'users', uid, 'events'), where('ownerId', '==', uid)),
      (snap) => {
        const docs = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as CalendarEvent))
          .sort((a, b) => a.date.localeCompare(b.date));
        setEvents(docs);
      },
      (err) => handleSnapshotError(err, OperationType.LIST, `users/${uid}/events`)
    );

    const unsubConversations = onSnapshot(
      query(collection(db, 'conversations'), where('participantIds', 'array-contains', uid)),
      (snap) => {
        const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Conversation));
        setConversations(docs);

        if (seenConvSnapRef.current === null) {
          const initialMap: Record<string, { updatedMs: number; lastMessage: string }> = {};
          for (const conv of docs) {
            initialMap[conv.id] = {
              updatedMs: getResolvedTimestampMillis(conv.updatedAt),
              lastMessage: conv.lastMessage || '',
            };
          }
          seenConvSnapRef.current = initialMap;
          return;
        }

        const prevMap = seenConvSnapRef.current;
        const nextMap: Record<string, { updatedMs: number; lastMessage: string }> = { ...prevMap };

        for (const conv of docs) {
          const updatedMs = getResolvedTimestampMillis(conv.updatedAt);
          const prev = prevMap[conv.id];
          const prevMs = prev?.updatedMs ?? 0;
          const prevText = prev?.lastMessage ?? '';
          const msgText = conv.lastMessage || '';

          nextMap[conv.id] = {
            updatedMs: Math.max(prevMs, updatedMs),
            lastMessage: msgText,
          };

          const hasUpdate = Boolean(msgText) && (updatedMs > prevMs || (msgText !== prevText && !prev));
          if (!hasUpdate) continue;

          // Never alert for messages the signed-in user just sent
          if (conv.lastSenderId && conv.lastSenderId === uid) continue;

          const peerIdx = conv.participantIds.findIndex((id) => id !== uid);
          const peerUid = peerIdx >= 0 ? conv.participantIds[peerIdx] : '';
          const peerName =
            conv.lastSenderName ||
            (peerIdx >= 0 && conv.participantNames[peerIdx]) ||
            conv.participantNames.find((n) => n) ||
            'Classmate';

          const isActivelyViewingThread =
            activeSectionRef.current === 'peers' &&
            Boolean(peerUid) &&
            activePeerUidRef.current === peerUid &&
            (typeof document === 'undefined' || document.visibilityState === 'visible');

          if (!isActivelyViewingThread && preferencesRef.current.messagesEnabled) {
            const reminderId = `dm-${conv.id}`;
            if (!conv.lastSenderId) {
              // Legacy conversation fallback when lastSenderId isn't stored yet
              const fallbackId = `dm-live-${conv.id}-${updatedMs || Date.now()}`;
              const item: ReminderItem = {
                id: fallbackId,
                category: 'message',
                urgency: 'now',
                title: `New message from ${peerName}`,
                detail: msgText,
                meta: 'Direct Message · Just now',
                navSection: 'peers',
                peerUid: peerUid || undefined,
                createdAtMs: updatedMs || Date.now(),
                read: false,
              };
              setEphemeralReminders((curr) => [item, ...curr.filter((r) => r.id !== fallbackId)].slice(0, 15));
            }
            dispatchExternalAlert({
              title: `Message from ${peerName}`,
              body: msgText,
              tag: `scholaryx-dm-${conv.id}`,
              navSection: 'peers',
              peerUid: peerUid || undefined,
              category: 'message',
              urgency: 'now',
              reminderId,
            });
          }
        }

        seenConvSnapRef.current = nextMap;
      },
      (err) => handleSnapshotError(err, OperationType.LIST, 'conversations')
    );

    const unsubGroups = onSnapshot(
      query(collection(db, 'studyGroups'), where('memberIds', 'array-contains', uid)),
      (snap) => {
        const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as StudyGroup));
        setStudyGroups(docs);

        if (seenGroupSnapRef.current === null) {
          const initialMap: Record<string, { updatedMs: number; lastMessage: string }> = {};
          for (const g of docs) {
            initialMap[g.id] = {
              updatedMs: getResolvedTimestampMillis(g.updatedAt),
              lastMessage: g.lastMessage || '',
            };
          }
          seenGroupSnapRef.current = initialMap;
          return;
        }

        const prevMap = seenGroupSnapRef.current;
        const nextMap: Record<string, { updatedMs: number; lastMessage: string }> = { ...prevMap };

        for (const group of docs) {
          const updatedMs = getResolvedTimestampMillis(group.updatedAt);
          const prev = prevMap[group.id];
          const prevMs = prev?.updatedMs ?? 0;
          const prevText = prev?.lastMessage ?? '';
          const msgText = group.lastMessage || '';

          nextMap[group.id] = {
            updatedMs: Math.max(prevMs, updatedMs),
            lastMessage: msgText,
          };

          const hasUpdate = Boolean(msgText) && (updatedMs > prevMs || (msgText !== prevText && msgText !== ''));
          if (!hasUpdate) continue;
          if (!group.lastSenderId || group.lastSenderId === uid) continue;

          const isActivelyViewingGroupChat =
            activeSectionRef.current === 'study-groups' &&
            activeGroupIdRef.current === group.id &&
            activeGroupChatOpenRef.current &&
            (typeof document === 'undefined' || document.visibilityState === 'visible');

          if (!isActivelyViewingGroupChat && preferencesRef.current.messagesEnabled) {
            const senderLabel = group.lastSenderName || 'Group member';
            dispatchExternalAlert({
              title: `${group.courseCode} · ${group.name}`,
              body: `${senderLabel}: ${msgText}`,
              tag: `scholaryx-group-${group.id}`,
              navSection: 'study-groups',
              groupId: group.id,
              category: 'message',
              urgency: 'now',
              reminderId: `group-${group.id}`,
            });
          }
        }

        seenGroupSnapRef.current = nextMap;
      },
      (err) => handleSnapshotError(err, OperationType.LIST, 'studyGroups')
    );

    return () => {
      unsubTasks();
      unsubEvents();
      unsubConversations();
      unsubGroups();
    };
  }, [uid, canListen, dispatchExternalAlert]);

  // Compute task, calendar activity, unread message, and announcement reminders
  const computedScheduled = useMemo(() => {
    if (!uid || !canListen) {
      return { items: [] as ReminderItem[], alertCandidates: [] as Array<{ fireKey: string; item: ReminderItem }> };
    }

    const now = new Date(clockTick);
    const todayIso = getTodayIsoDate();
    const items: ReminderItem[] = [];
    const alertCandidates: Array<{ fireKey: string; item: ReminderItem }> = [];

    // 1. Unread Direct Messages (persist across refreshes until user opens thread or dismisses)
    if (preferences.messagesEnabled) {
      for (const conv of conversations) {
        if (!conv.lastMessage || !conv.lastSenderId || conv.lastSenderId === uid) continue;
        const convUpdatedMs = getResolvedTimestampMillis(conv.updatedAt);
        const seenAt = seenMsgMap[`dm:${conv.id}`] ?? 0;
        if (convUpdatedMs > 0 && convUpdatedMs <= seenAt) continue;

        const peerIdx = conv.participantIds.findIndex((id) => id !== uid);
        const peerUid = peerIdx >= 0 ? conv.participantIds[peerIdx] : '';
        const peerName =
          conv.lastSenderName ||
          (peerIdx >= 0 && conv.participantNames[peerIdx]) ||
          'Classmate';

        const isViewingNow =
          activeSection === 'peers' && Boolean(peerUid) && activePeerUid === peerUid;
        if (isViewingNow) continue;

        const id = `dm-${conv.id}`;
        items.push({
          id,
          category: 'message',
          urgency: 'now',
          title: `Message from ${peerName}`,
          detail: conv.lastMessage,
          meta: 'Direct Message · Unread',
          navSection: 'peers',
          peerUid: peerUid || undefined,
          createdAtMs: convUpdatedMs || clockTick,
          read: Boolean(readMap[id] && readMap[id] >= convUpdatedMs),
        });
      }

      // 1b. Unread Study Group Messages
      for (const group of studyGroups) {
        if (!group.lastMessage || !group.lastSenderId || group.lastSenderId === uid) continue;
        const groupUpdatedMs = getResolvedTimestampMillis(group.updatedAt);
        const seenAt = seenMsgMap[`group:${group.id}`] ?? 0;
        if (groupUpdatedMs > 0 && groupUpdatedMs <= seenAt) continue;

        const isViewingNow =
          activeSection === 'study-groups' &&
          activeGroupId === group.id &&
          activeGroupChatOpen;
        if (isViewingNow) continue;

        const id = `group-${group.id}`;
        const senderLabel = group.lastSenderName || 'Member';
        items.push({
          id,
          category: 'message',
          urgency: 'now',
          title: `${group.courseCode} · ${group.name}`,
          detail: `${senderLabel}: ${group.lastMessage}`,
          meta: 'Study Group Chat · Unread',
          navSection: 'study-groups',
          groupId: group.id,
          createdAtMs: groupUpdatedMs || clockTick,
          read: Boolean(readMap[id] && readMap[id] >= groupUpdatedMs),
        });
      }
    }

    // 2. Study Tasks
    if (preferences.tasksEnabled) {
      for (const task of tasks) {
        if (task.status === 'done' || !task.dueDate) continue;
        const days = getDaysUntil(task.dueDate);
        if (Number.isNaN(days)) continue;

        if (days < 0) {
          const overdueDays = Math.abs(days);
          const item: ReminderItem = {
            id: `task-overdue-${task.id}`,
            category: 'task',
            urgency: 'overdue',
            title: `Overdue task: ${task.title}`,
            detail: task.notes?.trim() || `Was due ${formatReadableDate(task.dueDate)}.`,
            meta: [
              task.courseCode,
              `${overdueDays} ${overdueDays === 1 ? 'day' : 'days'} overdue`,
              `${task.priority} priority`,
            ]
              .filter(Boolean)
              .join(' · '),
            navSection: 'tasks',
            createdAtMs: getTimestampMillis(task.updatedAt || task.createdAt),
            read: Boolean(readMap[`task-overdue-${task.id}`]),
          };
          items.push(item);
          alertCandidates.push({ fireKey: `task:${task.id}:overdue:${todayIso}`, item });
        } else if (days === 0) {
          const item: ReminderItem = {
            id: `task-today-${task.id}`,
            category: 'task',
            urgency: 'now',
            title: `Task due today: ${task.title}`,
            detail: task.notes?.trim() || 'Scheduled for completion today.',
            meta: [task.courseCode, 'Due today', `${task.priority} priority`]
              .filter(Boolean)
              .join(' · '),
            navSection: 'tasks',
            createdAtMs: getTimestampMillis(task.updatedAt || task.createdAt),
            read: Boolean(readMap[`task-today-${task.id}`]),
          };
          items.push(item);
          alertCandidates.push({ fireKey: `task:${task.id}:today:${todayIso}`, item });
        } else if (days <= preferences.leadDays) {
          const item: ReminderItem = {
            id: `task-soon-${task.id}`,
            category: 'task',
            urgency: 'soon',
            title: `Due in ${days === 1 ? '1 day' : `${days} days`}: ${task.title}`,
            detail: task.notes?.trim() || `Scheduled due date: ${formatReadableDate(task.dueDate)}.`,
            meta: [task.courseCode, formatReadableDate(task.dueDate), `${task.priority} priority`]
              .filter(Boolean)
              .join(' · '),
            navSection: 'tasks',
            createdAtMs: getTimestampMillis(task.updatedAt || task.createdAt),
            read: Boolean(readMap[`task-soon-${task.id}`]),
          };
          items.push(item);
          if (days === 1) {
            alertCandidates.push({ fireKey: `task:${task.id}:tomorrow:${task.dueDate}`, item });
          }
        }
      }
    }

    // 3. Calendar Activities, Exams, Assignments & Study Sessions
    if (preferences.eventsEnabled) {
      for (const ev of events) {
        if (ev.completed || !ev.date) continue;
        const days = getDaysUntil(ev.date);
        if (Number.isNaN(days)) continue;

        const eventTypeLabel =
          ev.eventType === 'study_session'
            ? 'Study Session'
            : ev.eventType.charAt(0).toUpperCase() + ev.eventType.slice(1);
        const eventDateTime = parseEventDateTime(ev.date, ev.startTime);
        const minutesUntil = eventDateTime
          ? Math.round((eventDateTime.getTime() - now.getTime()) / 60_000)
          : null;

        if (
          minutesUntil !== null &&
          minutesUntil >= -5 &&
          minutesUntil <= preferences.eventMinutesBefore
        ) {
          const timingLabel =
            minutesUntil <= 0 ? 'Starting now' : `Starts in ${minutesUntil} min`;
          const id = `event-imminent-${ev.id}-${ev.date}`;
          const item: ReminderItem = {
            id,
            category: 'event',
            urgency: 'now',
            title: `${timingLabel}: ${ev.title}`,
            detail:
              ev.description?.trim() ||
              `${eventTypeLabel}${ev.location ? ` at ${ev.location}` : ''}`,
            meta: [ev.courseCode, eventTypeLabel, ev.startTime, ev.location]
              .filter(Boolean)
              .join(' · '),
            navSection: 'calendar',
            createdAtMs: eventDateTime ? eventDateTime.getTime() : clockTick,
            read: Boolean(readMap[id]),
          };
          items.push(item);
          alertCandidates.push({
            fireKey: `event:${ev.id}:imminent:${ev.date}:${ev.startTime || ''}`,
            item,
          });
        } else if (days === 0) {
          const id = `event-today-${ev.id}`;
          const item: ReminderItem = {
            id,
            category: 'event',
            urgency: 'now',
            title: `Today: ${ev.title}`,
            detail:
              ev.description?.trim() ||
              `${eventTypeLabel} scheduled for today${ev.startTime ? ` at ${ev.startTime}` : ''}.`,
            meta: [ev.courseCode, eventTypeLabel, ev.startTime || 'Today', ev.location]
              .filter(Boolean)
              .join(' · '),
            navSection: 'calendar',
            createdAtMs: getTimestampMillis(ev.updatedAt || ev.createdAt),
            read: Boolean(readMap[id]),
          };
          items.push(item);
          alertCandidates.push({ fireKey: `event:${ev.id}:today:${todayIso}`, item });
        } else if (days > 0 && days <= preferences.leadDays) {
          const id = `event-soon-${ev.id}`;
          const item: ReminderItem = {
            id,
            category: 'event',
            urgency: 'soon',
            title: `${eventTypeLabel} in ${days === 1 ? '1 day' : `${days} days`}: ${ev.title}`,
            detail:
              ev.description?.trim() ||
              `Scheduled for ${formatReadableDate(ev.date)}${ev.startTime ? ` at ${ev.startTime}` : ''}.`,
            meta: [ev.courseCode, formatReadableDate(ev.date), ev.startTime, ev.location]
              .filter(Boolean)
              .join(' · '),
            navSection: 'calendar',
            createdAtMs: getTimestampMillis(ev.updatedAt || ev.createdAt),
            read: Boolean(readMap[id]),
          };
          items.push(item);
          if (days === 1) {
            alertCandidates.push({ fireKey: `event:${ev.id}:tomorrow:${ev.date}`, item });
          }
        }
      }
    }

    // 4. Platform Announcement
    if (
      preferences.announcementsEnabled &&
      platformConfig?.isActive &&
      (platformConfig.announcementTitle || platformConfig.announcementBody)
    ) {
      const updatedMs = getTimestampMillis(platformConfig.updatedAt);
      const id = `announcement-${updatedMs || 'active'}`;
      items.push({
        id,
        category: 'announcement',
        urgency: 'info',
        title: platformConfig.announcementTitle || 'Workspace Notice',
        detail: platformConfig.announcementBody || '',
        meta: 'Campus Announcement',
        navSection: 'overview',
        createdAtMs: updatedMs || clockTick,
        read: Boolean(readMap[id]),
      });
    }

    return { items, alertCandidates };
  }, [
    uid,
    canListen,
    clockTick,
    tasks,
    events,
    conversations,
    studyGroups,
    preferences,
    platformConfig,
    readMap,
    seenMsgMap,
    activeSection,
    activePeerUid,
    activeGroupId,
    activeGroupChatOpen,
  ]);

  // Fire live alerts once per unique fireKey for imminent events & today's critical items
  useEffect(() => {
    if (!uid || !canListen || computedScheduled.alertCandidates.length === 0) return;

    const toFire = computedScheduled.alertCandidates.filter(
      ({ fireKey, item }) => !firedMap[fireKey] && !dismissedMap[item.id]
    );

    if (toFire.length === 0) return;

    const nextFired = { ...firedMap };
    const nowMs = Date.now();
    for (const { fireKey } of toFire) {
      nextFired[fireKey] = nowMs;
    }
    const pruned = pruneTimestampMap(nextFired);
    setFiredMap(pruned);
    writeStorageJson(`scholaryx_notif_fired_${uid}`, pruned);

    const prioritized = [...toFire].sort(
      (a, b) => URGENCY_RANK[a.item.urgency] - URGENCY_RANK[b.item.urgency]
    );
    prioritized.slice(0, 2).forEach(({ item }) => {
      dispatchExternalAlert({
        title: item.title,
        body: item.meta ? `${item.meta} — ${item.detail}` : item.detail,
        tag: `scholaryx-${item.id}`,
        navSection: item.navSection,
        peerUid: item.peerUid,
        groupId: item.groupId,
        category: item.category,
        urgency: item.urgency,
        reminderId: item.id,
      });
    });
  }, [uid, canListen, computedScheduled, firedMap, dismissedMap, dispatchExternalAlert]);

  const reminders = useMemo(() => {
    const mergedMap = new Map<string, ReminderItem>();

    for (const item of computedScheduled.items) {
      const dismissedAt = dismissedMap[item.id] ?? 0;
      // If a conversation/group received a newer message after being dismissed, show it again!
      const isDismissed =
        item.category === 'message'
          ? dismissedAt > 0 && item.createdAtMs <= dismissedAt
          : dismissedAt > 0;
      if (!isDismissed) {
        mergedMap.set(item.id, item);
      }
    }

    for (const item of ephemeralReminders) {
      if (!dismissedMap[item.id]) {
        mergedMap.set(item.id, {
          ...item,
          read: item.read || Boolean(readMap[item.id]),
        });
      }
    }

    return Array.from(mergedMap.values()).sort((a, b) => {
      const rankDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
      if (rankDiff !== 0) return rankDiff;
      return b.createdAtMs - a.createdAtMs;
    });
  }, [computedScheduled.items, ephemeralReminders, dismissedMap, readMap]);

  const unreadCount = useMemo(
    () => reminders.filter((item) => !item.read).length,
    [reminders]
  );

  const unreadMessageCount = useMemo(
    () => reminders.filter((item) => !item.read && item.category === 'message').length,
    [reminders]
  );

  const markAsRead = useCallback(
    (id: string) => {
      if (!uid) return;
      const nowMs = Date.now();
      setReadMap((prev) => {
        const next = pruneTimestampMap({ ...prev, [id]: nowMs });
        writeStorageJson(`scholaryx_notif_read_${uid}`, next);
        return next;
      });
      if (id.startsWith('dm-')) {
        markMsgThreadSeen(`dm:${id.slice(3)}`, nowMs);
      } else if (id.startsWith('group-')) {
        markMsgThreadSeen(`group:${id.slice(6)}`, nowMs);
      }
      setEphemeralReminders((prev) =>
        prev.map((item) => (item.id === id ? { ...item, read: true } : item))
      );
    },
    [uid, markMsgThreadSeen]
  );

  const markAllRead = useCallback(() => {
    if (!uid) return;
    const nowMs = Date.now();
    setReadMap((prev) => {
      const next = { ...prev };
      for (const item of reminders) {
        next[item.id] = nowMs;
      }
      const pruned = pruneTimestampMap(next);
      writeStorageJson(`scholaryx_notif_read_${uid}`, pruned);
      return pruned;
    });
    setSeenMsgMap((prev) => {
      const next = { ...prev };
      for (const item of reminders) {
        if (item.id.startsWith('dm-')) {
          next[`dm:${item.id.slice(3)}`] = nowMs;
        } else if (item.id.startsWith('group-')) {
          next[`group:${item.id.slice(6)}`] = nowMs;
        }
      }
      const pruned = pruneTimestampMap(next);
      writeStorageJson(`scholaryx_msg_seen_${uid}`, pruned);
      return pruned;
    });
    setEphemeralReminders((prev) => prev.map((item) => ({ ...item, read: true })));
  }, [uid, reminders]);

  const dismissReminder = useCallback(
    (id: string) => {
      if (!uid) return;
      const nowMs = Date.now();
      setDismissedMap((prev) => {
        const next = pruneTimestampMap({ ...prev, [id]: nowMs });
        writeStorageJson(`scholaryx_notif_dismissed_${uid}`, next);
        return next;
      });
      if (id.startsWith('dm-')) {
        markMsgThreadSeen(`dm:${id.slice(3)}`, nowMs);
      } else if (id.startsWith('group-')) {
        markMsgThreadSeen(`group:${id.slice(6)}`, nowMs);
      }
      setEphemeralReminders((prev) => prev.filter((item) => item.id !== id));
    },
    [uid, markMsgThreadSeen]
  );

  const clearAllReminders = useCallback(() => {
    if (!uid) return;
    const nowMs = Date.now();
    setDismissedMap((prev) => {
      const next = { ...prev };
      for (const item of reminders) {
        next[item.id] = nowMs;
      }
      const pruned = pruneTimestampMap(next);
      writeStorageJson(`scholaryx_notif_dismissed_${uid}`, pruned);
      return pruned;
    });
    setSeenMsgMap((prev) => {
      const next = { ...prev };
      for (const item of reminders) {
        if (item.id.startsWith('dm-')) {
          next[`dm:${item.id.slice(3)}`] = nowMs;
        } else if (item.id.startsWith('group-')) {
          next[`group:${item.id.slice(6)}`] = nowMs;
        }
      }
      const pruned = pruneTimestampMap(next);
      writeStorageJson(`scholaryx_msg_seen_${uid}`, pruned);
      return pruned;
    });
    setEphemeralReminders([]);
  }, [uid, reminders]);

  const notifyFocusComplete = useCallback(
    (courseCode: string, minutes: number) => {
      if (!preferences.focusEnabled) return;
      const cleanCourse = (courseCode || 'Study').trim().toUpperCase() || 'STUDY';
      const reminderId = `focus-${Date.now()}`;
      const newItem: ReminderItem = {
        id: reminderId,
        category: 'focus',
        urgency: 'now',
        title: `${minutes}-minute focus session complete`,
        detail: `Nice work on ${cleanCourse}. Log your session to keep your study streak active.`,
        meta: `${cleanCourse} · Focus Timer`,
        navSection: 'overview',
        createdAtMs: Date.now(),
        read: false,
      };
      setEphemeralReminders((prev) => [newItem, ...prev].slice(0, 15));
      dispatchExternalAlert({
        title: newItem.title,
        body: newItem.detail,
        tag: 'scholaryx-focus-complete',
        navSection: 'overview',
        category: 'focus',
        urgency: 'now',
        reminderId,
      });
    },
    [preferences.focusEnabled, dispatchExternalAlert]
  );

  const sendTestNotification = useCallback(async (): Promise<{
    browserSent: boolean;
    reason?: string;
  }> => {
    let currentPerm = getBrowserPermissionState();
    if (currentPerm === 'default') {
      currentPerm = await requestBrowserPermission();
    } else {
      setPermission(currentPerm);
    }

    const reminderId = `test-${Date.now()}`;
    const testItem: ReminderItem = {
      id: reminderId,
      category: 'event',
      urgency: 'info',
      title: 'Test Study Reminder',
      detail: 'Your Scholaryx task, exam, DM, group chat, and focus notifications are active.',
      meta: 'Notification Test · Just now',
      navSection: 'overview',
      createdAtMs: Date.now(),
      read: false,
    };
    setEphemeralReminders((prev) => [testItem, ...prev].slice(0, 15));

    enqueueToast({
      reminderId,
      category: 'event',
      urgency: 'info',
      title: testItem.title,
      detail: testItem.detail,
      navSection: 'overview',
    });

    if (preferences.soundEnabled) {
      playNotificationChime();
    }

    if (
      currentPerm === 'granted' &&
      preferences.browserAlerts &&
      typeof window !== 'undefined' &&
      'Notification' in window
    ) {
      try {
        const notif = new window.Notification('Scholaryx Study Reminder', {
          body: testItem.detail,
          tag: 'scholaryx-test',
        });
        notif.onclick = () => {
          try {
            window.focus();
          } catch {
            // Ignore
          }
          notif.close();
        };
        return { browserSent: true };
      } catch {
        return {
          browserSent: false,
          reason: 'Browser blocked desktop popups in this frame, so in-app alerts and chimes were sent instead.',
        };
      }
    }

    if (currentPerm === 'denied') {
      return {
        browserSent: false,
        reason: 'Desktop alerts are blocked in browser settings; in-app toast & chime were sent.',
      };
    }

    return {
      browserSent: false,
      reason: 'In-app toast & chime sent. Enable browser alerts in site settings for desktop popups.',
    };
  }, [requestBrowserPermission, enqueueToast, preferences.soundEnabled, preferences.browserAlerts]);

  const value = useMemo<NotificationsContextValue>(
    () => ({
      reminders,
      unreadCount,
      unreadMessageCount,
      toasts,
      preferences,
      permission,
      updatePreferences,
      requestBrowserPermission,
      markAsRead,
      markAllRead,
      dismissReminder,
      clearAllReminders,
      dismissToast,
      notifyFocusComplete,
      sendTestNotification,
    }),
    [
      reminders,
      unreadCount,
      unreadMessageCount,
      toasts,
      preferences,
      permission,
      updatePreferences,
      requestBrowserPermission,
      markAsRead,
      markAllRead,
      dismissReminder,
      clearAllReminders,
      dismissToast,
      notifyFocusComplete,
      sendTestNotification,
    ]
  );

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) {
    throw new Error('useNotifications must be used inside NotificationsProvider.');
  }
  return ctx;
}
