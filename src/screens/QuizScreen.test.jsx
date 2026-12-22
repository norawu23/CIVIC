// src/screens/QuizScreen.test.jsx
//
// Chunk: C2. Covers spec §8 "screens": quiz emits an answer vector whose
// length equals the question count (complete_quiz grades from `answers
// int[]`; a vector of the wrong length is server-rejected as
// invalid_answers).

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import QuizScreen from './QuizScreen.jsx'
import { TOPICS } from '../data/topics.js'

describe('QuizScreen — onQuizComplete emits an answers int[] vector', () => {
  it('emits one entry per question, in question order', () => {
    const questions = TOPICS.immigration.levels.level1.quiz
    const onQuizComplete = vi.fn()

    render(<QuizScreen topicId="immigration" onQuizComplete={onQuizComplete} onBack={() => {}} onHome={() => {}} />)

    for (let i = 0; i < questions.length; i++) {
      // Click the first option for every question (index of the answer
      // doesn't matter for this test — only the vector's shape does).
      const buttons = document.querySelectorAll('button')
      const questionOptionButtons = Array.from(buttons).filter((b) => b.textContent?.includes(questions[i].options[0]))
      fireEvent.click(questionOptionButtons[0])

      const isLast = i === questions.length - 1
      const nextLabel = isLast ? 'See results' : 'Next question →'
      fireEvent.click(screen.getByText(nextLabel))
    }

    expect(onQuizComplete).toHaveBeenCalledTimes(1)
    const [answers] = onQuizComplete.mock.calls[0]
    expect(Array.isArray(answers)).toBe(true)
    expect(answers).toHaveLength(questions.length)
    answers.forEach((a) => expect(typeof a).toBe('number'))
  })
})
