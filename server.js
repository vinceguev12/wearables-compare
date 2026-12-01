require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');
const crypto = require('crypto');
const { pool, encrypt, decrypt } = require('./db');
const { syncUser } = require('./sync');

const app = express();
const PORT = 3000;

app.use(express.urlencoded({ extended: false }));
app.use(cookieParser(process.env.SESSION_SECRET));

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
app.get('/', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) {
    return res.send(`
      <h1>Wearables Compare</h1>
      <form method="POST" action="/login">
        <input name="name" placeholder="Your name" required maxlength="50">
        <button>Start</button>
      </form>`);
  }

  const u = await pool.query('SELECT display_name FROM users WHERE id = $1', [uid]);
  if (!u.rows.length) {
    res.clearCookie('uid');
    return res.redirect('/');
  }
  const c = await pool.query('SELECT provider FROM connections WHERE user_id = $1', [uid]);
  const connected = new Set(c.rows.map((r) => r.provider));

  res.send(`
    <h1>Hi, ${esc(u.rows[0].display_name)}</h1>
    <p>Whoop: ${connected.has('whoop')
      ? '✅ connected — <a href="/whoop/test">view data</a>'
      : '<a href="/auth/whoop">Connect Whoop</a>'}</p>
    <p>Oura: ${connected.has('oura')
      ? '✅ connected — <a href="/oura/test">view data</a>'
      : '<a href="/auth/oura">Connect Oura</a>'}</p>
      <form method="POST" action="/sync"><button>Sync last 30 days</button></form>
      <p><a href="/compare">Compare everyone</a></p>
    `);
      
}));

app.post('/login', wrap(async (req, res) => {
  const name = (req.body.name || '').trim().slice(0, 50);
  if (!name) return res.redirect('/');
  const { rows } = await pool.query(
    'INSERT INTO users (display_name) VALUES ($1) RETURNING id',
    [name]
  );
  res.cookie('uid', String(rows[0].id), {
    signed: true,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  res.redirect('/');
}));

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

// ---------- test routes (read tokens from the database) ----------
app.get('/whoop/test', wrap(async (req, res) => {
  const uid = currentUserId(req);
  const token = uid && (await getAccessToken(uid, 'whoop'));
  if (!token) return res.redirect('/');
  const { data } = await axios.get(`${WHOOP_API}/recovery`, {
    headers: { Authorization: `Bearer ${token}` },
    params: { limit: 5 },
  });
  res.json(data);
}));

app.get('/oura/test', wrap(async (req, res) => {
  const uid = currentUserId(req);
  const token = uid && (await getAccessToken(uid, 'oura'));
  if (!token) return res.redirect('/');
  const fmt = (d) => d.toISOString().slice(0, 10);
  const { data } = await axios.get(`${OURA_API}/sleep`, {
    headers: { Authorization: `Bearer ${token}` },
    params: {
      start_date: fmt(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)),
      end_date: fmt(new Date()),
    },
  });
  res.json(data);
}));

app.post('/sync', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const result = await syncUser(uid, getAccessToken, 30);
  res.json(result);
}));

// Metrics people can rank by. The column name comes from this fixed list,
// never from user input, so the query below can't be injected into.
const METRICS = {
  hrv:   { label: 'HRV (ms)',        col: 'hrv_ms',        higherIsBetter: true,  fmt: (v) => v.toFixed(1) },
  rhr:   { label: 'Resting HR (bpm)', col: 'resting_hr',   higherIsBetter: false, fmt: (v) => v.toFixed(1) },
  sleep: { label: 'Sleep (hrs)',     col: 'sleep_seconds', higherIsBetter: true,  fmt: (v) => (v / 3600).toFixed(1) },
  deep:  { label: 'Deep sleep (hrs)', col: 'deep_seconds', higherIsBetter: true,  fmt: (v) => (v / 3600).toFixed(1) },
  rem:   { label: 'REM sleep (hrs)', col: 'rem_seconds',   higherIsBetter: true,  fmt: (v) => (v / 3600).toFixed(1) },
};

app.get('/compare', wrap(async (req, res) => {
  if (!currentUserId(req)) return res.redirect('/');

  const key = METRICS[req.query.metric] ? req.query.metric : 'hrv';
  const m = METRICS[key];
  const requested = parseInt(req.query.days, 10);
  const days = [7, 14, 30].includes(requested) ? requested : 7;

  const { rows } = await pool.query(
    `SELECT u.display_name, d.provider, AVG(d.${m.col}) AS value, COUNT(d.${m.col}) AS n
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL
     GROUP BY u.id, u.display_name, d.provider
     ORDER BY value ${m.higherIsBetter ? 'DESC' : 'ASC'}`,
    [days]
  );

  const metricLinks = Object.entries(METRICS)
    .map(([k, v]) =>
      k === key ? `<b>${v.label}</b>` : `<a href="/compare?metric=${k}&days=${days}">${v.label}</a>`)
    .join(' &nbsp;|&nbsp; ');

  const dayLinks = [7, 14, 30]
    .map((d) => (d === days ? `<b>${d} days</b>` : `<a href="/compare?metric=${key}&days=${d}">${d} days</a>`))
    .join(' &nbsp;|&nbsp; ');

  const body = rows.length
    ? rows.map((r, i) => `
        <tr>
          <td>${i + 1}</td>
          <td>${esc(r.display_name)}</td>
          <td>${r.provider === 'whoop' ? 'Whoop' : 'Oura'}</td>
          <td><b>${m.fmt(Number(r.value))}</b></td>
          <td>${r.n}</td>
        </tr>`).join('')
    : '<tr><td colspan="5">No data yet. Connect a device and click Sync on the home page.</td></tr>';

  res.send(`
    <style>
      body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
      table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
      th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #ddd; }
      th { background: #f5f5f5; }
      .note { color: #666; font-size: 0.9rem; }
    </style>
    <p><a href="/">&larr; Home</a></p>
    <h1>Leaderboard</h1>
    <p>${metricLinks}</p>
    <p>Average over the last: ${dayLinks}</p>
    <table>
      <tr><th>#</th><th>Name</th><th>Device</th><th>${m.label}</th><th>Days of data</th></tr>
      ${body}
    </table>
    <p class="note">
      ${m.higherIsBetter ? 'Higher is better.' : 'Lower is better.'}
      Devices measure these differently: Whoop's resting HR comes from its recovery calculation, while Oura's is
      its lowest reading during sleep, and the two sample HRV differently. Compare trends across people, and be
      careful reading small gaps between a Whoop and an Oura user. Check "Days of data" before trusting an average.
    </p>
  `);
}));

// ---------- error handler ----------
app.use((err, req, res, next) => {
  console.error(err.response?.data || err);
  res.status(500).send('Something went wrong. Check the server logs.');
});

app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));