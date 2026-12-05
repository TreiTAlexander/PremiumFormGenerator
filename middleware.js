// middleware.js — Vercel Edge Middleware
//
// Gates every page on this site behind a countdown page while SITE_LIVE is
// not "true". Nothing secret lives in this file — DEV_ACCESS_KEY and
// SITE_LIVE are Vercel Environment Variables you set in the dashboard,
// never committed. This repo is public, so treat anything written here as
// visible to anyone.
//
// Security notes (read before changing anything):
//   - The countdown page itself is served at HTTP 200 (not 503) so link
//     unfurls (Facebook/Twitter/Discord/iMessage previews) render properly
//     when formporn.app is shared. The tradeoff: a long 200+noindex period
//     can eventually cause the 170 real pages to drop out of Google's index
//     until they're recrawled after launch. `noindex` on countdown.html
//     limits the damage but doesn't eliminate it — an accepted tradeoff for
//     tonight, not an oversight.
//   - The gate response and the dev-bypass redirect both carry an explicit
//     Cache-Control: no-store, so no CDN or shared proxy between here and a
//     visitor can retain either response and serve it to the wrong person
//     later (including after SITE_LIVE flips to true).
//   - DEV_ACCESS_KEY is the one static secret, used only once, as the
//     bootstrap `?key=` link. It is never written into the cookie. On a
//     correct key, middleware mints a signed, time-limited session token
//     (HMAC-SHA256 over an expiry timestamp, keyed by DEV_ACCESS_KEY) and
//     that's what the cookie actually holds — so a leaked cookie exposes a
//     token that expires on its own and can't be reversed into the real
//     key. Rotating DEV_ACCESS_KEY in Vercel instantly invalidates every
//     existing session cookie as well as the old bootstrap link, in one
//     move, if you ever suspect either leaked.

export const config = {
  matcher: '/:path*',
};

var BYPASS_COOKIE = 'fp_dev_session';
var SESSION_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

// Exact paths / path-prefixes that always pass through untouched, whether
// or not the gate is active.
var ALLOW = [
  '/api/',                 // Stripe + Resend edge functions: checkout
                             // verification, notifications, and any future
                             // Stripe webhook endpoint
  '/countdown.html',
  '/forma-isolated.webp',
  '/star-isolated.webp',
  '/fp-wordmark.webp',
  '/wink-eye-patch.webp',
  '/og-preview.jpg',       // social-share preview image — fetched by
                             // Facebook/Twitter/Discord/etc crawlers, must
                             // stay reachable even while the gate is on
  '/commercial.mp4',       // the real commercial — every visitor's <video>
                             // tag requests this directly (it is NOT proxied
                             // through the countdown.html fetch below), so
                             // without its own allow-list entry playback
                             // silently breaks for anyone without a dev
                             // session: they'd get gated HTML bytes back
                             // instead of video bytes
  '/commercial-poster.jpg',
  '/card-preview-resume-executive.jpg',
  '/card-preview-invoice-editor.jpg',
  '/card-preview-paystub-editor.jpg',
  '/card-preview-temporary-placard.jpg',
  '/card-preview-social-security-specimen.jpg',
  '/card-preview-make-it-mine.jpg',
  '/favicon.ico',
  '/robots.txt',
  '/manifest.json',
  '/service-worker.js',
];

function isAllowed(pathname) {
  for (var i = 0; i < ALLOW.length; i++) {
    var p = ALLOW[i];
    if (pathname === p || pathname.indexOf(p) === 0) return true;
  }
  return false;
}

function b64url(bytes) {
  var bin = '';
  for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret, message) {
  var enc = new TextEncoder();
  var key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  var sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return b64url(new Uint8Array(sig));
}

// Builds the signed session value: "<expiryMs>.<signature>"
async function makeSession(secret) {
  var exp = Date.now() + SESSION_MS;
  var sig = await hmac(secret, String(exp));
  return exp + '.' + sig;
}

// Verifies a session value against the current secret and expiry.
async function verifySession(secret, value) {
  if (!value) return false;
  var parts = value.split('.');
  if (parts.length !== 2) return false;
  var exp = parseInt(parts[0], 10);
  if (!exp || exp < Date.now()) return false;
  var expected = await hmac(secret, String(exp));
  return expected === parts[1];
}

function noStore(headers) {
  headers = headers || {};
  headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
  headers['Pragma'] = 'no-cache';
  return headers;
}

function readCookie(request, name) {
  var header = request.headers.get('cookie') || '';
  var parts = header.split(';');
  for (var i = 0; i < parts.length; i++) {
    var kv = parts[i].trim().split('=');
    if (kv[0] === name) return kv.slice(1).join('=');
  }
  return null;
}

export default async function middleware(request) {
  // Kill switch. Flip SITE_LIVE to "true" in Vercel's Environment
  // Variables (Production) and redeploy to turn this entire gate into a
  // no-op. Left unset or anything other than "true", the gate stays on —
  // fails closed by default.
  if (process.env.SITE_LIVE === 'true') {
    return undefined;
  }

  var url = new URL(request.url);

  if (isAllowed(url.pathname)) {
    return undefined;
  }

  var key = process.env.DEV_ACCESS_KEY;
  var sessionCookie = readCookie(request, BYPASS_COOKIE);
  var hasSession = key && await verifySession(key, sessionCookie);
  var hasKeyParam = key && url.searchParams.get('key') === key;

  if (key && hasKeyParam && !hasSession) {
    // Correct bootstrap link: strip "?key=..." from the URL (so the raw
    // secret never sits in browser history, a shared screenshot, or
    // analytics) and set a signed, time-limited session cookie instead of
    // the raw key itself.
    var clean = new URL(url);
    clean.searchParams.delete('key');
    var session = await makeSession(key);
    return new Response(null, {
      status: 302,
      headers: noStore({
        Location: clean.pathname + clean.search,
        'Set-Cookie': BYPASS_COOKIE + '=' + session + '; Path=/; Max-Age=' + (SESSION_MS / 1000) + '; HttpOnly; Secure; SameSite=Lax',
      }),
    });
  }

  if (hasSession) {
    return undefined;
  }

  // Everyone else, on every other path: the countdown page instead of the
  // real site, at every address — so a shared link to a specific form or
  // the catalog shows the countdown too, not a confusing 404. Served as a
  // real 200 (not a rewrite-with-override) so social-share crawlers parse
  // its Open Graph tags normally; never cached publicly.
  var page = await fetch(new URL('/countdown.html', request.url));
  return new Response(page.body, {
    status: 200,
    headers: noStore({ 'Content-Type': 'text/html; charset=utf-8' }),
  });
}
