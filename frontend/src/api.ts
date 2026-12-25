import type {
  AppSettings,
  Attempt,
  Bank,
  DefaultFolderInfo,
  DraftImportQuestion,
  ExamStructureResult,
  FolderScanResult,
  ImportJob,
  ImportJobTask,
  ImportInspect,
  ImportRestoreResult,
  PdfTextParseResult,
  Question,
  Stats,
} from './types'

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) msg = String(data.detail)
    } catch {
      // ignore
    }
    throw new Error(msg)
  }
  return res.json()
}

export const api = {
  getStats: () => req<Stats>('/api/stats'),

  getSettings: () => req<AppSettings>('/api/settings'),
  saveSettings: (payload: Partial<AppSettings> & { api_key?: string }) =>
    req<AppSettings>('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  testSettings: (model?: string) =>
    req<{ ok: boolean; model: string; base_url: string; reply: string }>('/api/settings/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    }),
  fetchModels: () => req<{ models: string[]; count: number }>('/api/settings/models'),

  listBanks: () => req<Bank[]>('/api/banks'),
  createBank: (payload: { name: string; subject: string; description?: string }) =>
    req<Bank>('/api/banks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  renameBank: (bankId: number, payload: { name: string }) =>
    req<Bank>(`/api/banks/${bankId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  deleteBank: (bankId: number) =>
    req<{ ok: boolean }>(`/api/banks/${bankId}`, { method: 'DELETE' }),

  listQuestions: (params: {
    bank_id?: number
    subject?: string
    qtype?: string
    wrong_only?: boolean
    search?: string
    sort?: string
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.bank_id !== undefined) qs.set('bank_id', String(params.bank_id))
    if (params.subject && params.subject !== '全部') qs.set('subject', params.subject)
    if (params.qtype && params.qtype !== 'all') qs.set('qtype', params.qtype)
    if (params.wrong_only) qs.set('wrong_only', 'true')
    if (params.search) qs.set('search', params.search)
    if (params.sort) qs.set('sort', params.sort)
    return req<Question[]>(`/api/questions?${qs.toString()}`)
  },

  getQuestion: (id: number) => req<Question>(`/api/questions/${id}`),

  createQuestion: (payload: Omit<Question, 'id' | 'created_at' | 'updated_at' | 'latest_attempt' | 'attempts'>) =>
    req<Question>('/api/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  updateQuestion: (id: number, payload: Partial<Question>) =>
    req<Question>(`/api/questions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  deleteQuestion: (id: number) =>
    req<{ ok: boolean }>(`/api/questions/${id}`, { method: 'DELETE' }),

  generateAnswer: (
    id: number,
    save_to_question = true,
    opts?: {
      model_override?: string
      fast_mode_override?: boolean
      overwrite_answer?: boolean
    },
  ) =>
    req<{
      generated: {
        answer: string
        analysis: string
        rubric: string
        confidence: string
        note: string
        model: string
      }
      question: Question
    }>(`/api/questions/${id}/generate-answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ save_to_question, ...opts }),
    }),

  submitObjective: (id: number, user_answer: string) =>
    req<{
      needs_answer?: boolean
      message?: string
      attempt?: Attempt
      standard_answer?: string
      analysis?: string
      answer_source?: string
    }>(`/api/questions/${id}/submit-objective`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_answer }),
    }),

  submitSubjective: (
    id: number,
    payload: {
      user_text: string
      drawing_data_url?: string | null
      use_ai: boolean
      model_override?: string
      fast_mode_override?: boolean
    },
  ) =>
    req<{ attempt: Attempt }>(`/api/questions/${id}/submit-subjective`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  overrideAttempt: (attemptId: number, payload: { is_correct: boolean; score: number; note?: string }) =>
    req<{ attempt: Attempt }>(`/api/attempts/${attemptId}/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  appealAttempt: (
    attemptId: number,
    payload: { explanation: string; model_override?: string; fast_mode_override?: boolean },
  ) =>
    req<{ turn: import('./types').AppealTurn; attempt: Attempt }>(
      `/api/attempts/${attemptId}/appeal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),

  applyAppeal: (attemptId: number, turn_index = -1) =>
    req<{ attempt: Attempt }>(`/api/attempts/${attemptId}/apply-appeal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_index }),
    }),

  inspectImport: (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<ImportInspect>('/api/imports/inspect', { method: 'POST', body: fd })
  },

  getDefaultFolder: () => req<DefaultFolderInfo>('/api/imports/default-folder'),

  scanFolder: (payload: { path: string; recursive?: boolean }) =>
    req<FolderScanResult>('/api/imports/scan-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  registerLocalFile: (path: string) =>
    req<ImportInspect>('/api/imports/register-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    }),

  parsePdfPage: (payload: {
    file_token: string
    page_number: number
    default_subject: string
    zoom?: number
    strict_mode?: boolean
    context_pages?: number[]
  }) =>
    req<{ page_number: number; context_pages?: number[]; questions: DraftImportQuestion[] }>(
      '/api/imports/parse-page',
      {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      },
    ),

  detectExamStructure: (payload: { file_token: string; start_page?: number; end_page?: number }) =>
    req<ExamStructureResult>('/api/imports/detect-exam-structure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  parsePdfText: (payload: {
    file_token: string
    start_page: number
    end_page: number
    default_subject: string
    strict_mode?: boolean
  }) =>
    req<PdfTextParseResult>('/api/imports/parse-pdf-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  parseDocx: (payload: { file_token: string; default_subject: string; strict_mode?: boolean }) =>
    req<{ questions: DraftImportQuestion[]; chunk_count?: number; total_chars?: number }>('/api/imports/parse-docx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  startImportJob: <Q = DraftImportQuestion>(tasks: ImportJobTask[]) =>
    req<ImportJob<Q>>('/api/imports/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks }),
    }),

  getImportJob: <Q = DraftImportQuestion>(jobId: string, since = 0) =>
    req<ImportJob<Q>>(`/api/imports/jobs/${jobId}?since=${since}`),

  pauseImportJob: <Q = DraftImportQuestion>(jobId: string) =>
    req<ImportJob<Q>>(`/api/imports/jobs/${jobId}/pause`, { method: 'POST' }),

  resumeImportJob: <Q = DraftImportQuestion>(jobId: string) =>
    req<ImportJob<Q>>(`/api/imports/jobs/${jobId}/resume`, { method: 'POST' }),

  cancelImportJob: <Q = DraftImportQuestion>(jobId: string) =>
    req<ImportJob<Q>>(`/api/imports/jobs/${jobId}/cancel`, { method: 'POST' }),

  commitImport: (payload: {
    bank_id: number
    source_file: string
    skip_duplicates?: boolean
    update_existing_answers?: boolean
    questions: DraftImportQuestion[]
  }) =>
    req<{
      ok: boolean
      inserted: number
      skipped_duplicates?: number
      updated_answers?: number
    }>('/api/imports/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  restoreZip: (file_token: string, include_attempts = true) =>
    req<ImportRestoreResult>('/api/imports/restore-zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_token, include_attempts }),
    }),
}
