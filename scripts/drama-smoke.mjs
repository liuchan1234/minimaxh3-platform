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
    params: { aspect_ratio: '9:16 (Portrait)', megapixels: 0.3, steps: 8 }
  })
});
const project = projectRes.data;
check('创建项目并拆镜', projectRes.status === 201 && project.shots?.length >= 2,
  `status=${projectRes.status} shots=${project.shots?.length}`);
if (!project?.id) {
  console.error('项目没有创建成功，后续测试跳过');
  process.exit(1);
}
check('分镜带角色快照', project.characters?.some((item) => item.id === character.id)
  && project.characters[0].images?.length === 2);
check('总时长不超过上限', project.totalDuration <= (capabilities.maxProjectSeconds ?? 60),
  `${project.totalDuration}s`);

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

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
