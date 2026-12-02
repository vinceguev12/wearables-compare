// pages.js: the Home, Daily and Leaderboard pages

const {
  esc, page, shell, avatar, personColor, scoreRings, sparkline, chartBlock,
  devName, hhmm, signedPct, chip, friendlyDay, shortDay,
} = require('./ui');

const UNIT = { hrv: 'ms', rhr: 'bpm', sleep: 'hrs', deep: 'hrs', rem: 'hrs' };
const MEDALS = ['🥇', '🥈', '🥉'];

module.exports = function registerPages(app, deps) {
  const { pool, wrap, currentUserId, G, METRICS, shiftDay, validDay, getMostImproved, getStreaks } = deps;

  // Safe to drop inside a <script> tag
  const safeJson = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

  // ==================================================================
  // HOME
  // ==================================================================
  app.get('/', wrap(async (req, res) => {
    const uid = currentUserId(req);
    if (!uid) {
      return res.send(shell('FITD', `
        <div class="wrap"><div class="card center">
          <h1>FITD</h1>
          <p class="muted">This app is invite-only. Ask the person who invited you for your personal link.</p>
        </div></div>`));
    }

    const u = await pool.query('SELECT display_name FROM users WHERE id = $1', [uid]);
    if (!u.rows.length) {
      res.clearCookie('uid');
      return res.redirect('/');
    }
    const name = u.rows[0].display_name;

    const ctx = await G.groupContext(uid, req.signedCookies.gid);
    if (!ctx) {
      res.clearCookie('uid');
      return res.redirect('/');
    }

    const [conn, latest, improved, streaks, members, best] = await Promise.all([
      pool.query('SELECT provider FROM connections WHERE user_id = $1', [uid]),
      pool.query(
        `SELECT DISTINCT ON (provider) provider, to_char(day, 'YYYY-MM-DD') AS day,
                recovery_score, sleep_score, strain, activity_score
         FROM daily_metrics
         WHERE user_id = $1 AND (recovery_score IS NOT NULL OR sleep_score IS NOT NULL)
         ORDER BY provider, day DESC`,
        [uid]
      ),
      getMostImproved(ctx.ids),
      getStreaks(ctx.ids),
      G.groupMembers(ctx.current.id),
      pool.query(
        `SELECT u.display_name, d.sleep_seconds, to_char(d.day, 'YYYY-MM-DD') AS day
         FROM daily_metrics d JOIN users u ON u.id = d.user_id
         WHERE d.user_id = ANY($1::int[]) AND d.day > CURRENT_DATE - 7 AND d.sleep_seconds IS NOT NULL
         ORDER BY d.sleep_seconds DESC LIMIT 1`,
        [ctx.ids]
      ),
    ]);

    const connected = new Set(conn.rows.map((r) => r.provider));
    const idByName = new Map(members.map((m) => [m.display_name, m.id]));

    const banner =
      req.query.sync === 'ok'
        ? '<div class="banner ok">Sync complete.</div>'
        : req.query.sync === 'error'
        ? '<div class="banner err">Sync finished with errors. If a device keeps failing, reconnect it below.</div>'
        : '';

    // --- devices ---
    const deviceCard = (key, label, blurb) => `
      <div class="card">
        <div class="row">
          <h2>${label}</h2>
          <span class="status ${connected.has(key) ? 'on' : 'off'}">${connected.has(key) ? 'Connected' : 'Not connected'}</span>
        </div>
        <p class="muted">${blurb}</p>
        <a class="btn ${connected.has(key) ? 'secondary' : ''}" href="/auth/${key}">${connected.has(key) ? 'Reconnect' : 'Connect ' + label}</a>
      </div>`;

    const devices = `<div class="grid">
      ${deviceCard('whoop', 'Whoop', 'Recovery, strain and sleep from your Whoop.')}
      ${deviceCard('oura', 'Oura', 'Readiness, sleep and activity from your Oura ring.')}
    </div>`;

    const syncBar = connected.size
      ? `<div class="card row">
           <div><h2>Sync data</h2><p class="muted" style="margin:.3rem 0 0">Also syncs automatically every 6 hours.</p></div>
           <form method="POST" action="/sync"><button class="btn">Sync last 30 days</button></form>
         </div>`
      : '';

    // --- your latest rings ---
    const mine = latest.rows
      .map((r) => `
        <div class="card">
          <div class="row"><h2>${devName(r.provider)}</h2><span class="muted small">${friendlyDay(r.day)}</span></div>
          <div class="rings">${scoreRings(r, 112)}</div>
        </div>`)
      .join('');

    // --- highlights ---
    const hl = [];
    if (improved[0] && improved[0].score > 0) {
      hl.push(['✨', `<b>${esc(improved[0].name)}</b> is the most improved this week, up ${improved[0].score.toFixed(1)}% on their own usual.`]);
    }
    const topStreak = [...streaks].sort((a, b) => b.sleep.current - a.sleep.current)[0];
    if (topStreak && topStreak.sleep.current >= 2) {
      hl.push(['🔥', `<b>${esc(topStreak.name)}</b> has slept 7+ hours ${topStreak.sleep.current} nights in a row.`]);
    }
    if (best.rows[0]) {
      const b = best.rows[0];
      hl.push(['😴', `Best night this week: <b>${esc(b.display_name)}</b> with ${hhmm(b.sleep_seconds)} on ${friendlyDay(b.day)}.`]);
    }
    const hlHtml = hl.length
      ? hl.map(([icon, text]) => `<div class="hl"><span class="hl-icon">${icon}</span><span>${text}</span></div>`).join('')
      : '<p class="muted" style="margin:0">Highlights appear once there is a week or two of data.</p>';

    // --- most improved and streaks ---
    const improvedHtml = improved.length
      ? improved.slice(0, 3).map((r, i) => `
          <div class="row item">
            <div class="who">${avatar(r.name, r.user_id, 34)}<div>
              <b>${MEDALS[i]} ${esc(r.name)}</b> <span class="badge">${devName(r.provider)}</span>
              <div class="muted small">HRV ${signedPct(r.parts.hrv)} · Resting HR ${signedPct(r.parts.rhr)} · Sleep ${signedPct(r.parts.sleep)}</div>
            </div></div>
            <div class="score ${r.score >= 0 ? 'up' : 'down'}">${signedPct(r.score)}</div>
          </div>`).join('')
      : '<p class="muted">Not enough data yet. This needs about a week of recent data plus 10 or more earlier days.</p>';

    const streakHtml = streaks.length
      ? [...streaks]
          .sort((a, b) => b.sleep.current - a.sleep.current || b.tracked.current - a.tracked.current)
          .map((s) => `
            <div class="row item">
              <div class="who">${avatar(s.name, idByName.get(s.name), 34)}<div>
                <b>${esc(s.name)}</b> <span class="badge">${devName(s.provider)}</span>
                <div class="muted small">Best: ${s.sleep.best} nights of 7h+ · tracked ${s.tracked.current} in a row</div>
              </div></div>
              <div class="streak">🔥 ${s.sleep.current}<span class="small muted"> nights</span></div>
            </div>`).join('')
      : '<p class="muted">No sleep data yet.</p>';

    // --- groups ---
    const groupList = ctx.groups
      .map((g) => `
        <div class="row item">
          <div>
            <b>${esc(g.name)}</b>${g.id === ctx.current.id ? ' <span class="badge">Active</span>' : ''}
            <div class="muted small">${g.member_count} ${g.member_count === 1 ? 'person' : 'people'}</div>
          </div>
          <div>
            ${g.id === ctx.current.id ? '' : `<a class="btn secondary" href="/g/${g.id}?next=/">Switch</a> `}
            <a class="btn secondary" href="/groups/${g.id}">Manage</a>
          </div>
        </div>`)
      .join('');

    const body = `
      <div class="hero">
        ${avatar(name, uid, 52)}
        <div>
          <h1>Hi, ${esc(name)}</h1>
          <p class="muted">${esc(ctx.current.name)} &middot; ${ctx.ids.length} ${ctx.ids.length === 1 ? 'person' : 'people'}</p>
        </div>
      </div>
      ${banner}

      ${connected.size ? '' : `
        <div class="card"><h2>Connect your first device</h2>
          <p class="muted" style="margin-bottom:0">Link your Whoop or Oura to see your scores and join the comparisons.</p></div>
        ${devices}`}

      ${mine ? `<h2 class="section">Your latest</h2><div class="grid">${mine}</div>` : ''}

      <h2 class="section">Highlights</h2>
      <div class="card">${hlHtml}</div>

      <h2 class="section">This week</h2>
      <div class="grid">
        <div class="card"><h2>Most improved</h2>${improvedHtml}</div>
        <div class="card"><h2>Sleep streaks</h2>${streakHtml}</div>
      </div>
      <p class="note">Most improved compares the last 7 days with each person's own previous 30, using HRV, resting HR
      and sleep, so Whoop and Oura users are measured against themselves. Streaks need the latest data to be from the
      last two days.</p>

      ${connected.size ? `<h2 class="section">Devices</h2>${devices}${syncBar}` : ''}

      <h2 class="section">Your groups</h2>
      <div class="card">
        ${groupList}
        <form method="POST" action="/groups" class="row" style="margin-top:.8rem">
          <input type="text" name="name" placeholder="New group name" maxlength="40" required>
          <button class="btn secondary">Create group</button>
        </form>
      </div>`;

    res.send(page({ title: 'Home', active: 'home', ctx, here: '/', body }));
  }));

  // ==================================================================
  // DAILY
  // ==================================================================
  app.get('/daily', wrap(async (req, res) => {
    const uid = currentUserId(req);
    if (!uid) return res.redirect('/');
    const ctx = await G.groupContext(uid, req.signedCookies.gid);
    if (!ctx) return res.redirect('/');

    const key = METRICS[req.query.metric] ? req.query.metric : 'hrv';
    const m = METRICS[key];

    const latestRes = await pool.query(
      `SELECT to_char(MAX(day), 'YYYY-MM-DD') AS d FROM daily_metrics
       WHERE user_id = ANY($1::int[]) AND sleep_seconds IS NOT NULL`,
      [ctx.ids]
    );
    const latest = latestRes.rows[0].d;
    if (!latest) {
      return res.send(page({
        title: 'Daily', active: 'daily', ctx, here: '/daily',
        body: `<h1>Daily</h1><div class="card center"><p class="muted">No data yet for this group. Connect a device on the home page and sync.</p></div>`,
      }));
    }
    const day = validDay(req.query.date) ? req.query.date : latest;

    // Every metric for the day, plus each person's own previous-30-day average for each metric
    const metricCols = Object.values(METRICS).map((mm) => `d.${mm.col}`).join(', ');
    const baseCols = Object.entries(METRICS)
      .map(([k, mm]) => `(SELECT AVG(x.${mm.col}) FROM daily_metrics x
          WHERE x.user_id = d.user_id AND x.provider = d.provider
            AND x.day < d.day AND x.day >= d.day - 30) AS ${k}_base`)
      .join(',\n       ');

    const { rows } = await pool.query(
      `SELECT d.user_id, u.display_name, d.provider, ${metricCols},
              d.recovery_score, d.sleep_score, d.strain, d.activity_score,
              ${baseCols}
       FROM daily_metrics d
       JOIN users u ON u.id = d.user_id
       WHERE d.day = $1::date AND d.user_id = ANY($2::int[])`,
      [day, ctx.ids]
    );

    const members = await G.groupMembers(ctx.current.id);

    const val = (r, mm) => (r[mm.col] == null ? null : Number(r[mm.col]) / mm.div);
    const baseVal = (r, k, mm) => (r[`${k}_base`] == null ? null : Number(r[`${k}_base`]) / mm.div);
    const pctOf = (r, k) => {
      const mm = METRICS[k];
      const v = val(r, mm);
      const b = baseVal(r, k, mm);
      return v != null && b ? ((v - b) / b) * 100 : null;
    };

    // One card per person, ordered by sleep (a measurement both devices share)
    const ordered = [...rows].sort((a, b) => (Number(b.sleep_seconds) || 0) - (Number(a.sleep_seconds) || 0));
    const stat = (label, text, k, r) =>
      `<div class="stat"><span class="k">${label}</span><b>${text}</b>${chip(pctOf(r, k), METRICS[k].higherIsBetter)}</div>`;

    const cards = ordered
      .map((r) => `
        <div class="card" style="border-top:4px solid ${personColor(r.user_id)}">
          <div class="person-head">
            ${avatar(r.display_name, r.user_id, 40)}
            <div><b>${esc(r.display_name)}</b> <span class="badge">${devName(r.provider)}</span></div>
          </div>
          <div class="rings">${scoreRings(r, 92)}</div>
          <div class="stats">
            ${stat('HRV', r.hrv_ms == null ? '–' : Number(r.hrv_ms).toFixed(0) + ' ms', 'hrv', r)}
            ${stat('Resting HR', r.resting_hr == null ? '–' : Number(r.resting_hr).toFixed(0) + ' bpm', 'rhr', r)}
            ${stat('Sleep', hhmm(r.sleep_seconds), 'sleep', r)}
          </div>
        </div>`)
      .join('');

    const have = new Set(rows.map((r) => r.user_id));
    const missing = members.filter((mm) => !have.has(mm.id));
    const missingHtml = missing.length
      ? `<p class="note">No data for this day: ${missing
          .map((mm) => esc(mm.display_name) + (mm.has_device ? '' : ' (no device connected yet)'))
          .join(', ')}.</p>`
      : '';

    // Charts for the selected metric
    const label = (r) => `${r.display_name} (${devName(r.provider)})`;
    const rawRows = rows
      .map((r) => ({ label: label(r), color: personColor(r.user_id), v: val(r, m) }))
      .filter((x) => x.v != null)
      .sort((a, b) => (m.higherIsBetter ? b.v - a.v : a.v - b.v));
    const relRows = rows
      .map((r) => ({ label: label(r), p: pctOf(r, key) }))
      .filter((x) => x.p != null)
      .sort((a, b) => (m.higherIsBetter ? b.p - a.p : a.p - b.p));

    const payload = safeJson({
      higherIsBetter: m.higherIsBetter,
      metric: m.label,
      raw: {
        labels: rawRows.map((x) => x.label),
        values: rawRows.map((x) => Math.round(x.v * 100) / 100),
        colors: rawRows.map((x) => x.color),
      },
      rel: {
        labels: relRows.map((x) => x.label),
        values: relRows.map((x) => Math.round(x.p * 100) / 100),
      },
    });

    const clientJs = `
      var data = ${payload};
      var good = '#1e9e57', bad = '#d9534f';
      new Chart(document.getElementById('raw'), {
        type: 'bar',
        data: { labels: data.raw.labels, datasets: [{ data: data.raw.values, backgroundColor: data.raw.colors, borderRadius: 8 }] },
        options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }
      });
      if (document.getElementById('rel')) {
        new Chart(document.getElementById('rel'), {
          type: 'bar',
          data: {
            labels: data.rel.labels,
            datasets: [{
              data: data.rel.values,
              backgroundColor: data.rel.values.map(function (v) {
                return (data.higherIsBetter ? v >= 0 : v <= 0) ? good : bad;
              }),
              borderRadius: 8
            }]
          },
          options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { x: { title: { display: true, text: '% vs own 30-day average' } } }
          }
        });
      }`;

    const metricLinks = Object.entries(METRICS)
      .map(([k, v]) =>
        k === key
          ? `<span class="pill on">${v.label}</span>`
          : `<a class="pill" href="/daily?date=${day}&metric=${k}">${v.label}</a>`)
      .join('');

    const prev = shiftDay(day, -1);
    const next = shiftDay(day, 1);
    const dateNav = `
      <a class="pill" href="/daily?date=${prev}&metric=${key}">&larr; ${shortDay(prev)}</a>
      <span class="pill on">${friendlyDay(day)}</span>
      ${day < latest ? `<a class="pill" href="/daily?date=${next}&metric=${key}">${shortDay(next)} &rarr;</a>
                        <a class="pill" href="/daily?metric=${key}">Latest</a>` : ''}`;

    const chartsHtml = rawRows.length
      ? `
        <h2 class="section">Compare one metric</h2>
        <div>${metricLinks}</div>
        <div class="card">
          <h2>${m.label} on ${shortDay(day)}</h2>
          <div style="height:${Math.max(160, rawRows.length * 48)}px;margin-top:.5rem"><canvas id="raw"></canvas></div>
        </div>
        ${relRows.length ? `
        <div class="card">
          <h2>Compared with each person's own 30-day average</h2>
          <p class="muted small" style="margin:.3rem 0 .5rem">Green is better than usual for that person, red is worse.</p>
          <div style="height:${Math.max(160, relRows.length * 48)}px"><canvas id="rel"></canvas></div>
        </div>` : ''}
        ${chartBlock(clientJs)}`
      : `<h2 class="section">Compare one metric</h2><div>${metricLinks}</div>
         <div class="card"><p class="muted" style="margin:0">Nobody has ${esc(m.label)} data for this day.</p></div>`;

    const body = `
      <h1>Daily</h1>
      <div>${dateNav}</div>
      ${rows.length
        ? `<div class="grid people">${cards}</div>`
        : '<div class="card"><p class="muted" style="margin:0">No data for this day. Try another date.</p></div>'}
      ${missingHtml}
      ${chartsHtml}
      <p class="note">A "day" is the day you woke up. Whoop scores recovery after waking, and Oura data arrives when the
      ring syncs to the phone, so some people appear later in the day. The colored chips compare each person with their
      own previous 30 days, which is fairer across devices than comparing raw numbers. The scores in the rings are each
      app's own, calculated differently by Whoop and Oura, so compare them within a device. People are ordered by sleep
      time.</p>`;

    res.send(page({ title: 'Daily', active: 'daily', ctx, here: '/daily', body }));
  }));

  // ==================================================================
  // LEADERBOARD
  // ==================================================================
  app.get('/compare', wrap(async (req, res) => {
    const uid = currentUserId(req);
    if (!uid) return res.redirect('/');
    const ctx = await G.groupContext(uid, req.signedCookies.gid);
    if (!ctx) return res.redirect('/');

    const key = METRICS[req.query.metric] ? req.query.metric : 'hrv';
    const m = METRICS[key];
    const requested = parseInt(req.query.days, 10);
    const days = [7, 14, 30].includes(requested) ? requested : 7;

    const [board, trend, latest] = await Promise.all([
      pool.query(
        `SELECT u.id AS user_id, u.display_name, d.provider,
                AVG(d.${m.col})::numeric / ${m.div} AS value, COUNT(d.${m.col}) AS n
         FROM daily_metrics d
         JOIN users u ON u.id = d.user_id
         WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL AND d.user_id = ANY($2::int[])
         GROUP BY u.id, u.display_name, d.provider
         ORDER BY value ${m.higherIsBetter ? 'DESC' : 'ASC'}`,
        [days, ctx.ids]
      ),
      pool.query(
        `SELECT u.id AS user_id, u.display_name, d.provider, to_char(d.day, 'YYYY-MM-DD') AS day,
                d.${m.col}::numeric / ${m.div} AS value
         FROM daily_metrics d
         JOIN users u ON u.id = d.user_id
         WHERE d.day >= CURRENT_DATE - $1::int AND d.${m.col} IS NOT NULL AND d.user_id = ANY($2::int[])
         ORDER BY d.day`,
        [days, ctx.ids]
      ),
      pool.query(
        `SELECT to_char(MAX(day), 'YYYY-MM-DD') AS d FROM daily_metrics WHERE user_id = ANY($1::int[])`,
        [ctx.ids]
      ),
    ]);

    const label = (r) => `${r.display_name} (${devName(r.provider)})`;
    const fmtVal = (v) => Number(v).toFixed(1);

    // Daily values per person, for the trend chart and the little sparklines
    const series = new Map();
    for (const r of trend.rows) {
      const l = label(r);
      if (!series.has(l)) series.set(l, { user_id: r.user_id, points: new Map() });
      series.get(l).points.set(r.day, Number(r.value));
    }
    const dates = [...new Set(trend.rows.map((r) => r.day))];
    const sparkOf = (l) => dates.map((d) => series.get(l)?.points.get(d)).filter((v) => v != null);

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

    let content;
    if (!board.rows.length) {
      content = '<div class="card"><p class="muted" style="margin:0">No data yet for this group. Connect a device on the home page and sync.</p></div>';
    } else {
      const podium = board.rows
        .slice(0, 3)
        .map((r, i) => `
          <div class="card podium p${i + 1}">
            <div class="medal">${MEDALS[i]}</div>
            <div class="pname">${avatar(r.display_name, r.user_id, 44)}<b>${esc(r.display_name)}</b></div>
            <div class="pval">${fmtVal(r.value)}<span class="unit"> ${UNIT[key]}</span></div>
            <span class="badge">${devName(r.provider)}</span>
          </div>`)
        .join('');

      const maxV = Math.max(...board.rows.map((r) => Number(r.value)), 0) || 1;
      const list = board.rows
        .map((r, i) => {
          const color = personColor(r.user_id);
          return `
          <div class="lrow">
            <span class="rank">${i + 1}</span>
            ${avatar(r.display_name, r.user_id, 36)}
            <div class="lmain">
              <div class="row">
                <span><b>${esc(r.display_name)}</b> <span class="badge">${devName(r.provider)}</span></span>
                <b>${fmtVal(r.value)} <span class="unit">${UNIT[key]}</span></b>
              </div>
              <div class="bar"><span style="width:${((Number(r.value) / maxV) * 100).toFixed(1)}%;background:${color}"></span></div>
              <div class="muted small">${r.n} ${Number(r.n) === 1 ? 'day' : 'days'} of data</div>
            </div>
            ${sparkline(sparkOf(label(r)), color)}
          </div>`;
        })
        .join('');

      const datasets = [...series.entries()].map(([l, s]) => ({
        label: l,
        data: dates.map((d) => s.points.get(d) ?? null),
        borderColor: personColor(s.user_id),
        backgroundColor: personColor(s.user_id),
        spanGaps: true,
        tension: 0.3,
        pointRadius: 2,
      }));
      const payload = safeJson({ labels: dates.map(shortDay), datasets, metric: m.label });

      const clientJs = `
        var data = ${payload};
        new Chart(document.getElementById('line'), {
          type: 'line',
          data: { labels: data.labels, datasets: data.datasets },
          options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom' } },
            scales: { y: { beginAtZero: false, title: { display: true, text: data.metric } } }
          }
        });`;

      content = `
        <div class="podium-row">${podium}</div>
        <div class="card">${list}</div>
        <h2 class="section">Daily trend</h2>
        <div class="card"><div style="height:340px"><canvas id="line"></canvas></div></div>
        ${chartBlock(clientJs)}`;
    }

    const body = `
      <h1>Leaderboard</h1>
      <div>${metricLinks}</div>
      <div>${dayLinks}</div>
      <p class="muted small" style="margin:.2rem 0 1rem">Average ${esc(m.label)} over the last ${days} days.
        ${m.higherIsBetter ? 'Higher is better.' : 'Lower is better.'}
        Latest data: ${latest.rows[0].d ? friendlyDay(latest.rows[0].d) : 'none yet'}.</p>
      ${content}
      <p class="note">Devices measure these differently: Whoop's resting HR comes from its recovery calculation, Oura's is
      its lowest reading during sleep, and the two sample HRV differently. Compare trends across people, and be careful
      reading small gaps between a Whoop and an Oura user. Check "days of data" before trusting an average.</p>`;

    res.send(page({ title: 'Leaderboard', active: 'compare', ctx, here: '/compare', body }));
  }));
};
