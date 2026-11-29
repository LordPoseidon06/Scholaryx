import React, { useEffect, useState } from 'react';
import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  limit,
  query,
  where,
} from 'firebase/firestore';
import {
  ArrowLeft,
  BookOpen,
  Download,
  Expand,
  FileStack,
  GraduationCap,
  Lock,
  MessageSquare,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useAuth } from '../context/AuthContext';
import { isSafeAvatarUrl } from '../lib/avatar';
import { db, isFirestoreQuotaError, notifyQuotaExceeded } from '../lib/firebase';
import { formatTimestamp, getInitials, getTimestampMillis } from '../lib/utils';
import type { PastQuestion, StudentProfile, StudyMaterial } from '../types';
import { EASE_OUT_EXPO, ModalShell } from './MotionPrimitives';
import { UserAvatar } from './UserAvatar';

export interface PeerProfileTarget {
  uid: string;
  fallbackName?: string;
  fallbackPhotoURL?: string | null;
  fallbackUniversity?: string;
  fallbackProgram?: string;
  knownProfile?: StudentProfile | null;
  openPhotoImmediately?: boolean;
}

interface SharedResourcePreview {
  kind: 'material' | 'pastQuestion';
  id: string;
  title: string;
  courseCode: string;
  subtitle: string;
  createdAtMs: number;
}

const profileMemoryCache = new Map<string, StudentProfile>();
const resourcesMemoryCache = new Map<string, SharedResourcePreview[]>();

interface ProfilePhotoLightboxProps {
  open: boolean;
  onClose: () => void;
  name: string;
  subtitle?: string;
  photoURL?: string | null;
}

export function ProfilePhotoLightbox({
  open,
  onClose,
  name,
  subtitle,
  photoURL,
}: ProfilePhotoLightboxProps) {
  const [zoom, setZoom] = useState(1);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setZoom(1);
    setImgFailed(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, photoURL]);

  const validPhotoUrl = !imgFailed && isSafeAvatarUrl(photoURL) ? photoURL!.trim() : null;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          className="fixed inset-0 z-[70] flex flex-col bg-slate-950/95 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={`${name} profile picture`}
        >
          {/* Top Bar */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex items-center justify-between gap-4 border-b border-white/10 px-4 py-3 text-white sm:px-6"
          >
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Back"
              >
                <ArrowLeft className="h-5 w-5" />
              </button>
              <div className="min-w-0">
                <p className="truncate font-display text-sm font-semibold text-white">
                  {name || 'Student'}
                </p>
                {subtitle && (
                  <p className="truncate text-xs text-slate-400">{subtitle}</p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {validPhotoUrl && (
                <>
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.25).toFixed(2))))}
                    className="rounded-lg p-2 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                    title="Zoom out"
                    aria-label="Zoom out"
                  >
                    <ZoomOut className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom(1)}
                    className="rounded-lg px-2 py-1 font-mono text-xs text-slate-300 tabular-nums hover:bg-white/10 hover:text-white"
                    title="Reset zoom"
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                    className="rounded-lg p-2 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                    title="Zoom in"
                    aria-label="Zoom in"
                  >
                    <ZoomIn className="h-4 w-4" />
                  </button>
                  <a
                    href={validPhotoUrl}
                    download={`${(name || 'student').replace(/[^a-z0-9_-]+/gi, '_')}_photo.jpg`}
                    className="rounded-lg p-2 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                    title="Download profile photo"
                    aria-label="Download profile photo"
                  >
                    <Download className="h-4 w-4" />
                  </a>
                </>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-2 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Close photo view"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          {/* Centered Photo Stage */}
          <div className="flex flex-1 items-center justify-center overflow-auto p-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.2, ease: EASE_OUT_EXPO }}
              onClick={(e) => e.stopPropagation()}
              className="flex flex-col items-center justify-center"
            >
              {validPhotoUrl ? (
                <img
                  src={validPhotoUrl}
                  alt={`${name || 'Student'} profile picture`}
                  referrerPolicy="no-referrer"
                  onError={() => setImgFailed(true)}
                  style={{
                    transform: `scale(${zoom})`,
                    transformOrigin: 'center center',
                  }}
                  className="max-h-[76vh] max-w-[90vw] rounded-2xl object-contain shadow-2xl transition-transform duration-150"
                />
              ) : (
                <div className="flex flex-col items-center justify-center space-y-4 text-center">
                  <div className="flex h-52 w-52 items-center justify-center rounded-full bg-blue-700 font-display text-6xl font-bold text-white shadow-2xl ring-4 ring-white/15 sm:h-64 sm:w-64">
                    {getInitials(name || 'ST')}
                  </div>
                  <p className="text-sm text-slate-400">
                    No profile picture uploaded yet
                  </p>
                </div>
              )}
            </motion.div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

interface PeerProfileModalProps {
  target: PeerProfileTarget | null;
  onClose: () => void;
  onMessagePeer?: (uid: string) => void;
  onOpenMaterial?: (materialId: string) => void;
  onOpenQuestion?: (questionId: string) => void;
}

export function PeerProfileModal({
  target,
  onClose,
  onMessagePeer,
  onOpenMaterial,
  onOpenQuestion,
}: PeerProfileModalProps) {
  const { user, profile: myProfile } = useAuth();
  const [loadedProfile, setLoadedProfile] = useState<StudentProfile | null>(null);
  const [profilePrivate, setProfilePrivate] = useState(false);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [sharedItems, setSharedItems] = useState<SharedResourcePreview[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);
  const [photoLightboxOpen, setPhotoLightboxOpen] = useState(false);

  useEffect(() => {
    if (!target) {
      setLoadedProfile(null);
      setProfilePrivate(false);
      setSharedItems([]);
      setPhotoLightboxOpen(false);
      return;
    }

    setPhotoLightboxOpen(Boolean(target.openPhotoImmediately));

    // If viewing own profile, use AuthContext profile immediately
    if (user && target.uid === user.uid && myProfile) {
      setLoadedProfile(myProfile);
      setProfilePrivate(false);
      setLoadingProfile(false);
    } else if (target.knownProfile) {
      profileMemoryCache.set(target.uid, target.knownProfile);
      setLoadedProfile(target.knownProfile);
      setProfilePrivate(false);
      setLoadingProfile(false);
    } else if (profileMemoryCache.has(target.uid)) {
      setLoadedProfile(profileMemoryCache.get(target.uid)!);
      setProfilePrivate(false);
      setLoadingProfile(false);
    } else {
      setLoadedProfile(null);
      setProfilePrivate(false);
      setLoadingProfile(true);

      let cancelled = false;
      const profileRef = doc(db, 'profiles', target.uid);

      const load = async () => {
        try {
          try {
            const cached = await getDocFromCache(profileRef);
            if (!cancelled && cached.exists()) {
              const data = cached.data() as StudentProfile;
              profileMemoryCache.set(target.uid, data);
              setLoadedProfile(data);
              setLoadingProfile(false);
              return;
            }
          } catch {
            // Not in cache
          }

          const snap = await getDoc(profileRef);
          if (cancelled) return;
          if (snap.exists()) {
            const data = snap.data() as StudentProfile;
            profileMemoryCache.set(target.uid, data);
            setLoadedProfile(data);
            setProfilePrivate(false);
          } else {
            setProfilePrivate(true);
          }
        } catch (err) {
          if (cancelled) return;
          if (isFirestoreQuotaError(err)) {
            notifyQuotaExceeded();
          } else {
            // Public profile may be disabled (`isPublic == false`) or missing
            setProfilePrivate(true);
          }
        } finally {
          if (!cancelled) setLoadingProfile(false);
        }
      };

      void load();
      return () => {
        cancelled = true;
      };
    }
  }, [target, user, myProfile]);

  useEffect(() => {
    if (!target || !user) return;
    if (resourcesMemoryCache.has(target.uid)) {
      setSharedItems(resourcesMemoryCache.get(target.uid)!);
      setLoadingResources(false);
      return;
    }

    let cancelled = false;
    setLoadingResources(true);

    const fetchShared = async () => {
      try {
        const [matSnap, pqSnap] = await Promise.all([
          getDocs(
            query(
              collection(db, 'studyMaterials'),
              where('authorId', '==', target.uid),
              where('visibility', 'in', ['course', 'public']),
              limit(6)
            )
          ),
          getDocs(
            query(
              collection(db, 'pastQuestions'),
              where('authorId', '==', target.uid),
              where('isPublic', '==', true),
              limit(6)
            )
          ),
        ]);

        if (cancelled) return;

        const matList: SharedResourcePreview[] = matSnap.docs.map((d) => {
          const data = d.data() as StudyMaterial;
          return {
            kind: 'material',
            id: d.id,
            title: data.title,
            courseCode: data.courseCode,
            subtitle: `${data.materialType} · ${formatTimestamp(data.createdAt)}`,
            createdAtMs: getTimestampMillis(data.createdAt),
          };
        });

        const pqList: SharedResourcePreview[] = pqSnap.docs.map((d) => {
          const data = d.data() as PastQuestion;
          return {
            kind: 'pastQuestion',
            id: d.id,
            title: data.title,
            courseCode: data.courseCode,
            subtitle: `${data.examType} ${data.examYear} · ${formatTimestamp(data.createdAt)}`,
            createdAtMs: getTimestampMillis(data.createdAt),
          };
        });

        const merged = [...matList, ...pqList]
          .sort((a, b) => b.createdAtMs - a.createdAtMs)
          .slice(0, 6);

        resourcesMemoryCache.set(target.uid, merged);
        setSharedItems(merged);
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          notifyQuotaExceeded();
        }
      } finally {
        if (!cancelled) setLoadingResources(false);
      }
    };

    void fetchShared();
    return () => {
      cancelled = true;
    };
  }, [target, user]);

  const effectiveName =
    loadedProfile?.displayName || target?.fallbackName || 'Student';
  const effectivePhoto =
    loadedProfile?.photoURL ?? target?.fallbackPhotoURL ?? null;
  const effectiveUniversity =
    loadedProfile?.university || target?.fallbackUniversity || '';
  const effectiveProgram =
    loadedProfile?.program || target?.fallbackProgram || '';
  const effectiveYear = loadedProfile?.yearOfStudy || '';
  const isMe = Boolean(user && target && target.uid === user.uid);
  const myCourses = myProfile?.courses || [];
  const theirCourses = loadedProfile?.courses || [];
  const sharedCourses = theirCourses.filter((c) => myCourses.includes(c));

  const subtitleLine = [effectiveUniversity, effectiveProgram, effectiveYear]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <ModalShell
        open={Boolean(target) && !photoLightboxOpen}
        onClose={onClose}
        maxWidthClass="max-w-lg"
      >
        {target && (
          <div className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
            {/* Header Bar */}
            <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-200 bg-white/95 px-5 py-3.5 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/95">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <GraduationCap className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>{isMe ? 'Your Public Profile' : 'Student Profile'}</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                aria-label="Close student profile"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* WhatsApp-Style Hero Identity Section */}
            <div className="flex flex-col items-center border-b border-slate-200 bg-slate-50/70 px-6 py-6 text-center dark:border-slate-800 dark:bg-slate-950/60">
              <button
                type="button"
                onClick={() => setPhotoLightboxOpen(true)}
                className="group relative rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-2"
                title="View profile picture"
                aria-label={`View ${effectiveName} profile picture`}
              >
                <UserAvatar
                  name={effectiveName}
                  photoURL={effectivePhoto}
                  size="xl"
                  variant="blue"
                  className="ring-4 ring-white shadow-md transition-transform duration-200 group-hover:scale-[1.03] dark:ring-slate-800"
                />
                <span className="absolute bottom-0.5 right-0.5 flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-700 shadow-sm transition-colors group-hover:bg-indigo-600 group-hover:text-white dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                  <Expand className="h-3.5 w-3.5" />
                </span>
              </button>

              <p className="mt-2 text-[11px] text-slate-400 dark:text-slate-500">
                Tap photo to view full screen
              </p>

              <h2 className="mt-2 font-display text-xl font-bold text-slate-900 dark:text-slate-100">
                {effectiveName}
              </h2>

              {subtitleLine ? (
                <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {subtitleLine}
                </p>
              ) : loadingProfile ? (
                <div className="skeleton-shimmer mt-2 h-3.5 w-48 rounded" />
              ) : null}

              {/* Quick Actions */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                {!isMe && onMessagePeer && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onMessagePeer(target.uid);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 whitespace-nowrap"
                  >
                    <MessageSquare className="h-3.5 w-3.5" />
                    Message
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPhotoLightboxOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Expand className="h-3.5 w-3.5" />
                  View Photo
                </button>
              </div>
            </div>

            {/* Profile Details */}
            <div className="divide-y divide-slate-200 px-6 dark:divide-slate-800">
              {loadingProfile ? (
                <div className="space-y-3 py-5">
                  <div className="skeleton-shimmer h-3 w-24 rounded" />
                  <div className="skeleton-shimmer h-4 w-full rounded" />
                  <div className="skeleton-shimmer h-4 w-3/4 rounded" />
                </div>
              ) : profilePrivate && !loadedProfile ? (
                <div className="flex items-start gap-3 py-5 text-xs text-slate-500 dark:text-slate-400">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                  <p className="leading-relaxed">
                    This student keeps their full directory bio private. You can still view their shared uploads below or send them a message.
                  </p>
                </div>
              ) : (
                <>
                  {/* About / Academic Bio */}
                  <div className="py-4">
                    <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      About
                    </h3>
                    <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                      {loadedProfile?.bio?.trim()
                        ? loadedProfile.bio
                        : 'No academic bio added yet.'}
                    </p>
                  </div>

                  {/* Courses & Interests */}
                  {(theirCourses.length > 0 || (loadedProfile?.studyInterests?.length || 0) > 0) && (
                    <div className="space-y-3 py-4">
                      {theirCourses.length > 0 && (
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                              Enrolled Courses ({theirCourses.length})
                            </h3>
                            {!isMe && sharedCourses.length > 0 && (
                              <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                                {sharedCourses.length} shared with you
                              </span>
                            )}
                          </div>
                          <p className="mt-1.5 font-mono text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                            {theirCourses.map((code, idx) => {
                              const isShared = !isMe && myCourses.includes(code);
                              return (
                                <React.Fragment key={code}>
                                  {idx > 0 && (
                                    <span className="mx-1.5 text-slate-300 dark:text-slate-600">·</span>
                                  )}
                                  <span
                                    className={
                                      isShared
                                        ? 'font-bold text-indigo-700 dark:text-indigo-300'
                                        : ''
                                    }
                                  >
                                    {code}
                                  </span>
                                </React.Fragment>
                              );
                            })}
                          </p>
                        </div>
                      )}

                      {loadedProfile?.studyInterests && loadedProfile.studyInterests.length > 0 && (
                        <div>
                          <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                            Study Interests
                          </h3>
                          <p className="mt-1 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                            {loadedProfile.studyInterests.join(' · ')}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Shared Materials & Past Papers */}
              <div className="py-4">
                <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  Shared Study Materials &amp; Past Papers
                </h3>

                {loadingResources ? (
                  <div className="mt-3 space-y-2">
                    <div className="skeleton-shimmer h-10 rounded-lg" />
                    <div className="skeleton-shimmer h-10 rounded-lg" />
                  </div>
                ) : sharedItems.length === 0 ? (
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                    No public uploads from this student yet.
                  </p>
                ) : (
                  <div className="mt-2.5 divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/60 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/60">
                    {sharedItems.map((item) => (
                      <button
                        key={`${item.kind}_${item.id}`}
                        type="button"
                        onClick={() => {
                          onClose();
                          if (item.kind === 'material') {
                            onOpenMaterial?.(item.id);
                          } else {
                            onOpenQuestion?.(item.id);
                          }
                        }}
                        className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-slate-100/80 dark:hover:bg-slate-800/60"
                      >
                        {item.kind === 'material' ? (
                          <BookOpen className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />
                        ) : (
                          <FileStack className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {item.title}
                          </p>
                          <p className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {item.courseCode} · {item.subtitle}
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </ModalShell>

      <ProfilePhotoLightbox
        open={Boolean(target) && photoLightboxOpen}
        onClose={() => {
          if (target?.openPhotoImmediately) {
            onClose();
          } else {
            setPhotoLightboxOpen(false);
          }
        }}
        name={effectiveName}
        subtitle={subtitleLine}
        photoURL={effectivePhoto}
      />
    </>
  );
}
