const test = require('node:test');
const assert = require('node:assert/strict');
const {
  readAnswers,
  describeViewer,
  buildQuizCandidates,
  eraYears,
  MAX_CANDIDATES_CHECKED,
} = require('../server/quiz');

// Made-up films and a pretend TMDB, so these tests never touch the network.
const COMEDY = 35;
const DRAMA = 18;
const HORROR = 27;
const THRILLER = 53;
const WATCH_ON_TUBI = { US: { subscription: [], free: ['Tubi'], rent: [], buy: [] } };

function fakeTmdb(movies, { discover = {}, recommendations = {} } = {}) {
  const calls = { discover: [], details: [] };
  const summary = ({ id, title, year }) => ({ id, title, originalTitle: title, year });
  const byId = (id) => movies.find((movie) => movie.id === id);

  return {
    calls,
    async discoverMovies(params) {
      calls.discover.push(params);
      const key = params.personIds
        ? `person:${params.personIds.join('|')}`
        : params.allGenreIds ? `all:${params.allGenreIds.join(',')}` : params.genreIds.join('|');
      return params.page === 1 ? (discover[key] ?? []).map((id) => summary(byId(id))) : [];
    },
    async findMovie(name) {
      const movie = movies.find((m) => m.title === name);
      return movie ? summary(movie) : null;
    },
    async getRecommendations(id) {
      return (recommendations[id] ?? []).map((movieId) => summary(byId(movieId)));
    },
    async getDetails(id) {
      calls.details.push(id);
      const movie = byId(id);
      const details = {
        ...summary(movie),
        status: movie.status ?? 'Released',
        runtime: 100,
        posterPath: '/p.jpg',
        overview: '',
        genres: movie.genres ?? [],
        providersByRegion: movie.providers ?? {},
      };
      if (movie.watch !== null) details.watchOptionsByRegion = movie.watch ?? WATCH_ON_TUBI;
      return details;
    },
  };
}

function movie(id, overrides = {}) {
  return { id, title: `Film ${id}`, year: '2010', ...overrides };
}

function answers(overrides = {}) {
  return {
    people: [{ name: 'Sam', genres: [COMEDY] }],
    mood: 'light',
    region: 'US',
    ...overrides,
  };
}

function run(tmdb, people, region = 'US') {
  return buildQuizCandidates({ people: readAnswers(answers({ people })).people, region, tmdb });
}

test('reads one person with defaults for the optional answers', () => {
  const { people, mood, region } = readAnswers(answers());

  assert.deepEqual(people, [{ name: 'Sam', genreIds: [COMEDY], avoidGenreIds: [], era: 'any', favorites: [] }]);
  assert.equal(mood, 'light');
  assert.equal(region, 'US');
});

test('rejects answers that are missing or out of range', () => {
  const cases = [
    [{ people: [] }, /1 to 6 people/],
    [{ people: Array.from({ length: 7 }, (_, i) => ({ name: `P${i}`, genres: [COMEDY] })) }, /1 to 6 people/],
    [{ people: [{ name: ' ', genres: [COMEDY] }] }, /name/],
    [{ people: [{ name: 'Sam', genres: [] }] }, /at least one genre/],
    [{ people: [{ name: 'Sam', genres: [12345] }] }, /from the list/],
    [{ people: [{ name: 'Sam', genres: [COMEDY], avoid: [COMEDY] }] }, /both/],
    [{ people: [{ name: 'Sam', genres: [COMEDY], favorites: ['a', 'b', 'c', 'd'] }] }, /up to 3/],
    [{ people: [{ name: 'Sam', genres: [COMEDY], era: 'future' }] }, /era/],
    [{ region: 'XX' }, /region/],
    [{ mood: 'sleepy' }, /mood/],
    [{ services: ['tubi'] }, /services/],
    [{ services: 'netflix' }, /services/],
  ];
  for (const [overrides, message] of cases) {
    assert.throws(() => readAnswers(answers(overrides)), message);
  }
  assert.throws(() => readAnswers(undefined), /1 to 6 people/);
});

test('a group of up to 6 people can answer', () => {
  const group = Array.from({ length: 6 }, (_, i) => ({ name: `P${i}`, genres: [COMEDY] }));
  assert.equal(readAnswers(answers({ people: group })).people.length, 6);
});

test('turns eras into year ranges', () => {
  const now = new Date('2026-11-16');

  assert.deepEqual(eraYears('any', now), {});
  assert.deepEqual(eraYears('classic', now), { toYear: 1979 });
  assert.deepEqual(eraYears('modern', now), { fromYear: 2000 });
  assert.deepEqual(eraYears('recent', now), { fromYear: 2021 });
});

test('describes a viewer by their interests, using genre names', () => {
  const [person] = readAnswers(answers({
    people: [{ name: 'Sam', genres: [COMEDY], avoid: [HORROR], favorites: ['Alpha'], era: 'modern' }],
  })).people;

  assert.deepEqual(describeViewer(person), {
    name: 'Sam',
    interests: { into: ['Comedy'], skip: ['Horror'], lovedLately: ['Alpha'], era: '2000 onward' },
  });
});

test('finds films from each person genres and skips everyone avoided genres', async () => {
  const tmdb = fakeTmdb([movie(1), movie(2)], { discover: { [COMEDY]: [1], [DRAMA]: [2] } });
  const { candidates } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY], avoid: [HORROR] },
    { name: 'Alex', genres: [DRAMA], era: 'classic' },
  ]);

  assert.deepEqual(candidates.map(({ id }) => id), [1, 2]);
  assert.deepEqual(candidates[0].sources, [{ type: 'interest', person: 'Sam' }]);
  assert.deepEqual(tmdb.calls.discover[0].avoidGenreIds, [HORROR]);
  assert.equal(tmdb.calls.discover.find((call) => call.genreIds[0] === DRAMA).toYear, 1979);
});

test('a film both people would find comes first and lists both', async () => {
  const tmdb = fakeTmdb([movie(1), movie(2), movie(3)], {
    discover: { [COMEDY]: [1, 2], [DRAMA]: [2, 3] },
  });
  const { candidates } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY] },
    { name: 'Alex', genres: [DRAMA] },
  ]);

  assert.equal(candidates[0].id, 2);
  assert.deepEqual(candidates[0].sources.map(({ person }) => person), ['Sam', 'Alex']);
});

test('adds recommendations for a favorite and leaves out the favorite itself', async () => {
  const tmdb = fakeTmdb([movie(1, { title: 'Alpha' }), movie(2)], {
    discover: { [COMEDY]: [1] },
    recommendations: { 1: [2] },
  });
  const { candidates, stats } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY], favorites: ['Alpha', 'Not A Real Film'] },
  ]);

  assert.deepEqual(candidates.map(({ id }) => id), [2]);
  assert.deepEqual(candidates[0].sources, [{ type: 'recommended', person: 'Sam', because: 'Alpha' }]);
  assert.equal(stats.unmatched, 1);
});

test('drops a recommended film in an avoided genre', async () => {
  const tmdb = fakeTmdb([movie(1, { title: 'Alpha' }), movie(2, { genres: ['Horror'] }), movie(3)], {
    recommendations: { 1: [2, 3] },
  });
  const { candidates } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY], avoid: [HORROR], favorites: ['Alpha'] },
  ]);

  assert.deepEqual(candidates.map(({ id }) => id), [3]);
});

test('keeps films with any way to watch, and says where', async () => {
  const rentOnly = { US: { subscription: [], free: [], rent: ['Apple TV'], buy: [] } };
  const nowhere = { US: { subscription: [], free: [], rent: [], buy: [] } };
  const elsewhere = { GB: { subscription: ['Netflix'], free: [], rent: [], buy: [] } };
  const tmdb = fakeTmdb(
    [movie(1, { watch: rentOnly }), movie(2, { watch: nowhere }), movie(3, { watch: elsewhere })],
    { discover: { [COMEDY]: [1, 2, 3] } },
  );
  const { candidates, stats } = await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }]);

  assert.deepEqual(candidates.map(({ id }) => id), [1]);
  assert.deepEqual(candidates[0].watchOptions, rentOnly.US);
  assert.equal(stats.notAvailable, 2);
  assert.equal(candidates[0].providersByRegion, undefined);
});

test('services are optional, and a repeated one counts once', () => {
  assert.deepEqual(readAnswers(answers()).services, []);
  assert.deepEqual(readAnswers(answers({ services: ['netflix', 'netflix', 'max'] })).services, ['netflix', 'max']);
});

test('with services picked, keeps only films streaming on them, and says which', async () => {
  const NETFLIX = 8;
  const PRIME = 9;
  const tmdb = fakeTmdb(
    [
      movie(1, { providers: { US: [NETFLIX] } }),
      movie(2, { providers: { US: [PRIME] } }),
      movie(3, { providers: { GB: [NETFLIX] } }),
      movie(4),
    ],
    { discover: { [COMEDY]: [1, 2, 3, 4] } },
  );
  const { people, region, services } = readAnswers(answers({ services: ['netflix'] }));

  const { candidates, stats } = await buildQuizCandidates({ people, region, services, tmdb });

  assert.deepEqual(candidates.map(({ id }) => id), [1]);
  assert.deepEqual(candidates[0].services, ['Netflix']);
  assert.equal(stats.notAvailable, 3);
});

test('keeps a film cached before watch options were saved', async () => {
  const tmdb = fakeTmdb([movie(1, { watch: null })], { discover: { [COMEDY]: [1] } });
  const { candidates } = await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }]);

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].watchOptions, null);
});

test('skips films that are not released yet', async () => {
  const tmdb = fakeTmdb([movie(1, { status: 'Post Production' }), movie(2)], {
    discover: { [COMEDY]: [1, 2] },
  });
  const { candidates } = await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }]);

  assert.deepEqual(candidates.map(({ id }) => id), [2]);
});

test('checks at most the capped number of films', async () => {
  const movies = Array.from({ length: MAX_CANDIDATES_CHECKED + 20 }, (_, index) => movie(index + 1));
  const tmdb = fakeTmdb(movies, { discover: { [COMEDY]: movies.map(({ id }) => id) } });
  const { stats } = await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }]);

  assert.equal(tmdb.calls.details.length, MAX_CANDIDATES_CHECKED);
  assert.equal(stats.checked, MAX_CANDIDATES_CHECKED);
});

test('films with an asked-for person are checked even when genre films fill the cap', async () => {
  const genreFilms = Array.from({ length: MAX_CANDIDATES_CHECKED + 20 }, (_, index) => movie(index + 1));
  const personFilms = [movie(901), movie(902), movie(903)];
  const tmdb = fakeTmdb([...genreFilms, ...personFilms], {
    discover: { [COMEDY]: genreFilms.map(({ id }) => id), 'person:7': [901, 902, 903] },
  });

  await buildQuizCandidates({
    people: readAnswers(answers()).people,
    region: 'US',
    tmdb,
    filmPeople: [{ id: 7, name: 'A Director' }],
  });

  assert.equal(tmdb.calls.details.length, MAX_CANDIDATES_CHECKED);
  for (const id of [901, 902, 903]) assert.ok(tmdb.calls.details.includes(id));
});

test("a film is credited to every viewer whose genres and era it fits, not only whoever's search found it", async () => {
  const tmdb = fakeTmdb(
    [
      movie(1, { genres: ['Comedy', 'Drama'], year: '2010' }),
      movie(2, { genres: ['Comedy'], year: '2010' }),
      movie(3, { genres: ['Comedy', 'Drama'], year: '2010' }),
    ],
    { discover: { [COMEDY]: [1, 2, 3] } },
  );
  const people = [
    { name: 'Sam', genres: [COMEDY] },
    { name: 'Alex', genres: [DRAMA] },
    { name: 'Jo', genres: [DRAMA], era: 'classic' },
  ];

  const { candidates } = await run(tmdb, people);
  const creditedTo = (id) => candidates.find((film) => film.id === id).sources.map(({ person }) => person);

  assert.deepEqual(creditedTo(1), ['Sam', 'Alex']);
  assert.deepEqual(creditedTo(2), ['Sam']);
  assert.deepEqual(creditedTo(3), ['Sam', 'Alex']);
});

test('two people share the checks evenly, after films they both match', async () => {
  const movies = Array.from({ length: 2 * MAX_CANDIDATES_CHECKED + 1 }, (_, index) => movie(index + 1));
  const samIds = movies.slice(0, MAX_CANDIDATES_CHECKED).map(({ id }) => id);
  const alexIds = movies.slice(MAX_CANDIDATES_CHECKED).map(({ id }) => id);
  const bothId = alexIds.at(-1);
  const tmdb = fakeTmdb(movies, { discover: { [COMEDY]: [...samIds, bothId], [DRAMA]: alexIds } });

  await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }, { name: 'Alex', genres: [DRAMA] }]);

  const checked = tmdb.calls.details;
  assert.equal(checked[0], bothId);
  // One shared film, then 59 turns: 30 for Sam, who goes first, and 29 for Alex.
  assert.equal(checked.filter((id) => samIds.includes(id)).length, 30);
  assert.equal(checked.filter((id) => alexIds.includes(id) && id !== bothId).length, 29);
});

test('a group also searches the genres everyone is into, within the era they all allow', async () => {
  const tmdb = fakeTmdb([movie(1, { genres: ['Drama'] })], { discover: { [DRAMA]: [1] } });

  const { candidates } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY, DRAMA], era: 'modern' },
    { name: 'Alex', genres: [DRAMA, HORROR] },
  ]);

  const shared = tmdb.calls.discover.filter((call) => call.genreIds?.length === 1 && call.genreIds[0] === DRAMA);
  assert.equal(shared.length, 1);
  assert.equal(shared[0].fromYear, 2000);
  assert.deepEqual(candidates[0].sources.map(({ person }) => person), ['Sam', 'Alex']);
});

test('a group with no genre in common searches for films that combine their genres', async () => {
  const tmdb = fakeTmdb([movie(1, { genres: ['Comedy', 'Thriller'] })], {
    discover: { [`all:${COMEDY},${THRILLER}`]: [1] },
  });

  const { candidates } = await run(tmdb, [
    { name: 'Sam', genres: [COMEDY, DRAMA] },
    { name: 'Alex', genres: [THRILLER] },
  ]);

  assert.deepEqual(candidates.map(({ id }) => id), [1]);
  assert.deepEqual(candidates[0].sources.map(({ person }) => person), ['Sam', 'Alex']);
});

test('films found for the whole group are checked before each person takes turns', async () => {
  const movies = Array.from({ length: 2 * MAX_CANDIDATES_CHECKED + 1 }, (_, index) => movie(index + 1));
  const samIds = movies.slice(0, MAX_CANDIDATES_CHECKED).map(({ id }) => id);
  const alexIds = movies.slice(MAX_CANDIDATES_CHECKED, -1).map(({ id }) => id);
  const sharedId = movies.at(-1).id;
  const tmdb = fakeTmdb(movies, {
    discover: { [COMEDY]: samIds, [DRAMA]: alexIds, [`all:${COMEDY},${DRAMA}`]: [sharedId] },
  });

  await run(tmdb, [{ name: 'Sam', genres: [COMEDY] }, { name: 'Alex', genres: [DRAMA] }]);

  assert.equal(tmdb.calls.details[0], sharedId);
});

test('no group search when the eras never overlap, or for one person', async () => {
  const apart = fakeTmdb([]);
  await run(apart, [
    { name: 'Sam', genres: [COMEDY], era: 'classic' },
    { name: 'Alex', genres: [COMEDY], era: 'modern' },
  ]);
  const solo = fakeTmdb([]);
  await run(solo, [{ name: 'Sam', genres: [COMEDY] }]);

  assert.equal(apart.calls.discover.length, 4);
  assert.ok(!apart.calls.discover.some((call) => call.allGenreIds));
  assert.equal(solo.calls.discover.length, 2);
});

test('a film found by subgenre or person is credited to the viewers it fits, or everyone when it fits nobody', async () => {
  const tmdb = fakeTmdb(
    [
      movie(901, { genres: ['Comedy'] }),
      movie(902, { genres: ['Drama'] }),
      movie(903, { genres: ['Horror'] }),
      movie(904, { genres: ['Comedy', 'Drama'] }),
    ],
    { discover: { 'person:7': [901, 902, 903, 904] } },
  );

  const { candidates } = await buildQuizCandidates({
    people: readAnswers(answers({ people: [{ name: 'Sam', genres: [COMEDY] }, { name: 'Alex', genres: [DRAMA] }] })).people,
    region: 'US',
    tmdb,
    filmPeople: [{ id: 7, name: 'A Director' }],
  });
  const creditedTo = (id) => candidates.find((film) => film.id === id).sources.map(({ person }) => person);

  assert.deepEqual(creditedTo(901), ['Sam']);
  assert.deepEqual(creditedTo(902), ['Alex']);
  assert.deepEqual(creditedTo(903), ['Sam', 'Alex']);
  assert.deepEqual(creditedTo(904), ['Sam', 'Alex']);
});
