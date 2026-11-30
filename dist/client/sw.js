// Only top-level app navigation gets an offline response. Media and APIs pass through.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || event.request.method !== 'GET' || url.origin !== self.location.origin || !['/','/index.html'].includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SETAL Cinema offline</title><body style="background:#101012;color:#fff;font:18px system-ui;padding:8vw"><h1>SETAL Cinema</h1><p>Reconnect to browse and stream.</p><a style="color:#fff" href="/">Try again</a></body></html>',
    {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}}
  )));
});
