const { pool, encrypt, decrypt } = require('./db');

(async () => {
  const r = await pool.query('SELECT now()');
  console.log('DB connected:', r.rows[0].now);

  const secret = encrypt('hello-token');
  console.log('Encrypted:', secret);
  console.log('Decrypted:', decrypt(secret));
  await pool.end();
})();