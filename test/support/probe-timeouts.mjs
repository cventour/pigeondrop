// Test-only preload (node --import): after the server starts listening, writes
// its requestTimeout and headersTimeout to the file named by PROBE_FILE.
import http from 'node:http';
import fs from 'node:fs';
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...a) {
  fs.writeFileSync(process.env.PROBE_FILE, JSON.stringify({ requestTimeout: this.requestTimeout, headersTimeout: this.headersTimeout }));
  return listen.apply(this, a);
};
