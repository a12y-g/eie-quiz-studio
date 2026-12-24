import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Circle,
  Download,
  Eraser,
  Grid,
  Maximize2,
  Minimize2,
  Minus,
  PenTool,
  Redo2,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react'

export type DrawTool = 'pen' | 'eraser' | 'line' | 'arrow' | 'rect' | 'circle'
export type CanvasBg = 'grid' | 'coord' | 'dots' | 'blank'

export interface DrawingCanvasHandle {
  exportPngDataUrl: () => string | null
  clear: () => void
  hasContent: () => boolean
}

interface Props {
  questionKey: string | number
  defaultBg?: CanvasBg
  height?: number
  onChangeDirty?: (hasInk: boolean) => void
  /** Content shown in the draggable floating panel while in fullscreen. */
  questionOverlay?: React.ReactNode
  onFullscreenChange?: (fullscreen: boolean) => void
}

const COLORS = [
  { name: '石墨黑', value: '#0F172A' },
  { name: '工程蓝', value: '#2563EB' },
  { name: '批注红', value: '#DC2626' },
  { name: '信号绿', value: '#059669' },
]

const CANVAS_W = 1400

export const DrawingCanvas = React.forwardRef<DrawingCanvasHandle, Props>(
  (
    {
      questionKey,
      defaultBg = 'grid',
      height = 430,
      onChangeDirty,
      questionOverlay,
      onFullscreenChange,
    },
    ref,
  ) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const previewCanvasRef = useRef<HTMLCanvasElement | null>(null)
    const containerRef = useRef<HTMLDivElement | null>(null)
    const rootRef = useRef<HTMLDivElement | null>(null)
    const fsAreaRef = useRef<HTMLDivElement | null>(null)
    const panelRef = useRef<HTMLDivElement | null>(null)
    const panelDragRef = useRef<{ offsetX: number; offsetY: number } | null>(null)

    const [tool, setTool] = useState<DrawTool>('pen')
    const [color, setColor] = useState('#0F172A')
    const [brushSize, setBrushSize] = useState(3)
    const [bg, setBg] = useState<CanvasBg>(defaultBg)
    const [pressureOn, setPressureOn] = useState(true)
    const [canUndo, setCanUndo] = useState(false)
    const [canRedo, setCanRedo] = useState(false)
    const [lastPointerType, setLastPointerType] = useState<string>('待输入')
    const [isFullscreen, setIsFullscreen] = useState(false)
    const [fsSize, setFsSize] = useState<{ width: number; height: number } | null>(null)
    const [panelPos, setPanelPos] = useState<{ x: number; y: number }>({ x: 16, y: 72 })
    const [panelCollapsed, setPanelCollapsed] = useState(false)

    const drawingRef = useRef(false)
    const startPtRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
    const lastPtRef = useRef<{ x: number; y: number; pressure: number }>({ x: 0, y: 0, pressure: 0.5 })
    const hasInkRef = useRef(false)
    const historyRef = useRef<ImageData[]>([])
    const redoRef = useRef<ImageData[]>([])

    const logicalHeight = Math.round((height / 760) * CANVAS_W)

    // Save current bitmap to undo stack
    const pushHistory = useCallback(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const snap = ctx.getImageData(0, 0, canvas.width, canvas.height)
      historyRef.current.push(snap)
      if (historyRef.current.length > 40) {
        historyRef.current.shift()
      }
      redoRef.current = []
      setCanUndo(historyRef.current.length > 1)
      setCanRedo(false)
    }, [])

    const resetCanvas = useCallback(() => {
      const canvas = canvasRef.current
      const pCanvas = previewCanvasRef.current
      if (canvas) {
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height)
          const blank = ctx.getImageData(0, 0, canvas.width, canvas.height)
          historyRef.current = [blank]
          redoRef.current = []
          setCanUndo(false)
          setCanRedo(false)
        }
      }
      if (pCanvas) {
        const pctx = pCanvas.getContext('2d')
        pctx?.clearRect(0, 0, pCanvas.width, pCanvas.height)
      }
      hasInkRef.current = false
      onChangeDirty?.(false)
    }, [onChangeDirty])

    // Reset when question changes
    useEffect(() => {
      setBg(defaultBg)
      resetCanvas()
    }, [questionKey, defaultBg, resetCanvas])

    const enterFullscreen = useCallback(() => {
      setIsFullscreen(true)
      setPanelPos({ x: 16, y: 72 })
      setPanelCollapsed(false)
      const el = rootRef.current
      if (el && !document.fullscreenElement && el.requestFullscreen) {
        try {
          const result = el.requestFullscreen()
          if (result && typeof result.catch === 'function') {
            result.catch(() => {
              // Keep the fixed-position overlay as a fallback.
            })
          }
        } catch {
          // Browser may block native fullscreen; the CSS overlay still works.
        }
      }
    }, [])

    const exitFullscreen = useCallback(() => {
      if (document.fullscreenElement) {
        try {
          const result = document.exitFullscreen()
          if (result && typeof result.catch === 'function') {
            result.catch(() => {})
          }
        } catch {
          // ignore
        }
      }
      setIsFullscreen(false)
    }, [])

    const toggleFullscreen = useCallback(() => {
      if (isFullscreen) exitFullscreen()
      else enterFullscreen()
    }, [isFullscreen, enterFullscreen, exitFullscreen])

    useEffect(() => {
      onFullscreenChange?.(isFullscreen)
    }, [isFullscreen, onFullscreenChange])

    useEffect(
      () => () => {
        onFullscreenChange?.(false)
      },
      [onFullscreenChange],
    )

    useEffect(() => {
      const el = rootRef.current
      return () => {
        if (el && document.fullscreenElement === el) {
          document.exitFullscreen().catch(() => {})
        }
      }
    }, [])

    useEffect(() => {
      const onFsChange = () => {
        // Native fullscreen was exited by the browser (e.g. Escape).
        if (!document.fullscreenElement && isFullscreen) {
          setIsFullscreen(false)
        }
      }
      document.addEventListener('fullscreenchange', onFsChange)
      return () => document.removeEventListener('fullscreenchange', onFsChange)
    }, [isFullscreen])

    useEffect(() => {
      if (!isFullscreen) return
      const previous = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      return () => {
        document.body.style.overflow = previous
      }
    }, [isFullscreen])

    // Fit the existing bitmap into the viewport without distorting its aspect
    // ratio.  The canvas keeps its bitmap and undo history; only its CSS box
    // grows to fill the fullscreen area.
    useEffect(() => {
      if (!isFullscreen) return
      const recalc = () => {
        const el = fsAreaRef.current
        if (!el) return
        const availW = Math.max(1, el.clientWidth - 24)
        const availH = Math.max(1, el.clientHeight - 24)
        const aspect = CANVAS_W / Math.max(1, logicalHeight)
        let w = availW
        let h = w / aspect
        if (h > availH) {
          h = availH
          w = h * aspect
        }
        setFsSize({
          width: Math.max(1, Math.round(w)),
          height: Math.max(1, Math.round(h)),
        })
      }
      recalc()
      window.addEventListener('resize', recalc)
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(recalc) : null
      if (observer && fsAreaRef.current) observer.observe(fsAreaRef.current)
      return () => {
        window.removeEventListener('resize', recalc)
        observer?.disconnect()
      }
    }, [isFullscreen, logicalHeight])

    // Keep the floating question panel inside the viewport after resize or
    // collapse/expand.
    useEffect(() => {
      if (!isFullscreen) return
      const id = window.requestAnimationFrame(() => {
        const root = rootRef.current
        const panel = panelRef.current
        if (!root || !panel) return
        const rootRect = root.getBoundingClientRect()
        const panelRect = panel.getBoundingClientRect()
        setPanelPos((prev) => {
          const x = Math.max(
            8,
            Math.min(prev.x, Math.max(8, rootRect.width - panelRect.width - 8)),
          )
          const y = Math.max(
            8,
            Math.min(prev.y, Math.max(8, rootRect.height - panelRect.height - 8)),
          )
          return x === prev.x && y === prev.y ? prev : { x, y }
        })
      })
      return () => window.cancelAnimationFrame(id)
    }, [isFullscreen, panelCollapsed, fsSize])

    const onPanelPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest?.('button')) return
      const panel = panelRef.current
      if (!panel) return
      const rect = panel.getBoundingClientRect()
      panelDragRef.current = {
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
      }
      e.preventDefault()
      e.stopPropagation()
      e.currentTarget.setPointerCapture(e.pointerId)
    }

    const onPanelPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = panelDragRef.current
      if (!drag) return
      const root = rootRef.current
      const panel = panelRef.current
      if (!root || !panel) return
      const rootRect = root.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      const maxX = Math.max(8, rootRect.width - panelRect.width - 8)
      const maxY = Math.max(8, rootRect.height - panelRect.height - 8)
      const x = Math.max(
        8,
        Math.min(e.clientX - rootRect.left - drag.offsetX, maxX),
      )
      const y = Math.max(
        8,
        Math.min(e.clientY - rootRect.top - drag.offsetY, maxY),
      )
      setPanelPos({ x: Math.round(x), y: Math.round(y) })
    }

    const onPanelPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      panelDragRef.current = null
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        // ignore
      }
    }

    const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement> | PointerEvent) => {
      const canvas = canvasRef.current!
      const rect = canvas.getBoundingClientRect()
      const scaleX = canvas.width / rect.width
      const scaleY = canvas.height / rect.height
      return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top) * scaleY,
        pressure: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5,
      }
    }

    const drawShape = (
      ctx: CanvasRenderingContext2D,
      shape: DrawTool,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      strokeColor: string,
      width: number,
    ) => {
      ctx.save()
      ctx.strokeStyle = strokeColor
      ctx.fillStyle = strokeColor
      ctx.lineWidth = width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      if (shape === 'line' || shape === 'arrow') {
        ctx.beginPath()
        ctx.moveTo(x1, y1)
        ctx.lineTo(x2, y2)
        ctx.stroke()

        if (shape === 'arrow') {
          const angle = Math.atan2(y2 - y1, x2 - x1)
          const headLen = Math.max(14, width * 4.2)
          ctx.beginPath()
          ctx.moveTo(x2, y2)
          ctx.lineTo(
            x2 - headLen * Math.cos(angle - Math.PI / 6),
            y2 - headLen * Math.sin(angle - Math.PI / 6),
          )
          ctx.moveTo(x2, y2)
          ctx.lineTo(
            x2 - headLen * Math.cos(angle + Math.PI / 6),
            y2 - headLen * Math.sin(angle + Math.PI / 6),
          )
          ctx.stroke()
        }
      } else if (shape === 'rect') {
        ctx.beginPath()
        ctx.strokeRect(x1, y1, x2 - x1, y2 - y1)
      } else if (shape === 'circle') {
        const rx = Math.abs(x2 - x1) / 2
        const ry = Math.abs(y2 - y1) / 2
        const cx = (x1 + x2) / 2
        const cy = (y1 + y2) / 2
        ctx.beginPath()
        ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.restore()
    }

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      e.preventDefault()
      const canvas = canvasRef.current
      if (!canvas) return
      canvas.setPointerCapture(e.pointerId)

      // Detect stylus eraser end automatically (Wacom/XP-Pen/Huion barrel button=32 or buttons=32)
      const isStylusEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) === 32)
      const activeTool: DrawTool = isStylusEraser ? 'eraser' : tool

      setLastPointerType(
        e.pointerType === 'pen'
          ? `数位笔压感 ${Math.round((e.pressure || 0.5) * 100)}%`
          : e.pointerType === 'touch'
          ? '触控'
          : '鼠标',
      )

      const pt = getCanvasPoint(e)
      drawingRef.current = true
      startPtRef.current = { x: pt.x, y: pt.y }
      lastPtRef.current = pt

      if (activeTool === 'pen' || activeTool === 'eraser') {
        const ctx = canvas.getContext('2d')!
        ctx.save()
        ctx.globalCompositeOperation = activeTool === 'eraser' ? 'destination-out' : 'source-over'
        ctx.fillStyle = color
        const w =
          activeTool === 'eraser'
            ? brushSize * 7
            : pressureOn && e.pointerType === 'pen'
            ? Math.max(1.2, brushSize * (0.45 + pt.pressure * 1.45))
            : brushSize * 1.15
        ctx.beginPath()
        ctx.arc(pt.x, pt.y, w / 2, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
        if (activeTool === 'pen') {
          hasInkRef.current = true
          onChangeDirty?.(true)
        }
      }
    }

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!drawingRef.current) return
      e.preventDefault()

      const canvas = canvasRef.current
      const pCanvas = previewCanvasRef.current
      if (!canvas || !pCanvas) return

      const isStylusEraser = e.pointerType === 'pen' && (e.buttons & 32) === 32
      const activeTool: DrawTool = isStylusEraser ? 'eraser' : tool

      if (activeTool === 'pen' || activeTool === 'eraser') {
        const ctx = canvas.getContext('2d')!
        // Use coalesced events for buttery-smooth high-Hz tablet strokes
        const nativeEvt = e.nativeEvent as PointerEvent & {
          getCoalescedEvents?: () => PointerEvent[]
        }
        const events = nativeEvt.getCoalescedEvents?.() ?? [nativeEvt]

        ctx.save()
        ctx.globalCompositeOperation = activeTool === 'eraser' ? 'destination-out' : 'source-over'
        ctx.strokeStyle = color
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'

        for (const ev of events) {
          const pt = getCanvasPoint(ev)
          const prev = lastPtRef.current
          const avgP = (prev.pressure + pt.pressure) / 2
          const w =
            activeTool === 'eraser'
              ? brushSize * 7
              : pressureOn && ev.pointerType === 'pen'
              ? Math.max(1.2, brushSize * (0.45 + avgP * 1.45))
              : brushSize * 1.15
          ctx.lineWidth = w
          ctx.beginPath()
          ctx.moveTo(prev.x, prev.y)
          ctx.lineTo(pt.x, pt.y)
          ctx.stroke()
          lastPtRef.current = pt
        }
        ctx.restore()

        if (e.pointerType === 'pen') {
          setLastPointerType(`数位笔压感 ${Math.round((e.pressure || 0.5) * 100)}%`)
        }
        if (activeTool === 'pen') {
          hasInkRef.current = true
          onChangeDirty?.(true)
        }
      } else {
        const pt = getCanvasPoint(e)
        const pctx = pCanvas.getContext('2d')!
        pctx.clearRect(0, 0, pCanvas.width, pCanvas.height)
        drawShape(
          pctx,
          activeTool,
          startPtRef.current.x,
          startPtRef.current.y,
          pt.x,
          pt.y,
          color,
          brushSize * 1.15,
        )
      }
    }

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!drawingRef.current) return
      drawingRef.current = false
      const canvas = canvasRef.current
      const pCanvas = previewCanvasRef.current
      if (!canvas || !pCanvas) return

      const isStylusEraser = e.pointerType === 'pen' && e.button === 5
      const activeTool: DrawTool = isStylusEraser ? 'eraser' : tool

      if (activeTool !== 'pen' && activeTool !== 'eraser') {
        const pt = getCanvasPoint(e)
        const ctx = canvas.getContext('2d')!
        drawShape(
          ctx,
          activeTool,
          startPtRef.current.x,
          startPtRef.current.y,
          pt.x,
          pt.y,
          color,
          brushSize * 1.15,
        )
        const pctx = pCanvas.getContext('2d')!
        pctx.clearRect(0, 0, pCanvas.width, pCanvas.height)
        hasInkRef.current = true
        onChangeDirty?.(true)
      }
      pushHistory()
    }

    const handleUndo = useCallback(() => {
      const canvas = canvasRef.current
      if (!canvas || historyRef.current.length <= 1) return
      const ctx = canvas.getContext('2d')!
      const current = historyRef.current.pop()!
      redoRef.current.push(current)
      const prev = historyRef.current[historyRef.current.length - 1]
      ctx.putImageData(prev, 0, 0)
      setCanUndo(historyRef.current.length > 1)
      setCanRedo(redoRef.current.length > 0)
      hasInkRef.current = historyRef.current.length > 1
      onChangeDirty?.(hasInkRef.current)
    }, [onChangeDirty])

    const handleRedo = useCallback(() => {
      const canvas = canvasRef.current
      if (!canvas || redoRef.current.length === 0) return
      const ctx = canvas.getContext('2d')!
      const next = redoRef.current.pop()!
      historyRef.current.push(next)
      ctx.putImageData(next, 0, 0)
      setCanUndo(historyRef.current.length > 1)
      setCanRedo(redoRef.current.length > 0)
      hasInkRef.current = true
      onChangeDirty?.(true)
    }, [onChangeDirty])

    // Keyboard shortcuts: Ctrl+Z / Ctrl+Y / E eraser / P pen
    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        const tag = (e.target as HTMLElement)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        if (e.key === 'Escape' && isFullscreen) {
          e.preventDefault()
          exitFullscreen()
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
          e.preventDefault()
          handleUndo()
        } else if (
          ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') ||
          ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z')
        ) {
          e.preventDefault()
          handleRedo()
        } else if (e.key.toLowerCase() === 'p') {
          setTool('pen')
        } else if (e.key.toLowerCase() === 'e') {
          setTool('eraser')
        }
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [handleUndo, handleRedo, isFullscreen, exitFullscreen])

    // Paint background grid onto an export canvas so AI reads waveforms/trees easily
    const renderBgOntoContext = useCallback(
      (ctx: CanvasRenderingContext2D, w: number, h: number) => {
        ctx.fillStyle = '#FFFFFF'
        ctx.fillRect(0, 0, w, h)
        if (bg === 'grid' || bg === 'coord') {
          ctx.strokeStyle = '#E8EEF5'
          ctx.lineWidth = 1
          const step = 40
          for (let x = step; x < w; x += step) {
            ctx.beginPath()
            ctx.moveTo(x, 0)
            ctx.lineTo(x, h)
            ctx.stroke()
          }
          for (let y = step; y < h; y += step) {
            ctx.beginPath()
            ctx.moveTo(0, y)
            ctx.lineTo(w, y)
            ctx.stroke()
          }
          if (bg === 'coord') {
            ctx.strokeStyle = '#94A3B8'
            ctx.lineWidth = 2
            ctx.beginPath()
            ctx.moveTo(60, h / 2)
            ctx.lineTo(w - 40, h / 2)
            ctx.moveTo(140, 30)
            ctx.lineTo(140, h - 30)
            ctx.stroke()
          }
        } else if (bg === 'dots') {
          ctx.fillStyle = '#CBD5E1'
          for (let x = 35; x < w; x += 40) {
            for (let y = 35; y < h; y += 40) {
              ctx.beginPath()
              ctx.arc(x, y, 1.8, 0, Math.PI * 2)
              ctx.fill()
            }
          }
        }
      },
      [bg],
    )

    const exportPngDataUrl = useCallback((): string | null => {
      const canvas = canvasRef.current
      if (!canvas || !hasInkRef.current) return null
      const out = document.createElement('canvas')
      out.width = canvas.width
      out.height = canvas.height
      const ctx = out.getContext('2d')!
      // White background (with very light grid only for coord mode) for cleanest AI vision OCR
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, out.width, out.height)
      if (bg === 'coord') {
        ctx.strokeStyle = '#CBD5E1'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(60, out.height / 2)
        ctx.lineTo(out.width - 40, out.height / 2)
        ctx.moveTo(140, 30)
        ctx.lineTo(140, out.height - 30)
        ctx.stroke()
      }
      ctx.drawImage(canvas, 0, 0)
      return out.toDataURL('image/png')
    }, [bg])

    useImperativeHandle(
      ref,
      () => ({
        exportPngDataUrl,
        clear: resetCanvas,
        hasContent: () => hasInkRef.current,
      }),
      [exportPngDataUrl, resetCanvas],
    )

    const handleDownload = () => {
      const canvas = canvasRef.current
      if (!canvas) return
      const out = document.createElement('canvas')
      out.width = canvas.width
      out.height = canvas.height
      const ctx = out.getContext('2d')!
      renderBgOntoContext(ctx, out.width, out.height)
      ctx.drawImage(canvas, 0, 0)
      const a = document.createElement('a')
      a.href = out.toDataURL('image/png')
      a.download = `作答画板_题目${questionKey}.png`
      a.click()
    }

    // CSS background preview
    const bgStyle: React.CSSProperties =
      bg === 'grid'
        ? {
            backgroundColor: '#FFFFFF',
            backgroundImage:
              'linear-gradient(to right, #eef2f6 1px, transparent 1px), linear-gradient(to bottom, #eef2f6 1px, transparent 1px)',
            backgroundSize: '28px 28px',
          }
        : bg === 'coord'
        ? {
            backgroundColor: '#FFFFFF',
            backgroundImage:
              'linear-gradient(to right, #eef2f6 1px, transparent 1px), linear-gradient(to bottom, #eef2f6 1px, transparent 1px)',
            backgroundSize: '28px 28px',
          }
        : bg === 'dots'
        ? {
            backgroundColor: '#FFFFFF',
            backgroundImage: 'radial-gradient(#cbd5e1 1.2px, transparent 1.2px)',
            backgroundSize: '24px 24px',
          }
        : { backgroundColor: '#FFFFFF' }

    const toolBtn = (id: DrawTool, label: string, Icon: React.FC<{ className?: string }>) => (
      <button
        type="button"
        onClick={() => setTool(id)}
        title={label}
        className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium transition ${
          tool === id
            ? 'bg-slate-900 text-white shadow-sm'
            : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
        }`}
      >
        <Icon className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">{label}</span>
      </button>
    )

    return (
      <div
        ref={rootRef}
        className={
          isFullscreen
            ? 'fixed inset-0 z-[100] flex flex-col bg-slate-900 overflow-hidden'
            : 'rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-sm'
        }
      >
        {/* Toolbar */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 bg-slate-50/80">
          <div className="flex flex-wrap items-center gap-1">
            {toolBtn('pen', '画笔', PenTool)}
            {toolBtn('eraser', '橡皮', Eraser)}
            <div className="w-px h-5 bg-slate-200 mx-1" />
            {toolBtn('line', '直线', Minus)}
            {toolBtn('arrow', '箭头', ArrowUpRight)}
            {toolBtn('rect', '方框', Square)}
            {toolBtn('circle', '圆形', Circle)}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Colors */}
            <div className="flex items-center gap-1">
              {COLORS.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  title={c.name}
                  onClick={() => {
                    setColor(c.value)
                    if (tool === 'eraser') setTool('pen')
                  }}
                  className={`w-5 h-5 rounded-full border-2 transition ${
                    color === c.value && tool !== 'eraser'
                      ? 'border-blue-500 scale-110'
                      : 'border-white shadow-sm'
                  }`}
                  style={{ backgroundColor: c.value }}
                />
              ))}
            </div>

            {/* Stroke width */}
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <input
                type="range"
                min={1}
                max={10}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="w-16 accent-slate-900"
                title={`笔锋粗细 ${brushSize}`}
              />
            </div>

            {/* Background selector */}
            <button
              type="button"
              onClick={() =>
                setBg((prev) =>
                  prev === 'grid' ? 'coord' : prev === 'coord' ? 'dots' : prev === 'dots' ? 'blank' : 'grid',
                )
              }
              title="切换底纹（方格 / 坐标轴 / 点阵 / 白纸）"
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs text-slate-600 hover:bg-slate-200/70"
            >
              <Grid className="w-3.5 h-3.5" />
              <span>
                {bg === 'grid' ? '方格' : bg === 'coord' ? '坐标轴' : bg === 'dots' ? '点阵' : '白纸'}
              </span>
            </button>

            <div className="w-px h-5 bg-slate-200" />

            <button
              type="button"
              onClick={handleUndo}
              disabled={!canUndo}
              title="撤销 (Ctrl+Z)"
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200/70 disabled:opacity-30"
            >
              <Undo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={!canRedo}
              title="重做 (Ctrl+Y)"
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200/70 disabled:opacity-30"
            >
              <Redo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleDownload}
              title="导出 PNG"
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200/70"
            >
              <Download className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={resetCanvas}
              title="清空画布"
              className="p-1.5 rounded-lg text-red-500 hover:bg-red-50"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={toggleFullscreen}
              title={isFullscreen ? '退出全屏 (Esc)' : '全屏画板'}
              className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium transition ${
                isFullscreen
                  ? 'bg-amber-100 text-amber-800 hover:bg-amber-200'
                  : 'bg-slate-900 text-white hover:bg-slate-800 shadow-sm'
              }`}
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
              <span>{isFullscreen ? '退出全屏' : '全屏画板'}</span>
            </button>
          </div>
        </div>

        {/* Drawing Area */}
        <div
          ref={fsAreaRef}
          className={
            isFullscreen
              ? 'relative flex-1 min-h-0 w-full flex items-center justify-center bg-slate-900 p-3 canvas-touch-lock'
              : 'relative w-full canvas-touch-lock'
          }
          style={isFullscreen ? undefined : { height }}
        >
          <div
            ref={containerRef}
            className={`relative overflow-hidden canvas-touch-lock ${
              isFullscreen ? 'shrink-0 rounded-lg shadow-2xl' : 'w-full h-full'
            }`}
            style={
              isFullscreen
                ? {
                    ...bgStyle,
                    width: fsSize?.width ?? '100%',
                    height: fsSize?.height ?? '100%',
                  }
                : bgStyle
            }
          >
            {bg === 'coord' && (
              <svg
                className="absolute inset-0 w-full h-full pointer-events-none"
                viewBox={`0 0 ${CANVAS_W} ${logicalHeight}`}
                preserveAspectRatio="none"
              >
                <line x1="60" y1={logicalHeight / 2} x2={CANVAS_W - 40} y2={logicalHeight / 2} stroke="#94a3b8" strokeWidth="2.5" />
                <line x1="140" y1="26" x2="140" y2={logicalHeight - 26} stroke="#94a3b8" strokeWidth="2.5" />
              </svg>
            )}
            <canvas
              ref={canvasRef}
              width={CANVAS_W}
              height={logicalHeight}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className="absolute inset-0 w-full h-full cursor-crosshair canvas-touch-lock"
            />
            <canvas
              ref={previewCanvasRef}
              width={CANVAS_W}
              height={logicalHeight}
              className="absolute inset-0 w-full h-full pointer-events-none"
            />
          </div>
        </div>

        {/* Floating question panel shown only in fullscreen */}
        {isFullscreen && questionOverlay && (
          <div
            ref={panelRef}
            className="absolute z-30 rounded-xl border border-slate-300 bg-white/95 shadow-2xl backdrop-blur"
            style={{
              left: panelPos.x,
              top: panelPos.y,
              width: 'min(520px, calc(100vw - 32px))',
            }}
          >
            <div
              className={`canvas-touch-lock flex items-center justify-between gap-2 px-3 py-2 bg-slate-100 rounded-t-xl cursor-move select-none ${
                panelCollapsed ? '' : 'border-b border-slate-200'
              }`}
              onPointerDown={onPanelPointerDown}
              onPointerMove={onPanelPointerMove}
              onPointerUp={onPanelPointerUp}
              onPointerCancel={onPanelPointerUp}
              title="按住这里拖动题目面板"
            >
              <span className="text-xs font-semibold text-slate-700">
                题目（拖动可移动）
              </span>
              <button
                type="button"
                onClick={() => setPanelCollapsed((v) => !v)}
                title={panelCollapsed ? '展开题目' : '收起题目'}
                className="p-1 rounded-md text-slate-500 hover:bg-slate-200 hover:text-slate-800"
              >
                {panelCollapsed ? (
                  <ChevronDown className="w-4 h-4" />
                ) : (
                  <ChevronUp className="w-4 h-4" />
                )}
              </button>
            </div>
            {!panelCollapsed && (
              <div
                className="overflow-y-auto overscroll-contain p-3"
                style={{ maxHeight: 'min(45vh, 420px)' }}
              >
                {questionOverlay}
              </div>
            )}
          </div>
        )}

        {/* Status Footer */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-1.5 bg-slate-50 border-t border-slate-200 text-[11px] text-slate-500">
          <div className="flex items-center gap-3">
            <span>输入状态：{lastPointerType}</span>
            <label className="inline-flex items-center gap-1 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={pressureOn}
                onChange={(e) => setPressureOn(e.target.checked)}
                className="accent-slate-900"
              />
              数位板压感笔锋
            </label>
          </div>
          <span>
            {isFullscreen
              ? '提示：Esc 退出全屏 · 拖动题目面板可移动 · 快捷键 P 画笔 / E 橡皮 / Ctrl+Z 撤销'
              : '提示：快捷键 P 画笔 / E 橡皮 / Ctrl+Z 撤销 · 画树和波形推荐用直线/箭头/圆形工具'}
          </span>
        </div>
      </div>
    )
  },
)

DrawingCanvas.displayName = 'DrawingCanvas'
