// AMA Toolkit: remote control (toolkit-remote-1.sql, toolkit-remote-2.sql). Loaded by idle-logout.js on every staff page.
// This screen tells the Toolkit which page it's on (every few seconds while open, less often when hidden), and runs any
// command Tate sends from /control/:
//   open a page · reload · message (tap OK = read receipt) · sign out · follow Tate (go wherever he goes) · lock to a page ·
//   snapshot of the screen · keep the screen awake · flash the screen
// Lock, follow and keep-awake are remembered on this device (localStorage) until Tate turns them off.
// Only works while signed in. Commands only ever come from Tate or Mark (checked in the database; Mark can't reach Tate's screens).
(function () {
  if (window.__amaRemote) return; window.__amaRemote = true;
  var sb = window.__amaSb; if (!sb) return;
  var DEV = 'ama_device_id', busy = false, last = 0, sig = '';
  // Signed-out screens (check-in tablets, TV) don't report at all: their calls would only be refused
  var signed = false, offUntil = 0;
  try { sb.auth.getSession().then(function (r) { signed = !!(r && r.data && r.data.session); }, function () {});
    sb.auth.onAuthStateChange(function (ev, session) { signed = !!session; }); } catch (e) {}
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { return null; } }
  function dev() { var d = ls(DEV); if (!d) { try { d = crypto.randomUUID ? crypto.randomUUID() : ''; } catch (e) { d = ''; } d = d || 'd-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); ls(DEV, d); } return d; }
  function label() {
    var ua = navigator.userAgent || '';
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet') : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : 'Device';
  }
  var here = function () { return location.pathname + location.search; };
  var okPath = function (u) { return typeof u === 'string' && /^\/(?!\/)/.test(u); };
  function flags() { return { lock: ls('tk_lock') || null, follow: !!ls('tk_follow'), awake: ls('tk_awake') === '1' }; }

  // ---- Lock: this device stays on one page; anything else sends it straight back ----
  function lockCheck() { var l = ls('tk_lock'); if (!l || !okPath(l)) return false;
    var at = l.indexOf('?') >= 0 ? here() : location.pathname;
    if (at !== l) { location.replace(l); return true; } return false; }
  if (lockCheck()) return;

  // ---- Keep awake (Screen Wake Lock); asked for again whenever the page comes back ----
  var wake = null;
  function awake() { if (ls('tk_awake') !== '1') { if (wake) { try { wake.release(); } catch (e) {} wake = null; } return; }
    if (wake || document.hidden || !navigator.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (w) { wake = w; w.addEventListener('release', function () { wake = null; }); }, function () {}); }

  // ---- Follow: go wherever Tate's device goes (not his Control page) ----
  var followAt = 0;
  function follow() { var leader = ls('tk_follow'); if (!leader || Date.now() - followAt < 2500 || document.hidden) return; followAt = Date.now();
    Promise.resolve(sb.rpc('tk_follow_get', { p_leader: leader })).then(function (r) { var d = r && r.data; if (!d || !okPath(d.path) || /^\/control\//.test(d.path)) return;
      if (d.path !== here()) location.href = d.path; }, function () {}); }

  function beat(force) {
    var id = dev(); if (!id || busy || !signed || Date.now() < offUntil) return;
    var gap = document.hidden ? 30000 : 3000, f = flags(), s = here() + '|' + document.title + '|' + document.hidden + '|' + JSON.stringify(f);
    if (!force && s === sig && Date.now() - last < gap) return;
    busy = true; sig = s; last = Date.now();
    Promise.resolve(sb.rpc('tk_beat', { p_device: id, p_path: here().slice(0, 300), p_title: (document.title || '').slice(0, 160), p_hidden: !!document.hidden, p_label: label(), p_flags: f }))
      .then(function (r) { busy = false; if (r && r.error) { offUntil = Date.now() + 60000; return; } var list = r && !r.error && Array.isArray(r.data) ? r.data : []; list.forEach(function (x) { run(x.id, x.cmd || {}); }); },
            function () { busy = false; });
  }
  function run(id, c) {
    switch (c.do) {
      case 'reload': location.reload(); return;
      case 'open': if (okPath(c.url)) location.href = c.url; return;
      case 'signout': ls('tk_lock', null); ls('tk_follow', null); try { sb.auth.signOut({ scope: 'local' }).then(function () { location.href = '/'; }, function () { location.href = '/'; }); } catch (e) { location.href = '/'; } return;
      case 'message': show(id, String(c.text || ''), c.from || 'Tate'); return;
      case 'follow': if (c.leader) { ls('tk_follow', String(c.leader)); followAt = 0; banner('Following ' + (c.from || 'Tate')); follow(); } beat(true); return;
      case 'unfollow': ls('tk_follow', null); banner('Stopped following'); beat(true); return;
      case 'lock': if (okPath(c.url)) { ls('tk_lock', c.url); if (!lockCheck()) banner('This screen is locked to this page'); } beat(true); return;
      case 'unlock': ls('tk_lock', null); banner('Screen unlocked'); beat(true); return;
      case 'awake': ls('tk_awake', c.on === false ? null : '1'); awake(); beat(true); return;
      case 'buzz': buzz(); return;
      case 'snap': snap(id); return;
    }
  }
  // ---- Snapshot: draw what's on screen into a picture (html2canvas-pro: handles color-mix and other modern colours) and send it to Tate ----
  function snap(id) {
    var go = function () {
      try { window.html2canvas(document.body, { scale: Math.min(1, 900 / Math.max(1, window.innerWidth)), width: window.innerWidth, height: window.innerHeight, x: window.scrollX, y: window.scrollY, logging: false, useCORS: true, backgroundColor: getComputedStyle(document.body).backgroundColor || '#0f1713' })
        .then(function (cv) { var img = cv.toDataURL('image/jpeg', 0.6); sb.rpc('tk_snap_put', { p_id: id, p_img: img }).then(function () {}, function () {}); }, function () {}); } catch (e) {}
    };
    if (window.html2canvas) return go();
    var s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/html2canvas-pro@1.5.8/dist/html2canvas-pro.min.js'; s.onload = go; document.head.appendChild(s);
  }
  // ---- Flash: a flashing gold border for a few seconds (no sound, no vibration) ----
  function buzz() {
    var st = document.createElement('style'); st.textContent = '@keyframes tkflash{50%{border-color:transparent}}'; document.head.appendChild(st);
    var f = document.createElement('div'); f.style.cssText = 'position:fixed;inset:0;z-index:2147483500;pointer-events:none;border:14px solid #f5c518;animation:tkflash .35s steps(1) 8';
    document.body.appendChild(f); setTimeout(function () { f.remove(); st.remove(); }, 3000);
  }
  function banner(t) { var b = document.createElement('div'); b.textContent = t;
    b.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483400;background:#15201a;color:#f5c518;border:1px solid #31473a;border-radius:999px;padding:9px 16px;font:700 14px Barlow,"Segoe UI",Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.5)';
    document.body.appendChild(b); setTimeout(function () { b.remove(); }, 3500); }
  function show(id, text, from) {
    var box = document.createElement('div');
    box.setAttribute('role', 'alertdialog');
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483600;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(6,12,9,.78);backdrop-filter:blur(4px);font-family:Barlow,"Segoe UI",Arial,sans-serif';
    box.innerHTML = '<div style="background:#15201a;color:#edf2ee;border:1px solid #31473a;border-radius:20px;max-width:520px;width:100%;padding:28px 26px 22px;box-shadow:0 20px 60px rgba(0,0,0,.6);text-align:center">' +
      '<div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;color:#f5c518;font-weight:700;margin-bottom:12px">Message from ' + esc(from) + '</div>' +
      '<div style="font-size:clamp(20px,4.5vw,30px);font-weight:700;line-height:1.3;white-space:pre-wrap;margin-bottom:24px">' + esc(text) + '</div>' +
      '<button style="min-height:52px;min-width:160px;padding:0 28px;border:0;border-radius:14px;background:#f5c518;color:#14130a;font:inherit;font-size:18px;font-weight:800;cursor:pointer">OK</button></div>';
    document.body.appendChild(box);
    try { navigator.vibrate && navigator.vibrate([120, 60, 120]); } catch (e) {}
    box.querySelector('button').onclick = function () { box.remove(); try { sb.rpc('tk_cmd_read', { p_id: id }).then(function () {}, function () {}); } catch (e) {} };
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  setInterval(function () { if (lockCheck()) return; beat(); follow(); }, 1000);
  document.addEventListener('visibilitychange', function () { beat(true); awake(); });
  window.addEventListener('popstate', function () { if (!lockCheck()) beat(true); });
  setTimeout(function () { beat(true); awake(); }, 800);
})();
