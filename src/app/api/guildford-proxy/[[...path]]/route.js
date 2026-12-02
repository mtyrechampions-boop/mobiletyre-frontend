import { Buffer } from 'node:buffer';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UPSTREAM_ORIGIN = 'https://landingpage-guildford.vercel.app';
const PUBLIC_BASE_PATH = '/guildford';
const PUBLIC_ORIGIN = 'https://mobiletyrechampions.com';
const UPSTREAM_CONNECT_TIMEOUT_MS = 15000;

const FORWARD_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'cookie',
  'range',
  'if-none-match',
  'if-modified-since',
  'rsc',
  'next-action',
  'next-router-state-tree',
  'next-router-prefetch',
  'next-router-segment-prefetch',
];

const FLIGHT_LENGTH_TAGS = new Set([
  0x54, // 'T' - UTF-8 text frame
  0x41, // 'A' - ArrayBuffer
  0x4f, // 'O' - Int8Array
  0x6f, // 'o' - Uint8Array / raw
  0x62, // 'b' - Buffer
  0x55, // 'U' - Uint8ClampedArray
  0x53, // 'S' - Int16Array
  0x73, // 's' - Uint16Array
  0x4c, // 'L' - Int32Array
  0x6c, // 'l' - Uint32Array
  0x47, // 'G' - Float32Array
  0x67, // 'g' - Float64Array
  0x4d, // 'M' - BigInt64Array
  0x6d, // 'm' - BigUint64Array
  0x56, // 'V' - DataView
]);

const NEXT_F_PUSH_SCRIPT_RE = /<script([^>]*)>self\.__next_f\.push\(([\s\S]*?)\)<\/script>/g;
const FLIGHT_SCRIPT_CHUNK_CHARS = 8192;

// Upstream serves its static files with `max-age=0, must-revalidate`; on its own
// project Vercel's CDN still caches them because they are static build output.
// Proxied through this function they are dynamic responses, so that header stops
// the CDN caching them and every image/video byte re-invokes the function for
// every visitor. Re-stating a cacheable policy keeps the CDN in front of them.
const IMMUTABLE_ASSET_PREFIX = '/_next/static/';
const CACHEABLE_MEDIA_RE =
  /\.(?:mp4|webm|ogv|mov|m4v|webp|avif|png|jpe?g|gif|svg|ico|woff2?|ttf|otf)$/i;
const PROXY_ASSET_CACHE_CONTROL =
  'public, max-age=3600, s-maxage=31536000, stale-while-revalidate=86400';

function isCacheableAsset(upstreamPath) {
  // Build output already arrives immutable; leave it untouched.
  if (upstreamPath.startsWith(IMMUTABLE_ASSET_PREFIX)) return false;
  return upstreamPath === '/_next/image' || CACHEABLE_MEDIA_RE.test(upstreamPath);
}

function buildUpstreamPath(pathSegments = []) {
  if (!pathSegments || pathSegments.length === 0) {
    return '/';
  }
  return '/' + pathSegments.map((seg) => encodeURIComponent(seg)).join('/');
}

function buildUpstreamUrl(upstreamPath, incomingUrl) {
  if (upstreamPath === '/_next/image') {
    const imgUrl = incomingUrl.searchParams.get('url');
    if (imgUrl && (imgUrl === PUBLIC_BASE_PATH || imgUrl.startsWith(`${PUBLIC_BASE_PATH}/`))) {
      const params = [];
      for (const [key, value] of incomingUrl.searchParams.entries()) {
        const nextValue =
          key === 'url'
            ? (value === PUBLIC_BASE_PATH ? '/' : value.slice(PUBLIC_BASE_PATH.length))
            : value;
        params.push(`${encodeURIComponent(key)}=${encodeURIComponent(nextValue)}`);
      }
      return `${UPSTREAM_ORIGIN}${upstreamPath}?${params.join('&')}`;
    }
  }
  return `${UPSTREAM_ORIGIN}${upstreamPath}${incomingUrl.search}`;
}

function rewriteCommonUrls(text) {
  return text
    // Next.js assets & image optimizer (quotes and srcset comma-separated)
    .replaceAll('"/_next/', `"${PUBLIC_BASE_PATH}/_next/`)
    .replaceAll(', /_next/', `, ${PUBLIC_BASE_PATH}/_next/`)
    // Static public assets
    .replaceAll('"/images/', `"${PUBLIC_BASE_PATH}/images/`)
    .replaceAll('"/mtc-hero-video.mp4', `"${PUBLIC_BASE_PATH}/mtc-hero-video.mp4`)
    .replaceAll('"/favicon.webp', `"${PUBLIC_BASE_PATH}/favicon.webp`)
    // Internal Guildford app routes
    .replaceAll('"/availability', `"${PUBLIC_BASE_PATH}/availability`)
    .replaceAll('"/booking', `"${PUBLIC_BASE_PATH}/booking`)
    .replaceAll('"/services/', `"${PUBLIC_BASE_PATH}/services/`)
    .replaceAll('"/thank-you"', `"${PUBLIC_BASE_PATH}/thank-you"`)
    // Guildford ships its own legal pages; without these the links resolve to the
    // main MTC app, whose RSC payload comes from a different Next.js build. The
    // client router then bails out of the landing page with a hard navigation.
    .replaceAll('"/cookies"', `"${PUBLIC_BASE_PATH}/cookies"`)
    .replaceAll('"/privacy"', `"${PUBLIC_BASE_PATH}/privacy"`)
    .replaceAll('"/terms"', `"${PUBLIC_BASE_PATH}/terms"`)
    .replaceAll('"href":"/"', `"href":"${PUBLIC_BASE_PATH}"`)
    .replaceAll('"href":"/#', `"href":"${PUBLIC_BASE_PATH}/#`)
    // Canonical, OpenGraph, and JSON-LD root URLs so they match /guildford
    .replaceAll(`"${UPSTREAM_ORIGIN}/"`, `"${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`)
    .replaceAll(`"${UPSTREAM_ORIGIN}/#`, `"${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}#`)
    .replaceAll(`"${PUBLIC_ORIGIN}/"`, `"${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`)
    .replaceAll(`"${PUBLIC_ORIGIN}/#`, `"${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}#`);
}

function rewritePlainHtml(html) {
  return rewriteCommonUrls(html)
    .replaceAll('href="/"', `href="${PUBLIC_BASE_PATH}"`)
    .replaceAll('href="/#', `href="${PUBLIC_BASE_PATH}/#`);
}

/**
 * Parses a decoded React Flight stream at the UTF-8 byte level, rewrites URLs
 * inside line-delimited rows and UTF-8 `T` frames, and recalculates `:T<hex>,`
 * byte lengths so Flight framing stays valid. Returns `null` on unexpected syntax.
 */
function rewriteFlightStream(flightText) {
  if (!flightText) return '';
  const buf = Buffer.from(flightText, 'utf8');
  const out = [];
  let pos = 0;

  while (pos < buf.length) {
    const colon = buf.indexOf(0x3a, pos);
    if (colon === -1 || colon + 1 >= buf.length) return null;

    const idStr = buf.subarray(pos, colon).toString('ascii');
    if (!/^[0-9a-f]*$/i.test(idStr)) return null;

    const tagByte = buf[colon + 1];
    if (FLIGHT_LENGTH_TAGS.has(tagByte)) {
      const comma = buf.indexOf(0x2c, colon + 2);
      if (comma === -1) return null;

      const hexLen = buf.subarray(colon + 2, comma).toString('ascii');
      if (!/^[0-9a-f]+$/i.test(hexLen)) return null;

      const byteLen = Number.parseInt(hexLen, 16);
      const payloadStart = comma + 1;
      const payloadEnd = payloadStart + byteLen;
      if (Number.isNaN(byteLen) || payloadEnd > buf.length) return null;

      if (tagByte === 0x54) {
        const payloadText = buf.subarray(payloadStart, payloadEnd).toString('utf8');
        const rewrittenPayload = rewriteCommonUrls(payloadText);
        const payloadBuf = Buffer.from(rewrittenPayload, 'utf8');
        out.push(
          Buffer.from(`${idStr}:T${payloadBuf.length.toString(16)},`, 'ascii'),
          payloadBuf
        );
      } else {
        out.push(buf.subarray(pos, payloadEnd));
      }
      pos = payloadEnd;
    } else {
      const nl = buf.indexOf(0x0a, colon + 1);
      const lineEnd = nl === -1 ? buf.length : nl;
      const lineText = buf.subarray(pos, lineEnd).toString('utf8');
      out.push(Buffer.from(rewriteCommonUrls(lineText), 'utf8'));
      if (nl !== -1) {
        out.push(Buffer.from([0x0a]));
        pos = nl + 1;
      } else {
        pos = buf.length;
      }
    }
  }

  return Buffer.concat(out).toString('utf8');
}

function serializeFlightPushScripts(scriptAttrs, flightText) {
  const scripts = [];
  let i = 0;
  while (i < flightText.length) {
    let end = Math.min(flightText.length, i + FLIGHT_SCRIPT_CHUNK_CHARS);
    if (end < flightText.length) {
      const lastCode = flightText.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end += 1;
      }
    }
    const chunk = flightText.slice(i, end);
    const jsonArg = JSON.stringify([1, chunk])
      .replaceAll('<', '\\u003c')
      .replaceAll('\u2028', '\\u2028')
      .replaceAll('\u2029', '\\u2029');
    scripts.push(`<script${scriptAttrs}>self.__next_f.push(${jsonArg})</script>`);
    i = end;
  }
  return scripts.join('');
}

function rewriteHtmlDocument(html) {
  NEXT_F_PUSH_SCRIPT_RE.lastIndex = 0;
  const matches = [];
  let canRewriteFlight = true;
  let match;

  while ((match = NEXT_F_PUSH_SCRIPT_RE.exec(html)) !== null) {
    let parsed = null;
    try {
      parsed = JSON.parse(match[2]);
    } catch {
      canRewriteFlight = false;
    }
    if (!Array.isArray(parsed) || parsed[0] !== 1 || typeof parsed[1] !== 'string') {
      canRewriteFlight = false;
    }
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      attrs: match[1],
      raw: match[0],
      payload: parsed && parsed[0] === 1 && typeof parsed[1] === 'string' ? parsed[1] : null,
    });
  }

  if (matches.length === 0) {
    return rewritePlainHtml(html);
  }

  const rewrittenFlight = canRewriteFlight
    ? rewriteFlightStream(matches.map((m) => m.payload).join(''))
    : null;

  const parts = [];
  let cursor = 0;
  const emitIndex = matches.length - 1;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.start > cursor) {
      parts.push(rewritePlainHtml(html.slice(cursor, m.start)));
    }
    if (rewrittenFlight === null) {
      parts.push(m.raw);
    } else if (i === emitIndex) {
      parts.push(serializeFlightPushScripts(m.attrs, rewrittenFlight));
    }
    cursor = m.end;
  }

  if (cursor < html.length) {
    parts.push(rewritePlainHtml(html.slice(cursor)));
  }

  return parts.join('');
}

function rewriteRscPayload(body) {
  const rewritten = rewriteFlightStream(body);
  return rewritten !== null ? rewritten : body;
}

function rewriteJavaScript(body) {
  return body
    // Patch Turbopack runtime chunk base (`let t="/_next/"`) without breaking indexOf("/_next/")
    .replaceAll('="/_next/"', `="${PUBLIC_BASE_PATH}/_next/"`)
    .replaceAll('"/_next/image"', `"${PUBLIC_BASE_PATH}/_next/image"`)
    // Static assets inside client bundles
    .replaceAll('"/images/', `"${PUBLIC_BASE_PATH}/images/`)
    .replaceAll('"/mtc-hero-video.mp4"', `"${PUBLIC_BASE_PATH}/mtc-hero-video.mp4"`)
    // API & client router navigation paths (quotes and template literals)
    .replaceAll('`/api/', `\`${PUBLIC_BASE_PATH}/api/`)
    .replaceAll('"/api/', `"${PUBLIC_BASE_PATH}/api/`)
    .replaceAll('`/availability', `\`${PUBLIC_BASE_PATH}/availability`)
    .replaceAll('"/availability', `"${PUBLIC_BASE_PATH}/availability`)
    .replaceAll('`/booking', `\`${PUBLIC_BASE_PATH}/booking`)
    .replaceAll('"/booking', `"${PUBLIC_BASE_PATH}/booking`)
    .replaceAll('"/services/', `"${PUBLIC_BASE_PATH}/services/`)
    .replaceAll('"/thank-you"', `"${PUBLIC_BASE_PATH}/thank-you"`)
    // The cookie-consent banner is a client component, so its legal links live
    // here rather than in the server HTML. Both quotes are matched so that doc
    // URLs such as `.../reference/functions/cookies#opts` are left alone.
    .replaceAll('"/cookies"', `"${PUBLIC_BASE_PATH}/cookies"`)
    .replaceAll('"/privacy"', `"${PUBLIC_BASE_PATH}/privacy"`)
    .replaceAll('"/terms"', `"${PUBLIC_BASE_PATH}/terms"`)
    .replaceAll('href:"/"', `href:"${PUBLIC_BASE_PATH}"`)
    .replaceAll('href:"/#', `href:"${PUBLIC_BASE_PATH}/#`);
}

function rewriteCss(body) {
  return body.replace(/url\(\s*(['"]?)\/(?!\/|guildford\/)/g, `url($1${PUBLIC_BASE_PATH}/`);
}

function rewriteLocationHeader(locationValue) {
  if (!locationValue) return locationValue;
  if (locationValue.startsWith(UPSTREAM_ORIGIN)) {
    const suffix = locationValue.slice(UPSTREAM_ORIGIN.length);
    if (!suffix || suffix === '/') return PUBLIC_BASE_PATH;
    return `${PUBLIC_BASE_PATH}${suffix.startsWith('/') ? suffix : '/' + suffix}`;
  }
  if (locationValue.startsWith('/') && !locationValue.startsWith('//')) {
    if (locationValue === '/') return PUBLIC_BASE_PATH;
    if (!locationValue.startsWith(`${PUBLIC_BASE_PATH}/`) && locationValue !== PUBLIC_BASE_PATH) {
      return `${PUBLIC_BASE_PATH}${locationValue}`;
    }
  }
  return locationValue;
}

async function handleProxy(request, context) {
  const params = await context.params;
  const segments = params?.path || [];

  const incomingUrl = new URL(request.url);
  const upstreamPath = buildUpstreamPath(segments);
  const upstreamUrl = buildUpstreamUrl(upstreamPath, incomingUrl);

  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const val = request.headers.get(name);
    if (val) headers.set(name, val);
  }
  const nextUrlHeader = request.headers.get('next-url');
  if (nextUrlHeader) {
    headers.set(
      'next-url',
      nextUrlHeader.startsWith(PUBLIC_BASE_PATH)
        ? nextUrlHeader.slice(PUBLIC_BASE_PATH.length) || '/'
        : nextUrlHeader
    );
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_CONNECT_TIMEOUT_MS);

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: controller.signal,
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  let upstreamRes;
  try {
    upstreamRes = await fetch(upstreamUrl, init);
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
    return NextResponse.json(
      {
        error: isTimeout
          ? 'Guildford upstream request timed out'
          : 'Unable to reach Guildford deployment upstream',
        detail: err?.message,
      },
      { status: isTimeout ? 504 : 502 }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const resHeaders = new Headers();
  const passthroughHeaders = [
    'content-type',
    'cache-control',
    'etag',
    'last-modified',
    'accept-ranges',
    'content-range',
    'vary',
    'x-nextjs-cache',
  ];
  for (const name of passthroughHeaders) {
    const val = upstreamRes.headers.get(name);
    if (val) resHeaders.set(name, val);
  }

  if (typeof upstreamRes.headers.getSetCookie === 'function') {
    for (const cookie of upstreamRes.headers.getSetCookie()) {
      resHeaders.append('set-cookie', cookie);
    }
  } else {
    const setCookie = upstreamRes.headers.get('set-cookie');
    if (setCookie) resHeaders.set('set-cookie', setCookie);
  }

  if (
    (upstreamRes.status === 200 || upstreamRes.status === 206) &&
    !resHeaders.has('set-cookie') &&
    isCacheableAsset(upstreamPath)
  ) {
    resHeaders.set('cache-control', PROXY_ASSET_CACHE_CONTROL);
  }

  const location = upstreamRes.headers.get('location');
  if (location) {
    resHeaders.set('location', rewriteLocationHeader(location));
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    return new NextResponse(null, { status: upstreamRes.status, headers: resHeaders });
  }

  const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
  let textRewriter = null;
  if (contentType.includes('text/html')) {
    textRewriter = rewriteHtmlDocument;
  } else if (contentType.includes('text/x-component')) {
    textRewriter = rewriteRscPayload;
  } else if (contentType.includes('javascript') || contentType.includes('ecmascript')) {
    textRewriter = rewriteJavaScript;
  } else if (contentType.includes('text/css')) {
    textRewriter = rewriteCss;
  }

  if (textRewriter) {
    resHeaders.delete('content-length');
    if (request.method === 'HEAD') {
      return new NextResponse(null, { status: upstreamRes.status, headers: resHeaders });
    }
    const text = await upstreamRes.text();
    return new NextResponse(textRewriter(text), {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  }

  // Binary / media (images, mp4 video, fonts, etc.) — stream directly
  const contentLength = upstreamRes.headers.get('content-length');
  if (contentLength) resHeaders.set('content-length', contentLength);

  return new NextResponse(request.method === 'HEAD' ? null : upstreamRes.body, {
    status: upstreamRes.status,
    headers: resHeaders,
  });
}

export async function GET(request, context) {
  return handleProxy(request, context);
}

export async function HEAD(request, context) {
  return handleProxy(request, context);
}

export async function POST(request, context) {
  return handleProxy(request, context);
}

export async function OPTIONS(request, context) {
  return handleProxy(request, context);
}
