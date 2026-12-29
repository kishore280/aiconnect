// A resumed MCP task stops waiting without sending `tasks/cancel` when the call is refused without the visitor
// declining or letting its card expire: waiting on a second person (`cosign`), a failed second factor (`verify`), a
// tool no longer offered, or a call past `maxToolCalls`. A card the visitor declines still cancels its task.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationApproval } from '../approval/approvalGate.ts';
import { createApprovalMemory } from '../approval/approvalMemory.ts';
import { McpToolSource } from '../mcpToolSource.ts';
import { runConversation } from '../toolLoop.ts';
import type { ChatMessage, ProviderSession } from '../types.ts';
import { listening, modernTaskServer } from './taskServers.testing.ts';

type Context = { after: (fn: () => void) => void };

const CHAT_ID = 'aiconnect:chat:hook:reports';
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function openTab(t: Context): Map<string, string> {
  const values = new Map<string, string>();
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  Object.assign(globalThis, { window: { sessionStorage } });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  return values;
}

function pageLeftAtEnd(t: Context): AbortSignal {
  const page = new AbortController();
  t.after(() => page.abort(new Error('The chat left the page')));
  return page.signal;
}

const session: ProviderSession = {
  chat: async () => ({
    message: { role: 'assistant', content: 'Done.' },
    finishReason: 'stop',
    model: 'test-model',
  }),
};

async function startLeftTask(t: Context, callId = 'c1', args: Record<string, unknown> = {}) {
  const tab = openTab(t);
  const server = modernTaskServer();
  const url = await listening(server.http, t);
  const before = new McpToolSource(url);
  await before.listTools();
  void before.callTool('report', args, {
    conversationId: CHAT_ID,
    callId,
    signal: pageLeftAtEnd(t),
  }).catch(() => {});
  const taskId = await server.created;
  await settle();
  return { tab, server, url, taskId };
}

function waitingHistory(callId = 'c1', name = 'report'): ChatMessage[] {
  return [
    { role: 'user', content: 'Build the report' },
    { role: 'assistant', content: '', toolCalls: [{ id: callId, name, arguments: {} }] },
  ];
}

test('a resumed task handed to a second person (cosign) is not cancelled and stays recorded', async (t) => {
  const { tab, server, url } = await startLeftTask(t);
  const approval: ConversationApproval = {
    policy: {
      mode: 'trust',
      rules: [{ tool: 'report', effect: 'cosign' }],
      requestCosign: async () => ({ id: 'ticket-1', approver: 'manager' }),
    },
    ask: async () => 'decline',
  };
  await runConversation({
    session,
    tools: new McpToolSource(url),
    messages: waitingHistory(),
    conversationId: CHAT_ID,
    approval,
    approvalMemory: createApprovalMemory(),
  });
  await settle();
  assert.deepEqual(server.cancels(), []);
  assert.equal(tab.size, 1);
});

test('a resumed task whose second factor (verify) fails is not cancelled and stays recorded', async (t) => {
  const { tab, server, url } = await startLeftTask(t);
  const approval: ConversationApproval = {
    policy: {
      mode: 'trust',
      rules: [{ tool: 'report', effect: 'verify' }],
      factor: 'code',
      verifyAction: async () => {
        throw new Error('Wrong code');
      },
    },
    ask: async () => ({ code: '000000' }),
  };
  await runConversation({
    session,
    tools: new McpToolSource(url),
    messages: waitingHistory(),
    conversationId: CHAT_ID,
    approval,
    approvalMemory: createApprovalMemory(),
  });
  await settle();
  assert.deepEqual(server.cancels(), []);
  assert.equal(tab.size, 1);
});

test('a resumed task whose tool is no longer offered is not cancelled and stays recorded', async (t) => {
  const { tab, server, url } = await startLeftTask(t);
  const source = new McpToolSource(url);
  await runConversation({
    session,
    tools: {
      listTools: async () => [],
      callTool: (name, args, options) => source.callTool(name, args, options),
      resume: (name, callId, options) => source.resume(name, callId, options),
    },
    messages: waitingHistory(),
    conversationId: CHAT_ID,
  });
  await settle();
  assert.deepEqual(server.cancels(), []);
  assert.equal(tab.size, 1);
});

test('a resumed task past maxToolCalls is not cancelled and stays recorded', async (t) => {
  const { tab, server, url } = await startLeftTask(t);
  await runConversation({
    session,
    tools: new McpToolSource(url),
    messages: waitingHistory(),
    conversationId: CHAT_ID,
    maxToolCalls: 0,
  });
  await settle();
  assert.deepEqual(server.cancels(), []);
  assert.equal(tab.size, 1);
});

test('a resumed task the visitor declines on a card is cancelled and removed from the record', async (t) => {
  const { tab, server, url, taskId } = await startLeftTask(t);
  const approval: ConversationApproval = {
    policy: { mode: 'ask' },
    ask: async () => 'decline',
  };
  await runConversation({
    session,
    tools: new McpToolSource(url),
    messages: waitingHistory(),
    conversationId: CHAT_ID,
    approval,
    approvalMemory: createApprovalMemory(),
  });
  await settle();
  assert.deepEqual(server.cancels(), [taskId]);
  assert.equal(tab.size, 0);
});
