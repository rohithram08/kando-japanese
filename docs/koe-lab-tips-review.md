# Koe Lab Curated Tips Library — Review Tracker

> **Status**: **Needs native-teacher review** (`meta.status: "needs_native_teacher_review"` in `backend/src/data/koeLabTips.json` and `src/data/speech/koeLabTips.json`).
>
> **Gating**: `KOE_TIPS_REVIEWED` defaults to `false`. Until a native Japanese teacher reviews these tips and `KOE_TIPS_REVIEWED=true` is explicitly set, every tip displayed in Koe Lab carries a translated **"Beta · Unreviewed"** badge (`koe.tips_beta`) so unreviewed tips are never presented as authoritative.

## Purpose
Tips are deterministic, JSON-authored entries keyed by detected mora error type and learner native language (`ta` for Tamil speakers, `en` default fallback). No free-form LLM advice is required.

## Tamil-Speaker Phonetic Contrasts Covered
| Error Key | Phonetic Focus | Source / Rationale Notes | Review Status |
| --- | --- | --- | --- |
| `long_vowel` | Short vs long vowels (`おばさん` vs `おばあさん`, `ー`) | Contrast with Tamil குறில் vs நெடில் vowel length | Needs native-teacher review |
| `sokuon` | Geminate pause (`っ` in `きって` vs `きて`) | Contrast with Tamil doubled stops (`க்க`, `த்த`, `ப்ப`) | Needs native-teacher review |
| `moraic_n` | Full-beat nasal (`ん` in `ほん`) | Prevent vowel-nasalization collapse; place assimilation before `p/b/m`, `t/d/n`, word-final | Needs native-teacher review |
| `voiced_voiceless` | Unvoiced `k/t/p` vs voiced `g/d/b` (`か/が`, `た/だ`, `ぱ/ば`) | Tamil intervocalic stops voice automatically; Japanese medial voiceless stops remain unvoiced | Needs native-teacher review |
| `fu` | Bilabial fricative `ふ` | Distinguish soft bilabial `ふ` from labiodental English `f` or stop `p` | Needs native-teacher review |
| `tsu` | Affricate `つ` vs `す` | Crisp alveolar stop release into unrounded `u` | Needs native-teacher review |
| `shi_chi` | Fricative `し` vs affricate `ち` | Separate continuous `sh` from stopped `ch` | Needs native-teacher review |
| `za_row` | `ざ/ず/ぜ/ぞ` vs `じ` (`ざ行`) | Maintain voiced alveolar buzz distinct from `s` and palatalized `j` | Needs native-teacher review |
| `ra_row` | Alveolar tap `ら/り/る/れ/ろ` | Single light tap vs retroflex Tamil `ழ/ள` or trilled `ற்ற` | Needs native-teacher review |
| `devoiced_vowel` | Devoiced final `す`/`し` (`です`, `ます`) | Whispered final `u` instead of heavy Tamil `உ` release | Needs native-teacher review |
