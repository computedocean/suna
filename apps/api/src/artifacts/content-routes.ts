// The artifact content server — UNAUTHENTICATED, capability-gated. It serves an
// artifact's files from Files (at a commit for an old version); a doc's Markdown is rendered with the doc
// stylesheet, and `?print=1` on a doc opens the print dialog (Export as PDF). `?download=1` sends
// any file as an attachment, a doc's Markdown as written (Download). Forms:
//   /v1/artifacts/s/:token/<path>   a signed view token (private, project and
//                                   shared artifacts; minted by the
//                                   authenticated routes, latest or one commit)
//   /v1/artifacts/p/:artifactId/<path>  a public artifact's current version
//   /v1/artifacts/meta/:artifactId      a public artifact's title, type and top-level files
// No form serves an artifact in the project folder while Kortix owns it
// (`contentServed`): none names a caller whose repository access it could check.
// Every response is a CSP sandbox. On the API origin it has no same-origin: the
// page runs in an opaque origin and reaches no Kortix cookie, storage or API
// session. On ARTIFACT_CONTENT_URL (another site) the page keeps that origin, so
// an embedded player that needs an origin (YouTube, Vimeo) plays.
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { config } from '../config';
import { errors, json, makeOpenApiApp } from '../openapi';
import { verifyChannelState } from '../channels/core/signed-state';
import { createArtifactContentRateLimitMiddleware } from '../middleware/rate-limit';
import { PUBLIC_SHARE_SANDBOX_CSP } from '../sandbox-proxy/routes/public-share';
import { isUuid } from '../shared/validate';
import { DriveStorageError, driveStorageAvailable } from '../drives/volumes';
import { CanvasError, parseCanvas, renderCanvasPage } from '@kortix/shared/canvas';
import { renderDoc, resolveArtifactKind } from './formats';
import { artifactPrivateFolder, artifactPublicContentUrl, contentServed, contentTypeFor, getArtifactById, normalizeArtifactPath, readArtifactFile, topLevelFiles, type ArtifactRow } from './service';

export const artifactContentApp = makeOpenApiApp();

function notFound(c: Context): Response {
  return c.html(
    '<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font:14px system-ui;color:#666;display:grid;place-items:center;height:90vh;margin:0">This artifact is not available.</body>',
    404,
    { 'Content-Security-Policy': PUBLIC_SHARE_SANDBOX_CSP, 'Cache-Control': 'no-store' },
  );
}

/** The part of the request path after `/<prefix>/<key>/`. */
function restOf(c: Context, key: string): string | null {
  const path = c.req.path;
  const at = path.indexOf(`/${key}/`);
  if (at < 0) return null;
  try {
    return decodeURIComponent(path.slice(at + key.length + 2));
  } catch {
    return null;
  }
}

/** True when a file at `path` is served as an HTML page. */
const isHtmlPath = (path: string) => /^(text\/html|application\/xhtml\+xml)\b/i.test(contentTypeFor(path));

/**
 * Read one file of the artifact, trying `x/index.html` and `x.html` for a path without one. Null
 * when none exists. The entry page, and on a public link every HTML page, is always read whole,
 * whatever path names it: a public page is cut (`stripPublicDeck`) from the whole file, so a Range
 * read must never reach it.
 */
async function readFirst(row: ArtifactRow, paths: string[], at: string | null, range: string | undefined, publicView: boolean) {
  for (const path of paths) {
    const whole = path === row.entry || (publicView && isHtmlPath(path));
    try {
      return { path, response: await readArtifactFile(row, path, at, whole ? undefined : range) };
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.status === 404)) throw err;
    }
  }
  return null;
}

// ponytail: one origin for every artifact (pages share its storage); a wildcard
// host per artifact (`<id>.<content host>`) when that matters.
function sandboxCsp(c: Context): string {
  const own = config.ARTIFACT_CONTENT_URL && new URL(config.ARTIFACT_CONTENT_URL).host === new URL(c.req.url).host;
  return own ? `${PUBLIC_SHARE_SANDBOX_CSP} allow-same-origin` : PUBLIC_SHARE_SANDBOX_CSP;
}

/**
 * Remove every element `<tag …>` whose open tag passes `match`, up to its matching close tag.
 * Nested elements of the same tag count, so a nested `</tag>` cannot end the cut early. An
 * element with no close tag is cut to the end of the page.
 */
function cutElements(html: string, tag: string, match: (openTag: string) => boolean): string {
  // A quoted attribute value may hold `>`: it does not end the tag.
  const attrs = `(?:[^>"']|"[^"]*"|'[^']*')*`;
  const open = new RegExp(`<${tag}\\b${attrs}>`, 'gi');
  let out = '';
  let from = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    if (!match(m[0])) continue;
    const scan = new RegExp(`<(/?)${tag}\\b${attrs}>`, 'gi');
    scan.lastIndex = m.index + m[0].length;
    let depth = 1;
    let end = html.length;
    for (let t = scan.exec(html); t; t = scan.exec(html)) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        end = t.index + t[0].length;
        break;
      }
    }
    out += html.slice(from, m.index);
    from = end;
    open.lastIndex = end;
  }
  return out + html.slice(from);
}

/**
 * A deck keeps its review comments (names, user ids, text) in one `<template data-comments>`, and
 * each slide's speaker notes in an `<aside class="notes">`. A public link serves the deck without
 * both: they are for the people who edit and present it.
 */
export function stripPublicDeck(html: string): string {
  const comments = cutElements(html, 'template', (tag) => /\sdata-comments\b/i.test(tag));
  return cutElements(comments, 'aside', (tag) => /\sclass\s*=\s*(["']?)(?:[^"'>]*\s)?notes(?=[\s"'>]|$)/i.test(tag));
}

async function serve(c: Context, row: ArtifactRow | null, at: string | null, rest: string, cache: string, publicView = false): Promise<Response> {
  if (!row || !driveStorageAvailable() || !(await contentServed(row))) return notFound(c);
  const wanted = rest === '' ? row.entry : normalizeArtifactPath(rest.endsWith('/') ? `${rest}index.html` : rest);
  if (!wanted) return notFound(c);
  // A Range read (a video seeking) passes through; the entry page is always read whole (`readFirst`).
  const found = await readFirst(row, /\.[a-z0-9]+$/i.test(wanted) ? [wanted] : [wanted, `${wanted}/index.html`, `${wanted}.html`], at, c.req.header('range'), publicView);
  if (!found) return notFound(c);
  const headers: Record<string, string> = {
    'Content-Type': contentTypeFor(found.path),
    'Content-Security-Policy': sandboxCsp(c),
    'X-Content-Type-Options': 'nosniff',
    // Third parties (an embedded player) see only the API origin, never the token in the path.
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': cache,
    'Access-Control-Allow-Origin': '*',
  };
  const download = c.req.query('download') === '1';
  if (download) headers['Content-Disposition'] = attachmentDisposition(found.path);
  if (found.path === row.entry && row.type === 'doc' && !download) {
    const html = renderDoc(await found.response.text(), { print: c.req.query('print') === '1' });
    return c.body(html, 200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
  }
  if (found.path === row.entry && row.type === 'canvas' && !download && c.req.query('raw') !== '1') {
    // The canvas as a page: every board framed by its relative path, so the folder serves the rest.
    const text = await found.response.text();
    let html: string;
    try {
      html = renderCanvasPage(parseCanvas(text), { thumb: c.req.query('thumb') === '1' });
    } catch (err) {
      if (!(err instanceof CanvasError)) throw err;
      html = `<!doctype html><meta charset="utf-8"><title>Canvas</title><body style="font:14px system-ui;color:#666;display:grid;place-items:center;height:90vh;margin:0">This canvas cannot be drawn: ${err.message.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`)}</body>`;
    }
    return c.body(html, 200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
  }
  // Every HTML page a public link serves, not only the entry: a copy of the deck under another
  // name carries the same comments and notes. `?download=1` too.
  if (publicView && isHtmlPath(found.path)) {
    return c.body(stripPublicDeck(await found.response.text()), 200, headers);
  }
  for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const value = found.response.headers.get(name);
    if (value) headers[name] = value;
  }
  headers['Accept-Ranges'] = 'bytes';
  return new Response(found.response.body, { status: found.response.status === 206 ? 206 : 200, headers });
}

/** `attachment; filename=…` for a file's own name, any script safe (RFC 6266 / 5987). */
export function attachmentDisposition(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1) || 'download';
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** A public route's bucket: the artifact id when it is one, else the client's. */
function publicKey(c: Context): string | null {
  const id = c.req.param('artifactId');
  return id && isUuid(id) ? `a:${id}` : null;
}

export function registerArtifactContentRoutes(): void {
  artifactContentApp.use('/s/:token/*', createArtifactContentRateLimitMiddleware((c) => {
    const artifact = verifyChannelState('artifact-view', c.req.param('token'))?.a;
    return typeof artifact === 'string' ? `a:${artifact}` : null;
  }));
  artifactContentApp.use('/p/:artifactId/*', createArtifactContentRateLimitMiddleware(publicKey));

  // Without the trailing slash, relative URLs in the page would resolve one level up.
  artifactContentApp.get('/s/:token', (c) => c.redirect(`${c.req.path}/${new URL(c.req.url).search}`, 301));
  artifactContentApp.get('/p/:artifactId', (c) => c.redirect(`${c.req.path}/`, 301));

  artifactContentApp.get('/s/:token/*', async (c) => {
    const token = c.req.param('token');
    const claim = verifyChannelState('artifact-view', token);
    const rest = restOf(c, token);
    if (!claim || typeof claim.a !== 'string' || rest === null) return notFound(c);
    const at = typeof claim.c === 'string' ? claim.c : null;
    // A commit never changes, so the browser may keep it; the latest state must revalidate.
    return serve(c, await getArtifactById(claim.a), at, rest, at ? 'private, max-age=3600' : 'private, no-cache');
  });

  // The public page's chrome (title, type): a public artifact, else 404.
  artifactContentApp.use('/meta/:artifactId', createArtifactContentRateLimitMiddleware(publicKey));
  artifactContentApp.openapi(createRoute({
    method: 'get',
    path: '/meta/{artifactId}',
    operationId: 'artifacts.public.get',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'agent',
    tags: ['artifacts'],
    summary: "A public artifact's title, type and content URL, without a login",
    request: { params: z.object({ artifactId: z.string() }) },
    responses: {
      200: json(z.object({
        artifact_id: z.string(),
        title: z.string(),
        description: z.string().nullable(),
        type: z.string(),
        updated_at: z.string(),
        content_url: z.string().openapi({ description: 'The page itself, served as a CSP sandbox: embed it in an iframe.' }),
      }), 'The public artifact'),
      ...errors(404),
    },
  }), async (c) => {
    const id = c.req.param('artifactId');
    const row = isUuid(id) ? await getArtifactById(id) : null;
    if (!row || row.visibility !== 'public' || (await artifactPrivateFolder(row)) || !(await contentServed(row)) || !driveStorageAvailable()) {
      return c.json({ error: 'Artifact not found' }, 404);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({
      artifact_id: row.artifactId,
      title: row.title,
      description: row.description,
      type: row.type,
      // The public page opens a file artifact in the file viewer: it needs the file's name and kind.
      kind: resolveArtifactKind(row),
      entry: row.entry,
      // The share page's downloads: a deck and its PDF copy, a doc's Markdown, a page's HTML.
      files: await topLevelFiles(row),
      updated_at: row.updatedAt.toISOString(),
      content_url: artifactPublicContentUrl(row.artifactId),
    }, 200);
  });

  artifactContentApp.get('/p/:artifactId/*', async (c) => {
    const id = c.req.param('artifactId');
    const rest = restOf(c, id);
    if (!isUuid(id) || rest === null) return notFound(c);
    const row = await getArtifactById(id);
    // Revoking public access must take effect at once: no shared cache.
    // A private channel's artifact is never public, whatever its row says.
    return serve(c, row?.visibility === 'public' && !(await artifactPrivateFolder(row)) ? row : null, null, rest, 'public, max-age=0, must-revalidate', true);
  });
}
