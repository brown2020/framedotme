#!/usr/bin/env node
/* global process, console, URL */
// Browser half of the pre-main gate: signs in through the real login form on
// the Vercel preview and checks signed-in-only content on the protected pages,
// then signs out through the UI and confirms the old session cookie is dead.
// Never skips: missing E2E_* credentials, any failed check, any 5xx from the
// preview, any uncaught page error, or zero signed-in checks fail the run.
// Secrets are never printed.
//
// Usage: PREVIEW_URL=https://... node scripts/preview-smoke-ui.mjs
import { appendFileSync } from "node:fs";
import { chromium, request } from "playwright";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const email = process.env.E2E_EMAIL?.trim() || "";
const password = process.env.E2E_PASSWORD || "";
const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
const SESSION_COOKIE = "frame_session";
const TIMEOUT = 30000;
const results = [];
let failed = false;

function fail(msg) { failed = true; console.error(`FAIL ${msg}`); }
function scrub(text) {
  let out = String(text).split("\n")[0].slice(0, 300);
  for (const s of [email, password, bypass]) if (s) out = out.split(s).join("***");
  return out;
}
function finish() {
  const signedIn = results.filter((r) => r.kind === "signed-in" && r.ok).length;
  if (signedIn === 0) fail("no signed-in browser checks passed");
  const lines = results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.kind} ${r.name}: ${r.detail}`);
  const summary = [`## Preview smoke (browser, signed in)`, `Target: ${base || "(none)"}`, `Signed-in browser checks passed: ${signedIn}`, "", ...lines.map((l) => `- ${l}`)].join("\n");
  process.stdout.write(`${summary}\nUI_SIGNED_IN_CHECKS_PASSED=${signedIn}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `signed_in=${signedIn}\nresult=${failed ? "failure" : "success"}\n`);
  process.exit(failed ? 1 : 0);
}

async function check(kind, name, fn) {
  try {
    const detail = await fn();
    results.push({ kind, name, ok: true, detail: detail || "ok" });
    return true;
  } catch (e) {
    results.push({ kind, name, ok: false, detail: scrub(e?.message || e) });
    fail(`${kind} ${name}`);
    return false;
  }
}

function expectPath(page, path) {
  const actual = new URL(page.url()).pathname;
  if (actual !== path) throw new Error(`landed on ${actual}, expected ${path}`);
}

async function absent(locator, what) {
  if (await locator.count()) throw new Error(`${what} is shown`);
}

// Same-origin 5xx responses and uncaught page errors are failures wherever
// they happen, not only in the check that triggered them.
async function newContext(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (bypass) {
    await ctx.route(`${base}/**`, (route) =>
      route.continue({ headers: { ...route.request().headers(), "x-vercel-protection-bypass": bypass } }));
  }
  ctx.on("response", (res) => {
    if (res.status() >= 500 && res.url().startsWith(base)) fail(`HTTP ${res.status()} from ${new URL(res.url()).pathname}`);
  });
  ctx.on("page", (page) => page.on("pageerror", (err) => fail(`uncaught page error on ${new URL(page.url()).pathname}: ${scrub(err.message)}`)));
  return ctx;
}

if (!base) { fail("PREVIEW_URL is not set"); finish(); }
if (missing.length) { fail(`missing required secrets: ${missing.join(", ")} (set them as GitHub Actions repo secrets)`); finish(); }

let browser;
try {
  browser = await chromium.launch();

  const anon = await newContext(browser);
  const anonPage = await anon.newPage();
  await check("signed-out", "/recordings redirects to the sign-in page", async () => {
    await anonPage.goto(`${base}/recordings`, { timeout: TIMEOUT });
    expectPath(anonPage, "/login");
    await anonPage.locator("#login-email").waitFor({ timeout: TIMEOUT });
  });
  await anon.close();

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  page.setDefaultTimeout(TIMEOUT);

  let sessionCookie = "";
  const signedIn = await check("setup", "sign in through the login form", async () => {
    await page.goto(`${base}/login`);
    await page.locator("#login-email").fill(email);
    await page.locator("#login-password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL((u) => u.pathname === "/capture", { timeout: TIMEOUT }).catch(async () => {
      const alert = await page.getByRole("alert").first().textContent().catch(() => null);
      throw new Error(alert ? `login form showed: ${alert}` : `stayed on ${new URL(page.url()).pathname}`);
    });
    const cookie = (await ctx.cookies(base)).find((c) => c.name === SESSION_COOKIE);
    if (!cookie?.value) throw new Error("no session cookie was set");
    if (!cookie.httpOnly) throw new Error("session cookie is readable by page scripts");
    sessionCookie = cookie.value;
    return "landed on /capture with an httpOnly session cookie";
  });
  if (!signedIn) finish();

  await check("signed-in", "/capture shows the recorder for a signed-in user", async () => {
    await page.goto(`${base}/capture`);
    expectPath(page, "/capture");
    await page.getByTestId("recorder-status").waitFor();
    await page.getByRole("button", { name: "Navigate to Recordings" }).waitFor();
    await absent(page.getByRole("link", { name: "Sign in", exact: true }), "the signed-out Sign in link");
  });

  await check("signed-in", "/profile shows the QA account and its payment history", async () => {
    await page.goto(`${base}/profile`);
    expectPath(page, "/profile");
    await page.getByRole("heading", { name: "Account Information" }).waitFor();
    await page.getByText(new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")).first().waitFor();
    const uid = (await page.locator(".font-mono").first().textContent())?.trim() || "";
    if (!/^[A-Za-z0-9]{20,}$/.test(uid)) throw new Error("user id is not shown");
    await page.getByText("No payments yet").or(page.getByText(/^Payment #\d+$/)).first().waitFor();
    await absent(page.getByText(/^Error:/), "a payment history error");
    return "email, user id and payment history loaded";
  });

  await check("signed-in", "/recordings loads the QA user's recordings", async () => {
    await page.goto(`${base}/recordings`);
    expectPath(page, "/recordings");
    await page.getByRole("heading", { name: "My Recordings" }).waitFor();
    const loaded = page.getByText("No recordings found.").or(page.locator("video")).or(page.getByText("Could not load your recordings."));
    await loaded.first().waitFor();
    await absent(page.getByText("Could not load your recordings."), "the recordings load error");
    return (await page.locator("video").count()) ? "recordings listed" : "empty list loaded";
  });

  await check("signed-out", "sign out through the UI revokes the old session cookie", async () => {
    await page.goto(`${base}/profile`);
    await page.getByRole("button", { name: "Sign out of your account" }).click();
    await page.waitForURL((u) => u.pathname === "/", { timeout: TIMEOUT });
    const api = await request.newContext({ extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass } : {} });
    try {
      const res = await api.get(`${base}/recordings`, { headers: { cookie: `${SESSION_COOKIE}=${sessionCookie}` }, maxRedirects: 0 });
      const to = res.headers().location ? new URL(res.headers().location, base).pathname : "(none)";
      if (res.status() !== 307 || to !== "/login") throw new Error(`old cookie got HTTP ${res.status()} to ${to}`);
    } finally {
      await api.dispose();
    }
    await page.goto(`${base}/recordings`);
    expectPath(page, "/login");
    return "old cookie redirected to /login";
  });

  await ctx.close();
} catch (e) {
  fail(`error: ${scrub(e?.message || e)}`);
} finally {
  await browser?.close().catch(() => {});
}
finish();
