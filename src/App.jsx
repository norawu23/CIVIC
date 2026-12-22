import { useState } from 'react'
import { useAuth } from './hooks/useAuth'
import { useProgress } from './hooks/useProgress'
import { TOPICS } from './data/topics.js'
import HomeScreen from './screens/HomeScreen'
import LearnScreen from './screens/LearnScreen'
import OpinionBuilderScreen from './screens/OpinionBuilderScreen'
import OpinionHubScreen from './screens/OpinionHubScreen'
import ProfileScreen from './screens/ProfileScreen'
import LessonScreen from './screens/LessonScreen'
import QuizScreen from './screens/QuizScreen'
import Level2Screen from './screens/Level2Screen'
import Level3Screen from './screens/Level3Screen'
import WelcomeScreen from './screens/WelcomeScreen'
import PrivacyScreen from './screens/PrivacyScreen'
import SaveProgressModal from './screens/SaveProgressModal'
import AdminScreen from './screens/AdminScreen'
import CarryoverBanner from './components/CarryoverBanner'

// The app frame, extracted from the identical `<div style={styles.app}>` that
// every early return below already opened (C3 spec §2). This file has no
// router — it is an early-return screen switch — so a banner mounted only in
// the final return would vanish the moment the user opened a lesson or a quiz,
// which is precisely where a persistent "your guest progress is not saved yet"
// banner has to stay on screen. Wrapping every return in one Shell is what
// makes the banner survive the switch. Screen call signatures do not move.
function Shell({ carryover, children }) {
  return (
    <div style={styles.app}>
      <CarryoverBanner carryover={carryover} />
      {children}
    </div>
  )
}

function LockedOpinionScreen({ topicTitle, flashcardsDone, quizDone, onNavigate }) {
  return (
    <div style={lockedStyles.screen}>
      <div style={lockedStyles.header}>
        <p style={lockedStyles.headerEyebrow}>What Do You Think?</p>
        <p style={lockedStyles.headerTitle}>Opinion Builder</p>
      </div>

      <div style={lockedStyles.body}>
        <div style={lockedStyles.lockCircle}>🔒</div>
        <h2 style={lockedStyles.heading}>Finish Level 1 first</h2>
        <p style={lockedStyles.sub}>
          Complete the {topicTitle} flashcards and quiz to unlock the Opinion Builder.
        </p>

        <div style={lockedStyles.checklist}>
          <div style={lockedStyles.checkRow}>
            <span style={{ ...lockedStyles.checkIcon, color: flashcardsDone ? '#16a34a' : '#9ca3af' }}>
              {flashcardsDone ? '✓' : '○'}
            </span>
            <span style={{ ...lockedStyles.checkLabel, color: flashcardsDone ? '#111827' : '#6b7280' }}>
              {topicTitle} flashcards
            </span>
          </div>
          <div style={lockedStyles.checkRow}>
            <span style={{ ...lockedStyles.checkIcon, color: quizDone ? '#16a34a' : '#9ca3af' }}>
              {quizDone ? '✓' : '○'}
            </span>
            <span style={{ ...lockedStyles.checkLabel, color: quizDone ? '#111827' : '#6b7280' }}>
              {topicTitle} Level 1 Quiz
            </span>
          </div>
        </div>

        <button style={lockedStyles.btn} onClick={() => onNavigate('lesson')}>
          {flashcardsDone ? 'Go to quiz →' : 'Start lesson →'}
        </button>
      </div>
    </div>
  )
}

const lockedStyles = {
  screen: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    overflow: 'hidden',
    minHeight: 0,
    background: '#f5f7fa',
    fontFamily: 'sans-serif',
  },
  header: {
    background: '#1A3C5E',
    padding: '1.25rem 1.25rem 1rem',
    flexShrink: 0,
  },
  headerEyebrow: {
    margin: '0 0 0.2rem',
    fontSize: '0.7rem',
    fontWeight: '600',
    color: 'rgba(255,255,255,0.6)',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
  },
  headerTitle: {
    margin: 0,
    fontSize: '1rem',
    fontWeight: '700',
    color: '#ffffff',
  },
  body: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '2.5rem 1.5rem',
    gap: '0.75rem',
    overflowY: 'auto',
    minHeight: 0,
  },
  lockCircle: {
    fontSize: '3rem',
    lineHeight: 1,
    marginBottom: '0.5rem',
  },
  heading: {
    margin: 0,
    fontSize: '1.4rem',
    fontWeight: '700',
    color: '#1A3C5E',
  },
  sub: {
    margin: '0 0 0.5rem',
    fontSize: '0.9rem',
    color: '#6b7280',
    textAlign: 'center',
    lineHeight: 1.55,
    maxWidth: '280px',
  },
  checklist: {
    width: '100%',
    maxWidth: '280px',
    background: '#ffffff',
    border: '1px solid #e5e7eb',
    borderRadius: '12px',
    padding: '0.875rem 1rem',
    display: 'flex',
    flexDirection: 'column',
    gap: '0.625rem',
    marginBottom: '0.5rem',
  },
  checkRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.75rem',
  },
  checkIcon: {
    fontSize: '1rem',
    fontWeight: '700',
    width: '20px',
    textAlign: 'center',
    flexShrink: 0,
  },
  checkLabel: {
    fontSize: '0.875rem',
    fontWeight: '500',
  },
  btn: {
    marginTop: '0.25rem',
    padding: '0.875rem 2rem',
    background: '#1A3C5E',
    color: '#ffffff',
    border: 'none',
    borderRadius: '12px',
    fontSize: '0.95rem',
    fontWeight: '600',
    cursor: 'pointer',
  },
}

const TABS = [
  { id: 'home', label: 'Home' },
  { id: 'learn', label: 'Learn' },
  { id: 'opinion', label: 'Opinion' },
  { id: 'profile', label: 'Profile' },
]

function App() {
  const [activeTab, setActiveTab] = useState('home')
  const [currentScreen, setCurrentScreen] = useState(null) // null | 'lesson' | 'quiz' | 'level2' | 'ob2' | 'level3' | 'privacy'
  const [activeTopic, setActiveTopic] = useState('immigration')
  const [showWelcome, setShowWelcome] = useState(() => !localStorage.getItem('hasSeenWelcome'))
  const [showSaveModal, setShowSaveModal] = useState(false)

  const { user, isAdmin, signUp, signIn, signOut } = useAuth()
  const { progress, carryover, completeFlashcards, completeQuiz, completeOpinionBuilder } = useProgress(user)

  // Derive topic-specific values from the active topic
  const topicStaticData = TOPICS[activeTopic]
  const topicTitle = topicStaticData?.title ?? activeTopic
  const ob1Id = topicStaticData?.opinionBuilders?.[0]?.id
  const ob2Id = topicStaticData?.opinionBuilders?.[1]?.id

  const topicProgress = progress.topics[activeTopic] ?? {}
  const l1Progress = topicProgress.levels?.['1'] ?? {}
  const flashcardsDone = l1Progress.flashcardsComplete ?? false
  const quizDone = l1Progress.quizComplete ?? false
  const ob1Done = ob1Id ? (progress.opinionBuilders?.[ob1Id]?.completed ?? false) : false

  // Navigate to the right screen based on where the user is in the chosen topic's curriculum
  const handleTopicSelect = (topicId) => {
    const topicData = progress.topics[topicId]
    if (!topicData?.unlocked) return

    const staticData = TOPICS[topicId]
    const topicOb1Id = staticData?.opinionBuilders?.[0]?.id
    const tl1 = topicData.levels?.['1'] ?? {}
    const tl3 = topicData.levels?.['3'] ?? {}
    const topicOb1Done = topicOb1Id
      ? (progress.opinionBuilders?.[topicOb1Id]?.completed ?? false)
      : false

    setActiveTopic(topicId)

    if (tl3.quizComplete) return  // all done — stay on Home
    if (topicOb1Done) { setCurrentScreen('level3'); return }
    if (tl1.quizComplete) { setCurrentScreen(null); setActiveTab('opinion'); return }
    if (tl1.flashcardsComplete) { setCurrentScreen('quiz'); return }
    setCurrentScreen('lesson')
  }

  // Silently redirect anyone who somehow reaches the admin screen without the
  // flag. Derived during render rather than corrected by a setState effect:
  // the effect version rendered one frame of the wrong screen before its
  // cascading re-render landed. effectiveScreen/effectiveTab are what the rest
  // of this render reads, so a non-admin holding currentScreen === 'admin'
  // lands back on home exactly as before — observable behaviour unchanged.
  const adminDenied = currentScreen === 'admin' && !isAdmin
  const effectiveScreen = adminDenied ? null : currentScreen
  const effectiveTab = adminDenied ? 'home' : activeTab

  // Gated at the navigation site too, so `currentScreen` never even holds
  // 'admin' for a non-admin — the render-site check above is the backstop.
  const handleOpenAdmin = () => {
    if (isAdmin) setCurrentScreen('admin')
  }

  if (effectiveScreen === 'admin' && isAdmin) {
    return (
      <Shell carryover={carryover}>
        <AdminScreen isAdmin={isAdmin} onBack={() => setCurrentScreen(null)} />
      </Shell>
    )
  }

  // Privacy sits ABOVE the welcome return on purpose: currentScreen is App
  // state initialized before the welcome branch renders, so this one overlay
  // serves the welcome link, the auth screen link, and the profile link alike
  // (F2a spec; onBack falls through to whichever branch the user came from).
  if (currentScreen === 'privacy') {
    return (
      <Shell carryover={carryover}>
        <PrivacyScreen onBack={() => setCurrentScreen(null)} />
      </Shell>
    )
  }

  if (showWelcome) {
    return (
      <Shell carryover={carryover}>
        <WelcomeScreen
          onCreateAccount={() => {
            localStorage.setItem('hasSeenWelcome', '1')
            setShowWelcome(false)
            setActiveTab('profile')
          }}
          onContinueAsGuest={() => {
            localStorage.setItem('hasSeenWelcome', '1')
            setShowWelcome(false)
          }}
          onOpenPrivacy={() => setCurrentScreen('privacy')}
        />
      </Shell>
    )
  }

  // The completion call sites below attach `.catch(() => {})` to the write
  // promises. performWrite deliberately rejects after dispatching WRITE_ERROR,
  // so the store has ALREADY recorded the failure in status/lastError —
  // rendering it is D1's job, not this call site's. The catch exists purely so
  // a deliberate rejection is not an unhandled promise rejection. (The opinion
  // builder is the exception: it consumes its promise and handles rejection
  // itself, per spec §5.0.)
  if (effectiveScreen === 'lesson') {
    return (
      <Shell carryover={carryover}>
        <LessonScreen
          topicId={activeTopic}
          initialCompleted={flashcardsDone}
          onFlashcardsComplete={() => completeFlashcards(activeTopic, 1).catch(() => {})}
          onBack={() => setCurrentScreen(null)}
          onNavigate={setCurrentScreen}
        />
      </Shell>
    )
  }

  if (effectiveScreen === 'quiz') {
    return (
      <Shell carryover={carryover}>
        <QuizScreen
          topicId={activeTopic}
          onQuizComplete={(answers) => completeQuiz(activeTopic, 1, answers).catch(() => {})}
          onBack={() => setCurrentScreen('lesson')}
          onHome={() => setCurrentScreen('level2')}
        />
      </Shell>
    )
  }

  if (effectiveScreen === 'level2') {
    return (
      <Shell carryover={carryover}>
        <Level2Screen
          topicId={activeTopic}
          onBack={() => setCurrentScreen(null)}
          onComplete={() => { setCurrentScreen(null); setActiveTab('opinion') }}
        />
      </Shell>
    )
  }

  if (effectiveScreen === 'ob2') {
    return (
      <Shell carryover={carryover}>
        <OpinionBuilderScreen
          topicId={activeTopic}
          obIndex={1}
          onOpinionComplete={(coldTake, evolvedTake, isCustom) =>
            completeOpinionBuilder(activeTopic, ob2Id, coldTake, evolvedTake, isCustom)
          }
          onComplete={() => setCurrentScreen(null)}
        />
      </Shell>
    )
  }

  if (effectiveScreen === 'level3') {
    return (
      <Shell carryover={carryover}>
        <Level3Screen
          topicId={activeTopic}
          onBack={() => setCurrentScreen(null)}
          onComplete={(answers) => {
            completeQuiz(activeTopic, 3, answers).catch(() => {})
            setCurrentScreen(null)
            setActiveTab('home')
          }}
        />
      </Shell>
    )
  }

  const renderScreen = () => {
    switch (effectiveTab) {
      case 'home':
        return (
          <HomeScreen
            progress={progress}
            onTopicSelect={handleTopicSelect}
            activeTopic={activeTopic}
          />
        )
      case 'learn':
        return (
          <LearnScreen
            topicId={activeTopic}
            progress={progress}
            onNavigate={setCurrentScreen}
          />
        )
      case 'opinion':
        if (!quizDone) {
          return (
            <LockedOpinionScreen
              topicTitle={topicTitle}
              flashcardsDone={flashcardsDone}
              quizDone={quizDone}
              onNavigate={setCurrentScreen}
            />
          )
        }
        if (ob1Done) {
          return (
            <OpinionHubScreen
              topicId={activeTopic}
              ob1Progress={progress.opinionBuilders[ob1Id]}
              ob2Progress={progress.opinionBuilders[ob2Id]}
              onStartOB2={() => setCurrentScreen('ob2')}
            />
          )
        }
        return (
          <OpinionBuilderScreen
            topicId={activeTopic}
            obIndex={0}
            onOpinionComplete={(coldTake, evolvedTake, isCustom) =>
              completeOpinionBuilder(activeTopic, ob1Id, coldTake, evolvedTake, isCustom)
            }
            onComplete={() => {
              setCurrentScreen('level3')
              if (!user && !localStorage.getItem('hasSeenSaveModal')) {
                localStorage.setItem('hasSeenSaveModal', '1')
                setShowSaveModal(true)
              }
            }}
          />
        )
      case 'profile':
        return (
          <ProfileScreen
            user={user}
            progress={progress}
            signUp={signUp}
            signIn={signIn}
            signOut={signOut}
            isAdmin={isAdmin}
            onOpenAdmin={handleOpenAdmin}
            onOpenPrivacy={() => setCurrentScreen('privacy')}
          />
        )
    }
  }

  return (
    <Shell carryover={carryover}>
      <main style={styles.main}>
        {renderScreen()}
      </main>

      {/* The nav only renders when effectiveScreen is null, so clearing
          currentScreen here is a no-op in every ordinary case — it exists so
          that a denied admin screen (currentScreen still 'admin', rendered as
          home) cannot pin the tab bar to home. The old setState effect used to
          clear it; deriving instead means clearing it on the next real
          navigation. */}
      <nav style={styles.nav}>
        {TABS.map(tab => (
          <button
            key={tab.id}
            onClick={() => { setCurrentScreen(null); setActiveTab(tab.id) }}
            style={{
              ...styles.navButton,
              ...(effectiveTab === tab.id ? styles.navButtonActive : {}),
            }}
          >
            <span style={{
              ...styles.navDot,
              opacity: effectiveTab === tab.id ? 1 : 0,
            }} />
            {tab.label}
          </button>
        ))}
      </nav>

      {showSaveModal && (
        <SaveProgressModal
          onCreateAccount={() => {
            setShowSaveModal(false)
            setActiveTab('profile')
          }}
          onDismiss={() => setShowSaveModal(false)}
        />
      )}
    </Shell>
  )
}

const styles = {
  app: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    maxWidth: '480px',
    margin: '0 auto',
    fontFamily: 'sans-serif',
    // Navy, not the light page color: the only place this background is ever
    // visible is the safe-area padding strips below (notched iPhones), and
    // every screen tops out in navy — a light strip there reads as a stray
    // white box above the header (worst on the all-navy welcome screen).
    background: 'var(--color-navy)',
    position: 'relative',
    // Keep content clear of the notch / status bar and rounded corners on
    // notched iPhones (viewport-fit=cover draws under them; the bottom nav
    // already handles safe-area-inset-bottom).
    paddingTop: 'env(safe-area-inset-top)',
    paddingLeft: 'env(safe-area-inset-left)',
    paddingRight: 'env(safe-area-inset-right)',
  },
  main: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    background: '#f5f7fa',
  },
  nav: {
    display: 'flex',
    backgroundColor: 'var(--color-navy)',
    paddingTop: '0.375rem',
    paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom))',
    flexShrink: 0,
  },
  navButton: {
    flex: 1,
    background: 'none',
    border: 'none',
    color: 'rgba(255, 255, 255, 0.55)',
    fontSize: '0.8rem',
    fontWeight: '500',
    padding: '0.375rem 0.25rem 0.5rem',
    cursor: 'pointer',
    letterSpacing: '0.02em',
    minHeight: '44px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '4px',
  },
  navButtonActive: {
    color: '#ffffff',
    fontWeight: '600',
  },
  navDot: {
    width: '5px',
    height: '5px',
    background: 'var(--color-blue)',
    borderRadius: '50%',
    flexShrink: 0,
    transition: 'opacity 0.15s',
  },
}

export default App
