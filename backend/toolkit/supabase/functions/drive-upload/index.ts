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
  const { data: row, error } = await db.from('lsa_memory_tokens').select('person_name, years, upload_count').eq('token', tokenStr).maybeSingle();
  if (error) throw new Error('Link check failed: ' + error.message);
  if (!row) return fail('This upload link is not valid or has expired.', 403);

  const filename = cleanName(b.filename) || 'upload';
  const contentType = String(b.contentType || 'application/octet-stream');
  const person = cleanName(`${row.person_name} - ${row.years} years`);

  const token = await accessToken();
  const folderId = await ensureFolder(token, person);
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
// GET  ?classes=<token>             their suggested class + every upcoming class they can do (next 4 weeks)
// POST {token, book:{date,time,name,id}}   save their pick into lsa_presentations (AMA OS reads it)
const EFC_BASE = 'https://api.efcaquila.net/version/1';
const EFC_LOCATIONS = { Marrickville: 'f39cf2f5-a3e0-47bc-97cc-bc05c9b2bc58', Sydenham: '5af07764-95bc-4caf-b889-ba846e409dc5', West: 'eafda575-a10e-4656-a045-8e20201aad40', Concord: '7ca1c142-be41-4d02-b5eb-13534b23043b', Sylvania: 'a5a5ab24-e85d-4e14-ac16-1d9c189ff0dd' };
const SKIP = /grading|private|prep class|trial|camp|holiday|party|seminar|workshop|test/i;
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
  const { data: m } = await db.from('lsa_members').select('location').eq('member_key', t.member_key).maybeSingle();
  const school = m && m.location && EFC_LOCATIONS[m.location] ? m.location : null;
  return { ...t, school };
}

// Upcoming classes at their school, one per name + day + time (EFC lists each room separately)
async function upcoming(school, key, from, to) {
  const r = await efcGet(key, `/locations/${EFC_LOCATIONS[school]}/calendar/sessions?dateFrom=${from}&dateTo=${to}`);
  const seen = new Map();
  for (const s of recs(r.body)) {
    const name = String(s.name || (s.bookable && s.bookable.name) || '').trim();
    const date = String(s.date || '').slice(0, 10), time = String(s.startTime || '').slice(0, 5);
    if (!name || !date || !time || SKIP.test(name)) continue;
    const k = date + time + name.toLowerCase();
    if (!seen.has(k)) seen.set(k, { id: s.id, date, time, name });
  }
  return [...seen.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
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
    .map(bk => ({ date: String(bk.date).slice(0, 10), time: String(bk.startTime || '').slice(0, 5), name: bkName(bk).trim() }));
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
  return { day, time, name };
}

async function handleClasses(tokenStr) {
  const p = await personFor(tokenStr);
  const { data: booking } = await db.from('lsa_presentations').select('class_date, class_time, class_name, status').eq('token', p.token).maybeSingle();
  const base = { person_name: p.person_name, years: p.years, school: p.school,
    booking: booking && booking.status !== 'cancelled' ? { date: booking.class_date, time: String(booking.class_time).slice(0, 5), name: booking.class_name } : null };
  if (!p.school) return json({ ...base, classes: [], suggestion: null, note: 'no school' });
  const key = Deno.env.get('EFC_API_KEY_' + p.school.toUpperCase());
  if (!key) return json({ ...base, classes: [], suggestion: null, note: 'no key' });
  const from = addDays(sydToday(), 1), to = addDays(from, 27);
  const memberId = String(p.member_key || '').replace(/^efc:/, '');
  const [cls, past] = await Promise.all([upcoming(p.school, key, from, to), memberId ? history(p.school, key, memberId).catch(() => []) : []]);
  const mine = new Set(past.map(x => x.name.toLowerCase()));
  const classes = mine.size ? cls.filter(c => mine.has(c.name.toLowerCase())) : cls;
  const norm = normalClass(past);
  let suggestion = null;
  if (norm) suggestion = classes.find(c => dow(c.date) === norm.day && c.time === norm.time && c.name.toLowerCase() === norm.name.toLowerCase())
    || classes.find(c => dow(c.date) === norm.day && c.name.toLowerCase() === norm.name.toLowerCase()) || null;
  return json({ ...base, classes, suggestion, all: !mine.size });
}

async function handleBook(b) {
  const p = await personFor(String(b.token || '').trim());
  const pick = b.book || {};
  if (b.cancel) {
    await db.from('lsa_presentations').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('token', p.token);
    return json({ ok: true, cancelled: true });
  }
  const date = String(pick.date || ''), time = String(pick.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time) || !p.school) return fail('Pick a class first.');
  const key = Deno.env.get('EFC_API_KEY_' + p.school.toUpperCase());
  const day = await upcoming(p.school, key, date, date);
  const c = day.find(x => x.time === time && x.name.toLowerCase() === String(pick.name || '').toLowerCase());
  if (!c || date <= sydToday()) return fail('That class is no longer available. Please pick another.');
  const rec = { token: p.token, member_key: p.member_key, person_name: p.person_name, years: p.years, round: p.round, school: p.school,
    class_date: c.date, class_time: c.time, class_name: c.name, efc_session_id: c.id, was_suggested: !!b.suggested, status: 'booked', updated_at: new Date().toISOString() };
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
      return await handleStart(req);
    }
    return fail('Use GET ?who=<token>, GET ?test=1, or POST {token, filename, contentType}.', 405);
  } catch (e) {
    console.error(e);
    return fail(String(e && e.message || e), e && e.status || 500);
  }
});
