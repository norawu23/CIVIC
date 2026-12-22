// src/data-layer/guest-rules.test.js
//
// Chunk: C2. Covers spec §8 "guest replay" / "guest OB XP" / "guest values"
// buckets: literal XP assertions, idempotent replay (no double-award, no
// envelope overwrite), and derived (never stored) OB xpEarned.

import { describe, it, expect } from 'vitest'
import {
  completeFlashcards,
  completeQuiz,
  completeOpinionBuilder,
  deriveObXp,
  XP_AWARDS,
} from './guest-rules.js'
import { TOPICS } from '../data/topics.js'
import { TOPIC_UNLOCK_ORDER } from '../data/registry.js'

function freshState() {
  return { total_xp: 0, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false }
}

describe('guest-rules — literal xp_awards values (spec §6.4/§8)', () => {
  it('flashcards awards exactly 50', () => {
    const { xpAwarded } = completeFlashcards(freshState(), 'immigration')
    expect(xpAwarded).toBe(50)
    expect(XP_AWARDS.flashcards).toBe(50)
  })

  it('a non-perfect quiz awards exactly 50 (no bonus)', () => {
    const questions = TOPICS.immigration.levels.level1.quiz
    const answers = questions.map((q) => (q.correctIndex === 0 ? 1 : 0)) // guarantee some wrong
    const { xpAwarded } = completeQuiz(freshState(), 'immigration', 1, answers)
    expect(xpAwarded).toBe(50)
  })

  it('a perfect quiz awards 50 + 25 = 75', () => {
    const questions = TOPICS.immigration.levels.level1.quiz
    const answers = questions.map((q) => q.correctIndex)
    const { xpAwarded, nCorrect } = completeQuiz(freshState(), 'immigration', 1, answers)
    expect(nCorrect).toBe(questions.length)
    expect(xpAwarded).toBe(75)
  })

  it('opinion builder (preset) awards exactly 100', () => {
    const { xpAwarded } = completeOpinionBuilder(freshState(), 'immigration', 'imm-ob-01', 'yes', 'a preset take', false)
    expect(xpAwarded).toBe(100)
  })

  it('opinion builder (custom, >= 50 chars) awards exactly 300, not 200', () => {
    const longTake = 'x'.repeat(50)
    const { xpAwarded } = completeOpinionBuilder(freshState(), 'immigration', 'imm-ob-01', 'yes', longTake, true)
    expect(xpAwarded).toBe(300)
  })

  it('opinion builder (custom, < 50 chars) awards only the base 100 — no bonus', () => {
    const { xpAwarded } = completeOpinionBuilder(freshState(), 'immigration', 'imm-ob-01', 'yes', 'short', true)
    expect(xpAwarded).toBe(100)
  })
})

describe('guest-rules — replay is idempotent (spec §6.4)', () => {
  it('repeating a completed flashcard set awards 0 and rewrites nothing', () => {
    const first = completeFlashcards(freshState(), 'immigration')
    expect(first.xpAwarded).toBe(50)
    const second = completeFlashcards(first.state, 'immigration')
    expect(second.xpAwarded).toBe(0)
    expect(second.state).toBe(first.state) // no write at all — same reference
  })

  it('repeating a completed quiz awards 0 and never overwrites the stored quizScore', () => {
    const questions = TOPICS.immigration.levels.level1.quiz
    const perfect = questions.map((q) => q.correctIndex)
    const imperfect = questions.map((q) => (q.correctIndex === 0 ? 1 : 0))

    const first = completeQuiz(freshState(), 'immigration', 1, perfect)
    expect(first.xpAwarded).toBe(75)
    expect(first.state.topics.immigration.levels['1'].quizScore).toBe(questions.length)

    // LessonScreen's "Review flashcards" button leads straight back into a
    // graded review pass — this replay is ordinary, not adversarial.
    const second = completeQuiz(first.state, 'immigration', 1, imperfect)
    expect(second.xpAwarded).toBe(0)
    expect(second.state).toBe(first.state)
    expect(second.state.topics.immigration.levels['1'].quizScore).toBe(questions.length)
  })

  it('repeating a completed opinion builder awards 0 and keeps the original take', () => {
    const first = completeOpinionBuilder(freshState(), 'immigration', 'imm-ob-01', 'yes', 'original', false)
    const second = completeOpinionBuilder(first.state, 'immigration', 'imm-ob-01', 'no', 'a different take', true)
    expect(second.xpAwarded).toBe(0)
    expect(second.state).toBe(first.state)
    expect(second.state.evolved_takes).toHaveLength(1)
    expect(second.state.evolved_takes[0].evolved_take).toBe('original')
  })
})

describe('guest-rules — opinion builder never persists xpEarned into the envelope (spec §6.4)', () => {
  it('state.opinion_builders carries flags only', () => {
    const { state } = completeOpinionBuilder(freshState(), 'immigration', 'imm-ob-01', 'yes', 'x'.repeat(60), true)
    expect(state.opinion_builders['imm-ob-01']).toEqual({ completed: true })
    expect(state.opinion_builders['imm-ob-01'].xpEarned).toBeUndefined()
    expect(state.opinion_builders['imm-ob-01'].xp_earned).toBeUndefined()
  })
})

describe('guest-rules — deriveObXp (spec §6.4/§8 "guest OB XP")', () => {
  it('a custom take >= 50 chars derives 300', () => {
    const take = { is_custom: true, evolved_take: 'x'.repeat(50) }
    expect(deriveObXp(take)).toBe(300)
  })

  it('a preset take derives 100', () => {
    const take = { is_custom: false, evolved_take: 'x'.repeat(60) }
    expect(deriveObXp(take)).toBe(100)
  })

  it('a custom take just under 50 chars derives only 100', () => {
    const take = { is_custom: true, evolved_take: 'x'.repeat(49) }
    expect(deriveObXp(take)).toBe(100)
  })

  it('is derived at mapping time, not read from a stored field', () => {
    const take = { is_custom: true, evolved_take: 'x'.repeat(50), xpEarned: 999 }
    expect(deriveObXp(take)).toBe(300) // the bogus stored field is ignored
  })

  it('undefined take derives 0', () => {
    expect(deriveObXp(undefined)).toBe(0)
  })
})

describe('guest-rules — quiz grading against content JSON correctIndex', () => {
  it('grades locally and matches server-equivalent n_correct', () => {
    const questions = TOPICS.taxes.levels.level1.quiz
    const answers = questions.map((q) => q.correctIndex)
    const { nCorrect } = completeQuiz(freshState(), 'taxes', 1, answers)
    expect(nCorrect).toBe(questions.length)
  })

  it('L3 quiz completion unlocks the next topic in TOPIC_UNLOCK_ORDER', () => {
    const idx = TOPIC_UNLOCK_ORDER.indexOf('immigration')
    const nextTopicId = TOPIC_UNLOCK_ORDER[idx + 1]
    const questions = TOPICS.immigration.levels.level3.quiz
    const answers = questions.map((q) => q.correctIndex)

    const { state } = completeQuiz(freshState(), 'immigration', 3, answers)
    expect(state.topics[nextTopicId].unlocked).toBe(true)
    expect(state.topics[nextTopicId].currentLevel).toBe(1)
  })

  it('does not re-unlock (no-op) if the next topic is already unlocked', () => {
    const idx = TOPIC_UNLOCK_ORDER.indexOf('immigration')
    const nextTopicId = TOPIC_UNLOCK_ORDER[idx + 1]
    const questions = TOPICS.immigration.levels.level3.quiz
    const answers = questions.map((q) => q.correctIndex)

    const preUnlocked = {
      ...freshState(),
      topics: { [nextTopicId]: { unlocked: true, currentLevel: 2, levels: { '1': { flashcardsComplete: true } } } },
    }
    const { state } = completeQuiz(preUnlocked, 'immigration', 3, answers)
    // currentLevel must NOT be reset back to 1 by a no-op unlock.
    expect(state.topics[nextTopicId].currentLevel).toBe(2)
  })
})
