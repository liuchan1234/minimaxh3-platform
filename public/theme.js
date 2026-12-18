/* Optional UI skins. Classic (warm orange) stays the default; pick another
   from the sidebar or with ?theme=neon|hud|aurora. Choice is remembered. */
(function () {
  const THEMES = [
    { id: 'classic', name: '经典暖橙', color: '#ff8a4c' },
    { id: 'neon', name: '霓虹矩阵', color: '#00e5ff' },
    { id: 'hud', name: '星舰 HUD', color: '#38f2c9' },
    { id: 'aurora', name: '极光玻璃', color: '#8b7cff' }
  ];
  const KEY = 'h3-theme';
  const VALID = new Set(THEMES.map((t) => t.id));

  function readSaved() {
    try { return localStorage.getItem(KEY); } catch { return null; }
  }

  function save(id) {
    try { localStorage.setItem(KEY, id); } catch { /* private mode */ }
  }

  function currentId() {
    const id = document.documentElement.dataset.theme || 'classic';
    return VALID.has(id) ? id : 'classic';
  }

  function sync() {
    const id = currentId();
    document.querySelectorAll('[data-theme-pick]').forEach((button) => {
      const active = button.dataset.themePick === id;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function setTheme(id, { persist = true } = {}) {
    const next = VALID.has(id) ? id : 'classic';
    document.documentElement.dataset.theme = next;
    if (persist) save(next);
    // The other workspaces live in same-origin iframes; keep their skins in step.
    document.querySelectorAll('iframe.embed-frame').forEach((frame) => {
      try {
        const doc = frame.contentDocument;
        if (doc?.documentElement) doc.documentElement.dataset.theme = next;
      } catch { /* iframe not ready yet — its own theme.js will pick it up */ }
    });
    sync();
  }

  // Boot: URL wins (so ?theme=... works in fresh profiles), then saved choice.
  let initial = 'classic';
  try {
    const fromUrl = new URLSearchParams(location.search).get('theme');
    const saved = readSaved();
    if (fromUrl && VALID.has(fromUrl)) initial = fromUrl;
    else if (saved && VALID.has(saved)) initial = saved;
    if (fromUrl && VALID.has(fromUrl)) save(fromUrl);
  } catch { /* odd URL or private mode */ }
  setTheme(initial, { persist: false });

  function buildSwitcher() {
    const inner = document.querySelector('.topbar-inner');
    if (!inner || document.getElementById('theme-box')) return;
    const box = document.createElement('div');
    box.id = 'theme-box';
    box.className = 'theme-box';
    box.innerHTML =
      '<div class="theme-label"><span>界面主题</span><span>可切换</span></div>' +
      '<div class="theme-opts" role="group" aria-label="界面主题">' +
      THEMES.map((t) =>
        `<button type="button" class="theme-opt" data-theme-pick="${t.id}" aria-pressed="false" title="${t.name}">` +
        `<span class="theme-swatch" style="background:${t.color};color:${t.color}"></span>${t.name}</button>`
      ).join('') +
      '</div>';
    const nav = inner.querySelector('.nav');
    if (nav) nav.after(box);
    else inner.appendChild(box);
    box.addEventListener('click', (event) => {
      const button = event.target.closest('[data-theme-pick]');
      if (button) setTheme(button.dataset.themePick);
    });
    sync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildSwitcher);
  } else {
    buildSwitcher();
  }
})();
