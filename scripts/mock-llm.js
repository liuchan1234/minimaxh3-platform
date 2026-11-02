// Tiny fake DeepSeek endpoint for local end-to-end testing.
//   node scripts/mock-llm.js
//   DEEPSEEK_API_KEY=dummy DEEPSEEK_BASE_URL=http://127.0.0.1:8199 npm start

import http from 'node:http';

const port = Number(process.env.MOCK_LLM_PORT ?? 8199);

function namesFrom(messages) {
  const text = (messages ?? []).map((message) => message.content).join('\n');
  const names = [...text.matchAll(/"name"\s*:\s*"([^"]+)"/g)]
    .map((match) => match[1])
    // The system prompt's JSON example is not part of the cast.
    .filter((name) => !name.startsWith('角色名'));
  // Dialogue lines in the story ("苏晚：…") name the cast even when the
  // caller did not pick characters from the library. Only the <story> block
  // is dialogue: the surrounding instructions also contain "label：" lines.
  const userText = (messages ?? [])
    .filter((message) => message.role === 'user')
    .map((message) => String(message.content ?? ''))
    .join('\n');
  const storyBlocks = [...userText.matchAll(/<story>\n?([\s\S]*?)<\/story>/g)].map((match) => match[1]);
  const storyText = storyBlocks.length ? storyBlocks.join('\n') : '';
  const speakers = [...storyText.matchAll(/^[\s　]*([一-龥A-Za-z0-9·]{1,12})\s*[：:]/gm)]
    .map((match) => match[1]);
  return [...new Set([...names, ...speakers])].slice(0, 4);
}

/** Deterministic director pass so the six-section prompt works offline. */
function directorReply(messages) {
  const user = (messages ?? []).find((message) => message.role === 'user')?.content ?? '';
  const parts = user.split('\n\n');
  const take = (label) => {
    const index = parts.findIndex((part) => part.startsWith(label));
    if (index < 0) return null;
    try { return JSON.parse(parts[index + 1]); } catch { return null; }
  };
  const shot = take('SHOT') ?? {};
  const subjects = Array.isArray(take('SUBJECTS')) ? take('SUBJECTS') : [];
  const lines = Array.isArray(take('DIALOGUE_LINES')) ? take('DIALOGUE_LINES') : [];
  const duration = Math.max(2, Number(shot.duration) || 6);
  const count = Math.max(1, Math.min(4, Math.max(2, lines.length)));
  const keys = subjects.map((subject) => subject.key).filter(Boolean);
  const cameras = [
    'medium shot, eye level, slow dolly in',
    'over-the-shoulder medium shot, slow drift right',
    'close-up, slightly low angle, static',
    'wide shot, locked off, shallow depth of field'
  ];
  const beats = Array.from({ length: count }, (_, index) => ({
    start: Math.round((duration * index / count) * 1000) / 1000,
    end: Math.round((duration * (index + 1) / count) * 1000) / 1000,
    camera: cameras[index % cameras.length],
    action: `The cast holds the scene through beat ${index + 1} while the camera settles.`,
    performance: 'restrained performance, controlled breathing, direct gaze',
    subjects: keys
  }));
  return {
    summary: 'Two characters confront each other in a tense, rain-soaked corridor.',
    tone: 'Cold, restrained, realistic; anger held under the surface.',
    subjects: subjects.map((subject) => ({
      key: subject.key,
      attributes: [
        'consistent facial identity',
        'costume as shown in the reference',
        'matching build and hairstyle'
      ]
    })),
    beats,
    dialogue_beats: lines.map((line, index) => {
      const beatIndex = Math.min(index, beats.length - 1);
      return {
        lineIndex: index,
        beatIndex,
        at: Math.round((beats[beatIndex].start + (index === 0 ? 0.4 : 0.6)) * 1000) / 1000,
        delivery: index === 0 ? 'lowered voice, tight final syllable' : 'barely above a whisper, eyes averted'
      };
    }),
    soundscape: 'rain on windows, distant gurney wheels, wet footsteps, fluorescent buzz',
    music: 'N/A'
  };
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
    const isDirector = (parsed.messages ?? []).some((message) => (
      message.role === 'system' && String(message.content).includes('drama director and H3 prompt writer')
    ));
    if (isDirector) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock-director',
        object: 'chat.completion',
        model: parsed.model ?? 'mock',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(directorReply(parsed.messages)) },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 200, completion_tokens: 300 }
      }));
      return;
    }
    const names = namesFrom(parsed.messages);
    const cast = names.length ? names : ['主角'];
    const lead = cast[0];
    const other = cast[1];
    // The smoke run exercises all three pacings; a different shot length makes
    // the choice visible in the UI without changing the story.
    const userText = (parsed.messages ?? [])
      .filter((message) => message.role === 'user')
      .map((message) => String(message.content ?? ''))
      .join('\n');
    const pacingMatch = userText.match(/节奏：([^\s（(]+)/);
    const pacing = pacingMatch?.[1] ?? '标准';
    const shotSeconds = pacing === '舒缓' ? 6 : pacing === '紧凑' ? 3 : 4;
    // A deliberately long story exercises the over-cap warning path.
    const storyMatch = userText.match(/<story>\n?([\s\S]*?)<\/story>/);
    const longStory = (storyMatch?.[1]?.length ?? 0) > 300;
    const storyboard = {
      title: '雨夜急诊',
      synopsis: '雨夜，医生在走廊里拦住准备离开的家属，逼他说出真相。',
      style: '写实电影感，冷色，手持跟拍，浅景深',
      estimatedSeconds: longStory ? 200 : shotSeconds * 2,
      characters: cast.map((name) => ({ name, visual: '与定妆图一致', voice: '低沉、语速偏慢' })),
      shots: [
        {
          duration: shotSeconds,
          framing: '中景',
          angle: '平视',
          movement: '跟拍',
          transition: 'cut',
          mood: '紧张克制',
          prompt: '雨夜医院走廊，冷白灯管闪烁，人物快步走来，白大褂下摆被风带起，中景跟拍，表情紧绷。',
          characters: cast,
          dialogue_lines: [
            { speaker: lead, text: '病人还在里面，你现在不能走。', delivery: '压低声音，最后一个字咬得很紧' },
            ...(other ? [{ speaker: other, text: '让开，我已经签过字了。', delivery: '克制到发抖' }] : [])
          ],
          sound: '雨点砸窗、远处推车轮子、灯管电流声'
        },
        {
          duration: shotSeconds,
          framing: '近景',
          angle: '过肩',
          movement: '手持',
          transition: 'cut',
          mood: '逼问',
          prompt: '走廊尽头反打近景，人物停下脚步回头，脸上雨水和汗混在一起，背景只有一盏红灯，手持轻微晃动。',
          characters: cast,
          dialogue_lines: [{ speaker: lead, text: '你们到底瞒了我什么？', delivery: '压着火气' }],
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
