const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Must be set before the server loads. No DATABASE_URL, so saved films use a JSON file here.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shortlist-later-'));
process.env.DATA_DIR = dataDir;
delete process.env.DATABASE_URL;

const app = require('../server/index');
const { saveFilm, listSavedFilms, findUserByEmail, MAX_SAVED_FILMS } = require('../server/store');

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function request(route, { method = 'GET', body, cookie } = {}) {
  return fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

let accountCount = 0;
async function signUp() {
  accountCount += 1;
  const email = `later${accountCount}@example.com`;
  const response = await request('/api/account/signup', { method: 'POST', body: { email, password: 'popcorn123' } });
  return { email, cookie: response.headers.get('set-cookie').split(';')[0] };
}

// A pick card as the browser has it after building a shortlist.
function film(id, overrides = {}) {
  return {
    id,
    title: `Film ${id}`,
    year: '2010',
    why: `A reason for film ${id}.`,
    overview: 'Text',
    posterPath: '/p.jpg',
    label: "Sam's pick",
    runtime: 100,
    genres: ['Comedy'],
    watchOptions: { subscription: ['Netflix'], free: [], rent: [], buy: [] },
    ...overrides,
  };
}

function save(cookie, body, id = body.id) {
  return request(`/api/saved-films/${id}`, { method: 'PUT', cookie, body });
}

async function savedIds(cookie) {
  const { films } = await (await request('/api/saved-films', { cookie })).json();
  return films.map(({ id }) => id);
}

test('saving, listing and removing films need an account', async () => {
  assert.equal((await request('/api/saved-films')).status, 401);
  assert.equal((await save(undefined, film(1))).status, 401);
  assert.equal((await request('/api/saved-films/1', { method: 'DELETE' })).status, 401);
});

test('a film can be saved for later, listed newest first, and removed once', async () => {
  const { cookie } = await signUp();

  assert.equal((await save(cookie, film(1))).status, 200);
  assert.equal((await save(cookie, film(2))).status, 200);

  const { films } = await (await request('/api/saved-films', { cookie })).json();
  assert.deepEqual(films.map(({ id }) => id), [2, 1]);
  assert.equal(films[0].title, 'Film 2');
  assert.deepEqual(films[0].watchOptions.subscription, ['Netflix']);
  assert.equal(films[0].label, undefined);
  assert.match(films[0].savedAt, /^\d{4}-\d{2}-\d{2}T/);

  assert.equal((await request('/api/saved-films/1', { method: 'DELETE', cookie })).status, 200);
  assert.deepEqual(await savedIds(cookie), [2]);
  assert.equal((await request('/api/saved-films/1', { method: 'DELETE', cookie })).status, 404);
  assert.equal((await request('/api/saved-films/abc', { method: 'DELETE', cookie })).status, 404);
});

test('saving the same film twice keeps one copy', async () => {
  const { cookie } = await signUp();

  await save(cookie, film(1));
  await save(cookie, film(1, { why: 'Saved again.' }));

  assert.deepEqual(await savedIds(cookie), [1]);
});

test("one account can't see or remove another account's saved films", async () => {
  const owner = await signUp();
  const other = await signUp();
  await save(owner.cookie, film(1));

  assert.deepEqual(await savedIds(other.cookie), []);
  assert.equal((await request('/api/saved-films/1', { method: 'DELETE', cookie: other.cookie })).status, 404);
  assert.deepEqual(await savedIds(owner.cookie), [1]);
});

test('a malformed film is refused', async () => {
  const { cookie } = await signUp();
  const bad = [
    [film(1, { title: 42 })],
    [film(1, { title: '' })],
    [film(1, { posterPath: 'https://example.com/x.jpg' })],
    [film(1, { overview: 'x'.repeat(5000) })],
    [film(1), 2],
    [film(1), 'abc'],
  ];

  for (const [body, id] of bad) {
    const response = await save(cookie, body, id);
    assert.equal(response.status, 400, JSON.stringify({ id, title: body.title }));
    assert.match((await response.json()).error, /can't be saved/);
  }
  assert.deepEqual(await savedIds(cookie), []);
});

test(`an account keeps its newest ${MAX_SAVED_FILMS} saved films`, async () => {
  const { email } = await signUp();
  const user = await findUserByEmail(email);

  for (let id = 1; id <= MAX_SAVED_FILMS + 1; id += 1) {
    await saveFilm({ userId: user.id, film: film(id) });
  }

  const saved = await listSavedFilms(user.id);
  assert.equal(saved.length, MAX_SAVED_FILMS);
  assert.ok(!saved.some(({ id }) => id === 1));
});
