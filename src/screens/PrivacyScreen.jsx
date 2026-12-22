// PrivacyScreen — static privacy page (F2a).
//
// Every factual claim in this copy was adversarially reviewed against the
// codebase (two rounds; ledger: .claude/reviews/f2a-privacy-page.md, spec:
// docs/specs/F2a-privacy-page.md). 2026-08-20: style-only rewrite at the
// owner's request (plainer sentences, fewer em-dash asides and intensifiers);
// every reviewed claim and load-bearing qualifier preserved. The page's
// premise is literal truth about what the app does TODAY — if a data practice
// changes, this copy changes in the same commit, and the "Last updated" date
// moves.

function Section({ title, children }) {
  return (
    <div style={styles.section}>
      <p style={styles.sectionTitle}>{title}</p>
      {children}
    </div>
  )
}

function CollectItem({ what, why }) {
  return (
    <div style={styles.collectItem}>
      <p style={styles.collectWhat}>{what}</p>
      <p style={styles.collectWhy}>{why}</p>
    </div>
  )
}

function PrivacyScreen({ onBack }) {
  return (
    <div style={styles.screen}>
      <div style={styles.header}>
        <button style={styles.backBtn} onClick={onBack}>←</button>
        <div>
          <p style={styles.headerEyebrow}>Privacy</p>
          <p style={styles.headerTitle}>Your privacy on CIVIC</p>
        </div>
      </div>

      <div style={styles.body}>
        <p style={styles.p}>
          CIVIC is built for teenagers who want to think through political topics honestly.
          This page explains, in plain language, what information the app collects, why, and
          who can see it.
        </p>
        <p style={styles.p}>
          One thing to know up front: CIVIC is built and run by one person, a high school
          student. So when this page says "we," it means me. Everything on this page is
          meant to be true as written. If you find something that isn't, email me and I'll
          fix it.
        </p>

        <Section title="Who CIVIC is for">
          <p style={styles.p}>
            CIVIC is meant for teenagers 14 and older. Right now the app does not ask for
            your age or check it. An age screen is one of the next things on my list, and
            this page will be updated when it exists.
          </p>
        </Section>

        <Section title="If you use CIVIC as a guest">
          <p style={styles.p}>
            Nothing leaves your device. Your progress, XP, and quiz results are saved in
            your own browser, not on our servers. We can't see them even if we wanted to.
          </p>
          <p style={styles.p}>
            What happens to that progress if you get an account depends on how you do it:
          </p>
          <ul style={styles.ul}>
            <li style={styles.li}>
              <strong>If you create your account on this device</strong>, your guest
              progress is normally copied to the new account right after signup, so it
              isn't lost. If the copy can't happen right away (for example, you finish
              signing up another day), the app asks you before copying.
            </li>
            <li style={styles.li}>
              <strong>If you sign in to an account that already exists</strong>, on a
              device that has guest progress on it, the app always asks first. Someone
              signing in to their own account can't quietly take over your guest work.
            </li>
            <li style={styles.li}>
              <strong>One thing to know on a shared device:</strong> creating a{' '}
              <em>brand-new</em> account brings over whatever guest progress is on that
              device, without asking. That is what makes signup smooth for the person who
              did the work, but it means that if you've built up progress as a guest on a
              shared device, you should make it your account before someone else makes it
              theirs.
            </li>
          </ul>
        </Section>

        <Section title="If you create an account — what we collect, and why">
          <CollectItem
            what="Your email, a username you choose, and a password (we store a scrambled version of the password, never the password itself)"
            why="To create and secure your account, and to log you back in."
          />
          <CollectItem
            what="Small profile details you set yourself — your avatar pick and the date you joined"
            why="So your profile looks like yours."
          />
          <CollectItem
            what="Your learning progress — XP, streaks, which lessons and quizzes you've completed"
            why="So your progress is saved and shows up when you come back."
          />
          <CollectItem
            what={'Your "evolved takes" — the opinions you write after working through a topic'}
            why="This is the core of CIVIC: a record of what you think, in your own words."
          />
          <CollectItem
            what={'A few basic usage records — your rough timezone and last-login date, plus a handful of named events (right now, just "guest progress was imported" and whether it worked)'}
            why="Timezone and login date make daily streaks count correctly wherever you live. The events tell me the account-creation flow is working. Tied to your account while it exists; made anonymous if you delete it."
          />
          <p style={styles.p}>
            That's the whole list. We never ask for your real name, phone number, school, or
            home address, and we don't want them in your written answers either (please
            leave them out).
          </p>
        </Section>

        <Section title="Coming soon, and what it will collect: the nuance check-in">
          <p style={styles.p}>
            I'm building a short check-in: a couple of questions about where you stand on an
            issue and what you think the other side's strongest argument is. You'd answer
            once when you start using CIVIC and again about a month later, so we can measure
            whether CIVIC helps people understand both sides better. The server side of this
            is built and tested, but the screen isn't in the app yet. When it launches:
          </p>
          <ul style={styles.ul}>
            <li style={styles.li}>
              The app privately turns your answers into a research number, so your two
              check-ins can be compared. You'll never see that number, it never affects
              your XP, and it's erased along with your answers if you delete your account.
            </li>
            <li style={styles.li}>
              You'll be able to answer without an account. This will be the one exception
              to the "nothing leaves your device as a guest" rule above, because the answer
              has to be stored so it can be compared a month later. It's stored without
              your name on it. If you answer as a guest and later create an account and
              bring your guest progress over, your earlier check-in answers get attached to
              that account. That's on purpose, so your one-month comparison survives
              signup, and they're erased with the account if you delete it.
            </li>
            <li style={styles.li}>
              To stop one person from flooding the study with fake answers, when a check-in
              is submitted <strong>without a signed-in account</strong>, the server will
              record the internet address the request came from, the hour, and a running
              count, and will refuse more than 60 an hour from the same address. The record
              is just an address, an hour, and a number. It is not connected to your
              account, your name, or your answers. Nobody using the app can read it, and
              it's kept for about two days, then cleaned out as new check-ins come in. An
              internet address can hint at roughly what city someone is in. We never look
              one up that way and have no tool that does, but I'd rather tell you it's
              possible than pretend it isn't.
            </li>
          </ul>
        </Section>

        <Section title="Who can see your information">
          <ul style={styles.ul}>
            <li style={styles.li}>
              <strong>You</strong> can always see your own account, progress, and past
              answers.
            </li>
            <li style={styles.li}>
              <strong>I</strong> can see accounts and what's written in them, because I run
              the app and need to fix problems and make sure it's used the way it's meant
              to be. I do not sell your information or share it with advertisers, and I
              never will.
            </li>
            <li style={styles.li}>
              <strong>Other users never see your writing tied to your name.</strong>{' '}
              There's no screen in the app today that shows anyone else's answers at all.
              When CIVIC starts showing how other people answered a question (a feature I'm
              building), the rule is already locked in on the server: it will only ever be
              a group summary, and only once at least 10 people have answered, so no single
              person's answer can be picked out.
            </li>
            <li style={styles.li}>
              On the app's own admin tools, only your <strong>username</strong> appears,
              never your email.
            </li>
          </ul>
        </Section>

        <Section title="Where the data lives">
          <p style={styles.p}>
            CIVIC runs on two hosting services: Supabase (the database) and Vercel (the
            website). They store data for me so the app works, but they don't get to use it
            for their own purposes. Beyond that,{' '}
            <strong>no outside company receives your data</strong>: no ad networks, no
            trackers, no analytics companies, nothing sold to anyone. If that ever changes,
            this page changes first, before the change happens.
          </p>
        </Section>

        <Section title="Deleting your account">
          <p style={styles.p}>
            Deletion is built and tested against the real system. It permanently erases
            your profile, saved progress, written takes, and check-in answers. What's
            missing is the button; I haven't built the in-app screen for it yet. Until it
            exists, email me at <strong>norajanewu@gmail.com</strong> from the address on
            your account and I'll run the deletion for you, normally within two weeks.
            (I'm a student, and sometimes away from a computer.)
          </p>
          <p style={styles.p}>
            One small thing survives deletion: anonymous usage counts, which say no more
            than "someone used the app on this day," with everything that could identify
            you removed. They are never linked back to you once your account is gone.
          </p>
        </Section>

        <Section title="A note for a younger audience — and for parents">
          <p style={styles.p}>
            CIVIC is built for teenagers, and this page is written to be readable, not
            buried in legal language. If anything here is confusing, that's on me to fix,
            not you. If a parent or guardian has questions about what CIVIC collects, they
            can email me at the address below.
          </p>
        </Section>

        <Section title="Questions or concerns">
          <p style={styles.p}>
            <strong>norajanewu@gmail.com</strong>. I check it, including while I'm away at
            school.
          </p>
        </Section>

        <p style={styles.updated}>Last updated: August 20, 2026.</p>
      </div>
    </div>
  )
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = {
  screen: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    background: 'var(--color-bg)',
    fontFamily: 'sans-serif',
  },
  header: {
    background: 'var(--color-navy)',
    padding: '1rem 1.25rem 1.25rem',
    flexShrink: 0,
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.875rem',
  },
  backBtn: {
    marginTop: '0.2rem',
    width: '36px',
    height: '36px',
    flexShrink: 0,
    background: 'rgba(255,255,255,0.15)',
    border: 'none',
    borderRadius: '10px',
    color: '#ffffff',
    fontSize: '1.1rem',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerEyebrow: {
    margin: '0 0 0.15rem',
    fontSize: '0.68rem',
    fontWeight: '600',
    color: 'rgba(255,255,255,0.55)',
    textTransform: 'uppercase',
    letterSpacing: '0.1em',
  },
  headerTitle: {
    margin: 0,
    fontSize: '1.3rem',
    fontWeight: '700',
    color: '#ffffff',
  },
  body: {
    flex: 1,
    overflowY: 'auto',
    minHeight: 0,
    padding: '1.25rem',
    paddingBottom: 'calc(2rem + env(safe-area-inset-bottom))',
  },
  section: {
    marginTop: '1.5rem',
  },
  sectionTitle: {
    margin: '0 0 0.5rem',
    fontSize: '1.05rem',
    fontWeight: '700',
    color: 'var(--color-navy)',
  },
  p: {
    margin: '0 0 0.75rem',
    fontSize: '0.9rem',
    lineHeight: 1.55,
    color: '#333',
  },
  ul: {
    margin: '0 0 0.75rem',
    paddingLeft: '1.1rem',
    display: 'flex',
    flexDirection: 'column',
    gap: '0.6rem',
  },
  li: {
    fontSize: '0.9rem',
    lineHeight: 1.55,
    color: '#333',
  },
  collectItem: {
    background: '#ffffff',
    borderRadius: '12px',
    padding: '0.75rem 0.9rem',
    marginBottom: '0.6rem',
  },
  collectWhat: {
    margin: '0 0 0.35rem',
    fontSize: '0.9rem',
    fontWeight: '700',
    lineHeight: 1.45,
    color: 'var(--color-navy)',
  },
  collectWhy: {
    margin: 0,
    fontSize: '0.85rem',
    lineHeight: 1.5,
    color: '#555',
  },
  updated: {
    margin: '2rem 0 0',
    fontSize: '0.8rem',
    color: '#888',
  },
}

export default PrivacyScreen
