import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_TASKS_EXTENSION = { name: 'x-anureo/grok-tasks', version: '1' } as const;

export type GrokBackgroundTask = {
  id: string;
  label: string;
  kind: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  exitCode?: number;
  startedAt?: string;
  endedAt?: string;
};

export type GrokBackgroundTaskStopReceipt = { taskId: string; status: 'stop-requested' | 'already-finished' };

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  const { secs_since_epoch, nanos_since_epoch } = record(value);
  const millis = typeof value === 'string' ? Date.parse(value)
    : typeof secs_since_epoch === 'number' && typeof nanos_since_epoch === 'number' ? secs_since_epoch * 1000 + nanos_since_epoch / 1e6 : NaN;
  if (Number.isFinite(millis) && Math.abs(millis) <= 8.64e15) return new Date(millis).toISOString();
}

function taskRow(data: Record<string, unknown>, owner: string, start = false): GrokBackgroundTask | undefined {
  if (typeof data.owner_session_id === 'string' && data.owner_session_id !== owner || data.is_backgrounded === false) return;
  const id = nonempty(data.task_id);
  if (!id) return;
  const exitCode = typeof data.exit_code === 'number' && Number.isSafeInteger(data.exit_code) ? data.exit_code : undefined;
  const done = data.completed === true || data.status === 'completed' || data.status === 'failed';
  const status = done ? data.explicitly_killed === true || data.signal === 'killed' ? 'stopped'
    : data.status === 'failed' || nonempty(data.signal) || (exitCode !== undefined && exitCode !== 0) ? 'failed' : 'completed' : 'running';
  if (!start && !done && data.completed !== false && data.status !== 'running') return;
  const label = nonempty(data.monitor_description) ?? nonempty(data.description) ?? id;
  const kind = nonempty(data.kind) ?? (nonempty(data.monitor_description) ? 'monitor' : 'bash');
  const startedAt = timestamp(data.started_at ?? data.start_time);
  const endedAt = timestamp(data.ended_at ?? data.end_time);
  return { id, label, kind, status, ...(exitCode !== undefined ? { exitCode } : {}), ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}) };
}

export function grokTaskList(payload: unknown, owner: string): GrokBackgroundTask[] {
  const response = record(payload);
  if (typeof response.error === 'string') throw new HarnessSdkError('GROK_TASK_LIST_FAILED');
  const { tasks } = record(response.result ?? response);
  if (!Array.isArray(tasks)) throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok task list');
  return taskRows(tasks, owner);
}

function taskRows(values: unknown[], owner: string): GrokBackgroundTask[] {
  const rows: GrokBackgroundTask[] = [];
  for (const value of values) {
    const data = record(value);
    if (data.is_backgrounded === false || typeof data.owner_session_id === 'string' && data.owner_session_id !== owner) continue;
    const task = taskRow(data, owner);
    if (!task) throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok task');
    rows.push(task);
  }
  return rows;
}

export function grokTaskStopReceipt(value: unknown, taskId: string): GrokBackgroundTaskStopReceipt {
  const response = record(value);
  if (typeof response.error === 'string') throw new HarnessSdkError('GROK_TASK_STOP_FAILED');
  const result = record(response.result ?? response);
  if ((result.taskId ?? result.task_id) !== taskId) throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok task stop identity', false, true);
  switch (result.outcome) {
    case 'killed': case 'Killed': return { taskId, status: 'stop-requested' };
    case 'already_exited': case 'AlreadyExited': return { taskId, status: 'already-finished' };
    case 'not_found': case 'NotFound': throw new HarnessSdkError('GROK_TASK_NOT_FOUND');
    default: throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok task stop outcome', false, true);
  }
}

/** Reconcile complete native lists with notifications that arrived while a list request was pending. */
export class GrokTaskState {
  private revision = 0;
  private lastFullRevision = 0;
  private lastPublished?: string;
  private known = false;
  private rows = new Map<string, { task: GrokBackgroundTask; revision: number }>();

  beginRead(): number { return ++this.revision; }
  get tasks(): GrokBackgroundTask[] { return [...this.rows.values()].map(({ task }) => ({ ...task })); }
  get running(): number | undefined {
    return this.known ? [...this.rows.values()].filter(({ task }) => task.status === 'running').length : undefined;
  }

  changedSnapshot(): GrokBackgroundTask[] | undefined {
    if (!this.known) return;
    const tasks = this.tasks;
    const snapshot = JSON.stringify(tasks);
    if (snapshot === this.lastPublished) return;
    this.lastPublished = snapshot;
    return tasks;
  }

  replace(tasks: readonly GrokBackgroundTask[], at: number, truncated = false): void {
    if (at < this.lastFullRevision) return;
    this.known = true;
    const ids = new Set(tasks.map(task => task.id));
    if (!truncated) {
      for (const [id, row] of this.rows) if (row.revision <= at && row.task.status === 'running' && !ids.has(id)) this.rows.delete(id);
      this.lastFullRevision = at;
    }
    for (const task of tasks) if ((this.rows.get(task.id)?.revision ?? 0) <= at) this.save(task, at);
  }

  notification(params: Record<string, unknown>, owner: string): boolean {
    const update = record(params.update ?? params);
    switch (update.sessionUpdate) {
      case 'task_backgrounded': {
        const task = taskRow(update, owner, true);
        if (task) this.save(task);
        return true;
      }
      case 'task_completed': {
        const payload = record(update.task_snapshot);
        const task = taskRow(payload, owner);
        if (task && (payload.is_backgrounded === true || this.rows.has(task.id))) this.save(task);
        return true;
      }
      case 'background_tasks': {
        if (Array.isArray(update.tasks)) {
          try { this.replace(taskRows(update.tasks, owner), this.beginRead(), update.truncated === true); }
          catch { /* An invalid snapshot cannot clear observed activity. */ }
        }
        return true;
      }
      default: return false;
    }
  }

  private save(task: GrokBackgroundTask, revision = ++this.revision): void {
    const previous = this.rows.get(task.id)?.task;
    if (task.status === 'running' && previous && previous.status !== 'running') return;
    this.known = true;
    this.rows.set(task.id, { task: { ...previous, ...task }, revision });
    if (task.status === 'running') return;
    const finished = [...this.rows.values()].filter(row => row.task.status !== 'running');
    if (finished.length > 64) {
      const oldest = finished.reduce((left, right) => left.revision < right.revision ? left : right);
      this.rows.delete(oldest.task.id);
    }
  }
}
