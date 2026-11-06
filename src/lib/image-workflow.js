// Patches the stored Qwen-Image API graph for one asset image.
//
// The template is plain ComfyUI API format, so nodes are addressed by their
// originals ids (the same ids the export produced). Every knob the platform
// exposes is looked up by class_type rather than by id: re-exporting the
// workflow from ComfyUI renumbers ids, and validation should not depend on
// whichever order the UI happened to save.

const POSITIVE_HINT = 'positive prompt placeholder';
const clamp = (value, lo, hi, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};

const clone = (value) => JSON.parse(JSON.stringify(value));

function findNode(graph, classType) {
  for (const [id, node] of Object.entries(graph)) {
    if (node?.class_type === classType) return { id, node };
  }
  return null;
}

function requireNode(graph, classType) {
  const found = findNode(graph, classType);
  if (!found) throw new Error(`生图工作流缺少 ${classType} 节点，请重新导出 workflows 里的 JSON`);
  return found;
}

/** Remove a node and point every consumer of its first output at `replacement`. */
function bypassNode(graph, nodeId, replacement) {
  delete graph[nodeId];
  for (const node of Object.values(graph)) {
    if (!node?.inputs) continue;
    for (const [key, value] of Object.entries(node.inputs)) {
      if (!Array.isArray(value) || value.length !== 2) continue;
      if (String(value[0]) === String(nodeId)) node.inputs[key] = [...replacement];
    }
  }
}

const round16 = (value) => Math.round(value / 16) * 16;

/** Apply the model/VAE/LoRA knobs shared by text-to-image and edit graphs. */
function patchLoaders(graph, { unetName, clipName, vaeName, loraName, loraStrength } = {}) {
  const { id: unetId, node: unetNode } = requireNode(graph, 'UNETLoader');
  if (unetName) unetNode.inputs.unet_name = unetName;

  const { id: clipId, node: clipNode } = requireNode(graph, 'CLIPLoader');
  if (clipName) clipNode.inputs.clip_name = clipName;

  const { node: vaeNode } = requireNode(graph, 'VAELoader');
  if (vaeName) vaeNode.inputs.vae_name = vaeName;

  // An empty loraName means "the checkpoint is not distilled": drop the node so
  // the graph still runs when Lightning is not downloaded.
  const lora = findNode(graph, 'LoraLoaderModelOnly');
  if (lora) {
    if (loraName === null || loraName === '') {
      bypassNode(graph, lora.id, [unetId, 0]);
    } else {
      if (loraName) lora.node.inputs.lora_name = loraName;
      lora.node.inputs.strength_model = clamp(loraStrength, 0, 2, Number(lora.node.inputs.strength_model) || 1);
    }
  }

  return { unetId, clipId };
}

/** Apply size, seed and sampler knobs shared by both graph kinds. */
function patchSampler(graph, {
  width,
  height,
  seed,
  steps,
  cfg,
  sampler,
  scheduler,
  shift,
  prefix
} = {}) {
  const { node: samplingNode } = requireNode(graph, 'ModelSamplingAuraFlow');
  samplingNode.inputs.shift = clamp(shift, 0.1, 20, Number(samplingNode.inputs.shift) || 3.1);

  const { node: latentNode } = requireNode(graph, 'EmptySD3LatentImage');
  const finalWidth = round16(clamp(width, 256, 2048, Number(latentNode.inputs.width) || 1056));
  const finalHeight = round16(clamp(height, 256, 2048, Number(latentNode.inputs.height) || 1584));
  latentNode.inputs.width = finalWidth;
  latentNode.inputs.height = finalHeight;
  latentNode.inputs.batch_size = 1;

  const { node: samplerNode } = requireNode(graph, 'KSampler');
  const finalSteps = Math.round(clamp(steps, 1, 80, Number(samplerNode.inputs.steps) || 4));
  const finalCfg = clamp(cfg, 0, 20, Number(samplerNode.inputs.cfg) || 1);
  const finalSeed = Number.isFinite(Number(seed))
    ? Math.floor(clamp(seed, 0, 2 ** 48, 0))
    : Math.floor(Math.random() * 2 ** 48);
  samplerNode.inputs.seed = finalSeed;
  samplerNode.inputs.steps = finalSteps;
  samplerNode.inputs.cfg = finalCfg;
  if (sampler) samplerNode.inputs.sampler_name = String(sampler);
  if (scheduler) samplerNode.inputs.scheduler = String(scheduler);

  const { node: saveNode } = requireNode(graph, 'SaveImage');
  if (prefix) saveNode.inputs.filename_prefix = String(prefix);

  return {
    width: finalWidth,
    height: finalHeight,
    steps: finalSteps,
    cfg: finalCfg,
    seed: finalSeed,
    shift: samplingNode.inputs.shift
  };
}

/**
 * @returns {{prompt: object, params: object}}
 */
export function buildImagePrompt(template, {
  prompt = '',
  negative = '',
  ...rest
} = {}) {
  if (!template || typeof template !== 'object') throw new Error('生图工作流模板为空');
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('生图提示词为空');

  const graph = clone(template);
  const { clipId } = patchLoaders(graph, rest);

  const encoders = Object.entries(graph)
    .filter(([, node]) => node?.class_type === 'CLIPTextEncode')
    .map(([id]) => id);
  if (encoders.length < 2) throw new Error('生图工作流需要正负两个 CLIPTextEncode 节点');
  const positiveId = encoders.find((id) => String(graph[id].inputs.text) === POSITIVE_HINT) ?? encoders[0];
  const negativeId = encoders.find((id) => id !== positiveId) ?? encoders[1];
  graph[positiveId].inputs.text = text;
  graph[negativeId].inputs.text = String(negative ?? '').slice(0, 2000);

  const params = patchSampler(graph, { ...rest, shift: rest.shift });
  return {
    prompt: graph,
    params: {
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfg: params.cfg,
      seed: params.seed,
      shift: params.shift,
      clipId
    }
  };
}

// Qwen-Image-Edit takes the reference image through the text encoder (which
// packs its latents into the conditioning), not through an img2img latent. The
// empty latent only fixes the output size, so the six-view sheet keeps the same
// dimensions as a text-generated one.
function attachReferences(graph, names, positiveId, negativeId) {
  const base = Object.entries(graph).find(([, node]) => node?.class_type === 'LoadImage');
  if (!base) throw new Error('生图编辑工作流缺少 LoadImage 节点，请重新导出 workflows 里的 JSON');
  const [baseId, baseNode] = base;

  names.forEach((name, index) => {
    const id = index === 0 ? baseId : `${baseId}-ref${index + 1}`;
    if (index > 0) graph[id] = clone(baseNode);
    graph[id].inputs.image = name;
    for (const encoderId of [positiveId, negativeId]) {
      graph[encoderId].inputs[`image${index + 1}`] = [id, 0];
    }
  });

  // Drop image2/image3 wiring the template may carry beyond the references we
  // actually uploaded; ComfyUI treats a link to a missing node as invalid.
  for (const encoderId of [positiveId, negativeId]) {
    for (let slot = names.length + 1; slot <= 3; slot += 1) {
      delete graph[encoderId].inputs[`image${slot}`];
    }
  }
}

/**
 * Patch the reference-image (Qwen-Image-Edit) graph. `referenceNames` are the
 * filenames ComfyUI returned from /upload/image, in reference order.
 *
 * @returns {{prompt: object, params: object}}
 */
export function buildEditPrompt(template, {
  prompt = '',
  negative = '',
  referenceNames = [],
  ...rest
} = {}) {
  if (!template || typeof template !== 'object') throw new Error('生图编辑工作流模板为空');
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('生图提示词为空');
  const references = [...new Set((Array.isArray(referenceNames) ? referenceNames : [])
    .map((name) => String(name ?? '').trim())
    .filter(Boolean))];
  if (!references.length) throw new Error('参考图生图缺少参考图');
  if (references.length > 3) throw new Error('参考图最多 3 张');

  const graph = clone(template);
  patchLoaders(graph, rest);

  const encoders = Object.entries(graph)
    .filter(([, node]) => node?.class_type === 'TextEncodeQwenImageEditPlus')
    .map(([id]) => id);
  if (encoders.length < 2) {
    throw new Error('生图编辑工作流需要正负两个 TextEncodeQwenImageEditPlus 节点');
  }
  const positiveId = encoders.find((id) => String(graph[id].inputs.prompt) === POSITIVE_HINT)
    ?? encoders[0];
  const negativeId = encoders.find((id) => id !== positiveId) ?? encoders[1];
  graph[positiveId].inputs.prompt = text;
  graph[negativeId].inputs.prompt = String(negative ?? '').slice(0, 2000);

  attachReferences(graph, references, positiveId, negativeId);

  const params = patchSampler(graph, rest);
  return {
    prompt: graph,
    params: {
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfg: params.cfg,
      seed: params.seed,
      shift: params.shift,
      mode: 'edit',
      referenceCount: references.length
    }
  };
}

/** Pull the first PNG out of a /history entry. */
export function extractImageOutputs(entry) {
  const outputs = entry?.outputs ?? {};
  for (const node of Object.values(outputs)) {
    const images = Array.isArray(node?.images) ? node.images : [];
    if (images.length) return images;
  }
  return [];
}
