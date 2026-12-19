// Serves web/ the way Vercel did, from one Node process, for the Railway service desk-web.
// public/ is served as static files, api/<name>.mjs as functions, and vercel.json's
// redirects, rewrites and headers are read at startup and applied in Vercel's order:
// headers and redirects match the requested path, then the filesystem (public/ and api/),
// then the first matching rewrite, whose destination is checked against the filesystem again.
// No dependencies, so the image needs nothing beyond what the functions already use.
import { createServer } from "node:http";
import { readFileSync, statSync, createReadStream, existsSync } from "node:fs";
import { join, extname, dirname, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = dirname(fileURLToPath(import.meta.url));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};
const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml|manifest\+json)|image\/svg\+xml)/;
const STATIC_CACHE = "public, max-age=0, must-revalidate"; // Vercel's default for static files

/// Compiles a Vercel source pattern (path-to-regexp style: `:name`, `:name*`, `:name+`,
/// `:name?`, and raw regex groups such as `(.*)` or `(a|b)`) into an anchored RegExp.
export function compileSource(source) {
  let out = "";
  const names = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "(") {
      let depth = 0; let j = i;
      for (; j < source.length; j++) {
        if (source[j] === "\\") { j++; continue; }
        if (source[j] === "(") depth++;
        else if (source[j] === ")" && --depth === 0) break;
      }
      const inner = source.slice(i + 1, j);
      out += `(${inner})`;
      if (!inner.startsWith("?")) names.push(String(names.filter((n) => /^\d+$/.test(n)).length + 1));
      i = j + 1;
      if (source[i] && "?*+".includes(source[i])) { out += source[i]; i++; }
      continue;
    }
    if (ch === ":" && /[A-Za-z_]/.test(source[i + 1] ?? "")) {
      let j = i + 1;
      while (j < source.length && /\w/.test(source[j])) j++;
      const name = source.slice(i + 1, j);
      names.push(name);
      let mod = "";
      let pattern = "[^/]+?";
      if (source[j] === "(") {
        let depth = 0; let k = j;
        for (; k < source.length; k++) {
          if (source[k] === "(") depth++;
          else if (source[k] === ")" && --depth === 0) break;
        }
        pattern = source.slice(j + 1, k);
        j = k + 1;
      }
      if (source[j] && "?*+".includes(source[j])) { mod = source[j]; j++; }
      const slash = out.endsWith("/");
      if (mod === "*" || mod === "+") {
        if (slash) out = out.slice(0, -1);
        const group = `(${pattern === "[^/]+?" ? "[^/]+?(?:/[^/]+?)*" : pattern})`;
        out += mod === "*" ? `(?:${slash ? "/" : ""}${group})?` : `${slash ? "/" : ""}${group}`;
      } else if (mod === "?") {
        if (slash) out = out.slice(0, -1);
        out += `(?:${slash ? "/" : ""}(${pattern}))?`;
      } else {
        out += `(${pattern})`;
      }
      i = j;
      continue;
    }
    out += /[.+*?^${}|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    i++;
  }
  return { regex: new RegExp(`^${out}$`, "i"), names };
}

/// Matches a path against a compiled source; returns the captured params or null.
export function matchSource(compiled, path) {
  const m = compiled.regex.exec(path);
  if (!m) return null;
  const params = {};
  compiled.names.forEach((name, index) => {
    const value = m[index + 1];
    if (value !== undefined) params[name] = value;
  });
  return params;
}

/// Fills `:name` and `$1` references in a destination with captured params.
export function fillDestination(destination, params, names = Object.keys(params)) {
  return destination
    .replace(/:(\w+)\*?/g, (whole, name) => (name in params ? params[name] : names.includes(name) ? "" : whole))
    .replace(/\$(\d+)/g, (whole, n) => (n in params ? params[n] : ""));
}

/// Reads vercel.json into ordered, compiled rule lists.
export function loadRoutes(config) {
  const compile = (rules = []) => rules.map((rule) => ({ ...rule, compiled: compileSource(rule.source) }));
  return {
    redirects: compile(config.redirects),
    rewrites: compile(config.rewrites),
    headers: compile(config.headers),
    trailingSlash: config.trailingSlash,
    publicDir: config.outputDirectory ?? "public",
  };
}

/// The headers vercel.json sets for a path, later rules overriding earlier ones.
export function headersFor(routes, path) {
  const out = {};
  for (const rule of routes.headers) {
    if (!matchSource(rule.compiled, path)) continue;
    for (const { key, value } of rule.headers) out[key] = value;
  }
  return out;
}

export function redirectFor(routes, path) {
  for (const rule of routes.redirects) {
    const params = matchSource(rule.compiled, path);
    if (!params) continue;
    const status = rule.statusCode ?? (rule.permanent === false ? 307 : 308);
    return { status, location: fillDestination(rule.destination, params, rule.compiled.names) };
  }
  return null;
}

/// The first rewrite that matches, as a pathname and the query it adds.
export function rewriteFor(routes, path) {
  for (const rule of routes.rewrites) {
    const params = matchSource(rule.compiled, path);
    if (!params) continue;
    const url = new URL(fillDestination(rule.destination, params, rule.compiled.names), "http://local");
    return { pathname: url.pathname, query: Object.fromEntries(url.searchParams) };
  }
  return null;
}

export function parseQuery(searchParams) {
  const out = {};
  for (const [key, value] of searchParams) {
    if (key in out) out[key] = [].concat(out[key], value);
    else out[key] = value;
  }
  return out;
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    if (!key || key in out) continue;
    let value = part.slice(at + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
  }
  return out;
}

export class BodyError extends Error {}

/// Parses a buffered body the way @vercel/node does: by content type.
export function parseBody(raw, contentType = "") {
  if (!raw || raw.length === 0) return undefined;
  const type = String(contentType).split(";")[0].trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json")) {
    try { return JSON.parse(raw.toString("utf8")); } catch { throw new BodyError("Invalid JSON"); }
  }
  if (type === "application/x-www-form-urlencoded") return parseQuery(new URLSearchParams(raw.toString("utf8")));
  if (type.startsWith("text/")) return raw.toString("utf8");
  if (type === "application/octet-stream") return raw;
  return undefined;
}

/// Adds Vercel's helper methods to a Node request and response.
export function decorate(req, res, { query, raw }) {
  req.query = query;
  let cookies;
  Object.defineProperty(req, "cookies", { configurable: true, get: () => (cookies ??= parseCookies(req.headers.cookie)) });
  let parsed; let done = false;
  Object.defineProperty(req, "body", {
    configurable: true,
    get: () => {
      if (!done) { parsed = parseBody(raw, req.headers["content-type"]); done = true; }
      return parsed;
    },
    set: (value) => { parsed = value; done = true; },
  });
  res.status = function status(code) { this.statusCode = code; return this; };
  res.json = function json(value) {
    if (!this.getHeader("content-type")) this.setHeader("Content-Type", "application/json; charset=utf-8");
    return this.end(JSON.stringify(value));
  };
  res.send = function send(body) {
    if (body === null || body === undefined) return this.end();
    if (Buffer.isBuffer(body)) {
      if (!this.getHeader("content-type")) this.setHeader("Content-Type", "application/octet-stream");
      return this.end(body);
    }
    if (typeof body === "object") return this.json(body);
    if (!this.getHeader("content-type")) this.setHeader("Content-Type", "text/html; charset=utf-8");
    return this.end(String(body));
  };
  res.redirect = function redirect(a, b) {
    const [code, url] = typeof a === "number" ? [a, b] : [307, a];
    this.statusCode = code; this.setHeader("Location", url);
    return this.end();
  };
  return { req, res };
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
});

function notFound(res, head) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.end(head ? undefined : "The page could not be found.\n\nNOT_FOUND\n");
}

export function createApp({ root = ROOT, config = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")), log = console } = {}) {
  const routes = loadRoutes(config);
  const publicDir = join(root, routes.publicDir);
  const apiDir = join(root, "api");
  const modules = new Map();
  const gzipCache = new Map();

  const staticFile = (pathname) => {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return null; }
    if (decoded.includes("\0")) return null;
    const full = normalize(join(publicDir, decoded));
    if (full !== publicDir && !full.startsWith(publicDir + sep)) return null;
    try {
      let st = statSync(full);
      let file = full;
      if (st.isDirectory()) {
        file = join(full, "index.html");
        st = statSync(file);
      }
      return st.isFile() ? { file, st } : null;
    } catch { return null; }
  };

  const functionName = (pathname) => {
    const m = /^\/api\/([A-Za-z0-9][\w-]*)(?:\.mjs|\.js)?\/?$/.exec(pathname);
    if (!m) return null;
    return existsSync(join(apiDir, `${m[1]}.mjs`)) ? m[1] : null;
  };

  const loadFunction = (name) => {
    if (!modules.has(name)) {
      const pending = import(pathToFileURL(join(apiDir, `${name}.mjs`)).href).then((mod) => mod.default);
      pending.catch(() => modules.delete(name));
      modules.set(name, pending);
    }
    return modules.get(name);
  };

  const serveStatic = (req, res, { file, st }) => {
    const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (!res.getHeader("content-type")) res.setHeader("Content-Type", type);
    if (!res.getHeader("cache-control")) res.setHeader("Cache-Control", STATIC_CACHE);
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", st.mtime.toUTCString());
    if (req.headers["if-none-match"] === etag) { res.statusCode = 304; return res.end(); }
    const head = req.method === "HEAD";
    const gzip = COMPRESSIBLE.test(type) && st.size > 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    res.setHeader("Vary", "Accept-Encoding");
    if (gzip) {
      let cached = gzipCache.get(file);
      if (!cached || cached.etag !== etag) {
        cached = { etag, body: gzipSync(readFileSync(file)) };
        gzipCache.set(file, cached);
      }
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Length", cached.body.length);
      return res.end(head ? undefined : cached.body);
    }
    res.setHeader("Content-Length", st.size);
    if (head) return res.end();
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  };

  const runFunction = async (req, res, name, pathname, query) => {
    let handler;
    try { handler = await loadFunction(name); } catch (error) {
      log.error(`desk-web: could not load api/${name}.mjs`, error);
      throw error;
    }
    if (typeof handler !== "function") throw new Error(`api/${name}.mjs has no default export`);
    const raw = ["GET", "HEAD"].includes(req.method) ? Buffer.alloc(0) : await readBody(req);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) for (const v of [].concat(value)) search.append(key, v);
    req.url = `${pathname}${search.size ? `?${search}` : ""}`;
    decorate(req, res, { query, raw });
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof BodyError) {
        if (!res.headersSent) { res.statusCode = 400; res.setHeader("Content-Type", "text/plain; charset=utf-8"); }
        return res.end("Invalid JSON");
      }
      throw error;
    }
  };

  return async function app(req, res) {
    const started = Date.now();
    let url;
    try { url = new URL(req.url, "http://local"); } catch { res.statusCode = 400; return res.end("Bad Request"); }
    const pathname = url.pathname;
    if (process.env.DESK_WEB_ACCESS_LOG === "1") {
      res.once("finish", () => log.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`));
    }
    try {
      if (routes.trailingSlash === false && pathname.length > 1 && pathname.endsWith("/")) {
        res.statusCode = 308;
        res.setHeader("Location", pathname.replace(/\/+$/, "") + url.search);
        return res.end();
      }
      for (const [key, value] of Object.entries(headersFor(routes, pathname))) res.setHeader(key, value);
      const redirect = redirectFor(routes, pathname);
      if (redirect) {
        res.statusCode = redirect.status;
        res.setHeader("Location", redirect.location);
        return res.end();
      }
      const query = parseQuery(url.searchParams);
      const resolve = (path, extra = {}) => {
        const fn = functionName(path);
        if (fn) return () => runFunction(req, res, fn, path, { ...query, ...extra });
        if (path.startsWith("/api/") || path === "/api") return null;
        if (!["GET", "HEAD"].includes(req.method)) return null;
        const file = staticFile(path);
        return file ? () => serveStatic(req, res, file) : null;
      };
      let target = resolve(pathname);
      if (!target) {
        const rewrite = rewriteFor(routes, pathname);
        if (rewrite) target = resolve(rewrite.pathname, rewrite.query);
      }
      if (!target) {
        if (!["GET", "HEAD"].includes(req.method) && !pathname.startsWith("/api/") && staticFile(pathname)) {
          res.statusCode = 405; res.setHeader("Allow", "GET, HEAD"); return res.end();
        }
        return notFound(res, req.method === "HEAD");
      }
      await target();
    } catch (error) {
      log.error(`desk-web: ${req.method} ${pathname} failed`, error);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("A server error has occurred\n\nFUNCTION_INVOCATION_FAILED\n");
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // _health.mjs reports the release from Vercel's variable; Railway names it differently.
  if (!process.env.VERCEL_GIT_COMMIT_SHA && process.env.RAILWAY_GIT_COMMIT_SHA) {
    process.env.VERCEL_GIT_COMMIT_SHA = process.env.RAILWAY_GIT_COMMIT_SHA;
  }
  process.on("unhandledRejection", (reason) => console.error("desk-web: unhandled rejection", reason));
  process.on("uncaughtException", (error) => console.error("desk-web: uncaught exception", error));
  const server = createServer(createApp());
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;
  server.requestTimeout = 0; // functions such as the v1 stream run for minutes
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, "0.0.0.0", () => console.log(`desk-web: listening on 0.0.0.0:${port}`));
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
