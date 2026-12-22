// src/data-layer/events.test.js
//
// Chunk: C2. Covers spec §8 "events": a rejecting transport never surfaces
// to the caller; event_not_allowed is swallowed; anonymous calls include
// props.anon_id.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { FakeDataLayerError } = vi.hoisted(() => {
  class FakeDataLayerError extends Error {
    constructor(code, retryable, cause) {
      super(code)
      this.code = code
      this.retryable = retryable === true
      this.cause = cause
    }
  }
  return { FakeDataLayerError }
})

vi.mock('./io.js', () => ({
  logEvent: vi.fn(),
  DataLayerError: FakeDataLayerError,
}))
vi.mock('./guest.js', () => ({
  getAnonId: vi.fn(),
}))

import { logEvent as rpcLogEvent, DataLayerError } from './io.js'
import { getAnonId } from './guest.js'
import { logEvent } from './events.js'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('events.js logEvent — never surfaces to the caller', () => {
  it('a rejecting transport resolves, not rejects', async () => {
    rpcLogEvent.mockRejectedValue(new DataLayerError('internal', true, { message: 'TypeError: Failed to fetch' }))
    await expect(logEvent('app_open', {})).resolves.toBeUndefined()
  })

  it('event_not_allowed is swallowed the same as any other failure', async () => {
    rpcLogEvent.mockRejectedValue(new DataLayerError('event_not_allowed', false))
    await expect(logEvent('not_a_real_event', {})).resolves.toBeUndefined()
  })

  it('a synchronous throw from the transport is also swallowed', async () => {
    rpcLogEvent.mockImplementation(() => {
      throw new Error('boom')
    })
    await expect(logEvent('app_open', {})).resolves.toBeUndefined()
  })

  it('success still resolves without throwing', async () => {
    rpcLogEvent.mockResolvedValue({ accepted: true })
    await expect(logEvent('app_open', {})).resolves.toEqual({ accepted: true })
  })

  it('swallows failures on the anonymous path too', async () => {
    getAnonId.mockReturnValue('33333333-3333-4333-8333-333333333333')
    rpcLogEvent.mockRejectedValue(new DataLayerError('event_quota_exceeded', false))
    await expect(logEvent('app_open', {}, { anonymous: true })).resolves.toBeUndefined()
  })
})

describe('events.js logEvent — anon_id injection: omission never injects (spec §4.4)', () => {
  it('injects props.anon_id on the explicit { anonymous: true } signal', async () => {
    getAnonId.mockReturnValue('11111111-1111-4111-8111-111111111111')
    rpcLogEvent.mockResolvedValue({ accepted: true })

    await logEvent('app_open', { foo: 'bar' }, { anonymous: true })

    expect(rpcLogEvent).toHaveBeenCalledWith('app_open', {
      foo: 'bar',
      anon_id: '11111111-1111-4111-8111-111111111111',
    })
  })

  it('injects anon_id on the signal even when no props were passed', async () => {
    getAnonId.mockReturnValue('22222222-2222-4222-8222-222222222222')
    rpcLogEvent.mockResolvedValue({ accepted: true })

    await logEvent('welcome_seen', undefined, { anonymous: true })

    expect(rpcLogEvent).toHaveBeenCalledWith('welcome_seen', {
      anon_id: '22222222-2222-4222-8222-222222222222',
    })
  })

  it('does NOT inject anon_id when the third argument is omitted entirely', async () => {
    // THE regression pin. `logEvent('x', {})` is the natural authenticated
    // call; an earlier revision injected the guest UUID here, linking the
    // anonymous and authenticated identities in the analytics store.
    rpcLogEvent.mockResolvedValue({ accepted: true })

    await logEvent('app_open', { foo: 'bar' })

    expect(rpcLogEvent).toHaveBeenCalledWith('app_open', { foo: 'bar' })
    expect(getAnonId).not.toHaveBeenCalled()
  })

  it('does NOT inject anon_id when no props and no options are passed at all', async () => {
    rpcLogEvent.mockResolvedValue({ accepted: true })

    await logEvent('app_open')

    expect(rpcLogEvent).toHaveBeenCalledWith('app_open', null)
    expect(getAnonId).not.toHaveBeenCalled()
  })

  it.each([
    ['null options', null],
    ['an empty options object', {}],
    ['anonymous: false', { anonymous: false }],
    ['a truthy non-signal value', { anonymous: 'yes' }],
    ['a stray legacy user object', { id: 'u1' }],
  ])('does NOT inject anon_id for %s — only anonymous === true injects', async (_label, options) => {
    rpcLogEvent.mockResolvedValue({ accepted: true })

    await logEvent('app_open', { foo: 'bar' }, options)

    expect(rpcLogEvent).toHaveBeenCalledWith('app_open', { foo: 'bar' })
    expect(getAnonId).not.toHaveBeenCalled()
  })
})
