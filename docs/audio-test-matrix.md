# Audio & Microphone Manual Verification Matrix

Automated unit tests (`src/components/chatbot/__tests__/SpeechInput.test.tsx`) verify error classification, `MediaStreamTrack` / `AudioContext` release on unmount, and `devicechange` / `track.ended` handling using mocked `navigator.mediaDevices` and `AudioContext`. **Real-device and OS-level audio routing below has NOT been tested in this automated run and requires manual verification.**

| Scenario | Platform / Browser | Steps | Expected Result |
| --- | --- | --- | --- |
| Mic in use by Zoom / Meet / Teams (`NotReadableError`) | Windows / macOS Chrome | Join an active Zoom/Meet/Teams call, then click the mic button in Kando chat/SpeechPage | Clear translated `"in use by another app"` message appears with **Retry mic** and **Type instead** fallback; no auto-restart loop |
| Permission denied (`NotAllowedError`) | Chrome / Firefox / Edge | Block microphone permission for site and click mic | Clear permission message + **Retry mic** + **Type instead** fallback |
| Unplug USB / Bluetooth mic mid-utterance | Windows / macOS | Start listening, then unplug USB headset or turn off Bluetooth headset | Recording stops cleanly (`track.ended` / `devicechange`), tracks/AudioContext release, `"disconnected"` message + **Retry mic** appear |
| Bluetooth HFP/A2DP profile switch | macOS / Windows / Android | Connect Bluetooth earbuds with mic, start listening, then play TTS audio | Mic releases cleanly before TTS playback; no stuck audio focus |
| Safari / iOS WebKit | macOS Safari / iOS Safari | Open Chat & SpeechPage, test voice button and text-only fallback | Clean fallback message if `SpeechRecognition` is unavailable; no crash on unmount |
| Android Chrome | Android 13+ Chrome | Grant/deny mic, lock screen mid-session, return | Tracks released on unmount/hide; no background mic indicator stuck |
| Koe Lab MP4 recording (`audio/mp4`) | iOS Safari 16+ / macOS Safari | Grant AI consent on `/koe-lab`, record a word for 2–3s, stop | `MediaRecorder` sends `audio/mp4` with valid `ftyp` magic bytes; returns `AI estimate` score & mora chips |
| Koe Lab WebM recording (`audio/webm`) | Android Chrome / Desktop Chrome | Grant AI consent on `/koe-lab`, record `おばあさん` shortened to `おばさん` | `MediaRecorder` sends `audio/webm` (`1A 45 DF A3`); `long_vowel` tip displayed |
| Missing Japanese TTS voice | Clean Windows/Linux/Android without `ja-JP` TTS pack | Open `/koe-lab` and click `Slow-Mo (0.65x)` | Translated `koe.no_ja_voice` banner appears cleanly without throwing |
