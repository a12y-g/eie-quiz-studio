import React, { useCallback, useEffect, useState } from 'react'
import { Download, Pencil, Play, Plus, Search, Star, Trash2, FolderPlus } from 'lucide-react'
import { api } from '../api'
import {
  QTYPE_COLOR,
  QTYPE_LABEL,
  SUBJECT_OPTIONS,
  type Bank,
  type Question,
  type QuestionType,
} from '../types'
import { MarkdownMath } from './MarkdownMath'

interface Props {
  banks: Bank[]
  onChanged: () => void
  onPracticeQuestion: (qId: number) => void
}

const KEY_TAG = '重点'

export const BankView: React.FC<Props> = ({ banks, onChanged, onPracticeQuestion }) => {
  const [selectedBankId, setSelectedBankId] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<'default' | 'wrong_desc'>('default')
  const [questions, setQuestions] = useState<Question[]>([])
  const [newBankName, setNewBankName] = useState('')
  const [showAddQ, setShowAddQ] = useState(false)
  const [keyBusyId, setKeyBusyId] = useState<number | null>(null)
  const [missingAnswerOnly, setMissingAnswerOnly] = useState(false)
  const [editingAnswer, setEditingAnswer] = useState<Question | null>(null)
  const [answerDraft, setAnswerDraft] = useState('')
  const [analysisDraft, setAnalysisDraft] = useState('')
  const [savingAnswer, setSavingAnswer] = useState(false)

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
      search: search.trim() || undefined,
      sort: sortBy === 'wrong_desc' ? 'wrong_desc' : undefined,
    })
    setQuestions(missingAnswerOnly ? list.filter((q) => !(q.answer || '').trim()) : list)
  }, [selectedBankId, search, sortBy, missingAnswerOnly])

  useEffect(() => {
    load()
  }, [load])

  const handleCreateBank = async () => {
    const name = newBankName.trim()
    if (!name) return
    await api.createBank({ name, subject: '综合' })
    setNewBankName('')
    onChanged()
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
      </div>

      {/* Question list */}
      <div className="space-y-3">
        {questions.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
            没有匹配的题目
          </div>
        ) : (
          questions.map((q) => (
            <div key={q.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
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
                  {q.tags?.includes('待核查') && (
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
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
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
    </div>
  )
}
