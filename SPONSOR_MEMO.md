# Sponsor Memo — Invest, Maintain, or Sunset

**Due:** Monday, Dec 14, 2026 at noon, New York time  
**Product:** The Shortlist ([Live URL](https://the-shortlist-2m9i.onrender.com/))  
**Builder:** Demars Berhe

---

## 1. Executive Call: `SUNSET`
I recommend we stop building The Shortlist as a standalone app. The product works: it turns "what should we watch?" into a grounded shortlist in under two minutes. But the idea is too small to stand alone. It belongs as a feature inside an app movie fans already open, like Letterboxd, and its use case is too occasional to bring people back often enough to sustain a product.

---

## 2. Real Usage & Evidence
- **Users & sessions (with PostHog evidence):** Four friends-and-family testers (Liz, Eyobell, Phil, Alyssa). [Add PostHog numbers: unique users, shortlists built, repeat visits.]
- **What worked in their hands:** Fast, specific picks across services, a "why this pick" line tied to each person's answers, and group lists that label whose taste each film fits. Output quality evals rose from 33.5 to 37.5 out of 40.
- **Where they got stuck or what broke:** Most of the value is in one moment: deciding tonight. Testers had no reason to come back between movie nights, and nothing in the app gives them one.

**Why this doesn't hold up as a standalone product:**
1. **It's a feature, not a destination.** The Shortlist's inputs (films you love, genres, era) and its output (a watchlist-style list) are what Letterboxd already holds. Letterboxd has the taste data, the social graph and the daily habit. We asked users to retype that taste into a quiz, and we removed Letterboxd import in December to keep one simple way in. A Letterboxd "pick for tonight" button would beat us on setup and reach.
2. **Usage is too rare.** People use the app at most a few nights a week, usually once, for a couple of minutes. That's too thin to build a habit, an audience or a revenue model on, and each visit after a quiet spell can start with a one-minute cold start.
3. **No defensible edge.** Cross-service where-to-watch comes from TMDB/JustWatch, and the ranking is a Claude call. A larger platform could copy both quickly.

---

## 3. Total Cost of Ownership (TCO) & Unit Economics

| Cost Category | Actual Spend | Notes |
| :--- | :--- | :--- |
| **Coding Agent / Build Tokens** | `$[fill in]` | |
| **Runtime Inference / API Calls** | `≈ $6.90` | Sum of weekly Claude logs; avg `≈ $0.05` per shortlist (`$0.09` on retry) |
| **Hosting & Infrastructure** | `$0` | Render free plan, Neon Postgres, TMDB API |
| **Builder Hours** | `15.5 hrs` | Builds 1–5 |
| **Total Sprint Cost** | **`≈ $6.90 + [agent] + 15.5 hrs`** | |

Running costs are low, but low cost doesn't fix low demand.

---

## 4. What Broke (and How You Recovered)
- **Retrieval:** Films from the director filter were cut by a 60-film cap before Claude saw them. Fixed, and covered by tests.
- **Title matching:** Titles typed with a year ("Spirited Away (2001)") failed search. Fixed. Misspellings ("the godfater") are still dropped without telling the user.
- **Model honesty:** Generic or stretched "why" lines were tightened in the prompt, but the app still never says when nothing matches one viewer (eval case 10).
- **Ops:** No secrets found in the repo or its history, spend is capped (Anthropic limit plus 50 shortlists a day), and a Render rollback was tested and worked.

---

## 5. Risks & Next 30 Days (Sunset)
**What we learned:** A group taste blend with a grounded "why" is a real improvement over scrolling, but it's worth most as a feature inside a platform that already has users' taste history and daily attention.

**Archive:**
- Keep the repo, the PRD (`docs/index.html`), the eval set (`evals/`) and the demo video as a reference or pitch for a feature at a larger platform.
- Take the Render service down or leave it asleep, revoke the Anthropic and TMDB keys, and export then delete the Neon database once testers are told.
