import React, { useMemo } from 'react'
import katex from 'katex'

interface Props {
  content: string
  className?: string
}

/**
 * Lightweight, XSS-safe Markdown + KaTeX renderer.
 * Supports:
 * - Fenced code blocks ```lang ... ```
 * - Display math $$...$$
 * - Inline math $...$
 * - Inline code `...`
 * - Bold **...**
 * - Line breaks
 */
export const MarkdownMath: React.FC<Props> = ({ content, className = '' }) => {
  const blocks = useMemo(() => parseBlocks(content || ''), [content])

  return (
    <div className={`leading-relaxed break-words ${className}`}>
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return (
            <div key={idx} className="my-3 rounded-xl overflow-hidden border border-slate-200 bg-slate-900">
              {block.lang && (
                <div className="px-3 py-1 text-[11px] font-mono uppercase tracking-wider text-slate-400 bg-slate-800/80 border-b border-slate-700/80">
                  {block.lang}
                </div>
              )}
              <pre className="p-3.5 text-sm font-mono text-slate-100 overflow-x-auto leading-6">
                <code>{block.value}</code>
              </pre>
            </div>
          )
        }
        if (block.type === 'display-math') {
          const html = renderKatex(block.value, true)
          return (
            <div
              key={idx}
              className="my-2 overflow-x-auto"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )
        }
        return (
          <div key={idx} className="whitespace-pre-wrap">
            {renderInline(block.value, idx)}
          </div>
        )
      })}
    </div>
  )
}

type Block =
  | { type: 'text'; value: string }
  | { type: 'code'; lang: string; value: string }
  | { type: 'display-math'; value: string }

function parseBlocks(input: string): Block[] {
  const blocks: Block[] = []
  const regex = /```(\w*)\n?([\s\S]*?)```|\$\$([\s\S]*?)\$\$/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = regex.exec(input)) !== null) {
    if (match.index > lastIndex) {
      blocks.push({ type: 'text', value: input.slice(lastIndex, match.index) })
    }
    if (match[3] !== undefined) {
      blocks.push({ type: 'display-math', value: match[3].trim() })
    } else {
      blocks.push({
        type: 'code',
        lang: (match[1] || '').trim(),
        value: (match[2] || '').replace(/\n$/, ''),
      })
    }
    lastIndex = regex.lastIndex
  }
  if (lastIndex < input.length) {
    blocks.push({ type: 'text', value: input.slice(lastIndex) })
  }
  return blocks
}

function renderKatex(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
    })
  } catch {
    return expr
  }
}

function renderInline(text: string, blockIdx: number): React.ReactNode[] {
  const parts: React.ReactNode[] = []
  const regex = /(\$[^$\n]+\$|`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let k = 0

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('$') && token.endsWith('$')) {
      const expr = token.slice(1, -1)
      parts.push(
        <span
          key={`${blockIdx}-m-${k++}`}
          dangerouslySetInnerHTML={{ __html: renderKatex(expr, false) }}
        />,
      )
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`${blockIdx}-c-${k++}`}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-slate-100 border border-slate-200 text-[0.9em] font-mono text-slate-800"
        >
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`${blockIdx}-b-${k++}`} className="font-semibold text-slate-900">
          {token.slice(2, -2)}
        </strong>,
      )
    }
    lastIndex = regex.lastIndex
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }
  return parts
}
