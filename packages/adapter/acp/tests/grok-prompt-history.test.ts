import { expect, test } from 'bun:test';
import { verifyGrokPromptHistory } from '../src/grok-history';

test('Grok prompt history includes only verified user text from the bound replay', async () => {
  const echo = (sessionId: string | undefined, promptIndex: number, text: string, hidden = false) => ({
    method: 'session/update',
    params: { sessionId, update: {
      sessionUpdate: 'user_message_chunk',
      _meta: { messageId: `message-${promptIndex}`, promptIndex, hideFromScrollback: hidden },
      content: { type: 'text', text },
    } },
  });
  const updates = [
    echo('session', 0, 'Older prompt'),
    echo('other', 1, 'Other session'),
    echo(undefined, 2, 'Unbound prompt'),
    echo('session', 3, 'Hidden prompt', true),
    echo('session', 4, 'Latest prompt'),
  ];
  const reply = { updates, totalCount: updates.length, hasMore: false };
  const rawHistory = ['Latest prompt', 'Latest prompt', 'Unbound prompt', 'Other session', 'Hidden prompt', 'Older prompt'];
  expect(await verifyGrokPromptHistory(async () => reply, { sessionId: 'session', cwd: 'scratch' }, rawHistory))
    .toEqual(['Latest prompt', 'Older prompt']);
});
