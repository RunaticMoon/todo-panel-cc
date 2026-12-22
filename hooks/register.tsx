import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register } from 'claude-code'

import type { Panel, TaskList } from '../types'
import { describe, doneCount, markTasks, nextIndex, parseJsonObject, parseTasks, preserveProgress, statusLine, toIndexes } from './tasks'

const panel = atom({ plugin: 'todo-panel', key: 'panel' } as const, {
  list: null, listId: 0, revision: 0, scanId: 0, isExpanded: false, isHidden: false,
})

const SET_TOOL = 'mcp__todo-panel__set_user_tasks'
const MARK_TOOL = 'mcp__todo-panel__mark_user_tasks'
const PANE = 'todo-panel'

const TASK_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Short heading for the whole list, in the user\'s language' },
    tasks: {
      type: 'array',
      description: 'Every step the user must do, in the order they should do them',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'One action, as you wrote it to the user (one or two sentences)' },
          group: { type: 'string', description: 'The section it belongs to, e.g. "1. PR 리뷰와 머지"' },
          done: { type: 'boolean', description: 'True when the user already did it' },
        },
        required: ['text'],
      },
    },
  },
  required: ['tasks'],
}

const MARK_SCHEMA = {
  type: 'object',
  properties: {
    listId: { type: 'integer', minimum: 0, description: 'List generation from the result that supplied these task numbers. Always send it for done/undone; omitted values retain legacy unchecked behavior. Ignored for clear.' },
    done: { type: 'array', items: { type: 'integer' }, description: '1-based numbers of tasks the user finished' },
    undone: { type: 'array', items: { type: 'integer' }, description: '1-based numbers of tasks to reopen' },
    clear: { type: 'boolean', description: 'True to remove the whole list (the work is over or abandoned)' },
  },
}

// What one registration keeps for itself, so two registrations never share it. It is passed to the
// helpers rather than closed over: the engine follows $ only into functions at the top of the file.
type Local = {
  // Set once this plugin's band hook runs. A surface with no band, or a plugin that answers over
  // ours, leaves it false, and the list goes to a pane instead.
  isBandSeen: boolean
  // The person collapsed the band (ctrl+x ctrl+a): it still draws, and nothing of it is on screen.
  isBandCollapsed: boolean
  // Orders status line writes, so a slower earlier snapshot cannot overwrite a newer one.
  statusRequest: number
}

export const register: Register = on => {
  const local: Local = { isBandSeen: false, isBandCollapsed: false, statusRequest: 0 }
  on('session.start', async ($, e, next) => {
    await migratePanel($)
    await $.tool.register({
      name: 'set_user_tasks',
      title: '할 일 고정',
      description: 'Pins the steps the user must do themselves in a panel above their prompt, replacing any previous list. Call it whenever your reply gives the user two or more actions to perform. Only steps the user performs themselves: this is not a to-do list for your own work, and optional suggestions do not belong in it.',
      inputSchema: TASK_SCHEMA,
      isDeferred: false,
    })
    await $.tool.register({
      name: 'mark_user_tasks',
      title: '할 일 갱신',
      description: 'Marks steps of the pinned user task list as done or not done (1-based numbers), or clears the list; with no arguments it only returns the list as it stands. Call it when the user says they finished, undid or chose to skip steps. Send the listId returned with the list whose numbers you use. A changed generation rejects the update; inspect the returned list before retrying. Omitting listId keeps legacy unchecked behavior.',
      inputSchema: MARK_SCHEMA,
      isDeferred: false,
    })
    await $.command.register({
      name: 'todo',
      description: 'User task panel: toggle the full list, or done/undo <n>, scan, pane, close, show, hide, clear',
      argumentHint: '[done [n] | undo <n> | scan | pane | close | show | hide | clear]',
      immediate: true,
    })
    await syncStatus($, local)

    return next(e)
  })

  // The panel is between the main conversation and the person. A subagent reports to its parent,
  // so a list it pinned would replace the person's own.
  on('tool.offer', { tool: SET_TOOL }, ($, e, next) => (e.agentId === undefined ? next(e) : { isOffered: false }))
  on('tool.offer', { tool: MARK_TOOL }, ($, e, next) => (e.agentId === undefined ? next(e) : { isOffered: false }))

  // /clear and a resume inside this process swap the conversation without a session.start. The
  // list goes with the old one, so its status line must too; a kept list then comes back below.
  on('session.end', async ($, e, next) => {
    showStatus($, local, null, false)

    return next(e)
  })

  // The engine writes the panel itself when a resume, a fork or a rewind puts a kept list back.
  on('state.set', { plugin: 'todo-panel', key: 'panel' }, async ($, e, next) => {
    const written = await next(e)

    if (next.origin.plugin === 'engine') {
      showStatus($, local, e.value.list, e.value.isHidden)
    }

    return written
  })

  on('tool.call', { tool: SET_TOOL }, async ($, e) => {
    const parsed = parseTasks(e as unknown as Record<string, unknown>)

    if (parsed === undefined) {
      return { result: 'No task had text; nothing was pinned.' }
    }

    const pinned = await pin($, local, parsed, false)

    return { result: `Pinned. ${describe(parsed, pinned.listId)}` }
  })

  on('tool.call', { tool: MARK_TOOL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>

    if (input.clear === true) {
      const cleared = await clearList($, local)
      return { result: `The task list was cleared.\nlistId: ${cleared.listId}` }
    }

    let isChanged = false
    let rejection = ''
    const changed = await write($, state => {
      // A version miss reruns this callback; never retain an earlier outcome.
      isChanged = false
      rejection = ''
      if (input.listId !== undefined) {
        if (typeof input.listId !== 'number' || !Number.isSafeInteger(input.listId) || input.listId < 0) {
          rejection = 'Invalid listId; nothing changed.'
          return state
        }
        if (input.listId !== (state.listId ?? 0)) {
          rejection = 'The task list changed; nothing was applied. Check the current list before retrying.'
          return state
        }
      }
      if (state.list === null) return state

      const done = toIndexes(input.done, state.list.tasks.length)
      const undone = toIndexes(input.undone, state.list.tasks.length)
      isChanged = done.length + undone.length > 0
      if (!isChanged) return state

      return {
        ...state,
        list: markTasks(markTasks(state.list, done, true), undone, false),
        revision: state.revision + 1,
      }
    })

    if (isChanged) await syncStatus($, local)
    const summary = changed.list === null
      ? `No task list is pinned.\nlistId: ${changed.listId ?? 0}`
      : describe(changed.list, changed.listId ?? 0)
    if (rejection) return { result: `${rejection}\n${summary}` }
    if (changed.list === null || (input.done === undefined && input.undone === undefined)) return { result: summary }
    return { result: isChanged ? summary : `No valid task number; nothing changed.\n${summary}` }
  })

  on('command.run', { command: 'todo' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)

    if (verb === 'scan') {
      return scan($, local)
    }

    const { list: current, listId = 0 } = await read($, panel)

    if (verb === 'clear') {
      await clearList($, local)
      return { text: '할 일 목록을 지웠습니다.' }
    }

    if (verb === 'close') {
      await closePane($)
      return { text: '할 일 패널을 닫았습니다. /todo 로 다시 엽니다.' }
    }

    if (verb === 'hide') {
      await write($, state => ({ ...state, isHidden: true }))
      await syncStatus($, local)
      return { text: '할 일 패널을 숨겼습니다. /todo show 로 다시 엽니다.' }
    }

    if (current === null) {
      return { text: '고정된 할 일이 없습니다. /todo scan 으로 최근 응답에서 찾아볼 수 있습니다.' }
    }

    if (verb === 'done' || verb === 'undo') {
      const isDone = verb === 'done'
      const isNumbered = rest.length > 0
      let text = ''
      let context: string[] | undefined
      let isApplied = false

      // Choose, validate, record the outcome and write in one update, so a change
      // between the read above and this write cannot leave the reply stale.
      await write($, state => {
        // `update` re-runs this on a version miss; every outcome starts over.
        text = ''
        context = undefined
        isApplied = false

        if (state.list === null) {
          text = '고정된 할 일이 없습니다.'
          return state
        }

        // A numbered target names the list it was read from; a re-pinned or
        // replaced list is a different one even when its steps look the same.
        if (isNumbered && (state.listId ?? 0) !== listId) {
          text = '목록이 바뀌어 적용하지 않았습니다. 목록을 확인하고 다시 시도해 주세요.'
          return state
        }

        const indexes = isNumbered
          ? toIndexes(rest, state.list.tasks.length)
          : isDone ? [nextIndex(state.list)].filter(i => i !== -1) : []

        if (indexes.length === 0) {
          text = isDone ? '완료할 항목이 없습니다.' : '사용법: /todo undo <번호>'
          return state
        }

        const list = markTasks(state.list, indexes, isDone)
        const label = indexes.map(i => i + 1).join(', ')

        text = `${label}번을 ${isDone ? '완료' : '미완료'}로 표시했습니다.`
        context = [`The user marked tasks ${label} of the pinned list as ${isDone ? 'done' : 'not done'}.\n${describe(list, state.listId ?? 0)}`]
        isApplied = true

        return { ...state, list, revision: state.revision + 1 }
      })

      if (isApplied) {
        await syncStatus($, local)
      }

      return context === undefined ? { text } : { text, context }
    }

    await write($, state => ({ ...state, isHidden: false }))
    await syncStatus($, local)

    if (verb === 'pane' || !isBandShown(local)) {
      await placePane($)
      return { text: '할 일 패널을 열었습니다.' }
    }

    if (verb === 'show') {
      await write($, state => ({ ...state, isExpanded: true }))
      return { text: '할 일 패널을 펼쳤습니다.' }
    }

    const { isExpanded: isNowExpanded } = await write($, state => ({ ...state, isExpanded: !state.isExpanded }))

    return { text: isNowExpanded ? '전체 할 일을 펼쳤습니다.' : '다음 할 일만 보여줍니다.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const wasShown = isBandShown(local)
    local.isBandSeen = true
    local.isBandCollapsed = e.props.isCollapsed === true
    const { list: current, listId, isHidden, isExpanded: expanded } = await read($, panel)

    // The status line stands in for the band, so it comes and goes as the band is collapsed.
    if (wasShown !== isBandShown(local)) {
      showStatus($, local, current, isHidden)
    }

    if (e.props.hasSurvey || current === null || isHidden) {
      return next(e)
    }

    const below = await next(e)
    const elements = $.ui.resolve(e) as unknown as ListElements
    const { Box } = elements

    // Whatever hooks beneath add to this row stays, under the list. The engine refuses its own
    // node under a Box given a width, so the width goes on the list alone.
    return (
      <Box flexDirection="column">
        <Box key="sized" width={Math.max(20, e.props.bodyColumns)}>
          {drawList($, local, elements, current, listId ?? 0, { expanded, canExpand: true, canClose: false, canScroll: false })}
        </Box>
        {below}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { list: current, listId } = await read($, panel)
    const elements = $.ui.resolve(e) as unknown as ListElements
    const { Box, Button, Text } = elements
    // The desktop app's minimized pane: room for a glance, and clicks may not reach it.
    const isWidget = e.props.placement === 'widget'

    if (current === null) {
      return (
        <Box flexDirection="column">
          <Text dimColor>고정된 할 일이 없습니다. /todo scan 으로 최근 응답에서 찾아볼 수 있습니다.</Text>
          {!isWidget && <Button key="close" hotkey="q" role="dismiss" label="닫기" onPress={() => closePane($)} />}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" width={Math.max(20, e.props.bodyColumns)}>
        {drawList($, local, elements, current, listId ?? 0, {
          expanded: !isWidget, canExpand: false, canClose: true, canScroll: true, isGlance: isWidget,
        })}
      </Box>
    )
  })
}

type ListElements = Pick<Elements['terminal'], 'Box' | 'Button' | 'Text'>

type DrawOptions = { expanded: boolean; canExpand: boolean; canClose: boolean; canScroll: boolean; isGlance?: boolean }

// The list as the band and the pane draw it: the next task, or every task when expanded.
function drawList($: EngineInterface, local: Local, { Box, Button, Text }: ListElements, current: TaskList, listId: number, options: DrawOptions) {
  const { expanded, canExpand, canClose, canScroll, isGlance = false } = options
  const next_ = nextIndex(current)
  const total = current.tasks.length

  const toggle = (i: number) => changeList($, local, l => (l === null ? l : markTasks(l, [i], !l.tasks[i]?.isDone)), listId)
  // The next task is read again at press time, so two quick presses finish two tasks. The list
  // is the one drawn, so a press after a replacement finishes nothing in the newer list.
  const finishNext = () =>
    changeList($, local, l => {
      const i = l === null ? -1 : nextIndex(l)
      return l === null || i === -1 ? l : markTasks(l, [i], true)
    }, listId)
  const hide = async () => {
    await write($, state => ({ ...state, isHidden: true }))
    await syncStatus($, local)
  }

  const header = (
    <Box key="header">
      <Text wrap="truncate-end">
        <Text color="claude" bold>{next_ === -1 ? '✅ 할 일 완료' : '📋 다음 할 일'}</Text>
        <Text dimColor> {doneCount(current)}/{total} · {current.title}</Text>
      </Text>
    </Box>
  )

  const controls = (
    <Box key="controls" flexDirection="row" gap={1}>
      {next_ !== -1 && <Button key="done" hotkey="d" variant="primary" label="✓ 완료" onPress={finishNext} />}
      {canExpand && <Button key="expand" hotkey="a" label={expanded ? '접기' : `전체 (${total})`} onPress={() => write($, state => ({ ...state, isExpanded: !state.isExpanded }))} />}
      {next_ === -1 && <Button key="clear" hotkey="c" label="지우기" onPress={() => clearList($, local, listId)} />}
      {canExpand && <Button key="hide" hotkey="h" label="숨기기" onPress={hide} />}
      {canClose && <Button key="close" hotkey="q" role="dismiss" label="닫기" onPress={() => closePane($)} />}
    </Box>
  )

  if (!expanded) {
    const task = next_ === -1 ? undefined : current.tasks[next_]

    return (
      <Box key="list" flexDirection="column">
        {header}
        {task !== undefined && (
          <Box key="next">
            <Text>
              <Text bold>{next_ + 1}. </Text>
              {task.group && <Text dimColor>[{task.group}] </Text>}
              {task.text}
            </Text>
          </Box>
        )}
        {!isGlance && controls}
      </Box>
    )
  }

  const rows: JSX.Element[] = []
  let group: string | undefined

  current.tasks.forEach((task, i) => {
    if (task.group !== undefined && task.group !== group) {
      rows.push(<Box key={`g${i}`}><Text bold dimColor>{task.group}</Text></Box>)
    }

    group = task.group
    const mark = task.isDone ? '✓' : i === next_ ? '▶' : '○'

    rows.push(
      <Button key={`t${i}`} plain onPress={() => toggle(i)}>
        <Text color={i === next_ ? 'claude' : undefined} dimColor={task.isDone} strikethrough={task.isDone}>
          {mark} {i + 1}. {task.text}
        </Text>
      </Button>,
    )
  })

  return (
    <Box key="list" flexDirection="column">
      {header}
      {/* In a pane a long list scrolls between the header and the controls; the band scrolls whole. */}
      {canScroll ? <Box key="rows" flexDirection="column" overflowY="scroll" paddingRight={3}>{rows}</Box> : rows}
      {controls}
    </Box>
  )
}

// Preserve the old atoms once when an existing session reloads the updated plugin.
// The raw reference lets update distinguish an unwritten panel from its default.
async function migratePanel($: EngineInterface) {
  const oldList = await read($, { plugin: 'todo-panel', key: 'list' } as const)
  const oldHidden = await read($, { plugin: 'todo-panel', key: 'isHidden' } as const)
  const oldExpanded = await read($, { plugin: 'todo-panel', key: 'isExpanded' } as const)
  // Nothing to carry over: leave the panel unwritten, so a session with no list keeps no row for it.
  if (oldList === undefined && oldHidden === undefined && oldExpanded === undefined) return
  await update($, { plugin: 'todo-panel', key: 'panel' } as const, state => state ?? {
    ...panel.initial, list: oldList ?? null, isHidden: oldHidden ?? false, isExpanded: oldExpanded ?? false,
  }, { lasts: 'transcript' })
}

// Every write of the panel goes through here: the last write decides whether the list comes back
// on a resume, so one without `lasts` would drop it.
function write($: EngineInterface, change: (state: Panel) => Panel) {
  return update($, panel, change, { lasts: 'transcript' })
}

// Clearing is a replacement too: a numbered target read from the old list must
// not apply to whatever comes next. The revision bump also discards a pending scan.
// The button names the generation it was drawn for, so a press after a replacement
// or a re-pin leaves the newer list alone. It is drawn for a completed list only, so a
// press after a step was reopened leaves that list alone too.
async function clearList($: EngineInterface, local: Local, expectedListId?: number) {
  const cleared = await write($, current => {
    // Recheck on every atomic retry, not just when the button was pressed.
    if (expectedListId !== undefined) {
      const isCompleted = current.list !== null && nextIndex(current.list) === -1
      if ((current.listId ?? 0) !== expectedListId || !isCompleted) return current
    }
    return {
      ...current, list: null, listId: (current.listId ?? 0) + 1, revision: current.revision + 1,
    }
  })
  await syncStatus($, local)
  return cleared
}

// Keep the status line in step with each write.
async function changeList($: EngineInterface, local: Local, change: (value: TaskList | null) => TaskList | null, expectedListId?: number) {
  const state = await write($, current => {
    // Recheck on every atomic retry, not just when the row was pressed.
    if (expectedListId !== undefined && (current.listId ?? 0) !== expectedListId) return current
    return { ...current, list: change(current.list), revision: current.revision + 1 }
  })
  await syncStatus($, local)
  return state.list
}

async function pin($: EngineInterface, local: Local, parsed: TaskList, isAsked: boolean) {
  const pinned = await write($, state => ({
    ...state, list: parsed, listId: (state.listId ?? 0) + 1, revision: state.revision + 1, isHidden: false, isExpanded: false,
  }))
  await syncStatus($, local)
  await openPane($, local, isAsked)
  return pinned
}

// Whether the band is where the person sees the list now.
function isBandShown(local: Local) {
  return local.isBandSeen && !local.isBandCollapsed
}

// Opens the pane where the band does not show the list.
async function openPane($: EngineInterface, local: Local, isAsked: boolean) {
  // Asked, a collapsed band needs the pane; unasked, the person's collapse stands.
  if (isAsked ? isBandShown(local) : local.isBandSeen) {
    return
  }

  await placePane($)
}

async function placePane($: EngineInterface) {
  try {
    await $.ui.open({ id: PANE, title: '할 일' })
  } catch {
    // No surface takes panes here; the status line still shows the next task.
  }
}

async function closePane($: EngineInterface) {
  try {
    await $.ui.close({ id: PANE })
  } catch {
    // Already closed.
  }
}

async function syncStatus($: EngineInterface, local: Local) {
  const request = ++local.statusRequest
  const state = await read($, panel)
  // A later request may have published a newer snapshot while this read waited.
  // Request order also covers visibility changes, which do not change revision.
  if (request !== local.statusRequest) return
  showStatus($, local, state.list, state.isHidden)
}

// The status line under the prompt: the next task, for when the band is not there to show it.
function showStatus($: EngineInterface, local: Local, list: TaskList | null, isHidden: boolean) {
  local.statusRequest += 1

  try {
    $.ui.status(isBandShown(local) ? undefined : statusLine(list, isHidden))
  } catch {
    // A session with no surface keeps no status line.
  }
}

// Asks a fork of this conversation for the user's open steps, for a list the model never pinned.
async function scan($: EngineInterface, local: Local): Promise<{ text: string; context?: string[] }> {
  // Starting a newer request invalidates earlier ones even if it finds no tasks.
  const started = await write($, state => ({ ...state, scanId: state.scanId + 1 }))
  const reply = await $.model.fork({
    prompt: 'Look at your recent replies in this conversation. List the steps you asked the USER to perform themselves (not your own work), in order, from the most recent such list. Answer with JSON only: {"title": string, "tasks": [{"text": string, "group"?: string, "done"?: boolean}]}, written in the user\'s language, "done": true for steps the user has already said they finished. Answer {"tasks": []} when there are none.',
  })

  if (!reply.isAnswered) {
    return { text: `할 일을 찾지 못했습니다 (${reply.reason}).` }
  }

  const parsed = parseTasks(parseJsonObject(reply.text) ?? {})

  if (parsed === undefined) {
    return { text: '최근 응답에서 사용자가 할 일을 찾지 못했습니다.' }
  }

  // Validate and commit in one update so a concurrent clear/mark/pin cannot slip between them.
  let isApplied = false
  const applied = await write($, state => {
    isApplied = false
    if (state.revision !== started.revision || state.scanId !== started.scanId) {
      return state
    }

    isApplied = true
    const list = preserveProgress(state.list, parsed)

    return {
      ...state,
      list,
      // The same steps kept are the same list; anything else starts a new generation.
      listId: list.tasks === state.list?.tasks ? state.listId ?? 0 : (state.listId ?? 0) + 1,
      revision: state.revision + 1,
      isHidden: false,
      isExpanded: false,
    }
  })

  if (!isApplied || applied.list === null) {
    return { text: '스캔 중 목록이 변경되었거나 새 스캔이 시작되어 결과를 적용하지 않았습니다. /todo scan 으로 다시 시도해 주세요.' }
  }

  await syncStatus($, local)
  await openPane($, local, true)
  const next = nextIndex(applied.list)
  const nextText = next === -1 ? '모두 완료' : `다음: ${next + 1}. ${applied.list.tasks[next]?.text}`

  return {
    text: `할 일 ${applied.list.tasks.length}개를 고정했습니다. ${nextText}`,
    context: [`The user pinned a task list found in your replies.\n${describe(applied.list, applied.listId)}`],
  }
}
