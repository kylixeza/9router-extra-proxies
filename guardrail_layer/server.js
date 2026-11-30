'use strict';
const http = require('http');
const { CFG } = require('./config');
const { handle, sendJson } = require('./handler');

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(`[guardrail error] ${err.stack || err.message}`);
    sendJson(res, 500, { error: { message: err.message, type: 'guardrail_proxy_error' } });
  });
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

function start() {
  server.listen(CFG.port, '127.0.0.1', () => {
    console.log(`[Guardrail] Listening on http://127.0.0.1:${CFG.port} -> ${CFG.target}`);
  });
}

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (require.main === module) start();

module.exports = { server, start, shutdown };
