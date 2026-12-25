import React, { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderPlus,
  Loader2,
  PauseCircle,
  Pencil,
  Play,
  PlayCircle,
  Plus,
  Search,
  Sparkles,
  Star,
  Trash2,
  XCircle,
} from 'lucide-react'
import { api } from '../api'
import {
  QTYPE_COLOR,
  QTYPE_LABEL,
  SUBJECT_OPTIONS,
  type Bank,
  type ImportJob,
  type ImportJobTask,
  type Question,
  type QuestionType,
  type ReviewSuggestion,
} from '../types'
import { MarkdownMath } from './MarkdownMath'

interface Props {
  banks: Bank[]
  onChanged: () => void
  onPracticeQuestion: (qId: number) => void
}

const KEY_TAG = '重点'
const REVIEW_TAG = '待核查'
const QUESTION_TYPES: QuestionType[] = ['single', 'multi', 'fill', 'short', 'drawing']
const QUESTION_PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 300

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function bankReviewStatusLabel(status: ImportJob['status']): string {
  switch (status) {
    case 'queued':
      return '等待开始'
    case 'running':
      return '正在AI复查'
    case 'pausing':
      return '正在暂停'
    case 'paused':
      return '已暂停'
    case 'cancelling':
      return '正在取消'
    case 'cancelled':
      return '已取消'
    case 'done':
      return '复查完成'
    case 'failed':
      return '复查失败'
    default:
      return status
  }
}

function parsePageList(value?: string): number[] {
  const pages = new Set<number>()
  for (const part of String(value || '').split(',')) {
    const page = Number(part.trim())
    if (Number.isInteger(page) && page > 0) pages.add(page)
  }
  return [...pages].sort((a, b) => a - b)
}

interface BankReviewSuggestionPanelProps {
  q: Question
  suggestion?: ReviewSuggestion
  applying: boolean
  onApply: (suggestion: ReviewSuggestion) => void
  onIgnore: () => void
}

const BankReviewSuggestionPanel: React.FC<BankReviewSuggestionPanelProps> = ({
  q,
  suggestion,
  applying,
  onApply,
  onIgnore,
}) => {
  if (!suggestion) return null
  const warnings = (suggestion.warnings || []).filter(Boolean)
  const optionsChanged =
    Array.isArray(suggestion.options) &&
    suggestion.options.length > 0 &&
    JSON.stringify(suggestion.options) !== JSON.stringify(q.options || [])
  const hasAnswerSuggestion =
    suggestion.answer_matched === true &&
    Boolean((suggestion.answer || '').trim() || (suggestion.analysis || '').trim())
  const canApply = !suggestion.review_error && Boolean(suggestion.prompt)
  const answerAvailable =
    Boolean((q.answer || '').trim()) ||
    Boolean(suggestion.answer_matched === true && (suggestion.answer || '').trim())
  const willResolve =
    suggestion.complete !== false &&
    warnings.length === 0 &&
    suggestion.answer_matched !== false &&
    answerAvailable

  return (
    <div className="mt-2 rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-indigo-950 flex items-center gap-1">
          <Sparkles className="w-3.5 h-3.5" /> AI 复查建议
        </span>
        {suggestion.review_error ? (
          <span className="px-1.5 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
            复查失败
          </span>
        ) : suggestion.complete === false ? (
          <span className="px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
            仍有截断或无法可靠定位
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
            <CheckCircle2 className="w-3 h-3" /> 已补全
          </span>
        )}
        {suggestion.answer_matched === true && (
          <span className="px-1.5 py-0.5 rounded-full bg-white text-indigo-700 border border-indigo-200">
            含答案建议
          </span>
        )}
        {suggestion.answer_matched === false && (
          <span className="px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
            答案未匹配
          </span>
        )}
        {suggestion.answer_matched == null && !q.source_answer_pages && (
          <span className="px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
            未保存答案页，本次仅复查题干
          </span>
        )}
      </div>

      {suggestion.review_error ? (
        <div className="flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 p-2 text-rose-800">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{suggestion.review_error}</span>
        </div>
      ) : (
        <>
          <div className="grid gap-2 md:grid-cols-2">
            <div>
              <div className="mb-1 text-[10px] font-medium text-slate-500">原题干</div>
              <div className="rounded-lg border border-slate-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                <MarkdownMath content={q.prompt} />
              </div>
            </div>
            <div>
              <div className="mb-1 text-[10px] font-medium text-slate-500">AI 建议题干</div>
              <div className="rounded-lg border border-indigo-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                <MarkdownMath content={suggestion.prompt || ''} />
              </div>
            </div>
          </div>
          {optionsChanged && (
            <div className="grid gap-2 md:grid-cols-2">
              <div>
                <div className="mb-1 text-[10px] font-medium text-slate-500">原选项</div>
                <div className="rounded-lg border border-slate-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                  <MarkdownMath content={(q.options || []).join('\n\n') || '（无）'} />
                </div>
              </div>
              <div>
                <div className="mb-1 text-[10px] font-medium text-slate-500">AI 建议选项</div>
                <div className="rounded-lg border border-indigo-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                  <MarkdownMath content={(suggestion.options || []).join('\n\n')} />
                </div>
              </div>
            </div>
          )}
          {hasAnswerSuggestion && (
            <>
              <div className="grid gap-2 md:grid-cols-2">
                <div>
                  <div className="mb-1 text-[10px] font-medium text-slate-500">原答案</div>
                  <div className="rounded-lg border border-slate-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                    <MarkdownMath content={q.answer || '（空）'} />
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[10px] font-medium text-slate-500">AI 建议答案</div>
                  <div className="rounded-lg border border-indigo-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                    <MarkdownMath content={suggestion.answer || '（未返回）'} />
                  </div>
                </div>
              </div>
              {suggestion.analysis && (
                <div>
                  <div className="mb-1 text-[10px] font-medium text-slate-500">AI 建议解析</div>
                  <div className="rounded-lg border border-indigo-200 bg-white p-2 max-h-40 overflow-y-auto text-slate-700">
                    <MarkdownMath content={suggestion.analysis} />
                  </div>
                </div>
              )}
            </>
          )}
          {warnings.length > 0 && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-800">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <div className="space-y-0.5">
                {warnings.map((warning, index) => (
                  <div key={`${warning}-${index}`}>{warning}</div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {canApply && (
          <button
            type="button"
            onClick={() => onApply(suggestion)}
            disabled={applying}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-50 flex items-center gap-1"
          >
            {applying ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5" />
            )}
            采用并更新
          </button>
        )}
        <button
          type="button"
          onClick={onIgnore}
          disabled={applying}
          className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 disabled:opacity-50"
        >
          忽略
        </button>
        {canApply && !willResolve && (
          <span className="text-[11px] text-amber-700">
            采用后不会自动移除「待核查」
          </span>
        )}
      </div>
    </div>
  )
}

export const BankView: React.FC<Props> = ({ banks, onChanged, onPracticeQuestion }) => {
  const [selectedBankId, setSelectedBankId] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [visibleCount, setVisibleCount] = useState(QUESTION_PAGE_SIZE)
  const [sortBy, setSortBy] = useState<'default' | 'wrong_desc'>('default')
  const [questions, setQuestions] = useState<Question[]>([])
  const [newBankName, setNewBankName] = useState('')
  const [renamingBank, setRenamingBank] = useState<Bank | null>(null)
  const [renameBankName, setRenameBankName] = useState('')
  const [renamingBankBusy, setRenamingBankBusy] = useState(false)
  const [showAddQ, setShowAddQ] = useState(false)
  const [keyBusyId, setKeyBusyId] = useState<number | null>(null)
  const [missingAnswerOnly, setMissingAnswerOnly] = useState(false)
  const [editingAnswer, setEditingAnswer] = useState<Question | null>(null)
  const [answerDraft, setAnswerDraft] = useState('')
  const [analysisDraft, setAnalysisDraft] = useState('')
  const [savingAnswer, setSavingAnswer] = useState(false)
  const [reviewSuggestions, setReviewSuggestions] = useState<
    Record<string, ReviewSuggestion>
  >({})
  const [selectedQuestionIds, setSelectedQuestionIds] = useState<Set<number>>(
    new Set(),
  )
  const [reviewJob, setReviewJob] = useState<ImportJob<ReviewSuggestion> | null>(
    null,
  )
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewOnly, setReviewOnly] = useState(false)
  const [suggestionOnly, setSuggestionOnly] = useState(false)
  const [applyingReviewId, setApplyingReviewId] = useState<number | null>(null)

  // Manual create question form
  const [qForm, setQForm] = useState({
    qtype: 'single' as QuestionType,
    subject: '电路',
    chapter: '',
    prompt: '',
    optionsText: 'A. \nB. \nC. \nD. ',
    answer: '',
    analysis: '',
    rubric: '',
  })

  const load = useCallback(async () => {
    const list = await api.listQuestions({
      bank_id: selectedBankId === 'all' ? undefined : Number(selectedBankId),
      search: debouncedSearch.trim() || undefined,
      sort: sortBy === 'wrong_desc' ? 'wrong_desc' : undefined,
    })
    setQuestions(list)
  }, [selectedBankId, debouncedSearch, sortBy])

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedSearch(search),
      SEARCH_DEBOUNCE_MS,
    )
    return () => window.clearTimeout(timer)
  }, [search])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    setSelectedQuestionIds(new Set())
    setVisibleCount(QUESTION_PAGE_SIZE)
  }, [selectedBankId, debouncedSearch, sortBy, missingAnswerOnly, reviewOnly, suggestionOnly])

  const handleCreateBank = async () => {
    const name = newBankName.trim()
    if (!name) return
    await api.createBank({ name, subject: '综合' })
    setNewBankName('')
    onChanged()
  }

  const openRenameBank = (bank: Bank) => {
    setRenamingBank(bank)
    setRenameBankName(bank.name)
  }

  const closeRenameBank = () => {
    if (renamingBankBusy) return
    setRenamingBank(null)
  }

  const handleRenameBank = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!renamingBank || renamingBankBusy) return
    const name = renameBankName.trim()
    if (!name) {
      window.alert('题库名称不能为空。')
      return
    }
    if (name === renamingBank.name) {
      setRenamingBank(null)
      return
    }
    setRenamingBankBusy(true)
    try {
      await api.renameBank(renamingBank.id, { name })
      setRenamingBank(null)
      onChanged()
    } catch {
      window.alert('重命名题库失败，请重试。')
    } finally {
      setRenamingBankBusy(false)
    }
  }

  const handleDeleteBank = async (id: number) => {
    if (!confirm('确定删除该题库及其下所有题目和作答记录？')) return
    await api.deleteBank(id)
    if (selectedBankId === String(id)) setSelectedBankId('all')
    onChanged()
    load()
  }

  const handleAddQuestion = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!qForm.prompt.trim()) return
    const bankIdNum =
      selectedBankId !== 'all' ? Number(selectedBankId) : banks[0]?.id
    if (!bankIdNum) {
      alert('请先创建一个题库')
      return
    }
    await api.createQuestion({
      bank_id: bankIdNum,
      qtype: qForm.qtype,
      subject: qForm.subject,
      chapter: qForm.chapter,
      difficulty: 2,
      prompt: qForm.prompt,
      options:
        qForm.qtype === 'single' || qForm.qtype === 'multi'
          ? qForm.optionsText.split('\n').map((s) => s.trim()).filter(Boolean)
          : [],
      answer: qForm.answer,
      answer_source: 'manual',
      analysis: qForm.analysis,
      rubric: qForm.rubric,
      image_path: '',
      source_file: '手动录入',
      tags: [],
    })
    setQForm({
      ...qForm,
      prompt: '',
      answer: '',
      analysis: '',
      rubric: '',
    })
    setShowAddQ(false)
    onChanged()
    load()
  }

  const handleDeleteQ = async (id: number) => {
    if (!confirm('确定删除这道题目？')) return
    await api.deleteQuestion(id)
    setReviewSuggestions((prev) => {
      const next = { ...prev }
      delete next[String(id)]
      return next
    })
    setSelectedQuestionIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    onChanged()
    load()
  }

  const handleToggleKey = async (q: Question) => {
    const tags = q.tags || []
    const hasKey = tags.includes(KEY_TAG)
    const nextTags = hasKey ? tags.filter((tag) => tag !== KEY_TAG) : [...tags, KEY_TAG]
    setKeyBusyId(q.id)
    try {
      const updated = await api.updateQuestion(q.id, { tags: nextTags })
      setQuestions((prev) => prev.map((item) => (item.id === q.id ? updated : item)))
      onChanged()
    } catch {
      window.alert('更新重点标记失败，请刷新后重试。')
    } finally {
      setKeyBusyId(null)
    }
  }

  const openAnswerEditor = (q: Question) => {
    setEditingAnswer(q)
    setAnswerDraft(q.answer || '')
    setAnalysisDraft(q.analysis || '')
  }

  const closeAnswerEditor = () => {
    if (savingAnswer) return
    setEditingAnswer(null)
  }

  const handleSaveAnswer = async () => {
    if (!editingAnswer || savingAnswer) return
    if (!answerDraft.trim() && !analysisDraft.trim()) {
      window.alert('请填写标准答案或解析后再保存。')
      return
    }
    setSavingAnswer(true)
    try {
      const updated = await api.updateQuestion(editingAnswer.id, {
        answer: answerDraft.trim(),
        analysis: analysisDraft.trim(),
        answer_source: 'manual',
      })
      setQuestions((prev) =>
        prev.map((item) => (item.id === editingAnswer.id ? updated : item)),
      )
      setEditingAnswer(null)
      onChanged()
      if (missingAnswerOnly) {
        void load()
      }
    } catch {
      window.alert('保存标准答案失败，请重试。')
    } finally {
      setSavingAnswer(false)
    }
  }

  const canAiReview = (q: Question) =>
    Boolean((q.source_token || '').trim() && (q.source_page || 0) > 0)

  const buildReviewTask = (q: Question): ImportJobTask | null => {
    if (!canAiReview(q)) return null
    return {
      kind: 'pdf_vision_review',
      file_token: q.source_token || '',
      source_name: q.source_file || '',
      start_page: q.source_page || 1,
      target_id: String(q.id),
      target_paper_label: q.source_paper_label || '',
      target_section: q.source_section || '',
      target_question_number: q.source_question_number || '',
      target_prompt: q.prompt || '',
      target_qtype: q.qtype,
      target_options: q.options || [],
      target_answer: q.answer || '',
      target_analysis: q.analysis || '',
      target_answer_pages: parsePageList(q.source_answer_pages),
      context_before: 1,
      context_after: 1,
      default_subject: q.subject || '通用',
      strict_mode: true,
    }
  }

  const mergeReviewSuggestions = (items: ReviewSuggestion[]) => {
    if (!items.length) return
    setReviewSuggestions((prev) => {
      const next = { ...prev }
      for (const item of items) {
        if (item.target_id) next[item.target_id] = item
      }
      return next
    })
  }

  const runReviewJob = async (
    tasks: ImportJobTask[],
  ): Promise<'done' | 'cancelled' | 'failed'> => {
    if (!tasks.length) return 'failed'
    setReviewBusy(true)
    const collected: ReviewSuggestion[] = []
    try {
      const started = await api.startImportJob<ReviewSuggestion>(tasks)
      setReviewJob(started)
      let appended = 0
      while (true) {
        await sleep(800)
        const current = await api.getImportJob<ReviewSuggestion>(started.id, appended)
        setReviewJob(current)
        if (current.questions.length) {
          collected.push(...current.questions)
        }
        appended = current.question_count
        if (current.status === 'done') {
          mergeReviewSuggestions(collected)
          return 'done'
        }
        if (current.status === 'cancelled') {
          mergeReviewSuggestions(collected)
          return 'cancelled'
        }
        if (current.status === 'failed') {
          mergeReviewSuggestions(collected)
          throw new Error(current.error || 'AI 复查失败')
        }
      }
    } catch (error) {
      mergeReviewSuggestions(collected)
      window.alert(error instanceof Error ? error.message : 'AI 复查失败，请重试。')
      return 'failed'
    } finally {
      setReviewJob(null)
      setReviewBusy(false)
    }
  }

  const handleReviewJobPause = async () => {
    if (!reviewJob) return
    try {
      setReviewJob(await api.pauseImportJob<ReviewSuggestion>(reviewJob.id))
    } catch {
      window.alert('暂停 AI 复查任务失败。')
    }
  }

  const handleReviewJobResume = async () => {
    if (!reviewJob) return
    try {
      setReviewJob(await api.resumeImportJob<ReviewSuggestion>(reviewJob.id))
    } catch {
      window.alert('继续 AI 复查任务失败。')
    }
  }

  const handleReviewJobCancel = async () => {
    if (!reviewJob) return
    try {
      setReviewJob(await api.cancelImportJob<ReviewSuggestion>(reviewJob.id))
    } catch {
      window.alert('取消 AI 复查任务失败。')
    }
  }

  const startQuestionReview = async (items: Question[], batch = false) => {
    if (reviewBusy) return
    const reviewable = items.filter(canAiReview)
    if (!reviewable.length) {
      window.alert('这些题目没有保存来源页码，无法 AI 复查。')
      return
    }
    if (batch) {
      const confirmed = window.confirm(
        `将用 AI 复查 ${reviewable.length} 道题。每道题会读取来源页、相邻页和已保存的答案页，可能消耗较多 Token；结果只会作为建议显示，点击采用后才会更新原题。继续？`,
      )
      if (!confirmed) return
    }
    const tasks = reviewable
      .map(buildReviewTask)
      .filter((task): task is ImportJobTask => Boolean(task))
    if (!tasks.length) return
    const result = await runReviewJob(tasks)
    if (batch) {
      setSelectedQuestionIds(new Set())
      if (result === 'done') {
        setSuggestionOnly(true)
      }
    }
  }

  const ignoreReviewSuggestion = (questionId: number) => {
    setReviewSuggestions((prev) => {
      const next = { ...prev }
      delete next[String(questionId)]
      return next
    })
  }

  const applyReviewSuggestion = async (
    q: Question,
    suggestion: ReviewSuggestion,
  ) => {
    if (suggestion.review_error || applyingReviewId === q.id) return
    const warnings = (suggestion.warnings || []).filter(Boolean)
    const patch: Partial<Question> = {}
    if (suggestion.qtype && QUESTION_TYPES.includes(suggestion.qtype)) {
      patch.qtype = suggestion.qtype
    }
    if (suggestion.prompt) patch.prompt = suggestion.prompt
    if (Array.isArray(suggestion.options) && suggestion.options.length) {
      patch.options = suggestion.options
    }
    if (suggestion.answer_matched === true) {
      if (suggestion.answer?.trim()) {
        patch.answer = suggestion.answer.trim()
        patch.answer_source = 'ai_review'
      }
      if (suggestion.analysis?.trim()) {
        patch.analysis = suggestion.analysis.trim()
      }
    }
    const answerAvailable =
      Boolean((q.answer || '').trim()) ||
      Boolean(suggestion.answer_matched === true && (suggestion.answer || '').trim())
    const resolved =
      suggestion.complete !== false &&
      warnings.length === 0 &&
      suggestion.answer_matched !== false &&
      answerAvailable
    if (resolved) {
      patch.tags = (q.tags || []).filter((tag) => tag !== REVIEW_TAG)
    }
    if (
      !patch.qtype &&
      !patch.prompt &&
      !patch.options &&
      !patch.answer &&
      !patch.analysis &&
      !patch.tags
    ) {
      window.alert('没有可采用的修改。')
      return
    }
    setApplyingReviewId(q.id)
    try {
      const updated = await api.updateQuestion(q.id, patch)
      setQuestions((prev) =>
        prev.map((item) => (item.id === q.id ? updated : item)),
      )
      setReviewSuggestions((prev) => {
        const next = { ...prev }
        delete next[String(q.id)]
        return next
      })
      setSelectedQuestionIds((prev) => {
        const next = new Set(prev)
        next.delete(q.id)
        return next
      })
      onChanged()
    } catch {
      window.alert('更新原题失败，请重试。')
    } finally {
      setApplyingReviewId(null)
    }
  }

  const displayedQuestions = questions.filter((q) => {
    if (missingAnswerOnly && (q.answer || '').trim()) return false
    if (reviewOnly && !q.tags?.includes(REVIEW_TAG)) return false
    if (suggestionOnly && !reviewSuggestions[String(q.id)]) return false
    return true
  })
  const reviewableCount = displayedQuestions.filter(canAiReview).length
  const selectedReviewable = displayedQuestions.filter(
    (q) => selectedQuestionIds.has(q.id) && canAiReview(q),
  )
  const pendingSuggestionCount = questions.filter(
    (q) => reviewSuggestions[String(q.id)],
  ).length
  const visibleQuestions = displayedQuestions.slice(0, visibleCount)
  const hasMoreQuestions = visibleQuestions.length < displayedQuestions.length

  const exportUrl =
    selectedBankId === 'all' ? '/api/export' : `/api/export?bank_id=${selectedBankId}`
  const backupZipUrl = `${exportUrl}${exportUrl.includes('?') ? '&' : '?'}format=zip`

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">题库管理</h1>
          <p className="mt-1 text-sm text-slate-500">
            管理本地题库、手动录入题目，或导出 JSON / 含配图与作答记录的完整备份。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={exportUrl}
            className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-sm text-slate-700 font-medium flex items-center gap-1.5"
          >
            <Download className="w-4 h-4" /> 导出 JSON
          </a>
          <a
            href={backupZipUrl}
            title="完整备份会包含题库结构、题目、配图和作答记录"
            className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-sm text-slate-700 font-medium flex items-center gap-1.5"
          >
            <Download className="w-4 h-4" /> 完整备份 ZIP
          </a>
          <button
            type="button"
            onClick={() => setShowAddQ((v) => !v)}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> 手动录题
          </button>
        </div>
      </div>

      {/* Banks Strip */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSelectedBankId('all')}
            className={`px-3 py-1.5 rounded-xl text-sm font-medium transition ${
              selectedBankId === 'all'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            全部题库
          </button>
          {banks.map((b) => (
            <div key={b.id} className="inline-flex items-center">
              <button
                type="button"
                onClick={() => setSelectedBankId(String(b.id))}
                className={`px-3 py-1.5 rounded-l-xl text-sm font-medium transition ${
                  selectedBankId === String(b.id)
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {b.name} ({b.question_count})
              </button>
              <button
                type="button"
                onClick={() => openRenameBank(b)}
                title="重命名题库"
                className={`px-2 py-1.5 text-xs border-l border-white/30 ${
                  selectedBankId === String(b.id)
                    ? 'bg-slate-800 text-slate-300 hover:text-indigo-200'
                    : 'bg-slate-100 text-slate-400 hover:text-indigo-600'
                }`}
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => handleDeleteBank(b.id)}
                title="删除此题库"
                className={`px-2 py-1.5 rounded-r-xl text-xs border-l border-white/30 ${
                  selectedBankId === String(b.id)
                    ? 'bg-slate-800 text-slate-300 hover:text-red-300'
                    : 'bg-slate-100 text-slate-400 hover:text-red-600'
                }`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
          <input
            type="text"
            value={newBankName}
            onChange={(e) => setNewBankName(e.target.value)}
            placeholder="新建题库名称，如：数据结构期末真题"
            className="flex-1 min-w-[200px] px-3 py-1.5 rounded-xl border border-slate-200 text-sm"
          />
          <button
            type="button"
            onClick={handleCreateBank}
            className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium flex items-center gap-1.5"
          >
            <FolderPlus className="w-4 h-4" /> 新建题库
          </button>
        </div>
      </div>

      {/* Add Question Form */}
      {showAddQ && (
        <form onSubmit={handleAddQuestion} className="rounded-2xl border border-blue-200 bg-white p-5 shadow-sm space-y-3">
          <div className="font-semibold text-slate-900">手动录入题目</div>
          <div className="flex flex-wrap gap-3">
            <select
              value={qForm.qtype}
              onChange={(e) => setQForm({ ...qForm, qtype: e.target.value as QuestionType })}
              className="px-3 py-1.5 rounded-xl border border-slate-300 text-sm"
            >
              {(Object.keys(QTYPE_LABEL) as QuestionType[]).map((qt) => (
                <option key={qt} value={qt}>
                  {QTYPE_LABEL[qt]}
                </option>
              ))}
            </select>
            <select
              value={qForm.subject}
              onChange={(e) => setQForm({ ...qForm, subject: e.target.value })}
              className="px-3 py-1.5 rounded-xl border border-slate-300 text-sm"
            >
              {SUBJECT_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={qForm.chapter}
              onChange={(e) => setQForm({ ...qForm, chapter: e.target.value })}
              placeholder="章节/知识点"
              className="px-3 py-1.5 rounded-xl border border-slate-300 text-sm"
            />
          </div>
          <textarea
            rows={3}
            required
            value={qForm.prompt}
            onChange={(e) => setQForm({ ...qForm, prompt: e.target.value })}
            placeholder="输入题干（支持 LaTeX 如 $U_o = -\\frac{R_f}{R_1} U_i$）"
            className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm"
          />
          {(qForm.qtype === 'single' || qForm.qtype === 'multi') && (
            <textarea
              rows={4}
              placeholder="每行一个选项，例如：A. ...（多选题答案请填多个字母，如 ABD）"
              value={qForm.optionsText}
              onChange={(e) => setQForm({ ...qForm, optionsText: e.target.value })}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <input
              type="text"
              value={qForm.answer}
              onChange={(e) => setQForm({ ...qForm, answer: e.target.value })}
              placeholder={
                qForm.qtype === 'multi'
                  ? '多选题标准答案，填多个字母如 ABD（可留空）'
                  : '标准答案（可留空，后续用 AI 生成）'
              }
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
            <input
              type="text"
              value={qForm.rubric}
              onChange={(e) => setQForm({ ...qForm, rubric: e.target.value })}
              placeholder="采分点提示（简答/画图题可选）"
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
          </div>
          <textarea
            rows={2}
            value={qForm.analysis}
            onChange={(e) => setQForm({ ...qForm, analysis: e.target.value })}
            placeholder="解题解析（可选）"
            className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm"
          />
          <div className="flex gap-2">
            <button type="submit" className="px-4 py-2 rounded-xl bg-slate-900 text-white text-sm font-medium">
              保存题目
            </button>
            <button
              type="button"
              onClick={() => setShowAddQ(false)}
              className="px-4 py-2 rounded-xl border border-slate-200 text-sm text-slate-600"
            >
              取消
            </button>
          </div>
        </form>
      )}

      {/* Search & Sort */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索题干关键词、章节或标签..."
            className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-slate-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20"
          />
        </div>
        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as 'default' | 'wrong_desc')}
          className="px-3 py-2.5 rounded-xl border border-slate-200 bg-white text-sm text-slate-700"
        >
          <option value="default">默认顺序</option>
          <option value="wrong_desc">按错题次数从多到少</option>
        </select>
        <label className="inline-flex items-center gap-1.5 px-2.5 py-2 text-sm text-slate-600 select-none">
          <input
            type="checkbox"
            checked={missingAnswerOnly}
            onChange={(e) => setMissingAnswerOnly(e.target.checked)}
            className="accent-amber-500"
          />
          只看缺答案
        </label>
        <label className="inline-flex items-center gap-1.5 px-2.5 py-2 text-sm text-slate-600 select-none">
          <input
            type="checkbox"
            checked={reviewOnly}
            onChange={(e) => setReviewOnly(e.target.checked)}
            className="accent-amber-500"
          />
          只看待核查
        </label>
        <label className="inline-flex items-center gap-1.5 px-2.5 py-2 text-sm text-slate-600 select-none">
          <input
            type="checkbox"
            checked={suggestionOnly}
            onChange={(e) => setSuggestionOnly(e.target.checked)}
            className="accent-indigo-500"
          />
          只看AI建议
          {pendingSuggestionCount > 0 ? ` (${pendingSuggestionCount})` : ''}
        </label>
      </div>

      {questions.length > 0 && reviewableCount === 0 && pendingSuggestionCount === 0 && (
        <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
          当前列表没有带来源页码的题目，AI复查暂不可用；重新导入原文件后会自动保存来源信息。
        </div>
      )}

      {(reviewableCount > 0 || pendingSuggestionCount > 0) && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-4 shadow-sm space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-indigo-950">
              <Sparkles className="w-4 h-4 text-indigo-600" />
              AI 复查
              <span className="text-[11px] font-normal text-indigo-700/70">
                仅对已保存来源页码的题目生效
              </span>
            </div>
            {pendingSuggestionCount > 0 && (
              <span className="text-[11px] text-indigo-700">
                有 {pendingSuggestionCount} 条 AI 建议待确认
              </span>
            )}
          </div>
          <div className="text-[11px] text-indigo-900/70 leading-relaxed">
            AI 会读取题目所在的来源页、相邻页和已保存的答案页；结果只显示为建议，点击「采用并更新」后才会按原题 ID 更新，作答记录和重点标记会保留。
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-indigo-900/70">
              当前可复查 {reviewableCount} 道，已选 {selectedReviewable.length} 道
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedQuestionIds(
                  new Set(displayedQuestions.filter(canAiReview).map((q) => q.id)),
                )
              }
              disabled={reviewBusy || reviewableCount === 0}
              className="px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-white hover:bg-indigo-50 text-xs text-indigo-700 disabled:opacity-40"
            >
              全选可复查
            </button>
            <button
              type="button"
              onClick={() => setSelectedQuestionIds(new Set())}
              disabled={reviewBusy || selectedQuestionIds.size === 0}
              className="px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-white hover:bg-indigo-50 text-xs text-indigo-700 disabled:opacity-40"
            >
              清空选择
            </button>
            <button
              type="button"
              onClick={() => startQuestionReview(selectedReviewable, true)}
              disabled={reviewBusy || selectedReviewable.length === 0}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 flex items-center gap-1.5"
            >
              {reviewBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              批量AI复查 ({selectedReviewable.length})
            </button>
          </div>
        </div>
      )}

      {reviewJob && (
        <div className="rounded-2xl border border-indigo-200 bg-white p-3 shadow-sm space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-indigo-900">
              <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
              AI 复查 · {bankReviewStatusLabel(reviewJob.status)}
            </div>
            <div className="text-xs text-slate-500 tabular-nums">
              {reviewJob.done}/{reviewJob.total}
            </div>
          </div>
          {reviewJob.current && (
            <div className="text-xs text-slate-500 truncate">{reviewJob.current}</div>
          )}
          <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
            <div
              className="h-full bg-indigo-500 transition-all"
              style={{
                width: `${reviewJob.total ? Math.min(100, (reviewJob.done / reviewJob.total) * 100) : 0}%`,
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {reviewJob.status === 'paused' ? (
              <button
                type="button"
                onClick={handleReviewJobResume}
                className="px-2.5 py-1.5 rounded-lg border border-indigo-200 text-xs text-indigo-700 hover:bg-indigo-50 disabled:opacity-40 flex items-center gap-1"
              >
                <PlayCircle className="w-3.5 h-3.5" /> 继续
              </button>
            ) : reviewJob.status === 'pausing' || reviewJob.pause_requested ? (
              <button
                type="button"
                disabled
                className="px-2.5 py-1.5 rounded-lg border border-indigo-200 text-xs text-indigo-700 disabled:opacity-40 flex items-center gap-1"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> 正在暂停
              </button>
            ) : (
              <button
                type="button"
                onClick={handleReviewJobPause}
                disabled={
                  reviewJob.status === 'cancelling' ||
                  reviewJob.status === 'cancelled' ||
                  reviewJob.status === 'done' ||
                  reviewJob.status === 'failed'
                }
                className="px-2.5 py-1.5 rounded-lg border border-indigo-200 text-xs text-indigo-700 hover:bg-indigo-50 disabled:opacity-40 flex items-center gap-1"
              >
                <PauseCircle className="w-3.5 h-3.5" /> 暂停
              </button>
            )}
            <button
              type="button"
              onClick={handleReviewJobCancel}
              disabled={
                reviewJob.status === 'cancelling' ||
                reviewJob.status === 'cancelled' ||
                reviewJob.status === 'done' ||
                reviewJob.status === 'failed'
              }
              className="px-2.5 py-1.5 rounded-lg border border-rose-200 text-xs text-rose-600 hover:bg-rose-50 disabled:opacity-40 flex items-center gap-1"
            >
              <XCircle className="w-3.5 h-3.5" /> 取消
            </button>
          </div>
        </div>
      )}

      {/* Question list */}
      <div className="space-y-3">
        {displayedQuestions.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
            没有匹配的题目
          </div>
        ) : (
          visibleQuestions.map((q) => (
            <div key={q.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  {canAiReview(q) && (
                    <input
                      type="checkbox"
                      checked={selectedQuestionIds.has(q.id)}
                      disabled={reviewBusy}
                      onChange={(e) =>
                        setSelectedQuestionIds((prev) => {
                          const next = new Set(prev)
                          if (e.target.checked) next.add(q.id)
                          else next.delete(q.id)
                          return next
                        })
                      }
                      title="选中后可批量 AI 复查"
                      className="accent-indigo-600"
                    />
                  )}
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${QTYPE_COLOR[q.qtype]}`}>
                    {QTYPE_LABEL[q.qtype]}
                  </span>
                  <span className="text-xs px-2 py-0.5 rounded bg-slate-100 text-slate-700">{q.subject}</span>
                  {q.chapter && <span className="text-xs text-slate-400">{q.chapter}</span>}
                  {!(q.answer || '').trim() && (
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                      缺答案
                    </span>
                  )}
                  {q.tags?.includes(REVIEW_TAG) && (
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                      待核查
                    </span>
                  )}
                  {q.tags?.includes(KEY_TAG) && (
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-yellow-50 text-yellow-700 border border-yellow-200">
                      ★ 重点
                    </span>
                  )}
                  {(q.wrong_count || 0) > 0 && (
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 tabular-nums">
                      错过 {q.wrong_count} 次{(q.attempt_count || 0) > 0 ? ` / 共 ${q.attempt_count} 次` : ''}
                    </span>
                  )}
                  {q.latest_attempt?.is_correct === true && (
                    <span className="text-[11px] text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">已答对</span>
                  )}
                  {q.latest_attempt?.is_correct === false && (
                    <span className="text-[11px] text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full">待订正</span>
                  )}
                </div>
                <div className="text-sm text-slate-800 line-clamp-2">
                  <MarkdownMath content={q.prompt} />
                </div>
                {(q.source_page ||
                  q.source_paper_label ||
                  q.source_question_number ||
                  q.source_answer_pages) && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    {q.source_page ? <span>来源第 {q.source_page} 页</span> : null}
                    {q.source_paper_label ? (
                      <span>· {q.source_paper_label}</span>
                    ) : null}
                    {q.source_question_number ? (
                      <span>· 第 {q.source_question_number} 题</span>
                    ) : null}
                    {q.source_answer_pages ? (
                      <span>· 答案页 {q.source_answer_pages}</span>
                    ) : null}
                  </div>
                )}
                <BankReviewSuggestionPanel
                  q={q}
                  suggestion={reviewSuggestions[String(q.id)]}
                  applying={applyingReviewId === q.id}
                  onApply={(suggestion) => applyReviewSuggestion(q, suggestion)}
                  onIgnore={() => ignoreReviewSuggestion(q.id)}
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                {canAiReview(q) && (
                  <button
                    type="button"
                    onClick={() => startQuestionReview([q])}
                    disabled={reviewBusy}
                    title={
                      q.source_answer_pages
                        ? '用来源页、相邻页和已保存的答案页复查这道题'
                        : '用来源页和相邻页复查这道题（未保存答案页，只复查题干）'
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-xs text-indigo-700 disabled:opacity-40 flex items-center gap-1"
                  >
                    {reviewBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    AI复查
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openAnswerEditor(q)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs text-slate-600 flex items-center gap-1"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  {q.answer?.trim() ? '编辑答案' : '补答案'}
                </button>
                <button
                  type="button"
                  onClick={() => handleToggleKey(q)}
                  disabled={keyBusyId === q.id}
                  title={q.tags?.includes(KEY_TAG) ? '取消重点标识' : '标为重点题'}
                  className={`p-1.5 rounded-lg transition disabled:opacity-40 ${
                    q.tags?.includes(KEY_TAG)
                      ? 'text-yellow-600 hover:bg-yellow-50'
                      : 'text-slate-400 hover:text-yellow-600 hover:bg-yellow-50'
                  }`}
                >
                  <Star
                    className={`w-4 h-4 ${
                      q.tags?.includes(KEY_TAG) ? 'fill-yellow-400' : ''
                    }`}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => onPracticeQuestion(q.id)}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium flex items-center gap-1"
                >
                  <Play className="w-3 h-3" /> 做这题
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteQ(q.id)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {hasMoreQuestions && (
        <div className="flex flex-col items-center gap-1 py-2">
          <button
            type="button"
            onClick={() => setVisibleCount((count) => count + QUESTION_PAGE_SIZE)}
            className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-sm text-slate-600"
          >
            加载更多（已显示 {visibleQuestions.length} / {displayedQuestions.length} 道）
          </button>
          <div className="text-[11px] text-slate-400">
            当前每次显示 {QUESTION_PAGE_SIZE} 道，避免一次渲染全部题目
          </div>
        </div>
      )}

      {editingAnswer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeAnswerEditor()
          }}
        >
          <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4">
            <div>
              <div className="text-lg font-bold text-slate-900">补录 / 编辑标准答案</div>
              <div className="mt-0.5 text-xs text-slate-500">
                保存后会标记为人工录入答案；解析和采分点可以留空。
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 max-h-40 overflow-y-auto text-sm text-slate-700">
              <MarkdownMath content={editingAnswer.prompt} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">标准答案</label>
              <textarea
                rows={3}
                autoFocus
                value={answerDraft}
                onChange={(e) => setAnswerDraft(e.target.value)}
                placeholder="填写标准答案；支持 LaTeX 与代码块"
                className="mt-1.5 w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">解析 / 解题过程</label>
              <textarea
                rows={5}
                value={analysisDraft}
                onChange={(e) => setAnalysisDraft(e.target.value)}
                placeholder="可选：填写解析或解题过程"
                className="mt-1.5 w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={closeAnswerEditor}
                disabled={savingAnswer}
                className="px-4 py-2 rounded-xl border border-slate-200 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveAnswer}
                disabled={savingAnswer}
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-50"
              >
                {savingAnswer ? '保存中...' : '保存答案'}
              </button>
            </div>
          </div>
        </div>
      )}

      {renamingBank && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeRenameBank()
          }}
        >
          <form
            onSubmit={handleRenameBank}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4"
          >
            <div>
              <div className="text-lg font-bold text-slate-900">重命名题库</div>
              <div className="mt-0.5 text-xs text-slate-500">
                只修改题库名称；题目、作答记录和来源信息不会改变。
              </div>
            </div>
            <input
              type="text"
              autoFocus
              autoComplete="off"
              maxLength={80}
              value={renameBankName}
              onChange={(e) => setRenameBankName(e.target.value)}
              placeholder="请输入题库名称"
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={closeRenameBank}
                disabled={renamingBankBusy}
                className="px-4 py-2 rounded-xl border border-slate-200 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={renamingBankBusy || !renameBankName.trim()}
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-50"
              >
                {renamingBankBusy ? '保存中...' : '保存名称'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
