import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Eye,
  Flag,
  Keyboard,
  Loader2,
  MessageSquare,
  PenLine,
  Save,
  Send,
  Sparkles,
  Star,
  XCircle,
  Zap,
} from 'lucide-react'
import { api } from '../api'
import {
  QTYPE_COLOR,
  QTYPE_LABEL,
  SUBJECT_OPTIONS,
  type Attempt,
  type Bank,
  type Question,
} from '../types'
import { DrawingCanvas, type DrawingCanvasHandle } from './DrawingCanvas'
import { MarkdownMath } from './MarkdownMath'
import {
  readPracticeBookmark,
  writePracticeBookmark,
  type PracticeBookmark,
} from '../practiceBookmark'

interface Props {
  banks: Bank[]
  initialWrongOnly?: boolean
  initialKeyOnly?: boolean
  initialQuestionId?: number | null
  onStatsChange?: () => void
  onNeedSettings?: () => void
}

const VL_QUICK_MODELS = ['qwen3-vl-flash', 'qwen3.8-omni-flash', 'qwen3-vl-plus', 'qwen-vl-max']
const TEXT_QUICK_MODELS = ['deepseek-v4.1-flash', 'qwen3.8-flash', 'qwen-plus', 'qwen-max']

const APPEAL_STARTERS = [
  '有下标或符号识别错了：',
  '电路连线/箭头方向看错了：',
  '我写的负号或角落答案漏看了：',
  '手写公式或符号识别错了：',
]

const REVIEW_TAG = '待核查'
const KEY_TAG = '重点'

export const PracticeView: React.FC<Props> = ({
  banks,
  initialWrongOnly = false,
  initialKeyOnly = false,
  initialQuestionId = null,
  onStatsChange,
  onNeedSettings,
}) => {
  const [savedBookmark] = useState<PracticeBookmark | null>(() =>
    initialWrongOnly || initialKeyOnly || initialQuestionId
      ? null
      : readPracticeBookmark(),
  )
  const [bankId, setBankId] = useState<string>(savedBookmark?.bankId ?? 'all')
  const [subject, setSubject] = useState<string>(savedBookmark?.subject ?? '全部')
  const [qtype, setQtype] = useState<string>(savedBookmark?.qtype ?? 'all')
  const [wrongOnly, setWrongOnly] = useState<boolean>(
    savedBookmark?.wrongOnly ?? initialWrongOnly,
  )
  const [keyOnly, setKeyOnly] = useState<boolean>(
    savedBookmark?.keyOnly ?? initialKeyOnly,
  )
  const [unansweredOnly, setUnansweredOnly] = useState<boolean>(
    savedBookmark?.unansweredOnly ?? false,
  )
  const [reviewOnly, setReviewOnly] = useState<boolean>(
    savedBookmark?.reviewOnly ?? false,
  )
  const [sortBy, setSortBy] = useState<'default' | 'wrong_desc'>(
    savedBookmark?.sortBy ?? (initialWrongOnly ? 'wrong_desc' : 'default'),
  )

  const [questions, setQuestions] = useState<Question[]>([])
  const [index, setIndex] = useState<number>(0)
  const [jumpValue, setJumpValue] = useState<string>('1')
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

  // Quick model & speed state (synced from settings on mount)
  const [gradingModel, setGradingModel] = useState<string>('qwen3-vl-flash')
  const [textModel, setTextModel] = useState<string>('deepseek-v4.1-flash')
  const [fastMode, setFastMode] = useState<boolean>(true)

  // Answer states for current question
  const [selectedOption, setSelectedOption] = useState<string>('')
  const [fillText, setFillText] = useState<string>('')
  const [subjText, setSubjText] = useState<string>('')
  const [hasCanvasInk, setHasCanvasInk] = useState<boolean>(false)
  const [fillInputMode, setFillInputMode] = useState<'type' | 'handwrite'>('type')

  const [submitting, setSubmitting] = useState<boolean>(false)
  const [generating, setGenerating] = useState<boolean>(false)
  const [flagging, setFlagging] = useState<boolean>(false)
  const [keyFlagging, setKeyFlagging] = useState<boolean>(false)
  const [showRef, setShowRef] = useState<boolean>(false)
  const [currentAttempt, setCurrentAttempt] = useState<Attempt | null>(null)
  const [objFeedback, setObjFeedback] = useState<{
    needsAnswer?: boolean
    message?: string
    standard_answer?: string
    analysis?: string
    answer_source?: string
  } | null>(null)

  // Manual override inline state
  const [overrideOpen, setOverrideOpen] = useState<boolean>(false)
  const [overrideScore, setOverrideScore] = useState<number>(100)
  const [overrideCorrect, setOverrideCorrect] = useState<boolean>(true)
  const [overrideNote, setOverrideNote] = useState<string>('')

  // Appeal / regrade conversation state
  const [appealText, setAppealText] = useState<string>('')
  const [appealing, setAppealing] = useState<boolean>(false)
  const [applyingAppeal, setApplyingAppeal] = useState<boolean>(false)
  const [canvasFullscreen, setCanvasFullscreen] = useState<boolean>(false)

  const canvasRef = useRef<DrawingCanvasHandle | null>(null)
  const bookmarkResumeRef = useRef<number | null>(savedBookmark?.questionId ?? null)
  const [bookmarkRestored, setBookmarkRestored] = useState<boolean>(Boolean(savedBookmark))
  const firstWrongOnlyEffect = useRef(true)
  const firstKeyOnlyEffect = useRef(true)

  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        setGradingModel(s.grading_model)
        setTextModel(s.text_model)
        setFastMode(Boolean(s.fast_mode))
      })
      .catch(() => {})
  }, [])

  const loadQuestions = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      let list = await api.listQuestions({
        bank_id: bankId === 'all' ? undefined : Number(bankId),
        subject: subject === '全部' ? undefined : subject,
        qtype: qtype === 'all' ? undefined : qtype,
        wrong_only: wrongOnly,
        sort: sortBy === 'wrong_desc' ? 'wrong_desc' : undefined,
      })
      if (unansweredOnly) {
        list = list.filter((item) => !item.latest_attempt)
      }
      if (reviewOnly) {
        list = list.filter(
          (item) => Array.isArray(item.tags) && item.tags.includes(REVIEW_TAG),
        )
      }
      if (keyOnly) {
        list = list.filter(
          (item) => Array.isArray(item.tags) && item.tags.includes(KEY_TAG),
        )
      }
      setQuestions(list)
      const resumeId = initialQuestionId ?? bookmarkResumeRef.current
      if (resumeId !== null && resumeId !== undefined) {
        const idx = list.findIndex((q) => q.id === resumeId)
        setIndex(idx >= 0 ? idx : 0)
        if (initialQuestionId === null && bookmarkResumeRef.current !== null) {
          bookmarkResumeRef.current = null
          if (idx < 0) setBookmarkRestored(false)
        }
      } else {
        setIndex(0)
      }
    } catch (e: any) {
      setError(e.message || '加载题目失败')
    } finally {
      setLoading(false)
    }
  }, [
    bankId,
    subject,
    qtype,
    wrongOnly,
    unansweredOnly,
    reviewOnly,
    keyOnly,
    sortBy,
    initialQuestionId,
  ])

  useEffect(() => {
    if (firstWrongOnlyEffect.current) {
      firstWrongOnlyEffect.current = false
      return
    }
    setWrongOnly(initialWrongOnly)
    if (initialWrongOnly) {
      setUnansweredOnly(false)
      setSortBy('wrong_desc')
      setBookmarkRestored(false)
    }
  }, [initialWrongOnly])

  useEffect(() => {
    if (firstKeyOnlyEffect.current) {
      firstKeyOnlyEffect.current = false
      return
    }
    setKeyOnly(initialKeyOnly)
    if (initialKeyOnly) {
      setWrongOnly(false)
      setUnansweredOnly(false)
      setReviewOnly(false)
      setBookmarkRestored(false)
    }
  }, [initialKeyOnly])

  useEffect(() => {
    loadQuestions()
  }, [loadQuestions])

  const q = questions[index] || null

  useEffect(() => {
    setJumpValue(questions.length > 0 ? String(index + 1) : '')
  }, [index, questions.length])

  const commitQuestionJump = () => {
    if (questions.length === 0) return
    if (!jumpValue.trim()) {
      setJumpValue(String(index + 1))
      return
    }
    const requested = Number(jumpValue)
    if (!Number.isInteger(requested)) {
      setJumpValue(String(index + 1))
      return
    }
    const next = Math.min(Math.max(requested, 1), questions.length) - 1
    setIndex(next)
    setJumpValue(String(next + 1))
  }

  useEffect(() => {
    if (initialWrongOnly || initialKeyOnly || loading || !q) return
    writePracticeBookmark({
      questionId: q.id,
      bankId,
      subject,
      qtype,
      sortBy,
      wrongOnly,
      unansweredOnly,
      reviewOnly,
      keyOnly,
    })
  }, [
    initialWrongOnly,
    initialKeyOnly,
    loading,
    q?.id,
    bankId,
    subject,
    qtype,
    sortBy,
    wrongOnly,
    unansweredOnly,
    reviewOnly,
    keyOnly,
  ])

  // Reset per-question inputs when question changes
  useEffect(() => {
    setSelectedOption('')
    setFillText('')
    setSubjText('')
    setHasCanvasInk(false)
    setFillInputMode('type')
    setShowRef(false)
    setObjFeedback(null)
    setCurrentAttempt(q?.latest_attempt || null)
    setOverrideOpen(false)
    setAppealText('')
    setError(null)
  }, [q?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const refreshSingleQuestionStats = async (questionId: number) => {
    try {
      const updated = await api.getQuestion(questionId)
      setQuestions((prev) => prev.map((it) => (it.id === questionId ? updated : it)))
      if (updated.latest_attempt) {
        setCurrentAttempt(updated.latest_attempt)
      }
    } catch {
      // ignore
    }
  }

  const goPrev = useCallback(() => {
    setIndex((i) => (i > 0 ? i - 1 : i))
  }, [])
  const goNext = useCallback(() => {
    setIndex((i) => (i < questions.length - 1 ? i + 1 : i))
  }, [questions.length])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (canvasFullscreen) return
      if (e.key === 'ArrowLeft') goPrev()
      if (e.key === 'ArrowRight') goNext()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goPrev, goNext, canvasFullscreen])

  const handleSubmitObjective = async () => {
    if (!q) return
    const isChoice = q.qtype === 'single' || q.qtype === 'multi'
    const ans = isChoice ? selectedOption : fillText.trim()
    if (!ans) {
      setError(
        isChoice
          ? q.qtype === 'multi'
            ? '请至少选择一个选项'
            : '请先选择一个选项'
          : '请先输入填空答案',
      )
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await api.submitObjective(q.id, ans)
      if (res.needs_answer) {
        setObjFeedback({ needsAnswer: true, message: res.message })
      } else {
        setCurrentAttempt(res.attempt || null)
        setObjFeedback({
          standard_answer: res.standard_answer,
          analysis: res.analysis,
          answer_source: res.answer_source,
        })
        setShowRef(true)
        await refreshSingleQuestionStats(q.id)
        onStatsChange?.()
      }
    } catch (e: any) {
      setError(e.message || '提交失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleGenerateAnswer = async () => {
    if (!q) return
    const hasExistingAnswer = Boolean(q.answer?.trim())
    if (
      hasExistingAnswer &&
      !window.confirm(
        '该题已经有一份标准答案。\n\n确定要让 AI 重新生成并覆盖现有答案、解析与采分点吗？\n（取消则不会调用 AI，也不会改动题目）',
      )
    ) {
      return
    }
    setGenerating(true)
    setError(null)
    try {
      const chosenModel = q.image_path ? gradingModel : textModel
      const res = await api.generateAnswer(q.id, true, {
        model_override: chosenModel,
        fast_mode_override: fastMode,
        overwrite_answer: hasExistingAnswer,
      })
      setQuestions((prev) => prev.map((item) => (item.id === q.id ? res.question : item)))
      setShowRef(true)
      setObjFeedback({
        standard_answer: res.generated.answer,
        analysis: res.generated.analysis,
        answer_source: 'ai_generated',
        message: res.generated.note || undefined,
      })
    } catch (e: any) {
      const msg = String(e.message || e)
      setError(msg)
      if (msg.includes('API Key')) onNeedSettings?.()
    } finally {
      setGenerating(false)
    }
  }

  const handleSubmitSubjective = async (useAi: boolean) => {
    if (!q) return
    const drawingUrl = canvasRef.current?.exportPngDataUrl() || null
    if (!subjText.trim() && !drawingUrl) {
      setError('请先在数位板画布上书写/作图，或在下方输入文字答案。')
      return
    }
    if (useAi && q.qtype === 'fill' && !q.answer?.trim()) {
      setError('该题暂无标准答案，请先点击「AI 生成答案」，或切换回键盘输入。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await api.submitSubjective(q.id, {
        user_text: subjText.trim(),
        drawing_data_url: drawingUrl,
        use_ai: useAi,
        model_override: gradingModel,
        fast_mode_override: fastMode,
      })
      setCurrentAttempt(res.attempt)
      setShowRef(true)
      await refreshSingleQuestionStats(q.id)
      onStatsChange?.()
    } catch (e: any) {
      const msg = String(e.message || e)
      setError(msg)
      if (msg.includes('API Key')) onNeedSettings?.()
    } finally {
      setSubmitting(false)
    }
  }

  const handleSaveOverride = async () => {
    if (!currentAttempt || !q) return
    try {
      const res = await api.overrideAttempt(currentAttempt.id, {
        is_correct: overrideCorrect,
        score: overrideScore,
        note: overrideNote,
      })
      setCurrentAttempt(res.attempt)
      setOverrideOpen(false)
      setOverrideNote('')
      await refreshSingleQuestionStats(q.id)
      onStatsChange?.()
    } catch (e: any) {
      setError(e.message || '修改评分失败')
    }
  }

  const handleAppeal = async () => {
    if (!currentAttempt || !appealText.trim()) return
    setAppealing(true)
    setError(null)
    try {
      const res = await api.appealAttempt(currentAttempt.id, {
        explanation: appealText.trim(),
        model_override: gradingModel,
        fast_mode_override: fastMode,
      })
      setCurrentAttempt(res.attempt)
      setAppealText('')
    } catch (e: any) {
      const msg = String(e.message || e)
      setError(msg)
      if (msg.includes('API Key')) onNeedSettings?.()
    } finally {
      setAppealing(false)
    }
  }

  const handleApplyAppeal = async (turnIndex: number) => {
    if (!currentAttempt || !q) return
    setApplyingAppeal(true)
    setError(null)
    try {
      const res = await api.applyAppeal(currentAttempt.id, turnIndex)
      setCurrentAttempt(res.attempt)
      await refreshSingleQuestionStats(q.id)
      onStatsChange?.()
    } catch (e: any) {
      setError(e.message || '采纳新评分失败')
    } finally {
      setApplyingAppeal(false)
    }
  }

  const optionLetter = (opt: string, i: number) => {
    const m = opt.trim().match(/^([A-Fa-f])[.、．\s)]/)
    return m ? m[1].toUpperCase() : String.fromCharCode(65 + i)
  }

  const toggleMultiOption = (letter: string) => {
    setSelectedOption((prev) => {
      const selected = new Set(prev.split(''))
      if (selected.has(letter)) selected.delete(letter)
      else selected.add(letter)
      return Array.from(selected).sort().join('')
    })
  }

  const appealHistory = currentAttempt?.ai_feedback?.appeal_history || []

  const questionOverlay = q ? (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${QTYPE_COLOR[q.qtype]}`}
        >
          {QTYPE_LABEL[q.qtype]}
        </span>
        <span className="text-[11px] text-slate-500">{q.subject}</span>
        {q.chapter && <span className="text-[11px] text-slate-400">{q.chapter}</span>}
        <span className="text-[11px] text-slate-400">题号 #{q.id}</span>
      </div>
      <div className="text-[15px] text-slate-900">
        <MarkdownMath content={q.prompt} />
      </div>
      {q.image_path && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2 flex justify-center">
          <img
            src={q.image_path}
            alt="题目配图"
            className="max-h-56 object-contain rounded"
          />
        </div>
      )}
    </div>
  ) : null

  const isFillHandwrite = q?.qtype === 'fill' && fillInputMode === 'handwrite'
  const isReviewFlagged = Boolean(q?.tags?.includes(REVIEW_TAG))
  const isKeyFlagged = Boolean(q?.tags?.includes(KEY_TAG))

  const selectFillMode = (mode: 'type' | 'handwrite') => {
    setFillInputMode(mode)
    setHasCanvasInk(false)
    setError(null)
  }

  const handleToggleReviewFlag = async () => {
    if (!q || flagging) return
    const nextTags = isReviewFlagged
      ? (q.tags || []).filter((tag) => tag !== REVIEW_TAG)
      : [...(q.tags || []), REVIEW_TAG]
    setFlagging(true)
    setError(null)
    try {
      const updated = await api.updateQuestion(q.id, { tags: nextTags })
      if (reviewOnly && isReviewFlagged) {
        const next = questions.filter((item) => item.id !== q.id)
        setQuestions(next)
        setIndex((prev) => Math.min(prev, Math.max(0, next.length - 1)))
      } else {
        setQuestions((prev) => prev.map((item) => (item.id === q.id ? updated : item)))
      }
    } catch (e: any) {
      setError(e.message || '标记失败')
    } finally {
      setFlagging(false)
    }
  }

  const handleToggleKeyFlag = async () => {
    if (!q || keyFlagging) return
    const nextTags = isKeyFlagged
      ? (q.tags || []).filter((tag) => tag !== KEY_TAG)
      : [...(q.tags || []), KEY_TAG]
    setKeyFlagging(true)
    setError(null)
    try {
      const updated = await api.updateQuestion(q.id, { tags: nextTags })
      if (keyOnly && isKeyFlagged) {
        const next = questions.filter((item) => item.id !== q.id)
        setQuestions(next)
        setIndex((prev) => Math.min(prev, Math.max(0, next.length - 1)))
      } else {
        setQuestions((prev) => prev.map((item) => (item.id === q.id ? updated : item)))
      }
      onStatsChange?.()
    } catch (e: any) {
      setError(e.message || '重点标记失败')
    } finally {
      setKeyFlagging(false)
    }
  }

  return (
    <div className="max-w-5xl mx-auto space-y-4">
      {bookmarkRestored && q && questions.length > 0 && (
        <div className="relative overflow-hidden rounded-2xl border border-amber-200/80 bg-[linear-gradient(110deg,#fff7e6_0%,#fffdf7_55%,#ffffff_100%)] px-4 py-3 shadow-[0_10px_30px_-20px_rgba(180,83,9,0.55)]">
          <div
            className="pointer-events-none absolute right-5 top-0 h-11 w-5 bg-gradient-to-b from-amber-400 to-orange-500"
            style={{ clipPath: 'polygon(0 0, 100% 0, 100% 100%, 50% 82%, 0 100%)' }}
          />
          <div className="relative flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-500 text-white shadow-md shadow-amber-200">
                <Bookmark className="h-5 w-5 fill-current" />
              </div>
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-[0.2em] text-amber-700">
                  Auto bookmark
                </div>
                <div className="text-sm font-semibold text-slate-800">
                  已自动续上上次进度 · 第 {index + 1} / {questions.length} 题
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIndex(0)
                  setBookmarkRestored(false)
                }}
                className="rounded-lg border border-amber-200 bg-white/80 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50"
              >
                从头开始
              </button>
              <button
                type="button"
                onClick={() => setBookmarkRestored(false)}
                className="rounded-lg px-2.5 py-1.5 text-xs text-slate-500 hover:bg-white/70"
              >
                收起
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={bankId}
            onChange={(e) => setBankId(e.target.value)}
            className="text-sm px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="all">全部题库</option>
            {banks.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.question_count})
              </option>
            ))}
          </select>

          <select
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className="text-sm px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="全部">全部学科</option>
            {SUBJECT_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <select
            value={qtype}
            onChange={(e) => setQtype(e.target.value)}
            className="text-sm px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="all">全部题型</option>
            <option value="single">单选题</option>
            <option value="multi">多选题</option>
            <option value="fill">填空题</option>
            <option value="short">简答 / 计算</option>
            <option value="drawing">画图题</option>
          </select>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'default' | 'wrong_desc')}
            className="text-sm px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="default">默认顺序</option>
            <option value="wrong_desc">错题次数优先</option>
          </select>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-sm text-slate-700 hover:bg-slate-100 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={wrongOnly}
              onChange={(e) => {
                const checked = e.target.checked
                setWrongOnly(checked)
                if (checked) setUnansweredOnly(false)
              }}
              className="accent-rose-600"
            />
            只看错题
          </label>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-sm text-slate-700 hover:bg-slate-100 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={unansweredOnly}
              onChange={(e) => {
                const checked = e.target.checked
                setUnansweredOnly(checked)
                if (checked) setWrongOnly(false)
              }}
              className="accent-blue-600"
            />
            只看未做
          </label>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-sm text-slate-700 hover:bg-slate-100 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={reviewOnly}
              onChange={(e) => setReviewOnly(e.target.checked)}
              className="accent-amber-600"
            />
            只看待核查
          </label>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-sm text-slate-700 hover:bg-slate-100 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={keyOnly}
              onChange={(e) => setKeyOnly(e.target.checked)}
              className="accent-amber-500"
            />
            只看重点
          </label>
        </div>

        <div className="flex items-center gap-2 text-sm text-slate-600">
          <button
            type="button"
            onClick={goPrev}
            disabled={index <= 0}
            className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 disabled:opacity-35"
            title="上一题 (←)"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              min={1}
              max={Math.max(1, questions.length)}
              step={1}
              value={jumpValue}
              disabled={questions.length === 0}
              onChange={(e) => setJumpValue(e.target.value)}
              onBlur={commitQuestionJump}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  e.currentTarget.blur()
                }
              }}
              title="输入题号后按回车或点击别处跳转"
              aria-label="跳转到第几题"
              className="w-14 px-1.5 py-1 rounded-lg border border-slate-200 bg-slate-50 text-center font-medium tabular-nums text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:opacity-50"
            />
            <span className="text-slate-400">/</span>
            <span className="tabular-nums">{questions.length}</span>
          </div>
          <button
            type="button"
            onClick={goNext}
            disabled={index >= questions.length - 1}
            className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 disabled:opacity-35"
            title="下一题 (→)"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Quick Model & Speed Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/90 px-4 py-2 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-1.5">
            <span className="text-slate-500">视觉判卷：</span>
            <input
              list="quick-vl-models"
              value={gradingModel}
              onChange={(e) => setGradingModel(e.target.value)}
              className="w-40 px-2 py-1 rounded-lg border border-slate-200 bg-white font-mono text-[11px] text-slate-800"
            />
            <datalist id="quick-vl-models">
              {VL_QUICK_MODELS.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>

          <label className="inline-flex items-center gap-1.5">
            <span className="text-slate-500">文本解答：</span>
            <input
              list="quick-text-models"
              value={textModel}
              onChange={(e) => setTextModel(e.target.value)}
              className="w-44 px-2 py-1 rounded-lg border border-slate-200 bg-white font-mono text-[11px] text-slate-800"
            />
            <datalist id="quick-text-models">
              {TEXT_QUICK_MODELS.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
        </div>

        <button
          type="button"
          onClick={() => setFastMode((v) => !v)}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border font-medium transition ${
            fastMode
              ? 'border-amber-300 bg-amber-50 text-amber-800'
              : 'border-slate-200 bg-white text-slate-600'
          }`}
          title="开启后尝试关闭深度思考（enable_thinking: false），明显提升判卷速度"
        >
          <Zap className="w-3.5 h-3.5" />
          {fastMode ? '极速模式已开' : '深度思考模式'}
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-16 text-center text-slate-500 flex items-center justify-center gap-2">
          <Loader2 className="w-5 h-5 animate-spin" /> 正在加载题目...
        </div>
      ) : !q ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-16 text-center">
          <div className="text-lg font-semibold text-slate-700">
            {reviewOnly
              ? '当前筛选下没有待核查题目！'
              : keyOnly
                ? '当前筛选下没有重点题！可以在刷题时点星星添加。'
              : unansweredOnly
                ? '当前筛选下没有未做题！'
                : wrongOnly
                  ? '太棒了，当前筛选下没有错题！'
                  : '当前筛选条件下没有题目'}
          </div>
          <p className="mt-1.5 text-sm text-slate-500">
            你可以切换筛选条件，或前往「导入题库」上传 PDF / Word 试卷。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Question Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
            {/* Metadata pills */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`px-2.5 py-0.5 rounded-full text-xs font-semibold border ${QTYPE_COLOR[q.qtype]}`}
                >
                  {QTYPE_LABEL[q.qtype]}
                </span>
                <span className="px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700">
                  {q.subject}
                </span>
                {q.chapter && (
                  <span className="px-2.5 py-0.5 rounded-full text-xs text-slate-500 bg-slate-50 border border-slate-200">
                    {q.chapter}
                  </span>
                )}
                {/* Wrong count badge */}
                {(q.wrong_count || 0) > 0 && (
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-semibold border tabular-nums ${
                      q.latest_attempt?.is_correct
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-rose-50 text-rose-700 border-rose-200'
                    }`}
                  >
                    {q.latest_attempt?.is_correct
                      ? `曾错 ${q.wrong_count} 次 · 已答对`
                      : `已错 ${q.wrong_count} 次`}
                    {(q.attempt_count || 0) > 0 ? ` / 共 ${q.attempt_count} 次` : ''}
                  </span>
                )}
                {(q.wrong_count || 0) === 0 && (q.attempt_count || 0) > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-50 text-slate-500 border border-slate-200 tabular-nums">
                    已做 {q.attempt_count} 次
                  </span>
                )}
                {q.answer_source === 'ai_generated' && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] bg-indigo-50 text-indigo-700 border border-indigo-200">
                    AI 生成答案 · 建议核验
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleToggleKeyFlag}
                  disabled={keyFlagging}
                  aria-pressed={isKeyFlagged}
                  title="标为重点题，之后可在侧栏「重点题」中集中复习"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium transition disabled:opacity-50 ${
                    isKeyFlagged
                      ? 'border-yellow-300 bg-yellow-50 text-yellow-800'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  <Star
                    className={`w-3.5 h-3.5 ${
                      isKeyFlagged ? 'fill-yellow-400 text-yellow-600' : ''
                    }`}
                  />
                  {isKeyFlagged ? '已标重点' : '标为重点'}
                </button>
                <button
                  type="button"
                  onClick={handleToggleReviewFlag}
                  disabled={flagging}
                  aria-pressed={isReviewFlagged}
                  title="标记为待核查，之后可在筛选条件中查看"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium transition disabled:opacity-50 ${
                    isReviewFlagged
                      ? 'border-amber-300 bg-amber-50 text-amber-800'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  <Flag
                    className={`w-3.5 h-3.5 ${
                      isReviewFlagged ? 'fill-amber-400 text-amber-600' : ''
                    }`}
                  />
                  {isReviewFlagged ? '已标待核查' : '标记待核查'}
                </button>
                <span className="text-xs text-slate-400">题号 #{q.id}</span>
              </div>
            </div>

            {/* Prompt */}
            <div className="text-[16px] text-slate-900">
              <MarkdownMath content={q.prompt} />
            </div>

            {q.image_path && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 flex justify-center">
                <img
                  src={q.image_path}
                  alt="题目配图"
                  className="max-h-72 object-contain rounded-lg"
                />
              </div>
            )}

            {/* Inputs */}
            {(q.qtype === 'single' || q.qtype === 'multi') && (
              <div className="space-y-2.5 pt-1">
                {q.qtype === 'multi' && (
                  <div className="text-xs font-medium text-indigo-700">
                    多选题：请选择所有正确选项（可多选）
                  </div>
                )}
                {q.options.map((opt, i) => {
                  const letter = optionLetter(opt, i)
                  const selected =
                    q.qtype === 'multi'
                      ? selectedOption.includes(letter)
                      : selectedOption === letter
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() =>
                        q.qtype === 'multi'
                          ? toggleMultiOption(letter)
                          : setSelectedOption(letter)
                      }
                      aria-pressed={selected}
                      className={`w-full text-left px-4 py-3 rounded-xl border transition flex items-start gap-3 ${
                        selected
                          ? 'border-blue-500 bg-blue-50/70 text-blue-950 ring-2 ring-blue-500/20'
                          : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <span
                        className={`w-6 h-6 ${
                          q.qtype === 'multi' ? 'rounded-md' : 'rounded-full'
                        } text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5 ${
                          selected ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {letter}
                      </span>
                      <div className="flex-1 text-[15px]">
                        <MarkdownMath content={opt.replace(/^[A-Fa-f][.、．\s)]+/, '')} />
                      </div>
                    </button>
                  )
                })}
              </div>
            )}

            {q.qtype === 'fill' && (
              <div className="pt-1 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-500">
                    {fillInputMode === 'type' ? (
                      <>
                        输入你的答案（多空题请用{' '}
                        <code className="px-1 bg-slate-100 rounded">||</code> 或逗号分隔）
                      </>
                    ) : (
                      '手写答案（AI 识别并判卷）'
                    )}
                  </label>
                  <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                    <button
                      type="button"
                      onClick={() => selectFillMode('type')}
                      className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition ${
                        fillInputMode === 'type'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <Keyboard className="w-3.5 h-3.5" />
                      键盘
                    </button>
                    <button
                      type="button"
                      onClick={() => selectFillMode('handwrite')}
                      className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition ${
                        fillInputMode === 'handwrite'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <PenLine className="w-3.5 h-3.5" />
                      手写
                    </button>
                  </div>
                </div>
                {fillInputMode === 'type' ? (
                  <input
                    type="text"
                    value={fillText}
                    onChange={(e) => setFillText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSubmitObjective()
                    }}
                    placeholder="在此输入答案，按回车可直接提交..."
                    className="w-full px-4 py-3 rounded-xl border border-slate-300 text-[15px] focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                  />
                ) : (
                  <div className="space-y-2">
                    <div className="text-xs text-slate-500">
                      直接在画板上写出最终答案，提交后由 AI 识别并判卷；识别有误会保留申诉入口。
                    </div>
                    <DrawingCanvas
                      ref={canvasRef}
                      questionKey={`fill-${q.id}`}
                      defaultBg="blank"
                      height={300}
                      onChangeDirty={setHasCanvasInk}
                      questionOverlay={questionOverlay}
                      onFullscreenChange={setCanvasFullscreen}
                    />
                  </div>
                )}
              </div>
            )}

            {(q.qtype === 'short' || q.qtype === 'drawing') && (
              <div className="space-y-3 pt-1">
                <DrawingCanvas
                  ref={canvasRef}
                  questionKey={q.id}
                  defaultBg={q.subject === '数据结构' ? 'dots' : q.qtype === 'drawing' ? 'grid' : 'blank'}
                  height={q.qtype === 'drawing' ? 460 : 360}
                  onChangeDirty={setHasCanvasInk}
                  questionOverlay={questionOverlay}
                  onFullscreenChange={setCanvasFullscreen}
                />
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">
                    {q.qtype === 'drawing'
                      ? '补充文字说明（可选，例如写增益公式或 WPL 数值，有助于 AI 更准确判分）'
                      : '文字作答 / 代码输入（可选，也可只用上方数位板手写）'}
                  </label>
                  <textarea
                    rows={q.qtype === 'drawing' ? 2 : 3}
                    value={subjText}
                    onChange={(e) => setSubjText(e.target.value)}
                    placeholder={
                      q.subject === '数据结构'
                        ? '可在此直接输入文字分析或 C/Python 代码...'
                        : '可补充公式结论或推导说明...'
                    }
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                  />
                </div>
              </div>
            )}

            {/* Action Bar */}
            <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-2">
                {q.qtype === 'single' ||
                q.qtype === 'multi' ||
                (q.qtype === 'fill' && !isFillHandwrite) ? (
                  <button
                    type="button"
                    onClick={handleSubmitObjective}
                    disabled={submitting}
                    className="px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium transition disabled:opacity-60 flex items-center gap-2"
                  >
                    {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    提交判分
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => handleSubmitSubjective(true)}
                      disabled={submitting || (!hasCanvasInk && !subjText.trim())}
                      className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium transition disabled:opacity-50 flex items-center gap-2 shadow-sm"
                    >
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Sparkles className="w-4 h-4" />
                      )}
                      提交并让 AI 判卷
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSubmitSubjective(false)}
                      disabled={submitting || (!hasCanvasInk && !subjText.trim())}
                      className="px-3.5 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-medium transition disabled:opacity-50 flex items-center gap-1.5"
                    >
                      <Save className="w-4 h-4" />
                      仅保存笔迹
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={handleGenerateAnswer}
                  disabled={generating}
                  className="px-3.5 py-2.5 rounded-xl border border-indigo-200 bg-indigo-50/60 hover:bg-indigo-100/70 text-indigo-700 text-sm font-medium transition disabled:opacity-50 flex items-center gap-1.5"
                >
                  {generating ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  {q.answer ? 'AI 重生解析' : 'AI 生成答案'}
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowRef((v) => !v)}
                className="px-3 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100 flex items-center gap-1.5"
              >
                <Eye className="w-4 h-4" />
                {showRef ? '隐藏答案' : '查看参考答案'}
              </button>
            </div>
          </div>

          {objFeedback?.needsAnswer && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 flex items-center justify-between gap-3">
              <span>{objFeedback.message}</span>
              <button
                type="button"
                onClick={handleGenerateAnswer}
                disabled={generating}
                className="shrink-0 px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium"
              >
                立即 AI 生成
              </button>
            </div>
          )}

          {/* Attempt / AI Grading Result Panel */}
          {currentAttempt && (
            <div
              className={`rounded-2xl border p-5 space-y-4 shadow-sm ${
                currentAttempt.is_correct === true
                  ? 'border-emerald-200 bg-emerald-50/50'
                  : currentAttempt.is_correct === false
                  ? 'border-rose-200 bg-rose-50/50'
                  : 'border-slate-200 bg-white'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  {currentAttempt.is_correct === true ? (
                    <CheckCircle2 className="w-6 h-6 text-emerald-600" />
                  ) : currentAttempt.is_correct === false ? (
                    <XCircle className="w-6 h-6 text-rose-600" />
                  ) : (
                    <Save className="w-5 h-5 text-slate-500" />
                  )}
                  <div>
                    <div className="font-bold text-slate-900 flex flex-wrap items-center gap-2">
                      {currentAttempt.is_correct === true
                        ? '回答正确'
                        : currentAttempt.is_correct === false
                        ? '需要订正'
                        : '已保存作答（待判分）'}
                      {currentAttempt.score !== null && (
                        <span className="text-sm px-2 py-0.5 rounded-full bg-white border border-slate-200 tabular-nums">
                          {currentAttempt.score} / {currentAttempt.max_score} 分
                        </span>
                      )}
                      {currentAttempt.grading_source === 'ai_regraded' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">
                          已复核改分
                        </span>
                      )}
                      {currentAttempt.manual_override && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                          已人工改分
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5">
                      判卷来源：
                      {currentAttempt.grading_source === 'ai' ||
                      currentAttempt.grading_source === 'ai_regraded'
                        ? `阿里云百炼 AI (${currentAttempt.ai_feedback?.model || gradingModel})`
                        : currentAttempt.grading_source === 'local'
                        ? '本地标准答案比对'
                        : '仅保存'}
                      {' · '}
                      {currentAttempt.created_at.replace('T', ' ')}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setOverrideScore(currentAttempt.score ?? 100)
                    setOverrideCorrect(currentAttempt.is_correct ?? true)
                    setOverrideOpen((v) => !v)
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 flex items-center gap-1"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  手动改分
                </button>
              </div>

              {overrideOpen && (
                <div className="rounded-xl border border-amber-200 bg-white p-4 space-y-3">
                  <div className="text-xs font-semibold text-slate-700">手动覆盖本次评分：</div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-1.5 text-sm">
                      <input
                        type="radio"
                        checked={overrideCorrect}
                        onChange={() => setOverrideCorrect(true)}
                      />
                      判为正确
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-sm">
                      <input
                        type="radio"
                        checked={!overrideCorrect}
                        onChange={() => setOverrideCorrect(false)}
                      />
                      判为错误
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={overrideScore}
                      onChange={(e) => setOverrideScore(Number(e.target.value))}
                      className="w-24 px-2.5 py-1 rounded-lg border border-slate-300 text-sm"
                    />
                    <span className="text-xs text-slate-500">分</span>
                    <input
                      type="text"
                      value={overrideNote}
                      onChange={(e) => setOverrideNote(e.target.value)}
                      placeholder="备注原因（可选）"
                      className="flex-1 min-w-[160px] px-2.5 py-1 rounded-lg border border-slate-300 text-sm"
                    />
                    <button
                      type="button"
                      onClick={handleSaveOverride}
                      className="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-medium"
                    >
                      保存覆盖
                    </button>
                  </div>
                </div>
              )}

              {currentAttempt.drawing_path && (
                <div className="rounded-xl border border-slate-200 bg-white p-2.5">
                  <div className="text-[11px] font-medium text-slate-400 mb-1.5">本次提交的数位板作答快照</div>
                  <img
                    src={currentAttempt.drawing_path}
                    alt="手写作答快照"
                    className="max-h-52 object-contain mx-auto rounded border border-slate-100 bg-white"
                  />
                </div>
              )}

              {currentAttempt.ai_feedback?.recognized_content && (
                <div className="rounded-xl border border-blue-200 bg-white p-4">
                  <div className="text-xs font-semibold text-blue-700 mb-1">
                    AI 实际识别到的作答内容（如果看错了，可在下方直接向 AI 老师说明）
                  </div>
                  <div className="text-sm text-slate-700">
                    <MarkdownMath content={currentAttempt.ai_feedback.recognized_content} />
                  </div>
                </div>
              )}

              {currentAttempt.ai_feedback?.rubric_breakdown &&
                currentAttempt.ai_feedback.rubric_breakdown.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
                    <div className="text-xs font-semibold text-slate-700">逐条采分点核验</div>
                    <div className="divide-y divide-slate-100">
                      {currentAttempt.ai_feedback.rubric_breakdown.map((item, i) => (
                        <div key={i} className="py-2 flex items-start justify-between gap-3 text-sm">
                          <div>
                            <div className="font-medium text-slate-800">{item.point}</div>
                            <div className="text-xs text-slate-500 mt-0.5">{item.comment}</div>
                          </div>
                          <span
                            className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                              item.status === 'correct'
                                ? 'bg-emerald-100 text-emerald-700'
                                : item.status === 'partial'
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {item.status === 'correct'
                              ? '得分'
                              : item.status === 'partial'
                              ? '部分得分'
                              : '未得分'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {(currentAttempt.ai_feedback?.mistakes?.length || 0) > 0 && (
                <div className="rounded-xl border border-rose-200 bg-white p-4">
                  <div className="text-xs font-semibold text-rose-700 mb-1.5">主要扣分 / 错误点</div>
                  <ul className="list-disc list-inside text-sm text-slate-700 space-y-1">
                    {currentAttempt.ai_feedback.mistakes!.map((m, i) => (
                      <li key={i}>{m}</li>
                    ))}
                  </ul>
                </div>
              )}

              {currentAttempt.ai_feedback?.feedback && (
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs font-semibold text-slate-700 mb-1">老师点评与改进建议</div>
                  <div className="text-sm text-slate-700">
                    <MarkdownMath content={currentAttempt.ai_feedback.feedback} />
                  </div>
                </div>
              )}

              {currentAttempt.ai_feedback?.model_solution && (
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs font-semibold text-slate-700 mb-1">参考解答步骤</div>
                  <div className="text-sm text-slate-700">
                    <MarkdownMath content={currentAttempt.ai_feedback.model_solution} />
                  </div>
                </div>
              )}

              {/* Appeal / Regrade Conversation Panel (for subjective/drawing attempts) */}
              {(q.qtype === 'short' ||
                q.qtype === 'drawing' ||
                Boolean(currentAttempt?.drawing_path)) && (
                <div className="rounded-xl border border-indigo-200 bg-white p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-indigo-800 flex items-center gap-1.5">
                      <MessageSquare className="w-4 h-4" />
                      识别有误？向 AI 老师说明并重新核分
                    </div>
                    <span className="text-[11px] text-slate-400">
                      会重新携带原图核对 · 不盲目改分
                    </span>
                  </div>

                  {/* Conversation history */}
                  {appealHistory.length > 0 && (
                    <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                      {appealHistory.map((turn, idx) => (
                        <div key={idx} className="space-y-2">
                          <div className="ml-8 rounded-xl bg-slate-100 px-3.5 py-2.5 text-sm text-slate-800">
                            <div className="text-[11px] text-slate-400 mb-0.5">我的说明</div>
                            <div className="whitespace-pre-wrap">{turn.user_note}</div>
                          </div>
                          <div className="mr-4 rounded-xl border border-indigo-100 bg-indigo-50/50 px-3.5 py-3 text-sm text-slate-800 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span
                                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                                  turn.accepted_correction
                                    ? 'bg-emerald-100 text-emerald-700'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {turn.accepted_correction
                                  ? '已确认存在识别偏差'
                                  : '经复核维持原判 / 仍有错误'}
                              </span>
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-slate-700 tabular-nums">
                                  建议得分：{turn.suggested_score} / {turn.max_score} 分
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleApplyAppeal(idx)}
                                  disabled={applyingAppeal}
                                  className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium disabled:opacity-50"
                                >
                                  采纳新评分
                                </button>
                              </div>
                            </div>
                            <div className="text-sm text-slate-700">
                              <MarkdownMath content={turn.reply} />
                            </div>
                            {turn.recognized_content && (
                              <div className="text-xs text-slate-500 border-t border-indigo-100 pt-1.5">
                                复核后识别内容：{turn.recognized_content}
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Quick chips */}
                  <div className="flex flex-wrap gap-1.5">
                    {APPEAL_STARTERS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setAppealText((prev) => (prev ? `${prev} ${s}` : s))}
                        className="text-[11px] px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition"
                      >
                        + {s.replace(/：$/, '')}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-end gap-2">
                    <textarea
                      rows={2}
                      value={appealText}
                      onChange={(e) => setAppealText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleAppeal()
                      }}
                      placeholder="例如：你把我画的反馈电阻 Rf 看成接到同相端了，其实接的是反相端(-)，请重新核对..."
                      className="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={handleAppeal}
                      disabled={appealing || !appealText.trim()}
                      className="shrink-0 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50 flex items-center gap-1.5"
                    >
                      {appealing ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Send className="w-4 h-4" />
                      )}
                      发送复核
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Reference Answer & Analysis */}
          {showRef && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3 shadow-sm">
              <div className="text-sm font-semibold text-slate-900">参考答案与解析</div>
              {q.answer ? (
                <div className="rounded-xl bg-slate-50 border border-slate-200 px-4 py-2.5 text-sm">
                  <span className="font-semibold text-slate-600 mr-2">标准答案：</span>
                  <span className="text-slate-900">
                    <MarkdownMath content={q.answer} />
                  </span>
                </div>
              ) : (
                <div className="text-sm text-slate-400">本题暂无标准答案，可点击上方「AI 生成答案」。</div>
              )}
              {q.analysis && (
                <div className="text-sm text-slate-700">
                  <div className="text-xs font-semibold text-slate-500 mb-1">解题解析</div>
                  <MarkdownMath content={q.analysis} />
                </div>
              )}
              {q.rubric && (
                <div className="text-sm text-slate-700 pt-2 border-t border-slate-100">
                  <div className="text-xs font-semibold text-slate-500 mb-1">评分细则（Rubric）</div>
                  <MarkdownMath content={q.rubric} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
