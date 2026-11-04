import assert from 'node:assert/strict';
import test from 'node:test';
import { DeepSeekClient } from '../src/lib/llm.js';

function client() {
  return new DeepSeekClient({
    apiKey: 'test',
    baseUrl: 'https://example.test',
    model: 'deepseek-v4-pro',
    timeoutMs: 5000,
    maxTokens: 1024
  });
}

/** A Response whose body is the given text, cut into small arbitrary pieces. */
function streamResponse(text, { status = 200 } = {}) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      // 7-byte chunks straddle SSE lines, exercising the line buffer.
      for (let offset = 0; offset < bytes.length; offset += 7) {
        controller.enqueue(bytes.slice(offset, offset + 7));
      }
      controller.close();
    }
  });
  return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return handler(body);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const event = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

test('流式响应按 SSE 片段拼出正文与 usage', async () => {
  const text = [
    event({ choices: [{ delta: { reasoning_content: '先想一下' } }] }),
    event({ choices: [{ delta: { content: '第一段。' } }] }),
    event({ choices: [{ delta: { content: '第二段。' } }] }),
    event({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }),
    'data: [DONE]\n\n'
  ].join('');

  await withFetch(() => streamResponse(text), async (calls) => {
    const result = await client().complete({
      messages: [{ role: 'user', content: '写一章' }],
      json: false,
      stream: true,
      reasoningEffort: 'low',
      maxTokens: 2048,
      temperature: 1.1
    });

    assert.equal(result.content, '第一段。第二段。');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.usage.completion_tokens, 34);

    const body = calls[0].body;
    assert.equal(body.stream, true);
    assert.equal(body.reasoning_effort, 'low');
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(body.response_format, undefined);
    assert.equal(body.max_tokens, 2048);
  });
});

test('流式响应达到 max_tokens 时明确报截断', async () => {
  const text = [
    event({ choices: [{ delta: { content: '写到一半' } }] }),
    event({ choices: [{ delta: {}, finish_reason: 'length' }] }),
    'data: [DONE]\n\n'
  ].join('');

  await withFetch(() => streamResponse(text), async () => {
    await assert.rejects(
      client().complete({ messages: [{ role: 'user', content: '写' }], json: false, stream: true }),
      /输出被截断/
    );
  });
});

test('思考耗尽预算、没有正文时给出可操作的错误', async () => {
  const text = [
    event({ choices: [{ delta: { reasoning_content: '一直思考' } }] }),
    event({ choices: [{ delta: {}, finish_reason: 'length' }] }),
    'data: [DONE]\n\n'
  ].join('');

  await withFetch(() => streamResponse(text), async () => {
    await assert.rejects(
      client().complete({ messages: [{ role: 'user', content: '写' }], json: false, stream: true }),
      /reasoning_effort|max_tokens/
    );
  });
});

test('非流式响应不是 JSON 时报出状态和响应片段', async () => {
  await withFetch(
    () => new Response('<!doctype html><title>Bad Gateway</title>', { status: 200 }),
    async () => {
      await assert.rejects(
        client().complete({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => /不是 JSON/.test(err.message) && /Bad Gateway/.test(err.message)
      );
    }
  );
});

test('流式读取中途中断不会被误报成 JSON 错误', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(event({ choices: [{ delta: { content: '开头' } }] })));
      controller.error(Object.assign(new Error('socket closed'), { name: 'AbortError' }));
    }
  });

  await withFetch(() => new Response(body, { status: 200 }), async () => {
    await assert.rejects(
      client().complete({ messages: [{ role: 'user', content: '写' }], json: false, stream: true }),
      /超时/
    );
  });
});
