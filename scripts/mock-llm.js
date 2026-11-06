// Tiny fake DeepSeek endpoint for local end-to-end testing.
//   node scripts/mock-llm.js
//   DEEPSEEK_API_KEY=dummy DEEPSEEK_BASE_URL=http://127.0.0.1:8199 npm start

import http from 'node:http';

const port = Number(process.env.MOCK_LLM_PORT ?? 8199);

function namesFrom(messages) {
  // Only user messages count: the system prompt's JSON example names a cast
  // that is not in the library, and it must not outrank the selected assets.
  const userText = (messages ?? [])
    .filter((message) => message.role === 'user')
    .map((message) => String(message.content ?? ''))
    .join('\n');
  const names = [...userText.matchAll(/"name"\s*:\s*"([^"]+)"/g)]
    .map((match) => match[1]);
  // Dialogue lines in the story ("苏晚：…") name the cast even when the
  // caller did not pick characters from the library. Only the <story> block
  // is dialogue: the surrounding instructions also contain "label：" lines.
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

/** Deterministic prose for the novel workspace (plain text, no JSON mode). */
function novelReply(messages) {
  const lastUser = [...(messages ?? [])].reverse()
    .find((message) => message.role === 'user')?.content ?? '';

  // Long-range memory recap: keep it short and chapter-specific.
  if (/只输出一段摘要正文/.test(lastUser)) {
    const index = Number(lastUser.match(/第\s*(\d+)\s*章/)?.[1]) || 0;
    return `第${index}章前情摘要：林晚在会议室当众拆穿假数据，与顾沉彻底对立，`
      + '并拿到录音笔这一关键证据；结尾她接到陌生短信，暗示母亲旧案另有知情人。';
  }

  const chapter = lastUser.match(/输出第\s*(\d+)\s*章/);
  if (chapter) {
    const index = Number(chapter[1]);
    const paragraphs = Array.from({ length: 14 }, (_, position) => (
      `第${index}章第${position + 1}段：林晚把文件夹合上，会议室里安静得能听见空调声。`
      + '她抬头看向对面的人，把刚才那句话又重复了一遍，语速不快，却没有人再接话。'
      + '窗外天色沉下来，桌上的手机亮了一下，屏幕上是总监发来的三个字：来我办公室。'
      + '她收起手机，站起身，椅子在地板上划出很短的一声。'
    ));
    return paragraphs.join('\n\n');
  }

  if (/爆款标题/.test(lastUser)) {
    const range = lastUser.match(/输出第\s*(\d+)\s*到第\s*(\d+)\s*章/);
    const from = range ? Number(range[1]) : 1;
    const to = range ? Math.max(from, Number(range[2])) : 20;
    const rows = Array.from({ length: to - from + 1 }, (_, position) => {
      const index = from + position;
      return `| ${index} | 第${index}章标题 | 第${index}章核心事件 | 打脸 | 林晚、总监 | 无 | 新伏笔${index} | 门外传来一句话 | 3000 |`;
    });
    return ['| 章 | 爆款标题 | 核心事件 | 冲突/爽点 | 出场人物 | 必须回收的伏笔 | 必须埋设的伏笔 | 结尾钩子 | 预计字数 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...rows].join('\n');
  }

  if (/卷的大纲/.test(lastUser)) {
    const range = lastUser.match(/本卷为全书第\s*(\d+)\s*[–-]\s*(\d+)\s*章/);
    const from = range ? Number(range[1]) : 1;
    const to = range ? Math.max(from, Number(range[2])) : 50;
    const rows = Array.from({ length: to - from + 1 }, (_, position) => {
      const index = from + position;
      return `| ${index} | 第${index}章标题 | 第${index}章一句话事件 | 职场冲突 | 当众反击 | 林晚、总监 | 无 | 新伏笔${index} | 门外站着总监 |`;
    });
    return ['| 章 | 标题 | 一句话事件 | 核心冲突 | 爽点 | 结尾钩子 | 出场人物 | 埋设或回收的伏笔 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |', ...rows].join('\n');
  }

  if (/主要出场人物/.test(lastUser)) {
    return [
      '| 姓名 | 身份/职业 | 首次出场章 | 外貌锚点 | 性格与说话方式 | 核心欲望 | 秘密 | 与主角关系 | 各卷状态变化 | 写崩禁忌 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 林晚 | 实习生 | 1 | 短发、左眉有疤 | 冷静、说话短 | 拿回母亲的公司 | 她记得前世 | 主角 | 逐卷升职 | 不能恋爱脑 |',
      '| 顾沉 | 总监 | 1 | 金丝眼镜 | 温和、话里有话 | 保住职位 | 数据造假 | 上司/对手 | 逐卷失势 | 不能突然洗白 |',
      '| 苏曼 | 人事经理 | 2 | 红唇、高跟鞋 | 热情、爱打听 | 升合伙人 | 收过回扣 | 表面盟友 | 逐卷反目 | 不能真心帮忙 |'
    ].join('\n');
  }

  return [
    '# 一句话卖点',
    '被裁员的女主重回入职第一天，从实习生一路逆袭成公司掌权人。',
    '',
    '## 两句话简介',
    '林晚被当成替罪羊赶出公司，醒来却回到入职第一天。',
    '她决定不再忍，让每一个踩过她的人付出代价。',
    '',
    '## 主线',
    '起：林晚重回实习期，摸清公司派系。',
    '承：她借项目翻身，成为总监眼中钉。',
    '转：数据造假案爆发，她被迫站队。',
    '合：她拿到证据，成为真正掌权人。',
    '',
    '## 八卷卷纲',
    ...Array.from({ length: 8 }, (_, position) => (
      `第${position + 1}卷：林晚拿下第${position + 1}个关键项目，对手层级升级，卷末留下新证据。`
    )),
    '',
    '## 反派与升级节奏',
    '从同组实习生到总监，再到公司背后的资本方，每卷抬高一级。',
    '',
    '## 爽点节奏表',
    '每卷安排两次当众打脸、一次身份反转，避免连续重复。'
  ].join('\n');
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
    const messages = parsed.messages ?? [];
    // Novel turns are plain prose with no system prompt; storyboard turns
    // always carry one, so this is enough to keep the two mocks apart.
    const isNovel = Array.isArray(messages)
      && messages.length > 0
      && !messages.some((message) => message.role === 'system')
      && !parsed.response_format;
    if (isNovel) {
      const content = novelReply(messages);
      if (parsed.stream) {
        // The server streams long prose generations; mirror the SSE shape so
        // the local smoke run exercises the same parser as production.
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        const chars = Array.from(content);
        for (let offset = 0; offset < chars.length; offset += 160) {
          const delta = chars.slice(offset, offset + 160).join('');
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 200 }
        })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock-novel',
        object: 'chat.completion',
        model: parsed.model ?? 'mock',
        choices: [{
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 100, completion_tokens: 200 }
      }));
      return;
    }

    const isLookDesigner = messages.some((message) => (
      message.role === 'system' && String(message.content).includes('服装设计师')
    ));
    if (isLookDesigner) {
      const userText = messages
        .filter((message) => message.role === 'user')
        .map((message) => String(message.content ?? ''))
        .join('\n');
      const name = userText.match(/角色名：(.+)/)?.[1]?.trim() || '角色';
      const category = userText.match(/换装分类：(.+)/)?.[1]?.trim() || '新造型';
      const label = /默认|default/i.test(category) ? '换装造型' : category;
      const content = JSON.stringify({
        variantLabel: label,
        description: `${name}的${label}造型，整体气质干净利落，配色克制。`,
        prompt: `同一张脸，保持原有五官、年龄和体型，换成${label}风格的服装：`
          + '合身剪裁，层次清楚，面料有细微纹理，发型与妆容同步调整，纯白背景，'
          + '2x3 六视图角色板（头正/头侧/头背 + 全身正/全身侧/全身背），不要文字和水印。'
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock-look',
        object: 'chat.completion',
        model: parsed.model ?? 'mock',
        choices: [{
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 200, completion_tokens: 200 }
      }));
      return;
    }

    const isDirector = messages.some((message) => (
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
    // Transmigration stories exercise character looks end to end: the lead
    // gets a second costume, one shot selects it and the next stays in the
    // default (modern) look.
    const twoEra = /穿越|两世|仙界|古代/.test(userText);
    const heroLook = {
      label: '古装官服',
      description: '仙界三处青灰色官服，束发，淡妆',
      imagePrompt: '同一张脸，2×3六视图定妆板，青灰色官服，束发，纯白背景'
    };
    const storyboard = {
      title: twoEra ? '两世为人' : '雨夜急诊',
      synopsis: twoEra
        ? '苏念薇从现代职场穿到仙界人事局，同一张脸换了一身官服。'
        : '雨夜，医生在走廊里拦住准备离开的家属，逼他说出真相。',
      style: '写实电影感，冷色，手持跟拍，浅景深',
      estimatedSeconds: longStory ? 200 : shotSeconds * 2,
      characters: cast.map((name) => ({ name, visual: '与定妆图一致', voice: '低沉、语速偏慢' })),
      ...(twoEra ? {
        assets: [{
          name: lead,
          kind: 'character',
          description: '现代职场女性，白衬衫黑西裤，齐肩短发',
          imagePrompt: '同一张脸，2×3六视图定妆板，白衬衫黑西裤，纯白背景',
          variants: [heroLook]
        }]
      } : {}),
      shots: [
        {
          duration: shotSeconds,
          framing: '中景',
          angle: '平视',
          movement: '跟拍',
          transition: 'cut',
          mood: '紧张克制',
          prompt: twoEra
            ? '仙界街署门前，晨光斜洒，人物穿着青灰官服快步走来，中景跟拍，表情紧绷。'
            : '雨夜医院走廊，冷白灯管闪烁，人物快步走来，白大褂下摆被风带起，中景跟拍，表情紧绷。',
          characters: cast,
          ...(twoEra ? { variants: { [lead]: heroLook.label } } : {}),
          dialogue_lines: [
            { speaker: lead, text: twoEra ? '三处的折子，我今晚必须看完。' : '病人还在里面，你现在不能走。', delivery: '压低声音，最后一个字咬得很紧' },
            ...(other ? [{ speaker: other, text: '让开，我已经签过字了。', delivery: '克制到发抖' }] : [])
          ],
          sound: twoEra ? '木构廊下的风声、远处更鼓、衣料摩擦' : '雨点砸窗、远处推车轮子、灯管电流声'
        },
        {
          duration: shotSeconds,
          framing: '近景',
          angle: '过肩',
          movement: '手持',
          transition: 'cut',
          mood: '逼问',
          prompt: twoEra
            ? '现代办公室，窗外夜色和霓虹，人物穿着白衬衫坐在工位前回头，近景，手持轻微晃动。'
            : '走廊尽头反打近景，人物停下脚步回头，脸上雨水和汗混在一起，背景只有一盏红灯，手持轻微晃动。',
          characters: cast,
          dialogue_lines: [{
            speaker: lead,
            text: twoEra ? '这份转正申请，我还没签字。' : '你们到底瞒了我什么？',
            delivery: '压着火气'
          }],
          sound: twoEra ? '空调低鸣、键盘敲击、远处电话铃' : '雨声转闷、呼吸声、低频心跳'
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
