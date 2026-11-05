// Pure helpers for the short-drama workspace. No DOM, no browser globals: the
// page and `node --test` both import this module so the operator-facing labels,
// step mapping and gate copy cannot drift apart.

export const BACKEND_STAGES = ['storyboard', 'assets', 'prompts', 'external', 'videos', 'done'];

export const DISPLAY_STEPS = [
  {
    key: 'storyboard',
    label: '镜头脚本',
    instruction: '检查镜头顺序、时长和台词；不满意可以重新拆解故事。',
    stages: ['storyboard']
  },
  {
    key: 'assets',
    label: '角色与场景图',
    instruction: '先确认每个角色的长相，再补场景和道具图。',
    stages: ['assets']
  },
  {
    key: 'prompts',
    label: '画面提示词',
    instruction: '生成并复看每个镜头的画面描述，可以直接修改。',
    stages: ['prompts']
  },
  {
    key: 'generate',
    label: '生成视频',
    instruction: '可以在平台批量生成，也可以复制提示词去 AI 工具；生成后逐镜检查，有问题的单独重做。',
    stages: ['external', 'videos']
  },
  {
    key: 'done',
    label: '合成成片',
    instruction: '平台把镜头拼成一集，可以播放和下载。',
    stages: ['done', 'assembling']
  }
];

const STEP_BY_KEY = new Map(DISPLAY_STEPS.map((step) => [step.key, step]));
const STEP_BY_STAGE = new Map();
for (const step of DISPLAY_STEPS) {
  for (const stage of step.stages) STEP_BY_STAGE.set(stage, step);
}

/** `assembling` is an in-progress flavour of the final step. */
export function normalizeStage(stage) {
  return stage === 'assembling' ? 'done' : (stage ?? 'storyboard');
}

export function displayStepOf(stage) {
  return STEP_BY_STAGE.get(normalizeStage(stage)) ?? DISPLAY_STEPS[0];
}

export function displayStepIndex(stage) {
  const step = displayStepOf(stage);
  return DISPLAY_STEPS.findIndex((item) => item.key === step.key);
}

export function displayStepFor(key) {
  return STEP_BY_KEY.get(key) ?? null;
}

/**
 * Backend stage to show when an operator clicks a display step. The merged
 * generate step opens on the upload half because that is the state an operator
 * usually wants to revisit; the live `external` stage stays on its own half.
 */
export function stageForDisplayStep(key, actualStage = 'storyboard') {
  const step = displayStepFor(key);
  if (!step) return 'storyboard';
  if (key === 'generate') return normalizeStage(actualStage) === 'external' ? 'external' : 'videos';
  return step.stages.find((stage) => stage !== 'assembling') ?? 'storyboard';
}

export function progressSummary(project) {
  const shots = project?.shots ?? [];
  const total = Math.max(shots.length, Number(project?.progress?.total) || 0);
  const completed = shots.length
    ? shots.filter((shot) => shot.status === 'done').length
    : Number(project?.progress?.completed) || 0;
  const percent = total ? Math.round((completed / total) * 100) : (project?.result ? 100 : 0);
  return {
    completed,
    total,
    percent,
    hasFinal: Boolean(project?.result || project?.hasFinal)
  };
}

const namesOf = (subjects, limit = 4) => subjects
  .slice(0, limit)
  // Plan rows are per look; the look label disambiguates two rows of one name.
  .map((subject) => `「${subject.name}${subject.variantLabel ? `·${subject.variantLabel}` : ''}」`)
  .join('、') + (subjects.length > limit ? '…' : '');

export function gateState(project) {
  const plan = project?.assetPlan ?? {};
  const shots = project?.shots ?? [];
  const missing = plan.missing ?? [];
  const unapproved = plan.unapproved ?? [];
  const blankPrompts = shots.filter((shot) => !String(shot.promptFinal ?? '').trim()).map((shot) => shot.index);
  const pendingVideos = shots.filter((shot) => shot.status !== 'done').map((shot) => shot.index);
  const blockers = [];

  if (missing.length) {
    blockers.push({
      code: 'missing-assets',
      message: `还有 ${missing.length} 个角色或场景没有图片：${namesOf(missing)}`
    });
  }
  if (unapproved.length) {
    blockers.push({
      code: 'unapproved-characters',
      message: `还有 ${unapproved.length} 个角色没有选定妆照：${namesOf(unapproved)}。点图片下的「用这张」`
    });
  }
  if (blankPrompts.length) {
    blockers.push({
      code: 'blank-prompts',
      message: `第 ${blankPrompts.join('、')} 个镜头还没有提示词`
    });
  }
  if (pendingVideos.length) {
    blockers.push({
      code: 'pending-videos',
      message: `还有 ${pendingVideos.length} 个镜头还没有视频`
    });
  }

  return {
    missing,
    unapproved,
    blankPrompts,
    pendingVideos,
    blocked: blockers.length > 0,
    blockers
  };
}

const stepLabelAt = (index) => DISPLAY_STEPS[index]?.label ?? '';

function action(patch) {
  return {
    action: 'none',
    label: '',
    nextLabel: '',
    targetStage: null,
    disabled: false,
    reason: '',
    ...patch
  };
}

export function nextAction(project, { ffmpeg = true, imageGen = true } = {}) {
  if (!project) return action();

  if (project.mode === 'auto') {
    const summary = progressSummary(project);
    if (project.status === 'assembling') {
      return action({ action: 'wait', label: '正在合成成片…', disabled: true, reason: '马上就好' });
    }
    if (['queued', 'running'].includes(project.status)) {
      return action({
        action: 'wait',
        label: '正在生成…',
        disabled: true,
        reason: summary.total ? `已完成 ${summary.completed}/${summary.total} 个镜头` : ''
      });
    }
    if (summary.hasFinal || project.status === 'done') {
      return action({ action: 'download', label: '下载成片', nextLabel: '可以播放和下载' });
    }
    if (!ffmpeg) {
      return action({ action: 'start', label: '开始自动生成', disabled: true, reason: '服务器暂时不能合成视频，请联系管理员', nextLabel: '自动生成' });
    }
    if (project.status === 'draft') {
      return action({ action: 'start', label: '开始自动生成', nextLabel: '开始后会自动生成全部镜头并合成' });
    }
    const imageHint = imageGen ? '' : '还没有图片的角色可以手动上传，否则生成会失败';
    return action({
      action: 'resume',
      label: '继续生成',
      reason: project.error ? plainError(project.error) : imageHint,
      nextLabel: '接着完成剩下的镜头'
    });
  }

  const stage = normalizeStage(project.stage);
  const gate = gateState(project);
  const editableNow = ['draft', 'paused', 'failed', 'canceled'].includes(project.status);
  const summary = progressSummary(project);

  if (project.status === 'assembling') {
    return action({ action: 'wait', label: '正在合成成片…', disabled: true, reason: '马上就好' });
  }
  if (!editableNow) {
    if (summary.hasFinal) {
      return action({ action: 'download', label: '下载成片', nextLabel: '可以播放和下载' });
    }
    return action({ action: 'wait', label: '请稍候', disabled: true });
  }

  const blocker = (code) => gate.blockers.find((item) => item.code === code)?.message ?? '';

  if (stage === 'storyboard') {
    // List cards receive a summary without a `shots` array; progress.total is
    // the reliable count there. Only a truly empty project should show the
    // "add a shot" reason.
    const noShots = summary.total === 0;
    return action({
      action: 'confirm',
      label: '确认镜头脚本，下一步',
      nextLabel: `进入第 2 步 · ${stepLabelAt(1)}`,
      targetStage: 'assets',
      disabled: noShots,
      reason: noShots ? '还没有镜头，先添加一个或重新拆解故事' : ''
    });
  }
  if (stage === 'assets') {
    const reason = blocker('missing-assets') || blocker('unapproved-characters');
    return action({
      action: 'confirm',
      label: '确认角色与场景图，下一步',
      nextLabel: `进入第 3 步 · ${stepLabelAt(2)}`,
      targetStage: 'prompts',
      disabled: Boolean(reason),
      reason,
      allowForce: Boolean(reason)
    });
  }
  if (stage === 'prompts') {
    const reason = blocker('blank-prompts');
    return action({
      action: 'confirm',
      label: '确认提示词，下一步',
      nextLabel: `进入第 4 步 · ${stepLabelAt(3)}`,
      targetStage: 'external',
      disabled: Boolean(reason),
      reason
    });
  }
  if (stage === 'external') {
    const pending = Math.max(0, summary.total - summary.completed);
    if (!summary.total) {
      return action({
        action: 'generate-all',
        label: '一次生成全部镜头',
        disabled: true,
        reason: '还没有镜头'
      });
    }
    if (!pending) {
      return action({
        action: 'generate-all',
        label: '全部镜头都已有视频',
        disabled: true,
        reason: '去「检查视频」逐镜查看，然后合成'
      });
    }
    const blank = blocker('blank-prompts');
    return action({
      action: 'generate-all',
      label: summary.completed ? `继续生成未完成 ${pending} 镜` : `一次生成全部 ${pending} 镜`,
      nextLabel: '平台逐镜生成，完成后逐镜检查',
      disabled: Boolean(blank || !ffmpeg),
      reason: blank || (ffmpeg ? '' : '服务器暂时不能生成视频，可以复制提示词去 AI 工具')
    });
  }
  if (stage === 'videos') {
    const pendingCount = Math.max(0, summary.total - summary.completed);
    if (!pendingCount) {
      if (!ffmpeg) {
        return action({
          action: 'assemble',
          label: '合成成片',
          nextLabel: '全部镜头到齐后合成整片',
          disabled: true,
          reason: '服务器暂时不能合成视频，请联系管理员'
        });
      }
      return action({
        action: 'assemble',
        label: '合成成片',
        nextLabel: '全部镜头到齐后合成整片'
      });
    }
    const retry = ['failed', 'canceled', 'paused'].includes(project.status);
    const blank = blocker('blank-prompts');
    return action({
      action: 'generate-all',
      label: retry ? `继续生成剩余 ${pendingCount} 镜` : `一次生成剩余 ${pendingCount} 镜`,
      nextLabel: '只补还没有视频的镜头，完成后逐镜检查',
      disabled: Boolean(blank || !ffmpeg),
      reason: blank
        || (ffmpeg
          ? (retry ? plainError(project.error) || '接着生成剩下的镜头' : '也可以直接在每镜卡片上传本地视频')
          : '服务器暂时不能生成视频，请联系管理员')
    });
  }
  if (summary.hasFinal) {
    return action({ action: 'download', label: '下载成片', nextLabel: '可以播放和下载' });
  }
  return action({ action: 'none', label: '还没有成片', disabled: true, reason: '回到上传视频，确认每个镜头都已上传' });
}

const STATUS_LABEL = {
  pending: '待生成',
  draft: '待开始',
  queued: '排队中',
  running: '生成中',
  uploading: '准备参考图',
  submitting: '提交生成',
  generating: '生成中',
  downloading: '取回视频',
  interrupted: '已中断',
  assembling: '合成中',
  paused: '已暂停',
  failed: '出错了',
  canceled: '已取消',
  done: '已完成'
};

export function plainStatus(project) {
  if (!project) return '';
  if (project.mode === 'manual' && project.status === 'draft') return '制作中';
  if (project.status === 'draft') return '待开始';
  return STATUS_LABEL[project.status] ?? project.status;
}

export function plainPromptSource(source) {
  if (source === 'edited') return '你改过';
  if (source === 'director') return 'AI 镜头脚本';
  if (source === 'auto') return 'AI 自动生成';
  return '还没生成';
}

export function plainShotState(status) {
  return STATUS_LABEL[status] ?? status ?? '';
}

function isActive(project) {
  return ['queued', 'running', 'assembling'].includes(project.status);
}

/** Running projects own GPU work and files; deletion must wait until they stop. */
export function canDeleteProject(project) {
  return Boolean(project) && !isActive(project);
}

export function projectCardView(project, caps = {}) {
  const summary = progressSummary(project);
  const next = nextAction(project, caps);
  const step = displayStepOf(project.stage);
  const stepNo = displayStepIndex(project.stage) + 1;
  const isDone = project.status === 'done' || summary.hasFinal;
  const auto = project.mode === 'auto';

  let group = 'continue';
  if (isDone) group = 'done';
  else if (isActive(project)) group = 'active';

  let stepText;
  if (isDone) stepText = '已完成';
  else if (auto) {
    if (project.status === 'assembling') stepText = '正在合成成片';
    else if (isActive(project)) stepText = '自动生成中';
    else if (project.status === 'draft') stepText = '准备开始';
    else stepText = '已暂停';
  } else {
    stepText = `第 ${stepNo}/5 步 · ${step.label}`;
  }

  const nextText = isDone
    ? '可以播放和下载成片'
    : (next.reason || next.nextLabel || next.label || '继续制作');

  return {
    group,
    modeLabel: auto ? '自动生成' : '精细审核',
    stepText,
    nextText,
    progress: summary,
    statusLabel: plainStatus(project),
    title: project.title
  };
}

const GROUP_ORDER = [
  { key: 'active', title: '正在生成' },
  { key: 'continue', title: '需要你继续' },
  { key: 'done', title: '已完成' }
];

export function groupProjects(projects) {
  const buckets = new Map(GROUP_ORDER.map((group) => [group.key, []]));
  for (const project of projects ?? []) {
    const view = projectCardView(project);
    buckets.get(view.group).push({ project, view });
  }
  return GROUP_ORDER
    .map((group) => ({ ...group, items: buckets.get(group.key) }))
    .filter((group) => group.items.length);
}

export function groupSubjects(subjects) {
  const order = ['character', 'scene', 'prop'];
  const labels = { character: '角色', scene: '场景', prop: '道具' };
  return order
    .map((kind) => {
      const items = (subjects ?? [])
        .filter((subject) => (subject.kind ?? 'character') === kind)
        .sort((a, b) => Number(Boolean(b.used)) - Number(Boolean(a.used)));
      return { kind, label: labels[kind], items };
    })
    .filter((group) => group.items.length);
}

// Ordered so specific sentences are rewritten before their shorter fragments.
const ERROR_RULES = [
  [/还有 (\d+) 个资产没有图片/g, '还有 $1 个角色或场景没有图片'],
  [/先在资产阶段点「采用」，或强制生成/g, '先回到「角色与场景图」点「用这张」'],
  [/先在资产阶段点「采用」，或强制继续/g, '先回到「角色与场景图」点「用这张」'],
  [/补齐后再确认，或强制继续/g, '补齐后再确认'],
  [/没有采用定妆图/g, '没有选定妆照'],
  [/点「采用」/g, '点「用这张」'],
  [/已采用/g, '已选用'],
  [/回传视频/g, '上传视频'],
  [/回传/g, '上传'],
  [/手动工作台/g, '精细审核'],
  [/手动模式/g, '「精细审核」项目'],
  [/外部生成/g, '去 AI 工具生成'],
  [/服务器未安装 ffmpeg，无法合成短剧?/g, '服务器暂时不能合成视频，请联系管理员'],
  [/服务器未安装 ffmpeg/g, '服务器暂时不能合成视频'],
  [/只支持 mp4 视频/g, '请选择 mp4 格式的视频'],
  [/视频超过 (\d+) MB/g, '视频太大了（最大 $1 MB），请压缩后再上传'],
  [/拆镜/g, '拆解故事'],
  [/拆镜太频繁/g, '分析太频繁'],
  [/重新拆镜/g, '重新拆解故事'],
  [/分镜/g, '镜头脚本'],
  [/定妆图/g, '定妆照'],
  [/草稿/g, '待开始'],
  [/有错误/g, '出错了']
];

/** Turn server wording into operator wording. Idempotent for mapped strings. */
export function plainError(message) {
  let text = String(message ?? '');
  if (!text) return '';
  for (const [pattern, replacement] of ERROR_RULES) {
    text = text.replace(pattern, replacement);
  }
  return text;
}
