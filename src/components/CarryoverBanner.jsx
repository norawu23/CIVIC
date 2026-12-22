// src/components/CarryoverBanner.jsx
//
// Chunk: C3 — see docs/specs/C3-signup-carryover.md §5.
//
// The one piece of UI this chunk owns. It renders the `carryover` state the
// data layer exposes and holds no policy of its own: it never decides whether
// an import may run, never touches storage, and never calls the server. Every
// button here just invokes a callback the engine handed down, so the §4.1 gate
// is re-evaluated in one place for user-initiated attempts as well as
// automatic ones.
//
// Mounted by App.jsx's `Shell` wrapper rather than by any single screen, so it
// survives the lesson/quiz/level screens — exactly where a persistent failure
// banner has to stay visible. It sits above the content and outside the nav,
// so it never obscures navigation, and it is not a modal: the app stays usable
// behind it. D1 may restyle it freely; the states and texts are the contract.

import { useEffect } from 'react'

// Success and notice banners are informational and clear themselves; the
// failure banner is not, because it is the only thing telling the user their
// guest work has NOT been saved yet.
const AUTO_DISMISS_MS = 6000

const NOTICE_TEXT = {
  // Row 3 of §4.2: the account imported something earlier, and this device has
  // since gained guest work the server never stored. Says both halves — what
  // is safe, and what stays where it is.
  A: 'Your earlier progress is in your account. Newer progress made on this device can’t be added — an account can import once — so it stays here in guest mode.',
  // `progress_not_empty`: the account has its own progress already.
  B: 'This account already has its own progress, so this device’s guest progress wasn’t added. It stays here in guest mode.',
  // `invalid_snapshot` / `invalid_params`, and the null-anon_id skip. Never
  // silent (§1) even though there is nothing the user can do about it.
  C: 'This device’s guest data couldn’t be transferred to your account. It’s still here, available in guest mode.',
}

export default function CarryoverBanner({ carryover }) {
  const status = carryover?.status ?? 'idle'
  const dismiss = carryover?.dismiss
  const selfClearing = status === 'success' || status === 'notice'

  useEffect(() => {
    if (!selfClearing || typeof dismiss !== 'function') return undefined
    const id = setTimeout(dismiss, AUTO_DISMISS_MS)
    return () => clearTimeout(id)
  }, [selfClearing, status, dismiss])

  if (status === 'idle') return null

  if (status === 'offer') {
    return (
      <div style={{ ...styles.banner, ...styles.offer }} role="status">
        <p style={styles.text}>Save this device’s guest progress to your account?</p>
        <div style={styles.actions}>
          <button type="button" style={styles.primaryBtn} onClick={carryover.save}>
            Save
          </button>
          <button type="button" style={styles.secondaryBtn} onClick={carryover.dismiss}>
            Not now
          </button>
        </div>
      </div>
    )
  }

  if (status === 'pending') {
    return (
      <div style={{ ...styles.banner, ...styles.pending }} role="status">
        <p style={styles.text}>Saving your guest progress to your account…</p>
      </div>
    )
  }

  if (status === 'success') {
    // The XP figure is shown only when the server actually awarded some. On a
    // replay it awards 0 — announcing "+0 XP" would read as a failure, and
    // inventing a figure from the envelope would display a number the server
    // never agreed to (§6: the server's total_xp, never the envelope's).
    const xp = carryover.xpAwarded
    return (
      <div style={{ ...styles.banner, ...styles.success }} role="status">
        <p style={styles.text}>
          Your guest progress is saved to your account.
          {xp > 0 ? ` +${xp} XP` : ''}
        </p>
        <button type="button" style={styles.dismissBtn} onClick={carryover.dismiss} aria-label="Dismiss">
          ×
        </button>
      </div>
    )
  }

  if (status === 'notice') {
    return (
      <div style={{ ...styles.banner, ...styles.notice }} role="status">
        <p style={styles.text}>{NOTICE_TEXT[carryover.noticeVariant] ?? NOTICE_TEXT.C}</p>
        <button type="button" style={styles.dismissBtn} onClick={carryover.dismiss} aria-label="Dismiss">
          ×
        </button>
      </div>
    )
  }

  // status === 'failed' — persists until it succeeds. No dismiss button: this
  // is the only signal that the guest work is still unsaved, and the envelope
  // is still intact behind it.
  return (
    <div style={{ ...styles.banner, ...styles.failed }} role="alert">
      <p style={styles.text}>Couldn’t save your guest progress — will retry.</p>
      <div style={styles.actions}>
        <button type="button" style={styles.primaryBtn} onClick={carryover.retry}>
          Retry
        </button>
      </div>
    </div>
  )
}

const styles = {
  banner: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.75rem',
    padding: '0.75rem 1rem',
    fontFamily: 'sans-serif',
    fontSize: '0.85rem',
    lineHeight: 1.45,
    flexShrink: 0,
    borderBottom: '1px solid rgba(0,0,0,0.08)',
  },
  offer: { background: '#e8f0fa', color: '#1A3C5E' },
  pending: { background: '#f1f5f9', color: '#475569' },
  success: { background: '#e7f6ec', color: '#166534' },
  notice: { background: '#fdf6e3', color: '#854d0e' },
  failed: { background: '#fdecea', color: '#991b1b' },
  text: {
    margin: 0,
    flex: 1,
  },
  actions: {
    display: 'flex',
    gap: '0.5rem',
    flexShrink: 0,
  },
  primaryBtn: {
    padding: '0.5rem 0.9rem',
    background: '#1A3C5E',
    color: '#ffffff',
    border: 'none',
    borderRadius: '8px',
    fontSize: '0.8rem',
    fontWeight: '600',
    cursor: 'pointer',
    minHeight: '36px',
  },
  secondaryBtn: {
    padding: '0.5rem 0.9rem',
    background: 'transparent',
    color: 'inherit',
    border: '1px solid currentColor',
    borderRadius: '8px',
    fontSize: '0.8rem',
    fontWeight: '600',
    cursor: 'pointer',
    minHeight: '36px',
  },
  dismissBtn: {
    background: 'none',
    border: 'none',
    color: 'inherit',
    fontSize: '1.1rem',
    lineHeight: 1,
    cursor: 'pointer',
    padding: '0.25rem 0.4rem',
    flexShrink: 0,
  },
}
