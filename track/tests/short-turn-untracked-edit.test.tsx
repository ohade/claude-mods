import { expect, test } from 'claude-code/testing'
import { freshnessCandidates } from '../hooks/turn-policy'
import type { Activity, Ledger, StepFreshness, Turn } from '../types'

// M11 (Ohad, 2026-12-09): a turn with up to 3 edits and no tracked step is not an untracked-edit
// stop. Four or more edits with no step still are; a tracked step still clears it.

const activity: Activity = { isWorking: false, agentCalls: [], askCalls: [], background: [] }
const ledger: Ledger = { v: 1, nextQuestionId: 1, prompts: [], questions: [], steps: [] }
const kindsFor = (edits: number, steps: number, withFreshness = true): string[] => {
  const freshness: StepFreshness = {
    turnId: 'current', edits: Array.from({ length: edits }, (_, i) => `/tmp/file-${i}.ts`), bash: [],
    steps: Array.from({ length: steps }, (_, i) => `plan:${i + 1}`), completed: [], waiting: [], held: [], nudged: [],
  }
  const turn: Turn = { currentId: 'current', gatedTurnId: null, ...(withFreshness && { freshness }) }
  return freshnessCandidates(turn, ledger, activity).map(row => row.kind)
}

test('one edit and no step raises no untracked_edit', () => {
  expect(kindsFor(1, 0)).toEqual([])
})

test('three edits and no step raise no untracked_edit', () => {
  expect(kindsFor(3, 0)).toEqual([])
})

test('four edits and no step raise untracked_edit', () => {
  expect(kindsFor(4, 0)).toEqual(['untracked_edit'])
})

test('four edits and one tracked step raise no untracked_edit', () => {
  expect(kindsFor(4, 1)).toEqual([])
})

test('a turn with no fresh data raises no untracked_edit', () => {
  expect(kindsFor(4, 0, false)).toEqual([])
})
