// End-to-end smoke test against a running platform (usually with mock-comfy).
//
//   APP_PASSWORD=test1234 PORT=3100 npm start        # terminal 1
//   npm run mock                                    # terminal 2
//   BASE_URL=http://127.0.0.1:3100 PASSWORD=test1234 node scripts/smoke.mjs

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
  if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  return res;
}

const json = async (path, options) => {
  const res = await call(path, options);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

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

const anon = await fetch(`${BASE}/api/jobs`);
check('未登录访问被拒绝', anon.status === 401, `status=${anon.status}`);

// ---------------------------------------------------------------- pod

const pod = await json('/api/pod');
check('pod 状态可读', pod.status === 200 && typeof pod.data.mode === 'string', JSON.stringify(pod.data).slice(0, 120));

const options = await json('/api/options');
check('参数选项可读', options.status === 200 && Array.isArray(options.data.aspect_ratio));

const template = await json('/api/prompt-template');
check('示例提示词可读', template.status === 200 && template.data.text.length > 100, `${template.data.text?.length ?? 0} 字符`);

// ---------------------------------------------------------------- upload

const form = new FormData();
form.append('kind', 'image');
form.append('file', new Blob([PNG_1X1], { type: 'image/png' }), 'smoke.png');
const upload = await json('/api/uploads', { method: 'POST', body: form });
check('上传图片', upload.status === 200 && Boolean(upload.data.uploadId), JSON.stringify(upload.data).slice(0, 120));

const badForm = new FormData();
badForm.append('kind', 'image');
badForm.append('file', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'evil.png');
const badUpload = await json('/api/uploads', { method: 'POST', body: badForm });
check('伪造扩展名被拒绝', badUpload.status === 400, `status=${badUpload.status}`);

// ---------------------------------------------------------------- image workbench

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function waitImageJob(id, timeout = 120_000) {
  const until = Date.now() + timeout;
  let last = null;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const list = await json('/api/images/jobs?limit=20');
    last = list.data.jobs?.find((job) => job.id === id) ?? last;
    if (last && !['queued', 'running'].includes(last.status)) return last;
  }
  return last;
}

const platform = await json('/api/config');
const imageCfg = platform.data.image;
check('生图配置可读', platform.status === 200 && imageCfg && typeof imageCfg.maxBatch === 'number');

if (!imageCfg?.enabled) {
  console.log('SKIP  生图未配置，跳过工作台冒烟');
} else {
  const imageSubmit = await json('/api/images/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'smoke test: a red apple on a table',
      width: 512,
      height: 512,
      steps: 1,
      cfg: 1,
      seed: 123,
      count: 1
    })
  });
  const imageJobId = imageSubmit.data.jobs?.[0]?.id;
  check('提交生图任务', imageSubmit.status === 202 && Boolean(imageJobId), `status=${imageSubmit.status}`);

  if (imageJobId) {
    const imageJob = await waitImageJob(imageJobId);
    check('生图到达终态', imageJob && !['queued', 'running'].includes(imageJob.status), `status=${imageJob?.status} ${imageJob?.error ?? ''}`);
    check('生图成功', imageJob?.status === 'done');

    if (imageJob?.status === 'done') {
      const file = await call(`/api/images/jobs/${imageJobId}/file`);
      const fileBytes = Buffer.from(await file.arrayBuffer());
      check('生图文件可下载', file.status === 200 && fileBytes.length > 0, `${fileBytes.length} bytes`);
      check('生图是 PNG', fileBytes.subarray(0, 8).equals(PNG_MAGIC));
    }

    const removed = await json(`/api/images/jobs/${imageJobId}`, { method: 'DELETE' });
    check('删除生图任务', removed.status === 200 && removed.data.ok === true);
  }

  if (imageCfg.editEnabled && upload.data.storedName) {
    const editSubmit = await json('/api/images/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'turn this into a watercolor painting',
        width: 512,
        height: 512,
        steps: 1,
        cfg: 1,
        seed: 456,
        count: 1,
        references: [{
          uploadId: upload.data.uploadId,
          storedName: upload.data.storedName,
          name: 'smoke.png'
        }]
      })
    });
    const editId = editSubmit.data.jobs?.[0]?.id;
    check('提交参考图生图', editSubmit.status === 202 && Boolean(editId), `status=${editSubmit.status}`);
    if (editId) {
      const editJob = await waitImageJob(editId);
      check('参考图生图到达终态', editJob && !['queued', 'running'].includes(editJob.status), `status=${editJob?.status} ${editJob?.error ?? ''}`);
      check('参考图生图成功', editJob?.status === 'done');
      await json(`/api/images/jobs/${editId}`, { method: 'DELETE' });
    }
  }
}

// ---------------------------------------------------------------- job

const submit = await json('/api/jobs', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    prompt: 'subject_definitions:\n- S1 = 测试角色\nsummary:\n冒烟测试。',
    params: { duration: 2, megapixels: 1.5, seed: 7 },
    images: [upload.data.uploadId]
  })
});
check('提交任务', submit.status === 201 && Boolean(submit.data.jobId), JSON.stringify(submit.data).slice(0, 120));

const jobId = submit.data.jobId;
let job = null;
const deadline = Date.now() + 60_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1000));
  const res = await json(`/api/jobs/${jobId}`);
  job = res.data;
  if (['done', 'failed', 'canceled', 'interrupted'].includes(job.status)) break;
}
check('任务跑到终态', job && ['done', 'failed'].includes(job.status), `status=${job?.status} ${job?.error ?? ''}`);
check('任务成功', job?.status === 'done');

const result = await call(`/api/jobs/${jobId}/result`);
const bytes = Buffer.from(await result.arrayBuffer());
check('成片可下载', result.status === 200 && bytes.length > 0, `${bytes.length} bytes`);
check('成片是 mp4 容器', bytes.subarray(4, 8).toString('latin1') === 'ftyp');

const stream = await call(`/api/jobs/${jobId}/stream`);
check('成片可预览（inline）', stream.status === 200 && !String(stream.headers.get('content-disposition') ?? '').includes('attachment'));

const bad = await json('/api/jobs/00000000-0000-0000-0000-000000000000');
check('未知任务返回 404', bad.status === 404);

await call('/api/logout', { method: 'POST' });

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
