# The Mac app could not find its Bible helper

2026-11-28. Reported by the user on the Mac mini: **Settings > Advanced > Mac: inspect ProPresenter** said "The Mac Bible helper is not part of this copy of VerseCue".

## Cause

The helper is in every Mac download since 0.6.3, at `VerseCue.app/Contents/Resources/native/VerseCue.BibleBridge`. VerseCue chose between that location and the source-code location (`native/bin/`) using Electron's `app.isPackaged`. Electron decides that only from the program's file name: anything named `electron` counts as "not packaged". The Mac app's program is still `VerseCue.app/Contents/MacOS/Electron`, so on the Mac VerseCue looked in the source folder, found nothing and reported the helper missing. On Windows the program is `VerseCue.exe`, so Windows was not affected.

The Mac CI never asked the packaged app to start its helper; it only built the helper and tested it on its own. So the fault went unnoticed until the first real Mac use.

## Fix

`core/helper-location.cjs` treats the app as packaged unless it was started as `electron <folder>` (`process.defaultApp`), and `desktop/main.cjs` uses it. Speech files never used `app.isPackaged` and were not affected.

## Verification

| Check | Result |
| --- | --- |
| `tests/helper-location.test.cjs`: Mac app named Electron, Windows packaged app, running from source on both | 3/3 pass |
| `scripts/test-mac-helper-bundled.cjs` (Mac CI, both architectures): starts the packaged Mac app and asks for the inspection; the helper must be found and answer, which without ProPresenter means asking for Accessibility permission or for ProPresenter to be opened | Fails on the code before the fix; passes with it (CI runs recorded in the PR) |

The inspection itself still has to be run on the Mac with ProPresenter open. That is the next step of the Mac Bible helper ([docs/107](107-remaining-work-and-acceptance.md)).
