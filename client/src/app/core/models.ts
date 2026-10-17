export interface Course {
  id: number;
  title: string;
  description: string;
  teacher: string;
  position: number;
  created_at: string;
  unavailable_reason?: string | null;
  /** JSON list of CourseTrack when the course has several sources, else null. */
  tracks?: string | null;
  lessonCount?: number;
  lessons?: Lesson[];
}

export interface CourseTrack {
  key: string;
  label: string;
  teacher: string;
  description: string;
}

export interface Lesson {
  id: number;
  course_id: number;
  title: string;
  description: string;
  position: number;
  track?: string | null;
  pdfCount?: number;
  course?: Course;
  pdfs?: Pdf[];
}

export interface Pdf {
  id: number;
  lesson_id: number;
  title: string;
  teacher: string;
  position: number;
  status: 'ready' | 'processing' | 'failed';
  aiEnabled?: boolean;
  created_at: string;
  lesson?: Lesson;
  course?: Course;
  sections?: Section[];
}

export type BlockKind =
  | 'definition'
  | 'proposition'
  | 'theorem'
  | 'lemma'
  | 'corollary'
  | 'example'
  | 'exercise'
  | 'remark'
  | 'heading'
  | 'text'
  | 'tutor_note';

export interface Section {
  id: number;
  pdf_id: number;
  title: string;
  kind: BlockKind;
  page_start: number | null;
  page_end: number | null;
  content_text?: string;
  ai_explanation: string | null;
  proof: string | null;
  importance: 'imp' | 'half imp' | 'not imp' | null;
  tutor_note: string | null;
  extra_explanation: string | null;
  extra_example: string | null;
  refresh?: string | null;
  highlight: number;
  position: number;
  messageCount?: number;
}

export interface ChatMessage {
  id: number;
  section_id: number;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export interface LoginResponse {
  token: string;
  email: string;
  name: string;
  created: boolean;
}

export type TeaserSection = 'brainteaser' | 'probability' | 'trading';
// Where a puzzle comes from: one of the three books, or a free question bank / site.
export type TeaserBook = 'green' | 'red' | 'heard' | 'quantqa' | 'wso' | 'everythingquant' | 'quantt';

export interface TeaserSummary {
  id: number;
  slug: string;
  section: TeaserSection;
  category: string;
  title: string;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  books: TeaserBook[];
  firms: string[];
  position: number;
  completed: boolean;
  hasBoard: boolean;
  hasIllustration: boolean;
}

export interface Teaser extends Omit<TeaserSummary, 'hasBoard'> {
  question: string;
  hint1: string | null;
  hint2: string | null;
  answer: string | null;
  refresh: string | null;
  explanation: string | null;
  solutions: { title: string; body: string }[];
  followups: { title: string; question: string; answer: string }[];
  refs: string[];
}

// Coding prep: LeetCode problems by finance firm (merged public lists).
export interface CodingFirm {
  slug: string;
  name: string;
  group: string;
  count: number;
  recent: number;
  solved: number;
}

export interface CodingSummary {
  builtAt: string;
  groups: { key: string; label: string }[];
  firms: CodingFirm[];
  totalProblems: number;
  solvedProblems: number;
}

export interface CodingProblem {
  slug: string;
  id?: number;
  title: string;
  difficulty: 'Easy' | 'Medium' | 'Hard' | '';
  topics: string[];
  score: number;
  recent: boolean;
  windows: string[];
  sources: string[];
  askedBy: string[];
  solved: boolean;
  notes: string;
}

export interface CodingFirmDetail extends Omit<CodingFirm, 'solved'> {
  problems: CodingProblem[];
}

// The same problems grouped by topic family (graph, DP, string...).
export interface CodingTopic {
  key: string;
  label: string;
  count: number;
  solved: number;
  subs: string[];
}

export interface CodingTopicDetail {
  key: string;
  name: string;
  subs: { tag: string; count: number }[];
  problems: CodingProblem[];
}
