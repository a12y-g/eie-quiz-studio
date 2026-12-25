import React, { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ArchiveRestore,
  CheckCircle2,
  FileText,
  FolderSearch,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  UploadCloud,
  XCircle,
} from 'lucide-react'
import { api } from '../api'
import {
  QTYPE_LABEL,
  SUBJECT_OPTIONS,
  type Bank,
  type DefaultFolderInfo,
  type DraftImportQuestion,
  type ExamStructureResult,
  type FolderScanEntry,
  type FolderScanResult,
  type ImportJob,
  type ImportJobTask,
  type ImportInspect,
  type QuestionType,
  type ReviewSuggestion,
  type ScanCategory,
} from '../types'

interface Props {
  banks: Bank[]
  onImported: () => void
  onNeedSettings?: () => void
}

interface ScanConfig {
  selected: boolean
  subject: string
  startPage: number
  endPage: number
  parseMode: 'vision' | 'vision_exam' | 'text'
  parseModeTouched?: boolean
}

type DraftFilter = 'all' | 'issues' | 'review' | 'truncated' | 'unmatched' | 'warned'

const DRAFT_BATCH_STORAGE_KEY = 'eie_quiz_draft_batch_v1'
const DRAFT_BATCH_TTL_MS = 72 * 60 * 60 * 1000

interface DraftBatchMeta {
  batch_id: string
  started_at: string
  saved_at: string
  expires_at: string
}

interface PersistedDraftBatch extends DraftBatchMeta {
  version: number
  drafts: DraftImportQuestion[]
  review_suggestions: Record<string, ReviewSuggestion>
}

function newDraftBatchId(): string {
  return `draft-batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function formatDraftBatchTime(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

const DRAFT_TRUNCATED_WARNING_RE =
  /截断|不完整|缺少后续|未显示完整|页面底部|漏掉/

interface DraftIssueInfo {
  review: boolean
  unmatched: boolean
  truncated: boolean
  warned: boolean
  issue: boolean
}

function getDraftIssueInfo(draft: DraftImportQuestion): DraftIssueInfo {
  const warnings = Array.isArray(draft.warnings) ? draft.warnings : []
  const review = !!draft.tags?.includes('待核查')
  const unmatched = draft.answer_matched === false
  const warned = warnings.length > 0
  const truncated = warnings.some((warning) =>
    DRAFT_TRUNCATED_WARNING_RE.test(String(warning || '')),
  )
  return {
    review,
    unmatched,
    truncated,
    warned,
    issue: review || unmatched || warned,
  }
}

function draftMatchesFilter(info: DraftIssueInfo, filter: DraftFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'issues') return info.issue
  if (filter === 'review') return info.review
  if (filter === 'truncated') return info.truncated
  if (filter === 'unmatched') return info.unmatched
  return info.warned
}

const QUESTION_TYPES: QuestionType[] = ['single', 'multi', 'fill', 'short', 'drawing']

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function importJobStatusLabel(status: ImportJob['status']): string {
  switch (status) {
    case 'queued':
      return '等待开始'
    case 'running':
      return '正在解析'
    case 'pausing':
      return '正在暂停'
    case 'paused':
      return '已暂停'
    case 'cancelling':
      return '正在取消'
    case 'cancelled':
      return '已取消'
    case 'done':
      return '解析完成'
    case 'failed':
      return '解析失败'
    default:
      return status
  }
}

function choiceLetters(value: string): string {
  const text = String(value || '')
    .trim()
    .replace(/[\s,，、;；/|.．]+/g, '')
  if (!/^[A-Fa-f]+$/.test(text)) return ''
  return Array.from(new Set(text.toUpperCase().split(''))).sort().join('')
}

const CATEGORY_STYLE: Record<ScanCategory, string> = {
  question_bank: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  notes: 'bg-amber-50 text-amber-800 border-amber-200',
  answers: 'bg-sky-50 text-sky-700 border-sky-200',
  unknown: 'bg-slate-100 text-slate-600 border-slate-200',
}

const CONFIDENCE_LABEL: Record<string, string> = {
  high: '高置信',
  medium: '中置信',
  low: '低置信',
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 KB'
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

function promptKey(prompt: string): string {
  return (prompt || '').replace(/\s+/g, '').trim()
}

function defaultPageEnd(pageCount: number): number {
  // Keep the default conservative for big books: 5 pages preview, while
  // small exercise sheets are parsed in full.  The user can change it.
  if (pageCount > 15) return 5
  return Math.max(1, pageCount)
}

function defaultScanConfig(entry: FolderScanEntry, fallbackSubject: string): ScanConfig {
  const parseMode: 'vision' | 'vision_exam' | 'text' =
    entry.ext === '.pdf' && entry.recommended_mode === 'text' ? 'text' : 'vision'
  return {
    selected: entry.category === 'question_bank',
    subject: entry.suggested_subject || fallbackSubject,
    startPage: 1,
    endPage:
      entry.ext === '.pdf'
        ? parseMode === 'text' && entry.page_count <= 80
          ? Math.max(1, entry.page_count)
          : defaultPageEnd(entry.page_count)
        : 1,
    parseMode,
  }
}

function jsonQuestionToDraft(
  q: any,
  fallbackSubject: string,
  sourceFile?: string,
): DraftImportQuestion {
  const rawType = String(q?.qtype || 'short')
  let qtype = (QUESTION_TYPES.includes(rawType as QuestionType)
    ? rawType
    : 'short') as QuestionType
  if (
    qtype === 'single' &&
    Array.isArray(q?.options) &&
    q.options.length >= 2 &&
    choiceLetters(q?.answer || '').length > 1
  ) {
    qtype = 'multi'
  }
  return {
    qtype,
    subject: q?.subject || fallbackSubject,
    chapter: q?.chapter || '',
    difficulty: q?.difficulty || 2,
    prompt: q?.prompt || '',
    options: Array.isArray(q?.options) ? q.options : [],
    answer: q?.answer || '',
    analysis: q?.analysis || '',
    rubric: q?.rubric || '',
    image_path: q?.image_path || '',
    tags: Array.isArray(q?.tags) ? q.tags : [],
    source_file: q?.source_file || sourceFile,
    source_quote: q?.source_quote || '',
    warnings: Array.isArray(q?.warnings) ? q.warnings : [],
  }
}

export const ImportView: React.FC<Props> = ({ banks, onImported, onNeedSettings }) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [defaultSubject, setDefaultSubject] = useState('电路')
  const [targetBankId, setTargetBankId] = useState<string>('new')
  const [newBankName, setNewBankName] = useState('')

  const [inspectInfo, setInspectInfo] = useState<ImportInspect | null>(null)
  const [startPage, setStartPage] = useState(1)
  const [endPage, setEndPage] = useState(1)
  const [answerStartPage, setAnswerStartPage] = useState(1)
  const [answerEndPage, setAnswerEndPage] = useState(1)
  const [examStructure, setExamStructure] = useState<ExamStructureResult | null>(null)
  const [detectingStructure, setDetectingStructure] = useState(false)
  const [restoreAttempts, setRestoreAttempts] = useState(true)
  const [pdfParseMode, setPdfParseMode] = useState<'vision' | 'vision_exam' | 'text'>('vision')
  const [strictMode, setStrictMode] = useState<boolean>(true)

  const [busy, setBusy] = useState(false)
  const [progressText, setProgressText] = useState('')
  const [activeJob, setActiveJob] = useState<ImportJob<any> | null>(null)
  const [jobPurpose, setJobPurpose] = useState<'import' | 'review'>('import')
  const [reviewSuggestions, setReviewSuggestions] = useState<
    Record<string, ReviewSuggestion>
  >({})
  const [drafts, setDrafts] = useState<DraftImportQuestion[]>([])
  const [draftHydrated, setDraftHydrated] = useState(false)
  const [draftBatch, setDraftBatch] = useState<DraftBatchMeta | null>(null)
  const [draftFilter, setDraftFilter] = useState<DraftFilter>('all')
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const [skipDuplicates, setSkipDuplicates] = useState(true)
  const [updateExistingAnswers, setUpdateExistingAnswers] = useState(false)

  // Smart local folder scanning (zero token)
  const [defaultFolder, setDefaultFolder] = useState<DefaultFolderInfo | null>(null)
  const [folderPath, setFolderPath] = useState('')
  const [scanning, setScanning] = useState(false)
  const [scanResult, setScanResult] = useState<FolderScanResult | null>(null)
  const [scanConfigs, setScanConfigs] = useState<Record<string, ScanConfig>>({})
  const autoScannedRef = useRef(false)
  const draftIdRef = useRef(0)
  const draftHydratedRef = useRef(false)
  const draftBatchRef = useRef<DraftBatchMeta | null>(null)
  const latestDraftsRef = useRef<DraftImportQuestion[]>([])
  const latestReviewSuggestionsRef = useRef<Record<string, ReviewSuggestion>>({})
  const draftStorageErrorRef = useRef(false)
  latestDraftsRef.current = drafts
  latestReviewSuggestionsRef.current = reviewSuggestions

  const nextDraftId = () => {
    draftIdRef.current += 1
    return `draft-${Date.now()}-${draftIdRef.current}`
  }

  const persistDraftBatch = () => {
    if (!draftHydratedRef.current) return
    const currentDrafts = latestDraftsRef.current
    if (!currentDrafts.length) {
      try {
        window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
      } catch {
        // Ignore storage failures when there is nothing to persist.
      }
      if (draftBatchRef.current) {
        draftBatchRef.current = null
        setDraftBatch(null)
      }
      return
    }
    const now = new Date()
    const existing = draftBatchRef.current
    const meta: DraftBatchMeta = existing
      ? {
          ...existing,
          saved_at: now.toISOString(),
          expires_at: new Date(now.getTime() + DRAFT_BATCH_TTL_MS).toISOString(),
        }
      : {
          batch_id: newDraftBatchId(),
          started_at: now.toISOString(),
          saved_at: now.toISOString(),
          expires_at: new Date(now.getTime() + DRAFT_BATCH_TTL_MS).toISOString(),
        }
    const payload: PersistedDraftBatch = {
      version: 1,
      ...meta,
      drafts: currentDrafts,
      review_suggestions: latestReviewSuggestionsRef.current,
    }
    try {
      window.localStorage.setItem(
        DRAFT_BATCH_STORAGE_KEY,
        JSON.stringify(payload),
      )
      draftBatchRef.current = meta
      setDraftBatch(meta)
      draftStorageErrorRef.current = false
    } catch {
      if (!draftStorageErrorRef.current) {
        draftStorageErrorRef.current = true
        setMsg({
          type: 'err',
          text: '草稿本地保存失败：浏览器存储空间不足或被禁用。请及时入库或清理部分草稿。',
        })
      }
    }
  }

  useEffect(() => {
    if (draftHydratedRef.current) return
    let restoredCount = 0
    let clearedReason = ''
    let storageUnavailable = false
    try {
      const raw = window.localStorage.getItem(DRAFT_BATCH_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedDraftBatch>
        if (parsed?.version !== 1 || !Array.isArray(parsed.drafts)) {
          window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
          clearedReason = '本地草稿数据格式异常，已清理。'
        } else if (parsed.drafts.length === 0) {
          window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
        } else {
          const now = Date.now()
          const savedMs = Date.parse(String(parsed.saved_at || ''))
          const expiresMs =
            Date.parse(String(parsed.expires_at || '')) ||
            (Number.isFinite(savedMs)
              ? savedMs + DRAFT_BATCH_TTL_MS
              : Number.NaN)
          if (!Number.isFinite(expiresMs) || expiresMs <= now) {
            window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
            clearedReason =
              '上次未入库草稿已超过 72 小时未修改，已自动清理。'
          } else {
            const restoredDrafts = parsed.drafts.map((draft) =>
              draft.draft_id ? draft : { ...draft, draft_id: nextDraftId() },
            )
            const meta: DraftBatchMeta = {
              batch_id: parsed.batch_id || newDraftBatchId(),
              started_at:
                parsed.started_at || parsed.saved_at || new Date().toISOString(),
              saved_at: parsed.saved_at || new Date().toISOString(),
              expires_at:
                parsed.expires_at ||
                new Date(now + DRAFT_BATCH_TTL_MS).toISOString(),
            }
            setDrafts(restoredDrafts)
            setReviewSuggestions(
              parsed.review_suggestions &&
                typeof parsed.review_suggestions === 'object' &&
                !Array.isArray(parsed.review_suggestions)
                ? parsed.review_suggestions
                : {},
            )
            draftBatchRef.current = meta
            setDraftBatch(meta)
            restoredCount = restoredDrafts.length
          }
        }
      }
    } catch {
      try {
        window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
      } catch {
        storageUnavailable = true
      }
      clearedReason = '本地草稿读取失败，已忽略旧数据。'
    } finally {
      draftHydratedRef.current = true
      setDraftHydrated(true)
      if (restoredCount > 0) {
        setMsg({
          type: 'ok',
          text: `已从本机恢复 ${restoredCount} 道未入库草稿；草稿超过 72 小时未修改会自动清理。`,
        })
      } else if (storageUnavailable) {
        setMsg({
          type: 'err',
          text: '浏览器本地存储不可用，当前草稿不会自动保存；已入库题库不受影响。',
        })
      } else if (clearedReason) {
        setMsg({ type: 'err', text: clearedReason })
      }
    }
  }, [])

  useEffect(() => {
    if (!draftHydrated) return
    if (!drafts.length) {
      persistDraftBatch()
      return
    }
    const timer = window.setTimeout(persistDraftBatch, 600)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafts, reviewSuggestions, draftHydrated])

  useEffect(() => {
    const flush = () => persistDraftBatch()
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      flush()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => {
      const meta = draftBatchRef.current
      if (!meta) return
      const expiresAt = Date.parse(meta.expires_at)
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
        try {
          window.localStorage.removeItem(DRAFT_BATCH_STORAGE_KEY)
        } catch {
          // Ignore storage failures while clearing an expired batch.
        }
        draftBatchRef.current = null
        setDraftBatch(null)
        latestDraftsRef.current = []
        latestReviewSuggestionsRef.current = {}
        setDrafts([])
        setReviewSuggestions({})
        setMsg({
          type: 'ok',
          text: '未入库草稿超过 72 小时未修改，已自动清理。已入库题库不受影响。',
        })
      }
    }, 60_000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const appendDrafts = (incoming: DraftImportQuestion[]) => {
    if (!incoming.length) return
    setDrafts((prev) => {
      const seen = new Set(prev.map((d) => promptKey(d.prompt)).filter(Boolean))
      const next = [...prev]
      for (const q of incoming) {
        const key = promptKey(q.prompt)
        if (!key || seen.has(key)) continue
        seen.add(key)
        next.push(q.draft_id ? q : { ...q, draft_id: nextDraftId() })
      }
      return next
    })
  }

  const runImportJob = async (
    tasks: ImportJobTask[],
  ): Promise<{ status: 'done' | 'cancelled'; total: number }> => {
    setJobPurpose('import')
    const started = await api.startImportJob(tasks)
    setActiveJob(started)
    let appended = 0
    while (true) {
      await sleep(800)
      const state = await api.getImportJob(started.id, appended)
      setActiveJob(state)
      if (state.questions.length > 0) {
        appendDrafts(state.questions)
      }
      appended = state.question_count
      if (state.status === 'done') {
        return { status: 'done', total: appended }
      }
      if (state.status === 'failed') {
        throw new Error(state.error || '解析任务失败')
      }
      if (state.status === 'cancelled') {
        return { status: 'cancelled', total: appended }
      }
    }
  }

  const mergeReviewSuggestions = (items: ReviewSuggestion[]) => {
    if (!items.length) return
    setReviewSuggestions((prev) => {
      const next = { ...prev }
      for (const suggestion of items) {
        if (suggestion.target_id) {
          next[suggestion.target_id] = suggestion
        }
      }
      return next
    })
  }

  const runReviewJob = async (
    tasks: ImportJobTask[],
  ): Promise<{ status: 'done' | 'cancelled'; total: number }> => {
    setJobPurpose('review')
    const started = await api.startImportJob<ReviewSuggestion>(tasks)
    setActiveJob(started)
    let appended = 0
    const collected: ReviewSuggestion[] = []
    while (true) {
      await sleep(800)
      const state = await api.getImportJob<ReviewSuggestion>(started.id, appended)
      setActiveJob(state)
      if (state.questions.length > 0) {
        collected.push(...state.questions)
      }
      appended = state.question_count
      if (state.status === 'done') {
        mergeReviewSuggestions(collected)
        return { status: 'done', total: appended }
      }
      if (state.status === 'failed') {
        mergeReviewSuggestions(collected)
        throw new Error(state.error || 'AI 复查任务失败')
      }
      if (state.status === 'cancelled') {
        mergeReviewSuggestions(collected)
        return { status: 'cancelled', total: appended }
      }
    }
  }

  const canAiReviewDraft = (draft: DraftImportQuestion) =>
    Boolean(draft.source_token && draft.page_number && draft.draft_id)

  const buildReviewTask = (draft: DraftImportQuestion): ImportJobTask | null => {
    if (!canAiReviewDraft(draft)) return null
    return {
      kind: 'pdf_vision_review',
      file_token: draft.source_token as string,
      source_name: draft.source_file || '',
      start_page: draft.page_number as number,
      target_id: draft.draft_id as string,
      target_paper_label: draft.paper_label || '',
      target_section: draft.section || '',
      target_question_number: draft.question_number || '',
      target_prompt: draft.prompt || '',
      target_qtype: draft.qtype || '',
      target_options: draft.options || [],
      context_before: 1,
      context_after: 1,
      default_subject: draft.subject || defaultSubject,
      strict_mode: strictMode,
    }
  }

  const handleReviewDraft = async (idx: number) => {
    if (busy) return
    const draft = drafts[idx]
    if (!draft) return
    const task = buildReviewTask(draft)
    if (!task) {
      setMsg({
        type: 'err',
        text: '这道题缺少源文件页码信息，无法 AI 复查；请重新导入原文件后再试。',
      })
      return
    }
    setBusy(true)
    setMsg(null)
    setProgressText('')
    try {
      const result = await runReviewJob([task])
      setMsg({
        type: result.status === 'cancelled' ? 'err' : 'ok',
        text:
          result.status === 'cancelled'
            ? 'AI 复查已取消，已保留部分结果（如有）。'
            : 'AI 复查完成，建议已显示在题目卡片中，请对比后选择「采用建议」或「忽略」。',
      })
    } catch (e: any) {
      const m = String(e.message || e)
      setMsg({ type: 'err', text: m })
      if (m.includes('API Key')) onNeedSettings?.()
    } finally {
      setBusy(false)
      setProgressText('')
      setActiveJob(null)
    }
  }

  const handleReviewTruncated = async () => {
    if (busy) return
    const reviewTasks: ImportJobTask[] = []
    let skipped = 0
    for (const draft of drafts) {
      if (!getDraftIssueInfo(draft).truncated) continue
      const task = buildReviewTask(draft)
      if (task) reviewTasks.push(task)
      else skipped += 1
    }
    if (reviewTasks.length === 0) {
      setMsg({
        type: 'err',
        text:
          skipped > 0
            ? `这 ${skipped} 道截断题缺少源文件页码信息；重新导入原文件后才能 AI 复查。`
            : '当前没有需要 AI 复查的内容不完整题。',
      })
      return
    }
    if (
      !window.confirm(
        `将用 AI 复查 ${reviewTasks.length} 道内容不完整题；每道会发送相邻页图片，` +
          '会消耗 Token。\n\n建议先确认，再逐条对比 AI 建议。' +
          (skipped > 0 ? `\n另有 ${skipped} 道旧草稿缺少源文件信息，会跳过。` : '') +
          '\n\n确定继续吗？',
      )
    ) {
      return
    }
    setBusy(true)
    setMsg(null)
    setProgressText('')
    try {
      const result = await runReviewJob(reviewTasks)
      setMsg({
        type: result.status === 'cancelled' ? 'err' : 'ok',
        text:
          result.status === 'cancelled'
            ? 'AI 复查已取消，已保留部分结果（如有）。'
            : `AI 复查完成，共 ${reviewTasks.length} 道；建议已显示在对应题目卡片中，请逐条对比后决定是否采用。`,
      })
    } catch (e: any) {
      const m = String(e.message || e)
      setMsg({ type: 'err', text: m })
      if (m.includes('API Key')) onNeedSettings?.()
    } finally {
      setBusy(false)
      setProgressText('')
      setActiveJob(null)
    }
  }

  const handleJobPause = async () => {
    if (!activeJob) return
    try {
      setActiveJob(await api.pauseImportJob(activeJob.id))
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '暂停失败' })
    }
  }

  const handleJobResume = async () => {
    if (!activeJob) return
    try {
      setActiveJob(await api.resumeImportJob(activeJob.id))
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '继续失败' })
    }
  }

  const handleJobCancel = async () => {
    if (!activeJob) return
    try {
      setActiveJob(await api.cancelImportJob(activeJob.id))
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '取消失败' })
    }
  }

  const runFolderScan = async (pathOverride?: string, isAuto = false) => {
    const path = (pathOverride ?? folderPath).trim()
    if (!path) {
      setMsg({ type: 'err', text: '请先填写题库文件夹的本地路径。' })
      return
    }
    setScanning(true)
    setMsg(null)
    setProgressText(
      isAuto
        ? '正在本地扫描默认题库文件夹并识别题库（不消耗 Token）...'
        : '正在本地扫描并识别题库文件（不消耗 Token）...',
    )
    try {
      const res = await api.scanFolder({ path, recursive: true })
      setScanResult(res)
      setFolderPath(res.root)
      const configs: Record<string, ScanConfig> = {}
      for (const e of res.entries) {
        configs[e.path] = defaultScanConfig(e, defaultSubject)
      }
      setScanConfigs(configs)

      if (res.entries.length === 0) {
        setMsg({
          type: 'err',
          text: '该文件夹里没有找到可导入的 PDF / Word / JSON 文件。',
        })
      } else {
        setMsg({
          type: 'ok',
          text:
            `本地识别完成：${res.summary.question_bank} 个题库、` +
            `${res.summary.notes} 个笔记/知识点、${res.summary.answers} 个答案/解析` +
            (res.summary.unknown ? `、${res.summary.unknown} 个待确认` : '') +
            '。只预选题库文件，识别过程未调用 AI、未消耗 Token。',
        })
      }
    } catch (e: any) {
      setScanResult(null)
      setScanConfigs({})
      setMsg({ type: 'err', text: e.message || '扫描文件夹失败' })
    } finally {
      setScanning(false)
      setProgressText('')
    }
  }

  useEffect(() => {
    let alive = true
    api
      .getDefaultFolder()
      .then((info) => {
        if (!alive) return
        setDefaultFolder(info)
        setFolderPath((prev) => prev || info.path)
        if (info.exists && !autoScannedRef.current) {
          autoScannedRef.current = true
          void runFolderScan(info.path, true)
        }
      })
      .catch(() => {
        // 保持手动输入路径可用；没有默认文件夹不阻塞 UI。
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const patchScanConfig = (entry: FolderScanEntry, patch: Partial<ScanConfig>) => {
    setScanConfigs((prev) => {
      const base = prev[entry.path] || defaultScanConfig(entry, defaultSubject)
      return { ...prev, [entry.path]: { ...base, ...patch } }
    })
  }

  const setAllSelections = (onlyQuestionBanks: boolean) => {
    if (!scanResult) return
    setScanConfigs((prev) => {
      const next: Record<string, ScanConfig> = { ...prev }
      for (const e of scanResult.entries) {
        const base = next[e.path] || defaultScanConfig(e, defaultSubject)
        next[e.path] = {
          ...base,
          selected: onlyQuestionBanks ? e.category === 'question_bank' : false,
        }
      }
      return next
    })
  }

  const selectedEntries = scanResult
    ? scanResult.entries.filter((e) => scanConfigs[e.path]?.selected)
    : []

  const selectedPdfPages = selectedEntries.reduce((total, e) => {
    if (e.ext !== '.pdf') return total
    const cfg = scanConfigs[e.path]
    if (!cfg) return total
    const maxPage = Math.max(1, e.page_count)
    const start = Math.max(1, Math.min(cfg.startPage, maxPage))
    const end = Math.max(start, Math.min(cfg.endPage, maxPage))
    return total + (end - start + 1)
  }, 0)

  const handleFilePick = async (file: File) => {
    if (busy || scanning) return
    setBusy(true)
    setMsg(null)
    setInspectInfo(null)
    setProgressText(`正在检查文件「${file.name}」...`)
    try {
      const info = await api.inspectImport(file)
      setInspectInfo(info)
      setExamStructure(null)
      setStartPage(1)
      setAnswerStartPage(1)
      setAnswerEndPage(Math.max(1, info.page_count))
      const textPreferred =
        info.mode === 'pdf_vision' &&
        info.text_fast_available &&
        info.recommended_mode === 'text'
      setPdfParseMode(textPreferred ? 'text' : 'vision')
      setEndPage(
        textPreferred && info.page_count <= 80
          ? Math.max(1, info.page_count)
          : Math.min(info.page_count, 5),
      )
      if (info.mode === 'pdf_vision') {
        void runDetectExamStructure(info.file_token, info.page_count)
      }
      if (!newBankName) {
        setNewBankName(file.name.replace(/\.[^.]+$/, ''))
      }
      if (info.mode === 'json_direct' && info.questions) {
        appendDrafts(
          info.questions.map((q) =>
            jsonQuestionToDraft(q, defaultSubject, info.original_name),
          ),
        )
        setMsg({
          type: 'ok',
          text: `已从 JSON 读取 ${info.questions.length} 道题目并追加到待入库列表，请核对后入库。`,
        })
      } else if (info.mode === 'zip_backup') {
        setMsg({
          type: 'ok',
          text:
            `检测到完整备份：${info.bank_count ?? 0} 个题库、` +
            `${info.question_count ?? 0} 道题目、${info.attempt_count ?? 0} 条作答。` +
            '恢复不会消耗 API Token。',
        })
      }
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '文件上传检查失败' })
    } finally {
      setBusy(false)
      setProgressText('')
    }
  }

  const runDetectExamStructure = async (token: string, pageCount: number) => {
    setDetectingStructure(true)
    try {
      const res = await api.detectExamStructure({ file_token: token })
      setExamStructure(res)
      if (res.has_exam_pairs && res.question_start && res.question_end && res.answer_start && res.answer_end) {
        setStartPage(res.question_start)
        setEndPage(res.question_end)
        setAnswerStartPage(res.answer_start)
        setAnswerEndPage(res.answer_end)
        setPdfParseMode('vision_exam')
      } else {
        setAnswerStartPage(Math.min(pageCount, Math.max(1, Math.ceil(pageCount / 2))))
        setAnswerEndPage(Math.max(1, pageCount))
      }
    } catch {
      // Keep manual mode available even if structure detection fails
    } finally {
      setDetectingStructure(false)
    }
  }

  const handleRunParse = async () => {
    if (!inspectInfo) return
    if (inspectInfo.mode !== 'pdf_vision' && inspectInfo.mode !== 'docx_text') return
    if (busy) return
    let task: ImportJobTask
    if (inspectInfo.mode === 'pdf_vision') {
      const s = Math.max(1, Math.min(startPage, inspectInfo.page_count))
      const e = Math.max(s, Math.min(endPage, inspectInfo.page_count))
      if (pdfParseMode === 'vision_exam') {
        const aS = Math.max(1, Math.min(answerStartPage, inspectInfo.page_count))
        const aE = Math.max(aS, Math.min(answerEndPage, inspectInfo.page_count))
        const totalP = e - s + 1 + (aE - aS + 1)
        if (
          totalP > 20 &&
          !window.confirm(
            `视觉试卷配对将处理题目页 ${s}-${e} 和答案页 ${aS}-${aE}（共 ${totalP} 页范围），按套发送给视觉模型，会消耗较多 Token。\n\n建议先选 2~3 套验证效果；确定继续吗？`,
          )
        ) {
          return
        }
        task = {
          kind: 'pdf_vision_exam',
          file_token: inspectInfo.file_token,
          source_name: inspectInfo.original_name,
          start_page: s,
          end_page: e,
          answer_start_page: aS,
          answer_end_page: aE,
          default_subject: defaultSubject,
          strict_mode: strictMode,
        }
      } else {
        if (
          e - s + 1 > 30 &&
          !window.confirm(
            `将解析 ${e - s + 1} 页 PDF（${pdfParseMode === 'text' ? '快速文本' : '视觉'}模式），会调用 AI 并消耗 Token。\n\n确定继续吗？`,
          )
        ) {
          return
        }
        task = {
          kind:
            pdfParseMode === 'text' && inspectInfo.text_fast_available
              ? 'pdf_text'
              : 'pdf_vision',
          file_token: inspectInfo.file_token,
          source_name: inspectInfo.original_name,
          start_page: s,
          end_page: e,
          default_subject: defaultSubject,
          strict_mode: strictMode,
        }
      }
    } else {
      task = {
        kind: 'docx',
        file_token: inspectInfo.file_token,
        source_name: inspectInfo.original_name,
        default_subject: defaultSubject,
        strict_mode: strictMode,
      }
    }
    setBusy(true)
    setMsg(null)
    setProgressText('')
    try {
      const result = await runImportJob([task])
      if (result.status === 'cancelled') {
        setMsg({
          type: 'err',
          text: `解析已取消，已保留 ${result.total} 道题目草稿。`,
        })
      } else {
        setMsg({
          type: 'ok',
          text: `解析完成！共提取 ${result.total} 道题目并追加到待入库列表（重复题干已自动合并），请核对后入库。`,
        })
      }
    } catch (e: any) {
      const m = String(e.message || e)
      setMsg({ type: 'err', text: m })
      if (m.includes('API Key')) onNeedSettings?.()
    } finally {
      setBusy(false)
      setProgressText('')
      setActiveJob(null)
    }
  }

  const handleParseFolder = async () => {
    if (!scanResult) return
    if (busy || scanning) return
    const selected = scanResult.entries.filter(
      (e) => scanConfigs[e.path]?.selected,
    )
    if (selected.length === 0) {
      setMsg({ type: 'err', text: '请先勾选至少一个要解析的文件。' })
      return
    }
    setBusy(true)
    setMsg(null)
    setProgressText('')
    setActiveJob(null)
    const tasks: ImportJobTask[] = []
    const directDrafts: DraftImportQuestion[] = []
    let totalPages = 0
    let autoPaired = 0
    try {
      for (let fi = 0; fi < selected.length; fi++) {
        const entry = selected[fi]
        const cfg = scanConfigs[entry.path]
        if (!cfg) continue
        setProgressText(`正在准备「${entry.name}」（${fi + 1}/${selected.length}）...`)
        const info = await api.registerLocalFile(entry.path)
        if (info.mode === 'pdf_vision') {
          const maxPage = Math.max(1, info.page_count)
          const s = Math.max(1, Math.min(cfg.startPage, maxPage))
          const e = Math.max(s, Math.min(cfg.endPage, maxPage))
          if (
            cfg.parseMode === 'text' &&
            cfg.parseModeTouched &&
            info.text_fast_available
          ) {
            tasks.push({
              kind: 'pdf_text',
              file_token: info.file_token,
              source_name: entry.name,
              start_page: s,
              end_page: e,
              default_subject: cfg.subject,
              strict_mode: strictMode,
            })
            totalPages += e - s + 1
          } else {
            let structure: ExamStructureResult | null = null
            try {
              structure = await api.detectExamStructure({
                file_token: info.file_token,
              })
            } catch {
              structure = null
            }
            const qStart = structure?.question_start ?? null
            const qEnd = structure?.question_end ?? null
            const aStart = structure?.answer_start ?? null
            const aEnd = structure?.answer_end ?? null
            if (structure?.has_exam_pairs && qStart && qEnd && aStart && aEnd) {
              tasks.push({
                kind: 'pdf_vision_exam',
                file_token: info.file_token,
                source_name: entry.name,
                start_page: qStart,
                end_page: qEnd,
                answer_start_page: aStart,
                answer_end_page: aEnd,
                default_subject: cfg.subject,
                strict_mode: strictMode,
              })
              totalPages += qEnd - qStart + 1 + (aEnd - aStart + 1)
              autoPaired += 1
              setScanConfigs((prev) => {
                const base = prev[entry.path] || cfg
                return {
                  ...prev,
                  [entry.path]: {
                    ...base,
                    parseMode: 'vision_exam',
                    startPage: qStart,
                    endPage: qEnd,
                  },
                }
              })
            } else if (cfg.parseMode === 'vision_exam') {
              throw new Error(
                `「${entry.name}」没有检测到可配对的试卷结构，请改用视觉或快速文本解析。`,
              )
            } else if (cfg.parseMode === 'text' && info.text_fast_available) {
              tasks.push({
                kind: 'pdf_text',
                file_token: info.file_token,
                source_name: entry.name,
                start_page: s,
                end_page: e,
                default_subject: cfg.subject,
                strict_mode: strictMode,
              })
              totalPages += e - s + 1
            } else {
              tasks.push({
                kind: 'pdf_vision',
                file_token: info.file_token,
                source_name: entry.name,
                start_page: s,
                end_page: e,
                default_subject: cfg.subject,
                strict_mode: strictMode,
              })
              totalPages += e - s + 1
            }
          }
        } else if (info.mode === 'docx_text') {
          tasks.push({
            kind: 'docx',
            file_token: info.file_token,
            source_name: entry.name,
            default_subject: cfg.subject,
            strict_mode: strictMode,
          })
        } else if (info.mode === 'json_direct') {
          const withSource = (info.questions || []).map((q) =>
            jsonQuestionToDraft(q, cfg.subject, entry.name),
          )
          directDrafts.push(...withSource)
        } else {
          throw new Error(`「${entry.name}」的格式暂不支持文件夹解析`)
        }
      }
      setProgressText('')
      if (totalPages > 30) {
        const pairNote = autoPaired
          ? `\n其中有 ${autoPaired} 个文件检测到题答分离，将按试卷配对处理。`
          : ''
        if (
          !window.confirm(
            `当前任务预计处理 ${totalPages} 个 PDF 页面，会调用 AI 模型并消耗 Token。${pairNote}\n\n确定继续吗？`,
          )
        ) {
          setMsg({ type: 'ok', text: '已取消解析，未调用 AI。' })
          return
        }
      }
      appendDrafts(directDrafts)
      const directTotal = directDrafts.length
      const pairSummary = autoPaired
        ? `，其中 ${autoPaired} 个文件自动按试卷配对`
        : ''
      if (tasks.length === 0) {
        setMsg({
          type: 'ok',
          text:
            `已解析 ${selected.length} 个文件，提取 ${directTotal} 道题目并追加到待入库列表` +
            pairSummary +
            '（重复题干已自动合并），请核对后入库。',
        })
      } else {
        const result = await runImportJob(tasks)
        const total = directTotal + result.total
        if (result.status === 'cancelled') {
          setMsg({
            type: 'err',
            text:
              `解析已取消，已解析的文件共保留 ${total} 道题目草稿` +
              pairSummary +
              '（重复题干已自动合并），请核对后入库。',
          })
        } else {
          setMsg({
            type: 'ok',
            text:
              `已解析 ${selected.length} 个文件，提取 ${total} 道题目并追加到待入库列表` +
              pairSummary +
              '（重复题干已自动合并），请核对后入库。',
          })
        }
      }
    } catch (e: any) {
      const m = String(e.message || e)
      setMsg({ type: 'err', text: m })
      if (m.includes('API Key')) onNeedSettings?.()
    } finally {
      setBusy(false)
      setProgressText('')
      setActiveJob(null)
    }
  }

  const handleCommit = async () => {
    if (drafts.length === 0) return
    if (busy) return
    const importIssueEntries = drafts.map(getDraftIssueInfo)
    const importIssueCount = importIssueEntries.filter((info) => info.issue).length
    const importReviewCount = importIssueEntries.filter((info) => info.review).length
    const pendingSuggestionCount = drafts.filter(
      (draft) => draft.draft_id && reviewSuggestions[draft.draft_id],
    ).length
    if (importIssueCount > 0 || pendingSuggestionCount > 0) {
      const messages: string[] = []
      if (importIssueCount > 0) {
        messages.push(
          `还有 ${importIssueCount} 道题目带有待核查、警告或答案未匹配（其中待核查 ${importReviewCount} 道）。`,
        )
      }
      if (pendingSuggestionCount > 0) {
        messages.push(
          `还有 ${pendingSuggestionCount} 条 AI 复查建议尚未采用或忽略。`,
        )
      }
      messages.push('建议先用「只看有问题」筛选并逐题核对。')
      if (!window.confirm(`${messages.join('\n')}\n\n仍然确认全部入库吗？`)) {
        return
      }
    }
    setBusy(true)
    setMsg(null)
    try {
      let bankIdNum = Number(targetBankId)
      let createdNewBank = false
      if (targetBankId === 'new' || !banks.length) {
        const subjects = Array.from(
          new Set(drafts.map((d) => d.subject).filter(Boolean)),
        )
        const fallbackName =
          subjects.length === 1 ? `${subjects[0]}题库` : '智能导入题库'
        const name = newBankName.trim() || fallbackName || `${defaultSubject}题库`
        const bankSubject =
          subjects.length === 1 ? subjects[0] : defaultSubject
        const created = await api.createBank({ name, subject: bankSubject })
        bankIdNum = created.id
        createdNewBank = true
      }
        const res = await api.commitImport({
          bank_id: bankIdNum,
          source_file: inspectInfo?.original_name || '智能文件夹/手动导入',
          skip_duplicates: skipDuplicates,
          update_existing_answers: updateExistingAnswers,
          questions: drafts,
        })
        const skipped = res.skipped_duplicates || 0
        const updatedAnswers = res.updated_answers || 0
        let text =
          res.inserted > 0
            ? `成功入库 ${res.inserted} 道题目`
            : '没有新题目入库'
        if (skipped > 0) text += `，跳过 ${skipped} 道重复题`
        if (updatedAnswers > 0) text += `，为 ${updatedAnswers} 道已有题目补录了缺失答案/解析`
        if (updateExistingAnswers && skipped > 0 && updatedAnswers === 0) {
          text += '，重复题未发现可补录的空答案'
        }
      text += '！现在就可以去「刷题」页面练习。'
      setMsg({ type: 'ok', text })
      setDrafts([])
      setDraftFilter('all')
      setReviewSuggestions({})
      setInspectInfo(null)
      if (createdNewBank) setTargetBankId(String(bankIdNum))
      onImported()
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '入库失败' })
    } finally {
      setBusy(false)
    }
  }

  const handleRestoreZip = async () => {
    if (!inspectInfo || inspectInfo.mode !== 'zip_backup') return
    if (
      !window.confirm(
        `将把备份追加恢复到当前数据库（不会删除现有内容）：\n` +
          `题库 ${inspectInfo.bank_count ?? 0} 个、题目 ${inspectInfo.question_count ?? 0} 道` +
          (restoreAttempts
            ? `、作答 ${inspectInfo.attempt_count ?? 0} 条`
            : '') +
          '。\n\n继续吗？',
      )
    ) {
      return
    }
    setBusy(true)
    setMsg(null)
    setProgressText('正在恢复完整备份...')
    try {
      const res = await api.restoreZip(inspectInfo.file_token, restoreAttempts)
      setMsg({
        type: 'ok',
        text:
          `恢复完成：新增题库 ${res.inserted_banks} 个、题目 ${res.inserted_questions} 道、` +
          `作答 ${res.inserted_attempts} 条，媒体文件 ${res.media_restored} 个。`,
      })
      setInspectInfo(null)
      onImported()
    } catch (e: any) {
      setMsg({ type: 'err', text: e.message || '恢复备份失败' })
    } finally {
      setBusy(false)
      setProgressText('')
    }
  }

  const updateDraft = (idx: number, patch: Partial<DraftImportQuestion>) => {
    setDrafts((prev) =>
      prev.map((d, i) => {
        if (i !== idx) return d
        const next = { ...d, ...patch }
        if (
          (patch.answer !== undefined || patch.options !== undefined) &&
          next.qtype === 'single' &&
          (next.options?.length || 0) >= 2 &&
          choiceLetters(next.answer || '').length > 1
        ) {
          next.qtype = 'multi'
        }
        if (patch.answer !== undefined && typeof next.answer_matched === 'boolean') {
          next.answer_matched = Boolean(String(next.answer || '').trim())
        }
        return next
      }),
    )
  }

  const removeDraft = (idx: number) => {
    const targetId = drafts[idx]?.draft_id
    setDrafts((prev) => prev.filter((_, i) => i !== idx))
    if (targetId) {
      setReviewSuggestions((prev) => {
        if (!(targetId in prev)) return prev
        const next = { ...prev }
        delete next[targetId]
        return next
      })
    }
  }

  const markDraftReviewed = (idx: number) => {
    const targetId = drafts[idx]?.draft_id
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === idx
          ? {
              ...d,
              tags: (d.tags || []).filter((tag) => tag !== '待核查'),
              warnings: [],
            }
          : d,
        ),
    )
    if (targetId) {
      setReviewSuggestions((prev) => {
        if (!(targetId in prev)) return prev
        const next = { ...prev }
        delete next[targetId]
        return next
      })
    }
  }

  const dismissReviewSuggestion = (targetId: string | undefined) => {
    if (!targetId) return
    setReviewSuggestions((prev) => {
      if (!(targetId in prev)) return prev
      const next = { ...prev }
      delete next[targetId]
      return next
    })
  }

  const applyReviewSuggestion = (idx: number) => {
    const draft = drafts[idx]
    const targetId = draft?.draft_id
    if (!targetId) return
    const suggestion = reviewSuggestions[targetId]
    if (!suggestion || suggestion.review_error) return
    setDrafts((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item
        const next = { ...item }
        if (suggestion.qtype && QUESTION_TYPES.includes(suggestion.qtype)) {
          next.qtype = suggestion.qtype
        }
        if (typeof suggestion.prompt === 'string' && suggestion.prompt.trim()) {
          next.prompt = suggestion.prompt
        }
        if (Array.isArray(suggestion.options) && suggestion.options.length > 0) {
          next.options = suggestion.options
        }
        if (
          typeof suggestion.source_quote === 'string' &&
          suggestion.source_quote.trim()
        ) {
          next.source_quote = suggestion.source_quote
        }
        if (typeof suggestion.section === 'string' && suggestion.section.trim()) {
          next.section = suggestion.section
        }
        if (
          typeof suggestion.paper_label === 'string' &&
          suggestion.paper_label.trim()
        ) {
          next.paper_label = suggestion.paper_label
        }
        if (
          typeof suggestion.question_number === 'string' &&
          suggestion.question_number.trim()
        ) {
          next.question_number = suggestion.question_number
        }
        const nextWarnings = Array.isArray(suggestion.warnings)
          ? suggestion.warnings
          : []
        next.warnings = nextWarnings
        const resolved =
          suggestion.complete !== false && nextWarnings.length === 0
        const nextTags = [...(next.tags || [])]
        if (resolved) {
          next.tags = nextTags.filter((tag) => tag !== '待核查')
        } else if (!nextTags.includes('待核查')) {
          next.tags = [...nextTags, '待核查']
        }
        return next
      }),
    )
    dismissReviewSuggestion(targetId)
  }

  const draftSubjects = Array.from(new Set(drafts.map((d) => d.subject).filter(Boolean)))
  const draftIssueEntries = drafts.map((draft, index) => ({
    draft,
    index,
    info: getDraftIssueInfo(draft),
  }))
  const draftIssueCounts = draftIssueEntries.reduce(
    (acc, entry) => {
      if (entry.info.issue) acc.issue += 1
      if (entry.info.review) acc.review += 1
      if (entry.info.unmatched) acc.unmatched += 1
      if (entry.info.truncated) acc.truncated += 1
      if (entry.info.warned) acc.warned += 1
      return acc
    },
    { issue: 0, review: 0, unmatched: 0, truncated: 0, warned: 0 },
  )
  const otherWarningCount = draftIssueEntries.filter(
    (entry) => entry.info.warned && !entry.info.truncated && !entry.info.unmatched,
  ).length
  const reviewableTruncatedCount = draftIssueEntries.filter(
    (entry) => entry.info.truncated && canAiReviewDraft(entry.draft),
  ).length
  const pendingSuggestionCount = draftIssueEntries.filter(
    (entry) =>
      entry.draft.draft_id && reviewSuggestions[entry.draft.draft_id],
  ).length
  const visibleDraftEntries = draftIssueEntries.filter((entry) =>
    draftMatchesFilter(entry.info, draftFilter),
  )
  const draftFilterOptions: Array<{
    key: DraftFilter
    label: string
    count: number
  }> = [
    { key: 'all', label: '全部', count: drafts.length },
    { key: 'issues', label: '只看有问题', count: draftIssueCounts.issue },
    { key: 'review', label: '待核查', count: draftIssueCounts.review },
    { key: 'truncated', label: '内容不完整', count: draftIssueCounts.truncated },
    { key: 'unmatched', label: '答案未匹配', count: draftIssueCounts.unmatched },
    { key: 'warned', label: '有警告', count: draftIssueCounts.warned },
  ]

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">导入题库（PDF / Word / JSON / ZIP）</h1>
        <p className="mt-1 text-sm text-slate-500">
          先让工具在本地自动认出哪些是题库（不消耗 Token），再只把选中的题库交给 AI 切题；笔记、答案书默认不发送。
        </p>
      </div>

      {activeJob && (
        <div className="sticky top-2 z-20 rounded-2xl border border-blue-200 bg-blue-50/95 px-4 py-3 shadow-sm backdrop-blur">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              {activeJob.status === 'paused' ? (
                <Pause className="w-4 h-4 text-amber-600" />
              ) : (
                <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
              )}
              {jobPurpose === 'review' ? 'AI 复查任务' : '批量解析任务'} ·{' '}
              {importJobStatusLabel(activeJob.status)}
            </div>
            <span className="text-xs text-slate-600">
              {activeJob.current || '正在准备解析内容...'}
            </span>
            <span className="text-xs text-slate-500">
              {activeJob.total > 0
                ? `${activeJob.done} / ${activeJob.total} 单元`
                : '正在估算工作量'}
              {jobPurpose === 'review'
                ? ` · 已生成 ${activeJob.question_count} 条建议`
                : ` · 已提取 ${activeJob.question_count} 道题`}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {activeJob.status === 'paused' ? (
                <button
                  type="button"
                  onClick={handleJobResume}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  继续
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleJobPause}
                  disabled={
                    activeJob.status !== 'running' ||
                    activeJob.pause_requested ||
                    activeJob.cancel_requested
                  }
                  className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 text-xs font-medium disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Pause className="w-3.5 h-3.5" />
                  {activeJob.status === 'pausing' ? '暂停中' : '暂停'}
                </button>
              )}
              <button
                type="button"
                onClick={handleJobCancel}
                disabled={
                  activeJob.cancel_requested ||
                  ['cancelling', 'cancelled', 'done', 'failed'].includes(activeJob.status)
                }
                className="px-3 py-1.5 rounded-lg bg-white hover:bg-red-50 text-red-600 border border-red-200 text-xs font-medium disabled:opacity-50 flex items-center gap-1.5"
              >
                <XCircle className="w-3.5 h-3.5" />
                {activeJob.status === 'cancelling' ? '取消中' : '取消'}
              </button>
            </div>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-blue-100">
            <div
              className="h-full rounded-full bg-blue-600 transition-all"
              style={{
                width: `${activeJob.total > 0 ? Math.min(100, (activeJob.done / activeJob.total) * 100) : 0}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Smart folder scan (local, zero token) */}
      <div className="rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50/70 via-white to-white p-6 shadow-sm space-y-4">
        <div className="flex items-start gap-3">
          <FolderSearch className="w-6 h-6 text-blue-600 shrink-0 mt-0.5" />
          <div>
            <div className="text-sm font-semibold text-slate-900">
              智能识别题库文件夹（零 Token）
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              扫描本地文件夹，根据文件名和正文特征自动区分「题库 / 笔记知识点 / 答案解析」。
              识别完全在本地完成，不调用 AI；只有你勾选的文件才会进入下一步的模型解析。
            </p>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              含「前面题目、后面参考答案」结构的 PDF 会自动检测试卷标题，并按套配对答案；识别出的题目和答案会一起进入草稿区。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={folderPath}
            onChange={(e) => setFolderPath(e.target.value)}
            placeholder={'例如 D:\\题库'}
            className="flex-1 min-w-[260px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
          />
          <button
            type="button"
            onClick={() => runFolderScan()}
            disabled={scanning || busy}
            className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium disabled:opacity-60 flex items-center gap-2"
          >
            {scanning ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            {scanning ? '正在识别...' : '扫描并识别'}
          </button>
        </div>

        {defaultFolder && (
          <div className="text-[11px] text-slate-500">
            {defaultFolder.exists ? (
              <>
                默认题库文件夹：{' '}
                <code className="px-1 py-0.5 rounded bg-slate-100 font-mono">
                  {defaultFolder.default_path}
                </code>{' '}
                （位于工具同级目录，已自动扫描）
              </>
            ) : (
              <>未找到工具同级目录下的「题库」文件夹，可手动填写路径后扫描。</>
            )}
          </div>
        )}

        {scanResult && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                题库 {scanResult.summary.question_bank}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-medium">
                笔记/知识点 {scanResult.summary.notes}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-sky-50 text-sky-700 border border-sky-200 font-medium">
                答案/解析 {scanResult.summary.answers}
              </span>
              {scanResult.summary.unknown > 0 && (
                <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200 font-medium">
                  待确认 {scanResult.summary.unknown}
                </span>
              )}
              <span className="text-slate-400">
                共 {scanResult.summary.total} 个可导入文件
              </span>
            </div>

            {scanResult.entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">
                这个文件夹里没有找到可导入的 PDF / Word / JSON 文件。
              </div>
            ) : (
              <div className="space-y-2">
                {scanResult.entries.map((entry) => {
                  const cfg =
                    scanConfigs[entry.path] || defaultScanConfig(entry, defaultSubject)
                  return (
                    <div
                      key={entry.path}
                      className={`rounded-xl border p-3 transition ${
                        cfg.selected
                          ? 'border-blue-200 bg-white'
                          : 'border-slate-200 bg-slate-50/70'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <input
                          type="checkbox"
                          checked={cfg.selected}
                          onChange={(e) =>
                            patchScanConfig(entry, { selected: e.target.checked })
                          }
                          className="mt-1 accent-blue-600"
                          title="勾选后才会送入 AI 解析"
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-slate-800 break-all">
                              {entry.name}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${CATEGORY_STYLE[entry.category]}`}
                            >
                              {entry.category_label}
                            </span>
                            <span className="text-[11px] text-slate-400">
                              {CONFIDENCE_LABEL[entry.confidence] || entry.confidence}
                            </span>
                            {entry.is_scanned && (
                              <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200 text-[10px]">
                                扫描版
                              </span>
                            )}
                            {entry.ext === '.pdf' && entry.text_fast_available && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px]">
                                可快速文本
                              </span>
                            )}
                            {entry.ext === '.pdf' && (
                              <span className="text-[11px] text-slate-400">
                                {entry.page_count} 页
                              </span>
                            )}
                            <span className="text-[11px] text-slate-400">
                              {formatBytes(entry.size)}
                            </span>
                          </div>
                          {entry.dir && (
                            <div className="text-[11px] text-slate-400 break-all">
                              {entry.dir} / {entry.rel_path.split('/').pop()}
                            </div>
                          )}
                          <div className="text-xs leading-relaxed text-slate-500">
                            {entry.reason}
                          </div>

                          {cfg.selected && (
                            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600">
                              <label className="inline-flex items-center gap-1.5">
                                学科
                                <select
                                  value={cfg.subject}
                                  onChange={(e) =>
                                    patchScanConfig(entry, { subject: e.target.value })
                                  }
                                  className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                                >
                                  {Array.from(new Set([...SUBJECT_OPTIONS, cfg.subject])).map(
                                    (s) => (
                                      <option key={s} value={s}>
                                        {s}
                                      </option>
                                    ),
                                  )}
                                </select>
                              </label>
                              {entry.ext === '.pdf' && (
                                <div className="inline-flex flex-wrap items-center gap-1.5">
                                  页码
                                  <input
                                    type="number"
                                    min={1}
                                    max={Math.max(1, entry.page_count)}
                                    value={cfg.startPage}
                                    onChange={(e) =>
                                      patchScanConfig(entry, {
                                        startPage: Math.max(
                                          1,
                                          Math.min(
                                            Math.max(1, entry.page_count),
                                            Number(e.target.value) || 1,
                                          ),
                                        ),
                                      })
                                    }
                                    className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center text-xs"
                                  />
                                  <span className="text-slate-400">至</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={Math.max(1, entry.page_count)}
                                    value={cfg.endPage}
                                    onChange={(e) =>
                                      patchScanConfig(entry, {
                                        endPage: Math.max(
                                          1,
                                          Math.min(
                                            Math.max(1, entry.page_count),
                                            Number(e.target.value) || 1,
                                          ),
                                        ),
                                      })
                                    }
                                    className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center text-xs"
                                  />
                                  <span className="text-slate-400">
                                    / {Math.max(1, entry.page_count)} 页
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      patchScanConfig(entry, {
                                        endPage: Math.max(1, entry.page_count),
                                      })
                                    }
                                    className="text-blue-600 hover:underline"
                                  >
                                    全部页
                                  </button>
                                </div>
                              )}
                              {entry.ext === '.pdf' && (
                                <label className="inline-flex items-center gap-1.5">
                                  解析方式
                                  <select
                                    value={cfg.parseMode}
                                    disabled={!entry.text_fast_available}
                                    onChange={(e) =>
                                      patchScanConfig(entry, {
                                        parseMode: e.target.value as
                                          | 'vision'
                                          | 'vision_exam'
                                          | 'text',
                                        parseModeTouched: true,
                                      })
                                    }
                                    className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs disabled:opacity-60"
                                  >
                                    <option value="vision">视觉（公式/配图更准）</option>
                                    <option value="vision_exam">
                                      视觉试卷配对（自动识别前题后答）
                                    </option>
                                    <option value="text">快速文本（省 Token）</option>
                                  </select>
                                </label>
                              )}
                              {entry.ext === '.pdf' && cfg.parseMode === 'text' && (
                                <span className="text-[11px] text-slate-400">
                                  不识别配图；题干和答案分页时请把答案页选进范围
                                </span>
                              )}
                              {entry.ext === '.pdf' && cfg.parseMode === 'vision_exam' && (
                                <span className="text-[11px] text-slate-400">
                                  解析前自动按试卷标题切分题目页与答案页
                                </span>
                              )}
                              {entry.ext !== '.pdf' && (
                                <span className="text-[11px] text-slate-400">
                                  Word / JSON 将整体解析（长 Word 自动分块）
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {scanResult.entries.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200/70 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAllSelections(true)}
                    className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                  >
                    只选题库
                  </button>
                  <button
                    type="button"
                    onClick={() => setAllSelections(false)}
                    className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                  >
                    清空选择
                  </button>
                  <span className="text-[11px] text-slate-500">
                    已选 {selectedEntries.length} 个文件
                    {selectedPdfPages > 0 ? `，PDF 共 ${selectedPdfPages} 页` : ''}
                  </span>
                  {selectedPdfPages > 30 && (
                    <span className="text-[11px] text-amber-600">
                      页数较多，将消耗较多 Token，请确认
                    </span>
                  )}
                  {scanResult.skipped_files > 0 && (
                    <span className="text-[11px] text-amber-600">
                      文件夹文件过多，仅扫描前 {scanResult.max_files} 个，跳过{' '}
                      {scanResult.skipped_files} 个
                    </span>
                  )}
                  <label
                    className="inline-flex items-center gap-1.5 text-xs text-slate-600"
                    title="禁止改写题干或补全缺失条件，要求返回原文片段和疑点；疑点题会自动标为待核查。会略增输出 Token。"
                  >
                    <input
                      type="checkbox"
                      checked={strictMode}
                      onChange={(e) => setStrictMode(e.target.checked)}
                      className="accent-emerald-600"
                    />
                    严格提取
                  </label>
                  {selectedEntries.some(
                    (e) => e.ext === '.pdf' && scanConfigs[e.path]?.parseMode === 'vision',
                  ) && (
                    <span className="text-[11px] text-slate-400">
                      视觉模式会自动附带前后页作为跨页上下文，Token 会更高
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleParseFolder}
                  disabled={busy || scanning || selectedEntries.length === 0}
                  className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-50 flex items-center gap-2"
                >
                  {busy ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  解析选中文件（{selectedEntries.length}）
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Upload Box */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-5">
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            const f = e.dataTransfer.files?.[0]
            if (f && !busy && !scanning) handleFilePick(f)
          }}
          onClick={() => {
            if (!busy && !scanning) fileInputRef.current?.click()
          }}
          className="cursor-pointer rounded-2xl border-2 border-dashed border-slate-300 hover:border-blue-400 hover:bg-blue-50/30 transition p-8 text-center"
        >
          <UploadCloud className="w-10 h-10 text-blue-500 mx-auto mb-3" />
          <div className="text-sm font-semibold text-slate-800">
            点击选择或拖拽上传单个文件
          </div>
          <div className="mt-1 text-xs text-slate-500">
            支持 <code className="px-1 bg-slate-100 rounded">.pdf</code>（推荐）、<code className="px-1 bg-slate-100 rounded">.docx</code>、<code className="px-1 bg-slate-100 rounded">.doc</code>、<code className="px-1 bg-slate-100 rounded">.json</code>、<code className="px-1 bg-slate-100 rounded">.zip</code>（完整备份）
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.doc,.docx,.json,.zip"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) handleFilePick(f)
              e.target.value = ''
            }}
          />
        </div>

        {/* Inspect Result & Controls */}
        {inspectInfo && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <FileText className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-slate-900">
                    {inspectInfo.original_name}
                    <span className="ml-2 text-xs font-normal text-slate-500">
                      {inspectInfo.mode === 'zip_backup'
                        ? `题库 ${inspectInfo.bank_count ?? 0} 个 · 题目 ${inspectInfo.question_count ?? 0} 道 · 作答 ${inspectInfo.attempt_count ?? 0} 条`
                        : `共 ${inspectInfo.page_count} 页`}
                    </span>
                  </div>
                  <div className="text-xs text-slate-600 mt-0.5">{inspectInfo.note}</div>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {inspectInfo.mode !== 'zip_backup' && (
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-slate-600">默认学科：</span>
                  <select
                    value={defaultSubject}
                    onChange={(e) => setDefaultSubject(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                  >
                    {SUBJECT_OPTIONS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {inspectInfo.mode === 'pdf_vision' && (
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-slate-600">解析方式：</span>
                  <select
                    value={pdfParseMode}
                    onChange={(e) =>
                      setPdfParseMode(e.target.value as 'vision' | 'vision_exam' | 'text')
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                  >
                    <option value="vision">视觉逐页解析（公式/配图更准）</option>
                    <option value="vision_exam">视觉试卷配对（前题后答自动配对）</option>
                    <option value="text" disabled={!inspectInfo.text_fast_available}>
                      快速文本（纯文字，省 Token）
                    </option>
                  </select>
                </div>
              )}

              {inspectInfo.mode === 'pdf_vision' && (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="text-slate-600">
                    {pdfParseMode === 'vision_exam' ? '题目页范围：' : '解析页码：'}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={inspectInfo.page_count}
                    value={startPage}
                    onChange={(e) => setStartPage(Number(e.target.value))}
                    className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center"
                  />
                  <span className="text-slate-400">至</span>
                  <input
                    type="number"
                    min={1}
                    max={inspectInfo.page_count}
                    value={endPage}
                    onChange={(e) => setEndPage(Number(e.target.value))}
                    className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center"
                  />
                  {pdfParseMode === 'vision_exam' && (
                    <>
                      <span className="text-slate-600 ml-2">答案页范围：</span>
                      <input
                        type="number"
                        min={1}
                        max={inspectInfo.page_count}
                        value={answerStartPage}
                        onChange={(e) => setAnswerStartPage(Number(e.target.value))}
                        className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center"
                      />
                      <span className="text-slate-400">至</span>
                      <input
                        type="number"
                        min={1}
                        max={inspectInfo.page_count}
                        value={answerEndPage}
                        onChange={(e) => setAnswerEndPage(Number(e.target.value))}
                        className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white text-center"
                      />
                    </>
                  )}
                  <span className="text-xs text-slate-400">
                    {pdfParseMode === 'vision_exam'
                      ? `（共 ${inspectInfo.page_count} 页 · 按套配对，支持中途暂停）`
                      : pdfParseMode === 'text'
                      ? `（共 ${inspectInfo.page_count} 页；题干和答案分页时请把答案页也选进范围）`
                      : `（共 ${inspectInfo.page_count} 页，建议一次 3~5 页以方便校对）`}
                  </span>
                </div>
              )}

              {inspectInfo.mode === 'pdf_vision' && pdfParseMode === 'vision_exam' && (
                <div className="w-full rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900 space-y-1">
                  {detectingStructure ? (
                    <div className="flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      正在本地检测试卷标题与题答页码结构（不消耗 Token）...
                    </div>
                  ) : examStructure ? (
                    <>
                      <div className="font-medium">{examStructure.note}</div>
                      {examStructure.sets.length > 0 && (
                        <details className="pt-0.5">
                          <summary className="cursor-pointer text-indigo-700 hover:underline">
                            查看自动识别到的 {examStructure.sets.length} 套试卷页码分布
                          </summary>
                          <div className="mt-1.5 max-h-40 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-1 text-[11px] font-mono">
                            {examStructure.sets.map((s) => (
                              <div
                                key={`${s.label}-${s.question_pages.join(',')}`}
                                className="rounded bg-white/80 px-2 py-1 border border-indigo-100"
                              >
                                {s.paper_label}：题 [{s.question_pages.join(',')}] / 答 [
                                {s.answer_pages.length ? s.answer_pages.join(',') : '未匹配'}]
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </>
                  ) : (
                    <div>可手动填写题目页与答案页范围；按套调用视觉模型并支持暂停/继续。</div>
                  )}
                </div>
              )}

              {inspectInfo.mode === 'pdf_vision' && pdfParseMode === 'vision' && (
                <div className="w-full text-[11px] text-slate-400">
                  视觉解析会自动附带前后页作为跨页上下文，Token 消耗会高于逐页解析。
                </div>
              )}

              {(inspectInfo.mode === 'pdf_vision' || inspectInfo.mode === 'docx_text') && (
                <label
                  className="inline-flex items-center gap-1.5 text-sm text-slate-700"
                  title="禁止改写题干或补全缺失条件，要求返回原文片段和疑点；疑点题会自动标为待核查。会略增输出 Token。"
                >
                  <input
                    type="checkbox"
                    checked={strictMode}
                    onChange={(e) => setStrictMode(e.target.checked)}
                    className="accent-emerald-600"
                  />
                  严格提取
                  <span className="text-[11px] text-slate-400">
                    （禁止改写/补条件，略增输出 Token）
                  </span>
                </label>
              )}

              {(inspectInfo.mode === 'pdf_vision' || inspectInfo.mode === 'docx_text') && (
                <button
                  type="button"
                  onClick={handleRunParse}
                  disabled={busy}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium disabled:opacity-60 flex items-center gap-2"
                >
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                  {inspectInfo.mode === 'pdf_vision' && pdfParseMode === 'text'
                    ? '开始快速文本解析'
                    : inspectInfo.mode === 'pdf_vision' && pdfParseMode === 'vision_exam'
                    ? '开始视觉试卷配对'
                    : '开始 AI 识别提取'}
                </button>
              )}

              {inspectInfo.mode === 'zip_backup' && (
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 text-sm text-slate-600">
                    <input
                      type="checkbox"
                      checked={restoreAttempts}
                      onChange={(e) => setRestoreAttempts(e.target.checked)}
                      className="accent-blue-600"
                    />
                    同时恢复作答记录
                  </label>
                  <button
                    type="button"
                    onClick={handleRestoreZip}
                    disabled={busy}
                    className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-60 flex items-center gap-2"
                  >
                    {busy ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <ArchiveRestore className="w-4 h-4" />
                    )}
                    恢复这个备份
                  </button>
                </div>
              )}
            </div>
            {inspectInfo.mode === 'pdf_vision' && pdfParseMode === 'text' && (
              <div className="text-xs leading-relaxed text-slate-500">
                快速文本模式不渲染图片、不识别配图；如果题干和答案在不同页，请把题目页和答案页一起选进范围。
                文本模式会自动尝试按试卷标题配对，或在同一文本段内匹配答案/解析。
              </div>
            )}
          </div>
        )}

        {progressText && (
          <div className="rounded-xl bg-blue-50 border border-blue-200 px-4 py-3 text-sm text-blue-800 flex items-center gap-2.5">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{progressText}</span>
          </div>
        )}

        {msg && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm flex items-start gap-2 ${
              msg.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-red-200 bg-red-50 text-red-700'
            }`}
          >
            {msg.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span className="break-words">{msg.text}</span>
          </div>
        )}
      </div>

      {/* Review & Edit Drafts */}
      {drafts.length > 0 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-semibold text-slate-900">
                待入库题目 ({drafts.length} 道)
              </span>
              {draftBatch && (
                <span className="text-[11px] text-slate-500">
                  草稿批次 {formatDraftBatchTime(draftBatch.started_at)} 开始
                  {' · '}自动保存 {formatDraftBatchTime(draftBatch.saved_at)}
                </span>
              )}
              <span className="text-slate-400">保存到：</span>
              <select
                value={targetBankId}
                onChange={(e) => setTargetBankId(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-slate-50 text-sm"
              >
                <option value="new">+ 新建题库</option>
                {banks.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              {(targetBankId === 'new' || !banks.length) && (
                <input
                  type="text"
                  value={newBankName}
                  onChange={(e) => setNewBankName(e.target.value)}
                  placeholder="留空则按学科自动命名，如：电路期末复习"
                  className="px-3 py-1.5 rounded-lg border border-slate-300 text-sm w-56"
                />
              )}
              <label
                className={`inline-flex items-center gap-1.5 text-xs text-slate-500 select-none ${
                  updateExistingAnswers ? 'opacity-50' : ''
                }`}
                title="按题干指纹跳过目标题库中已经存在的题目"
              >
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  onChange={(e) => setSkipDuplicates(e.target.checked)}
                  disabled={updateExistingAnswers}
                  className="accent-blue-600"
                />
                跳过重复题
              </label>
              <label
                className="inline-flex items-center gap-1.5 text-xs text-slate-500 select-none"
                title="重新解析包含答案的同一份 PDF/Word 后勾选；只给已有题目补空的答案、解析和采分点，不覆盖已有内容，也不会重复入库"
              >
                <input
                  type="checkbox"
                  checked={updateExistingAnswers}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setUpdateExistingAnswers(checked)
                    if (checked) setSkipDuplicates(true)
                  }}
                  className="accent-blue-600"
                />
                重复题补录缺失答案
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setDrafts((prev) => [
                    ...prev,
                    {
                      draft_id: nextDraftId(),
                      qtype: 'short',
                      subject: defaultSubject,
                      chapter: '',
                      difficulty: 2,
                      prompt: '',
                      options: [],
                      answer: '',
                      analysis: '',
                      rubric: '',
                      image_path: '',
                      tags: [],
                    },
                  ])
                }
                className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-medium flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> 补录一题
              </button>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`确定清空这 ${drafts.length} 道待入库题目吗？`)) {
                    setDrafts([])
                    setDraftFilter('all')
                    setReviewSuggestions({})
                  }
                }}
                disabled={busy}
                className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-red-50 hover:text-red-600 text-xs font-medium flex items-center gap-1 disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" /> 清空草稿
              </button>
              <button
                type="button"
                onClick={handleCommit}
                disabled={busy}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-60 flex items-center gap-2"
              >
                {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                确认全部入库
              </button>
            </div>
          </div>

          <div
            className={`rounded-2xl border px-4 py-3 shadow-sm backdrop-blur ${
              draftIssueCounts.issue > 0
                ? 'border-amber-300 bg-amber-50/95'
                : 'border-emerald-200 bg-emerald-50/90'
            } ${activeJob ? '' : 'sticky top-2 z-10'}`}
          >
            <div className="flex flex-wrap items-center gap-2.5">
              {draftIssueCounts.issue > 0 ? (
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              )}
              <span className="text-sm font-semibold text-slate-900">草稿审查</span>
              <span className="text-[11px] px-2 py-0.5 rounded-full border border-amber-200 bg-amber-100 text-amber-800 font-medium">
                待核查 {draftIssueCounts.review} 道
              </span>
              <span className="text-[11px] px-2 py-0.5 rounded-full border border-rose-200 bg-rose-50 text-rose-700 font-medium">
                有问题 {draftIssueCounts.issue} 道
              </span>
              {reviewableTruncatedCount > 0 && (
                <button
                  type="button"
                  onClick={handleReviewTruncated}
                  disabled={busy}
                  title="只复查内容不完整/截断的题目；每道会发送上一页、当前页、下一页给视觉模型"
                  className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-medium disabled:opacity-50"
                >
                  AI 复查截断题 {reviewableTruncatedCount}
                </button>
              )}
              {pendingSuggestionCount > 0 && (
                <span className="text-[11px] px-2 py-0.5 rounded-full border border-indigo-200 bg-indigo-50 text-indigo-700 font-medium">
                  AI 复查结果待处理 {pendingSuggestionCount} 条
                </span>
              )}
              {draftIssueCounts.issue === 0 && (
                <span className="text-xs text-emerald-700">
                  当前草稿没有待核查或警告题
                </span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-600">
              <span>内容不完整/截断 {draftIssueCounts.truncated} 道</span>
              <span>答案未匹配 {draftIssueCounts.unmatched} 道</span>
              <span>其他提示 {otherWarningCount} 道</span>
              <span className="text-slate-400">
                当前显示 {visibleDraftEntries.length} / {drafts.length} 道
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {draftFilterOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => setDraftFilter(option.key)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] border transition ${
                    draftFilter === option.key
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white/80 text-slate-600 border-slate-200 hover:bg-white'
                  }`}
                >
                  {option.label} {option.count}
                </button>
              ))}
            </div>
            {draftIssueCounts.issue > 0 && (
              <div className="mt-1.5 text-[11px] text-amber-800">
                点击「只看有问题」后逐题核对；确认无误可点卡片右上角「已核查」移除提示。
                {reviewableTruncatedCount > 0 &&
                  ' 内容被截断的题可用「AI 复查截断题」对照相邻页生成建议，再决定是否采用。'}
                {draftIssueCounts.truncated > 0 &&
                  reviewableTruncatedCount === 0 &&
                  ' 当前截断题缺少源文件页码信息；重新导入原文件后才能 AI 复查。'}
              </div>
            )}
            <div className="mt-1.5 text-[11px] text-slate-500">
              草稿只保存在本机浏览器，超过 72 小时未修改会自动清理；已经入库的题库保存在本地数据库，不会受草稿清理影响。
            </div>
          </div>

          {draftSubjects.length > 1 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
              当前待入库题目包含 {draftSubjects.length} 个学科（{draftSubjects.join('、')}）。
              目标题库只有一个，建议一次只入库同一学科的题目，或分别建立题库。
            </div>
          )}

          <details className="rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3 text-xs text-sky-900">
            <summary className="cursor-pointer select-none font-medium">
              题目可能有误？查看零成本核对方法
            </summary>
            <ol className="mt-2 list-decimal space-y-1 pl-5 leading-relaxed">
              <li>
                打开原 PDF 的对应页码，以「原文片段」和页码为准核对题干、答案、解析；不要只看 AI 给出的答案是否自洽。
              </li>
              <li>
                重点检查：缺少必要条件（例如积分路径 C 未定义）、多出或缺少因子（例如 1/(2πi)）、系数/指数/符号变化、答案与解析不一致。
              </li>
              <li>
                发现疑点时直接用上方「草稿审查」的筛选按钮只看有问题题，修改后点「已核查」移除提示；这一步不需要再调用 AI，也不消耗 Token。
              </li>
              <li>
                数学上拿不准时，用教材答案、手算或本地计算工具核对；AI 结果只作辅助，不作为最终依据。
              </li>
            </ol>
          </details>

          {visibleDraftEntries.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-6 text-center text-xs text-slate-500">
              当前筛选下没有题目，可能已经处理完；可以切回「全部」继续检查。
            </div>
          )}

          {visibleDraftEntries.map(({ draft: d, index: idx }) => {
            const draftIssue = getDraftIssueInfo(d)
            const reviewSuggestion = d.draft_id
              ? reviewSuggestions[d.draft_id]
              : undefined
            const reviewWarnings = Array.isArray(reviewSuggestion?.warnings)
              ? reviewSuggestion.warnings
              : []
            return (
            <div key={idx} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-slate-400">#{idx + 1}</span>
                  {d.page_number && (
                    <span className="text-[11px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                      第 {d.page_number} 页
                    </span>
                  )}
                  {d.paper_label && (
                    <span className="text-[11px] px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                      {d.paper_label}
                      {d.question_number ? ` #${d.question_number}` : ''}
                    </span>
                  )}
                  {d.answer_matched === true && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                      已配对答案
                    </span>
                  )}
                  {d.answer_matched === false && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-medium">
                      答案未匹配
                    </span>
                  )}
                  {d.source_file && (
                    <span className="text-[11px] px-2 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200 max-w-[260px] truncate" title={d.source_file}>
                      来源：{d.source_file}
                    </span>
                  )}
                  {d.tags?.includes('待核查') && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200 font-medium">
                      待核查
                    </span>
                  )}
                  <select
                    value={d.qtype}
                    onChange={(e) => updateDraft(idx, { qtype: e.target.value as QuestionType })}
                    className="text-xs px-2 py-1 rounded-lg border border-slate-200 bg-slate-50"
                  >
                    {(Object.keys(QTYPE_LABEL) as QuestionType[]).map((qt) => (
                      <option key={qt} value={qt}>
                        {QTYPE_LABEL[qt]}
                      </option>
                    ))}
                  </select>
                  <select
                    value={d.subject}
                    onChange={(e) => updateDraft(idx, { subject: e.target.value })}
                    className="text-xs px-2 py-1 rounded-lg border border-slate-200 bg-slate-50"
                  >
                    {Array.from(new Set([...SUBJECT_OPTIONS, d.subject])).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-1.5">
                  {draftIssue.truncated &&
                    canAiReviewDraft(d) &&
                    !reviewSuggestion && (
                      <button
                        type="button"
                        onClick={() => handleReviewDraft(idx)}
                        disabled={busy}
                        title="用 AI 对照上一页、当前页、下一页补全这道被截断的题；结果先作为建议，不会直接覆盖"
                        className="text-xs text-indigo-700 hover:bg-indigo-50 px-2 py-1 rounded-lg flex items-center gap-1 disabled:opacity-50"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> AI复查
                      </button>
                    )}
                  {(d.tags?.includes('待核查') || (d.warnings?.length || 0) > 0) && (
                    <button
                      type="button"
                      onClick={() => markDraftReviewed(idx)}
                      title="确认已人工核对，移除待核查标记和当前警告提示；不会修改题干、选项和答案"
                      className="text-xs text-emerald-700 hover:bg-emerald-50 px-2 py-1 rounded-lg flex items-center gap-1"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> 已核查
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => removeDraft(idx)}
                    className="text-xs text-red-500 hover:bg-red-50 px-2 py-1 rounded-lg flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> 移除
                  </button>
                </div>
              </div>

              {(d.warnings?.length || 0) > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <div className="font-semibold mb-1 flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5" />
                    严格提取提示
                  </div>
                  <ul className="list-disc pl-4 space-y-1">
                    {d.warnings!.map((w, i) => (
                      <li key={i} className="break-words">
                        {w}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {reviewSuggestion && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/80 px-3.5 py-3 text-xs text-slate-700 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                    <span className="font-semibold text-indigo-900">AI 复查建议</span>
                    {reviewSuggestion.review_error ? (
                      <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                        复查失败
                      </span>
                    ) : reviewSuggestion.complete === false ||
                      reviewWarnings.length > 0 ? (
                      <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                        仍不完整/仍有提示
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                        AI 认为已补全
                      </span>
                    )}
                    <span className="text-slate-400">
                      只作建议，不会自动覆盖
                    </span>
                  </div>
                  {reviewSuggestion.review_error ? (
                    <div className="rounded-lg border border-rose-200 bg-white/70 p-2 text-rose-700 break-words">
                      AI 复查未成功：{reviewSuggestion.review_error}
                    </div>
                  ) : (
                    <>
                      <div className="text-slate-500">原题干</div>
                      <div className="rounded-lg border border-slate-200 bg-white/70 p-2 whitespace-pre-wrap break-words">
                        {d.prompt || '（空）'}
                      </div>
                      <div className="text-slate-500">AI 补全后</div>
                      <div className="rounded-lg border border-indigo-200 bg-white p-2 whitespace-pre-wrap break-words">
                        {reviewSuggestion.prompt || '（空）'}
                      </div>
                      {Array.isArray(reviewSuggestion.options) &&
                        reviewSuggestion.options.length > 0 && (
                          <div>
                            <span className="text-slate-500">建议选项：</span>
                            <span className="break-words">
                              {reviewSuggestion.options.join('；')}
                            </span>
                          </div>
                        )}
                      {reviewWarnings.length > 0 && (
                        <ul className="list-disc pl-4 space-y-1 text-amber-800">
                          {reviewWarnings.map((warning, warningIndex) => (
                            <li key={warningIndex} className="break-words">
                              {warning}
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {!reviewSuggestion.review_error && (
                      <button
                        type="button"
                        onClick={() => applyReviewSuggestion(idx)}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-medium"
                      >
                        采用建议
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => dismissReviewSuggestion(d.draft_id)}
                      className="px-2.5 py-1 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-600 text-[11px]"
                    >
                      忽略
                    </button>
                  </div>
                </div>
              )}

              {d.image_path && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-2 flex items-center gap-3">
                  <img src={d.image_path} alt="裁剪配图" className="max-h-32 object-contain rounded" />
                  <button
                    type="button"
                    onClick={() => updateDraft(idx, { image_path: '' })}
                    className="text-xs text-slate-500 hover:text-red-600"
                  >
                    去掉配图
                  </button>
                </div>
              )}

              <div>
                <label className="text-[11px] font-medium text-slate-500">题干（支持 LaTeX $...$ 与代码块）</label>
                <textarea
                  rows={3}
                  value={d.prompt}
                  onChange={(e) => updateDraft(idx, { prompt: e.target.value })}
                  className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              {d.source_quote && (
                <details className="rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2 text-sm">
                  <summary className="cursor-pointer select-none text-xs font-medium text-slate-500">
                    原文片段（严格模式，点击展开核对）
                  </summary>
                  <div className="mt-2 whitespace-pre-wrap break-words text-xs text-slate-600">
                    {d.source_quote}
                  </div>
                </details>
              )}

              {(d.qtype === 'single' || d.qtype === 'multi') && (
                <div>
                  <label className="text-[11px] font-medium text-slate-500">
                    选项（每行一个{d.qtype === 'multi' ? '；多选题答案填多个字母如 ABD' : ''}）
                  </label>
                  <textarea
                    rows={3}
                    value={(d.options || []).join('\n')}
                    onChange={(e) =>
                      updateDraft(idx, {
                        options: e.target.value.split('\n').filter((l) => l.trim()),
                      })
                    }
                    className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium text-slate-500">
                    标准答案（多选填多个字母如 ABD；无则留空，刷题时可用 AI 生成）
                  </label>
                  <input
                    type="text"
                    value={d.answer}
                    onChange={(e) => updateDraft(idx, { answer: e.target.value })}
                    className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-slate-500">章节 / 知识点</label>
                  <input
                    type="text"
                    value={d.chapter}
                    onChange={(e) => updateDraft(idx, { chapter: e.target.value })}
                    className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm"
                  />
                </div>
              </div>

              <details className="rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2 text-sm">
                <summary className="cursor-pointer select-none text-xs font-medium text-slate-500">
                  解析 / 采分点
                  {d.analysis?.trim() ? '（已识别，点击展开查看/编辑）' : '（点击展开编辑）'}
                </summary>
                <div className="mt-3 space-y-3">
                  <div>
                    <label className="text-[11px] font-medium text-slate-500">
                      解析 / 解答过程
                    </label>
                    <textarea
                      rows={3}
                      value={d.analysis}
                      onChange={(e) => updateDraft(idx, { analysis: e.target.value })}
                      className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500">
                      评分细则（简答/画图题）
                    </label>
                    <textarea
                      rows={2}
                      value={d.rubric}
                      onChange={(e) => updateDraft(idx, { rubric: e.target.value })}
                      className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 text-sm"
                    />
                  </div>
                </div>
              </details>
            </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
