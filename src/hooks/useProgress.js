// src/hooks/useProgress.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md §2/§4.3.
//
// Thin binding over src/data-layer/store.js. Every reducer / snapshot->view
// mapping / generation-fencing / retry / guest-XP-arithmetic concern lives
// in store.js (and, for guest XP specifically, guest-rules.js) — this hook
// exists only so App.jsx's call site (`useProgress(user)`) and its returned
// shape stay exactly what §4.3 freezes:
//
//   useProgress(user) -> { progress, status, lastError, carryover,
//                           completeFlashcards, completeQuiz, completeOpinionBuilder }
//
// `carryover` is C3's addition (spec §5) and passes straight through with
// everything else: { status, noticeVariant, xpAwarded, save, dismiss, retry }.
// The engine remains the single owner of that state — this hook adds nothing
// and filters nothing, which is what keeps App.jsx's call site the only thing
// §4.3 freezes.

import { useProgressEngine } from '../data-layer/store.js'

export function useProgress(user) {
  return useProgressEngine(user)
}
