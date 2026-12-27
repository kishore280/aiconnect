// The OpenAI chat completions request body written for a web account: how attached text files (including text
// extracted from a PDF by pdfPrep.ts) and PDFs are encoded for OpenRouter and TensorPass web accounts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeBase64Text } from '../chatContent.ts';
import type { ChatMessage } from '../types.ts';
import { requestBody } from './openAiWire.ts';

test('attached text files and extracted PDF text are sent as text parts, while PDFs stay file parts', () => {
  const notes = `data:text/plain;base64,${encodeBase64Text('[Page 1]\nShipping is free over €50.')}`;
  const table = `data:text/csv;base64,${encodeBase64Text('sku,price\nA1,12')}`;
  const empty = 'data:text/plain;base64,';
  const pdf = 'data:application/pdf;base64,JVBERi0xLjQK';
  const messages: ChatMessage[] = [{
    role: 'user',
    content: [
      { type: 'text', text: 'Check these files.' },
      { type: 'file', name: 'policy.pdf', url: notes },
      { type: 'file', name: 'prices.csv', url: table },
      { type: 'file', name: 'blank.txt', url: empty },
      { type: 'file', name: 'invoice.pdf', url: pdf },
    ],
  }];

  const body = requestBody('openai/gpt-4o-mini', { messages });
  const sent = (body.messages as { role: string; content: unknown[] }[])[0].content;

  assert.deepEqual(sent, [
    { type: 'text', text: 'Check these files.' },
    { type: 'text', text: 'policy.pdf\n\n[Page 1]\nShipping is free over €50.' },
    { type: 'text', text: 'prices.csv\n\nsku,price\nA1,12' },
    { type: 'text', text: 'blank.txt\n\n' },
    { type: 'file', file: { filename: 'invoice.pdf', file_data: pdf } },
  ]);
});

test('a text file with markdown or json media type, or an empty name, is sent as text', () => {
  const md = `data:text/markdown;charset=utf-8;base64,${encodeBase64Text('# FAQ\nReturns in 30 days.')}`;
  const json = `data:application/json;base64,${encodeBase64Text('{"ok":true}')}`;
  const unnamed = `data:text/plain;base64,${encodeBase64Text('plain body')}`;
  const messages: ChatMessage[] = [{
    role: 'user',
    content: [
      { type: 'file', name: 'faq.md', url: md },
      { type: 'file', name: 'config.json', url: json },
      { type: 'file', name: '', url: unnamed },
    ],
  }];

  const body = requestBody('openai/gpt-4o-mini', { messages });
  const sent = (body.messages as { role: string; content: unknown[] }[])[0].content;

  assert.deepEqual(sent, [
    { type: 'text', text: 'faq.md\n\n# FAQ\nReturns in 30 days.' },
    { type: 'text', text: 'config.json\n\n{"ok":true}' },
    { type: 'text', text: 'plain body' },
  ]);
});
