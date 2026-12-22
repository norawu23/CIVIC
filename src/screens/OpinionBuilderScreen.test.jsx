// src/screens/OpinionBuilderScreen.test.jsx
//
// Chunk: C2. Covers spec §8 "screens" (isCustom true for a written take,
// false for a preset — the privacy regression pin, §5.1) and "OB completion
// states" (pending renders no "+0 XP"; a replay resolving xp_awarded: 0
// renders as already-complete; a rejection returns to the editing step with
// lastError surfaced).

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { act } from 'react'
import OpinionBuilderScreen from './OpinionBuilderScreen.jsx'
import { TOPICS } from '../data/topics.js'

const ob = TOPICS.immigration.opinionBuilders[0]

// Walks the screen from step 0 through the evolved-take step (6), leaving
// the caller to decide preset vs. custom there.
function walkToEvolvedTakeStep() {
  fireEvent.click(screen.getByText('Yes'))
  for (let i = 0; i < ob.contextCards.length; i++) {
    const [firstResponseBtn] = screen.getAllByText('This changes my thinking')
    fireEvent.click(firstResponseBtn)
  }
  fireEvent.click(screen.getByText('I have considered this'))
}

describe('OpinionBuilderScreen — deriving isCustom (spec §5.1)', () => {
  it('emits isCustom=false for a selected preset', async () => {
    const onOpinionComplete = vi.fn().mockResolvedValue({ xp_awarded: 100 })
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.click(screen.getByText(ob.evolvedTake.standardOptions[0]))
    fireEvent.click(screen.getByText('Complete'))

    await waitFor(() => expect(onOpinionComplete).toHaveBeenCalledTimes(1))
    const [, evolvedText, isCustom] = onOpinionComplete.mock.calls[0]
    expect(isCustom).toBe(false)
    expect(evolvedText).toBe(ob.evolvedTake.standardOptions[0])
  })

  it('emits isCustom=true for a written take, never by comparing text to the preset list', async () => {
    const onOpinionComplete = vi.fn().mockResolvedValue({ xp_awarded: 300 })
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    const longCustomTake = 'x'.repeat(60)
    fireEvent.change(screen.getByPlaceholderText('Write your evolved take here...'), {
      target: { value: longCustomTake },
    })
    fireEvent.click(screen.getByText('Complete'))

    await waitFor(() => expect(onOpinionComplete).toHaveBeenCalledTimes(1))
    const [, evolvedText, isCustom] = onOpinionComplete.mock.calls[0]
    expect(isCustom).toBe(true)
    expect(evolvedText).toBe(longCustomTake)
  })
})

describe('OpinionBuilderScreen — completion states (spec §5.0)', () => {
  it('pending: advances synchronously and never shows "+0 XP"', async () => {
    let resolvePromise
    const onOpinionComplete = vi.fn(() => new Promise((resolve) => { resolvePromise = resolve }))
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.click(screen.getByText(ob.evolvedTake.standardOptions[0]))
    fireEvent.click(screen.getByText('Complete'))

    // Advanced synchronously — completion heading is visible already.
    expect(screen.getByText('Opinion built!')).toBeInTheDocument()
    expect(screen.queryByText('+0')).not.toBeInTheDocument()
    expect(screen.queryByText(/\+\d/)).not.toBeInTheDocument()
    expect(screen.getByText('Saving…')).toBeInTheDocument()

    await act(async () => {
      resolvePromise({ xp_awarded: 100 })
      await Promise.resolve()
    })
  })

  it('success: renders the server XP once the promise resolves with xp_awarded > 0', async () => {
    const onOpinionComplete = vi.fn().mockResolvedValue({ xp_awarded: 300 })
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.change(screen.getByPlaceholderText('Write your evolved take here...'), {
      target: { value: 'x'.repeat(60) },
    })
    fireEvent.click(screen.getByText('Complete'))

    await waitFor(() => expect(screen.getByText('+300')).toBeInTheDocument())
    expect(screen.getByText('Bonus XP earned for your original response.')).toBeInTheDocument()
  })

  it('replay: xp_awarded 0 renders as already-complete, not a zero-value completion', async () => {
    const onOpinionComplete = vi.fn().mockResolvedValue({ xp_awarded: 0 })
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.click(screen.getByText(ob.evolvedTake.standardOptions[0]))
    fireEvent.click(screen.getByText('Complete'))

    await waitFor(() => expect(screen.getByText('Already recorded')).toBeInTheDocument())
    expect(screen.getByText('Opinion already built')).toBeInTheDocument()
    expect(screen.queryByText(/^\+\d+$/)).not.toBeInTheDocument()
  })

  it('abandoned: a write fenced by an identity change resolves undefined and changes nothing', async () => {
    // performWrite resolves `undefined` when the generation moved on (a
    // sign-out or user-switch mid-flight). That is NOT a replay: treating it
    // as one showed "Already recorded" over a write that never landed. The
    // screen is about to unmount on the identity change, so the correct
    // behaviour is no state change at all — it stays pending.
    const onOpinionComplete = vi.fn().mockResolvedValue(undefined)
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.click(screen.getByText(ob.evolvedTake.standardOptions[0]))
    fireEvent.click(screen.getByText('Complete'))

    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    expect(screen.queryByText('Already recorded')).not.toBeInTheDocument()
    expect(screen.queryByText('Opinion already built')).not.toBeInTheDocument()
    expect(screen.queryByText(/^\+\d+$/)).not.toBeInTheDocument()
    expect(screen.getByText('Saving…')).toBeInTheDocument() // still pending
  })

  it('rejected: returns to the editing step with the error surfaced, never leaves a success screen up', async () => {
    const onOpinionComplete = vi.fn().mockRejectedValue(new Error('invalid_params'))
    render(<OpinionBuilderScreen topicId="immigration" obIndex={0} onOpinionComplete={onOpinionComplete} onComplete={() => {}} />)

    walkToEvolvedTakeStep()
    fireEvent.click(screen.getByText(ob.evolvedTake.standardOptions[0]))
    fireEvent.click(screen.getByText('Complete'))

    // Advances synchronously to the completion step first...
    expect(screen.getByText('Opinion built!')).toBeInTheDocument()

    // ...then reverts to the editing step once the rejection lands.
    await waitFor(() => expect(screen.getByText('Your evolved take')).toBeInTheDocument())
    expect(screen.queryByText('Opinion built!')).not.toBeInTheDocument()
    expect(screen.getByText(/Couldn.t save/)).toBeInTheDocument()
  })
})
