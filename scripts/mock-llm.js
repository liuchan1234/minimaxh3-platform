// Tiny fake DeepSeek endpoint for local end-to-end testing.
//   node scripts/mock-llm.js
//   DEEPSEEK_API_KEY=dummy DEEPSEEK_BASE_URL=http://127.0.0.1:8199 npm start

import http from 'node:http';

const port = Number(process.env.MOCK_LLM_PORT ?? 8199);

function namesFrom(messages) {
  const text = (messages ?? []).map((message) => message.content).join('\n');
  const names = [...text.matchAll(/"name"\s*:\s*"([^"]+)"/g)]
    .map((match) => match[1])
    .filter((name) => name !== '角色名');
  return [...new Set(names)].slice(0, 3);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method !== 'POST' || !req.url?.startsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }

  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* ignore */ }
    const names = namesFrom(parsed.messages);
    const cast = names.length ? names : ['主角'];
    const storyboard = {
      title: '雨夜急诊',
      synopsis: '雨夜，医生在走廊里拦住准备离开的家属，逼他说出真相。',
      style: '写实电影感，冷色，手持跟拍，浅景深',
      characters: cast.map((name) => ({ name, visual: '与定妆图一致', voice: '低沉、语速偏慢' })),
      shots: [
        {
          duration: 4,
          framing: '中景',
          angle: '平视',
          movement: '跟拍',
          transition: 'cut',
          mood: '紧张克制',
          prompt: '雨夜医院走廊，冷白灯管闪烁，人物快步走来，白大褂下摆被风带起，中景跟拍，表情紧绷。',
          characters: cast,
          dialogue: '病人还在里面，你现在不能走。',
          sound: '雨点砸窗、远处推车轮子、灯管电流声'
        },
        {
          duration: 4,
          framing: '近景',
          angle: '过肩',
          movement: '手持',
          transition: 'cut',
          mood: '逼问',
          prompt: '走廊尽头反打近景，人物停下脚步回头，脸上雨水和汗混在一起，背景只有一盏红灯，手持轻微晃动。',
          characters: cast,
          dialogue: '你们到底瞒了我什么？',
          sound: '雨声转闷、呼吸声、低频心跳'
        }
      ]
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock-chat',
      object: 'chat.completion',
      model: parsed.model ?? 'mock',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(storyboard) },
        finish_reason: 'stop'
      }],
      usage: { prompt_tokens: 100, completion_tokens: 200 }
    }));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock-llm] listening on http://127.0.0.1:${port}`);
});
