import type { Step } from '../types'

// The steps region's rows: the visible steps in ledger order, with a header row drawn before the
// first visible step of each task and the steps of a folded task left out. Display only; nothing
// here is stored, and a step keeps its place whatever sits around it.
export type TaskRow = {
  kind: 'task'
  group: string
  title: string
  // Derived from the visible steps of the task, never stored.
  status: Step['status']
  done: number
  total: number
  folded: boolean
  // Earliest start to latest end in milliseconds, only when every visible step has both.
  spanMs: number | undefined
}
export type TreeRow = Step | TaskRow

// Columns a task's steps sit further in than a step with no task.
export const TREE_INDENT = 2

export const isTaskRow = (row: TreeRow): row is TaskRow => 'kind' in row

// The key of the person's fold choice: the task's id and its title, so a new task that reuses an id
// (after "clear all" or a replace) does not inherit the old task's choice.
export const foldKey = (group: string, title: string): string => `${group}\u0000${title}`

// All completed is completed; otherwise the most urgent open status wins.
const groupStatus = (members: Step[]): Step['status'] =>
  members.every(s => s.status === 'completed') ? 'completed'
    : (['in_progress', 'waiting', 'paused'] as const).find(status => members.some(s => s.status === status)) ?? 'pending'

const spanOf = (members: Step[]): number | undefined => {
  const starts = members.flatMap(s => s.startedAt === undefined ? [] : [s.startedAt])
  const ends = members.flatMap(s => s.endedAt === undefined ? [] : [s.endedAt])
  return starts.length === members.length && ends.length === members.length ? Math.max(...ends) - Math.min(...starts) : undefined
}

const taskRowOf = (group: string, members: Step[], folds: Readonly<Record<string, boolean | undefined>>): TaskRow => {
  const status = groupStatus(members)
  const title = members[0]!.groupTitle ?? group
  return { kind: 'task', group, title, status, done: members.filter(s => s.status === 'completed').length, total: members.length, folded: folds[foldKey(group, title)] ?? status === 'completed', spanMs: spanOf(members) }
}

const membersByGroup = (steps: Step[]): Map<string, Step[]> => {
  const members = new Map<string, Step[]>()
  for (const step of steps) if (step.group !== undefined) members.set(step.group, [...members.get(step.group) ?? [], step])
  return members
}

// `folds` holds the person's choice by foldKey: true folds a task, false opens it. Without a
// choice a task folds once every one of its steps is completed.
export const stepTreeRows = (steps: Step[], folds: Readonly<Record<string, boolean | undefined>>): TreeRow[] => {
  const members = membersByGroup(steps)
  const rows: TreeRow[] = []
  const headed = new Set<string>()
  for (const step of steps) {
    const group = step.group
    if (group === undefined) {
      rows.push(step)
      continue
    }
    const header = taskRowOf(group, members.get(group)!, folds)
    if (!headed.has(group)) {
      headed.add(group)
      rows.push(header)
    }
    if (!header.folded) rows.push(step)
  }
  return rows
}

// The number each row of the visible steps carries, in ledger order and whatever the fold state:
// a step with no task and a task header take the next S<n>; the steps of a task are S<n>.1, S<n>.2,
// numbered in ledger order under their task wherever they stand. The pane, lookup_rows and the
// prompt lookup all read their labels here.
export type NumberedRow = { label: string; row: TreeRow }
export const numberedRows = (steps: Step[]): NumberedRow[] => {
  const members = membersByGroup(steps)
  const rows: NumberedRow[] = []
  const tops = new Map<string, { top: number; steps: number }>()
  let top = 0
  for (const step of steps) {
    const group = step.group
    if (group === undefined) {
      rows.push({ label: `S${++top}`, row: step })
      continue
    }
    let task = tops.get(group)
    if (task === undefined) {
      task = { top: ++top, steps: 0 }
      tops.set(group, task)
      rows.push({ label: `S${task.top}`, row: taskRowOf(group, members.get(group)!, {}) })
    }
    rows.push({ label: `S${task.top}.${++task.steps}`, row: step })
  }
  return rows
}

// The label of a row, by the row's own identity: a step by its id, a task header by its group.
const rowKey = (row: TreeRow): string => isTaskRow(row) ? `task:${row.group}` : `step:${row.id}`
export const rowLabels = (steps: Step[]): { of: (row: TreeRow) => string; longest: number } => {
  const numbered = numberedRows(steps)
  const byRow = new Map(numbered.map(({ label, row }) => [rowKey(row), label]))
  return { of: row => byRow.get(rowKey(row)) ?? '', longest: Math.max(0, ...numbered.map(({ label }) => label.length)) }
}
