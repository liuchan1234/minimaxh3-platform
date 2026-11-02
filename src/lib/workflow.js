// Builds a ComfyUI API-format prompt from the proven 26-node template.
//
// The template is the "_api_runnable" export of the 100-node UI workflow. It was
// executed successfully on the pod, so it is the source of truth for class names
// and input keys. Media slots are rebuilt from scratch on every job: the API
// format has no "bypass" flag, so any loader left in the graph will run, and a
// placeholder such as "None" would fail the whole submission.

export const LIMITS = {
  images: 9,
  audios: 3,
  videos: 1,
  // 12s is the hard cap of this H3 checkpoint; longer requests truncate or fail.
  duration: [2, 12],
  steps: [4, 40],
  megapixels: [0.2, 1.0],
  loraStrength: [0, 2],
  tau: [0.1, 5]
};

// Exactly the strings ComfyUI's ResolutionSelector accepts (v0.37.0). A label
// that is not in this list makes ComfyUI reject output 364 with
// "Value not in list" and finish the prompt in milliseconds without writing a
// file, so every aspect ratio must be canonicalized before submission.
export const ASPECT_FALLBACK = [
  '16:9 (Widescreen)',
  '9:16 (Portrait Widescreen)',
  '1:1 (Square)',
  '4:3 (Standard)',
  '3:4 (Portrait Standard)',
  '3:2 (Photo)',
  '2:3 (Portrait Photo)',
  '21:9 (Ultrawide)'
];

const ASPECT_BY_RATIO = new Map(ASPECT_FALLBACK.map((label) => [label.split(' ')[0], label]));

/** Map any stored/legacy label (e.g. `9:16 (Portrait)`) onto the pod's enum. */
export function canonicalAspect(value, fallback = '16:9 (Widescreen)') {
  if (typeof value !== 'string') return fallback;
  const ratio = value.trim().split(/\s+/)[0];
  return ASPECT_BY_RATIO.get(ratio) ?? fallback;
}

const MEDIA_PREFIXES = ['ref_images.ref_image_', 'ref_audios.ref_audio_', 'ref_videos.ref_video_'];

const clamp = (v, [lo, hi], fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};

const randomSeed = () => Math.floor(Math.random() * 2 ** 48);

export function normalizeParams(input = {}) {
  const duration = clamp(input.duration, LIMITS.duration, 12);
  const params = {
    aspect_ratio: canonicalAspect(input.aspect_ratio),
    megapixels: clamp(input.megapixels, LIMITS.megapixels, 1.0),
    duration,
    steps: Math.round(clamp(input.steps, LIMITS.steps, 12)),
    scheduler: typeof input.scheduler === 'string' && input.scheduler.trim() ? input.scheduler.trim() : 'simple',
    sampler: typeof input.sampler === 'string' && input.sampler.trim() ? input.sampler.trim() : 'euler',
    lora1: clamp(input.lora1, LIMITS.loraStrength, 0.8),
    lora2: clamp(input.lora2, LIMITS.loraStrength, 0.35),
    tau: clamp(input.tau, LIMITS.tau, 1.3),
    seed: input.seed === undefined || input.seed === null || input.seed === '' || input.seed === 'random'
      ? randomSeed()
      : Math.floor(clamp(input.seed, [0, 2 ** 48], randomSeed()))
  };
  return params;
}

// Deletes every media loader and its link from node 265, then rebuilds the exact
// number of slots the job needs, with contiguous ref_* keys.
function resetMedia(graph) {
  for (const id of ['49', '50', '51']) delete graph[id];
  const inputs = graph['265'].inputs;
  for (const key of Object.keys(inputs)) {
    if (MEDIA_PREFIXES.some((p) => key.startsWith(p))) delete inputs[key];
  }
}

function nextId(graph, start) {
  let id = start;
  while (graph[String(id)]) id += 1;
  return String(id);
}

function addImage(graph, filename, index) {
  const id = nextId(graph, 500);
  graph[id] = {
    inputs: { image: filename },
    class_type: 'LoadImage',
    _meta: { title: `参考图 ${index + 1}` }
  };
  graph['265'].inputs[`ref_images.ref_image_${index}`] = [id, 0];
  return id;
}

function addAudio(graph, filename, index) {
  const id = nextId(graph, 600);
  graph[id] = {
    inputs: { audio: filename },
    class_type: 'LoadAudio',
    _meta: { title: `参考音频 ${index + 1}` }
  };
  graph['265'].inputs[`ref_audios.ref_audio_${index}`] = [id, 0];
  return id;
}

function addVideo(graph, filename) {
  const id = nextId(graph, 700);
  graph[id] = {
    inputs: {
      video: filename,
      force_rate: 0,
      custom_width: 0,
      custom_height: 0,
      frame_load_cap: 0,
      skip_first_frames: 0,
      select_every_nth: 1,
      format: 'AnimateDiff'
    },
    class_type: 'VHS_LoadVideo',
    _meta: { title: '参考视频' }
  };
  graph['265'].inputs['ref_videos.ref_video_0'] = [id, 0];
  return id;
}

/**
 * @param {object} template   parsed workflows/api-base.json
 * @param {{prompt:string, images?:string[], audios?:string[], video?:string|null,
 *          params?:object, jobId?:string}} job
 * @returns {object} ComfyUI API prompt
 */
export function buildPrompt(template, job) {
  const images = job.images ?? [];
  const audios = job.audios ?? [];
  const video = job.video ?? null;

  if (images.length > LIMITS.images) throw new Error(`参考图最多 ${LIMITS.images} 张`);
  if (audios.length > LIMITS.audios) throw new Error(`参考音频最多 ${LIMITS.audios} 个`);
  if (!job.prompt || !String(job.prompt).trim()) throw new Error('提示词不能为空');

  const graph = structuredClone(template);
  const params = normalizeParams(job.params);

  resetMedia(graph);

  images.forEach((name, i) => addImage(graph, name, i));
  audios.forEach((name, i) => addAudio(graph, name, i));
  if (video) addVideo(graph, video);

  graph['263'].inputs.text = String(job.prompt);
  graph['252'].inputs.aspect_ratio = params.aspect_ratio;
  graph['252'].inputs.megapixels = params.megapixels; // hard-capped at 1.0
  graph['259'].inputs.value = params.duration;
  graph['261'].inputs.steps = params.steps;
  graph['261'].inputs.scheduler = params.scheduler;
  graph['255'].inputs.sampler_name = params.sampler;
  graph['397'].inputs.seed = params.seed;
  graph['53'].inputs.strength_model = params.lora1;
  graph['400'].inputs.strength_model = params.lora2;
  graph['332'].inputs['selection.tau'] = params.tau;
  graph['364'].inputs.filename_prefix = `H3_${String(job.jobId ?? 'job').slice(0, 8)}_`;

  const problem = validatePrompt(graph);
  if (problem) throw new Error(`生成的图不合法：${problem}`);

  return { prompt: graph, params };
}

/** Returns an error string, or null when the graph is safe to submit. */
export function validatePrompt(graph) {
  if (!graph || typeof graph !== 'object') return '图不是对象';
  const ids = new Set(Object.keys(graph));

  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node.class_type !== 'string') return `节点 ${id} 缺少 class_type`;
    for (const [key, value] of Object.entries(node.inputs ?? {})) {
      if (Array.isArray(value)) {
        if (value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'number') {
          return `连线格式错误 ${id}.${key}`;
        }
        if (!ids.has(value[0])) return `悬空引用 ${id}.${key} -> ${value[0]}`;
      }
    }
    if (['LoadImage', 'LoadAudio', 'VHS_LoadVideo'].includes(node.class_type)) {
      const field = node.class_type === 'LoadImage' ? 'image' : node.class_type === 'LoadAudio' ? 'audio' : 'video';
      const v = node.inputs?.[field];
      if (typeof v !== 'string' || !v.trim() || v === 'None') {
        return `媒体节点 ${id} 的 ${field} 是空占位`;
      }
    }
  }

  const media = graph['265']?.inputs ?? {};
  for (const prefix of MEDIA_PREFIXES) {
    const keys = Object.keys(media).filter((k) => k.startsWith(prefix));
    const indexes = keys.map((k) => Number(k.slice(prefix.length))).sort((a, b) => a - b);
    for (let i = 0; i < indexes.length; i += 1) {
      if (indexes[i] !== i) return `媒体槽位不连续：${prefix}`;
    }
  }

  if (!media.prompt) return '265 没有接提示词';
  if (!media.clip || !media.vae || !media.audio_vae) return '265 缺少模型输入';

  const mp = Number(graph['252']?.inputs?.megapixels);
  if (!Number.isFinite(mp) || mp > LIMITS.megapixels[1]) return 'megapixels 超过 1.0';
  if (graph['252']?.inputs?.multiple !== 32) return 'multiple 必须是 32';

  const duration = Number(graph['259']?.inputs?.value);
  if (!(duration >= LIMITS.duration[0] && duration <= LIMITS.duration[1])) return '时长超出 2–12 秒';

  return null;
}

/** Result file list from a /history entry, tolerant of VHS output key changes. */
export function extractVideoOutputs(historyEntry) {
  const out = historyEntry?.outputs ?? {};
  for (const nodeOutput of Object.values(out)) {
    for (const key of ['gifs', 'videos', 'images']) {
      const list = nodeOutput?.[key];
      if (Array.isArray(list) && list.length) {
        return list.filter((f) => typeof f?.filename === 'string');
      }
    }
  }
  return [];
}
