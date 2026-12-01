const fs = require('fs');

const names = ['Alex', 'Blake', 'Casey', 'Drew', 'Emery', 'Finley', 'Gray', 'Harper'];
const rand = (min, max) => min + Math.random() * (max - min);
const rows = ['display_name,provider,day,resting_hr,hrv_ms,sleep_seconds,deep_seconds,rem_seconds,light_seconds'];

names.forEach((name, i) => {
  const provider = i % 2 === 0 ? 'whoop' : 'oura';
  const baseHrv = rand(40, 90);
  const baseRhr = rand(48, 66);
  const baseSleep = rand(6.5, 8) * 3600;

  for (let d = 0; d < 90; d++) {
    const day = new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
    const sleep = Math.round(baseSleep + rand(-3600, 3600));
    const deep = Math.round(sleep * rand(0.12, 0.2));
    const rem = Math.round(sleep * rand(0.18, 0.25));
    rows.push([
      name, provider, day,
      (baseRhr + rand(-3, 3)).toFixed(1),
      (baseHrv + rand(-12, 12)).toFixed(1),
      sleep, deep, rem, sleep - deep - rem,
    ].join(','));
  }
});

fs.writeFileSync('sample_data.csv', rows.join('\n'));
console.log('Wrote sample_data.csv');