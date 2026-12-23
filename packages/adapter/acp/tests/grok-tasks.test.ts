import { expect, test } from 'bun:test';
import { GrokTaskState, grokTaskList, grokTaskStopReceipt } from '../src/grok-tasks';

const owner = 'native-session';
const background = {
  task_id: 'task-1', owner_session_id: owner, description: 'Background command',
  kind: 'bash', completed: false, is_backgrounded: true,
  start_time: { secs_since_epoch: 1700000000, nanos_since_epoch: 250000000 },
  command: 'private command', output: 'private output', output_file: 'private path',
};

test('projects only owned background tasks and display metadata', () => {
  expect(grokTaskList({ result: { tasks: [
    background,
    { ...background, task_id: 'a', owner_session_id: 'another-session' },
    { ...background, task_id: 'b', is_backgrounded: false },
  ] } }, owner)).toEqual([
    { id: 'task-1', label: 'Background command', kind: 'bash', status: 'running', startedAt: '2023-11-14T22:13:20.250Z' },
  ]);
  expect(grokTaskList({ tasks: [{ ...background, description: undefined }] }, owner)[0]?.label).toBe('task-1');
  expect(() => grokTaskList({ result: {} }, owner)).toThrow('Invalid Grok task list');
});

test('an old list and truncated notifications preserve newly observed tasks and completed status', () => {
  const tasks = new GrokTaskState();
  const request = tasks.beginRead();
  tasks.notification({ update: { ...background, sessionUpdate: 'task_backgrounded' } }, owner);
  tasks.replace([], request);
  expect(tasks.running).toBe(1);
  tasks.notification({ update: { sessionUpdate: 'background_tasks', tasks: [], truncated: true } }, owner);
  expect(tasks.running).toBe(1);
  const beforeStop = tasks.beginRead();
  tasks.notification({ update: {
    sessionUpdate: 'task_completed',
    task_snapshot: { ...background, completed: true, signal: 'killed', explicitly_killed: true },
  } }, owner);
  tasks.replace(grokTaskList({ tasks: [background] }, owner), beforeStop);
  expect(tasks.running).toBe(0);
  expect(tasks.changedSnapshot()?.[0]?.status).toBe('stopped');
  expect(tasks.changedSnapshot()).toBeUndefined();
});

test('overlapping lists apply the newer response regardless of completion order', () => {
  for (const newestFirst of [true, false]) {
    const tasks = new GrokTaskState();
    const older = tasks.beginRead();
    const newer = tasks.beginRead();
    const readOld = () => tasks.replace(grokTaskList({ tasks: [background] }, owner), older);
    const readNew = () => tasks.replace([], newer);
    for (const read of newestFirst ? [readNew, readOld] : [readOld, readNew]) read();
    expect(tasks.tasks).toEqual([]);
  }
});

test('native stop acknowledgments and unknown outcomes have distinct semantics', () => {
  expect(grokTaskStopReceipt({ result: { taskId: 'task-1', outcome: 'killed' } }, 'task-1').status).toBe('stop-requested');
  expect(grokTaskStopReceipt({ result: { taskId: 'task-1', outcome: 'already_exited' } }, 'task-1').status).toBe('already-finished');
  expect(() => grokTaskStopReceipt({ result: { taskId: 'task-1', outcome: 'not_found' } }, 'task-1')).toThrow('GROK_TASK_NOT_FOUND');
  try {
    grokTaskStopReceipt({ result: { taskId: 'another-task', outcome: 'killed' } }, 'task-1');
    throw new Error('Expected an identity mismatch');
  } catch (error) {
    expect(error).toMatchObject({ code: 'PROTOCOL_ERROR', outcomeUnknown: true });
  }
});
