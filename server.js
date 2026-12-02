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

const app = express();
const PORT = 3000;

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



// Fixed list: column names come from here, never from user input.
const METRICS = {
  hrv:   { label: 'HRV (ms)',         col: 'hrv_ms',        div: 1,    higherIsBetter: true  },
  rhr:   { label: 'Resting HR (bpm)', col: 'resting_hr',    div: 1,    higherIsBetter: false },
  sleep: { label: 'Sleep (hrs)',      col: 'sleep_seconds', div: 3600, higherIsBetter: true  },
  deep:  { label: 'Deep sleep (hrs)', col: 'deep_seconds',  div: 3600, higherIsBetter: true  },
  rem:   { label: 'REM sleep (hrs)',  col: 'rem_seconds',   div: 3600, higherIsBetter: true  },
};

app.get('/compare', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const ctx = await G.groupContext(uid, req.signedCookies.gid);
  if (!ctx) return res.redirect('/');
  const ids = ctx.ids;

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
     WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL AND d.user_id = ANY($2::int[])     GROUP BY u.id, u.display_name, d.provider
     ORDER BY value ${m.higherIsBetter ? 'DESC' : 'ASC'}`,
    [days, ids]
  );

  const trend = await pool.query(
    `SELECT u.display_name, d.provider, to_char(d.day, 'YYYY-MM-DD') AS day,
            d.${m.col}::numeric / ${m.div} AS value
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL AND d.user_id = ANY($2::int[])     ORDER BY d.day`,
    [days, ids]
  );

  const latest = await pool.query(
    `SELECT to_char(MAX(day), 'YYYY-MM-DD') AS d FROM daily_metrics WHERE user_id = ANY($1::int[])`, [ids]);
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
    <p><a href="/">&larr; Home</a> &nbsp;|&nbsp; <a href="/daily">Daily view</a></p>
    <h1>Leaderboard</h1>
    ${groupBar(ctx, '/compare')}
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

// Band colors for recovery (Whoop) and readiness (Oura)
function recoveryColor(provider, v) {
  if (v == null) return '#bbb';
  const [low, mid] = provider === 'whoop' ? [34, 67] : [70, 85];
  return v < low ? '#d9534f' : v < mid ? '#e8b730' : '#2e9e5b';
}

// A ring gauge drawn as SVG: grey track, colored arc, number in the middle
function ring({ value, max, label, color, display }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const pct = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  const arc = pct > 0
    ? `<circle cx="50" cy="50" r="${r}" fill="none" stroke="${color}" stroke-width="9"
               stroke-linecap="round" stroke-dasharray="${(c * pct).toFixed(1)} ${c.toFixed(1)}"
               transform="rotate(-90 50 50)"/>`
    : '';
  return `
    <div class="ring">
      <svg viewBox="0 0 100 100" width="110" height="110">
        <circle cx="50" cy="50" r="${r}" fill="none" stroke="#e8eaee" stroke-width="9"/>
        ${arc}
        <text x="50" y="56" text-anchor="middle" font-size="20" font-weight="700" fill="#1a1a1a">${display}</text>
      </svg>
      <div class="ring-label">${label}</div>
    </div>`;
}

app.get('/daily', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const ctx = await G.groupContext(uid, req.signedCookies.gid);
  if (!ctx) return res.redirect('/');
  const ids = ctx.ids;

  const key = METRICS[req.query.metric] ? req.query.metric : 'hrv';
  const m = METRICS[key];

  const latestRes = await pool.query(
    `SELECT to_char(MAX(day), 'YYYY-MM-DD') AS d FROM daily_metrics WHERE user_id = ANY($1::int[])`, [ids]);  const latest = latestRes.rows[0].d;
  if (!latest) return res.send('No data yet. <a href="/">Home</a>');

  const day = validDay(req.query.date) ? req.query.date : latest;

  // Every metric for the chosen day (for the table)
  const all = await pool.query(
        `SELECT u.display_name, d.provider, d.resting_hr, d.hrv_ms,
            d.sleep_seconds, d.deep_seconds, d.rem_seconds,
            d.recovery_score, d.sleep_score, d.strain, d.activity_score
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day = $1::date AND d.user_id = ANY($2::int[])
     ORDER BY u.display_name, d.provider`,
    [day, ids]
  );

  // The selected metric for that day, plus each person's own prior-30-day average
  const sel = await pool.query(
    `SELECT u.display_name, d.provider,
            d.${m.col}::numeric / ${m.div} AS value,
            (SELECT AVG(x.${m.col}) FROM daily_metrics x
              WHERE x.user_id = d.user_id AND x.provider = d.provider
                AND x.day < d.day AND x.day >= d.day - 30
                AND x.${m.col} IS NOT NULL)::numeric / ${m.div} AS baseline
     FROM daily_metrics d
     JOIN users u ON u.id = d.user_id
     WHERE d.day = $1::date AND d.${m.col} IS NOT NULL AND d.user_id = ANY($2::int[])`,
    [day, ids]
  );

  const dev = (p) => (p === 'whoop' ? 'Whoop' : 'Oura');
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const round = (v) => Math.round(v * 100) / 100;

  const rows = sel.rows.map((r) => {
    const value = num(r.value);
    const base = num(r.baseline);
    return {
      label: `${r.display_name} (${dev(r.provider)})`,
      provider: r.provider,
      value,
      pct: base ? ((value - base) / base) * 100 : null,
    };
  });

  const byValue = [...rows].sort((a, b) => (m.higherIsBetter ? b.value - a.value : a.value - b.value));
  const withPct = rows
    .filter((r) => r.pct !== null)
    .sort((a, b) => (m.higherIsBetter ? b.pct - a.pct : a.pct - b.pct));

  const payload = JSON.stringify({
    metric: m.label,
    higherIsBetter: m.higherIsBetter,
    raw: {
      labels: byValue.map((r) => r.label),
      values: byValue.map((r) => round(r.value)),
      providers: byValue.map((r) => r.provider),
    },
    rel: { labels: withPct.map((r) => r.label), values: withPct.map((r) => round(r.pct)) },
  }).replace(/</g, '\\u003c');

  const hrs = (s) => (s == null ? '–' : (s / 3600).toFixed(1));
  const f1 = (v) => (v == null ? '–' : Number(v).toFixed(1));
    const fmtScore = (v, unit) => (v == null ? '–' : Math.round(Number(v)) + unit);

  const cards = all.rows
    .map((r) => {
      const w = r.provider === 'whoop';
      const rec = num(r.recovery_score);
      const slp = num(r.sleep_score);
      const rings = [
        ring({
          value: rec, max: 100,
          label: w ? 'Recovery' : 'Readiness',
          color: recoveryColor(r.provider, rec),
          display: fmtScore(rec, w ? '%' : ''),
        }),
        ring({
          value: slp, max: 100,
          label: w ? 'Sleep' : 'Sleep score',
          color: '#6c7bd9',
          display: fmtScore(slp, w ? '%' : ''),
        }),
        w
          ? ring({
              value: num(r.strain), max: 21,
              label: 'Strain',
              color: '#3a86d9',
              display: r.strain == null ? '–' : Number(r.strain).toFixed(1),
            })
          : ring({
              value: num(r.activity_score), max: 100,
              label: 'Activity',
              color: '#3a86d9',
              display: fmtScore(num(r.activity_score), ''),
            }),
      ].join('');
      return `
        <div class="card">
          <h2>${esc(r.display_name)} <span class="badge">${w ? 'Whoop' : 'Oura'}</span></h2>
          <div class="rings">${rings}</div>
        </div>`;
    })
    .join('');

  const ringsSection = all.rows.length
    ? `<h2 class="section">Scores for ${day}</h2>
       ${cards}
       <p class="note">These are each app's own scores, calculated differently by Whoop and Oura, so
       compare them within a device rather than across devices.</p>`
    : '';

  const tableRows = all.rows
    .map((r) => `
      <tr>
        <td>${esc(r.display_name)}</td>
        <td>${dev(r.provider)}</td>
        <td>${f1(r.hrv_ms)}</td>
        <td>${f1(r.resting_hr)}</td>
        <td>${hrs(r.sleep_seconds)}</td>
        <td>${hrs(r.deep_seconds)}</td>
        <td>${hrs(r.rem_seconds)}</td>
      </tr>`)
    .join('');

  const prev = shiftDay(day, -1);
  const next = shiftDay(day, 1);
  const nav = `
    <a class="pill" href="/daily?date=${prev}&metric=${key}">&larr; ${prev}</a>
    <span class="pill on">${day}</span>
    ${day < latest ? `<a class="pill" href="/daily?date=${next}&metric=${key}">${next} &rarr;</a>` : ''}
    ${day < latest ? `<a class="pill" href="/daily?metric=${key}">Latest</a>` : ''}`;

  const metricLinks = Object.entries(METRICS)
    .map(([k, v]) =>
      k === key
        ? `<span class="pill on">${v.label}</span>`
        : `<a class="pill" href="/daily?date=${day}&metric=${k}">${v.label}</a>`)
    .join('');

  const rawHeight = Math.max(160, rows.length * 48);
  const relHeight = Math.max(160, withPct.length * 48);

  const body = rows.length
    ? `
      <div class="card">
        <h2>${m.label} on ${day}</h2>
        <p class="legend">
          <span class="dot" style="background:#f28e2b"></span> Whoop
          <span class="dot" style="background:#2a9d8f"></span> Oura
        </p>
        <div style="height:${rawHeight}px"><canvas id="raw"></canvas></div>
      </div>
      ${withPct.length ? `
      <div class="card">
        <h2>Compared with each person's own 30-day average</h2>
        <p class="legend">
          <span class="dot" style="background:#2e9e5b"></span> Favorable
          <span class="dot" style="background:#d9534f"></span> Unfavorable
        </p>
        <div style="height:${relHeight}px"><canvas id="rel"></canvas></div>
      </div>` : ''}
      <div class="card">
        <table>
          <tr><th>Name</th><th>Device</th><th>HRV (ms)</th><th>Resting HR</th>
              <th>Sleep (hrs)</th><th>Deep (hrs)</th><th>REM (hrs)</th></tr>
          ${tableRows}
        </table>
      </div>
      <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
      <script>
        var data = ${payload};
        var whoop = '#f28e2b', oura = '#2a9d8f', good = '#2e9e5b', bad = '#d9534f';
        new Chart(document.getElementById('raw'), {
          type: 'bar',
          data: {
            labels: data.raw.labels,
            datasets: [{
              data: data.raw.values,
              backgroundColor: data.raw.providers.map(function (p) { return p === 'whoop' ? whoop : oura; }),
              borderRadius: 6
            }]
          },
          options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false,
                     plugins: { legend: { display: false } } }
        });
        if (data.rel.labels.length) {
          new Chart(document.getElementById('rel'), {
            type: 'bar',
            data: {
              labels: data.rel.labels,
              datasets: [{
                data: data.rel.values,
                backgroundColor: data.rel.values.map(function (v) {
                  var fav = data.higherIsBetter ? v >= 0 : v <= 0;
                  return fav ? good : bad;
                }),
                borderRadius: 6
              }]
            },
            options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false,
                       plugins: { legend: { display: false } },
                       scales: { x: { title: { display: true, text: '% vs own 30-day average' } } } }
          });
        }
      </script>`
    : '<div class="card">No data for this day. Try another date.</div>';

  res.send(`
    <!doctype html>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Daily comparison</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1a1a1a;
             max-width: 820px; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
      h1 { margin: .5rem 0; }
      h2 { font-size: 1.05rem; margin: 0 0 .5rem; }
      .card { background: #fff; border-radius: 12px; padding: 1rem 1.25rem; margin: 1rem 0;
              box-shadow: 0 1px 3px rgba(0,0,0,.08); overflow-x: auto; }
      .pill { display: inline-block; padding: 6px 12px; margin: 0 6px 6px 0; border-radius: 999px;
              background: #e8eaee; color: #333; text-decoration: none; font-size: .9rem; }
      .pill.on { background: #1a1a1a; color: #fff; }
      .legend { font-size: .85rem; color: #555; margin: 0 0 .5rem; }
      .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin: 0 4px 0 10px; }
      table { border-collapse: collapse; width: 100%; }
      th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eee; white-space: nowrap; }
      th { background: #fafafa; }
      .note { color: #666; font-size: .85rem; }
      .rings { display: flex; flex-wrap: wrap; justify-content: space-around; gap: 12px; }
      .ring { text-align: center; }
      .ring-label { font-size: .85rem; color: #555; margin-top: 2px; }
      .badge { font-size: .7rem; padding: 2px 8px; border-radius: 999px; background: #e8eaee;
               color: #333; vertical-align: middle; margin-left: 6px; font-weight: 600; }
      .section { margin: 1.25rem 0 0; }
    </style>
    <p><a href="/">&larr; Home</a> &nbsp;|&nbsp; <a href="/compare">Multi-day leaderboard</a></p>
    <h1>Daily comparison</h1>
    ${groupBar(ctx, '/daily')}
    <div>${nav}</div>
    <div>${metricLinks}</div>
    ${ringsSection}
    ${body}
    <p class="note">
      A "day" is the day you woke up. Some people won't appear for a given day yet: Whoop scores recovery
      after waking, and Oura data arrives when the ring syncs to the phone. The "vs own average" chart compares
      each person with their own previous 30 days (excluding that day), which is fairer across devices than
      comparing raw numbers. People with no history yet have no bar there.
    </p>
  `);
}));

const SHELL_CSS = `
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
         background: #f6f7f9; color: #1a1a1a; }
  .wrap { max-width: 820px; margin: 0 auto; padding: 1rem 1rem 3rem; }
  .topbar { display: flex; justify-content: space-between; align-items: center; padding: .5rem 0 1rem; }
  .brand { font-weight: 700; }
  .topbar a { color: #555; font-size: .9rem; text-decoration: none; }
  h1 { font-size: 1.8rem; margin: .25rem 0 1rem; }
  h2 { font-size: 1.05rem; margin: 0; }
  h2.section { margin: 1.5rem 0 .6rem; font-size: .8rem; text-transform: uppercase;
               letter-spacing: .08em; color: #777; }
  .card { background: #fff; border-radius: 14px; padding: 1rem 1.25rem; margin: 0 0 12px;
          box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .center { text-align: center; padding: 2.5rem 1.25rem; margin-top: 3rem; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-bottom: 12px; }
  .grid .card { margin: 0; }
  .muted { color: #666; margin: .4rem 0 .8rem; font-size: .92rem; }
  .small { font-size: .8rem; margin: 0; }
  .status { font-size: .75rem; font-weight: 600; padding: 3px 10px; border-radius: 999px; }
  .status.on { background: #e3f4ea; color: #1e7a45; }
  .status.off { background: #eceef1; color: #666; }
  .btn { display: inline-block; padding: 9px 16px; border: 0; border-radius: 10px; background: #1a1a1a;
         color: #fff; font: inherit; font-size: .92rem; text-decoration: none; cursor: pointer; }
  .btn.secondary { background: #e8eaee; color: #222; }
  .banner { padding: 10px 14px; border-radius: 10px; margin-bottom: 12px; font-size: .92rem; }
  .banner.ok { background: #e3f4ea; color: #1e7a45; }
  .banner.err { background: #fdeaea; color: #a33; }
  .tile { display: block; background: #fff; border-radius: 14px; padding: 1rem 1.25rem;
          text-decoration: none; color: inherit; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .tile b { display: block; margin-bottom: .25rem; }
  .tile span { color: #666; font-size: .9rem; }
  .tile:hover { box-shadow: 0 2px 8px rgba(0,0,0,.14); }
  .rings { display: flex; flex-wrap: wrap; justify-content: space-around; gap: 12px; margin-top: .5rem; }
  .ring { text-align: center; }
  .ring-label { font-size: .85rem; color: #555; margin-top: 2px; }
  .item { padding: 10px 0; border-top: 1px solid #f0f0f0; }
  .item:first-of-type { border-top: 0; }
  .badge { font-size: .7rem; padding: 2px 8px; border-radius: 999px; background: #e8eaee;
           color: #333; vertical-align: middle; margin-left: 4px; font-weight: 600; }
  .score { font-weight: 700; font-size: 1.1rem; }
  .score.up { color: #1e7a45; }
  .score.down { color: #a33; }
  .streak { font-weight: 700; font-size: 1.1rem; white-space: nowrap; }
  .pill { display: inline-block; padding: 6px 12px; margin: 0 6px 6px 0; border-radius: 999px;
          background: #e8eaee; color: #333; text-decoration: none; font-size: .9rem; }
  .pill.on { background: #1a1a1a; color: #fff; }
  input[type=text] { padding: 9px 12px; border: 1px solid #d5d8de; border-radius: 10px;
                     font: inherit; min-width: 0; flex: 1; }
  .linkbox { width: 100%; }
  .btn.danger { background: #fdeaea; color: #a33; }
`;

function shell(title, inner) {
  return `<!doctype html>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${esc(title)}</title>
    <style>${SHELL_CSS}</style>
    ${inner}`;
}

// The three rings for one device's day (same layout as the daily page)
function scoreRings(r) {
  const w = r.provider === 'whoop';
  const n = (v) => (v == null ? null : Number(v));
  const show = (v, unit) => (v == null ? '–' : Math.round(Number(v)) + unit);
  const rec = n(r.recovery_score);
  const slp = n(r.sleep_score);
  return [
    ring({ value: rec, max: 100, label: w ? 'Recovery' : 'Readiness',
           color: recoveryColor(r.provider, rec), display: show(rec, w ? '%' : '') }),
    ring({ value: slp, max: 100, label: w ? 'Sleep' : 'Sleep score',
           color: '#6c7bd9', display: show(slp, w ? '%' : '') }),
    w
      ? ring({ value: n(r.strain), max: 21, label: 'Strain', color: '#3a86d9',
               display: r.strain == null ? '–' : Number(r.strain).toFixed(1) })
      : ring({ value: n(r.activity_score), max: 100, label: 'Activity', color: '#3a86d9',
               display: show(n(r.activity_score), '') }),
  ].join('');
}

app.get('/', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) {
    return res.send(shell('FITD', `
      <div class="wrap">
        <div class="card center">
          <h1>FITD</h1>
          <p class="muted">This app is invite-only. Ask the person who invited you for your personal link.</p>
        </div>
      </div>`));
  }

  const u = await pool.query('SELECT display_name FROM users WHERE id = $1', [uid]);
  if (!u.rows.length) {
    res.clearCookie('uid');
    return res.redirect('/');
  }

  const c = await pool.query('SELECT provider FROM connections WHERE user_id = $1', [uid]);
  const connected = new Set(c.rows.map((r) => r.provider));

  const latest = await pool.query(
    `SELECT DISTINCT ON (provider) provider, to_char(day, 'YYYY-MM-DD') AS day,
            recovery_score, sleep_score, strain, activity_score
     FROM daily_metrics WHERE user_id = $1
     ORDER BY provider, day DESC`,
    [uid]
  );

      const ctx = await G.groupContext(uid, req.signedCookies.gid);
  const [improved, streaks] = await Promise.all([getMostImproved(ctx.ids), getStreaks(ctx.ids)]);

  const groupList = ctx.groups
    .map((g) => `
      <div class="row item">
        <div>
          <b>${esc(g.name)}</b>${g.id === ctx.current.id ? ' <span class="badge">Active</span>' : ''}
          <div class="muted small">${g.member_count} ${g.member_count === 1 ? 'person' : 'people'}</div>
        </div>
        <div>
          ${g.id === ctx.current.id ? '' : `<a class="btn secondary" href="/g/${g.id}?next=/">Switch</a>`}
          <a class="btn secondary" href="/groups/${g.id}">Manage</a>
        </div>
      </div>`)
    .join('');

  const dev = (p) => (p === 'whoop' ? 'Whoop' : 'Oura');
  const medals = ['🥇', '🥈', '🥉'];
  const signed = (v) => (v == null ? '–' : (v > 0 ? '+' : '') + v.toFixed(1) + '%');

  const improvedHtml = improved.length
    ? improved
        .slice(0, 3)
        .map(
          (r, i) => `
          <div class="row item">
            <div>
              <b>${medals[i]} ${esc(r.name)}</b> <span class="badge">${dev(r.provider)}</span>
              <div class="muted small">HRV ${signed(r.parts.hrv)} · Resting HR ${signed(r.parts.rhr)} · Sleep ${signed(r.parts.sleep)}</div>
            </div>
            <div class="score ${r.score >= 0 ? 'up' : 'down'}">${signed(r.score)}</div>
          </div>`
        )
        .join('')
    : '<p class="muted">Not enough data yet. This needs about a week of recent data plus 10 or more earlier days.</p>';

  const streakHtml = streaks.length
    ? [...streaks]
        .sort((a, b) => b.sleep.current - a.sleep.current || b.tracked.current - a.tracked.current)
        .map(
          (s) => `
          <div class="row item">
            <div>
              <b>${esc(s.name)}</b> <span class="badge">${dev(s.provider)}</span>
              <div class="muted small">Tracked ${s.tracked.current} nights in a row · Best: ${s.sleep.best} nights of 7h+, ${s.tracked.best} tracked</div>
            </div>
            <div class="streak">🔥 ${s.sleep.current}<span class="small muted"> nights 7h+</span></div>
          </div>`
        )
        .join('')
    : '<p class="muted">No sleep data yet.</p>';

  const banner =
    req.query.sync === 'ok'
      ? '<div class="banner ok">Sync complete.</div>'
      : req.query.sync === 'error'
      ? '<div class="banner err">Sync finished with errors. If a device keeps failing, reconnect it below.</div>'
      : '';

  const deviceCard = (key, name, blurb) => `
    <div class="card">
      <div class="row">
        <h2>${name}</h2>
        <span class="status ${connected.has(key) ? 'on' : 'off'}">
          ${connected.has(key) ? 'Connected' : 'Not connected'}
        </span>
      </div>
      <p class="muted">${blurb}</p>
      <a class="btn ${connected.has(key) ? 'secondary' : ''}" href="/auth/${key}">
        ${connected.has(key) ? 'Reconnect' : 'Connect ' + name}
      </a>
    </div>`;

  const syncCard = connected.size
    ? `<div class="card row">
         <div>
           <h2>Sync data</h2>
           <p class="muted" style="margin-bottom:0">Data also syncs automatically every 6 hours.</p>
         </div>
         <form method="POST" action="/sync"><button class="btn">Sync last 30 days</button></form>
       </div>`
    : '';

  const glance = latest.rows
    .map((r) => `
      <div class="card">
        <div class="row">
          <h2>${r.provider === 'whoop' ? 'Whoop' : 'Oura'}</h2>
          <span class="muted small">Latest data: ${r.day}</span>
        </div>
        <div class="rings">${scoreRings(r)}</div>
      </div>`)
    .join('');

  res.send(shell('FITD', `
    <div class="wrap">
      <div class="topbar">
        <span class="brand">FITD</span>
        <a href="/logout">Sign out</a>
      </div>
      <h1>Hi, ${esc(u.rows[0].display_name)}</h1>
      ${banner}

      <h2 class="section">Your devices</h2>
      <div class="grid">
        ${deviceCard('whoop', 'Whoop', 'Recovery, strain and sleep from your Whoop.')}
        ${deviceCard('oura', 'Oura', 'Readiness, sleep and activity from your Oura ring.')}
      </div>
      ${syncCard}
      <h2 class="section">Your groups</h2>
      <div class="card">
        ${groupList}
        ${DEMO ? '' : `
        <form method="POST" action="/groups" class="row" style="margin-top:.75rem">
          <input type="text" name="name" placeholder="New group name" maxlength="40" required>
          <button class="btn secondary">Create group</button>
        </form>`}
      </div>

      <h2 class="section">This week &middot; ${esc(ctx.current.name)}</h2>
      <div class="grid">
        <div class="card">
          <h2>Most improved</h2>
          ${improvedHtml}
        </div>
        <div class="card">
          <h2>Sleep streaks</h2>
          ${streakHtml}
        </div>
      </div>
      <p class="muted small">
        Most improved compares the last 7 days with each person's own previous 30, using HRV, resting HR and
        sleep (higher HRV and sleep and lower resting HR count as better), so Whoop and Oura users are measured
        against themselves. Streaks need the latest data to be from the last two days.
      </p>

      ${glance ? `<h2 class="section">Your latest scores</h2>${glance}` : ''}

      <h2 class="section">Compare</h2>
      <div class="grid">
        <a class="tile" href="/daily"><b>Daily comparison</b><span>Everyone's scores and stats for a single day</span></a>
        <a class="tile" href="/compare"><b>Leaderboard</b><span>Averages and trends over 7, 14, or 30 days</span></a>
      </div>
    </div>`));
}));

app.post('/sync', wrap(async (req, res) => {
  const uid = currentUserId(req);
  if (!uid) return res.redirect('/');
  const result = await syncUser(uid, getAccessToken, 30);
  const failed = Object.values(result).some((v) => String(v).startsWith('error'));
  res.redirect('/?sync=' + (failed ? 'error' : 'ok'));
}));

const COOKIE_OPTS = { signed: true, httpOnly: true, sameSite: 'lax', maxAge: 365 * 24 * 60 * 60 * 1000 };
const NEXT_OK = new Set(['/', '/compare', '/daily']); // where the group switcher may redirect
const baseUrl = (req) => process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;

const noticePage = (res, status, title, text) =>
  res.status(status).send(shell(title, `
    <div class="wrap"><div class="card center">
      <h1>${esc(title)}</h1><p class="muted">${esc(text)}</p>
      <a class="btn" href="/">Home</a>
    </div></div>`));

// Group switcher shown at the top of the comparison pages
function groupBar(ctx, here) {
  const manage = `<a class="pill" href="/groups/${ctx.current.id}">Manage</a>`;
  if (ctx.groups.length < 2) {
    return `<p style="color:#666;font-size:.9rem">Group: <b>${esc(ctx.current.name)}</b> &middot;
            <a href="/groups/${ctx.current.id}">Manage</a></p>`;
  }
  return `<div>${ctx.groups
    .map((g) =>
      g.id === ctx.current.id
        ? `<span class="pill on">${esc(g.name)}</span>`
        : `<a class="pill" href="/g/${g.id}?next=${encodeURIComponent(here)}">${esc(g.name)}</a>`)
    .join('')}${manage}</div>`;
}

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
    res.cookie('pg', req.params.token, { signed: true, httpOnly: true, sameSite: 'lax', maxAge: 60 * 60 * 1000 });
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