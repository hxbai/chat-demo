import { useId, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { UserMessage } from '../../services/chat/types.js'
import { useDismiss } from '../base/anchored.js'
import { IconChevronDownOutline14, IconSearchOutline16 } from '../base/icons.js'
import styles from './QuestionNav.module.css'

/** 目录只使用正在显示的分支。筛选后仍保留原始提问序号。 */
export const QuestionNav = ({
  questions,
  onJump,
}: {
  questions: UserMessage[]
  onJump: (id: string | null) => void
}) => {
  const t = useTranslate()
  const mobile = useIsMobile()
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const close = () => {
    setOpen(false)
    setFilter('')
    trigger.current?.focus({ preventScroll: true })
  }
  useDismiss(open, [root], close, { captureEscape: true })
  if (questions.length < 2) {
    return null
  }

  const jump = (questionId: string | null) => {
    close()
    onJump(questionId)
  }
  const term = filter.trim().toLowerCase()
  const items = open
    ? questions.flatMap((question, index) => {
        const text = question.content.trim() || question.files[0]?.name || '…'
        return !term || text.toLowerCase().includes(term)
          ? [{ id: question.id, number: index + 1, text }]
          : []
      })
    : []

  return (
    <div ref={root} className={styles.root}>
      <button
        ref={trigger}
        type="button"
        className={styles.trigger}
        aria-label={t('questionList')}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path
            d="M6 4h10M6 9h10M6 14h10"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M2.5 4h.1M2.5 9h.1M2.5 14h.1"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
        {!mobile && t('questionList')}
        <span className={styles.count}>{questions.length}</span>
      </button>
      {open && (
        <nav id={id} className={styles.panel} aria-label={t('questionList')}>
          <label className={styles.filter}>
            <IconSearchOutline16 />
            <input
              type="search"
              autoFocus={!mobile}
              aria-label={t('filterQuestions')}
              placeholder={t('filterQuestions')}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && items.length) {
                  event.preventDefault()
                  jump(items[0].id)
                }
              }}
            />
          </label>
          <div className={styles.list}>
            {items.length === 0 && <div className={styles.empty}>{t('noQuestionsFound')}</div>}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.item}
                onClick={() => jump(item.id)}
              >
                <span className={styles.number}>{item.number}</span>
                <span className={styles.preview} dir="auto">
                  {item.text}
                </span>
              </button>
            ))}
          </div>
          <button type="button" className={styles.latest} onClick={() => jump(null)}>
            <IconChevronDownOutline14 />
            {t('backToLatest')}
          </button>
        </nav>
      )}
    </div>
  )
}
