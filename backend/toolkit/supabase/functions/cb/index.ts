// @ts-nocheck
import { NS_TEMPLATES, NS_MASTERS, NS_OATH } from './ns-templates.ts';
// AMA Toolkit: coloured belt grading. Family booking links, and texts to families through GoHighLevel.
//
// Deploy: Edge Functions > name it "cb", paste this file, Deploy, and turn OFF JWT verification for it
// (booking links are opened by families who aren't signed in; staff actions check who is signed in).
// Uses the same GoHighLevel secrets as Black Belt Prep's "ghl" function (Edge Functions > Secrets):
//   GHL_TOKEN, GHL_LOCATION_ID, and optional GHL_TEST = "1" to log texts without sending them.
// Booking: Pressing Book (or paying) books the student straight into their EFC grading session via the EFC Aquila
// integration API - POST /locations/{location_id}/calendar/sessions/{session_id}/{date}/bookings with { memberId } and an
// X-API-KEY header, the key being the student's own school's Supabase secret EFC_API_KEY_<SCHOOL>. The session is chosen by
// the member's school and belt (cb_days.efc_belt_sessions / efc_school_belt_sessions / efc_sessions / efc_session_id); a
// student with no EFC id, no mapped session, or a school whose key isn't set is flagged to book by hand instead.
// Emails (automatic, through GoHighLevel with the same secrets): "booked" when a family books, and "paid and booked" when
// they pay by card or staff record a payment (with Stripe's receipt link). Each goes once per student, to their EFC email.
// Card payments (optional): STRIPE_SECRET_KEY (the same one the polo shirts use) and a Stripe webhook to
//   https://<project>.supabase.co/functions/v1/cb  for checkout.session.completed (+ async_payment_succeeded), with its
//   signing secret saved as STRIPE_WEBHOOK_SECRET_GRADING. Paying marks them paid and books the session; set the EFC grading
//   session to $0 so EFC doesn't charge again. Without the webhook, a payment is still picked up when they come back to the page.
//
// Requests (POST, JSON):
//   { action: 'info', token }               a family's booking link: who, what belt, when, where (no sign-in)
//   { action: 'book', token }               book it, only when there is no fee (no sign-in): with a fee, families pay by card
//   { action: 'record_payment', entry_id, how }  staff: a cash/EFTPOS/bank payment taken by staff; marks paid and books it
//   { action: 'pay', token, back? }         pay the fee by card: returns the Stripe payment page (no sign-in); paying books it
//   Stripe's webhook (has a Stripe-Signature header)
//   { action: 'photo', code | token }       a family's grading photo link (short code from /p#<code>): a short-lived address for the photo (no sign-in)
//   { act: 'amaos-photo', path } + x-amaos-sync-key header  AMA OS: a 1-hour signed URL for a grading photo (amaos-photos-1.sql)
//   { action: 'cleanup' } + x-cb-cron header  the nightly job: delete grading photos older than 30 days (secret in Supabase Vault)
//   { action: 'reply', key, phone, message }  GoHighLevel workflow: a family replied; a YES marks them and texts the booking link
//   { action: 'sequence' } + x-cb-cron header  every 15 minutes: the automated booking sequence (coloured-belts-23.sql).
//        Sends nothing while Settings > Booking sequence is off, except texts a staff call outcome asked for.
//   { action: 'seq_test', code, phone?, email?, entry_id? }  grading staff: send one sequence message to themselves
//   { action: 'seq_run' }                   admins: run the sequence now
//   { action: 'check' }                     staff: is texting set up?
//   { action: 'send', kind, items: [{ entry_id?, member_key, body }] }   staff: text families
//        kind: invite, not_booked, reminder, unpaid, congrats, retest, photo (grading staff); not_ready, bbc_followup (instructors or grading staff)

const API = 'https://services.leadconnectorhq.com';

// Replies: does this text mean yes? ("Yes", "yes please", "Yep!", "Y", "Confirmed", a thumbs up) but not "yes but not this time"
export function isYes(t) {
  const s = String(t || '').trim().toLowerCase();
  if (!s || /\b(no|not|cant|can't|cannot|won't|wont|unable|unsure|maybe)\b/.test(s)) return false;
  return /^(y|ye+s+|yep|yup|yeah|yea|ya|sure|ok|okay|confirm|confirmed|definitely|absolutely|of course|will do)(?![a-z])/u.test(s) || /^\u{1F44D}/u.test(s);
}
// Replies: is this a "no" or "can't make it"? ("No", "Can't make it", "We're away that day", "Is there another day?")
export function isNo(t) {
  const s = String(t || '').trim().toLowerCase().replace(/[‘’]/g, "'");
  if (!s || isYes(s)) return false;
  return /^(no|nope|nah|n)\b/.test(s) || cantMakeIt(s) || /\b(can'?t|cannot|can not|won'?t be able|unable|not able|(another|different|other) (day|time|date|location|school|grading))\b/.test(s);
}
// Replies: the date is the problem, not the grading ("We'll be overseas", "on holiday that week", "can't make that day"): offer other gradings
export function cantMakeIt(t) {
  const s = String(t || '').toLowerCase().replace(/[\u2018\u2019]/g, "'");
  return /\b(away|overseas|holidays?|on vacation|travel+ing|interstate|out of (town|the country|sydney)|not available|unavailable|busy|clash(es|ing)?|can'?t make|cannot make|can not make|won'?t make|not be able to make|(another|different|other) (day|time|date))\b/.test(s);
}
// Replies: they don't want to grade at all ("We don't want to grade this time", "Not grading", "She's stopped", "Not ready",
// "Skip this one", "Next time"). Not "can't make it" or "another day", which are offered other gradings instead.
export function isNotGrading(t) {
  const s = String(t || '').trim().toLowerCase().replace(/[‘’]/g, "'");
  if (!s || /\b(another|different|other)\s+(day|time|date|location|school|grading|session)\b/.test(s)) return false;
  // Left, stopped, injured or paused: not grading even if they also mention being away
  if (/\binjur(ed|y|ies)\b|\bstop(ped)? (attending|coming|training)\b|\b(quit|quitting|withdraw(n|ing)?)\b|\bleft (ama|the club|the academy|martial arts|taekwondo)\b|\bwe'?ve left\b|\b(paus(e|ed|ing)|suspend(ed|ing)?|on hold)\b[^.?!]*\bmembership\b|\bmembership\b[^.?!]*\b(paused|suspended|on hold)\b/.test(s)) return true;
  // "We won't be grading, we'll be overseas": it's the date, so they're offered other gradings instead
  if (cantMakeIt(s)) return false;
  if (/\b(don'?t|do not|doesn'?t|does not|won'?t|wont|will not|not|no longer)\s+(want(ing)?|wanna|going|planning|plan|interested|keen|doing|be doing|ready)\b[^.?!]*\b(grad(e|ing)|test(ing)?|it|this|that)\b/.test(s)) return true;
  if (/\b(not|no)\s+grad(e|ing)\b|\bno for \w+|\binjur(ed|y|ies)\b|\bstop(ped)? (attending|coming|training)\b|\b(not|haven'?t|have not|hasn'?t|has not) (been )?(attending|coming|training)\b|\b(don'?t|do not|doesn'?t) (feel|think)\b[^.?!]*\b(time|ready)\b|\bnot the right time\b|\b(paus(e|ed|ing)|suspend(ed|ing)?|freez(e|ing)|froze|frozen|put on hold|on hold)\b[^.?!]*\b(membership|enrol(l?ment)?|training|classes|lessons)\b|\b(membership|enrol(l?ment)?)\b[^.?!]*\b(paused|suspended|frozen|on hold)\b|\b(won'?t|wont|will not|would not|wouldn'?t|not|no)\s+(be\s+)?grad(e|ing)\b|\bnot (ready|this time|this round)\b|\b(skip|sit out|pass on|miss)\s+(this|the|that)\s+(one|grading|time|round)\b|\bnext (grading|time|round|term|cycle)\b/.test(s)) return true;
  // "She wants to focus and get really good at Blue before trying for Purple", "we'll skip this one", "wait for the next grading"
  if (/\bbefore (trying|going|attempting|moving up|she |he |they )[^.?!]*\b(grad(e|ing)|test(ing)?|belt|purple|green|blue|orange|yellow|red|brown|black|it)\b|\b(skip|sit out|give) (this|the) (one|grading|round)( a miss)?\b|\bwait (until|till|for) (the )?next (one|grading|round|term|time)\b|\bnext (grading|one|round) (instead|then)\b/.test(s)) return true;
  return /\b(quit|quitting|stopped|stopping|leaving|left (the|ama|amaa|the club|the academy|the school|martial arts|taekwondo)\b|we'?ve left|cancel+ing|cancel+ed (her|his|their|the) (membership|enrol)|withdraw(n|ing)?|pulling (him|her|them) out|pulled (him|her|them) out)\b/.test(s);
}
// Replies: they want someone to ring them ("Could I please have a phone call with a staff member today?", "Can someone call me")
export function wantsCall(t) {
  const s = String(t || '').toLowerCase().replace(/[\u2018\u2019]/g, "'");
  return /\b(phone call|call me|call us|call back|callback|ring me|ring us|give (me|us) a (call|ring)|(can|could|would) (someone|somebody|you|a staff member|staff) (please )?(call|ring|phone)|please (call|ring|phone)|(speak|talk|chat) (to|with) (someone|somebody|a staff|staff|a person|an instructor|the instructor|mark|you))\b/.test(s);
}
// Replies: "That's the wrong belt, she's going for Green" / "He's a Blue Belt" / "Should be red two". ladder is the programme's
// belts ({ belt, next_belt }). Returns { belt, as: 'target' | 'current' } for the last belt named, or null if it isn't a belt correction.
export function beltClaim(t, ladder) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[‘’]/g, "'").replace(/\b(red)\s*(2|ii)\b|\b2nd red\b/g, 'red two').replace(/\b(red)\s*(3|iii)\b|\b3rd red\b/g, 'red three').replace(/\s+/g, ' ') + ' ';
  if (!/\b(wrong|mistake|incorrect|actually|should (be|say)|not (a|an|on|the|for)\b|going (for|to)|grading (for|to)|trying (for|to)|up for|go for|currently|already|holding|having|wearing|completed|passed|finished|achieved|earned|graded|is (a|an|on|now)|'s (a|an|on|now)|'re (a|an|on|now)|has (his|her|their|a)|got (his|her|their))\b/.test(s)) return null;
  const names = (ladder || []).map(b => ({ belt: b.belt, key: String(b.belt).toLowerCase().replace(/ belt$/, '') })).sort((a, b) => b.key.length - a.key.length);
  const hits = [];
  for (const n of names) {
    const re = new RegExp('\\b' + n.key.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '(?: belt)?\\b', 'g'); let m;
    while ((m = re.exec(s))) if (!hits.some(h => m.index < h.end && m.index + m[0].length > h.start)) hits.push({ belt: n.belt, start: m.index, end: m.index + m[0].length });
  }
  // "orange not yellow": a belt after "not" is the wrong one, so the claim is the last belt that isn't
  const notNeg = h => !/\bnot (the |a |an |)$/.test(s.slice(Math.max(0, h.start - 10), h.start));
  const kept = hits.sort((a, b) => a.start - b.start).filter(notNeg);
  if (!kept.length) return null;
  const last = kept[kept.length - 1], before = s.slice(Math.max(0, last.start - 40), last.start), after = s.slice(last.end, last.end + 12);
  if (/\b(going|grading|trying|test(ing)?|up|go)\s+(for|to)\s+(the |a |an |his |her |their |)$|\bshould (be|say) (the |a |an |)$|\b(it's|it is|its) (the |a |an |)$|\bfor (his|her|their) $/.test(before)) return { belt: last.belt, as: 'target' };
  if (/(\bis|'s|\bare|'re|\bcurrently|\balready|\bnow|\bon|\bhas|\bgot|\bhaving|\bholding|\bwearing|\bcompleted|\bpassed|\bfinished|\bachieved|\bearned|\bdid|\bdone|\bgraded(?: for| to| in)?|\bwas|\bat)\s+(a |an |on |on a |at |his |her |their |my |our |)$/.test(before) || /^\s*already\b/.test(after)) return { belt: last.belt, as: 'current' };
  return { belt: last.belt, as: 'target' };
}
// Does a reply talk about a belt? A belt colour from the programme's ladder named with "belt", or next to "grading"/"graded".
export function mentionsBelt(t, ladder) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ') + ' ';
  const keys = [...new Set((ladder || []).map(b => String(b.belt).toLowerCase().replace(/ belt$/, '')))].map(k => k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
  if (!keys.length) return false;
  return new RegExp('\\b(' + keys.join('|') + ')( belt|\\s+(grading|grade|graded|tip|stripe))\\b').test(s);
}
// Another grading for this student: a coming day of the same programme, for their belt and age, still open for bookings.
// d.belts (or the belts with an EFC session) says which belts it's for; min_age / max_age split kids' and teens' sessions.
export function fitsDay(d, e, age, from) {
  if (!d || d.bb || d.closed || d.day_id === e.day_id) return false;
  if ((d.programme || 'Taekwondo') !== ((from && from.programme) || 'Taekwondo')) return false;
  if (d.book_by && Date.parse(d.book_by) <= Date.now()) return false;
  const belts = Array.isArray(d.belts) && d.belts.length ? d.belts : (d.efc_belt_sessions && typeof d.efc_belt_sessions === 'object' && Object.keys(d.efc_belt_sessions).length ? Object.keys(d.efc_belt_sessions) : null);
  if (belts && !belts.includes(e.belt_from)) return false;
  if (d.min_age != null || d.max_age != null) {
    if (age == null) return false;
    if (d.min_age != null && age < d.min_age) return false;
    if (d.max_age != null && age > d.max_age) return false;
  }
  return true;
}
export const ALT_DAYS = 3, ALT_VALID_MS = 7 * 864e5;
// Staff marked a student "Can't make grading": the text offering them other days (same reply handling as the automatic offer).
// v = { greet, self, first, orig, days: [line, ...] } where orig/days are already-formatted "Sat 5 Dec 10:00am at AMA Marrickville" lines
export function cantMakeOfferText(v) {
  const n = v.days.length, nums = n === 1 ? 'Reply 1' : `Reply ${v.days.slice(0, -1).map((_, i) => i + 1).join(', ')} or ${n}`;
  const lead = v.self ? `no worries if you can't make your grading${v.orig ? ' on ' + v.orig : ''}. You can grade on another day instead:`
    : `no worries if ${v.first} can't make their grading${v.orig ? ' on ' + v.orig : ''}. ${v.first} can grade on another day instead:`;
  return `Hi ${v.greet}, ${lead}\n${v.days.map((d, i) => `${i + 1}. ${d}`).join('\n')}\n${nums} to switch and we'll send the booking link.${v.orig ? ' Or reply 0 to keep the original date.' : ''} Or call us if none suit. AMA`;
}   // offer up to 3 other gradings; a reply of 1, 2 or 3 works for 7 days
const SITE = 'https://app.train-ama.com/';
// A short url-safe essay token, matching the 12-char shape the prep system (nurture) makes.
const essayToken = () => { const b = crypto.getRandomValues(new Uint8Array(9)); let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 12); };
const firstWord = x => String(x || '').trim().split(/\s+/)[0] || '';
const longDay = ymd => { const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).replace(',', ''); };
const clock = t => { const [h, mi] = String(t).split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(mi || 0).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`; };
// The start time shown for one entry. A grading can run in blocks whose time depends on the belt/rank (belt_times:
// belt -> "HH:MM"; black belt keys by the rank they grade to, otherwise the belt they are on now), falling back to the day's single start_time.
export function entryTime(d, e) { const k = (d && d.bb) ? (e && e.belt_to) : (e && e.belt_from); return (d && d.belt_times && d.belt_times[k]) || (d && d.start_time) || null; }
// The programme name for messages: 'Taekwondo - Little Dragon' reads as 'Little Dragons'
export function progLabel(x) { const t = String(x || 'Taekwondo').trim(); return /little dragon/i.test(t) ? 'Little Dragons' : t; }
export function fillText(tpl, v) { return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => v[k] != null ? v[k] : '').replace(/[ \t]+([.,!])/g, '$1').replace(/ {2,}/g, ' ').trim(); }
// An adult grading themselves is their own contact: address them directly instead of as if to a parent.
export function selfOf(m) {
  if (!m) return false;
  const dob = String(m.date_of_birth || '');
  if (/^\d{4}-\d{2}-\d{2}/.test(dob) && (Date.now() - Date.parse(dob.slice(0, 10))) / 31557600000 >= 18) return true;
  const g = String(m.guardian_name || '').trim().toLowerCase().replace(/\s+/g, ' '), f = String(m.full_name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return !!g && !!f && g === f;
}
// Rewrite a parent-facing message into second person ("your") for an adult grading themselves.
export function adultize(t) {
  return String(t || '')
    .replace(/Congratulations \{first\}!/g, 'Congratulations!')
    .replace(/\{first\}'s/g, 'your')
    .replace(/\{first\} (is|are|was|passed|worked|needs|has|have|will|did)\b/g, (m, v) => 'you ' + ({ is: 'are', are: 'are', was: 'were', passed: 'passed', worked: 'worked', needs: 'need', has: 'have', have: 'have', will: 'will', did: 'did' }[v]))
    // Questions: "How is {first} feeling" -> "How are you feeling", "Has {first} ..." -> "Have you ...", "Does {first}" -> "Do you"
    .replace(/\b(is|was|has|does) \{first\}/gi, (m, v) => { const w = { is: 'are', was: 'were', has: 'have', does: 'do' }[v.toLowerCase()]; return (v[0] === v[0].toUpperCase() ? w[0].toUpperCase() + w.slice(1) : w) + ' you'; })
    .replace(/\{first\}/g, 'you')
    .replace(/\bis now a\b/g, 'are now a')
    .replace(/\bTheir\b/g, 'Your').replace(/\btheir\b/g, 'your')
    .replace(/\bThey'll\b/g, "You'll").replace(/\bthey'll\b/g, "you'll")
    .replace(/\bThey're\b/g, "You're").replace(/\bthey're\b/g, "you're")
    .replace(/\babout (them|\{first\}) being\b/g, 'about being')
    .replace(/\bThey\b/g, 'You').replace(/\bthey\b/g, 'you').replace(/\bthem\b/g, 'you')
    .replace(/(^|[.!?]\s+)you\b/g, (m, p) => p + 'You');
}
// Fill a family template, switching to second person for an adult grading themselves (their greeting becomes their own name).
export function famFill(tpl, m, v) { return selfOf(m) ? fillText(adultize(tpl), { ...v, parent: firstWord(m.full_name || '') }) : fillText(tpl, v); }
export const EFC_LOCATIONS = {
  Marrickville: 'f39cf2f5-a3e0-47bc-97cc-bc05c9b2bc58', Sydenham: '5af07764-95bc-4caf-b889-ba846e409dc5', West: 'eafda575-a10e-4656-a045-8e20201aad40',
  Concord: '7ca1c142-be41-4d02-b5eb-13534b23043b', Sylvania: 'a5a5ab24-e85d-4e14-ac16-1d9c189ff0dd'
};
// Coloured Belts permissions (app_permissions, app 'cb'; supabase/app-permissions.sql). "admin" covers everything.
// Each send is gated by its kind. The split text permissions (text_invite / text_followup / text_result) match the app's
// buttons; 'texts' is the legacy all-texts tick and still works. (Kept in sync with CB_TEXT_PERM in the grading app.)
const KINDS = { invite: ['text_invite', 'texts'], not_booked: ['text_followup', 'texts'], reminder: ['text_invite', 'texts'], unpaid: ['text_followup', 'texts'], congrats: ['text_result', 'texts'], retest: ['text_result', 'texts'], photo: ['text_result', 'results', 'texts'], not_ready: ['text_followup', 'readiness'], bbc_followup: ['text_followup', 'readiness'], makeup: ['text_followup', 'texts'] };
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cb-cron, x-amaos-sync-key, stripe-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const fail = (msg, status = 400) => json({ error: msg }, status);

// Australian numbers to international form: 0412 345 678 -> +61412345678

// ---- Service award replies: read a day and time out of a text ("This sat 10.40 works!", "Friday 4:40pm", "19/12 at 5") ----
export function awardReplyWhen(msg: string, now = new Date()) {
  const s = ' ' + String(msg || '').toLowerCase().replace(/[’']/g, '') + ' ';
  const today = new Date(now.getTime() + 11 * 3600e3).toISOString().slice(0, 10);
  const add = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const wd = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay();
  let date: string | null = null, weekday: number | null = null;
  const DAYS: [RegExp, number][] = [[/\bsun(day)?\b/, 0], [/\bmon(day)?\b/, 1], [/\btue(s|sday)?\b/, 2], [/\bwed(nesday)?\b/, 3], [/\bthu(r|rs|rsday)?\b/, 4], [/\bfri(day)?\b/, 5], [/\bsat(urday)?\b/, 6]];
  for (const [re, n] of DAYS) if (re.test(s)) { weekday = n; break; }
  if (/\btoday\b|\btonight\b/.test(s)) date = today;
  else if (/\btomorrow\b|\btmrw\b|\btmr\b/.test(s)) date = add(today, 1);
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  let m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/) || null;
  let dd = 0, mo = -1;
  if (m) { dd = +m[1]; mo = MON.indexOf(m[2]); }
  else if ((m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/))) { dd = +m[2]; mo = MON.indexOf(m[1]); }
  else if ((m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/))) { dd = +m[1]; mo = +m[2] - 1; }
  else if ((m = s.match(/\b(\d{1,2})(st|nd|rd|th)\b/))) { dd = +m[1]; mo = -2; }
  if (dd >= 1 && dd <= 31) {
    const y = +today.slice(0, 4), cm = +today.slice(5, 7) - 1;
    const tryM = mo === -2 ? [cm, cm + 1] : mo >= 0 ? [mo] : [];
    for (const mm of tryM) { for (const yy of [y, y + 1]) { const d = new Date(Date.UTC(yy, mm, dd)).toISOString().slice(0, 10); if (d >= today && +d.slice(8, 10) === dd) { date = d; break; } } if (date) break; }
  }
  if (!date && weekday != null) { let d = today; for (let i = 0; i < 7; i++) { if (wd(d) === weekday && !(i === 0 && /\bnext\b/.test(s))) break; d = add(d, 1); } if (/\bnext week\b/.test(s)) d = add(d, 7); date = d; }
  // time: needs minutes or am/pm, so a date like "19" isn't read as a time
  let time: string | null = null;
  const t = s.match(/\b(\d{1,2})[:.](\d{2})\s*(am|pm|a\.m|p\.m)?/) || s.match(/\b(\d{1,2})\s*(am|pm)\b/) || s.match(/\b(?:at|@)\s*(\d{1,2})\b(?![\/\d])/);
  if (t) {
    let h = +t[1]; const mins = t[2] && /^\d{2}$/.test(t[2]) ? +t[2] : 0, ap = (t[3] || (t[2] && !/^\d/.test(t[2]) ? t[2] : '') || '').replace('.', '');
    if (/^p/.test(ap) && h < 12) h += 12; else if (/^a/.test(ap) && h === 12) h = 0; else if (!ap && h >= 1 && h <= 7) h += 12;   // classes run ~9am-8pm
    if (h <= 23 && mins < 60) time = String(h).padStart(2, '0') + ':' + String(mins).padStart(2, '0');
  }
  const location = awardLoc(s);
  const part = /\bmorning\b|\bam class\b/.test(s) ? 'am' : /\bafternoon\b|\barvo\b/.test(s) ? 'pm' : /\bevening\b|\bnight\b|\btonight\b/.test(s) ? 'eve' : null;
  const words = s.replace(/[^a-z ]/g, ' ').split(/\s+/).filter(x => x.length >= 4).map(x => x.replace(/s$/, ''));
  if (!date && !time) return null;
  return { date, time, location, part, words };
}
// A location named in a reply ("syd", "marrickville", "auburn"...)
export function awardLoc(msg: string) {
  const s = ' ' + String(msg || '').toLowerCase() + ' ';
  const LOCS: [RegExp, string][] = [[/\bmarr?ick|\bmville\b/, 'Marrickville'], [/\bsyd(enham)?\b|\bsydneham\b/, 'Sydenham'], [/\bconc(ord)?\b/, 'Concord'], [/\bauburn\b|\bwest\b/, 'Auburn'], [/\bsylv(ania)?\b/, 'Sylvania']];
  for (const [re, l] of LOCS) if (re.test(s)) return l;
  return null;
}
// Pick the class a reply means from their own list. one: the class to book; day: that day's classes when it's not clear.
export function awardMatch(classes: any[], w: { date: string | null, time: string | null, location?: string | null, part?: string | null }, home: string | null) {
  const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  let pool = classes.slice();
  if (w.date) pool = pool.filter(c => c.date === w.date);
  // a class named in the reply ("adult class", "black belt club"): keep the classes whose name it matches
  const GENERIC = new Set(['clas', 'class', 'club', 'martial', 'art', 'arts', 'only', 'family', 'session']);
  if ((w as any).words && (w as any).words.length) {
    const ws = new Set((w as any).words);
    const hit = pool.filter(c => String(c.name).toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(x => x.length >= 4).map(x => x.replace(/s$/, '')).some(x => !GENERIC.has(x) && ws.has(x)));
    // with a time given, only narrow by name when the named class is at that time
    if (hit.length && (!w.time || hit.some(c => Math.abs(mins(c.time) - mins(w.time!)) <= 10))) pool = hit;
  }
  if (w.part && !w.time) { const inPart = (c: any) => w.part === 'am' ? mins(c.time) < 720 : w.part === 'pm' ? mins(c.time) >= 720 && mins(c.time) < 1020 : mins(c.time) >= 1020; const p = pool.filter(inPart); if (p.length) pool = p; }
  else if (w.time) { const first = pool.filter(c => Math.abs(mins(c.time) - mins(w.time!)) <= 10)[0]; pool = first ? pool.filter(c => c.date === first.date) : []; }
  const day = pool.slice();
  if (!pool.length) return { one: null, day: [], why: 'no class that day' };
  if (w.time) { const exact = pool.filter(c => c.time === w.time); pool = exact.length ? exact : pool.filter(c => Math.abs(mins(c.time) - mins(w.time!)) <= 10); }
  if (w.location) { const l = pool.filter(c => c.location === w.location); if (l.length) pool = l; }
  // the same class at more than one location: take where they train if it's one of them, otherwise ask which
  if (w.time && new Set(pool.map(c => c.location)).size > 1) {
    const h = home ? pool.filter(c => c.location === home) : [];
    if (h.length) pool = h;
    else { const byLoc = new Map(); for (const c of pool) if (!byLoc.has(c.location)) byLoc.set(c.location, c); return { one: null, day, ask: [...byLoc.values()], why: 'which location' }; }
  }
  if (pool.length > 1 && home) { const h = pool.filter(c => c.location === home); if (h.length) pool = h; }
  if (pool.length > 1 && !w.time) return { one: null, day, why: 'more than one class that day' };
  if (pool.length > 1) { const names = new Set(pool.map(c => c.name.toLowerCase())); if (names.size > 1) return { one: null, day, why: 'more than one class at that time' }; }
  if (!pool.length) return { one: null, day, why: 'no class at that time' };
  // never book them somewhere they don't train unless they named that location (e.g. their own location is full or same-day)
  if (home && !w.location && pool[0].location !== home) return { one: null, day: [], why: 'only at ' + pool[0].location + ', they train at ' + home };
  return { one: pool[0], day, why: null };
}

export function phoneE164(p) {
  let s = String(p || '').replace(/[^\d+]/g, '');
  if (!s) return null;
  if (s.startsWith('+')) return /^\+\d{8,15}$/.test(s) ? s : null;
  if (s.startsWith('61') && s.length >= 11) return '+' + s;
  if (s.startsWith('0') && s.length === 10) return '+61' + s.slice(1);
  if (s.length === 9 && s.startsWith('4')) return '+61' + s;
  return null;
}
const first = n => String(n || '').trim().split(/\s+/)[0] || '';
// A student's home school: from EFC, or from the EFC reference (AU-023 Marrickville, 256 Sydenham, 257 West, 258 Concord, 3096 Sylvania)
const REF_SCHOOL = { '023': 'Marrickville', '256': 'Sydenham', '257': 'West', '258': 'Concord', '3096': 'Sylvania' };
export const refSchool = ref => REF_SCHOOL[String(ref || '').split('-')[1]] || null;
// Where a school's students grade, when it isn't their own school. Sydenham students grade at AMA Marrickville, but are
// still booked into EFC under Sydenham (their own school's session and EFC location); this only changes what families are told.
export const GRADING_VENUE = { Sydenham: 'Marrickville' };
// Display-only rename: families and staff see this name; the stored school key stays the same (EFC mapping, references).
export const SCHOOL_LABEL = { West: 'Auburn' };
export const schoolLabel = s => SCHOOL_LABEL[s] || s || '';
export const venueOf = school => { const v = GRADING_VENUE[school] || school || ''; return SCHOOL_LABEL[v] || v; };
// Replies: "I normally do Leon's grading at Sylvania" / "Can she grade at Concord instead?". Returns the school they want to grade
// at (as a grading venue), or null. A school after "not" / "don't attend" / "no longer" is one they don't want.
const SCHOOL_WORDS = [['Marrickville', /\bmarrickville\b/g], ['Sydenham', /\bsydenham\b/g], ['Concord', /\bconcord\b/g], ['Sylvania', /\bsylvania\b/g],
  ['West', /\bauburn\b|\bama west\b|\b(?:at|in|to) west\b/g]];
export function schoolClaim(t, current) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ') + ' ';
  const want = new Set();
  for (const [school, re] of SCHOOL_WORDS) {
    re.lastIndex = 0; let m;
    while ((m = re.exec(s))) {
      const before = s.slice(Math.max(0, m.index - 40), m.index);
      if (/\b(not|don'?t|do not|doesn'?t|no longer|never|stopped|left|moved from|instead of|rather than)\b[^.?!,]*$/.test(before)) continue;
      want.add(venueOf(school));
    }
  }
  const list = [...want].filter(x => x !== venueOf(current || ''));
  return list.length === 1 && want.size === 1 ? list[0] : null;
}
// Where a student grades, as families are told. A black belt grading is held at the day's venue (AMA Sydenham) for every
// school, while each student is still booked into EFC under their own school's session (bookEntry). A coloured belt day is at
// the day's school, with a school's own venue swapped in if it grades elsewhere.
// Sydenham's Taekwondo coloured belts grade at Marrickville; black belt days and other programs (Kung Fu, Kickboxing...) are held where the day says
export const whereOf = (e, d) => (d && (d.bb || (d.programme && !/^Taekwondo/.test(d.programme)))) ? schoolLabel(d.location || '') : venueOf((d && d.location) || '');
const tokenOk = t => /^[A-Za-z0-9_-]{8,72}$/.test(String(t || ''));   // short url-safe tokens, and the old 64-hex ones
const STRIPE = 'https://api.stripe.com/v1';
const BOOK_PAGE = 'https://app.train-ama.com/grading/coloured-belts/book/';
// Where Stripe sends families back: the booking page they came from, on AMA's own sites only
export function backTo(u) {
  try { const x = new URL(String(u || '')); if (x.protocol === 'https:' && /(^|\.)(app\.train-ama\.com|theggatonklenner\.github\.io|australianmartialarts\.com\.au)$/.test(x.hostname)) return x.origin + x.pathname; } catch (e) { /* not a URL */ }
  return BOOK_PAGE;
}
// Stripe's form encoding, with nested keys: { a: { b: 1 } } -> a[b]=1
function form(obj, pre = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    const key = pre ? `${pre}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
// Stripe-Signature: t=<time>,v1=<HMAC-SHA256 of "<time>.<body>"> (within 5 minutes)
export async function signatureOk(body, header, secret, now = Date.now()) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(String(header).split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = String(header).split(',').map(p => p.trim()).filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(now / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)));
  return sigs.some(s => s.length === want.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ want.charCodeAt(i)), 0) === 0);
}

// The booking and payment emails: a branded layout that works in email apps (tables and inline styles only)
const LOGO = 'https://app.train-ama.com/icons/ama-id-cards.png';
const BRING = 'Full long-sleeve uniform\nBelt\nDrink bottle';
export function buildEmail(kind, v) {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const paid = kind === 'email_paid';
  const ink = '#1c1c1c', gold = '#FFD200', green = '#0B6A35', night = '#0E0E0E', cream = '#F4F2EC', creamLine = '#E3DFD4';
  const subject = paid ? `Payment received: ${v.kid}'s grading on ${v.when}` : `Grading booked: ${v.kid}, ${v.when}`;
  const eyebrow = paid ? 'Payment received' : 'Booking confirmed';
  const heading = paid ? 'Paid & booked.' : 'You\'re booked in.';
  const intro = paid ? `Thank you, we've received your payment for ${v.kid}'s grading. Here are the details for the day.` : `${v.kid} is booked in to grade. Here are the details for the day.`;
  const rows = [['Student', v.student], ['Grading for', v.belt], ['Date', v.when], ...(v.time ? [['Time', v.time]] : []), ['Where', `AMA ${v.school}`],
    ...(paid ? [['Paid', `${v.amount != null && v.amount !== '' ? '$' + Number(v.amount).toFixed(2) : 'Yes'}${v.how ? ' (' + v.how + ')' : ''}`]] : [])];
  const bring = String(v.bring || BRING).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const tel = String(v.phone || '').replace(/[^\d+]/g, '');
  // When they have more than one grading still to come (a double grading), list them all so the confirmation shows both.
  const up = (v.upcoming || []).filter(Boolean);
  const upHtml = up.length > 1 ? `<tr><td class="pad" style="padding:26px 32px 4px;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;">Your upcoming gradings</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;font-family:Arial,Helvetica,sans-serif;">${up.map(u => `<tr><td style="padding:8px 0;border-bottom:1px solid ${creamLine};"><span style="font-size:14px;color:#1c1c1c;font-weight:bold;">${esc(u.belt)}</span> <span style="font-size:13px;color:#555;">&mdash; ${esc(u.when)}${u.time ? ' at ' + esc(u.time) : ''}, AMA ${esc(u.where)}</span><br><span style="font-size:13px;color:#666;">${esc(u.status)}${u.link ? `: <a href="${esc(u.link)}" style="color:${green};font-weight:bold;">book &amp; pay</a>` : ''}</span></td></tr>`).join('')}</table></td></tr>` : '';
  const upText = up.length > 1 ? ['', 'Your upcoming gradings:', ...up.map(u => `- ${u.belt}: ${u.when}${u.time ? ' at ' + u.time : ''}, AMA ${u.where} (${u.status}${u.link ? ' — ' + u.link : ''})`)] : [];
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title>
<style>@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&display=swap');body{margin:0;padding:0;background:#E9E6DE;}a{color:${green};}@media (max-width:620px){.wrap{width:100%!important;}.pad{padding-left:22px!important;padding-right:22px!important;}.hero-title{font-size:34px!important;}}</style></head>
<body style="margin:0;padding:0;background:#E9E6DE;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(intro)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9E6DE;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:4px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:${ink};">
  <tr><td style="background:${night};padding:26px 40px 22px;" align="center">
    <img src="${LOGO2}" width="72" alt="Australian Martial Arts Academy" style="display:block;width:72px;height:auto;border:0;margin:0 auto;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-weight:600;font-size:15px;letter-spacing:4px;color:#FFFFFF;padding-top:12px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="font-weight:bold;font-size:10px;letter-spacing:3px;color:${gold};padding-top:6px;">Sydney &middot; Since 1982</div></td></tr>
  <tr><td style="padding:0;" align="center"><img src="${HERO2}" width="600" alt="AMA grading" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>
  <tr><td class="pad" style="background:${night};padding:22px 32px 26px;">
    <div style="color:${gold};font-size:12px;letter-spacing:3px;text-transform:uppercase;font-weight:bold;">${esc(eyebrow)}</div>
    <div class="hero-title" style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-weight:700;font-size:40px;line-height:1.05;text-transform:uppercase;margin-top:8px;">${esc(heading)}</div></td></tr>
  <tr><td class="pad" style="padding:30px 32px 6px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Hi ${esc(v.parent)},</p>
    <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">${esc(intro)}</p></td></tr>
  <tr><td class="pad" style="padding:18px 32px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${cream};border-radius:10px;border:1px solid ${creamLine};"><tr><td style="padding:6px 20px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:Arial,Helvetica,sans-serif;">
      ${rows.map(([k, x]) => `<tr><td style="font-size:13px;color:#666;padding:9px 0;width:38%;">${esc(k)}</td><td style="font-size:14px;color:#1c1c1c;font-weight:bold;padding:9px 0;">${esc(x)}</td></tr>`).join('')}
      </table></td></tr></table></td></tr>
  ${v.receipt ? `<tr><td class="pad" align="center" style="padding:18px 32px 0;"><a href="${esc(v.receipt)}" style="display:inline-block;background:${green};color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:14px;padding:11px 24px;border-radius:8px;">View your receipt</a></td></tr>` : ''}
  ${upHtml}
  <tr><td class="pad" style="padding:26px 32px 4px;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;">What to bring</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:8px;">${bring.map(b => `<tr><td valign="top" style="color:${green};font-weight:bold;padding:3px 10px 3px 0;">&#10003;</td><td style="font-size:14px;color:#333;padding:3px 0;">${esc(b)}</td></tr>`).join('')}</table>
    <p style="margin:16px 0 0;font-size:14px;line-height:1.55;color:#555;">Please arrive 15 minutes early. Good luck, ${esc(v.kid)}! Family and friends are welcome to come and watch.</p></td></tr>
  <tr><td style="background:${night};padding:22px 32px;" align="center">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:14px;letter-spacing:2px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="color:#9aa39a;font-size:13px;margin-top:8px;line-height:1.5;">Questions? Call us on ${tel ? `<a href="tel:${esc(tel)}" style="color:${gold};text-decoration:none;">${esc(v.phone)}</a>` : esc(v.phone || 'the front desk')}<br>AMA ${esc(v.school)}</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${v.parent},`, intro, ...rows.map(([k, x]) => `${k}: ${x}`), ...(v.receipt ? [`Your receipt: ${v.receipt}`] : []), ...upText,
    'What to bring:', ...bring.map(b => '- ' + b), 'Please arrive 15 minutes early.', `Questions? Call us on ${v.phone || 'the front desk'}.`, `AMA ${v.school}`].join('\n');
  return { subject, html, text };
}

// Grading video for the belt the student is on now (Taekwondo + Little Dragons; blank for programmes without one). Same as the app (update 15).
const GRADING_VIDEOS = {
  'White Belt': 'https://youtu.be/rEz_0Fru2xQ', 'Yellow Belt': 'https://youtu.be/dWmyzrtqTG8', 'Orange Belt': 'https://youtu.be/-ioyCHMzIYA',
  'Green Belt': 'https://youtu.be/EMJOGc1CFB0', 'Blue Belt': 'https://youtu.be/3p4Mw9OPo0U', 'Purple Belt': 'https://youtu.be/JrKEaXUj698',
  'Brown Belt': 'https://youtu.be/AygN5MoWv_M', 'Red Belt': 'https://youtu.be/qPwhLvx5UOY', 'Red Two Belt': 'https://youtu.be/6Ero56Plb_I',
  'Red Three Belt': 'https://youtu.be/LUKU_llSB-Y'
};
// The results email after a congratulations text (one-grading-text): next belt, classes needed, video, photo. Used by send and congrats_test.
export function resultsEmail(e, m, prog, b) {
  const ageOf = m => (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor((Date.now() - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
  const first = firstWord(e.full_name), adult = (ageOf(m) ?? 0) >= 18 || !m.guardian_name, n = b.classes_needed, wk = Math.max(1, Math.ceil(n / Math.max(1, b.weeks_between || 13)));
  const perWeek = wk === 1 ? 'about one class a week' : `about ${wk} classes a week`, train = wk === 1 ? 'Train at least once a week, every week.' : `Train ${wk} times a week, every week.`;
  const video = videoForBelt(prog, e.belt_to), photo = e.photo_path ? (e.photo_code ? SITE + 'p#' + e.photo_code : SITE + 'grading/coloured-belts/photo/#t=' + e.token) : '';
  const subject = `${first}'s next step: ${b.next_belt}`;
  const text = [
    adult ? `Hi ${first},` : `Hi ${firstWord(m.guardian_name) || 'there'},`,
    adult ? `Congratulations again on your grading. You're now ${/^[aeiou]/i.test(e.belt_to) ? 'an' : 'a'} ${e.belt_to}, and the whole team is proud of the work that went into it.` : `Congratulations again on ${first}'s grading. ${first} is now ${/^[aeiou]/i.test(e.belt_to) ? 'an' : 'a'} ${e.belt_to}, and the whole team is proud of the work that went into it.`,
    `## What's next: ${b.next_belt}`,
    adult ? `The next grading is at the end of next term. To be ready, you need at least ${n} classes before then. That's ${perWeek}, so a steady routine gets you there comfortably.` : `The next grading is at the end of next term. To be ready, ${first} needs at least ${n} classes before then. That's ${perWeek}, so a steady routine gets there comfortably.`,
    `## How to get there`,
    `- ${train} Steady training matters more than catching up just before grading.`,
    video ? `- Watch the grading video and practise at home.` : '',
    adult ? `- Ask your instructor what to work on. They'll give you one or two things to focus on this term.` : `- Ask the instructor what to work on. They'll give ${first} one or two things to focus on this term.`,
    video ? `[Watch the grading video](${video})` : '',
    `## What the instructors look for at grading`,
    `We look at coordination, technique, confidence, discipline and focus, through the skills in the belt requirements: hand techniques, kicks, kickboxing, self defence, 1-step sparring, pad sparring and non-contact sparring.`,
    photo ? `[${adult ? 'See your grading photo' : `See ${first}'s grading photo`}](${photo})` : '',
    `See you on the mats,`, `The AMA Team`].filter(Boolean).join('\n');
  return { subject, text, mail: buildSeqEmail(subject, text) };
}

export function videoForBelt(programme, belt) {
  const prog = programme || '';
  if (/little dragon/i.test(prog)) return GRADING_VIDEOS['White Belt'];
  if (prog && prog !== 'Taekwondo') return '';
  const b = String(belt || '').replace(/\s+/g, ' ').trim();
  const key = Object.keys(GRADING_VIDEOS).find(k => k.toLowerCase() === (/belt$/i.test(b) ? b : b + ' Belt').toLowerCase());
  return key ? GRADING_VIDEOS[key] : '';
}
// The optional Colour Belt Prep Session (same details as the app, update 15). Shown until bookings close, then left out.
const PREP = { closes: '2026-11-19', url: 'https://train.australianmartialarts.com.au/colour-belt-prep',
  text: 'A 2-hour workshop with Mr Mark and Master Hakan covering only grading material, on Sunday 22 November at AMA Marrickville. Students from every AMA school are welcome.' };
function prepUrlFor(age) { return PREP.url + (age == null ? '' : age >= 13 ? '?s=teens' : '?s=kids'); }

// ID card photo request (AMA ID Cards > Ask for photo): a text and an AMA house-style email with a link to upload a photo.
// v = { first, parent (set for under-18s: worded for the parent), link, phone }
export function buildPhotoRequest(v) {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kid = !!v.parent, greet = kid ? v.parent : v.first;
  const sms = kid
    ? `Hi ${v.parent}, we need a photo of ${v.first} for their AMA black belt ID card. You can upload one here: ${v.link} Thank you! - AMA`
    : `Hi ${v.first}, we need a photo for your AMA black belt ID card. You can upload one here: ${v.link} Thank you! - AMA`;
  const subject = kid ? `A photo of ${v.first} for their black belt ID card` : 'A photo for your black belt ID card';
  const p1 = kid ? `We need a photo of ${v.first} for their AMA black belt ID card. It only takes a minute: tap the button below, take or choose a photo, and send it.` : 'We need a photo for your AMA black belt ID card. It only takes a minute: tap the button below, take or choose a photo, and send it.';
  const tips = ['Head and shoulders, looking straight at the camera', 'A plain, light background, like a wall', 'Good light on the face, no hats or sunglasses', 'Wearing the uniform (dobok) if possible'];
  const ink = '#1c1c1c', gold = '#FFD200', green = '#0B6A35', night = '#0E0E0E', cream = '#F4F2EC', creamLine = '#E3DFD4', tel = String(v.phone || '').replace(/[^\d+]/g, '');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title>
<style>@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&display=swap');body{margin:0;padding:0;background:#E9E6DE;}a{color:${green};}@media (max-width:620px){.wrap{width:100%!important;}.pad{padding-left:22px!important;padding-right:22px!important;}.hero-title{font-size:34px!important;}}</style></head>
<body style="margin:0;padding:0;background:#E9E6DE;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(p1)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9E6DE;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:4px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:${ink};">
  <tr><td style="background:${night};padding:26px 40px 22px;" align="center">
    <img src="${LOGO2}" width="72" alt="Australian Martial Arts Academy" style="display:block;width:72px;height:auto;border:0;margin:0 auto;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-weight:600;font-size:15px;letter-spacing:4px;color:#FFFFFF;padding-top:12px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="font-weight:bold;font-size:10px;letter-spacing:3px;color:${gold};padding-top:6px;">Sydney &middot; Since 1982</div></td></tr>
  <tr><td class="pad" style="background:${night};padding:10px 32px 28px;">
    <div style="color:${gold};font-size:12px;letter-spacing:3px;text-transform:uppercase;font-weight:bold;">Black belt ID card</div>
    <div class="hero-title" style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-weight:700;font-size:40px;line-height:1.05;text-transform:uppercase;margin-top:8px;">${kid ? esc(`We need a photo of ${v.first}.`) : 'We need your photo.'}</div></td></tr>
  <tr><td class="pad" style="padding:30px 32px 4px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Hi ${esc(greet)},</p>
    <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">${esc(p1)}</p></td></tr>
  <tr><td class="pad" align="center" style="padding:22px 32px 6px;"><a href="${esc(v.link)}" style="display:inline-block;background:${green};color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:16px;padding:14px 30px;border-radius:8px;">${kid ? esc(`Upload ${v.first}'s photo`) : 'Upload my photo'}</a></td></tr>
  <tr><td class="pad" style="padding:22px 32px 0;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;">For a good photo</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;background:${cream};border-radius:10px;border:1px solid ${creamLine};"><tr><td style="padding:10px 18px;">
      ${tips.map(t => `<div style="font-size:15px;line-height:1.5;color:#333;padding:5px 0;">&#10003;&nbsp; ${esc(t)}</div>`).join('')}</td></tr></table></td></tr>
  <tr><td class="pad" style="padding:20px 32px 28px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Thank you,<br><b>Australian Martial Arts Academy</b></p></td></tr>
  <tr><td style="background:${night};padding:22px 32px;" align="center">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:14px;letter-spacing:2px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="color:#9aa39a;font-size:13px;margin-top:8px;line-height:1.5;">Questions? Call us on ${tel ? `<a href="tel:${esc(tel)}" style="color:${gold};text-decoration:none;">${esc(v.phone)}</a>` : esc(v.phone || 'the front desk')}</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${greet},`, '', p1, '', `Upload the photo: ${v.link}`, '', 'For a good photo:', ...tips.map(t => '- ' + t), '', 'Thank you,', 'Australian Martial Arts Academy'].join('\n');
  return { sms, subject, html, text };
}

// The grading helper invitation (Grading Helpers admin > Invite > Send): a text and an AMA house-style email with the
// helper's personal sign-up link. v = { first, parent (set when they're under 18: worded for the parent), link, phone, days:[{ day, date, mon, where, time, belts }], more }
export function buildHelperInvite(v) {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kid = !!v.parent, who = kid ? v.first : 'you', whose = kid ? `${v.first}'s` : 'your';
  const sms = kid
    ? `Hi ${v.parent}, we'd love ${v.first}'s help at our coloured belt gradings over the next few weeks. They can pick the gradings they can help at here: ${v.link} Thank you! - AMA`
    : `Hi ${v.first}, we'd love your help at our coloured belt gradings over the next few weeks. Pick the gradings you can help at here: ${v.link} Thank you! - AMA`;
  const subject = kid ? `${v.first}'s invitation to help at our coloured belt gradings` : 'Help at our coloured belt gradings';
  const greet = kid ? v.parent : v.first;
  const p1 = kid ? `We'd love ${v.first}'s help at our coloured belt gradings over the next few weeks. Helping out is a great way to give back to the younger students, and seeing a grading from the other side is great experience for ${v.first}'s own.`
    : "We'd love your help at our coloured belt gradings over the next few weeks. Helping out is a great way to give back to the younger students, and seeing a grading from the other side is great experience for your own.";
  const p2 = kid ? `${v.first}'s personal link shows the gradings that still need helpers. They can pick as many as they like.` : 'Your personal link shows the gradings that still need helpers. Pick as many as you like.';
  const days = v.days || [], tel = String(v.phone || '').replace(/[^\d+]/g, '');
  const ink = '#1c1c1c', gold = '#FFD200', green = '#0B6A35', night = '#0E0E0E', cream = '#F4F2EC', creamLine = '#E3DFD4';
  const btn = (label) => `<a href="${esc(v.link)}" style="display:inline-block;background:${green};color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:16px;padding:14px 30px;border-radius:8px;">${esc(label)}</a>`;
  const dayRows = days.map((d, i) => `<tr><td style="padding:11px 0;${i ? `border-top:1px solid ${creamLine};` : ''}width:58px;" valign="top">
      <table role="presentation" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid ${creamLine};border-radius:8px;width:48px;"><tr><td align="center" style="padding:5px 0;font-family:Arial,Helvetica,sans-serif;line-height:1.1;">
        <div style="font-size:10px;font-weight:bold;letter-spacing:1px;color:${green};text-transform:uppercase;">${esc(d.day)}</div><div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:20px;font-weight:700;color:${ink};">${esc(d.date)}</div><div style="font-size:10px;font-weight:bold;letter-spacing:1px;color:#666;text-transform:uppercase;">${esc(d.mon || '')}</div></td></tr></table></td>
    <td style="padding:11px 0 11px 12px;${i ? `border-top:1px solid ${creamLine};` : ''}font-family:Arial,Helvetica,sans-serif;" valign="middle">
      <div style="font-size:15px;font-weight:bold;color:${ink};">AMA ${esc(d.where)}${d.time ? ' &middot; ' + esc(d.time) : ''}</div>${d.belts ? `<div style="font-size:13px;color:#666;margin-top:2px;">${esc(d.belts)}</div>` : ''}</td></tr>`).join('');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title>
<style>@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&display=swap');body{margin:0;padding:0;background:#E9E6DE;}a{color:${green};}@media (max-width:620px){.wrap{width:100%!important;}.pad{padding-left:22px!important;padding-right:22px!important;}.hero-title{font-size:34px!important;}}</style></head>
<body style="margin:0;padding:0;background:#E9E6DE;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(p1)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9E6DE;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:4px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:${ink};">
  <tr><td style="background:${night};padding:26px 40px 22px;" align="center">
    <img src="${LOGO2}" width="72" alt="Australian Martial Arts Academy" style="display:block;width:72px;height:auto;border:0;margin:0 auto;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-weight:600;font-size:15px;letter-spacing:4px;color:#FFFFFF;padding-top:12px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="font-weight:bold;font-size:10px;letter-spacing:3px;color:${gold};padding-top:6px;">Sydney &middot; Since 1982</div></td></tr>
  <tr><td style="padding:0;" align="center"><img src="${HERO2}" width="600" alt="AMA students and instructor" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>
  <tr><td class="pad" style="background:${night};padding:22px 32px 26px;">
    <div style="color:${gold};font-size:12px;letter-spacing:3px;text-transform:uppercase;font-weight:bold;">Grading helpers</div>
    <div class="hero-title" style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-weight:700;font-size:40px;line-height:1.05;text-transform:uppercase;margin-top:8px;">${kid ? esc(`We'd love ${v.first}'s help.`) : "We'd love your help."}</div></td></tr>
  <tr><td class="pad" style="padding:30px 32px 4px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Hi ${esc(greet)},</p>
    <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">${esc(p1)}</p>
    <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">${esc(p2)}</p></td></tr>
  <tr><td class="pad" align="center" style="padding:22px 32px 6px;">${btn(kid ? `Pick ${v.first}'s gradings` : 'Pick my gradings')}</td></tr>
  ${days.length ? `<tr><td class="pad" style="padding:22px 32px 0;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;">Gradings that need helpers</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;background:${cream};border-radius:10px;border:1px solid ${creamLine};"><tr><td style="padding:4px 18px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${dayRows}</table></td></tr></table>
    ${v.more ? `<p style="margin:10px 0 0;font-size:13px;color:#666;">And ${v.more} more on ${whose} list.</p>` : ''}</td></tr>` : ''}
  <tr><td class="pad" style="padding:20px 32px 28px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Thank you,<br><b>Australian Martial Arts Academy</b></p></td></tr>
  <tr><td style="background:${night};padding:22px 32px;" align="center">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:14px;letter-spacing:2px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="color:#9aa39a;font-size:13px;margin-top:8px;line-height:1.5;">Questions? Call us on ${tel ? `<a href="tel:${esc(tel)}" style="color:${gold};text-decoration:none;">${esc(v.phone)}</a>` : esc(v.phone || 'the front desk')}</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${greet},`, '', p1, '', p2, '', `Pick ${kid ? v.first + "'s" : 'your'} gradings: ${v.link}`, '',
    ...(days.length ? ['Gradings that need helpers:', ...days.map(d => `- ${d.day} ${d.date} ${d.mon || ''}: AMA ${d.where}${d.time ? ' at ' + d.time : ''}${d.belts ? ' (' + d.belts + ')' : ''}`), ...(v.more ? [`And ${v.more} more.`] : []), ''] : []),
    'Thank you,', 'Australian Martial Arts Academy'].join('\n');
  return { sms, subject, html, text, who };
}

// The family grading invitation email, in AMA's house style (matches Mark's GHL template: black header, Oswald, #FFD200 gold, green buttons).
// v = { parent, school, phone, bring:[], prepOpen, prepUrl, children:[{ first, beltTo, programme, when, where, bookUrl, videoUrl }] }
const LOGO2 = 'https://www.australianmartialarts.com.au/wp-content/uploads/2019/12/logo1.png';
const HERO2 = 'https://www.australianmartialarts.com.au/wp-content/uploads/2026/09/Marrickville-Martial-Arts-Students-breaking-a-board-with-instructor.png';
export function buildGradingInvite(v) {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kids = v.children || [];
  const only = kids.length === 1 ? kids[0].first : null;
  const subject = only ? `${only}'s grading invitation — AMA ${v.school}` : `Grading invitation for your family — AMA ${v.school}`;
  const card = c => `<tr><td class="pad" style="padding:${kids.indexOf(c) ? 14 : 22}px 32px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F2EC;border-radius:10px;border:1px solid #E3DFD4;"><tr><td style="padding:18px 20px;">
      <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:20px;font-weight:600;text-transform:uppercase;letter-spacing:.5px;color:#14321f;">${esc(c.first)}</div>
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#555;margin-top:2px;">Grading for their <b style="color:#1c1c1c;">${esc(c.beltTo)}</b>${c.programme ? ` in <b style="color:#1c1c1c;">${esc(progLabel(c.programme))}</b>` : ''}</div>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:12px;font-family:Arial,Helvetica,sans-serif;">
        <tr><td style="font-size:13px;color:#666;padding:2px 0;width:70px;">When</td><td style="font-size:14px;color:#1c1c1c;font-weight:bold;padding:2px 0;">${esc(c.when)}</td></tr>
        <tr><td style="font-size:13px;color:#666;padding:2px 0;">Where</td><td style="font-size:14px;color:#1c1c1c;font-weight:bold;padding:2px 0;">AMA ${esc(c.where)}</td></tr></table>
      <a href="${esc(c.bookUrl)}" style="display:inline-block;margin-top:14px;background:#0B6A35;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:14px;padding:11px 22px;border-radius:8px;">Book ${esc(c.first)}'s spot</a>
      ${c.videoUrl ? `<a href="${esc(c.videoUrl)}" style="display:inline-block;margin-top:14px;margin-left:6px;background:#ffffff;color:#0B6A35;border:2px solid #0B6A35;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:14px;padding:9px 18px;border-radius:8px;">${esc(linkLabel(c.videoUrl))}</a><div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#666;margin-top:8px;">The video covers the belt they're on now: it's what they'll be tested on to move up.</div>` : ''}
    </td></tr></table></td></tr>`;
  const prepBlock = v.prepOpen ? `<tr><td class="pad" style="padding:26px 32px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#14321f;border-radius:10px;"><tr><td style="padding:20px 22px;">
      <div style="font-family:Arial,Helvetica,sans-serif;color:#FFD200;font-size:11px;letter-spacing:3px;text-transform:uppercase;font-weight:bold;">Optional extra</div>
      <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:20px;font-weight:600;text-transform:uppercase;margin-top:6px;">Colour Belt Prep Session</div>
      <p style="margin:10px 0 0;font-family:Arial,Helvetica,sans-serif;color:#dfe7df;font-size:14px;line-height:1.5;">${esc(PREP.text)}</p>
      <a href="${esc(v.prepUrl || PREP.url)}" style="display:inline-block;margin-top:14px;background:#ffffff;color:#14321f;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:bold;font-size:14px;padding:11px 22px;border-radius:8px;">Book a place</a>
    </td></tr></table></td></tr>` : '';
  const bring = (v.bring && v.bring.length ? v.bring : ['Full long-sleeve uniform', 'Belt', 'Drink bottle']);
  const tel = String(v.phone || '').replace(/[^\d+]/g, '');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title>
<style>@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&display=swap');body{margin:0;padding:0;background:#E9E6DE;}a{color:#0B6A35;}@media (max-width:620px){.wrap{width:100%!important;}.pad{padding-left:22px!important;padding-right:22px!important;}.hero-title{font-size:34px!important;}}</style></head>
<body style="margin:0;padding:0;background:#E9E6DE;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">The December grading cycle is here — your child's grading day and booking link inside.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9E6DE;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:4px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1c1c1c;">
  <tr><td style="background:#0E0E0E;padding:26px 40px 22px;" align="center">
    <img src="${LOGO2}" width="72" alt="Australian Martial Arts Academy" style="display:block;width:72px;height:auto;border:0;margin:0 auto;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-weight:600;font-size:15px;letter-spacing:4px;color:#FFFFFF;padding-top:12px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="font-weight:bold;font-size:10px;letter-spacing:3px;color:#FFD200;padding-top:6px;">Sydney &middot; Since 1982</div></td></tr>
  <tr><td style="padding:0;" align="center"><img src="${HERO2}" width="600" alt="AMA grading" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>
  <tr><td class="pad" style="background:#0E0E0E;padding:22px 32px 26px;">
    <div style="color:#FFD200;font-size:12px;letter-spacing:3px;text-transform:uppercase;font-weight:bold;">December 2026 Belt Promotions</div>
    <div class="hero-title" style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-weight:700;font-size:40px;line-height:1.05;text-transform:uppercase;margin-top:8px;">It's grading time.</div></td></tr>
  <tr><td class="pad" style="padding:30px 32px 6px;">
    <p style="margin:0;font-size:16px;line-height:1.55;color:#333;">Hi <b>${esc(v.parent)}</b>,</p>
    <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">Great news — ${only ? `<b>${esc(only)}</b> has` : 'your family has'} been invited to the December grading cycle at AMA. Here ${only ? 'is the grading day' : 'is each student’s grading day'}, with a link to lock in ${only ? 'their' : 'each'} spot.</p></td></tr>
  ${kids.map(card).join('')}
  ${prepBlock}
  <tr><td class="pad" style="padding:26px 32px 4px;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;">What to bring</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:8px;">${bring.map(b => `<tr><td valign="top" style="color:#0B6A35;font-weight:bold;padding:3px 10px 3px 0;">&#10003;</td><td style="font-size:14px;color:#333;padding:3px 0;">${esc(b)}</td></tr>`).join('')}</table>
    <p style="margin:16px 0 0;font-size:14px;line-height:1.55;color:#555;">Please arrive 15 minutes early. Family and friends are welcome to come and watch.</p></td></tr>
  <tr><td style="background:#0E0E0E;padding:22px 32px;" align="center">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:14px;letter-spacing:2px;text-transform:uppercase;">Australian Martial Arts Academy</div>
    <div style="color:#9aa39a;font-size:13px;margin-top:8px;line-height:1.5;">Questions? Call us on ${tel ? `<a href="tel:${esc(tel)}" style="color:#FFD200;text-decoration:none;">${esc(v.phone)}</a>` : esc(v.phone || 'the front desk')}<br>AMA ${esc(v.school)}</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${v.parent},`, `${only ? only + ' has' : 'Your family has'} been invited to the December grading cycle at AMA.`, '',
    ...kids.flatMap(c => [`${c.first} — grading for their ${c.beltTo}${c.programme ? ' in ' + progLabel(c.programme) : ''}`, `  When: ${c.when}`, `  Where: AMA ${c.where}`, `  Book: ${c.bookUrl}`, ...(c.videoUrl ? [`  ${linkLabel(c.videoUrl).replace(/^Watch the /, '')} (what they're tested on): ${c.videoUrl}`] : []), '']),
    ...(v.prepOpen ? ['Optional Colour Belt Prep Session: ' + PREP.text + ' ' + (v.prepUrl || PREP.url), ''] : []),
    'What to bring: ' + bring.join(', ') + '.', 'Please arrive 15 minutes early.', `Questions? Call ${v.phone || 'the front desk'}.`, `AMA ${v.school}`].join('\n');
  return { subject, html, text };
}

// ======================= The automated booking sequence (coloured-belts-23.sql) =======================
// Sydney time helpers. sydParts(ms) -> { ymd, hm, dow }; sydMs('2026-11-24', '10:00') -> the UTC time of that Sydney moment.
const SYD = 'Australia/Sydney';
// One formatter, made once: building an Intl.DateTimeFormat per call costs enough CPU that planning ~800 students ran out of time
const SYD_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: SYD, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
export function sydParts(ms) {
  const p = Object.fromEntries(SYD_FMT.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: p.weekday };
}
const SYD_MS = new Map();   // the same few dates and times come up for every student
export function sydMs(ymd, hm = '00:00') {
  const key = String(ymd).slice(0, 10) + ' ' + hm;
  if (SYD_MS.has(key)) return SYD_MS.get(key);
  const v = sydMs0(ymd, hm); if (SYD_MS.size < 5000) SYD_MS.set(key, v); return v;
}
function sydMs0(ymd, hm) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number), [h, mi] = String(hm).split(':').map(Number);
  const want = Date.UTC(y, m - 1, d, h, mi || 0);
  let guess = want - 11 * 3600e3;
  for (let i = 0; i < 3; i++) { const q = sydParts(guess); const [qy, qm, qd] = q.ymd.split('-').map(Number), [qh, qmi] = q.hm.split(':').map(Number); guess += want - Date.UTC(qy, qm - 1, qd, qh, qmi); }
  return guess;
}
const addDaysYmd = (ymd, n) => { const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const dowOf = ymd => new Date(String(ymd).slice(0, 10) + 'T00:00:00Z').getUTCDay();   // 0 = Sunday
export const SEQ_HOURS = { from: '08:00', to: '19:30' };   // nothing is sent outside these Sydney hours
export const SEQ_STALE_MS = 12 * 3600e3;                     // a step more than 12 hours late is never sent ("missed")
export const SEQ_MAX_SENDS = 40;                              // messages per run (the rest go on the next run)

// When a step is due for one student, as a UTC time (or null if it can't be worked out)
export function stepDue(step, e, d) {
  const at = step.send_at ? String(step.send_at).slice(0, 5) : null;
  if (step.anchor === 'invite') {
    if (!e.invited_at) return null;
    const inv = Date.parse(e.invited_at);
    return at ? sydMs(addDaysYmd(sydParts(inv).ymd, step.offset_days || 0), at) : inv + (step.offset_days || 0) * 864e5;
  }
  if (step.anchor === 'grading') {
    let day = addDaysYmd(d.grading_date, step.offset_days || 0);
    if (step.channel === 'call' && dowOf(day) === 0) day = addDaysYmd(day, -1);   // no calls on a Sunday: the Saturday before
    return sydMs(day, at || '09:00');
  }
  if (step.anchor === 'date') return step.send_date ? sydMs(step.send_date, at || '10:00') : null;
  if (step.anchor === 'paid') return e.paid ? (e.paid_at ? Date.parse(e.paid_at) : null) : null;
  return null;
}

// What to do now, for every student on a coming coloured belt day. Pure: no sending, no database.
// x = { now, steps, days, entries, logs: Set('entry|code'), skipped: Set(member_key), prepBooked: Set(member_key) }
// Returns [{ entry_id, code, act }] where act is 'send' | 'call' | 'skip' | 'missed' | 'invite_by_hand', with a why for skip/missed.
export function planSequence(x) {
  const out = [], now = x.now, nowP = sydParts(now);
  const inHours = nowP.hm >= SEQ_HOURS.from && nowP.hm <= SEQ_HOURS.to;
  const steps = (x.steps || []).filter(s => s.active && !String(s.code).startsWith('out_')).sort((a, b) => (a.sort || 0) - (b.sort || 0));
  const dayBy = Object.fromEntries((x.days || []).map(d => [d.day_id, d]));
  for (const e of x.entries || []) {
    const d = dayBy[e.day_id];
    if (!d || d.bb || d.closed || e.result || e.seq_stopped_at) continue;
    if (String(d.grading_date) < nowP.ymd) continue;                 // that grading is over
    if (x.skipped && x.skipped.has(e.member_key)) continue;          // cancelled or on hold: nothing at all
    const has = c => x.logs.has(e.entry_id + '|' + c);
    const paused = e.seq_paused_until && Date.parse(e.seq_paused_until) > now;
    const prepBooked = !!(x.prepBooked && x.prepBooked.has(e.member_key));
    for (const s of steps) {
      if (has(s.code)) continue;
      // The invitation: sent as soon as they're on the day (in sending hours). Invited by hand already: never again.
      if (s.anchor === 'invite' && s.offset_days === 0 && !s.send_at) {
        if (e.invited_at && !has('invite_sms')) { out.push({ entry_id: e.entry_id, code: s.code, act: 'invite_by_hand' }); continue; }
        if (e.invited_at) continue;
        if (e.paid) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Already paid' }); continue; }
        if (!inHours || paused) continue;
        out.push({ entry_id: e.entry_id, code: s.code, act: 'send' });
        continue;
      }
      if (!e.invited_at) continue;                                   // nothing else before the invitation has gone
      const due = stepDue(s, e, d);
      if (due == null || due > now) continue;
      // A student added late starts at the invitation, then the next step still ahead: never the ones before they started
      if (s.anchor !== 'paid' && s.anchor !== 'invite' && due < Date.parse(e.invited_at)) { out.push({ entry_id: e.entry_id, code: s.code, act: 'missed', why: 'Before they were invited' }); continue; }
      if (now - due > SEQ_STALE_MS) { out.push({ entry_id: e.entry_id, code: s.code, act: 'missed', why: 'Too late to send' }); continue; }
      // Each step is skipped if the family has already done what it asks
      const aud = s.audience;
      if (aud === 'not_paid' && e.paid) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Booked and paid' }); continue; }
      if (aud === 'not_booked' && (e.booked_at || e.paid)) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Booked' }); continue; }
      if (aud === 'paid' && !e.paid) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Not booked and paid' }); continue; }
      if (aud === 'prep_not_booked' && prepBooked) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Booked into the prep session' }); continue; }
      if (aud === 'prep_booked' && !prepBooked) { out.push({ entry_id: e.entry_id, code: s.code, act: 'skip', why: 'Not booked into the prep session' }); continue; }
      if (s.channel === 'call') { out.push({ entry_id: e.entry_id, code: s.code, act: 'call' }); continue; }
      if (paused && s.track === 'booking') continue;                 // they replied: the booking messages wait 2 days
      if (!inHours) continue;
      out.push({ entry_id: e.entry_id, code: s.code, act: 'send' });
    }
  }
  return out;
}

// The fields every sequence message can use
export function seqVars(e, d, m, o = {}) {
  const et = entryTime(d, e), t = et ? clock(et) : '';
  const age = (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor(((o.now || Date.now()) - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
  const prepUrl = (o.prepUrl || PREP.url) + (age == null ? '' : age >= 13 ? '?s=teens' : '?s=kids');
  const prepOpen = sydParts(o.now || Date.now()).ymd <= (o.prepCloses || PREP.closes);
  const video = videoForBelt(d.programme, e.belt_from);
  const dl = addDaysYmd(d.grading_date, -(o.deadlineDays ?? 7));
  const deadline = new Date(dl + 'T00:00:00Z').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
  return { parent: firstWord(m && m.guardian_name) || 'there', first: firstWord((m && m.full_name) || e.full_name), next: e.belt_to, program: progLabel(d.bb ? 'Taekwondo' : (e.to_programme && d.move_up ? e.to_programme : d.programme)), school: whereOf(e, d),   // where the grading is held (a black belt day at Sydenham says Sydenham, for every school)
    date: longDay(d.grading_date), time: t ? ' at ' + t : '', time_only: t || 'to be confirmed', link: SITE + 'b#' + e.token,
    // the video is for the belt they're on now: that's the material they're tested on to move up
    video: video ? `${/little dragon/i.test(d.programme || '') ? 'Little Dragons' : String(e.belt_from || '').replace(/ Belt$/i, '') + ' Belt'} grading video (the material they're tested on): ` + video : '', video_link: video || 'ask your instructor',
    prep: prepOpen ? (o.channel === 'email' ? PREP.text + ' Book a place: ' + prepUrl : 'Optional extra: our Colour Belt Prep Session is a 2-hour workshop with Mr Mark and Master Hakan covering only grading material, on Sunday 22 November at AMA Marrickville. Students from every AMA school are welcome. Book a place: ' + prepUrl) : '',
    prep_link: prepUrl, prep_time: o.prepTime ? ', ' + o.prepTime : '', deadline,
    fee: o.fee != null ? '$' + Number(o.fee).toFixed(0) : 'shown when you book', bring: (o.bring || ['Full long-sleeve uniform', 'Belt', 'Drink bottle']).join(', ').toLowerCase().replace(/^./, c => c.toUpperCase()),
    phone: o.phone || '(02) 9569 1943' };
}

// The button wording for a web address in a sequence email
export function linkLabel(u) {
  const s = String(u);
  if (/youtu\.?be/i.test(s)) { const b = Object.keys(GRADING_VIDEOS).find(k => GRADING_VIDEOS[k] === s.trim()); return b ? `Watch the ${b} video` : 'Watch the grading video'; }   // name the belt, so "grading for Green" + an Orange video makes sense
  if (/colour-belt-prep/i.test(s)) return 'Book the Prep Session';
  if (/train-ama\.com\/b#|\/book\//i.test(s)) return 'Book the grading';
  if (/receipt/i.test(s)) return 'View your receipt';
  return 'Open link';
}

// A sequence email: the wording from Settings in AMA's email style. "## Heading", "• point", "[Button](link)", other lines are paragraphs.
export function buildSeqEmail(subject, body) {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Every web address in the wording becomes a button, named for where it goes; the words around it stay as text.
  const button = (href, label, small) => `<a href="${esc(href)}" style="display:inline-block;background:#0B6A35;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:${small ? '9px 18px' : '11px 22px'};border-radius:8px;">${esc(label)}</a>`;
  const linkify = (s, small) => {
    const urls = [];
    const words = String(s).replace(/(https?:\/\/[^\s<]+[^\s<.,!?)])/g, u => { urls.push(u); return ' '; })
      .replace(/\s*(Book a place|Book here|Book their spot here)?\s*:?\s*$/i, '').replace(/\s{2,}/g, ' ').trim();
    if (!urls.length) return esc(s);
    return (words ? esc(words) : '') + urls.map(u => `<div style="margin-top:10px;">${button(u, linkLabel(u), small)}</div>`).join('');
  };
  const lines = String(body || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const parts = []; let list = [];
  const flush = () => { if (list.length) { parts.push(`<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 2px;">${list.map(b => `<tr><td valign="top" style="color:#0B6A35;font-weight:bold;padding:3px 10px 3px 0;">&#10003;</td><td style="font-size:15px;line-height:1.5;color:#333;padding:3px 0 6px;">${linkify(b, true)}</td></tr>`).join('')}</table>`); list = []; } };
  for (const l of lines) {
    const btn = l.match(/^\[(.+?)\]\((https?:\/\/[^)\s]+)\)$/);
    if (/^[•\-*]\s+/.test(l)) { if (!/:\s*$/.test(l)) list.push(l.replace(/^[•\-*]\s+/, '')); continue; }   // a point left empty (e.g. the prep session once bookings close) is dropped
    flush();
    if (/^##\s+/.test(l)) parts.push(`<div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-size:17px;font-weight:600;text-transform:uppercase;color:#14321f;margin:22px 0 4px;">${esc(l.replace(/^##\s+/, ''))}</div>`);
    else if (btn) parts.push(`<p style="margin:16px 0;">${button(btn[2], btn[1])}</p>`);
    else parts.push(`<div style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#333;">${linkify(l)}</div>`);
  }
  flush();
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title>
<style>@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&display=swap');body{margin:0;padding:0;background:#E9E6DE;}@media (max-width:620px){.wrap{width:100%!important;}.pad{padding-left:22px!important;padding-right:22px!important;}}</style></head>
<body style="margin:0;padding:0;background:#E9E6DE;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9E6DE;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:4px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1c1c1c;">
  <tr><td style="background:#0E0E0E;padding:26px 40px 22px;" align="center"><img src="${LOGO2}" width="72" alt="Australian Martial Arts Academy" style="display:block;width:72px;height:auto;border:0;margin:0 auto;">
    <div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;font-weight:600;font-size:15px;letter-spacing:4px;color:#FFFFFF;padding-top:12px;text-transform:uppercase;">Australian Martial Arts Academy</div></td></tr>
  <tr><td class="pad" style="padding:26px 32px 30px;">${parts.join('\n')}</td></tr>
  <tr><td style="background:#0E0E0E;padding:18px 32px;" align="center"><div style="font-family:Oswald,'Arial Narrow',Arial,sans-serif;color:#ffffff;font-size:13px;letter-spacing:2px;text-transform:uppercase;">Australian Martial Arts Academy</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = lines.filter(l => !(/^[•\-*]\s+/.test(l) && /:\s*$/.test(l))).map(l => l.replace(/^##\s+/, '').replace(/^\[(.+?)\]\((.+)\)$/, '$1: $2')).join('\n');
  return { subject, html, text };
}

async function entryByToken(db, token) {
  if (!tokenOk(token)) return null;
  const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, booked_at, booking_error, result, paid, paid_how, late_ok_until, school, discount, discount_kind, discount_reason, discount_note').eq('token', token).maybeSingle();
  if (!e) return null;
  const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, efc_session_id, efc_sessions, efc_belt_sessions, efc_school_belt_sessions, belt_times, closed, programme, book_by, bb, prep_cycle_id').eq('day_id', e.day_id).maybeSingle();
  return d ? { e, d } : null;
}

// Black belt essay: on a black belt (Dan) grading day, work out whether this student still owes their black belt
// essay and, if so, the link to write it. Mirrors the nurture flow: cb entry -> efc_members.efc_reference ->
// prep_students -> prep_essays. Returns the essay page URL when one is still due, otherwise null.
async function essayUrlFor(db, e, d) {
  try {
    if (!(d && d.bb && d.prep_cycle_id && e && e.member_key && e.belt_to)) return null;
    const { data: m } = await db.from('efc_members').select('efc_reference').eq('member_key', e.member_key).maybeSingle();
    if (!m || !m.efc_reference) return null;
    const { data: ps } = await db.from('prep_students').select('student_id').eq('efc_ref', m.efc_reference).maybeSingle();
    if (!ps || !ps.student_id) return null;
    const target = e.belt_to;
    const { data: eqs } = await db.from('prep_essay_questions').select('target_rank');
    if (!(eqs || []).some(q => q.target_rank === target)) return null;   // this rank needs no essay
    const { data: ess } = await db.from('prep_essays').select('target_rank, status, token').eq('cycle_id', d.prep_cycle_id).eq('student_id', ps.student_id);
    const essRow = (ess || []).find(x => x.target_rank === target);
    if (essRow && ['submitted', 'reviewed'].includes(essRow.status)) return null;   // already in
    let tok = essRow && essRow.token;
    if (!tok) { tok = essayToken(); await db.from('prep_essays').insert({ cycle_id: d.prep_cycle_id, student_id: ps.student_id, target_rank: target, token: tok }); }
    return SITE + 'e/#' + tok;
  } catch (_) { return null; }
}

// ---- Grading helpers (invite-only black belt sign-up) ----
async function helperByToken(db, token) {
  if (!tokenOk(token)) return null;
  let { data, error } = await db.from('cb_helpers').select('helper_id, member_key, full_name, active, little_dragons').eq('token', token).maybeSingle();
  if (error) ({ data } = await db.from('cb_helpers').select('helper_id, member_key, full_name, active').eq('token', token).maybeSingle());   // before cb-helpers-send.sql
  return (data && data.active) ? data : null;
}
// Little Dragons gradings are only shown to the helpers staff pick (cb_helpers.little_dragons)
const isLittleDragons = d => /little dragon/i.test(String((d && d.programme) || ''));
const helperSeesDay = (h, d) => !isLittleDragons(d) || !!(h && h.little_dragons);
async function helperAgeOf(db, member_key) {
  const { data: m } = await db.from('efc_members').select('date_of_birth').eq('member_key', member_key).maybeSingle();
  const dob = m && m.date_of_birth;
  return (typeof dob === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dob)) ? Math.floor((Date.now() - Date.parse(dob.slice(0, 10))) / 31557600000) : null;
}
// A coloured-belt day is visible to a helper of this age: 'kids' and 'all' show to everyone,
// '13+' (teens & adults) is hidden from under-18s. Unknown age is treated as an adult.
const helperCanSee = (aud, age) => aud !== '13+' || age == null || age >= 18;
// Friendly date/time bits for the helper page
const HELP_DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HELP_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const helpDow = s => HELP_DOW[new Date(s + 'T00:00:00').getDay()];
const helpDate = s => { const d = new Date(s + 'T00:00:00'); return d.getDate() + ' ' + HELP_MON[d.getMonth()]; };
const helpTime = t => { if (!t) return null; let [H, M] = String(t).split(':').map(Number); const ap = H >= 12 ? 'pm' : 'am'; H = H % 12 || 12; return H + (M ? ':' + String(M).padStart(2, '0') : '') + ap; };
const helperDayRow = (d, counts, mine) => ({
  id: d.day_id, wd: helpDow(d.grading_date), date: helpDate(d.grading_date), loc: d.location, time: helpTime(d.start_time),
  belts: /little dragon/i.test(String(d.programme || '')) ? 'Little Dragons' : Array.isArray(d.belts) && d.belts.length ? d.belts.join(', ') : (d.programme || ''),
  audience: d.bb ? null : (d.helper_audience || 'all'), cap: d.helper_cap, count: counts[d.day_id] || 0, mine: mine.has(d.day_id)
});

export async function handle(req, db, env = {}, http = fetch) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return fail('Use POST.', 405);
  const stripe = async (path, opts = {}) => {
    const r = await http(STRIPE + path, { ...opts, headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || `Stripe said ${r.status}`);
    return j;
  };
  // GoHighLevel: find or add the family's contact, then send them a text or an email
  const ghl = async (path, opts = {}, version = '2021-07-28') => {
    const r = await http(API + path, { ...opts, headers: { Authorization: 'Bearer ' + env.GHL_TOKEN, Version: version, Accept: 'application/json', 'Content-Type': 'application/json' } });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) { /* not JSON */ }
    if (!r.ok) throw new Error(j.message ? [].concat(j.message).join(', ') : `GoHighLevel said ${r.status}`);
    return j;
  };
  const contactFor = async (m, phone) => {
    for (const [k, v] of [['number', phone], ['email', m.email]]) {
      if (!v) continue;
      const r = await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}&${k}=${encodeURIComponent(v)}`, { method: 'GET' });
      if (r.contact && r.contact.id) return r.contact.id;
    }
    const parts = String(m.guardian_name || m.full_name || '').trim().split(/\s+/);
    const r = await ghl('/contacts/', { method: 'POST', body: JSON.stringify({ locationId: env.GHL_LOCATION_ID, firstName: parts[0] || '', lastName: parts.slice(1).join(' '),
      ...(phone ? { phone } : {}), ...(m.email ? { email: m.email } : {}), tags: ['ama coloured belt grading'], source: 'AMA coloured belt grading' }) });
    return (r.contact || {}).id;
  };
  const sendEmailTo = (contactId, m) => ghl('/conversations/messages', { method: 'POST', body: JSON.stringify({ type: 'Email', contactId, subject: m.subject, html: m.html, message: m.text }) }, '2021-04-15');
  // Leave a note on the family's GoHighLevel contact (member notes live on their GHL profile).
  const addNote = (contactId, body) => ghl('/contacts/' + contactId + '/notes', { method: 'POST', body: JSON.stringify({ body: String(body).slice(0, 5000) }) }, '2021-07-28');
  // Send a text; returns GoHighLevel's message id. GoHighLevel can accept a text and fail it afterwards (its daily SMS limit),
  // so each text's real status is checked on a later run (verifySms) and an email goes instead if it failed.
  const sendSms = async (contactId, message) => { const r = await ghl('/conversations/messages', { method: 'POST', body: JSON.stringify({ type: 'SMS', contactId, message }) }, '2021-04-15'); return (r && (r.messageId || r.id)) || null; };
  // GoHighLevel's daily SMS limit: "...You can start sending message after 2026-11-09 16:41 Australia/Sydney."
  const limitUntil = err => { const t = String(err || ''); if (!/sms sending limit|reached its/i.test(t)) return null; const x = t.match(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/); return new Date(x ? sydMs(x[1], x[2]) + 60e3 : Date.now() + 24 * 3600e3).toISOString(); };
  const smsBlocked = st => !!(st && st.sms_blocked_until && Date.parse(st.sms_blocked_until) > Date.now());
  const goodEmail = m => [m && m.guardian_email, m && m.email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) || null;
  // The email backup for a text that can't go (or failed): the same words, as an AMA email with the links as buttons
  const emailBackup = async ({ m, entry_id, subject, text, why }) => {
    const email = goodEmail(m);
    if (!email) return { ok: false, why: 'No email address for the backup' };
    const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: entry_id || null, member_key: m.member_key, kind: 'sms_backup', email, body: subject + '\n\n' + text, status, sent_by: 'automatic: email backup (' + why + ')', ...extra });
    try {
      const cid = await contactFor({ ...m, email }, phoneE164(m.phone || m.guardian_phone));
      if (!cid) throw new Error('Could not find or add the contact');
      await sendEmailTo(cid, buildSeqEmail(subject, text)); await log('sent'); return { ok: true };
    } catch (er) { const w = String(er.message || er).slice(0, 500); await log('failed', { error: w }); return { ok: false, why: w }; }
  };
  // Check texts sent in the last 6 hours: mark the ones GoHighLevel failed, stop texting until a daily limit resets, and email instead
  const verifySms = async (st, budgetMs = 40e3) => {
    const t0 = Date.now(), res = { checked: 0, failed: 0, backups: 0 };
    const { data: rows } = await db.from('cb_messages').select('message_id, entry_id, member_key, body, sent_by, ghl_id, sent_at').eq('status', 'sent').not('ghl_id', 'is', null).is('verified_at', null)
      .gte('sent_at', new Date(Date.now() - 6 * 3600e3).toISOString()).lte('sent_at', new Date(Date.now() - 60e3).toISOString()).order('sent_at').limit(60);
    for (const r of rows || []) {
      if (Date.now() - t0 > budgetMs) break;
      let msg; try { msg = await ghl('/conversations/messages/' + encodeURIComponent(r.ghl_id), { method: 'GET' }, '2021-04-15'); } catch (_) { continue; }
      const mm = (msg && (msg.message || msg)) || {}, status = String(mm.status || '');
      res.checked++;
      if (!status || status === 'pending' || status === 'scheduled') continue;
      if (status !== 'failed' && status !== 'undelivered') { await db.from('cb_messages').update({ verified_at: new Date().toISOString() }).eq('message_id', r.message_id); continue; }
      const err = String((mm.meta && mm.meta.error) || mm.error || (mm.meta && JSON.stringify(mm.meta)) || 'Failed in GoHighLevel').slice(0, 500);
      await db.from('cb_messages').update({ status: 'failed', error: err, verified_at: new Date().toISOString() }).eq('message_id', r.message_id);
      res.failed++;
      const until = limitUntil(err);
      if (until && !smsBlocked(st)) { st.sms_blocked_until = until; await db.from('cb_settings').update({ sms_blocked_until: until }).eq('id', 1); }
      // An invitation text that failed is sent again once texting works (its invitation email has already gone); anything else is emailed now
      if (r.entry_id && r.sent_by === 'automatic: invite_sms') {
        await db.from('cb_seq_log').delete().eq('entry_id', r.entry_id).eq('step_code', 'invite_sms');
        await db.from('cb_entries').update({ invited_at: null }).eq('entry_id', r.entry_id);
        continue;
      }
      const { data: m } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email').eq('member_key', r.member_key).maybeSingle();
      if (m) { const b = await emailBackup({ m, entry_id: r.entry_id, subject: `${firstWord(m.full_name)}'s grading at AMA`, text: r.body, why: 'text failed' }); if (b.ok) res.backups++; }
    }
    return res;
  };
  // The grading fee: for a black belt (Dan) session it comes from the prep grading rates by the rank they're grading to; otherwise from cb_belts by the belt they're on.
  const feeFor = async (e, d) => {
    if (d && d.bb) { const { data: r } = await db.from('prep_grading_fee_rates').select('fee').eq('target_rank', e.belt_to).maybeSingle(); return r && r.fee != null ? Number(r.fee) : null; }
    const { data: belt } = await db.from('cb_belts').select('fee').eq('programme', (d && d.programme) || 'Taekwondo').eq('belt', e.belt_from).maybeSingle();
    return belt && belt.fee != null ? Number(belt.fee) : null;
  };
  // A staff-set discount on this entry, resolved to dollars off, never more than the fee. 0 when there's none.
  // discount_kind 'percent' means `discount` is a percentage (0-100); otherwise it's a dollar amount.
  const discountOn = (e, fee) => {
    const n = Number(e && e.discount);
    if (!(Number.isFinite(n) && n > 0 && fee != null)) return 0;
    if (e && e.discount_kind === 'percent') return Math.min(fee, Math.round(fee * Math.min(n, 100)) / 100);
    return Math.min(n, fee);
  };
  // Make a one-off Stripe coupon (amount_off or percent_off), so the hosted checkout page shows a "Discount" line.
  // The coupon name is the discount line's label; we show the staff's wording verbatim (e.g. "Staff Gift - 30% off").
  const discountCoupon = async (e, fee) => {
    const name = String(e.discount_reason || '').trim() ? String(e.discount_reason).trim().slice(0, 60) : 'Discount';
    const body = e.discount_kind === 'percent'
      ? { percent_off: Math.min(100, Number(e.discount) || 0), duration: 'once', name }
      : { amount_off: Math.round(Math.min(Number(e.discount) || 0, fee) * 100), currency: 'aud', duration: 'once', name };
    const c = await stripe('/coupons', { method: 'POST', body: form(body) });
    return c.id;
  };
  // All of a student's gradings still to come (this one plus any second grading in the same cycle), oldest first,
  // so a confirmation can list both. Each: belt, date, time, school, status, and a book-and-pay link if not done yet.
  const upcomingFor = async member_key => {
    try {
      const sydToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
      const { data: mine } = await db.from('cb_entries').select('day_id, belt_to, paid, booked_at, token, result').eq('member_key', member_key).is('result', null);
      const dayIds = [...new Set((mine || []).map(x => x.day_id))];
      const { data: dys } = dayIds.length ? await db.from('cb_days').select('day_id, grading_date, start_time, belt_times, location, bb, closed').in('day_id', dayIds) : { data: [] };
      const dmap = {}; (dys || []).forEach(x => { dmap[x.day_id] = x; });
      return (mine || []).map(x => ({ x, dd: dmap[x.day_id] })).filter(o => o.dd && !o.dd.closed && String(o.dd.grading_date) >= sydToday)
        .sort((a, b) => String(a.dd.grading_date).localeCompare(String(b.dd.grading_date)))
        .map(({ x, dd }) => { const tt = entryTime(dd, x); return { belt: x.belt_to, when: longDay(dd.grading_date), time: tt ? clock(tt) : '', where: whereOf(x, dd),
          status: x.paid ? 'Paid' : x.booked_at ? 'Booked' : 'Not booked yet', link: (!x.paid && !x.booked_at && x.token) ? SITE + 'b#' + x.token : '' }; });
    } catch (er) { console.error('upcoming', er); return []; }
  };
  // Automatic confirmation text (once each): 'sms_booked' or 'sms_paid'. Mirrors the email; lists both for a double grading. Never stops a booking/payment if it fails.
  const confirmSms = async (e, d, kind, extra = {}) => {
    try {
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return;
      const { data: sent } = await db.from('cb_messages').select('status').eq('entry_id', e.entry_id).eq('kind', kind).eq('status', 'sent').maybeSingle();
      if (sent) return;
      const { data: m } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email').eq('member_key', e.member_key).maybeSingle();
      const phone = phoneE164((m && m.phone) || (m && m.guardian_phone));
      if (!phone) return;
      const sbelt = x => String(x || '').replace(/ Belt$/, '');
      const self = selfOf(m), who = self ? 'your' : (first(e.full_name) + "'s");
      const paid = kind === 'sms_paid';
      const et = entryTime(d, e), when = longDay(d.grading_date) + (et ? ' at ' + clock(et) : '');
      const lead = paid ? `Thanks! Payment received for ${who} ${sbelt(e.belt_from)} to ${sbelt(e.belt_to)} grading on ${when}, AMA ${whereOf(e, d)}.`
        : `${self ? "You're" : first(e.full_name) + ' is'} booked in to grade ${sbelt(e.belt_from)} to ${sbelt(e.belt_to)} on ${when}, AMA ${whereOf(e, d)}.`;
      const up = await upcomingFor(e.member_key);
      const extra2 = up.length > 1
        ? ' ' + (self ? 'Your' : 'Their') + ' gradings: ' + up.map(u => `${sbelt(u.belt)} ${u.when}${u.time ? ' ' + u.time : ''} (${u.status === 'Not booked yet' && u.link ? 'book & pay: ' + u.link : u.status})`).join('; ') + '.'
        : '';
      const body = (lead + extra2 + ' See you there - AMA').replace(/ {2,}/g, ' ').trim();
      const log = (status, more = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind, body, status, sent_by: 'automatic', ...more });
      try {
        const cid = await contactFor({ ...m }, phone);
        if (!cid) throw new Error('Could not find or add the contact');
        await sendSms(cid, body);
        await log('sent');
      } catch (er) { await log('failed', { error: String(er.message || er).slice(0, 500) }); }
    } catch (er) { console.error('confirmSms', er); }
  };
  // Automatic confirmation emails (once each): 'email_booked' or 'email_paid'. Never stops a booking or payment if it fails.
  const confirmEmail = async (e, d, kind, extra = {}) => {
    try {
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return;
      const { data: sent } = await db.from('cb_messages').select('status').eq('entry_id', e.entry_id).eq('kind', kind).eq('status', 'sent').maybeSingle();
      if (sent) return;
      const { data: m } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email').eq('member_key', e.member_key).maybeSingle();
      const email = m && [m.email, m.guardian_email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v));
      if (!email) return;
      const { data: cs } = await db.from('cb_settings').select('contact_phone, email_bring, overdue_block, overdue_from, overdue_min').eq('id', 1).maybeSingle();
      const when = new Date(d.grading_date + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      const et = entryTime(d, e); const t = et ? String(et).slice(0, 5).split(':').map(Number) : null;
      const HOW = { card: 'card', cash: 'cash', eftpos: 'EFTPOS', transfer: 'bank transfer', other: '', credit: 'credit from an earlier grading' };
      const upcoming = await upcomingFor(e.member_key);   // this one plus any second grading, so the email can list both
      const { subject, html, text } = buildEmail(kind, { parent: first(m.guardian_name) || 'there', kid: first(e.full_name), student: e.full_name, belt: e.belt_to, school: whereOf(e, d),
        when, time: t ? `${((t[0] + 11) % 12) + 1}:${String(t[1]).padStart(2, '0')}${t[0] < 12 ? 'am' : 'pm'}` : '', amount: extra.amount, how: HOW[e.paid_how] || '',
        receipt: extra.receipt || null, phone: (cs && cs.contact_phone) || '(02) 9569 1943', bring: cs && cs.email_bring, upcoming });
      const log = (status, more = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind, email, body: subject + '\n\n' + text, status, sent_by: 'automatic', ...more });
      try {
        const cid = await contactFor({ ...m, email }, phoneE164(m.phone || m.guardian_phone));
        if (!cid) throw new Error('Could not find or add the contact');
        await ghl('/conversations/messages', { method: 'POST', body: JSON.stringify({ type: 'Email', contactId: cid, subject, html, message: text }) }, '2021-04-15');
        await log('sent');
      } catch (er) { await log('failed', { error: String(er.message || er).slice(0, 500) }); }
    } catch (er) { console.error(er); }
  };
  // What the member owes AMA that's overdue in EFC (their own school's record), or null if it can't be checked
  const efcOverdue = async (e, d) => {
    try {
      const memberId = e.member_key && e.member_key.startsWith('efc:') ? e.member_key.slice(4) : null; if (!memberId) return null;
      const { data: m } = await db.from('efc_members').select('efc_reference, location').eq('member_key', e.member_key).maybeSingle();
      const own = e.school || (m && m.location) || refSchool(m && m.efc_reference) || d.location;
      const locId = EFC_LOCATIONS[own], key = env['EFC_API_KEY_' + String(own || '').toUpperCase()];
      if (!locId || !key) return null;
      const r = await http(`https://api.efcaquila.net/version/1/locations/${locId}/members/${memberId}`, { headers: { 'X-API-KEY': key, 'Accept': 'application/json' } });
      if (!r.ok) return null;
      const j = await r.json().catch(() => null); return j ? (+j.overdueBalance || 0) : null;
    } catch (er) { console.error(er); return null; }
  };
  // Send the booking to the booking sheet (or a Zapier hook); a Zap then books the EFC session
  const bookEntry = async (e, d) => {
    // Books the student directly into their EFC grading session via the EFC Aquila integration API
    // (replaces the old Zapier / Google-Sheet booking webhook). Each school's key is a Supabase secret
    // named EFC_API_KEY_<SCHOOL>, read into env; the member's own school decides the session and location.
    const EFC_BASE = 'https://api.efcaquila.net/version/1';
    const { data: m } = await db.from('efc_members').select('efc_reference, location').eq('member_key', e.member_key).maybeSingle();
    // The student's own school decides the session: the entry's school (coloured-belts-25.sql), then EFC's, then their EFC reference.
    // A black belt student is never sent to the day's school just because EFC has no school for them (booked by hand instead);
    // a coloured belt student with no school at all is at the day's school, the day they were put on.
    const own = e.school || (m && m.location) || refSchool(m && m.efc_reference) || null;
    const mloc = d.bb ? own : (own || d.location);
    const schoolMap = (d.efc_sessions && typeof d.efc_sessions === 'object') ? d.efc_sessions : {};
    const beltMap = (d.efc_belt_sessions && typeof d.efc_belt_sessions === 'object') ? d.efc_belt_sessions : {};
    const sbMap = (d.efc_school_belt_sessions && typeof d.efc_school_belt_sessions === 'object') ? d.efc_school_belt_sessions : {};
    const locId = EFC_LOCATIONS[mloc] || null;
    // Which EFC session this member books into. EFC splits a grading by belt and by venue, so the session depends
    // on both the member's school and their belt/rank. efc_school_belt_sessions maps school -> { belt -> session };
    // for a black belt day the inner key is the rank they grade to (belt_to), otherwise the belt they are on now
    // (belt_from). A student at the day's own school books the day's per-belt session (efc_belt_sessions); a student
    // from another school - and everyone on a black belt day, which runs at several venues - books their own
    // school's per-belt session. Falls back to the single per-school efc_sessions, then the day's single
    // efc_session_id (own school only), else flagged to book by hand.
    const beltKey = d.bb ? e.belt_to : e.belt_from;
    const schoolBelt = (sbMap[mloc] && typeof sbMap[mloc] === 'object') ? (sbMap[mloc][beltKey] || null) : null;
    let sid;
    if (d.bb) sid = schoolBelt || schoolMap[mloc] || null;
    else if (mloc === d.location) sid = beltMap[e.belt_from] || d.efc_session_id || null;
    else sid = schoolBelt || schoolMap[mloc] || null;
    const memberId = e.member_key && e.member_key.startsWith('efc:') ? e.member_key.slice(4) : null;
    const efcKey = env['EFC_API_KEY_' + String(mloc || '').toUpperCase()] || null;
    // Need a session, a location, the member's EFC id and that school's key; otherwise flag to book by hand
    // (e.g. a student with no EFC id, or a school whose key isn't set up yet).
    if (!sid || !locId || !memberId || !efcKey) {
      e.booked_at = new Date().toISOString();
      await db.from('cb_entries').update({ booked_at: e.booked_at, booking_error: null, efc_by_hand: true }).eq('entry_id', e.entry_id);
      return { ok: true, byHand: true };
    }
    const regUrl = `${EFC_BASE}/locations/${locId}/calendar/sessions/${sid}/${d.grading_date}/bookings`;
    // True when the member is already on this session's register (so a conflict/duplicate counts as booked).
    const already = async () => { try { const r = await http(regUrl, { headers: { 'X-API-KEY': efcKey, 'Accept': 'application/json' } }); if (!r.ok) return false; const j = await r.json().catch(() => []); const arr = Array.isArray(j) ? j : (j.records || []); return arr.some(b => b && b.member && b.member.id === memberId); } catch { return false; } };
    let okBook = false, why = '';
    try {
      const r = await http(regUrl, { method: 'POST', headers: { 'X-API-KEY': efcKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId }) });
      if (r.ok) okBook = true;
      else {
        let eb = null; try { eb = await r.json(); } catch {}
        okBook = await already();   // already booked in EFC is still a success
        if (!okBook) why = 'EFC said ' + r.status + (eb && (eb.code || eb.message) ? ' (' + (eb.code || eb.message) + ')' : '');
      }
    }
    catch (err) { why = String(err && err.message || err); }
    if (!okBook) { await db.from('cb_entries').update({ booking_error: why.slice(0, 300) }).eq('entry_id', e.entry_id); return { ok: false, why }; }
    e.booked_at = new Date().toISOString();
    await db.from('cb_entries').update({ booked_at: e.booked_at, booking_error: null, efc_by_hand: false }).eq('entry_id', e.entry_id);
    return { ok: true };
  };
  // A paid Stripe Checkout session for a grading: mark the student paid (once), then book them if they aren't yet
  const markPaid = async s => {
    if (!s || s.payment_status !== 'paid' || !s.metadata || s.metadata.kind !== 'grading') return false;
    const { data: pay } = await db.from('cb_payments').select('payment_id, entry_id, status').eq('stripe_session', s.id).maybeSingle();
    const entryId = (pay && pay.entry_id) || s.metadata.entry_id || s.client_reference_id;
    if (pay && pay.status === 'paid') return true;   // already done
    const now = new Date().toISOString(), payment = typeof s.payment_intent === 'string' ? s.payment_intent : (s.payment_intent && s.payment_intent.id) || s.id;
    // Stripe's receipt (from the payment's charge)
    let receipt = null;
    if (payment && String(payment).startsWith('pi_')) { try { const pi = await stripe('/payment_intents/' + encodeURIComponent(payment) + '?expand[]=latest_charge', { method: 'GET' }); receipt = (pi.latest_charge && pi.latest_charge.receipt_url) || null; } catch (er) { console.error(er); } }
    // Stripe's webhook and the family's return page can both arrive at once: only the one that actually flips it to paid
    // carries on (books, emails, alerts), so nobody gets the paid email or the staff alert twice
    if (pay) {
      const { data: won } = await db.from('cb_payments').update({ status: 'paid', paid_at: now, amount: (s.amount_total || 0) / 100, stripe_payment: payment, receipt_url: receipt }).eq('payment_id', pay.payment_id).neq('status', 'paid').select('payment_id');
      if (!(won || []).length) return true;
    } else {
      const { error: insErr } = await db.from('cb_payments').insert({ entry_id: entryId, stripe_session: s.id, status: 'paid', paid_at: now, amount: (s.amount_total || 0) / 100, stripe_payment: payment, receipt_url: receipt });
      if (insErr && (insErr.code === '23505' || /duplicate/i.test(insErr.message || ''))) return true;
    }
    if (!entryId) return true;
    await db.from('cb_entries').update({ paid: true, paid_at: now, paid_how: 'card' }).eq('entry_id', entryId);
    const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, booked_at, booking_error, result, paid, paid_how, late_ok_until, school, notify_paid_to, notify_paid_sent_at').eq('entry_id', entryId).maybeSingle();
    if (e) {
      const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, efc_session_id, efc_sessions, efc_belt_sessions, efc_school_belt_sessions, belt_times, closed, programme, book_by, bb').eq('day_id', e.day_id).maybeSingle();
      if (d && !e.booked_at) await bookEntry(e, d);
      if (d) await confirmEmail(e, d, 'email_paid', { amount: (s.amount_total || 0) / 100, receipt });
      if (d) await confirmSms(e, d, 'sms_paid');
      // Staff alert: text a set number once this entry's fee is paid (one-off payment links), sent only once
      if (e.notify_paid_to && !e.notify_paid_sent_at) {
        try {
          const cid = await contactFor({ guardian_name: 'AMA grading', full_name: 'AMA grading' }, phoneE164(e.notify_paid_to));
          if (cid) { await sendSms(cid, `${e.full_name} has paid the $${((s.amount_total || 0) / 100).toFixed(2)} grading fee (${e.belt_from} to ${e.belt_to}).`); await db.from('cb_entries').update({ notify_paid_sent_at: now }).eq('entry_id', e.entry_id); }
        } catch (er) { console.error('notify_paid', er); }
      }
    }
    return true;
  };

  // ---------- The booking sequence: sending ----------
  const seqTemplate = (step, st) => String(step.template || '').startsWith('settings:') ? (st[String(step.template).slice(9)] || '') : (step.template || '');
  const emailOf = m => [m && m.guardian_email, m && m.email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) || null;
  // One message to one family (or a test to a staff member). Returns { status: sent|test|failed|skipped, why }
  const seqSend = async ({ step, e, d, m, st, fee = null, prepTime = null, to = null }) => {
    const ready = !!(env.GHL_TOKEN && env.GHL_LOCATION_ID), testing = env.GHL_TEST === '1';
    const v = seqVars(e, d, m, { channel: step.channel, fee, prepTime, phone: st.contact_phone, deadlineDays: st.deadline_days ?? 7, prepUrl: st.prep_url, prepCloses: st.prep_closes,
      bring: String(st.email_bring || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean) });
    const text = famFill(seqTemplate(step, st), m, v), subject = fillText(step.subject || '', v);
    const phone = to ? phoneE164(to.phone) : phoneE164(m.phone || m.guardian_phone);
    const email = to ? (to.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to.email) ? to.email : null) : emailOf(m);
    const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: to ? null : e.entry_id, member_key: e.member_key, kind: to ? 'seq_test' : 'seq',
      phone: step.channel === 'sms' ? phone : null, email: step.channel === 'email' ? email : null, body: (subject ? subject + '\n\n' : '') + text,
      status, sent_by: to ? 'test to ' + to.by : 'automatic: ' + step.code, ...extra });
    if (!text) return { status: 'skipped', why: 'No wording for this step' };
    if (step.channel === 'sms' && !phone) { await log('failed', { error: 'No mobile number' }); return { status: 'failed', why: 'No mobile number' }; }
    if (step.channel === 'email' && !email) return { status: 'skipped', why: 'No email address' };
    if (testing && !ready) { await log('test'); return { status: 'test' }; }
    if (!ready) return { status: 'failed', why: 'Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID)' };
    // Texting is stopped (GoHighLevel's daily limit): email the same message instead, or hold it until texting works again
    if (step.channel === 'sms' && !to && smsBlocked(st)) {
      // The booking-link text waits for texting to work again so the family still gets the SMS (the email backup already went when they replied); other steps email instead.
      if (step.code === 'out_send_link') return { status: 'held', why: 'Texting paused until ' + st.sms_blocked_until + ' — will send the SMS when texting works again' };
      const b = await emailBackup({ m, entry_id: e.entry_id, subject: `${v.first}'s grading at AMA`, text, why: 'texting paused' });
      return b.ok ? { status: 'sent', why: 'Emailed instead (texting paused until ' + st.sms_blocked_until + ')' } : { status: 'held', why: b.why };
    }
    try {
      const cid = to ? await contactFor({ guardian_name: to.name || to.by, email }, phone) : await contactFor({ ...m, email }, phone);
      if (!cid) throw new Error('Could not find or add the contact');
      if (!to) {
        // Opted out in GoHighLevel (STOP, or DND set on the contact): never send
        const c = await ghl('/contacts/' + cid, { method: 'GET' }); const ct = (c && c.contact) || {}, k = step.channel === 'sms' ? 'SMS' : 'Email';
        if (ct.dnd === true || (ct.dndSettings && ct.dndSettings[k] && ct.dndSettings[k].status === 'active')) { await log('failed', { error: 'DND in GoHighLevel' }); return { status: 'skipped', why: 'DND in GoHighLevel' }; }
      }
      let gid = null;
      if (step.channel === 'sms') gid = await sendSms(cid, text);
      else { const mail = buildSeqEmail(subject, text); await sendEmailTo(cid, mail); }
      await log('sent', gid ? { ghl_id: gid } : {}); return { status: 'sent' };
    } catch (er) { const why = String(er.message || er).slice(0, 500); await log('failed', { error: why }); return { status: 'failed', why }; }
  };
  // Supabase returns at most 1,000 rows per request: anything that can be longer is read in pages, or rows past 1,000
  // would be silently missing (students not planned, replies not matched, sent messages looking unsent).
  const allRows = async (build, size = 1000) => {
    const out = [];
    for (let from = 0; ; from += size) {
      const { data, error } = await build().range(from, from + size - 1);
      if (error) throw new Error(error.message || String(error));
      out.push(...(data || []));
      if (!data || data.length < size) return out;
    }
  };
  // Long "in (...)" lists go in batches: hundreds of ids in one request is too long an address and the lookup fails.
  // Each batch is itself read in pages (100 students can have well over 1,000 log rows).
  const selectIn = async (table, cols, col, values, size = 100) => {
    const vals = [...new Set(values)], rows = [];
    for (let i = 0; i < vals.length; i += size) {
      try { rows.push(...await allRows(() => db.from(table).select(cols).in(col, vals.slice(i, i + size)))); }
      catch (er) { throw new Error(`${table}: ${er.message || er}`); }
    }
    return rows;
  };
  const membersFor = async keys => {
    if (!keys.length) return {};
    const data = await selectIn('efc_members', 'member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth', 'member_key', keys);
    return Object.fromEntries(data.map(m => [m.member_key, m]));
  };
  const DAY_COLS = 'day_id, location, grading_date, start_time, belt_times, closed, programme, bb, book_by, private';
  const ENT_COLS = 'entry_id, day_id, member_key, full_name, belt_from, belt_to, to_programme, token, invited_at, booked_at, paid, paid_at, result, seq_paused_until, seq_stopped_at';
  // Texts a staff call outcome asked for ("Send link", "No answer"): sent on the next run, whether or not the sequence is on
  const runOutbox = async (st, steps, res) => {
    const rows = await allRows(() => db.from('cb_outbox').select('out_id, entry_id, kind, sent_at').is('sent_at', null).order('out_id'));
    for (const o of rows || []) {
      // Claim it first, so two overlapping runs never both send it (a claim older than 10 minutes is a run that died: retried)
      const { data: got } = await db.from('cb_outbox').update({ status: 'sending', error: null, claimed_at: new Date().toISOString() }).eq('out_id', o.out_id).is('sent_at', null)
        .or('status.is.null,status.neq.sending,claimed_at.is.null,claimed_at.lt.' + new Date(Date.now() - 10 * 60e3).toISOString()).select('out_id');
      if (!(got || []).length) continue;
      const step = steps.find(s => s.code === (o.kind === 'send_link' ? 'out_send_link' : 'out_no_answer'));
      const { data: e } = await db.from('cb_entries').select(ENT_COLS).eq('entry_id', o.entry_id).maybeSingle();
      const { data: d } = e ? await db.from('cb_days').select(DAY_COLS).eq('day_id', e.day_id).maybeSingle() : { data: null };
      const m = e ? (await membersFor([e.member_key]))[e.member_key] : null;
      let r = { status: 'skipped', why: 'Student or day not found' };
      if (step && e && d && m && !e.paid) r = await seqSend({ step, e, d, m, st });
      else if (e && e.paid) r = { status: 'skipped', why: 'Booked and paid' };
      if (r.status === 'held') { await db.from('cb_outbox').update({ status: 'held', error: r.why || null }).eq('out_id', o.out_id); continue; }   // tried again on the next run
      await db.from('cb_outbox').update({ sent_at: new Date().toISOString(), status: r.status, error: r.why || null }).eq('out_id', o.out_id);
      res.outbox++;
    }
  };
  const runSequence = async (nowMs = Date.now()) => {
    const { data: st0 } = await db.from('cb_settings').select('*').eq('id', 1).maybeSingle();
    const st = st0 || {};
    const { data: steps0 } = await db.from('cb_seq_steps').select('*');
    const steps = steps0 || [];
    const res = { ok: true, on: !!st.seq_on, sent: 0, test: 0, calls: 0, skipped: 0, missed: 0, failed: 0, outbox: 0 };
    if (env.GHL_TOKEN && env.GHL_LOCATION_ID) { try { res.verify = await verifySms(st); } catch (er) { console.error('verify', er); } }
    await runOutbox(st, steps, res);
    if (!st.seq_on) return res;
    const today = sydParts(nowMs).ymd;
    const { data: days } = await db.from('cb_days').select(DAY_COLS).gte('grading_date', today);
    const coloured = (days || []).filter(d => !d.bb && !d.closed && !d.private);   // private gradings (cb_days.private): no automatic invites or texts
    if (!coloured.length) return res;
    const ents = await allRows(() => db.from('cb_entries').select(ENT_COLS).in('day_id', coloured.map(d => d.day_id)).order('entry_id'));
    const ids = (ents || []).map(e => e.entry_id);
    if (!ids.length) return res;
    // A run that was cut off mid-send leaves its claim 'sending'. After 15 minutes: if the message was logged as sent it was, otherwise let it go again.
    const staleAt = new Date(nowMs - 15 * 60e3).toISOString();
    const stale = await allRows(() => db.from('cb_seq_log').select('entry_id, step_code').eq('status', 'sending').lt('at', staleAt).order('entry_id'));
    for (const l of stale || []) {
      const { data: msg } = await db.from('cb_messages').select('status').eq('entry_id', l.entry_id).eq('sent_by', 'automatic: ' + l.step_code).eq('status', 'sent').limit(1);
      if ((msg || []).length) await db.from('cb_seq_log').update({ status: 'sent', why: 'Recovered after a cut-off run' }).eq('entry_id', l.entry_id).eq('step_code', l.step_code);
      else await db.from('cb_seq_log').delete().eq('entry_id', l.entry_id).eq('step_code', l.step_code).eq('status', 'sending');
    }
    const logs = await selectIn('cb_seq_log', 'entry_id, step_code', 'entry_id', ids);
    let skips = []; try { skips = await allRows(() => db.from('cb_skip').select('member_key, until').order('member_key')); } catch (_) { /* no skip list */ }
    const prep = await allRows(() => db.from('cb_prep_bookings').select('member_key, session_time').order('member_key')).catch(() => []);
    const prepBy = Object.fromEntries((prep || []).map(p => [p.member_key, p.session_time]));
    const plan = planSequence({ now: nowMs, steps, days: coloured, entries: ents || [], logs: new Set((logs || []).map(l => l.entry_id + '|' + l.step_code)),
      skipped: new Set((skips || []).filter(s => !s.until || String(s.until) >= today).map(s => s.member_key)), prepBooked: new Set(Object.keys(prepBy)) });
    const entBy = Object.fromEntries((ents || []).map(e => [e.entry_id, e])), dayBy = Object.fromEntries(coloured.map(d => [d.day_id, d]));
    const memBy = await membersFor(plan.map(p => entBy[p.entry_id].member_key));
    const fees = {};
    // Invitation texts go in smaller lots: at most sms_daily_cap texts a day from here (GoHighLevel stops all of AMA's texts at 750,
    // which the hub needs too), and none while texting is stopped. The rest wait for the next runs.
    const { count: sms24 } = await db.from('cb_messages').select('message_id', { count: 'exact', head: true }).not('phone', 'is', null).eq('status', 'sent').gte('sent_at', new Date(nowMs - 864e5).toISOString());
    // The black belt sequence (nurture) texts through the same GoHighLevel number, so its texts count towards the same daily limit
    let bb24 = 0;
    try { const { count } = await db.from('prep_nurture_log').select('log_id', { count: 'exact', head: true }).eq('channel', 'sms').eq('status', 'sent').gte('sent_at', new Date(nowMs - 864e5).toISOString()); bb24 = count || 0; } catch (_) { /* no black belt tables */ }
    let smsLeft = Math.max(0, (st.sms_daily_cap ?? 450) - (sms24 || 0) - bb24);
    // A run has limited time and memory: send at most SEQ_MAX_SENDS messages, and leave the rest for the next run (every few minutes)
    let sends = 0;
    for (const p of plan) {
      if ((p.act === 'send') && sends >= SEQ_MAX_SENDS) { res.more = true; continue; }
      const e = entBy[p.entry_id], d = dayBy[e.day_id], step = steps.find(s => s.code === p.code);
      if (p.act === 'send' && p.code === 'invite_sms') { if (smsBlocked(st) || smsLeft <= 0) { res.waiting = (res.waiting || 0) + 1; continue; } smsLeft--; }
      // Claim the step first (one row per student per step), so two runs at once never send it twice
      const { error: claimErr } = await db.from('cb_seq_log').insert({ entry_id: e.entry_id, step_code: p.code, status: 'sending' });
      if (claimErr) continue;
      const fin = (status, why) => db.from('cb_seq_log').update({ status, why: why || null, at: new Date().toISOString() }).eq('entry_id', e.entry_id).eq('step_code', p.code);
      if (p.act === 'missed') { await fin('missed', p.why); res.missed++; continue; }
      if (p.act === 'skip') { await fin('skipped', p.why); res.skipped++; continue; }
      if (p.act === 'invite_by_hand') { await fin('skipped', 'Invited by hand before the sequence'); res.skipped++; continue; }
      if (p.act === 'call') {
        const { data: open } = await db.from('cb_calls').select('call_id').eq('entry_id', e.entry_id).eq('done', false);
        if (!(open || []).length) await db.from('cb_calls').insert({ entry_id: e.entry_id, reason: 'not_booked', callback_on: today });
        await fin('sent', 'On My Day'); res.calls++; continue;
      }
      const m = memBy[e.member_key];
      if (!m) { await fin('failed', 'Student not found in EFC'); res.failed++; continue; }
      const fk = d.programme + '|' + e.belt_from;
      if (!(fk in fees)) fees[fk] = await feeFor(e, d);
      sends++;
      const r = await seqSend({ step, e, d, m, st, fee: fees[fk], prepTime: prepBy[e.member_key] || null });
      if (r.status === 'held') { await db.from('cb_seq_log').delete().eq('entry_id', e.entry_id).eq('step_code', p.code); res.held = (res.held || 0) + 1; continue; }   // tried again on a later run
      await fin(r.status, r.why);
      res[r.status] = (res[r.status] || 0) + 1;
      // The invitation starts the clock for everything after it
      if (p.code === 'invite_sms') { const at = new Date(nowMs).toISOString(); await db.from('cb_entries').update({ invited_at: at }).eq('entry_id', e.entry_id); e.invited_at = at; }
    }
    return res;
  };

  // ===================== 4th Dan+ celebration dinner invite (dinner-rsvp-1/2) =====================
  // SMS (GoHighLevel) + email. One SMS per distinct number (shared numbers greet all names on it), one email per
  // address. A test goes to the configured number/email first; the full send fires once dinner_config.send_at is set
  // and reached. Replies are caught by the dinner block at the top of the `reply` action.
  const dinnerGreet = names => names.length <= 1 ? (names[0] || 'there') : names.slice(0, -1).join(', ') + ' & ' + names[names.length - 1];
  const dinnerSms = g => `Hi ${g}, Grand Master Ridvan would like to personally invite you to a celebration dinner for our 4th Dan and above students, Sat 28th Nov, 6pm at Taste of Turkey. This invitation is for you personally, and dinner is on Grand Master Ridvan. Please reply YES by Mon 23rd Nov to confirm you're coming. – AMA`;
  const dinnerEmailSubject = 'An Invitation from Grand Master Ridvan – 4th Dan & Above Celebration Dinner';
  const dinnerEmail = g => `Dear ${g},\n\nGrand Master Ridvan would like to personally invite you to a celebration dinner in honour of our students who hold, or are grading for, 4th Dan and above.\n\nReaching this level takes years of dedication, discipline and commitment, and Grand Master Ridvan wants to recognise each of you for what you have achieved.\n\nDate: Saturday 28th November\nTime: 6:00pm\nVenue: Taste of Turkey\n\nThis dinner is reserved for our 4th Dan and above students, and your invitation is for you personally. Dinner is Grand Master Ridvan's gift to you, so there is nothing to pay.\n\nPlease RSVP by Monday 23rd November by replying YES to the text message you've also received, to confirm you'll be attending.\n\nWe look forward to celebrating with you.\n\nKind regards,\nMark\nAustralian Martial Arts`;
  const dinnerSendSms = async (phone, greet) => { const p = phoneE164(phone); if (!p) return false; try { const cid = await contactFor({ full_name: greet }, p); if (!cid) return false; await sendSms(cid, dinnerSms(greet)); return true; } catch (_) { return false; } };
  const dinnerSendEmail = async (email, greet) => { if (!(email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) return false; try { const cid = await contactFor({ full_name: greet, email }, null); if (!cid) return false; await sendEmailTo(cid, buildSeqEmail(dinnerEmailSubject, dinnerEmail(greet))); return true; } catch (_) { return false; } };
  const runDinnerSend = async (nowMs = Date.now()) => {
    const { data: cfg } = await db.from('dinner_config').select('*').eq('id', 1).maybeSingle();
    if (!cfg) return { dinner: 'off' };
    if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return { dinner: 'no texting' };
    const nowIso = new Date(nowMs).toISOString(), fw = n => String(n || '').trim().split(/\s+/)[0] || 'there';
    if (!cfg.test_sent_at) {   // test to the configured recipient (Tate) first
      if (cfg.test_phone9) await dinnerSendSms('+61' + cfg.test_phone9, 'Tate');
      if (cfg.test_email) await dinnerSendEmail(cfg.test_email, 'Tate');
      await db.from('dinner_config').update({ test_sent_at: nowIso }).eq('id', 1);
      return { dinner: 'test sent' };
    }
    if (cfg.send_at && Date.parse(cfg.send_at) <= nowMs && !cfg.sent_all_at) {   // full send once armed and reached
      const { data: gs } = await db.from('dinner_rsvp').select('id, name, phone9, email').eq('status', 'invited').is('sent_at', null);
      const guests = gs || [], byPhone = {}, byEmail = {};
      for (const g of guests) { if (g.phone9) (byPhone[g.phone9] = byPhone[g.phone9] || []).push(fw(g.name)); const e = (g.email || '').toLowerCase(); if (e) (byEmail[e] = byEmail[e] || []).push(fw(g.name)); }
      for (const ph of Object.keys(byPhone)) await dinnerSendSms('+61' + ph, dinnerGreet([...new Set(byPhone[ph])]));
      for (const em of Object.keys(byEmail)) await dinnerSendEmail(em, dinnerGreet([...new Set(byEmail[em])]));
      await db.from('dinner_rsvp').update({ sent_at: nowIso }).eq('status', 'invited').is('sent_at', null);
      await db.from('dinner_config').update({ sent_all_at: nowIso }).eq('id', 1);
      return { dinner: 'sent all', numbers: Object.keys(byPhone).length, emails: Object.keys(byEmail).length };
    }
    return { dinner: 'idle' };
  };

  // ===================== Black Belt Club welcome flow (coloured-belts-40) =====================
  // Invited students (efc_members.bbc_invited_at) get a welcome + touch points once their grading closes,
  // and stop the moment they join: by signing up on the landing page, or by showing up in the Black Belt Club
  // programme in EFC (bbc_seen_at within 3 days, the same signal cb_students.black_belt_club uses).
  const BBC_SEEN_MS = 3 * 24 * 60 * 60e3;
  const bbcLink = token => SITE + 'black-belt-club/#t=' + token;
  const bbcFill = (t, name, link) => String(t || '').replace(/\{\{\s*name\s*\}\}/g, name || 'there').replace(/\{\{\s*link\s*\}\}/g, link);
  const bbcInBbc = m => !!(m && m.bbc_seen_at && Date.now() - new Date(m.bbc_seen_at).getTime() < BBC_SEEN_MS);
  const bbcSendStep = async (flow, step, m) => {
    if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return { status: 'failed', why: 'Texting not set up' };
    const name = first(flow.full_name || (m && m.full_name) || ''), link = bbcLink(flow.token);
    const phone = phoneE164(flow.phone || (m && (m.phone || m.guardian_phone)));
    const email = (flow.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(flow.email)) ? flow.email : emailOf(m || {});
    const log = (channel, status, bodyText, extra = {}) => db.from('cb_messages').insert({ member_key: flow.member_key, kind: 'bbc',
      phone: channel === 'sms' ? phone : null, email: channel === 'email' ? email : null, body: bodyText, status, sent_by: 'automatic: bbc step ' + step.step, ...extra });
    let sent = false, why = '';
    if (step.channel === 'sms' || step.channel === 'both') {
      const text = bbcFill(step.sms_body, name, link);
      if (text && phone) {
        try {
          const cid = await contactFor({ ...(m || {}), email }, phone); if (!cid) throw new Error('no contact');
          const c = await ghl('/contacts/' + cid, { method: 'GET' }); const ct = (c && c.contact) || {};
          if (ct.dnd === true || (ct.dndSettings && ct.dndSettings.SMS && ct.dndSettings.SMS.status === 'active')) { await log('sms', 'skipped', text, { error: 'DND in GoHighLevel' }); }
          else { const gid = await sendSms(cid, text); await log('sms', 'sent', text, gid ? { ghl_id: gid } : {}); sent = true; }
        } catch (er) { why = String(er.message || er); await log('sms', 'failed', text, { error: why.slice(0, 400) }); }
      } else if (!phone) why = 'no mobile number';
    }
    if ((step.channel === 'email' || step.channel === 'both') && step.email_subject) {
      const subject = bbcFill(step.email_subject, name, link), bodyText = bbcFill(step.email_body, name, link);
      if (email) {
        try { const cid = await contactFor({ ...(m || {}), email }, phone); if (!cid) throw new Error('no contact');
          await sendEmailTo(cid, buildSeqEmail(subject, bodyText)); await log('email', 'sent', subject + '\n\n' + bodyText); sent = true;
        } catch (er) { why = String(er.message || er); await log('email', 'failed', subject + '\n\n' + bodyText, { error: why.slice(0, 400) }); }
      } else if (!why) why = 'no email address';
    }
    return sent ? { status: 'sent' } : { status: 'failed', why: why || 'nothing sent' };
  };
  // Did the family text back after the offer started? Looks at their GHL conversation (inbound texts only, not calls).
  const bbcReplied = async (flow, m) => {
    try {
      const phone = phoneE164(flow.phone || (m && (m.phone || m.guardian_phone))); if (!phone || !(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return null;
      const loc = env.GHL_LOCATION_ID, since = new Date(flow.started_at).getTime();
      const c = await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(loc)}&number=${encodeURIComponent(phone)}`, { method: 'GET' });
      const cid = c && c.contact && c.contact.id; if (!cid) return null;
      const cs = await ghl(`/conversations/search?locationId=${encodeURIComponent(loc)}&contactId=${encodeURIComponent(cid)}`, { method: 'GET' }, '2021-04-15');
      for (const conv of ((cs && cs.conversations) || []).slice(0, 3)) {
        const mr = await ghl(`/conversations/${conv.id}/messages?limit=50`, { method: 'GET' }, '2021-04-15');
        const arr = (mr && mr.messages && (Array.isArray(mr.messages) ? mr.messages : mr.messages.messages)) || [];
        const hit = arr.find(x => x && x.direction === 'inbound' && !/CALL|ACTIVITY/i.test(String(x.messageType || x.type || '')) && String(x.body || '').trim() && new Date(x.dateAdded).getTime() > since);
        if (hit) return { body: String(hit.body).trim(), at: hit.dateAdded };
      }
    } catch (er) { console.log('bbc reply check: ' + String(er.message || er).slice(0, 150)); }
    return null;
  };
  const runBbc = async (nowMs = Date.now()) => {
    const res: any = { flows_created: 0, sent: 0, joined: 0, signed: 0, done: 0, failed: 0, replied: 0 };
    // Master switch: the welcome flow stays dark until Black Belt Club is turned on (cb_settings.bbc_on).
    // The hub feed and the landing page (bbc_feed / bbc_info / bbc_signup) do not go through here, so they work regardless.
    const { data: bcfg } = await db.from('cb_settings').select('bbc_on').eq('id', 1).maybeSingle();
    if (!(bcfg && bcfg.bbc_on)) return { ...res, off: true };
    const nowIso = new Date(nowMs).toISOString();
    // 1) Newly-closed coloured-belt days -> a flow for each invited, not-yet-in-BBC student
    const { data: days } = await db.from('cb_days').select('day_id').eq('closed', true).eq('bb', false).is('bbc_welcomed_at', null);
    for (const d of days || []) {
      const ents = await allRows(() => db.from('cb_entries').select('member_key, full_name').eq('day_id', d.day_id));
      const keys = [...new Set((ents || []).map(e => e.member_key).filter(Boolean))];
      if (keys.length) {
        const mem = await selectIn('efc_members', 'member_key, full_name, phone, guardian_phone, email, guardian_email, bbc_invited_at, bbc_seen_at', 'member_key', keys);
        for (const m of mem) {
          if (!m.bbc_invited_at || bbcInBbc(m)) continue;
          const { error } = await db.from('cb_bbc_flow').insert({ member_key: m.member_key, full_name: m.full_name,
            phone: m.phone || m.guardian_phone || null, email: m.email || m.guardian_email || null,
            day_id: d.day_id, started_at: nowIso, step: 0, status: 'active' });
          if (!error) res.flows_created++;   // a duplicate (already in a flow) is fine
        }
      }
      await db.from('cb_days').update({ bbc_welcomed_at: nowIso }).eq('day_id', d.day_id);
    }
    // 2) Send due touch points for active flows; stop anyone who has joined or signed
    const steps = ((await db.from('cb_bbc_steps').select('*').eq('active', true).order('step')).data) || [];
    if (!steps.length) return res;
    const last = steps[steps.length - 1].step;
    const flows = await allRows(() => db.from('cb_bbc_flow').select('*').eq('status', 'active').order('member_key'));
    const memMap = {};
    if (flows.length) (await selectIn('efc_members', 'member_key, full_name, phone, guardian_phone, email, guardian_email, bbc_seen_at', 'member_key', flows.map(f => f.member_key))).forEach(m => memMap[m.member_key] = m);
    for (const f of flows) {
      const m = memMap[f.member_key];
      if (f.signed_at) { await db.from('cb_bbc_flow').update({ status: 'signed', updated_at: nowIso }).eq('member_key', f.member_key); res.signed++; continue; }
      if (bbcInBbc(m)) { await db.from('cb_bbc_flow').update({ status: 'joined', updated_at: nowIso }).eq('member_key', f.member_key); res.joined++; continue; }
      const ageDays = (nowMs - new Date(f.started_at).getTime()) / 86400e3;
      const due = steps.filter(s => s.step > f.step && s.offset_days <= ageDays).sort((a, b) => a.step - b.step)[0];
      if (!due) continue;
      // 25 Dec 2026 (Tate): anyone who has texted back since the offer started ("not now", "mid January", a question...) gets no more follow-ups
      const rep = await bbcReplied(f, m);
      if (rep) { await db.from('cb_bbc_flow').update({ status: 'replied', updated_at: nowIso }).eq('member_key', f.member_key);
        await db.from('cb_messages').insert({ member_key: f.member_key, kind: 'bbc', phone: phoneE164(f.phone || (m && (m.phone || m.guardian_phone))) || null, body: 'Follow-ups stopped: they replied "' + rep.body.slice(0, 300) + '"', status: 'skipped', sent_by: 'automatic: bbc stopped on reply' });
        res.replied = (res.replied || 0) + 1; continue; }
      const r = await bbcSendStep(f, due, m);
      const patch = { step: due.step, updated_at: nowIso };
      if (due.step >= last) { patch.status = 'done'; res.done++; }
      await db.from('cb_bbc_flow').update(patch).eq('member_key', f.member_key);
      res[r.status === 'sent' ? 'sent' : 'failed']++;
    }
    return res;
  };

  try {
    const raw = await req.text();
    // ---- Stripe's webhook: a grading fee was paid ----
    const sig = req.headers.get('stripe-signature');
    if (sig) {
      const secrets = [env.STRIPE_WEBHOOK_SECRET_GRADING, env.STRIPE_WEBHOOK_SECRET].filter(Boolean);
      let good = false; for (const sec of secrets) if (await signatureOk(raw, sig, sec)) { good = true; break; }
      if (!good) return fail('Bad signature.', 400);
      const ev = JSON.parse(raw);
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(ev.type)) await markPaid(ev.data && ev.data.object);
      return json({ received: true });
    }
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch (e) { /* not JSON */ }

    // ---- AMA OS (Mark's hub, amaos-photos-1.sql): a 1-hour signed URL for a grading photo listed in ama_os.grading_photos,
    //      so the hub can copy it before the 30-day clean-up. Header x-amaos-sync-key must match the vault's ama_os_sync_key,
    //      and the path must be a student or group photo the Toolkit knows about. ----
    if (body.act === 'amaos-photo') {
      const { data: okKey } = await db.rpc('amaos_sync_ok', { p_key: req.headers.get('x-amaos-sync-key') || '' });
      if (okKey !== true) return fail('Not allowed.', 403);
      const path = String(body.path || '');
      if (!path || path.length > 300 || path.includes('..')) return fail('Which photo?');
      const [{ data: pe }, { data: pg }] = await Promise.all([
        db.from('cb_entries').select('entry_id').eq('photo_path', path).limit(1),
        db.from('cb_group_photos').select('group_photo_id').eq('photo_path', path).limit(1)]);
      if (!(pe && pe.length) && !(pg && pg.length)) return fail('That photo wasn\'t found.', 404);
      const { data: su, error: se } = await db.storage.from('grading-photos').createSignedUrl(path, 3600);
      if (se || !su) return fail('That photo is no longer stored (photos are kept for 30 days).', 404);
      return json({ url: su.signedUrl });
    }

    // ---- Families (no sign-in): the booking link ----
    if (body.action === 'info' || body.action === 'book' || body.action === 'pay') {
      const { data: cs } = await db.from('cb_settings').select('contact_phone, email_bring, overdue_block, overdue_from, overdue_min').eq('id', 1).maybeSingle();
      const phone = (cs && cs.contact_phone) || '(02) 9569 1943';
      const bring = String((cs && cs.email_bring) || BRING).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      let x = await entryByToken(db, body.token);
      if (!x) return json({ ok: false, phone, error: `This link isn't valid any more. Please call us on ${phone}.` }, 404);
      let { e, d } = x;
      // Back from Stripe (or the webhook hasn't come yet): ask Stripe whether it was paid
      if (!e.paid && env.STRIPE_SECRET_KEY) {
        const { data: pend } = await db.from('cb_payments').select('stripe_session').eq('entry_id', e.entry_id).eq('status', 'pending').maybeSingle();
        if (pend && pend.stripe_session) {
          try { if (await markPaid(await stripe('/checkout/sessions/' + encodeURIComponent(pend.stripe_session), { method: 'GET' }))) { x = await entryByToken(db, body.token); e = x.e; d = x.d; } } catch (er) { console.error(er); }
        }
      }
      const baseFee = await feeFor(e, d);
      const disc = discountOn(e, baseFee);
      // What they actually pay: the fee less any staff discount (the discount shows as its own line at checkout).
      const fee = baseFee == null ? null : Math.max(0, baseFee - disc);
      // Bookings close at the day's set time, unless staff issued a new (late) link
      const nowMs = Date.now(), late = e.late_ok_until && Date.parse(e.late_ok_until) > nowMs;
      const shut = !!(d.book_by && Date.parse(d.book_by) <= nowMs && !late);
      let receipt = null;
      if (e.paid && e.paid_how === 'card') { const { data: rp } = await db.from('cb_payments').select('receipt_url').eq('entry_id', e.entry_id).eq('status', 'paid').maybeSingle(); receipt = (rp && rp.receipt_url) || null; }
      const etm = entryTime(d, e);
      // which program the grading is for (Kung Fu, Kickboxing, Little Dragons...), so the family page says it plainly
      const progOf = e.to_programme && d.move_up ? e.to_programme : d.programme;
      const { data: pg } = progOf ? await db.from('cb_programmes').select('label').eq('programme', progOf).maybeSingle() : { data: null };
      const info = { ok: true, first: first(e.full_name), belt_to: e.result === 'fail' ? null : e.belt_to,   // didn't pass: no "Congratulations on your ..." on the photo page
        date: d.grading_date, programme: d.bb ? 'Taekwondo' : ((pg && pg.label) || progOf || null), time: etm ? String(etm).slice(0, 5) : null,
        school: whereOf(e, d), fee, fee_full: baseFee, discount: disc, discount_reason: disc > 0 ? (e.discount_reason || null) : null, discount_note: disc > 0 ? (e.discount_note || null) : null,
        booked: !!e.booked_at, paid: !!e.paid, paid_how: e.paid ? (e.paid_how || 'desk') : null, closed: d.closed || !!e.result, bb: !!d.bb,
        card: !!(env.STRIPE_SECRET_KEY && fee > 0), booking_failed: !!(e.paid && !e.booked_at && e.booking_error),
        book_by: late ? e.late_ok_until : (d.book_by || null), booking_closed: shut, phone, receipt, bring };
      // Black belt essay still to submit (shown on the booking page as its own section)
      if (d.bb) { const eu = await essayUrlFor(db, e, d); if (eu) info.essay_url = eu; }
      const shutMsg = `Bookings for this grading have closed. Please call us on ${phone}.`;
      // Overdue fees first (Settings > Overdue balances, off until switched on; only gradings from the chosen date)
      if (cs && cs.overdue_block && !e.paid && !e.booked_at && !info.closed && (!cs.overdue_from || String(d.grading_date) >= String(cs.overdue_from))) {
        const owe = await efcOverdue(e, d);
        if (owe != null && owe >= (+cs.overdue_min || 1)) {
          info.overdue = Math.round(owe * 100) / 100;
          info.overdue_msg = `There's an overdue balance of $${owe.toFixed(owe % 1 ? 2 : 0)} on ${first(e.full_name)}'s account. Please pay it with us first, then you can book the grading. Call us on ${phone} or pay at the front desk.`;
        }
      }
      if (body.action === 'info') return json(info);
      if (info.overdue && !e.paid && !e.booked_at) return json({ ...info, ok: false, error: info.overdue_msg });
      if (body.action === 'book') {
        if (e.booked_at) return json({ ...info, booked: true });
        if (info.closed) return json({ ...info, ok: false, error: 'This grading has finished.' });
        if (shut) return json({ ...info, ok: false, error: shutMsg });
        // With a fee, the link only takes card payments (staff record any other payment)
        if (fee > 0 && !e.paid) return json({ ...info, ok: false, error: info.card ? 'Please pay the grading fee by card to book.' : `Online payment isn't available for this grading. Please call us on ${phone} to book.` });
        const b = await bookEntry(e, d);
        if (b.notSetUp) return json({ ...info, ok: false, error: 'Online booking isn\'t set up for this grading yet. Please contact the front desk.' });
        if (!b.ok) return json({ ...info, ok: false, error: 'We couldn\'t book it just now. Please try again in a minute, or contact the front desk.' }, 502);
        await confirmEmail(e, d, 'email_booked');
        await confirmSms(e, d, 'sms_booked');
        return json({ ...info, booked: true });
      }
      // Pay by card
      if (e.paid) return json({ ...info, ok: false, error: 'This grading is already paid for.' });
      if (info.closed) return json({ ...info, ok: false, error: 'This grading has finished.' });
      if (shut) return json({ ...info, ok: false, error: shutMsg });
      if (!info.card) return json({ ...info, ok: false, error: 'Card payments aren\'t set up for this grading. Please pay at the front desk.' }, 409);
      const site = backTo(body.back);
      // Stripe emails the receipt to the family (their email from EFC)
      const { data: who } = await db.from('efc_members').select('email, guardian_email').eq('member_key', e.member_key).maybeSingle();
      const email = [who && who.email, who && who.guardian_email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) || null;
      const sess = await stripe('/checkout/sessions', { method: 'POST', body: form({
        mode: 'payment', client_reference_id: e.entry_id, metadata: { kind: 'grading', entry_id: e.entry_id, day_id: e.day_id },
        payment_intent_data: { metadata: { kind: 'grading', entry_id: e.entry_id }, description: `AMA ${whereOf(e, d)} grading ${d.grading_date}: ${e.full_name} for ${e.belt_to}`, ...(email ? { receipt_email: email } : {}) },
        ...(email ? { customer_email: email } : {}),
        line_items: { 0: { quantity: 1, price_data: { currency: 'aud', unit_amount: Math.round(baseFee * 100), product_data: { name: `AMA grading: ${e.belt_to}`, description: `${first(e.full_name)}, ${whereOf(e, d)}, ${d.grading_date}` } } } },
        ...(disc > 0 ? { discounts: { 0: { coupon: await discountCoupon(e, baseFee) } } } : {}),
        ...(disc > 0 && String(e.discount_note || '').trim() ? { custom_text: { submit: { message: String(e.discount_note).trim().slice(0, 1000) } } } : {}),
        success_url: `${site}?paid=1#t=${e.token}`, cancel_url: `${site}#t=${e.token}` }) });
      const { data: had } = await db.from('cb_payments').select('payment_id').eq('entry_id', e.entry_id).eq('status', 'pending').maybeSingle();
      if (had) await db.from('cb_payments').update({ stripe_session: sess.id, amount: fee, created_at: new Date().toISOString() }).eq('payment_id', had.payment_id);
      else await db.from('cb_payments').insert({ entry_id: e.entry_id, member_key: e.member_key, full_name: e.full_name, day_id: e.day_id, amount: fee, status: 'pending', stripe_session: sess.id });
      return json({ ok: true, url: sess.url });
    }

    // ---- Families (no sign-in): the grading photo link ----
    if (body.action === 'photo') {
      const byCode = /^[A-Za-z0-9]{8,16}$/.test(String(body.code || ''));
      if (!byCode && !tokenOk(body.token)) return json({ ok: false, error: 'This link isn\'t valid. Ask the front desk for a new one.' }, 404);
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, full_name, belt_to, result, photo_path, photo_removed_at, photo_extra').eq(byCode ? 'photo_code' : 'token', byCode ? body.code : body.token).maybeSingle();
      if (!e) return json({ ok: false, error: 'This link isn\'t valid. Ask the front desk for a new one.' }, 404);
      const { data: d } = await db.from('cb_days').select('location, grading_date, programme').eq('day_id', e.day_id).maybeSingle();
      // Group photo for this child's belt: a 'session' photo (everyone), or a 'belt'/'range' photo whose range covers their belt. Narrowest match wins.
      let group = null;
      try {
        const { data: rkRow } = await db.rpc('cb_belt_rank', { p: e.belt_to });
        const rk = typeof rkRow === 'number' ? rkRow : null;
        const { data: gps } = await db.from('cb_group_photos').select('*').eq('day_id', e.day_id);
        const match = (gps || [])
          .filter(g => g.scope === 'session' || (rk != null && g.belt_from_rank != null && g.belt_to_rank != null && rk >= g.belt_from_rank && rk <= g.belt_to_rank))
          .sort((a, b) => (a.scope === 'session' ? 99 : (a.belt_to_rank - a.belt_from_rank)) - (b.scope === 'session' ? 99 : (b.belt_to_rank - b.belt_from_rank)))[0];
        if (match) {
          const gname = `AMA-group-${String(match.label || match.belt_to || 'photo').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${(String(match.photo_path).match(/\.(jpe?g|png|webp)$/i) || [, 'jpg'])[1].toLowerCase()}`;
          const gb = db.storage.from('grading-photos');
          const [{ data: gv }, { data: gdl }] = await Promise.all([gb.createSignedUrl(match.photo_path, 3600), gb.createSignedUrl(match.photo_path, 3600, { download: gname })]);
          if (gv) group = { url: gv.signedUrl, download: (gdl && gdl.signedUrl) || gv.signedUrl, filename: gname, label: match.label || null };
        }
      } catch (_) { /* group photo is a bonus; never block the main photo on it */ }
      const info = { ok: true, first: first(e.full_name), belt_to: e.result === 'fail' ? null : e.belt_to,   // didn't pass: no "Congratulations on your ..." on the photo page
        school: d ? whereOf(e, d) : null, date: d ? d.grading_date : null, photo: false, group,
        programme: (d && d.programme) || 'Taekwondo', is_group: /\/group-[^/]*$/.test(String(e.photo_path || '')) };   // 9 Dec 2026: their photo is a class group photo (e.g. BJJ)
      if (!e.photo_path) return json({ ...info, removed: !!e.photo_removed_at, error: e.photo_removed_at ? 'Grading photos are kept for 30 days, and this one has been removed. Please ask the front desk if you need it.' : 'The photo isn\'t ready yet. Please check again soon.' });
      const name = `${String(e.full_name || 'grading').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}-AMA-grading.${(String(e.photo_path).match(/\.(jpe?g|png|webp)$/i) || [, 'jpg'])[1].toLowerCase()}`;
      const bucket = db.storage.from('grading-photos');
      const [{ data: v, error: ve }, { data: dl }] = await Promise.all([bucket.createSignedUrl(e.photo_path, 3600), bucket.createSignedUrl(e.photo_path, 3600, { download: name })]);
      if (ve || !v) return json({ ...info, error: 'The photo couldn\'t be loaded just now. Please try again soon.' }, 502);
      // More photos (e.g. the 4th Dan grading: a few each plus group shots). A missing or removed one is skipped.
      const more = [];
      const base = String(e.full_name || 'grading').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
      for (const [i, x] of (Array.isArray(e.photo_extra) ? e.photo_extra : []).entries()) {
        try {
          const ext = (String(x.path).match(/\.(jpe?g|png|webp)$/i) || [, 'jpg'])[1].toLowerCase(), fn = `${base}-AMA-grading-${i + 2}.${ext}`;
          const [{ data: mv }, { data: md }] = await Promise.all([bucket.createSignedUrl(x.path, 3600), bucket.createSignedUrl(x.path, 3600, { download: fn })]);
          if (mv) more.push({ url: mv.signedUrl, download: (md && md.signedUrl) || mv.signedUrl, filename: fn, label: x.label || null });
        } catch (_) { /* skip */ }
      }
      // 8 Dec 2026 (Tate): record that the family opened the link (first open, last open, count). Never blocks the photo.
      try { await db.rpc('cb_photo_opened', { p_entry: e.entry_id }); } catch (_) { /* ignore */ }
      return json({ ...info, photo: true, url: v.signedUrl, download: (dl && dl.signedUrl) || v.signedUrl, filename: name, more });
    }

    // ---- Staff (cron secret): bring photos into grading-photos from encrypted files in the repo (AES-256-GCM, key never stored).
    //      { branch, key (base64), files: [{ src, path }] }. The branch is deleted straight after. ----
    // ---- Test (cron secret, 8 Dec 2026, Tate): the real congratulations text and results email for one entry, sent to a staff phone/email instead of the family.
    // { entry_id, phone, email }. Nothing is logged against the entry, so the family's own send later is unaffected.
    if (body.action === 'congrats_test') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const phone = phoneE164(String(body.phone || '')), email = String(body.email || '').trim();
      if (!phone) return fail('Give a mobile.');
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_to, to_programme, result, token, photo_code, photo_path').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('No such entry.');
      const { data: d } = await db.from('cb_days').select('day_id, location, programme, bb').eq('day_id', e.day_id).maybeSingle();
      const m = (await membersFor([e.member_key]))[e.member_key] || {};
      const { data: st } = await db.from('cb_settings').select('congrats_text').eq('id', 1).maybeSingle();
      const photo = e.photo_path ? (e.photo_code ? SITE + 'p#' + e.photo_code : SITE + 'grading/coloured-belts/photo/#t=' + e.token) : '';
      const school = d && d.bb ? d.location : ((d && d.location) === 'Sydenham' ? 'Marrickville' : (d && d.location) || '');
      const fill = { parent: firstWord(m.guardian_name) || 'there', first: firstWord(e.full_name), next: e.belt_to || '', school, photoline: photo ? 'Photo: ' + photo : '', photo, distinction: e.result === 'distinction' ? ' with distinction' : '', emailline: email && !(d && d.bb) && (e.to_programme || (d && d.programme) || 'Taekwondo') === 'Taekwondo' ? `We've emailed you what ${firstWord(e.full_name)} needs for the next belt.` : '' };
      const text = String((st && st.congrats_text) || '').replace(/\{(\w+)\}/g, (x, k) => k in fill ? fill[k] : x).replace(/[ \t]+/g, ' ').trim();
      const out = { text };
      const cid = await contactFor({ full_name: 'AMA test', email: email || null }, phone);
      if (!cid) return fail('Could not find or add the test contact.');
      await ghl('/conversations/messages', { method: 'POST', body: JSON.stringify({ type: 'SMS', contactId: cid, message: text }) }, '2021-04-15');
      out.sms = 'sent';
      const prog = e.to_programme || (d && d.programme) || 'Taekwondo';
      const { data: belts } = await db.from('cb_belts').select('*');
      const b = (belts || []).find(x => x.belt === e.belt_to && (x.programme || 'Taekwondo') === prog) || (belts || []).find(x => x.belt === e.belt_to);
      if (email && b && b.next_belt && b.classes_needed) {
        const r = resultsEmail(e, m, prog, b);
        const ecid = await contactFor({ full_name: 'AMA test', email }, null);
        await sendEmailTo(ecid || cid, r.mail); out.email = 'sent'; out.subject = r.subject;
      }
      return json({ ok: true, ...out });
    }
    if (body.action === 'photo_import') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const branch = String(body.branch || ''); if (!/^tmp-photos-[a-z0-9]+$/.test(branch)) return fail('Bad branch.');
      const raw = Uint8Array.from(atob(String(body.key || '')), c => c.charCodeAt(0)); if (raw.length !== 32) return fail('Bad key.');
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
      const out = [];
      for (const f of (Array.isArray(body.files) ? body.files : []).slice(0, 40)) {
        try {
          if (!/^[A-Za-z0-9._-]+$/.test(String(f.src)) || !/^[A-Za-z0-9/_.-]+$/.test(String(f.path))) throw new Error('bad name');
          const r = await fetch(`https://raw.githubusercontent.com/australian-martial-arts/ama-toolkit/${branch}/tmp-photos/${f.src}`);
          if (!r.ok) throw new Error('fetch ' + r.status);
          const buf = new Uint8Array(await r.arrayBuffer());
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12));
          const { error } = await db.storage.from('grading-photos').upload(String(f.path), new Blob([plain], { type: 'image/jpeg' }), { upsert: true, contentType: 'image/jpeg' });
          if (error) throw error;
          out.push({ path: f.path, ok: true });
        } catch (er) { out.push({ path: f.path, ok: false, error: String(er.message || er) }); }
      }
      return json({ ok: true, files: out });
    }

    // ---- From the database (cb_credit_try, coloured-belts-47.sql): an entry just paid with a credit; book them in EFC. No payment text. ----
    if (body.action === 'credit_book') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, booked_at, booking_error, result, paid, paid_how, late_ok_until, school').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e || !e.paid || e.booked_at) return json({ ok: true, skipped: true });
      const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, efc_session_id, efc_sessions, efc_belt_sessions, efc_school_belt_sessions, belt_times, closed, programme, book_by, bb').eq('day_id', e.day_id).maybeSingle();
      if (!d) return json({ ok: false, error: 'day gone' });
      const b = await bookEntry(e, d);
      return json({ ok: !!b.ok, byHand: !!b.byHand, error: b.ok ? null : (b.why || null) });
    }

    // ---- Staff (cron secret): signed upload links for photos into grading-photos. { paths: [...] } ----
    if (body.action === 'photo_upload_urls') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const paths = (Array.isArray(body.paths) ? body.paths : []).map(String).filter(x => /^[A-Za-z0-9/_.-]+$/.test(x)).slice(0, 200);
      const out = [];
      for (const pth of paths) { const { data, error } = await db.storage.from('grading-photos').createSignedUploadUrl(pth, { upsert: true }); out.push({ path: pth, url: data && data.signedUrl, error: error && error.message }); }
      return json({ ok: true, urls: out });
    }

    // ---- The nightly job: delete grading photos 30 days after they're taken ----
    if (body.action === 'cleanup') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const { data: names, error: le } = await db.rpc('cb_old_photos', { p_days: 30 });
      if (le) throw le;
      const list = (names || []).map(x => typeof x === 'string' ? x : x.cb_old_photos).filter(Boolean);
      let removed = 0, cleared = 0;
      for (let i = 0; i < list.length; i += 100) {
        const batch = list.slice(i, i + 100);
        const { error: re } = await db.storage.from('grading-photos').remove(batch);
        if (re) throw re;
        removed += batch.length;
        const { data: n } = await db.rpc('cb_photos_removed', { p_names: batch });
        cleared += Number(n) || 0;
      }
      return json({ ok: true, removed, cleared });
    }

    // ---- One-off text to everyone booked on a grading day: { day_id, message ('{first}' = their first name), exclude?: [entry_id], preview? }
    //      Run with the x-cb-cron secret (from the database, on staff request). Each person gets it once: a repeat call skips anyone already sent the same words. ----
    if (body.action === 'day_text') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const dayId = String(body.day_id || ''), tmpl = String(body.message || '').trim(), skip = new Set((body.exclude || []).map(String)), only = body.only ? new Set(body.only.map(String)) : null;
      const byEmail = body.channel === 'email', subj = String(body.subject || 'A message from AMA').slice(0, 150);
      if (!dayId || tmpl.length < 10) return fail('Which day, and what message?');
      const { data: es } = await db.from('cb_entries').select('entry_id, member_key, full_name, paid, booked_at, cant_make_at').eq('day_id', dayId);
      // named entries (only) go whether or not they've booked yet, e.g. an invitation
      const list = (es || []).filter(e => (only ? only.has(e.entry_id) : (e.paid || e.booked_at)) && !e.cant_make_at && !skip.has(e.entry_id));
      const keys = list.map(e => e.member_key).filter(Boolean);
      const { data: ms } = keys.length ? await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').in('member_key', keys) : { data: [] };
      const byKey = Object.fromEntries((ms || []).map(m => [m.member_key, m]));
      const okE = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
      const plan = list.map(e => {
        const m = byKey[e.member_key] || {};
        const dob = String(m.date_of_birth || ''), age = /^\d{4}-\d{2}-\d{2}/.test(dob) ? Math.floor((Date.now() - Date.parse(dob.slice(0, 10))) / 31557600000) : null;
        const kid = age != null && age < 18 && !!(m.guardian_name || m.guardian_phone);
        const phone = kid ? phoneE164(m.guardian_phone || m.phone) : phoneE164(m.phone || m.guardian_phone);
        const email = kid ? (okE(m.guardian_email) || okE(m.email)) : (okE(m.email) || okE(m.guardian_email));
        return { e, m, kid, phone, email, text: tmpl.replace(/\{first\}/g, first(e.full_name) || 'there') };
      });
      if (body.preview) return json({ ok: true, preview: true, count: plan.length, people: plan.map(x => ({ name: x.e.full_name, phone: x.phone, email: x.email, to_parent: x.kid })), sample: plan[0] && plan[0].text });
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      const res = [];
      for (const x of plan) {
        const { data: done } = await db.from('cb_messages').select('message_id').eq('entry_id', x.e.entry_id).eq('kind', 'day_text').eq('status', 'sent').eq('body', x.text).not(byEmail ? 'email' : 'phone', 'is', null).limit(1);
        if (done && done.length) { res.push({ name: x.e.full_name, status: 'already sent' }); continue; }
        if (byEmail ? !x.email : !x.phone) { res.push({ name: x.e.full_name, status: byEmail ? 'no email' : 'no mobile' }); continue; }
        const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: x.e.entry_id, member_key: x.e.member_key, kind: 'day_text', phone: byEmail ? null : x.phone, email: byEmail ? x.email : null, body: x.text, status, sent_by: String(body.sent_by || 'staff').slice(0, 80), ...extra }).then(() => {}, () => {});
        try {
          const cid = await contactFor({ guardian_name: x.kid ? x.m.guardian_name : (x.m.full_name || x.e.full_name), full_name: x.m.full_name || x.e.full_name, email: x.email }, x.phone);
          if (!cid) throw new Error('could not find or add them in GoHighLevel');
          if (byEmail) {   // the same words as a plain AMA email, links clickable
            const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const html = '<div style="font:16px/1.55 Arial,sans-serif;color:#1c1c1c;max-width:560px">' + esc(x.text).split(/\n\n+/).map(p => '<p style="margin:0 0 14px">' + p.replace(/\n/g, '<br>').replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#1c1c1c;font-weight:700">$1</a>') + '</p>').join('') + '</div>';
            await sendEmailTo(cid, { subject: subj, html, text: x.text }); await log('sent', { phone: null });
          } else { const gid = await sendSms(cid, x.text); await log('sent', { ghl_id: gid }); }
          res.push({ name: x.e.full_name, status: 'sent', to: byEmail ? x.email : x.phone });
        } catch (er) { const err = String(er.message || er).slice(0, 300); await log('failed', { error: err }); res.push({ name: x.e.full_name, status: 'failed', error: err }); }
      }
      return json({ ok: true, sent: res.filter(r => r.status === 'sent').length, results: res });
    }

    // ---- Every 5 minutes: text the grading-alert number when a coloured-belt grading reaches its start time
    //      (pg_cron, coloured-belts-43.sql). They reply FINISHED (handled in the 'reply' action) to close the day. ----
    if (body.action === 'grading_started') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const { data: gst } = await db.from('cb_settings').select('grading_alert_phone, grading_alert_on').eq('id', 1).maybeSingle();
      const gphone = phoneE164(gst && gst.grading_alert_phone);
      if (!gphone || (gst && gst.grading_alert_on === false)) return json({ ok: true, skipped: 'off or no number' });
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
      const nowMin = (() => { const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Australia/Sydney', hour12: false }).slice(0, 5).split(':').map(Number); return h * 60 + (m || 0); })();
      // Black belt days too (bb-oath-1): finishing one emails the Black Belt Oath links to everyone who passed to Probationary Black Belt.
      const { data: due } = await db.from('cb_days').select('day_id, location, start_time, bb')
        .eq('closed', false).eq('grading_date', today).is('started_prompt_at', null).not('start_time', 'is', null);
      const startMin = t => { const [h, m] = String(t).slice(0, 5).split(':').map(Number); return h * 60 + (m || 0); };
      // Start time has passed, but not so long ago (> 6h) that it's a stale day someone forgot to close.
      const toText = (due || []).filter(d => { const s = startMin(d.start_time); return s <= nowMin && nowMin - s <= 360; });
      let sent = 0;
      for (const d of toText) {
        try {
          const cid = await contactFor({ guardian_name: 'AMA grading', full_name: 'AMA grading' }, gphone);
          if (!cid) continue;
          await sendSms(cid, d.bb ? `Black belt grading started at AMA ${schoolLabel(d.location)}. Reply FINISHED when it's done and results are entered, and the Black Belt Oath links will go out.`
            : `Grading started at AMA ${schoolLabel(d.location)}. Reply FINISHED when it's done and the Black Belt Club invites will go out.`);
          await db.from('cb_days').update({ started_prompt_at: new Date().toISOString() }).eq('day_id', d.day_id);
          sent++;
        } catch (_) { /* leave started_prompt_at null so the next run retries */ }
      }
      return json({ ok: true, sent, considered: (due || []).length });
    }

    // ---- Grading-day reminder, sent by pg_cron on the morning of a grading. Black belt days are skipped by the
    //      booking sequence, so this covers them: it texts booked + paid, not-yet-graded families the "reminder" text.
    //      No body.day -> every black belt grading happening today, from 8am Sydney (the daily job). A body.day does
    //      just that one. Dedup per entry (sent_by 'automatic: bb_morning') means no one is reminded twice. ----
    if (body.action === 'grading_reminder') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
      const sydHour = +new Date().toLocaleTimeString('en-GB', { timeZone: 'Australia/Sydney', hour12: false }).slice(0, 2);
      const { data: st } = await db.from('cb_settings').select('*').eq('id', 1).maybeSingle();
      let days;
      if (body.day) {
        const { data: d } = await db.from('cb_days').select('*').eq('day_id', body.day).maybeSingle();
        days = (d && !d.closed && String(d.grading_date) === today) ? [d] : [];
      } else {
        if (sydHour < 8) return json({ ok: true, skipped: 'before 8am' });   // a morning reminder, never overnight
        const { data: dd } = await db.from('cb_days').select('*').eq('bb', true).eq('closed', false).eq('grading_date', today);
        days = dd || [];
      }
      const step = { code: 'bb_morning', channel: 'sms', template: 'settings:reminder_text', subject: '' };
      let sent = 0, considered = 0;
      for (const d of days) {
        const { data: ents } = await db.from('cb_entries').select('*').eq('day_id', d.day_id).eq('paid', true).is('result', null).not('booked_at', 'is', null);
        for (const e of (ents || [])) {
          considered++;
          const { data: prev } = await db.from('cb_messages').select('message_id').eq('entry_id', e.entry_id).eq('sent_by', 'automatic: bb_morning').eq('status', 'sent').limit(1);
          if (prev && prev.length) continue;   // already reminded this grading
          const { data: m } = await db.from('efc_members').select('*').eq('member_key', e.member_key).maybeSingle();
          if (!m) continue;
          const r = await seqSend({ step, e, d, m, st });
          if (r.status === 'sent') sent++;
        }
      }
      return json({ ok: true, sent, considered });
    }

    // Mark specific entries booked (already sorted offline / in EFC) and send the booking confirmation text + email.
    // cron-auth so staff tooling can trigger it; confirmSms/confirmEmail each send once and never re-send.
    if (body.action === 'confirm_booked') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const ids = Array.isArray(body.entry_ids) ? body.entry_ids.map(String) : (body.entry_id ? [String(body.entry_id)] : []);
      const out = [];
      for (const id of ids) {
        const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, booked_at, paid, result').eq('entry_id', id).maybeSingle();
        if (!e) { out.push({ entry_id: id, error: 'not_found' }); continue; }
        const already = !!e.booked_at;
        if (!already) { e.booked_at = new Date().toISOString(); await db.from('cb_entries').update({ booked_at: e.booked_at, booking_error: null }).eq('entry_id', e.entry_id); }
        const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, closed, programme, bb').eq('day_id', e.day_id).maybeSingle();
        if (body.confirm !== false && d) { await confirmEmail(e, d, 'email_booked'); await confirmSms(e, d, 'sms_booked'); }
        out.push({ entry_id: id, name: e.full_name, already_booked: already, confirmed: body.confirm !== false });
      }
      return json({ ok: true, done: out });
    }

    // ---- The booking sequence, every 15 minutes (pg_cron, coloured-belts-23.sql) ----
    if (body.action === 'sequence') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const seq = await runSequence();
      let dinner = null; try { dinner = await runDinnerSend(); } catch (er) { dinner = { error: String(er.message || er) }; }
      let bbc = null; try { bbc = await runBbc(); } catch (er) { bbc = { error: String(er.message || er) }; }
      return json({ ...seq, dinner, bbc });
    }

    // ---- Risk alerts, every couple of minutes (pg_cron): text/email recipients the high-risk activity with an Undo link. ----
    if (body.action === 'alerts_tick') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return json({ ok: true, skipped: 'no texting' });
      const { data: recips } = await db.from('alert_recipients').select('*').eq('active', true);
      if (!recips || !recips.length) return json({ ok: true, recipients: 0 });   // nobody to tell yet, so leave rows for later
      const { data: settings } = await db.from('alert_settings').select('*').eq('id', 1).maybeSingle();
      const scopeSel = settings && settings.scope === 'selected';
      const scopeEmails = ((settings && settings.scope_emails) || []).map(e => String(e).toLowerCase());
      const highActs = (settings && settings.high_actions) || [];   // which actions alert instantly (the rest go in the daily summary)
      if (!highActs.length) return json({ ok: true, noActions: true });
      const okEmail = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
      const since = new Date(Date.now() - 60 * 60000).toISOString();   // recent only, so a late first recipient can't unleash a backlog
      const { data: rows } = await db.from('activity_log').select('*').in('action', highActs).is('alerted_at', null).gte('at', since).order('at').limit(60);
      const todo = (rows || []).filter(r => !scopeSel || scopeEmails.includes((r.actor_email || '').toLowerCase()));
      if (!todo.length) return json({ ok: true, nothing: true });
      const he = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const groups = {};
      for (const r of todo) { const k = r.batch || r.id; (groups[k] = groups[k] || []).push(r); }
      let gsent = 0;
      for (const key of Object.keys(groups)) {
        const g = groups[key], head = g[0], n = g.length;
        const tokRow = g.find(x => x.undo_token && x.undo);
        const link = tokRow ? (SITE + 'undo/?t=' + tokRow.undo_token + (n > 1 ? '&all=1' : '')) : null;
        const line = head.summary + (n > 1 ? ` (+${n - 1} more in the same action)` : '');
        const sms = 'AMA alert — ' + line + (link ? '\nUndo: ' + link : '');
        const subject = 'AMA alert: ' + String(head.action).replace(/\./g, ' ');
        const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1c1c1c"><p>${he(line)}</p>${link ? `<p><a href="${he(link)}" style="background:#f5c518;color:#14130a;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold">Undo this</a></p><p style="color:#666;font-size:13px">Or open: ${he(link)}</p>` : ''}</div>`;
        for (const rc of recips) {
          try {
            if ((rc.channel === 'sms' || rc.channel === 'both') && rc.sms) { const p = phoneE164(rc.sms); if (p) { const cid = await contactFor({ full_name: rc.name || 'AMA alerts' }, p); if (cid) await sendSms(cid, sms); } }
            if ((rc.channel === 'email' || rc.channel === 'both') && okEmail(rc.email)) { const cid = await contactFor({ full_name: rc.name || 'AMA alerts', email: rc.email }, null); if (cid) await sendEmailTo(cid, { subject, html, text: sms }); }
          } catch (_) { /* one recipient failing never stops the rest */ }
        }
        await db.from('activity_log').update({ alerted_at: new Date().toISOString() }).in('id', g.map(x => x.id));
        gsent++;
      }
      return json({ ok: true, groups: gsent });
    }

    // ---- Daily summary (pg_cron hourly): once a day at summary_hour (Sydney), a digest of the last 24h to recipients. ----
    if (body.action === 'alerts_summary') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const { data: settings } = await db.from('alert_settings').select('*').eq('id', 1).maybeSingle();
      if (!settings || !settings.daily_summary) return json({ ok: true, off: true });
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date()).map(p => [p.type, p.value]));
      const sydDate = `${parts.year}-${parts.month}-${parts.day}`, sydHour = parseInt(parts.hour, 10) % 24;
      if (sydHour !== (settings.summary_hour ?? 7)) return json({ ok: true, waiting: sydHour });
      if (settings.last_summary === sydDate) return json({ ok: true, alreadyToday: true });
      await db.from('alert_settings').update({ last_summary: sydDate }).eq('id', 1);   // mark first, so a retry can't double-send
      const { data: recips } = await db.from('alert_recipients').select('*').eq('active', true);
      if (!recips || !recips.length || !(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return json({ ok: true, recipients: 0 });
      const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const { data: rows } = await db.from('activity_log').select('action').gte('at', dayAgo);
      const total = (rows || []).length;
      if (!total) return json({ ok: true, empty: true });
      const he = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const label = { 'belt.change': 'belt changes', 'result.change': 'results', 'payment.record': 'payments recorded', 'payment.unset': 'payments undone', 'discount.set': 'discount changes', 'entry.delete': 'students removed', 'entry.add': 'students added', 'entry.edit': 'other edits' };
      const counts = {}; for (const r of (rows || [])) counts[r.action] = (counts[r.action] || 0) + 1;
      const lines = Object.entries(counts).sort((a, b) => b[1] - a[1]);
      const sms = `AMA daily summary: ${total} change${total === 1 ? '' : 's'} in the last day — ${lines.slice(0, 4).map(([k, v]) => `${v} ${label[k] || k}`).join(', ')}. Details: ${SITE}alerts`;
      const subject = `AMA daily summary — ${total} change${total === 1 ? '' : 's'}`;
      const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1c1c1c"><p><b>${total} change${total === 1 ? '' : 's'} in the last 24 hours.</b></p><ul>${lines.map(([k, v]) => `<li>${v} &times; ${he(label[k] || k)}</li>`).join('')}</ul><p><a href="${SITE}alerts" style="color:#0B6A35;font-weight:bold">Open Alerts &amp; Activity</a></p></div>`;
      const okEmail = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
      for (const rc of recips) {
        try {
          if ((rc.channel === 'sms' || rc.channel === 'both') && rc.sms) { const p = phoneE164(rc.sms); if (p) { const cid = await contactFor({ full_name: rc.name || 'AMA alerts' }, p); if (cid) await sendSms(cid, sms); } }
          if ((rc.channel === 'email' || rc.channel === 'both') && okEmail(rc.email)) { const cid = await contactFor({ full_name: rc.name || 'AMA alerts', email: rc.email }, null); if (cid) await sendEmailTo(cid, { subject, html, text: sms }); }
        } catch (_) { /* skip a failing recipient */ }
      }
      return json({ ok: true, sent: total });
    }

    // Admin (cron-authed): book one already-paid entry into EFC. For a student whose payment was recorded
    // out-of-band (e.g. a credit applied directly) so the normal pay-then-book flow never ran, and who is
    // still unbooked. Uses the same bookEntry logic as a card/desk payment (right session, idempotent,
    // falls back to efc_by_hand when something's missing).
    if (body.action === 'book_entry') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, booked_at, booking_error, paid, paid_how, school').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('Entry not found.', 404);
      if (!e.paid) return fail('Entry is not paid, so it should not be booked.', 409);
      if (e.booked_at) return json({ ok: true, already: true, booked: true });
      const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, efc_session_id, efc_sessions, efc_belt_sessions, efc_school_belt_sessions, belt_times, closed, programme, book_by, bb').eq('day_id', e.day_id).maybeSingle();
      if (!d) return fail('Grading day not found.', 404);
      const b = await bookEntry(e, d);
      return json({ ok: !!b.ok, booked: !!(b.ok && e.booked_at), byHand: !!b.byHand, booking_error: b.ok ? null : (b.why || null), full_name: e.full_name });
    }

    // ---- Families (no sign-in): the Black Belt Club welcome landing page (coloured-belts-40) ----
    if (body.action === 'bbc_info' || body.action === 'bbc_signup') {
      const tok = String(body.token || '');
      if (!/^[A-Za-z0-9_-]{10,}$/.test(tok)) return json({ ok: false, error: 'This link isn\'t valid.' }, 404);
      const { data: f } = await db.from('cb_bbc_flow').select('*').eq('token', tok).maybeSingle();
      if (!f) return json({ ok: false, error: 'This link isn\'t valid.' }, 404);
      const { data: m } = await db.from('efc_members').select('full_name, bbc_seen_at').eq('member_key', f.member_key).maybeSingle();
      const enrolled = bbcInBbc(m);
      if (body.action === 'bbc_signup') {
        if (!enrolled && !f.signed_at) {
          await db.from('cb_bbc_flow').update({ signed_at: new Date().toISOString(), uniform_claim: !!body.uniform, sub_consent: true, status: 'signed', updated_at: new Date().toISOString() }).eq('member_key', f.member_key);
          // Email the team that a family just signed up (best-effort; never blocks the sign-up). Who to tell: cb_settings.bbc_notify_email.
          try {
            const okE = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
            const esc2 = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const { data: cs2 } = await db.from('cb_settings').select('bbc_notify_email').eq('id', 1).maybeSingle();
            const addrs = [...new Set(String((cs2 && cs2.bbc_notify_email) || '').split(/[,;\n]/).map(x => x.trim()).filter(okE).map(x => x.toLowerCase()))];
            if (addrs.length) {
              const nm = f.full_name || (m && m.full_name) || 'A student';
              const wantsU = !!body.uniform;
              const subject = `Black Belt Club sign-up: ${nm}`;
              const text = `${nm} just signed up for the Black Belt Club through their invitation link.\n\nHalf-price uniform ($65): ${wantsU ? 'Yes' : 'No'}\nAgreed to +$20/week: Yes\n\nAn admin needs to:\n1. Set up the payment in EFC\n2. Call to confirm they have received the DDR\n\nThis sign-up is also on the AMA Admin hub: https://train.australianmartialarts.com.au/admin`;
              const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1c1c1c"><p><b>${esc2(nm)}</b> just signed up for the <b>Black Belt Club</b> through their invitation link.</p><ul><li>Half-price uniform ($65): <b>${wantsU ? 'Yes' : 'No'}</b></li><li>Agreed to +$20/week: <b>Yes</b></li></ul><p>An admin needs to:</p><ol><li>Set up the payment in EFC</li><li>Call to confirm they have received the DDR</li></ol><p>It’s also on the <a href="https://train.australianmartialarts.com.au/admin" style="color:#1a73e8">AMA Admin hub</a>.</p></div>`;
              for (const email of addrs) {
                try { const cid = await contactFor({ full_name: 'AMA Black Belt Club', email }, null); if (cid) await sendEmailTo(cid, { subject, html, text }); } catch (_) { /* one address failing never blocks the rest */ }
              }
            }
          } catch (e) { console.error('bbc signup notify', e); }
        }
        return json({ ok: true });
      }
      const { data: cs } = await db.from('cb_settings').select('bbc_video_url, bbc_weekly, bbc_uniform_full, bbc_uniform_now').eq('id', 1).maybeSingle();
      return json({ ok: true, first_name: first(f.full_name || (m && m.full_name) || ''), video_url: (cs && cs.bbc_video_url) || '',
        weekly: (cs && cs.bbc_weekly) || 20, uniform_full: cs && cs.bbc_uniform_full, uniform_now: cs && cs.bbc_uniform_now, enrolled, signed: !!f.signed_at });
    }

    // ---- Masters Club: match each invite to its GoHighLevel contact (phone first, then email; look up only), so ?c={{contact.id}} opens it ----
    if (body.action === 'mc_link_contacts') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (!okCron) return fail('Not allowed.', 403);
      const { data: rows } = await db.from('cb_mc_flow').select('token, member_key, full_name, phone, email').is('ghl_contact_id', null).not('member_key', 'is', null);
      const out = { matched: 0, missing: [] };
      for (const f of (rows || [])) {
        let id = null;
        for (const [k, v] of [['number', phoneE164(f.phone)], ['email', f.email]]) {
          if (!v || id) continue;
          try { const r = await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}&${k}=${encodeURIComponent(v)}`, { method: 'GET' }); if (r.contact && r.contact.id) id = r.contact.id; } catch (_) { }
        }
        if (id) { await db.from('cb_mc_flow').update({ ghl_contact_id: id, updated_at: new Date().toISOString() }).eq('token', f.token); out.matched++; } else out.missing.push(f.full_name);
      }
      return json({ ok: true, ...out });
    }

    // ---- Grading emails: match a grading day's students to their GoHighLevel contacts (look up only) ----
    if (body.action === 'grading_link_contacts') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (!okCron) return fail('Not allowed.', 403);
      const { data: rows } = await db.from('cb_grading_contacts').select('day_id, member_key, full_name, phone, email').eq('day_id', String(body.day || '')).is('ghl_contact_id', null).is('checked_at', null);
      const out = { matched: 0, missing: [] };
      for (const f of (rows || [])) {
        let id = null;
        for (const [k, v] of [['number', phoneE164(f.phone)], ['email', f.email]]) {
          if (!v || id) continue;
          try { const r = await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}&${k}=${encodeURIComponent(v)}`, { method: 'GET' }); if (r.contact && r.contact.id) id = r.contact.id; } catch (_) { }
        }
        await db.from('cb_grading_contacts').update({ ghl_contact_id: id, checked_at: new Date().toISOString() }).eq('day_id', f.day_id).eq('member_key', f.member_key);
        if (id) out.matched++; else out.missing.push(f.full_name);
      }
      return json({ ok: true, ...out });
    }

    // ---- Families (no sign-in): personal black belt polo link from an email, /polo-order/?c={{contact.id}} ----
    // Finds the polo orders for the students on that GoHighLevel contact (a family can have more than one).
    if (body.action === 'polo_by_contact') {
      const cid = String(body.contact || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      if (cid.length < 8) return json({ ok: false, error: 'This link isn\'t valid.' }, 404);
      const { data: rows } = await db.from('cb_grading_contacts').select('full_name, belt_to, polo_student').eq('ghl_contact_id', cid).not('polo_student', 'is', null);
      const out = [];
      for (const r of (rows || [])) {
        const { data: o } = await db.from('prep_polo_orders').select('token, status').eq('student_id', r.polo_student).eq('year', 2026).neq('status', 'cancelled').order('created_at', { ascending: false }).limit(1);
        if (o && o[0]) out.push({ name: r.full_name, first_name: first(r.full_name || ''), belt: r.belt_to, link: SITE + 'polo#' + o[0].token, paid: !['invited', 'pending'].includes(o[0].status) });
      }
      return json({ ok: true, orders: out });
    }

    // ---- Families (no sign-in): the Masters Club landing page (/masters-club/#t=<token>), same steps as Black Belt Club ----
    // mc_info: the invite (or a lookup by the student's full name when the link has no code), with their personal polo link.
    // mc_signup: records the sign-up and emails the team (cb_settings.bbc_notify_email); it also shows in bbc_feed for the hub.
    if (body.action === 'mc_info' || body.action === 'mc_signup') {
      const tok = String(body.token || ''), nm = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      let f = null;
      const cid = String(body.contact || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      if (/^[A-Za-z0-9_-]{8,}$/.test(tok)) { const { data } = await db.from('cb_mc_flow').select('*').eq('token', tok).maybeSingle(); f = data; }
      else if (cid.length >= 8) {   // personal link from a GoHighLevel email: ?c={{contact.id}}. One contact can be a family with more than one student.
        const { data } = await db.from('cb_mc_flow').select('*').eq('ghl_contact_id', cid).order('full_name');
        if (data && data.length === 1) f = data[0];
        else if (data && data.length > 1 && body.action === 'mc_info') return json({ ok: true, found: false, multi: data.map(x => ({ token: x.token, first_name: first(x.full_name || ''), name: x.full_name, belt: x.belt, signed: !!x.signed_at })) });
      }
      else if (nm.length >= 3) { const { data } = await db.from('cb_mc_flow').select('*').ilike('full_name', nm.replace(/[%_]/g, '')).limit(2); if (data && data.length === 1) f = data[0]; }
      const inMc = async mk => { if (!mk) return false; const { data } = await db.from('efc_club_members').select('member_key').eq('member_key', mk).eq('programme', "Master's Club").limit(1); return !!(data && data.length); };
      const poloFor = async sid => { if (!sid) return null; const { data } = await db.from('prep_polo_orders').select('token, status').eq('student_id', sid).eq('year', 2026).neq('status', 'cancelled').order('created_at', { ascending: false }).limit(1);
        const o = data && data[0]; return o ? { link: SITE + 'polo#' + o.token, paid: !['invited', 'pending'].includes(o.status) } : null; };
      if (body.action === 'mc_signup') {
        if (!body.consent) return fail('Please tick the box to agree.', 400);
        const who = f ? (f.full_name || nm) : nm; if (!who) return fail('Please add the student\'s name.', 400);
        const ph = String(body.phone || '').replace(/[^\d+ ]/g, '').slice(0, 20) || null, now = new Date().toISOString();
        let first_time = true;
        if (f) { first_time = !f.signed_at; if (first_time) await db.from('cb_mc_flow').update({ status: 'signed', signed_at: now, sub_consent: true, signup_phone: ph, updated_at: now }).eq('token', f.token); }
        else { const t = 'w' + crypto.randomUUID().replace(/-/g, '').slice(0, 15); await db.from('cb_mc_flow').insert({ token: t, full_name: null, signup_name: who, signup_phone: ph, status: 'signed', signed_at: now, sub_consent: true }); }
        if (first_time) try {
          const okE = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
          const esc2 = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
          const { data: cs2 } = await db.from('cb_settings').select('bbc_notify_email').eq('id', 1).maybeSingle();
          const addrs = [...new Set(String((cs2 && cs2.bbc_notify_email) || '').split(/[,;\n]/).map(x => x.trim()).filter(okE).map(x => x.toLowerCase()))];
          const extra = f ? `${f.belt ? 'Belt: ' + f.belt + '\n' : ''}` : 'Not on the invite list: check the name in EFC.\n';
          const subject = `Masters Club sign-up: ${who}`;
          const text = `${who} just signed up for Masters Club through the landing page.\n\n${extra}${ph ? 'Phone: ' + ph + '\n' : ''}Agreed to +$20/week: Yes\n\nAn admin needs to:\n1. Set up the payment in EFC\n2. Call to confirm they have received the DDR`;
          const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1c1c1c"><p><b>${esc2(who)}</b> just signed up for <b>Masters Club</b> through the landing page.</p><ul>${f && f.belt ? `<li>Belt: <b>${esc2(f.belt)}</b></li>` : '<li><b>Not on the invite list</b>: check the name in EFC</li>'}${ph ? `<li>Phone: <b>${esc2(ph)}</b></li>` : ''}<li>Agreed to +$20/week: <b>Yes</b></li></ul><p>An admin needs to:</p><ol><li>Set up the payment in EFC</li><li>Call to confirm they have received the DDR</li></ol></div>`;
          for (const email of addrs) { try { const cid = await contactFor({ full_name: 'AMA Masters Club', email }, null); if (cid) await sendEmailTo(cid, { subject, html, text }); } catch (_) { } }
        } catch (e) { console.error('mc signup notify', e); }
        return json({ ok: true });
      }
      if (!f && tok) return json({ ok: false, error: 'This link isn\'t valid.' }, 404);
      const { data: cs } = await db.from('cb_settings').select('bbc_weekly').eq('id', 1).maybeSingle();
      if (!f) return json({ ok: true, found: false, weekly: (cs && cs.bbc_weekly) || 20 });
      return json({ ok: true, found: true, token: f.token, first_name: first(f.full_name || ''), belt: f.belt, weekly: (cs && cs.bbc_weekly) || 20,
        enrolled: await inMc(f.member_key), signed: !!f.signed_at, polo: await poloFor(f.polo_student) });
    }

    // ---- Black Belt Club sign-ups feed for Mark's hub (coloured-belts-40). key is cb_settings.hook_key. ----
    // Returns new sign-ups to action on the hub's "my day / main" view. Pass { ack:[member_key,...] } to mark them picked up.
    if (body.action === 'bbc_feed') {
      const { data: st } = await db.from('cb_settings').select('hook_key').eq('id', 1).maybeSingle();
      if (!st || !st.hook_key || String(body.key || '') !== st.hook_key) return fail('Not allowed.', 403);
      if (Array.isArray(body.ack) && body.ack.length) {
        await db.from('cb_bbc_flow').update({ feed_seen_at: new Date().toISOString() }).in('member_key', body.ack.map(String).slice(0, 500));
        await db.from('cb_mc_flow').update({ feed_seen_at: new Date().toISOString() }).in('token', body.ack.map(x => String(x).replace(/^mc:/, '')).slice(0, 500));
        return json({ ok: true, acked: body.ack.length });
      }
      const rows = await allRows(() => db.from('cb_bbc_flow').select('member_key, full_name, phone, email, signed_at, uniform_claim, sub_consent, day_id').eq('status', 'signed').is('feed_seen_at', null).order('signed_at'));
      const signups = (rows || []).map(f => ({ member_key: f.member_key, name: f.full_name, phone: f.phone, email: f.email,
        signed_at: f.signed_at, wants_uniform: !!f.uniform_claim, agreed_weekly: !!f.sub_consent, day_id: f.day_id }));
      const mrows = await allRows(() => db.from('cb_mc_flow').select('token, member_key, full_name, signup_name, phone, signup_phone, email, signed_at, sub_consent, day_id').eq('status', 'signed').is('feed_seen_at', null).order('signed_at'));
      for (const f of (mrows || [])) signups.push({ member_key: 'mc:' + f.token, name: (f.full_name || f.signup_name || '') + ' (Masters Club)', club: 'Masters Club', phone: f.signup_phone || f.phone, email: f.email,
        signed_at: f.signed_at, wants_uniform: false, agreed_weekly: !!f.sub_consent, day_id: f.day_id });
      return json({ ok: true, signups });
    }

    // ---- Student profile-photo feed for Mark's hub (coloured-belts-44). key is cb_settings.hook_key. ----
    // Returns student profile photos (cropped from grading photos) as short-lived signed URLs; the hub saves its own copy.
    // Pass { ack:[member_key,...] } to mark versions as pulled. Pass { all:true } for every current photo, not just new/updated.
    if (body.action === 'profile_photos') {
      const { data: st } = await db.from('cb_settings').select('hook_key').eq('id', 1).maybeSingle();
      if (!st || !st.hook_key || String(body.key || '') !== st.hook_key) return fail('Not allowed.', 403);
      if (Array.isArray(body.ack) && body.ack.length) {
        await db.from('cb_profile_photos').update({ feed_seen_at: new Date().toISOString() }).in('member_key', body.ack.map(String).slice(0, 500));
        return json({ ok: true, acked: body.ack.length });
      }
      const rows = await allRows(() => {
        let q = db.from('cb_profile_photos').select('member_key, full_name, path, updated_at').order('updated_at');
        if (!body.all) q = q.is('feed_seen_at', null);   // default: only photos the hub hasn't pulled yet
        return q;
      });
      const bucket = db.storage.from('profile-photos');
      // The hub matches each photo to its student by school + parent mobile (it doesn't store member_key).
      const keys = (rows || []).map(r => r.member_key);
      let info = new Map();
      if (keys.length) {
        const { data: mem } = await db.from('efc_members').select('member_key, location, phone, guardian_phone').in('member_key', keys);
        info = new Map((mem || []).map(m => [m.member_key, m]));
      }
      const photos = [];
      for (const r of rows || []) {
        const { data: v } = await bucket.createSignedUrl(r.path, 24 * 3600);   // 24h link; the hub saves its own copy
        if (!v || !v.signedUrl) continue;
        const m = info.get(r.member_key) || {};
        photos.push({ member_key: r.member_key, name: r.full_name, school: schoolLabel(m.location) || null,
          phone: m.phone || m.guardian_phone || null, url: v.signedUrl, updated_at: r.updated_at });
      }
      return json({ ok: true, photos });
    }

    // ---- Upcoming grading days feed for Mark's hub. key is cb_settings.hook_key. ----
    // The next ~60 days of grading days, so the hub can show a "Today & coming up" strip and deep-link into the
    // Grading Floor (/grading/floor/?day=<day_id>). No end time is stored on a day, so end_time is null.
    // Status: 'on' (today, not closed), 'finished' (closed), else 'scheduled'. (Days are deleted, not "cancelled".)
    if (body.action === 'grading_days') {
      const { data: st } = await db.from('cb_settings').select('hook_key').eq('id', 1).maybeSingle();
      if (!st || !st.hook_key || String(body.key || '') !== st.hook_key) return fail('Not allowed.', 403);
      const now = new Date();
      const todayIso = now.toISOString().slice(0, 10);
      const untilIso = new Date(now.getTime() + 60 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const rows = await allRows(() => db.from('cb_days')
        .select('day_id, grading_date, location, start_time, bb, private, closed')
        .gte('grading_date', todayIso).lte('grading_date', untilIso).order('grading_date'));
      const days = (rows || []).map(d => ({
        day_id: d.day_id,
        date: d.grading_date,
        school: schoolLabel(d.location) || d.location || null,
        venue: d.location || null,
        start_time: d.start_time || null,
        end_time: null,                                   // not stored on a grading day
        status: d.closed ? 'finished' : (d.grading_date === todayIso ? 'on' : 'scheduled'),
        bb: !!d.bb,
        private: !!d.private,
        floor_url: '/grading/floor/?day=' + d.day_id
      }));
      return json({ ok: true, days });
    }

    // ---- The hub sends approved Little Dragons nominations (coloured-belts-36.sql) ----
    // { action:'ld_nominate', key, day_id?, nominations:[{ nomination_id?, efc_reference?, member_key?, full_name?, school?, belt, current_belt?, remove? }] }
    // Each nomination becomes (or updates) an entry on the Little Dragons grading day, so the family pipeline runs. key is cb_settings.hook_key.
    if (body.action === 'ld_nominate') {
      const { data: st } = await db.from('cb_settings').select('hook_key').eq('id', 1).maybeSingle();
      if (!st || !st.hook_key || String(body.key || '') !== st.hook_key) return fail('Not allowed.', 403);
      const noms = Array.isArray(body.nominations) ? body.nominations : [];
      if (!noms.length) return fail('No nominations.');
      // The grading day: the one named, else the next upcoming Little Dragons day.
      const today = sydParts(Date.now()).ymd;
      let day = null;
      if (body.day_id) { const { data: d } = await db.from('cb_days').select('day_id').eq('day_id', String(body.day_id)).maybeSingle(); day = d; }
      else { const { data: ds } = await db.from('cb_days').select('day_id').eq('programme', 'Taekwondo - Little Dragon').eq('bb', false).eq('closed', false).gte('grading_date', today).order('grading_date').limit(1); day = (ds || [])[0]; }
      if (!day) return fail('No Little Dragons grading day found.', 404);
      // The Little Dragon belt ladder, to recognise and tidy up the belt each child is going for.
      const { data: ladder0 } = await db.from('cb_belts').select('belt').eq('programme', 'Taekwondo - Little Dragon');
      const norm = s => String(s || '').trim().toLowerCase().replace(/[–—]/g, '-').replace(/\s*belt\s*$/, '').replace(/\s+/g, ' ');
      const canon = {};
      for (const b of (ladder0 || [])) canon[norm(b.belt)] = b.belt;
      const alias = { 'going for master': 'Master Belt', 'going for master belt': 'Master Belt', 'master red': 'Master Belt', 'master black': 'Master Belt', 'master - red': 'Master Belt', 'master - black': 'Master Belt' };
      const beltOf = raw => canon[norm(raw)] || alias[norm(raw)] || null;
      const results = [];
      for (const n of noms.slice(0, 500)) {
        const out = { nomination_id: n.nomination_id || null, ok: false };
        results.push(out);
        try {
          let member_key = String(n.member_key || '').trim();
          let full_name = String(n.full_name || '').trim();
          const school = String(n.school || '').trim();
          if ((!member_key || !full_name) && String(n.efc_reference || '').trim()) {
            const { data: m } = await db.from('efc_members').select('member_key, full_name').eq('efc_reference', String(n.efc_reference).trim()).maybeSingle();
            if (m) { member_key = member_key || m.member_key; full_name = full_name || m.full_name || ''; }
          }
          if (!member_key) { out.error = 'Could not find the child (need member_key or a known efc_reference).'; continue; }
          out.member_key = member_key;
          const { data: ex } = await db.from('cb_entries').select('entry_id, paid, booked_at').eq('day_id', day.day_id).eq('member_key', member_key).maybeSingle();
          // Withdraw a nomination ("Not this time") -- but never silently drop one who's already booked or paid.
          if (n.remove === true || norm(n.belt) === 'not this time') {
            if (!ex) { out.ok = true; out.status = 'not_found'; }
            else if (ex.paid || ex.booked_at) { out.ok = true; out.status = 'kept_already_booked'; out.entry_id = ex.entry_id; }
            else { await db.from('cb_entries').delete().eq('entry_id', ex.entry_id); out.ok = true; out.status = 'removed'; out.entry_id = ex.entry_id; }
            continue;
          }
          const belt_to = beltOf(n.belt);
          if (!belt_to) { out.error = 'Unknown belt "' + String(n.belt || '') + '".'; continue; }
          if (!full_name) { out.error = "Missing the child's name."; continue; }
          // The three Little Dragons grading tracks: Red/Black to LD Master; White Stripe to Dragons Yellow; Master to Dragons Orange (moving up into Dragons)
          const TRACK = { 'Master Belt': ['Red/Black Belt', 'Taekwondo - Little Dragon'], 'Yellow Belt': ['White Stripe Belt', 'Taekwondo'], 'Orange Belt': ['Master Belt', 'Taekwondo'] };
          const tr = TRACK[belt_to];
          const belt_from = tr ? tr[0] : (String(n.current_belt || '').trim() || 'White Belt');
          const fields = { full_name, belt_from, belt_to, to_programme: tr ? tr[1] : null, school: school || null, ld_nomination_id: n.nomination_id ? String(n.nomination_id) : null };
          if (ex) {
            await db.from('cb_entries').update(fields).eq('entry_id', ex.entry_id);
            out.ok = true; out.status = 'updated'; out.entry_id = ex.entry_id;
          } else {
            const { data: ins, error: ie } = await db.from('cb_entries').insert({ day_id: day.day_id, member_key, ...fields }).select('entry_id').maybeSingle();
            if (ie) throw ie;
            out.ok = true; out.status = 'created'; out.entry_id = ins && ins.entry_id;
          }
        } catch (e) { out.error = String(e && e.message || e).slice(0, 200); }
      }
      return json({ ok: true, day_id: day.day_id, results });
    }

    // ---- Grading helpers: a select black belt opens their personal link, sees the grading days they can help at,
    // and taps to put their hand up (or pull out). { action: 'helper_info' | 'helper_toggle', token, day_id?, on? } ----
    // ID card photo link (public, by token): who it's for, and upload the photo (waits for staff to approve in AMA ID Cards)
    if (body.action === 'idphoto_info' || body.action === 'idphoto_upload') {
      const tok = String(body.token || '');
      if (!/^[A-Za-z0-9_-]{8,40}$/.test(tok)) return json({ ok: false, error: 'This link is not valid.' }, 404);
      const { data: pp } = await db.from('people').select('id, name, photo_pending_at').eq('photo_token', tok).maybeSingle();
      if (!pp) return json({ ok: false, error: 'This link has expired. Please ask AMA for a new one.' }, 404);
      if (body.action === 'idphoto_info') return json({ ok: true, first: first(pp.name), sent: !!pp.photo_pending_at });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
      if (!m) return json({ ok: false, error: 'Please choose a photo.' }, 400);
      const bytes = Uint8Array.from(atob(m[1]), c => c.charCodeAt(0));
      if (bytes.length < 5000 || bytes.length > 4_000_000) return json({ ok: false, error: 'That photo is too small or too large. Please try another.' }, 400);
      const path = `photos/pending-${pp.id}-${Date.now()}.jpg`;
      const { error: ue } = await db.storage.from('cards').upload(path, bytes, { contentType: 'image/jpeg', upsert: false });
      if (ue) return json({ ok: false, error: 'The photo could not be saved. Please try again.' }, 500);
      const { data: old } = await db.from('people').select('photo_pending_path').eq('id', pp.id).maybeSingle();
      await db.from('people').update({ photo_pending_path: path, photo_pending_at: new Date().toISOString() }).eq('id', pp.id);
      if (old && old.photo_pending_path && old.photo_pending_path !== path) await db.storage.from('cards').remove([old.photo_pending_path]).catch(() => {});
      return json({ ok: true });
    }

    // ---- School holiday camp helpers (/camp-helpers/): same helpers and name search as gradings; up to 5 a day ----
    // { action: 'camp_helper_info' | 'camp_helper_toggle', token, day?, on? }. Full days aren't shown unless you're on them.
    if (body.action === 'camp_helper_info' || body.action === 'camp_helper_toggle') {
      const h = await helperByToken(db, body.token);
      if (!h) return json({ ok: false, error: "This link isn't valid any more. Please contact the office." }, 404);
      const today = new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10);
      if (body.action === 'camp_helper_toggle') {
        const day = String(body.day || '');
        const { data: d } = await db.from('camp_days').select('day, cap, closed').eq('day', day).maybeSingle();
        if (!d || d.closed || d.day < today) return json({ ok: false, error: "That day isn't open for helpers." }, 400);
        if (body.on !== false) {
          const { data: mineRow } = await db.from('camp_helper_signups').select('helper_id').eq('day', day).eq('helper_id', h.helper_id).maybeSingle();
          if (!mineRow) {
            const { count } = await db.from('camp_helper_signups').select('helper_id', { count: 'exact', head: true }).eq('day', day);
            if ((count || 0) >= (d.cap || 5)) return json({ ok: false, full: true, error: 'Sorry, that day just filled up.' });
            await db.from('camp_helper_signups').insert({ day, helper_id: h.helper_id });
          }
        } else await db.from('camp_helper_signups').delete().eq('day', day).eq('helper_id', h.helper_id);
      }
      const { data: days } = await db.from('camp_days').select('day, title, location, cap, closed').gte('day', today).order('day');
      const ds = (days || []).map(d => d.day), counts = {}, mine = new Set();
      if (ds.length) { const { data: su } = await db.from('camp_helper_signups').select('day, helper_id').in('day', ds); for (const r of (su || [])) { counts[r.day] = (counts[r.day] || 0) + 1; if (r.helper_id === h.helper_id) mine.add(r.day); } }
      return json({ ok: true, name: first(h.full_name), days: (days || []).map(d => ({ day: d.day, title: d.title, location: d.location, closed: d.closed, mine: mine.has(d.day), full: !mine.has(d.day) && (counts[d.day] || 0) >= (d.cap || 5) })) });
    }
    // ---- Cron, early each morning: text Hakan (camp_helper_settings.notify_staff) who is helping at today's camp ----
    if (body.action === 'camp_helper_morning') {
      const { data: okCron } = await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' });
      if (okCron !== true) return fail('Not allowed.', 403);
      const today = String(body.day || new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10));
      const { data: d } = await db.from('camp_days').select('day, title, location, closed, notified_at').eq('day', today).maybeSingle();
      if (!d || d.closed) return json({ ok: true, skipped: 'no camp today' });
      if (d.notified_at && !body.force) return json({ ok: true, skipped: 'already sent' });
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up.', 409);
      const { data: su } = await db.from('camp_helper_signups').select('helper_id, created_at').eq('day', today).order('created_at');
      const hids = (su || []).map(r => r.helper_id);
      const { data: hs } = hids.length ? await db.from('cb_helpers').select('helper_id, full_name').in('helper_id', hids) : { data: [] };
      const names = hids.map(id => ((hs || []).find(x => x.helper_id === id) || {}).full_name).filter(Boolean);
      const when = new Date(today + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Australia/Sydney' });
      const text = names.length ? `Holiday camp helpers today (${when}, ${d.title}): ${names.join(', ')}. - AMA` : `No helpers have signed up for today's holiday camp (${when}, ${d.title}). - AMA`;
      const { data: st } = await db.from('camp_helper_settings').select('notify_staff').eq('id', 1).maybeSingle();
      const ids = (st?.notify_staff || []).map(String);
      const { data: who } = ids.length ? await db.from('cb_staff').select('name, mobile, email').in('staff_id', ids) : { data: [] };
      const res = [];
      for (const s2 of (who || [])) {
        const phone = phoneE164(s2.mobile); if (!phone) { res.push({ name: s2.name, status: 'no mobile' }); continue; }
        try { const cid = await contactFor({ guardian_name: s2.name, full_name: s2.name, email: s2.email || null }, phone); if (!cid) throw new Error('no contact'); await sendSms(cid, text); res.push({ name: s2.name, status: 'sent' }); }
        catch (er) { res.push({ name: s2.name, status: 'failed', error: String(er && er.message || er).slice(0, 120) }); }
      }
      if (res.some(r => r.status === 'sent')) await db.from('camp_days').update({ notified_at: new Date().toISOString() }).eq('day', today);
      return json({ ok: true, text, sent: res });
    }

    if (body.action === 'helper_info' || body.action === 'helper_toggle') {
      const h = await helperByToken(db, body.token);
      if (!h) return json({ ok: false, error: "This link isn't valid any more. Please contact the office." }, 404);
      const age = await helperAgeOf(db, h.member_key);
      const today = new Date().toISOString().slice(0, 10);
      if (body.action === 'helper_toggle') {
        const dayId = String(body.day_id || '');
        const { data: d } = await db.from('cb_days').select('day_id, bb, programme, helper_open, helper_cap, helper_audience, closed, grading_date').eq('day_id', dayId).maybeSingle();
        if (!d || !d.helper_open || d.closed || d.grading_date < today) return json({ ok: false, error: "That day isn't open for helpers." }, 400);
        if (!d.bb && (!helperCanSee(d.helper_audience, age) || !helperSeesDay(h, d))) return json({ ok: false, error: "That day isn't available for you." }, 403);
        if (body.on !== false) {
          const { data: mineRow } = await db.from('cb_helper_signups').select('helper_id').eq('day_id', dayId).eq('helper_id', h.helper_id).maybeSingle();
          if (!mineRow) {
            const { count } = await db.from('cb_helper_signups').select('helper_id', { count: 'exact', head: true }).eq('day_id', dayId);
            if ((count || 0) >= (d.helper_cap || 0)) return json({ ok: false, full: true, error: 'That day is full now.' });
            await db.from('cb_helper_signups').insert({ helper_id: h.helper_id, day_id: dayId });
          }
        } else {
          await db.from('cb_helper_signups').delete().eq('helper_id', h.helper_id).eq('day_id', dayId);
        }
      }
      const { data: days } = await db.from('cb_days').select('day_id, grading_date, start_time, location, bb, programme, belts, helper_cap, helper_audience').eq('helper_open', true).eq('closed', false).gte('grading_date', today).order('grading_date').order('start_time', { nullsFirst: false });
      const ids = (days || []).map(d => d.day_id), counts = {}, mine = new Set();
      if (ids.length) { const { data: su } = await db.from('cb_helper_signups').select('day_id, helper_id').in('day_id', ids); for (const r of (su || [])) { counts[r.day_id] = (counts[r.day_id] || 0) + 1; if (r.helper_id === h.helper_id) mine.add(r.day_id); } }
      const coloured = (days || []).filter(d => !d.bb && helperCanSee(d.helper_audience, age) && (helperSeesDay(h, d) || mine.has(d.day_id))).map(d => helperDayRow(d, counts, mine));
      const blackbelt = (days || []).filter(d => d.bb).map(d => helperDayRow(d, counts, mine));
      return json({ ok: true, name: first(h.full_name), age, coloured, blackbelt });
    }

    // ---- Shared sign-up link (/grading/helpers/#join): find your own name, then self-serve join. ----
    // You never see the whole list: you type your name and only matches come back (an invited black belt or an
    // extra — every active cb_helpers row). No sign-in. Each already has a token, so joining just hands it back.
    if (body.action === 'helper_public_find') {
      const q = String(body.q || '').replace(/\s+/g, ' ').trim();
      if (q.length < 2) return json({ ok: true, people: [] });   // nothing shows until they type part of their name
      const like = '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';
      const { data: hs } = await db.from('cb_helpers').select('helper_id, full_name').eq('active', true).ilike('full_name', like).order('full_name').limit(12);
      const seen = new Set(), list = [];
      for (const h of (hs || [])) { const nm = (h.full_name || '').trim(); if (!nm) continue; const k = nm.toLowerCase(); if (seen.has(k)) continue; seen.add(k); list.push({ id: h.helper_id, name: nm }); }
      return json({ ok: true, people: list });
    }
    // Pick your name on the shared link: hand back that helper's token so they see their own day picker.
    // Only an active helper (an invited black belt or an extra) can be picked — no new names are created here.
    if (body.action === 'helper_public_join') {
      const { data: h } = await db.from('cb_helpers').select('token, active').eq('helper_id', String(body.id || '')).maybeSingle();
      if (!h || !h.active) return fail("We couldn't find your name. Please pick it from the list, or ask the office.", 404);
      return json({ ok: true, token: h.token });
    }

    // ---- Undo a logged change from the alert link (token-gated, no sign-in). { action: 'undo', token, all?, peek? } ----
    // The token is the secret in the texted/emailed Undo link; the batch is derived from it (never guessable on its own).
    // all=1 reverses every not-yet-undone change made in the same action (e.g. a whole "set everyone to White Belt").
    // peek=1 just reports what would be undone, without doing it.
    if (body.action === 'undo') {
      const token = String(body.token || '');
      if (!/^[a-f0-9]{8,40}$/.test(token)) return fail('That undo link is not valid.', 400);
      const { data: row } = await db.from('activity_log').select('*').eq('undo_token', token).maybeSingle();
      if (!row) return fail('That undo link is not valid.', 404);
      const reversible = r => r.undo && !r.undone_at && (!r.undo_expires || new Date(r.undo_expires) > new Date());
      let rows = [row];
      if (body.all && row.batch) { const { data: b } = await db.from('activity_log').select('*').eq('batch', row.batch); rows = (b || []).filter(reversible); }
      else rows = reversible(row) ? [row] : [];
      if (!rows.length) {
        if (row.undone_at) return json({ ok: true, already: true, summary: row.summary });
        return fail('This change can no longer be undone — the 24-hour window has passed.', 409);
      }
      if (body.peek) return json({ ok: true, peek: true, count: rows.length, summary: row.summary, action: row.action, when: row.at, expires: row.undo_expires });
      const nowIso = new Date().toISOString(); let done = 0; const errs = [];
      for (const r of rows) {
        const u = r.undo; if (!u || !u.table) continue;
        try {
          if (u.reinsert) { const { error } = await db.from(u.table).upsert(u.reinsert); if (error) { errs.push(error.message); continue; } }
          else if (u.set && u.key) { let q = db.from(u.table).update(u.set); for (const [k, v] of Object.entries(u.key)) q = q.eq(k, v); const { error } = await q; if (error) { errs.push(error.message); continue; } }
          else continue;
          await db.from('activity_log').update({ undone_at: nowIso, undone_by: 'undo-link' }).eq('id', r.id);
          done++;
        } catch (er) { errs.push(String(er && er.message || er)); }
      }
      if (!done) return fail('Could not undo: ' + (errs[0] || 'nothing to reverse'), 409);
      return json({ ok: true, count: done, total: rows.length, summary: row.summary, failed: errs.length });
    }

    // ---- A family replied to the grading text (GoHighLevel "Customer replied" workflow, coloured-belts-16.sql) ----
    // { action: 'reply', key, phone, message }: if it's a YES, every student from that family who was invited (and hasn't
    // booked) for a coming grading day is marked "Said YES", and is texted the booking link (the "Reminder to book" wording,
    // which is the official invitation). Anything else is just noted. The key is cb_settings.reply_key.
    if (body.action === 'reply') {
      const { data: st } = await db.from('cb_settings').select('*').eq('id', 1).maybeSingle();
      if (!st || !st.reply_key || String(body.key || '') !== st.reply_key) return fail('Not allowed.', 403);
      const msg = String(body.message || '').trim(), p9 = String(body.phone || '').replace(/\D/g, '').slice(-9);
      // Which channel did they reply on? GoHighLevel sends "channel" (or "type") = "Email"/"SMS"; default to SMS when it's absent.
      const chRaw = String(body.channel || body.type || '').toLowerCase(), viaEmail = /mail/.test(chRaw);
      const bodyEmail = String(body.email || '').trim().toLowerCase(), okBodyEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(bodyEmail);
      // The same reply delivered twice (GoHighLevel can fire its workflow more than once): handle it only once, so a family never
      // gets two answers. A repeat of the same words from the same number within 15 minutes is ignored (coloured-belts-34.sql).
      { const who = p9.length === 9 ? p9 : (okBodyEmail ? bodyEmail : '');
        if (who && msg) {
          const h = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg.toLowerCase().replace(/\s+/g, ' '))));
          try {
            await db.from('cb_reply_seen').delete().eq('who', who).lt('seen_at', new Date(Date.now() - 15 * 60e3).toISOString());
            const { error: seenErr } = await db.from('cb_reply_seen').insert({ who, h });
            if (seenErr && (seenErr.code === '23505' || /duplicate/i.test(seenErr.message || ''))) {
              // A short answer like "2" can be a real second reply (e.g. after "that session is full"): only treat it as the
              // same delivery when it's within 90 seconds. Longer messages: within 15 minutes.
              const win = msg.replace(/\s/g, '').length <= 3 ? 90e3 : 15 * 60e3;
              const { data: prev } = await db.from('cb_reply_seen').select('seen_at').eq('who', who).eq('h', h).maybeSingle();
              if (!prev || !prev.seen_at || Date.now() - Date.parse(prev.seen_at) < win) return json({ ok: true, duplicate: true });
              await db.from('cb_reply_seen').update({ seen_at: new Date().toISOString() }).eq('who', who).eq('h', h);
            }
          } catch (_) { /* no dedupe table yet: carry on */ }
        } }
      if (p9.length !== 9 && !okBodyEmail) return json({ ok: true, matched: 0, why: 'no mobile or email' });
      // ---- Grading control by SMS (coloured-belts-43): the grading-alert number was texted when a grading started;
      //      it replies FINISHED to close that grading, which fires the Black Belt Club welcome flow. If more than one
      //      grading is open, we text back and ask which school. Handled before family replies — this number isn't a family. ----
      if (p9.length === 9 && st.grading_alert_on !== false) {
        const gp9 = String(st.grading_alert_phone || '').replace(/\D/g, '').slice(-9);
        if (gp9 && p9 === gp9 && /\b(finish|finished|finito|done|complete|completed|wrapped|all done|ended)\b/i.test(msg)) {
          const replyAdmin = async text => { try { const cid = await contactFor({ guardian_name: 'AMA grading', full_name: 'AMA grading' }, phoneE164(body.phone)); if (cid) await sendSms(cid, text); } catch (_) { /* ignore */ } };
          const since = new Date(Date.now() - 36 * 3600e3).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
          const { data: od } = await db.from('cb_days').select('day_id, location, grading_date, bb')
            .eq('closed', false).not('started_prompt_at', 'is', null).gte('grading_date', since)
            .order('grading_date', { ascending: false });
          const openDays = od || [];
          if (!openDays.length) { await replyAdmin("There's no grading open to finish right now — you'll get a text when one starts."); return json({ ok: true, grading: 'none_open' }); }
          const hits = openDays.filter(d => `${String(d.location || '').toLowerCase()} ${schoolLabel(d.location).toLowerCase()}`.split(/\s+/).some(w => w.length >= 3 && msg.toLowerCase().includes(w)));
          // "finished all", one open grading, or every grading the reply names is at the same school (e.g. the 4pm and the
          // 5:15pm at Marrickville): finish them all. Only ask when the named gradings are at different schools.
          const all = /\ball\b|\bboth\b|\beverything\b/i.test(msg);
          const pick = all ? openDays : hits.length ? hits : (new Set(openDays.map(d => d.location)).size === 1 ? openDays : []);
          if (!pick.length || new Set(pick.map(d => d.location)).size > 1) {
            const names = [...new Set(openDays.map(d => schoolLabel(d.location)))].join(', ');
            await replyAdmin(`You've got gradings open at ${names}. Reply with FINISHED and the school, e.g. "finished ${schoolLabel(openDays[0].location)}", or "finished all".`);
            return json({ ok: true, grading: hits.length > 1 ? 'ambiguous_multi' : 'ambiguous', open: openDays.length });
          }
          const done = [];
          for (const target of pick) {
            await db.from('cb_days').update({ closed: true }).eq('day_id', target.day_id);
            if (target.bb) {
              // Black belt day: email the oath links (bboath function, authorised with the service role key).
              let sent = null, failed = 0;
              try {
                const r = await http(env.SUPABASE_URL + '/functions/v1/bboath', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY },
                  body: JSON.stringify({ action: 'send', day_id: target.day_id }) });
                const j = await r.json().catch(() => ({})); if (j && j.ok) { sent = j.sent; failed = j.failed || 0; }
              } catch (_) { /* reported below */ }
              done.push({ day_id: target.day_id, bb: true, location: target.location, sent, failed });
            } else done.push({ day_id: target.day_id, bb: false, location: target.location });
          }
          const school = schoolLabel(pick[0].location), n = done.length, bbd = done.filter(x => x.bb), cbd = done.filter(x => !x.bb);
          const parts = [];
          if (cbd.length) parts.push(`${cbd.length > 1 ? cbd.length + ' gradings' : 'grading'} marked finished. The Black Belt Club invites are on their way.`);
          for (const x of bbd) parts.push(x.sent == null ? `Black belt grading marked finished, but the Black Belt Oath emails didn't go. Check the Toolkit.` : `Black belt grading marked finished. Black Belt Oath links emailed to ${x.sent}${x.failed ? `, ${x.failed} couldn't be sent (check the Toolkit)` : ''}.`);
          await replyAdmin(`Done — AMA ${school}: ${parts.join(' ')}`);
          return json({ ok: true, grading: 'finished', finished: n, days: done });
        }
      }
      // ---- Service award replies: a family answers the award text with a day/time ("This sat 10.40 works!").
      //      If the number got an award link in the last 45 days, read the day and time, book the matching class they can do
      //      (same list as their link, via drive-upload) and text back. A day with no clear class: text back that day's
      //      classes. No day or time in the message: fall through to the normal reply logic. ----
      if (p9.length === 9 && !viaEmail) {
        const since = new Date(Date.now() - 45 * 864e5).toISOString();
        const { data: atoks } = await db.from('lsa_memory_tokens').select('token, member_key, person_name, years').eq('sms_phone9', p9).gte('sms_sent_at', since);
        let picked: any = awardReplyWhen(msg);
        // An answer to "which location?" (1, 2, 3 or a location name): book from the options we texted
        let pendingPick: Record<string, any> = {};
        if ((atoks || []).length) {
          const { data: pend } = await db.from('lsa_memory_tokens').select('token, reply_pending').eq('sms_phone9', p9).not('reply_pending', 'is', null);
          const live = (pend || []).filter((x: any) => x.reply_pending && Date.parse(x.reply_pending.at) > Date.now() - 3 * 864e5);
          if (live.length) {
            const n = (msg.match(/^\s*(\d)\b/) || [])[1], named = { location: awardLoc(msg) };
            const yes = /^\s*(yes|yep|yeah|yea|ok|okay|sure|y|sounds good|perfect|great)\b/i.test(msg);
            for (const x of live) {
              const opts = x.reply_pending.options || [];
              const o = n ? opts[+n - 1] : (yes && opts.length === 1) ? opts[0] : opts.find((c: any) => named && named.location && c.location === named.location);
              if (o) pendingPick[x.token] = o;
            }
            if (Object.keys(pendingPick).length && !(picked && picked.date)) picked = { pending: true };
          }
        }
        if ((atoks || []).length && picked) {
          const DU = env.SUPABASE_URL + '/functions/v1/drive-upload';
          const firstOf = (n: string) => String(n || '').trim().split(/\s+/)[0];
          // siblings on one number: the ones the reply names, else all of them
          const named = atoks!.filter(t => new RegExp('\\b' + firstOf(t.person_name).replace(/[^A-Za-z]/g, '') + '\\b', 'i').test(msg));
          const who = named.length ? named : atoks!;
          const booked: any[] = [], unsure: any[] = [];
          for (const t of who) {
            let cl: any = null;
            try { const r = await http(DU + '?classes=' + encodeURIComponent(t.token)); cl = await r.json(); } catch (_) { /* below */ }
            if (!cl || !Array.isArray(cl.classes)) { unsure.push({ t, why: 'no classes' }); continue; }
            const m: any = picked.pending ? (pendingPick[t.token] ? { one: pendingPick[t.token] } : { one: null, day: [], why: 'no answer for them' }) : awardMatch(cl.classes, picked, cl.trains_at || cl.school);
            if (m.ask) { await db.from('lsa_memory_tokens').update({ reply_pending: { at: new Date().toISOString(), options: m.ask } }).eq('token', t.token); unsure.push({ t, ask: m.ask }); continue; }
            // Asked for today at a location that needs a day's notice (the award comes over from Marrickville): say so and offer the next one
            const todayYmd = new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10), home = cl.trains_at || cl.school;
            if (!m.one && !picked.pending && picked.date === todayYmd && home && home !== 'Marrickville' && (!picked.location || picked.location === home)) {
              const wdT = new Date(todayYmd + 'T00:00:00Z').getUTCDay(), at = (c: any) => c.location === home;
              const sameTime = (c: any) => picked.time ? c.time === picked.time : true;
              const next = cl.classes.find((c: any) => at(c) && c.date > todayYmd && sameTime(c) && new Date(c.date + 'T00:00:00Z').getUTCDay() === wdT)
                || cl.classes.find((c: any) => at(c) && c.date > todayYmd && sameTime(c)) || null;
              if (next) await db.from('lsa_memory_tokens').update({ reply_pending: { at: new Date().toISOString(), options: [next] } }).eq('token', t.token);
              unsure.push({ t, notice: { home, next } });
              continue;
            }
            if (m.one) await db.from('lsa_memory_tokens').update({ reply_pending: null }).eq('token', t.token);
            if (m.one) {
              try {
                const r = await http(DU, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t.token, book: m.one }) });
                const j = await r.json().catch(() => ({}));
                if (r.ok && j.ok) booked.push({ t, c: m.one }); else unsure.push({ t, why: j.error || 'not booked', day: m.day });
              } catch (er) { unsure.push({ t, why: String(er), day: m.day }); }
            } else unsure.push({ t, day: m.day, why: m.why });
          }
          let { data: em } = await db.from('efc_members').select('guardian_name').in('member_key', who.map(t => t.member_key)).not('guardian_name', 'is', null).limit(1);
          if (!em || !em.length) ({ data: em } = await db.from('efc_members').select('guardian_name').ilike('full_name', String(who[0].person_name).replace(/[%_]/g, '')).not('guardian_name', 'is', null).limit(1));
          const hi = (em && em[0] && firstOf(String(em[0].guardian_name).split('/')[0])) || (who.length === 1 ? firstOf(who[0].person_name) : '');
          const dayTxt = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
          const t12x = (t: string) => { const [h, mm] = t.split(':').map(Number); return ((h + 11) % 12 + 1) + ':' + String(mm).padStart(2, '0') + (h < 12 ? 'am' : 'pm'); };
          const lines: string[] = [];
          if (booked.length) {
            const c = booked[0].c, names = booked.map(b => firstOf(b.t.person_name)).join(' and ');
            lines.push(`Thanks${hi ? ' ' + hi : ''}! ${names} ${booked.length > 1 ? 'are' : 'is'} booked for ${dayTxt(c.date)}, ${t12x(c.time)} at ${c.location}. Change it here: https://app.train-ama.com/memories/#${booked[0].t.token}`);
          }
          const notices = unsure.filter(u => u.notice);
          if (notices.length) {   // one message for the family
            const { home, next } = notices[0].notice, names = notices.map(u => firstOf(u.t.person_name)).join(' and ');
            const link = 'https://app.train-ama.com/memories/#' + notices[0].t.token;
            lines.push(`${booked.length ? '' : (hi ? 'Thanks ' + hi + '! ' : 'Thanks! ')}${home} needs a day's notice so we can bring the award over.` +
              (next ? ` Next one is ${dayTxt(next.date)}, ${t12x(next.time)} at ${home}. Reply YES to book ${names}, or pick here: ${link}` : ` Pick another day here: ${link}`));
          }
          const asks = unsure.filter(u => u.ask);
          if (asks.length) {   // one question for the family, numbered
            const o = asks[0].ask, c0 = o[0];
            lines.push(`${booked.length ? '' : (hi ? 'Thanks ' + hi + '! ' : 'Thanks! ')}Which location on ${dayTxt(c0.date)}, ${t12x(c0.time)}?\n${o.map((c: any, i: number) => `${i + 1} ${c.location}`).join('\n')}\nReply with the number.`);
          }
          for (const u of unsure.filter(u => !u.ask && !u.notice)) {
            const n = firstOf(u.t.person_name), link = 'https://app.train-ama.com/memories/#' + u.t.token;
            if (u.day && u.day.length) lines.push(`${booked.length ? n + ': w' : (hi ? 'Thanks ' + hi + '! W' : 'Thanks! W')}hat time on ${dayTxt(u.day[0].date)}? ${[...new Set(u.day.map((c: any) => t12x(c.time)))].slice(0, 5).join(', ')}. Or pick here: ${link}`);
            // no class found: say nothing, staff will see the reply in GoHighLevel
          }
          if (lines.length && (booked.length || asks.length || notices.length || unsure.some(u => u.day && u.day.length))) {
            try { const cid = await contactFor({ guardian_name: hi || null, full_name: who[0].person_name, email: null }, phoneE164(body.phone)); if (cid) await sendSms(cid, lines.join('\n\n')); } catch (_) { /* ignore */ }
          }
          try { await db.from('activity_log').insert({ app: 'awards', action: 'award_reply', risk: 'low', actor_name: 'SMS reply', summary: `Award reply "${msg.slice(0, 120)}": booked ${booked.map(b => b.t.person_name + ' ' + b.c.date + ' ' + b.c.time + ' ' + b.c.location).join('; ') || 'nothing'}`, target: p9 }); } catch (_) { /* log only */ }
          return json({ ok: true, award: true, booked: booked.map(b => ({ name: b.t.person_name, ...b.c })), unsure: unsure.map(u => ({ name: u.t.person_name, why: u.why || null, ask: u.ask ? u.ask.map((c: any) => c.location) : null, options: (u.day || []).length })) });
        }
      }
      // ---- 4th Dan+ celebration dinner RSVP (dinner-rsvp-1): a guest replies YES/NO to the invite. A clear yes/no is
      //      recorded (and, for a shared number, for everyone on it) and stops here; anything else — e.g. a grading
      //      helper's session pick like "2" — falls through to the normal reply logic below. ----
      if (p9.length === 9) {
        let dguests = [];
        try { const { data } = await db.from('dinner_rsvp').select('id').eq('phone9', p9).eq('status', 'invited'); dguests = data || []; } catch (_) { /* no dinner table */ }
        if (dguests.length) {
          const yesDin = /^\s*(yes|yep|yeah|yup|yes please|count me in|i['’]?m in|we['’]?re in|coming|see you there|attending|will be there|be there|absolutely|definitely|of course|love to|sounds? (?:good|great))\b/i.test(msg) || (/\byes\b/i.test(msg) && !/\bno\b/i.test(msg));
          const noDin = /^\s*(no\b|nope|nah|can['’]?t|cannot|sorry|unfortunately|won['’]?t|not able|unable|afraid not)/i.test(msg) || /\b(can['’]?t make|won['’]?t make|not coming|not able to|can['’]?t attend)\b/i.test(msg);
          if (yesDin !== noDin) {   // exactly one matched: a clear answer
            await db.from('dinner_rsvp').update({ status: yesDin ? 'yes' : 'no', reply_text: msg.slice(0, 300), responded_at: new Date().toISOString(), synced_at: null }).eq('phone9', p9).eq('status', 'invited');
            return json({ ok: true, dinner_rsvp: yesDin ? 'yes' : 'no', guests: dguests.length });
          }
        }
      }
      // ---- A 4th Dan+ student answering the black belt grading helper text (prep-update-27, -28): "2", "1 and 3", "3, 1",
      //      "all" books them into those sessions (never past a session's cap of 6), "no / can't" is noted.
      //      Anything else carries on as a normal reply. ----
      if (p9.length === 9) {
        let hs = [];
        try { const { data } = await db.from('prep_helpers').select('cycle_id, student_id, offered_slots, senior, slot_ids').not('offered_at', 'is', null).is('declined_at', null); hs = (data || []).filter(h => !(h.slot_ids || []).length); } catch (_) { /* no helper tables */ }
        // Read the session numbers out of the reply. A bare list ("2", "1 and 3") is read as-is; a worded pick
        // ("Hi Eleni can do 1, 2 and 3", "available for 1 and 3") is read only when, after the intent phrase, what's
        // left is still basically just the numbers -- so a message that merely mentions a number ("what time is session 3?",
        // "can do 2 of them") is never misread as a session pick.
        const NUM_ONLY = /^\s*(?:(?:options?|numbers?|sessions?|no\.?)\s*|#)?[1-9](?:\s*(?:,|&|\+|\/|and|or|then)?\s*(?:(?:options?|numbers?|sessions?)\s*)?[1-9])*\s*(?:please|pls|thanks?|thank you|cheers)?\s*[.!]*\s*$/i;
        const PICK_LEAD = /(?:can\s+do|can\s+help(?:\s+(?:at|with|out))?|could\s+do|happy\s+to\s+(?:do|help)|keen\s+(?:to\s+do|for)|available\s+(?:for|on)|free\s+(?:for|on)|i['’]?ll\s+(?:do|take)|i\s+can\s+do|put\s+me\s+(?:down|in)\s+for)\s+/i;
        const lead = msg.match(PICK_LEAD), numSrc = lead ? msg.slice(lead.index + lead[0].length) : msg;
        const nums = NUM_ONLY.test(numSrc) ? [...new Set((numSrc.match(/[1-9]/g) || []).map(Number))] : null;
        const allOf = /^\s*(all|all of them|all three|all 3|every one|everything|both)\b/i.test(msg);
        const noWay = /^\s*(no\b|nope|can'?t|cannot|unable|not available|sorry,? (?:i|we) can'?t)/i.test(msg);
        if (hs.length && (nums || allOf || noWay)) {
          const { data: ps } = await db.from('prep_students').select('student_id, full_name, contact_phone, contact_email').in('student_id', hs.map(h => h.student_id));
          const stu = (ps || []).find(x => String(x.contact_phone || '').replace(/\D/g, '').slice(-9) === p9), h = stu && hs.find(x => x.student_id === stu.student_id);
          if (h) {
            const fn = firstWord(stu.full_name) || 'there', phone = phoneE164(stu.contact_phone);
            const { data: slots } = await db.from('prep_helper_slots').select('*').eq('cycle_id', h.cycle_id).order('sort');
            const { data: ov } = await db.from('prep_overview').select('grading_to').eq('cycle_id', h.cycle_id).eq('student_id', h.student_id).maybeSingle();
            const day = (() => { const d = [...new Set((slots || []).map(x => String(x.grading_date || '').slice(0, 10)))]; if (d.length !== 1 || !d[0]) return ''; const [y, mo, dd] = d[0].split('-').map(Number); return new Date(Date.UTC(y, mo - 1, dd)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).replace(',', ''); })();
            const is4th = /^4th Dan$/.test(String((ov && ov.grading_to) || '').trim());
            // Sessions keep their real numbers in every message (1 = 8:00am, 2 = 12:00pm, 3 = 3:30pm), so a number always means the same session.
            const numOf = id => (slots || []).findIndex(x => x.slot_id === id) + 1;
            const replyHint = (nums2, four) => { const n = [...(nums2 || [])].sort((a, b) => a - b); if (n.length <= 1) return `Reply ${n[0] || 1} to help`; const list = a => a.length <= 2 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; const eg = n.length >= 3 ? [n[0], n[2]] : n; return four ? `Reply with every number you can do (e.g. ${list(eg)}, or ${list(n)}). The more you can do, the better` : `Reply with the number of each session you can do (e.g. ${list(eg)}, or just ${n[n.length - 1]})`; };
            const reply = async text => {
              if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return env.GHL_TEST === '1';
              try { const cid = await contactFor({ full_name: stu.full_name, email: stu.contact_email }, phone); await sendSms(cid, text); return true; } catch (_) { return false; }
            };
            const nowIso = new Date().toISOString(), offered = (h.offered_slots || []).filter(id => (slots || []).some(x => x.slot_id === id));
            const labels = ids => { const l = (slots || []).filter(x => ids.includes(x.slot_id)).map(x => x.label.replace(/ session$/, '')); return l.length <= 1 ? (l[0] || '') + ' session' : l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1] + ' sessions'; };
            if (noWay && !nums && !allOf) {
              await db.from('prep_helpers').update({ declined_at: nowIso, reply_text: msg.slice(0, 300), updated_at: nowIso }).eq('cycle_id', h.cycle_id).eq('student_id', h.student_id);
              await reply(`No worries, ${fn}, thanks for letting us know. - AMA`);
              return json({ ok: true, helper: 'declined' });
            }
            if (allOf && /^\s*both\b/i.test(msg) && offered.length !== 2) return json({ ok: true, helper: 'unclear' });
            const slotByNum = n => { const sl = (slots || [])[n - 1]; return sl && offered.includes(sl.slot_id) ? sl.slot_id : null; };   // typed number -> that real session, if it was offered
            const want = allOf ? offered : (nums || []).map(slotByNum).filter(Boolean);
            const bad = allOf ? [] : (nums || []).filter(n => !slotByNum(n));
            let res = { ok: [], full: [], uneven: [] };
            if (want.length) { const { data } = await db.rpc('prep_helper_claim', { p_cycle: h.cycle_id, p_student: h.student_id, p_slots: want, p_reply: msg.slice(0, 300), p_by: 'reply', p_balance: want.length === 1 }); res = data || res; }
            const got = res.ok || [], missed = [...(res.full || []), ...(res.uneven || [])];
            if (got.length) {
              let tpl = "Thanks {first_name}! You're helping at the {sessions} on {day} at AMA Sydenham.{full_note}{sword} Please arrive 15-30 minutes before in full uniform. See you there! - AMA";
              try { const { data: hset } = await db.from('prep_helper_settings').select('confirm_text').eq('id', 1).maybeSingle(); if (hset && String(hset.confirm_text || '').trim()) tpl = hset.confirm_text; } catch (_) { /* default wording */ }
              // Going for 4th Dan: settle (once) which of their sessions the sword is presented at, keeping the three sessions ~even.
              let swordSentence = '';
              if (is4th) {
                const { data: meRow } = await db.from('prep_helpers').select('slot_ids, sword_slot').eq('cycle_id', h.cycle_id).eq('student_id', h.student_id).maybeSingle();
                const booked = (meRow && meRow.slot_ids && meRow.slot_ids.length) ? meRow.slot_ids : got;
                let swordSlot = meRow && meRow.sword_slot;
                if (!(swordSlot && booked.includes(swordSlot))) {
                  const { data: allH } = await db.from('prep_helpers').select('sword_slot').eq('cycle_id', h.cycle_id);
                  const cntS = id => (allH || []).filter(r => r.sword_slot === id).length;
                  swordSlot = [...booked].sort((a, b) => (cntS(a) - cntS(b)) || ((slots || []).findIndex(s => s.slot_id === a) - (slots || []).findIndex(s => s.slot_id === b)))[0] || null;
                  if (swordSlot) await db.from('prep_helpers').update({ sword_slot: swordSlot }).eq('cycle_id', h.cycle_id).eq('student_id', h.student_id);
                }
                const lbl = ((slots || []).find(s => s.slot_id === swordSlot) || {}).label || '';
                swordSentence = lbl ? ` You'll be presented your 4th Dan sword at the ${lbl.replace(/ session$/, '')} session.` : " You'll be presented your 4th Dan sword during the day.";
              }
              const fill = { first_name: fn, sessions: labels(got), day, sword: swordSentence, full_note: missed.length ? ` The ${labels(missed)} ${missed.length > 1 ? 'are' : 'is'} already full.` : '' };
              await reply(String(tpl).replace(/\{(\w+)\}/g, (m, k) => (fill[k] != null ? fill[k] : '')).replace(/ on  at /, ' at ').trim());
              return json({ ok: true, helper: 'ok', slots: got, full: missed });
            }
            // Nothing booked: those sessions have just filled (or the numbers weren't choices). Offer what still needs helpers.
            const { data: all } = await db.from('prep_helpers').select('student_id, slot_ids, senior').eq('cycle_id', h.cycle_id);
            const cnt = x => (all || []).filter(r => (r.slot_ids || []).includes(x.slot_id) && r.student_id !== h.student_id && r.senior !== false).length;
            const roomAll = (slots || []).filter(x => cnt(x) < (x.cap ?? 6)), lowN = roomAll.length ? Math.min(...roomAll.map(cnt)) : 0;
            // 4th Dans: re-offer every session with room, dropping one only once it's within 2 of its cap and an emptier
            // session has room (then the emptier ones). Other helpers: any session.
            const open4th = roomAll.filter(x => cnt(x) < (x.cap ?? 6) - 2 || cnt(x) === lowN);
            const room = h.senior === false ? (slots || []) : (open4th.length ? open4th : roomAll);
            if (!room.length) { await reply(`Sorry ${fn}, every helper session is now full. We'll be in touch if a spot opens up. - AMA`); return json({ ok: true, helper: 'all_full' }); }
            await db.from('prep_helpers').update({ offered_slots: room.map(x => x.slot_id), updated_at: nowIso }).eq('cycle_id', h.cycle_id).eq('student_id', h.student_id);
            const roomSorted = [...room].sort((a, b) => numOf(a.slot_id) - numOf(b.slot_id));
            const ask = replyHint(roomSorted.map(x => numOf(x.slot_id)), is4th);
            await reply(`Sorry ${fn}, ${missed.length ? (missed.length > 1 ? 'those sessions now have' : 'that session now has') + ' enough helpers' : (bad.length ? "that isn't one of the choices" : 'that session now has enough helpers')}. These sessions still need helpers:\n${roomSorted.map(x => `${numOf(x.slot_id)}. ${x.label}`).join('\n')}\n${ask}. - AMA`);
            return json({ ok: true, helper: missed.length ? 'full' : 'not_a_choice' });
          }
        }
      }
      const yes = isYes(msg);
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
      const { data: days } = await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, closed, programme, bb, belts, efc_belt_sessions, min_age, max_age, book_by, makeup, private').gte('grading_date', today);
      const open = (days || []).filter(d => !d.closed); if (!open.length) return json({ ok: true, matched: 0, why: 'no grading days coming up' });
      // Makeup grading days are only ever offered by staff (from the Can't-make list), never picked for a family automatically
      const offerable = open.filter(d => !d.makeup && !d.private);
      const ents = await allRows(() => db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, invited_at, booked_at, result, yes_at, school, alt_offer, seq_stopped_why').in('day_id', open.map(d => d.day_id)).order('entry_id'));
      // someone offered other dates because they couldn't make a grading is usually on a day that has now gone by: still theirs to answer
      { const since = new Date(Date.now() - ALT_VALID_MS).toISOString();
        const { data: offeredPast } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, invited_at, booked_at, result, yes_at, school, alt_offer, seq_stopped_why').not('alt_offer', 'is', null).is('result', null).gte('alt_offer->>at', since);
        for (const e of (offeredPast || [])) if (!(ents || []).some(x => x.entry_id === e.entry_id)) ents.push(e); }
      const hasOffer = e => e.alt_offer && Array.isArray(e.alt_offer.days) && e.alt_offer.at && Date.now() - Date.parse(e.alt_offer.at) < ALT_VALID_MS;
      const waiting = (ents || []).filter(e => (e.invited_at || hasOffer(e)) && !e.booked_at && !e.result);
      if (!waiting.length) return json({ ok: true, matched: 0 });
      const mems = await selectIn('efc_members', 'member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth', 'member_key', waiting.map(e => e.member_key));
      const byKey = Object.fromEntries((mems || []).map(m => [m.member_key, m]));
      const last9 = x => String(x || '').replace(/\D/g, '').slice(-9);
      const mine = waiting.filter(e => {
        const m = byKey[e.member_key]; if (!m) return false;
        if (p9.length === 9 && (last9(m.phone) === p9 || last9(m.guardian_phone) === p9)) return true;
        if (okBodyEmail && (String(m.email || '').toLowerCase() === bodyEmail || String(m.guardian_email || '').toLowerCase() === bodyEmail)) return true;
        return false;
      });
      const ready0 = !!(env.GHL_TOKEN && env.GHL_LOCATION_ID), testing0 = env.GHL_TEST === '1';
      // A text (or, while GoHighLevel's daily limit has stopped texting, the same words by email) to this family
      const familyText = async (m, e, text, kind, sentBy, subject) => {
        const phone = phoneE164(m.phone || m.guardian_phone);
        const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind, phone, body: text, status, sent_by: sentBy, ...extra });
        if (testing0 && !ready0) { await log('test'); return { ok: true, test: true }; }
        if (!ready0) return { ok: false, error: 'texting not set up' };
        // They replied by email: answer by email too, the same channel they used
        if (viaEmail) {
          const email = goodEmail(m) || (okBodyEmail ? bodyEmail : null);
          if (email) {
            const elog = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind, email, body: text, status, sent_by: sentBy + ' (email reply)', ...extra });
            try { const cid = await contactFor({ ...m, email }, phone); await sendEmailTo(cid, buildSeqEmail(subject || `${firstWord(m.full_name || e.full_name)}'s grading`, text)); await elog('sent'); return { ok: true, emailed: true }; }
            catch (er) { const w = String(er.message || er).slice(0, 500); await elog('failed', { error: w }); return { ok: false, error: w }; }
          }
        }
        if (smsBlocked(st)) { const b = await emailBackup({ m, entry_id: e.entry_id, subject, text, why: 'texting paused' }); return { ok: b.ok, emailed: b.ok, error: b.why }; }
        try { const cid = await contactFor({ ...m, email: m.email || m.guardian_email }, phone); const gid = await sendSms(cid, text); await log('sent', gid ? { ghl_id: gid } : {}); return { ok: true }; }
        catch (er) { const w = String(er.message || er).slice(0, 500); await log('failed', { error: w }); return { ok: false, error: w }; }
      };
      const ageNow = m => (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor((Date.now() - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
      const shortDay = ymd => { const [y, mo, dd] = String(ymd).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, mo - 1, dd)).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', ''); };
      const dayLine = (d, e) => `${shortDay(d.grading_date)}${(et => et ? ' ' + clock(et) : '')(entryTime(d, e))} at AMA ${whereOf(e, d)}`;
      const bookText = (m, e, d) => famFill(st.not_booked_text, m, { parent: firstWord(m.guardian_name) || 'there', first: firstWord(m.full_name || e.full_name), next: e.belt_to,
        school: whereOf(e, d), date: longDay(d.grading_date), time: (et => et ? ' at ' + clock(et) : '')(entryTime(d, e)), link: SITE + 'b#' + e.token });

      // ---- When a belt correction can't be auto-fixed, text the admin (cb_settings.alert_phone) and remember the question ----
      const alertAdmin = async (text) => {
        if (!st.alert_phone || !ready0) return { ok: false };
        try { const cid = await contactFor({ guardian_name: 'AMA grading', full_name: 'AMA grading' }, phoneE164(st.alert_phone)); if (cid) { await sendSms(cid, text); return { ok: true }; } } catch (_) { /* ignore */ }
        return { ok: false };
      };
      const askAdmin = async ({ kind, entry, entries, text }) => {
        const { data: top } = await db.from('cb_admin_q').select('ref').is('resolved_at', null).order('ref', { ascending: false }).limit(1);
        const ref = ((top && top[0] && top[0].ref) || 0) + 1;
        await db.from('cb_admin_q').insert({ ref, kind, phone: body.phone || null, entry_id: entry ? entry.entry_id : null, entry_ids: entries ? entries.map(e => e.entry_id) : null, body: msg.slice(0, 300) });
        await alertAdmin(text(ref));
        return ref;
      };

      // ---- The admin replied to a belt-check text: apply it to the right student (ref number maps the reply to its question) ----
      if (st.alert_phone && p9 === last9(st.alert_phone)) {
        const r = String(msg).trim();
        const mref = r.match(/^\s*#?\s*(\d{1,4})\b[\s:.\-]*(.*)$/s);
        let q = null, rest = r;
        if (mref) { const { data } = await db.from('cb_admin_q').select('*').eq('ref', Number(mref[1])).is('resolved_at', null).order('created_at', { ascending: false }).limit(1); if (data && data[0]) { q = data[0]; rest = mref[2].trim(); } }
        if (!q) {
          const { data: openq } = await db.from('cb_admin_q').select('*').is('resolved_at', null).order('created_at');
          if (!openq || !openq.length) { await alertAdmin('No belt checks are waiting.'); return json({ ok: true, admin: true, none: true }); }
          if (openq.length === 1) { q = openq[0]; }
          else { await alertAdmin('Start your reply with the number, e.g. "' + openq[0].ref + ' green to blue". Waiting: ' + openq.map(x => '#' + x.ref).join(', ')); return json({ ok: true, admin: true, need_ref: true }); }
        }
        const resolveQ = how => db.from('cb_admin_q').update({ resolved_at: new Date().toISOString(), resolution: how }).eq('id', q.id);
        if (/^\s*(ignore|skip|leave|none|no)\b/i.test(rest)) { await resolveQ('ignored'); await alertAdmin('OK, left #' + q.ref + ' as it was.'); return json({ ok: true, admin: true, ignored: true }); }
        // ---- The admin replied with a school to move them to (e.g. "6 concord"): move everyone on the check to a grading there, keeping their belt, and text their links ----
        {
          const LOC_WORDS = [['Marrickville', /\bmarrickville\b/], ['Sydenham', /\bsydenham\b/], ['Concord', /\bconcord\b/], ['Sylvania', /\bsylvania\b/], ['West', /\bauburn\b|\bama\s+west\b|\bwest\b/]];
          const lowL = ' ' + rest.toLowerCase() + ' ';
          const locHits = LOC_WORDS.filter(([, re]) => re.test(lowL));
          const wantLoc = locHits.length === 1 ? locHits[0][0] : null;
          if (wantLoc) {
            const ids = q.entry_id ? [q.entry_id] : (q.entry_ids || []);
            const { data: ents } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, yes_at, booked_at, paid').in('entry_id', ids);
            if (!ents || !ents.length) { await resolveQ('gone'); await alertAdmin('#' + q.ref + ': those students are no longer on a grading day.'); return json({ ok: true, admin: true, gone: true }); }
            const nowIso2 = new Date().toISOString(), movedNames = [], noFit = [], sentOk = [];
            for (const e2 of ents) {
              const cur2 = open.find(x => x.day_id === e2.day_id) || (await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, closed, programme, bb, belts, efc_belt_sessions, min_age, max_age, book_by').eq('day_id', e2.day_id).maybeSingle()).data;
              const m2 = (await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').eq('member_key', e2.member_key).maybeSingle()).data || { member_key: e2.member_key };
              const age2 = ageNow(m2);
              const target = offerable.filter(x => x.location === wantLoc && x.day_id !== e2.day_id && fitsDay(x, { day_id: '', belt_from: e2.belt_from }, age2, cur2))
                .sort((a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || '')))[0];
              if (!target) { noFit.push(firstWord(e2.full_name)); continue; }
              const { data: clash } = await db.from('cb_entries').select('entry_id').eq('day_id', target.day_id).eq('member_key', e2.member_key).maybeSingle();
              if (clash && clash.entry_id !== e2.entry_id) { noFit.push(firstWord(e2.full_name) + ' (already there)'); continue; }
              await db.from('cb_entries').update({ day_id: target.day_id, moved_from_day: e2.day_id, yes_at: e2.yes_at || nowIso2, seq_paused_until: null, alt_offer: null, cant_make_at: null, cant_make_reason: null }).eq('entry_id', e2.entry_id);
              movedNames.push(firstWord(e2.full_name));
              const fixed2 = { ...e2, day_id: target.day_id };
              const r2 = await familyText(m2, fixed2, bookText(m2, fixed2, target), 'not_booked', 'admin: moved school by text', `${firstWord(m2.full_name || e2.full_name)}'s grading at AMA ${schoolLabel(target.location)}`);
              if (r2 && r2.ok) sentOk.push(firstWord(e2.full_name));
            }
            await resolveQ('moved to ' + schoolLabel(wantLoc));
            const parts = [];
            if (movedNames.length) parts.push('moved ' + movedNames.join(', ') + ' to ' + schoolLabel(wantLoc));
            if (sentOk.length) parts.push('link' + (sentOk.length > 1 ? 's' : '') + ' sent');
            if (noFit.length) parts.push('no ' + schoolLabel(wantLoc) + ' grading for ' + noFit.join(', '));
            await alertAdmin('Done #' + q.ref + ': ' + (parts.join('; ') || 'nothing to move') + '.');
            return json({ ok: true, admin: true, moved: movedNames, location: wantLoc, sent: sentOk.length });
          }
        }
        if (q.kind === 'test') {   // a test belt-check: show how the reply is read, change nothing
          const { data: tb } = await db.from('cb_belts').select('belt, next_belt').eq('programme', 'Taekwondo');
          const lad = tb || [], bw = b => String(b.belt).replace(/\s*belt$/i, '').trim().toLowerCase(), lw = ' ' + rest.toLowerCase() + ' ';
          const hs = lad.map(b => ({ belt: b.belt, at: lw.search(new RegExp('\\b' + bw(b).replace(/\s+/g, '\\s+') + '\\b')) })).filter(h => h.at >= 0).sort((a, b) => a.at - b.at);
          const nx = x => (lad.find(b => b.belt === x) || {}).next_belt || null, pv = x => (lad.find(b => b.next_belt === x) || {}).belt || null;
          let f = null, t = null; const ta = lw.search(/\bto\b/);
          if (ta >= 0 && hs.some(h => h.at < ta) && hs.some(h => h.at > ta)) { f = hs.filter(h => h.at < ta).pop().belt; t = hs.find(h => h.at > ta).belt; }
          else if (hs.length) { const b = hs[hs.length - 1].belt; if (/\b(is|are|already|currently|now|on|has|had|got|having|holding|wearing)\b/.test(lw)) { f = b; t = nx(b); } else { t = b; f = pv(b); } }
          await resolveQ('test');
          await alertAdmin(f && t ? `TEST #${q.ref}: read as "${f} to ${t}". The reply path works - nothing was changed.` : `TEST #${q.ref}: couldn't read a belt from that. Try "${q.ref} green to blue".`);
          return json({ ok: true, admin: true, test: true, from: f, to: t });
        }
        if (q.kind === 'question') {   // a "yes but also asked something" alert: "<ref> call" adds them to the team call list
          const ids = q.entry_id ? [q.entry_id] : (q.entry_ids || []);
          if (/\bcall\b/i.test(rest)) {
            const { data: ents } = await db.from('cb_entries').select('entry_id').in('entry_id', ids);
            for (const en of (ents || [])) {
              const { data: oc } = await db.from('cb_calls').select('call_id').eq('entry_id', en.entry_id).eq('done', false);
              const note = ('Replied yes with a question: ' + (q.body || '')).slice(0, 300);
              if ((oc || []).length) await db.from('cb_calls').update({ reason: 'concern', note, for_admin: false, callback_on: today, updated_at: new Date().toISOString() }).eq('entry_id', en.entry_id).eq('done', false);
              else await db.from('cb_calls').insert({ entry_id: en.entry_id, reason: 'concern', note, for_admin: false, callback_on: today });
            }
            await resolveQ('added to the call list');
            await alertAdmin('Done #' + q.ref + ': added to the call list for the team.');
            return json({ ok: true, admin: true, called: ids.length });
          }
          await alertAdmin('#' + q.ref + ': reply "' + q.ref + ' call" to add them to the call list, or "' + q.ref + ' ignore" to leave it.');
          return json({ ok: true, admin: true, need_action: true });
        }
        let entryId = q.entry_id;
        if (!entryId) {
          const { data: cand } = await db.from('cb_entries').select('entry_id, member_key, full_name').in('entry_id', q.entry_ids || []);
          const low = ' ' + rest.toLowerCase() + ' ';
          const named = (cand || []).filter(e => new RegExp('\\b' + firstWord(e.full_name).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(low));
          if (named.length !== 1) { await alertAdmin('#' + q.ref + ': which child - ' + (cand || []).map(e => firstWord(e.full_name)).join(', ') + '? e.g. "' + q.ref + ' ' + (firstWord((cand || [])[0] && (cand || [])[0].full_name) || 'Name') + ' brown to red"'); return json({ ok: true, admin: true, need_child: true }); }
          entryId = named[0].entry_id; rest = rest.replace(new RegExp('\\b' + firstWord(named[0].full_name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'), '').trim();
        }
        const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, yes_at').eq('entry_id', entryId).maybeSingle();
        if (!e) { await resolveQ('gone'); await alertAdmin('#' + q.ref + ': that student is no longer on a grading day.'); return json({ ok: true, admin: true, gone: true }); }
        let d = open.find(x => x.day_id === e.day_id);
        if (!d) { const { data: dd } = await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, closed, programme, bb, belts, efc_belt_sessions, min_age, max_age, book_by').eq('day_id', e.day_id).maybeSingle(); d = dd; }
        const { data: belts2 } = await db.from('cb_belts').select('programme, belt, next_belt, sort');
        const ladder = (belts2 || []).filter(b => b.programme === ((d && d.programme) || 'Taekwondo'));
        const beltWord = b => String(b.belt).replace(/\s*belt$/i, '').trim().toLowerCase();
        const low2 = ' ' + rest.toLowerCase() + ' ';
        const hits = ladder.map(b => ({ belt: b.belt, at: low2.search(new RegExp('\\b' + beltWord(b).replace(/\s+/g, '\\s+') + '\\b')) })).filter(h => h.at >= 0).sort((a, b) => a.at - b.at);
        const nextB = x => (ladder.find(b => b.belt === x) || {}).next_belt || null, prevB = x => (ladder.find(b => b.next_belt === x) || {}).belt || null;
        let from = null, to = null; const toAt = low2.search(/\bto\b/);
        if (toAt >= 0 && hits.some(h => h.at < toAt) && hits.some(h => h.at > toAt)) { from = hits.filter(h => h.at < toAt).pop().belt; to = hits.find(h => h.at > toAt).belt; }
        else if (hits.length) { const b = hits[hits.length - 1].belt; if (/\b(is|are|already|currently|now|on|has|had|got|having|holding|wearing)\b/.test(low2)) { from = b; to = nextB(b); } else { to = b; from = prevB(b); } }
        if (!from || !to) { await alertAdmin('#' + q.ref + ': didn\'t catch the belt. Reply like "' + q.ref + ' green to blue" or "' + q.ref + ' grade for blue".'); return json({ ok: true, admin: true, need_belt: true }); }
        const m = (await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').eq('member_key', e.member_key).maybeSingle()).data || { member_key: e.member_key };
        const age = ageNow(m), was = `${e.belt_from} to ${e.belt_to}`, nowIso = new Date().toISOString();
        let nd = d;
        if (d && !fitsDay({ ...d, day_id: '-' }, { day_id: '', belt_from: from }, age, d)) {
          const alt = offerable.filter(x => x.location === d.location && x.day_id !== d.day_id && fitsDay(x, { day_id: '', belt_from: from }, age, d))
            .sort((a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || '')))[0];
          if (alt) { const { data: clash } = await db.from('cb_entries').select('entry_id').eq('day_id', alt.day_id).eq('member_key', e.member_key).maybeSingle(); if (!clash) nd = alt; }
        }
        await db.from('cb_entries').update({ belt_from: from, belt_to: to, belt_changed_from: was, belt_changed_at: nowIso, efc_belt_fix: nowIso, yes_at: e.yes_at || nowIso, seq_paused_until: null, alt_offer: null, ...(nd && nd.day_id !== e.day_id ? { day_id: nd.day_id, moved_from_day: e.day_id } : {}) }).eq('entry_id', e.entry_id);
        await db.from('cb_calls').update({ done: true, outcome: 'belt_fixed', outcome_note: 'Belt set by admin text: ' + from + ' to ' + to, updated_at: nowIso }).eq('entry_id', e.entry_id).eq('done', false).then(() => {}, () => {});
        await resolveQ(from + ' to ' + to);
        let sent = { ok: false };
        if (nd) { const fixed = { ...e, belt_from: from, belt_to: to, day_id: nd.day_id }; sent = await familyText(m, fixed, bookText(m, fixed, nd), 'belt_fix', 'admin: belt set by text', `${firstWord(m.full_name || e.full_name)}'s grading: ${to}`); }
        await alertAdmin('Done #' + q.ref + ': ' + firstWord(e.full_name) + ' set to ' + from + ' to ' + to + (nd && nd.day_id !== e.day_id ? ' (moved to ' + longDay(nd.grading_date) + ')' : '') + (sent.ok ? ', link resent.' : (nd ? ', couldn\'t resend.' : ', no day to book.')));
        return json({ ok: true, admin: true, applied: { entry_id: e.entry_id, from, to, moved: !!(nd && nd.day_id !== e.day_id) }, sent });
      }
      if (!mine.length) return json({ ok: true, matched: 0 });

      // ---- They picked another grading we offered (a reply of 1, 2 or 3): move them to it and send its booking link ----
      // ---- They picked a grading we offered. Shared/one-kid offers take a plain number; a split (per-child)
      //      offer takes the child's name + their number, e.g. "Avery 1, Yash 2". A reply can pick for one kid
      //      or several at once; a kid not named yet stays on offer. ----
      const offered = mine.filter(e => e.alt_offer && Array.isArray(e.alt_offer.days) && e.alt_offer.at && Date.now() - Date.parse(e.alt_offer.at) < ALT_VALID_MS);
      if (offered.length) {
        const low = ' ' + msg.toLowerCase() + ' ', picks = {};
        for (const e of offered) {   // per child: their first name, then a number within a few characters
          const fn = firstWord(e.full_name).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const mm = low.match(new RegExp('\\b' + fn + '\\b[^0-9]{0,8}([0-9])'));
          if (mm) picks[e.entry_id] = Number(mm[1]);
        }
        if (!Object.keys(picks).length) {   // no names: a plain number picks for every shared/one-kid offer
          // "2", "option 1", "Could you please book in Option 1 please", "number 3", "#2"
          const lone = msg.match(/^\s*(?:(?:option|number|no\.?|opt|choice|the)\s+|#)?([0-9])(?=[\s.,!?)]|$)/i) || msg.match(/\b(?:option|opt|number|choice|no\.)\s*#?\s*([0-9])\b/i) || msg.match(/#\s*([0-9])\b/);
          if (lone) for (const e of offered) if (!(e.alt_offer && e.alt_offer.split)) picks[e.entry_id] = Number(lone[1]);
        }
        if (!Object.keys(picks).length) {   // no number: did they name one of the offered dates? ("Tuesday 8/12", "the 8th", "8 Dec")
          for (const e of offered) { if (e.alt_offer && e.alt_offer.split) continue;
            const hits = e.alt_offer.days.map((id, k) => { const d = (days || []).find(x => x.day_id === id); if (!d) return -1;
              const dt = new Date(d.grading_date + 'T00:00:00'), dd = dt.getDate(), mm = dt.getMonth() + 1, mon = dt.toLocaleString('en-AU', { month: 'short' }).toLowerCase();
              const re = new RegExp(`\\b${dd}\\s*/\\s*${mm}\\b|\\b${dd}(?:st|nd|rd|th)?\\s+${mon}|\\b${mon}\\w*\\s+${dd}(?:st|nd|rd|th)?\\b|\\bthe\\s+${dd}(?:st|nd|rd|th)\\b`, 'i');
              return re.test(msg) ? k : -1; }).filter(k => k >= 0);
            if (hits.length === 1) picks[e.entry_id] = hits[0] + 1; }
        }
        if (!Object.keys(picks).length) {   // we offered them dates but can't tell which they want: never drop it, put it on the call list for the office
          const nowIso = new Date().toISOString();
          for (const e of offered) {
            await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: nowIso }).eq('entry_id', e.entry_id);
            await db.from('cb_calls').insert({ entry_id: e.entry_id, reason: 'concern', note: `Replied to the other-dates text, couldn't tell which day: "${msg.slice(0, 220)}"`, for_admin: true }).then(() => {}, () => {});
          }
          return json({ ok: true, matched: mine.length, flagged: offered.length, why: 'reply to the other-dates offer needs a person' });
        }
        if (Object.keys(picks).length) {
          const out = [], nowIso = new Date().toISOString();
          for (const e of offered) {
            const n = picks[e.entry_id]; if (n == null) continue;
            if (/^Can't make grading/.test(e.seq_stopped_why || '')) await db.from('cb_entries').update({ seq_stopped_at: null, seq_stopped_why: null }).eq('entry_id', e.entry_id);
            if (n === 0) {   // 0 = keep their original grading date after all: back on it, and the booking link again if they haven't booked
              const od = open.find(x => x.day_id === e.day_id), m = byKey[e.member_key];
              if (!od) { out.push({ entry_id: e.entry_id, error: 'original grading is closed' }); continue; }
              await db.from('cb_entries').update({ alt_offer: null, yes_at: e.yes_at || nowIso, reply_text: msg.slice(0, 300), reply_at: nowIso, seq_paused_until: null, cant_make_at: null, cant_make_reason: null }).eq('entry_id', e.entry_id);
              await db.from('cb_calls').update({ done: true, outcome: 'kept', outcome_note: 'Kept the original grading by text', updated_at: nowIso }).eq('entry_id', e.entry_id).eq('done', false).then(() => {}, () => {});
              const r = (e.booked_at || e.paid) ? { already: true } : await familyText(m, e, bookText(m, e, od), 'not_booked', 'automatic: kept the original grading', `${firstWord(m.full_name || e.full_name)}'s grading booking link`);
              out.push({ entry_id: e.entry_id, kept: od.day_id, ...r });
              continue;
            }
            const nd = open.find(x => x.day_id === e.alt_offer.days[n - 1]), m = byKey[e.member_key];
            if (!nd) { out.push({ entry_id: e.entry_id, error: 'not one of the choices' }); continue; }
            const { data: clash } = await db.from('cb_entries').select('entry_id').eq('day_id', nd.day_id).eq('member_key', e.member_key).maybeSingle();
            if (clash) { out.push({ entry_id: e.entry_id, error: 'already on that day' }); continue; }
            { const { data: capD } = await db.from('cb_days').select('cap').eq('day_id', nd.day_id).maybeSingle();   // filled up since we offered it
              if (capD && capD.cap != null) { const { count } = await db.from('cb_entries').select('entry_id', { count: 'exact', head: true }).eq('day_id', nd.day_id); if ((count || 0) >= capD.cap) {
                // it filled up after we offered it: tell the family, and put them on the call list for the office
                const mf = byKey[e.member_key], self = selfOf(mf), first = firstWord(e.full_name);
                const greet = (self ? firstWord(mf && mf.full_name) : firstWord(mf && mf.guardian_name)) || 'there';
                const txt = `Hi ${greet}, sorry, that grading day has just filled up. We'll be in touch with another date for ${self ? 'you' : first} shortly. - AMA`;
                if (mf) await familyText(mf, e, txt, 'alt_full', 'automatic: offered day was full', 'Grading day full').catch(() => {});
                await db.from('cb_entries').update({ alt_offer: null, reply_text: msg.slice(0, 300), reply_at: nowIso }).eq('entry_id', e.entry_id);
                await db.from('cb_calls').insert({ entry_id: e.entry_id, reason: 'concern', note: 'Picked a grading day by text but it was full. Find them another date.', for_admin: true }).then(() => {}, () => {});
                out.push({ entry_id: e.entry_id, error: 'that day is full', told: true }); continue; } } }
            await db.from('cb_entries').update({ day_id: nd.day_id, moved_from_day: e.day_id, alt_offer: null, yes_at: e.yes_at || nowIso, reply_text: msg.slice(0, 300), reply_at: nowIso, seq_paused_until: null, cant_make_at: null, cant_make_reason: null }).eq('entry_id', e.entry_id);
            await db.from('cb_calls').update({ done: true, outcome: 'moved', outcome_note: 'Moved to another grading by text', updated_at: nowIso }).eq('entry_id', e.entry_id).eq('done', false).then(() => {}, () => {});
            const moved = { ...e, day_id: nd.day_id };
            const r = await familyText(m, moved, bookText(m, moved, nd), 'not_booked', 'automatic: moved to another grading', `${firstWord(m.full_name || e.full_name)}'s grading booking link`);
            out.push({ entry_id: e.entry_id, moved_to: nd.day_id, ...r });
          }
          if (out.length) return json({ ok: true, matched: mine.length, moved: out.filter(x => x.moved_to).length, kept: out.filter(x => x.kept).length, results: out });
        }
      }
      const stopping = /^\s*(stop|stopall|unsubscribe|end|quit)\b/i.test(msg);
      // Whose entry a reply is about: the only one waiting, or the child named in it
      const whichKid = () => { if (mine.length === 1) return mine[0]; const low = msg.toLowerCase(); const named = mine.filter(e => new RegExp('\\b' + firstWord(e.full_name).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(low)); return named.length === 1 ? named[0] : null; };
      const callFor = async (e, reason, note, admin = false) => {
        const { data: openCall } = await db.from('cb_calls').select('call_id').eq('entry_id', e.entry_id).eq('done', false);
        if ((openCall || []).length) await db.from('cb_calls').update({ reason, note: note.slice(0, 300), for_admin: admin, callback_on: today, updated_at: new Date().toISOString() }).eq('entry_id', e.entry_id).eq('done', false);
        else await db.from('cb_calls').insert({ entry_id: e.entry_id, reason, note: note.slice(0, 300), for_admin: admin, callback_on: today });
      };

      // ---- "That's the wrong belt" / "She's going for Green": fix the belt, move them to a grading for it, send the booking link ----
      if (!stopping) {
        const { data: belts } = await db.from('cb_belts').select('programme, belt, next_belt, sort');
        const ladderOf = prog => (belts || []).filter(b => b.programme === (prog || 'Taekwondo'));
        const e = whichKid(), d = e && open.find(x => x.day_id === e.day_id);
        const claim = e && d ? beltClaim(msg, ladderOf(d.programme)) : (mine.length > 1 && beltClaim(msg, ladderOf((open.find(x => x.day_id === mine[0].day_id) || {}).programme)));
        if (claim && !e) {   // a belt correction, but which child? Text the admin to decide
          for (const x of mine) { await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: new Date().toISOString() }).eq('entry_id', x.entry_id); }
          const m0 = byKey[mine[0].member_key];
          await askAdmin({ kind: 'which_child', entries: mine, text: ref => `Belt check #${ref}: ${firstWord((m0 && m0.guardian_name) || 'A family')} said "${msg.slice(0, 120)}". Which child - ${mine.map(x => firstWord(x.full_name)).join(', ')}? Reply e.g. "${ref} ${firstWord(mine[0].full_name)} brown to red".` });
          return json({ ok: true, matched: mine.length, belt: 'asked admin (which child)' });
        }
        if (claim && e && d) {
          const ladder = ladderOf(d.programme), nowIso = new Date().toISOString(), m = byKey[e.member_key];
          const from = claim.as === 'target' ? ((ladder.find(b => b.next_belt === claim.belt) || {}).belt || null) : claim.belt;
          const to = claim.as === 'target' ? claim.belt : ((ladder.find(b => b.belt === claim.belt) || {}).next_belt || null);
          if (from && to && (from !== e.belt_from || to !== e.belt_to)) {
            const age = ageNow(m);
            const fits = day => fitsDay({ ...day, day_id: '-' }, { day_id: '', belt_from: from }, age, d);
            let nd = fits(d) ? d : offerable.filter(x => x.location === d.location && x.day_id !== d.day_id && fits(x))
              .sort((a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || '')))[0] || null;
            if (nd && nd.day_id !== d.day_id) { const { data: clash } = await db.from('cb_entries').select('entry_id').eq('day_id', nd.day_id).eq('member_key', e.member_key).maybeSingle(); if (clash) nd = null; }
            const was = `${e.belt_from} to ${e.belt_to}`;
            if (!nd) {   // no grading at their school for that belt (and age): text the admin to decide
              await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: nowIso }).eq('entry_id', e.entry_id);
              const gm = byKey[e.member_key];
              await askAdmin({ kind: 'no_grading', entry: e, text: ref => `Belt check #${ref}: ${firstWord((gm && gm.guardian_name) || 'family')} for ${firstWord(e.full_name)} said "${msg.slice(0, 120)}" (we have ${was}); no ${d.location} grading for ${claim.belt}. Reply "${ref} <belt>" to set it anyway, e.g. "${ref} ${String(claim.belt).toLowerCase()}".` });
              return json({ ok: true, matched: mine.length, belt: 'asked admin (no grading)' });
            }
            await db.from('cb_entries').update({ belt_from: from, belt_to: to, belt_changed_from: was, belt_changed_at: nowIso, yes_at: e.yes_at || nowIso, reply_text: msg.slice(0, 300), reply_at: nowIso,
              seq_paused_until: null, alt_offer: null, ...(nd.day_id !== d.day_id ? { day_id: nd.day_id, moved_from_day: d.day_id } : {}) }).eq('entry_id', e.entry_id);
            const fixed = { ...e, belt_from: from, belt_to: to, day_id: nd.day_id };
            const tm = (et => et ? ' at ' + clock(et) : '')(entryTime(nd, fixed));
            const bfSelf = selfOf(m), bfGreet = bfSelf ? firstWord(m.full_name || e.full_name) : (firstWord(m.guardian_name) || 'there'), bfWho = bfSelf ? 'you' : firstWord(m.full_name || e.full_name);
            const text = `Thanks ${bfGreet}, sorry about that! We've updated ${bfWho} to grade for ${to} at AMA ${whereOf(fixed, nd)} on ${longDay(nd.grading_date)}${tm}. Book here: ${SITE}b#${e.token} AMA ${whereOf(fixed, nd)}`;
            const r = await familyText(m, fixed, text, 'belt_fix', 'automatic: belt corrected by reply', `${firstWord(m.full_name || e.full_name)}'s grading: ${to}`);
            await db.from('cb_calls').update({ done: true, outcome: 'belt_fixed', outcome_note: `Belt changed by text from ${was}`, updated_at: nowIso }).eq('entry_id', e.entry_id).eq('done', false).then(() => {}, () => {});
            return json({ ok: true, matched: mine.length, belt: { from, to, was, day: nd.day_id, moved: nd.day_id !== d.day_id }, ...r });
          }
        }
        // A reply that talks about a belt but couldn't be read as a correction ("Grace completed her green belt grading on
        // September 22", "Is this the right belt?"): text the admin a belt check instead of leaving it as an ordinary call
        if (!claim && !yes && !isNotGrading(msg) && !/[\u201c"][^\u201d"]*(train-ama\.com|invited to grade|invitation to grade)/i.test(msg) && mentionsBelt(msg, ladderOf((d || open.find(x => x.day_id === mine[0].day_id) || {}).programme))) {
          const nowIso = new Date().toISOString(), who = e ? [e] : mine, gm = byKey[who[0].member_key];
          for (const x of who) await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: nowIso, seq_paused_until: new Date(Date.now() + 2 * 864e5).toISOString() }).eq('entry_id', x.entry_id);
          const have = who.map(x => (who.length > 1 ? firstWord(x.full_name) + ' ' : '') + x.belt_from + ' to ' + x.belt_to).join('; ');
          await askAdmin({ kind: 'unclear', ...(e ? { entry: e } : { entries: mine }), text: ref => `Belt check #${ref}: ${firstWord((gm && gm.guardian_name) || 'A family')}${e ? ' for ' + firstWord(e.full_name) : ''} said "${msg.slice(0, 120)}" (we have ${have}). Reply "${ref} ${e ? '' : firstWord(mine[0].full_name) + ' '}green to blue" to change it, "${ref} concord" to move schools, or "${ref} ignore".` });
          return json({ ok: true, matched: mine.length, belt: 'asked admin (unclear)' });
        }
      }

      // ---- "I normally grade at Sylvania": move them to that school's grading for their belt and age, and text the booking link ----
      if (!stopping && !isNotGrading(msg)) {
        const e = whichKid(), d = e && open.find(x => x.day_id === e.day_id), to = d && schoolClaim(msg, d.location);
        if (e && d && to) {
          const m = byKey[e.member_key], age = ageNow(m);
          const nd = offerable.filter(x => x.location === to && x.day_id !== d.day_id && fitsDay(x, e, age, d))
            .sort((a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || '')))[0] || null;
          const { data: clash } = nd ? await db.from('cb_entries').select('entry_id').eq('day_id', nd.day_id).eq('member_key', e.member_key).maybeSingle() : { data: null };
          if (nd && !clash) {
            const nowIso = new Date().toISOString();
            await db.from('cb_entries').update({ day_id: nd.day_id, moved_from_day: d.day_id, yes_at: e.yes_at || nowIso, reply_text: msg.slice(0, 300), reply_at: nowIso, seq_paused_until: null, alt_offer: null }).eq('entry_id', e.entry_id);
            await db.from('cb_calls').update({ done: true, outcome: 'moved', outcome_note: 'Moved to ' + to + ' by text', updated_at: nowIso }).eq('entry_id', e.entry_id).eq('done', false).then(() => {}, () => {});
            const moved = { ...e, day_id: nd.day_id }, tm = (et => et ? ' at ' + clock(et) : '')(entryTime(nd, moved));
            const self = selfOf(m), greet = self ? firstWord(m.full_name || e.full_name) : (firstWord(m.guardian_name) || 'there'), who = self ? 'you' : firstWord(m.full_name || e.full_name);
            const text = `Thanks ${greet}! We've moved ${who} to grade for ${e.belt_to} at AMA ${whereOf(moved, nd)} on ${longDay(nd.grading_date)}${tm}. Book here: ${SITE}b#${e.token} AMA ${whereOf(moved, nd)}`;
            const r = await familyText(m, moved, text, 'not_booked', 'automatic: moved school by reply', `${firstWord(m.full_name || e.full_name)}'s grading at AMA ${whereOf(moved, nd)}`);
            return json({ ok: true, matched: mine.length, school: { to, day: nd.day_id }, ...r });
          }
        }
      }

      // ---- "We don't want to grade" / "Not grading this time": a call for admins on the hub, and the booking messages stop ----
      if (!stopping && !yes && isNotGrading(msg)) {
        const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const saidNo = mine.filter(x => new RegExp('\\b(no|not)\\s+(for\\s+)?' + esc(firstWord(x.full_name).toLowerCase()) + '\\b').test(msg.toLowerCase()));
        const e = saidNo.length ? null : whichKid(), list = saidNo.length ? saidNo : e ? [e] : mine, nowIso = new Date().toISOString();
        for (const x of list) {
          await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: nowIso, seq_paused_until: new Date(Date.now() + 14 * 864e5).toISOString() }).eq('entry_id', x.entry_id);   // opting out of grading — NOT a "can't make the date", so not on the Can't-make list
          await callFor(x, 'not_grading', msg, true);
        }
        return json({ ok: true, matched: mine.length, not_grading: list.length });
      }

      const no = !yes && isNo(msg);
      // The booking sequence (coloured-belts-23.sql): STOP ends it for good; any other reply pauses it for 2 days, and
      // anything that isn't a YES puts a "concern" call on My Day so an instructor rings them back.
      if (st.seq_on || /^\s*(stop|stopall|unsubscribe|end|quit)\b/i.test(msg)) {
        const nowIso = new Date().toISOString();
        if (/^\s*(stop|stopall|unsubscribe|end|quit)\b/i.test(msg)) {
          for (const e of mine) await db.from('cb_entries').update({ seq_stopped_at: nowIso, seq_stopped_why: 'Replied STOP', reply_text: msg.slice(0, 300), reply_at: nowIso }).eq('entry_id', e.entry_id);
          // "STOP - they've stopped attending": no more texts, and an admin follows it up on the hub
          if (isNotGrading(msg.replace(/^\s*(stop|stopall|unsubscribe|end|quit)\b[\s\-:,.!]*/i, ''))) for (const e of mine) await callFor(e, 'not_grading', msg, true);
          return json({ ok: true, matched: mine.length, stopped: true });
        }
        for (const e of mine) await db.from('cb_entries').update({ seq_paused_until: new Date(Date.now() + 2 * 864e5).toISOString() }).eq('entry_id', e.entry_id);
        if (!yes) for (const e of mine) {
          const { data: open } = await db.from('cb_calls').select('call_id').eq('entry_id', e.entry_id).eq('done', false);
          // "Could I please have a phone call with a staff member?": a call for an admin, at the top of the hub's list
          const ask = wantsCall(msg);
          if (!(open || []).length) await db.from('cb_calls').insert({ entry_id: e.entry_id, reason: 'concern', note: ((ask ? 'Asked for a call: ' : '') + msg).slice(0, 300), callback_on: today, for_admin: ask });
          else if (ask) await db.from('cb_calls').update({ for_admin: true, note: ('Asked for a call: ' + msg).slice(0, 300), callback_on: today, updated_at: new Date().toISOString() }).eq('entry_id', e.entry_id).eq('done', false);
        }
      }
      // ---- "No" or "can't make it": offer the other gradings that suit every student in the family (belt and age) ----
      if (no) {
        const now = new Date().toISOString();
        // Can't make this grading's date (away / "can't make any of those") but still wants to grade: on the Can't-make list and offered other dates
        for (const e of mine) await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: now, cant_make_at: now, cant_make_reason: 'cant_make_date' }).eq('entry_id', e.entry_id);
        // Already offered these alternative gradings and still waiting on a pick? A further "no / can't
        // make it" reply is them declining the offer - record it and pause, don't send the same offer again.
        if (mine.some(e => e.alt_offer && Array.isArray(e.alt_offer.days) && e.alt_offer.at && (Date.now() - Date.parse(e.alt_offer.at) < ALT_VALID_MS))) {
          for (const e of mine) await db.from('cb_entries').update({ seq_paused_until: new Date(Date.now() + 14 * 864e5).toISOString(), cant_make_at: now, cant_make_reason: 'declined_offer' }).eq('entry_id', e.entry_id);
          // None of the other days work either: a person needs to sort it out, so it goes to the top of the admin call list
          for (const e of mine) await callFor(e, 'concern', "Can't make the other days offered: " + msg, true);
          return json({ ok: true, matched: mine.length, no: true, offered: 0, alreadyOffered: true });
        }
        // Each child's own options across EVERY location (belt + age), nearest date first, up to ALT_DAYS
        const optsFor = e => offerable.filter(d => fitsDay(d, e, ageNow(byKey[e.member_key]), open.find(x => x.day_id === e.day_id)))
          .sort((a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || ''))).slice(0, ALT_DAYS);
        const kidOpts = mine.map(e => ({ e, days: optsFor(e) })).filter(k => k.days.length);
        if (!kidOpts.length) return json({ ok: true, matched: mine.length, yes: false, no: true, offered: 0 });
        const m0 = byKey[mine[0].member_key], greet = (selfOf(m0) && kidOpts.length === 1 ? firstWord(m0.full_name || kidOpts[0].e.full_name) : firstWord(m0 && m0.guardian_name)) || 'there';
        const keyOf = k => k.days.map(d => d.day_id).join('|');
        const shared = kidOpts.length > 1 && kidOpts.every(k => keyOf(k) === keyOf(kidOpts[0]));
        const split = !(kidOpts.length === 1 || shared);
        let text;
        if (!split) {   // one kid, or every kid shares the same options: a single numbered list
          const days = kidOpts[0].days, e0 = kidOpts[0].e;
          const who = kidOpts.length === 1 ? (selfOf(m0) ? 'You' : firstWord(e0.full_name)) : [...new Set(kidOpts.map(k => firstWord(k.e.full_name)))].join(' and ');
          const nums = days.length === 1 ? 'Reply 1' : `Reply ${days.slice(0, -1).map((_, i) => i + 1).join(', ')} or ${days.length}`;
          // 0 keeps the date they were invited to (one shared original day only, so it's clear which)
          const origIds = [...new Set(kidOpts.map(k => k.e.day_id))], od = origIds.length === 1 ? open.find(x => x.day_id === origIds[0]) : null;
          const keep = od ? `\nOr reply 0 to keep the original date (${dayLine(od, e0)}).` : '';
          text = `Hi ${greet}, no worries. ${who} can grade on another day instead:\n${days.map((d, i) => `${i + 1}. ${dayLine(d, e0)}`).join('\n')}\n${nums} to switch and we'll send the booking link.${keep} Or call us if none suit. AMA`;
        } else {   // kids suit different days: list each child's own options, reply with name + number
          const blocks = kidOpts.map(k => { const od = open.find(x => x.day_id === k.e.day_id); return `${firstWord(k.e.full_name)} can grade:\n${k.days.map((d, i) => `${i + 1}. ${dayLine(d, k.e)}`).join('\n')}${od ? `\n0. Keep the original date (${dayLine(od, k.e)})` : ''}`; }).join('\n\n');
          const eg = kidOpts[1] ? `e.g. "${firstWord(kidOpts[0].e.full_name)} 1, ${firstWord(kidOpts[1].e.full_name)} 2"` : `e.g. "${firstWord(kidOpts[0].e.full_name)} 1"`;
          text = `Hi ${greet}, no worries - here are the days that suit each of them:\n\n${blocks}\n\nReply with the name and number (${eg}) and we'll send the booking links, or call us if none suit. AMA`;
        }
        const r = await familyText(m0, kidOpts[0].e, text, 'alt_offer', 'automatic: offered another grading' + (split ? ' (per child)' : ''), `Another grading day for your family`);
        if (r.ok) {
          for (const k of kidOpts) await db.from('cb_entries').update({ alt_offer: { days: k.days.map(d => d.day_id), at: now, split } }).eq('entry_id', k.e.entry_id);
          await db.from('cb_calls').update({ note: (msg.slice(0, 220) + ' [Offered other gradings by text]') }).in('entry_id', mine.map(e => e.entry_id)).eq('done', false).then(() => {}, () => {});
        }
        return json({ ok: true, matched: mine.length, yes: false, no: true, offered: r.ok ? kidOpts.length : 0, split });
      }
      if (!yes) { for (const e of mine) await db.from('cb_entries').update({ reply_text: msg.slice(0, 300), reply_at: new Date().toISOString() }).eq('entry_id', e.entry_id); return json({ ok: true, matched: mine.length, yes: false }); }
      const ready = !!(env.GHL_TOKEN && env.GHL_LOCATION_ID), testing = env.GHL_TEST === '1';
      const out = [];
      for (const e of mine) {
        const now = new Date().toISOString(), had = e.yes_at;
        await db.from('cb_entries').update({ yes_at: had || now, reply_text: msg.slice(0, 300), reply_at: now }).eq('entry_id', e.entry_id);
        if (had || e.booked_at || e.paid) { out.push({ entry_id: e.entry_id, already: true }); continue; }   // the link went the first time they said yes, or they've already booked/paid — don't resend it
        let skip = null; try { ({ data: skip } = await db.from('cb_skip').select('reason, until').eq('member_key', e.member_key).maybeSingle()); } catch (_) { /* no skip list */ }
        if (skip && (!skip.until || String(skip.until) >= today)) { out.push({ entry_id: e.entry_id, skipped: true }); continue; }
        const m = byKey[e.member_key], d = open.find(x => x.day_id === e.day_id);
        const text = famFill(st.not_booked_text, m, { parent: firstWord(m.guardian_name) || 'there', first: firstWord(m.full_name || e.full_name), next: e.belt_to,
          school: whereOf(e, d), date: longDay(d.grading_date), time: (et => et ? ' at ' + clock(et) : '')(entryTime(d, e)), link: SITE + 'b#' + e.token });
        const phone = phoneE164(m.phone || m.guardian_phone);
        const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind: 'not_booked', phone, body: text, status, sent_by: 'automatic: replied YES', ...extra });
        if (testing && !ready) { await log('test'); out.push({ entry_id: e.entry_id, ok: true, test: true }); continue; }
        if (!ready) { out.push({ entry_id: e.entry_id, error: 'texting not set up' }); continue; }
        if (viaEmail) {   // they said YES by email: send the booking link back by email, the same channel they used
          const email = goodEmail(m) || (okBodyEmail ? bodyEmail : null);
          if (email) {
            const elog = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind: 'not_booked', email, body: text, status, sent_by: 'automatic: replied YES (email reply)', ...extra });
            try { const cid = await contactFor({ ...m, email }, phone); await sendEmailTo(cid, buildSeqEmail(`${firstWord(m.full_name || e.full_name)}'s grading booking link`, text)); await elog('sent'); out.push({ entry_id: e.entry_id, ok: true, emailed: true }); }
            catch (er) { const w = String(er.message || er).slice(0, 500); await elog('failed', { error: w }); out.push({ entry_id: e.entry_id, error: w }); }
            continue;
          }
        }
        if (smsBlocked(st)) {   // texting is stopped (GoHighLevel's daily limit): email the booking link now AND queue the text to go by SMS once texting works again
          const b = await emailBackup({ m, entry_id: e.entry_id, subject: `${firstWord(m.full_name || e.full_name)}'s grading booking link`, text, why: 'texting paused' });
          await db.from('cb_outbox').insert({ entry_id: e.entry_id, kind: 'send_link' });
          out.push({ entry_id: e.entry_id, ok: b.ok, emailed: b.ok, queued: true }); continue;
        }
        try {
          const cid = await contactFor({ ...m, email: m.email || m.guardian_email }, phone);
          const gid = await sendSms(cid, text);
          await log('sent', gid ? { ghl_id: gid } : {}); out.push({ entry_id: e.entry_id, ok: true });
        } catch (er) { const msg2 = String(er.message || er).slice(0, 500); await log('failed', { error: msg2 }); out.push({ entry_id: e.entry_id, error: msg2 }); }
      }
      // They said YES but also asked something (a question mark, or asked for a call): text the admin so a
      // person can answer, with the option to reply "<ref> call" and drop them onto the team's call list.
      if (/\?/.test(msg) || wantsCall(msg)) {
        const who = byKey[mine[0].member_key] || {};
        const fam = firstWord(who.guardian_name || who.full_name) || 'A family';
        const kids = [...new Set(mine.map(e => firstWord(e.full_name)))].join(' and ');
        await askAdmin({ kind: 'question', entries: mine, text: ref => `#${ref} ${fam} (${kids}) replied yes but also asked: "${String(msg).slice(0, 160)}". Reply "${ref} call" to put them on the call list, "${ref} concord" to move schools, or "${ref} ignore".` });
      }
      return json({ ok: true, matched: mine.length, yes: true, results: out });
    }

    // ---- Staff ----
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: who } = token ? await db.auth.getUser(token) : { data: null };
    const me = who && who.user && who.user.email ? who.user.email.toLowerCase() : null;
    const cronSync = (body.action === 'deputy_usual' || body.action === 'pay_rates' || body.action === 'deputy_shift' || body.action === 'deputy_day' || body.action === 'deputy_emp_shifts' || body.action === 'award_admin_texts' || body.action === 'deputy_publish' || body.action === 'ghl_threads' || body.action === 'deputy_timesheet' || body.action === 'deputy_timesheet_add' || body.action === 'deputy_timesheet_delete' || body.action === 'roster_review_notify' || body.action === 'deputy_clock_in' || body.action === 'deputy_clock_out' || body.action === 'sms_one' || body.action === 'sms_contact' || body.action === 'email_one' || body.action === 'ghl_contact_set' || body.action === 'ghl_staff_sync' || (body.action === 'avail_send' && Array.isArray(body.staff_ids) && body.staff_ids.length > 0)) && (await db.rpc('cb_cron_ok', { p_secret: req.headers.get('x-cb-cron') || '' })).data === true;   // the Deputy sync can run from the database
    if (!me && !cronSync) return fail('Sign in first.', 401);
    // AMA ID Cards: text and email people a link to upload a photo for their card. Needs ID Cards "Edit people" (or Admin).
    // { person_ids: [...], preview: true } returns the messages for the first person without sending.
    if (body.action === 'idphoto_send') {
      const { data: sp } = await db.from('staff_permissions').select('permission').eq('email', me);
      const idp = (sp || []).map(r => r.permission);
      if (!idp.includes('admin') && !idp.includes('edit')) return fail('Your login cannot ask for ID card photos. You need "Edit people" in AMA ID Cards.', 403);
      const ids = (Array.isArray(body.person_ids) ? body.person_ids : []).map(String).slice(0, 200);
      if (!ids.length) return fail('Pick at least one person.');
      const { data: ppl } = await db.from('people').select('id, name, dob, student_id, photo_token').in('id', ids);
      const sids = [...new Set((ppl || []).map(p => p.student_id).filter(Boolean))];
      const { data: pss } = sids.length ? await db.from('prep_students').select('student_id, full_name, dob, contact_name, contact_phone, contact_email, efc_ref').in('student_id', sids) : { data: [] };
      const psBy = Object.fromEntries((pss || []).map(x => [x.student_id, x]));
      const refs = [...new Set((pss || []).map(x => x.efc_ref).filter(Boolean))];
      const { data: mems } = refs.length ? await db.from('efc_members').select('efc_reference, member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').in('efc_reference', refs) : { data: [] };
      const memBy = Object.fromEntries((mems || []).map(x => [x.efc_reference, x]));
      const { data: cs } = await db.from('cb_settings').select('contact_phone').eq('id', 1).maybeSingle();
      const okE = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
      const prep = async p => {
        const ps = psBy[p.student_id] || {}, m = memBy[ps.efc_ref] || {};
        const dob = String(p.dob || ps.dob || m.date_of_birth || ''), age = /^\d{4}-\d{2}-\d{2}/.test(dob) ? Math.floor((Date.now() - Date.parse(dob.slice(0, 10))) / 31557600000) : null;
        const kid = age != null && age < 18 && !!(m.guardian_name || m.guardian_phone || m.guardian_email || ps.contact_name);
        const phone = kid ? phoneE164(m.guardian_phone || ps.contact_phone || m.phone) : phoneE164(m.phone || ps.contact_phone || m.guardian_phone);
        const email = kid ? (okE(m.guardian_email) || okE(ps.contact_email) || okE(m.email)) : (okE(m.email) || okE(ps.contact_email) || okE(m.guardian_email));
        let tok = p.photo_token;
        if (!tok) { tok = essayToken(); await db.from('people').update({ photo_token: tok }).eq('id', p.id); }
        const msg = buildPhotoRequest({ first: first(p.name), parent: kid ? (first(m.guardian_name || ps.contact_name) || 'there') : null, link: SITE + 'ama-id-cards/photo/#' + tok, phone: (cs && cs.contact_phone) || '(02) 9569 1943' });
        return { p, phone, email, kid, msg, member_key: m.member_key || null, guardian: m.guardian_name || ps.contact_name || null };
      };
      const list = (ppl || []).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
      if (!list.length) return fail('Those people were not found.', 404);
      if (body.preview) { const x = await prep(list[0]); return json({ ok: true, preview: true, name: x.p.name, to: { phone: x.phone, email: x.email, parent: x.kid }, sms: x.msg.sms, subject: x.msg.subject, html: x.msg.html, count: list.length }); }
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      const results = [];
      for (const p of list) {
        const x = await prep(p), r = { id: p.id, name: p.name, sms: null, email: null };
        if (!x.phone && !x.email) { r.sms = r.email = 'no contact in EFC'; results.push(r); continue; }
        let cid = null;
        try { cid = await contactFor({ guardian_name: x.kid ? x.guardian : p.name, full_name: p.name, email: x.email }, x.phone); } catch (er) { r.sms = r.email = 'GoHighLevel: ' + String(er.message || er).slice(0, 120); results.push(r); continue; }
        if (!cid) { r.sms = r.email = 'not found in GoHighLevel'; results.push(r); continue; }
        if (x.phone) { try { await sendSms(cid, x.msg.sms); r.sms = 'sent'; } catch (er) { r.sms = String(er.message || er).slice(0, 160); } } else r.sms = 'no mobile';
        if (x.email) { try { await sendEmailTo(cid, { subject: x.msg.subject, html: x.msg.html, text: x.msg.text }); r.email = 'sent'; } catch (er) { r.email = String(er.message || er).slice(0, 160); } } else r.email = 'no email';
        if (r.sms === 'sent' || r.email === 'sent') await db.from('people').update({ photo_sent_at: new Date().toISOString() }).eq('id', p.id);
        results.push(r);
      }
      return json({ ok: true, results });
    }
    const { data: permRows } = await db.from('app_permissions').select('perm').eq('email', me).eq('app', 'cb');
    const perms = (permRows || []).map(r => r.perm);
    const can = (...want) => perms.includes('admin') || want.some(w => perms.includes(w));
    const may = kind => can(...(KINDS[kind] || []));
    if (!perms.length && !cronSync) return fail('Your login cannot use Coloured Belts. Ask a Staff admin to give you access.', 403);

    // ---- Next-step emails after a black belt grading: one per student who passed, from their belt's template.
    // Masters Club part only for people in neither Black Belt Club nor Masters Club (efc_club_members); a new
    // Probationary Black Belt also gets their Black Belt Oath link. Staff send them from /grading/next-step-emails/.
    if (body.action === 'ns_list' || body.action === 'ns_preview' || body.action === 'ns_send') {
      if (!can('results', 'days')) return fail('Your login cannot send results emails.', 403);
      let dayId = String(body.day_id || '');
      if (!dayId) { const { data: ld } = await db.from('cb_days').select('day_id').eq('bb', true).lte('grading_date', new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10)).order('grading_date', { ascending: false }).limit(1).maybeSingle(); dayId = (ld || {}).day_id || ''; }
      if (!/^[0-9a-f-]{36}$/i.test(dayId)) return fail('Which grading day?');
      const { data: day } = await db.from('cb_days').select('day_id, bb, grading_date, location, prep_cycle_id').eq('day_id', dayId).maybeSingle();
      if (!day || !day.bb) return fail('That isn\'t a black belt grading.');
      const nsEsc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const OATH_RANK = 'Probationary Black Belt', OATH_PAGE = 'https://app.train-ama.com/o/';
      const slugOf = b => { const x = String(b || '').trim(); if (/^probationary/i.test(x)) return 'probationary-black-belt'; return x.toLowerCase().replace(/\s+black belt$/, '').replace(/\s+/g, '-'); };
      const { data: es } = await db.from('cb_entries').select('entry_id, member_key, full_name, belt_to, result').eq('day_id', dayId).eq('result', 'pass');
      const keys = [...new Set((es || []).map(e => e.member_key).filter(Boolean))];
      const [{ data: gcs }, { data: cl }, { data: sends }, { data: oaths }] = await Promise.all([
        db.from('cb_grading_contacts').select('member_key, email, ghl_contact_id').eq('day_id', dayId),
        keys.length ? db.from('efc_club_members').select('member_key, programme').in('member_key', keys) : Promise.resolve({ data: [] }),
        db.from('cb_ns_sends').select('*').eq('day_id', dayId),
        db.from('bb_oath').select('oath_id, entry_id, member_key, token, sent_at, signed_at').eq('day_id', dayId)]);
      const gcBy = Object.fromEntries((gcs || []).map(x => [x.member_key, x])), clubBy = {}, sentBy = Object.fromEntries((sends || []).map(x => [x.entry_id, x])), oathBy = Object.fromEntries((oaths || []).map(x => [x.member_key, x]));
      for (const c of (cl || [])) (clubBy[c.member_key] = clubBy[c.member_key] || []).push(c.programme);
      const rowOf = e => { const g = gcBy[e.member_key] || {}, slug = slugOf(e.belt_to), o = oathBy[e.member_key];
        return { entry_id: e.entry_id, name: e.full_name, belt_to: e.belt_to, template: NS_TEMPLATES[slug] ? slug : null, email: g.email || null, contact: g.ghl_contact_id || null,
          clubs: clubBy[e.member_key] || [], masters: !(clubBy[e.member_key] || []).length, oath: e.belt_to === OATH_RANK, oath_signed: !!(o && o.signed_at),
          sent_at: (sentBy[e.entry_id] || {}).sent_at || null, error: (sentBy[e.entry_id] || {}).error || null }; };
      const build = (r, cid, oathLink) => { const t = NS_TEMPLATES[r.template]; const fn = nsEsc(firstWord(r.name));
        let h = t.html.replace('<!--MASTERS-->\n', r.masters ? NS_MASTERS : '').replace('<!--OATH-->\n', r.oath ? NS_OATH : '');
        h = h.split('{{oath.link}}').join(nsEsc(oathLink || OATH_PAGE)).split('{{student.first}}').join(fn).split('{{contact.first_name}}').join(fn)
          .split('{{contact.name}}').join(encodeURIComponent(r.name || '')).split('{{contact.id}}').join(encodeURIComponent(cid || ''));
        const text = h.replace(/<!--[\s\S]*?-->/g, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)').replace(/<(br|\/p|\/div|\/tr|\/li)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
        return { subject: t.subject, html: h, text }; };
      const all = (es || []).map(rowOf).sort((a, b) => String(a.belt_to).localeCompare(String(b.belt_to)) || String(a.name).localeCompare(String(b.name)));
      if (body.action === 'ns_list') return json({ ok: true, day: { day_id: dayId, date: day.grading_date, location: day.location }, rows: all });
      const ensureOath = async e => { const o = oathBy[e.member_key]; if (o) return o;
        const { data: m } = await db.from('efc_members').select('efc_reference, full_name').eq('member_key', e.member_key).maybeSingle();
        const row = { member_key: e.member_key, efc_reference: (m || {}).efc_reference || null, full_name: e.full_name || (m || {}).full_name || null, rank: OATH_RANK, entry_id: e.entry_id, day_id: dayId,
          prep_cycle_id: day.prep_cycle_id, grading_date: day.grading_date, token: essayToken() };
        await db.from('bb_oath').upsert([row], { onConflict: 'member_key,day_id', ignoreDuplicates: true });
        const { data: o2 } = await db.from('bb_oath').select('oath_id, entry_id, member_key, token, sent_at, signed_at').eq('day_id', dayId).eq('member_key', e.member_key).maybeSingle();
        if (o2) oathBy[e.member_key] = o2; return o2; };
      if (body.action === 'ns_preview') {
        const r = all.find(x => x.entry_id === body.entry_id); if (!r) return fail('They aren\'t marked as passed on this grading.', 404);
        if (!r.template) return fail('There is no email for ' + r.belt_to + '.');
        const o = oathBy[(es.find(e => e.entry_id === r.entry_id) || {}).member_key];
        return json({ ok: true, row: r, ...build(r, r.contact || 'CONTACT', o ? OATH_PAGE + o.token : OATH_PAGE + '(made when sent)') });
      }
      // ns_send
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Email is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      const ids = (Array.isArray(body.entry_ids) ? body.entry_ids : []).map(String).slice(0, 80);
      if (!ids.length) return fail('Pick at least one person.');
      const results = [];
      for (const id of ids) {
        const r = all.find(x => x.entry_id === id), e = (es || []).find(x => x.entry_id === id);
        if (!r || !e) { results.push({ entry_id: id, status: 'not passed' }); continue; }
        if (r.sent_at && !body.again) { results.push({ entry_id: id, name: r.name, status: 'already sent' }); continue; }
        if (!r.template) { results.push({ entry_id: id, name: r.name, status: 'no email for ' + r.belt_to }); continue; }
        if (!r.email) { results.push({ entry_id: id, name: r.name, status: 'no email address' }); continue; }
        let status = 'sent', cid = r.contact, err = null;
        try {
          if (!cid) { cid = await contactFor({ full_name: r.name, email: r.email }, null); if (cid) await db.from('cb_grading_contacts').update({ ghl_contact_id: cid }).eq('day_id', dayId).eq('member_key', e.member_key); }
          if (!cid) throw new Error('not found in GoHighLevel');
          const o = r.oath ? await ensureOath(e) : null;
          if (r.oath && !o) throw new Error('could not make the oath link');
          const mail = build(r, cid, o ? OATH_PAGE + o.token : null);
          await sendEmailTo(cid, mail);
          if (o && !o.sent_at) await db.from('bb_oath').update({ sent_at: new Date().toISOString(), sent_to: r.email }).eq('oath_id', o.oath_id);
        } catch (er) { status = 'failed'; err = String(er.message || er).slice(0, 200); }
        await db.from('cb_ns_sends').upsert({ entry_id: id, day_id: dayId, sent_at: status === 'sent' ? new Date().toISOString() : (r.sent_at || null), sent_by: me, to_email: r.email, ghl_contact_id: cid, masters: r.masters, oath: r.oath, error: err });
        results.push({ entry_id: id, name: r.name, status, error: err });
      }
      return json({ ok: true, results });
    }

    // Grading Floor: a photo for each student on a grading day, as short-lived links (the floor shrinks them and keeps
    // a copy on the device). Their profile photo (cropped from a grading photo) first, else their black belt ID card
    // photo (ID card -> Black Belt Gradings student -> EFC number, or the same full name). { day_id } -> { photos: { entry_id: url } }
    if (body.action === 'floor_photos') {
      const dayId = String(body.day_id || '');
      const { data: ents } = await db.from('cb_entries').select('entry_id, member_key, full_name, paid, booked_at').eq('day_id', dayId);
      const list = (ents || []).filter(e => e.paid || e.booked_at);
      if (!list.length) return json({ ok: true, photos: {} });
      const keys = [...new Set(list.map(e => e.member_key).filter(Boolean))];
      const norm = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const [{ data: prof }, { data: mems }, { data: ppl }] = await Promise.all([
        db.from('cb_profile_photos').select('member_key, path').in('member_key', keys),
        db.from('efc_members').select('member_key, efc_reference').in('member_key', keys),
        db.from('people').select('name, student_id, photo_path').not('photo_path', 'is', null)]);
      const refs = [...new Set((mems || []).map(m => String(m.efc_reference || '').trim().toUpperCase()).filter(Boolean))];
      const { data: pss } = refs.length ? await db.from('prep_students').select('student_id, efc_ref').in('efc_ref', refs) : { data: [] };
      const profBy = new Map((prof || []).map(r => [r.member_key, r.path]));
      const refBy = new Map((mems || []).map(m => [m.member_key, String(m.efc_reference || '').trim().toUpperCase()]));
      const sidByRef = new Map((pss || []).map(x => [String(x.efc_ref || '').trim().toUpperCase(), x.student_id]));
      const cardBySid = new Map((ppl || []).filter(x => x.student_id).map(x => [x.student_id, x.photo_path]));
      const cardByName = new Map((ppl || []).map(x => [norm(x.name), x.photo_path]));
      const photos = {};
      await Promise.all(list.map(async e => {
        let bucket = 'profile-photos', path = profBy.get(e.member_key);
        if (!path) { bucket = 'cards'; path = cardBySid.get(sidByRef.get(refBy.get(e.member_key))) || cardByName.get(norm(e.full_name)); }
        if (!path) return;
        const { data: v } = await db.storage.from(bucket).createSignedUrl(path, 12 * 3600);
        if (v && v.signedUrl) photos[e.entry_id] = v.signedUrl;
      }));
      return json({ ok: true, photos });
    }

    // Operations dashboard sends. All need the Operations permission ('ops'); admins always pass.
    const opsNiceDay = ymd => { const [y, mo, dd] = String(ymd || '').slice(0, 10).split('-').map(Number); if (!y) return ''; return new Date(Date.UTC(y, mo - 1, dd)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).replace(',', ''); };

    // #6 Remind this grading's signed-up helpers (black belts + extras). { day_id, preview }
    if (body.action === 'ops_helpers_remind') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const dayId = String(body.day_id || '');
      const { data: day } = await db.from('cb_days').select('day_id, location, grading_date, start_time, bb').eq('day_id', dayId).maybeSingle();
      if (!day) return fail('Grading day not found.', 404);
      const { data: sus } = await db.from('cb_helper_signups').select('helper_id').eq('day_id', dayId);
      const ids = [...new Set((sus || []).map(s => s.helper_id))];
      if (!ids.length) return json({ ok: true, total: 0, sent: 0, failed: 0, note: 'No helpers signed up for this grading yet.' });
      const { data: helpers } = await db.from('cb_helpers').select('helper_id, full_name, mobile, member_key').in('helper_id', ids);
      const mkeys = [...new Set((helpers || []).map(h => h.member_key).filter(Boolean))];
      const byKey = {};
      if (mkeys.length) { const { data: ms } = await db.from('efc_members').select('member_key, full_name, phone, guardian_phone, email, guardian_email').in('member_key', mkeys); (ms || []).forEach(m => byKey[m.member_key] = m); }
      const when = opsNiceDay(day.grading_date) + ((t => t ? ' at ' + clock(t) : '')(day.start_time));
      const recips = (helpers || []).map(h => { const m = h.member_key ? byKey[h.member_key] : null;
        const phone = phoneE164(h.mobile || (m && (m.phone || m.guardian_phone)) || '');
        const email = (m && (m.email || m.guardian_email)) || null;
        const first = firstWord(h.full_name) || 'there';
        const text = `Hi ${first}, a reminder you're helping at the AMA ${day.location} grading on ${when}. Thanks for helping out — see you there!`;
        return { helper_id: h.helper_id, name: h.full_name, phone, email, text }; });
      if (body.preview) return json({ ok: true, preview: true, day: { location: day.location, when }, total: recips.length, recipients: recips.map(r => ({ name: r.name, phone: r.phone, email: r.email })), sample: recips[0] ? recips[0].text : '' });
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      let sent = 0, failed = 0; const out = [];
      for (const r of recips) {
        if (!r.phone && !r.email) { out.push({ name: r.name, skipped: 'no contact' }); continue; }
        const log = (kind, status, extra = {}) => db.from('cb_messages').insert({ entry_id: null, member_key: null, kind: 'helper_reminder', phone: kind === 'sms' ? r.phone : null, email: kind === 'email' ? r.email : null, body: r.text, status, sent_by: me || 'staff', ...extra }).then(() => {}, () => {});
        try { const cid = await contactFor({ full_name: r.name, email: r.email }, r.phone);
          if (r.phone) { const gid = await sendSms(cid, r.text); await log('sms', 'sent', gid ? { ghl_id: gid } : {}); }
          else { await sendEmailTo(cid, buildSeqEmail(`Helping at the ${day.location} grading`, r.text)); await log('email', 'sent'); }
          sent++; out.push({ name: r.name, ok: true });
        } catch (er) { const w = String(er.message || er).slice(0, 300); await log(r.phone ? 'sms' : 'email', 'failed', { error: w }); failed++; out.push({ name: r.name, error: w }); }
      }
      return json({ ok: true, total: recips.length, sent, failed, results: out });
    }

    // Group photos: start an upload (signed URL) and remove one. Saving the record is the cb_ops_group_photo_save RPC.
    if (body.action === 'ops_group_photo_upload_url') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const dayId = String(body.day_id || ''); if (!dayId) return fail('Pick a grading.', 400);
      const ext = /^(jpe?g|png|webp)$/i.test(String(body.ext || '')) ? String(body.ext).toLowerCase() : 'jpg';
      const path = `group/${dayId}/${crypto.randomUUID()}.${ext}`;
      const { data, error } = await db.storage.from('grading-photos').createSignedUploadUrl(path);
      if (error) return fail('Could not start the upload: ' + error.message, 502);
      return json({ ok: true, path, token: data.token, signed_url: data.signedUrl });
    }
    if (body.action === 'ops_group_photo_remove') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const id = String(body.group_photo_id || '');
      const { data: g } = await db.from('cb_group_photos').select('photo_path').eq('group_photo_id', id).maybeSingle();
      if (!g) return fail('Not found.', 404);
      try { await db.storage.from('grading-photos').remove([g.photo_path]); } catch (_) { /* row delete is what matters */ }
      const { error } = await db.from('cb_group_photos').delete().eq('group_photo_id', id);
      if (error) return fail(error.message, 500);
      return json({ ok: true });
    }
    if (body.action === 'ops_note_remove') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const { error } = await db.from('cb_day_notes').delete().eq('note_id', String(body.note_id || ''));
      if (error) return fail(error.message, 500);
      return json({ ok: true });
    }

    // #12 Announce to a grading's booked families. { day_id, text, subject, channel:'sms'|'email', preview }
    if (body.action === 'ops_announce') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const dayId = String(body.day_id || ''), msgText = String(body.text || '').trim(), channel = body.channel === 'email' ? 'email' : 'sms';
      if (!dayId) return fail('Pick a grading.', 400);
      if (msgText.length < 3) return fail('Write a message first.', 400);
      if (msgText.length > 640) return fail('Message is too long (max 640 characters).', 400);
      const { data: day } = await db.from('cb_days').select('day_id, location, grading_date, start_time, bb').eq('day_id', dayId).maybeSingle();
      if (!day) return fail('Grading day not found.', 404);
      const { data: ents } = await db.from('cb_entries').select('entry_id, member_key, full_name, belt_to').eq('day_id', dayId).is('result', null).not('booked_at', 'is', null);
      const mkeys = [...new Set((ents || []).map(e => e.member_key).filter(Boolean))];
      const byKey = {};
      if (mkeys.length) { const { data: ms } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email').in('member_key', mkeys); (ms || []).forEach(m => byKey[m.member_key] = m); }
      const when = opsNiceDay(day.grading_date) + ((t => t ? ' at ' + clock(t) : '')(day.start_time));
      const fill = (txt, e, m) => txt.replace(/\{first\}/gi, firstWord(e.full_name) || 'there').replace(/\{parent\}/gi, firstWord(m && m.guardian_name) || 'there').replace(/\{school\}/gi, whereOf(e, day)).replace(/\{date\}/gi, when);
      const recips = (ents || []).map(e => { const m = byKey[e.member_key] || {};
        const phone = phoneE164(m.phone || m.guardian_phone || '');
        const email = (m.email || m.guardian_email) || null;
        return { entry_id: e.entry_id, member_key: e.member_key, name: e.full_name, phone, email, text: fill(msgText, e, m) }; });
      const reach = recips.filter(r => channel === 'email' ? r.email : r.phone);
      if (body.preview) return json({ ok: true, preview: true, day: { location: day.location, when }, channel, booked: recips.length, reachable: reach.length, sample: reach[0] ? reach[0].text : fill(msgText, { full_name: 'Alex' }, {}) });
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      if (reach.length > 500) return fail('That is over 500 recipients — please narrow it down.', 409);
      const subject = String(body.subject || '').trim() || `AMA ${day.location} grading`;
      let sent = 0, failed = 0; const out = [];
      for (const r of reach) {
        const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: r.entry_id, member_key: r.member_key, kind: 'announce', phone: channel === 'sms' ? r.phone : null, email: channel === 'email' ? r.email : null, body: r.text, status, sent_by: me || 'staff', ...extra }).then(() => {}, () => {});
        try { const cid = await contactFor({ full_name: r.name, email: r.email }, r.phone);
          if (channel === 'email') { await sendEmailTo(cid, buildSeqEmail(subject, r.text)); await log('sent'); }
          else { const gid = await sendSms(cid, r.text); await log('sent', gid ? { ghl_id: gid } : {}); }
          sent++; out.push({ name: r.name, ok: true });
        } catch (er) { const w = String(er.message || er).slice(0, 300); await log('failed', { error: w }); failed++; out.push({ name: r.name, error: w }); }
      }
      return json({ ok: true, channel, booked: recips.length, reachable: reach.length, sent, failed });
    }

    // #11 Resend a single failed message. { message_id }
    if (body.action === 'ops_message_resend') {
      if (!can('ops')) return fail('You need Operations access for this.', 403);
      const mid = String(body.message_id || '');
      const { data: orig } = await db.from('cb_messages').select('message_id, kind, entry_id, member_key, phone, email, body').eq('message_id', mid).maybeSingle();
      if (!orig) return fail('Message not found.', 404);
      if (!orig.body) return fail('That message has no saved text to resend.', 409);
      const channel = orig.email ? 'email' : 'sms';
      if (channel === 'sms' && !orig.phone) return fail('No number saved for that message.', 409);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      let name = 'there';
      if (orig.entry_id) { const { data: e } = await db.from('cb_entries').select('full_name').eq('entry_id', orig.entry_id).maybeSingle(); if (e) name = e.full_name || name; }
      else if (orig.member_key) { const { data: m } = await db.from('efc_members').select('full_name').eq('member_key', orig.member_key).maybeSingle(); if (m) name = m.full_name || name; }
      const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: orig.entry_id, member_key: orig.member_key, kind: orig.kind, phone: channel === 'sms' ? orig.phone : null, email: channel === 'email' ? orig.email : null, body: orig.body, status, sent_by: (me || 'staff') + ' (resend)', ...extra }).then(() => {}, () => {});
      try { const cid = await contactFor({ full_name: name, email: orig.email }, orig.phone);
        if (channel === 'email') { await sendEmailTo(cid, buildSeqEmail('AMA grading', orig.body)); await log('sent'); }
        else { const gid = await sendSms(cid, orig.body); await log('sent', gid ? { ghl_id: gid } : {}); }
        return json({ ok: true, channel, sent: true });
      } catch (er) { const w = String(er.message || er).slice(0, 300); await log('failed', { error: w }); return fail('Resend failed: ' + w, 502); }
    }

    // Staff: "Can't make grading" - mark it, stop the reminder texts, and (unless just marking) text them up to 3 other days.
    // Their reply of 1/2/3 (or 0 to keep the date) is handled by the same code as the automatic offer.
    if (body.action === 'cant_make_offer') {
      if (!can('days', 'texts')) return fail('Your login cannot do this.', 403);
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, booked_at, result, seq_stopped_at, seq_stopped_why').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('Entry not found.');
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
      const { data: days } = await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, closed, programme, bb, belts, efc_belt_sessions, min_age, max_age, book_by, makeup, private, cap, owner_email').gte('grading_date', today);
      const od = (days || []).find(d => d.day_id === e.day_id) || null;
      const { data: m } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').eq('member_key', e.member_key).maybeSingle();
      const age = m && /^\d{4}-\d{2}-\d{2}/.test(String(m.date_of_birth || '')) ? Math.floor((Date.now() - Date.parse(String(m.date_of_birth).slice(0, 10))) / 31557600000) : null;
      const byWhen = (a, b) => String(a.grading_date).localeCompare(String(b.grading_date)) || String(a.start_time || '').localeCompare(String(b.start_time || ''));
      const regular = (days || []).filter(d => !d.closed && !d.makeup && !d.private && fitsDay(d, e, age, od)).sort(byWhen).slice(0, ALT_DAYS);
      // with_makeup: also offer the makeup gradings that suit them (up to 2), alongside the usual other days
      // a makeup day with an owner is only offered by that person, and a full one is never offered
      const capIds = (days || []).filter(d => d.cap != null).map(d => d.day_id);
      const { data: capRows } = capIds.length ? await db.from('cb_entries').select('day_id').in('day_id', capIds) : { data: [] };
      const taken: Record<string, number> = {}; for (const r of (capRows || [])) taken[r.day_id] = (taken[r.day_id] || 0) + 1;
      const room = d => d.cap == null || (taken[d.day_id] || 0) < d.cap;
      const makeups = (days || []).filter(d => !d.closed && d.makeup && !d.private && d.day_id !== e.day_id && room(d) && fitsDay(d, e, age, od)).sort(byWhen);
      const opts = body.with_makeup ? regular.concat(makeups.slice(0, 2)).sort(byWhen) : regular;
      const sd = ymd => { const [y, mo, dd] = String(ymd).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, mo - 1, dd)).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', ''); };
      const line = d => `${sd(d.grading_date)}${(t => t ? ' ' + clock(t) : '')(entryTime(d, e))} at AMA ${whereOf(e, d)}`;
      const self = selfOf(m), first = firstWord(e.full_name);
      const greet = (self ? firstWord(m && m.full_name) : firstWord(m && m.guardian_name)) || 'there';
      const text = opts.length ? cantMakeOfferText({ greet, self, first, orig: od ? line(od) : '', days: opts.map(line) }) : '';
      const phone = m ? phoneE164(m.phone || m.guardian_phone) : null;
      if (body.preview) return json({ ok: true, text, phone, days: opts.length, makeups: makeups.length, booked: !!e.booked_at });
      const now = new Date().toISOString();
      const mark = { cant_make_at: now, cant_make_reason: 'by_hand', ...(e.seq_stopped_at ? {} : { seq_stopped_at: now, seq_stopped_why: "Can't make grading (marked by staff)" }) };
      await db.from('cb_entries').update(mark).eq('entry_id', e.entry_id);
      if (!body.send || !text) return json({ ok: true, marked: true, sent: false });
      if (!m) return json({ ok: true, marked: true, sent: false, error: 'Student not found in EFC' });
      if (!phone) return json({ ok: true, marked: true, sent: false, error: 'No mobile number' });
      const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind: 'alt_offer', phone, body: text, status, sent_by: me, ...extra });
      const ready = !!(env.GHL_TOKEN && env.GHL_LOCATION_ID), testing = env.GHL_TEST === '1';
      if (testing && !ready) await log('test');
      else {
        if (!ready) return json({ ok: true, marked: true, sent: false, error: 'Texting is not set up' });
        try {
          const cid = await contactFor({ ...m, email: m.email || m.guardian_email }, phone);
          if (!cid) throw new Error('Could not find or add the contact');
          const gid = await sendSms(cid, text); await log('sent', gid ? { ghl_id: gid } : {});
        } catch (er) { const w = String(er.message || er).slice(0, 500); await log('failed', { error: w }); return json({ ok: true, marked: true, sent: false, error: w }); }
      }
      await db.from('cb_entries').update({ alt_offer: { days: opts.map(d => d.day_id), at: now, split: false } }).eq('entry_id', e.entry_id);
      return json({ ok: true, marked: true, sent: true, days: opts.length });
    }
    // Staff: send a test belt-check alert to the alert phone, so they can check they get it and can reply
    if (body.action === 'alert_test') {
      if (!can('settings', 'set_general', 'set_fees', 'set_wording')) return fail('Your login cannot send a test alert.', 403);
      const { data: s2 } = await db.from('cb_settings').select('alert_phone').eq('id', 1).maybeSingle();
      if (!s2 || !s2.alert_phone) return json({ ok: false, error: 'No alert phone is set.' });
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return json({ ok: false, error: 'Texting is not set up.' });
      const { data: top } = await db.from('cb_admin_q').select('ref').is('resolved_at', null).order('ref', { ascending: false }).limit(1);
      const ref = ((top && top[0] && top[0].ref) || 0) + 1;
      await db.from('cb_admin_q').insert({ ref, kind: 'test', body: 'Test sent by ' + me });
      const text = `Belt check #${ref} (TEST): this is how belt questions will reach you. Reply "${ref} ignore" to test the reply, or "${ref} green to blue" to see it read the belt. Nothing real changes.`;
      try {
        const cid = await contactFor({ guardian_name: 'AMA grading', full_name: 'AMA grading' }, phoneE164(s2.alert_phone));
        if (!cid) throw new Error('Could not create the contact for the alert number');
        const gid = await sendSms(cid, text);
        return json({ ok: true, sent: true, ref, to: s2.alert_phone, ghl_id: gid || null });
      } catch (er) { return json({ ok: false, error: String(er.message || er).slice(0, 300), ref }); }
    }
    // A payment taken by staff (cash, EFTPOS, bank transfer): mark paid, then book the EFC session like a card payment would
    if (body.action === 'note') {
      if (!can('readiness', 'days', 'payments', 'texts', 'text_invite', 'text_result', 'text_followup', 'calls', 'set_general', 'set_fees', 'set_wording')) return fail('Your login cannot add notes.', 403);
      const phone = phoneE164(String(body.phone || ''));
      const text = String(body.body || body.note || '').trim();
      if (!phone && !body.email) return fail('Need a phone or email to find the contact.');
      if (!text) return fail('Need the note text.');
      let cid = null;
      try { cid = await contactFor({ guardian_name: body.name || '', full_name: body.name || '', email: body.email || null }, phone); } catch (e) { return fail('GoHighLevel: ' + String(e && e.message || e).slice(0, 200), 502); }
      if (!cid) return fail('Could not find or add the GoHighLevel contact.', 404);
      try { await addNote(cid, text); } catch (e) { return fail('GoHighLevel: ' + String(e && e.message || e).slice(0, 200), 502); }
      return json({ ok: true, contactId: cid });
    }
    if (body.action === 'record_payment') {
      if (!can('payments')) return fail('Your login cannot record payments.', 403);
      const how = String(body.how || '');
      // 'credit' = they already have a credit (e.g. paid last time but missed it): mark paid and book them, but don't send a payment-received text/email.
      if (!['cash', 'eftpos', 'transfer', 'other', 'credit'].includes(how)) return fail('Choose how they paid.');
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, member_key, full_name, belt_from, belt_to, token, booked_at, booking_error, result, paid, paid_how, late_ok_until, school, discount, discount_kind, discount_reason').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('Student not found on this grading day.', 404);
      if (e.paid) return json({ ok: true, already: true, booked: !!e.booked_at });
      // A held credit (coloured-belts-47.sql): use it, which also books them
      if (how === 'credit') { const { data: used } = await db.rpc('cb_credit_try', { p_entry: e.entry_id }); if (used) return json({ ok: true, booked: false, credit_used: true, booking_soon: true }); }
      e.paid = true; e.paid_how = how;
      await db.from('cb_entries').update({ paid: true, paid_at: new Date().toISOString(), paid_how: how }).eq('entry_id', e.entry_id);
      let b = { ok: !!e.booked_at };
      const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, start_time, efc_session_id, efc_sessions, efc_belt_sessions, efc_school_belt_sessions, belt_times, closed, programme, book_by, bb').eq('day_id', e.day_id).maybeSingle();
      if (d && !e.booked_at) b = await bookEntry(e, d);
      if (d && how !== 'credit') { const bf = await feeFor(e, d); await confirmEmail(e, d, 'email_paid', { amount: bf == null ? null : Math.max(0, bf - discountOn(e, bf)) }); }
      if (d && how !== 'credit') await confirmSms(e, d, 'sms_paid');
      return json({ ok: true, booked: !!b.ok, byHand: !!b.byHand, booking_error: b.ok ? null : (b.why || null) });
    }

    // ---- Grading credits (coloured-belts-47.sql): paid but can't grade (sick, injured, away). The entry comes off its day
    //      and what they paid becomes a credit, used automatically the next time they're on a grading of the same kind. ----
    if (body.action === 'credit_hold') {
      if (!can('days', 'payments')) return fail('Your login cannot hold gradings as credit.', 403);
      const { data: e } = await db.from('cb_entries').select('*').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('Student not found on this grading day.', 404);
      if (!e.paid) return fail('Only a paid grading can be kept as a credit.');
      if (e.result) return fail('This grading already has a result.');
      const { data: d } = await db.from('cb_days').select('day_id, location, grading_date, programme, bb').eq('day_id', e.day_id).maybeSingle();
      if (!d) return fail('That grading day is gone.', 404);
      const { data: pays } = await db.from('cb_payments').select('payment_id, amount').eq('entry_id', e.entry_id).eq('status', 'paid').order('paid_at', { ascending: false }).limit(1);
      let pay = (pays || [])[0] || null;
      let amount = pay ? Number(pay.amount) : null;
      if (amount == null && e.paid_how !== 'credit') { const bf = await feeFor(e, d); amount = bf == null ? null : Math.max(0, bf - discountOn(e, bf)); }
      // A credit carried over again keeps what was first paid
      if (e.paid_how === 'credit') { const { data: was } = await db.from('cb_credits').select('amount, paid_how, payment_id').eq('used_entry_id', e.entry_id).order('used_at', { ascending: false }).limit(1).maybeSingle(); if (was) { amount = was.amount; e.paid_how = was.paid_how; if (!pay && was.payment_id) pay = { payment_id: was.payment_id }; } }
      const reason = String(body.reason || 'Sick').slice(0, 60), note = String(body.note || '').trim().slice(0, 300) || null;
      const { data: cr, error: ce } = await db.from('cb_credits').insert({ member_key: e.member_key, full_name: e.full_name, bb: !!d.bb, programme: e.to_programme || d.programme || null,
        belt_from: e.belt_from, belt_to: e.belt_to, amount, paid_how: e.paid_how || null, payment_id: pay ? pay.payment_id : null,
        from_day_id: d.day_id, from_date: d.grading_date, from_location: d.location, reason, note, created_by: me }).select('credit_id').single();
      if (ce) throw ce;
      const wasBooked = !!e.booked_at;
      const { error: de } = await db.from('cb_entries').delete().eq('entry_id', e.entry_id);
      if (de) { await db.from('cb_credits').delete().eq('credit_id', cr.credit_id); throw de; }
      // Already on a later grading (unpaid)? Use the credit there now.
      const today = new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10);
      const { data: later } = await db.from('cb_entries').select('entry_id, day_id, paid, result, cb_days!inner(grading_date, bb)').eq('member_key', e.member_key).eq('paid', false).is('result', null).gte('cb_days.grading_date', today).eq('cb_days.bb', !!d.bb).limit(1);
      let usedOn = null;
      if (later && later.length) { const { data: ok } = await db.rpc('cb_credit_try', { p_entry: later[0].entry_id }); if (ok) usedOn = later[0].cb_days.grading_date; }
      return json({ ok: true, credit_id: cr.credit_id, amount, was_booked: wasBooked, used_on: usedOn });
    }
    if (body.action === 'credit_cancel') {
      if (!can('payments')) return fail('Your login cannot cancel credits.', 403);
      const { data: c } = await db.from('cb_credits').select('credit_id, used_at, cancelled_at').eq('credit_id', String(body.credit_id || '')).maybeSingle();
      if (!c) return fail('Credit not found.', 404);
      if (c.used_at || c.cancelled_at) return fail('That credit has already been used or cancelled.');
      await db.from('cb_credits').update({ cancelled_at: new Date().toISOString(), cancelled_by: me, cancel_note: String(body.note || '').trim().slice(0, 300) || null }).eq('credit_id', c.credit_id);
      return json({ ok: true });
    }

    // ---- Grading helpers admin (staff) ----
    // List upcoming grading days with their helper settings + who's signed up
    if (body.action === 'helper_admin_days') {
      if (!can('helpers', 'days', 'settings')) return fail('Your login cannot manage grading helpers.', 403);
      const today = new Date().toISOString().slice(0, 10);
      const { data: days } = await db.from('cb_days').select('day_id, grading_date, start_time, location, bb, programme, belts, closed, helper_open, helper_cap, helper_audience').gte('grading_date', today).order('grading_date').order('start_time', { nullsFirst: false });
      const ids = (days || []).map(d => d.day_id), byDay = {};
      const detail = {};
      if (ids.length) { const { data: su } = await db.from('cb_helper_signups').select('day_id, helper_id, cb_helpers(full_name)').in('day_id', ids); for (const r of (su || [])) { const nm = (r.cb_helpers && r.cb_helpers.full_name) || ''; (byDay[r.day_id] = byDay[r.day_id] || []).push(nm); (detail[r.day_id] = detail[r.day_id] || []).push({ helper_id: r.helper_id, name: nm }); } }
      return json({ ok: true, days: (days || []).map(d => ({ ...d, helpers: (byDay[d.day_id] || []).filter(Boolean).sort(), helper_list: (detail[d.day_id] || []).filter(x => x.name).sort((a, b) => a.name.localeCompare(b.name)) })) });
    }
    // Staff add (or take off) a helper on a grading day by hand. { day_id, on, helper_id } or { day_id, student_id } or { day_id, name }
    // A black belt from the list keeps their usual helper record; anyone else gets a record by name only (no sign-up link).
    // Staff aren't held to the cap.
    if (body.action === 'helper_admin_assign') {
      if (!can('helpers', 'days', 'settings')) return fail('Your login cannot manage grading helpers.', 403);
      const dayId = String(body.day_id || '');
      const { data: d } = await db.from('cb_days').select('day_id').eq('day_id', dayId).maybeSingle();
      if (!d) return fail('That grading day was not found.', 404);
      if (body.on === false) {
        await db.from('cb_helper_signups').delete().eq('day_id', dayId).eq('helper_id', String(body.helper_id || ''));
        return json({ ok: true });
      }
      let helperId = null, member_key = '', full_name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 80), efc_ref = null;
      if (body.student_id) {
        const { data: p } = await db.from('prep_students').select('full_name, efc_ref').eq('student_id', String(body.student_id)).maybeSingle();
        if (p) { full_name = p.full_name; efc_ref = p.efc_ref; if (p.efc_ref) { const { data: m } = await db.from('efc_members').select('member_key').eq('efc_reference', p.efc_ref).maybeSingle(); if (m) member_key = m.member_key; } }
      }
      if (!full_name) return fail('Type their name.');
      if (!member_key) member_key = 'manual:' + full_name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const { data: h } = await db.from('cb_helpers').select('helper_id').eq('member_key', member_key).maybeSingle();
      if (h) helperId = h.helper_id;
      else {
        const { data: made, error: me1 } = await db.from('cb_helpers').insert({ member_key, efc_ref, full_name, token: essayToken(), active: false }).select('helper_id').single();
        if (me1) return fail(me1.message);
        helperId = made.helper_id;
      }
      const { error: e2 } = await db.from('cb_helper_signups').upsert({ helper_id: helperId, day_id: dayId }, { onConflict: 'helper_id,day_id', ignoreDuplicates: true });
      if (e2) return fail(e2.message);
      return json({ ok: true, helper_id: helperId, name: full_name });
    }

    // Open/close a day for helpers, set the cap and the audience band
    if (body.action === 'helper_admin_day_set') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      const patch = {};
      if (body.open !== undefined) patch.helper_open = !!body.open;
      if (body.cap !== undefined) { const c = parseInt(body.cap, 10); if (Number.isFinite(c) && c >= 0 && c <= 50) patch.helper_cap = c; }
      if (body.audience !== undefined) patch.helper_audience = ['kids', '13+', 'all'].includes(body.audience) ? body.audience : null;
      if (!Object.keys(patch).length) return json({ ok: true });
      await db.from('cb_days').update(patch).eq('day_id', String(body.day_id || ''));
      return json({ ok: true });
    }
    // The black belt roster to invite from, with each one's invite state + personal link
    if (body.action === 'helper_roster') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      // Black belts and helper records side by side; members looked up in parallel chunks (a long IN list is slow)
      const [{ data: ps }, hRes] = await Promise.all([
        db.from('prep_students').select('student_id, full_name, efc_ref, belt_rank').eq('is_active', true).eq('is_test', false).order('full_name'),
        db.from('cb_helpers').select('member_key, token, active, sent_at, little_dragons')]);
      let helpers = hRes.data;
      if (hRes.error) ({ data: helpers } = await db.from('cb_helpers').select('member_key, token, active'));   // before cb-helpers-send.sql
      const refs = [...new Set((ps || []).map(p => p.efc_ref).filter(Boolean))], memByRef = {};
      const chunks = []; for (let i = 0; i < refs.length; i += 120) chunks.push(refs.slice(i, i + 120));
      const memRes = await Promise.all(chunks.map(c => db.from('efc_members').select('member_key, efc_reference, date_of_birth').in('efc_reference', c)));
      for (const r of memRes) for (const m of (r.data || [])) memByRef[m.efc_reference] = m;
      const hByKey = {};
      for (const h of (helpers || [])) hByKey[h.member_key] = h;
      const list = (ps || []).map(p => { const m = memByRef[p.efc_ref], key = m && m.member_key, h = key && hByKey[key];
        const age = (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor((Date.now() - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
        return { student_id: p.student_id, full_name: p.full_name, belt_rank: p.belt_rank, efc_ref: p.efc_ref, member_key: key || null, age, invited: !!(h && h.active), link: h && h.active ? SITE + 'grading/helpers/#' + h.token : null, sent_at: (h && h.sent_at) || null, little_dragons: !!(h && h.little_dragons) };
      });
      return json({ ok: true, helpers: list });
    }
    // Invite (or un-invite) a black belt: makes/activates their personal helper link
    if (body.action === 'helper_invite') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      let member_key = String(body.member_key || '').trim(), full_name = '', efc_ref = String(body.efc_ref || '').trim() || null;
      if (!member_key && body.student_id) {
        const { data: p } = await db.from('prep_students').select('full_name, efc_ref').eq('student_id', String(body.student_id)).maybeSingle();
        if (p) { efc_ref = efc_ref || p.efc_ref; full_name = p.full_name; if (p.efc_ref) { const { data: m } = await db.from('efc_members').select('member_key, full_name').eq('efc_reference', p.efc_ref).maybeSingle(); if (m) { member_key = m.member_key; full_name = full_name || m.full_name; } } }
      }
      if (!member_key) return fail("Could not find this black belt's member record.", 404);
      const on = body.on !== false;
      const { data: existing } = await db.from('cb_helpers').select('helper_id, token, active').eq('member_key', member_key).maybeSingle();
      if (!on) { if (existing) await db.from('cb_helpers').update({ active: false }).eq('helper_id', existing.helper_id); return json({ ok: true, active: false }); }
      let tok;
      if (existing) { tok = existing.token; const patch = { active: true }; if (!existing.active) patch.invited_at = new Date().toISOString(); await db.from('cb_helpers').update(patch).eq('helper_id', existing.helper_id); }
      else { tok = essayToken(); await db.from('cb_helpers').insert({ member_key, efc_ref, full_name: full_name || 'Helper', token: tok, active: true, invited_at: new Date().toISOString() }); }
      return json({ ok: true, active: true, link: SITE + 'grading/helpers/#' + tok });
    }

    // Let an invited helper see Little Dragons gradings (hidden from everyone else). { student_id, on }
    if (body.action === 'helper_ld') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      // An extra (helper_id) sets it on their own row; a black belt (student_id) via their member record.
      if (body.helper_id) {
        const { error: eh } = await db.from('cb_helpers').update({ little_dragons: body.on === true }).eq('helper_id', String(body.helper_id));
        if (eh) return fail(eh.message);
        return json({ ok: true, little_dragons: body.on === true });
      }
      const { data: p } = await db.from('prep_students').select('efc_ref').eq('student_id', String(body.student_id || '')).maybeSingle();
      const { data: m } = p && p.efc_ref ? await db.from('efc_members').select('member_key').eq('efc_reference', p.efc_ref).maybeSingle() : { data: null };
      if (!m) return fail("Could not find this black belt's member record.", 404);
      const { error: e1 } = await db.from('cb_helpers').update({ little_dragons: body.on === true }).eq('member_key', m.member_key);
      if (e1) return fail(e1.message);
      return json({ ok: true, little_dragons: body.on === true });
    }

    // Text and email an invited helper their sign-up link. { student_id, preview: true } returns the exact messages without sending.
    // ---- a problem reported on the Operations page: email Tate and Mark (the roster approvers). { request_id } ----
    if (body.action === 'ops_request_notify') {
      const { data: rq } = await db.from('cb_ops_requests').select('kind, title, details, requested_by_name, requested_by_email, created_at').eq('request_id', body.request_id).maybeSingle();
      if (!rq) return fail('Request not found.', 404);
      const { data: rs } = await db.from('cb_roster_settings').select('approvers').eq('id', 1).maybeSingle();
      const who = rq.requested_by_name || rq.requested_by_email || 'Someone';
      const subject = `Problem reported: ${rq.title}`;
      const text = `${who} reported a problem on the Operations page.\n\n${rq.title}${rq.details ? '\n\n' + rq.details : ''}\n\nSee it on app.train-ama.com/admin/ under Requests.`;
      const sent: string[] = [];
      for (const em of (rs?.approvers || [])) {
        try { const cid = await contactFor({ full_name: '', email: em }, null); if (cid) { await sendEmailTo(cid, buildSeqEmail(subject, text)); sent.push(em); } } catch (_) { /* keep going */ }
      }
      return json({ ok: true, sent });
    }

    // ===== Rostering (one roster per day per school). Approving, texting, Deputy and availability links: the approvers in
    //       cb_roster_settings only (Tate and Mark). Deputy: DEPUTY_HOST (built in) and the DEPUTY_TOKEN secret. =====
    const rosterApprover = async () => { const { data: rs } = await db.from('cb_roster_settings').select('approvers').eq('id', 1).maybeSingle();
      return !!(me && rs && (rs.approvers || []).some((e: string) => String(e).toLowerCase() === me)); };
    const isRosterAction = ['roster_notify', 'roster_deputy', 'deputy_usual', 'avail_send', 'roster_costs', 'deputy_connect_url', 'deputy_connect', 'deputy_status', 'roster_deputy_remove', 'pay_rates', 'deputy_shift', 'deputy_day', 'deputy_timesheet', 'deputy_clock_in', 'award_admin_texts'].includes(body.action);
    // reading usual shifts from Deputy can also run from the database (x-cb-cron), e.g. a nightly refresh
    const cronOk = cronSync;   // deputy_usual and pay_rates (read-only) can run from the database
    if (isRosterAction && !cronOk && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
    const SCHOOL = (l: string) => l === 'West' ? 'Auburn' : l;
    const t12 = (t: string) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); if (!m) return ''; const h = +m[1]; return ((h + 11) % 12 + 1) + (m[2] === '00' ? '' : ':' + m[2]) + (h < 12 ? 'am' : 'pm'); };
    const sydSec = (sec: number) => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' }).formatToParts(new Date(sec * 1000));
      const g = (t: string) => (p.find(x => x.type === t) || {} as any).value; const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday'));
      return { date: `${g('year')}-${g('month')}-${g('day')}`, hm: `${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}`, wd }; };
    // Deputy access: a permanent token in the DEPUTY_TOKEN secret, or (preferred) the sign-in made with the client ID and secret
    //   (DEPUTY_CLIENT_ID and DEPUTY_CLIENT_SECRET secrets; Connect Deputy on the Operations page). Those tokens refresh themselves.
    const DEP_REDIRECT = 'https://app.train-ama.com/deputy/';
    const depCid = (Deno.env.get('DEPUTY_CLIENT_ID') || '').trim(), depSecret = (Deno.env.get('DEPUTY_CLIENT_SECRET') || '').trim();
    let depHost = String(Deno.env.get('DEPUTY_HOST') || '748e6a11114707.au.deputy.com').replace(/^https?:\/\//, '').replace(/\/.*$/, ''), depTok = (Deno.env.get('DEPUTY_TOKEN') || '').trim();
    let depAuthLoaded = false;
    const depAuth = async () => {
      if (depAuthLoaded) return; depAuthLoaded = true;
      const { data: a } = await db.from('cb_deputy_auth').select('*').eq('id', 1).maybeSingle();
      if (!a || !a.access_token) return;
      depTok = a.access_token; if (a.endpoint) depHost = String(a.endpoint).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (a.refresh_token && depCid && depSecret && (!a.expires_at || Date.parse(a.expires_at) < Date.now() + 5 * 60000)) {
        const f = new URLSearchParams({ client_id: depCid, client_secret: depSecret, redirect_uri: DEP_REDIRECT, grant_type: 'refresh_token', refresh_token: a.refresh_token, scope: 'longlife_refresh_token' });
        const r = await fetch('https://' + depHost + '/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: f });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.access_token) {
          depTok = j.access_token;
          await db.from('cb_deputy_auth').update({ access_token: j.access_token, refresh_token: j.refresh_token || a.refresh_token, expires_at: new Date(Date.now() + (+j.expires_in || 86400) * 1000).toISOString(), updated_at: new Date().toISOString() }).eq('id', 1);
        }
      }
    };
    const dep = async (path: string, init: any = {}) => {
      await depAuth();
      if (!depTok) throw new Error('Deputy is not connected yet. Tap Connect Deputy in Staff & availability.');
      // Deputy takes permanent tokens as "Bearer" on newer installs and "OAuth" on older ones: try one, then the other
      const go = (scheme: string) => fetch('https://' + depHost + '/api/v1/' + path, { ...init, headers: { Authorization: scheme + ' ' + depTok.replace(/^(Bearer|OAuth)\s+/i, ''), 'Content-Type': 'application/json', Accept: 'application/json', ...(init.headers || {}) } });
      let r = await go('Bearer');
      if (r.status === 401 || r.status === 403) r = await go('OAuth');
      const t = await r.text(); let j: any = null; try { j = JSON.parse(t); } catch (_) { j = t; }
      if (r.status === 401) throw new Error('Deputy did not accept the sign-in (401). Tap Connect Deputy in Staff & availability to sign in again.');
      if (!r.ok) throw new Error('Deputy ' + r.status + ': ' + String(typeof j === 'string' ? j : (j && (j.error && (j.error.message || j.error)) || JSON.stringify(j))).slice(0, 200));
      return j;
    };
    // Deputy areas, each with the school it belongs to (matched on our school names; West is Auburn)
    const depUnits = async () => {
      const units: any[] = await dep('resource/OperationalUnit/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Active', type: 'eq', data: true } }, join: ['CompanyObject'], max: 500 }) });
      const SCHOOLS = ['Marrickville', 'Sydenham', 'Concord', 'Sylvania', 'Auburn'];
      return units.map(u => { const cn = String((u.CompanyObject && (u.CompanyObject.CompanyName || u.CompanyObject.TradingName)) || ''), un = String(u.OperationalUnitName || '');
        const sch = SCHOOLS.find(s => (cn + ' ' + un).toLowerCase().includes(s.toLowerCase())) || null;
        return { id: +u.Id, name: un, company: cn, school: sch ? (sch === 'Auburn' ? 'West' : sch) : null }; });
    };
    const depEmps = async () => (await dep('resource/Employee/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Active', type: 'eq', data: true } }, join: ['ContactObject'], max: 500 }) })) as any[];
    const norm = (x: string) => String(x || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
    const empFor = (emps: any[], name: string, id?: number) => { if (id) { const e = emps.find(e => +e.Id === +id); if (e) return e; } const n = norm(name);
      return emps.find(e => norm(e.DisplayName) === n) || emps.find(e => norm((e.FirstName || '') + ' ' + (e.LastName || '')) === n)
        || (() => { const f = n.split(' ')[0], l = n.split(' ').slice(-1)[0]; const c = emps.filter(e => norm(e.FirstName) === f && (n.split(' ').length < 2 || norm(e.LastName).startsWith(l))); return c.length === 1 ? c[0] : null; })(); };
    const loadRoster = async () => {
      const date = String(body.date || ''), location = String(body.location || '');
      const { data: r } = await db.from('cb_day_rosters').select('*').eq('date', date).eq('location', location).maybeSingle();
      return r;
    };

    // ---- Connect Deputy (sign in with the client ID and secret). The page at /deputy/ sends back the code Deputy gives it. ----
    if (body.action === 'deputy_status') {
      const { data: a } = await db.from('cb_deputy_auth').select('endpoint, connected_by, updated_at, access_token').eq('id', 1).maybeSingle();
      return json({ ok: true, has_client: !!(depCid && depSecret), connected: !!(a && a.access_token) || !!(Deno.env.get('DEPUTY_TOKEN') || '').trim(), endpoint: a && a.endpoint, connected_by: a && a.connected_by, updated_at: a && a.updated_at });
    }
    if (body.action === 'deputy_connect_url') {
      if (!depCid || !depSecret) return fail('Add the DEPUTY_CLIENT_ID and DEPUTY_CLIENT_SECRET secrets in Supabase first.', 409);
      return json({ ok: true, url: 'https://once.deputy.com/my/oauth/login?' + new URLSearchParams({ client_id: depCid, redirect_uri: DEP_REDIRECT, response_type: 'code', scope: 'longlife_refresh_token' }) });
    }
    if (body.action === 'deputy_connect') {
      if (!depCid || !depSecret) return fail('Add the DEPUTY_CLIENT_ID and DEPUTY_CLIENT_SECRET secrets in Supabase first.', 409);
      const code = String(body.code || '');
      if (!code) return fail('No code from Deputy.');
      const f = new URLSearchParams({ client_id: depCid, client_secret: depSecret, redirect_uri: DEP_REDIRECT, grant_type: 'authorization_code', code, scope: 'longlife_refresh_token' });
      const r = await fetch('https://once.deputy.com/my/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) return fail('Deputy did not connect: ' + String(j.error_description || j.error || r.status).slice(0, 200));
      await db.from('cb_deputy_auth').upsert({ id: 1, access_token: j.access_token, refresh_token: j.refresh_token || null, endpoint: j.endpoint || null,
        expires_at: new Date(Date.now() + (+j.expires_in || 86400) * 1000).toISOString(), connected_by: me, updated_at: new Date().toISOString() });
      return json({ ok: true, endpoint: j.endpoint || null });
    }

    // ---- text everyone on an approved day roster their shift. { date, location } ----
    if (body.action === 'roster_notify') {
      const r = await loadRoster();
      if (!r) return fail('No roster for that day.', 404);
      if (r.status !== 'approved') return fail('Approve the roster first.', 409);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      const when = new Date(r.date + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
      const res = [];
      for (const sl of (r.slots || [])) {
        const name = String(sl.name || '').trim(), phone = phoneE164(sl.mobile);
        if (!name) continue;
        if (!phone) { res.push({ name, status: 'no mobile' }); continue; }
        const span = sl.start ? (t12(sl.start) + (sl.end ? ' to ' + t12(sl.end) : '')) : 'all day';
        const text = `Hi ${first(name) || 'there'}, you're rostered on as ${String(sl.job || 'floor staff').toLowerCase().replace(/^little dragons/, 'Little Dragons')} at ${SCHOOL(r.location)}${sl.moved_from && sl.moved_from !== r.location ? ` (not ${SCHOOL(sl.moved_from)})` : ''} on ${when}, ${span}. Thanks - AMA`;
        try {
          const cid = await contactFor({ guardian_name: name, full_name: name, email: sl.email || null }, phone);
          if (!cid) throw new Error('could not find or add them in GoHighLevel');
          await sendSms(cid, text); res.push({ name, status: 'sent' });
        } catch (er) { res.push({ name, status: 'failed', error: String(er.message || er).slice(0, 200) }); }
      }
      if (res.some(x => x.status === 'sent')) await db.from('cb_day_rosters').update({ notified_at: new Date().toISOString() }).eq('roster_id', r.roster_id);
      return json({ ok: true, sent: res.filter(x => x.status === 'sent').length, results: res });
    }

    // ---- put an approved day roster into Deputy as published shifts. { date, location, opunit_id? }
    //      Someone moved here from another school that day has that other shift taken off first (so it moves, not doubles). ----
    if (body.action === 'roster_deputy') {
      const r = await loadRoster();
      if (!r) return fail('No roster for that day.', 404);
      if (r.status !== 'approved') return fail('Approve the roster first.', 409);
      let units: any[] = [], emps: any[] = [];
      try { units = await depUnits(); emps = await depEmps(); } catch (er) { return fail(String(er.message || er)); }
      const atLoc = units.filter(u => u.school === r.location);
      const unit = body.opunit_id ? units.find(u => u.id === +body.opunit_id) : (atLoc.find(u => /grading/i.test(u.name)) || atLoc.find(u => /^staff$/i.test(String(u.name).trim())) || atLoc.find(u => /staff/i.test(u.name)) || (atLoc.length === 1 ? atLoc[0] : null));   // the school's Staff area
      if (!unit) return json({ ok: false, pick_area: true, error: 'Which Deputy area should these shifts go in?', areas: (atLoc.length ? atLoc : units).map(u => ({ id: u.id, name: u.name, location: u.company })) });
      const dayFrom = Math.round(sydMs(r.date, '00:00') / 1000), dayTo = dayFrom + 86400;
      const slots = (r.slots || []).map((x: any) => ({ ...x }));
      // shifts that belong to another school's roster this day: never deleted from here (they're rostered at both)
      const { data: others } = await db.from('cb_day_rosters').select('location, slots').eq('date', r.date).neq('location', r.location);
      const keepIds: Record<number, string> = {};
      for (const o of others || []) for (const z of (o.slots || [])) if (+z.deputy_id > 0) keepIds[+z.deputy_id] = o.location;
      const res = [];
      for (const sl of slots) {
        if (!sl.name) continue;
        if (sl.deputy_id) {   // already in Deputy: if its times or job changed here, change the same shift in Deputy (published again so they're told)
          const note = `Role: ${sl.job || 'Floor staff'}`, span = `${sl.start}-${sl.end}`;
          const timesChanged = sl.deputy_span && sl.deputy_span !== span, noteChanged = sl.deputy_note !== note;
          if (+sl.deputy_id > 0 && (timesChanged || noteChanged)) {
            try {
              if (timesChanged && sl.start && sl.end) {
                await dep('supervise/roster', { method: 'POST', body: JSON.stringify({ intRosterId: +sl.deputy_id, intStartTimestamp: Math.round(sydMs(r.date, sl.start) / 1000), intEndTimestamp: Math.round(sydMs(r.date, sl.end) / 1000),
                  intOpunitId: +sl.deputy_unit || unit.id, intRosterEmployee: +sl.deputy_emp, blnPublish: false, intMealbreakMinute: 0, strComment: note }) });
                sl.deputy_span = span;
              } else await dep('resource/Roster/' + sl.deputy_id, { method: 'POST', body: JSON.stringify({ Comment: note }) });
              sl.deputy_note = note;
              res.push({ name: sl.name, status: timesChanged ? 'times updated in Deputy' : 'job updated in Deputy' });
            } catch (er) { res.push({ name: sl.name, status: 'failed', error: String(er.message || er).slice(0, 200) }); }
          } else { if (!sl.deputy_span) sl.deputy_span = span; res.push({ name: sl.name, status: 'already in Deputy' }); }
          continue;
        }
        if (!sl.start || !sl.end) { res.push({ name: sl.name, status: 'needs a start and finish time' }); continue; }
        const emp = empFor(emps, sl.name, sl.deputy_emp);
        if (!emp) { res.push({ name: sl.name, status: 'not found in Deputy (check the name matches)' }); continue; }
        const st = Math.round(sydMs(r.date, sl.start) / 1000), en = Math.round(sydMs(r.date, sl.end) / 1000);
        try {
          const theirs: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Employee', type: 'eq', data: +emp.Id }, s2: { field: 'StartTime', type: 'ge', data: dayFrom }, s3: { field: 'StartTime', type: 'lt', data: dayTo } }, max: 50 }) });
          const overlap = theirs.filter(x => +x.StartTime < en && +x.EndTime > st);
          const here = overlap.find(x => +x.OperationalUnit === unit.id);
          if (here) { sl.deputy_id = here.Id; sl.deputy_emp = emp.Id; sl.deputy_span = `${sl.start}-${sl.end}`; sl.deputy_unit = unit.id; res.push({ name: sl.name, status: 'already had this shift in Deputy' }); continue; }
          const kept = overlap.filter(x => keepIds[+x.Id]);
          if (kept.length) { res.push({ name: sl.name, status: 'times clash', error: `rostered at ${kept.map(x => SCHOOL(keepIds[+x.Id])).join(', ')} at the same time: change one of the times, then Add to Deputy again` }); continue; }
          const moved = [];
          for (const x of overlap) {   // their usual shift at another school at the same time comes off (not one on another roster: see keepIds)
            await dep('resource/Roster/' + x.Id, { method: 'DELETE' });
            const u = units.find(u => u.id === +x.OperationalUnit); moved.push(u ? SCHOOL(u.school || u.name) : 'another area');
          }
          const force = Array.isArray(body.force) && body.force.includes(sl.name);   // Tate/Mark chose to roster them even though Deputy says they're unavailable
          const shift = await dep('supervise/roster', { method: 'POST', body: JSON.stringify({ ...(force ? { blnForceOverwrite: 1 } : {}), intStartTimestamp: st, intEndTimestamp: en, intOpunitId: unit.id, intRosterEmployee: +emp.Id, blnPublish: false, intMealbreakMinute: 0,
            strComment: `Role: ${sl.job || 'Floor staff'}` }) });
          sl.deputy_id = (shift && (shift.Id || shift.id)) || true; sl.deputy_emp = emp.Id; sl.deputy_note = `Role: ${sl.job || 'Floor staff'}`; sl.deputy_span = `${sl.start}-${sl.end}`; sl.deputy_unit = unit.id;
          res.push({ name: sl.name, status: moved.length ? `moved here from ${moved.join(', ')}` : 'shift made' });
        } catch (er) { res.push({ name: sl.name, status: 'failed', error: String(er.message || er).slice(0, 200) }); }
      }
      const made = res.filter(x => /^shift made|^moved|updated in Deputy/.test(x.status)).length;
      await db.from('cb_day_rosters').update({ slots, ...(made ? { deputy_at: new Date().toISOString() } : {}) }).eq('roster_id', r.roster_id);
      return json({ ok: true, area: unit.name, made, results: res });
    }

    // ---- a staff member's timesheet on a day: read it, or change its times and team member comment.
    //      { name, date, start?, end?, comment?, timesheet_id? } — without start/end/comment it only reads ----
    // ---- Add a finished timesheet (no roster needed). { name, date, start, end, location, area? ('Admin'), comment? } ----
    if (body.action === 'deputy_timesheet_add') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      try {
        const emp = empFor(await depEmps(), String(body.name || '')); if (!emp) return fail('Not found in Deputy: ' + body.name);
        const date = String(body.date || ''), st = Math.round(sydMs(date, String(body.start)) / 1000), en = Math.round(sydMs(date, String(body.end)) / 1000);
        if (!(en > st)) return fail('The finish has to be after the start.');
        const units = (await depUnits()).filter(u => u.school === String(body.location || ''));
        const want = String(body.area || 'Staff').toLowerCase();
        const unit = units.find(u => u.name.toLowerCase() === want) || units.find(u => u.name.toLowerCase().includes(want)) || units.find(u => /staff/i.test(u.name)) || units[0];
        if (!unit) return fail('No Deputy area at ' + body.location);
        const t: any = await dep('resource/Timesheet', { method: 'PUT', body: JSON.stringify({ Employee: +emp.Id, StartTime: st, EndTime: en, OperationalUnit: unit.id, Mealbreak: 0, TotalTime: Math.round((en - st) / 36) / 100, IsInProgress: false, EmployeeComment: String(body.comment || '') || undefined }) });
        return json({ ok: true, id: t && t.Id, employee: emp.DisplayName, area: unit.name, start: sydSec(st).hm, end: sydSec(en).hm, hours: Math.round((en - st) / 36) / 100 });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- delete one timesheet (its clock photos go with it). { timesheet_id } ----
    if (body.action === 'deputy_timesheet_delete') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      const id = +body.timesheet_id; if (!id) return fail('Which timesheet?');
      try { await dep('resource/Timesheet/' + id, { method: 'DELETE' }); return json({ ok: true, deleted: id, via: 'resource' }); }
      catch (er) {
        try { await dep('supervise/timesheet/discard', { method: 'POST', body: JSON.stringify({ intTimesheetId: id }) }); return json({ ok: true, deleted: id, via: 'discard' }); }
        catch (er2) { return fail(String(er.message || er) + ' / ' + String(er2.message || er2)); }
      }
    }

    if (body.action === 'deputy_timesheet') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) return fail('Need a date.');
      try {
        const emp = empFor(await depEmps(), String(body.name || '')); if (!emp) return fail('Not found in Deputy: ' + body.name);
        const from = Math.round(sydMs(body.date, '00:00') / 1000);
        const ts: any[] = await dep('resource/Timesheet/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Employee', type: 'eq', data: +emp.Id }, s2: { field: 'StartTime', type: 'ge', data: from }, s3: { field: 'StartTime', type: 'lt', data: from + 86400 } }, max: 20 }) });
        const view = (t: any) => ({ id: t.Id, roster: t.Roster || null, unit: t.OperationalUnit || null, open: !!t.IsInProgress, start: sydSec(+t.StartTime).hm, end: sydSec(+t.EndTime).hm, hours: t.TotalTime, approved: !!t.TimeApproved, paid: !!t.PayRuleApproved, locked: !!t.IsLocked || !!t.Exported, discarded: !!t.Discarded, comment: t.EmployeeComment || null, supervisor_comment: t.SupervisorComment || null, roster: t.Roster || null });
        if (!body.start && !body.end && body.comment == null && body.roster_id == null && !body.area && !body.approve) return json({ ok: true, employee: emp.DisplayName, timesheets: ts.map(view) });
        if (body.approve && !body.start && !body.end && body.comment == null && body.roster_id == null && !body.area) {   // approve only: { approve: true, timesheet_id? }
          const t = body.timesheet_id ? ts.find(x => +x.Id === +body.timesheet_id) : (ts.length === 1 ? ts[0] : null);
          if (!t) return fail(ts.length ? 'More than one timesheet that day: say which (timesheet_id).' : 'No timesheet that day.');
          if (t.IsInProgress) return fail('That timesheet is still open: clock them out first.');
          await dep('supervise/timesheet/approve', { method: 'POST', body: JSON.stringify({ intTimesheetId: +t.Id }) });
          const chk: any = await dep('resource/Timesheet/' + (+t.Id), { method: 'GET' });
          return json({ ok: true, employee: emp.DisplayName, approved: view(chk || {}) });
        }
        const t = body.timesheet_id ? ts.find(x => +x.Id === +body.timesheet_id) : (ts.length === 1 ? ts[0] : null);
        if (!t) return fail(ts.length ? 'More than one timesheet that day: say which (timesheet_id).' : 'No timesheet that day.');
        if (body.area && body.location && !body.start && !body.end && body.comment == null) {   // 9 Dec 2026: move a timesheet (even an open one) to another school/area only
          const us = (await depUnits()).filter(u => u.school === String(body.location)), w = String(body.area).toLowerCase();
          const u = us.find(u => u.name.toLowerCase() === w) || us.find(u => u.name.toLowerCase().includes(w)); if (!u) return fail(`No "${body.area}" area at ${body.location}`);
          const up = await dep('resource/Timesheet/' + (+t.Id), { method: 'POST', body: JSON.stringify({ OperationalUnit: u.id, ...(body.roster_id != null ? { Roster: +body.roster_id || 0 } : {}) }) });
          return json({ ok: true, employee: emp.DisplayName, before: view(t), after: view(up || {}), area: u.name, school: u.school });
        }
        const st = body.start ? Math.round(sydMs(body.date, body.start) / 1000) : +t.StartTime, en = body.end ? Math.round(sydMs(body.date, body.end) / 1000) : +t.EndTime;
        const brk = +(t.Mealbreak ? 0 : 0), total = Math.round(((en - st) / 3600 - (+t.TotalTimeInv || 0) * 0) * 100) / 100;
        const patch: any = (t.IsInProgress && !body.end) ? { StartTime: st } : { StartTime: st, EndTime: en, TotalTime: total };   // 21 Dec 2026: an open timesheet keeps going when only its start changes
        if (body.comment != null) patch.EmployeeComment = String(body.comment).slice(0, 1000);
        if (body.roster_id != null) patch.Roster = +body.roster_id || 0;   // link to a rostered shift (0 unlinks)
        if (body.restore) patch.Discarded = false;   // bring back a discarded (deleted) timesheet
        if (body.area) { const us = (await depUnits()).filter(u => u.school === String(body.location || '')), w = String(body.area).toLowerCase();
          const u = us.find(u => u.name.toLowerCase() === w) || us.find(u => u.name.toLowerCase().includes(w)); if (!u) return fail(`No "${body.area}" area at ${body.location}`); patch.OperationalUnit = u.id; }
        const up = await dep('resource/Timesheet/' + (+t.Id), { method: 'POST', body: JSON.stringify(patch) });
        return json({ ok: true, employee: emp.DisplayName, before: view(t), after: view(up || {}) });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- clock someone out: ends their open timesheet, then sets the finish time if given. { name, end (HH:MM)?, date? } ----
    if (body.action === 'deputy_clock_out') {
      try {
        const emp = empFor(await depEmps(), String(body.name || '')); if (!emp) return fail('Not found in Deputy: ' + body.name);
        const date = body.date || new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }), from = Math.round(sydMs(date, '00:00') / 1000);
        const ts: any[] = await dep('resource/Timesheet/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Employee', type: 'eq', data: +emp.Id }, s2: { field: 'StartTime', type: 'ge', data: from }, s3: { field: 'StartTime', type: 'lt', data: from + 86400 } }, max: 20 }) });
        const t = body.timesheet_id ? ts.find(x => +x.Id === +body.timesheet_id) : (ts.find(x => x.IsInProgress) || (ts.length === 1 ? ts[0] : null));
        if (!t) return fail('No timesheet that day.');
        let ended: any = null;
        if (t.IsInProgress) ended = await dep('supervise/timesheet/end', { method: 'POST', body: JSON.stringify({ intTimesheetId: +t.Id, intMealbreakMinute: 0 }) });
        let after: any = ended || t;
        if (body.end || body.note) { const en = body.end ? Math.round(sydMs(date, body.end) / 1000) : null;   // note: the team member note on the timesheet
          after = await dep('resource/Timesheet/' + (+t.Id), { method: 'POST', body: JSON.stringify({ ...(en ? { EndTime: en, TotalTime: Math.round((en - +t.StartTime) / 36) / 100 } : {}), ...(body.note ? { EmployeeComment: String(body.note).slice(0, 2000) } : {}) }) }); }
        const chk: any = await dep('resource/Timesheet/' + (+t.Id), { method: 'GET' });
        return json({ ok: true, employee: emp.DisplayName, timesheet: t.Id, was_open: !!t.IsInProgress, open_now: !!(chk && chk.IsInProgress), start: sydSec(+chk.StartTime).hm, end: sydSec(+chk.EndTime).hm, hours: chk.TotalTime, note: chk.EmployeeComment || null });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- clock someone in to today's rostered shift, from a given time. { name, start (HH:MM), date? } ----
    if (body.action === 'deputy_clock_in') {
      try {
        const emp = empFor(await depEmps(), String(body.name || '')); if (!emp) return fail('Not found in Deputy: ' + body.name);
        const date = body.date || new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }), from = Math.round(sydMs(date, '00:00') / 1000);
        const ros: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Employee', type: 'eq', data: +emp.Id }, s2: { field: 'StartTime', type: 'ge', data: from }, s3: { field: 'StartTime', type: 'lt', data: from + 86400 } }, max: 10 }) });
        // a school (and area, e.g. Admin) clocks them in there without a roster; otherwise today's rostered shift
        let unitId: number | null = null;
        if (body.location) {
          const units = (await depUnits()).filter(u => u.school === String(body.location)), want = String(body.area || 'Staff').toLowerCase();
          const u = units.find(u => u.name.toLowerCase() === want) || units.find(u => u.name.toLowerCase().includes(want)) || units.find(u => /staff/i.test(u.name)) || units[0];
          if (!u) return fail('No Deputy area at ' + body.location);
          unitId = u.id;
        }
        const ro = unitId ? null : ros.sort((a, b) => +a.StartTime - +b.StartTime)[0];
        if (!unitId && !ro) return fail('No rostered shift today. Say which school (and area) to clock them in at.');
        const started = await dep('supervise/timesheet/start', { method: 'POST', body: JSON.stringify({ intEmployeeId: +emp.Id, intOpunitId: unitId || +ro.OperationalUnit, ...(ro ? { intRosterId: +ro.Id } : {}) }) });
        const tsId = started && (started.Id || started.id);
        let after: any = started;
        if (tsId && body.start) after = await dep('resource/Timesheet/' + (+tsId), { method: 'POST', body: JSON.stringify({ StartTime: Math.round(sydMs(date, body.start) / 1000) }) });
        return json({ ok: true, employee: emp.DisplayName, timesheet: tsId, roster: ro ? { id: ro.Id, start: sydSec(+ro.StartTime).hm, end: sydSec(+ro.EndTime).hm } : null, start: after && after.StartTime ? sydSec(+after.StartTime).hm : null });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- publish or unpublish Deputy shifts. { ids: [...], publish: true|false } ----
    // Calls tab: each family's latest GHL messages and a link to the conversation. { phones: [...] } → { threads: { [phone]: { url, msgs: [{ dir, body, at }] } } }
    if (body.action === 'ghl_threads') {
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up.', 409);
      const loc = env.GHL_LOCATION_ID, phones = [...new Set((Array.isArray(body.phones) ? body.phones : []).map(String).filter(Boolean))].slice(0, 60), out = {};
      const one = async ph => {
        try {
          const e164 = phoneE164(ph); if (!e164) return;
          const c = await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(loc)}&number=${encodeURIComponent(e164)}`, { method: 'GET' });
          const cid = c && c.contact && c.contact.id; if (!cid) { out[ph] = { msgs: [], none: true }; return; }
          const cs = await ghl(`/conversations/search?locationId=${encodeURIComponent(loc)}&contactId=${encodeURIComponent(cid)}`, { method: 'GET' }, '2021-04-15');
          const conv = ((cs && cs.conversations) || [])[0];
          const base = `https://app.gohighlevel.com/v2/location/${loc}`;
          if (!conv) { out[ph] = { url: `${base}/contacts/detail/${cid}`, msgs: [] }; return; }
          const mr = await ghl(`/conversations/${conv.id}/messages?limit=6`, { method: 'GET' }, '2021-04-15');
          const arr = (mr && mr.messages && (Array.isArray(mr.messages) ? mr.messages : mr.messages.messages)) || [];
          out[ph] = { url: `${base}/conversations/conversations/${conv.id}`, msgs: arr.filter(m => m && (m.body || m.message)).slice(0, 6).map(m => ({ dir: m.direction === 'inbound' ? 'in' : 'out', body: String(m.body || m.message || '').slice(0, 400), at: m.dateAdded || null, type: m.messageType || m.type || null })) };
        } catch (er) { out[ph] = { msgs: [], error: String(er.message || er).slice(0, 150) }; }
      };
      for (let i = 0; i < phones.length; i += 6) await Promise.all(phones.slice(i, i + 6).map(one));
      return json({ ok: true, threads: out });
    }

    if (body.action === 'deputy_publish') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean).slice(0, 200), pub = !!body.publish, out = [];
      for (const id of ids) {
        try { const r: any = await dep('resource/Roster/' + id, { method: 'POST', body: JSON.stringify({ Published: pub }) }); out.push({ id, ok: true, published: !!(r && r.Published) }); }
        catch (er) { out.push({ id, ok: false, error: String(er.message || er).slice(0, 200) }); }
      }
      return json({ ok: true, shifts: out });
    }

    // ---- read-only: every Deputy shift on a day, by school. { date, location? } ----
    // ---- 29 Dec 2026 (Tate): one person's shifts and timesheets between two dates, for an export. { name, from, to } (YYYY-MM-DD, to inclusive) ----
    if (body.action === 'deputy_emp_shifts') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(body.to || '')) return fail('Need from and to dates.');
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      try {
        const units = await depUnits(), emp = empFor(await depEmps(), String(body.name || '')); if (!emp) return fail('Not found in Deputy: ' + body.name);
        const lo = Math.round(sydMs(body.from, '00:00') / 1000), hi = Math.round(sydMs(body.to, '00:00') / 1000) + 86400;
        const q = (res: string) => dep(`resource/${res}/QUERY`, { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Employee', type: 'eq', data: +emp.Id }, s2: { field: 'StartTime', type: 'ge', data: lo }, s3: { field: 'StartTime', type: 'lt', data: hi } }, max: 500 }) });
        const [rs, ts]: any[] = await Promise.all([q('Roster'), q('Timesheet')]);
        const unit = (id: any) => units.find(u => u.id === +id) || {} as any;
        const shifts = (rs || []).map((x: any) => ({ id: x.Id, date: sydSec(+x.StartTime).date, school: unit(x.OperationalUnit).school || null, area: unit(x.OperationalUnit).name || null, start: sydSec(+x.StartTime).hm, end: sydSec(+x.EndTime).hm, hours: Math.round((+x.EndTime - +x.StartTime - (+x.Mealbreak ? 0 : 0)) / 36) / 100, note: x.Comment || null, published: !!x.Published }));
        const timesheets = (ts || []).filter((t: any) => !t.Discarded).map((t: any) => ({ id: t.Id, roster: t.Roster || null, date: sydSec(+t.StartTime).date, school: unit(t.OperationalUnit).school || null, area: unit(t.OperationalUnit).name || null, start: sydSec(+t.StartTime).hm, end: t.IsInProgress ? null : sydSec(+t.EndTime).hm, hours: t.TotalTime, approved: !!t.TimeApproved, comment: t.EmployeeComment || null }));
        const by = (a: any, b: any) => String(a.date).localeCompare(String(b.date)) || String(a.start).localeCompare(String(b.start));
        return json({ ok: true, employee: emp.DisplayName, shifts: shifts.sort(by), timesheets: timesheets.sort(by) });
      } catch (er) { return fail(String(er.message || er)); }
    }

    if (body.action === 'deputy_day') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) return fail('Need a date.');
      try {
        const units = await depUnits(), emps = await depEmps(), from = Math.round(sydMs(body.date, '00:00') / 1000);
        const shifts: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'StartTime', type: 'ge', data: from }, s2: { field: 'StartTime', type: 'lt', data: from + 86400 } }, max: 500 }) });
        const rows = shifts.map(x => { const u = units.find(u => u.id === +x.OperationalUnit) || {} as any, e = emps.find(e => +e.Id === +x.Employee) || {} as any;
          return { id: x.Id, name: e.DisplayName || (x.Employee ? 'Employee ' + x.Employee : 'Open shift'), school: u.school || null, area: u.name || null, start: sydSec(+x.StartTime).hm, end: sydSec(+x.EndTime).hm, note: x.Comment || null, published: !!x.Published }; })
          .filter(r => !body.location || r.school === body.location).sort((a, b) => String(a.school).localeCompare(String(b.school)) || a.start.localeCompare(b.start));
        return json({ ok: true, shifts: rows });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- Service awards: text the admin rostered (Matside) at the class's location to bring the award (from Marrickville).
    // Runs from the database each hour. For each booked presentation at a location other than Marrickville, on the class day
    // or the day before, find who's in an Admin area there that day in Matside (the shift covering the class first)
    // and text them once. { dry_run?, token? } ----
    if (body.action === 'award_admin_texts') {
      const today = new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10), tomorrow = new Date(Date.now() + 35 * 3600e3).toISOString().slice(0, 10);
      let q = db.from('lsa_presentations').select('*').eq('status', 'booked').is('admin_texted_at', null).in('class_date', [today, tomorrow]);
      if (body.token) q = db.from('lsa_presentations').select('*').eq('token', String(body.token));
      const { data: due } = await q;
      const todo = (due || []).filter((r: any) => (r.location || r.school) && (r.location || r.school) !== 'Marrickville');
      if (!todo.length) return json({ ok: true, due: 0 });
      const AWARD_USUAL: Record<string, string[]> = { West: ['bianca'], Auburn: ['bianca'], Concord: ['maddie', 'madeleine', 'madison'], Sylvania: ['phu', 'fu'] };   // who normally does admin there (Sydenham changes: roster only)
      const ADMIN = /admin|front desk|check.?in|reception/i, mins = (t: string) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
      // Roster from Matside (published shifts); phones from Matside's private member details
      const { data: locs } = await db.from('rs_locations').select('id, name').eq('archived', false);
      const out: any[] = [], dayShifts: Record<string, any[]> = {};
      const sydHM = (iso: string) => sydSec(Math.floor(Date.parse(iso) / 1000)).hm;
      for (const r of todo) {
        const loc = r.location || r.school, d = String(r.class_date), at = String(r.class_time).slice(0, 5);
        if (!dayShifts[d]) {
          const from = new Date(sydMs(d, '00:00')).toISOString(), to = new Date(sydMs(d, '00:00') + 864e5).toISOString();
          const { data: sh } = await db.from('rs_shifts').select('location_id, member_id, start_at, end_at, notes, rs_areas(name), rs_members(display_name, status)')
            .gte('start_at', from).lt('start_at', to).not('published_at', 'is', null).not('member_id', 'is', null);
          dayShifts[d] = sh || [];
        }
        const locIds = (locs || []).filter((l: any) => String(l.name).toLowerCase() === SCHOOL(loc).toLowerCase()).map((l: any) => l.id);
        // who's on at that location that day: the Admin area first, then the usual person, then the Senior Instructor
        const on = dayShifts[d].filter((x: any) => locIds.includes(x.location_id) && x.rs_members && x.rs_members.status !== 'archived')
          .map((x: any) => ({ member_id: x.member_id, name: String(x.rs_members.display_name || ''), area: String((x.rs_areas && x.rs_areas.name) || '') + ' ' + String(x.notes || ''), st: mins(sydHM(x.start_at)), en: mins(sydHM(x.end_at)) }));
        const usual = AWARD_USUAL[loc], isUsual = (n: string) => !!usual && usual.includes(norm(n).split(' ')[0]);
        const cm = mins(at), best = (xs: any[]) => xs.find(a => a.st <= cm && a.en >= cm) || xs.sort((a, b) => Math.abs(a.st - cm) - Math.abs(b.st - cm))[0];
        let pick = best(on.filter(a => ADMIN.test(a.area))) || best(on.filter(a => isUsual(a.name))) || best(on.filter(a => /senior/i.test(a.area)));
        if (!pick && !on.length && usual) {   // roster not out yet: the usual person
          const { data: ms } = await db.from('rs_members').select('id, display_name').neq('status', 'archived');
          const u1 = (ms || []).filter((m: any) => isUsual(m.display_name)); if (u1.length === 1) pick = { member_id: u1[0].id, name: u1[0].display_name, st: 0, en: 0 };
        }
        const who = String(r.person_name || 'A student'), place = SCHOOL(loc);
        const day = new Date(d + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
        if (!pick) { out.push({ token: r.token, location: place, date: d, sent: false, why: on.length ? 'nobody in Admin or Senior Instructor there that day' : 'no roster there that day yet' }); continue; }
        const { data: pv } = await db.from('rs_member_private').select('phone').eq('member_id', pick.member_id).maybeSingle();
        const mob = pv && pv.phone || null, first = String(pick.name || '').split(' ')[0];
        const text = `Hi ${first}, ${who} is receiving their ${r.years}-year service award at the ${t12(at)} ${r.class_name} at ${place} on ${day}. Please bring their award from Marrickville. Thanks!`;
        const item: any = { token: r.token, to: pick.name, location: place, date: d, text };
        if (!mob) { out.push({ ...item, sent: false, why: 'no mobile in Matside' }); continue; }
        if (body.dry_run) { out.push({ ...item, sent: false, dry_run: true }); continue; }
        try {
          const phone = phoneE164(String(mob)); const cid = await contactFor({ full_name: pick.name, guardian_name: null, email: null }, phone);
          if (!cid) throw new Error('could not find or add them in GoHighLevel');
          await sendSms(cid, text);
          await db.from('lsa_presentations').update({ admin_texted_at: new Date().toISOString(), admin_texted_to: pick.name }).eq('token', r.token);
          out.push({ ...item, sent: true });
        } catch (er) { out.push({ ...item, sent: false, why: String(er && er.message || er) }); }
      }
      return json({ ok: true, due: todo.length, results: out });
    }

    // ---- Class check-in: a student was turned away (over their limit). Push-notify the admin on shift at that school.
    // Who: Deputy shifts right now at the school whose area or note says admin / front desk / check-in; if Deputy has none,
    // whoever usually does admin there at this time (from the last 8 weeks of toolkit rosters). { location, student, classes:[...], why, copy_me? }
    if (body.action === 'checkin_alert') {
      const loc = String(body.location || ''), stud = String(body.student || 'A student').slice(0, 80);
      const classes = (Array.isArray(body.classes) ? body.classes : []).map(x => String(x).slice(0, 60)).slice(0, 6), why = String(body.why || '').slice(0, 140);
      if (!['Marrickville', 'Sydenham', 'Concord', 'Sylvania', 'West'].includes(loc)) return fail('Which school?');
      const nowP = sydSec(Math.floor(Date.now() / 1000)), today = new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10), hm = nowP.hm;
      const ADMIN = /admin|front desk|check.?in|reception/i, mins = (t: string) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); }, nowM = mins(hm);
      let who: any[] = [];
      try {
        const units = await depUnits(), emps = await depEmps(), from = Math.round(sydMs(today, '00:00') / 1000);
        const shifts: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'StartTime', type: 'ge', data: from }, s2: { field: 'StartTime', type: 'lt', data: from + 86400 } }, max: 500 }) });
        for (const x of shifts) {
          const u = units.find(u => u.id === +x.OperationalUnit) || {} as any; if (u.school !== loc) continue;
          const st = mins(sydSec(+x.StartTime).hm), en = mins(sydSec(+x.EndTime).hm);
          if (nowM < st - 15 || nowM > en || !ADMIN.test((u.name || '') + ' ' + (x.Comment || ''))) continue;
          const e = emps.find(e => +e.Id === +x.Employee); if (e) who.push({ deputy_emp: +e.Id, name: e.DisplayName, source: 'Deputy' });
        }
      } catch (_) { /* Deputy unreachable: fall back to the usual admin below */ }
      if (!who.length) {
        const wd = new Date(today + 'T12:00:00Z').getUTCDay(), since = new Date(Date.now() - 56 * 864e5).toISOString().slice(0, 10);
        const { data: rs } = await db.from('cb_day_rosters').select('date, slots').eq('location', loc).gte('date', since).lt('date', today);
        const tally: Record<string, any> = {};
        for (const r of (rs || [])) { if (new Date(r.date + 'T12:00:00Z').getUTCDay() !== wd) continue;
          for (const sl of (r.slots || [])) { if (!ADMIN.test(String(sl.job || '') + ' ' + String(sl.deputy_note || ''))) continue; if (nowM < mins(sl.start) - 15 || nowM > mins(sl.end)) continue;
            const k = sl.staff_id || sl.name; (tally[k] = tally[k] || { staff_id: sl.staff_id, name: sl.name, n: 0 }).n++; } }
        const best = Object.values(tally).sort((a: any, b: any) => b.n - a.n)[0];
        if (best) who = [{ staff_id: best.staff_id, name: best.name, source: 'usually on' }];
      }
      // their logins (personal email, or the hub login made from their mobile) -> phones with notifications on
      const sIds = who.map(w => w.staff_id).filter(Boolean), dIds = who.map(w => w.deputy_emp).filter(Boolean);
      const { data: st1 } = sIds.length ? await db.from('cb_staff').select('staff_id, name, email, hub_mobile9, deputy_emp').in('staff_id', sIds) : { data: [] };
      const { data: st2 } = dIds.length ? await db.from('cb_staff').select('staff_id, name, email, hub_mobile9, deputy_emp').in('deputy_emp', dIds) : { data: [] };
      const emails = new Set<string>();
      for (const x of [...(st1 || []), ...(st2 || [])]) { if (x.email) emails.add(String(x.email).toLowerCase()); if (x.hub_mobile9) emails.add(`hub-${x.hub_mobile9}@staff.amatoolkit.local`); }
      if (body.copy_me && me) emails.add(String(me).toLowerCase());
      const title = `Sign-in problem at ${loc === 'West' ? 'Auburn' : loc}`;
      const msg = `${stud} couldn't sign in${classes.length ? ' to ' + classes.join(', ') : ''}.${why ? ' ' + why + '.' : ''} They've been sent to the front desk.`;
      let sent: any = null;
      if (emails.size) {
        const { data: pc } = await db.from('push_config').select('hook_secret').eq('id', 1).maybeSingle();
        try { const r = await fetch(env.SUPABASE_URL + '/functions/v1/notify', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hook-secret': pc?.hook_secret || '' }, body: JSON.stringify({ kind: 'checkin_fail', job: { emails: [...emails], title, body: msg, url: SITE + 'checkin/' } }) }); sent = await r.json(); }
        catch (er) { sent = { error: String(er && er.message || er) }; }
      }
      return json({ ok: true, who: who.map(w => ({ name: w.name, source: w.source })), logins: emails.size, sent, title, body: msg });
    }

    // ---- one-off Deputy shift for a staff member (not tied to a roster). { name, date, start, end, location?, note? } ----
    if (body.action === 'deputy_shift') {
      if (body.delete_id) {   // { delete_id }: take a shift off Deputy
        try { await dep('resource/Roster/' + (+body.delete_id), { method: 'DELETE' }); return json({ ok: true, deleted: +body.delete_id }); }
        catch (er) { return fail(String(er.message || er)); }
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !/^\d{1,2}:\d{2}$/.test(body.start || '') || !/^\d{1,2}:\d{2}$/.test(body.end || '')) return fail('Need a date, start and end.');
      try {
        const units = await depUnits(), emps = await depEmps();
        const loc = body.location || 'Marrickville', atLoc = units.filter(u => u.school === loc), wantA = String(body.area || '').toLowerCase().trim();   // area: e.g. Admin (default Staff)
        const unit = (wantA && (atLoc.find(u => u.name.toLowerCase().trim() === wantA) || atLoc.find(u => u.name.toLowerCase().includes(wantA)))) || atLoc.find(u => /^staff$/i.test(String(u.name).trim())) || atLoc.find(u => /staff/i.test(u.name)) || atLoc[0];
        if (wantA && !unit.name.toLowerCase().includes(wantA)) return fail(`No "${body.area}" area at ${loc}`);
        if (!unit) return fail('No Deputy area for ' + loc);
        const emp = empFor(emps, String(body.name || ''));
        if (!emp) return fail('Not found in Deputy: ' + body.name);
        const shift = await dep('supervise/roster', { method: 'POST', body: JSON.stringify({ intStartTimestamp: Math.round(sydMs(body.date, body.start) / 1000), intEndTimestamp: Math.round(sydMs(body.date, body.end) / 1000),
          intOpunitId: unit.id, intRosterEmployee: +emp.Id, blnPublish: true, intMealbreakMinute: 0, strComment: String(body.note || '').slice(0, 500), ...(body.update_id ? { intRosterId: +body.update_id } : {}), ...(body.force ? { blnForceOverwrite: 1 } : {}) }) });   // force: save even if Deputy says they're unavailable   // update_id: change that shift instead of making a new one
        return json({ ok: true, id: shift && (shift.Id || shift.id), employee: emp.DisplayName, area: unit.name });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- someone taken off a day roster: delete their shift in Deputy and take them off the roster. { date, location, deputy_id } ----
    if (body.action === 'roster_deputy_remove') {
      const r = await loadRoster();
      if (!r) return fail('No roster for that day.', 404);
      const id = +body.deputy_id, sl = (r.slots || []).find((x: any) => +x.deputy_id === id);
      if (!id || !sl) return fail('That shift is not on this roster.', 404);
      try { await dep('resource/Roster/' + id, { method: 'DELETE' }); }
      catch (er) { if (!/404/.test(String(er.message || er))) return fail(String(er.message || er)); }   // already gone in Deputy is fine
      const slots = (r.slots || []).filter((x: any) => +x.deputy_id !== id);
      await db.from('cb_day_rosters').update({ slots, updated_at: new Date().toISOString(), updated_by: me }).eq('roster_id', r.roster_id);
      return json({ ok: true, removed: sl.name });
    }

    // ---- read the last 4 weeks of Deputy shifts and record who normally works where and when (seen at least twice).
    //      Staff are matched to Deputy employees by name; Deputy staff not in our list are added. ----
    if (body.action === 'deputy_usual') {
      let units: any[] = [], emps: any[] = [], shifts: any[] = [];
      const weeks = Math.min(8, Math.max(2, +body.weeks || 4)), now = Math.round(Date.now() / 1000);
      try {
        units = await depUnits(); emps = await depEmps();
        shifts = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'StartTime', type: 'ge', data: now - weeks * 7 * 86400 }, s2: { field: 'StartTime', type: 'lt', data: now } }, max: 2000 }) });
      } catch (er) { return fail(String(er.message || er)); }
      const unitSchool = Object.fromEntries(units.map(u => [u.id, u.school]));
      const { data: staff } = await db.from('cb_staff').select('staff_id, name, deputy_emp, mobile, email, usual_off');
      const byEmp: Record<string, any> = {};
      for (const e of emps) {   // link each Deputy employee to our staff list
        const s = (staff || []).find(s => +s.deputy_emp === +e.Id) || (staff || []).find(s => !s.deputy_emp && empFor([e], s.name));
        const c = e.ContactObject || {}, mob = c.Phone1 || c.Phone2 || c.Mobile || null, em = c.Email1 || c.Email || null;
        if (s) {
          if (+s.deputy_emp !== +e.Id || (!s.mobile && mob) || (!s.email && em)) await db.from('cb_staff').update({ deputy_emp: +e.Id, mobile: s.mobile || mob, email: s.email || em }).eq('staff_id', s.staff_id);
          byEmp[e.Id] = s.staff_id;
        } else {
          const { data: ins } = await db.from('cb_staff').insert({ name: e.DisplayName || `${e.FirstName || ''} ${e.LastName || ''}`.trim(), deputy_emp: +e.Id, mobile: mob, email: em }).select('staff_id').maybeSingle();
          if (ins) byEmp[e.Id] = ins.staff_id;
        }
      }
      const seen: Record<string, any> = {};
      for (const x of shifts) {
        const sid = byEmp[x.Employee], loc = unitSchool[x.OperationalUnit];
        if (!sid || !loc || !x.StartTime || !x.EndTime) continue;
        const a = sydSec(+x.StartTime), b = sydSec(+x.EndTime);
        const k = [sid, a.wd, loc, a.hm, b.hm].join('|');
        (seen[k] = seen[k] || { staff_id: sid, weekday: a.wd, location: loc, start_t: a.hm, end_t: b.hm, seen: 0 }).seen++;
      }
      const offBy: Record<string, number[]> = Object.fromEntries((staff || []).map((s: any) => [s.staff_id, s.usual_off || []]));   // days they no longer usually work
      const rows = Object.values(seen).filter((x: any) => x.seen >= 2 && !(offBy[x.staff_id] || []).includes(x.weekday));
      const ids = [...new Set(Object.values(byEmp))];
      if (ids.length) await db.from('cb_staff_usual').delete().eq('source', 'deputy').in('staff_id', ids);
      if (rows.length) await db.from('cb_staff_usual').upsert(rows.map((x: any) => ({ ...x, source: 'deputy', updated_at: new Date().toISOString() })), { onConflict: 'staff_id,weekday,location,start_t' });
      return json({ ok: true, employees: emps.length, shifts: shifts.length, usual: rows.length, unmatched_areas: units.filter(u => !u.school).map(u => u.name + (u.company ? ' (' + u.company + ')' : '')) });
    }

    // ---- each person's base hourly rate from their Deputy employment agreement (Tate and Mark) ----
    // Deputy pays AMA staff by award rules (no flat rate on the agreement), so a person's hourly rate is worked out
    // from what Deputy costed their own shifts over the last 8 weeks (cost ÷ hours, penalty rates included)
    const payRates = async () => {
      const now = Math.round(Date.now() / 1000), out: Record<number, any> = {}, sums: Record<number, any> = {};
      const shifts: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'StartTime', type: 'ge', data: now - 56 * 86400 }, s2: { field: 'StartTime', type: 'lt', data: now } }, max: 3000 }) });
      for (const x of shifts) { const e = +x.Employee, c = +x.Cost || 0, h = +x.TotalTime || 0; if (!e || !c || !h) continue; const t = sums[e] = sums[e] || { c: 0, h: 0, n: 0 }; t.c += c; t.h += h; t.n++; }
      for (const e in sums) out[+e] = { rate: Math.round(sums[e].c / sums[e].h * 100) / 100, shifts: sums[e].n, hours: Math.round(sums[e].h * 10) / 10 };
      return { byEmp: out, sample_keys: shifts[0] ? Object.keys(shifts[0]).slice(0, 60) : [], costed: Object.keys(sums).length, total: shifts.length };
    };
    if (body.action === 'pay_rates') {
      let pr: any;
      try { pr = await payRates(); } catch (er) { return fail(String(er.message || er)); }
      const { data: staff } = await db.from('cb_staff').select('name, deputy_emp, active').not('deputy_emp', 'is', null);
      const rows = (staff || []).map(s => ({ name: s.name, active: s.active, ...(pr.byEmp[+s.deputy_emp] || { rate: null }) })).sort((a, b) => a.name.localeCompare(b.name));
      return json({ ok: true, rates: rows, keys: body.debug ? pr.sample_keys : undefined, costed: pr.costed, shifts: pr.total });
    }

    // ---- wages for rostered shifts, from Deputy's own cost for each shift we put there (Tate and Mark). { from, to } ----
    if (body.action === 'roster_costs') {
      const from = String(body.from || ''), to = String(body.to || '');
      const { data: rs } = await db.from('cb_day_rosters').select('date, location, slots, status').gte('date', from).lte('date', to);
      const { data: gd } = await db.from('cb_days').select('day_id, grading_date, location, start_time, belts, min_age, max_age, programme, makeup, bb, closed').gte('grading_date', from).lte('grading_date', to);
      const ids = (rs || []).flatMap(r => (r.slots || []).map((x: any) => +x.deputy_id).filter((n: number) => n > 0));
      const cost: Record<number, any> = {};
      let rates: Record<number, any> = {}, rateErr = null;
      try {
        for (let i = 0; i < ids.length; i += 100) {
          const got: any[] = await dep('resource/Roster/QUERY', { method: 'POST', body: JSON.stringify({ search: { s1: { field: 'Id', type: 'in', data: ids.slice(i, i + 100) } }, max: 100 }) });
          for (const x of got) cost[+x.Id] = { cost: +x.Cost || 0, hours: +x.TotalTime || 0 };
        }
        rates = (await payRates()).byEmp;
      } catch (er) { rateErr = String(er.message || er); }
      const { data: staff } = await db.from('cb_staff').select('staff_id, deputy_emp');
      const empOf = (x: any) => x.deputy_emp || ((staff || []).find(s => s.staff_id === x.staff_id) || {} as any).deputy_emp;
      const mins = (t: string) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
      const lines = [];
      for (const r of (rs || [])) for (const x of (r.slots || [])) {
        if (!x.name) continue;
        const c = cost[+x.deputy_id], rate = (rates[+empOf(x)] || {}).rate || null;
        const a = mins(x.start), b = mins(x.end), hrs = c && c.hours ? c.hours : (a != null && b != null ? (b - a) / 60 : 0);
        const est = c && c.cost ? c.cost : (rate ? rate * hrs : null);
        lines.push({ date: r.date, location: r.location, status: r.status, name: x.name, job: x.job || null, start: x.start, end: x.end, hours: Math.round(hrs * 100) / 100,
          rate, cost: est == null ? null : Math.round(est * 100) / 100, from_deputy: !!(c && c.cost) });
      }
      // each grading: the cost of the staff on for it (their rate x the grading's length), so a grading's staff cost can be compared
      const gradings = (gd || []).filter(g => !g.makeup && !g.bb && !g.closed).map(g => {
        const same = (gd || []).filter(o => o.grading_date === g.grading_date && o.location === g.location && !o.makeup && !o.bb && o.start_time).sort((p, q) => String(p.start_time).localeCompare(String(q.start_time)));
        const st = mins(String(g.start_time || '')), nx = same.find(o => mins(String(o.start_time)) > (st ?? -1)), en = nx ? mins(String(nx.start_time)) : (st != null ? st + 90 : null);
        const r = (rs || []).find(r => r.date === g.grading_date && r.location === g.location);
        const on = r ? (r.slots || []).filter((x: any) => x.name && st != null && mins(x.start) != null && mins(x.start)! <= st && mins(x.end)! >= (en ?? st)) : [];
        const hrs = st != null && en != null ? (en - st) / 60 : 0;
        const c = on.reduce((t: number, x: any) => { const rt = (rates[+empOf(x)] || {}).rate; return t + (rt ? rt * hrs : 0); }, 0);
        return { date: g.grading_date, location: g.location, start: String(g.start_time || '').slice(0, 5), belts: g.belts, min_age: g.min_age, max_age: g.max_age, programme: g.programme,
          staff: on.length, hours: Math.round(hrs * 100) / 100, cost: Math.round(c * 100) / 100, unpriced: on.filter((x: any) => !(rates[+empOf(x)] || {}).rate).length };
      });
      return json({ ok: true, lines, gradings, rate_error: rateErr,
        total: Math.round(lines.reduce((t, l) => t + (l.cost || 0), 0) * 100) / 100, hours: Math.round(lines.reduce((t, l) => t + l.hours, 0) * 100) / 100, unpriced: lines.filter(l => l.cost == null).length });
    }

    // ---- text staff their own availability link. { staff_ids?: [] } (default: every active staff member with a mobile) ----
    if (body.action === 'avail_send') {
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      let q = db.from('cb_staff').select('staff_id, name, mobile, email, token').eq('active', true);
      if (Array.isArray(body.staff_ids) && body.staff_ids.length) q = q.in('staff_id', body.staff_ids.map(String));
      const { data: list } = await q;
      const res = [];
      for (const s of (list || [])) {
        const phone = phoneE164(s.mobile);
        if (!phone) { res.push({ name: s.name, status: 'no mobile' }); continue; }
        // one SMS (under 160 characters with a normal first name)
        const text = `Hi ${first(s.name) || 'there'}, when are you free for our upcoming gradings? Not a guaranteed shift, just helps us roster: https://app.train-ama.com/a/${s.token} - AMA`;
        try {
          const cid = await contactFor({ guardian_name: s.name, full_name: s.name, email: s.email || null }, phone);
          if (!cid) throw new Error('could not find or add them in GoHighLevel');
          await sendSms(cid, text); await db.from('cb_staff').update({ avail_sent_at: new Date().toISOString() }).eq('staff_id', s.staff_id);
          res.push({ name: s.name, status: 'sent' });
        } catch (er) { res.push({ name: s.name, status: 'failed', error: String(er.message || er).slice(0, 200) }); }
      }
      return json({ ok: true, sent: res.filter(x => x.status === 'sent').length, results: res });
    }

    // ---- a roster was sent for approval: text Tate and Mark (cb_roster_settings.review_staff). From the database trigger. { date, location } ----
    if (body.action === 'roster_review_notify') {
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up.', 409);
      const { data: r } = await db.from('cb_day_rosters').select('date, location, slots, submitted_by, status').eq('date', String(body.date || '')).eq('location', String(body.location || '')).maybeSingle();
      if (!r || r.status !== 'submitted') return json({ ok: true, skipped: 'not waiting for approval' });
      const { data: rs } = await db.from('cb_roster_settings').select('review_staff').eq('id', 1).maybeSingle();
      const ids = (rs?.review_staff || []).map(String); if (!ids.length) return json({ ok: true, skipped: 'no one to text' });
      const { data: who } = await db.from('cb_staff').select('name, mobile, email').in('staff_id', ids);
      const by = r.submitted_by ? (await db.from('cb_staff').select('name').eq('email', r.submitted_by).maybeSingle()).data?.name || r.submitted_by.split('@')[0] : 'someone';
      const n = (r.slots || []).filter((x: any) => (x.name || '').trim()).length;
      const day = new Date(r.date + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Australia/Sydney' });
      const text = `Roster to review: ${SCHOOL(r.location)} ${day} (${n} staff), sent by ${first(by) || by}. app.train-ama.com/admin/#rosters - AMA`;
      const res = [];
      for (const s of (who || [])) {
        const phone = phoneE164(s.mobile); if (!phone) { res.push({ name: s.name, status: 'no mobile' }); continue; }
        try { const cid = await contactFor({ guardian_name: s.name, full_name: s.name, email: s.email || null }, phone); if (!cid) throw new Error('no contact'); await sendSms(cid, text); res.push({ name: s.name, status: 'sent' }); }
        catch (er) { res.push({ name: s.name, status: 'failed', error: String(er.message || er).slice(0, 200) }); }
      }
      return json({ ok: true, results: res });
    }

    // ---- one text to one number (Tate and Mark, or scheduled). { phone, text, name? } ----
    if (body.action === 'sms_one') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up.', 409);
      const phone = phoneE164(String(body.phone || '')), text = String(body.text || '').trim().slice(0, 640);
      if (!phone || !text) return fail('Need a mobile number and the text.');
      try { const cid = await contactFor({ guardian_name: body.name || null, full_name: body.name || null, email: null }, phone); if (!cid) throw new Error('could not find or add them in GoHighLevel'); await sendSms(cid, text); return json({ ok: true, to: phone }); }
      catch (er) { return fail(String(er.message || er)); }
    }

    // One SMS to an existing GoHighLevel contact by id (Tate/Mark, or the database). { contact_id, text }
    if (body.action === 'sms_contact') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up.', 409);
      const cid = String(body.contact_id || '').trim(), text = String(body.text || '').trim().slice(0, 640);
      if (!/^[A-Za-z0-9]{10,40}$/.test(cid) || !text) return fail('Need a contact and the text.');
      try { await sendSms(cid, text); return json({ ok: true, contact_id: cid }); }
      catch (er) { return fail(String(er.message || er)); }
    }

    // One email through GoHighLevel (Tate/Mark, or the database for a send they asked for). { email, name?, phone?, subject, text }
    if (body.action === 'email_one') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Email is not set up.', 409);
      const email = String(body.email || '').trim(), subject = String(body.subject || '').trim().slice(0, 200), text = String(body.text || '').trim().slice(0, 5000);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !subject || !text) return fail('Need an email address, a subject and the message.');
      const esc3 = (x: string) => x.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' } as any)[c]);
      const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1c1c1c">${text.split(/\n{2,}/).map(pp => `<p>${esc3(pp).replace(/\n/g, '<br>')}</p>`).join('')}</div>`;
      try { const cid = await contactFor({ guardian_name: body.name || null, full_name: body.name || null, email }, body.phone ? phoneE164(String(body.phone)) : null); if (!cid) throw new Error('could not find or add them in GoHighLevel'); await sendEmailTo(cid, { subject, html, text }); return json({ ok: true, to: email }); }
      catch (er) { return fail(String(er.message || er)); }
    }

    // Look up a GoHighLevel contact by mobile and email, and (with set) add the missing email or mobile to it
    if (body.action === 'ghl_contact_set') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      const phone = phoneE164(String(body.phone || '')), email = String(body.email || '').trim() || null;
      const find = async (k, v) => v ? ((await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}&${k}=${encodeURIComponent(v)}`, { method: 'GET' })).contact || null) : null;
      try {
        const byPhone = await find('number', phone), byEmail = await find('email', email);
        const brief = c => c && { id: c.id, name: [c.firstName, c.lastName].filter(Boolean).join(' '), phone: c.phone || null, email: c.email || null };
        if (!body.set) return json({ by_phone: brief(byPhone), by_email: brief(byEmail) });
        const target = body.contact_id ? { id: String(body.contact_id) } : (byPhone || byEmail);
        if (!target) return fail('No contact found.', 404);
        const patch: any = { ...(body.set_email ? { email } : {}), ...(body.set_phone ? { phone } : {}) };
        if (body.dnd_sms_off) patch.dndSettings = { SMS: { status: 'inactive', message: 'Turned off by AMA staff: they confirmed this person is happy to get texts' } };   // only when Tate/Mark confirm
        const brief2 = (c: any) => c && { ...brief(c), dnd: c.dnd ?? null, dnd_sms: c.dndSettings && c.dndSettings.SMS ? c.dndSettings.SMS.status : null };
        const r = await ghl('/contacts/' + target.id, { method: 'PUT', body: JSON.stringify(patch) });
        return json({ ok: true, contact: brief2(r.contact || null) });
      } catch (er) { return fail(String(er.message || er)); }
    }

    // ---- 21 Dec 2026 (Tate): every active Deputy staff member's mobile goes on GHL as a contact tagged "staff". { dry? } ----
    // Found by mobile: the tag is added (name left as it is). Not found: a contact is made with their Deputy name, mobile and email.
    if (body.action === 'ghl_staff_sync') {
      if (!cronSync && !(await rosterApprover())) return fail('Only Tate and Mark can do that.', 403);
      try {
        if (Array.isArray(body.untag_ids)) { for (const id of body.untag_ids) await ghl('/contacts/' + String(id) + '/tags', { method: 'DELETE', body: JSON.stringify({ tags: ['staff'] }) }); return json({ ok: true, untagged: body.untag_ids.length }); }   // undo a wrong tag
        const emps = await depEmps(), out: any[] = [];
        for (const e of emps) {
          const c = e.ContactObject || {}, name = String(e.DisplayName || '').trim();
          if (/\btest\b/i.test(name)) { out.push({ name, skipped: 'test account' }); continue; }
          const raw = String(c.Phone1 || c.Phone2 || '').trim(), phone = raw ? phoneE164(raw) : '';
          if (!phone || phone.replace(/\D/g, '').length < 10) { out.push({ name, skipped: 'no mobile in Deputy' }); continue; }
          const found = (await ghl(`/contacts/search/duplicate?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}&number=${encodeURIComponent(phone)}`, { method: 'GET' })).contact || null;
          const tagged = found && Array.isArray(found.tags) && found.tags.map((t: string) => String(t).toLowerCase()).includes('staff');
          if (body.dry) { out.push({ name, phone, contact: found ? [found.firstName, found.lastName].filter(Boolean).join(' ') : null, action: found ? (tagged ? 'already tagged' : 'tag') : 'create' }); continue; }
          if (found) { if (!tagged) await ghl('/contacts/' + found.id + '/tags', { method: 'POST', body: JSON.stringify({ tags: ['staff'] }) });
            out.push({ name, phone, contact_id: found.id, action: tagged ? 'already tagged' : 'tagged' }); continue; }
          const email = String(c.Email1 || e.Email || '').trim() || undefined;
          try {
            const r = await ghl('/contacts/', { method: 'POST', body: JSON.stringify({ locationId: env.GHL_LOCATION_ID, firstName: String(e.FirstName || name).trim(), lastName: String(e.LastName || '').trim() || undefined, phone, ...(email ? { email } : {}), tags: ['staff'], source: 'Deputy staff list' }) });
            out.push({ name, phone, contact_id: r && r.contact && r.contact.id, action: 'created' });
          } catch (er) {   // their email is on another contact (often a parent's): make theirs with just the name and mobile
            try { const r = await ghl('/contacts/', { method: 'POST', body: JSON.stringify({ locationId: env.GHL_LOCATION_ID, firstName: String(e.FirstName || name).trim(), lastName: String(e.LastName || '').trim() || undefined, phone, tags: ['staff'], source: 'Deputy staff list' }) });
              out.push({ name, phone, contact_id: r && r.contact && r.contact.id, action: 'created (without email: ' + email + ' is on another contact)' }); }
            catch (er2) { out.push({ name, phone, action: 'failed', error: String(er2.message || er2).slice(0, 200) }); }
          }
        }
        const count = (a: string) => out.filter(x => String(x.action || '').startsWith(a)).length;
        return json({ ok: true, staff: emps.length, tagged: count('tagged'), created: count('created'), already: count('already tagged'), would_tag: count('tag'), would_create: count('create'), skipped: out.filter(x => x.skipped).length, rows: out });
      } catch (er) { return fail(String(er.message || er)); }
    }

    if (body.action === 'helper_send') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      const { data: p } = await db.from('prep_students').select('full_name, efc_ref').eq('student_id', String(body.student_id || '')).maybeSingle();
      const { data: m } = p && p.efc_ref ? await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth').eq('efc_reference', p.efc_ref).maybeSingle() : { data: null };
      if (!m) return fail("Could not find this black belt's member record.", 404);
      const { data: h } = await db.from('cb_helpers').select('helper_id, token, active').eq('member_key', m.member_key).maybeSingle();
      if (!h || !h.active) return fail('Invite them first (turn them on), then send.', 409);
      const dob = String(m.date_of_birth || ''), age = /^\d{4}-\d{2}-\d{2}/.test(dob) ? Math.floor((Date.now() - Date.parse(dob.slice(0, 10))) / 31557600000) : null;
      const kid = age != null && age < 18 && !!(m.guardian_name || m.guardian_phone || m.guardian_email);
      const okE = v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
      const phone = kid ? phoneE164(m.guardian_phone || m.phone) : phoneE164(m.phone || m.guardian_phone);
      const email = kid ? (okE(m.guardian_email) || okE(m.email)) : (okE(m.email) || okE(m.guardian_email));
      const { data: cs } = await db.from('cb_settings').select('contact_phone').eq('id', 1).maybeSingle();
      const msg = buildHelperInvite({ first: first(m.full_name || p.full_name), parent: kid ? (first(m.guardian_name) || 'there') : null, link: SITE + 'grading/helpers/#' + h.token,
        phone: (cs && cs.contact_phone) || '(02) 9569 1943' });   // no list of gradings in the email: their link shows them
      const to = { phone, email, parent: kid };
      if (body.preview) return json({ ok: true, preview: true, to, sms: msg.sms, subject: msg.subject, html: msg.html });
      if (!phone && !email) return fail('There is no mobile or email for them in EFC.', 409);
      if (!(env.GHL_TOKEN && env.GHL_LOCATION_ID)) return fail('Texting is not set up (GHL_TOKEN, GHL_LOCATION_ID).', 409);
      const out = { sms: null, email: null };
      const log = (kind, status, extra = {}) => db.from('cb_messages').insert({ entry_id: null, member_key: m.member_key, kind: 'helper_invite', phone: kind === 'sms' ? phone : null, email: kind === 'email' ? email : null,
        body: kind === 'sms' ? msg.sms : msg.subject + '\n\n' + msg.text, status, sent_by: me || 'staff', ...extra }).then(() => {}, () => {});
      let cid = null;
      try { cid = await contactFor({ guardian_name: kid ? m.guardian_name : m.full_name, full_name: m.full_name, email }, phone); } catch (er) { return fail('Could not find or add them in GoHighLevel: ' + String(er.message || er)); }
      if (!cid) return fail('Could not find or add them in GoHighLevel.');
      if (phone) { try { const gid = await sendSms(cid, msg.sms); out.sms = 'sent'; await log('sms', 'sent', { ghl_id: gid }); } catch (er) { out.sms = String(er.message || er).slice(0, 300); await log('sms', 'failed', { error: out.sms }); } }
      else out.sms = 'no mobile';
      if (email) { try { await sendEmailTo(cid, { subject: msg.subject, html: msg.html, text: msg.text }); out.email = 'sent'; await log('email', 'sent'); } catch (er) { out.email = String(er.message || er).slice(0, 300); await log('email', 'failed', { error: out.email }); } }
      else out.email = 'no email';
      const sentAt = new Date().toISOString();
      if (out.sms === 'sent' || out.email === 'sent') await db.from('cb_helpers').update({ sent_at: sentAt }).eq('helper_id', h.helper_id).then(() => {}, () => {});
      return json({ ok: out.sms === 'sent' || out.email === 'sent', ...out, to, sent_at: sentAt });
    }

    // The hand-added "extras" roster (non-black-belts) that also shows on the shared sign-up link.
    // ---- Staff: holiday camp days and who's helping; remove someone, change a day's cap or close it ----
    // { action: 'camp_helper_admin', remove?: {day, helper_id}, day_set?: {day, cap?, closed?} }
    if (body.action === 'camp_helper_admin') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      if (body.remove) await db.from('camp_helper_signups').delete().eq('day', String(body.remove.day || '')).eq('helper_id', String(body.remove.helper_id || ''));
      if (body.day_set) { const u = {}; if (body.day_set.cap != null) u.cap = Math.max(0, Math.min(50, +body.day_set.cap || 0)); if (body.day_set.closed != null) u.closed = !!body.day_set.closed; if (Object.keys(u).length) await db.from('camp_days').update(u).eq('day', String(body.day_set.day || '')); }
      const { data: days } = await db.from('camp_days').select('day, title, location, cap, closed, notified_at').order('day');
      const { data: su } = await db.from('camp_helper_signups').select('day, helper_id, created_at').order('created_at');
      const hids = [...new Set((su || []).map(r => r.helper_id))];
      const { data: hs } = hids.length ? await db.from('cb_helpers').select('helper_id, full_name').in('helper_id', hids) : { data: [] };
      const nm = Object.fromEntries((hs || []).map(h => [h.helper_id, h.full_name]));
      return json({ ok: true, link: SITE + 'camp-helpers/', days: (days || []).map(d => ({ ...d, helpers: (su || []).filter(r => r.day === d.day).map(r => ({ helper_id: r.helper_id, name: nm[r.helper_id] || '?' })) })) });
    }
    if (body.action === 'helper_extras') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      const { data: ex } = await db.from('cb_helpers').select('helper_id, full_name, mobile, email, active, little_dragons').eq('is_extra', true).order('full_name');
      return json({ ok: true, extras: ex || [] });
    }
    // Add / update / remove an extra. { name, mobile?, email?, helper_id?, remove? }
    if (body.action === 'helper_extra_set') {
      if (!can('helpers', 'days', 'settings')) return fail('Not allowed.', 403);
      if (body.remove) {
        if (!body.helper_id) return fail('Which one?');
        const { data: h } = await db.from('cb_helpers').select('helper_id, is_extra').eq('helper_id', String(body.helper_id)).maybeSingle();
        if (!h || !h.is_extra) return fail('That extra helper was not found.', 404);
        await db.from('cb_helpers').update({ active: false }).eq('helper_id', h.helper_id);   // keep their sign-ups/history; just hide from the picker
        return json({ ok: true, removed: true });
      }
      const full_name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!full_name) return fail('Type their name.');
      const mobile = String(body.mobile || '').trim().slice(0, 40) || null;
      const email = String(body.email || '').trim().slice(0, 120) || null;
      if (body.helper_id) {
        const { error: e1 } = await db.from('cb_helpers').update({ full_name, mobile, email, is_extra: true, active: true }).eq('helper_id', String(body.helper_id));
        if (e1) return fail(e1.message);
        return json({ ok: true, helper_id: String(body.helper_id), name: full_name });
      }
      const member_key = 'manual:' + full_name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const { data: existing } = await db.from('cb_helpers').select('helper_id').eq('member_key', member_key).maybeSingle();
      if (existing) {
        const { error: e2 } = await db.from('cb_helpers').update({ full_name, mobile, email, is_extra: true, active: true }).eq('helper_id', existing.helper_id);
        if (e2) return fail(e2.message);
        return json({ ok: true, helper_id: existing.helper_id, name: full_name });
      }
      const { data: made, error: e3 } = await db.from('cb_helpers').insert({ member_key, full_name, mobile, email, token: essayToken(), active: true, is_extra: true }).select('helper_id').single();
      if (e3) return fail(e3.message);
      return json({ ok: true, helper_id: made.helper_id, name: full_name });
    }

    // ---- Alerts & activity admin (admin only). The alert settings, the recipients, and the recent log. ----
    if (body.action === 'alerts_get' || body.action === 'alerts_set' || body.action === 'alerts_recipient') {
      if (!perms.includes('admin')) return fail('Only an admin can manage alerts.', 403);
      if (body.action === 'alerts_set') {
        const patch = { updated_at: new Date().toISOString() };
        if (Array.isArray(body.high_actions)) patch.high_actions = body.high_actions.map(String).slice(0, 60);
        if (body.scope === 'everyone' || body.scope === 'selected') patch.scope = body.scope;
        if (Array.isArray(body.scope_emails)) patch.scope_emails = body.scope_emails.map(e => String(e).toLowerCase().trim()).filter(Boolean).slice(0, 60);
        if (body.daily_summary !== undefined) patch.daily_summary = !!body.daily_summary;
        if (body.summary_hour !== undefined) { const h = parseInt(body.summary_hour, 10); if (Number.isFinite(h) && h >= 0 && h <= 23) patch.summary_hour = h; }
        if (body.undo_hours !== undefined) { const h = parseInt(body.undo_hours, 10); if (Number.isFinite(h) && h >= 1 && h <= 336) patch.undo_hours = h; }
        await db.from('alert_settings').update(patch).eq('id', 1);
        return json({ ok: true });
      }
      if (body.action === 'alerts_recipient') {
        if (body.remove) { if (!body.id) return fail('Which one?'); await db.from('alert_recipients').delete().eq('id', String(body.id)); return json({ ok: true, removed: true }); }
        const name = String(body.name || '').trim().slice(0, 80);
        const sms = String(body.sms || '').trim().slice(0, 40) || null;
        const email = String(body.email || '').trim().slice(0, 120) || null;
        const channel = ['sms', 'email', 'both'].includes(body.channel) ? body.channel : 'both';
        if (!sms && !email) return fail('Give a mobile or an email.');
        if (body.id) { await db.from('alert_recipients').update({ name, sms, email, channel, active: body.active !== false }).eq('id', String(body.id)); return json({ ok: true, id: String(body.id) }); }
        const { data: made, error: e1 } = await db.from('alert_recipients').insert({ name, sms, email, channel }).select('id').single();
        if (e1) return fail(e1.message);
        return json({ ok: true, id: made.id });
      }
      // alerts_get
      const [{ data: settings }, { data: recipients }, { data: recent }] = await Promise.all([
        db.from('alert_settings').select('*').eq('id', 1).maybeSingle(),
        db.from('alert_recipients').select('*').order('added_at'),
        db.from('activity_log').select('id, at, actor_email, app, action, risk, summary, target, count, undo_token, undo_expires, undone_at, batch').order('at', { ascending: false }).limit(80)
      ]);
      return json({ ok: true, settings, recipients: recipients || [], recent: recent || [] });
    }

    // Staff: set or clear a dollar discount on a student's grading fee. It shows as its own "Discount" line
    // on the Stripe checkout page (and comes off any staff-recorded payment). amount 0 clears it.
    if (body.action === 'set_discount') {
      if (!can('payments', 'set_fees')) return fail('Your login cannot change fees.', 403);
      const { data: e } = await db.from('cb_entries').select('entry_id, day_id, full_name, belt_from, belt_to, paid, discount, discount_kind, discount_reason, discount_note').eq('entry_id', String(body.entry_id || '')).maybeSingle();
      if (!e) return fail('Student not found on this grading day.', 404);
      if (e.paid) return fail('This grading is already paid, so the discount can’t change now.', 409);
      const kind = body.kind === 'percent' ? 'percent' : 'amount';
      let amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount < 0) return fail(kind === 'percent' ? 'Enter a percentage off (0 to clear the discount).' : 'Enter a dollar amount off (0 to clear the discount).');
      amount = Math.round(amount * 100) / 100;
      const { data: d } = await db.from('cb_days').select('day_id, programme, bb').eq('day_id', e.day_id).maybeSingle();
      const baseFee = await feeFor(e, d);
      if (baseFee == null) return fail('This grading has no fee set, so there’s nothing to discount.', 409);
      if (kind === 'percent') { if (amount > 100) return fail('A percentage discount can’t be over 100%.'); }
      else if (amount > baseFee) return fail(`The discount can’t be more than the $${baseFee} fee.`);
      const reason = String(body.reason || '').trim().slice(0, 80) || null;
      const note = String(body.note || '').trim().slice(0, 300) || null;
      await db.from('cb_entries').update({ discount: amount, discount_kind: kind, discount_reason: amount > 0 ? reason : null, discount_note: amount > 0 ? note : null }).eq('entry_id', e.entry_id);
      const off = amount <= 0 ? 0 : kind === 'percent' ? Math.min(baseFee, Math.round(baseFee * Math.min(amount, 100)) / 100) : Math.min(amount, baseFee);
      return json({ ok: true, entry_id: e.entry_id, fee_full: baseFee, discount: amount, discount_kind: kind, discount_reason: amount > 0 ? reason : null, discount_note: amount > 0 ? note : null, off, net: Math.max(0, baseFee - off) });
    }
    // The booking sequence: "Send test to me" for any step (grading staff), with a real student's details or a sample
    if (body.action === 'seq_test') {
      if (!can('settings', 'set_general', 'set_fees', 'set_wording', 'texts', 'text_invite', 'text_result', 'text_followup')) return fail('Your login cannot send test messages.', 403);
      const { data: step } = await db.from('cb_seq_steps').select('*').eq('code', String(body.code || '')).maybeSingle();
      if (!step || step.channel === 'call') return fail('Choose a message to test.');
      const toPhone = String(body.phone || '').trim(), toEmail = String(body.email || '').trim();
      if (step.channel === 'sms' && !phoneE164(toPhone)) return fail('Enter your mobile to get the test text.');
      if (step.channel === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(toEmail)) return fail('Enter your email to get the test email.');
      const { data: st } = await db.from('cb_settings').select('*').eq('id', 1).maybeSingle();
      let e = null, d = null, m = null;
      if (body.entry_id) {
        ({ data: e } = await db.from('cb_entries').select(ENT_COLS).eq('entry_id', String(body.entry_id)).maybeSingle());
        if (e) { ({ data: d } = await db.from('cb_days').select(DAY_COLS).eq('day_id', e.day_id).maybeSingle()); m = (await membersFor([e.member_key]))[e.member_key]; }
      }
      if (!e || !d || !m) {   // a sample family
        e = { entry_id: null, member_key: 'sample', full_name: 'Sam Sample', belt_from: 'Yellow Belt', belt_to: 'Orange Belt', token: 'SAMPLE-LINK' };
        d = { location: 'Concord', grading_date: '2026-12-01', start_time: '16:00', programme: 'Taekwondo', belt_times: {} };
        m = { full_name: 'Sam Sample', guardian_name: 'Alex Sample', date_of_birth: '2016-05-01' };
      }
      const fee = e.member_key === 'sample' ? 55 : await feeFor(e, d);
      const r = await seqSend({ step, e, d, m, st: st || {}, fee, prepTime: '9:00am', to: { phone: toPhone, email: toEmail, by: me, name: 'AMA test' } });
      return json({ ok: r.status === 'sent' || r.status === 'test', ...r });
    }
    // Run the sequence now (admins), instead of waiting for the next 15-minute run
    if (body.action === 'seq_run') {
      if (!can('settings', 'set_general', 'set_fees', 'set_wording')) return fail('Only staff with Booking sequence and settings can run the sequence by hand.', 403);
      return json(await runSequence());
    }
    const ready = !!(env.GHL_TOKEN && env.GHL_LOCATION_ID), testing = env.GHL_TEST === '1';
    if (body.action === 'check') return json({ ready: ready || testing, testing });
    if (body.action !== 'send') return fail('Unknown action.');
    const kind = String(body.kind || '');
    if (!KINDS[kind]) return fail('Unknown kind of message.');
    if (!may(kind)) return fail('Your login cannot send this kind of message.', 403);
    if (!ready && !testing) return fail('Texting is not set up yet: add GHL_TOKEN and GHL_LOCATION_ID in Supabase (Edge Functions > Secrets).', 409);
    const items = Array.isArray(body.items) ? body.items.slice(0, 300) : [];
    if (!items.length) return fail('No one to text.');

    const results = [];
    for (const it of items) {
      const text = String(it.body || '').trim(), out = { member_key: it.member_key, entry_id: it.entry_id || null, ok: false };
      results.push(out);
      if (!text || text.length > 1000) { out.error = 'The message is empty or too long'; continue; }
      const { data: m } = await db.from('efc_members').select('member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email').eq('member_key', String(it.member_key || '')).maybeSingle();
      if (!m) { out.error = 'Student not found'; continue; }
      // Cancelled or on hold (the hub's daily skip list, coloured-belts-15.sql): never text them, even if already on a grading day
      let skip = null;
      try { ({ data: skip } = await db.from('cb_skip').select('reason, until').eq('member_key', m.member_key).maybeSingle()); } catch (_) { /* table not added yet */ }
      if (skip && (!skip.until || String(skip.until) >= new Date().toISOString().slice(0, 10))) {
        out.error = (skip.reason || 'Cancelled or on hold') + ': not texted'; out.skipped = true; continue;
      }
      // Staff marked this entry "don't message" (e.g. graded on another day): never text them about it
      if (it.entry_id) {
        const { data: en } = await db.from('cb_entries').select('seq_stopped_why').eq('entry_id', String(it.entry_id)).maybeSingle();
        if (en && en.seq_stopped_why === 'no_messages') { out.error = 'Marked do not message: not texted'; out.skipped = true; continue; }
      }
      const phone = phoneE164(m.phone || m.guardian_phone);
      const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: it.entry_id || null, member_key: m.member_key, kind, phone: phone || m.phone || null, body: text, status, sent_by: me, ...extra });
      // A double click (or two staff at once) must not send the same text twice: skip it if it went to them in the last 3 minutes
      { const { data: just } = await db.from('cb_messages').select('message_id').eq('member_key', m.member_key).eq('body', text).eq('status', 'sent').gte('sent_at', new Date(Date.now() - 3 * 60e3).toISOString()).limit(1);
        if ((just || []).length) { out.ok = true; out.duplicate = true; continue; } }
      if (!phone) { out.error = 'No mobile number'; out.smsFailed = true; await log('failed', { error: out.error }); continue; }
      if (testing && !ready) { out.ok = true; out.test = true; await log('test'); }
      else {
        try {
          const cid = await contactFor({ ...m, email: m.email || m.guardian_email }, phone);
          if (!cid) throw new Error('Could not find or add the contact');
          await ghl('/conversations/messages', { method: 'POST', body: JSON.stringify({ type: 'SMS', contactId: cid, message: text }) }, '2021-04-15');
          out.ok = true; await log('sent');
        } catch (e) { out.error = String(e.message || e); out.smsFailed = true; await log('failed', { error: out.error.slice(0, 500) }); continue; }
      }
      // 8 Dec 2026 (Mark): one text per student. A congratulations text that carried their photo link counts as the photo text too, so the photo is never texted separately.
      if (kind === 'congrats' && it.with_photo && it.entry_id && out.ok) await db.from('cb_messages').insert({ entry_id: it.entry_id, member_key: m.member_key, kind: 'photo', phone: phone || m.phone || null, body: '(in the congratulations text)', status: testing && !ready ? 'test' : 'sent', sent_by: me });
      if (kind === 'invite' && it.entry_id) await db.from('cb_entries').update({ invited_at: new Date().toISOString() }).eq('entry_id', it.entry_id);
    }

    // 8 Dec 2026 (Mark): after the congratulations text, one results email per student: their next belt, the classes they need
    // for the next grading (the full number: said once, straight after grading, so they can plan the term), about how many a week,
    // the grading video for what they learn next, and their photo. Taekwondo colour belts only (Little Dragons grade on stripes).
    if (kind === 'congrats') {
      try {
        // 8 Dec 2026 (Mark): the email still goes when the text could not (no mobile, or GHL refused it, e.g. the SMS limit). Never for a skipped student.
        const ids = results.filter(r => (r.ok || r.smsFailed) && !r.duplicate && !r.skipped && r.entry_id).map(r => r.entry_id);
        if (ids.length) {
          const ents = await selectIn('cb_entries', 'entry_id, member_key, full_name, belt_to, to_programme, token, photo_code, photo_path, day_id', 'entry_id', ids);
          const ms = await selectIn('efc_members', 'member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth', 'member_key', (ents || []).map(e => e.member_key));
          const memBy = Object.fromEntries((ms || []).map(m => [m.member_key, m]));
          const { data: belts } = await db.from('cb_belts').select('*');
          const { data: dys } = await db.from('cb_days').select('day_id, programme, bb').in('day_id', [...new Set((ents || []).map(e => e.day_id))]);
          const dayBy = Object.fromEntries((dys || []).map(d => [d.day_id, d]));
          const { data: had } = await db.from('cb_messages').select('entry_id').eq('kind', 'congrats').not('email', 'is', null).in('entry_id', ids).in('status', ['sent', 'test']);
          const done = new Set((had || []).map(x => x.entry_id));
          const emailOf = m => [m && m.guardian_email, m && m.email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) || null;
          const ageOf = m => (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor((Date.now() - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
          for (const e of ents || []) {
            const dy = dayBy[e.day_id] || {}, m = memBy[e.member_key], to = emailOf(m), prog = e.to_programme || dy.programme || 'Taekwondo';
            if (!m || !to || done.has(e.entry_id) || dy.bb || prog !== 'Taekwondo') continue;
            const b = (belts || []).find(x => x.belt === e.belt_to && (x.programme || 'Taekwondo') === prog) || (belts || []).find(x => x.belt === e.belt_to);
            if (!b || !b.next_belt || !b.classes_needed) continue;
            const { subject, text, mail } = resultsEmail(e, m, prog, b);
            const log = (status, extra = {}) => db.from('cb_messages').insert({ entry_id: e.entry_id, member_key: e.member_key, kind: 'congrats', email: to, body: subject + '\n\n' + text, status, sent_by: 'automatic: results email', ...extra });
            if (testing && !ready) { await log('test'); continue; }
            try { const cid = await contactFor({ ...m, email: to }, phoneE164(m.phone || m.guardian_phone)); if (!cid) throw new Error('no contact'); await sendEmailTo(cid, mail); await log('sent'); }
            catch (er) { await log('failed', { error: String(er.message || er).slice(0, 400) }); }
          }
        }
      } catch (er) { console.error('results email', er); }
    }
    // On invite: one grading invitation email per family (grouped by guardian), plus a note on each family's GHL contact (update 17).
    if (kind === 'invite') {
      try {
        const ids = results.filter(r => r.ok && r.entry_id).map(r => r.entry_id);
        if (ids.length) {
          const ents = await selectIn('cb_entries', 'entry_id, member_key, full_name, belt_from, belt_to, token, day_id, school', 'entry_id', ids);
          const { data: ds } = await db.from('cb_days').select('day_id, location, grading_date, start_time, belt_times, programme, bb').in('day_id', [...new Set((ents || []).map(e => e.day_id))]);
          const dayBy = Object.fromEntries((ds || []).map(d => [d.day_id, d]));
          const ms = await selectIn('efc_members', 'member_key, full_name, guardian_name, phone, guardian_phone, email, guardian_email, date_of_birth', 'member_key', (ents || []).map(e => e.member_key));
          const memBy = Object.fromEntries((ms || []).map(m => [m.member_key, m]));
          const { data: cs } = await db.from('cb_settings').select('contact_phone, email_bring, overdue_block, overdue_from, overdue_min').eq('id', 1).maybeSingle();
          const bring = String((cs && cs.email_bring) || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
          const prepOpen = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }) <= PREP.closes;
          const emailOf = m => [m && m.guardian_email, m && m.email].find(v => v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) || null;
          const last9 = x => String(x || '').replace(/\D/g, '').slice(-9);
          const famKey = m => (m && (emailOf(m) || last9(m.guardian_phone) || last9(m.phone))) || ('m:' + (m && m.member_key));
          const ageOf = m => (m && typeof m.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.date_of_birth)) ? Math.floor((Date.now() - Date.parse(m.date_of_birth.slice(0, 10))) / 31557600000) : null;
          const families = {};
          for (const e of ents || []) { const m = memBy[e.member_key], d = dayBy[e.day_id]; if (m && d) (families[famKey(m)] = families[famKey(m)] || []).push({ e, m, d }); }
          for (const members of Object.values(families)) {
            const m0 = members[0].m, d0 = members[0].d, to = members.map(x => emailOf(x.m)).find(Boolean);
            const children = members.map(({ e, d }) => ({ first: firstWord(e.full_name), beltTo: e.belt_to, beltFrom: e.belt_from,
              when: longDay(d.grading_date) + (et => et ? ' at ' + clock(et) : '')(entryTime(d, e)), where: whereOf(e, d),
              bookUrl: SITE + 'b#' + e.token, videoUrl: videoForBelt(d.programme, e.belt_from), programme: d.bb ? 'Taekwondo' : (e.to_programme && d.move_up ? e.to_programme : d.programme) }));
            const names = children.map(c => c.first).join(' & ');
            const mail = buildGradingInvite({ parent: firstWord(m0.guardian_name) || 'there', school: whereOf(members[0].e, d0), phone: (cs && cs.contact_phone) || '(02) 9569 1943', bring, prepOpen: prepOpen && !members.some(x => x.d.bb), prepUrl: prepUrlFor(ageOf(m0)), children });   // the Colour Belt Prep Session is for coloured belts only
            const note = `Invited to the Dec 2026 grading — SMS sent; invitation email ${to && ready ? 'sent to ' + to : to ? 'queued to ' + to : 'not sent (no email on file)'} (${names}).`;
            try {
              const cid = await contactFor({ ...m0, email: to || emailOf(m0) }, phoneE164(m0.phone || m0.guardian_phone));
              if (cid) {
                if (to && ready) { await sendEmailTo(cid, mail); await db.from('cb_messages').insert({ member_key: m0.member_key, kind: 'invite', email: to, body: mail.subject, status: 'sent', sent_by: 'automatic: invitation email' }); }
                else if (to && testing) await db.from('cb_messages').insert({ member_key: m0.member_key, kind: 'invite', email: to, body: mail.subject, status: 'test', sent_by: 'automatic: invitation email' });
                await addNote(cid, note);
              }
            } catch (er) { console.error('family invite', er && er.message || er); }
          }
        }
      } catch (er) { console.error('invite emails', er && er.message || er); }
    }

    return json({ sent: results.filter(r => r.ok).length, results, testing: testing && !ready });
  } catch (e) {
    console.error(e);
    return fail(String(e && e.message || e), 500);
  }
}

if (typeof Deno !== 'undefined') {
  const { createClient } = await import('npm:@supabase/supabase-js@2.45.4');
  const db = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
  const env = { GHL_TOKEN: Deno.env.get('GHL_TOKEN'), GHL_LOCATION_ID: Deno.env.get('GHL_LOCATION_ID'), GHL_TEST: Deno.env.get('GHL_TEST'),
    STRIPE_SECRET_KEY: Deno.env.get('STRIPE_SECRET_KEY'), STRIPE_WEBHOOK_SECRET_GRADING: Deno.env.get('STRIPE_WEBHOOK_SECRET_GRADING'),
    EFC_API_KEY_MARRICKVILLE: Deno.env.get('EFC_API_KEY_MARRICKVILLE'), EFC_API_KEY_SYDENHAM: Deno.env.get('EFC_API_KEY_SYDENHAM'), EFC_API_KEY_CONCORD: Deno.env.get('EFC_API_KEY_CONCORD'), EFC_API_KEY_WEST: Deno.env.get('EFC_API_KEY_WEST'), EFC_API_KEY_SYLVANIA: Deno.env.get('EFC_API_KEY_SYLVANIA'),
    SUPABASE_URL: Deno.env.get('SUPABASE_URL'), SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') };
  Deno.serve(req => handle(req, db, env));
}
