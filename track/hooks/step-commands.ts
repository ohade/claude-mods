import type { Ledger, Step } from '../types'
import { capSteps, withoutStepResult, withStatus } from './ledger-policy'
import { openPlanSteps } from './steps'

export const planInsertion = (ledger: Ledger, after: string, count: number): { anchor?: string; ids: string[] } => {
  const plans = ledger.steps.filter(s => s.source === 'plan')
  const anchor = after === 'last' ? plans[plans.length - 1]?.id : after
  // Require the end of the ID, not just a numeric prefix.
  const top = anchor === undefined ? 0 : Math.max(0, ...ledger.steps.map(s => Number(/^plan:(\d+)(?![\s\S])/.exec(s.id)?.[1] ?? 0)))
  return { anchor, ids: Array.from({ length: count }, (_, k) => `plan:${top + k + 1}`) }
}

export const insertPlan = (ledger: Ledger, rows: Step[], anchor: string | undefined, session?: string): Ledger => {
  const i = ledger.steps.findIndex(s => s.id === anchor)
  const steps = i < 0 ? [...ledger.steps, ...rows] : [...ledger.steps.slice(0, i + 1), ...rows, ...ledger.steps.slice(i + 1)]
  return { ...ledger, session_id: ledger.session_id ?? session, steps: capSteps(steps) }
}

export const replacePlan = (ledger: Ledger, rows: Step[], replace: boolean, session?: string): { ledger: Ledger; unfinished: ReturnType<typeof openPlanSteps> } => {
  const unfinished = replace ? [] : openPlanSteps(ledger.steps)
  if (unfinished.length > 0) return { ledger, unfinished }
  return { ledger: { ...ledger, session_id: ledger.session_id ?? session, steps: capSteps([...ledger.steps.filter(s => s.source !== 'plan'), ...rows]) }, unfinished }
}

// A task is the group of steps one track_steps call registers together: an id g<n> and a title.
export type TaskGroup = { id: string; title: string }

const groupNumber = (id: string | undefined): number => Number(/^g([1-9]\d{0,5})(?![\s\S])/.exec(id ?? '')?.[1] ?? 0)

const knownGroups = (steps: Step[]): string[] => [...new Set(steps.flatMap(s => s.group === undefined ? [] : [s.group]))]

// Why task or group cannot be honoured, or undefined. Refused before anything is written; `steps` is
// every stored row, cleared ones included, because a cleared task's id is still taken. `task` is the
// title's first line, or blank when the call gave something that is not a title.
export const taskArgsRefusal = (values: { task?: string; group?: unknown; replace?: unknown }, steps: Step[]): string | undefined => {
  const { task, group, replace } = values
  if (task === undefined && group === undefined) return undefined
  if (task !== undefined && group !== undefined) return 'track_steps: pass task to start a new task or group to join an existing one, not both; nothing changed.'
  if (replace === true) return 'track_steps: replace:true cannot be combined with task or group; nothing changed. Use task to add a new task beside unfinished steps.'
  if (task === '') return 'track_steps: task must be a non-blank one-line title; nothing changed.'
  const known = knownGroups(steps)
  if (group !== undefined && (typeof group !== 'string' || !known.includes(group))) return `track_steps: no group ${String(group)}. Known groups: ${known.join(', ') || 'none'}. Nothing changed; pass task to start a new task.`
  return undefined
}

// The task a call adds to and where its steps go, resolved against the rows being written so two calls
// in flight never share an id. A new task takes the number above every stored one and appends like
// after:last; a named group goes right after its last stored member. An explicit `after` always wins.
export const taskPlacement = (steps: Step[], values: { task?: string; group?: string; after?: string }): { target: TaskGroup; after: string } => {
  const { task, group, after } = values
  if (task !== undefined) return { target: { id: `g${1 + Math.max(0, ...steps.map(s => groupNumber(s.group)))}`, title: task }, after: after ?? 'last' }
  const members = steps.filter(s => s.group === group)
  return { target: { id: group!, title: members.find(s => s.groupTitle !== undefined)?.groupTitle ?? group! }, after: after ?? members.at(-1)?.id ?? 'last' }
}

type Result = { resultText: string; resultTextHash: string; resultAt: number; resultRequestId?: string; resultTurnId?: string }

export const delegationError = (values: { delegated?: unknown; external_owner?: unknown }): string | undefined => {
  if (values.delegated !== undefined && typeof values.delegated !== 'boolean') return 'track: delegated must be a boolean.'
  if (values.external_owner !== undefined && (typeof values.external_owner !== 'boolean' || values.delegated !== true)) return 'track: external_owner must be a boolean and requires delegated:true.'
  return undefined
}

export const markStep = (ledger: Ledger, values: { id: string; status: Step['status']; now: number; currentId: string | null; note?: string; delegated?: boolean; external_owner?: boolean; result?: Result }): { ledger: Ledger; reusableStep?: Step } => {
  const { id, status, now, currentId, note, delegated, external_owner, result } = values
  let reusableStep: Step | undefined
  const steps = ledger.steps.map(s => {
    if (s.id !== id) return s
    if (s.cleared !== true && (s.status !== 'completed' || status !== 'completed')) reusableStep = s
    const { followUp: _followUp, delegated: _delegated, external_owner: _externalOwner, ...changed } = withStatus(result === undefined ? s : withoutStepResult(s), status, now, currentId)
    const owner = external_owner ?? (s.delegated === true ? s.external_owner : undefined)
    return { ...changed, ...((delegated ?? s.delegated) === true && status !== 'completed' && status !== 'waiting' && { delegated: true as const, ...(typeof owner === 'boolean' && { external_owner: owner }) }), ...(note !== undefined && { note }), ...result }
  })
  return { ledger: { ...ledger, steps }, reusableStep }
}
