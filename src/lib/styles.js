// Visual-style presets shared by asset images and shot prompts.
//
// A preset is plain Chinese text, not a LoRA: Qwen-Image reads Chinese natively
// and the same sentence is also fed to the video model, so one string keeps the
// whole episode in one look. LoRA-backed presets can be added later by giving an
// entry a `lora` field; nothing else here assumes prompt-only styling.
//
// The negative string matters as much as the positive one — "真人" only reads as
// live action when the model is actively told not to draw anime/CGI.

const AUTO = {
  id: '',
  label: '智能（由分镜决定）',
  hint: '让拆镜模型自己写风格，适合还没想好的时候',
  prompt: '',
  negative: ''
};

export const STYLE_PRESETS = [
  AUTO,
  {
    id: 'real',
    label: '真人电影感',
    hint: '实拍质感、自然皮肤、电影布光',
    prompt: '真人实拍电影感，35mm 胶片质感，自然皮肤纹理与真实毛孔，电影级布光，浅景深，色彩克制',
    negative: '卡通，动漫，3D渲染，CGI，插画，塑料感皮肤，夸张五官，眼睛过大，文字，水印'
  },
  {
    id: 'donghua3d',
    label: '3D 国漫仙侠',
    hint: '像《凡人修仙传》那类 3D 国漫：写实比例、古风、水墨光效',
    prompt: '中国3D动画电影风格，写实比例的国风人物，PBR材质与布料质感，仙侠氛围，柔和水墨光效与体积光',
    negative: '真人照片，写实皮肤纹理，2D平涂，简笔画，低模，塑料玩具质感，文字，水印'
  },
  {
    id: 'guoman',
    label: '厚涂国漫',
    hint: '赛璐璐加厚涂、强轮廓光、高饱和',
    prompt: '国漫厚涂插画风格，赛璐璐与厚涂混合，强轮廓光，高饱和度，细腻笔触',
    negative: '真人照片，3D渲染，低精度，模糊，脏色，文字，水印'
  },
  {
    id: 'anime',
    label: '日系动画',
    hint: '干净线稿、柔和配色、平涂阴影',
    prompt: '日系动画赛璐璐风格，干净线稿，柔和配色，平涂阴影，明亮通透',
    negative: '真人照片，3D渲染，厚涂，写实皮肤纹理，文字，水印'
  }
];

const byId = new Map(STYLE_PRESETS.map((preset) => [preset.id, preset]));

/** Look a preset up; unknown ids fall back to auto so old projects keep working. */
export function getStylePreset(id) {
  return byId.get(String(id ?? '').trim().toLowerCase()) ?? AUTO;
}

export function styleOptions() {
  return STYLE_PRESETS.map(({ id, label, hint }) => ({ id, label, hint }));
}

/**
 * The one string the whole pipeline uses. `extra` is free text the user typed on
 * top of a preset; an empty preset with extra text is a fully custom style.
 */
export function resolveStyle(presetId = '', extra = '') {
  const preset = getStylePreset(presetId);
  const note = String(extra ?? '').trim().slice(0, 400);
  const text = [preset.prompt, note].filter(Boolean).join('；').slice(0, 1000);
  return {
    presetId: preset.id,
    label: preset.label,
    extra: note,
    text,
    negative: preset.negative || ''
  };
}

/**
 * The style the project should render with. `project.style` is still the source
 * of truth (older projects and manual edits only have that string); the preset
 * is re-resolved from its id so editing STYLE_PRESETS updates old projects too.
 */
export function projectStyle(project) {
  const presetId = String(project?.stylePreset ?? '');
  const extra = String(project?.styleExtra ?? '');
  if (!presetId && !extra) {
    return { presetId: '', label: '', extra: '', text: String(project?.style ?? ''), negative: '' };
  }
  return resolveStyle(presetId, extra);
}
