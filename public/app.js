const $ = (id) => document.getElementById(id);

const SKELETON = `subject_definitions:
- S1 = 主角，写清外形、服装、年龄段、声音特征
- S2 = 对手角色，写清外形与声音特征

summary:
用两三句话说明这条片子讲什么、发生在哪里、情绪怎么走。

retention_analysis:
- 必须保留：角色身份、服装、场景地标、关键道具
- 可以变化：镜头角度、光线强度、背景人群
- 绝对不能出现：画面中的文字、多余肢体、换脸

detailed_description:
[Shot 1]
At 00:00.000 交代场景与人物出场。
(S1) <d>[Chinese]（第一句台词）</d>
[Shot 2]
At 00:03.500 推进冲突，交代动作与反应。

overall_soundscape:
按镜头顺序写环境声、脚步声、道具声。

non_diegetic_music:
写配乐风格、乐器、节奏，以及从哪里进入、哪里收住。
`;

const STATUS_LABEL = {
  queued: '排队中',
  waking: '唤醒 GPU',
  uploading: '上传素材',
  submitting: '提交任务',
  generating: '生成中',
  downloading: '取回成片',
  done: '完成',
  failed: '失败',
  canceled: '已取消',
  interrupted: '已中断'
};

const state = {
  images: [],
  audios: [],
  video: null,
  uploading: 0,
  busy: false,
  jobSig: '',
  podSig: '',
  timer: null
};

// ------------------------------------------------------------------ utils

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

async function api(path, options = {}) {
  const { allow401 = false, ...rest } = options;
  const init = { ...rest, headers: { ...(rest.headers || {}) } };
  if (init.body !== undefined && !(init.body instanceof FormData)) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && !allow401) {
    showLogin();
    throw new Error('登录已过期，请重新输入密码');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

const fmtTime = (ts) => (ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '');

function setBusy(busy, hint = '') {
  state.busy = busy;
  $('generate').disabled = busy;
  $('generate').textContent = busy ? '提交中…' : '开始生成';
  $('generate-hint').textContent = hint;
}

function showError(target, message) {
  $(target).textContent = message ?? '';
}

// ------------------------------------------------------------------ auth

function showLogin() {
  clearInterval(state.timer);
  state.timer = null;
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

async function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  await loadOptions();
  await refresh();
  clearInterval(state.timer);
  state.timer = setInterval(refresh, 5000);
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('login-error', '');
  const button = event.target.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '登录失败');
    $('password').value = '';
    await showApp();
  } catch (err) {
    showError('login-error', err.message);
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// ------------------------------------------------------------------ pod

function renderPod(pod) {
  const sig = JSON.stringify(pod);
  const dot = $('pod-dot');
  const label = $('pod-status');
  const start = $('pod-start');
  const stop = $('pod-stop');

  start.classList.toggle('hidden', pod.mode !== 'managed');
  stop.classList.toggle('hidden', pod.mode !== 'managed');

  if (pod.mode === 'external') {
    dot.className = `dot ${pod.status === 'running' ? 'running' : 'error'}`;
    label.textContent = pod.status === 'running' ? '外部 ComfyUI 已连接' : '外部 ComfyUI 不可达';
    $('pod-cost').textContent = '';
    return;
  }
  if (pod.mode === 'none') {
    dot.className = 'dot error';
    label.textContent = '未配置 GPU 控制';
    $('pod-cost').textContent = '';
    return;
  }

  const map = {
    running: ['running', 'GPU 运行中'],
    starting: ['starting', 'GPU 启动中'],
    stopped: ['stopped', 'GPU 已停止'],
    deleted: ['error', 'pod 已被删除'],
    absent: ['error', '还没有 pod'],
    unconfigured: ['error', '未配置']
  };
  const [cls, text] = map[pod.status] ?? ['error', `状态：${pod.status}`];
  dot.className = `dot ${cls}`;
  label.textContent = text;

  if (pod.status === 'running') {
    $('pod-cost').textContent = `已运行 ${pod.runningHours.toFixed(2)} 小时 · 约 $${pod.estimatedUsd.toFixed(2)}（$${pod.hourlyUsd}/h）`;
  } else if (pod.status === 'starting') {
    $('pod-cost').textContent = '首次冷启动约 4–5 分钟';
  } else {
    $('pod-cost').textContent = '不计费';
  }

  if (sig !== state.podSig) {
    state.podSig = sig;
    start.disabled = pod.status === 'running' || pod.status === 'starting';
    stop.disabled = pod.status !== 'running' && pod.status !== 'starting';
  }
}

$('pod-start').addEventListener('click', async () => {
  if (!confirm('启动 GPU 后按小时计费，确认启动？')) return;
  $('pod-start').disabled = true;
  try {
    await api('/api/pod/start', { method: 'POST' });
    $('pod-status').textContent = 'GPU 启动中';
  } catch (err) {
    alert(err.message);
  }
  await refresh();
});

$('pod-stop').addEventListener('click', async () => {
  if (!confirm('停止 GPU 会中断正在跑的任务，确认停止？')) return;
  $('pod-stop').disabled = true;
  try {
    await api('/api/pod/stop', { method: 'POST' });
    $('pod-status').textContent = 'GPU 已停止';
  } catch (err) {
    alert(err.message);
  }
  await refresh();
});

// ------------------------------------------------------------------ options

async function loadOptions() {
  let data;
  try {
    data = await api('/api/options');
  } catch {
    return;
  }
  fillSelect('aspect', data.aspect_ratio, '16:9 (Widescreen)');
  fillSelect('sampler', data.sampler_name, 'euler');
  fillSelect('scheduler', data.scheduler, 'simple');
}

function fillSelect(id, options, preferred) {
  const select = $(id);
  if (!Array.isArray(options) || !options.length) return;
  const previous = select.value || preferred;
  select.innerHTML = options.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  select.value = options.includes(previous) ? previous : options[0];
}

// ------------------------------------------------------------------ media

function renderMedia() {
  const grid = $('image-grid');
  grid.innerHTML = state.images.map((item, index) => `
    <div class="thumb">
      <img src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.originalName)}">
      <span class="idx">${index + 1}</span>
      <button class="remove" type="button" data-remove-image="${index}" title="移除">×</button>
    </div>
  `).join('');

  $('audio-list').innerHTML = state.audios.map((item, index) => `
    <div class="file-item">
      <span class="name">🎵 ${escapeHtml(item.originalName)}</span>
      <button type="button" data-remove-audio="${index}">移除</button>
    </div>
  `).join('');

  $('video-list').innerHTML = state.video ? `
    <div class="file-item">
      <span class="name">🎬 ${escapeHtml(state.video.originalName)}</span>
      <button type="button" data-remove-video="1">移除</button>
    </div>
  ` : '';
}

$('image-grid').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-image]');
  if (!button) return;
  state.images.splice(Number(button.dataset.removeImage), 1);
  renderMedia();
});

$('audio-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-audio]');
  if (!button) return;
  state.audios.splice(Number(button.dataset.removeAudio), 1);
  renderMedia();
});

$('video-list').addEventListener('click', (event) => {
  if (!event.target.closest('[data-remove-video]')) return;
  state.video = null;
  renderMedia();
});

const MAX_UPLOAD_MB = 100;

async function uploadFiles(files, kind) {
  const list = [...files];
  const limits = { image: 9 - state.images.length, audio: 3 - state.audios.length, video: state.video ? 0 : 1 };
  if (kind === 'video') list.splice(1);
  const room = limits[kind];
  if (room <= 0) {
    showError('form-error', kind === 'image' ? '参考图最多 9 张' : kind === 'audio' ? '参考音频最多 3 个' : '参考视频最多 1 个');
    return;
  }
  const accepted = list.slice(0, room);
  if (list.length > room) showError('form-error', `超出数量上限，只上传前 ${room} 个`);

  for (const file of accepted) {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      showError('form-error', `${file.name} 超过 ${MAX_UPLOAD_MB} MB`);
      continue;
    }
    state.uploading += 1;
    $('upload-status').textContent = `上传中…（${state.uploading} 个）`;
    try {
      const form = new FormData();
      form.append('kind', kind);
      form.append('file', file);
      const data = await api('/api/uploads', { method: 'POST', body: form });
      if (kind === 'image') state.images.push(data);
      if (kind === 'audio') state.audios.push(data);
      if (kind === 'video') state.video = data;
      renderMedia();
    } catch (err) {
      showError('form-error', `${file.name}：${err.message}`);
    } finally {
      state.uploading -= 1;
    }
  }
  $('upload-status').textContent = state.uploading ? `上传中…（${state.uploading} 个）` : '';
}

$('image-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'image');
  event.target.value = '';
});
$('audio-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'audio');
  event.target.value = '';
});
$('video-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'video');
  event.target.value = '';
});

// ------------------------------------------------------------------ prompt

const updateCount = () => {
  $('prompt-count').textContent = `${$('prompt').value.length} 字符`;
};
$('prompt').addEventListener('input', updateCount);

$('load-example').addEventListener('click', async () => {
  try {
    const data = await api('/api/prompt-template');
    if ($('prompt').value.trim() && !confirm('会覆盖当前提示词，继续？')) return;
    $('prompt').value = data.text;
    updateCount();
  } catch (err) {
    showError('form-error', err.message);
  }
});

$('load-skeleton').addEventListener('click', () => {
  if ($('prompt').value.trim() && !confirm('会覆盖当前提示词，继续？')) return;
  $('prompt').value = SKELETON;
  updateCount();
});

$('clear-prompt').addEventListener('click', () => {
  $('prompt').value = '';
  updateCount();
});

$('megapixels').addEventListener('input', () => {
  $('mp-value').textContent = Number($('megapixels').value).toFixed(2);
});

$('random-seed').addEventListener('click', () => {
  $('seed').value = String(Math.floor(Math.random() * 2 ** 48));
});

// ------------------------------------------------------------------ jobs

async function refresh() {
  if (document.hidden) return;
  try {
    const [pod, jobsData] = await Promise.all([
      api('/api/pod'),
      api('/api/jobs')
    ]);
    renderPod(pod);
    renderJobs(jobsData.jobs ?? []);
    $('queue').textContent = jobsData.depth ? `队列 ${jobsData.depth}` : '';
  } catch (err) {
    $('pod-dot').className = 'dot error';
    $('pod-status').textContent = err.message;
  }
}

function renderJobs(jobs) {
  const sig = jobs.map((j) => `${j.id}:${j.status}:${j.error ?? ''}`).join('|');
  if (sig === state.jobSig) return;
  state.jobSig = sig;

  const container = $('jobs');
  if (!jobs.length) {
    container.innerHTML = '<p class="muted">还没有任务</p>';
    return;
  }

  container.innerHTML = jobs.map((job) => {
    const label = STATUS_LABEL[job.status] ?? job.status;
    const bits = [
      `${job.duration}s`,
      `${Number(job.megapixels).toFixed(1)} MP`,
      job.images ? `${job.images} 图` : null,
      job.audios ? `${job.audios} 音频` : null,
      job.video ? '1 视频' : null,
      `seed ${job.seed}`
    ].filter(Boolean);

    const actions = [];
    if (job.status === 'done') {
      actions.push(`<a href="/api/jobs/${job.id}/stream" target="_blank" rel="noopener">预览</a>`);
      actions.push(`<a href="/api/jobs/${job.id}/result">下载</a>`);
    } else if (['queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading'].includes(job.status)) {
      actions.push(`<button class="ghost small" type="button" data-cancel="${job.id}">取消</button>`);
    }

    return `
      <div class="job">
        <div class="job-top">
          <span class="pill ${job.status}">${label}</span>
          <span class="tiny muted">#${job.id.slice(0, 8)}</span>
          <span class="time">${fmtTime(job.createdAt)}</span>
        </div>
        <div class="job-meta muted tiny">${bits.map(escapeHtml).join(' · ')}</div>
        ${job.error ? `<p class="error">${escapeHtml(job.error)}</p>` : ''}
        ${actions.length ? `<div class="job-actions">${actions.join('')}</div>` : ''}
        ${job.status === 'done' ? `<video controls preload="none" src="/api/jobs/${job.id}/stream"></video>` : ''}
      </div>
    `;
  }).join('');
}

$('jobs').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-cancel]');
  if (!button) return;
  if (!confirm('取消这个任务？')) return;
  button.disabled = true;
  try {
    await api(`/api/jobs/${button.dataset.cancel}/cancel`, { method: 'POST' });
  } catch (err) {
    alert(err.message);
  }
  state.jobSig = '';
  await refresh();
});

// ------------------------------------------------------------------ generate

$('generate').addEventListener('click', async () => {
  showError('form-error', '');
  const prompt = $('prompt').value.trim();
  if (!prompt) return showError('form-error', '提示词不能为空');
  if (state.uploading) return showError('form-error', '素材还在上传，请稍等');
  if (state.busy) return;

  const params = {
    aspect_ratio: $('aspect').value,
    megapixels: Number($('megapixels').value),
    duration: Number($('duration').value),
    steps: Number($('steps').value),
    sampler: $('sampler').value,
    scheduler: $('scheduler').value,
    lora1: Number($('lora1').value),
    lora2: Number($('lora2').value),
    tau: Number($('tau').value),
    seed: $('seed').value === '' ? 'random' : Number($('seed').value)
  };

  setBusy(true, '提交后会先唤醒 GPU（若已停止），冷启动约 4–5 分钟');
  try {
    await api('/api/jobs', {
      method: 'POST',
      body: {
        prompt,
        params,
        images: state.images.map((i) => i.uploadId),
        audios: state.audios.map((i) => i.uploadId),
        video: state.video?.uploadId ?? null
      }
    });
    state.jobSig = '';
    await refresh();
  } catch (err) {
    showError('form-error', err.message);
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------------ boot

updateCount();

(async () => {
  try {
    const me = await api('/api/me', { allow401: true });
    if (me.authenticated) await showApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
