'use strict';

// Vercel serverless function: GET /api/health  (shows whether the API key is set up; never reveals it)
const { health } = require('../lib/handler');

module.exports = health;
