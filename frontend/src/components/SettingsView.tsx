import React, { useEffect, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Zap,
} from 'lucide-react'
import { api } from '../api'
import type { AppSettings } from '../types'

const BAILIAN_URLS = [
  {
    label: '公共兼容接口（推荐）',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    label: '新加坡 / 国际站',
    url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  },
]

const VL_PRESETS = ['qwen3-vl-flash', 'qwen3.8-omni-flash', 'qwen3-vl-plus', 'qwen-vl-max']
const TEXT_PRESETS = ['deepseek-v4.1-flash', 'qwen3.8-flash', 'qwen-plus', 'qwen-max']

export const SettingsView: React.FC<{ onSaved?: () => void }> = ({ onSaved }) => {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [remoteModels, setRemoteModels] = useState<string[]>([])
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  useEffect(() => {
    api
      .getSettings()
      .then((s) => setSettings(s))
      .catch((e) => setMsg({ type: 'err', text: String(e.message || e) }))
  }, [])

  if (!settings) {
    return (
      <div className="p-10 flex items-center gap-2 text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin" /> 正在读取本地配置...
      </div>
    )
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setMsg(null)
    try {
      const payload: Partial<AppSettings> & { api_key?: string } = {
        base_url: settings.base_url.trim(),
        import_model: settings.import_model.trim(),
        grading_model: settings.grading_model.trim(),
        text_model: settings.text_model.trim(),
        timeout_seconds: Number(settings.timeout_seconds) || 90,
        max_image_size: Number(settings.max_image_size) || 1200,
        fast_mode: Boolean(settings.fast_mode),
        image_format: settings.image_format,
      }
      if (apiKeyInput.trim()) {
        payload.api_key = apiKeyInput.trim()
      }
      const updated = await api.saveSettings(payload)
      setSettings(updated)
      setApiKeyInput('')
      setMsg({ type: 'ok', text: '配置已安全保存至本地 SQLite 数据库（前端不保留明文 Key）。' })
      onSaved?.()
    } catch (err: any) {
      setMsg({ type: 'err', text: err.message || '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleFetchModels = async () => {
    setFetchingModels(true)
    setMsg(null)
    try {
      if (apiKeyInput.trim()) {
        await api.saveSettings({
          base_url: settings.base_url.trim(),
          api_key: apiKeyInput.trim(),
        })
        const updated = await api.getSettings()
        setSettings(updated)
        setApiKeyInput('')
      }
      const res = await api.fetchModels()
      setRemoteModels(res.models)
      setMsg({
        type: 'ok',
        text: `已从百炼接口拉取 ${res.count} 个可用模型！输入框下方现在可以直接搜索和选择。`,
      })
    } catch (err: any) {
      setMsg({ type: 'err', text: err.message || '拉取模型列表失败' })
    } finally {
      setFetchingModels(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setMsg(null)
    try {
      if (apiKeyInput.trim()) {
        await api.saveSettings({
          base_url: settings.base_url.trim(),
          api_key: apiKeyInput.trim(),
          grading_model: settings.grading_model.trim(),
        })
        const updated = await api.getSettings()
        setSettings(updated)
        setApiKeyInput('')
      }
      const res = await api.testSettings(settings.grading_model)
      setMsg({
        type: 'ok',
        text: `连接成功！模型：${res.model}，回复：「${res.reply}」`,
      })
    } catch (err: any) {
      setMsg({ type: 'err', text: err.message || '连接测试失败' })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">阿里云百炼 API 设置</h1>
        <p className="mt-1 text-sm text-slate-500">
          支持自选任意文本/视觉模型、一键拉取账号可用模型列表，并可开启极速模式（关闭深度思考 + JPEG 压缩）大幅加快判卷速度。
        </p>
      </div>

      <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 flex items-start gap-3">
        <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
        <div className="text-sm text-emerald-900 leading-relaxed">
          <div className="font-semibold">本地安全说明</div>
          <div className="text-emerald-800/90 mt-0.5">
            你的 API Key 仅存储在本地 <code className="px-1 py-0.5 rounded bg-emerald-100 font-mono text-xs">backend/data/quiz_studio.db</code> 中，接口返回前端时仅展示脱敏掩码；也支持通过系统环境变量 <code className="px-1 py-0.5 rounded bg-emerald-100 font-mono text-xs">DASHSCOPE_API_KEY</code> 注入。
          </div>
        </div>
      </div>

      {msg && (
        <div
          className={`rounded-xl border p-3.5 text-sm flex items-start gap-2.5 ${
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

      {/* Datalist for fetched remote models */}
      <datalist id="bailian-models-list">
        {Array.from(new Set([...remoteModels, ...VL_PRESETS, ...TEXT_PRESETS])).map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>

      <form onSubmit={handleSave} className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-sm">
        {/* Base URL */}
        <div>
          <label className="block text-sm font-medium text-slate-800 mb-1.5">
            Base URL（OpenAI 兼容端点）
          </label>
          <input
            type="text"
            value={settings.base_url}
            onChange={(e) => setSettings({ ...settings, base_url: e.target.value })}
            placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
          />
          <div className="mt-2 flex flex-wrap gap-2">
            {BAILIAN_URLS.map((u) => (
              <button
                key={u.url}
                type="button"
                onClick={() => setSettings({ ...settings, base_url: u.url })}
                className="text-xs px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 transition"
              >
                {u.label}
              </button>
            ))}
          </div>
        </div>

        {/* API Key */}
        <div>
          <label className="block text-sm font-medium text-slate-800 mb-1.5 flex items-center gap-1.5">
            <KeyRound className="w-4 h-4 text-slate-500" />
            阿里云百炼 API Key
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                settings.has_api_key
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-amber-50 text-amber-700 border border-amber-200'
              }`}
            >
              {settings.has_api_key ? `已配置：${settings.api_key_masked}` : '尚未配置'}
            </span>

            <button
              type="button"
              onClick={handleFetchModels}
              disabled={fetchingModels}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-medium transition disabled:opacity-60"
            >
              {fetchingModels ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              从百炼拉取可用模型 ({remoteModels.length})
            </button>
          </div>
          <input
            type="password"
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder={settings.has_api_key ? '留空表示保持现有密钥不变，输入新密钥可覆盖' : '请输入 sk-...'}
            autoComplete="off"
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
          />
        </div>

        <hr className="border-slate-100" />

        {/* Models */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <label className="block text-sm font-medium text-slate-800 mb-1.5">
              题库导入视觉模型（PDF 切题 / 裁图）
            </label>
            <input
              type="text"
              list="bailian-models-list"
              value={settings.import_model}
              onChange={(e) => setSettings({ ...settings, import_model: e.target.value })}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {VL_PRESETS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setSettings({ ...settings, import_model: m })}
                  className={`text-[11px] px-2 py-0.5 rounded-md border ${
                    settings.import_model === m
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-800 mb-1.5">
              判卷视觉模型（手写 / 画图题）
            </label>
            <input
              type="text"
              list="bailian-models-list"
              value={settings.grading_model}
              onChange={(e) => setSettings({ ...settings, grading_model: e.target.value })}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {VL_PRESETS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setSettings({ ...settings, grading_model: m })}
                  className={`text-[11px] px-2 py-0.5 rounded-md border ${
                    settings.grading_model === m
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-800 mb-1.5">
            纯文本模型（生成答案 / DOCX 文本解析）
          </label>
          <input
            type="text"
            list="bailian-models-list"
            value={settings.text_model}
            onChange={(e) => setSettings({ ...settings, text_model: e.target.value })}
            placeholder="例如 deepseek-v4.1-flash-1214"
            className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
          />
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {TEXT_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setSettings({ ...settings, text_model: m })}
                className={`text-[11px] px-2 py-0.5 rounded-md border ${
                  settings.text_model === m
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {m}
              </button>
            ))}
          </div>
          <p className="mt-1 text-[11px] text-slate-400">
            如账号中精确型号含日期后缀（例如 <code>deepseek-v4.1-flash-1214</code>），直接输入或点上方「拉取可用模型」选中即可。
          </p>
        </div>

        <hr className="border-slate-100" />

        {/* Speed optimization */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
          <div className="min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
            <label className="flex items-start gap-2.5 cursor-pointer select-none min-w-0">
              <input
                type="checkbox"
                checked={settings.fast_mode}
                onChange={(e) => setSettings({ ...settings, fast_mode: e.target.checked })}
                className="mt-0.5 shrink-0 accent-blue-600"
              />
              <div className="min-w-0 break-words">
                <div className="text-sm font-medium text-slate-800 flex items-center gap-1">
                  <Zap className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span>极速判卷模式</span>
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
                  尝试关闭深度思考（enable_thinking），显著缩短等待时间
                </div>
              </div>
            </label>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-800 mb-1.5">
              图片上传格式
            </label>
            <select
              value={settings.image_format}
              onChange={(e) =>
                setSettings({ ...settings, image_format: e.target.value as 'jpeg' | 'png' })
              }
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm bg-white"
            >
              <option value="jpeg">JPEG 压缩（推荐，更快省流量）</option>
              <option value="png">PNG 无损（细小下标更锐利）</option>
            </select>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-800 mb-1.5">
              图片最大边长 (px)
            </label>
            <input
              type="number"
              min={800}
              max={2400}
              step={100}
              value={settings.max_image_size}
              onChange={(e) => setSettings({ ...settings, max_image_size: Number(e.target.value) })}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
            <div className="mt-1.5 flex gap-1.5">
              {[
                { label: '极速 1024', val: 1024 },
                { label: '均衡 1200', val: 1200 },
                { label: '高清 1600', val: 1600 },
              ].map((p) => (
                <button
                  key={p.val}
                  type="button"
                  onClick={() => setSettings({ ...settings, max_image_size: p.val })}
                  className="text-[11px] px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="pt-2 flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium transition disabled:opacity-60 flex items-center gap-2"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            保存配置
          </button>

          <button
            type="button"
            onClick={handleTest}
            disabled={testing}
            className="px-4 py-2.5 rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-800 text-sm font-medium transition disabled:opacity-60 flex items-center gap-2"
          >
            {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4 text-amber-500" />}
            测试当前判卷模型
          </button>
        </div>
      </form>
    </div>
  )
}
