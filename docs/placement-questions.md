# Placement Question Bank Format & CLI Importer

Placement tests are graded strictly on the server. Answer keys are never shipped in the frontend bundle and cannot be imported over HTTP. Use the local CLI importer against your target database (`staging` first, then `production`).

---

## 1. Required Fields & Validation Rules

| Field (JSON / CSV) | Required | Rules |
| --- | --- | --- |
| `id` | Yes | Unique string (`<= 64` chars). Duplicate IDs in a file fail the entire import. |
| `level` (`targetLevel`) | Yes | One of `N4`, `N3`, `N2`, `N1`. |
| `category` | Yes | One of `kanji`, `vocabulary`, `grammar`, `reading`. |
| `question` | Yes | Non-empty question prompt. |
| `questionRomaji` (`question_romaji`) | No | Optional romaji reading; defaults to `""`. |
| `options` (`option_0`..`option_3` in CSV) | Yes | At least **4** non-empty answer choices. Fewer than 4 choices is rejected. |
| `answerIndex` (`correctOptionIndex`) | Yes | `0`-based integer index into `options` (`0..3`). Missing or out-of-range values are rejected. |
| `explanation` | Yes | Non-empty explanation shown to the learner **after** submission. |
| `isActive` (`is_active`) | No | `true` by default. Set `false` to retire a question without deleting historical attempt references. |

Templates:
- JSON template: [placement-questions.template.json](./templates/placement-questions.template.json)
- CSV template: [placement-questions.template.csv](./templates/placement-questions.template.csv)

---

## 2. Pool Size & Guessing Probability (4 Answer Choices)

With the default configuration (`PLACEMENT_QUESTIONS_PER_ATTEMPT=8`, `PLACEMENT_PASS_SCORE=7`, **4** options per question, and `PLACEMENT_MIN_POOL_PER_LEVEL=24` = `3x` attempt size):
- The probability of passing (`>= 7/8`) by pure random guessing with 4 choices is:
  $$\binom{8}{7}\left(\frac{1}{4}\right)^7\left(\frac{3}{4}\right)^1 + \binom{8}{8}\left(\frac{1}{4}\right)^8 = \frac{25}{65{,}536} \approx 0.038\% \text{ (about 1 in 2,621)}$$
- Each level (`N4`, `N3`, `N2`, `N1`) requires at least **24 active questions** (`PLACEMENT_MIN_POOL_PER_LEVEL`) before `GET /api/users/placement/:level` will issue an attempt (otherwise it fails closed with `503 PLACEMENT_POOL_INSUFFICIENT`).

---

## 3. Running the Local CLI Importer

1. Point `.env` (or environment variables) to your **staging** database first.
2. Run:
   ```powershell
   npm --prefix backend run import:placement -- ..\path\to\your-questions.json
   ```
   (or pass a `.csv` file).
3. Validation runs across all rows before any DB write; if any row fails validation, zero rows are written.
4. Re-running with existing IDs updates those questions in place (`ON DUPLICATE KEY UPDATE`).
