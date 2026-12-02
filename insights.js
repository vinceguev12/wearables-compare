// "Most improved" and streak calculations.
// The calculation functions are pure (no database) so they're easy to test.

const SLEEP_GOAL_SECONDS = 7 * 3600;
const getPool = () => require('./db').pool;

function shiftDay(str, n) {
  const d = new Date(str + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------- most improved ----------

// Percent change, signed so positive always means "better". Capped at +/-50
// so one odd day can't dominate.
function improvement(recent, base, higherIsBetter) {
  if (recent == null || base == null || Number(base) === 0) return null;
  const change = ((Number(recent) - Number(base)) / Number(base)) * 100;
  const signed = higherIsBetter ? change : -change;
  return Math.max(-50, Math.min(50, signed));
}

function computeImprovements(rows) {
  return rows
    .map((r) => {
      const parts = {
        hrv: improvement(r.r_hrv, r.b_hrv, true),
        rhr: improvement(r.r_rhr, r.b_rhr, false),
        sleep: improvement(r.r_slp, r.b_slp, true),
      };
      const vals = Object.values(parts).filter((v) => v !== null);
      if (!vals.length) return null;
      return {
        user_id: r.user_id,
        name: r.display_name,
        provider: r.provider,
        parts,
        score: vals.reduce((a, b) => a + b, 0) / vals.length,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
}

async function getMostImproved(userIds) {
  const { rows } = await getPool().query(
    `
    WITH recent AS (
      SELECT user_id, provider, AVG(hrv_ms) AS hrv, AVG(resting_hr) AS rhr,
             AVG(sleep_seconds) AS slp, COUNT(*) AS n
      FROM daily_metrics
      WHERE day > CURRENT_DATE - 7 AND day <= CURRENT_DATE AND user_id = ANY($1::int[])
      GROUP BY user_id, provider
    ), base AS (
      SELECT user_id, provider, AVG(hrv_ms) AS hrv, AVG(resting_hr) AS rhr,
             AVG(sleep_seconds) AS slp, COUNT(*) AS n
      FROM daily_metrics
      WHERE day > CURRENT_DATE - 37 AND day <= CURRENT_DATE - 7 AND user_id = ANY($1::int[])
      GROUP BY user_id, provider
    )
    SELECT r.user_id, u.display_name, r.provider,
           r.hrv AS r_hrv, b.hrv AS b_hrv,
           r.rhr AS r_rhr, b.rhr AS b_rhr,
           r.slp AS r_slp, b.slp AS b_slp
    FROM recent r
    JOIN base b ON b.user_id = r.user_id AND b.provider = r.provider
    JOIN users u ON u.id = r.user_id
    WHERE r.n >= 4 AND b.n >= 10`,
    [userIds]
  );
  return computeImprovements(rows);
}

// ---------- streaks ----------

// dayMap: 'YYYY-MM-DD' -> sleep seconds. ok(seconds) says whether that night counts.
// The streak is "current" if the latest data is from today or within the last
// two days, since data arrives late.
function currentStreak(dayMap, todayStr, ok) {
  const days = [...dayMap.keys()].sort();
  const last = days[days.length - 1];
  if (!last || last < shiftDay(todayStr, -2)) return 0;
  let count = 0;
  for (let d = last; dayMap.has(d) && ok(dayMap.get(d)); d = shiftDay(d, -1)) count++;
  return count;
}

function bestStreak(dayMap, ok) {
  const days = [...dayMap.keys()].sort();
  let best = 0;
  let run = 0;
  let prev = null;
  for (const d of days) {
    if (ok(dayMap.get(d))) {
      run = prev && d === shiftDay(prev, 1) ? run + 1 : 1;
    } else {
      run = 0;
    }
    prev = d;
    if (run > best) best = run;
  }
  return best;
}

async function getStreaks(userIds) {
  const { rows } = await getPool().query(
    `
    SELECT d.user_id, u.display_name, d.provider,
           to_char(d.day, 'YYYY-MM-DD') AS day, d.sleep_seconds
    FROM daily_metrics d
    JOIN users u ON u.id = d.user_id
    WHERE d.day >= CURRENT_DATE - 120 AND d.sleep_seconds IS NOT NULL
      AND d.user_id = ANY($1::int[])`,
    [userIds]
  );

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.user_id}|${r.provider}`;
    if (!groups.has(key)) groups.set(key, { name: r.display_name, provider: r.provider, days: new Map() });
    groups.get(key).days.set(r.day, r.sleep_seconds);
  }

  const today = new Date().toISOString().slice(0, 10);
  const goal = (s) => s >= SLEEP_GOAL_SECONDS;
  const any = () => true;

  return [...groups.values()].map((g) => ({
    name: g.name,
    provider: g.provider,
    sleep: { current: currentStreak(g.days, today, goal), best: bestStreak(g.days, goal) },
    tracked: { current: currentStreak(g.days, today, any), best: bestStreak(g.days, any) },
  }));
}

module.exports = {
  getMostImproved,
  getStreaks,
  computeImprovements,
  currentStreak,
  bestStreak,
  shiftDay,
};