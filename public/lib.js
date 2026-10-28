// Shared helpers for the single-shot and drama tabs.

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

export const fmtTime = (ts) => (ts
  ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
  : '');

export async function api(path, options = {}) {
  const { allow401 = false, ...rest } = options;
  const init = { ...rest, headers: { ...(rest.headers || {}) } };
  if (init.body !== undefined && !(init.body instanceof FormData) && typeof init.body !== 'string') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && !allow401) {
    window.dispatchEvent(new CustomEvent('app:unauthorized'));
    throw new Error('登录已过期，请重新输入密码');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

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
  interrupted: '已中断',
  paused: '已暂停',
  assembling: '合成中',
  running: '生成中',
  draft: '草稿',
  pending: '等待中'
};

export const statusLabel = (status) => STATUS_LABEL[status] ?? status;

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes ? `${minutes} 分 ${rest} 秒` : `${rest} 秒`;
}
