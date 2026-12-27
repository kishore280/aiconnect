// Stream drops, hung `tasks/get` reads and already-aborted signals on 2026-07-28 MCP tasks (taskChannel.ts,
// taskSubscription.ts, taskPolling.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_REQUEST_TIMEOUT_MSEC, SUBSCRIPTION_ID_META_KEY } from '@modelcontextprotocol/client';
import { McpToolSource } from '../mcpToolSource.ts';
import type { TaskChannel } from './taskChannel.ts';
import { pause } from './taskPolling.ts';
import { listening, modernTaskServer } from './taskServers.testing.ts';
import { TaskLifetime, TaskSubscription } from './taskSubscription.ts';

const INTERRUPTED = 'Tool error: This action was interrupted. Its outcome is unknown; check before doing it again.';
const PENDING = Symbol('pending');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, wait(ms).then(() => PENDING)]);

function emptySse(): Response {
  return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('a dropped SSE stream on tasks/get during a subscription does not hang the task, and reconnect finishes it',
  async (t) => {
    const server = modernTaskServer();
    const stop = new AbortController();
    t.after(() => stop.abort());
    let droppedGet = false;
    const source = new McpToolSource(await listening(server.http, t), 'reports', {
      fetch: (url, init) => {
        if (!droppedGet && String(init?.body).includes('"tasks/get"')) {
          droppedGet = true;
          return Promise.resolve(emptySse());
        }
        return fetch(url, init);
      },
    });
    const call = source.callTool('report', {}, { signal: stop.signal });
    await server.created;
    await wait(50);
    server.dropStreams();
    await wait(400);
    server.finish('Done after dropped stream');
    assert.equal(await within(call, 2_000), 'Done after dropped stream');
  });

test('a dropped SSE stream on tools/call ends as interrupted right away instead of waiting 60 seconds', async (t) => {
  const server = modernTaskServer();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const source = new McpToolSource(await listening(server.http, t), 'reports', {
    fetch: (url, init) => (String(init?.body).includes('"tools/call"')
      ? Promise.resolve(emptySse())
      : fetch(url, init)),
  });
  assert.equal(await within(source.callTool('report', {}, { signal: stop.signal }), 2_000), INTERRUPTED);
});

test('a hung tasks/get after subscription acknowledgement times out at 60 seconds so the subscription can reconnect',
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stop = new AbortController();
    let getAborted = false;
    let notify: ((notification: { method: string; params: Record<string, unknown> }) => void) | undefined;
    let streamEnd: (() => void) | undefined;
    const channel = {
      newId: () => 'task:1',
      request: (method: string, _params: Record<string, unknown>, options: {
        signal?: AbortSignal;
        onNotification?: (notification: { method: string; params: Record<string, unknown> }) => void;
        onStreamEnd?: () => void;
      } = {}) => {
        if (method === 'subscriptions/listen') {
          notify = options.onNotification;
          streamEnd = options.onStreamEnd;
          return new Promise(() => {});
        }
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            getAborted = true;
            reject(options.signal?.reason);
          }, { once: true });
        });
      },
      notify: async () => {},
    } as unknown as TaskChannel;

    const lifetime = new TaskLifetime({ taskId: 't1', status: 'working', ttlMs: null }, stop.signal);
    const watching = new TaskSubscription(channel, 't1', lifetime).watch(stop.signal);
    notify?.({
      method: 'notifications/subscriptions/acknowledged',
      params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: 'task:1' }, notifications: { taskIds: ['t1'] } },
    });
    streamEnd?.();

    let outcome: unknown = PENDING;
    void watching.then((value) => {
      outcome = value;
    });
    await new Promise(setImmediate);
    t.mock.timers.tick(DEFAULT_REQUEST_TIMEOUT_MSEC - 1);
    await new Promise(setImmediate);
    assert.equal(outcome, PENDING);

    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(getAborted, true);
    assert.equal(outcome, 'unreached');
  });

test('TaskSubscription.watch and pause reject right away when given an already-aborted signal', async () => {
  const stop = new AbortController();
  const reason = new DOMException('Stopped by visitor', 'AbortError');
  stop.abort(reason);

  await assert.rejects(within(pause(60_000, stop.signal), 200), (error: unknown) => error === reason);

  const lifetime = new TaskLifetime({ taskId: 't1', status: 'working', ttlMs: null }, new AbortController().signal);
  const channel = {
    newId: () => 'task:1',
    request: () => Promise.reject(reason),
    notify: async () => {},
  } as unknown as TaskChannel;
  const watching = new TaskSubscription(channel, 't1', lifetime).watch(stop.signal);
  await assert.rejects(within(watching, 200), (error: unknown) => error === reason);
});
