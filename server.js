require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');
const crypto = require('crypto');
const { pool, encrypt, decrypt } = require('./db');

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

async function getAccessToken(userId, provider) {
  const { rows } = await pool.query(
    'SELECT access_token_enc FROM connections WHERE user_id = $1 AND provider = $2',
    [userId, provider]
  );
  return rows.length ? decrypt(rows[0].access_token_enc) : null;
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
      : '<a href="/auth/oura">Connect Oura</a>'}</p>`);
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

// ---------- error handler ----------
app.use((err, req, res, next) => {
  console.error(err.response?.data || err);
  res.status(500).send('Something went wrong. Check the server logs.');
});

app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));