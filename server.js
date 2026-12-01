require('dotenv').config();
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = 3000;

// Temporary in-memory storage. We'll move this to Postgres in Step 4.
const states = new Set();
const tokens = {};

const WHOOP_AUTH_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const WHOOP_TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';
const WHOOP_API = 'https://api.prod.whoop.com/developer/v2';

app.get('/auth/whoop', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  states.add(state);

  const params = new URLSearchParams({
    client_id: process.env.WHOOP_CLIENT_ID,
    redirect_uri: process.env.WHOOP_REDIRECT_URI,
    response_type: 'code',
    scope: 'offline read:profile read:recovery read:sleep read:cycles read:workout',
    state,
  });
  res.redirect(`${WHOOP_AUTH_URL}?${params}`);
});

app.get('/auth/whoop/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!states.has(state)) return res.status(400).send('Invalid state');
  states.delete(state);

  try {
    const { data } = await axios.post(
      WHOOP_TOKEN_URL,
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: process.env.WHOOP_CLIENT_ID,
        client_secret: process.env.WHOOP_CLIENT_SECRET,
        redirect_uri: process.env.WHOOP_REDIRECT_URI,
      })
    );
    tokens.whoop = data;
    res.redirect('/whoop/test');
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).send('Token exchange failed');
  }
});

// Quick test: pull your latest recovery records
app.get('/whoop/test', async (req, res) => {
  if (!tokens.whoop) return res.redirect('/auth/whoop');
  try {
    const { data } = await axios.get(`${WHOOP_API}/recovery`, {
      headers: { Authorization: `Bearer ${tokens.whoop.access_token}` },
      params: { limit: 5 },
    });
    res.json(data);
  } catch (err) {
    res.status(500).json(err.response?.data || { error: err.message });
  }
});

app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));
app.get('/', (req, res) => {
  res.send(`
    <h1>Wearables Compare</h1>
    <p><a href="/auth/whoop">Connect Whoop</a></p>
    <p><a href="/auth/oura">Connect Oura</a> (coming next)</p>
  `);
});