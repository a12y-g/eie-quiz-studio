import React, { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  Cpu,
  Database,
  FileUp,
  Menu,
  PenTool,
  Settings,
  Star,
  X,
} from 'lucide-react'
import { api } from './api'
import type { Bank, Stats } from './types'
import { BankView } from './components/BankView'
import { ImportView } from './components/ImportView'
import { PracticeView } from './components/PracticeView'
import { SettingsView } from './components/SettingsView'

type Tab = 'practice' | 'wrong' | 'key' | 'import' | 'banks' | 'settings'

export const App: React.FC = () => {
  const [tab, setTab] = useState<Tab>('practice')
  const [banks, setBanks] = useState<Bank[]>([])
  const [stats, setStats] = useState<Stats | null>(null)
  const [hasApiKey, setHasApiKey] = useState<boolean>(true)
  const [jumpQuestionId, setJumpQuestionId] = useState<number | null>(null)
  const [navOpen, setNavOpen] = useState<boolean>(false)

  const refreshMeta = useCallback(async () => {
    try {
      const [b, s, cfg] = await Promise.all([
        api.listBanks(),
        api.getStats(),
        api.getSettings(),
      ])
      setBanks(b)
      setStats(s)
      setHasApiKey(cfg.has_api_key)
    } catch {
      // backend might still be starting
    }
  }, [])

  useEffect(() => {
    refreshMeta()
  }, [refreshMeta])

  useEffect(() => {
    if (!navOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])

  const navItem = (
    id: Tab,
    label: string,
    Icon: React.FC<{ className?: string }>,
    badge?: number,
    badgeClass?: string,
  ) => (
    <button
      type="button"
      onClick={() => {
        setJumpQuestionId(null)
        setTab(id)
        setNavOpen(false)
      }}
      className={`w-full flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl text-sm font-medium transition ${
        tab === id
          ? 'bg-slate-900 text-white shadow-sm'
          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
      }`}
    >
      <span className="flex items-center gap-2.5">
        <Icon className="w-4 h-4 shrink-0" />
        <span>{label}</span>
      </span>
      {badge !== undefined && badge > 0 && (
        <span
          className={`text-[11px] px-1.5 py-0.5 rounded-full tabular-nums ${
            tab === id
              ? 'bg-white/20 text-white'
              : badgeClass || 'bg-rose-100 text-rose-700'
          }`}
        >
          {badge}
        </span>
      )}
    </button>
  )

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-[#F6F8FB]">
      {/* Mobile / tablet header */}
      <header className="lg:hidden sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center shadow-sm">
            <Cpu className="w-4 h-4" />
          </div>
          <span className="font-bold text-slate-900">电子信息刷题工坊</span>
        </div>
        <button
          type="button"
          onClick={() => setNavOpen(true)}
          className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
          aria-label="打开导航菜单"
          aria-expanded={navOpen}
          aria-controls="app-sidebar"
        >
          <Menu className="w-5 h-5" />
        </button>
      </header>

      {navOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/35 lg:hidden"
          onClick={() => setNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        id="app-sidebar"
        className={`fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] shrink-0 flex-col justify-between gap-4 overflow-y-auto border-r border-slate-200 bg-white p-4 shadow-xl transition-transform duration-200 lg:static lg:inset-auto lg:z-auto lg:w-64 lg:max-w-none lg:translate-x-0 lg:visible lg:shadow-none lg:transition-none ${
          navOpen ? 'visible translate-x-0' : 'invisible -translate-x-full'
        }`}
      >
        <div className="space-y-5">
          {/* Brand */}
          <div className="flex items-center justify-between gap-2.5 px-1">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center shadow-sm">
                <Cpu className="w-5 h-5" />
              </div>
              <div>
                <div className="font-bold text-slate-900 leading-tight">电子信息刷题工坊</div>
                <div className="text-[11px] text-slate-500">电路 · 模电 · 数据结构</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setNavOpen(false)}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 lg:hidden"
              aria-label="关闭导航菜单"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav className="space-y-1">
            {navItem('practice', '沉浸刷题', PenTool)}
            {navItem('wrong', '错题订正', BookOpen, stats?.wrong_questions)}
            {navItem('key', '重点题', Star, stats?.key_questions, 'bg-amber-100 text-amber-700')}
            {navItem('import', '导入题库', FileUp)}
            {navItem('banks', '题库管理', Database)}
            {navItem('settings', 'API 设置', Settings)}
          </nav>

          {!hasApiKey && (
            <button
              type="button"
              onClick={() => {
                setNavOpen(false)
                setTab('settings')
              }}
              className="w-full text-left rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 hover:bg-amber-100/70 transition flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                尚未配置阿里云百炼 API Key，点此前往设置以启用 PDF 解析与 AI 判卷。
              </span>
            </button>
          )}
        </div>

        {/* Mini local stats */}
        {stats && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 grid grid-cols-2 gap-3 text-xs">
            <div>
              <div className="text-slate-400">总题量</div>
              <div className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                {stats.total_questions}
              </div>
            </div>
            <div>
              <div className="text-slate-400">正确率</div>
              <div className="text-lg font-bold text-emerald-600 tabular-nums mt-0.5">
                {stats.accuracy}%
              </div>
            </div>
            <div>
              <div className="text-slate-400">已做题</div>
              <div className="text-sm font-semibold text-slate-800 tabular-nums">
                {stats.answered_questions}
              </div>
            </div>
            <div>
              <div className="text-slate-400">待订正</div>
              <div className="text-sm font-semibold text-rose-600 tabular-nums">
                {stats.wrong_questions}
              </div>
            </div>
          </div>
        )}
      </aside>

      {/* Main Content */}
      <main className="min-w-0 flex-1 p-4 md:p-6 overflow-y-auto">
        {(tab === 'practice' || tab === 'wrong' || tab === 'key') && (
          <PracticeView
            banks={banks}
            initialWrongOnly={tab === 'wrong'}
            initialKeyOnly={tab === 'key'}
            initialQuestionId={jumpQuestionId}
            onStatsChange={refreshMeta}
            onNeedSettings={() => setTab('settings')}
          />
        )}
        {tab === 'import' && (
          <ImportView
            banks={banks}
            onImported={() => {
              refreshMeta()
            }}
            onNeedSettings={() => setTab('settings')}
          />
        )}
        {tab === 'banks' && (
          <BankView
            banks={banks}
            onChanged={refreshMeta}
            onPracticeQuestion={(id) => {
              setJumpQuestionId(id)
              setTab('practice')
            }}
          />
        )}
        {tab === 'settings' && <SettingsView onSaved={refreshMeta} />}
      </main>
    </div>
  )
}

export default App
