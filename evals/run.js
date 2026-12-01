// Runs evals/test-set.json through the same steps as the two shortlist endpoints.
// Usage: node --env-file=.env evals/run.js <label>   (each case that reaches Claude is a paid call)
const path = require('path');
const fs = require('fs');
const repo = path.join(__dirname, '..');
const req = (p) => require(path.join(repo, p));

const Anthropic = require(path.join(repo, 'node_modules/@anthropic-ai/sdk'));
const { cases } = req('evals/test-set.json');
const { createTmdbClient } = req('server/tmdb');
const { buildCandidates } = req('server/candidates');
const { buildShortlist, QUIZ_PICKS, QUIZ_EFFORT } = req('server/shortlist');
const { readAnswers, describeViewer, buildQuizCandidates } = req('server/quiz');
const { readSubgenres, filterBySubgenres } = req('server/subgenres');
const { readFilmPeople, filterByFilmPeople } = req('server/film-people');
const { buildProfile } = req('server/letterboxd');

const label = process.argv[2] || 'run';
const outDir = path.join(__dirname, 'results', label);
fs.mkdirSync(outDir, { recursive: true });

function recordingClaude(calls) {
  const real = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return {
    beta: {
      messages: {
        create: async (params) => {
          const started = Date.now();
          const response = await real.beta.messages.create(params);
          calls.push({
            ms: Date.now() - started,
            model: response.model,
            stop_reason: response.stop_reason,
            usage: response.usage,
            system: params.system,
            user: params.messages[0].content,
            answer: response.content.filter((b) => b.type === 'text').at(-1)?.text,
          });
          return response;
        },
      },
    },
  };
}

const slim = (f) => ({ id: f.id, title: f.title, year: f.year, genres: f.genres, why: f.why, sources: f.sources });

async function runCase(c) {
  const calls = [];
  const tmdb = createTmdbClient(process.env.TMDB_API_TOKEN);
  const claude = recordingClaude(calls);
  const model = process.env.ANTHROPIC_MODEL;
  const result = { id: c.id, category: c.category };
  try {
    const subgenres = readSubgenres(c.input.subgenres);
    const filmPeople = readFilmPeople(c.input.withPeople);
    let built;
    let people;
    let extra = {};
    if (c.workflow === 'quiz') {
      const answers = readAnswers(c.input);
      built = await buildQuizCandidates({ ...answers, tmdb, subgenres, filmPeople });
      people = answers.people.map(describeViewer);
      extra = { maxPicks: QUIZ_PICKS, effort: QUIZ_EFFORT, mood: answers.mood };
    } else {
      const uploads = Object.entries(c.upload.files).map(([n, t]) => ({ originalname: n, buffer: Buffer.from(t) }));
      const profile = buildProfile(c.upload.name, uploads);
      result.profile = { topRated: profile.topRated, watchlist: profile.watchlist };
      built = await buildCandidates({ profiles: [profile], serviceIds: c.input.services, region: c.input.region, tmdb, filmPeople });
      people = [profile];
      extra = { mood: c.input.mood };
    }
    const { candidates, relaxed } = filterBySubgenres(filterByFilmPeople(built.candidates, filmPeople), subgenres);
    result.candidateCount = candidates.length;
    result.relaxed = relaxed;
    result.stats = built.stats;
    const { picks, backups } = await buildShortlist({ candidates, people, subgenres, filmPeople, model, claude, ...extra });
    result.picks = picks.map(slim);
    result.backups = backups.map(slim);
  } catch (error) {
    result.error = error.message;
  } finally {
    tmdb.saveCache();
  }
  result.calls = calls;
  fs.writeFileSync(path.join(outDir, `${c.id}.json`), JSON.stringify(result, null, 2));
  const tokens = calls.reduce((n, call) => n + (call.usage?.output_tokens ?? 0), 0);
  console.log(`${c.id}: ${result.error ? 'ERROR ' + result.error : result.picks.length + ' picks'} | candidates=${result.candidateCount} | claude calls=${calls.length} | out tokens=${tokens}`);
}

(async () => {
  const queue = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) await runCase(queue.shift());
  }));
})();
