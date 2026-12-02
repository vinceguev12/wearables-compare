require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');
const crypto = require('crypto');
const { pool, encrypt, decrypt } = require('./db');
const { syncUser } = require('./sync');
const cron = require('node-cron');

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
      <p>This app is invite-only. Ask the person who invited you for your personal link.</p>`);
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

// Fixed list: column names come from here, never from user input.
const METRICS = {
  hrv:   { label: 'HRV (ms)',         col: 'hrv_ms',        div: 1,    higherIsBetter: true  },
  rhr:   { label: 'Resting HR (bpm)', col: 'resting_hr',    div: 1,    higherIsBetter: false },
  sleep: { label: 'Sleep (hrs)',      col: 'sleep_seconds', div: 3600, higherIsBetter: true  },
  deep:  { label: 'Deep sleep (hrs)', col: 'deep_seconds',  div: 3600, higherIsBetter: true  },
  rem:   { label: 'REM sleep (hrs)',  col: 'rem_seconds',   div: 3600, higherIsBetter: true  },
};

app.get('/compare', wrap(async (req, res) => {
  if (!currentUserId(req)) return res.redirect('/');

  const key = METRICS[req.query.metric] ? req.query.metric : 'hrv';
  const m = METRICS[key];
  const requested = parseInt(req.query.days, 10);
  const days = [7, 14, 30].includes(requested) ? requested : 7;

  const board = await pool.query(
    `SELECT u.display_name, d.provider,
            AVG(d.${m.col})::numeric / ${m.div} AS value,
            COUNT(d.${m.col}) AS n
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL
     GROUP BY u.id, u.display_name, d.provider
     ORDER BY value ${m.higherIsBetter ? 'DESC' : 'ASC'}`,
    [days]
  );

  const trend = await pool.query(
    `SELECT u.display_name, d.provider, to_char(d.day, 'YYYY-MM-DD') AS day,
            d.${m.col}::numeric / ${m.div} AS value
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL
     ORDER BY d.day`,
    [days]
  );

  const latest = await pool.query(`SELECT to_char(MAX(day), 'YYYY-MM-DD') AS d FROM daily_metrics`);

  // Shape the data for Chart.js
  const label = (r) => `${r.display_name} (${r.provider === 'whoop' ? 'Whoop' : 'Oura'})`;
  const round = (v) => Number(Number(v).toFixed(2));

  const dates = [...new Set(trend.rows.map((r) => r.day))];
  const series = {};
  for (const r of trend.rows) {
    (series[label(r)] ||= {})[r.day] = round(r.value);
  }

  const payload = JSON.stringify({
    metric: m.label,
    bar: { labels: board.rows.map(label), values: board.rows.map((r) => round(r.value)) },
    line: {
      labels: dates,
      datasets: Object.entries(series).map(([name, byDay]) => ({
        label: name,
        data: dates.map((d) => byDay[d] ?? null),
        spanGaps: true,
        tension: 0.3,
      })),
    },
  }).replace(/</g, '\\u003c'); // keeps names from breaking out of the <script> tag

  const metricLinks = Object.entries(METRICS)
    .map(([k, v]) =>
      k === key
        ? `<span class="pill on">${v.label}</span>`
        : `<a class="pill" href="/compare?metric=${k}&days=${days}">${v.label}</a>`)
    .join('');

  const dayLinks = [7, 14, 30]
    .map((d) =>
      d === days
        ? `<span class="pill on">${d} days</span>`
        : `<a class="pill" href="/compare?metric=${key}&days=${d}">${d} days</a>`)
    .join('');

  const tableRows = board.rows
    .map((r, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${esc(r.display_name)}</td>
        <td>${r.provider === 'whoop' ? 'Whoop' : 'Oura'}</td>
        <td><b>${Number(r.value).toFixed(1)}</b></td>
        <td>${r.n}</td>
      </tr>`)
    .join('');

  const barHeight = Math.max(160, board.rows.length * 48);

  const charts = board.rows.length
    ? `
      <div class="card">
        <h2>Average ${m.label}, last ${days} days</h2>
        <p class="legend">
          <span class="dot" style="background:#f28e2b"></span> Whoop
          <span class="dot" style="background:#2a9d8f"></span> Oura
        </p>
        <div style="height:${barHeight}px"><canvas id="bar"></canvas></div>
      </div>
      <div class="card">
        <h2>Daily trend</h2>
        <div style="height:340px"><canvas id="line"></canvas></div>
      </div>
      <div class="card">
        <table>
          <tr><th>#</th><th>Name</th><th>Device</th><th>${m.label}</th><th>Days of data</th></tr>
          ${tableRows}
        </table>
      </div>
      <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
      <script>
        var data = ${payload};
        var whoop = '#f28e2b', oura = '#2a9d8f';
        new Chart(document.getElementById('bar'), {
          type: 'bar',
          data: {
            labels: data.bar.labels,
            datasets: [{
              label: data.metric,
              data: data.bar.values,
              backgroundColor: data.bar.labels.map(function (l) {
                return l.endsWith('(Whoop)') ? whoop : oura;
              }),
              borderRadius: 6
            }]
          },
          options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } }
          }
        });
        new Chart(document.getElementById('line'), {
          type: 'line',
          data: data.line,
          options: {
            responsive: true,
            maintainAspectRatio: false,
            elements: { point: { radius: 2 } },
            scales: { y: { beginAtZero: false, title: { display: true, text: data.metric } } }
          }
        });
      </script>`
    : '<div class="card">No data yet. Connect a device and click Sync on the home page.</div>';

  res.send(`
    <!doctype html>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Leaderboard</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1a1a1a;
             max-width: 820px; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
      h1 { margin: .5rem 0; }
      h2 { font-size: 1.05rem; margin: 0 0 .5rem; }
      .card { background: #fff; border-radius: 12px; padding: 1rem 1.25rem; margin: 1rem 0;
              box-shadow: 0 1px 3px rgba(0,0,0,.08); }
      .pill { display: inline-block; padding: 6px 12px; margin: 0 6px 6px 0; border-radius: 999px;
              background: #e8eaee; color: #333; text-decoration: none; font-size: .9rem; }
      .pill.on { background: #1a1a1a; color: #fff; }
      .legend { font-size: .85rem; color: #555; margin: 0 0 .5rem; }
      .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin: 0 4px 0 10px; }
      table { border-collapse: collapse; width: 100%; }
      th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eee; }
      th { background: #fafafa; }
      .note { color: #666; font-size: .85rem; }
    </style>
    <p><a href="/">&larr; Home</a></p>
    <h1>Leaderboard</h1>
    <div>${metricLinks}</div>
    <div>${dayLinks}</div>
    ${charts}
    <p class="note">
      ${m.higherIsBetter ? 'Higher is better.' : 'Lower is better.'}
      Latest data: ${latest.rows[0].d || 'none yet'}.
      Devices measure these differently: Whoop's resting HR comes from its recovery calculation, Oura's is its
      lowest reading during sleep, and the two sample HRV differently. Compare trends across people, and be
      careful reading small gaps between a Whoop and an Oura user.
    </p>
  `);
}));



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
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  res.redirect('/');
}));

async function syncAll() {
  const { rows } = await pool.query('SELECT DISTINCT user_id FROM connections');
  for (const r of rows) {
    const result = await syncUser(r.user_id, getAccessToken, 7);
    console.log(`[sync] user ${r.user_id}:`, JSON.stringify(result));
  }
}

// ---------- error handler ----------
app.use((err, req, res, next) => {
  console.error(err.response?.data || err);
  res.status(500).send('Something went wrong. Check the server logs.');
});

app.listen(PORT, () => {
  console.log(`Running on http://localhost:${PORT}`);
  syncAll().catch(console.error); // one sync at startup
});

// Then every 6 hours
cron.schedule('0 */6 * * *', () => syncAll().catch(console.error));