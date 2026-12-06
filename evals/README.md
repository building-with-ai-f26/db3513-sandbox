# Shortlist evals

Ten quiz inputs for checking shortlist quality: 6 normal, 2 messy and 2 adversarial. The rubric and the before-and-after scorecard are on the product page (`docs/index.html`, "Output Quality Evals").

- `test-set.json`: the inputs, each with what it probes and what a good result looks like.
- `run.js`: runs every case through the same steps as `/api/quiz-shortlist`, with real TMDB and Claude, and saves one JSON file per case.
- `results/before`, `results/after`: the runs before and after the Build 4 fixes. Prompt text is left out to keep them short. They also hold the two Letterboxd cases (`normal-5`, `messy-3`), which were retired when Letterboxd mode was removed.
- `results/group-before`, `results/group-after`: the four group cases before and after crediting a film to everyone it fits and asking Claude to give every viewer a pick.
- `results/shared-before`, `results/shared-after`: the group cases after adding a search for films the whole group shares and asking for mostly shared picks. The couple with no genre in common (`normal-6`) went from 2 to 6 picks that fit both; the other group cases didn't change.
- `results/split-after`: the group of three after asking for picks split between the viewers, each written to one of them by name, when no film fits everyone.
- `results/balanced`: the three group cases after asking for about half shared picks and the rest split evenly, rebalanced from the backups, and crediting subgenre and person films only to the viewers they fit. No shared genre: 4 Both, 2 and 2. Whodunit: 5 Both, 2 Sam, 1 Priya (was 8 Both). Group of three: 1 pair, then 2, 2 and 3 each.

Run from the repo root:

```
node --env-file=.env evals/run.js <label>
```

Add case ids after the label to run only those cases, for example `evals/run.js groups normal-2-couple-quiz-whodunit`. Results land in `evals/results/<label>/`. Each case that reaches Claude is a paid call, so a full run costs about as much as ten shortlists. `npm test` stays free.

## The rubric

Each case scores one point per rule, half for a partial pass, for a maximum of 4.

1. **Real picks, right count.** Every film is a candidate on the viewer's services, no repeats, and the promised number of picks.
2. **Grounded why.** Each line names something the viewer gave: a favorite, a rated film, a subgenre, a person or a quiz answer.
3. **Mood and format.** Fits tonight's mood; one sentence of at most 25 words, speaking to "you", no spoilers.
4. **Honest when input is thin.** Says plainly what couldn't be matched instead of padding or bluffing.
