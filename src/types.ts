export type NavSection =
  | 'overview'
  | 'past-questions'
  | 'materials'
  | 'ai-studio'
  | 'calendar'
  | 'tasks'
  | 'study-groups'
  | 'progress'
  | 'peers'
  | 'profile'
  | 'admin';

export interface UserAccount {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StudentProfile {
  uid: string;
  displayName: string;
  university: string;
  program: string;
  yearOfStudy: string;
  bio?: string;
  courses: string[];
  studyInterests?: string[];
  photoURL?: string;
  isPublic: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Enrollment {
  id: string;
  ownerId: string;
  courseCode: string;
  courseTitle: string;
  instructor?: string;
  credits: number;
  targetGrade: number;
  currentScore: number;
  completedModules: number;
  totalModules: number;
  semester?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type SemesterOption = 'Fall' | 'Spring' | 'Summer' | 'Semester 1' | 'Semester 2';
export type ExamTypeOption = 'Midterm' | 'Final' | 'Quiz' | 'Assignment' | 'Lab Exam';

export interface PastQuestion {
  id: string;
  authorId: string;
  authorName: string;
  courseCode: string;
  courseTitle: string;
  university?: string;
  examYear: number;
  semester: SemesterOption;
  examType: ExamTypeOption;
  title: string;
  questionText: string;
  solutionText?: string;
  fileName?: string;
  fileMimeType?: string;
  fileDataUrl?: string;
  fileSizeBytes?: number;
  fileChunkCount?: number;
  isPublic: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PastQuestionComment {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt?: unknown;
}

export type MaterialTypeOption = 'Notes' | 'Slides' | 'Cheat Sheet' | 'Lab Guide' | 'Reading';
export type MaterialVisibility = 'course' | 'public' | 'private';

export interface StudyMaterial {
  id: string;
  authorId: string;
  authorName: string;
  courseCode: string;
  courseTitle: string;
  materialType: MaterialTypeOption;
  title: string;
  description?: string;
  contentText: string;
  aiSummary?: string;
  fileName?: string;
  fileMimeType?: string;
  fileDataUrl?: string;
  fileSizeBytes?: number;
  fileChunkCount?: number;
  externalUrl?: string;
  visibility: MaterialVisibility;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type AnnotationColor = 'amber' | 'emerald' | 'blue' | 'rose';

export interface HighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MaterialAnnotation {
  id: string;
  authorId: string;
  materialId: string;
  kind: 'highlight' | 'note';
  pageNumber: number;
  color: AnnotationColor;
  selectedText?: string;
  noteText?: string;
  rects?: HighlightRect[];
  x?: number;
  y?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type TaskPriority = 'low' | 'medium' | 'high';
export type TaskStatus = 'todo' | 'in_progress' | 'done';

export interface StudyTask {
  id: string;
  ownerId: string;
  title: string;
  courseCode?: string;
  priority: TaskPriority;
  status: TaskStatus;
  dueDate?: string;
  estimatedMinutes?: number;
  notes?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type CalendarEventType = 'assignment' | 'exam' | 'lecture' | 'study_session';

export interface CalendarEvent {
  id: string;
  ownerId: string;
  title: string;
  courseCode?: string;
  eventType: CalendarEventType;
  date: string;
  startTime?: string;
  location?: string;
  description?: string;
  completed: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StudyLog {
  id: string;
  ownerId: string;
  courseCode: string;
  topic?: string;
  durationMinutes: number;
  loggedDate: string;
  createdAt?: unknown;
}

export interface QuizAttempt {
  id: string;
  ownerId: string;
  title: string;
  courseCode?: string;
  difficulty?: string;
  score: number;
  totalQuestions: number;
  isGraded?: boolean;
  questions?: GeneratedQuizQuestion[];
  selectedAnswers?: number[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Conversation {
  id: string;
  participantIds: string[];
  participantNames: string[];
  lastMessage: string;
  lastSenderId?: string;
  lastSenderName?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  participantIds: string[];
  text: string;
  sharedResourceType?: 'material' | 'pastQuestion';
  sharedResourceId?: string;
  sharedResourceTitle?: string;
  sharedResourceCourse?: string;
  attachmentName?: string;
  attachmentMimeType?: string;
  attachmentDataUrl?: string;
  attachmentSizeBytes?: number;
  attachmentChunkCount?: number;
  attachmentText?: string;
  createdAt?: unknown;
}

export interface StudyGroup {
  id: string;
  name: string;
  courseCode: string;
  courseTitle?: string;
  description?: string;
  creatorId: string;
  creatorName: string;
  inviteCode: string;
  memberIds: string[];
  lastMessage?: string;
  lastSenderId?: string;
  lastSenderName?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface GroupInvite {
  inviteCode: string;
  groupId: string;
  courseCode: string;
  groupName: string;
  creatorId: string;
  isActive: boolean;
  createdAt?: unknown;
}

export interface StudyGroupMember {
  uid: string;
  displayName: string;
  photoURL?: string;
  role: 'creator' | 'member';
  inviteCodeUsed?: string;
  joinedAt?: unknown;
}

export interface StudyGroupTask {
  id: string;
  groupId: string;
  title: string;
  priority: TaskPriority;
  status: TaskStatus;
  dueDate?: string;
  assigneeId?: string;
  assigneeName?: string;
  notes?: string;
  createdBy: string;
  createdByName: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StudyGroupMessage {
  id: string;
  groupId: string;
  senderId: string;
  senderName: string;
  senderPhotoURL?: string;
  text: string;
  sharedResourceType?: 'material' | 'pastQuestion';
  sharedResourceId?: string;
  sharedResourceTitle?: string;
  sharedResourceCourse?: string;
  attachmentName?: string;
  attachmentMimeType?: string;
  attachmentDataUrl?: string;
  attachmentSizeBytes?: number;
  attachmentChunkCount?: number;
  attachmentText?: string;
  createdAt?: unknown;
}

export interface GeneratedQuizQuestion {
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
}

export interface GeneratedFlashcard {
  front: string;
  back: string;
  hint: string;
}

export interface BlockedUserRecord {
  id: string;
  uid: string;
  email?: string;
  displayName?: string;
  reason?: string;
  blockedBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type AnnouncementTone = 'info' | 'warning' | 'success';

export interface PlatformConfigRecord {
  announcementTitle: string;
  announcementBody: string;
  announcementTone: AnnouncementTone;
  isActive: boolean;
  updatedBy: string;
  updatedAt?: unknown;
}
