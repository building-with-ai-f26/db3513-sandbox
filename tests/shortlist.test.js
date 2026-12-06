const test = require('node:test');
const assert = require('node:assert/strict');
const Anthropic = require('@anthropic-ai/sdk');
const { buildShortlist, MOODS, QUIZ_PICKS, BACKUP_PICKS } = require('../server/shortlist');

// Made-up films and a pretend Claude, so these tests never touch the network or cost money.
function film(id, sources = [{ type: 'watchlist', person: 'Sam' }]) {
  return { id, title: `Film ${id}`, year: '2001', genres: ['Drama'], runtime: 100, overview: 'Text', sources };
}

const CANDIDATES = Array.from({ length: 12 }, (_, index) => film(index + 1));
const SAM = { name: 'Sam', topRated: [{ name: 'Alpha', year: '1999', rating: 5, date: '2026-01-01', uri: 'x' }] };
const ALEX = { name: 'Alex', topRated: [] };

function slotNames(count) {
  return Array.from({ length: count }, (_, index) => `pick${index + 1}`);
}

function slots(picks) {
  const names = slotNames(picks.length);
  return Object.fromEntries(picks.map((pick, index) => [names[index], pick]));
}

function reply(picks, overrides = {}) {
  return {
    stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(slots(picks)) }],
    ...overrides,
  };
}

function fakeClaude(response) {
  const claude = {
    requests: [],
    beta: {
      messages: {
        async create(request) {
          claude.requests.push(request);
          const next = Array.isArray(response) ? response.shift() : response;
          if (next instanceof Error) throw next;
          return next;
        },
      },
    },
  };
  return claude;
}

function pick(id) {
  return { id, why: `A reason for film ${id}.` };
}

// Ranked in reverse, so the tests can tell Claude's order from the candidates' order.
const SIX_PICKS = [6, 5, 4, 3, 2, 1].map(pick);
const MADE_UP = { id: 999, why: 'A made up film.' };
const PLACEHOLDER = { id: 11, why: 'x' };

function shortlist(claude, overrides = {}) {
  return buildShortlist({
    candidates: CANDIDATES,
    people: [SAM],
    mood: 'light',
    model: 'test-model',
    claude,
    ...overrides,
  });
}

test('returns six picks in the order Claude ranked them', async () => {
  const { picks } = await shortlist(fakeClaude(reply(SIX_PICKS)));

  assert.deepEqual(picks.map(({ id }) => id), [6, 5, 4, 3, 2, 1]);
  assert.equal(picks[0].title, 'Film 6');
  assert.equal(picks[0].why, 'A reason for film 6.');
});

test('sends the mood, taste and candidates, and asks for six picks plus three backups', async () => {
  const claude = fakeClaude(reply(SIX_PICKS));
  await shortlist(claude);

  const [request] = claude.requests;
  const { content } = request.messages[0];
  const sent = JSON.parse(content.slice(content.indexOf('{')));
  assert.match(content, /exactly 9 films/);
  assert.equal(request.model, 'test-model');
  assert.equal(request.output_config.format.type, 'json_schema');
  assert.deepEqual(request.output_config.format.schema.required, slotNames(9));
  assert.equal(sent.mood, MOODS.find(({ id }) => id === 'light').name);
  assert.deepEqual(sent.viewers[0].topRated, [{ name: 'Alpha', year: '1999', rating: 5 }]);
  assert.equal(sent.candidates.length, 12);
});

test('asks for at least two films from outside the watchlist', async () => {
  const claude = fakeClaude(reply(SIX_PICKS));
  await shortlist(claude);

  assert.match(claude.requests[0].system, /at least 2 films whose sources are all "recommended"/);
});

const NINE_PICKS = [9, 8, 7, 6, 5, 4, 3, 2, 1].map(pick);

test('keeps the last three picks back as backups, in order', async () => {
  const { picks, backups } = await shortlist(fakeClaude(reply(NINE_PICKS)));

  assert.deepEqual(picks.map(({ id }) => id), [9, 8, 7, 6, 5, 4]);
  assert.deepEqual(backups.map(({ id }) => id), [3, 2, 1]);
  assert.equal(backups[0].why, 'A reason for film 3.');
});

test('tells Claude the last picks are backups', async () => {
  const claude = fakeClaude(reply(NINE_PICKS));
  await shortlist(claude);

  assert.match(claude.requests[0].system, /The last 3 are backups/);
});

test('a backup moves up when a shown pick is invalid', async () => {
  const { picks, backups } = await shortlist(fakeClaude(reply([MADE_UP, ...NINE_PICKS.slice(1)])));

  assert.deepEqual(picks.map(({ id }) => id), [8, 7, 6, 5, 4, 3]);
  assert.deepEqual(backups.map(({ id }) => id), [2, 1]);
});

test('drops invalid backups without retrying', async () => {
  const claude = fakeClaude(reply([...SIX_PICKS, MADE_UP, PLACEHOLDER, SIX_PICKS[0]]));
  const { picks, backups } = await shortlist(claude);

  assert.equal(picks.length, 6);
  assert.deepEqual(backups, []);
  assert.equal(claude.requests.length, 1);
});

test('asks for fewer backups when candidates run short, and none with too few', async () => {
  const seven = fakeClaude(reply(SIX_PICKS));
  await shortlist(seven, { candidates: CANDIDATES.slice(0, 7) });
  assert.deepEqual(seven.requests[0].output_config.format.schema.required, slotNames(7));
  assert.match(seven.requests[0].system, /The last 1 are backups/);

  const three = fakeClaude(reply([pick(1), pick(2), pick(3)]));
  await shortlist(three, { candidates: CANDIDATES.slice(0, 3) });
  assert.doesNotMatch(three.requests[0].system, /backups/);
});

test('drops a film that was not in the candidate list and keeps the rest', async () => {
  const claude = fakeClaude(reply([MADE_UP, ...SIX_PICKS.slice(1)]));
  const { picks } = await shortlist(claude);

  assert.equal(picks.length, 5);
  assert.ok(picks.every(({ id }) => id !== 999));
  assert.equal(claude.requests.length, 1);
});

test('drops a repeated film and keeps its first appearance', async () => {
  const { picks } = await shortlist(fakeClaude(reply([...SIX_PICKS.slice(0, 5), SIX_PICKS[0]])));

  assert.equal(picks.length, 5);
  assert.equal(picks.filter(({ id }) => id === 6).length, 1);
});

test('drops a placeholder reason', async () => {
  const { picks } = await shortlist(fakeClaude(reply([PLACEHOLDER, ...SIX_PICKS.slice(0, 5)])));

  assert.deepEqual(picks.map(({ id }) => id), [6, 5, 4, 3, 2]);
});

test('drops a blank reason', async () => {
  const blank = { id: 12, why: '   ' };
  const { picks } = await shortlist(fakeClaude(reply([blank, ...SIX_PICKS.slice(0, 5)])));

  assert.deepEqual(picks.map(({ id }) => id), [6, 5, 4, 3, 2]);
});

test('retries when fewer than five picks are valid', async () => {
  const bad = reply([MADE_UP, PLACEHOLDER, ...SIX_PICKS.slice(0, 4)]);
  const claude = fakeClaude([bad, reply(SIX_PICKS)]);
  const { picks } = await shortlist(claude);

  assert.equal(claude.requests.length, 2);
  assert.equal(picks.length, 6);
});

test('accepts exactly five valid picks without retrying', async () => {
  const claude = fakeClaude(reply([MADE_UP, ...SIX_PICKS.slice(0, 5)]));
  const { picks } = await shortlist(claude);

  assert.equal(claude.requests.length, 1);
  assert.equal(picks.length, 5);
});

test('gives up after two answers with too few valid picks', async () => {
  const claude = fakeClaude(reply(SIX_PICKS.slice(0, 4)));

  await assert.rejects(shortlist(claude), /invalid shortlist/);
  assert.equal(claude.requests.length, 2);
});

test('with few candidates, asks for all of them and needs all of them', async () => {
  const candidates = [film(1), film(2), film(3)];
  const good = fakeClaude(reply([pick(1), pick(2), pick(3)]));

  assert.equal((await shortlist(good, { candidates })).picks.length, 3);
  assert.deepEqual(good.requests[0].output_config.format.schema.required, slotNames(3));

  const bad = fakeClaude(reply([pick(1), pick(2), MADE_UP]));
  await assert.rejects(shortlist(bad, { candidates }), /invalid shortlist/);
});

test('asks for one pick when there is one candidate', async () => {
  const claude = fakeClaude(reply([{ id: 1, why: 'The only option.' }]));
  const { picks } = await shortlist(claude, { candidates: [film(1)] });

  assert.equal(picks.length, 1);
  assert.match(claude.requests[0].system, /pick the 1 /);
  assert.match(claude.requests[0].system, /at least 1 films/);
});

test('does not call Claude when there are no candidates', async () => {
  const claude = fakeClaude(reply([]));

  assert.deepEqual(await shortlist(claude, { candidates: [] }), { picks: [], backups: [] });
  assert.equal(claude.requests.length, 0);
});

test('a rejected key is not retried', async () => {
  const error = new Anthropic.AuthenticationError(401, {}, 'invalid', new Headers());
  const claude = fakeClaude(error);

  await assert.rejects(shortlist(claude), /ANTHROPIC_API_KEY/);
  assert.equal(claude.requests.length, 1);
});

test('solo mode has no yours-or-mine label', async () => {
  const { picks: [first] } = await shortlist(fakeClaude(reply(SIX_PICKS)));

  assert.equal(first.label, null);
});

test('blend mode labels a pick by whose taste it came from', async () => {
  const shared = [
    { type: 'watchlist', person: 'Sam' },
    { type: 'recommended', person: 'Alex', because: 'Beta' },
  ];
  const candidates = [film(1), film(2, shared), film(3, [{ type: 'watchlist', person: 'Alex' }])];
  const { picks } = await shortlist(fakeClaude(reply([pick(1), pick(2), pick(3)])), {
    candidates,
    people: [SAM, ALEX],
  });

  assert.deepEqual(picks.map(({ label }) => label), ["Sam's pick", 'Both of you', "Alex's pick"]);
});

test('a group labels a pick for everyone, for some of them, or for one person', async () => {
  const JO = { name: 'Jo', topRated: [] };
  const from = (...names) => names.map((person) => ({ type: 'watchlist', person }));
  const candidates = [film(1, from('Sam', 'Alex', 'Jo')), film(2, from('Sam', 'Alex')), film(3, from('Jo'))];
  const { picks } = await shortlist(fakeClaude(reply([pick(1), pick(2), pick(3)])), {
    candidates,
    people: [SAM, ALEX, JO],
  });

  assert.deepEqual(picks.map(({ label }) => label), ['Everyone', 'Sam and Alex', "Jo's pick"]);
});

const BOTH = [{ type: 'watchlist', person: 'Sam' }, { type: 'watchlist', person: 'Alex' }];
const alone = (person) => [{ type: 'watchlist', person }];

test('a group is asked for half shared films and the rest split evenly between the viewers', async () => {
  const group = fakeClaude(reply(SIX_PICKS));
  await shortlist(group, { people: [SAM, ALEX], candidates: CANDIDATES.map(({ id }) => film(id, BOTH)) });
  const solo = fakeClaude(reply(SIX_PICKS));
  await shortlist(solo);

  assert.match(group.requests[0].system, /Balance the first 6 picks: 3 that fit everyone, and at least 1 of each viewer's own picks/);
  assert.match(group.requests[0].system, /to that viewer by name/);
  assert.doesNotMatch(solo.requests[0].system, /each viewer/);
  assert.doesNotMatch(solo.requests[0].system, /fit everyone/);
});

test('when no film fits everyone, a group gets picks split between them, each written to one viewer', async () => {
  const candidates = CANDIDATES.map(({ id }) => film(id, alone(id % 2 ? 'Sam' : 'Alex')));
  const group = fakeClaude(reply(SIX_PICKS));
  await shortlist(group, { people: [SAM, ALEX], candidates });
  const { system } = group.requests[0];

  assert.match(system, /No candidate fits every viewer/);
  assert.match(system, /at least 3 of each viewer's own picks/);
  assert.match(system, /to that viewer by name/);
  assert.doesNotMatch(system, /that fit everyone/);
});

test("a group's shortlist is rebalanced from the backups when Claude's ranking leans one way", async () => {
  // 1-6 fit both, 7-9 are Sam's, 10-12 are Alex's. Claude ranks every shared film first.
  const candidates = CANDIDATES.map(({ id }) => film(id, id <= 6 ? BOTH : alone(id <= 9 ? 'Sam' : 'Alex')));
  const ranked = [1, 2, 3, 4, 5, 6, 7, 8, 10].map(pick);

  const { picks, backups } = await shortlist(fakeClaude(reply(ranked)), { people: [SAM, ALEX], candidates });

  // 3 shared and 1 each are kept, then the best-ranked leftover fills the last slot.
  assert.deepEqual(picks.map(({ id }) => id), [1, 2, 3, 4, 7, 10]);
  assert.deepEqual(picks.map(({ label }) => label), ['Both of you', 'Both of you', 'Both of you', 'Both of you', "Sam's pick", "Alex's pick"]);
  assert.deepEqual(backups.map(({ id }) => id), [5, 6, 8]);
});

test("a solo shortlist keeps Claude's order", async () => {
  const { picks } = await shortlist(fakeClaude(reply(SIX_PICKS)));

  assert.deepEqual(picks.map(({ id }) => id), [6, 5, 4, 3, 2, 1]);
});

test('Claude sees everyone a film suits, even in a group of six', async () => {
  const names = ['A', 'B', 'C', 'D', 'E', 'F'];
  const everyone = names.map((person) => ({ type: 'interest', person }));
  const candidates = [1, 2, 3, 4, 5, 6].map((id) => film(id, everyone));
  const claude = fakeClaude(reply(SIX_PICKS));

  await shortlist(claude, { candidates, people: names.map((name) => ({ name, topRated: [] })) });

  const sent = JSON.parse(claude.requests[0].messages[0].content.split('\n\n')[1]);
  assert.equal(sent.candidates[0].sources.length, 6);
});

test('a refusal gives a clear error instead of an empty shortlist', async () => {
  const response = reply([], { stop_reason: 'refusal', content: [] });

  await assert.rejects(shortlist(fakeClaude(response)), /couldn't finish/);
});

test('a cut-off answer gives a clear error', async () => {
  const response = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"pick1":' }] };

  await assert.rejects(shortlist(fakeClaude(response)), /couldn't finish/);
});

test('an unreadable answer gives a clear error', async () => {
  const response = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] };

  await assert.rejects(shortlist(fakeClaude(response)), /unreadable/);
});

test('a rejected key gives a clear error without repeating the API message', async () => {
  const error = new Anthropic.AuthenticationError(401, {}, 'invalid x-api-key secret-detail', new Headers());

  await assert.rejects(shortlist(fakeClaude(error)), (thrown) => {
    assert.match(thrown.message, /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(thrown.message, /secret-detail/);
    return true;
  });
});

test('a rate limit asks the user to try again', async () => {
  const error = new Anthropic.RateLimitError(429, {}, 'slow down', new Headers());

  await assert.rejects(shortlist(fakeClaude(error)), /Try again in a minute/);
});

const QUIZ_RANKED = Array.from({ length: QUIZ_PICKS }, (_, index) => pick(QUIZ_PICKS - index));
const QUIZ_VIEWER = {
  name: 'Sam',
  interests: { into: ['Comedy'], skip: ['Horror'], lovedLately: ['Alpha'], era: 'Any era' },
};

test('asks for the quiz number of picks when given a larger limit', async () => {
  const claude = fakeClaude(reply(QUIZ_RANKED));
  const { picks } = await shortlist(claude, { maxPicks: QUIZ_PICKS });

  assert.equal(picks.length, QUIZ_PICKS);
  assert.deepEqual(
    claude.requests[0].output_config.format.schema.required,
    slotNames(QUIZ_PICKS + BACKUP_PICKS),
  );
});

test('never asks for more picks than there are slots', async () => {
  const claude = fakeClaude(reply(QUIZ_RANKED));
  await shortlist(claude, { maxPicks: 50 });

  assert.equal(claude.requests[0].output_config.format.schema.required.length, QUIZ_PICKS + BACKUP_PICKS);
});

test('with a larger limit, still accepts five valid picks', async () => {
  const invalid = Array(QUIZ_PICKS - 5).fill(MADE_UP);
  const claude = fakeClaude(reply([...QUIZ_RANKED.slice(0, 5), ...invalid]));

  assert.equal((await shortlist(claude, { maxPicks: QUIZ_PICKS })).picks.length, 5);
  assert.equal(claude.requests.length, 1);
});

test('quiz viewers are described by their interests and reasons tie to them', async () => {
  const claude = fakeClaude(reply(SIX_PICKS));
  await shortlist(claude, { people: [QUIZ_VIEWER] });

  const [request] = claude.requests;
  const { content } = request.messages[0];
  const sent = JSON.parse(content.slice(content.indexOf('{')));
  assert.deepEqual(sent.viewers, [QUIZ_VIEWER]);
  assert.match(request.system, /said they are into right now/);
  assert.doesNotMatch(request.system, /rated highly|"recommended"/);
});

test('Letterboxd viewers keep the rating-based prompt', async () => {
  const claude = fakeClaude(reply(SIX_PICKS));
  await shortlist(claude);

  assert.match(claude.requests[0].system, /rated highly/);
  assert.doesNotMatch(claude.requests[0].system, /said they are into/);
});

test('uses high effort by default and the given effort when set', async () => {
  const standard = fakeClaude(reply(SIX_PICKS));
  await shortlist(standard);
  assert.equal(standard.requests[0].output_config.effort, 'high');

  const quiz = fakeClaude(reply(SIX_PICKS));
  await shortlist(quiz, { effort: 'xhigh' });
  assert.equal(quiz.requests[0].output_config.effort, 'xhigh');
});

test('quiz answers start with a plan, and Letterboxd answers have none', async () => {
  const quiz = fakeClaude(reply(SIX_PICKS));
  await shortlist(quiz, { people: [QUIZ_VIEWER] });
  const quizSchema = quiz.requests[0].output_config.format.schema;
  assert.deepEqual(quizSchema.required, ['plan', ...slotNames(9)]);
  assert.equal(Object.keys(quizSchema.properties)[0], 'plan');
  assert.match(quiz.requests[0].system, /First write "plan"/);

  const letterboxd = fakeClaude(reply(SIX_PICKS));
  await shortlist(letterboxd);
  assert.deepEqual(letterboxd.requests[0].output_config.format.schema.required, slotNames(9));
  assert.doesNotMatch(letterboxd.requests[0].system, /plan/);
});
