const { MOODS } = require('./shortlist');

const MAX_NAME_LENGTH = 40;
// Groups are capped so one request can't run up TMDB and Claude usage.
const MAX_PEOPLE = 6;
const MAX_FAVORITES = 3;
const MAX_FAVORITE_LENGTH = 100;
const DISCOVER_PAGES_PER_PERSON = 2;
const MAX_CANDIDATES_CHECKED = 60;
const MAX_TMDB_REQUESTS_AT_ONCE = 8;
const RECENT_YEARS = 5;

const REGIONS = ['US', 'CA', 'GB', 'AU'];

// providerIds are TMDB's numbers for each service.
const SERVICES = [
  { id: 'netflix', name: 'Netflix', providerIds: [8] },
  { id: 'hulu', name: 'Hulu', providerIds: [15] },
  { id: 'max', name: 'Max', providerIds: [1899] },
  { id: 'prime', name: 'Prime Video', providerIds: [9] },
  { id: 'disney', name: 'Disney+', providerIds: [337] },
  { id: 'apple', name: 'Apple TV+', providerIds: [350] },
];

// Runs work on every item, a few at a time, and keeps the results in order.
async function mapWithLimit(items, limit, work) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await work(items[index]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ids are TMDB's genre numbers, and names match the genres TMDB returns for a film.
const GENRES = [
  { id: 28, name: 'Action' },
  { id: 12, name: 'Adventure' },
  { id: 16, name: 'Animation' },
  { id: 35, name: 'Comedy' },
  { id: 80, name: 'Crime' },
  { id: 99, name: 'Documentary' },
  { id: 18, name: 'Drama' },
  { id: 10751, name: 'Family' },
  { id: 14, name: 'Fantasy' },
  { id: 36, name: 'History' },
  { id: 27, name: 'Horror' },
  { id: 10402, name: 'Music' },
  { id: 9648, name: 'Mystery' },
  { id: 10749, name: 'Romance' },
  { id: 878, name: 'Science Fiction' },
  { id: 53, name: 'Thriller' },
  { id: 10752, name: 'War' },
  { id: 37, name: 'Western' },
];

const ERAS = [
  { id: 'any', name: 'Any era' },
  { id: 'classic', name: 'Classics (before 1980)' },
  { id: 'modern', name: '2000 onward' },
  { id: 'recent', name: `The last ${RECENT_YEARS} years` },
];

function eraYears(eraId, now = new Date()) {
  if (eraId === 'classic') return { toYear: 1979 };
  if (eraId === 'modern') return { fromYear: 2000 };
  if (eraId === 'recent') return { fromYear: now.getFullYear() - RECENT_YEARS };
  return {};
}

function readGenreIds(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => GENRES.some((genre) => genre.id === id))) {
    throw new Error(`Pick ${label} from the list.`);
  }
  return [...new Set(value)];
}

function genreNames(ids) {
  return ids.map((id) => GENRES.find((genre) => genre.id === id).name);
}

function readPerson(answers) {
  const name = typeof answers?.name === 'string' ? answers.name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw new Error(`Enter a name of 1 to ${MAX_NAME_LENGTH} characters.`);
  }

  const genreIds = readGenreIds(answers.genres, 'genres');
  if (genreIds.length === 0) throw new Error(`${name}: pick at least one genre you're into.`);
  const avoidGenreIds = readGenreIds(answers.avoid, 'genres to skip');
  if (avoidGenreIds.some((id) => genreIds.includes(id))) {
    throw new Error(`${name}: a genre can't be both one you're into and one to skip.`);
  }

  const favorites = answers.favorites ?? [];
  if (
    !Array.isArray(favorites) ||
    favorites.length > MAX_FAVORITES ||
    !favorites.every((title) => typeof title === 'string' && title.length <= MAX_FAVORITE_LENGTH)
  ) {
    throw new Error(`${name}: list up to ${MAX_FAVORITES} films, each under ${MAX_FAVORITE_LENGTH} characters.`);
  }

  const era = answers.era ?? 'any';
  if (!ERAS.some(({ id }) => id === era)) throw new Error(`${name}: pick an era from the list.`);

  return {
    name,
    genreIds,
    avoidGenreIds,
    era,
    favorites: favorites.map((title) => title.trim()).filter(Boolean),
  };
}

// Checks everything a visitor sent, since none of it comes from a saved profile.
function readAnswers(body) {
  const { people, mood, region, services = [] } = body ?? {};
  if (!Array.isArray(people) || people.length === 0 || people.length > MAX_PEOPLE) {
    throw new Error(`Answer the questions for 1 to ${MAX_PEOPLE} people.`);
  }
  if (!REGIONS.includes(region)) throw new Error('Pick a region from the list.');
  if (!MOODS.some(({ id }) => id === mood)) throw new Error("Pick tonight's mood.");
  if (!Array.isArray(services) || !services.every((id) => SERVICES.some((service) => service.id === id))) {
    throw new Error('Pick services from the list.');
  }

  return { people: people.map(readPerson), mood, region, services: [...new Set(services)] };
}

// Answers saved to an account can be half-filled (a blank name, no genres yet),
// so this checks only types and sizes, not that they are ready to build a shortlist.
function readStoredQuiz(value) {
  const isGenreList = (ids) => Array.isArray(ids) && ids.every((id) => GENRES.some((genre) => genre.id === id));
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_PEOPLE &&
    value.every(
      (person) =>
        person &&
        typeof person.name === 'string' &&
        person.name.length <= MAX_NAME_LENGTH &&
        isGenreList(person.genres) &&
        isGenreList(person.avoid) &&
        Array.isArray(person.favorites) &&
        person.favorites.length <= MAX_FAVORITES &&
        person.favorites.every((title) => typeof title === 'string' && title.length <= MAX_FAVORITE_LENGTH) &&
        ERAS.some(({ id }) => id === person.era),
    );
  if (!valid) throw new Error("Those quiz answers couldn't be saved.");
  return value.map(({ name, genres, avoid, favorites, era }) => ({ name, genres, avoid, favorites, era }));
}

// What Claude sees about each viewer in place of their rating history.
function describeViewer(person) {
  return {
    name: person.name,
    interests: {
      into: genreNames(person.genreIds),
      skip: genreNames(person.avoidGenreIds),
      lovedLately: person.favorites,
      era: ERAS.find(({ id }) => id === person.era).name,
    },
  };
}

function bySourceCount(a, b) {
  return b.sources.length - a.sources.length;
}

// Films from more than one person go first, then each person's films take turns,
// so the first person's films can't use up every check.
function chooseFilmsToCheck(films, people) {
  const sorted = [...films].sort(bySourceCount);
  const shared = sorted.filter((film) => new Set(film.sources.map(({ person }) => person)).size > 1);
  const queues = people.map(({ name }) =>
    sorted.filter((film) => !shared.includes(film) && film.sources[0].person === name),
  );

  const chosen = [...shared];
  while (chosen.length < MAX_CANDIDATES_CHECKED && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) {
      if (queue.length > 0 && chosen.length < MAX_CANDIDATES_CHECKED) chosen.push(queue.shift());
    }
  }
  return chosen.slice(0, MAX_CANDIDATES_CHECKED);
}

// The years every viewer's era allows, or null when two eras never overlap.
function sharedEra(people) {
  const ranges = people.map((person) => eraYears(person.era));
  const fromYears = ranges.map(({ fromYear }) => fromYear).filter(Boolean);
  const toYears = ranges.map(({ toYear }) => toYear).filter(Boolean);
  const fromYear = fromYears.length > 0 ? Math.max(...fromYears) : undefined;
  const toYear = toYears.length > 0 ? Math.min(...toYears) : undefined;
  if (fromYear && toYear && fromYear > toYear) return null;
  return { ...(fromYear ? { fromYear } : {}), ...(toYear ? { toYear } : {}) };
}

// One search for films the whole group can share: genres everyone is into, or failing that,
// films that combine each person's first genre. Null for one viewer or eras that never overlap.
function groupSearch(people) {
  const era = sharedEra(people);
  if (people.length < 2 || !era) return null;
  const common = people[0].genreIds.filter((id) => people.every((person) => person.genreIds.includes(id)));
  if (common.length > 0) return { genreIds: common, ...era };
  return { allGenreIds: [...new Set(people.map((person) => person.genreIds[0]))], ...era };
}

// A film fits a viewer when it's in a genre they're into and from the era they chose.
function fitsTaste(film, person) {
  const intoNames = genreNames(person.genreIds);
  const { fromYear, toYear } = eraYears(person.era);
  const year = Number(film.year);
  const inEra = (!fromYear || year >= fromYear) && (!toYear || (year > 0 && year <= toYear));
  return inEra && film.genres.some((genre) => intoNames.includes(genre));
}

// Credit goes to everyone a film fits, not only whoever's search found it,
// so labels and Claude both see when a film suits more than one viewer.
function creditEveryoneItFits(film, sources, people) {
  const credited = [...sources];
  for (const person of people) {
    if (!credited.some((source) => source.person === person.name) && fitsTaste(film, person)) {
      credited.push({ type: 'interest', person: person.name });
    }
  }
  return credited;
}

function hasWayToWatch(options) {
  return Object.values(options).some((names) => names.length > 0);
}

async function buildQuizCandidates({ people, region, tmdb, services = [], subgenres = [], filmPeople = [] }) {
  const picked = SERVICES.filter((service) => services.includes(service.id));
  const avoidGenreIds = [...new Set(people.flatMap((person) => person.avoidGenreIds))];
  const avoidNames = new Set(genreNames(avoidGenreIds));
  const pool = new Map();
  const favoriteIds = new Set();
  let unmatched = 0;

  function addToPool(film, source) {
    if (!pool.has(film.id)) pool.set(film.id, { ...film, sources: [] });
    const { sources } = pool.get(film.id);
    if (!sources.some((existing) => existing.person === source.person && existing.type === source.type)) {
      sources.push(source);
    }
  }

  for (const person of people) {
    const pages = Array.from({ length: DISCOVER_PAGES_PER_PERSON }, (_, index) => index + 1);
    const discovered = await mapWithLimit(pages, MAX_TMDB_REQUESTS_AT_ONCE, (page) =>
      tmdb.discoverMovies({ genreIds: person.genreIds, avoidGenreIds, ...eraYears(person.era), page }),
    );
    for (const film of discovered.flat()) addToPool(film, { type: 'interest', person: person.name });

    const found = await mapWithLimit(person.favorites, MAX_TMDB_REQUESTS_AT_ONCE, (title) =>
      tmdb.findMovie(title),
    );
    unmatched += found.filter((match) => !match).length;
    const matches = found.filter(Boolean);
    matches.forEach((match) => favoriteIds.add(match.id));

    const recommendationLists = await mapWithLimit(matches, MAX_TMDB_REQUESTS_AT_ONCE, (match) =>
      tmdb.getRecommendations(match.id),
    );
    matches.forEach((match, index) => {
      for (const film of recommendationLists[index]) {
        addToPool(film, { type: 'recommended', person: person.name, because: match.title });
      }
    });
  }

  // Every film this search finds fits the whole group, so it's credited to everyone and checked first.
  const shared = groupSearch(people);
  if (shared) {
    for (const film of await tmdb.discoverMovies({ ...shared, avoidGenreIds, page: 1 })) {
      for (const person of people) addToPool(film, { type: 'interest', person: person.name });
    }
  }

  // Tonight's refinements pull in films tagged with the subgenres or featuring the chosen people.
  // They're credited later, once their genres are known.
  const refinedIds = new Set();
  async function addRefinedFilms(filters) {
    const pages = Array.from({ length: DISCOVER_PAGES_PER_PERSON }, (_, index) => index + 1);
    const discovered = await mapWithLimit(pages, MAX_TMDB_REQUESTS_AT_ONCE, (page) =>
      tmdb.discoverMovies({ ...filters, avoidGenreIds, page }),
    );
    for (const film of discovered.flat()) {
      refinedIds.add(film.id);
      if (!pool.has(film.id)) pool.set(film.id, { ...film, sources: [] });
    }
  }
  const keywordIds = [...new Set(subgenres.flatMap((subgenre) => subgenre.keywords))];
  if (keywordIds.length > 0) await addRefinedFilms({ keywordIds });
  if (filmPeople.length > 0) await addRefinedFilms({ personIds: filmPeople.map((person) => person.id) });

  // Films someone named as a favorite have already been seen. Refined films go first, because
  // only they can pass tonight's filters and the genre films would otherwise use up the cap.
  const unseen = [...pool.values()].filter((film) => !favoriteIds.has(film.id));
  const toCheck = [
    ...unseen.filter((film) => refinedIds.has(film.id)),
    ...chooseFilmsToCheck(unseen.filter((film) => !refinedIds.has(film.id)), people),
  ].slice(0, MAX_CANDIDATES_CHECKED);
  const allDetails = await mapWithLimit(toCheck, MAX_TMDB_REQUESTS_AT_ONCE, (film) =>
    tmdb.getDetails(film.id),
  );

  const candidates = [];
  let notAvailable = 0;

  allDetails.forEach((details, index) => {
    if (details.status !== 'Released') return;
    // Recommendations aren't filtered by genre, so an avoided genre is caught here.
    if (details.genres.some((genre) => avoidNames.has(genre))) return;

    // Details cached before watch options were saved have none, so those films stay in.
    const { providersByRegion, watchOptionsByRegion, status, ...film } = details;
    const watchOptions = watchOptionsByRegion ? watchOptionsByRegion[region] : null;
    if (watchOptionsByRegion && !(watchOptions && hasWayToWatch(watchOptions))) {
      notAvailable += 1;
      return;
    }

    // Services are optional. When some are picked, only films streaming on them count.
    const providerIds = providersByRegion?.[region] ?? [];
    const onServices = picked.filter((service) => service.providerIds.some((id) => providerIds.includes(id)));
    if (picked.length > 0 && onServices.length === 0) {
      notAvailable += 1;
      return;
    }

    // A refined film that fits nobody's genres or era was still asked for, so it's everyone's.
    const sources = creditEveryoneItFits(film, toCheck[index].sources, people);
    candidates.push({
      ...film,
      watchOptions,
      ...(picked.length > 0 ? { services: onServices.map((service) => service.name) } : {}),
      sources: sources.length > 0 ? sources : people.map((person) => ({ type: 'interest', person: person.name })),
    });
  });

  return {
    candidates,
    stats: { checked: toCheck.length, notAvailable, unmatched },
  };
}

module.exports = {
  readAnswers,
  readStoredQuiz,
  describeViewer,
  buildQuizCandidates,
  eraYears,
  mapWithLimit,
  GENRES,
  ERAS,
  SERVICES,
  REGIONS,
  MAX_CANDIDATES_CHECKED,
};
