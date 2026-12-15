// @ts-nocheck
// AMA Toolkit: Google Drive upload for the service-award "memories" feature.
// Uploads a member's photos/videos into a per-person folder inside a Google Shared Drive.
//
// Auth: OAuth refresh token (no service-account key, so it works under the
// iam.disableServiceAccountKeyCreation org policy). The authorising Workspace user must be a
// member of the Shared Drive with Content Manager access.
//
// Deploy in Supabase, verify_jwt OFF (the upload page has no Supabase login; this function
// checks its own per-person upload token). Secrets needed (Project Settings > Edge Functions > Secrets):
//   GOOGLE_CLIENT_ID       the OAuth client id
//   GOOGLE_CLIENT_SECRET   the OAuth client secret
//   GOOGLE_REFRESH_TOKEN   the refresh token from the OAuth Playground (one-time)
//   SHARED_DRIVE_ID        the parent id from the folder's URL (drive/folders/<id>) - a Shared Drive or a normal folder
//
// Endpoints:
//   GET  ?test=1                              auth + folder + tiny upload, to prove the setup works
//   POST {person, filename, contentType}      ensure the person's folder, return a resumable upload URL
//                                             the browser then PUTs the file bytes straight to Drive
//
// TODO before going live: validate a per-person upload token (from the SMS link) in handleStart,
// so only invited members can upload, and the folder is chosen from the token, not the request body.

import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// Service-role client, to read the per-person upload tokens (table lsa_memory_tokens).
const db = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const fail = (msg, status = 400) => json({ error: msg }, status);

function env(name) {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing secret ${name}`);
  return v;
}

// Exchange the long-lived refresh token for a short-lived access token.
async function accessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env('GOOGLE_CLIENT_ID'),
      client_secret: env('GOOGLE_CLIENT_SECRET'),
      refresh_token: env('GOOGLE_REFRESH_TOKEN'),
      grant_type: 'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Google auth failed: ' + (data.error_description || data.error || res.status));
  return data.access_token;
}

const driveArgs = 'supportsAllDrives=true&includeItemsFromAllDrives=true';

// Find (or create) a folder of this name inside the parent. Returns its id.
// The parent can be a Shared Drive or a normal folder, so we search across all drives.
async function ensureFolder(token, name) {
  const parentId = env('SHARED_DRIVE_ID');
  const q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = '${FOLDER_MIME}' and trashed = false and '${parentId}' in parents`;
  const url = `${DRIVE}/files?corpora=allDrives&${driveArgs}&q=${encodeURIComponent(q)}&fields=files(id,name)`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error('Drive search failed: ' + (data.error?.message || res.status));
  if (data.files && data.files.length) return data.files[0].id;

  const mk = await fetch(`${DRIVE}/files?${driveArgs}&fields=id`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })
  });
  const made = await mk.json();
  if (!mk.ok) throw new Error('Folder create failed: ' + (made.error?.message || mk.status));
  return made.id;
}

// One folder per person, even when several files start uploading at once: the first upload claims the link
// and makes (or finds) the folder; the others wait for it. The folder id is kept on their link.
async function personFolder(token, tokenStr, name, known) {
  if (known) return known;
  const { data: won } = await db.from('lsa_memory_tokens').update({ drive_folder_claim: new Date().toISOString() })
    .eq('token', tokenStr).is('drive_folder_id', null)
    .or(`drive_folder_claim.is.null,drive_folder_claim.lt.${new Date(Date.now() - 30e3).toISOString()}`).select('token');
  if (won && won.length) {
    const id = await ensureFolder(token, name);
    await db.from('lsa_memory_tokens').update({ drive_folder_id: id }).eq('token', tokenStr);
    return id;
  }
  for (let i = 0; i < 40; i++) {   // another upload is making it: wait up to ~20s
    await new Promise(r => setTimeout(r, 500));
    const { data } = await db.from('lsa_memory_tokens').select('drive_folder_id').eq('token', tokenStr).maybeSingle();
    if (data && data.drive_folder_id) return data.drive_folder_id;
  }
  return await ensureFolder(token, name);
}

// Tidy up: folders with the same name in the uploads folder are merged into the oldest one (files moved, empties binned).
// POST { merge: true } with the x-cb-cron header. { dry: true } only reports.
async function handleMerge(dry) {
  const token = await accessToken(), parentId = env('SHARED_DRIVE_ID');
  const list = async q => { const out = []; let pt = '';
    do { const r = await fetch(`${DRIVE}/files?corpora=allDrives&${driveArgs}&pageSize=1000&q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,createdTime)${pt ? '&pageToken=' + pt : ''}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json(); if (!r.ok) throw new Error('Drive list failed: ' + (d.error?.message || r.status)); out.push(...(d.files || [])); pt = d.nextPageToken || ''; } while (pt);
    return out; };
  const folders = await list(`mimeType = '${FOLDER_MIME}' and trashed = false and '${parentId}' in parents`);
  const groups = {};
  for (const f of folders) (groups[f.name] = groups[f.name] || []).push(f);
  const report = [];
  for (const [name, fs] of Object.entries(groups)) {
    if (fs.length < 2) continue;
    fs.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    const keep = fs[0]; let moved = 0, binned = 0;
    for (const f of fs.slice(1)) {
      const files = await list(`'${f.id}' in parents and trashed = false`);
      for (const x of files) {
        if (!dry) { const r = await fetch(`${DRIVE}/files/${x.id}?${driveArgs}&addParents=${keep.id}&removeParents=${f.id}&fields=id`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}` } }); if (!r.ok) continue; }
        moved++;
      }
      if (!dry) { const r = await fetch(`${DRIVE}/files/${f.id}?${driveArgs}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }); if (r.ok) binned++; } else binned++;
    }
    report.push({ name, folders: fs.length, moved, binned, keep: keep.id });
    if (!dry) {   // point their link at the folder we kept
      const m = name.match(/^(.*) - (\d+) years$/);
      if (m) await db.from('lsa_memory_tokens').update({ drive_folder_id: keep.id }).eq('person_name', m[1]).eq('years', +m[2]);
    }
  }
  return json({ ok: true, dry: !!dry, merged: report });
}

const cleanName = s => String(s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

// Prove the whole chain works: auth, folder, upload.
async function handleTest() {
  const token = await accessToken();
  const folderId = await ensureFolder(token, 'AMA setup test');
  const boundary = 'ama' + crypto.randomUUID();
  const meta = { name: `setup-check-${new Date().toISOString().slice(0, 19)}.txt`, parents: [folderId] };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: text/plain\r\n\r\nGoogle Drive is connected to the AMA Toolkit.\r\n--${boundary}--`;
  const up = await fetch(`${UPLOAD}/files?uploadType=multipart&${driveArgs}&fields=id,webViewLink`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  const made = await up.json();
  if (!up.ok) throw new Error('Test upload failed: ' + (made.error?.message || up.status));
  return json({ ok: true, folderId, fileId: made.id, link: made.webViewLink, message: 'Drive is connected. Check the "AMA setup test" folder in the Shared Drive.' });
}

// Look up an upload token (from the SMS link) and return who it's for, so the page can greet them.
async function handleWho(tokenStr) {
  if (!tokenStr) return fail('Missing link code.', 400);
  const { data: row } = await db.from('lsa_memory_tokens').select('person_name, years').eq('token', tokenStr).maybeSingle();
  if (!row) return fail('This upload link is not valid or has expired.', 404);
  return json({ person_name: row.person_name, years: row.years });
}

// Real flow: validate the token, make sure the person's folder exists, and hand back a resumable
// upload URL the browser uploads the file to directly (keeps large media out of this function).
async function handleStart(req) {
  const b = await req.json().catch(() => ({}));
  // The browser uploads straight to Google's resumable URL. Google only returns CORS headers on that
  // upload if the session was started with the page's Origin, so pass it through — otherwise the upload
  // succeeds but the browser can't read the response and wrongly shows it as failed.
  const origin = req.headers.get('origin') || 'https://app.train-ama.com';
  const tokenStr = String(b.token || '').trim();
  if (!tokenStr) return fail('This upload link is missing its code.', 403);
  const { data: row, error } = await db.from('lsa_memory_tokens').select('person_name, years, upload_count, drive_folder_id').eq('token', tokenStr).maybeSingle();
  if (error) throw new Error('Link check failed: ' + error.message);
  if (!row) return fail('This upload link is not valid or has expired.', 403);

  const filename = cleanName(b.filename) || 'upload';
  const contentType = String(b.contentType || 'application/octet-stream');
  const person = cleanName(`${row.person_name} - ${row.years} years`);

  const token = await accessToken();
  const folderId = await personFolder(token, tokenStr, person, row.drive_folder_id);
  const init = await fetch(`${UPLOAD}/files?uploadType=resumable&${driveArgs}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': contentType,
      Origin: origin
    },
    body: JSON.stringify({ name: filename, parents: [folderId] })
  });
  if (!init.ok) {
    const e = await init.json().catch(() => ({}));
    throw new Error('Could not start upload: ' + (e.error?.message || init.status));
  }
  const uploadUrl = init.headers.get('Location');
  if (!uploadUrl) throw new Error('Drive did not return an upload URL');
  db.from('lsa_memory_tokens').update({ last_upload_at: new Date().toISOString(), upload_count: (row.upload_count || 0) + 1 }).eq('token', tokenStr).then(() => {}, () => {});
  return json({ ok: true, folderId, uploadUrl });
}

// ---------- Award presentation: book the class they'll receive their award in ----------
// GET  ?classes=<token>             their suggested class + every upcoming class they can do (next 10 weeks)
// POST {token, book:{date,time,name,id}}   save their pick into lsa_presentations (AMA OS reads it)
const EFC_BASE = 'https://api.efcaquila.net/version/1';
const EFC_LOCATIONS = { Marrickville: 'f39cf2f5-a3e0-47bc-97cc-bc05c9b2bc58', Sydenham: '5af07764-95bc-4caf-b889-ba846e409dc5', West: 'eafda575-a10e-4656-a045-8e20201aad40', Concord: '7ca1c142-be41-4d02-b5eb-13534b23043b', Sylvania: 'a5a5ab24-e85d-4e14-ac16-1d9c189ff0dd' };
const SKIP = /grading|private/i;   // never offered; also kept out of their usual-class history
const sydToday = () => new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dow = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();
async function efcGet(key, path) {
  const r = await fetch(EFC_BASE + path, { headers: { 'X-API-KEY': key, Accept: 'application/json' } });
  let b = null; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}
const recs = b => Array.isArray(b) ? b : ((b && b.records) || []);
const bkName = bk => (bk && bk.bookable && bk.bookable.name) || (bk && bk.name) || '';

async function personFor(tokenStr) {
  if (!tokenStr) throw Object.assign(new Error('Missing link code.'), { status: 400 });
  const { data: t } = await db.from('lsa_memory_tokens').select('token, member_key, person_name, years, round').eq('token', tokenStr).maybeSingle();
  if (!t) throw Object.assign(new Error('This link is not valid or has expired.'), { status: 404 });
  const { data: m } = await db.from('lsa_members').select('location, full_name').eq('member_key', t.member_key).maybeSingle();
  let efcKey = t.member_key, school = m && m.location && EFC_LOCATIONS[m.location] ? m.location : null;
  // Added by hand on the Awards page: use their EFC record when exactly one has the same name
  if (!String(t.member_key).startsWith('efc:')) {
    const nm = (m && m.full_name) || t.person_name;
    const { data: em } = await db.from('efc_members').select('member_key, location').ilike('full_name', String(nm || '').replace(/[%_]/g, ''));
    if (em && em.length === 1) { efcKey = em[0].member_key; if (!school && em[0].location && EFC_LOCATIONS[em[0].location]) school = em[0].location; }
  }
  return { ...t, efc_key: efcKey, school };
}

// Upcoming classes at every location. Each EFC account's calendar can cover several locations, so read
// all five and keep one per name + day + time + location (EFC lists each room separately).
const shown = l => (l === 'West' ? 'Auburn' : l);   // members know West as Auburn
const locName = s => shown(String((s.location && s.location.name) || '').replace(/^Australian Martial Arts\s*-\s*/i, '').trim());
async function upcoming(from, to, onlySchool) {
  const schools = onlySchool ? [onlySchool] : Object.keys(EFC_LOCATIONS);
  const lists = await Promise.all(schools.map(async sc => {
    const key = Deno.env.get('EFC_API_KEY_' + sc.toUpperCase()); if (!key) return [];
    const r = await efcGet(key, `/locations/${EFC_LOCATIONS[sc]}/calendar/sessions?dateFrom=${from}&dateTo=${to}`);
    return recs(r.body).map(x => ({ ...x, _school: sc }));
  }));
  const seen = new Map();
  for (const s of lists.flat()) {
    const name = String(s.name || (s.bookable && s.bookable.name) || '').trim();
    const date = String(s.date || '').slice(0, 10), time = String(s.startTime || '').slice(0, 5);
    if (!name || !date || !time || s.inviteOnly) continue;
    const loc = locName(s) || shown(s._school);
    const k = date + time + name.toLowerCase() + loc;
    const prev = seen.get(k);
    const groups = (s.groups || []).map(g => String(g.name || '').trim());
    if (prev) { prev.ids.push(s.id); if (!prev.accts.includes(s._school)) prev.accts.push(s._school); for (const g of groups) if (!prev.groups.includes(g)) prev.groups.push(g); continue; }
    seen.set(k, { id: s.id, ids: [s.id], accts: [s._school], date, time, name, location: loc, programme: String((s.programme && s.programme.name) || '').trim(), groups });
  }
  return [...seen.values()].sort((a, b) => (a.date + a.time + a.location).localeCompare(b.date + b.time + b.location));
}

// ---------- Who can do which class ----------
const DAN = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9 };
const danOf = belt => { const m = String(belt || '').toLowerCase().match(/(\d+)(?:st|nd|rd|th)\s*dan|\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)\s+dan/); return m ? (+m[1] || DAN[m[2]]) : 0; };
// Taekwondo group words in class names, longest first so "Little Dragons" isn't read as "Dragons"
const TKD_WORDS = [[/mini\s*dragon/i, 'mini dragons'], [/little\s*dragon/i, 'little dragons'], [/dragon/i, 'dragons'], [/ninja/i, 'ninjas'], [/teen/i, 'teens'], [/adult/i, 'adults']];
const low = x => String(x || '').toLowerCase().trim();

// Everything we need about the person: programmes and grade (EFC assessments, synced nightly), groups and gender (EFC member, live),
// club subscriptions, and what they're already booked into.
async function profile(p) {
  const memberId = String(p.efc_key || '').startsWith('efc:') ? String(p.efc_key).slice(4) : '';
  const key = p.school && Deno.env.get('EFC_API_KEY_' + p.school.toUpperCase());
  const [{ data: gr }, { data: clubs }, mem, subs] = await Promise.all([
    db.from('efc_grades').select('programme, belt').eq('member_key', p.efc_key),
    db.from('efc_club_members').select('programme').eq('member_key', p.efc_key),
    key && memberId ? efcGet(key, `/locations/${EFC_LOCATIONS[p.school]}/members/${memberId}`) : { body: null },
    key && memberId ? efcGet(key, `/locations/${EFC_LOCATIONS[p.school]}/members/${memberId}/subscriptions`) : { body: null }
  ]);
  const m = mem.body || {};
  const progs = new Set([...(gr || []).map(g => low(g.programme)), ...(clubs || []).map(c => low(c.programme))].filter(Boolean));
  const groups = new Set((m.groups || []).map(g => low(g.name)));
  const activeSubs = recs(subs.body).filter(x => !x.cancelled && (!x.endDate || x.endDate >= sydToday())).map(x => low(x.description)).join(' | ');
  return { progs, groups, male: low(m.gender) === 'male', dan: Math.max(0, ...(gr || []).map(g => danOf(g.belt))),
    bbcSub: /black belt club|\bbbc\b/.test(activeSubs), mcSub: /master'?s club/.test(activeSubs) };
}

// Some EFC classes have no programme set: work it out from the class name
function progOf(c) {
  const p = low(c.programme), n = low(c.name); if (p) return p;
  if (/kung\s*fu/.test(n)) return 'kung fu';
  if (/kick\s*box/.test(n)) return 'kick boxing';
  if (/bjj|jiu/.test(n)) return /kid/.test(n) ? 'bjj kids' : 'bjj';
  if (/trick/.test(n)) return 'tricking';
  if (/mini\s*dragon/.test(n)) return 'taekwondo - mini dragon';
  if (/little\s*dragon/.test(n)) return 'taekwondo - little dragon';
  if (/black belt club/.test(n)) return 'black belt club';
  if (/master'?s club/.test(n)) return "master's club";
  return 'taekwondo';
}

function canDo(c, pr) {
  const name = low(c.name), prog = progOf(c);
  if (/grading/.test(name)) return false;                                   // staff check these in
  if (/women/.test(name) && pr.male) return false;
  const prep = name.match(/(\d+)(?:st|nd|rd|th)\s*dan\s*prep/);
  if (prep && pr.dan < +prep[1]) return false;
  if (/black belt club/.test(prog) || /black belt club/.test(name)) return pr.progs.has('black belt club') || pr.groups.has('black belt club') || pr.bbcSub;
  if (/master'?s club/.test(prog) || /master'?s club/.test(name)) return pr.progs.has("master's club") || pr.groups.has("master's club") || pr.mcSub;
  if (!pr.progs.has(prog) && !(prog === 'bjj kids' && pr.progs.has('bjj'))) return false;   // only programmes they're enrolled in
  if (/^taekwondo/.test(prog)) {
    let rest = name; const need = [];
    for (const [re, g] of TKD_WORDS) if (re.test(rest)) { need.push(g); rest = rest.replace(re, ' '); }
    if (!need.length) for (const g of c.groups || []) need.push(low(g));   // no group word (Family, Low Impact): the groups EFC lists on the class
    return !need.length || need.some(g => pr.groups.has(g));                 // no groups at all: anyone enrolled
  }
  if (/kung\s*fu/.test(prog)) {
    let need = ['cubs', 'tigers', 'falcons'].filter(g => name.includes(g.slice(0, -1)));
    if (!need.length) need = (c.groups || []).map(low);                     // e.g. "Kung Fu Kids": the groups EFC lists on the class
    return !need.length || need.some(g => pr.groups.has(g));
  }
  return true;                                                              // every other programme: enrolled is enough
}

// Classes they're already booked into at their home school (always shown)
async function bookedIds(p, from, to) {
  const memberId = String(p.efc_key || '').startsWith('efc:') ? String(p.efc_key).slice(4) : '', key = p.school && Deno.env.get('EFC_API_KEY_' + p.school.toUpperCase());
  if (!key || !memberId) return new Set();
  const b = await efcGet(key, `/locations/${EFC_LOCATIONS[p.school]}/members/${memberId}/bookings?startDate=${from}&endDate=${to}&pageSize=200`);
  return new Set(recs(b.body).map(x => String((x.session && x.session.id) || x.sessionId || x.calendarSessionId || '')).filter(Boolean));
}

// What they normally come to, from the last 120 days of sign-ins
async function history(school, key, memberId) {
  const to = sydToday(), from = addDays(to, -120), out = [];
  for (let pg = 1; pg <= 5; pg++) {
    const b = await efcGet(key, `/locations/${EFC_LOCATIONS[school]}/members/${memberId}/bookings?startDate=${from}&endDate=${to}&pageSize=200&pageNumber=${pg}`);
    const rs = recs(b.body); out.push(...rs);
    if (Array.isArray(b.body) || !rs.length || !(b.body.totalRecords > out.length)) break;
  }
  return out.filter(bk => String(bk.date || '').slice(0, 10) <= to && !SKIP.test(bkName(bk)) && (bk.attended || (bk.checkIn && bk.checkIn.status === 'present')))
    .map(bk => ({ date: String(bk.date).slice(0, 10), time: String(bk.startTime || '').slice(0, 5), name: bkName(bk).trim(), location: locName(bk) }));
}

// Their normal day is the weekday they come most; if they do more than one class that day, the last one
function normalClass(past) {
  if (!past.length) return null;
  const byDay = {};
  for (const p of past) { const d = dow(p.date); (byDay[d] = byDay[d] || new Set()).add(p.date); }
  const day = +Object.keys(byDay).sort((a, b) => byDay[b].size - byDay[a].size)[0];
  const onDay = past.filter(p => dow(p.date) === day), count = {};
  for (const p of onDay) { const k = p.time + '|' + p.name; count[k] = (count[k] || 0) + 1; }
  const regular = Object.entries(count).filter(([, n]) => n >= Math.min(2, byDay[day].size)).map(([k]) => k).sort();
  const [time, name] = (regular[regular.length - 1] || Object.keys(count).sort().pop()).split('|');
  const at = onDay.filter(p => p.time === time && p.name === name).map(p => p.location).filter(Boolean);
  return { day, time, name, location: at.sort((a, b) => at.filter(x => x === b).length - at.filter(x => x === a).length)[0] || null };
}

// When they can book: Marrickville (where the awards are) any class still to come, even today;
// every other location from tomorrow, so the admin there has time to bring the award.
const nowHM = () => new Date(Date.now() + 11 * 3600e3).toISOString().slice(11, 16);
const bookable = c => c.location === 'Marrickville' ? (c.date > sydToday() || (c.date === sydToday() && c.time > nowHM())) : c.date > sydToday();

async function handleClasses(tokenStr) {
  const p = await personFor(tokenStr);
  const { data: booking } = await db.from('lsa_presentations').select('class_date, class_time, class_name, location, status').eq('token', p.token).maybeSingle();
  const base = { person_name: p.person_name, years: p.years, school: p.school,
    booking: booking && booking.status !== 'cancelled' ? { date: booking.class_date, time: String(booking.class_time).slice(0, 5), name: booking.class_name, location: booking.location || p.school } : null };
  const from = sydToday(), to = addDays(from, 70);   // 10 weeks ahead (people book around holidays)
  const key = p.school && Deno.env.get('EFC_API_KEY_' + p.school.toUpperCase());
  const memberId = String(p.efc_key || '').startsWith('efc:') ? String(p.efc_key).slice(4) : '';
  const [cls, past, pr, mine] = await Promise.all([upcoming(from, to), key && memberId ? history(p.school, key, memberId).catch(() => []) : [],
    profile(p).catch(() => null), bookedIds(p, from, to).catch(() => new Set())]);
  // No EFC enrolment on file (e.g. staff): fall back to the kinds of class they've signed into
  const known = pr && (pr.progs.size || pr.groups.size);
  const did = new Set(past.map(x => low(x.name)));
  const classes = cls.filter(c => !SKIP.test(c.name) && bookable(c)).filter(c => c.ids.some(id => mine.has(id)) || (known ? canDo(c, pr) : (did.size ? did.has(low(c.name)) : !/grading/i.test(c.name))))
    .map(({ ids, groups, programme, ...c }) => c);
  // Where they actually train: EFC sign-ins don't say which location, so match each class they came to (name, weekday, time)
  // to the location(s) on their EFC account that run it; count only the ones that point to one place.
  const tally = {};
  for (const x of past) {
    const locs = new Set(cls.filter(c => c.accts.includes(p.school) && low(c.name) === low(x.name) && c.time === x.time && dow(c.date) === dow(x.date)).map(c => c.location));
    if (locs.size === 1) { const l = [...locs][0]; tally[l] = (tally[l] || 0) + 1; x.location = l; }
  }
  const trainsAt = Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0] || (p.school ? shown(p.school) : null);
  const norm = normalClass(past);
  let suggestion = null;
  if (norm) {
    const same = c => dow(c.date) === norm.day && low(c.name) === low(norm.name);
    const home = norm.location || trainsAt;   // where they usually do that class, else where they mostly train
    suggestion = classes.find(c => same(c) && c.time === norm.time && c.location === home)
      || classes.find(c => same(c) && c.location === home) || classes.find(c => same(c) && c.time === norm.time) || classes.find(same) || null;
  }
  return json({ ...base, school: p.school ? shown(p.school) : null, trains_at: trainsAt, classes: classes.map(({ accts, ...c }) => c), suggestion: suggestion && (({ accts, ...c }) => c)(suggestion), locations: [...new Set(classes.map(c => c.location))].sort() });
}

async function handleBook(b) {
  const p = await personFor(String(b.token || '').trim());
  const pick = b.book || {};
  if (b.cancel) {
    await db.from('lsa_presentations').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('token', p.token);
    return json({ ok: true, cancelled: true });
  }
  const date = String(pick.date || ''), time = String(pick.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return fail('Pick a class first.');
  const day = await upcoming(date, date);
  const c = day.find(x => x.time === time && low(x.name) === low(pick.name) && (!pick.location || x.location === pick.location));
  if (!c || !bookable(c)) return fail(c && c.location !== 'Marrickville' && c.date === sydToday() ? 'Classes at ' + c.location + ' need to be booked at least a day ahead. Please pick another day.' : 'That class is no longer available. Please pick another.');
  const rec = { token: p.token, member_key: p.member_key, person_name: p.person_name, years: p.years, round: p.round, school: p.school,
    class_date: c.date, class_time: c.time, class_name: c.name, location: c.location, efc_session_id: c.id, was_suggested: !!b.suggested, status: 'booked', admin_texted_at: null, admin_texted_to: null, updated_at: new Date().toISOString() };
  const { error } = await db.from('lsa_presentations').upsert(rec, { onConflict: 'token' });
  if (error) throw new Error('Could not save: ' + error.message);
  return json({ ok: true, booking: { date: c.date, time: c.time, name: c.name } });
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.searchParams.get('test')) return await handleTest();
    if (req.method === 'GET' && url.searchParams.get('who')) return await handleWho(url.searchParams.get('who'));
    if (req.method === 'GET' && url.searchParams.has('classes')) return await handleClasses(url.searchParams.get('classes'));
    if (req.method === 'POST') {
      const b = await req.clone().json().catch(() => ({}));
      if (b && (b.book || b.cancel)) return await handleBook(b);
      if (b && b.merge) {
        const { data: ok } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
        if (ok !== true) return fail('Not allowed.', 403);
        return await handleMerge(!!b.dry);
      }
      return await handleStart(req);
    }
    return fail('Use GET ?who=<token>, GET ?test=1, or POST {token, filename, contentType}.', 405);
  } catch (e) {
    console.error(e);
    return fail(String(e && e.message || e), e && e.status || 500);
  }
});
