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

/**
 * @returns {{prompt: object, params: object}}
 */
export function buildImagePrompt(template, {
  prompt = '',
  negative = '',
  width,
  height,
  seed,
  steps,
  cfg,
  sampler,
  scheduler,
  shift,
  prefix,
  unetName,
  clipName,
  vaeName,
  loraName,
  loraStrength
} = {}) {
  if (!template || typeof template !== 'object') throw new Error('生图工作流模板为空');
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('生图提示词为空');

  const graph = clone(template);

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

  const { node: samplingNode } = requireNode(graph, 'ModelSamplingAuraFlow');
  samplingNode.inputs.shift = clamp(shift, 0.1, 20, Number(samplingNode.inputs.shift) || 3.1);

  const encoders = Object.entries(graph)
    .filter(([, node]) => node?.class_type === 'CLIPTextEncode')
    .map(([id]) => id);
  if (encoders.length < 2) throw new Error('生图工作流需要正负两个 CLIPTextEncode 节点');
  const positiveId = encoders.find((id) => String(graph[id].inputs.text) === POSITIVE_HINT) ?? encoders[0];
  const negativeId = encoders.find((id) => id !== positiveId) ?? encoders[1];
  graph[positiveId].inputs.text = text;
  graph[negativeId].inputs.text = String(negative ?? '').slice(0, 2000);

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
    prompt: graph,
    params: {
      width: finalWidth,
      height: finalHeight,
      steps: finalSteps,
      cfg: finalCfg,
      seed: finalSeed,
      shift: samplingNode.inputs.shift,
      clipId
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
