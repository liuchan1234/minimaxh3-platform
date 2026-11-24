// Shared helpers for the single-shot and drama workspaces.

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
  if (!res.ok) {
    const error = new Error(data.error || `请求失败 (${res.status})`);
    // Callers sometimes need to branch on the status (e.g. 409 needs a retry).
    error.status = res.status;
    error.data = data;
    throw error;
  }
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
  partial: '部分完成',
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

// ------------------------------------------------------------------ toasts

export function toast(message, { type = 'info', timeout = 3200 } = {}) {
  const root = document.getElementById('toast-root');
  if (!root || !message) return;
  while (root.children.length >= 3) root.firstElementChild?.remove();

  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = message;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  root.append(el);
  requestAnimationFrame(() => el.classList.add('toast-in'));

  let done = false;
  const dismiss = () => {
    if (done) return;
    done = true;
    el.classList.remove('toast-in');
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 220);
  };
  const timer = setTimeout(dismiss, timeout);
  el.addEventListener('click', () => {
    clearTimeout(timer);
    dismiss();
  });
}

// ------------------------------------------------------------------ modals

const modalState = new Map();

export function topModal() {
  const list = [...document.querySelectorAll('.modal:not(.hidden)')];
  return list.at(-1) ?? null;
}

export function openModal(id, { onClose } = {}) {
  const el = document.getElementById(id);
  if (!el) return;
  const entry = modalState.get(id) ?? { lastFocus: document.activeElement };
  if (onClose) entry.onClose = onClose;
  modalState.set(id, entry);
  el.classList.remove('hidden');
  document.body.classList.add('modal-open');
  requestAnimationFrame(() => {
    if (el.classList.contains('hidden')) return;
    const focusable = el.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]');
    focusable?.focus();
  });
}

export function closeModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('hidden');
  if (!document.querySelector('.modal:not(.hidden)')) document.body.classList.remove('modal-open');
  const entry = modalState.get(id);
  modalState.delete(id);
  entry?.onClose?.();
  if (entry?.lastFocus && document.contains(entry.lastFocus)) entry.lastFocus.focus();
}

export function trapFocus(event) {
  if (event.key !== 'Tab') return;
  const modal = topModal();
  if (!modal) return;
  const box = modal.querySelector('.modal-box') ?? modal;
  const items = [...box.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
