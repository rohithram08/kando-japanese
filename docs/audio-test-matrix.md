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
