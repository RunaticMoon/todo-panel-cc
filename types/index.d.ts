export type UserTask = { text: string; group?: string; isDone: boolean }
export type TaskList = { title: string; tasks: UserTask[] }
// listId is absent on panels written by the previous plugin version; read it as 0.
export type Panel = { list: TaskList | null; listId?: number; revision: number; scanId: number; isExpanded: boolean; isHidden: boolean }

declare module 'claude-code' {
  interface PluginState {
    'todo-panel': {
      panel: Panel
      // Read only to migrate sessions that reload from the previous plugin version.
      list: TaskList | null
      isExpanded: boolean
      isHidden: boolean
    }
  }
}
