// Serves the PWA files. Call registerPwa(app) BEFORE any sign-in / auth middleware,
// because the browser fetches these without cookies.
const path = require('path');
const express = require('express');

module.exports = function registerPwa(app) {
  const dir = path.join(__dirname, 'public');
  // The service worker must be served from the site root, and never cached long.
  app.get('/sw.js', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.set('Service-Worker-Allowed', '/');
    res.type('application/javascript').sendFile(path.join(dir, 'sw.js'));
  });
  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').sendFile(path.join(dir, 'manifest.webmanifest'));
  });
  app.get('/offline.html', (req, res) => res.sendFile(path.join(dir, 'offline.html')));
  app.use('/icons', express.static(path.join(dir, 'icons'), { maxAge: '7d' }));
};
