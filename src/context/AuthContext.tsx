import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { doc, getDoc, getDocFromCache, onSnapshot, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import {
  auth,
  clearQuotaExceeded,
  db,
  googleProvider,
  handleFirestoreError,
  handleSnapshotError,
  isFirestoreQuotaError,
  notifyQuotaExceeded,
  OperationType,
  subscribeQuotaExceeded,
} from '../lib/firebase';
import { isVerifiedAdmin } from '../lib/admin';
import { isSafeAvatarUrl, MAX_PHOTO_URL_LENGTH } from '../lib/avatar';
import { clampString } from '../lib/utils';
import type { BlockedUserRecord, PlatformConfigRecord, StudentProfile } from '../types';

export interface SignUpWithEmailPayload {
  displayName: string;
  email: string;
  password: string;
  university?: string;
  program?: string;
  yearOfStudy?: string;
}

interface PendingProfileDetails {
  displayName?: string;
  university?: string;
  program?: string;
  yearOfStudy?: string;
}

interface AuthContextValue {
  user: User | null;
  profile: StudentProfile | null;
  isAdmin: boolean;
  blockedRecord: BlockedUserRecord | null;
  platformConfig: PlatformConfigRecord | null;
  quotaExceeded: boolean;
  dismissQuotaExceeded: () => void;
  loading: boolean;
  authError: string | null;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
  clearAuthError: () => void;
  signInWithGoogle: () => Promise<void>;
  signUpWithEmail: (payload: SignUpWithEmailPayload) => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  sendPasswordReset: (email: string) => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  refreshVerificationStatus: (silent?: boolean) => Promise<boolean>;
  logout: () => Promise<void>;
  updateProfileData: (updates: Partial<Omit<StudentProfile, 'uid' | 'createdAt' | 'updatedAt'>>) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const PENDING_PROFILE_PREFIX = 'scholaryx_pending_profile_';

function formatAuthError(err: unknown): string {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in or resetting your password.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please check your credentials or reset your password.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact support for assistance.';
    case 'auth/too-many-requests':
      return 'Too many attempts detected. Please wait a moment before trying again.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled yet in Firebase Authentication. Enable the Email/Password provider in Firebase Console (Authentication -> Sign-in method).';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in popup was closed before completing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser. Allow popups in browser settings or sign in with your email and password.';
    case 'auth/web-storage-unsupported':
      return 'Browser storage is disabled (such as strict Private Browsing). Enable cookies/website data or open in standard Safari.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists for this email with a different sign-in method. Sign in with your original method.';
    case 'auth/network-request-failed':
      return 'Network error while connecting to authentication servers. Check your internet connection.';
    default:
      return err instanceof Error ? err.message : 'Authentication failed.';
  }
}

function readPendingProfile(uid: string): PendingProfileDetails | null {
  try {
    const raw = localStorage.getItem(`${PENDING_PROFILE_PREFIX}${uid}`);
    if (!raw) return null;
    return JSON.parse(raw) as PendingProfileDetails;
  } catch {
    return null;
  }
}

function writePendingProfile(uid: string, details: PendingProfileDetails): void {
  try {
    localStorage.setItem(`${PENDING_PROFILE_PREFIX}${uid}`, JSON.stringify(details));
  } catch {
    // Ignore storage quota errors
  }
}

function clearPendingProfile(uid: string): void {
  try {
    localStorage.removeItem(`${PENDING_PROFILE_PREFIX}${uid}`);
  } catch {
    // Ignore
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [blockedRecord, setBlockedRecord] = useState<BlockedUserRecord | null>(null);
  const [platformConfig, setPlatformConfig] = useState<PlatformConfigRecord | null>(null);
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = typeof window !== 'undefined' ? window.localStorage.getItem('scholaris_theme') : null;
      return saved === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  const unsubProfileRef = useRef<(() => void) | undefined>(undefined);
  const unsubBlockRef = useRef<(() => void) | undefined>(undefined);
  const unsubConfigRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => subscribeQuotaExceeded(setQuotaExceeded), []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('scholaris_theme', theme);
      }
    } catch {
      // Ignore storage errors in Private Browsing or restricted iOS WebViews
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  };

  const clearAuthError = useCallback(() => {
    setAuthError(null);
  }, []);

  const dismissQuotaExceeded = useCallback(() => {
    clearQuotaExceeded();
  }, []);

  const clearSubscriptions = useCallback(() => {
    if (unsubProfileRef.current) {
      unsubProfileRef.current();
      unsubProfileRef.current = undefined;
    }
    if (unsubBlockRef.current) {
      unsubBlockRef.current();
      unsubBlockRef.current = undefined;
    }
    if (unsubConfigRef.current) {
      unsubConfigRef.current();
      unsubConfigRef.current = undefined;
    }
  }, []);

  const provisionAndSubscribe = useCallback(async (firebaseUser: User) => {
    clearSubscriptions();

    setUser(firebaseUser);
    setAuthError(null);

    // Firestore rules mandate email_verified == true before creating or updating records.
    if (!firebaseUser.emailVerified) {
      setProfile(null);
      setBlockedRecord(null);
      setPlatformConfig(null);
      setLoading(false);
      return;
    }

    const adminUser = isVerifiedAdmin(firebaseUser);

    try {
      // Listen for platform announcement config
      unsubConfigRef.current = onSnapshot(
        doc(db, 'appConfig', 'platform'),
        (snap) => {
          if (snap.exists()) {
            setPlatformConfig(snap.data() as PlatformConfigRecord);
          } else {
            setPlatformConfig(null);
          }
        },
        () => {
          setPlatformConfig(null);
        }
      );

      // Subscribe to block status for non-admin users without issuing a duplicate getDoc
      if (!adminUser) {
        const blockRef = doc(db, 'blockedUsers', firebaseUser.uid);
        let cachedBlocked = false;
        try {
          const cachedSnap = await getDocFromCache(blockRef);
          if (cachedSnap.exists()) {
            cachedBlocked = true;
            setBlockedRecord({ id: cachedSnap.id, ...(cachedSnap.data() as Omit<BlockedUserRecord, 'id'>) });
          }
        } catch {
          // Not in cache yet
        }

        unsubBlockRef.current = onSnapshot(
          blockRef,
          (snap) => {
            if (snap.exists()) {
              setBlockedRecord({ id: snap.id, ...(snap.data() as Omit<BlockedUserRecord, 'id'>) });
            } else {
              setBlockedRecord(null);
            }
          },
          (err) => {
            if (isFirestoreQuotaError(err)) {
              notifyQuotaExceeded();
            }
          }
        );

        if (cachedBlocked) {
          setProfile(null);
          setLoading(false);
          return;
        }
      } else {
        setBlockedRecord(null);
      }

      const pending = readPendingProfile(firebaseUser.uid);
      const emailPrefixName = firebaseUser.email ? firebaseUser.email.split('@')[0] : 'University Student';
      const resolvedName = clampString(
        pending?.displayName || firebaseUser.displayName || emailPrefixName || 'University Student',
        120
      );

      const userRef = doc(db, 'users', firebaseUser.uid);
      const profileRef = doc(db, 'profiles', firebaseUser.uid);

      try {
        let userExists = false;
        try {
          const cachedUser = await getDocFromCache(userRef);
          userExists = cachedUser.exists();
        } catch {
          // Not in cache
        }

        if (!userExists) {
          const userSnap = await getDoc(userRef);
          if (!userSnap.exists()) {
            const userPayload: Record<string, unknown> = {
              uid: firebaseUser.uid,
              email: clampString(firebaseUser.email || 'student@university.edu', 200),
              displayName: resolvedName,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            if (firebaseUser.photoURL && isSafeAvatarUrl(firebaseUser.photoURL)) {
              userPayload.photoURL = clampString(firebaseUser.photoURL, MAX_PHOTO_URL_LENGTH);
            }
            await setDoc(userRef, userPayload);
          }
        }

        let profileExists = false;
        try {
          const cachedProfile = await getDocFromCache(profileRef);
          if (cachedProfile.exists()) {
            profileExists = true;
            setProfile(cachedProfile.data() as StudentProfile);
          }
        } catch {
          // Not in cache
        }

        if (!profileExists) {
          const profileSnap = await getDoc(profileRef);
          if (!profileSnap.exists()) {
            const profilePayload: Record<string, unknown> = {
              uid: firebaseUser.uid,
              displayName: resolvedName,
              university: clampString(pending?.university || 'State University', 150) || 'State University',
              program: clampString(pending?.program || 'Undergraduate Studies', 150) || 'Undergraduate Studies',
              yearOfStudy: clampString(pending?.yearOfStudy || 'Year 1', 40) || 'Year 1',
              bio: '',
              courses: [],
              studyInterests: [],
              isPublic: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            if (firebaseUser.photoURL && isSafeAvatarUrl(firebaseUser.photoURL)) {
              profilePayload.photoURL = clampString(firebaseUser.photoURL, MAX_PHOTO_URL_LENGTH);
            }
            await setDoc(profileRef, profilePayload);
          } else {
            setProfile(profileSnap.data() as StudentProfile);
          }
        }

        clearPendingProfile(firebaseUser.uid);
      } catch (provisionErr) {
        if (isFirestoreQuotaError(provisionErr)) {
          notifyQuotaExceeded();
          try {
            const fallbackProfile = await getDocFromCache(profileRef);
            if (fallbackProfile.exists()) {
              setProfile(fallbackProfile.data() as StudentProfile);
            }
          } catch {
            // No cached profile available
          }
          setLoading(false);
          return;
        }
        throw provisionErr;
      }

      unsubProfileRef.current = onSnapshot(
        profileRef,
        (snap) => {
          if (snap.exists()) {
            setProfile(snap.data() as StudentProfile);
          }
          setLoading(false);
        },
        (err) => {
          setLoading(false);
          handleSnapshotError(err, OperationType.GET, `profiles/${firebaseUser.uid}`);
        }
      );
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        notifyQuotaExceeded();
        setLoading(false);
        return;
      }
      console.error('Auth provisioning error:', err);
      setAuthError(err instanceof Error ? err.message : 'Unable to initialize student account.');
      setLoading(false);
    }
  }, [clearSubscriptions]);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      clearSubscriptions();

      if (!firebaseUser) {
        setUser(null);
        setProfile(null);
        setBlockedRecord(null);
        setPlatformConfig(null);
        setLoading(false);
        return;
      }

      await provisionAndSubscribe(firebaseUser);
    });

    return () => {
      unsubAuth();
      clearSubscriptions();
    };
  }, [provisionAndSubscribe, clearSubscriptions]);

  const signInWithGoogle = async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  };

  const signUpWithEmail = async (payload: SignUpWithEmailPayload) => {
    setAuthError(null);
    const cleanEmail = payload.email.trim();
    const cleanName = clampString(payload.displayName || cleanEmail.split('@')[0] || 'Student', 120);

    try {
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, payload.password);
      writePendingProfile(cred.user.uid, {
        displayName: cleanName,
        university: payload.university ? clampString(payload.university, 150) : undefined,
        program: payload.program ? clampString(payload.program, 150) : undefined,
        yearOfStudy: payload.yearOfStudy ? clampString(payload.yearOfStudy, 40) : undefined,
      });

      await updateProfile(cred.user, { displayName: cleanName });
      await sendEmailVerification(cred.user);
      setUser(cred.user);
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  };

  const signInWithEmail = async (email: string, password: string) => {
    setAuthError(null);
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  };

  const sendPasswordReset = async (email: string) => {
    setAuthError(null);
    try {
      await sendPasswordResetEmail(auth, email.trim());
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  };

  const resendVerificationEmail = async () => {
    setAuthError(null);
    if (!auth.currentUser) {
      throw new Error('No active user session found.');
    }
    try {
      await sendEmailVerification(auth.currentUser);
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  };

  const refreshVerificationStatus = async (silent = false): Promise<boolean> => {
    if (!silent) setAuthError(null);
    const current = auth.currentUser;
    if (!current) return false;
    try {
      await current.reload();
      await current.getIdToken(true);
      const refreshedUser = auth.currentUser;
      if (refreshedUser?.emailVerified) {
        await provisionAndSubscribe(refreshedUser);
        return true;
      }
      if (!silent) {
        setAuthError('Your email is not verified yet. Open the verification link sent to your inbox, then click Continue.');
      }
      return false;
    } catch (err) {
      if (!silent) {
        const msg = formatAuthError(err);
        setAuthError(msg);
      }
      return false;
    }
  };

  const logout = async () => {
    setAuthError(null);
    await signOut(auth);
  };

  const updateProfileData = async (
    updates: Partial<Omit<StudentProfile, 'uid' | 'createdAt' | 'updatedAt'>>
  ) => {
    if (!user) throw new Error('You must be signed in.');
    const path = `profiles/${user.uid}`;
    try {
      const sanitized: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (updates.displayName !== undefined) sanitized.displayName = clampString(updates.displayName || 'Student', 120);
      if (updates.university !== undefined) sanitized.university = clampString(updates.university, 150);
      if (updates.program !== undefined) sanitized.program = clampString(updates.program, 150);
      if (updates.yearOfStudy !== undefined) sanitized.yearOfStudy = clampString(updates.yearOfStudy, 40);
      if (updates.bio !== undefined) sanitized.bio = clampString(updates.bio, 600);
      if (updates.courses !== undefined) {
        sanitized.courses = updates.courses
          .map((c) => clampString(c.toUpperCase(), 24))
          .filter(Boolean)
          .slice(0, 15);
      }
      if (updates.studyInterests !== undefined) {
        sanitized.studyInterests = updates.studyInterests
          .map((s) => clampString(s, 60))
          .filter(Boolean)
          .slice(0, 10);
      }
      if (updates.isPublic !== undefined) sanitized.isPublic = Boolean(updates.isPublic);
      if (updates.photoURL !== undefined) {
        const cleaned = clampString(updates.photoURL, MAX_PHOTO_URL_LENGTH);
        if (cleaned === '') {
          sanitized.photoURL = '';
        } else if (isSafeAvatarUrl(cleaned)) {
          sanitized.photoURL = cleaned;
        } else {
          throw new Error('Profile picture must be a valid image file or https:// image URL.');
        }
      }

      await updateDoc(doc(db, 'profiles', user.uid), sanitized);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  };

  const isAdmin = isVerifiedAdmin(user);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        isAdmin,
        blockedRecord,
        platformConfig,
        quotaExceeded,
        dismissQuotaExceeded,
        loading,
        authError,
        theme,
        toggleTheme,
        clearAuthError,
        signInWithGoogle,
        signUpWithEmail,
        signInWithEmail,
        sendPasswordReset,
        resendVerificationEmail,
        refreshVerificationStatus,
        logout,
        updateProfileData,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
