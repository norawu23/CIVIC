# CIVIC

**Practice disagreeing well.** CIVIC is a civics-education web app for teenagers. It treats
"forming an informed opinion on a contested issue" as a skill you can practice, the way you'd
practice a language.

**Try it:** https://civic-app-three.vercel.app/ (works in any phone or laptop browser; no account needed)

## What it does

CIVIC covers five topics: immigration, taxes, gerrymandering, gun rights, and climate change.
Each topic follows the same path, from vocabulary up to an opinion you write yourself:

1. **Flashcards**: the vocabulary you need before you can have an informed opinion.
2. **A short quiz**: checks that the vocabulary stuck.
3. **Contested-issue cards**: short reads that lay out a real tension in the topic, written so
   neither side is a strawman.
4. **The Opinion Builder**: an 8-step guided flow. You give a gut reaction, react to the
   contested-issue cards, see the strongest version of the *opposite* view, then record where
   you've actually landed. That "evolved take" is saved next to your gut reaction, so you can
   see how your thinking changed.
5. **Current-events cards and a final quiz**: sourced, dated cards tying the topic to the news.

The app never tells you what to think. Opinions are never scored right or wrong; what's being
taught is the *process* of forming a considered opinion.

On top of that: XP and daily streaks to keep you coming back, and a guest mode. You can use
the app without an account, and your progress carries over automatically if you sign up later.

## How it's built

- **Front end:** React + Vite, as a progressive web app (installable to a phone's home screen,
  no app store needed). Hosted on Vercel.
- **Back end:** Supabase (a hosted PostgreSQL database with sign-in built in).
  - Every table is protected by row-level security rules, so each user can only read and
    change their own data.
  - Scores, XP and streaks can only be changed through server-side database functions, so the
    app can't be tricked into awarding points it shouldn't.
- **Tests:** 240+ automated tests for the app, plus database test suites that check the
  security rules, run on every push by GitHub Actions.

Design documents are in [`docs/`](docs/): [`ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the
overall design, and [`docs/specs/`](docs/specs/) has the detailed spec for each part.

## Run it yourself

You need [Node.js](https://nodejs.org/) 22 or newer, and a free [Supabase](https://supabase.com/) project.

1. **Get the code and install dependencies:**
   ```bash
   git clone https://github.com/norawu23/CIVIC.git
   cd civic
   npm install
   ```
2. **Set up the database.** In your Supabase project's SQL editor, run each file in
   [`supabase/migrations/`](supabase/migrations/) in number order (`0001` first). Then load the
   lesson content: run `node scripts/content/seed.mjs --out seed.sql` and run `seed.sql` in the SQL editor too.
3. **Connect the app to your database.** Copy `.env.example` to `.env.local` and fill in your
   project's URL and anon (public) key from Supabase → Project Settings → API.
4. **Start it:**
   ```bash
   npm run dev
   ```
   Then open the address it prints (usually http://localhost:5173).

### Useful commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs the app locally, reloading as you edit |
| `npm test` | Runs the app's automated tests |
| `npm run lint` | Checks code style |
| `npm run build` | Builds the production version into `dist/` |
| `npm run content:validate` | Checks the lesson content files for mistakes |
| `npm run content:seed` | Prints the SQL that loads lesson content into the database |

## Credits

Built by Nora Wu for the 2026 Congressional App Challenge, with AI coding assistance
(Claude Code).

## License

[MIT](LICENSE)
