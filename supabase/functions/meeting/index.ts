import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

// Meeting link API for knoxview.com/meeting (Chris's bookable Google Meet calls).
// Public actions: config, slots, book. Owner-only (signed in to HQ): preview, cancel.
// Openings = the hours set in HQ (Settings → Meeting Link) minus anything on the owner's Google Calendar,
// minus shoots and meetings already booked. Booking creates a Google Calendar event with a Meet link and
// Google emails the invite to the guest, so no other email service is needed.

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const G_ID = (Deno.env.get('GOOGLE_CLIENT_ID') ?? '').trim();
const G_SECRET = (Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '').trim();
const TZ = 'America/New_York';
const ORIGINS = ['https://knoxview.com', 'https://www.knoxview.com', 'https://hq.knoxview.com', 'https://knoxview-hq.netlify.app', 'https://golden-banoffee-d424f0.netlify.app'];

const cors = (req: Request) => {
  const o = req.headers.get('origin') ?? '';
  const ok = ORIGINS.includes(o) || /^https:\/\/[a-z0-9-]+--(golden-banoffee-d424f0|knoxview-hq)\.netlify\.app$/.test(o);
  return { 'Access-Control-Allow-Origin': ok ? o : ORIGINS[0], 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
};
const json = (req: Request, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });
class UserError extends Error { constructor(m: string, public status = 400) { super(m); } }

/* ---------- Time helpers (same as the booking portal) ---------- */
function tzOffsetMin(tz: string, at: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at).map(x => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime()) / 60000;
}
function zoned(date: string, time: string, tz: string) {
  const [y, m, d] = date.split('-').map(Number); const [hh, mm] = time.split(':').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm));
  return new Date(guess.getTime() - tzOffsetMin(tz, guess) * 60000);
}
const localDate = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const weekday = (date: string) => new Date(date + 'T12:00:00Z').getUTCDay();
const timeLabel = (t: number) => new Date(t).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const longLabel = (t: number) => new Date(t).toLocaleString('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/* ---------- Google ---------- */
async function ownerId() {
  const { data } = await admin.from('team_members').select('id').eq('role', 'owner').eq('active', true).limit(1).maybeSingle();
  return data?.id as string | undefined;
}
async function ownerToken() {
  if (!G_ID || !G_SECRET) return null;
  const id = await ownerId(); if (!id) return null;
  const { data: acct } = await admin.from('google_accounts').select('*').eq('member_id', id).maybeSingle();
  if (!acct) return null;
  if (acct.access_token && acct.access_expires_at && new Date(acct.access_expires_at).getTime() > Date.now() + 60_000) return acct.access_token as string;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: G_ID, client_secret: G_SECRET, grant_type: 'refresh_token', refresh_token: acct.refresh_token }) });
  const t = await r.json(); if (!r.ok) return null;
  await admin.from('google_accounts').update({ access_token: t.access_token, access_expires_at: new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString(), updated_at: new Date().toISOString() }).eq('member_id', id);
  return t.access_token as string;
}

async function settings() {
  const { data } = await admin.from('meeting_settings').select('*').eq('id', 1).single();
  if (!data) throw new UserError('Meeting link is not set up', 503);
  return data;
}

// Everything that blocks a meeting: Google Calendar events (all calendars' primary view), shoots, meetings.
async function busy(from: Date, to: Date, ignoreMeeting?: string) {
  const out: { s: number; e: number }[] = [];
  const { data: mt } = await admin.from('meetings').select('id, starts_at, ends_at, gcal_event_id').eq('status', 'booked')
    .lt('starts_at', to.toISOString()).gt('ends_at', from.toISOString());
  for (const m of mt ?? []) if (m.id !== ignoreMeeting) out.push({ s: Date.parse(m.starts_at), e: Date.parse(m.ends_at) });
  const holdSince = new Date(Date.now() - 30 * 60000).toISOString();
  const { data: bk } = await admin.from('bookings').select('shoot_start, shoot_end, status, created_at')
    .lt('shoot_start', to.toISOString()).gt('shoot_end', from.toISOString()).in('status', ['requested', 'scheduled']);
  for (const b of bk ?? []) {
    if (b.status === 'requested' && b.created_at < holdSince) continue;
    if (b.shoot_start && b.shoot_end) out.push({ s: Date.parse(b.shoot_start), e: Date.parse(b.shoot_end) });
  }
  const tok = await ownerToken();
  if (!tok) throw new UserError('Online scheduling is paused right now. Please call or text 865-855-5669.', 503);
  let pageToken = '';
  for (let i = 0; i < 4; i++) {
    const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', maxResults: '2500', ...(pageToken ? { pageToken } : {}) });
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`, { headers: { Authorization: `Bearer ${tok}` } });
    if (!r.ok) throw new UserError('Online scheduling is paused right now. Please call or text 865-855-5669.', 503);
    const d = await r.json();
    for (const ev of d.items ?? []) {
      if (ev.status === 'cancelled' || ev.transparency === 'transparent') continue;
      const me = (ev.attendees || []).find((a: { self?: boolean }) => a.self);
      if (me?.responseStatus === 'declined') continue;
      if (ev.start?.dateTime) out.push({ s: Date.parse(ev.start.dateTime), e: Date.parse(ev.end.dateTime) });
      else if (ev.start?.date) out.push({ s: zoned(ev.start.date, '00:00', TZ).getTime(), e: zoned(ev.end.date, '00:00', TZ).getTime() }); // all-day = whole day off
    }
    if (!d.nextPageToken) break; pageToken = d.nextPageToken;
  }
  return out;
}

async function openings(st: Record<string, any>, opts: { ignoreMeeting?: string; skipNotice?: boolean } = {}) {
  const dur = st.duration_min * 60000, step = st.slot_step * 60000, buf = st.buffer_min * 60000;
  const earliest = opts.skipNotice ? Date.now() : Date.now() + st.min_notice_hours * 3600_000;
  const today = localDate(new Date(), TZ);
  const blocked = new Set<string>((st.blocked_dates || []).map(String));
  const dates: string[] = [];
  for (let i = 0; i < st.horizon_days; i++) dates.push(new Date(Date.parse(today + 'T12:00:00Z') + i * 86400_000).toISOString().slice(0, 10));
  const intervals = await busy(zoned(dates[0], '00:00', TZ), zoned(dates[dates.length - 1], '23:59', TZ), opts.ignoreMeeting);
  return dates.map(date => {
    const wins: [string, string][] = blocked.has(date) ? [] : (st.hours?.[String(weekday(date))] || []);
    const times: { start: string; label: string }[] = [];
    for (const [a, b] of wins) {
      const end = zoned(date, b, TZ).getTime();
      for (let t = zoned(date, a, TZ).getTime(); t + dur <= end; t += step) {
        if (t < earliest) continue;
        if (intervals.some(x => t < x.e + buf && t + dur > x.s - buf)) continue;
        times.push({ start: new Date(t).toISOString(), label: timeLabel(t) });
      }
    }
    return { date, times };
  });
}

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;
const clean = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);

async function requireOwner(req: Request) {
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!jwt || jwt.split('.').length !== 3) throw new UserError('Not signed in', 401);
  const { data } = await admin.auth.getUser(jwt);
  if (!data?.user) throw new UserError('Not signed in', 401);
  const { data: me } = await admin.from('team_members').select('role, active').eq('id', data.user.id).maybeSingle();
  if (!me?.active || me.role !== 'owner') throw new UserError('Only the owner can do that', 403);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '');

    if (action === 'config') {
      const st = await settings();
      return json(req, { active: st.active, title: st.title, duration: st.duration_min, tz: TZ });
    }

    if (action === 'slots') {
      const st = await settings();
      if (!st.active) return json(req, { active: false, days: [] });
      return json(req, { active: true, duration: st.duration_min, tz: TZ, days: await openings(st) });
    }

    if (action === 'book') {
      if (clean(body.website, 200)) return json(req, { ok: true }); // honeypot: bots fill hidden fields
      const st = await settings();
      if (!st.active) throw new UserError('Online scheduling is paused right now. Please call or text 865-855-5669.', 503);
      const name = clean(body.name, 120), email = clean(body.email, 200).toLowerCase(), phone = clean(body.phone, 40), topic = clean(body.topic, 1500);
      const start = Date.parse(String(body.start || ''));
      if (!name) throw new UserError('Please add your name.');
      if (!EMAIL_RE.test(email)) throw new UserError('Please check your email address.');
      if (!Number.isFinite(start)) throw new UserError('Please pick a time.');
      const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || null;

      // Light abuse limits: 2 upcoming calls per email, 6 bookings per connection per day
      const { count: upcoming } = await admin.from('meetings').select('id', { count: 'exact', head: true }).eq('status', 'booked').ilike('email', email).gt('starts_at', new Date().toISOString());
      if ((upcoming ?? 0) >= 2) throw new UserError('You already have calls on the calendar. Check your email for the invite, or call 865-855-5669.');
      if (ip) {
        const { count: recent } = await admin.from('meetings').select('id', { count: 'exact', head: true }).eq('source_ip', ip).gt('created_at', new Date(Date.now() - 86400_000).toISOString());
        if ((recent ?? 0) >= 6) throw new UserError('Too many bookings from this connection today. Please call 865-855-5669.', 429);
      }

      const iso = new Date(start).toISOString();
      const days = await openings(st);
      if (!days.some(d => d.times.some(t => t.start === iso))) throw new UserError('That time was just taken. Please pick another.', 409);
      const end = start + st.duration_min * 60000;

      // Hold the time first so two people can't grab it at once
      const { data: row, error } = await admin.from('meetings').insert({ name, email, phone: phone || null, topic: topic || null, starts_at: iso, ends_at: new Date(end).toISOString(), source_ip: ip }).select('id').single();
      if (error || !row) throw new Error(error?.message || 'Could not save');
      const { data: clash } = await admin.from('meetings').select('id, created_at').eq('status', 'booked').lt('starts_at', new Date(end).toISOString()).gt('ends_at', iso).order('created_at');
      if ((clash ?? []).length > 1 && clash![0].id !== row.id) {
        await admin.from('meetings').delete().eq('id', row.id);
        throw new UserError('That time was just taken. Please pick another.', 409);
      }

      try {
        const tok = await ownerToken();
        if (!tok) throw new Error('Google not connected');
        const ev = {
          summary: `${st.title} · ${name}`,
          description: [`Booked at knoxview.com/meeting`, ``, `Name: ${name}`, `Email: ${email}`, phone ? `Phone: ${phone}` : '', topic ? `\nWhat it's about:\n${topic}` : ''].filter(x => x !== '').join('\n'),
          start: { dateTime: iso, timeZone: TZ }, end: { dateTime: new Date(end).toISOString(), timeZone: TZ },
          attendees: [{ email, displayName: name }],
          conferenceData: { createRequest: { requestId: row.id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
          reminders: { useDefault: true },
          extendedProperties: { private: { kv_meeting: row.id } },
        };
        const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', {
          method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(ev) });
        const d = await r.json();
        if (!r.ok) throw new Error(d?.error?.message || `Google error ${r.status}`);
        const link = d.hangoutLink || (d.conferenceData?.entryPoints || []).find((p: { entryPointType: string }) => p.entryPointType === 'video')?.uri || null;
        await admin.from('meetings').update({ gcal_event_id: d.id, meet_link: link }).eq('id', row.id);
        return json(req, { ok: true, when: longLabel(start), meet: link, email });
      } catch (e) {
        console.error('meeting calendar', String(e));
        await admin.from('meetings').delete().eq('id', row.id);
        throw new UserError('Something went wrong saving your call. Please try again or call 865-855-5669.', 502);
      }
    }

    /* ---------- HQ (owner only) ---------- */
    if (action === 'preview') {
      await requireOwner(req);
      const st = await settings();
      return json(req, { active: st.active, days: await openings(st) });
    }

    if (action === 'cancel') {
      await requireOwner(req);
      const id = String(body.id || '');
      const { data: m } = await admin.from('meetings').select('*').eq('id', id).maybeSingle();
      if (!m) throw new UserError('Meeting not found', 404);
      if (m.status === 'cancelled') return json(req, { ok: true });
      if (m.gcal_event_id) {
        const tok = await ownerToken();
        if (tok) {
          const notify = body.notify === false ? 'none' : 'all';
          const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(m.gcal_event_id)}?sendUpdates=${notify}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } });
          if (!r.ok && r.status !== 404 && r.status !== 410) throw new UserError('Google Calendar would not remove the event. Try again, or delete it in Google Calendar.', 502);
        }
      }
      await admin.from('meetings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('id', id);
      return json(req, { ok: true });
    }

    return json(req, { error: 'Unknown action' }, 400);
  } catch (e) {
    if (e instanceof UserError) return json(req, { error: e.message }, e.status);
    console.error('meeting error', String((e as Error)?.message || e));
    return json(req, { error: 'Something went wrong. Please try again or call 865-855-5669.' }, 500);
  }
});
