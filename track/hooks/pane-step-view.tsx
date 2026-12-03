// One step row of the pane, drawn with the constructors the native pane resolved. Sizes, the
// wrapped text and the clock arrive computed; presses go back through the native callbacks.
import type { Step } from '../types'
import type { PaneElements } from './pane-elements'
import type { TaskRow } from './pane-step-tree'
import { stepLook } from './work-appearance'
import type { WorkState } from './work-appearance'

export type StepRow = {
  step: Step
  // The row's position in the whole list, not in the shown window.
  index: number
  // The number cell, padded to the list's label width: "S1  │".
  label: string
  // The paused step's note when it is a lifecycle note (a cancel or a refusal), else undefined.
  lifecycle: string | undefined
  phase: number
  work: WorkState
  compact: boolean
  rowIndent: number
  // The acknowledged completed step whose result this row may show or jump to.
  result: Step | undefined
  headShown: string
  resultShown: string | undefined
  width: number
  subjectWidth: number
  // Present only for a step with a clock.
  clockLabel: string | undefined
  follow: JSX.Element | false
  onToggleResult: (result: Step, index: number) => unknown
  onJumpResult: (key: string) => unknown
}

export const stepView = ({ Box, Button, Text }: PaneElements, row: StepRow): JSX.Element => {
  const { step: s, index, label, lifecycle, phase, work, compact, rowIndent, result, headShown, resultShown, width, subjectWidth, clockLabel, follow, onToggleResult, onJumpResult } = row
  const look = stepLook(s, lifecycle, work, phase)

  const dot = <Box key={`s-status-${s.id}`} width={2} flexShrink={0}><Text color={look.glyphColor}>{look.glyph}</Text></Box>
  const number = <Box key={`s-label-${s.id}`} width={label.length} flexShrink={0}><Text color="merged" bold>{label}</Text></Box>
  const resultKey = result?.resultRequestId === undefined ? undefined : `result:${result.resultRequestId}`
  const resultControl = s.status === 'completed' && <Box key={`s-result-slot-${s.id}`} width={6} flexShrink={0}>
    {result?.resultText === undefined ? <Text dimColor>[ R ]</Text> : <Button key={`r-${s.id}`} variant="primary" label="R" onPress={() => resultKey === undefined
      ? onToggleResult(result, index)
      : onJumpResult(resultKey)} />}
  </Box>
  const text = (
    <Box key={`s-text-${s.id}`} flexDirection="column" flexShrink={1} flexGrow={1} width={width}>
      <Box flexDirection="row" columnGap={1}>
        {!compact && resultControl}
        <Box width={subjectWidth} flexShrink={1}><Text color={look.textColor} wrap="wrap">{headShown}</Text></Box>
      </Box>
      {resultShown !== undefined && <Box key={`s-result-text-${s.id}`} marginLeft={width - subjectWidth} width={subjectWidth}><Text wrap="wrap">{resultShown}</Text></Box>}
    </Box>
  )
  const clock = clockLabel !== undefined && (
    <Box key={`s-clock-${s.id}`} flexShrink={0} alignSelf={compact ? 'flex-end' : undefined}>
      <Text dimColor color={s.endedAt === undefined ? look.textColor : undefined}>
        {clockLabel}
      </Text>
    </Box>
  )

  const reason = lifecycle !== undefined && <Text key={`s-reason-${s.id}`} dimColor>{lifecycle}</Text>
  return (
    <Box key={`row-s-${s.id}`} flexDirection={compact ? 'column' : 'row'} flexShrink={0} columnGap={1} marginLeft={rowIndent}>
      {compact ? <Box flexDirection="row" columnGap={1}>{dot}{text}</Box> : [dot, number, text]}
      {reason}
      {follow}
      {compact ? <Box flexDirection="row" columnGap={1}>{number}{resultControl}{clock}</Box> : clock}
    </Box>
  )
}

export type TaskHeader = {
  task: TaskRow
  work: WorkState
  phase: number
  compact: boolean
  rowIndent: number
  // The number cell, padded to the list's label width: "S7  │".
  label: string
  width: number
  subjectWidth: number
  titleShown: string
  // Present only when every step of the task has both times.
  clockLabel: string | undefined
  onToggle: (task: TaskRow, folded: boolean) => unknown
}

// A task's header: the status its steps add up to, the task's number, the fold toggle in the slot a
// completed step gives to [ R ], the title and done/total. Its steps are drawn as step rows after it.
export const taskView = ({ Box, Button, Text }: PaneElements, row: TaskHeader): JSX.Element => {
  const { task, work, phase, compact, rowIndent, label, width, subjectWidth, titleShown, clockLabel, onToggle } = row
  const look = stepLook({ id: task.group, source: 'plan', subject: task.title, status: task.status }, undefined, work, phase)
  const dot = <Box key={`t-status-${task.group}`} width={2} flexShrink={0}><Text color={look.glyphColor}>{look.glyph}</Text></Box>
  const number = <Box key={`t-label-${task.group}`} width={label.length} flexShrink={0}><Text color="merged" bold>{label}</Text></Box>
  const toggle = (
    <Box key={`t-toggle-${task.group}`} width={6} flexShrink={0}>
      <Button key={`task-toggle-${task.group}`} variant="primary" label={task.folded ? '▸' : '▾'} onPress={() => onToggle(task, !task.folded)} />
    </Box>
  )
  const title = (
    <Box key={`t-text-${task.group}`} flexShrink={1} flexGrow={1} width={width}>
      <Box flexDirection="row" columnGap={1}>
        {!compact && toggle}
        <Box width={subjectWidth} flexShrink={1}><Text color={look.textColor} bold wrap="wrap">{titleShown}</Text></Box>
      </Box>
    </Box>
  )
  const count = <Text key={`t-count-${task.group}`} dimColor>{`${task.done}/${task.total}`}</Text>
  const clock = clockLabel !== undefined && <Box key={`t-clock-${task.group}`} flexShrink={0}><Text dimColor>{clockLabel}</Text></Box>

  return (
    <Box key={`row-t-${task.group}`} flexDirection={compact ? 'column' : 'row'} flexShrink={0} columnGap={1} marginLeft={rowIndent}>
      {compact ? <Box flexDirection="row" columnGap={1}>{dot}{title}</Box> : [dot, number, title, count, clock]}
      {compact && <Box flexDirection="row" columnGap={1}>{number}{toggle}{count}{clock}</Box>}
    </Box>
  )
}
