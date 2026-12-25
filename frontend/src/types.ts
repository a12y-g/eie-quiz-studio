export type QuestionType = 'single' | 'multi' | 'fill' | 'short' | 'drawing'

export interface Bank {
  id: number
  name: string
  subject: string
  description: string
  question_count: number
  created_at: string
}

export interface RubricItem {
  point: string
  status: 'correct' | 'partial' | 'wrong'
  comment: string
}

export interface AppealTurn {
  user_note: string
  accepted_correction: boolean
  reply: string
  recognized_content?: string
  suggested_score: number
  max_score: number
  suggested_is_correct: boolean
  rubric_breakdown?: RubricItem[]
  mistakes?: string[]
  feedback?: string
  model?: string
  created_at?: string
}

export interface AIFeedback {
  recognized_content?: string
  score?: number
  max_score?: number
  is_correct?: boolean
  rubric_breakdown?: RubricItem[]
  mistakes?: string[]
  feedback?: string
  model_solution?: string
  model?: string
  override_note?: string
  appeal_history?: AppealTurn[]
  applied_appeal_at?: string
}

export interface Attempt {
  id: number
  question_id: number
  user_answer_text: string
  drawing_path: string
  is_correct: boolean | null
  score: number | null
  max_score: number
  grading_source: string
  ai_feedback: AIFeedback
  manual_override: boolean
  created_at: string
}

export interface Question {
  id: number
  bank_id: number
  qtype: QuestionType
  subject: string
  chapter: string
  difficulty: number
  prompt: string
  options: string[]
  answer: string
  answer_source: 'manual' | 'ai_generated' | string
  analysis: string
  rubric: string
  image_path: string
  source_file: string
  source_token?: string
  source_page?: number
  source_paper_label?: string
  source_section?: string
  source_question_number?: string
  source_answer_pages?: string
  tags: string[]
  created_at: string
  updated_at: string
  latest_attempt?: Attempt | null
  attempts?: Attempt[]
  attempt_count?: number
  wrong_count?: number
  correct_count?: number
}

export interface Stats {
  total_questions: number
  total_banks: number
  total_attempts: number
  answered_questions: number
  correct_questions: number
  wrong_questions: number
  key_questions: number
  accuracy: number
  by_type: Record<string, number>
  by_subject: Record<string, number>
}

export interface AppSettings {
  base_url: string
  has_api_key: boolean
  api_key_masked: string
  import_model: string
  grading_model: string
  text_model: string
  timeout_seconds: number
  max_image_size: number
  fast_mode: boolean
  image_format: 'jpeg' | 'png'
}

export interface DraftImportQuestion {
  draft_id?: string
  qtype: QuestionType
  subject: string
  chapter: string
  difficulty: number
  prompt: string
  options: string[]
  answer: string
  analysis: string
  rubric: string
  image_path: string
  tags: string[]
  page_number?: number
  paper_label?: string
  section?: string
  question_number?: string
  answer_matched?: boolean
  source_file?: string
  source_token?: string
  source_quote?: string
  source_answer_pages?: string
  warnings?: string[]
}

export interface ExamSetInfo {
  label: string
  paper_label: string
  question_pages: number[]
  answer_pages: number[]
  matched: boolean
}

export interface ExamStructureResult {
  has_exam_pairs: boolean
  page_count: number
  has_text_layer: boolean
  sets: ExamSetInfo[]
  question_start: number | null
  question_end: number | null
  answer_start: number | null
  answer_end: number | null
  note: string
}

export type ImportInspectMode = 'pdf_vision' | 'docx_text' | 'json_direct' | 'zip_backup'

export interface ImportInspect {
  mode: ImportInspectMode
  file_token: string
  original_name: string
  page_count: number
  image_count?: number
  text_preview?: string
  questions?: DraftImportQuestion[]
  note: string
  bank_count?: number
  question_count?: number
  attempt_count?: number
  media_count?: number
  text_layer?: {
    page_count?: number
    sampled_pages?: number
    text_pages?: number
    image_pages?: number
    text_chars?: number
    is_scanned?: boolean
    text_fast_available?: boolean
    recommended_mode?: 'vision' | 'text'
  }
  text_fast_available?: boolean
  recommended_mode?: 'vision' | 'text'
}

export interface PdfTextParseResult {
  questions: DraftImportQuestion[]
  mode: 'exam_pairs' | 'text_chunks' | string
  set_count: number
  matched_sets: number
  chunk_count: number
  total_chars: number
}

export type ImportJobStatus =
  | 'queued'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'cancelling'
  | 'cancelled'
  | 'done'
  | 'failed'

export interface ImportJobTask {
  kind: 'pdf_vision' | 'pdf_text' | 'docx' | 'pdf_vision_exam' | 'pdf_vision_review'
  file_token: string
  source_name?: string
  start_page?: number
  end_page?: number
  answer_start_page?: number
  answer_end_page?: number
  target_id?: string
  target_paper_label?: string
  target_section?: string
  target_question_number?: string
  target_prompt?: string
  target_qtype?: string
  target_options?: string[]
  target_answer?: string
  target_analysis?: string
  target_answer_pages?: number[]
  context_before?: number
  context_after?: number
  default_subject: string
  strict_mode?: boolean
}

export interface ReviewSuggestion {
  target_id?: string
  qtype?: QuestionType
  paper_label?: string
  section?: string
  question_number?: string
  prompt?: string
  options?: string[]
  answer?: string
  analysis?: string
  answer_matched?: boolean | null
  source_quote?: string
  warnings?: string[]
  complete?: boolean
  review_error?: string
}

export interface ImportJob<Q = DraftImportQuestion> {
  id: string
  status: ImportJobStatus
  pause_requested: boolean
  cancel_requested: boolean
  current: string
  done: number
  total: number
  question_count: number
  question_offset: number
  questions: Q[]
  error: string
  created_at: string
  updated_at: string
}

export interface ImportRestoreResult {
  ok: boolean
  inserted_banks: number
  inserted_questions: number
  inserted_attempts: number
  media_restored: number
}

export type ScanCategory = 'question_bank' | 'notes' | 'answers' | 'unknown'

export interface FolderScanEntry {
  path: string
  name: string
  rel_path: string
  dir: string
  ext: string
  size: number
  page_count: number
  text_pages: number
  image_pages: number
  sampled_pages: number
  is_scanned: boolean
  text_fast_available: boolean
  recommended_mode: 'vision' | 'text'
  category: ScanCategory
  category_label: string
  confidence: 'high' | 'medium' | 'low'
  reason: string
  selected: boolean
  suggested_subject: string | null
}

export interface FolderScanSummary {
  total: number
  question_bank: number
  notes: number
  answers: number
  unknown: number
  selected: number
  scanned_pdf: number
}

export interface FolderScanResult {
  root: string
  recursive: boolean
  scanned_at: string
  entries: FolderScanEntry[]
  summary: FolderScanSummary
  skipped_files: number
  max_files: number
}

export interface DefaultFolderInfo {
  path: string
  default_path: string
  app_root: string
  exists: boolean
}

export const QTYPE_LABEL: Record<QuestionType, string> = {
  single: '单选题',
  multi: '多选题',
  fill: '填空题',
  short: '简答 / 计算',
  drawing: '画图题',
}

export const QTYPE_COLOR: Record<QuestionType, string> = {
  single: 'bg-blue-50 text-blue-700 border-blue-200',
  multi: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  fill: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  short: 'bg-amber-50 text-amber-800 border-amber-200',
  drawing: 'bg-violet-50 text-violet-700 border-violet-200',
}

export const SUBJECT_OPTIONS = ['电路', '模电', '数电', '数据结构', '信号与系统', '通信原理', '复变函数', '综合', '其他']
