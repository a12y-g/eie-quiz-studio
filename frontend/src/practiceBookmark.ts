export type PracticeSort = 'default' | 'wrong_desc'

export interface PracticeBookmark {
  questionId: number
  bankId: string
  subject: string
  qtype: string
  sortBy: PracticeSort
  wrongOnly: boolean
  unansweredOnly: boolean
  reviewOnly: boolean
  keyOnly: boolean
  savedAt: number
}

const BOOKMARK_KEY = 'eie-quiz:practice-bookmark:v1'

export function readPracticeBookmark(): PracticeBookmark | null {
  try {
    const raw = window.localStorage.getItem(BOOKMARK_KEY)
    if (!raw) return null
    const data = JSON.parse(raw) as Partial<PracticeBookmark>
    const questionId = Number(data.questionId)
    if (!Number.isInteger(questionId) || questionId <= 0) return null
    const unansweredOnly = Boolean(data.unansweredOnly)
    return {
      questionId,
      bankId: typeof data.bankId === 'string' ? data.bankId : 'all',
      subject: typeof data.subject === 'string' ? data.subject : '全部',
      qtype: typeof data.qtype === 'string' ? data.qtype : 'all',
      sortBy: data.sortBy === 'wrong_desc' ? 'wrong_desc' : 'default',
      // "未做" and "错题" are mutually exclusive progress filters.
      wrongOnly: unansweredOnly ? false : Boolean(data.wrongOnly),
      unansweredOnly,
      reviewOnly: Boolean(data.reviewOnly),
      keyOnly: Boolean(data.keyOnly),
      savedAt: Number(data.savedAt) || Date.now(),
    }
  } catch {
    return null
  }
}

export function writePracticeBookmark(bookmark: Omit<PracticeBookmark, 'savedAt'>): void {
  try {
    const payload: PracticeBookmark = { ...bookmark, savedAt: Date.now() }
    window.localStorage.setItem(BOOKMARK_KEY, JSON.stringify(payload))
  } catch {
    // Private mode / storage quota failures should never break practice.
  }
}
