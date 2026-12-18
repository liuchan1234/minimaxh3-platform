/* Loaded synchronously in <head> so the embedded chrome can be hidden before
   first paint. When a workspace page runs inside the shell iframe it also
   reports its auth state so the outer shell can take over if the session
   expires while the user is on an embedded page. */
(function () {
  const embedded = window.self !== window.top;
  if (!embedded) return;
  document.documentElement.classList.add('embed');

  function notify() {
    const login = document.getElementById('login');
    if (!login) return;
    const authed = login.classList.contains('hidden');
    try {
      window.parent.postMessage({ type: 'h3-embed-auth', authed }, location.origin);
    } catch { /* cross-origin parent: ignore */ }
  }

  function watch() {
    const login = document.getElementById('login');
    const app = document.getElementById('app') || document.getElementById('manager');
    const observer = new MutationObserver(notify);
    if (login) observer.observe(login, { attributes: true, attributeFilter: ['class'] });
    if (app) observer.observe(app, { attributes: true, attributeFilter: ['class'] });
    notify();
    // First boot reveals the app asynchronously after /api/me resolves.
    setTimeout(notify, 400);
    setTimeout(notify, 1600);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
  else watch();
})();
