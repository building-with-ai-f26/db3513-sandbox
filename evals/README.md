# Shortlist evals

Nine quiz inputs for checking shortlist quality: 5 normal, 2 messy and 2 adversarial. The rubric and the before-and-after scorecard are on the product page (`docs/index.html`, "Output Quality Evals").

- `test-set.json`: the inputs, each with what it probes and what a good result looks like.
- `run.js`: runs every case through the same steps as `/api/quiz-shortlist`, with real TMDB and Claude, and saves one JSON file per case.
- `results/before`, `results/after`: the runs before and after the Build 4 fixes. Prompt text is left out to keep them short. They also hold the two Letterboxd cases (`normal-5`, `messy-3`), which were retired when Letterboxd mode was removed.
- `results/group-before`, `results/group-after`: the four group cases before and after crediting a film to everyone it fits and asking Claude to give every viewer a pick.

Run from the repo root:

```
node --env-file=.env evals/run.js <label>
```

Add case ids after the label to run only those cases, for example `evals/run.js groups normal-2-couple-quiz-whodunit`. Results land in `evals/results/<label>/`. Each case that reaches Claude is a paid call, so a full run costs about as much as nine shortlists. `npm test` stays free.

## The rubric

Each case scores one point per rule, half for a partial pass, for a maximum of 4.

1. **Real picks, right count.** Every film is a candidate on the viewer's services, no repeats, and the promised number of picks.
2. **Grounded why.** Each line names something the viewer gave: a favorite, a rated film, a subgenre, a person or a quiz answer.
3. **Mood and format.** Fits tonight's mood; one sentence of at most 25 words, speaking to "you", no spoilers.
4. **Honest when input is thin.** Says plainly what couldn't be matched instead of padding or bluffing.
