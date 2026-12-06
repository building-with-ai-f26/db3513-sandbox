const fs = require('fs');
const path = require('path');
const { getPool } = require('./db');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TMDB_CACHE_FILE = path.join(DATA_DIR, 'tmdb-cache.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SHORTLISTS_FILE = path.join(DATA_DIR, 'shortlists.json');
const SAVED_FILMS_FILE = path.join(DATA_DIR, 'saved-films.json');
const ACCOUNT_SETUPS_FILE = path.join(DATA_DIR, 'account-setups.json');
// Older shortlists drop off past this, so one account can't grow without limit.
const MAX_SAVED_SHORTLISTS = 50;
const MAX_SAVED_FILMS = 200;
const UNIQUE_VIOLATION = '23505';

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

// A signed-in person's quiz answers belong to their account, so they follow them across devices.
// Postgres when DATABASE_URL is set, otherwise one JSON file keyed by user id.
async function loadAccountSetup(userId) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query('SELECT quiz FROM account_setups WHERE user_id = $1', [userId]);
    return rows[0] ?? null;
  }
  return readJson(ACCOUNT_SETUPS_FILE, {})[userId] ?? null;
}

// The table's old profiles column is left as it is, so an older build can still read it.
async function saveAccountSetup(userId, { quiz }) {
  const db = getPool();
  if (db) {
    await db.query(
      `INSERT INTO account_setups (user_id, quiz, updated_at) VALUES ($1, $2, now())
        ON CONFLICT (user_id) DO UPDATE SET quiz = $2, updated_at = now()`,
      [userId, quiz === null ? null : JSON.stringify(quiz)],
    );
    return;
  }
  const setups = readJson(ACCOUNT_SETUPS_FILE, {});
  setups[userId] = { ...setups[userId], quiz };
  writeJson(ACCOUNT_SETUPS_FILE, setups);
}

function loadTmdbCache() {
  return readJson(TMDB_CACHE_FILE, {});
}

function saveTmdbCache(cache) {
  writeJson(TMDB_CACHE_FILE, cache);
}

// Accounts: Postgres when DATABASE_URL is set, otherwise one JSON file.
// Every function is async so the two can be swapped without callers noticing.
function readAccounts() {
  return readJson(ACCOUNTS_FILE, { users: [], sessions: [] });
}

function emailTaken() {
  const error = new Error('An account with that email already exists. Sign in instead.');
  error.code = 'EMAIL_TAKEN';
  return error;
}

async function createUser({ id, email, passwordHash }) {
  const db = getPool();
  if (db) {
    try {
      await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, passwordHash]);
    } catch (error) {
      throw error.code === UNIQUE_VIOLATION ? emailTaken() : error;
    }
    return;
  }
  const accounts = readAccounts();
  if (accounts.users.some((user) => user.email === email)) throw emailTaken();
  accounts.users.push({ id, email, passwordHash, createdAt: new Date().toISOString() });
  writeJson(ACCOUNTS_FILE, accounts);
}

async function findUserByEmail(email) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query('SELECT id, email, password_hash FROM users WHERE email = $1', [email]);
    return rows[0] ? { id: rows[0].id, email: rows[0].email, passwordHash: rows[0].password_hash } : null;
  }
  return readAccounts().users.find((user) => user.email === email) ?? null;
}

async function findUserById(id) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query('SELECT id, email FROM users WHERE id = $1', [id]);
    return rows[0] ?? null;
  }
  const user = readAccounts().users.find((candidate) => candidate.id === id);
  return user ? { id: user.id, email: user.email } : null;
}

async function createAccountSession({ tokenHash, userId, expiresAt }) {
  const db = getPool();
  if (db) {
    await db.query(
      'INSERT INTO account_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, userId, expiresAt],
    );
    return;
  }
  const accounts = readAccounts();
  accounts.sessions.push({ tokenHash, userId, expiresAt: expiresAt.toISOString() });
  writeJson(ACCOUNTS_FILE, accounts);
}

// An expired session reads as no session.
async function findAccountSession(tokenHash, now = new Date()) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query(
      'SELECT user_id FROM account_sessions WHERE token_hash = $1 AND expires_at > $2',
      [tokenHash, now],
    );
    return rows[0] ? { userId: rows[0].user_id } : null;
  }
  const session = readAccounts().sessions.find(
    (candidate) => candidate.tokenHash === tokenHash && new Date(candidate.expiresAt) > now,
  );
  return session ? { userId: session.userId } : null;
}

async function deleteAccountSession(tokenHash) {
  const db = getPool();
  if (db) {
    await db.query('DELETE FROM account_sessions WHERE token_hash = $1', [tokenHash]);
    return;
  }
  const accounts = readAccounts();
  accounts.sessions = accounts.sessions.filter((session) => session.tokenHash !== tokenHash);
  writeJson(ACCOUNTS_FILE, accounts);
}

async function deleteExpiredAccountSessions(now = new Date()) {
  const db = getPool();
  if (db) {
    await db.query('DELETE FROM account_sessions WHERE expires_at <= $1', [now]);
    return;
  }
  const accounts = readAccounts();
  accounts.sessions = accounts.sessions.filter((session) => new Date(session.expiresAt) > now);
  writeJson(ACCOUNTS_FILE, accounts);
}

// Saved shortlists. Every lookup is by owner as well as id, so nobody can read another account's lists.
function readShortlists() {
  return readJson(SHORTLISTS_FILE, []);
}

async function saveShortlist({ id, userId, details }) {
  const db = getPool();
  if (db) {
    await db.query('INSERT INTO shortlists (id, user_id, details) VALUES ($1, $2, $3)', [id, userId, details]);
    await db.query(
      `DELETE FROM shortlists WHERE user_id = $1 AND id NOT IN (
        SELECT id FROM shortlists WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2
      )`,
      [userId, MAX_SAVED_SHORTLISTS],
    );
    return;
  }
  const saved = readShortlists();
  saved.push({ id, userId, createdAt: new Date().toISOString(), details });
  const mine = saved.filter((shortlist) => shortlist.userId === userId);
  const dropped = new Set(mine.slice(0, Math.max(0, mine.length - MAX_SAVED_SHORTLISTS)));
  writeJson(SHORTLISTS_FILE, saved.filter((shortlist) => !dropped.has(shortlist)));
}

function shortlistRow(row) {
  return { id: row.id, createdAt: new Date(row.created_at).toISOString(), details: row.details };
}

// Newest first.
async function listShortlists(userId) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query(
      'SELECT id, created_at, details FROM shortlists WHERE user_id = $1 ORDER BY created_at DESC',
      [userId],
    );
    return rows.map(shortlistRow);
  }
  return readShortlists()
    .filter((shortlist) => shortlist.userId === userId)
    .reverse()
    .map(({ id, createdAt, details }) => ({ id, createdAt, details }));
}

async function getShortlist(userId, id) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query(
      'SELECT id, created_at, details FROM shortlists WHERE user_id = $1 AND id = $2',
      [userId, id],
    );
    return rows[0] ? shortlistRow(rows[0]) : null;
  }
  const found = readShortlists().find((shortlist) => shortlist.userId === userId && shortlist.id === id);
  return found ? { id: found.id, createdAt: found.createdAt, details: found.details } : null;
}

// True when the shortlist was found and renamed.
async function renameShortlist(userId, id, name) {
  const db = getPool();
  if (db) {
    const { rowCount } = await db.query(
      // A blank name is stored as JSON null; a bare SQL NULL would wipe the whole record.
      `UPDATE shortlists SET details = jsonb_set(details, '{name}', COALESCE(to_jsonb($3::text), 'null'::jsonb))
        WHERE user_id = $1 AND id = $2`,
      [userId, id, name],
    );
    return rowCount > 0;
  }
  const saved = readShortlists();
  const found = saved.find((shortlist) => shortlist.userId === userId && shortlist.id === id);
  if (!found) return false;
  found.details.name = name;
  writeJson(SHORTLISTS_FILE, saved);
  return true;
}

// True when something was deleted.
async function deleteShortlist(userId, id) {
  const db = getPool();
  if (db) {
    const { rowCount } = await db.query('DELETE FROM shortlists WHERE user_id = $1 AND id = $2', [userId, id]);
    return rowCount > 0;
  }
  const saved = readShortlists();
  const kept = saved.filter((shortlist) => !(shortlist.userId === userId && shortlist.id === id));
  writeJson(SHORTLISTS_FILE, kept);
  return kept.length < saved.length;
}

// Films saved for later: Postgres when DATABASE_URL is set, otherwise one JSON file.
// Saving a film that's already saved keeps the first copy, and the oldest drop off past the cap.
function readSavedFilms() {
  return readJson(SAVED_FILMS_FILE, []);
}

async function saveFilm({ userId, film }) {
  const db = getPool();
  if (db) {
    await db.query(
      'INSERT INTO saved_films (user_id, film_id, details) VALUES ($1, $2, $3) ON CONFLICT (user_id, film_id) DO NOTHING',
      [userId, film.id, film],
    );
    await db.query(
      `DELETE FROM saved_films WHERE user_id = $1 AND film_id NOT IN (
        SELECT film_id FROM saved_films WHERE user_id = $1 ORDER BY saved_at DESC LIMIT $2
      )`,
      [userId, MAX_SAVED_FILMS],
    );
    return;
  }
  const saved = readSavedFilms();
  if (saved.some((entry) => entry.userId === userId && entry.filmId === film.id)) return;
  saved.push({ userId, filmId: film.id, savedAt: new Date().toISOString(), details: film });
  const mine = saved.filter((entry) => entry.userId === userId);
  const dropped = new Set(mine.slice(0, Math.max(0, mine.length - MAX_SAVED_FILMS)));
  writeJson(SAVED_FILMS_FILE, saved.filter((entry) => !dropped.has(entry)));
}

// Newest first, each film with the date it was saved.
async function listSavedFilms(userId) {
  const db = getPool();
  if (db) {
    const { rows } = await db.query(
      'SELECT saved_at, details FROM saved_films WHERE user_id = $1 ORDER BY saved_at DESC',
      [userId],
    );
    return rows.map((row) => ({ ...row.details, savedAt: new Date(row.saved_at).toISOString() }));
  }
  return readSavedFilms()
    .filter((entry) => entry.userId === userId)
    .reverse()
    .map((entry) => ({ ...entry.details, savedAt: entry.savedAt }));
}

async function deleteSavedFilm(userId, filmId) {
  const db = getPool();
  if (db) {
    const { rowCount } = await db.query('DELETE FROM saved_films WHERE user_id = $1 AND film_id = $2', [userId, filmId]);
    return rowCount > 0;
  }
  const saved = readSavedFilms();
  const kept = saved.filter((entry) => !(entry.userId === userId && entry.filmId === filmId));
  writeJson(SAVED_FILMS_FILE, kept);
  return kept.length < saved.length;
}

module.exports = {
  saveFilm,
  listSavedFilms,
  deleteSavedFilm,
  MAX_SAVED_FILMS,
  saveShortlist,
  listShortlists,
  getShortlist,
  renameShortlist,
  deleteShortlist,
  MAX_SAVED_SHORTLISTS,
  createUser,
  findUserByEmail,
  findUserById,
  createAccountSession,
  findAccountSession,
  deleteAccountSession,
  deleteExpiredAccountSessions,
  loadAccountSetup,
  saveAccountSetup,
  loadTmdbCache,
  saveTmdbCache,
};
