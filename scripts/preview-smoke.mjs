#!/usr/bin/env node
/* global process, console, URL, fetch, AbortSignal, Buffer */
// Signed-in smoke test against a deployed Vercel preview (real Firebase, real
// server routes). This is the pre-main gate: it never skips. Missing E2E_*
// credentials, a failed sign-in, any 5xx, an unexpected 401/403, or zero
// signed-in checks all fail the run. Secrets are never printed.
//
// Usage: PREVIEW_URL=https://... node scripts/preview-smoke.mjs
// Config: scripts/preview-smoke.config.json (routes to exercise).
import { readFileSync, appendFileSync } from "node:fs";
import { createHmac, randomBytes, randomUUID } from "node:crypto";

const cfg = JSON.parse(readFileSync(new URL("./preview-smoke.config.json", import.meta.url), "utf8"));
const base = (process.env.PREVIEW_URL || process.env.PLAYWRIGHT_BASE_URL || "").replace(/\/$/, "");
const required = ["E2E_EMAIL", "E2E_PASSWORD", ...(cfg.requires || [])];
const missing = required.filter((k) => !process.env[k]?.trim());
const results = [];
let failed = false;

function fail(msg) { failed = true; console.error(`FAIL ${msg}`); }
function finish() {
  const signedIn = results.filter((r) => r.kind === "signed-in" && r.ok).length;
  const lines = results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.kind} ${r.name}: ${r.detail}`);
  if (signedIn === 0) fail("no signed-in checks passed");
  const summary = [`## Preview smoke (signed in)`, `Target: ${base || "(none)"}`, `Signed-in checks passed: ${signedIn}`, "", ...lines.map((l) => `- ${l}`)].join("\n");
  console.log(summary);
  console.log(`SIGNED_IN_CHECKS_PASSED=${signedIn}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `signed_in=${signedIn}\nresult=${failed ? "failure" : "success"}\n`);
  process.exit(failed ? 1 : 0);
}

if (!base) { fail("PREVIEW_URL is not set"); finish(); }
if (missing.length) { fail(`missing required secrets: ${missing.join(", ")} (set them as GitHub Actions repo secrets)`); finish(); }

// A well-formed but unsigned JWT: it must be rejected by verification itself.
const FORGED = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwcmV2aWV3LXNtb2tlIn0.forged-signature-preview-smoke";
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
const jar = new Map();
function keep(res, into = jar) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(";"); const i = pair.indexOf("=");
    if (i > 0) into.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const fill = (v, vars, from = jar) => typeof v === "string" ? v.replace(/\{\{([\w:-]+)\}\}/g, (_, k) => k.startsWith("COOKIE:") ? (from.get(k.slice(7)) ?? "") : vars[k] ?? process.env[k] ?? "")
  : Array.isArray(v) ? v.map((x) => fill(x, vars, from)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars, from)])) : v;
const pathOf = (res) => { const l = res.headers.get("location"); return l ? new URL(l, base).pathname : null; };
// Redirect and response-header expectations; returns a failure reason or "".
function mismatch(res, location, headers, vars) {
  if (location && pathOf(res) !== location) return `redirected to ${pathOf(res) ?? "(none)"}, expected ${location}`;
  for (const [k, v] of Object.entries(headers || {})) {
    if (res.headers.get(k) !== fill(v, vars)) return `header ${k} missing or wrong`;
  }
  return "";
}

async function call(path, { method = "GET", body, token, cookies = jar, headers = {} } = {}) {
  const h = { origin: base, referer: base + "/", "user-agent": "preview-smoke", ...headers };
  if (bypass) h["x-vercel-protection-bypass"] = bypass;
  if (token) h.authorization = `Bearer ${token}`;
  const ck = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) h.cookie = ck;
  let payload;
  if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
  return fetch(base + path, { method, headers: h, body: payload, redirect: "manual", signal: AbortSignal.timeout(60000) });
}

async function apiKey() {
  if (process.env.E2E_FIREBASE_API_KEY) return process.env.E2E_FIREBASE_API_KEY;
  if (cfg.firebaseApiKey) return cfg.firebaseApiKey;
  // Read the public web key from the preview's own bundle, so the test uses
  // exactly the Firebase project this deployment is built against.
  for (const p of cfg.keyPages || ["/", "/login", "/signin", "/auth"]) {
    const res = await call(p); if (res.status >= 400) continue;
    const html = await res.text();
    const m = html.match(/AIza[0-9A-Za-z_-]{35}/); if (m) return m[0];
    for (const src of [...new Set(html.match(/\/_next\/static\/[^"']+\.js/g) || [])]) {
      const js = await (await call(src)).text();
      const k = js.match(/AIza[0-9A-Za-z_-]{35}/); if (k) return k[0];
    }
  }
  return null;
}

try {
  if (cfg.gate) {
    const res = await call(cfg.gate.path, { method: cfg.gate.method || "POST", body: fill(cfg.gate.body, {}) });
    keep(res);
    const ok = (cfg.gate.expect || [200, 204, 302, 303, 307]).includes(res.status);
    results.push({ kind: "setup", name: "site gate", ok, detail: `HTTP ${res.status}` });
    if (!ok) { fail(`site gate returned ${res.status}`); finish(); }
  }
  if (cfg.gateCookie) {
    // Apps whose site gate cookie is an HMAC of a constant keyed by the password.
    const v = createHmac("sha256", process.env[cfg.gateCookie.secretEnv]).update(cfg.gateCookie.message).digest("base64url");
    jar.set(cfg.gateCookie.name, v);
    results.push({ kind: "setup", name: "site gate cookie", ok: true, detail: "derived from E2E_SITE_PASSWORD" });
  }
  for (const p of cfg.prime || []) keep(await call(p));
  const gateJar = new Map(jar);

  const key = await apiKey();
  if (!key) { fail("could not find the Firebase web API key in the preview"); finish(); }
  const si = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`, {
    method: "POST", headers: { "content-type": "application/json", referer: base + "/" },
    body: JSON.stringify({ email: process.env.E2E_EMAIL, password: process.env.E2E_PASSWORD, returnSecureToken: true }),
  });
  const sj = await si.json();
  const token = sj.idToken;
  results.push({ kind: "setup", name: "Firebase sign-in", ok: Boolean(token), detail: token ? "ID token issued" : (sj.error?.message || `HTTP ${si.status}`) });
  if (!token) { fail("Firebase sign-in failed for E2E_EMAIL"); finish(); }
  // An HS256 app-session JWT for the real QA uid, signed with a random key:
  // knowing the uid and token shape must not be enough to get in.
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "HS256" })}.${b64({ sub: sj.localId, jti: randomUUID(), email: process.env.E2E_EMAIL, email_verified: true, iat: now, exp: now + 3600 })}`;
  const FORGED_SESSION = `${unsigned}.${createHmac("sha256", randomBytes(32)).update(unsigned).digest("base64url")}`;
  const vars = { ID_TOKEN: token, UID: sj.localId, FORGED_SESSION };

  if (cfg.session) {
    const res = await call(cfg.session.path, { method: cfg.session.method || "POST", body: fill(cfg.session.body, vars), token: cfg.session.bearer ? token : undefined, headers: fill(cfg.session.headers, vars) });
    keep(res);
    const ok = res.status < 300 && !(cfg.session.requireCookie !== false && (res.headers.getSetCookie?.() || []).length === 0);
    results.push({ kind: "signed-in", name: `${cfg.session.method || "POST"} ${cfg.session.path} (session)`, ok, detail: `HTTP ${res.status}` });
    if (!ok) fail(`session route ${cfg.session.path} returned ${res.status}`);
    // Signed out: a forged token must be rejected, not crash. Headers are
    // filled from the signed-out jar so request-forgery tokens still match
    // and the forged ID token itself is what gets judged.
    if (cfg.session.forgedCheck !== false) {
    const bad = await call(cfg.session.path, { method: cfg.session.method || "POST", body: fill(cfg.session.body, { ...vars, ID_TOKEN: FORGED }), cookies: gateJar, headers: fill(cfg.session.headers, vars, gateJar) });
    const issued = (bad.headers.getSetCookie?.() || []).some((c) => cfg.session.cookie && c.startsWith(`${cfg.session.cookie}=`) && !/expires=thu, 01 jan 1970/i.test(c));
    const bok = (cfg.session.signedOut || [400, 401, 403]).includes(bad.status) && !issued;
    results.push({ kind: "signed-out", name: `${cfg.session.path} with forged token`, ok: bok, detail: `HTTP ${bad.status}${issued ? " and set a session cookie" : ""}` });
    if (!bok) fail(`session route accepted or crashed on a forged token (${bad.status})`);
    }
  }

  for (const c of cfg.checks || []) {
    const name = `${c.method || "GET"} ${c.path}`.replace(/\{\{\w+\}\}/g, ":param");
    const useToken = c.auth !== "cookie" && c.auth !== "none";
    const kind = c.kind || (c.auth === "none" ? "signed-out" : "signed-in");
    const baseJar = c.auth === "none" ? gateJar : jar;
    const cookies = c.cookies ? new Map([...baseJar, ...Object.entries(fill(c.cookies, vars))]) : baseJar;
    const res = await call(fill(c.path, vars), { method: c.method, body: fill(c.body, vars), token: useToken ? token : undefined, cookies, headers: fill(c.headers, vars) });
    const text = await res.text();
    const exp = c.expect || null;
    let ok = exp ? exp.includes(res.status) : res.status < 500 && ![401, 403].includes(res.status) && !(res.status >= 300 && res.status < 400);
    if (ok && c.contains && !text.includes(c.contains)) ok = false;
    const why = ok ? mismatch(res, c.location, c.expectHeaders, vars) : "";
    if (why) ok = false;
    results.push({ kind, name: c.note ? `${name} (${c.note})` : name, ok, detail: `HTTP ${res.status}${why ? ` ${why}` : ""}${process.env.PREVIEW_SMOKE_DEBUG ? " " + text.slice(0, 140).replace(/\s+/g, " ") : ""}` });
    if (!ok) fail(`${name} ${kind} returned ${res.status}`);
    if (c.signedOut !== false) {
      const out = await call(fill(c.path, vars), { method: c.method, body: fill(c.signedOutBody ?? c.body, c.signedOutBody ? { ...vars, ID_TOKEN: FORGED } : vars), cookies: gateJar, headers: fill(c.headers, vars) });
      const sexp = c.signedOut || [401, 403];
      let oko = sexp.includes(out.status);
      if (oko && c.signedOutContains && !(await out.text()).includes(c.signedOutContains)) oko = false;
      const owhy = oko ? mismatch(out, c.signedOutLocation) : "";
      if (owhy) oko = false;
      results.push({ kind: "signed-out", name, ok: oko, detail: `HTTP ${out.status}${owhy ? ` ${owhy}` : ""}` });
      if (!oko) fail(`${name} signed out returned ${out.status}, expected ${sexp.join("/")}`);
    }
  }
} catch (e) {
  fail(`error: ${e?.message || e}`);
}
finish();
