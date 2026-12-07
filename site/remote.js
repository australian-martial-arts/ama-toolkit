// AMA Toolkit: remote control (toolkit-remote-1.sql). Loaded by idle-logout.js on every staff page.
// This screen tells the Toolkit which page it's on (every few seconds while open, less often when hidden), and runs any
// command Tate sends from /control/: open a page, reload, show a message (tap OK = read receipt), or sign out.
// Only works while signed in. Commands only ever come from Tate (checked in the database).
(function () {
  if (window.__amaRemote) return; window.__amaRemote = true;
  var sb = window.__amaSb; if (!sb) return;
  var DEV = 'ama_device_id', busy = false, last = 0, sig = '';
  function dev() { try { var d = localStorage.getItem(DEV); if (!d) { d = (crypto.randomUUID ? crypto.randomUUID() : 'd-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)); localStorage.setItem(DEV, d); } return d; } catch (e) { return ''; } }
  function label() {
    var ua = navigator.userAgent || '';
    var os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet') : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : 'Device';
    return os;
  }
  function beat(force) {
    var id = dev(); if (!id || busy) return;
    var gap = document.hidden ? 30000 : 3000, s = location.pathname + location.search + '|' + document.title + '|' + document.hidden;
    if (!force && s === sig && Date.now() - last < gap) return;
    busy = true; sig = s; last = Date.now();
    Promise.resolve(sb.rpc('tk_beat', { p_device: id, p_path: (location.pathname + location.search).slice(0, 300), p_title: (document.title || '').slice(0, 160), p_hidden: !!document.hidden, p_label: label() }))
      .then(function (r) { busy = false; var list = r && !r.error && Array.isArray(r.data) ? r.data : []; list.forEach(function (x) { run(x.id, x.cmd || {}); }); },
            function () { busy = false; });
  }
  function run(id, c) {
    if (c.do === 'reload') { location.reload(); return; }
    if (c.do === 'open' && typeof c.url === 'string' && /^\/(?!\/)/.test(c.url)) { location.href = c.url; return; }
    if (c.do === 'signout') { try { sb.auth.signOut({ scope: 'local' }).then(function () { location.href = '/'; }, function () { location.href = '/'; }); } catch (e) { location.href = '/'; } return; }
    if (c.do === 'message') show(id, String(c.text || ''), c.from || 'Tate');
  }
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
  setInterval(beat, 1000);
  document.addEventListener('visibilitychange', function () { beat(true); });
  window.addEventListener('popstate', function () { beat(true); });
  setTimeout(function () { beat(true); }, 800);
})();
