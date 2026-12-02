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

function buildUpstreamPath(pathSegments = []) {
  if (!pathSegments || pathSegments.length === 0) {
    return '/';
  }
  return '/' + pathSegments.map((seg) => encodeURIComponent(seg)).join('/');
}

function rewriteHtmlAndRsc(body) {
  return body
    // Next.js assets & image optimizer (quotes, srcset comma-separated, and JSON-escaped)
    .replaceAll('"/_next/', `"${PUBLIC_BASE_PATH}/_next/`)
    .replaceAll(', /_next/', `, ${PUBLIC_BASE_PATH}/_next/`)
    .replaceAll('\\/_next\\/', `\\${PUBLIC_BASE_PATH}\\/_next\\/`)
    // Static public assets
    .replaceAll('"/images/', `"${PUBLIC_BASE_PATH}/images/`)
    .replaceAll('"/mtc-hero-video.mp4', `"${PUBLIC_BASE_PATH}/mtc-hero-video.mp4`)
    .replaceAll('"/favicon.webp', `"${PUBLIC_BASE_PATH}/favicon.webp`)
    // Internal Guildford app routes (HTML attributes & RSC flight payloads)
    .replaceAll('"/availability', `"${PUBLIC_BASE_PATH}/availability`)
    .replaceAll('"/booking', `"${PUBLIC_BASE_PATH}/booking`)
    .replaceAll('"/services/', `"${PUBLIC_BASE_PATH}/services/`)
    .replaceAll('"/thank-you"', `"${PUBLIC_BASE_PATH}/thank-you"`)
    .replaceAll('href="/"', `href="${PUBLIC_BASE_PATH}"`)
    .replaceAll('href="/#', `href="${PUBLIC_BASE_PATH}/#`)
    .replaceAll('"href":"/"', `"href":"${PUBLIC_BASE_PATH}"`)
    .replaceAll('"href":"/#', `"href":"${PUBLIC_BASE_PATH}/#`)
    .replaceAll('\\"href\\":\\"/\\"', `\\"href\\":\\"${PUBLIC_BASE_PATH}\\"`)
    .replaceAll('\\"href\\":\\"/#', `\\"href\\":\\"${PUBLIC_BASE_PATH}/#`)
    // Canonical, OpenGraph, and JSON-LD URLs so they match /guildford
    .replaceAll(
      `<link rel="canonical" href="${UPSTREAM_ORIGIN}/"`,
      `<link rel="canonical" href="${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`
    )
    .replaceAll(
      `<link rel="canonical" href="${PUBLIC_ORIGIN}/"`,
      `<link rel="canonical" href="${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`
    )
    .replaceAll(
      `<meta property="og:url" content="${UPSTREAM_ORIGIN}/"`,
      `<meta property="og:url" content="${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`
    )
    .replaceAll(
      `<meta property="og:url" content="${PUBLIC_ORIGIN}/"`,
      `<meta property="og:url" content="${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`
    )
    .replaceAll(`${PUBLIC_ORIGIN}/#`, `${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}#`)
    .replaceAll(
      `"name":"Mobile Tyre Fitting Guildford","item":"${PUBLIC_ORIGIN}/"`,
      `"name":"Mobile Tyre Fitting Guildford","item":"${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}"`
    );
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
  const upstreamUrl = `${UPSTREAM_ORIGIN}${upstreamPath}${incomingUrl.search}`;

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

  const location = upstreamRes.headers.get('location');
  if (location) {
    resHeaders.set('location', rewriteLocationHeader(location));
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    return new NextResponse(null, { status: upstreamRes.status, headers: resHeaders });
  }

  const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

  if (
    contentType.includes('text/html') ||
    contentType.includes('text/x-component')
  ) {
    const text = await upstreamRes.text();
    const rewritten = rewriteHtmlAndRsc(text);
    resHeaders.delete('content-length');
    return new NextResponse(rewritten, {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  }

  if (
    contentType.includes('javascript') ||
    contentType.includes('ecmascript')
  ) {
    const text = await upstreamRes.text();
    const rewritten = rewriteJavaScript(text);
    resHeaders.delete('content-length');
    return new NextResponse(rewritten, {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  }

  if (contentType.includes('text/css')) {
    const text = await upstreamRes.text();
    const rewritten = rewriteCss(text);
    resHeaders.delete('content-length');
    return new NextResponse(rewritten, {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  }

  // Binary / media (images, mp4 video, fonts, etc.) — stream directly
  const contentLength = upstreamRes.headers.get('content-length');
  if (contentLength) resHeaders.set('content-length', contentLength);

  return new NextResponse(upstreamRes.body, {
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
