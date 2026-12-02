'use strict';

// Vercel serverless function: POST /api/chat
const { chat } = require('../lib/handler');

module.exports = chat;
