'use strict';

/**
 * iheard Static Site Crawler
 *
 * Crawls https://www.cancer.org.au/iheard and produces a fully
 * self-contained static site in ./dist/ ready for Netlify deployment.
 *
 * What it does:
 *  - Crawls every page under /iheard/**
 *  - Strips the /iheard prefix so the site deploys at the root
 *  - Downloads all /_next/static/ JS+CSS bundles (preserves interactivity)
 *  - Downloads and rewrites /_next/image?url=... optimised images to originals
 *  - Downloads all Kontent.ai CDN images (logos, hero images, favicons)
 *  - Downloads all /assets/pdf/* PDFs (served without extension via _headers)
 *  - Downloads all Kontent.ai CDN audio files
 *  - Writes Netlify _redirects, _headers, and netlify.toml
 */

const axios    = require('axios');
const cheerio  = require('cheerio');
const fs       = require('fs-extra');
const path     = require('path');
const { URL }  = require('url');
const pLimit   = require('p-limit');
const crypto   = require('crypto');

// ─── Config ───────────────────────────────────────────────────────────────────

const ORIGIN       = 'https://www.cancer.org.au';
const GUIDES_BASE  = '/iheard';
const OUT          = path.resolve(__dirname, 'dist');
const CONCURRENCY  = 4;    // parallel requests — be polite
const DELAY_MS     = 250;  // ms between requests per worker

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
           '(KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

// ─── State ────────────────────────────────────────────────────────────────────

/** sitePath ('/some-page') → raw HTML string */
const crawledPages  = new Map();

/** /_next/image?url=... → { origUrl, localFile, sitePath } */
const nextImgMap    = new Map();

/** /_next/static/... paths (relative, no query) */
const staticAssets  = new Set();

/** /fonts/... paths (relative) */
const fontAssets    = new Set();

/** /assets/pdf/slug  (no extension, as it appears in the HTML) */
const pdfPaths      = new Set();

/** cdnUrl → { localFile, sitePath } */
const audioMap      = new Map();

/** Kontent.ai CDN image base URL (no query, no port) → { localFile, sitePath, downloadUrl } */
const kcImgMap      = new Map();

/** Absolute page URLs already visited / queued */
const pageVisited   = new Set();

/** Absolute paths on ORIGIN queued to crawl */
const pageQueue     = [GUIDES_BASE];

// ─── HTTP ─────────────────────────────────────────────────────────────────────

const http = axios.create({
  headers: { 'User-Agent': UA },
  timeout: 60_000,
  maxRedirects: 10,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── URL helpers ──────────────────────────────────────────────────────────────

/** Resolve href relative to pageAbsUrl, return null if off-domain or invalid */
function resolve(href, pageAbsUrl) {
  if (!href || href.startsWith('mailto:') || href.startsWith('tel:') ||
      href.startsWith('javascript:') || href.startsWith('#')) return null;
  try {
    const u = new URL(href, pageAbsUrl);
    return u.hostname === 'www.cancer.org.au' ? u.href : null;
  } catch { return null; }
}

/** True if an absolute cancer.org.au URL is within the iheard section */
function isGuidePage(absUrl) {
  if (!absUrl) return false;
  const p = new URL(absUrl).pathname;
  return p === GUIDES_BASE || p.startsWith(GUIDES_BASE + '/');
}

/**
 * Convert an iheard absolute URL to the site-root-relative path.
 *   https://www.cancer.org.au/iheard          → /
 *   https://www.cancer.org.au/iheard/question → /question
 */
function toSitePath(absUrl) {
  const p = new URL(absUrl).pathname.replace(/\/$/, '');
  if (p === GUIDES_BASE || p === '') return '/';
  if (p.startsWith(GUIDES_BASE + '/')) return p.slice(GUIDES_BASE.length);
  return p;
}

/** Site path → output file  (/question → dist/question/index.html) */
function sitePathToFile(sitePath) {
  const clean = sitePath.replace(/\/$/, '');
  if (!clean || clean === '/') return path.join(OUT, 'index.html');
  return path.join(OUT, ...clean.slice(1).split('/'), 'index.html');
}

/** Short deterministic hash of a URL for unique filenames */
function shortHash(s) {
  return crypto.createHash('md5').update(s).digest('hex').slice(0, 8);
}

// ─── Asset collection (phase 1) ───────────────────────────────────────────────

/**
 * Register a /_next/image?url=... src in nextImgMap if not already seen.
 * Returns the mapped sitePath or the original src if unmapped.
 */
function registerNextImage(raw) {
  if (!raw || !raw.includes('/_next/image')) return raw;
  if (nextImgMap.has(raw)) return nextImgMap.get(raw).sitePath;
  try {
    const params  = new URL(raw, ORIGIN);
    const origUrl = params.searchParams.get('url');
    if (!origUrl) return raw;
    const full    = origUrl.startsWith('http') ? origUrl : ORIGIN + origUrl;
    const u       = new URL(full);
    const base    = path.basename(u.pathname) || 'image';
    const ext     = path.extname(base) || '.jpg';
    const stem    = path.basename(base, ext);
    const fname   = `${stem}-${shortHash(full)}${ext}`;
    const info    = {
      origUrl:   full,
      localFile: path.join(OUT, 'assets', 'images', fname),
      sitePath:  `/assets/images/${fname}`,
    };
    nextImgMap.set(raw, info);
    return info.sitePath;
  } catch { return raw; }
}

/**
 * Register a Kontent.ai CDN image URL in kcImgMap.
 * Handles both with/without port 443, with/without query params.
 * Skips .mp3 audio files (handled separately).
 */
function registerKcImage(rawUrl) {
  if (!rawUrl || !rawUrl.includes('kc-usercontent.com')) return;
  if (rawUrl.includes('.mp3')) return; // audio handled separately

  // Decode HTML entities so we can build a valid HTTP URL for downloading
  const decoded = rawUrl.replace(/&amp;/g, '&');

  // Normalize: strip explicit :443 port (redundant for https), strip query params → key
  // Also sanitise trailing non-URL chars that leak in from JSON \" escaping, CSS url(), etc.
  const cleanBase = decoded.replace(/:443\//, '/').split('?')[0].replace(/[\\),;\s]+$/, '');
  if (!cleanBase || kcImgMap.has(cleanBase)) return;

  try {
    const u     = new URL(cleanBase);
    const parts = u.pathname.split('/').filter(Boolean);
    // URL structure: /tenantGUID/assetGUID/filename
    const fname     = decodeURIComponent(parts[parts.length - 1] || 'image');
    const guidPart  = parts[parts.length - 2] || '';
    const guidPfx   = guidPart.slice(0, 8);
    const ext       = path.extname(fname) || '.png';
    const stem      = path.basename(fname, ext);
    const localName = `${stem}-${guidPfx}${ext}`;
    // Use the full download URL (with params) — falls back to cleanBase if no params
    const downloadUrl = decoded.replace(/:443\//, '/').replace(/[\\),;\s]+$/, '') || cleanBase;
    kcImgMap.set(cleanBase, {
      localFile:   path.join(OUT, 'assets', 'images', localName),
      sitePath:    `/assets/images/${localName}`,
      downloadUrl,
    });
  } catch { /* skip unresolvable URLs */ }
}

function collectAssets(html, pageAbsUrl) {
  const $ = cheerio.load(html, { decodeEntities: false });

  // ── Discover more iheard pages ───────────────────────────────────────────────
  $('a[href]').each((_, el) => {
    const abs = resolve($(el).attr('href'), pageAbsUrl);
    if (abs && isGuidePage(abs) && !pageVisited.has(abs)) {
      pageVisited.add(abs);
      pageQueue.push(new URL(abs).pathname);
    }
  });

  // ── _next/static JS + CSS ────────────────────────────────────────────────────
  $('link[href], script[src]').each((_, el) => {
    const val = el.name === 'link' ? $(el).attr('href') : $(el).attr('src');
    if (val && val.startsWith('/_next/')) staticAssets.add(val.split('?')[0]);
  });

  // Preload links (e.g. preloaded images, fonts)
  $('link[rel="preload"][href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && href.startsWith('/_next/')) {
      if (!href.startsWith('/_next/image')) staticAssets.add(href.split('?')[0]);
      else registerNextImage(href);
    }
    if (href && href.startsWith('/fonts/')) fontAssets.add(href.split('?')[0]);
  });

  // ── Images via /_next/image ──────────────────────────────────────────────────
  $('img[src]').each((_, el) => registerNextImage($(el).attr('src')));

  $('img[srcset]').each((_, el) => {
    ($(el).attr('srcset') || '').split(',').forEach((part) => {
      registerNextImage(part.trim().split(/\s+/)[0]);
    });
  });

  // Inline style: background-image: url(/_next/image?...)
  $('[style]').each((_, el) => {
    const style = $(el).attr('style') || '';
    const m = style.match(/url\(['"]?(.*?)['"]?\)/);
    if (m && m[1]) registerNextImage(m[1]);
  });

  // ── PDFs ─────────────────────────────────────────────────────────────────────
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && href.startsWith('/assets/pdf/')) pdfPaths.add(href);
  });

  // ── Audio: Kontent.ai CDN ─────────────────────────────────────────────────────
  const collectAudio = (src) => {
    if (!src || audioMap.has(src)) return;
    if (!src.includes('kc-usercontent.com')) return;
    // Decode percent-encoded filename
    const raw   = new URL(src).pathname;
    const fname = decodeURIComponent(path.basename(raw));
    audioMap.set(src, {
      localFile: path.join(OUT, 'assets', 'audio', fname),
      sitePath:  `/assets/audio/${fname}`,
    });
  };

  $('audio[src]').each((_, el) => collectAudio($(el).attr('src')));
  $('audio source[src]').each((_, el) => collectAudio($(el).attr('src')));

  // Also regex-scan the raw HTML for audio URLs embedded in JS data / data attrs
  const kcRe = /https?:\/\/assets-au-\d+\.kc-usercontent\.com(?::\d+)?\/[^"'\s<>)\\]+\.mp3/g;
  for (const m of html.matchAll(kcRe)) collectAudio(m[0]);

  // ── Kontent.ai CDN images (logos, hero images, favicons) ─────────────────────
  const kcImgRe = /https?:\/\/assets-au-\d+\.kc-usercontent\.com(?::\d+)?\/(?:[^"'\s<>)\\]|&amp;)+/g;
  for (const m of html.matchAll(kcImgRe)) {
    if (!m[0].includes('.mp3')) registerKcImage(m[0]);
  }
  // Also explicitly handle img src/srcset in case they're missed by regex
  $('img[src]').each((_, el) => registerKcImage($(el).attr('src')));
  $('img[srcset]').each((_, el) => {
    ($(el).attr('srcset') || '').split(',').forEach((p) => {
      registerKcImage(p.trim().split(/\s+/)[0]);
    });
  });
}

// ─── Phase 1: Crawl all pages ─────────────────────────────────────────────────

async function crawlAllPages() {
  const limit = pLimit(CONCURRENCY);

  const processPath = async (absPath) => {
    const absUrl = ORIGIN + absPath;
    // pageVisited tracks the absolute URL; for the seed we add it here
    if (!pageVisited.has(absUrl)) pageVisited.add(absUrl);

    await sleep(DELAY_MS);

    let html;
    try {
      const res = await http.get(absUrl, { responseType: 'text' });
      html = res.data;
    } catch (e) {
      console.error(`  ✗ ${absPath}  — ${e.message}`);
      return;
    }

    const sitePath = toSitePath(absUrl);
    crawledPages.set(sitePath, html);
    collectAssets(html, absUrl);
    console.log(`  ✓  ${sitePath}`);
  };

  // Mark seed as visited before queue starts
  pageVisited.add(ORIGIN + GUIDES_BASE);

  while (pageQueue.length > 0) {
    const batch = pageQueue.splice(0, CONCURRENCY);
    await Promise.all(batch.map((p) => limit(() => processPath(p))));
  }

  console.log(`\n  → ${crawledPages.size} pages crawled`);
}

// ─── Phase 2: Download assets ─────────────────────────────────────────────────

async function downloadFile(url, localFile, label) {
  if (await fs.pathExists(localFile)) {
    process.stdout.write('·');
    return true;
  }
  await fs.ensureDir(path.dirname(localFile));
  try {
    const res = await http.get(url, { responseType: 'arraybuffer' });
    await fs.writeFile(localFile, Buffer.from(res.data));
    process.stdout.write(label);
    return true;
  } catch (e) {
    console.error(`\n  ✗ ${url}  — ${e.message}`);
    return false;
  }
}

async function downloadAllAssets() {
  const limit = pLimit(CONCURRENCY);
  const jobs  = [];

  // /_next/static/ JS + CSS
  // Decode percent-encoded path segments (e.g. %5B%5B...slug%5D%5D → [[...slug]])
  for (const sp of staticAssets) {
    const localPath = path.join(OUT, decodeURIComponent(sp));
    jobs.push(limit(() => downloadFile(ORIGIN + sp, localPath, 's')));
  }

  // Fonts (/fonts/woff2/* and /fonts/woff/*)
  for (const fp of fontAssets) {
    jobs.push(limit(() => downloadFile(ORIGIN + fp, path.join(OUT, fp), 's')));
  }

  // Images (original, not optimised)
  for (const [, info] of nextImgMap) {
    jobs.push(limit(() => downloadFile(info.origUrl, info.localFile, 'i')));
  }

  // PDFs — save WITHOUT .pdf extension so the URL in the dropdown still resolves.
  // Netlify _headers sets Content-Type: application/pdf for /assets/pdf/*.
  for (const pdfPath of pdfPaths) {
    const fname    = path.basename(pdfPath);
    const localFile = path.join(OUT, 'assets', 'pdf', fname);
    jobs.push(limit(() => downloadFile(ORIGIN + pdfPath, localFile, 'p')));
  }

  // Kontent.ai CDN images (logos, hero images, favicons)
  for (const [, info] of kcImgMap) {
    jobs.push(limit(() => downloadFile(info.downloadUrl, info.localFile, 'I')));
  }

  // Audio
  for (const [url, info] of audioMap) {
    jobs.push(limit(() => downloadFile(url, info.localFile, 'a')));
  }

  await Promise.all(jobs);

  // For any image that failed to download and looks like a numeric variant
  // (e.g. Cancer_Council_Logo-eee8491e.png-0), copy from the base file so React
  // hydration doesn't show a broken image icon when the component re-renders.
  let variantsCopied = 0;
  for (const [, info] of kcImgMap) {
    if (await fs.pathExists(info.localFile)) continue;
    const base = info.localFile.replace(/-\d+$/, ''); // strip trailing -N
    if (base !== info.localFile && await fs.pathExists(base)) {
      await fs.copy(base, info.localFile);
      variantsCopied++;
    }
  }
  if (variantsCopied) console.log(`\n  → Created ${variantsCopied} missing variant image(s) from base`);

  // Download manifest.json and rewrite CDN icon URLs to local paths
  try {
    const manifestUrl = ORIGIN + '/manifest.json';
    const mResp = await axios.get(manifestUrl, { headers: { 'User-Agent': UA }, responseType: 'json' });
    const manifest = mResp.data;
    if (manifest.icons) {
      for (const icon of manifest.icons) {
        if (icon.src && icon.src.includes('kc-usercontent.com')) {
          registerKcImage(icon.src);
          const info = kcImgMap.get(icon.src.replace(/:443\//, '/').split('?')[0].replace(/[\\),;\s]+$/, ''));
          if (info) icon.src = info.sitePath;
        }
      }
    }
    if (manifest.start_url) manifest.start_url = '/';
    if (manifest.scope) manifest.scope = '/';
    await fs.writeFile(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    process.stdout.write('m');
  } catch (e) { console.warn('\n  ⚠ manifest.json download failed:', e.message); }

  // Scan downloaded CSS files for any remaining CDN URLs and rewrite them
  const cssDir = path.join(OUT, '_next', 'static', 'css');
  if (await fs.pathExists(cssDir)) {
    const cssFiles = (await fs.readdir(cssDir)).filter(f => f.endsWith('.css'));
    for (const cf of cssFiles) {
      const cssPath = path.join(cssDir, cf);
      let css = await fs.readFile(cssPath, 'utf8');
      const kcCssRe = /https?:\/\/(?:preview-)?assets-au-\d+\.kc-usercontent\.com[^)'"]+/g;
      const changed = css.replace(kcCssRe, (match) => {
        const clean = match.replace(/:443\//, '/').replace(/[\\),;\s]+$/, '');
        const base = clean.split('?')[0];
        if (!kcImgMap.has(base) && !clean.includes('.mp3')) registerKcImage(clean);
        const info = kcImgMap.get(base);
        return info ? info.sitePath : match;
      });
      if (changed !== css) await fs.writeFile(cssPath, changed, 'utf8');
    }
  }

  console.log(`\n\n  → s=static  i=/_next/image  I=kc-cdn image  p=pdf  a=audio  ·=cached`);
  console.log(`  → ${staticAssets.size} static, ${nextImgMap.size + kcImgMap.size} images ` +
              `(${kcImgMap.size} CDN), ${pdfPaths.size} PDFs, ${audioMap.size} audio`);
}

// ─── Phase 3: Rewrite and save pages ─────────────────────────────────────────

/**
 * Post-process the final HTML string to replace any remaining Kontent.ai CDN
 * URLs (images AND audio) that weren't caught by cheerio attribute rewriting.
 */
function rewriteKcUrls(html) {
  return html.replace(
    /https?:\/\/assets-au-\d+\.kc-usercontent\.com(?::\d+)?\/(?:[^"'\s<>)\\]|&amp;)*/g,
    (match) => {
      const decoded  = match.replace(/&amp;/g, '&').replace(/[\\),;\s]+$/, '');
      const cleanUrl = decoded.replace(/:443\//, '/');

      if (cleanUrl.includes('.mp3')) {
        const info = audioMap.get(cleanUrl) || audioMap.get(cleanUrl.split('?')[0]);
        return info ? info.sitePath : match;
      }
      const cleanBase = cleanUrl.split('?')[0];
      const info = kcImgMap.get(cleanBase);
      return info ? info.sitePath : match;
    }
  );
}

/** Rewrite a single /_next/image src to the local path (or return unchanged) */
function rewriteNextImg(raw) {
  if (!raw || !raw.includes('/_next/image')) return raw;
  const info = nextImgMap.get(raw);
  return info ? info.sitePath : raw;
}

function rewritePage(sitePath, rawHtml) {
  const pageAbsUrl = ORIGIN + GUIDES_BASE + (sitePath === '/' ? '' : sitePath);
  const $ = cheerio.load(rawHtml, { decodeEntities: false });

  // ── Internal iheard links ─────────────────────────────────────────────────────
  $('a[href]').each((_, el) => {
    const abs = resolve($(el).attr('href'), pageAbsUrl);
    if (abs && isGuidePage(abs)) {
      $(el).attr('href', toSitePath(abs));
    }
  });

  // ── _next/image → local original ─────────────────────────────────────────────
  $('img[src]').each((_, el) => {
    $(el).attr('src', rewriteNextImg($(el).attr('src')));
  });

  $('img[srcset]').each((_, el) => {
    const rewritten = ($(el).attr('srcset') || '')
      .split(',')
      .map((part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        return [rewriteNextImg(url), ...rest].join(' ');
      })
      .join(', ');
    $(el).attr('srcset', rewritten);
  });

  // Preload links
  $('link[rel="preload"][href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && href.includes('/_next/image')) {
      $(el).attr('href', rewriteNextImg(href));
    }
  });

  // Inline style background-image
  $('[style]').each((_, el) => {
    const style = $(el).attr('style') || '';
    $(el).attr(
      'style',
      style.replace(/url\(['"]?(.*?)['"]?\)/g, (_, u) => `url('${rewriteNextImg(u)}')`)
    );
  });

  // ── Kontent.ai CDN images (img src, link href, meta content, style) ──────────
  const kcLookup = (raw) => {
    if (!raw || !raw.includes('kc-usercontent.com')) return null;
    const decoded = raw.replace(/&amp;/g, '&');
    const base    = decoded.replace(/:443\//, '/').split('?')[0];
    return kcImgMap.get(base) || null;
  };

  $('img[src]').each((_, el) => {
    const info = kcLookup($(el).attr('src'));
    if (info) $(el).attr('src', info.sitePath);
  });
  $('img[srcset]').each((_, el) => {
    const rewritten = ($(el).attr('srcset') || '')
      .split(',')
      .map((part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        const info = kcLookup(url);
        return [info ? info.sitePath : url, ...rest].join(' ');
      })
      .join(', ');
    $(el).attr('srcset', rewritten);
  });
  $('link[href]').each((_, el) => {
    const info = kcLookup($(el).attr('href'));
    if (info) $(el).attr('href', info.sitePath);
  });
  $('meta[content]').each((_, el) => {
    const info = kcLookup($(el).attr('content'));
    if (info) $(el).attr('content', info.sitePath);
  });
  $('[style]').each((_, el) => {
    const style = $(el).attr('style') || '';
    const newStyle = style.replace(
      /url\(['"]?(https?:\/\/assets-au-\d+\.kc-usercontent\.com[^"')]+)['"]?\)/g,
      (_, url) => {
        const info = kcLookup(url);
        return info ? `url('${info.sitePath}')` : `url('${url}')`;
      }
    );
    if (newStyle !== style) $(el).attr('style', newStyle);
  });

  // ── Audio CDN → local ─────────────────────────────────────────────────────────
  $('audio[src]').each((_, el) => {
    const info = audioMap.get($(el).attr('src'));
    if (info) $(el).attr('src', info.sitePath);
  });
  $('audio source[src]').each((_, el) => {
    const info = audioMap.get($(el).attr('src'));
    if (info) $(el).attr('src', info.sitePath);
  });

  // ── __NEXT_DATA__ — strip /iheard from page/asPath ───────────────────────────
  // This prevents the Next.js router from trying to navigate to the wrong path.
  const ndEl = $('script#__NEXT_DATA__');
  if (ndEl.length) {
    try {
      const data = JSON.parse(ndEl.html());
      if (typeof data.page === 'string') {
        data.page = data.page.replace(GUIDES_BASE, '') || '/';
      }
      if (typeof data.asPath === 'string') {
        // asPath can include query string — preserve it
        const [p, qs] = data.asPath.split('?');
        const newP    = toSitePath(ORIGIN + p);
        data.asPath   = qs ? `${newP}?${qs}` : newP;
      }
      ndEl.html(JSON.stringify(data));
    } catch { /* leave as-is if JSON parse fails */ }
  }

  // ── Canonical + OG URL ───────────────────────────────────────────────────────
  $('link[rel="canonical"]').each((_, el) => {
    const abs = resolve($(el).attr('href'), pageAbsUrl);
    if (abs && isGuidePage(abs)) $(el).attr('href', toSitePath(abs));
  });
  $('meta[property="og:url"]').each((_, el) => {
    const abs = resolve($(el).attr('content'), pageAbsUrl);
    if (abs && isGuidePage(abs)) $(el).attr('content', toSitePath(abs));
  });

  // Post-process: replace any remaining CDN URLs in __NEXT_DATA__, data attrs, etc.
  return rewriteKcUrls($.html());
}

async function saveAllPages() {
  for (const [sitePath, rawHtml] of crawledPages) {
    const html    = rewritePage(sitePath, rawHtml);
    const outFile = sitePathToFile(sitePath);
    await fs.ensureDir(path.dirname(outFile));
    await fs.writeFile(outFile, html, 'utf8');
    console.log(`  ✓  ${sitePath}`);
  }
  console.log(`\n  → ${crawledPages.size} pages saved`);
}

// ─── Phase 4: Netlify config ──────────────────────────────────────────────────

async function writeNetlifyConfig() {
  // _redirects — catch any /iheard/... URLs left in JS bundles
  const redirects = [
    '# Redirect any residual /iheard/* URLs (e.g. from JS bundles)',
    `/iheard  /  301`,
    `/iheard/*  /:splat  301`,
    '',
  ].join('\n');
  await fs.writeFile(path.join(OUT, '_redirects'), redirects, 'utf8');

  // _headers
  const headers = [
    '# PDFs served without file extension — set Content-Type so browsers open inline',
    '/assets/pdf/*',
    '  Content-Type: application/pdf',
    '  Content-Disposition: inline',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '# Immutable cache for hashed Next.js bundles',
    '/_next/static/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '# Long cache for audio (large files, don\'t change)',
    '/assets/audio/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '# Images',
    '/assets/images/*',
    '  Cache-Control: public, max-age=86400',
    '',
  ].join('\n');
  await fs.writeFile(path.join(OUT, '_headers'), headers, 'utf8');

  console.log('  ✓  _redirects, _headers');
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('════════════════════════════════════════');
  console.log('  iheard — Static Site Crawler          ');
  console.log('════════════════════════════════════════\n');

  await fs.ensureDir(OUT);

  console.log('Phase 1 — Crawling pages…');
  await crawlAllPages();

  console.log('\nPhase 2 — Downloading assets…');
  console.log('  (s=static js/css  i=image  p=pdf  a=audio  ·=cached)\n ');
  await downloadAllAssets();

  console.log('\nPhase 3 — Rewriting links and saving pages…');
  await saveAllPages();

  console.log('\nPhase 4 — Writing Netlify config…');
  await writeNetlifyConfig();

  console.log(`
════════════════════════════════════════
  Done!

  Pages  : ${crawledPages.size}
  PDFs   : ${pdfPaths.size}
  Audio  : ${audioMap.size}
  Images : ${nextImgMap.size + kcImgMap.size} (${kcImgMap.size} CDN + ${nextImgMap.size} next/image)
  Static : ${staticAssets.size}

  Output : dist/

  To deploy:
    • Netlify drag-and-drop  →  drag the dist/ folder
    • Netlify CLI            →  netlify deploy --dir=dist --prod
    • Git-connected          →  push repo (netlify.toml sets publish=dist)
════════════════════════════════════════
`);
}

main().catch((err) => {
  console.error('\nFatal error:', err);
  process.exit(1);
});
