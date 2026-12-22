// src/components/CarryoverBanner.test.jsx
//
// Chunk: C3. Covers spec §7's "banner" bucket: every §5 state including the
// three notice variants, the auto-dismiss rules, the latch exemption as the
// user experiences it ([Save]/[Retry] really do fire an attempt), and the
// v1 finding-9 regression — the banner must survive the lesson and quiz
// screens, which App.jsx reaches by early return rather than by routing.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: vi.fn(), auth: { getUser: vi.fn() }, from: vi.fn() },
}))

// The Shell suite at the bottom of this file drives the real App, so both
// hooks it calls are stubbed here. `progressStub` is reassigned per test.
let progressStub

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    user: { id: 'user-1' },
    isAdmin: false,
    loading: false,
    signUp: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
}))

vi.mock('../hooks/useProgress', () => ({
  useProgress: () => progressStub,
}))

import CarryoverBanner from './CarryoverBanner.jsx'
import App from '../App.jsx'
import { defaultView } from '../data-layer/store.js'

function carryover(overrides = {}) {
  return {
    status: 'idle',
    noticeVariant: null,
    xpAwarded: null,
    save: vi.fn(),
    retry: vi.fn(),
    dismiss: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CarryoverBanner — §5 states', () => {
  it('renders nothing at all when idle', () => {
    const { container } = render(<CarryoverBanner carryover={carryover()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing when handed no carryover object', () => {
    const { container } = render(<CarryoverBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('offer: asks before absorbing, with both answers available', async () => {
    const user = userEvent.setup()
    const state = carryover({ status: 'offer' })
    render(<CarryoverBanner carryover={state} />)

    expect(screen.getByText(/save this device.s guest progress to your account\?/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(state.save).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Not now' }))
    expect(state.dismiss).toHaveBeenCalledTimes(1)
  })

  it('pending: says something is happening, offers no buttons', () => {
    render(<CarryoverBanner carryover={carryover({ status: 'pending' })} />)
    expect(screen.getByText(/saving your guest progress/i)).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /save|retry/i })).toHaveLength(0)
  })

  it('success with an award shows the server-awarded XP figure', () => {
    render(<CarryoverBanner carryover={carryover({ status: 'success', xpAwarded: 425 })} />)
    expect(screen.getByText(/saved to your account/i)).toHaveTextContent('+425 XP')
  })

  it('success on a replay shows NO XP figure — never "+0 XP"', () => {
    // A replay awards 0 because the work was already stored. Announcing "+0
    // XP" reads as a failure, and showing the envelope's own total would
    // display a number the server never agreed to.
    render(<CarryoverBanner carryover={carryover({ status: 'success', xpAwarded: 0 })} />)
    expect(screen.getByText(/saved to your account/i)).not.toHaveTextContent('XP')
  })

  it.each([
    ['A', /an account can import once/i],
    ['B', /this account already has its own progress/i],
    ['C', /couldn.t be transferred/i],
  ])('notice %s has its own text', (variant, pattern) => {
    render(<CarryoverBanner carryover={carryover({ status: 'notice', noticeVariant: variant })} />)
    expect(screen.getByText(pattern)).toBeInTheDocument()
    // Every notice tells the user the work is still reachable in guest mode —
    // §1's never-silent-loss rule is the whole reason these exist.
    expect(screen.getByRole('status')).toHaveTextContent(/guest mode/i)
  })

  it('an unknown notice variant degrades to the general notice rather than rendering blank', () => {
    render(<CarryoverBanner carryover={carryover({ status: 'notice', noticeVariant: 'Z' })} />)
    expect(screen.getByRole('status')).toHaveTextContent(/guest mode/i)
  })

  it('failed: persists with a Retry, and offers no way to dismiss it', async () => {
    const user = userEvent.setup()
    const state = carryover({ status: 'failed' })
    render(<CarryoverBanner carryover={state} />)

    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t save your guest progress/i)

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(state.retry).toHaveBeenCalledTimes(1)

    // Dismissing this one would hide the only signal that the guest work is
    // still unsaved.
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
  })

  it('the latch exemption, as the user meets it: Retry can be pressed repeatedly', async () => {
    // The banner must never disable Retry on the grounds that this generation
    // already attempted — that is exactly the §4.1 exemption, and without it
    // the button is dead by construction.
    const user = userEvent.setup()
    const state = carryover({ status: 'failed' })
    render(<CarryoverBanner carryover={state} />)

    const button = screen.getByRole('button', { name: 'Retry' })
    await user.click(button)
    await user.click(button)

    expect(button).not.toBeDisabled()
    expect(state.retry).toHaveBeenCalledTimes(2)
  })
})

describe('CarryoverBanner — auto-dismiss', () => {
  it.each(['success', 'notice'])('%s clears itself after about six seconds', (status) => {
    vi.useFakeTimers()
    const state = carryover({ status, noticeVariant: 'B', xpAwarded: 0 })
    render(<CarryoverBanner carryover={state} />)

    expect(state.dismiss).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(6000) })
    expect(state.dismiss).toHaveBeenCalledTimes(1)
  })

  it('failed NEVER clears itself', () => {
    vi.useFakeTimers()
    const state = carryover({ status: 'failed' })
    render(<CarryoverBanner carryover={state} />)

    act(() => { vi.advanceTimersByTime(60000) })
    expect(state.dismiss).not.toHaveBeenCalled()
  })

  it('offer never clears itself either — an unanswered question stays asked', () => {
    vi.useFakeTimers()
    const state = carryover({ status: 'offer' })
    render(<CarryoverBanner carryover={state} />)

    act(() => { vi.advanceTimersByTime(60000) })
    expect(state.dismiss).not.toHaveBeenCalled()
  })

  it('unmounting cancels the pending auto-dismiss', () => {
    vi.useFakeTimers()
    const state = carryover({ status: 'success', xpAwarded: 50 })
    const { unmount } = render(<CarryoverBanner carryover={state} />)

    unmount()
    act(() => { vi.advanceTimersByTime(60000) })

    expect(state.dismiss).not.toHaveBeenCalled()
  })
})

// ═══ the Shell mount (v1 finding 9) ════════════════════════════════════════

describe('App Shell — the banner survives every screen', () => {
  function stubProgress(viewOverrides = {}, carryoverOverrides = {}) {
    const view = defaultView()
    progressStub = {
      progress: { ...view, ...viewOverrides },
      status: 'idle',
      lastError: null,
      carryover: carryover({ status: 'failed', ...carryoverOverrides }),
      completeFlashcards: vi.fn().mockResolvedValue({ xp_awarded: 0 }),
      completeQuiz: vi.fn().mockResolvedValue({ xp_awarded: 0 }),
      completeOpinionBuilder: vi.fn().mockResolvedValue({ xp_awarded: 0 }),
    }
    return progressStub
  }

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('hasSeenWelcome', '1') // skip the welcome early return
  })

  it('renders on the default (home) screen', () => {
    stubProgress()
    render(<App />)
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t save your guest progress/i)
  })

  it('REGRESSION: it survives the lesson screen, which App reaches by early return', async () => {
    // App.jsx has no router — it is an early-return screen switch. A banner
    // mounted only in the final return vanishes the moment a lesson opens,
    // which is precisely where a persistent "your guest work is not saved"
    // banner has to stay on screen. The Shell wrapper is what fixes it.
    const user = userEvent.setup()
    stubProgress()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /start .* flashcards/i }))

    // We really are on the lesson screen — the tab bar is gone.
    expect(screen.queryByRole('button', { name: 'Profile' })).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t save your guest progress/i)
  })

  it('REGRESSION: it survives the quiz screen too', async () => {
    const user = userEvent.setup()
    const view = defaultView()
    view.topics.immigration.levels['1'].flashcardsComplete = true
    stubProgress({ topics: view.topics })
    render(<App />)

    await user.click(screen.getByRole('button', { name: /level 1 quiz/i }))

    expect(screen.queryByRole('button', { name: 'Profile' })).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t save your guest progress/i)
  })

  it('renders on the welcome screen’s early return as well', () => {
    localStorage.removeItem('hasSeenWelcome')
    stubProgress()
    render(<App />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('shows nothing at all when the carry-over is idle — no empty frame', () => {
    stubProgress({}, { status: 'idle' })
    render(<App />)

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    // The app itself still rendered.
    expect(screen.getByRole('button', { name: 'Profile' })).toBeInTheDocument()
  })
})
