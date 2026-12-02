const axios = require('axios');
const { pool } = require('./db');

const WHOOP_API = 'https://api.prod.whoop.com/developer/v2';
const OURA_API = 'https://api.ouraring.com/v2/usercollection';

const blankRow = (day) => ({
  day,
  resting_hr: null, hrv_ms: null,
  sleep_seconds: null, deep_seconds: null, rem_seconds: null, light_seconds: null,
  recovery_score: null, sleep_score: null, strain: null, activity_score: null,
});

// Fetch every page of a paginated endpoint
async function paged(url, headers, params, tokenParam, listKey) {
  const out = [];
  let next;
  do {
    const { data } = await axios.get(url, {
      headers,
      params: { ...params, ...(next ? { [tokenParam]: next } : {}) },
    });
    out.push(...(data[listKey] || []));
    next = data.next_token;
  } while (next);
  return out;
}

// "-05:00" -> milliseconds
function offsetMs(offset) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offset || '');
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) * 60000;
}

async function fetchWhoop(token, days) {
  const headers = { Authorization: `Bearer ${token}` };
  const q = { start: new Date(Date.now() - days * 864e5).toISOString(), limit: 25 };

  const sleeps = await paged(`${WHOOP_API}/activity/sleep`, headers, q, 'nextToken', 'records');
  const recoveries = await paged(`${WHOOP_API}/recovery`, headers, q, 'nextToken', 'records');
  const cycles = await paged(`${WHOOP_API}/cycle`, headers, q, 'nextToken', 'records');

  const recBySleep = new Map(
    recoveries.filter((r) => r.score_state === 'SCORED').map((r) => [r.sleep_id, r])
  );
  const cycleById = new Map(cycles.map((c) => [c.id, c]));

  const rows = new Map();
  for (const s of sleeps) {
    if (s.nap || s.score_state !== 'SCORED') continue;

    const st = s.score.stage_summary;
    const light = st.total_light_sleep_time_milli;
    const deep = st.total_slow_wave_sleep_time_milli;
    const rem = st.total_rem_sleep_time_milli;
    const day = new Date(Date.parse(s.end) + offsetMs(s.timezone_offset)).toISOString().slice(0, 10);

    const rec = recBySleep.get(s.id);
    const cycle = rec ? cycleById.get(rec.cycle_id) : null;

    const row = {
      ...blankRow(day),
      resting_hr: rec?.score?.resting_heart_rate ?? null,
      hrv_ms: rec?.score?.hrv_rmssd_milli ?? null,
      sleep_seconds: Math.round((light + deep + rem) / 1000),
      deep_seconds: Math.round(deep / 1000),
      rem_seconds: Math.round(rem / 1000),
      light_seconds: Math.round(light / 1000),
      recovery_score: rec?.score?.recovery_score ?? null,
      sleep_score: s.score?.sleep_performance_percentage ?? null,
      strain: cycle?.score?.strain ?? null,
    };
    const prev = rows.get(day);
    if (!prev || row.sleep_seconds > prev.sleep_seconds) rows.set(day, row);
  }
  return [...rows.values()];
}

async function fetchOura(token, days) {
  const headers = { Authorization: `Bearer ${token}` };
  const fmt = (d) => d.toISOString().slice(0, 10);
  const range = {
    start_date: fmt(new Date(Date.now() - days * 864e5)),
    end_date: fmt(new Date(Date.now() + 864e5)),
  };

  const sleeps = await paged(`${OURA_API}/sleep`, headers, range, 'next_token', 'data');
  const readiness = await paged(`${OURA_API}/daily_readiness`, headers, range, 'next_token', 'data');
  const dailySleep = await paged(`${OURA_API}/daily_sleep`, headers, range, 'next_token', 'data');
  const activity = await paged(`${OURA_API}/daily_activity`, headers, range, 'next_token', 'data');

  const rows = new Map();
  const rowFor = (day) => {
    if (!rows.has(day)) rows.set(day, blankRow(day));
    return rows.get(day);
  };

  for (const s of sleeps) {
    if (s.type !== 'long_sleep') continue;
    const r = rowFor(s.day);
    if ((s.total_sleep_duration || 0) >= (r.sleep_seconds || 0)) {
      Object.assign(r, {
        resting_hr: s.lowest_heart_rate ?? null,
        hrv_ms: s.average_hrv ?? null,
        sleep_seconds: s.total_sleep_duration ?? null,
        deep_seconds: s.deep_sleep_duration ?? null,
        rem_seconds: s.rem_sleep_duration ?? null,
        light_seconds: s.light_sleep_duration ?? null,
      });
    }
  }
  for (const x of readiness) rowFor(x.day).recovery_score = x.score ?? null;
  for (const x of dailySleep) rowFor(x.day).sleep_score = x.score ?? null;
  for (const x of activity) rowFor(x.day).activity_score = x.score ?? null;

  return [...rows.values()];
}

async function upsert(userId, provider, rows) {
  for (const r of rows) {
    await pool.query(
      `INSERT INTO daily_metrics
         (user_id, provider, day, resting_hr, hrv_ms, sleep_seconds, deep_seconds, rem_seconds,
          light_seconds, recovery_score, sleep_score, strain, activity_score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (user_id, provider, day) DO UPDATE SET
         resting_hr     = COALESCE(EXCLUDED.resting_hr,     daily_metrics.resting_hr),
         hrv_ms         = COALESCE(EXCLUDED.hrv_ms,         daily_metrics.hrv_ms),
         sleep_seconds  = COALESCE(EXCLUDED.sleep_seconds,  daily_metrics.sleep_seconds),
         deep_seconds   = COALESCE(EXCLUDED.deep_seconds,   daily_metrics.deep_seconds),
         rem_seconds    = COALESCE(EXCLUDED.rem_seconds,    daily_metrics.rem_seconds),
         light_seconds  = COALESCE(EXCLUDED.light_seconds,  daily_metrics.light_seconds),
         recovery_score = COALESCE(EXCLUDED.recovery_score, daily_metrics.recovery_score),
         sleep_score    = COALESCE(EXCLUDED.sleep_score,    daily_metrics.sleep_score),
         strain         = COALESCE(EXCLUDED.strain,         daily_metrics.strain),
         activity_score = COALESCE(EXCLUDED.activity_score, daily_metrics.activity_score)`,
      [
        userId, provider, r.day,
        r.resting_hr, r.hrv_ms, r.sleep_seconds, r.deep_seconds, r.rem_seconds, r.light_seconds,
        r.recovery_score, r.sleep_score, r.strain, r.activity_score,
      ]
    );
  }
}

const FETCHERS = { whoop: fetchWhoop, oura: fetchOura };

async function syncUser(userId, getToken, days = 30) {
  const result = {};
  for (const provider of Object.keys(FETCHERS)) {
    try {
      const token = await getToken(userId, provider);
      if (!token) {
        result[provider] = 'not connected';
        continue;
      }
      const rows = await FETCHERS[provider](token, days);
      await upsert(userId, provider, rows);
      result[provider] = `${rows.length} days synced`;
    } catch (e) {
      const detail = e.response?.data?.error || e.message;
      console.error(`${provider} sync failed:`, e.response?.data || e.message);
      result[provider] = `error: ${detail} (you may need to reconnect)`;
    }
  }
  return result;
}

module.exports = { syncUser };