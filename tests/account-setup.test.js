const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Must be set before the server loads. Public mode matches the live site.
// No DATABASE_URL, so accounts and setups use JSON files here.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shortlist-setup-'));
process.env.DATA_DIR = dataDir;
process.env.PUBLIC_DEPLOY = 'true';
delete process.env.DATABASE_URL;

const app = require('../server/index');
const { findUserByEmail } = require('../server/store');

const COMEDY = 35;
const DRAMA = 18;
const SETUPS_FILE = path.join(dataDir, 'account-setups.json');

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

function send(route, cookies, options = {}) {
  return fetch(`${baseUrl}${route}`, { ...options, headers: { ...options.headers, Cookie: cookies.filter(Boolean).join('; ') } });
}

function sendJson(route, cookies, method, body) {
  return send(route, cookies, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

let accountCount = 0;
async function signUp() {
  accountCount += 1;
  const email = `setup${accountCount}@example.com`;
  const response = await sendJson('/api/account/signup', [], 'POST', { email, password: 'popcorn123' });
  return { cookie: response.headers.get('set-cookie').split(';')[0], email };
}

function quiz(name = 'Sam') {
  return [{ name, genres: [COMEDY], avoid: [DRAMA], favorites: ['Paddington 2', '', ''], era: 'any' }];
}

async function savedQuiz(cookie) {
  return (await (await send('/api/setup/quiz', [cookie])).json()).quiz;
}

test('signed-in quiz answers follow the account, and need one', async () => {
  const { cookie } = await signUp();
  const saved = await sendJson('/api/setup/quiz', [cookie], 'PUT', { quiz: quiz() });

  assert.equal(saved.status, 200);
  assert.deepEqual(await savedQuiz(cookie), quiz());
  assert.equal((await send('/api/setup/quiz', [])).status, 401);
});

test('half-filled quiz answers can be saved, but malformed ones cannot', async () => {
  const { cookie } = await signUp();
  const halfFilled = [{ name: '', genres: [], avoid: [], favorites: [], era: 'any' }];
  const bad = [
    [{ ...quiz()[0], genres: [99999] }],
    Array.from({ length: 7 }, (_, index) => quiz(`P${index}`)[0]),
    [{ ...quiz()[0], era: 'future' }],
    [{ ...quiz()[0], favorites: ['a', 'b', 'c', 'd'] }],
    'not a list',
  ];

  assert.equal((await sendJson('/api/setup/quiz', [cookie], 'PUT', { quiz: halfFilled })).status, 200);
  for (const answers of bad) {
    assert.equal((await sendJson('/api/setup/quiz', [cookie], 'PUT', { quiz: answers })).status, 400);
  }
});

test("a new account takes this browser's quiz answers on first sign-in", async () => {
  const { cookie } = await signUp();

  const adopt = await (await sendJson('/api/setup/adopt', [cookie], 'POST', { quiz: quiz('Alex') })).json();

  assert.equal(adopt.adopted, true);
  assert.deepEqual(await savedQuiz(cookie), quiz('Alex'));
});

test("an account's existing answers are never overwritten by a browser's", async () => {
  const { cookie } = await signUp();
  await sendJson('/api/setup/quiz', [cookie], 'PUT', { quiz: quiz('Sam') });

  const adopt = await (await sendJson('/api/setup/adopt', [cookie], 'POST', { quiz: quiz('Stranger') })).json();

  assert.equal(adopt.adopted, false);
  assert.deepEqual(await savedQuiz(cookie), quiz('Sam'));
});

test('an empty browser leaves a new account empty', async () => {
  const { cookie } = await signUp();
  const adopt = await (await sendJson('/api/setup/adopt', [cookie], 'POST', {})).json();

  assert.equal(adopt.adopted, false);
  assert.equal(await savedQuiz(cookie), null);
});

test('an account with only old Letterboxd profiles takes quiz answers, and the profiles are left as they were', async () => {
  const { cookie, email } = await signUp();
  const { id } = await findUserByEmail(email);
  const oldProfiles = [{ name: 'Old' }, null];
  fs.writeFileSync(SETUPS_FILE, JSON.stringify({ [id]: { profiles: oldProfiles, quiz: null } }));

  const adopt = await (await sendJson('/api/setup/adopt', [cookie], 'POST', { quiz: quiz('Alex') })).json();

  assert.equal(adopt.adopted, true);
  assert.deepEqual(await savedQuiz(cookie), quiz('Alex'));
  assert.deepEqual(JSON.parse(fs.readFileSync(SETUPS_FILE, 'utf8'))[id].profiles, oldProfiles);
});
