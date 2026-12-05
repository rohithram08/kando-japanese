# Koe Lab (声ラボ) — Architecture, Limitations & Evaluation Protocol

## 1. Overview & Honest Capabilities
Koe Lab (声ラボ) combines deterministic mora-level diffing with Groq `whisper-large-v3-turbo` transcription (`POST /api/ai/pronunciation-check`) to give learners **AI estimate** pronunciation feedback and curated tips.

### What Whisper-Based Checking Cannot Do
- **Auto-correction bias**: Speech-to-text models (including Whisper) are trained to output plausible Japanese words and may silently auto-correct minor vowel/consonant errors into the intended word.
- **No reliable acoustic pitch accent**: Whisper outputs text and word-level timestamps, **not** pitch (F0) contours. Pitch contour diagrams in Koe Lab come from reference dictionary data (`pitchData.ts`) for study only — Koe Lab does not grade acoustic pitch accent.
- **UI labeling**: Results are always labeled **`AI estimate`**, never "perfect" or "correct pronunciation".

---

## 2. Transcription & Kanji-to-Kana Strategy
- **Groq Whisper parameters**: `model=whisper-large-v3-turbo`, `language=ja`, `temperature=0`, `response_format=verbose_json`, `timestamp_granularities[]=word`, and **no `prompt` parameter** (no target-word prompt bias). Word timestamps are used only as an advisory duration signal.
- **Kanji-to-kana handling**:
  1. Normalize katakana → hiragana and strip punctuation.
  2. Compare the heard transcript against `targetJapanese` first; if it matches the known target kanji form, map it directly to `targetReading` without loading a morphological tokenizer.
  3. **Bundle/cold-start tradeoff**: Bundling a dictionary-based kanji tokenizer (such as `kuromoji` with ~15+ MB IPADIC dictionaries) on Vercel Serverless or the browser was rejected for G1 to avoid cold-start and bundle regressions.

---

## 3. Privacy, Data Sent to Groq & Kill Switch
- **Explicit, revocable consent**: Stored per user in `user_koe_consents` (`GET/PUT /api/ai/koe-lab/consent`). Uploads without consent return `403 KOE_CONSENT_REQUIRED`.
- **What goes to Groq**: Only the short (`<= 10s`, `<= 2 MB`) audio clip and `language=ja` (`temperature=0`). No user email, username, or target-word prompt is sent.
- **Zero retention on Kando**: Audio buffers live in `multer.memoryStorage()` for the request duration only and are never written to disk, database, logs, or error traces.
- **Kill switch & durable quotas**: `KOE_AI_ENABLED=false` disables the server AI path (`503 KOE_AI_DISABLED`). Per-user (`KOE_AI_USER_DAILY_CAP`, default `40`) and global (`KOE_AI_GLOBAL_DAILY_CAP`, default `2000`) daily caps are enforced in `koe_ai_quotas`; on exhaustion or Groq failure, the UI falls back to the offline client mora diff with a translated notice.

---

## 4. Slow-Mo Playback Source
- Slow-Mo (`0.65x`), Clear (`0.85x`), and Normal (`1.0x`) playback use the browser's built-in `window.speechSynthesis` (`ja-JP`). No unlicenced third-party audio files are bundled. If a device has no Japanese TTS voice installed, Koe Lab shows a translated warning (`koe.no_ja_voice`).

---

## 5. Evaluation Protocol & Measurement Status
- **Status**: **Not yet measured with real recordings.** (Do not cite accuracy percentages until measured on real student audio.)
- **Harness**: `backend/src/services/__tests__/koeLabEvalHarness.ts` (`runKoeEvalHarness`) accepts a labelled dataset of `{ id, targetJapanese, targetReading, expectedError, simulatedTranscript }` and outputs per-sample detection (`detectedExpectedError: true/false`).
- **Protocol for real-recording evaluation**:
  1. Collect consented, anonymized test clips from learners (covering long vowels, sokuon `っ`, `ん`, `つ`, `ふ`, `し/ち`, `ざ行`, `ら行`, and voiced/voiceless pairs).
  2. Have a native Japanese teacher label each clip with the true error type(s).
  3. Run the clips through `transcribeWithGroqWhisper` + `runKoeEvalHarness` and record precision/recall per error category before tuning thresholds.
