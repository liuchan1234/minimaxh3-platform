// End-to-end smoke test for the short-drama pipeline.
//
// Needs a running platform, mock ComfyUI and mock DeepSeek:
//
//   npm run mock                     # terminal 1
//   npm run mock-llm                 # terminal 2
//   APP_PASSWORD=test1234 SESSION_SECRET=devsecret \
//   COMFY_URL=http://127.0.0.1:8188 DATA_DIR=./.tmp-data PORT=3100 \
//   DEEPSEEK_API_KEY=dummy DEEPSEEK_BASE_URL=http://127.0.0.1:8199 \
//   npm start                        # terminal 3
//   BASE_URL=http://127.0.0.1:3100 PASSWORD=test1234 node scripts/drama-smoke.mjs
//
// ffmpeg/ffprobe must be on PATH (or FFMPEG_BIN/FFPROBE_BIN set) for the
// generation and assembly half of the test. Without them the script still
// checks character CRUD, storyboard parsing and validation.

const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '');
const PASSWORD = process.env.PASSWORD ?? 'test1234';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let cookie = '';
let failures = 0;

function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures += 1;
}

async function call(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), ...(cookie ? { cookie } : {}) }
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length) cookie = setCookie.map((part) => part.split(';')[0]).join('; ');
  return res;
}

const json = async (path, options) => {
  const res = await call(path, options);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- auth

const badLogin = await json('/api/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: 'wrong-password' })
});
check('错误密码返回 401', badLogin.status === 401, `status=${badLogin.status}`);

const login = await json('/api/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: PASSWORD })
});
check('正确密码可以登录', login.status === 200, `status=${login.status}`);
if (!cookie) {
  console.error('没有拿到会话 cookie，后续测试跳过');
  process.exit(1);
}

const config = await json('/api/config');
check('能力上报可读', config.status === 200 && Boolean(config.data.drama), JSON.stringify(config.data.drama ?? {}).slice(0, 160));
const capabilities = config.data.drama ?? {};
check('自动拆镜已启用（mock DeepSeek）', capabilities.llm === true, `llm=${capabilities.llm}`);
check('节奏三档已下发', Array.isArray(capabilities.pacings) && capabilities.pacings.length === 3
  && capabilities.defaultPacing === '标准',
  JSON.stringify((capabilities.pacings ?? []).map((item) => item.key)));
check('单集默认上限 120 秒', capabilities.maxProjectSeconds === 120, `${capabilities.maxProjectSeconds}`);

// ---------------------------------------------------------------- character

const name = `冒烟角色${Date.now()}`;
const created = await json('/api/characters', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name, description: '黑色短发，深色风衣，神情疲惫', voice: '低沉，语速偏慢' })
});
const character = created.data.character;
check('创建角色', created.status === 201 && Boolean(character?.id), JSON.stringify(created.data).slice(0, 120));
if (!character) {
  console.error('角色没有创建成功，后续测试跳过');
  process.exit(1);
}

const images = new FormData();
images.append('files', new Blob([PNG_1X1], { type: 'image/png' }), 'one.png');
images.append('files', new Blob([PNG_1X1], { type: 'image/png' }), 'two.png');
const uploaded = await json(`/api/characters/${character.id}/images`, { method: 'POST', body: images });
check('上传两张定妆图', uploaded.status === 201 && uploaded.data.character?.images?.length === 2,
  `status=${uploaded.status} images=${uploaded.data.character?.images?.length}`);

const badImage = new FormData();
badImage.append('files', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'evil.png');
const rejected = await json(`/api/characters/${character.id}/images`, { method: 'POST', body: badImage });
check('伪造图片被拒绝', rejected.status === 400, `status=${rejected.status}`);

const preview = await call(uploaded.data.character?.images?.[0]?.url ?? '/api/characters/nope/images/nope');
check('定妆图可读取', preview.status === 200, `status=${preview.status}`);

// ---------------------------------------------------------------- character looks
//
// One identity can own several costumes. Each look has its own image count,
// approval and prompt; shots select the look they need. The mock LLM answers a
// transmigration story with a second "古装官服" look on the lead.

const jsonHeaders = { 'Content-Type': 'application/json' };
const lookName = `造型角色${Date.now()}`;
const lookLabel = '古装官服';
const lookStory = `${lookName}原本是现代公司的职员，一场意外后穿越到仙界人事局三处。
${lookName}：这份仙籍，我今晚必须核完。
同事：你先把官服换上再说。`;
const looksCreated = await json('/api/characters', {
  method: 'POST',
  headers: jsonHeaders,
  body: JSON.stringify({
    name: lookName,
    description: '现代职场女性，白衬衫黑西裤，齐肩短发',
    imagePrompt: '同一张脸，2×3六视图定妆板，白衬衫黑西裤，纯白背景',
    variants: [{
      label: lookLabel,
      description: '仙界三处青灰色官服，束发，淡妆',
      imagePrompt: '同一张脸，2×3六视图定妆板，青灰色官服，束发，纯白背景'
    }]
  })
});
const lookCharacter = looksCreated.data.character;
check('创建带造型的角色',
  looksCreated.status === 201 && lookCharacter?.variants?.length === 2
  && lookCharacter.variants[0]?.id === 'default'
  && lookCharacter.variants[1]?.label === lookLabel,
  `status=${looksCreated.status} looks=${(lookCharacter?.variants ?? []).map((item) => item.label || '默认').join('/')}`);
if (!lookCharacter) {
  console.error('带造型的角色没有创建成功，后续造型测试跳过');
  process.exit(1);
}
const lookVariant = lookCharacter.variants.find((item) => item.label === lookLabel);

const duplicatedLook = await json(`/api/characters/${lookCharacter.id}`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({
    variants: [
      { id: 'default', label: '' },
      { id: lookVariant.id, label: lookLabel },
      { label: lookLabel }
    ]
  })
});
check('重复造型标签被拒绝', duplicatedLook.status === 409,
  `status=${duplicatedLook.status} error=${duplicatedLook.data.error ?? ''}`);

const lookImages = new FormData();
lookImages.append('variantId', lookVariant.id);
lookImages.append('files', new Blob([PNG_1X1], { type: 'image/png' }), 'look.png');
const lookUploaded = await json(`/api/characters/${lookCharacter.id}/images`, {
  method: 'POST',
  body: lookImages
});
const lookImagesAfter = lookUploaded.data.character?.images ?? [];
check('按造型上传图片且互不串组',
  lookUploaded.status === 201
  && lookImagesAfter.filter((image) => image.variantId === lookVariant.id).length === 1
  && lookImagesAfter.filter((image) => (image.variantId ?? 'default') === 'default').length === 0,
  `status=${lookUploaded.status} images=${lookImagesAfter.map((image) => image.variantId ?? 'default').join(',')}`);

const lookProjectRes = await json('/api/drama/projects', {
  method: 'POST',
  headers: jsonHeaders,
  body: JSON.stringify({
    story: lookStory,
    characterIds: [lookCharacter.id],
    mode: 'manual',
    pacing: '标准',
    imageSizes: { character: { width: 1536, height: 864 } },
    params: { aspect_ratio: '9:16 (Portrait)', megapixels: 0.3, steps: 8 }
  })
});
const lookProject = lookProjectRes.data;
const identityKey = `character:${lookName.toLowerCase()}`;
const lookSubject = (lookProject.assetPlan?.subjects ?? []).find((subject) => subject.key === identityKey);
check('两世分镜给角色拆出两套造型',
  lookProjectRes.status === 201
  && lookSubject?.variants?.length === 2
  && lookSubject.variants.some((look) => look.variantLabel === lookLabel),
  `status=${lookProjectRes.status} looks=${(lookSubject?.variants ?? []).map((look) => look.variantLabel || '默认').join('/')}`);
const firstShotLook = lookProject.shots?.[0]?.characterVariants?.[identityKey];
const secondShotLook = lookProject.shots?.[1]?.characterVariants?.[identityKey];
check('镜头各自声明造型（古装 / 默认）',
  lookProject.shots?.length >= 2
  && firstShotLook === lookLabel
  && secondShotLook === undefined,
  `shot1=${firstShotLook ?? '默认'} shot2=${secondShotLook ?? '默认'}`);

// Per-kind asset sizes travel with the project and are normalized on the way in.
const sizeCreated = lookProject.imageSizes ?? {};
check('创建项目时保存素材图比例',
  lookProjectRes.status === 201
  && sizeCreated.character?.width === 1536 && sizeCreated.character?.height === 864
  && sizeCreated.scene === null && sizeCreated.prop === null,
  JSON.stringify(sizeCreated));

const sizePatched = await json(`/api/drama/projects/${lookProject.id}`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({ imageSizes: { scene: { width: 2040, height: 250 } } })
});
const sizePatchedNow = sizePatched.data.imageSizes ?? {};
check('素材图比例按类型合并并夹取对齐',
  sizePatched.status === 200
  && sizePatchedNow.scene?.width === 2048 && sizePatchedNow.scene?.height === 256
  && sizePatchedNow.character?.width === 1536 && sizePatchedNow.character?.height === 864
  && sizePatchedNow.prop === null,
  JSON.stringify(sizePatchedNow));

const sizeReset = await json(`/api/drama/projects/${lookProject.id}`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({ imageSizes: { scene: null } })
});
check('单个类型可以恢复默认',
  sizeReset.status === 200 && sizeReset.data.imageSizes?.scene === null
  && sizeReset.data.imageSizes?.character?.width === 1536,
  JSON.stringify(sizeReset.data.imageSizes ?? {}));

const sizeInvalid = await json(`/api/drama/projects/${lookProject.id}`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({ imageSizes: { character: { width: 'wide', height: 864 } } })
});
check('非法素材图比例被拒绝', sizeInvalid.status === 400,
  `status=${sizeInvalid.status} error=${sizeInvalid.data.error ?? ''}`);

const planLook = lookSubject?.variants?.find((look) => look.variantLabel === lookLabel);
const lookImage = planLook?.images?.[0];
if (lookImage) {
  const adopted = await json(`/api/drama/projects/${lookProject.id}/asset-plan`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      subjectKey: identityKey,
      approvedImageId: lookImage.id,
      variantId: lookLabel
    })
  });
  const adoptedLook = (adopted.data.assetPlan?.subjects ?? [])
    .find((subject) => subject.key === identityKey)
    ?.variants?.find((look) => look.variantLabel === lookLabel);
  const defaultLook = (adopted.data.assetPlan?.subjects ?? [])
    .find((subject) => subject.key === identityKey)
    ?.variants?.find((look) => look.variantId === 'default');
  check('采用图只落在指定造型',
    adopted.status === 200 && adoptedLook?.approved === true && defaultLook?.approved !== true,
    `status=${adopted.status} look=${adoptedLook?.approved} default=${defaultLook?.approved}`);

  const refPinned = await json(`/api/drama/projects/${lookProject.id}/asset-plan`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      subjectKey: identityKey,
      referenceImageId: lookImage.id,
      variantId: lookLabel
    })
  });
  const refLook = (refPinned.data.assetPlan?.subjects ?? [])
    .find((subject) => subject.key === identityKey)
    ?.variants?.find((look) => look.variantLabel === lookLabel);
  check('造型参考图可固定为该角色的一张图',
    refPinned.status === 200
    && refLook?.referenceMode === 'manual'
    && refLook?.referenceEffectiveImageId === lookImage.id,
    `status=${refPinned.status} mode=${refLook?.referenceMode} ref=${refLook?.referenceEffectiveImageId}`);

  const refOff = await json(`/api/drama/projects/${lookProject.id}/asset-plan`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ subjectKey: identityKey, referenceImageId: 'none', variantId: lookLabel })
  });
  const refOffLook = (refOff.data.assetPlan?.subjects ?? [])
    .find((subject) => subject.key === identityKey)
    ?.variants?.find((look) => look.variantLabel === lookLabel);
  check('参考图可以关闭，回退文生图',
    refOff.status === 200
    && refOffLook?.referenceMode === 'disabled'
    && refOffLook?.imagePromptMode === 'text',
    `status=${refOff.status} mode=${refOffLook?.referenceMode} prompt=${refOffLook?.imagePromptMode}`);
} else {
  console.log('SKIP  造型图没有进入项目计划，跳过造型采用检查');
}

const overrideText = '青灰官服，束发玉冠，腰佩三处玉牌，同一张脸';
const overrideRes = await json(`/api/drama/projects/${lookProject.id}/asset-plan`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({ subjectKey: identityKey, promptOverride: overrideText, variantId: lookLabel })
});
const promptLook = (overrideRes.data.assetPlan?.subjects ?? [])
  .find((subject) => subject.key === identityKey)
  ?.variants?.find((look) => look.variantLabel === lookLabel);
const promptDefault = (overrideRes.data.assetPlan?.subjects ?? [])
  .find((subject) => subject.key === identityKey)
  ?.variants?.find((look) => look.variantId === 'default');
check('自定义生图提示词只写进指定造型',
  overrideRes.status === 200
  && promptLook?.imagePromptCustom === true
  && promptLook?.imagePromptFinal?.includes(overrideText)
  && promptDefault?.imagePromptCustom !== true,
  `status=${overrideRes.status} look=${promptLook?.imagePromptCustom} default=${promptDefault?.imagePromptCustom}`);

const reanalyzed = await json(`/api/drama/projects/${lookProject.id}/reanalyze`, {
  method: 'POST',
  headers: jsonHeaders,
  body: '{}'
});
const reSubject = (reanalyzed.data.assetPlan?.subjects ?? []).find((subject) => subject.key === identityKey);
const reLook = reSubject?.variants?.find((look) => look.variantLabel === lookLabel);
const reDefault = reSubject?.variants?.find((look) => look.variantId === 'default');
check('重新分析保留造型级提示词、参考图与镜头选择',
  reanalyzed.status === 200
  && reLook?.imagePromptCustom === true
  && reLook?.imagePromptFinal?.includes(overrideText)
  && reLook?.referenceMode === 'disabled'
  && reDefault?.imagePromptCustom !== true
  && reanalyzed.data.shots?.[0]?.characterVariants?.[identityKey] === lookLabel,
  `status=${reanalyzed.status} prompt=${reLook?.imagePromptCustom} ref=${reLook?.referenceMode} shot=${reanalyzed.data.shots?.[0]?.characterVariants?.[identityKey] ?? '默认'}`);

// A costume added to the library after the storyboard was confirmed must show
// up in the running project without re-analysis (which is already blocked).
const lateLabel = '夜行便装';
const lateVariant = await json(`/api/characters/${lookCharacter.id}`, {
  method: 'PATCH',
  headers: jsonHeaders,
  body: JSON.stringify({
    variants: [
      {
        id: 'default',
        label: '',
        description: '现代职场女性，白衬衫黑西裤，齐肩短发',
        imagePrompt: '同一张脸，2×3六视图定妆板，白衬衫黑西裤，纯白背景'
      },
      {
        id: lookVariant.id,
        label: lookLabel,
        description: '仙界三处青灰色官服，束发，淡妆',
        imagePrompt: '同一张脸，2×3六视图定妆板，青灰色官服，束发，纯白背景'
      },
      {
        label: lateLabel,
        description: '深色夜行便装，束发，无配饰',
        imagePrompt: '同一张脸，2×3六视图定妆板，深色夜行便装，纯白背景'
      }
    ]
  })
});
const lateLook = lateVariant.data.character?.variants?.find((look) => look.label === lateLabel);
check('给已有角色追加造型',
  lateVariant.status === 200 && Boolean(lateLook?.id),
  `status=${lateVariant.status} looks=${(lateVariant.data.character?.variants ?? []).map((look) => look.label || '默认').join('/')}`);

const lateView = await json(`/api/drama/projects/${lookProject.id}`);
const lateSubject = (lateView.data.assetPlan?.subjects ?? []).find((subject) => subject.key === identityKey);
const lateRow = lateSubject?.variants?.find((look) => look.variantLabel === lateLabel);
check('已有项目自动同步新造型，未使用不拦截',
  lateView.status === 200
  && lateSubject?.variants?.length === 3
  && lateRow?.libraryVariantId === lateLook?.id
  && lateRow?.used === false
  && !(lateView.data.assetPlan?.missing ?? []).some((row) => row.variantLabel === lateLabel)
  && !(lateView.data.assetPlan?.unapproved ?? []).some((row) => row.variantLabel === lateLabel),
  `status=${lateView.status} looks=${lateSubject?.variants?.length} used=${lateRow?.used} missing=${lateRow?.hasImage}`);

const lookProjectRemoved = await json(`/api/drama/projects/${lookProject.id}`, { method: 'DELETE' });
check('删除造型测试项目', lookProjectRemoved.status === 200, `status=${lookProjectRemoved.status}`);

// ---------------------------------------------------------------- project

const story = `雨夜，急诊科医生苏晚在走廊尽头拦住病人家属。对方转身要走，她伸手挡住电梯门。
苏晚：病人还在里面，你现在不能走。
家属：你们到底瞒了我什么？
走廊的灯管闪了一下，雨声更急了。`;
const projectRes = await json('/api/drama/projects', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    story,
    characterIds: [character.id],
    mode: 'auto',
    pacing: '舒缓',
    params: { aspect_ratio: '9:16 (Portrait)', megapixels: 0.3, steps: 8 }
  })
});
const project = projectRes.data;
check('创建项目并拆镜', projectRes.status === 201 && project.shots?.length >= 2,
  `status=${projectRes.status} shots=${project.shots?.length}`);
check('保存节奏与 AI 估算', project.pacing === '舒缓' && project.estimatedSeconds > 0,
  `pacing=${project.pacing} estimated=${project.estimatedSeconds}`);
if (!project?.id) {
  console.error('项目没有创建成功，后续测试跳过');
  process.exit(1);
}
check('分镜带角色快照',
  project.characters?.find((item) => item.id === character.id)?.images?.length === 2);
check('总时长不超过上限', project.totalDuration <= (capabilities.maxProjectSeconds ?? 120),
  `${project.totalDuration}s`);
check('AI 估算与实际总时长一致（mock）', project.estimatedSeconds === project.totalDuration,
  `estimated=${project.estimatedSeconds}s total=${project.totalDuration}s`);
const listed = await json('/api/drama/projects');
const listedProject = (listed.data.projects ?? []).find((item) => item.id === project.id);
check('列表摘要带节奏与估算',
  listedProject?.pacing === '舒缓' && listedProject?.estimatedSeconds > 0,
  `pacing=${listedProject?.pacing} estimated=${listedProject?.estimatedSeconds}`);

// Edit: keep the timing minimal for the mock and append one manual shot.
const shots = project.shots.map((shot, index) => ({
  id: shot.id,
  prompt: index === 0 ? '雨夜医院走廊，冷白灯管闪烁，人物快步走来，中景跟拍。' : shot.prompt,
  duration: 2,
  characterIds: [character.id],
  dialogue: shot.dialogue,
  sound: shot.sound,
  seed: 123456 + index
}));
shots.push({
  prompt: '电梯门缓缓合上，走廊尽头只剩红色指示灯，空镜，缓慢推近。',
  duration: 2,
  characterIds: [character.id],
  dialogue: '',
  sound: '雨声、电梯提示音',
  seed: 999
});
const patched = await json(`/api/drama/projects/${project.id}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: '雨夜急诊（冒烟）', shots })
});
check('编辑镜头、新增镜头', patched.status === 200 && patched.data.shots?.length === shots.length,
  `status=${patched.status} shots=${patched.data.shots?.length}`);
check('编辑后总时长正确', patched.data.totalDuration === 6, `${patched.data.totalDuration}s`);

const badEdit = await json(`/api/drama/projects/${project.id}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ shots: [{ ...shots[0], prompt: '   ' }] })
});
check('空画面描述被拒绝', badEdit.status === 400, `status=${badEdit.status}`);

const referenced = await json(`/api/characters/${character.id}`, { method: 'DELETE' });
check('被项目引用的角色不能删除', referenced.status === 409, `status=${referenced.status}`);

// ---------------------------------------------------------------- manual workbench

const headers = { 'Content-Type': 'application/json' };
const manualRes = await json('/api/drama/projects', {
  method: 'POST',
  headers,
  body: JSON.stringify({
    story,
    characterIds: [character.id],
    mode: 'manual',
    pacing: '紧凑',
    params: { aspect_ratio: '9:16 (Portrait)', megapixels: 0.3, steps: 8 }
  })
});
const manual = manualRes.data;
check('手动项目停在分镜阶段', manualRes.status === 201 && manual.mode === 'manual' && manual.stage === 'storyboard',
  `status=${manualRes.status} mode=${manual.mode} stage=${manual.stage}`);
check('手动项目保存节奏', manual.pacing === '紧凑' && manual.estimatedSeconds > 0,
  `pacing=${manual.pacing} estimated=${manual.estimatedSeconds}`);
check('资产清单包含已选角色且有图',
  manual.assetPlan?.subjects?.some((subject) => subject.kind === 'character' && subject.hasImage),
  JSON.stringify(manual.assetPlan?.summary ?? {}));

const toAssets = await json(`/api/drama/projects/${manual.id}/confirm`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ stage: 'assets' })
});
check('确认分镜 → 资产', toAssets.status === 200 && toAssets.data.stage === 'assets',
  `status=${toAssets.status} stage=${toAssets.data.stage}`);

// New flow: every character the storyboard mentions is auto-created in the
// library, and every used character must be 采用 before prompts. Whether an
// auto-created one already has a still depends on earlier smoke runs, so only
// the binding and the gate are asserted here.
const usedChars = (toAssets.data.assetPlan?.subjects ?? [])
  .filter((subject) => subject.kind === 'character' && subject.used);
check('故事里的角色都在资产库里有记录', usedChars.length >= 2
  && usedChars.every((subject) => subject.libraryId !== null),
  JSON.stringify(usedChars.map((subject) => [subject.name, subject.hasImage])));

// Ordering gate: scenes/props may not start while a used character still lacks
// a still or an accepted one. Needs a live image generator; skipped otherwise.
if (capabilities.imageGen) {
  const waiting = usedChars.filter((subject) => (
    !subject.hasImage || (subject.approvalRequired && !subject.approved)
  ));
  const outsider = (toAssets.data.assetPlan?.subjects ?? [])
    .find((subject) => subject.kind !== 'character');
  if (waiting.length && outsider) {
    const gate = await json(`/api/drama/projects/${manual.id}/asset-images`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectKeys: [outsider.key] })
    });
    check(`角色定妆图未核验时不生成${outsider.kind === 'scene' ? '场景' : '道具'}`,
      gate.status === 400, `status=${gate.status} ${gate.data.error ?? ''}`.trim());
  }
}

const blocked = await json(`/api/drama/projects/${manual.id}/prompts`, {
  method: 'POST',
  headers,
  body: '{}'
});
check('没采用定妆图时生成提示词被拦下', blocked.status === 400 && /没有采用定妆图/.test(blocked.data.error ?? ''),
  `status=${blocked.status} error=${blocked.data.error ?? ''}`);

// Fill the auto-created character's still through the normal upload endpoint.
for (const subject of usedChars.filter((item) => !item.hasImage)) {
  const form = new FormData();
  form.append('files', new Blob([PNG_1X1], { type: 'image/png' }), 'still.png');
  const filled = await json(`/api/characters/${subject.libraryId}/images`, { method: 'POST', body: form });
  check(`给自动建的角色「${subject.name}」补定妆图`, filled.status === 201,
    `status=${filled.status} images=${filled.data.character?.images?.length}`);
}

const beforeApprove = await json(`/api/drama/projects/${manual.id}`);
const pending = beforeApprove.data.assetPlan?.unapproved ?? [];
check('补图后仍有角色待采用', pending.length >= 1, `unapproved=${pending.length}`);

for (const subject of pending) {
  const image = (beforeApprove.data.assetPlan.subjects ?? [])
    .find((item) => item.key === subject.key)?.images?.[0];
  const adopted = await json(`/api/drama/projects/${manual.id}/asset-plan`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ subjectKey: subject.key, approvedImageId: image?.id })
  });
  const approvedSubject = (adopted.data.assetPlan?.subjects ?? [])
    .find((item) => item.key === subject.key);
  check(`采用「${subject.name}」的定妆图`, adopted.status === 200 && approvedSubject?.approved === true,
    `status=${adopted.status} approved=${approvedSubject?.approved}`);
}

const accepted = await json(`/api/drama/projects/${manual.id}`);
check('全部采用后不再有待采用角色', (accepted.data.assetPlan?.unapproved ?? []).length === 0,
  `unapproved=${(accepted.data.assetPlan?.unapproved ?? []).length}`);

const prompted = await json(`/api/drama/projects/${manual.id}/prompts`, {
  method: 'POST',
  headers,
  body: '{}'
});
const promptedShots = prompted.data.shots ?? [];
check('生成每镜最终提示词',
  prompted.status === 200 && promptedShots.length > 0
  && promptedShots.every((shot) => /^=== SPEC ===/.test(shot.promptFinal)
    && /=== HARD CONSTRAINTS ===/.test(shot.promptFinal)
    && /除了角色台词外，不许有中文$/.test(shot.promptFinal)
    && /<Subject 1>/.test(shot.promptFinal) && /<Picture 1>/.test(shot.promptFinal)),
  `status=${prompted.status} shots=${promptedShots.length}`);
check('参考图编号与资产对应',
  promptedShots.every((shot) => shot.references?.every((ref) => ref.pictureStart >= 1 && ref.pictureEnd >= ref.pictureStart)));

const manualEdited = await json(`/api/drama/projects/${manual.id}`, {
  method: 'PATCH',
  headers,
  body: JSON.stringify({
    shots: promptedShots.map((shot) => ({
      id: shot.id,
      prompt: shot.prompt,
      duration: shot.duration,
      characterIds: shot.characterIds,
      subjectKeys: shot.subjectKeys,
      speakerId: shot.speakerId,
      framing: shot.framing,
      angle: shot.angle,
      dialogue: shot.dialogue,
      sound: shot.sound,
      seed: shot.seed,
      promptFinal: `${shot.promptFinal}\n（人工补充：保持冷色调）`
    }))
  })
});
check('提示词记录可手改并标记来源',
  manualEdited.status === 200 && manualEdited.data.shots.every((shot) => shot.promptSource === 'edited'),
  `status=${manualEdited.status} sources=${(manualEdited.data.shots ?? []).map((shot) => shot.promptSource).join(',')}`);

// The external stage loads one shot into the single-shot workbench. It must
// hand back the saved prompt, ordered media and the shot's own duration.
const loadShot = manualEdited.data.shots[0];
const prefill = await json(`/api/drama/projects/${manual.id}/shots/${loadShot.id}/prefill`);
check('单镜工作台预填提示词与图片',
  prefill.status === 200 && prefill.data.promptSource === 'stored'
  && prefill.data.prompt === loadShot.promptFinal
  && prefill.data.images.length >= 1
  && prefill.data.images.every((image) => image.picture >= 1 && /^\/api\/characters\//.test(image.url))
  && Array.isArray(prefill.data.audios)
  && prefill.data.params?.duration === loadShot.duration
  && prefill.data.params?.seed === loadShot.seed,
  `status=${prefill.status} images=${prefill.data.images?.length} audios=${prefill.data.audios?.length}`);
const afterPrefill = await json(`/api/drama/projects/${manual.id}`);
check('单镜预填是只读的',
  afterPrefill.data.stage === 'prompts' && afterPrefill.data.status === 'draft',
  `stage=${afterPrefill.data.stage} status=${afterPrefill.data.status}`);

const toExternal = await json(`/api/drama/projects/${manual.id}/confirm`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ stage: 'external' })
});
check('确认提示词 → 外部生成', toExternal.status === 200 && toExternal.data.stage === 'external',
  `status=${toExternal.status} stage=${toExternal.data.stage}`);

const manualStart = await json(`/api/drama/projects/${manual.id}/start`, { method: 'POST' });
check('手动模式拒绝自动生成', manualStart.status === 400 && /手动模式/.test(manualStart.data.error ?? ''),
  `status=${manualStart.status} error=${manualStart.data.error ?? ''}`);

// ---------------------------------------------------------------- 平台批量生成 / 单镜重做
//
// Manual projects can now film on the platform. Batch generation must not
// assemble, and a single-shot regeneration must touch only its target.

if (!capabilities.ffmpeg) {
  console.log('SKIP  没有 ffmpeg，跳过平台批量生成与单镜重做');
} else {
  const generate = await json(`/api/drama/projects/${manual.id}/generate`, {
    method: 'POST',
    headers
  });
  check('精细项目可以一次生成全部镜头',
    generate.status === 202
    && generate.data.project?.stage === 'videos'
    && generate.data.project?.status === 'queued',
    `status=${generate.status} stage=${generate.data.project?.stage} project=${generate.data.project?.status}`);

  const waitForIdle = async (initial) => {
    const deadline = Date.now() + 120_000;
    let view = initial;
    while (Date.now() < deadline) {
      if (!['queued', 'running'].includes(view?.status)) break;
      await sleep(500);
      view = (await json(`/api/drama/projects/${manual.id}`)).data;
    }
    return view;
  };

  const generatedView = await waitForIdle(generate.data.project);
  check('平台批量生成完成并进入检查视频',
    generatedView?.stage === 'videos'
    && generatedView?.status === 'draft'
    && generatedView?.shots?.every((shot) => shot.status === 'done' && shot.result?.source === 'generated')
    && generatedView?.progress?.completed === generatedView?.progress?.total
    && !generatedView?.result,
    `stage=${generatedView?.stage} project=${generatedView?.status} shots=${(generatedView?.shots ?? []).map((shot) => `${shot.status}/${shot.result?.source}`).join(',')}`);

  const targetShot = generatedView?.shots?.[0];
  const siblingShot = generatedView?.shots?.[1];
  const targetSeed = targetShot?.seed;
  const siblingResult = JSON.stringify(siblingShot?.result ?? null);

  const regenerate = await json(
    `/api/drama/projects/${manual.id}/shots/${targetShot?.id}/regenerate`,
    { method: 'POST', headers }
  );
  check('单镜重新生成入队',
    regenerate.status === 202 && regenerate.data.project?.status === 'queued',
    `status=${regenerate.status} project=${regenerate.data.project?.status} error=${regenerate.data.error ?? ''}`);

  const regeneratedView = await waitForIdle(regenerate.data.project);
  const regeneratedTarget = regeneratedView?.shots?.find((shot) => shot.id === targetShot?.id);
  const regeneratedSibling = regeneratedView?.shots?.find((shot) => shot.id === siblingShot?.id);
  check('单镜重新生成只改目标镜头',
    regeneratedView?.stage === 'videos'
    && regeneratedView?.status === 'draft'
    && regeneratedTarget?.status === 'done'
    && regeneratedTarget?.result?.source === 'generated'
    && regeneratedTarget?.seed !== targetSeed
    && JSON.stringify(regeneratedSibling?.result ?? null) === siblingResult
    && !regeneratedView?.result,
    `targetSeed=${targetSeed}->${regeneratedTarget?.seed} stage=${regeneratedView?.stage} project=${regeneratedView?.status}`);

  let cleanupOk = true;
  for (const shot of regeneratedView?.shots ?? []) {
    const removed = await json(`/api/drama/projects/${manual.id}/shots/${shot.id}/video`, {
      method: 'DELETE'
    });
    if (removed.status !== 200) cleanupOk = false;
  }
  const afterCleanup = await json(`/api/drama/projects/${manual.id}`);
  check('清理平台生成的测试视频',
    cleanupOk && afterCleanup.data.stage === 'videos'
    && afterCleanup.data.shots?.every((shot) => shot.status === 'pending'),
    `stage=${afterCleanup.data.stage} pending=${afterCleanup.data.shots?.filter((shot) => shot.status === 'pending').length}`);
}

const manualBack = await json(`/api/drama/projects/${manual.id}/confirm`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ stage: 'prompts' })
});
check('可以从外部生成返回提示词阶段', manualBack.status === 200 && manualBack.data.stage === 'prompts',
  `status=${manualBack.status} stage=${manualBack.data.stage}`);

// ---------------------------------------------------------------- 回传视频 / 合成
//
// Uploads are validated with ffprobe, so this half needs a local ffmpeg to
// generate tiny test clips as well. Skipped when the platform reports no
// ffmpeg or the local binary cannot produce one.

async function videoHarness() {
  if (!capabilities.ffmpeg) return null;
  const [{ spawnSync }, fsp, os, pathMod] = await Promise.all([
    import('node:child_process'),
    import('node:fs/promises'),
    import('node:os'),
    import('node:path')
  ]);
  const bin = process.env.FFMPEG_BIN ?? 'ffmpeg';
  const version = spawnSync(bin, ['-version'], { encoding: 'utf8' });
  if (version.status !== 0) return null;

  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'drama-smoke-'));
  const make = async (name, { width = 720, height = 1280, seconds = 4, color = 'blue' } = {}) => {
    const file = pathMod.join(dir, name);
    const res = spawnSync(bin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:d=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-r', '24',
      '-c:a', 'aac', '-shortest', file
    ], { encoding: 'utf8' });
    if (res.status !== 0) return null;
    return fsp.readFile(file);
  };
  return { make, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

const videos = await videoHarness();
if (!videos) {
  console.log('SKIP  没有可用的本地 ffmpeg，跳过视频回传与合成');
} else {
  try {
    const toExternalAgain = await json(`/api/drama/projects/${manual.id}/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stage: 'external' })
    });
    check('重新确认提示词 → 外部生成', toExternalAgain.status === 200 && toExternalAgain.data.stage === 'external',
      `status=${toExternalAgain.status} stage=${toExternalAgain.data.stage}`);

    const manualShots = toExternalAgain.data.shots ?? [];
    const clips = await Promise.all(manualShots.map((shot, index) => videos.make(`shot-${index + 1}.mp4`, {
      seconds: shot.duration, color: index ? 'purple' : 'blue'
    })));
    check('本地生成测试 mp4', clips.length === manualShots.length && clips.every(Boolean),
      `clips=${clips.filter(Boolean).length}/${manualShots.length}`);
    // Keep duration inside the ±2.8s tolerance so the aspect check is what
    // rejects this clip, not the duration check that runs first.
    const landscape = await videos.make('landscape.mp4', {
      width: 1280,
      height: 720,
      seconds: manualShots[0]?.duration ?? 4
    });
    const tooLong = await videos.make('too-long.mp4', { seconds: (manualShots[0]?.duration ?? 4) + 4 });
    const fake = Buffer.from('not really an mp4');

    const upload = (shotId, bytes, name = 'clip.mp4') => {
      const form = new FormData();
      form.append('video', new Blob([bytes], { type: 'video/mp4' }), name);
      return json(`/api/drama/projects/${manual.id}/shots/${shotId}/video`, { method: 'POST', body: form });
    };

    const early = await upload(manualShots[0].id, clips[0]);
    check('外部生成阶段不能上传视频',
      early.status === 409 && /上传视频/.test(early.data.error ?? ''),
      `status=${early.status} error=${early.data.error ?? ''}`);

    const toVideos = await json(`/api/drama/projects/${manual.id}/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stage: 'videos' })
    });
    check('确认外部生成 → 回传视频', toVideos.status === 200 && toVideos.data.stage === 'videos',
      `status=${toVideos.status} stage=${toVideos.data.stage}`);

    const notVideo = await upload(manualShots[0].id, fake);
    check('伪造 mp4 被拒绝', notVideo.status === 400, `status=${notVideo.status} error=${notVideo.data.error ?? ''}`);
    const wrongAspect = await upload(manualShots[0].id, landscape);
    check('画幅不符被拒绝',
      wrongAspect.status === 400 && /画幅/.test(wrongAspect.data.error ?? ''),
      `status=${wrongAspect.status} error=${wrongAspect.data.error ?? ''}`);
    const wrongDuration = await upload(manualShots[0].id, tooLong);
    check('时长相差太多被拒绝',
      wrongDuration.status === 400 && /时长/.test(wrongDuration.data.error ?? ''),
      `status=${wrongDuration.status} error=${wrongDuration.data.error ?? ''}`);

    let lastView = toVideos.data;
    for (let index = 0; index < manualShots.length; index += 1) {
      const res = await upload(manualShots[index].id, clips[index], `shot-${index + 1}.mp4`);
      lastView = res.data;
      check(`回传第 ${index + 1} 镜视频`,
        res.status === 200 && res.data.shots?.[index]?.status === 'done'
        && res.data.shots?.[index]?.result?.source === 'upload',
        `status=${res.status} shot=${res.data.shots?.[index]?.status}`);
    }
    check('回传后进度全部完成',
      lastView.progress?.completed === manualShots.length && lastView.progress.total === manualShots.length,
      JSON.stringify(lastView.progress ?? {}));

    const clipless = await upload(manualShots[0].id, clips[0]);
    check('可以整镜替换视频', clipless.status === 200, `status=${clipless.status}`);

    const assembled = await json(`/api/drama/projects/${manual.id}/assemble`, { method: 'POST' });
    check('手动项目开始合成', assembled.status === 202, `status=${assembled.status} error=${assembled.data.error ?? ''}`);

    const deadline = Date.now() + 120_000;
    let assembledProject = lastView;
    while (Date.now() < deadline) {
      await sleep(1000);
      const res = await json(`/api/drama/projects/${manual.id}`);
      assembledProject = res.data;
      if (['done', 'failed'].includes(assembledProject.status)) break;
    }
    check('合并跑完', assembledProject.status === 'done',
      `status=${assembledProject.status} ${assembledProject.error ?? ''}`);
    check('成片时长约等于各镜之和',
      Boolean(assembledProject.result?.duration)
      && Math.abs(assembledProject.result.duration - assembledProject.totalDuration) < 2,
      `${assembledProject.result?.duration ?? 0}s / ${assembledProject.totalDuration}s`);

    const final = await call(`/api/drama/projects/${manual.id}/final/stream`);
    const finalBytes = Buffer.from(await final.arrayBuffer());
    check('合成成片可播放（mp4）',
      final.status === 200 && finalBytes.length > 0
      && finalBytes.subarray(4, 8).toString('latin1') === 'ftyp',
      `${finalBytes.length} bytes`);

    const reopened = await json(`/api/drama/projects/${manual.id}/reopen`, { method: 'POST' });
    check('已合成项目可以重新编辑视频',
      reopened.status === 200 && reopened.data.status === 'draft'
      && reopened.data.stage === 'videos' && reopened.data.result === null,
      `status=${reopened.status} project=${reopened.data.status} stage=${reopened.data.stage}`);

    const removedVideo = await json(
      `/api/drama/projects/${manual.id}/shots/${manualShots[0].id}/video`,
      { method: 'DELETE' }
    );
    check('删除回传视频后镜头回到未完成',
      removedVideo.status === 200 && removedVideo.data.shots?.[0]?.status === 'pending'
      && removedVideo.data.progress?.completed === manualShots.length - 1,
      `status=${removedVideo.status} shot=${removedVideo.data.shots?.[0]?.status}`);

    const blocked = await json(`/api/drama/projects/${manual.id}/assemble`, { method: 'POST' });
    check('缺镜头时拒绝合成', blocked.status === 409, `status=${blocked.status}`);
  } finally {
    await videos.cleanup();
  }
}

const manualRemoved = await json(`/api/drama/projects/${manual.id}`, { method: 'DELETE' });
check('删除手动项目', manualRemoved.status === 200, `status=${manualRemoved.status}`);

// The list card's delete button hits this same endpoint on a project that has
// not started; assert the summary list drops it afterwards.
const throwawayRes = await json('/api/drama/projects', {
  method: 'POST',
  headers,
  body: JSON.stringify({ story, characterIds: [character.id], mode: 'manual', pacing: '标准' })
});
const throwaway = throwawayRes.data;
check('待开始项目可创建', throwawayRes.status === 201 && throwaway.status === 'draft',
  `status=${throwawayRes.status} project=${throwaway.status}`);
const throwawayRemoved = await json(`/api/drama/projects/${throwaway.id}`, { method: 'DELETE' });
check('列表删除待开始项目', throwawayRemoved.status === 200, `status=${throwawayRemoved.status}`);
const listAfterDelete = await json('/api/drama/projects');
check('删除后项目从列表消失',
  Array.isArray(listAfterDelete.data.projects)
  && !listAfterDelete.data.projects.some((item) => item.id === throwaway.id),
  `projects=${listAfterDelete.data.projects?.length}`);

let finished = project;
if (!capabilities.ffmpeg) {
  console.log('SKIP  未检测到 ffmpeg，跳过生成与合成');
} else {
  const started = await json(`/api/drama/projects/${project.id}/start`, { method: 'POST' });
  check('项目入队', started.status === 202 && Boolean(started.data.jobId), `status=${started.status}`);

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await sleep(1000);
    const res = await json(`/api/drama/projects/${project.id}`);
    finished = res.data;
    if (['done', 'failed', 'canceled', 'paused'].includes(finished.status)) break;
  }
  check('项目跑到终态', finished.status === 'done',
    `status=${finished.status} ${finished.error ?? ''}`);
  if (finished.status !== 'done') {
    for (const shot of finished.shots ?? []) {
      if (shot.error) console.log(`      镜头 ${shot.index}: ${shot.error}`);
    }
  }
  check('所有镜头完成', (finished.shots ?? []).every((shot) => shot.status === 'done'));
  check('成片有时长和音轨', Boolean(finished.result?.duration) && finished.result.duration >= 5,
    `${finished.result?.duration ?? 0}s`);

  const final = await call(`/api/drama/projects/${project.id}/final/stream`);
  const bytes = Buffer.from(await final.arrayBuffer());
  check('成片可播放（mp4）', final.status === 200 && bytes.length > 0 && bytes.subarray(4, 8).toString('latin1') === 'ftyp',
    `${bytes.length} bytes`);

  const shotStream = await call(`/api/drama/projects/${project.id}/shots/${finished.shots[0].id}/stream`);
  check('单镜可播放', shotStream.status === 200, `status=${shotStream.status}`);
}

// ---------------------------------------------------------------- cleanup

const removed = await json(`/api/drama/projects/${project.id}`, { method: 'DELETE' });
check('删除项目', removed.status === 200, `status=${removed.status}`);
const removedCharacter = await json(`/api/characters/${character.id}`, { method: 'DELETE' });
check('删除角色', removedCharacter.status === 200, `status=${removedCharacter.status}`);
const removedLookCharacter = await json(`/api/characters/${lookCharacter.id}`, { method: 'DELETE' });
check('删除带造型的角色', removedLookCharacter.status === 200, `status=${removedLookCharacter.status}`);

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
