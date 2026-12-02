// ui.js: shared look and helpers for every page

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- people ----------

// One color per person, used on every chart, ring card and list
const PALETTE = ['#e4572e', '#2e86ab', '#2a9d8f', '#8e5ea2', '#e9a820', '#d6457f', '#4c9f38', '#5c6bc0'];
const personColor = (id) => PALETTE[Math.abs(parseInt(id, 10) || 0) % PALETTE.length];
const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();

function avatar(name, id, size = 36) {
  return `<span class="avatar" style="background:${personColor(id)};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px">${esc(initial(name))}</span>`;
}

// ---------- formatting ----------

const devName = (p) => (p === 'whoop' ? 'Whoop' : 'Oura');

function hhmm(seconds) {
  if (seconds == null) return '–';
  const t = Math.round(Number(seconds) / 60);
  return `${Math.floor(t / 60)}h ${String(t % 60).padStart(2, '0')}m`;
}

const signedPct = (v) => (v == null || Number.isNaN(v) ? '–' : (v > 0 ? '+' : '') + v.toFixed(1) + '%');

const dayFmt = (str, opts) => new Date(str + 'T00:00:00Z').toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
const friendlyDay = (str) => dayFmt(str, { weekday: 'short', month: 'short', day: 'numeric' });
const shortDay = (str) => dayFmt(str, { month: 'short', day: 'numeric' });

// Small colored badge: how far a value is from the person's own usual
function chip(pct, higherIsBetter) {
  if (pct == null || Number.isNaN(pct)) return '';
  if (Math.abs(pct) < 1) return '<span class="chip flat">≈ usual</span>';
  const favorable = higherIsBetter ? pct > 0 : pct < 0;
  return `<span class="chip ${favorable ? 'good' : 'bad'}">${pct > 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(0)}%</span>`;
}

// ---------- rings and sparklines ----------

// Band colors for recovery (Whoop) and readiness (Oura)
function recoveryColor(provider, v) {
  if (v == null) return '#9aa3b2';
  const [low, mid] = provider === 'whoop' ? [34, 67] : [70, 85];
  return v < low ? '#d9534f' : v < mid ? '#e8b730' : '#1e9e57';
}

function ring({ value, max, label, color, display, size = 104 }) {
  const pct = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  const arc =
    pct > 0
      ? `<circle class="ring-arc" cx="50" cy="50" r="42" pathLength="100" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(pct * 100).toFixed(1)} 100" transform="rotate(-90 50 50)"/>`
      : '';
  return `<div class="ring">
    <svg viewBox="0 0 100 100" width="${size}" height="${size}" role="img" aria-label="${esc(label)} ${esc(display)}">
      <circle class="ring-track" cx="50" cy="50" r="42" fill="none" stroke-width="9"/>
      ${arc}
      <text class="ring-num" x="50" y="56" text-anchor="middle" font-size="20" font-weight="700">${display}</text>
    </svg>
    <div class="ring-label">${esc(label)}</div>
  </div>`;
}

// The three rings for one device's day: Whoop (recovery, sleep, strain) or Oura (readiness, sleep, activity)
function scoreRings(r, size = 104) {
  const w = r.provider === 'whoop';
  const n = (v) => (v == null ? null : Number(v));
  const show = (v, unit) => (v == null ? '–' : Math.round(v) + unit);
  const rec = n(r.recovery_score);
  const slp = n(r.sleep_score);
  const strain = n(r.strain);
  const act = n(r.activity_score);
  return [
    ring({ value: rec, max: 100, label: w ? 'Recovery' : 'Readiness', color: recoveryColor(r.provider, rec), display: show(rec, w ? '%' : ''), size }),
    ring({ value: slp, max: 100, label: w ? 'Sleep' : 'Sleep score', color: '#6c7bd9', display: show(slp, w ? '%' : ''), size }),
    w
      ? ring({ value: strain, max: 21, label: 'Strain', color: '#3a86d9', display: strain == null ? '–' : strain.toFixed(1), size })
      : ring({ value: act, max: 100, label: 'Activity', color: '#3a86d9', display: show(act, ''), size }),
  ].join('');
}

// A tiny trend line for a list of numbers
function sparkline(values, color, w = 96, h = 30) {
  const v = values.filter((x) => x != null && !Number.isNaN(x));
  if (v.length < 2) return '';
  const min = Math.min(...v);
  const span = Math.max(...v) - min || 1;
  const pad = 3;
  const pts = v.map((x, i) => [
    pad + (i * (w - 2 * pad)) / (v.length - 1),
    h - pad - ((x - min) / span) * (h - 2 * pad),
  ]);
  const last = pts[pts.length - 1];
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ')}"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.6" fill="${color}"/></svg>`;
}

// Loads Chart.js, matches its colors to the current theme, then runs your code
function chartBlock(code) {
  return `<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script>
  (function () {
    var css = function (v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); };
    Chart.defaults.color = css('--muted');
    Chart.defaults.borderColor = css('--line');
    Chart.defaults.font.family = 'system-ui, -apple-system, Segoe UI, sans-serif';
    ${code}
  })();
</script>`;
}

// ---------- styles ----------

const CSS = `
*{box-sizing:border-box}
:root{--bg:#f4f5f8;--card:#fff;--text:#16181d;--muted:#6b7280;--line:#e7e9ee;--soft:#eef0f4;--track:#e8eaee;--accent:#16181d;--accent-text:#fff;--good:#1e9e57;--bad:#d9534f;--shadow:0 1px 3px rgba(16,24,40,.06)}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#eceef2;--muted:#9aa3b2;--line:#272b33;--soft:#232730;--track:#2a2f38;--accent:#eceef2;--accent-text:#0f1115;--good:#3ec27a;--bad:#ef7470;--shadow:none}}
body{margin:0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);line-height:1.4}
a{color:inherit}
.wrap{max-width:900px;margin:0 auto;padding:1rem 1rem 3rem}
h1{font-size:1.7rem;margin:.25rem 0 1rem}
h2{font-size:1.05rem;margin:0}
h2.section{margin:1.6rem 0 .6rem;font-size:.78rem;text-transform:uppercase;letter-spacing:.09em;color:var(--muted)}

.nav{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line)}
.nav-in{max-width:900px;margin:0 auto;padding:.55rem 1rem;display:flex;align-items:center;gap:.4rem;flex-wrap:wrap}
.brand{font-weight:800;margin-right:.6rem}
.nav a.link{padding:6px 12px;border-radius:999px;text-decoration:none;color:var(--muted);font-size:.92rem}
.nav a.link:hover{background:var(--soft)}
.nav a.link.on{background:var(--accent);color:var(--accent-text)}
.spacer{flex:1}
.groupsel{padding:6px 10px;border:1px solid var(--line);border-radius:999px;background:var(--card);color:var(--text);font:inherit;font-size:.9rem;max-width:160px}

.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:1rem 1.25rem;margin:0 0 12px;box-shadow:var(--shadow)}
.center{text-align:center;padding:2.5rem 1.25rem;margin-top:3rem}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:12px;margin-bottom:12px}
.grid>.card{margin:0}
.grid.people{grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.muted{color:var(--muted);margin:.4rem 0 .8rem;font-size:.92rem}
.small{font-size:.8rem;margin:0}
.note{color:var(--muted);font-size:.85rem}

.btn{display:inline-block;padding:9px 16px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-text);font:inherit;font-size:.92rem;text-decoration:none;cursor:pointer}
.btn.secondary{background:var(--soft);color:var(--text)}
.btn.danger{background:rgba(217,83,79,.15);color:var(--bad)}
.pill{display:inline-block;padding:6px 12px;margin:0 6px 6px 0;border-radius:999px;background:var(--soft);color:var(--text);text-decoration:none;font-size:.9rem}
.pill.on{background:var(--accent);color:var(--accent-text)}
.badge{font-size:.7rem;padding:2px 8px;border-radius:999px;background:var(--soft);color:var(--text);vertical-align:middle;margin-left:4px;font-weight:600}
.status{font-size:.75rem;font-weight:600;padding:3px 10px;border-radius:999px}
.status.on{background:rgba(30,158,87,.15);color:var(--good)}
.status.off{background:var(--soft);color:var(--muted)}
.banner{padding:10px 14px;border-radius:10px;margin-bottom:12px;font-size:.92rem}
.banner.ok{background:rgba(30,158,87,.15);color:var(--good)}
.banner.err{background:rgba(217,83,79,.15);color:var(--bad)}
input[type=text]{padding:9px 12px;border:1px solid var(--line);border-radius:10px;font:inherit;min-width:0;flex:1;background:var(--card);color:var(--text)}
.linkbox{width:100%}
.topbar{display:flex;justify-content:space-between;align-items:center;padding:.5rem 0 1rem}
.topbar a{color:var(--muted);font-size:.9rem;text-decoration:none}

.avatar{display:inline-flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-weight:700;flex:none}
.hero{display:flex;gap:14px;align-items:center;margin:.5rem 0 1rem}
.hero h1{margin:0}
.hero p{margin:0}
.who{display:flex;align-items:center;gap:12px}
.item{padding:10px 0;border-top:1px solid var(--line)}
.item:first-of-type{border-top:0}
.score{font-weight:700;font-size:1.1rem}
.score.up{color:var(--good)}
.score.down{color:var(--bad)}
.streak{font-weight:700;font-size:1.1rem;white-space:nowrap}
.hl{display:flex;gap:10px;padding:9px 0;border-top:1px solid var(--line)}
.hl:first-child{border-top:0}
.hl-icon{font-size:1.2rem}

.rings{display:flex;flex-wrap:wrap;justify-content:space-around;gap:10px;margin-top:.4rem}
.ring{text-align:center}
.ring-label{font-size:.82rem;color:var(--muted);margin-top:2px}
.ring-track{stroke:var(--track)}
.ring-num{fill:var(--text)}
.ring-arc{animation:grow .9s ease-out}
@keyframes grow{from{stroke-dasharray:0 100}}
@media (prefers-reduced-motion:reduce){.ring-arc{animation:none}}

.person-head{display:flex;align-items:center;gap:10px;margin-bottom:.3rem}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:.7rem;text-align:center}
.stat{display:flex;flex-direction:column;align-items:center;gap:2px}
.stat .k{font-size:.7rem;color:var(--muted);text-transform:uppercase;letter-spacing:.05em}
.chip{font-size:.72rem;font-weight:700;padding:2px 7px;border-radius:999px;margin-top:2px}
.chip.good{background:rgba(30,158,87,.15);color:var(--good)}
.chip.bad{background:rgba(217,83,79,.15);color:var(--bad)}
.chip.flat{background:var(--soft);color:var(--muted)}

.podium-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}
.podium{text-align:center;margin:0}
.podium .medal{font-size:1.7rem}
.pname{display:flex;flex-direction:column;align-items:center;gap:6px;margin:.3rem 0}
.pval{font-size:1.7rem;font-weight:800}
.unit{font-size:.8rem;font-weight:500;color:var(--muted)}
.p1{border-top:4px solid #e9b824}
.p2{border-top:4px solid #aab2bd}
.p3{border-top:4px solid #c98a4b}
.lrow{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid var(--line)}
.lrow:first-child{border-top:0}
.rank{width:1.4rem;color:var(--muted);font-weight:700;text-align:center}
.lmain{flex:1;min-width:0}
.bar{height:8px;border-radius:999px;background:var(--soft);margin:6px 0 4px;overflow:hidden}
.bar span{display:block;height:100%;border-radius:999px}
.spark{flex:none}
@media (max-width:520px){.spark{display:none}}
`;

// ---------- layouts ----------

// Full page with the top navigation and group switcher
function page({ title, active, ctx, here = '/', body }) {
  const links = [
    ['/', 'Home', 'home'],
    ['/daily', 'Daily', 'daily'],
    ['/compare', 'Leaderboard', 'compare'],
  ]
    .map(([href, text, key]) => `<a class="link ${active === key ? 'on' : ''}" href="${href}">${text}</a>`)
    .join('');

  const groups = ctx
    ? `<select class="groupsel" aria-label="Group" onchange="location.href=this.value">${ctx.groups
        .map(
          (g) =>
            `<option value="/g/${g.id}?next=${encodeURIComponent(here)}"${g.id === ctx.current.id ? ' selected' : ''}>${esc(g.name)}</option>`
        )
        .join('')}</select><a class="link" href="/groups/${ctx.current.id}">Manage</a>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#16181d">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="FITD">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<title>${esc(title)} · FITD</title>
<style>${CSS}</style>
<script>if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}</script>
</head>
<body>
<header class="nav"><div class="nav-in"><span class="brand">FITD</span>${links}<span class="spacer"></span>${groups}<a class="link" href="/logout">Sign out</a></div></header>
<main class="wrap">${body}</main>
</body>
</html>`;
}

// Bare page (no nav), used by the group-management and notice pages
function shell(title, inner) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#16181d">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="FITD">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<title>${esc(title)}</title>
<style>${CSS}</style>
<script>if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}</script>
</head>
<body>${inner}</body>
</html>`;
}

module.exports = {
  esc, page, shell, avatar, personColor, ring, scoreRings, sparkline, chartBlock,
  devName, hhmm, signedPct, chip, friendlyDay, shortDay, recoveryColor,
};
