// Prompt templates and message assembly for the novel workspace.
//
// The defaults below are deliberately close to the prompts the operator tuned
// in chat. The platform only turns the fixed parts into variables and replays
// the same assistant messages a chat window would keep, so "按照以上设定"
// sees exactly the outlines, cast and previous chapters that came before.

import {
  activeVolume,
  nextSegment,
  planSegmentSize,
  segmentAt,
  segmentForChapter,
  volumeForChapter,
  volumeOf,
  windowForChapter
} from './novel-model.js';

export const PROMPT_NODES = ['outline', 'characters', 'volume', 'chapterPlan', 'chapter'];

export const PROMPT_VARIABLES = {
  outline: [
    'genre', 'audience', 'tone', 'styleSample', 'reference', 'protagonist',
    'mainline', 'hooks', 'hookDensity', 'romance', 'villainTiers', 'taboos',
    'pov', 'targetWordsWan', 'volumes', 'chaptersPerVolume', 'wordsPerChapter'
  ],
  characters: ['maxCharacters', 'volumes'],
  volume: [
    'volume', 'volumes', 'chaptersPerVolume', 'partsPerVolume', 'chaptersPerPart',
    'targetWordsWan', 'volumeStartChapter', 'volumeEndChapter', 'volumeChapters'
  ],
  chapterPlan: [
    'fromChapter', 'toChapter', 'wordsPerChapter',
    'volume', 'volumeStartChapter', 'volumeEndChapter'
  ],
  chapter: ['chapter', 'titleLine', 'words', 'plan', 'openingNote']
};

export const DEFAULT_PROMPTS = {
  outline: `请参考网络热门{{genre}}类小说的设定和剧情爽点，帮我写一部小说。

基础设定：
- 主角：{{protagonist}}
- 主线类型：{{mainline}}
- 爽点类型：{{hooks}}；爽点密度：每章约 {{hookDensity}} 个
- 感情线占比：{{romance}}
- 反派层级：{{villainTiers}} 层
- 体量：{{targetWordsWan}} 万字，共 {{volumes}} 卷，每卷 {{chaptersPerVolume}} 章，每章约 {{wordsPerChapter}} 字
- 文风：{{tone}}；目标读者：{{audience}}
- 叙事视角：{{pov}}
{{taboosLine}}
{{referenceLine}}
{{styleSampleBlock}}

请生成故事大纲，必须包含：
1. 一句话卖点
2. 两句话简介
3. 主线：起、承、转、合四个阶段
4. {{volumes}} 卷卷纲：每卷写清本卷目标、主要冲突、关键转折、卷末钩子
5. 反派与升级节奏
6. 爽点节奏表：列出每一卷的主要爽点类型，避免连续重复`,

  characters: `请按照以上大纲，帮我设计故事主要出场人物设定。

要求：
- 按人物首次出场和故事发展顺序排列
- 主要人物不超过 {{maxCharacters}} 人，覆盖主角、核心配角、各层级反派
- 以表格输出，列：姓名、身份/职业、首次出场章、外貌锚点、性格与说话方式、核心欲望、秘密、与主角关系、各卷状态变化、写崩禁忌
- 同名人物全书使用完全相同的名字，不要制造只出现一次的工具人
- 与大纲中的主线、爽点、感情线保持一致`,

  volume: `按照以上设定，这本小说共 {{volumes}} 卷，每卷 {{chaptersPerVolume}} 章，总字数约 {{targetWordsWan}} 万字。
本卷为全书第 {{volumeStartChapter}}–{{volumeEndChapter}} 章（共 {{volumeChapters}} 章）。
请重新生成第 {{volume}} 卷的大纲：

- 本卷分为 {{partsPerVolume}} 个部分，每部分 {{chaptersPerPart}} 章
- 以表格输出，列：章、标题、一句话事件、核心冲突、爽点、结尾钩子、出场人物、埋设或回收的伏笔
- 不需要展开章节正文，但每一章都必须有一句话事件和具体的结尾钩子，供后续写正文使用
- 本卷最后 3 章要为下一卷留下交接状态
- 与主线和其他卷的卷纲保持一致，不要另起支线`,

  chapterPlan: `按照以上设定，输出第 {{fromChapter}} 到第 {{toChapter}} 章的内容设定和爆款标题，以表格形式输出。
本段属于第 {{volume}} 卷（全书第 {{volumeStartChapter}}–{{volumeEndChapter}} 章）。

表格列：章、爆款标题、核心事件、冲突/爽点、出场人物、必须回收的伏笔、必须埋设的伏笔、结尾钩子、预计字数。

要求：
- 标题要有网文点击欲，但必须和本章实际事件一致，不能货不对板
- 每章只讲一个主要事件，结尾钩子要具体到一个动作、一句话或一个新信息
- 与卷纲中对应章节的设定一致，不要另起支线
- 爽点类型要和前后章错开，避免连续重复`,

  chapter: `按照以上设定，输出第 {{chapter}} 章{{titleLine}}的内容，字数 {{words}} 字左右。

本章细纲：
{{plan}}

写作要求：
- 连贯前面的人物和剧情内容，严格遵循主线
- 若出现偏离，自动纠正后再继续写
- 内容要有起承转合，结尾留有悬念
- 风格符合前面设定的背景和细节内容
- 分段输出，只输出正文，不要写章节标题、说明或创作思路
{{openingNote}}`
};

// Older chapters are compacted into one of these. It is a fixed, internal
// prompt: it never becomes part of PROMPT_NODES and is not user-overridable.
export const SUMMARY_PROMPT = `你是一名长篇小说编辑，负责把单章正文压缩成供后续写作使用的「前情摘要」。

要求：
1. 只输出一段摘要正文，不要标题、序号、Markdown、引号或创作说明。
2. 长度控制在 150–250 个汉字，按事件发生的先后顺序概括本章。
3. 必须保留：出场人物姓名及人物关系的变化、关键地点与关键物品、人物做出的重要决定和直接结果。
4. 写明本章新埋下的伏笔、回收的旧伏笔和结尾钩子。
5. 写明后续章节必须延续的状态，例如伤势、承诺、误会、身份暴露、债务、期限等。
6. 只依据本章正文和细纲，不补充正文没有发生的情节，不评价文笔，不复述原句。`;

const trim = (value) => String(value ?? '').trim();

/** Chinese web-novel "字数": every non-whitespace character. */
export function countWords(text) {
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length;
}

function render(template, vars) {
  return String(template ?? '').replace(/\{\{(\w+)\}\}/g, (_, key) => (
    vars[key] === undefined || vars[key] === null ? '' : String(vars[key])
  ));
}

function chapterAt(project, index) {
  return (project.chapters ?? []).find((chapter) => chapter.index === index) ?? null;
}

/** Variables shared by one render pass. */
export function novelVariables(
  project,
  { chapter = 1, chapterData = null, volume = null, from = null, to = null } = {}
) {
  const settings = project.settings ?? {};
  const data = chapterData ?? chapterAt(project, chapter);
  const hooks = Array.isArray(settings.hooks) ? settings.hooks.filter(Boolean) : [];
  const targetWords = Number(settings.targetWords) || 800_000;
  const volumes = Math.max(1, Number(settings.volumes) || 8);
  const chaptersPerVolume = Math.max(1, Number(settings.chaptersPerVolume) || 50);
  const partsPerVolume = Math.max(1, Number(settings.partsPerVolume) || 2);
  const styleSample = trim(settings.styleSample);
  const reference = trim(settings.reference);
  const taboos = trim(settings.taboos);
  const title = trim(data?.title);
  const size = planSegmentSize(settings);

  const targetVolume = volumeOf(project, volume ?? project.currentVolume) ?? activeVolume(project);
  const volumeNumber = Math.max(1, Number(targetVolume?.number) || Number(volume) || 1);
  const volumeStartChapter = Math.max(
    1,
    Number(targetVolume?.startChapter) || ((volumeNumber - 1) * chaptersPerVolume + 1)
  );
  const volumeEndChapter = Math.max(
    volumeStartChapter,
    Number(targetVolume?.endChapter) || (volumeNumber * chaptersPerVolume)
  );
  const volumeChapters = volumeEndChapter - volumeStartChapter + 1;

  let fromChapter;
  let toChapter;
  const explicitFrom = Number(from);
  if (Number.isFinite(explicitFrom) && explicitFrom > 0) {
    fromChapter = Math.round(explicitFrom);
    const explicitTo = Number(to);
    toChapter = Number.isFinite(explicitTo) && explicitTo >= fromChapter
      ? Math.round(explicitTo)
      : Math.min(volumeEndChapter, fromChapter + size - 1);
  } else if (targetVolume) {
    const selected = segmentAt(targetVolume, project.currentSegmentFrom);
    const next = nextSegment(targetVolume, size);
    const segment = selected
      ?? (next && next.from === Number(project.currentSegmentFrom) ? next : null)
      ?? targetVolume.segments?.[0]
      ?? next;
    fromChapter = segment?.from ?? volumeStartChapter;
    toChapter = segment?.to ?? Math.min(volumeEndChapter, fromChapter + size - 1);
  } else {
    fromChapter = Math.max(1, Number(project.artifacts?.chapterPlan?.from) || 1);
    toChapter = Math.max(fromChapter, Number(project.artifacts?.chapterPlan?.to) || 20);
  }

  return {
    genre: trim(settings.genre).replace(/类$/, '') || '职场',
    audience: trim(settings.audience) || '女频',
    tone: trim(settings.tone) || '轻松幽默',
    styleSample,
    styleSampleBlock: styleSample
      ? `- 文风样本（只学语感，不要抄情节）：\n${styleSample}`
      : '',
    reference,
    referenceLine: reference ? `- 参考作品：${reference}` : '',
    protagonist: trim(settings.protagonist) || '一个从底层起步、被迫卷入冲突的普通人',
    mainline: trim(settings.mainline) || '逆袭',
    hooks: hooks.length ? hooks.join('、') : '打脸、身份反转、职场反杀',
    hookDensity: Math.max(0, Number(settings.hookDensity) || 0),
    romance: trim(settings.romance) || '20%',
    villainTiers: Math.max(1, Number(settings.villainTiers) || 3),
    taboos,
    taboosLine: taboos ? `- 不能写的内容：${taboos}` : '',
    pov: trim(settings.pov) || '第三人称',
    maxCharacters: Math.max(1, Number(settings.maxCharacters) || 12),
    targetWords,
    targetWordsWan: Math.round(targetWords / 10_000),
    volumes,
    chaptersPerVolume,
    partsPerVolume,
    chaptersPerPart: Math.ceil(chaptersPerVolume / partsPerVolume),
    wordsPerChapter: Math.max(500, Number(settings.wordsPerChapter) || 3000),
    volume: volumeNumber,
    volumeStartChapter,
    volumeEndChapter,
    volumeChapters,
    fromChapter,
    toChapter,
    chapter: Math.max(1, Number(chapter) || 1),
    titleLine: title ? `《${title}》` : '',
    words: Math.max(500, Number(settings.wordsPerChapter) || 3000),
    plan: trim(data?.plan) || `（按上面的章纲表第 ${chapter} 章执行，不要另起支线）`,
    openingNote: Number(chapter) === 1
      ? '- 这是第一章：前 300 字内出现主角、目标和第一个冲突，尽快给读者一个继续读的理由'
      : ''
  };
}

function promptFor(project, node, vars) {
  const custom = trim(project.promptOverrides?.[node]);
  return render(custom || DEFAULT_PROMPTS[node], vars);
}

/** How many previous chapters keep their full prose in the replay. */
export const DEFAULT_RECENT_CHAPTERS = 10;

function recentWindow(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_RECENT_CHAPTERS;
  return Math.min(100, Math.max(1, Math.round(number)));
}

/** One line of long-range memory: the stored summary, or its plan fallback. */
function summaryLine(chapter) {
  const title = trim(chapter?.title);
  const head = `【前情摘要】第 ${chapter.index} 章${title ? `《${title}》` : ''}：`;
  const summary = trim(chapter?.summary);
  if (summary) return `${head}${summary}`;
  const plan = trim(chapter?.plan).slice(0, 800);
  return plan
    ? `${head}（摘要待生成）本章细纲：${plan}`
    : `${head}（摘要待生成）本章暂无摘要与细纲，请依据前后章节保持人物和剧情连贯。`;
}

/** The one-turn prompt used to compact a chapter into its summary. */
export function buildSummaryMessages(chapter) {
  const title = trim(chapter?.title);
  return [{
    role: 'user',
    content: `${SUMMARY_PROMPT}

第 ${chapter?.index ?? '?'} 章${title ? `《${title}》` : ''}
本章细纲：
${trim(chapter?.plan) || '（无）'}

本章正文：
${trim(chapter?.content)}`
  }];
}

/**
 * Rebuild the chat a reader would see. Every artifact is an assistant turn;
 * chapter N keeps the last `recentChapters` written chapters in full and
 * replays everything older as a summary, then asks for N.
 */
export function buildNovelMessages(
  project,
  node,
  { chapter = null, recentChapters = DEFAULT_RECENT_CHAPTERS, volume = null, from = null, to = null } = {}
) {
  if (!PROMPT_NODES.includes(node)) throw new Error(`未知节点：${node}`);
  const messages = [];
  const say = (role, content, meta = {}) => {
    if (trim(content)) messages.push({ role, content: String(content), ...meta });
  };
  const size = planSegmentSize(project.settings);

  const baseVars = novelVariables(project);
  say('user', promptFor(project, 'outline', baseVars), { node: 'outline' });
  if (node === 'outline') return messages;

  say('assistant', project.artifacts?.outline?.raw, { node: 'outline' });
  say('user', promptFor(project, 'characters', baseVars), { node: 'characters' });
  if (node === 'characters') return messages;

  say('assistant', project.artifacts?.characters?.raw, { node: 'characters' });

  const target = Math.max(1, Number(chapter) || 1);
  let targetVolume = null;
  if (node === 'chapter') {
    targetVolume = volumeForChapter(project, target) ?? activeVolume(project);
  } else if (node === 'volume' || node === 'chapterPlan') {
    targetVolume = volumeOf(project, volume ?? project.currentVolume) ?? activeVolume(project);
  }

  if (node === 'volume') {
    // Volume N>1 hands off from the previous volume: its outline plus the last
    // segment of its chapter plan. Earlier volumes are not replayed.
    if (targetVolume && targetVolume.number > 1) {
      const previous = volumeOf(project, targetVolume.number - 1);
      const lastSegment = previous?.segments?.at(-1) ?? null;
      if (previous) {
        const previousVars = novelVariables(project, {
          volume: previous.number,
          from: lastSegment?.from ?? null,
          to: lastSegment?.to ?? null
        });
        say('user', promptFor(project, 'volume', previousVars), {
          node: 'volume',
          volume: previous.number
        });
        say('assistant', previous.outline?.raw, { node: 'volume', volume: previous.number });
      }
      if (lastSegment) {
        const segmentVars = novelVariables(project, {
          volume: previous.number,
          from: lastSegment.from,
          to: lastSegment.to
        });
        say('user', promptFor(project, 'chapterPlan', segmentVars), {
          node: 'chapterPlan',
          volume: previous.number,
          from: lastSegment.from,
          to: lastSegment.to
        });
        say('assistant', lastSegment.raw, {
          node: 'chapterPlan',
          volume: previous.number,
          from: lastSegment.from,
          to: lastSegment.to
        });
      }
    }
    const vars = novelVariables(project, { volume: targetVolume?.number ?? null });
    say('user', promptFor(project, 'volume', vars), { node: 'volume', volume: vars.volume });
    return messages;
  }

  if (node === 'chapterPlan') {
    let segment = null;
    if (targetVolume) {
      const wanted = Number(from);
      if (Number.isFinite(wanted) && wanted > 0) {
        segment = segmentAt(targetVolume, wanted);
        if (!segment) {
          const next = nextSegment(targetVolume, size);
          if (next && next.from === Math.round(wanted)) segment = next;
        }
      }
      if (!segment) {
        const next = nextSegment(targetVolume, size);
        segment = segmentAt(targetVolume, project.currentSegmentFrom)
          ?? (next && next.from === Number(project.currentSegmentFrom) ? next : null)
          ?? targetVolume.segments?.[0]
          ?? next;
      }
    }

    const volumeVars = novelVariables(project, { volume: targetVolume?.number ?? null });
    say('user', promptFor(project, 'volume', volumeVars), {
      node: 'volume',
      volume: volumeVars.volume
    });
    say('assistant', targetVolume?.outline?.raw, {
      node: 'volume',
      volume: volumeVars.volume
    });

    // At most the two segments immediately before this one; later or much
    // older segments would add cost without improving continuity much.
    const startFrom = segment?.from ?? Number.POSITIVE_INFINITY;
    const previousSegments = (targetVolume?.segments ?? [])
      .filter((item) => item.from < startFrom && trim(item.raw))
      .sort((a, b) => a.from - b.from)
      .slice(-2);
    for (const item of previousSegments) {
      const vars = novelVariables(project, {
        volume: targetVolume.number,
        from: item.from,
        to: item.to
      });
      say('user', promptFor(project, 'chapterPlan', vars), {
        node: 'chapterPlan',
        volume: targetVolume.number,
        from: item.from,
        to: item.to
      });
      say('assistant', item.raw, {
        node: 'chapterPlan',
        volume: targetVolume.number,
        from: item.from,
        to: item.to
      });
    }

    const vars = novelVariables(project, {
      volume: targetVolume?.number ?? null,
      from: segment?.from ?? null,
      to: segment?.to ?? null
    });
    say('user', promptFor(project, 'chapterPlan', vars), {
      node: 'chapterPlan',
      volume: vars.volume,
      from: vars.fromChapter,
      to: vars.toChapter
    });
    return messages;
  }

  if (node !== 'chapter') return messages;

  const storedSegment = targetVolume ? segmentForChapter(targetVolume, target) : null;
  const window = storedSegment ?? (targetVolume ? windowForChapter(targetVolume, target, size) : null);
  const volumeVars = novelVariables(project, { volume: targetVolume?.number ?? null });
  say('user', promptFor(project, 'volume', volumeVars), {
    node: 'volume',
    volume: volumeVars.volume
  });
  say('assistant', targetVolume?.outline?.raw, {
    node: 'volume',
    volume: volumeVars.volume
  });
  const segmentVars = window
    ? novelVariables(project, {
        volume: targetVolume?.number ?? null,
        from: window.from,
        to: window.to
      })
    : volumeVars;
  say('user', promptFor(project, 'chapterPlan', segmentVars), {
    node: 'chapterPlan',
    volume: segmentVars.volume,
    from: window?.from ?? null,
    to: window?.to ?? null
  });
  say('assistant', storedSegment?.raw, {
    node: 'chapterPlan',
    volume: segmentVars.volume,
    from: storedSegment?.from ?? null,
    to: storedSegment?.to ?? null
  });

  const previous = (project.chapters ?? [])
    .filter((item) => item.index < target && trim(item.content))
    .sort((a, b) => a.index - b.index);
  // "Recent" is positional, not index arithmetic: a gap never eats a slot.
  const splitAt = Math.max(0, previous.length - recentWindow(recentChapters));
  const older = previous.slice(0, splitAt);
  const recent = previous.slice(splitAt);

  if (older.length) {
    say('user',
      `以下是更早章节的前情摘要，用于保持人物、设定和剧情连贯；最近 ${recent.length} 章会以完整正文附在后面。摘要只用于回忆前情，不要当作正文续写。`,
      { node: 'chapter', summary: true });
    for (const item of older) {
      say('user', summaryLine(item), {
        node: 'chapter',
        chapter: item.index,
        summary: true
      });
    }
  }

  for (const item of recent) {
    say('user', promptFor(project, 'chapter', novelVariables(project, {
      chapter: item.index,
      chapterData: item
    })), { node: 'chapter', chapter: item.index });
    say('assistant', item.content, { node: 'chapter', chapter: item.index });
  }
  say('user', promptFor(project, 'chapter', novelVariables(project, {
    chapter: target,
    chapterData: chapterAt(project, target)
  })), { node: 'chapter', chapter: target });
  return messages;
}

/**
 * Best-effort parse of the chapter-plan table. The raw table stays the source
 * of truth; this is only used to prefill titles and the per-chapter plan.
 */
export function parseChapterPlan(raw) {
  const rows = new Map();
  for (const line of String(raw ?? '').replace(/\r/g, '').split('\n')) {
    const text = line.trim();
    if (!text) continue;

    if (text.startsWith('|')) {
      const cells = text
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim());
      if (cells.length < 2) continue;
      const match = cells[0].match(/^(?:第)?\s*(\d+)\s*章?$/);
      if (!match) continue;
      const index = Number(match[1]);
      if (!index || rows.has(index)) continue;
      const title = cells[1] === '—' ? '' : cells[1];
      const detail = cells.slice(2).filter((cell) => cell && cell !== '—').join('；');
      rows.set(index, { index, title, detail });
      continue;
    }

    const listed = text.match(/^(?:第)?\s*(\d+)\s*[.、章]\s*(.+)$/);
    if (listed) {
      const index = Number(listed[1]);
      if (!index || rows.has(index)) continue;
      rows.set(index, { index, title: listed[2].trim(), detail: '' });
    }
  }
  return [...rows.values()].sort((a, b) => a.index - b.index);
}

export { render as renderNovelTemplate };
