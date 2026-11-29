import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  ArrowLeft,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  KeyRound,
  Layers,
  ListChecks,
  Lock,
  LogOut,
  MessagesSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { MaterialViewerModal } from '../components/MaterialAttachmentViewer';
import { EASE_OUT_EXPO, ModalShell, SegmentedTabs } from '../components/MotionPrimitives';
import type { PeerProfileTarget } from '../components/PeerProfileModal';
import { UserAvatar } from '../components/UserAvatar';
import { useAuth } from '../context/AuthContext';
import { isSafeAvatarUrl } from '../lib/avatar';
import {
  deleteGroupFileChunks,
  loadGroupAttachmentDataUrl,
  splitDataUrlIntoChunks,
  uploadGroupFileChunks,
} from '../lib/fileChunks';
import { db, handleFirestoreError, handleSnapshotError, OperationType } from '../lib/firebase';
import {
  clampString,
  formatFileSize,
  formatReadableDate,
  formatTimestamp,
  getConversationId,
  getDaysUntil,
  getTimestampMillis,
  MAX_INLINE_DATA_URL_CHARS,
  normalizeCourseCode,
  readStudyFile,
  type ParsedUploadResult,
} from '../lib/utils';
import type {
  GroupInvite,
  NavSection,
  PastQuestion,
  StudentProfile,
  StudyGroup,
  StudyGroupMember,
  StudyGroupMessage,
  StudyGroupTask,
  StudyMaterial,
  TaskPriority,
  TaskStatus,
} from '../types';

export type GroupWorkspaceTab = 'chat' | 'tasks' | 'members';

interface StudyGroupsPageProps {
  activeGroupId?: string | null;
  onSelectGroupId?: (groupId: string | null) => void;
  activeTab?: GroupWorkspaceTab;
  onChangeTab?: (tab: GroupWorkspaceTab) => void;
  onOpenResource?: (type: 'material' | 'pastQuestion', resourceId: string) => void;
  onViewProfile?: (target: PeerProfileTarget) => void;
  onMessagePeer?: (peerUid: string) => void;
  onNavigate?: (section: NavSection) => void;
}

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateInviteCode(courseCode: string): string {
  const prefix = courseCode.replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'GROUP';
  const chars: string[] = [];
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const arr = new Uint32Array(6);
    crypto.getRandomValues(arr);
    for (let i = 0; i < 6; i += 1) {
      chars.push(INVITE_ALPHABET[arr[i] % INVITE_ALPHABET.length]);
    }
  } else {
    for (let i = 0; i < 6; i += 1) {
      chars.push(INVITE_ALPHABET[Math.floor(Math.random() * INVITE_ALPHABET.length)]);
    }
  }
  return `${prefix}-${chars.join('')}`.slice(0, 28);
}

function getSafeFirestorePhotoUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120000 || !isSafeAvatarUrl(trimmed)) return undefined;
  if (
    /^https?:\/\/.+$/i.test(trimmed) ||
    /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return undefined;
}

function isSafeBase64DataUrl(url?: string): boolean {
  return Boolean(url && /^data:[^,]*;base64,[A-Za-z0-9+/=]+$/i.test(url));
}

function isRenderableImageAttachment(mime?: string, fileName?: string): boolean {
  const lower = (mime || '').toLowerCase();
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'].includes(lower)) {
    return true;
  }
  if (!lower && fileName && /\.(png|jpe?g|jfif|webp|gif|avif|bmp)$/i.test(fileName)) return true;
  return false;
}

function getFileTypeLabel(mime?: string, fileName?: string): string {
  const ext = (fileName || '').match(/\.([a-z0-9]+)$/i)?.[1];
  if (ext) return ext.toUpperCase();
  const lower = (mime || '').toLowerCase();
  if (lower.includes('pdf')) return 'PDF';
  if (lower.includes('presentation') || lower.includes('powerpoint')) return 'PPT';
  if (lower.includes('wordprocessing') || lower.includes('msword')) return 'DOC';
  if (lower.startsWith('image/')) return 'IMAGE';
  if (lower.startsWith('text/')) return 'TEXT';
  return 'FILE';
}

function encodeTextToBase64DataUrl(text: string, mimeType: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  const safeMime = mimeType && /^text\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'text/plain';
  return `data:${safeMime};base64,${btoa(binary)}`;
}

function triggerSafeDownload(dataUrl: string, fileName: string) {
  if (!isSafeBase64DataUrl(dataUrl)) return;
  if (/^data:(?:text\/html|image\/svg\+xml|application\/xhtml)/i.test(dataUrl)) return;
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = fileName || 'attachment';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function renderAttachmentIcon(mime?: string, fileName?: string, className = 'h-4 w-4 shrink-0') {
  const lowerMime = (mime || '').toLowerCase();
  const lowerName = (fileName || '').toLowerCase();
  if (lowerMime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(lowerName)) {
    return <ImageIcon className={className} />;
  }
  if (
    lowerMime.includes('presentation') ||
    lowerMime.includes('powerpoint') ||
    /\.(ppt|pptx|pps|ppsx|pptm|pot|potx)$/i.test(lowerName)
  ) {
    return <Layers className={className} />;
  }
  if (lowerMime.includes('spreadsheet') || lowerMime.includes('csv') || /\.(csv|xlsx?)$/i.test(lowerName)) {
    return <FileSpreadsheet className={className} />;
  }
  return <FileText className={className} />;
}

function formatBubbleClock(ts: unknown): string {
  const ms = getTimestampMillis(ts);
  if (!ms) return 'Now';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDayHeading(ts: unknown): string {
  const ms = getTimestampMillis(ts);
  if (!ms) return 'Today';
  const d = new Date(ms);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfMsgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfMsgDay) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

const PRIORITY_TEXT: Record<TaskPriority, string> = {
  high: 'text-rose-600 dark:text-rose-400',
  medium: 'text-amber-600 dark:text-amber-400',
  low: 'text-slate-500 dark:text-slate-400',
};

export function StudyGroupsPage({
  activeGroupId = null,
  onSelectGroupId,
  activeTab: controlledTab,
  onChangeTab,
  onOpenResource,
  onViewProfile,
  onMessagePeer,
}: StudyGroupsPageProps) {
  const { user, profile } = useAuth();
  const [groups, setGroups] = useState<StudyGroup[]>([]);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [localGroupId, setLocalGroupId] = useState<string | null>(activeGroupId);
  const [localTab, setLocalTab] = useState<GroupWorkspaceTab>(controlledTab || 'chat');
  const [groupSearch, setGroupSearch] = useState('');

  // Selected group subcollections
  const [members, setMembers] = useState<StudyGroupMember[]>([]);
  const [groupTasks, setGroupTasks] = useState<StudyGroupTask[]>([]);
  const [messages, setMessages] = useState<StudyGroupMessage[]>([]);

  // Create Group modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createCourseCode, setCreateCourseCode] = useState('');
  const [createCourseTitle, setCreateCourseTitle] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Join Group modal
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [joinCodeInput, setJoinCodeInput] = useState('');
  const [joiningGroup, setJoiningGroup] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  // Invite Classmate via DM modal
  const [showInvitePeerModal, setShowInvitePeerModal] = useState(false);
  const [publicPeers, setPublicPeers] = useState<StudentProfile[]>([]);
  const [peerInviteSearch, setPeerInviteSearch] = useState('');
  const [invitingPeerUid, setInvitingPeerUid] = useState<string | null>(null);
  const [invitedPeerUids, setInvitedPeerUids] = useState<Record<string, boolean>>({});
  const [copiedCode, setCopiedCode] = useState(false);
  const [rotatingCode, setRotatingCode] = useState(false);

  // Group Chat state
  const [draft, setDraft] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [deletingMsgId, setDeletingMsgId] = useState<string | null>(null);
  const [pendingFile, setPendingFile] = useState<ParsedUploadResult | null>(null);
  const [readingFile, setReadingFile] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [loadedAttachmentUrls, setLoadedAttachmentUrls] = useState<Record<string, string>>({});
  const [downloadingMsgId, setDownloadingMsgId] = useState<string | null>(null);
  const [showAttachPicker, setShowAttachPicker] = useState(false);
  const [attachSearch, setAttachSearch] = useState('');
  const [attachMaterials, setAttachMaterials] = useState<StudyMaterial[]>([]);
  const [attachQuestions, setAttachQuestions] = useState<PastQuestion[]>([]);
  const [viewerModal, setViewerModal] = useState<{
    open: boolean;
    msgId?: string;
    fileName?: string;
    fileMimeType?: string;
    fileSizeBytes?: number;
    senderName?: string;
    dataUrl?: string;
    contentText?: string;
    chunkCount?: number;
    loading: boolean;
    error: string | null;
  }>({ open: false, loading: false, error: null });

  // Group Shared Tasks state
  const [taskFilter, setTaskFilter] = useState<'all' | 'active' | 'done'>('all');
  const [showAddTask, setShowAddTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPriority, setTaskPriority] = useState<TaskPriority>('medium');
  const [taskDueDate, setTaskDueDate] = useState('');
  const [taskAssigneeId, setTaskAssigneeId] = useState('');
  const [taskNotes, setTaskNotes] = useState('');
  const [savingTask, setSavingTask] = useState(false);
  const [taskError, setTaskError] = useState<string | null>(null);

  // Group management actions
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState(false);
  const [confirmLeaveGroup, setConfirmLeaveGroup] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const draftInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const preloadingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setLocalGroupId(activeGroupId ?? null);
  }, [activeGroupId]);

  useEffect(() => {
    if (controlledTab) {
      setLocalTab(controlledTab);
    }
  }, [controlledTab]);

  const effectiveGroupId = onSelectGroupId ? activeGroupId : localGroupId;
  const activeTab = onChangeTab && controlledTab ? controlledTab : localTab;

  const setSelectedGroup = (groupId: string | null) => {
    setChatError(null);
    setActionError(null);
    setTaskError(null);
    setConfirmDeleteGroup(false);
    setConfirmLeaveGroup(false);
    setShowAttachPicker(false);
    setPendingFile(null);
    setUploadProgress(null);
    if (onSelectGroupId) {
      onSelectGroupId(groupId);
    } else {
      setLocalGroupId(groupId);
    }
  };

  const setActiveTab = (tab: GroupWorkspaceTab) => {
    if (onChangeTab) {
      onChangeTab(tab);
    } else {
      setLocalTab(tab);
    }
  };

  // Subscribe ONLY to groups where the signed-in user is a member
  useEffect(() => {
    if (!user) {
      setGroups([]);
      setGroupsLoaded(true);
      return;
    }

    const unsub = onSnapshot(
      query(collection(db, 'studyGroups'), where('memberIds', 'array-contains', user.uid)),
      (snap) => {
        const docs = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as StudyGroup))
          .sort(
            (a, b) =>
              getTimestampMillis(b.updatedAt || b.createdAt) -
              getTimestampMillis(a.updatedAt || a.createdAt)
          );
        setGroups(docs);
        setGroupsLoaded(true);
      },
      (err) => {
        setGroupsLoaded(true);
        handleSnapshotError(err, OperationType.LIST, 'studyGroups');
      }
    );

    return () => unsub();
  }, [user]);

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === effectiveGroupId) || null,
    [groups, effectiveGroupId]
  );

  // If URL pointed to a group ID the user is no longer in, clear selection safely
  useEffect(() => {
    if (groupsLoaded && effectiveGroupId && !activeGroup) {
      setSelectedGroup(null);
    }
  }, [groupsLoaded, effectiveGroupId, activeGroup]);

  // Subscribe to members, shared tasks, and chat messages for the selected group
  useEffect(() => {
    if (!user || !activeGroup) {
      setMembers([]);
      setGroupTasks([]);
      setMessages([]);
      return;
    }

    const groupId = activeGroup.id;

    const unsubMembers = onSnapshot(
      collection(db, 'studyGroups', groupId, 'members'),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as StudyGroupMember)
          .sort((a, b) => {
            if (a.role === 'creator' && b.role !== 'creator') return -1;
            if (b.role === 'creator' && a.role !== 'creator') return 1;
            return a.displayName.localeCompare(b.displayName);
          });
        setMembers(list);
      },
      (err) => handleSnapshotError(err, OperationType.LIST, `studyGroups/${groupId}/members`)
    );

    const unsubTasks = onSnapshot(
      collection(db, 'studyGroups', groupId, 'tasks'),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as StudyGroupTask))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
        setGroupTasks(list);
      },
      (err) => handleSnapshotError(err, OperationType.LIST, `studyGroups/${groupId}/tasks`)
    );

    const unsubMessages = onSnapshot(
      collection(db, 'studyGroups', groupId, 'messages'),
      (snap) => {
        setChatError(null);
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as StudyGroupMessage))
          .sort((a, b) => getTimestampMillis(a.createdAt) - getTimestampMillis(b.createdAt));
        setMessages(list);
        setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
      },
      (err) => {
        setChatError(err instanceof Error ? err.message : 'Unable to load group chat messages.');
        handleSnapshotError(err, OperationType.LIST, `studyGroups/${groupId}/messages`);
      }
    );

    return () => {
      unsubMembers();
      unsubTasks();
      unsubMessages();
    };
  }, [user, activeGroup]);

  // Preload chunked images in active group chat
  useEffect(() => {
    if (!user || !activeGroup || messages.length === 0) return;
    for (const msg of messages) {
      if (
        !msg.attachmentDataUrl &&
        msg.attachmentChunkCount &&
        msg.attachmentChunkCount > 0 &&
        isRenderableImageAttachment(msg.attachmentMimeType, msg.attachmentName) &&
        !loadedAttachmentUrls[msg.id] &&
        !preloadingIdsRef.current.has(msg.id)
      ) {
        preloadingIdsRef.current.add(msg.id);
        void loadGroupAttachmentDataUrl(activeGroup.id, msg.id, {
          chunkCount: msg.attachmentChunkCount,
        })
          .then((url) => {
            if (url) {
              setLoadedAttachmentUrls((prev) => ({ ...prev, [msg.id]: url }));
            }
          })
          .catch(() => {
            preloadingIdsRef.current.delete(msg.id);
          });
      }
    }
  }, [messages, user, activeGroup, loadedAttachmentUrls]);

  // Load attachable Study Materials & Past Questions when picker opens
  useEffect(() => {
    if (!showAttachPicker || !user) return;
    const unsubMat = onSnapshot(
      query(collection(db, 'studyMaterials'), where('visibility', 'in', ['course', 'public'])),
      (snap) => {
        setAttachMaterials(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as StudyMaterial))
            .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
        );
      },
      (err) => handleSnapshotError(err, OperationType.LIST, 'studyMaterials')
    );

    const unsubPq = onSnapshot(
      query(collection(db, 'pastQuestions'), where('isPublic', '==', true)),
      (snap) => {
        setAttachQuestions(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as PastQuestion))
            .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
        );
      },
      (err) => handleSnapshotError(err, OperationType.LIST, 'pastQuestions')
    );

    return () => {
      unsubMat();
      unsubPq();
    };
  }, [showAttachPicker, user]);

  // Load public profiles when Invite Classmate modal opens
  useEffect(() => {
    if (!showInvitePeerModal || !user) return;
    const unsub = onSnapshot(
      query(collection(db, 'profiles'), where('isPublic', '==', true)),
      (snap) => {
        setPublicPeers(
          snap.docs
            .map((d) => d.data() as StudentProfile)
            .filter((p) => p.uid !== user.uid)
            .sort((a, b) => a.displayName.localeCompare(b.displayName))
        );
      },
      (err) => handleSnapshotError(err, OperationType.LIST, 'profiles')
    );
    return () => unsub();
  }, [showInvitePeerModal, user]);

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || creatingGroup) return;

    const cleanName = clampString(createName, 100);
    const cleanCourse = normalizeCourseCode(createCourseCode);
    const cleanCourseTitle = clampString(createCourseTitle, 150);
    const cleanDesc = clampString(createDescription, 500);

    if (cleanName.length < 3) {
      setCreateError('Group name must be at least 3 characters.');
      return;
    }
    if (cleanCourse.length < 2) {
      setCreateError('Enter a valid course code (e.g. CS301).');
      return;
    }

    const myName = clampString(profile?.displayName || user.displayName || 'Student', 120) || 'Student';
    const safePhoto = getSafeFirestorePhotoUrl(profile?.photoURL || user.photoURL);
    const groupRef = doc(collection(db, 'studyGroups'));
    const inviteCode = generateInviteCode(cleanCourse);

    setCreatingGroup(true);
    setCreateError(null);
    try {
      const batch = writeBatch(db);
      batch.set(groupRef, {
        name: cleanName,
        courseCode: cleanCourse,
        ...(cleanCourseTitle ? { courseTitle: cleanCourseTitle } : {}),
        ...(cleanDesc ? { description: cleanDesc } : {}),
        creatorId: user.uid,
        creatorName: myName,
        inviteCode,
        memberIds: [user.uid],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'groupInvites', inviteCode), {
        inviteCode,
        groupId: groupRef.id,
        courseCode: cleanCourse,
        groupName: cleanName,
        creatorId: user.uid,
        isActive: true,
        createdAt: serverTimestamp(),
      });
      batch.set(doc(db, 'studyGroups', groupRef.id, 'members', user.uid), {
        uid: user.uid,
        displayName: myName,
        ...(safePhoto ? { photoURL: safePhoto } : {}),
        role: 'creator',
        joinedAt: serverTimestamp(),
      });

      await batch.commit();
      setShowCreateModal(false);
      setCreateName('');
      setCreateCourseCode('');
      setCreateCourseTitle('');
      setCreateDescription('');
      setSelectedGroup(groupRef.id);
      setActiveTab('chat');
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Unable to create study group.');
      handleFirestoreError(err, OperationType.CREATE, 'studyGroups');
    } finally {
      setCreatingGroup(false);
    }
  };

  const handleJoinGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || joiningGroup) return;

    const cleanCode = joinCodeInput.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 28);
    if (cleanCode.length < 6) {
      setJoinError('Enter a valid invite code (e.g. CS301-8K4M2P).');
      return;
    }

    setJoiningGroup(true);
    setJoinError(null);
    try {
      const inviteSnap = await getDoc(doc(db, 'groupInvites', cleanCode));
      if (!inviteSnap.exists()) {
        setJoinError('No private study group matches that invite code.');
        setJoiningGroup(false);
        return;
      }

      const invite = inviteSnap.data() as GroupInvite;
      if (!invite.isActive || !invite.groupId) {
        setJoinError('This invite code is no longer active.');
        setJoiningGroup(false);
        return;
      }

      const existing = groups.find((g) => g.id === invite.groupId);
      if (existing) {
        setShowJoinModal(false);
        setJoinCodeInput('');
        setSelectedGroup(existing.id);
        setJoiningGroup(false);
        return;
      }

      const myName = clampString(profile?.displayName || user.displayName || 'Student', 120) || 'Student';
      const safePhoto = getSafeFirestorePhotoUrl(profile?.photoURL || user.photoURL);
      const batch = writeBatch(db);
      batch.update(doc(db, 'studyGroups', invite.groupId), {
        memberIds: arrayUnion(user.uid),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'studyGroups', invite.groupId, 'members', user.uid), {
        uid: user.uid,
        displayName: myName,
        ...(safePhoto ? { photoURL: safePhoto } : {}),
        role: 'member',
        inviteCodeUsed: cleanCode,
        joinedAt: serverTimestamp(),
      });

      await batch.commit();
      setShowJoinModal(false);
      setJoinCodeInput('');
      setSelectedGroup(invite.groupId);
      setActiveTab('chat');
    } catch (err) {
      setJoinError(
        err instanceof Error
          ? err.message
          : 'Unable to join this group. Verify the invite code with a member.'
      );
    } finally {
      setJoiningGroup(false);
    }
  };

  const handleCopyInviteCode = async () => {
    if (!activeGroup) return;
    try {
      await navigator.clipboard.writeText(activeGroup.inviteCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  const handleRotateInviteCode = async () => {
    if (!user || !activeGroup || activeGroup.creatorId !== user.uid || rotatingCode) return;
    setRotatingCode(true);
    setActionError(null);
    try {
      const nextCode = generateInviteCode(activeGroup.courseCode);
      const batch = writeBatch(db);
      batch.delete(doc(db, 'groupInvites', activeGroup.inviteCode));
      batch.set(doc(db, 'groupInvites', nextCode), {
        inviteCode: nextCode,
        groupId: activeGroup.id,
        courseCode: activeGroup.courseCode,
        groupName: activeGroup.name,
        creatorId: user.uid,
        isActive: true,
        createdAt: serverTimestamp(),
      });
      batch.update(doc(db, 'studyGroups', activeGroup.id), {
        inviteCode: nextCode,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to rotate invite code.');
    } finally {
      setRotatingCode(false);
    }
  };

  const handleLeaveGroup = async () => {
    if (!user || !activeGroup || activeGroup.creatorId === user.uid || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'studyGroups', activeGroup.id), {
        memberIds: arrayRemove(user.uid),
        updatedAt: serverTimestamp(),
      });
      batch.delete(doc(db, 'studyGroups', activeGroup.id, 'members', user.uid));
      await batch.commit();
      setConfirmLeaveGroup(false);
      setSelectedGroup(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to leave study group.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRemoveMember = async (memberUid: string) => {
    if (!user || !activeGroup || activeGroup.creatorId !== user.uid || memberUid === user.uid || actionBusy) {
      return;
    }
    setActionBusy(true);
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'studyGroups', activeGroup.id), {
        memberIds: arrayRemove(memberUid),
        updatedAt: serverTimestamp(),
      });
      batch.delete(doc(db, 'studyGroups', activeGroup.id, 'members', memberUid));
      await batch.commit();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to remove member.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleDeleteGroup = async () => {
    if (!user || !activeGroup || activeGroup.creatorId !== user.uid || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'groupInvites', activeGroup.inviteCode));
      batch.delete(doc(db, 'studyGroups', activeGroup.id));
      await batch.commit();
      setConfirmDeleteGroup(false);
      setSelectedGroup(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to delete study group.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleInvitePeerViaDm = async (peer: StudentProfile) => {
    if (!user || !activeGroup || invitingPeerUid) return;
    setInvitingPeerUid(peer.uid);
    try {
      const convId = getConversationId(user.uid, peer.uid);
      const sortedIds = [user.uid, peer.uid].sort();
      const myName = clampString(profile?.displayName || user.displayName || 'Student', 120) || 'Student';
      const peerName = clampString(peer.displayName, 120) || 'Student';
      const sortedNames = sortedIds[0] === user.uid ? [myName, peerName] : [peerName, myName];
      const inviteText = `Hi ${peerName}! Join our ${activeGroup.courseCode} study group "${activeGroup.name}". Open Study Groups -> Join with Code and enter: ${activeGroup.inviteCode}`;
      const preview = clampString(`Study Group Invite (${activeGroup.courseCode}): ${activeGroup.inviteCode}`, 300);

      const convRef = doc(db, 'conversations', convId);
      const convSnap = await getDoc(convRef);
      let participantIds = sortedIds;

      if (!convSnap.exists()) {
        await setDoc(convRef, {
          participantIds: sortedIds,
          participantNames: sortedNames,
          lastMessage: preview,
          lastSenderId: user.uid,
          lastSenderName: myName,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const existingData = convSnap.data();
        if (Array.isArray(existingData?.participantIds) && existingData.participantIds.length === 2) {
          participantIds = existingData.participantIds as string[];
        }
        await updateDoc(convRef, {
          lastMessage: preview,
          lastSenderId: user.uid,
          lastSenderName: myName,
          updatedAt: serverTimestamp(),
        });
      }

      await addDoc(collection(db, 'conversations', convId, 'messages'), {
        senderId: user.uid,
        senderName: myName,
        participantIds,
        text: inviteText,
        createdAt: serverTimestamp(),
      });

      setInvitedPeerUids((prev) => ({ ...prev, [peer.uid]: true }));
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'conversations');
    } finally {
      setInvitingPeerUid(null);
    }
  };

  // File Selection for Group Chat
  const handleSelectDeviceFile = async (file: File) => {
    if (readingFile || sendingMsg) return;
    setReadingFile(true);
    setChatError(null);
    setShowAttachPicker(false);
    try {
      const parsed = await readStudyFile(file);
      let fileDataUrl = parsed.fileDataUrl;
      if (!fileDataUrl && parsed.extractedText !== undefined) {
        fileDataUrl = encodeTextToBase64DataUrl(parsed.extractedText, parsed.fileMimeType);
      }
      if (fileDataUrl) {
        const commaIdx = fileDataUrl.indexOf(',');
        if (commaIdx > 0) {
          fileDataUrl = `${fileDataUrl.slice(0, commaIdx + 1)}${fileDataUrl
            .slice(commaIdx + 1)
            .replace(/\s+/g, '')}`;
        }
      }
      if (fileDataUrl && fileDataUrl.length > MAX_INLINE_DATA_URL_CHARS) {
        const planned = splitDataUrlIntoChunks(fileDataUrl);
        if (planned.length > 250) {
          throw new Error('Encoded file exceeds the maximum 100 MB limit. Choose a smaller file.');
        }
      }
      setPendingFile({ ...parsed, fileDataUrl });
      requestAnimationFrame(() => draftInputRef.current?.focus());
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Unable to attach file.');
    } finally {
      setReadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const resolveMessageFileDataUrl = async (msg: StudyGroupMessage): Promise<string> => {
    if (msg.attachmentDataUrl) return msg.attachmentDataUrl;
    if (loadedAttachmentUrls[msg.id]) return loadedAttachmentUrls[msg.id];
    if (!activeGroup || !msg.attachmentChunkCount) return '';
    const loaded = await loadGroupAttachmentDataUrl(activeGroup.id, msg.id, {
      chunkCount: msg.attachmentChunkCount,
    });
    if (loaded) {
      setLoadedAttachmentUrls((prev) => ({ ...prev, [msg.id]: loaded }));
    }
    return loaded;
  };

  const handleOpenAttachmentModal = async (msg: StudyGroupMessage) => {
    const immediateUrl = msg.attachmentDataUrl || loadedAttachmentUrls[msg.id] || '';
    const needsLoad = !immediateUrl && Boolean(msg.attachmentChunkCount && msg.attachmentChunkCount > 0);
    setViewerModal({
      open: true,
      msgId: msg.id,
      fileName: msg.attachmentName,
      fileMimeType: msg.attachmentMimeType,
      fileSizeBytes: msg.attachmentSizeBytes,
      senderName: msg.senderName,
      dataUrl: immediateUrl || undefined,
      contentText: msg.attachmentText,
      chunkCount: msg.attachmentChunkCount,
      loading: needsLoad,
      error: null,
    });
    if (needsLoad) {
      try {
        const resolved = await resolveMessageFileDataUrl(msg);
        setViewerModal((prev) =>
          prev.msgId === msg.id
            ? {
                ...prev,
                dataUrl: resolved || undefined,
                loading: false,
                error: resolved ? null : 'Attachment chunks could not be loaded.',
              }
            : prev
        );
      } catch (err) {
        setViewerModal((prev) =>
          prev.msgId === msg.id
            ? {
                ...prev,
                loading: false,
                error: err instanceof Error ? err.message : 'Failed to load attachment.',
              }
            : prev
        );
      }
    }
  };

  const handleDownloadAttachment = async (msg: StudyGroupMessage) => {
    if (downloadingMsgId === msg.id) return;
    setDownloadingMsgId(msg.id);
    setChatError(null);
    try {
      const resolved = await resolveMessageFileDataUrl(msg);
      if (resolved) {
        triggerSafeDownload(resolved, msg.attachmentName || 'group_attachment');
      } else if (msg.attachmentText) {
        const fallbackUrl = encodeTextToBase64DataUrl(
          msg.attachmentText,
          msg.attachmentMimeType || 'text/plain'
        );
        triggerSafeDownload(fallbackUrl, msg.attachmentName || 'group_attachment.txt');
      } else {
        setChatError('Unable to download this attachment.');
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to download attached file.');
    } finally {
      setDownloadingMsgId(null);
    }
  };

  const sendGroupMessage = async (
    textInput: string,
    attachment?: {
      type: 'material' | 'pastQuestion';
      id: string;
      title: string;
      courseCode: string;
    },
    fileAttachment?: ParsedUploadResult | null
  ) => {
    if (!user || !activeGroup || sendingMsg) return;
    const text = clampString(textInput.trim(), 4000);
    if (!text && !attachment && !fileAttachment) return;

    const myName = clampString(profile?.displayName || user.displayName || 'Student', 120) || 'Student';
    const safePhoto = getSafeFirestorePhotoUrl(profile?.photoURL || user.photoURL);
    const lastMessagePreview = clampString(
      text ||
        (fileAttachment
          ? `Sent file: ${fileAttachment.fileName}`
          : attachment
          ? `Shared: ${attachment.title}`
          : 'Message'),
      300
    );

    const fileDataUrl = fileAttachment?.fileDataUrl || '';
    const needsChunking = Boolean(fileDataUrl && fileDataUrl.length > MAX_INLINE_DATA_URL_CHARS);
    const plannedChunks = needsChunking ? splitDataUrlIntoChunks(fileDataUrl) : [];
    if (plannedChunks.length > 250) {
      setChatError('Encoded file exceeds the maximum 100 MB limit.');
      return;
    }

    setSendingMsg(true);
    setChatError(null);
    setUploadProgress(needsChunking ? `Uploading file (0/${plannedChunks.length})...` : null);

    try {
      const fileFields: Record<string, unknown> = {};
      if (fileAttachment) {
        fileFields.attachmentName = clampString(fileAttachment.fileName, 180) || 'attachment';
        fileFields.attachmentMimeType =
          clampString(fileAttachment.fileMimeType, 100) || 'application/octet-stream';
        if (fileAttachment.fileSizeBytes > 0) {
          fileFields.attachmentSizeBytes = fileAttachment.fileSizeBytes;
        }
        if (fileAttachment.extractedText !== undefined) {
          fileFields.attachmentText = clampString(fileAttachment.extractedText, 50000);
        }
        if (needsChunking) {
          fileFields.attachmentChunkCount = plannedChunks.length;
        } else if (isSafeBase64DataUrl(fileDataUrl)) {
          fileFields.attachmentDataUrl = fileDataUrl;
        }
      }

      const msgRef = await addDoc(collection(db, 'studyGroups', activeGroup.id, 'messages'), {
        groupId: activeGroup.id,
        senderId: user.uid,
        senderName: myName,
        ...(safePhoto ? { senderPhotoURL: safePhoto } : {}),
        text,
        ...(attachment
          ? {
              sharedResourceType: attachment.type,
              sharedResourceId: attachment.id,
              sharedResourceTitle: clampString(attachment.title, 180) || 'Shared Resource',
              sharedResourceCourse: clampString(attachment.courseCode, 24),
            }
          : {}),
        ...fileFields,
        createdAt: serverTimestamp(),
      });

      if (needsChunking && fileDataUrl) {
        try {
          await uploadGroupFileChunks(
            activeGroup.id,
            msgRef.id,
            fileDataUrl,
            user.uid,
            (done, total) => setUploadProgress(`Uploading file (${done}/${total})...`)
          );
        } catch (chunkErr) {
          try {
            await deleteGroupFileChunks(activeGroup.id, msgRef.id, plannedChunks.length);
            await deleteDoc(msgRef);
          } catch {
            // Ignore cleanup failure
          }
          throw chunkErr;
        }
      }

      await updateDoc(doc(db, 'studyGroups', activeGroup.id), {
        lastMessage: lastMessagePreview,
        lastSenderId: user.uid,
        lastSenderName: myName,
        updatedAt: serverTimestamp(),
      });

      setDraft('');
      setPendingFile(null);
      setUploadProgress(null);
      setShowAttachPicker(false);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Unable to send group message.');
      setUploadProgress(null);
    } finally {
      setSendingMsg(false);
    }
  };

  const handleDeleteMessage = async (msg: StudyGroupMessage) => {
    if (!user || !activeGroup || deletingMsgId) return;
    if (msg.senderId !== user.uid && activeGroup.creatorId !== user.uid) return;
    setDeletingMsgId(msg.id);
    try {
      if (msg.attachmentChunkCount && msg.attachmentChunkCount > 0) {
        await deleteGroupFileChunks(activeGroup.id, msg.id, msg.attachmentChunkCount);
      }
      await deleteDoc(doc(db, 'studyGroups', activeGroup.id, 'messages', msg.id));
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Unable to delete message.');
    } finally {
      setDeletingMsgId(null);
    }
  };

  // Shared Group Task Operations
  const handleAddGroupTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !activeGroup || savingTask) return;
    const cleanTitle = clampString(taskTitle, 200);
    if (!cleanTitle) {
      setTaskError('Enter a task title.');
      return;
    }

    const myName = clampString(profile?.displayName || user.displayName || 'Student', 120) || 'Student';
    const assignee = members.find((m) => m.uid === taskAssigneeId);

    setSavingTask(true);
    setTaskError(null);
    try {
      await addDoc(collection(db, 'studyGroups', activeGroup.id, 'tasks'), {
        groupId: activeGroup.id,
        title: cleanTitle,
        priority: taskPriority,
        status: 'todo' as TaskStatus,
        ...(taskDueDate ? { dueDate: taskDueDate } : {}),
        ...(assignee
          ? { assigneeId: assignee.uid, assigneeName: clampString(assignee.displayName, 120) }
          : {}),
        ...(taskNotes.trim() ? { notes: clampString(taskNotes, 1500) } : {}),
        createdBy: user.uid,
        createdByName: myName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setTaskTitle('');
      setTaskDueDate('');
      setTaskAssigneeId('');
      setTaskNotes('');
      setShowAddTask(false);
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : 'Unable to add shared task.');
    } finally {
      setSavingTask(false);
    }
  };

  const handleCycleTaskStatus = async (task: StudyGroupTask) => {
    if (!activeGroup) return;
    const nextStatus: TaskStatus =
      task.status === 'todo' ? 'in_progress' : task.status === 'in_progress' ? 'done' : 'todo';
    try {
      await updateDoc(doc(db, 'studyGroups', activeGroup.id, 'tasks', task.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `studyGroups/${activeGroup.id}/tasks/${task.id}`);
    }
  };

  const handleAssignTask = async (task: StudyGroupTask, assigneeUid: string) => {
    if (!activeGroup) return;
    const member = members.find((m) => m.uid === assigneeUid);
    try {
      await updateDoc(doc(db, 'studyGroups', activeGroup.id, 'tasks', task.id), {
        assigneeId: member ? member.uid : '',
        assigneeName: member ? clampString(member.displayName, 120) : '',
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `studyGroups/${activeGroup.id}/tasks/${task.id}`);
    }
  };

  const handleDeleteGroupTask = async (task: StudyGroupTask) => {
    if (!user || !activeGroup) return;
    if (task.createdBy !== user.uid && activeGroup.creatorId !== user.uid) return;
    try {
      await deleteDoc(doc(db, 'studyGroups', activeGroup.id, 'tasks', task.id));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `studyGroups/${activeGroup.id}/tasks/${task.id}`);
    }
  };

  const filteredGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.courseCode.toLowerCase().includes(q) ||
        (g.courseTitle || '').toLowerCase().includes(q)
    );
  }, [groups, groupSearch]);

  const filteredTasks = useMemo(() => {
    if (taskFilter === 'active') return groupTasks.filter((t) => t.status !== 'done');
    if (taskFilter === 'done') return groupTasks.filter((t) => t.status === 'done');
    return groupTasks;
  }, [groupTasks, taskFilter]);

  const openTaskCount = useMemo(
    () => groupTasks.filter((t) => t.status !== 'done').length,
    [groupTasks]
  );

  const filteredAttachMaterials = useMemo(() => {
    const q = attachSearch.trim().toLowerCase();
    return attachMaterials
      .filter(
        (m) =>
          !q ||
          m.title.toLowerCase().includes(q) ||
          m.courseCode.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [attachMaterials, attachSearch]);

  const filteredAttachQuestions = useMemo(() => {
    const q = attachSearch.trim().toLowerCase();
    return attachQuestions
      .filter(
        (pq) =>
          !q ||
          pq.title.toLowerCase().includes(q) ||
          pq.courseCode.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [attachQuestions, attachSearch]);

  const filteredInvitePeers = useMemo(() => {
    const q = peerInviteSearch.trim().toLowerCase();
    const memberSet = new Set(activeGroup?.memberIds || []);
    return publicPeers.filter((p) => {
      if (memberSet.has(p.uid)) return false;
      if (!q) return true;
      return (
        p.displayName.toLowerCase().includes(q) ||
        p.program.toLowerCase().includes(q) ||
        p.courses.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [publicPeers, peerInviteSearch, activeGroup]);

  const memberLookup = useMemo(() => {
    const map = new Map<string, StudyGroupMember>();
    for (const m of members) {
      map.set(m.uid, m);
    }
    return map;
  }, [members]);

  return (
    <div className="space-y-4">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Study Groups
          </h1>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <Lock className="h-3.5 w-3.5 text-indigo-500" />
            <span>Private course workspaces visible only to invited group members.</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              setJoinError(null);
              setJoinCodeInput('');
              setShowJoinModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <KeyRound className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>Join with Code</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setCreateError(null);
              if (profile?.courses?.length && !createCourseCode) {
                setCreateCourseCode(profile.courses[0]);
              }
              setShowCreateModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-blue-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-all hover:brightness-105 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Create Study Group</span>
          </button>
        </div>
      </div>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left Sidebar: My Study Groups */}
        <aside
          className={`rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:col-span-4 ${
            activeGroup ? 'hidden lg:flex lg:flex-col' : 'flex flex-col'
          } h-[calc(100vh-14rem)] min-h-[420px]`}
        >
          <div className="border-b border-slate-200 p-3.5 dark:border-slate-800">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
                Your Groups ({groups.length})
              </p>
              <span className="font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                Members-only
              </span>
            </div>
            <div className="relative mt-2.5">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={groupSearch}
                onChange={(e) => setGroupSearch(e.target.value)}
                placeholder="Filter your groups or courses..."
                className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-indigo-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
            {!groupsLoaded ? (
              <div className="space-y-3 p-4">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="h-14 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800" />
                ))}
              </div>
            ) : filteredGroups.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
                  <Users className="h-5 w-5" />
                </div>
                <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {groups.length === 0 ? 'No study groups yet' : 'No matching groups'}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  {groups.length === 0
                    ? 'Create a private course group or enter an invite code shared by a classmate.'
                    : 'Try clearing your filter query.'}
                </p>
                {groups.length === 0 && (
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCreateModal(true)}
                      className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                    >
                      Create Group
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowJoinModal(true)}
                      className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Join with Code
                    </button>
                  </div>
                )}
              </div>
            ) : (
              filteredGroups.map((group) => {
                const isSelected = activeGroup?.id === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => setSelectedGroup(group.id)}
                    className={`flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-indigo-50/75 dark:bg-indigo-950/35'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl font-mono text-xs font-bold ${
                        isSelected
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                      }`}
                    >
                      {group.courseCode.slice(0, 4)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {group.name}
                        </p>
                        <span className="shrink-0 font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                          {group.memberIds.length}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                        {group.courseCode}
                        {group.courseTitle ? ` · ${group.courseTitle}` : ''}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                        {group.lastMessage
                          ? `${group.lastSenderName ? `${group.lastSenderName}: ` : ''}${group.lastMessage}`
                          : 'No messages yet'}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Panel: Selected Group Workspace */}
        <section
          className={`rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:col-span-8 ${
            activeGroup ? 'flex flex-col' : 'hidden lg:flex lg:flex-col'
          } h-[calc(100vh-14rem)] min-h-[460px]`}
        >
          {!activeGroup ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
                <Users className="h-7 w-7" />
              </div>
              <h2 className="mt-4 font-display text-lg font-bold text-slate-900 dark:text-slate-100">
                Select or Create a Course Study Group
              </h2>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Collaborate privately with classmates enrolled in the same course using shared task checklists and real-time group chat. Groups remain hidden from non-members unless invited with your code.
              </p>
            </div>
          ) : (
            <>
              {/* Group Workspace Header */}
              <div className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => setSelectedGroup(null)}
                      className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                      aria-label="Back to study groups"
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </button>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="truncate font-display text-base font-bold text-slate-900 dark:text-slate-100">
                          {activeGroup.name}
                        </h2>
                      </div>
                      <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                        {activeGroup.courseCode}
                        {activeGroup.courseTitle ? ` · ${activeGroup.courseTitle}` : ''}
                        {' · '}
                        <span className="tabular-nums">{activeGroup.memberIds.length}</span>{' '}
                        {activeGroup.memberIds.length === 1 ? 'member' : 'members'}
                        {' · '}Invite:{' '}
                        <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                          {activeGroup.inviteCode}
                        </span>
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCopyInviteCode}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      {copiedCode ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      )}
                      <span>{copiedCode ? 'Copied Code' : 'Copy Invite'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowInvitePeerModal(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300"
                    >
                      <UserPlus className="h-3.5 w-3.5" />
                      <span>Invite Peer</span>
                    </button>
                  </div>
                </div>

                {/* Group Navigation Tabs */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <SegmentedTabs
                    layoutGroup="study-group-tabs"
                    size="xs"
                    value={activeTab}
                    onChange={(val) => setActiveTab(val as GroupWorkspaceTab)}
                    options={[
                      { id: 'chat', label: 'Group Chat' },
                      {
                        id: 'tasks',
                        label: `Shared Tasks${openTaskCount > 0 ? ` (${openTaskCount})` : ''}`,
                      },
                      { id: 'members', label: `Members (${activeGroup.memberIds.length})` },
                    ]}
                  />
                  {activeGroup.description && (
                    <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                      {activeGroup.description}
                    </p>
                  )}
                </div>
              </div>

              {/* Tab 1: Real-time Group Chat */}
              {activeTab === 'chat' && (
                <div
                  className="relative flex min-h-0 flex-1 flex-col"
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingFile(true);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setIsDraggingFile(false);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDraggingFile(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) {
                      void handleSelectDeviceFile(file);
                    }
                  }}
                >
                  {isDraggingFile && (
                    <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-indigo-500 bg-indigo-50/90 backdrop-blur-xs dark:bg-indigo-950/85">
                      <Paperclip className="h-7 w-7 text-indigo-600 dark:text-indigo-400" />
                      <p className="mt-2 text-sm font-semibold text-indigo-900 dark:text-indigo-100">
                        Drop file to share with {activeGroup.name}
                      </p>
                    </div>
                  )}

                  <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
                    {messages.length === 0 ? (
                      <div className="flex h-full flex-col items-center justify-center text-center">
                        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
                          <MessagesSquare className="h-5 w-5" />
                        </div>
                        <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Start collaborating with {activeGroup.courseCode} teammates
                        </p>
                        <p className="mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
                          Share lecture slides, past exam questions, or coordinate tasks in real time.
                        </p>
                      </div>
                    ) : (
                      messages.map((msg, idx) => {
                        const isMine = msg.senderId === user?.uid;
                        const prev = idx > 0 ? messages[idx - 1] : null;
                        const dayLabel = formatDayHeading(msg.createdAt);
                        const prevDayLabel = prev ? formatDayHeading(prev.createdAt) : null;
                        const showDayDivider = dayLabel !== prevDayLabel;
                        const memberInfo = memberLookup.get(msg.senderId);
                        const avatarPhoto = msg.senderPhotoURL || memberInfo?.photoURL;
                        const resolvedUrl = msg.attachmentDataUrl || loadedAttachmentUrls[msg.id];
                        const isImage = isRenderableImageAttachment(
                          msg.attachmentMimeType,
                          msg.attachmentName
                        );

                        return (
                          <React.Fragment key={msg.id}>
                            {showDayDivider && (
                              <div className="flex items-center gap-3 py-1">
                                <span className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                                <span className="text-[11px] font-medium text-slate-400">
                                  {dayLabel}
                                </span>
                                <span className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                              </div>
                            )}

                            <div className={`flex items-end gap-2 ${isMine ? 'justify-end' : 'justify-start'}`}>
                              {!isMine && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onViewProfile?.({
                                      uid: msg.senderId,
                                      fallbackName: msg.senderName,
                                      fallbackPhotoURL: avatarPhoto,
                                    })
                                  }
                                  className="shrink-0"
                                  title={`View ${msg.senderName}'s profile`}
                                >
                                  <UserAvatar
                                    name={msg.senderName}
                                    photoURL={avatarPhoto}
                                    size="sm"
                                  />
                                </button>
                              )}

                              <div
                                className={`group relative max-w-[82%] sm:max-w-[70%] rounded-2xl px-3.5 py-2.5 text-sm shadow-2xs ${
                                  isMine
                                    ? 'rounded-br-md bg-indigo-600 text-white'
                                    : 'rounded-bl-md border border-slate-200 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                                }`}
                              >
                                {!isMine && (
                                  <p className="mb-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                                    {msg.senderName}
                                  </p>
                                )}

                                {msg.sharedResourceId && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      msg.sharedResourceType &&
                                      onOpenResource?.(msg.sharedResourceType, msg.sharedResourceId!)
                                    }
                                    className={`mb-2 flex w-full items-center gap-2 rounded-xl border p-2.5 text-left text-xs transition-colors ${
                                      isMine
                                        ? 'border-indigo-400/50 bg-indigo-700/60 text-white hover:bg-indigo-700'
                                        : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
                                    }`}
                                  >
                                    <BookOpen className="h-4 w-4 shrink-0" />
                                    <div className="min-w-0 flex-1">
                                      <p className="truncate font-semibold">{msg.sharedResourceTitle}</p>
                                      <p className="truncate text-[11px] opacity-80">
                                        {msg.sharedResourceCourse || 'Study Resource'} ·{' '}
                                        {msg.sharedResourceType === 'pastQuestion'
                                          ? 'Past Paper'
                                          : 'Study Material'}
                                      </p>
                                    </div>
                                  </button>
                                )}

                                {msg.attachmentName && (
                                  <div
                                    className={`mb-2 overflow-hidden rounded-xl border ${
                                      isMine
                                        ? 'border-indigo-400/50 bg-indigo-700/50'
                                        : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                                    }`}
                                  >
                                    {isImage && resolvedUrl && (
                                      <button
                                        type="button"
                                        onClick={() => void handleOpenAttachmentModal(msg)}
                                        className="block w-full bg-slate-950/10"
                                      >
                                        <img
                                          src={resolvedUrl}
                                          alt={msg.attachmentName}
                                          className="max-h-56 w-full object-contain"
                                        />
                                      </button>
                                    )}
                                    <div className="flex items-center justify-between gap-2 p-2.5 text-xs">
                                      <div className="flex min-w-0 items-center gap-2">
                                        {renderAttachmentIcon(msg.attachmentMimeType, msg.attachmentName)}
                                        <div className="min-w-0">
                                          <p className="truncate font-semibold">{msg.attachmentName}</p>
                                          <p className="truncate text-[11px] opacity-80">
                                            {getFileTypeLabel(msg.attachmentMimeType, msg.attachmentName)}
                                            {msg.attachmentSizeBytes
                                              ? ` · ${formatFileSize(msg.attachmentSizeBytes)}`
                                              : ''}
                                          </p>
                                        </div>
                                      </div>
                                      <div className="flex shrink-0 items-center gap-1">
                                        <button
                                          type="button"
                                          onClick={() => void handleOpenAttachmentModal(msg)}
                                          className="rounded-md p-1.5 hover:bg-black/10 dark:hover:bg-white/10"
                                          title="Open online"
                                        >
                                          <Eye className="h-3.5 w-3.5" />
                                        </button>
                                        <button
                                          type="button"
                                          disabled={downloadingMsgId === msg.id}
                                          onClick={() => void handleDownloadAttachment(msg)}
                                          className="rounded-md p-1.5 hover:bg-black/10 disabled:opacity-50 dark:hover:bg-white/10"
                                          title="Download file"
                                        >
                                          <Download className="h-3.5 w-3.5" />
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                )}

                                {msg.text && (
                                  <p className="whitespace-pre-wrap break-words leading-relaxed">
                                    {msg.text}
                                  </p>
                                )}

                                <div className="mt-1 flex items-center justify-end gap-2 text-[10px] opacity-75">
                                  <span className="tabular-nums">{formatBubbleClock(msg.createdAt)}</span>
                                  {(isMine || activeGroup.creatorId === user?.uid) && (
                                    <button
                                      type="button"
                                      disabled={deletingMsgId === msg.id}
                                      onClick={() => void handleDeleteMessage(msg)}
                                      className="opacity-0 transition-opacity group-hover:opacity-100 hover:text-rose-300"
                                      title="Delete message"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          </React.Fragment>
                        );
                      })
                    )}
                    <div ref={messagesEndRef} />
                  </div>

                  {/* Resource Picker Popover */}
                  <AnimatePresence>
                    {showAttachPicker && (
                      <motion.div
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 8 }}
                        transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
                        className="mx-4 mb-2 rounded-xl border border-slate-200 bg-slate-50 p-3 shadow-md dark:border-slate-700 dark:bg-slate-950"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <input
                            type="search"
                            value={attachSearch}
                            onChange={(e) => setAttachSearch(e.target.value)}
                            placeholder="Search course materials or past questions..."
                            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() => setShowAttachPicker(false)}
                            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div className="mt-2.5 grid max-h-44 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
                          {filteredAttachMaterials.map((mat) => (
                            <button
                              key={mat.id}
                              type="button"
                              onClick={() =>
                                void sendGroupMessage('', {
                                  type: 'material',
                                  id: mat.id,
                                  title: mat.title,
                                  courseCode: mat.courseCode,
                                })
                              }
                              className="rounded-lg border border-slate-200 bg-white p-2 text-left text-xs hover:border-indigo-400 dark:border-slate-800 dark:bg-slate-900"
                            >
                              <p className="truncate font-semibold text-slate-900 dark:text-slate-100">
                                {mat.title}
                              </p>
                              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                                {mat.courseCode} · {mat.materialType}
                              </p>
                            </button>
                          ))}
                          {filteredAttachQuestions.map((pq) => (
                            <button
                              key={pq.id}
                              type="button"
                              onClick={() =>
                                void sendGroupMessage('', {
                                  type: 'pastQuestion',
                                  id: pq.id,
                                  title: pq.title,
                                  courseCode: pq.courseCode,
                                })
                              }
                              className="rounded-lg border border-slate-200 bg-white p-2 text-left text-xs hover:border-amber-400 dark:border-slate-800 dark:bg-slate-900"
                            >
                              <p className="truncate font-semibold text-slate-900 dark:text-slate-100">
                                {pq.title}
                              </p>
                              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                                {pq.courseCode} · Past Paper {pq.examYear}
                              </p>
                            </button>
                          ))}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {/* Pending Device File Preview */}
                  {pendingFile && (
                    <div className="mx-4 mb-2 flex items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs dark:border-indigo-800 dark:bg-indigo-950/40">
                      <div className="flex min-w-0 items-center gap-2 text-indigo-900 dark:text-indigo-100">
                        {renderAttachmentIcon(pendingFile.fileMimeType, pendingFile.fileName)}
                        <span className="truncate font-semibold">{pendingFile.fileName}</span>
                        <span className="shrink-0 font-mono text-[11px] opacity-80">
                          {formatFileSize(pendingFile.fileSizeBytes)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPendingFile(null)}
                        className="rounded-md p-1 text-indigo-700 hover:bg-indigo-100 dark:text-indigo-300 dark:hover:bg-indigo-900"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {(chatError || uploadProgress) && (
                    <div className="mx-4 mb-2 text-xs">
                      {uploadProgress && (
                        <p className="font-medium text-indigo-600 dark:text-indigo-400">
                          {uploadProgress}
                        </p>
                      )}
                      {chatError && (
                        <p className="font-medium text-rose-600 dark:text-rose-400">{chatError}</p>
                      )}
                    </div>
                  )}

                  {/* Chat Composer */}
                  <div className="border-t border-slate-200 p-3 dark:border-slate-800">
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      accept=".pdf,.ppt,.pptx,.pps,.ppsx,.doc,.docx,.txt,.md,.csv,.json,.tex,image/*"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleSelectDeviceFile(file);
                      }}
                    />
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void sendGroupMessage(draft, undefined, pendingFile);
                      }}
                      className="flex items-end gap-2"
                    >
                      <button
                        type="button"
                        disabled={readingFile || sendingMsg}
                        onClick={() => fileInputRef.current?.click()}
                        title="Send file from device"
                        className="rounded-xl border border-slate-200 bg-white p-2.5 text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      >
                        <Paperclip className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowAttachPicker((v) => !v)}
                        title="Share study material or past paper"
                        className="rounded-xl border border-slate-200 bg-white p-2.5 text-slate-600 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      >
                        <BookOpen className="h-4 w-4" />
                      </button>
                      <textarea
                        ref={draftInputRef}
                        rows={1}
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void sendGroupMessage(draft, undefined, pendingFile);
                          }
                        }}
                        placeholder={`Message ${activeGroup.name}...`}
                        className="max-h-28 min-h-[40px] flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                      <button
                        type="submit"
                        disabled={sendingMsg || (!draft.trim() && !pendingFile)}
                        className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-indigo-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <Send className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">Send</span>
                      </button>
                    </form>
                  </div>
                </div>
              )}

              {/* Tab 2: Shared Task List */}
              {activeTab === 'tasks' && (
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <SegmentedTabs
                      layoutGroup="group-tasks-filter"
                      size="xs"
                      value={taskFilter}
                      onChange={(val) => setTaskFilter(val as 'all' | 'active' | 'done')}
                      options={[
                        { id: 'all', label: `All (${groupTasks.length})` },
                        { id: 'active', label: `Active (${openTaskCount})` },
                        { id: 'done', label: `Done (${groupTasks.length - openTaskCount})` },
                      ]}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setTaskError(null);
                        setShowAddTask((v) => !v);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add Shared Task</span>
                    </button>
                  </div>

                  {showAddTask && (
                    <form
                      onSubmit={handleAddGroupTask}
                      className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-4 dark:border-slate-800 dark:bg-slate-950/60"
                    >
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="sm:col-span-2">
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                            Task Title *
                          </label>
                          <input
                            type="text"
                            required
                            value={taskTitle}
                            onChange={(e) => setTaskTitle(e.target.value)}
                            placeholder="e.g. Summarize Lecture 6 & 7 problem sets"
                            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                            Assign To
                          </label>
                          <select
                            value={taskAssigneeId}
                            onChange={(e) => setTaskAssigneeId(e.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          >
                            <option value="">Unassigned (anyone can pick up)</option>
                            {members.map((m) => (
                              <option key={m.uid} value={m.uid}>
                                {m.displayName}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="grid grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                              Priority
                            </label>
                            <select
                              value={taskPriority}
                              onChange={(e) => setTaskPriority(e.target.value as TaskPriority)}
                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                            >
                              <option value="high">High</option>
                              <option value="medium">Medium</option>
                              <option value="low">Low</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                              Due Date
                            </label>
                            <input
                              type="date"
                              value={taskDueDate}
                              onChange={(e) => setTaskDueDate(e.target.value)}
                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                            />
                          </div>
                        </div>
                        <div className="sm:col-span-2">
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                            Notes
                          </label>
                          <input
                            type="text"
                            value={taskNotes}
                            onChange={(e) => setTaskNotes(e.target.value)}
                            placeholder="Optional instructions or page references..."
                            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>
                      </div>
                      {taskError && (
                        <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                          {taskError}
                        </p>
                      )}
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowAddTask(false)}
                          className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingTask}
                          className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                        >
                          {savingTask ? 'Saving...' : 'Save Shared Task'}
                        </button>
                      </div>
                    </form>
                  )}

                  {filteredTasks.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 p-8 text-center dark:border-slate-800">
                      <ListChecks className="h-8 w-8 text-emerald-500" />
                      <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                        No shared tasks in this view
                      </p>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        Add group study milestones, assign sections to members, and track completion together.
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                      {filteredTasks.map((task) => {
                        const isDone = task.status === 'done';
                        const days = task.dueDate ? getDaysUntil(task.dueDate) : null;
                        const canDelete =
                          task.createdBy === user?.uid || activeGroup.creatorId === user?.uid;

                        return (
                          <div
                            key={task.id}
                            className="flex flex-wrap items-start justify-between gap-3 p-3.5 transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                          >
                            <div className="flex min-w-0 flex-1 items-start gap-3">
                              <button
                                type="button"
                                onClick={() => void handleCycleTaskStatus(task)}
                                className="mt-0.5 shrink-0 text-slate-500 hover:text-indigo-600 dark:text-slate-400"
                                title="Cycle task status"
                              >
                                {isDone ? (
                                  <CheckCircle2 className="h-4.5 w-4.5 text-emerald-600 dark:text-emerald-400" />
                                ) : task.status === 'in_progress' ? (
                                  <Clock className="h-4.5 w-4.5 text-amber-500" />
                                ) : (
                                  <Circle className="h-4.5 w-4.5" />
                                )}
                              </button>
                              <div className="min-w-0 flex-1">
                                <p
                                  className={`text-sm font-medium ${
                                    isDone
                                      ? 'line-through text-slate-400 dark:text-slate-500'
                                      : 'text-slate-900 dark:text-slate-100'
                                  }`}
                                >
                                  {task.title}
                                </p>
                                {task.notes && (
                                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                                    {task.notes}
                                  </p>
                                )}
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  <span className={`font-semibold ${PRIORITY_TEXT[task.priority]}`}>
                                    {task.priority}
                                  </span>
                                  {' · '}
                                  <span>
                                    {task.status === 'done'
                                      ? 'Done'
                                      : task.status === 'in_progress'
                                      ? 'In Progress'
                                      : 'To Do'}
                                  </span>
                                  {task.dueDate && (
                                    <>
                                      {' · '}
                                      <span
                                        className={
                                          days !== null && days < 0 && !isDone
                                            ? 'font-semibold text-rose-600 dark:text-rose-400'
                                            : ''
                                        }
                                      >
                                        <Calendar className="mr-1 inline h-3 w-3" />
                                        {formatReadableDate(task.dueDate)}
                                      </span>
                                    </>
                                  )}
                                  {' · Added by '}
                                  {task.createdByName}
                                </p>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <select
                                value={task.assigneeId || ''}
                                onChange={(e) => void handleAssignTask(task, e.target.value)}
                                aria-label="Assign group task"
                                className="max-w-[140px] rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                              >
                                <option value="">Unassigned</option>
                                {members.map((m) => (
                                  <option key={m.uid} value={m.uid}>
                                    {m.displayName}
                                  </option>
                                ))}
                              </select>
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteGroupTask(task)}
                                  className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                                  title="Delete shared task"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Tab 3: Group Members & Privacy Settings */}
              {activeTab === 'members' && (
                <div className="flex-1 overflow-y-auto p-4 space-y-5">
                  <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-4 dark:border-indigo-900/50 dark:bg-indigo-950/25">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-xs font-bold text-slate-900 dark:text-slate-100">
                          Private Invite Code
                        </p>
                        <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                          Only students with this code can join. Non-members cannot view or search this group.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 font-mono text-xs font-bold text-indigo-700 dark:border-indigo-800 dark:bg-slate-900 dark:text-indigo-300">
                          {activeGroup.inviteCode}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyInviteCode}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                        </button>
                        {activeGroup.creatorId === user?.uid && (
                          <button
                            type="button"
                            disabled={rotatingCode}
                            onClick={() => void handleRotateInviteCode()}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            title="Generate a new invite code and invalidate the old one"
                          >
                            <RefreshCw className={`h-3.5 w-3.5 ${rotatingCode ? 'animate-spin' : ''}`} />
                            <span>Reset Code</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 pb-2">
                      <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">
                        Group Roster ({members.length}/50)
                      </h3>
                      <button
                        type="button"
                        onClick={() => setShowInvitePeerModal(true)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        <UserPlus className="h-3.5 w-3.5" />
                        <span>Invite Classmate via DM</span>
                      </button>
                    </div>
                    <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                      {members.map((member) => {
                        const isSelf = member.uid === user?.uid;
                        const canRemove =
                          activeGroup.creatorId === user?.uid && !isSelf && member.role !== 'creator';
                        return (
                          <div
                            key={member.uid}
                            className="flex items-center justify-between gap-3 px-4 py-3"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                onViewProfile?.({
                                  uid: member.uid,
                                  fallbackName: member.displayName,
                                  fallbackPhotoURL: member.photoURL,
                                })
                              }
                              className="flex min-w-0 items-center gap-3 text-left hover:opacity-80"
                            >
                              <UserAvatar
                                name={member.displayName}
                                photoURL={member.photoURL}
                                size="sm"
                              />
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                                  {member.displayName}
                                  {isSelf ? ' (You)' : ''}
                                </p>
                                <p className="text-xs text-slate-500 dark:text-slate-400">
                                  {member.role === 'creator' ? 'Group Creator' : 'Member'} · Joined{' '}
                                  {formatTimestamp(member.joinedAt)}
                                </p>
                              </div>
                            </button>

                            <div className="flex shrink-0 items-center gap-2">
                              {!isSelf && onMessagePeer && (
                                <button
                                  type="button"
                                  onClick={() => onMessagePeer(member.uid)}
                                  className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  Message
                                </button>
                              )}
                              {canRemove && (
                                <button
                                  type="button"
                                  disabled={actionBusy}
                                  onClick={() => void handleRemoveMember(member.uid)}
                                  className="rounded-lg border border-rose-200 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950/40"
                                >
                                  Remove
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {actionError && (
                    <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                      {actionError}
                    </p>
                  )}

                  {/* Leave or Delete Group */}
                  <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
                    {activeGroup.creatorId === user?.uid ? (
                      !confirmDeleteGroup ? (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteGroup(true)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 px-3.5 py-2 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:border-rose-900/60 dark:text-rose-400 dark:hover:bg-rose-950/40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Delete Study Group</span>
                        </button>
                      ) : (
                        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-3 dark:border-rose-900/60 dark:bg-rose-950/30">
                          <p className="text-xs font-medium text-rose-800 dark:text-rose-200">
                            Permanently delete this study group and disable its invite code?
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => void handleDeleteGroup()}
                              className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                            >
                              {actionBusy ? 'Deleting...' : 'Confirm Delete'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteGroup(false)}
                              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )
                    ) : !confirmLeaveGroup ? (
                      <button
                        type="button"
                        onClick={() => setConfirmLeaveGroup(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        <span>Leave Study Group</span>
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3 dark:border-amber-900/60 dark:bg-amber-950/30">
                        <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
                          Leave &quot;{activeGroup.name}&quot;? You will need an invite code to rejoin.
                        </p>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => void handleLeaveGroup()}
                            className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                          >
                            {actionBusy ? 'Leaving...' : 'Confirm Leave'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmLeaveGroup(false)}
                            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {/* Create Study Group Modal */}
      <ModalShell open={showCreateModal} onClose={() => setShowCreateModal(false)}>
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              Create Private Study Group
            </h2>
            <button
              type="button"
              onClick={() => setShowCreateModal(false)}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <form onSubmit={handleCreateGroup} className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Group Name *
              </label>
              <input
                type="text"
                required
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder="e.g. CS301 Algorithms Exam Prep"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Course Code *
                </label>
                <input
                  type="text"
                  required
                  value={createCourseCode}
                  onChange={(e) => setCreateCourseCode(e.target.value.toUpperCase())}
                  placeholder="e.g. CS301"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 uppercase focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Course Title
                </label>
                <input
                  type="text"
                  value={createCourseTitle}
                  onChange={(e) => setCreateCourseTitle(e.target.value)}
                  placeholder="e.g. Data Structures"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
            </div>

            {profile?.courses?.length ? (
              <div className="flex flex-wrap gap-1.5">
                {profile.courses.slice(0, 6).map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setCreateCourseCode(code)}
                    className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold transition-colors ${
                      createCourseCode === code
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    {code}
                  </button>
                ))}
              </div>
            ) : null}

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Description
              </label>
              <textarea
                rows={2}
                value={createDescription}
                onChange={(e) => setCreateDescription(e.target.value)}
                placeholder="Weekly revision goals, problem-set discussions..."
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            {createError && (
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{createError}</p>
            )}

            <div className="flex justify-end gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingGroup}
                className="rounded-lg bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {creatingGroup ? 'Creating...' : 'Create Group'}
              </button>
            </div>
          </form>
        </div>
      </ModalShell>

      {/* Join by Invite Code Modal */}
      <ModalShell open={showJoinModal} onClose={() => setShowJoinModal(false)}>
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              Join Study Group
            </h2>
            <button
              type="button"
              onClick={() => setShowJoinModal(false)}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <form onSubmit={handleJoinGroup} className="mt-4 space-y-4">
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              Study groups are private and hidden from non-members. Enter the invite code shared by a group member to unlock the workspace.
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Invite Code *
              </label>
              <input
                type="text"
                required
                value={joinCodeInput}
                onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                placeholder="e.g. CS301-8K4M2P"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-sm font-semibold text-slate-900 uppercase focus:border-indigo-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            {joinError && (
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{joinError}</p>
            )}

            <div className="flex justify-end gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setShowJoinModal(false)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={joiningGroup}
                className="rounded-lg bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {joiningGroup ? 'Joining...' : 'Join Group'}
              </button>
            </div>
          </form>
        </div>
      </ModalShell>

      {/* Invite Classmate via Direct Message Modal */}
      <ModalShell open={showInvitePeerModal} onClose={() => setShowInvitePeerModal(false)}>
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Invite Classmates to {activeGroup?.name}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Sends your private invite code ({activeGroup?.inviteCode}) via direct message.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowInvitePeerModal(false)}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3">
            <input
              type="search"
              value={peerInviteSearch}
              onChange={(e) => setPeerInviteSearch(e.target.value)}
              placeholder="Search classmates by name, program, or course..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-indigo-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div className="mt-3 max-h-72 divide-y divide-slate-200 overflow-y-auto rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
            {filteredInvitePeers.length === 0 ? (
              <p className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No additional public classmates found to invite. You can copy the invite code anytime.
              </p>
            ) : (
              filteredInvitePeers.map((peer) => {
                const sent = Boolean(invitedPeerUids[peer.uid]);
                return (
                  <div key={peer.uid} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <UserAvatar name={peer.displayName} photoURL={peer.photoURL} size="sm" />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {peer.displayName}
                        </p>
                        <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                          {peer.program}
                          {peer.courses.length > 0 ? ` · ${peer.courses.slice(0, 3).join(', ')}` : ''}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={sent || invitingPeerUid === peer.uid}
                      onClick={() => void handleInvitePeerViaDm(peer)}
                      className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                        sent
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                          : 'bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50'
                      }`}
                    >
                      {sent ? 'Invited' : invitingPeerUid === peer.uid ? 'Sending...' : 'Send Invite'}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </ModalShell>

      <MaterialViewerModal
        open={viewerModal.open}
        onClose={() => setViewerModal({ open: false, loading: false, error: null })}
        title={viewerModal.fileName || 'Group Chat Attachment'}
        courseCode={activeGroup?.courseCode}
        authorName={viewerModal.senderName}
        fileName={viewerModal.fileName}
        fileMimeType={viewerModal.fileMimeType}
        fileSizeBytes={viewerModal.fileSizeBytes}
        dataUrl={viewerModal.dataUrl}
        contentText={viewerModal.contentText}
        loadingAttachment={viewerModal.loading}
        attachmentError={viewerModal.error}
      />
    </div>
  );
}
