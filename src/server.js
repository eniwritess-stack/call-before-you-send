'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { buildTwiml, buildGoodbyeTwiml } = require('./twiml');
const { handleConnection } = require('./relay');

const PORT = Number(process.env.PORT || 8080);

/**
 * Validate Twilio's X-Twilio-Signature when TWILIO_AUTH_TOKEN is set.
 * Algorithm: HMAC-SHA1 over the full URL plus sorted POST params
 * concatenated as key+value, base64 encoded. For websocket upgrades there
 * are no POST params, so the URL alone is signed.
 * Docs: https://www.twilio.com/docs/usage/security#validating-requests
 */
function validateSignature(req, rawBody, env = process.env) {
  const authToken = env.TWILIO_AUTH_TOKEN;
  if (!authToken) return true; // Local dev without a token: allow, warn in README.
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return false;

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers.host;
  const url = `${proto}://${host}${req.url}`;

  let data = url;
  if (rawBody) {
    const params = new URLSearchParams(rawBody);
    const keys = [...params.keys()].sort();
    for (const key of keys) data += key + params.get(key);
  }
  const expected = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
  } catch (_err) {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function createServer(env = process.env) {
  const server = http.createServer(async (req, res) => {
    const path = (req.url || '/').split('?')[0];

    if (path === '/' || path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'call-before-you-send' }));
      return;
    }

    if (path === '/voice') {
      const body = req.method === 'POST' ? await readBody(req) : '';
      if (!validateSignature(req, body, env)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Invalid Twilio signature');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(buildTwiml(env, req.headers.host));
      return;
    }

    if (path === '/voice/after') {
      // Optional <Connect> action callback target. Not wired into the
      // default TwiML; available if the operator adds action="/voice/after".
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(buildGoodbyeTwiml());
      return;
    }

    if (path === '/status') {
      await readBody(req);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url || '/').split('?')[0];
    if (path !== '/relay') {
      socket.destroy();
      return;
    }
    if (!validateSignature(req, '', env)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, req);
    });
  });

  return { server, wss };
}

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, () => {
    console.log(`Call Before You Send listening on port ${PORT}`);
    console.log('Voice webhook: POST /voice   Relay websocket: /relay');
    if (!process.env.TWILIO_AUTH_TOKEN) {
      console.log('Warning: TWILIO_AUTH_TOKEN not set, signature validation is off (local dev only).');
    }
  });
}

module.exports = { createServer, validateSignature };
