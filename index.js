// OpenRouter reverse proxy for browser access from RU IP.
// Deploy: Vercel (import repo), Cloudflare Pages/Workers, Netlify, Render, Railway, Fly.io.
// Env (all optional):
//   RELAY_SECRET - if set, require header x-relay-auth: <secret> or Authorization: Bearer <secret>
//   RELAY_TARGET - upstream base, default https://openrouter.ai
// The proxy rewrites absolute URLs in HTML/JSON/text and Location headers
// back to this proxy's origin so the site works in a normal browser.

const TARGET = (process.env.RELAY_TARGET || 'https://openrouter.ai').replace(/\/$/, '');
const SECRET = (process.env.RELAY_SECRET || '').trim();

const HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding',
]);

function isAuthorized(req) {
  if (!SECRET) return true;
  const auth = (req.headers.get('authorization') || '').trim();
  const relay = (req.headers.get('x-relay-auth') || '').trim();
  return auth === `Bearer ${SECRET}` || relay === SECRET;
}

function unauthorized(res) {
  return new Response(JSON.stringify({ error: { message: 'Invalid or missing relay key' } }), {
    status: 401,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  });
}

// Rewrite text bodies: absolute upstream URLs -> proxy path form.
// Proxy form is <origin>/<path> and also /__r__/<path> for nested paths.
function rewriteText(text, origin) {
  let out = text;
  // https://openrouter.ai/... -> /...
  out = out.split(`${TARGET}/`).join(`${origin}/`);
  out = out.split(TARGET).join(origin);
  // protocol-relative //openrouter.ai/... -> /...
  out = out.split('//openrouter.ai').join('');
  return out;
}

async function handle(req) {
  const url = new URL(req.url);

  // health
  if (url.pathname === '/healthz') {
    return new Response(JSON.stringify({ status: 'ok', target: TARGET }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // OPTIONS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD',
        'access-control-allow-headers': '*',
        'access-control-max-age': '86400',
      },
    });
  }

  // Auth gate: API paths require secret (if set). Browser page loads (HTML nav)
  // are allowed without secret ONLY if ?k=secret present or no secret configured.
  // API fetch calls from the site will carry cookies, not our header, so:
  // - if secret set and request looks like API (/api/*) -> require secret via header OR ?k=
  // - browser HTML: allow (site itself is not secret; secret only guards API abuse)
  const path = url.pathname;
  const isApiPath = path.startsWith('/api/');
  if (SECRET && isApiPath) {
    const qsKey = url.searchParams.get('k') || '';
    if (!isAuthorized(req) && qsKey !== SECRET) {
      // Also allow if referer is our own origin (browser XHR from proxied page)
      const ref = req.headers.get('referer') || '';
      let refOk = false;
      try { refOk = new URL(ref).origin === url.origin; } catch {}
      if (!refOk) return unauthorized();
    }
  }

  // Build upstream URL. Strip our ?k= param before forwarding.
  const upUrl = new URL(path, TARGET);
  url.searchParams.forEach((v, k) => {
    if (k !== 'k') upUrl.searchParams.append(k, v);
  });

  const headers = {};
  req.headers.forEach((v, k) => {
    if (HOP.has(k.toLowerCase())) return;
    if (k.toLowerCase() === 'x-relay-auth') return; // never forward relay secret upstream
    headers[k] = v;
  });
  headers['host'] = new URL(TARGET).host;
  // Send origin/referer as upstream so cookies/CSRF checks pass
  if (headers['origin']) headers['origin'] = TARGET;
  if (headers['referer']) {
    try {
      const r = new URL(headers['referer']);
      headers['referer'] = TARGET + r.pathname + r.search;
    } catch {}
  }
  headers['accept-encoding'] = 'identity';

  const hasBody = !['GET', 'HEAD'].includes(req.method);
  let body = undefined;
  if (hasBody) {
    body = await req.arrayBuffer();
    if (body.byteLength === 0) body = undefined;
  }

  let upstream;
  try {
    upstream = await fetch(upUrl.toString(), {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: { message: 'Upstream fetch failed: ' + e.message } }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }

  const respHeaders = new Headers();
  upstream.headers.forEach((v, k) => {
    if (HOP.has(k.toLowerCase())) return;
    // Strip domain from Set-Cookie so cookies stick to proxy host
    if (k.toLowerCase() === 'set-cookie') {
      const cleaned = v.replace(/;\s*domain=[^;]+/gi, '');
      respHeaders.append('set-cookie', cleaned);
      return;
    }
    if (k.toLowerCase() === 'location' && v.startsWith(TARGET)) {
      respHeaders.set('location', v.slice(TARGET.length) || '/');
      return;
    }
    respHeaders.set(k, v);
  });
  respHeaders.set('access-control-allow-origin', '*');
  respHeaders.set('access-control-allow-credentials', 'true');

  if (req.method === 'HEAD' || !upstream.body) {
    return new Response(null, { status: upstream.status, headers: respHeaders });
  }

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  const isText = ct.includes('text/html') || ct.includes('text/') || ct.includes('json') || ct.includes('javascript') || ct.includes('xml');
  if (isText) {
    const text = await upstream.text();
    const origin = url.origin;
    const rewritten = rewriteText(text, origin);
    respHeaders.delete('content-length');
    respHeaders.delete('content-encoding');
    return new Response(rewritten, { status: upstream.status, headers: respHeaders });
  }

  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

// --- Adapters ---
// Node (local / VPS): sirv simple http server
if (typeof globalThis.process !== 'undefined' && process.env.RELAY_RUNTIME === 'node') {
  const { createServer } = await import('node:http');
  const port = Number(process.env.PORT || 8787);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const host = req.headers.host || `localhost:${port}`;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const fakeReq = new Request(`${proto}://${host}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyBuf,
    });
    const resp = await handle(fakeReq);
    res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
    if (resp.body) {
      const buf = Buffer.from(await resp.arrayBuffer());
      res.end(buf);
    } else res.end();
  });
  server.listen(port, () => console.log(`openrouter-relay on :${port} -> ${TARGET}`));
}

// Cloudflare Workers / Pages Functions style fetch export
export default { fetch: handle };
