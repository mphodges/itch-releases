# HANDOFF

Notes for the agent working on this repo (the shared library `js/matthodges-core.js` and the release manifests). Newest entry first.

## 2026-12-22: From Prana: MHCore importData finding
- Added finding 14 to the library review, `shared/misc/docs/matthodges-core-REVIEW.md` (misc commit 5f71e6f): in `importData`, on the `showOpenFilePicker` path (a full desktop browser window, not itch or the APK), a file that is not valid JSON throws in `JSON.parse`. The `catch` rejects only for `AbortError`, so the error falls through to the file-input fallback, which calls `input.click()` after the user's click is used up. The browser may refuse that second dialog, so the promise never settles and the app shows no message. Found by reading the code in Prana's bundled copy (1.3.7); the same code is still in `js/matthodges-core.js` 1.3.11. Not reproduced in a browser.
- Suggested fix: reject with "Invalid JSON file" (as the fallback path does) on a parse error, and fall through only when the picker itself is unavailable. Check it in practice first, then fix it in `js/matthodges-core.js` from the library's own chat. Prana's Import already shows "This file could not be read as JSON. Nothing was imported." when the library rejects, so it needs no change.
