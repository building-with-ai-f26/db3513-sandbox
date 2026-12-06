const crypto = require('crypto');
const path = require('path');
const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const {
  loadAccountSetup,
  saveAccountSetup,
  deleteExpiredAccountSessions,
  saveShortlist,
  listShortlists,
  getShortlist,
  renameShortlist,
  deleteShortlist,
  saveFilm,
  listSavedFilms,
  deleteSavedFilm,
} = require('./store');
const { createAccountRouter, readAccount } = require('./accounts');
const { readSavedShortlist, readShortlistName, readSavedFilm } = require('./saved-shortlists');
const { SUBGENRES, readSubgenres, filterBySubgenres, listSubgenres } = require('./subgenres');
const { readFilmPeople, filterByFilmPeople } = require('./film-people');
const { ensureSchema, closePool } = require('./db');
const { createTmdbClient } = require('./tmdb');
const { buildShortlist, MOODS, QUIZ_PICKS, QUIZ_EFFORT } = require('./shortlist');
const {
  readAnswers,
  readStoredQuiz,
  describeViewer,
  buildQuizCandidates,
  GENRES,
  ERAS,
  SERVICES,
  REGIONS,
} = require('./quiz');
const { createPostHogLogger } = require('./posthog-logs');
const { limitRequests, limitPerVisitor } = require('./rate-limits');

const PORT = process.env.PORT || 3000;
const IS_PUBLIC = process.env.PUBLIC_DEPLOY === 'true';
const ONE_MINUTE_MS = 60 * 1000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const POSTHOG_KEY = process.env.POSTHOG_PROJECT_TOKEN;
const POSTHOG_HOST = process.env.POSTHOG_HOST;

for (const key of ['POSTHOG_PROJECT_TOKEN', 'POSTHOG_HOST']) {
  if (!process.env[key] && process.env.NODE_ENV !== 'production') {
    console.warn(`${key} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${key} is configured`);
  }
}

const { logger: posthogLogger, shutdown: shutdownPostHogLogs } = createPostHogLogger();

function emitPostHogLog(record) {
  try {
    posthogLogger?.emit(record);
  } catch (error) {
    console.warn('PostHog log emission failed.');
  }
}

const app = express();
app.disable('x-powered-by');
// Render sits in front of the app, so the visitor's own IP is the one it forwards.
if (IS_PUBLIC) app.set('trust proxy', 1);

// Basic browser protections on every response: the site can't be framed by another site
// (clickjacking), files aren't reinterpreted as another type, and full URLs don't leak to other sites.
app.use((req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });
  next();
});

// A browser always says where a request came from. Changes sent from another site are refused,
// on top of the SameSite cookies, so no other site can act as a signed-in visitor.
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];
function isSameSite(origin, host) {
  try {
    return new URL(origin).host === host;
  } catch (error) {
    return false;
  }
}
app.use('/api', (req, res, next) => {
  const { origin } = req.headers;
  if (SAFE_METHODS.includes(req.method) || !origin || isSameSite(origin, req.headers.host)) {
    next();
    return;
  }
  res.status(403).json({ error: 'That request came from another site, so it was refused.' });
});

// Tests swap these for fakes, so no test makes a paid call.
app.locals.createTmdb = () => createTmdbClient(process.env.TMDB_API_TOKEN);
app.locals.createClaude = () => new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Everything in public/ is sent to the browser, so secrets must never go there.
app.use(express.static(path.join(__dirname, '..', 'public')));

// Provides browser-safe PostHog settings without exposing any server credentials.
app.get('/api/posthog-config', (req, res) => {
  res.json({
    projectToken: POSTHOG_KEY,
    host: POSTHOG_HOST,
    development: process.env.NODE_ENV !== 'production',
  });
});

// Reports only whether each key is set, never the key itself.
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    keys: {
      tmdb: Boolean(process.env.TMDB_API_TOKEN),
      anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
      model: Boolean(process.env.ANTHROPIC_MODEL),
    },
  });
});

app.use('/api/setup', readAccount);

const limitSearches = limitRequests(20, ONE_MINUTE_MS);
// Every shortlist is a paid Claude call, so this caps what the public site can spend.
// Each visitor also gets a share of it, so one person can't use up the day for everyone.
const limitDailyShortlists = [limitRequests(50, ONE_DAY_MS), limitPerVisitor(20, ONE_DAY_MS)];
// Slows down anyone guessing passwords. Per account, accounts.js also locks sign-in after repeated misses.
const limitAccountAttempts = [limitRequests(300, ONE_MINUTE_MS), limitPerVisitor(60, ONE_MINUTE_MS)];
// Person search runs as people type, so it gets more room than shortlist searches.
const limitPeopleSearches = [limitRequests(600, ONE_MINUTE_MS), limitPerVisitor(120, ONE_MINUTE_MS)];
const MIN_PEOPLE_QUERY_LENGTH = 2;
const MAX_PEOPLE_QUERY_LENGTH = 100;

// Suggestions for the "Actor or director" refine field.
app.get('/api/people', limitPeopleSearches, async (req, res) => {
  const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
  if (query.length < MIN_PEOPLE_QUERY_LENGTH || query.length > MAX_PEOPLE_QUERY_LENGTH) {
    res.json({ people: [] });
    return;
  }
  if (!process.env.TMDB_API_TOKEN) {
    res.status(503).json({ error: 'TMDB_API_TOKEN is not set in .env yet.' });
    return;
  }
  const tmdb = app.locals.createTmdb();
  try {
    res.json({ people: await tmdb.searchPeople(query) });
  } catch (error) {
    res.status(502).json({ error: error.message });
  } finally {
    tmdb.saveCache();
  }
});

// Narrows candidates to the asked-for people first (strictly), then to subgenres (with a fallback).
function refineCandidates(candidates, { filmPeople, subgenres }) {
  return filterBySubgenres(filterByFilmPeople(candidates, filmPeople), subgenres);
}

app.use('/api/account', createAccountRouter({ secureCookies: IS_PUBLIC, limitAttempts: limitAccountAttempts }));
app.use(['/api/shortlists', '/api/saved-films'], readAccount);

function requireAccount(req, res, next) {
  if (req.user) {
    next();
    return;
  }
  res.status(401).json({ error: 'Sign in to use your account.' });
}

function moodName(id) {
  return MOODS.find((mood) => mood.id === id)?.name ?? '';
}

app.get('/api/shortlists', requireAccount, async (req, res) => {
  const saved = await listShortlists(req.user.id);
  res.json({
    shortlists: saved.map(({ id, createdAt, details }) => ({
      id,
      createdAt,
      name: details.name ?? null,
      mood: moodName(details.mood),
      viewers: details.viewers,
      titles: details.picks.map((pick) => pick.title),
    })),
  });
});

// Saving is the person's choice, so the browser sends back the shortlist they chose to keep.
app.post('/api/shortlists', requireAccount, express.json({ limit: '100kb' }), async (req, res) => {
  let details;
  try {
    details = readSavedShortlist(req.body, MOODS.map((mood) => mood.id), SUBGENRES.map((subgenre) => subgenre.id));
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  const id = crypto.randomUUID();
  await saveShortlist({ id, userId: req.user.id, details });
  res.json({ id });
});

app.get('/api/shortlists/:id', requireAccount, async (req, res) => {
  const saved = await getShortlist(req.user.id, req.params.id);
  if (!saved) {
    res.status(404).json({ error: "That shortlist isn't saved to your account." });
    return;
  }
  res.json({ id: saved.id, createdAt: saved.createdAt, ...saved.details, moodName: moodName(saved.details.mood) });
});

app.patch('/api/shortlists/:id', requireAccount, express.json(), async (req, res) => {
  let name;
  try {
    name = readShortlistName(req.body?.name);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  if (!(await renameShortlist(req.user.id, req.params.id, name))) {
    res.status(404).json({ error: "That shortlist isn't saved to your account." });
    return;
  }
  res.json({ name });
});

app.delete('/api/shortlists/:id', requireAccount, async (req, res) => {
  if (!(await deleteShortlist(req.user.id, req.params.id))) {
    res.status(404).json({ error: "That shortlist isn't saved to your account." });
    return;
  }
  res.json({ deleted: true });
});

// Films saved for later, one at a time from a pick card.
app.get('/api/saved-films', requireAccount, async (req, res) => {
  res.json({ films: await listSavedFilms(req.user.id) });
});

app.put('/api/saved-films/:id', requireAccount, express.json({ limit: '20kb' }), async (req, res) => {
  let film;
  try {
    film = readSavedFilm(req.body);
    if (String(film.id) !== req.params.id) throw new Error("That film can't be saved.");
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  await saveFilm({ userId: req.user.id, film });
  res.json({ saved: true });
});

app.delete('/api/saved-films/:id', requireAccount, async (req, res) => {
  const filmId = Number(req.params.id);
  if (!Number.isInteger(filmId) || !(await deleteSavedFilm(req.user.id, filmId))) {
    res.status(404).json({ error: "That film isn't saved to your account." });
    return;
  }
  res.json({ deleted: true });
});

function missingKeysError() {
  if (!process.env.TMDB_API_TOKEN) return 'TMDB_API_TOKEN is not set in .env yet.';
  if (!process.env.ANTHROPIC_API_KEY || !process.env.ANTHROPIC_MODEL) {
    return 'ANTHROPIC_API_KEY and ANTHROPIC_MODEL must be set in .env.';
  }
  return null;
}

// Quiz answers live in the browser when signed out; signed in, they're kept with the account.
app.get('/api/setup/quiz', requireAccount, async (req, res) => {
  res.json({ quiz: (await loadAccountSetup(req.user.id))?.quiz ?? null });
});

app.put('/api/setup/quiz', requireAccount, express.json(), async (req, res) => {
  let quiz;
  try {
    quiz = readStoredQuiz(req.body?.quiz);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  await saveAccountSetup(req.user.id, { quiz });
  res.json({ quiz });
});

function isEmptySetup(setup) {
  return !setup?.quiz;
}

// Right after signing in: an account with no setup yet takes this browser's.
// An account that already has one keeps it, so nothing is overwritten.
app.post('/api/setup/adopt', requireAccount, express.json(), async (req, res) => {
  if (!isEmptySetup(await loadAccountSetup(req.user.id))) {
    res.json({ adopted: false });
    return;
  }
  let quiz = null;
  try {
    if (req.body?.quiz) quiz = readStoredQuiz(req.body.quiz);
  } catch (error) {
    // Unusable answers are left behind, the same as having none.
  }
  if (!quiz) {
    res.json({ adopted: false });
    return;
  }
  await saveAccountSetup(req.user.id, { quiz });
  res.json({ adopted: true });
});

app.get('/api/options', (req, res) => {
  res.json({
    services: SERVICES.map(({ id, name }) => ({ id, name })),
    regions: REGIONS,
    moods: MOODS,
    genres: GENRES,
    eras: ERAS,
    subgenres: listSubgenres(),
  });
});

// No uploads and nothing saved: the answers arrive with the request and are gone after it.
app.post('/api/quiz-shortlist', limitSearches, limitDailyShortlists, express.json(), async (req, res) => {
  let answers;
  let subgenres;
  let filmPeople;
  try {
    answers = readAnswers(req.body);
    subgenres = readSubgenres(req.body?.subgenres);
    filmPeople = readFilmPeople(req.body?.withPeople);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  const keysError = missingKeysError();
  if (keysError) {
    res.status(503).json({ error: keysError });
    return;
  }

  const tmdb = app.locals.createTmdb();
  try {
    const built = await buildQuizCandidates({ ...answers, tmdb, subgenres, filmPeople });
    const { candidates, relaxed } = refineCandidates(built.candidates, { filmPeople, subgenres });
    const { stats } = built;
    const { picks, backups } = await buildShortlist({
      candidates,
      people: answers.people.map(describeViewer),
      mood: answers.mood,
      subgenres,
      filmPeople,
      maxPicks: QUIZ_PICKS,
      effort: QUIZ_EFFORT,
      model: process.env.ANTHROPIC_MODEL,
      claude: app.locals.createClaude(),
    });
    emitPostHogLog({
      severityText: 'INFO',
      body: 'shortlist generation completed',
      attributes: {
        event: 'shortlist_generation_completed',
        workflow: 'quiz',
        candidate_count: candidates.length,
        pick_count: picks.length,
      },
    });
    res.json({
      picks,
      backups,
      candidateCount: candidates.length,
      stats,
      subgenres: subgenres.map((subgenre) => subgenre.id),
      subgenresRelaxed: relaxed,
      withPeople: filmPeople,
    });
  } catch (error) {
    emitPostHogLog({
      severityText: 'ERROR',
      body: 'shortlist generation failed',
      attributes: {
        event: 'shortlist_generation_failed',
        workflow: 'quiz',
        error_type: error.constructor?.name || 'Error',
      },
    });
    res.status(502).json({ error: error.message });
  } finally {
    tmdb.saveCache();
  }
});

// 127.0.0.1 means only this laptop can reach the app. The public host needs 0.0.0.0.
async function start() {
  // Creates the account tables on first run; a no-op without DATABASE_URL.
  await ensureSchema();
  const server = app.listen(PORT, IS_PUBLIC ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`The Shortlist is running on port ${PORT}`);
  });

  let isShuttingDown = false;
  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    server.close(async () => {
      try {
        await shutdownPostHogLogs();
      } catch (error) {
        console.warn('PostHog log exporter shutdown failed.');
      }
      await closePool();
      process.exit(0);
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  setInterval(() => deleteExpiredAccountSessions().catch(() => {}), ONE_HOUR_MS);
}

if (require.main === module) {
  start().catch((error) => {
    console.error(`The Shortlist could not start: ${error.message}`);
    process.exit(1);
  });
}

module.exports = app;
