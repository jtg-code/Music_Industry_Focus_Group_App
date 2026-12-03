// Cloudflare Worker als CORS-Proxy für die Anthropic-Batch-API.
// Die Batch-Endpunkte liefern keine CORS-Header, deshalb blockiert der Browser sie direkt.
// Der Worker leitet nur die Batch-Pfade weiter, speichert keinen Key und schreibt nichts mit.

const ALLOWED_PREFIX = '/v1/messages/batches';
const UPSTREAM = 'https://api.anthropic.com';

// Hier die URL der GitHub Page eintragen (ohne Pfad), damit nur deine App den Proxy nutzen kann.
const ALLOWED_ORIGIN = 'https://jtg-code.github.io';

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') ?? '';
    const allowed = origin === ALLOWED_ORIGIN;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: allowed ? 204 : 403, headers: allowed ? corsHeaders(origin) : {} });
    }
    if (!allowed) return new Response('Origin nicht erlaubt.', { status: 403 });

    const url = new URL(request.url);
    if (!url.pathname.startsWith(ALLOWED_PREFIX) || !['GET', 'POST'].includes(request.method)) {
      return new Response('Nicht erlaubt.', { status: 404, headers: corsHeaders(origin) });
    }

    const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: request.method,
      headers: {
        'content-type': 'application/json',
        'x-api-key': request.headers.get('x-api-key') ?? '',
        'anthropic-version': request.headers.get('anthropic-version') ?? '2023-06-01',
      },
      body: request.method === 'POST' ? await request.text() : undefined,
    });

    const headers = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
