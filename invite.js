require('dotenv').config();
const crypto = require('crypto');
const { pool } = require('./db');

(async () => {
  const name = process.argv[2];
  if (!name) {
    console.log('Usage: node invite.js "Friend Name"');
    process.exit(1);
  }
  const token = crypto.randomBytes(24).toString('hex');
  await pool.query('INSERT INTO users (display_name, invite_token) VALUES ($1, $2)', [name, token]);
  console.log(`${name}: ${process.env.BASE_URL || 'http://localhost:3000'}/join/${token}`);
  await pool.end();
})();