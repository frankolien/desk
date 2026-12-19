import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compileSource, matchSource, rewriteFor, headersFor, loadRoutes, parseBody, parseCookies, createApp,
} from "../server.mjs";

const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
const routes = loadRoutes(vercel);

test("vercel.json rewrites resolve as Vercel does", () => {
  assert.deepEqual(rewriteFor(routes, "/"), { pathname: "/app/index.html", query: {} });
  assert.deepEqual(rewriteFor(routes, "/mcp"), { pathname: "/api/v1", query: { path: "mcp" } });
  assert.deepEqual(rewriteFor(routes, "/app/perps/BTC"), { pathname: "/app/index.html", query: {} });
  assert.deepEqual(rewriteFor(routes, "/@frank"), { pathname: "/app/index.html", query: {} });
  assert.deepEqual(rewriteFor(routes, "/api/copy/start"), { pathname: "/api/alerts", query: { job: "copy", action: "start" } });
  assert.deepEqual(rewriteFor(routes, "/api/v1/traders/top"), { pathname: "/api/v1", query: { path: "traders/top" } });
  assert.deepEqual(rewriteFor(routes, "/api/relay-status"), { pathname: "/api/relay-quote", query: { view: "status" } });
  assert.equal(rewriteFor(routes, "/nowhere"), null);
});

test("source patterns cover params, splats and raw groups", () => {
  assert.deepEqual(matchSource(compileSource("/app/:path*"), "/app"), {});
  assert.deepEqual(matchSource(compileSource("/app/:path*"), "/app/a/b"), { path: "a/b" });
  assert.deepEqual(matchSource(compileSource("/(docs|status)"), "/docs"), { 1: "docs" });
  assert.equal(matchSource(compileSource("/(docs|status)"), "/terms"), null);
  assert.ok(matchSource(compileSource("/app(/.*)?"), "/app"));
  assert.ok(matchSource(compileSource("/app(/.*)?"), "/app/x"));
  assert.equal(matchSource(compileSource("/app(/.*)?"), "/apps"), null);
  assert.ok(matchSource(compileSource("/(.*)"), "/"));
});

test("headers stack in file order", () => {
  const root = headersFor(routes, "/");
  assert.equal(root["X-Content-Type-Options"], "nosniff");
  assert.match(root["Content-Security-Policy"], /perp-api\.phoenix\.trade/);
  assert.equal(headersFor(routes, "/fonts/a.woff2")["Cache-Control"], "public, max-age=31536000, immutable");
  assert.equal(headersFor(routes, "/terms")["Content-Security-Policy"], undefined);
});

test("bodies and cookies parse by content type", () => {
  assert.deepEqual(parseBody(Buffer.from('{"a":1}'), "application/json; charset=utf-8"), { a: 1 });
  assert.deepEqual(parseBody(Buffer.from("a=1&b=2&b=3"), "application/x-www-form-urlencoded"), { a: "1", b: ["2", "3"] });
  assert.equal(parseBody(Buffer.from("hi"), "text/plain"), "hi");
  assert.equal(parseBody(Buffer.alloc(0), "application/json"), undefined);
  assert.throws(() => parseBody(Buffer.from("{"), "application/json"), /Invalid JSON/);
  assert.deepEqual(parseCookies("a=1; b=%20x; a=2"), { a: "1", b: " x" });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-web-"));
  mkdirSync(join(root, "public/app"), { recursive: true });
  mkdirSync(join(root, "api"));
  writeFileSync(join(root, "public/app/index.html"), "<p>app</p>");
  writeFileSync(join(root, "public/app/main.js"), "x()");
  writeFileSync(join(root, "api/echo.mjs"), `export default async function (req, res) {
    if (req.query.fail) throw new Error("boom");
    if (req.query.stream) { res.setHeader("Content-Type", "text/plain"); res.write("a"); setTimeout(() => { res.write("b"); res.end(); }, 5); return; }
    res.status(201).json({ method: req.method, query: req.query, body: req.body ?? null, cookies: req.cookies, url: req.url });
  }`);
  writeFileSync(join(root, "api/_helper.mjs"), "export default () => {};");
  const config = {
    outputDirectory: "public",
    trailingSlash: false,
    rewrites: [{ source: "/", destination: "/app/index.html" }, { source: "/e/:id", destination: "/api/echo?id=:id" }],
    headers: [{ source: "/(.*)", headers: [{ key: "X-Test", value: "1" }] }],
  };
  return createApp({ root, config, log: { error() {}, log() {} } });
}

test("the server answers like Vercel", async (t) => {
  const server = createServer(fixture());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  let r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-test"), "1");
  assert.match(r.headers.get("content-type"), /text\/html/);
  assert.equal(await r.text(), "<p>app</p>");

  r = await fetch(`${base}/app/main.js`);
  assert.match(r.headers.get("content-type"), /javascript/);
  assert.equal(r.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  const etag = r.headers.get("etag");
  r = await fetch(`${base}/app/main.js`, { headers: { "If-None-Match": etag } });
  assert.equal(r.status, 304);

  r = await fetch(`${base}/e/42?x=1`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: "s=v" }, body: '{"k":true}' });
  assert.equal(r.status, 201);
  const echo = await r.json();
  assert.deepEqual(echo.query, { x: "1", id: "42" });
  assert.deepEqual(echo.body, { k: true });
  assert.deepEqual(echo.cookies, { s: "v" });
  assert.equal(echo.url, "/api/echo?x=1&id=42");

  r = await fetch(`${base}/api/echo?stream=1`);
  assert.equal(await r.text(), "ab");

  r = await fetch(`${base}/api/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.equal(r.status, 400);

  r = await fetch(`${base}/api/echo?fail=1`);
  assert.equal(r.status, 500);
  assert.match(await r.text(), /FUNCTION_INVOCATION_FAILED/);

  for (const path of ["/api/_helper", "/api/nothing", "/missing.html", "/../package.json"]) {
    r = await fetch(`${base}${path}`);
    assert.equal(r.status, 404, path);
  }

  r = await fetch(`${base}/app/`, { redirect: "manual" });
  assert.equal(r.status, 308);
  assert.equal(r.headers.get("location"), "/app");
});
