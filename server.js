require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');
const crypto = require('crypto');
const { pool, encrypt, decrypt } = require('./db');
const { syncUser } = require('./sync');
const cron = require('node-cron');
const { getMostImproved, getStreaks } = require('./insights');
const G = require('./groups');
const registerPages = require('./pages');
const { shell } = require('./ui');
const registerPwa = require('./pwa');

const app = express();
registerPwa(app);
app.set('trust proxy', 1);
const PORT = 3000;
const SECURE = process.env.NODE_ENV === 'production';

app.use(express.urlencoded({ extended: false }));
app.use(cookieParser(process.env.SESSION_SECRET));
const DEMO = false;

const WHOOP_API = 'https://api.prod.whoop.com/developer/v2';
const OURA_API = 'https://api.ouraring.com/v2/usercollection';

const PROVIDERS = {
  whoop: {
    authUrl: 'https://api.prod.whoop.com/oauth/oauth2/auth',
    tokenUrl: 'https://api.prod.whoop.com/oauth/oauth2/token',
    clientId: process.env.WHOOP_CLIENT_ID,
    clientSecret: process.env.WHOOP_CLIENT_SECRET,
    redirectUri: process.env.WHOOP_REDIRECT_URI,
    scope: 'offline read:profile read:recovery read:sleep read:cycles read:workout',
  },
  oura: {
    authUrl: 'https://cloud.ouraring.com/oauth/authorize',
    tokenUrl: 'https://api.ouraring.com/oauth/token',
    clientId: process.env.OURA_CLIENT_ID,
    clientSecret: process.env.OURA_CLIENT_SECRET,
    redirectUri: process.env.OURA_REDIRECT_URI,
    scope: 'personal daily heartrate session workout',
  },
};

const states = new Map(); // oauth state -> user id

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function currentUserId(req) {
  const id = req.signedCookies.uid;
  return id ? parseInt(id, 10) : null;
}

async function saveConnection(userId, provider, t) {
  const expiresAt = new Date(Date.now() + (t.expires_in || 3600) * 1000);
  await pool.query(
    `INSERT INTO connections (user_id, provider, access_token_enc, refresh_token_enc, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, provider) DO UPDATE SET
       access_token_enc = EXCLUDED.access_token_enc,
       refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, connections.refresh_token_enc),
       expires_at = EXCLUDED.expires_at`,
    [
      userId,
      provider,
      encrypt(t.access_token),
      t.refresh_token ? encrypt(t.refresh_token) : null,
      expiresAt,
    ]
  );
}

const refreshing = new Map(); // "userId:provider" -> in-flight refresh promise

async function refreshToken(userId, provider, refreshTok) {
  const p = PROVIDERS[provider];
  const body = {
    grant_type: 'refresh_token',
    refresh_token: refreshTok,
    client_id: p.clientId,
    client_secret: p.clientSecret,
  };
  if (provider === 'whoop') body.scope = 'offline';

  const { data } = await axios.post(p.tokenUrl, new URLSearchParams(body));
  await saveConnection(userId, provider, data);
  return data.access_token;
}

async function getAccessToken(userId, provider) {
  const { rows } = await pool.query(
    `SELECT access_token_enc, refresh_token_enc, expires_at
     FROM connections WHERE user_id = $1 AND provider = $2`,
    [userId, provider]
  );
  if (!rows.length) return null;
  const row = rows[0];

  const stillValid =
    row.expires_at && new Date(row.expires_at).getTime() - Date.now() > 5 * 60 * 1000;
  if (stillValid) return decrypt(row.access_token_enc);
  if (!row.refresh_token_enc) return null;

  const key = `${userId}:${provider}`;
  if (!refreshing.has(key)) {
    const job = refreshToken(userId, provider, decrypt(row.refresh_token_enc)).finally(() =>
      refreshing.delete(key)
    );
    refreshing.set(key, job);
  }
  return refreshing.get(key);
}

// ---------- pages ----------




// ---------- oauth ----------
app.get('/auth/:provider', (req, res) => {
  const p = PROVIDERS[req.params.provider];
  if (!p) return res.status(404).send('Unknown provider');
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');

  const state = crypto.randomBytes(16).toString('hex');
  states.set(state, uid);

  const params = new URLSearchParams({
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: 'code',
    scope: p.scope,
    state,
  });
  res.redirect(`${p.authUrl}?${params}`);
});

app.get('/auth/:provider/callback', wrap(async (req, res) => {
  const name = req.params.provider;
  const p = PROVIDERS[name];
  if (!p) return res.status(404).send('Unknown provider');

  const { code, state } = req.query;
  const uid = currentUserId(req);
  if (!uid || states.get(state) !== uid) return res.status(400).send('Invalid state');
  states.delete(state);

  const { data } = await axios.post(
    p.tokenUrl,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: p.clientId,
      client_secret: p.clientSecret,
      redirect_uri: p.redirectUri,
    })
  );
  await saveConnection(uid, name, data);
  res.redirect('/');
}));




// Fixed list: column names come from here, never from user input.
const METRICS = {
  hrv:   { label: 'HRV (ms)',         col: 'hrv_ms',        div: 1,    higherIsBetter: true  },
  rhr:   { label: 'Resting HR (bpm)', col: 'resting_hr',    div: 1,    higherIsBetter: false },
  sleep: { label: 'Sleep (hrs)',      col: 'sleep_seconds', div: 3600, higherIsBetter: true  },
  deep:  { label: 'Deep sleep (hrs)', col: 'deep_seconds',  div: 3600, higherIsBetter: true  },
  rem:   { label: 'REM sleep (hrs)',  col: 'rem_seconds',   div: 3600, higherIsBetter: true  },
};





app.get('/logout', (req, res) => {
  res.clearCookie('uid');
  res.redirect('/');
});

app.get('/join/:token', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id FROM users WHERE invite_token = $1', [
    req.params.token,
  ]);
  if (!rows.length) return res.status(404).send('Invalid invite link.');

  res.cookie('uid', String(rows[0].id), {
    signed: true,
    httpOnly: true,
    sameSite: 'lax',
    secure: SECURE,
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
    const pending = req.signedCookies.pg;
  if (pending) {
    const g = await G.joinByToken(rows[0].id, pending);
    if (g) res.cookie('gid', String(g.id), COOKIE_OPTS);
    res.clearCookie('pg');
  }
  res.redirect('/');
}));

async function syncAll() {
  const { rows } = await pool.query('SELECT DISTINCT user_id FROM connections');
  for (const r of rows) {
    const result = await syncUser(r.user_id, getAccessToken, 7);
    console.log(`[sync] user ${r.user_id}:`, JSON.stringify(result));
  }
}

function shiftDay(str, n) {
  const d = new Date(str + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function validDay(str) {
  return (
    typeof str === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(str) &&
    !Number.isNaN(Date.parse(str + 'T00:00:00Z')) &&
    shiftDay(str, 0) === str
  );
}















app.post('/sync', wrap(async (req, res) => {
  if (process.env.DISABLE_SYNC === 'true') return res.redirect('/');
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const result = await syncUser(uid, getAccessToken, 30);
  const failed = Object.values(result).some((v) => String(v).startsWith('error'));
  res.redirect('/?sync=' + (failed ? 'error' : 'ok'));
}));

const COOKIE_OPTS = { signed: true, httpOnly: true, sameSite: 'lax', secure: SECURE, maxAge: 365 * 24 * 60 * 60 * 1000 };
const NEXT_OK = new Set(['/', '/compare', '/daily']); // where the group switcher may redirect
const baseUrl = (req) => process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;

const noticePage = (res, status, title, text) =>
  res.status(status).send(shell(title, `
    <div class="wrap"><div class="card center">
      <h1>${esc(title)}</h1><p class="muted">${esc(text)}</p>
      <a class="btn" href="/">Home</a>
    </div></div>`));



// Switch the active group
app.get('/g/:id', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const gid = parseInt(req.params.id, 10);
  if (Number.isInteger(gid) && (await G.getGroupFor(uid, gid))) {
    res.cookie('gid', String(gid), COOKIE_OPTS);
  }
  res.redirect(NEXT_OK.has(req.query.next) ? req.query.next : '/');
}));

// Existing account joins through a group link
app.get('/join-group/:token', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) {
    // Remember the group, finish joining after they open their personal link
    res.cookie('pg', req.params.token, { signed: true, httpOnly: true, sameSite: 'lax', secure: SECURE,maxAge: 60 * 60 * 1000 });
    return res.send(shell('Join a group', `
      <div class="wrap"><div class="card center">
        <h1>Almost there</h1>
        <p class="muted">Open your personal sign-in link to finish joining. You'll be added to the group
        automatically. If you don't have a personal link yet, ask the person who invited you.</p>
      </div></div>`));
  }
  const g = await G.joinByToken(uid, req.params.token);
  if (!g) return noticePage(res, 404, 'Invalid link', 'This group link is no longer valid.');
  res.cookie('gid', String(g.id), COOKIE_OPTS);
  res.redirect('/');
}));

app.post('/groups', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const id = await G.createGroup(uid, req.body.name);
  if (!id) return noticePage(res, 400, 'Group limit reached', 'You have reached the maximum number of groups.');
  res.cookie('gid', String(id), COOKIE_OPTS);
  res.redirect('/groups/' + id);
}));

app.get('/groups/:id', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const gid = parseInt(req.params.id, 10);
  const group = Number.isInteger(gid) ? await G.getGroupFor(uid, gid) : null;
  if (!group) return noticePage(res, 404, 'Not found', 'That group does not exist, or you are not in it.');

  const members = await G.groupMembers(gid);
  const isCreator = group.creator_id === uid;
  const link = `${baseUrl(req)}/join-group/${group.invite_token}`;

  const memberRows = members
    .map((m) => `
      <div class="row item">
        <div>
          <b>${esc(m.display_name)}</b>
          ${m.id === group.creator_id ? '<span class="badge">Creator</span>' : ''}
          ${m.id === uid ? '<span class="badge">You</span>' : ''}
          <div class="muted small">${m.has_device ? 'Device connected' : 'No device connected yet'}</div>
        </div>
        ${isCreator && m.id !== uid && !DEMO ? `
          <form method="POST" action="/groups/${gid}/remove" onsubmit="return confirm('Remove this person from the group?')">
            <input type="hidden" name="user_id" value="${m.id}">
            <button class="btn secondary">Remove</button>
          </form>` : ''}
      </div>`)
    .join('');

  const creatorTools = isCreator && !DEMO ? `
    <div class="card">
      <h2>Invite someone who already has an account</h2>
      <p class="muted">Send them this link. If they aren't signed in, they'll open their personal link first and
      join automatically.</p>
      <input type="text" class="linkbox" readonly value="${esc(link)}" onclick="this.select()">
      <form method="POST" action="/groups/${gid}/rotate" style="margin-top:.6rem">
        <button class="btn secondary">Make a new link</button>
      </form>
    </div>
    <div class="card">
      <h2>Add someone new</h2>
      <p class="muted">Creates their account and adds them here. You'll get one link to send them.</p>
      <form method="POST" action="/groups/${gid}/add" class="row">
        <input type="text" name="name" placeholder="Their name" maxlength="50" required>
        <button class="btn">Add</button>
      </form>
    </div>` : '';

  const leaveOrDelete = DEMO ? '' : isCreator
    ? `<form method="POST" action="/groups/${gid}/delete" onsubmit="return confirm('Delete this group for everyone?')">
         <button class="btn danger">Delete group</button></form>`
    : `<form method="POST" action="/groups/${gid}/leave" onsubmit="return confirm('Leave this group?')">
         <button class="btn danger">Leave group</button></form>`;

  res.send(shell(group.name, `
    <div class="wrap">
      <div class="topbar"><a href="/">&larr; Home</a></div>
      <h1>${esc(group.name)}</h1>
      <p class="muted">Everyone in this group can see each other's stats. Leaving a group hides your stats
      from it but doesn't delete your data.</p>
      <h2 class="section">Members</h2>
      <div class="card">${memberRows}</div>
      ${creatorTools}
      ${leaveOrDelete}
    </div>`));
}));

// Creator adds a brand-new person; shows their personal link once
app.post('/groups/:id/add', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const gid = parseInt(req.params.id, 10);
  const result = Number.isInteger(gid) ? await G.addNewPerson(uid, gid, req.body.name) : { error: 'Not found.' };
  if (result.error) return noticePage(res, 400, 'Could not add person', result.error);

  const link = `${baseUrl(req)}/join/${result.token}`;
  res.send(shell('Person added', `
    <div class="wrap"><div class="card">
      <h1>${esc(result.name)} is in the group</h1>
      <p class="muted">Send them this link privately. It signs them in and puts them in the group. Treat it like a
      password: anyone with it can act as them. After signing in, they should connect their own devices from
      their own phone or computer.</p>
      <input type="text" class="linkbox" readonly value="${esc(link)}" onclick="this.select()">
      <p style="margin-top:1rem"><a class="btn" href="/groups/${gid}">Back to the group</a></p>
    </div></div>`));
}));

const groupAction = (fn, after) =>
  wrap(async (req, res) => {
    const uid = currentUserId(req);
    const gid = parseInt(req.params.id, 10);
    if (!uid || !Number.isInteger(gid)) return res.redirect('/');
    await fn(uid, gid, req);
    res.redirect(after(gid));
  });

app.post('/groups/:id/rotate', groupAction((uid, gid) => G.rotateInvite(uid, gid), (gid) => '/groups/' + gid));
app.post('/groups/:id/remove', groupAction((uid, gid, req) => G.removeMember(uid, gid, parseInt(req.body.user_id, 10)), (gid) => '/groups/' + gid));
app.post('/groups/:id/leave', groupAction((uid, gid) => G.leaveGroup(uid, gid), () => '/'));
app.post('/groups/:id/delete', groupAction((uid, gid) => G.deleteGroup(uid, gid), () => '/'));

registerPages(app, {
  pool, wrap, currentUserId, G, METRICS, shiftDay, validDay, getMostImproved, getStreaks,
});

// ---------- error handler ----------
app.use((err, req, res, next) => {
  console.error(err.response?.data || err);
  res.status(500).send('Something went wrong. Check the server logs.');
});

const SYNC_ENABLED = process.env.DISABLE_SYNC !== 'true';

app.listen(PORT, () => {
  console.log(`Running on http://localhost:${PORT}`);
  console.log('Database host:', new URL(process.env.DATABASE_URL).host);
  if (SYNC_ENABLED) syncAll().catch(console.error);
});

if (SYNC_ENABLED) cron.schedule('0 */6 * * *', () => syncAll().catch(console.error));