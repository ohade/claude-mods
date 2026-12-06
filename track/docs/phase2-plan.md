# TRACK-46 Phase 2 project plan

Started 2026-11-10. Owner: Ohad. Lead: Claude (track-manager). Reviewer: Codex over AMQ
(`track-manager` room).

## Why Phase 2

Stage 1 (slices 1–11) split `register.tsx` down to 276 lines without changing behaviour. A Fable 5.2
review found that the moves were safe but only shifted complexity around. The largest cost was the
helper checks that pin file bytes and layout: 104 of the 115 commits in the refactor range only
re-pointed those checks or refreshed the build identity.

Phase 2 removes that drag and fixes two real design problems. Success is fewer re-point commits per
change and fewer lines. File count is not a goal.

## How each unit runs

1. The lead does the unit under the gates below.
2. The lead stops and asks Codex for a blind review of the unit's diff.
3. The lead reports the unit and Codex's verdict to Ohad, then waits for his go before the next unit.

## Units

| # | Unit | Goal | Size | Proof | Status |
|---|---|---|---|---|---|
| 1 | Retire structure pins | Helper checks stop pinning file bytes, file names, line caps and git history. Behaviour stays covered. | 4–6 h | Inventory table: every removed pin names the behaviour test that covers it and a mutant that test kills, or is marked "structure only" with Ohad's OK. Full suite and remaining helpers green. | done; Codex ACCEPT 2026-11-10. 600 pins removed, 107 kept until fault-proven. Record: `phase2-unit1-pin-disposition.md` |
| 2 | Runner flakiness (TRACK-41) | A green run can be trusted under load. | sized after a probe | Repeated runs under load with no "did not load" line. | done; Codex ACCEPT 2026-11-11. `scripts/land.sh` runs every engine call from a pinned copy of the engine. The machine-level cause, sessions that reinstall the engine during self-updates, needs a settings change that waits for Ohad's approval. |
| 3 | Single Stop decider (plan U5, D1 option A) | The command hook decides every Stop block. Module Stop-decision code is removed. | 4–8 h | Failing test first for the moved open-question check. Hook time and snapshot size measured. One live Stop block. | landed 2026-12-04 at d08313f; Codex ACCEPT of that SHA. Step C removed the module Stop decisions and fixed the publish fence and the save handoff that its reviews found. Record: `phase2-unit3-step-c-disposition.md`, including its unresolved follow-ups. Measured on the live snapshot after landing: 1,539 bytes (cap 16 KiB); the command hook took a median of 37.1 ms over 20 runs (90th percentile 43.5 ms, Python start included). One live Stop block: observed 2026-12-04 at 22:04 local, decided by the command hook `stop-gate.py` on 101e754. Steps A and B: Codex ACCEPT 2026-11-11. Step A: the hook words the open-question block as the module does. Step B: the module learns held inputs from the hook's claim files. Step B changes one narrow behaviour: an input the hook already held counts as held in the module, so the module's failure fallback does not block a second time for it. Step C had Ohad's go of 2026-11-11. |
| 4 | `ledger-store.ts` by job, then one save helper (U4) | Gate publish, blob save, compaction and retention, history, and export/import each get a module. Four save copies become one. | 6–10 h | Behaviour tests unchanged. Live save and restore. The save-helper part waits on TRACK-40 and TRACK-36. | deferred 2026-11-11 with Ohad's go: runs after unit 5, together with the save helper. The file split alone adds files and lines. |
| 5 | Dead code and tiny-file merge (U2) | Remove six unused declarations in `register.tsx`, move its 55 lines of logic to a module, remove test-only `writeBlob`/`parseBlobPointer`, merge 2–16-line files, turn on unused-local checking. | 2–3 h | Typecheck and suite green. | done; landed 2026-11-13 in f942ea5..62ecc84 (pin part, part 5a, part 5b; refuter ACCEPT on each). Codex blind review ACCEPT 2026-12-06 of that range; its two lows (this row, and nine atom comments that still named register.tsx) are fixed in the commit that adds this note. Merged: `deploy-drift.ts` into `session-events.ts`, `identity-read.ts` into `diagnose-bundle.ts`. Kept six small files, because each merge costs more check edits than the lines it saves (unit 5 design): `build-identity.ts` (generated), `pane-elements.ts` (shared pane type), `steps.ts` (shared step predicates), `clear-commands.ts` (step-clear policy with two callers), `restore-source.ts` (separately tested restore normalization), `retention.ts` (the retention API over five modules). Typecheck and suite: the `land.sh` run that lands this note. |
| 6 | Module folders (added 2026-11-11) | The files of `track/hooks` move into six folders: entry, pane, turn, tools, storage, model. One check fails on an import against the direction entry → pane, turn, tools → storage → model. | 3–5 h | The check fails on a planted wrong-direction import and passes without it. Suite green. | pending; after unit 5 |

Not doing: more handler-module carving, breaking up `paneRender` for size, a DI or ports layer, new
line caps or byte pins, and renaming tests by behaviour (U6) before unit 1 is done.

## Unit 1 detail

Inventory baseline (2026-11-10): 60 `check_*.ts` helpers. 30 read hook source as text. About 219
SHA-256 literals, 168 of them in `check_pane_frame.ts` (64), `check_pane_models.ts` (58) and
`check_pane_viewport.ts` (46). Six helpers hash historical files through `git show <commit>`. About
12 enforce line caps.

Pin classes and the action for each:

- **A. Hashes of historical commits** (`git show <sha>:file`). History cannot change, so these
  guard nothing. Delete.
- **B. Hashes of current source bytes.** These fail on any edit, comments included. Replace with a
  behaviour test when the intent is behaviour. Delete when the intent was "do not touch during the
  refactor".
- **C. Line caps and file-name or owner checks.** Delete unless a cap protects a real limit, and
  state that limit.
- **D. Source-text scans for a rule** (for example "no SDK import outside adapters", "no spawn with
  cwd"). Keep when behaviour cannot test the rule. Prefer an import-based check over text matching.
- **Keep:** the SDK-import rule in `architecture.ts`.

Steps:

1. Build the inventory table: one row per pin, with helper, class, covering test and action.
2. For each B or C pin whose behaviour has no test, write the test first and show it kills a
   deliberate fault.
3. Remove pins in small commits, one helper at a time.
4. Run the full `land.sh`.
5. Codex blind review, then stop for Ohad.
6. Land.

Measure: the re-point commits that a no-op move of one function needs, before and after.

## Gates for every unit

- Failing test first for any behaviour change, with the same test-file SHA-256 at red and green.
- `land.sh`: full suite, helpers, typecheck, build identity, SDK pin.
- Codex ACCEPT before landing.
- Removed checks are named in the commit and in a disposition note.
