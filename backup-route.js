// Direct routes to storage that is served on this server or on the local
// network.
//
// A storage address such as https://cloud.example.com may resolve to a CDN or
// tunnel (Cloudflare) even when the service runs on this very machine; the
// backup data would then leave the house over the uplink and come straight
// back. For HTTPS storage (Seafile, Nextcloud, WebDAV, S3-compatible, restic
// REST) the agent can instead connect to a local copy of the address:
//
//   auto     try this server itself (127.0.0.1 / ::1) on the address's port
//   address  try a given IP (for example another server on the LAN)
//   local    require this server's HTTPS listener; never use the public route
//   off      always use the normal route
//
// A direct route is used ONLY when that address presents a valid certificate
// for the storage's host name, verified like any public connection. The
// engine (restic, rclone) then talks to the storage through a CONNECT proxy
// that lives for one operation, listens on loopback with random credentials
// and only re-points that one host:port; TLS stays end to end, so the engine
// still verifies the certificate against the real host name itself. Nothing
// system-wide (DNS, /etc/hosts) is changed.
'use strict';
const http = require('http');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');

const ROUTABLE_TYPES = new Set(['seafile', 'nextcloud', 'webdav', 's3compat', 'rest']);
const MODES = ['auto', 'address', 'local', 'off'];
const PROBE_TIMEOUT_MS = 4000;
const CACHE_MS = 5 * 60_000;
const cache = new Map();

class RouteError extends Error {
  constructor(message, { status = 400, retryable = false } = {}) {
    super(message); this.status = status; this.expose = true; this.kind = 'route'; this.retryable = retryable;
  }
}

// "192.168.1.133", "192.168.1.133:8443", "::1", "[fd00::5]:443"
function parseAddress(value) {
  const s = String(value || '').trim();
  let host = s, port = null;
  const m6 = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s);
  const m4 = /^([0-9.]+):(\d{1,5})$/.exec(s);
  if (m6) { host = m6[1]; port = m6[2] ? Number(m6[2]) : null; }
  else if (m4) { host = m4[1]; port = Number(m4[2]); }
  if (!net.isIP(host)) return null;
  if (port != null && (port < 1 || port > 65535)) return null;
  return { address: host, port };
}

function formatAddress(address, port) {
  return `${net.isIP(address) === 6 ? `[${address}]` : address}${port ? `:${port}` : ''}`;
}

function normalizeDirectRoute(value, type) {
  if (!ROUTABLE_TYPES.has(type)) return { mode: 'off', address: '' };
  const v = value && typeof value === 'object' ? value : {};
  const mode = v.mode === undefined || v.mode === null || v.mode === '' ? 'auto' : String(v.mode);
  if (!MODES.includes(mode)) throw new RouteError('Direct route must be automatic, local-only, a specific address, or off.');
  if (mode !== 'address') return { mode, address: '' };
  const parsed = parseAddress(v.address);
  if (!parsed) throw new RouteError('Direct address must be an IP address, optionally with a port (for example 192.168.1.133 or 192.168.1.133:443).');
  return { mode, address: formatAddress(parsed.address, parsed.port) };
}

// The HTTPS host and port the engine connects to for this storage, or null
// when the type is not routable or does not use HTTPS.
function routeEndpoint(dest) {
  if (!dest || !ROUTABLE_TYPES.has(dest.type)) return null;
  const raw = dest.type === 's3compat' ? dest.config && dest.config.endpoint : dest.config && dest.config.url;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || net.isIP(host) || host === 'localhost') return null;    // already a direct address
  return { host, port: u.port ? Number(u.port) : 443 };
}

// TLS handshake to address:port presenting `host` (SNI); succeeds only when
// the certificate chain is valid AND issued for `host`.
function probe(host, address, port, { ca = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let done = false;
    const finish = (ok, error) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve({ ok, error }); };
    const opts = { host: address, port, servername: host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] };
    if (ca) opts.ca = ca;
    const sock = tls.connect(opts, () => finish(sock.authorized, sock.authorized ? null : String(sock.authorizationError || 'certificate not trusted')));
    sock.setTimeout(timeoutMs, () => finish(false, 'no answer'));
    sock.on('error', err => finish(false, err.code === 'ECONNREFUSED' ? 'nothing is listening there' : err.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ? `its certificate is not for ${host}` : (err.code || err.message)));
  });
}

// Decide the route for one storage connection.
//   { kind: 'direct', host, port, address, targetPort, local, mode }
//   { kind: 'public', host, port, mode, reason: 'off'|'not_served'|'address_failed', error? }
//   null when the storage type has nothing to route
async function resolveRoute(dest, { fresh = false } = {}) {
  const ep = routeEndpoint(dest);
  if (!ep) return null;
  const setting = (dest.options && dest.options.directRoute) || { mode: 'auto' };
  const mode = MODES.includes(setting.mode) ? setting.mode : 'auto';
  const base = { host: ep.host, port: ep.port, mode };
  if (mode === 'off') return { ...base, kind: 'public', reason: 'off' };
  const key = `${dest.id}|${mode}|${setting.address || ''}|${ep.host}:${ep.port}`;
  const hit = cache.get(key);
  if (!fresh && hit && hit.until > Date.now()) return hit.route;

  let candidates;
  if (mode === 'address') {
    const p = parseAddress(setting.address);
    candidates = p ? [{ address: p.address, port: p.port || ep.port }] : [];
  } else if (mode === 'local') {
    const localPort = Number(process.env.AGENT_BACKUP_LOCAL_CADDY_PORT || ep.port);
    candidates = [{ address: '127.0.0.1', port: localPort }, { address: '::1', port: localPort }];
    if (process.env.AGENT_BACKUP_LOCAL_CADDY_HOST) candidates.push({ address: process.env.AGENT_BACKUP_LOCAL_CADDY_HOST, port: localPort });
  } else {
    candidates = [{ address: '127.0.0.1', port: ep.port }, { address: '::1', port: ep.port }];
  }
  let ca = dest.type === 'rest' && dest.config && dest.config.cacert ? dest.config.cacert : null;
  if (mode === 'local') {
    const caFile = process.env.AGENT_BACKUP_LOCAL_CA_FILE;
    if (caFile) {
      try { ca = fs.readFileSync(caFile, 'utf-8'); }
      catch { throw new RouteError('Local Caddy CA file is not readable on this agent.'); }
    }
  }
  let route = null, lastError = null;
  for (const c of candidates) {
    const r = await probe(ep.host, c.address, c.port, { ca });
    if (r.ok) {
      const loop = mode === 'local' || c.address === '::1' || c.address.startsWith('127.');
      route = { ...base, kind: 'direct', address: c.address, targetPort: c.port, local: loop };
      break;
    }
    lastError = r.error;
  }
  if (!route) {
    if (mode === 'local') throw new RouteError(`The required local Caddy route for ${ep.host} is unavailable (${lastError || 'no answer'}). Backup stopped before contacting the public address.`, { status: 503, retryable: true });
    route = mode === 'address'
      ? { ...base, kind: 'public', reason: 'address_failed', error: `${formatAddress(candidates[0] ? candidates[0].address : setting.address, candidates[0] && candidates[0].port)}: ${lastError || 'invalid address'}` }
      : { ...base, kind: 'public', reason: 'not_served' };
  }
  cache.set(key, { route, until: Date.now() + (route.kind === 'direct' ? CACHE_MS : CACHE_MS / 5) });
  return route;
}

function describeRoute(route) {
  if (!route) return null;
  if (route.kind === 'direct') {
    return `${route.host} is reached directly at ${formatAddress(route.address, route.targetPort)} (${route.local ? 'this server' : 'your local network'}), with its certificate verified; the data does not go through the internet.`;
  }
  if (route.reason === 'off') return `Direct route is off: ${route.host} is reached through its normal internet address.`;
  if (route.reason === 'address_failed') return `The direct address did not work (${route.error}); ${route.host} is reached through its normal internet address.`;
  return `${route.host} is reached through its normal internet address (this server does not serve it with a valid certificate).`;
}

// A CONNECT proxy for one operation. `routes` maps "host:port" (lower case)
// to { address, port }; every other CONNECT goes to its own destination
// unchanged. Returns { url, password, close() }.
function startProxy(routes, { strict = false } = {}) {
  const user = 'agent';
  const password = crypto.randomBytes(18).toString('base64url');
  const expected = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const sockets = new Set();
  const server = http.createServer((req, res) => { res.writeHead(405, { Connection: 'close' }); res.end(); });
  server.on('connect', (req, client, head) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    const auth = req.headers['proxy-authorization'] || '';
    const a = Buffer.from(auth), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="agent"\r\nConnection: close\r\n\r\n');
      return;
    }
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(req.url || '');
    if (!m) { client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    const host = m[1].toLowerCase(), port = Number(m[2]);
    if (strict && !routes[`${host}:${port}`]) { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const target = routes[`${host}:${port}`] || { address: host, port };
    const upstream = net.connect({ host: target.address, port: target.port });
    let established = false;
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.once('connect', () => {
      established = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!established && !client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      else client.destroy();
    });
    client.on('close', () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://${user}:${password}@127.0.0.1:${port}`,
        password,
        close() { for (const s of sockets) s.destroy(); server.close(); },
      });
    });
  });
}

function clearCache() { cache.clear(); }

module.exports = { ROUTABLE_TYPES, normalizeDirectRoute, routeEndpoint, resolveRoute, describeRoute, probe, startProxy, parseAddress, formatAddress, clearCache, RouteError };
