// src/data-layer/guest-rules.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md §6.4 for the contract.
//
// THE ONLY EXEMPTION to the C2-wide ban on client-side XP arithmetic, quiz
// grading, and unlock decisions (spec §7's Definition of Done). Guests
// cannot call the award RPCs — every complete_* RPC is
// `grant execute ... to authenticated` only, verified across
// 0004_rpc_grading.sql / 0005_rpc_progression_streak.sql /
// 0006_rpc_opinion_builder.sql — so a guest completion has nowhere else to
// be computed. Every XP value below is copied verbatim from `xp_awards`
// (0001_schema.sql:121-126), never invented, and every unlock/grading rule
// mirrors its corresponding B* migration exactly, so a guest and a
// signed-in user earn identical amounts for identical actions. If you are
// tempted to add XP math, quiz grading, or an unlock decision anywhere else
// in src/, it belongs here instead — or it belongs on the server.
//
// All functions here are pure: (guest envelope `state` in) -> (new `state`
// + result out). Nothing here touches localStorage — the caller (store.js)
// owns loadEnvelope()/saveEnvelope() and the try/catch around a save that
// can throw (spec §6.4, "saveEnvelope can throw").

import { TOPICS } from '../data/topics.js'
import { TOPIC_UNLOCK_ORDER } from '../data/registry.js'

// xp_awards, verbatim (0001_schema.sql:121-126). Do NOT copy the legacy
// client's constant (OpinionBuilderScreen.jsx:253 pre-C2:
// `bonusText.length >= 50 ? 200 : 100`) — it disagrees with the server (a
// bonused opinion builder is 300, not 200) and copying it would make guests
// earn a different amount than signed-in users for an identical action.
export const XP_AWARDS = {
  flashcards: 50,
  quiz: 50,
  quiz_perfect_bonus: 25,
  opinion_builder: 100,
  opinion_builder_bonus: 200,
}

// 0006_rpc_opinion_builder.sql:235-236.
const OB_BONUS_MIN_LENGTH = 50

function emptyTopic() {
  return { unlocked: false, currentLevel: null, levels: {} }
}

function questionsFor(topicId, level) {
  return TOPICS[topicId]?.levels?.[`level${level}`]?.quiz ?? []
}

// ─── flashcards ──────────────────────────────────────────────────────────────
// Mirrors public.complete_flashcards (0004_rpc_grading.sql): sparse write
// (only flashcardsComplete is set), replay is a no-write success with
// xpAwarded 0 — LessonScreen fires onFlashcardsComplete unconditionally
// whenever the card queue empties, INCLUDING a review pass reachable from
// QuizScreen's "Review flashcards" button (LessonScreen.jsx:91-93), so this
// path is ordinary, not adversarial (spec §6.4).

export function completeFlashcards(state, topicId) {
  const topic = state.topics[topicId] ?? emptyTopic()
  const level1 = topic.levels?.['1'] ?? {}

  if (level1.flashcardsComplete) {
    return { state, xpAwarded: 0 }
  }

  const xpAwarded = XP_AWARDS.flashcards

  return {
    state: {
      ...state,
      total_xp: state.total_xp + xpAwarded,
      topics: {
        ...state.topics,
        [topicId]: {
          ...topic,
          levels: { ...topic.levels, '1': { ...level1, flashcardsComplete: true } },
        },
      },
    },
    xpAwarded,
  }
}

// ─── quiz ────────────────────────────────────────────────────────────────────
// Guest grading against `correctIndex` in src/data/ content files (the only
// place this is permitted, spec §6.4 "Guest quiz grading"). Mirrors
// public.complete_quiz's replay rule (stored quizScore never overwritten, no
// unlock re-fires) and its level-transition / next-topic-unlock parity
// (0004_rpc_grading.sql:383-414).

export function completeQuiz(state, topicId, level, answers) {
  const questions = questionsFor(topicId, level)
  const levelKey = String(level)
  const topic = state.topics[topicId] ?? emptyTopic()
  const levelData = topic.levels?.[levelKey] ?? {}

  const nCorrect = questions.reduce(
    (count, q, i) => count + (answers[i] === q.correctIndex ? 1 : 0),
    0,
  )

  if (levelData.quizComplete) {
    return { state, xpAwarded: 0, nCorrect }
  }

  const isPerfect = questions.length > 0 && nCorrect === questions.length
  const xpAwarded = XP_AWARDS.quiz + (isPerfect ? XP_AWARDS.quiz_perfect_bonus : 0)

  let nextTopic = {
    ...topic,
    levels: {
      ...topic.levels,
      [levelKey]: { ...levelData, quizComplete: true, quizScore: nCorrect },
    },
  }
  if (level === 1) {
    nextTopic = { ...nextTopic, currentLevel: 2 }
  } else if (level === 3) {
    nextTopic = { ...nextTopic, currentLevel: 3 }
  }

  let nextTopics = { ...state.topics, [topicId]: nextTopic }

  // L3-quiz completion unlocks the next topic in TOPIC_UNLOCK_ORDER
  // (topics_catalog.position's client-side mirror) — no-op if already
  // unlocked or this is the last topic.
  if (level === 3) {
    const idx = TOPIC_UNLOCK_ORDER.indexOf(topicId)
    const nextTopicId = idx >= 0 ? TOPIC_UNLOCK_ORDER[idx + 1] : undefined
    if (nextTopicId) {
      const nextTopicEntry = nextTopics[nextTopicId] ?? emptyTopic()
      if (nextTopicEntry.unlocked !== true) {
        nextTopics = {
          ...nextTopics,
          [nextTopicId]: { ...nextTopicEntry, unlocked: true, currentLevel: 1 },
        }
      }
    }
  }

  return {
    state: {
      ...state,
      total_xp: state.total_xp + xpAwarded,
      topics: nextTopics,
    },
    xpAwarded,
    nCorrect,
  }
}

// ─── opinion builder ─────────────────────────────────────────────────────────
// Mirrors public.complete_opinion_builder's replay rule (flag already
// completed -> success, xpAwarded 0, no write) and its XP rule (base +
// bonus iff is_custom AND length >= 50, one number, 100/300/0 on replay).
//
// Writes the flag ONLY into state.opinion_builders — NEVER xpEarned. Per
// spec §6.4 this is the one field in this chunk with real smuggling motive
// (validateEnvelope's banned-XP-key scan covers state.topics only) and no
// automated gate stands behind it, so it must never happen here.

export function completeOpinionBuilder(state, topicId, obId, coldTake, evolvedTake, isCustom) {
  const already = state.opinion_builders?.[obId]?.completed === true
  if (already) {
    return { state, xpAwarded: 0 }
  }

  const bonusQualifies = isCustom && evolvedTake.length >= OB_BONUS_MIN_LENGTH
  const xpAwarded = XP_AWARDS.opinion_builder + (bonusQualifies ? XP_AWARDS.opinion_builder_bonus : 0)

  const takeEntry = {
    opinion_builder_id: obId,
    topic_id: topicId,
    cold_take: coldTake,
    evolved_take: evolvedTake,
    is_custom: isCustom,
  }

  return {
    state: {
      ...state,
      total_xp: state.total_xp + xpAwarded,
      opinion_builders: {
        ...state.opinion_builders,
        [obId]: { completed: true },
      },
      evolved_takes: [...(state.evolved_takes ?? []), takeEntry],
    },
    xpAwarded,
  }
}

// Derives a completed OB's xpEarned for the view at MAPPING time — never
// stored (spec §6.4 "Guest per-OB xpEarned is derived, never stored"). Same
// rule the server uses: is_custom && evolved_take.length >= 50 -> 300, else
// 100. `takeEntry` is one of state.evolved_takes' entries, or undefined.
export function deriveObXp(takeEntry) {
  if (!takeEntry) return 0
  const bonusQualifies = takeEntry.is_custom && (takeEntry.evolved_take?.length ?? 0) >= OB_BONUS_MIN_LENGTH
  return XP_AWARDS.opinion_builder + (bonusQualifies ? XP_AWARDS.opinion_builder_bonus : 0)
}
