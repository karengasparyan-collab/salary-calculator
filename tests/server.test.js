/* Tests for server.js (Jira connection + website protection). Run: node tests/server.test.js */
const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const http = require("http");
const { createServer, buildSearch, configFromEnv } = require("../server.js");
const DB = require("../store.js");
const { startFakeJira } = require("./fake_jira.js");
const E = require("../engine.js");

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; } catch (e) { fail++; console.log("FAIL:", name, "\n   ", e.message); } }

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${srv.address().port}`)));
/** Post the sign-in form like a browser does (without following the redirect). */
const signIn = (base, password, headers) => fetch(base + "/login", { method: "POST", redirect: "manual", headers: Object.assign({ "content-type": "application/x-www-form-urlencoded" }, headers || {}), body: new URLSearchParams({ username: "glana", password }).toString() });
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];
const get = (url, headers) => fetch(url, { redirect: "manual", headers: headers || {} });

(async () => {
  // ---------- query building (the browser never sends JQL) ----------
  await t("JQL built on the server, same as the engine", () => {
    const s = buildSearch({ from: "2026-12-01", to: "2027-01-01", projects: "GOD, PRJ, AWE", issueTypes: ["Task", "Subtask", "Sub-task", "Bug"] });
    assert.strictEqual(s.jql, 'project in (GOD, PRJ, AWE) AND issuetype in ("Task", "Subtask", "Bug") AND resolved >= "2026-12-01" AND resolved < "2027-01-01" ORDER BY resolved ASC');
    assert.strictEqual(s.maxResults, 100); assert.strictEqual(s.nextPageToken, null);
  });
  await t("bad requests are refused", () => {
    for (const b of [
      null, {}, { from: "2026-12-01" }, { from: "2026-12-01", to: "2026-11-01" }, { from: "2026-13-01", to: "2027-01-01" },
      { from: "2026-12-01", to: "2027-01-01", projects: 'GOD) OR project = "HR' },
      { from: "2026-12-01", to: "2027-01-01", issueTypes: ['Task") OR ("1'] },
      { from: "2024-01-01", to: "2027-01-01" },
      { from: "2026-12-01", to: "2027-01-01", nextPageToken: "x".repeat(5000) },
    ]) assert.ok(buildSearch(b).error, JSON.stringify(b));
  });
  await t("maxResults is clamped to 1..100", () => {
    assert.strictEqual(buildSearch({ from: "2026-12-01", to: "2027-01-01", maxResults: 5000 }).maxResults, 100);
    assert.strictEqual(buildSearch({ from: "2026-12-01", to: "2027-01-01", maxResults: -3 }).maxResults, 1);
  });

  // ---------- running server ----------
  const jira = await startFakeJira();
  const cfg = configFromEnv({ JIRA_BASE_URL: jira.url, JIRA_EMAIL: "bot@example.com", JIRA_API_TOKEN: "secret-token", APP_PASSWORD: "pw-123", JIRA_SITE: "glana.atlassian.net" });
  const srv = createServer(cfg); const base = await listen(srv);
  const AUTH = { cookie: cookieOf(await signIn(base, "pw-123")) }; // the cookie is signed with the password, so it works on every test server with "pw-123"
  const search = (body, headers) => fetch(base + "/api/jira/search", { method: "POST", headers: Object.assign({ "content-type": "application/json" }, AUTH, headers || {}), body: JSON.stringify(body) });

  await t("not signed in: pages go to /login, the API answers 401 JSON, no browser popup", async () => {
    for (const p of ["/", "/index.html", "/app.js", "/engine.js", "/server.js", "/anything"]) {
      const r = await get(base + p); assert.strictEqual(r.status, 303, p); assert.strictEqual(r.headers.get("location"), "/login", p);
      assert.strictEqual(await r.text(), "", p);
    }
    for (const p of ["/api/status", "/api/db", "/api/jira/search"]) {
      const r = await get(base + p); assert.strictEqual(r.status, 401, p);
      assert.strictEqual(r.headers.get("www-authenticate"), null);
      assert.strictEqual((await r.json()).code, "login_required");
    }
    // the old Basic header no longer opens anything
    assert.strictEqual((await get(base + "/", { authorization: "Basic " + Buffer.from("glana:pw-123").toString("base64") })).status, 303);
  });
  await t("the sign-in page is shown before sign-in and has nothing of the app in it", async () => {
    const r = await get(base + "/login"); assert.strictEqual(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/html/);
    const html = await r.text();
    assert.match(html, /<form method="post" action="\/login"/); assert.match(html, /type="password"/); assert.match(html, /Sign in/);
    assert.ok(!/app\.js|engine\.js|loginError/.test(html));
  });
  await t("wrong password: 401, a clear message, no cookie", async () => {
    const r = await signIn(base, "wrong"); assert.strictEqual(r.status, 401);
    assert.strictEqual(r.headers.get("set-cookie"), null);
    assert.match(await r.text(), /id="loginError"[^>]*>Wrong password\. Please try again\./);
    assert.strictEqual((await signIn(base, "")).status, 401);
  });
  await t("right password: cookie for 7 days (HttpOnly, SameSite=Lax), then the app opens", async () => {
    const r = await signIn(base, "pw-123"); assert.strictEqual(r.status, 303); assert.strictEqual(r.headers.get("location"), "/");
    const c = r.headers.get("set-cookie");
    assert.match(c, /^glana_session=v1\.\d+\.[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax$/);
    assert.ok(!c.includes("pw-123"));
    const home = await get(base + "/", AUTH); assert.strictEqual(home.status, 200); assert.match(await home.text(), /<title>Glana Pay<\/title>/);
    assert.strictEqual((await get(base + "/app.js", AUTH)).status, 200);
    assert.strictEqual((await get(base + "/login", AUTH)).headers.get("location"), "/"); // already signed in
    const viaJson = await fetch(base + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw-123" }) });
    assert.strictEqual(viaJson.status, 303);
  });
  await t("the cookie is marked Secure on Vercel and behind HTTPS", async () => {
    const s = createServer(configFromEnv({ VERCEL: "1", APP_PASSWORD: "pw-123" })); const b = await listen(s);
    assert.match((await signIn(b, "pw-123")).headers.get("set-cookie"), /; HttpOnly; SameSite=Lax; Secure$/);
    s.close();
    assert.match((await signIn(base, "pw-123", { "x-forwarded-proto": "https" })).headers.get("set-cookie"), /; Secure$/);
  });
  await t("forged, changed and expired cookies are refused", async () => {
    const [, exp, sig] = AUTH.cookie.split("=")[1].split(".");
    const realNow = Date.now;
    const bad = [
      "glana_session=", "glana_session=v1", `glana_session=v1.${Number(exp) + 1000}.${sig}`, `glana_session=v1.${exp}.${"A".repeat(43)}`,
      `glana_session=v1.${exp}.${sig}x`, `glana_session=v2.${exp}.${sig}`, `other=v1.${exp}.${sig}`,
    ];
    for (const c of bad) assert.strictEqual((await get(base + "/api/status", { cookie: c })).status, 401, c);
    assert.strictEqual((await get(base + "/api/status", { cookie: "a=b; " + AUTH.cookie + "; c=d" })).status, 200);
    try {
      Date.now = () => realNow() + 7 * 86400000 - 60000; assert.strictEqual((await get(base + "/api/status", AUTH)).status, 200);
      Date.now = () => realNow() + 7 * 86400000 + 60000; assert.strictEqual((await get(base + "/api/status", AUTH)).status, 401);
    } finally { Date.now = realNow; }
  });
  await t("changing APP_PASSWORD (or SESSION_SECRET) signs everyone out", async () => {
    for (const env of [{ APP_PASSWORD: "new-pw" }, { APP_PASSWORD: "pw-123", SESSION_SECRET: "extra" }]) {
      const s = createServer(configFromEnv(env)); const b = await listen(s);
      assert.strictEqual((await get(b + "/api/status", AUTH)).status, 401);
      assert.strictEqual((await get(b + "/", AUTH)).headers.get("location"), "/login");
      const fresh = { cookie: cookieOf(await signIn(b, env.APP_PASSWORD)) };
      assert.strictEqual((await get(b + "/api/status", fresh)).status, 200);
      s.close();
    }
  });
  await t("log out clears the cookie", async () => {
    const r = await fetch(base + "/logout", { method: "POST", redirect: "manual", headers: AUTH });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.headers.get("location"), "/login");
    assert.match(r.headers.get("set-cookie"), /^glana_session=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax$/);
    assert.strictEqual((await get(base + "/logout", AUTH)).headers.get("set-cookie"), null); // a plain link can't log you out
  });
  await t("only the app files are served", async () => {
    for (const p of ["/server.js", "/.env", "/package.json", "/tests/fake_jira.js", "/../server.js", "/docs/SPEC.md"]) assert.strictEqual((await fetch(base + p, { headers: AUTH })).status, 404, p);
    const r = await fetch(base + "/engine.js", { headers: AUTH });
    assert.strictEqual(r.status, 200); assert.match(r.headers.get("content-type"), /javascript/);
    assert.strictEqual(r.headers.get("x-frame-options"), "DENY");
  });
  await t("status says Jira is connected", async () => {
    assert.deepStrictEqual(await (await fetch(base + "/api/status", { headers: AUTH })).json(), { ok: true, jira: true, site: "glana.atlassian.net", db: null, hosted: false, auth: true, user: "glana", passwordChange: false, passwordChangedAt: null, me: { id: "owner", name: "Owner", login: "glana", owner: true, admin: true, edit: true, pages: ["payroll", "tasks", "hours", "incidents", "team", "analytics"], seesPay: true } });
  });

  let pulled = [];
  await t("pages are followed to the end (3 per page)", async () => {
    for (const [from, to] of E.jiraRanges("2026-11", E.DEFAULT_SETTINGS)) {
      let token = null, pages = 0;
      do {
        const r = await search({ from, to, projects: "GOD, PRJ, AWE", issueTypes: E.DEFAULT_SETTINGS.issueTypes, nextPageToken: token });
        assert.strictEqual(r.status, 200);
        const d = await r.json(); pages++;
        pulled.push(...d.issues);
        token = d.isLast ? null : d.nextPageToken;
      } while (token);
      if (from === "2026-11-01") assert.strictEqual(pages, 4); // 11 November tasks / 3 per page
    }
    assert.deepStrictEqual(pulled.map((i) => i.key).sort(), ["AWE-22", "AWE-8", "GOD-6", "PRJ-1", "PRJ-11", "PRJ-12", "PRJ-2", "PRJ-20", "PRJ-21", "PRJ-3", "PRJ-4", "PRJ-5", "PRJ-7", "PRJ-9"]);
    assert.ok(jira.requests.every((b) => b.fields.includes("customfield_10200") && b.jql.startsWith("project in (GOD, PRJ, AWE)")));
  });
  await t("no e-mails or avatars leave the server", () => {
    const s = JSON.stringify(pulled);
    assert.ok(!s.includes("@") && !s.includes("avatar") && !s.includes("accountId"));
  });
  await t("pulled tasks map like the connector's", () => {
    const x = E.taskFromJiraApi(pulled.find((i) => i.key === "PRJ-7"));
    assert.deepStrictEqual([x.assignee, x.priority, x.resolved, x.due, x.submitted, x.rejections, x.reopened], ["Ani Example", "High", "2026-11-25", "2026-11-19", "2026-11-23", 1, 0]);
  });
  await t("worked example from pulled tasks: 820,800", () => {
    const tasks = pulled.map(E.taskFromJiraApi);
    const r = E.computePerson({ id: "ani", name: "Ani", jiraName: "Ani Example", salary: 900000 }, "2026-11",
      { tasks, hours: { worked: 162.5, leave: 1 }, incidents: [{ level: "major" }, { level: "minor" }] }, E.DEFAULT_SETTINGS);
    assert.deepStrictEqual(r.tasks.map((x) => x.score).sort((a, b) => a - b), [40, 75, 80, 100, 100, 100, 100, 100]);
    assert.strictEqual(r.score, 86.9); assert.strictEqual(r.total, 820800);
  });
  await t("bad request body → 400", async () => {
    const r = await search({ from: "2026-11-01", to: "2026-10-01" });
    assert.strictEqual(r.status, 400); assert.strictEqual((await r.json()).code, "bad_request");
    const r2 = await fetch(base + "/api/jira/search", { method: "POST", headers: AUTH, body: "not json" });
    assert.strictEqual(r2.status, 400);
  });

  // wrong token / not configured
  const srvBad = createServer(Object.assign({}, cfg, { jiraToken: "wrong" })); const baseBad = await listen(srvBad);
  await t("Jira refusing the token → jira_auth", async () => {
    const r = await fetch(baseBad + "/api/jira/search", { method: "POST", headers: AUTH, body: JSON.stringify({ from: "2026-11-01", to: "2026-12-01" }) });
    assert.strictEqual(r.status, 502); assert.strictEqual((await r.json()).code, "jira_auth");
  });
  const srvNone = createServer(Object.assign({}, cfg, { jiraEmail: "", jiraToken: "" })); const baseNone = await listen(srvNone);
  await t("no token → not_configured, status jira:false", async () => {
    assert.strictEqual((await (await fetch(baseNone + "/api/status", { headers: AUTH })).json()).jira, false);
    const r = await fetch(baseNone + "/api/jira/search", { method: "POST", headers: AUTH, body: JSON.stringify({ from: "2026-11-01", to: "2026-12-01" }) });
    assert.strictEqual(r.status, 503); assert.strictEqual((await r.json()).code, "not_configured");
  });
  await t("Jira down → server_unavailable", async () => {
    const srvDown = createServer(Object.assign({}, cfg, { jiraBase: "http://127.0.0.1:1" })); const b = await listen(srvDown);
    const r = await fetch(b + "/api/jira/search", { method: "POST", headers: AUTH, body: JSON.stringify({ from: "2026-11-01", to: "2026-12-01" }) });
    assert.strictEqual((await r.json()).code, "server_unavailable"); srvDown.close();
  });
  await t("10 wrong passwords → locked out for a while", async () => {
    const s = createServer(cfg); const b = await listen(s);
    for (let i = 0; i < 10; i++) assert.strictEqual((await signIn(b, "guess" + i)).status, 401);
    const r = await signIn(b, "pw-123"); // even the right password has to wait now
    assert.strictEqual(r.status, 429); assert.strictEqual(r.headers.get("set-cookie"), null);
    assert.match(await r.text(), /Too many wrong passwords\. Try again in 15 minutes\./);
    assert.strictEqual((await get(b + "/api/status", AUTH)).status, 200); // someone already signed in keeps working
    const realNow = Date.now;
    try { Date.now = () => realNow() + 15 * 60000 + 1000; assert.strictEqual((await signIn(b, "pw-123")).status, 303); } finally { Date.now = realNow; }
    s.close();
  });
  await t("a right password resets the wrong-password count", async () => {
    const s = createServer(cfg); const b = await listen(s);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 9; i++) assert.strictEqual((await signIn(b, "guess" + i)).status, 401);
      assert.strictEqual((await signIn(b, "pw-123")).status, 303);
    }
    s.close();
  });
  await t("no password (this computer only): no sign-in, /login goes to the app", async () => {
    const s = createServer(configFromEnv({})); const b = await listen(s);
    assert.strictEqual((await get(b + "/")).status, 200);
    assert.strictEqual((await (await get(b + "/api/status")).json()).auth, false);
    assert.strictEqual((await get(b + "/login")).headers.get("location"), "/");
    s.close();
  });
  await t("on Vercel without a password: everything stays locked", async () => {
    const s2 = createServer(configFromEnv({ VERCEL: "1", JIRA_EMAIL: "a", JIRA_API_TOKEN: "b" }), { store: DB.MemoryStore({ "team/a": { salary: 1 } }) }); const b2 = await listen(s2);
    for (const p of ["/", "/login", "/api/db", "/api/status", "/app.js"]) { const r = await fetch(b2 + p); assert.strictEqual(r.status, 503, p); assert.match(await r.text(), /APP_PASSWORD/); }
    s2.close();
  });
  await t("refuses to go online without a password", () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "server.js")], { env: { PATH: process.env.PATH, HOST: "0.0.0.0", PORT: "0" }, encoding: "utf8", timeout: 10000 });
    assert.strictEqual(r.status, 1); assert.match(r.stderr, /APP_PASSWORD/);
  });

  // ---------- shared data ----------
  async function dbSuite(label, store) {
    const s = createServer(cfg, { store }); const b = await listen(s);
    const call = (method, p, body) => fetch(b + p, { method, headers: Object.assign({ "content-type": "application/json" }, AUTH), body: body ? JSON.stringify(body) : undefined });
    await t(`${label}: write, merge, read back`, async () => {
      let r = await call("POST", "/api/db", { ops: [{ op: "set", path: "team/ani", data: { name: "Ani", salary: 900000 } }, { op: "set", path: "months/2026-11", data: { month: "2026-11" } }] });
      assert.strictEqual(r.status, 200);
      r = await call("POST", "/api/db", { ops: [{ op: "update", path: "months/2026-11", data: { hours: { ani: { worked: 162.5 } } } }] });
      r = await call("POST", "/api/db", { ops: [{ op: "update", path: "months/2026-11", data: { hours: { ani: { leave: 1 } } } }] });
      assert.deepStrictEqual((await r.json()).results[0].data, { month: "2026-11", hours: { ani: { worked: 162.5, leave: 1 } } });
      const all = await (await call("GET", "/api/db")).json();
      assert.deepStrictEqual(Object.keys(all.docs).sort(), ["months/2026-11", "team/ani"]);
      assert.strictEqual(all.docs["team/ani"].salary, 900000);
      assert.deepStrictEqual(await (await call("GET", "/api/db?since=" + all.rev)).json(), { unchanged: true, rev: all.rev });
      assert.deepStrictEqual((await (await call("GET", "/api/db/doc?path=team/ani")).json()).data, { name: "Ani", salary: 900000 });
      assert.strictEqual((await (await call("GET", "/api/db/doc?path=team/nobody")).json()).data, null);
    });
    await t(`${label}: delete, missing update, bad paths`, async () => {
      assert.strictEqual((await call("POST", "/api/db", { ops: [{ op: "delete", path: "team/ani" }] })).status, 200);
      assert.strictEqual((await call("POST", "/api/db", { ops: [{ op: "update", path: "team/ani", data: { x: 1 } }] })).status, 404);
      for (const p of ["../etc", "secrets/x", "team/a/b", "months/2026-11/salaries/x", ""]) assert.strictEqual((await call("POST", "/api/db", { ops: [{ op: "set", path: p, data: {} }] })).status, 400, p);
      assert.strictEqual((await call("POST", "/api/db", { ops: [{ op: "set", path: "team/x", data: [1] }] })).status, 400);
    });
    await t(`${label}: restore a backup replaces everything`, async () => {
      const r = await call("PUT", "/api/db", { docs: { "team/a": { name: "A" }, "config/settings": { basePct: 80 } } });
      assert.deepStrictEqual(Object.keys((await r.json()).docs).sort(), ["config/settings", "team/a"]);
      assert.strictEqual((await call("PUT", "/api/db", { docs: { "evil/x": {} } })).status, 400);
    });
    await t(`${label}: password needed`, async () => {
      assert.strictEqual((await fetch(b + "/api/db")).status, 401);
      assert.strictEqual((await fetch(b + "/api/db", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops: [{ op: "set", path: "team/x", data: { name: "X" } }] }) })).status, 401);
    });
    s.close();
  }
  await dbSuite("memory db", DB.MemoryStore());

  // ---------- Settings → Password ----------
  const changePw = (b, cookie, body, raw) => fetch(b + "/api/password", { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/json" }, body: raw || JSON.stringify(body) });
  await t("password: change it, old cookies stop working, this browser stays in", async () => {
    const store = DB.MemoryStore({ "team/a": { name: "A" } });
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store }); const b = await listen(s);
    const me = cookieOf(await signIn(b, "pw-123")), other = cookieOf(await signIn(b, "pw-123"));
    const st = await (await get(b + "/api/status", { cookie: me })).json();
    assert.strictEqual(st.passwordChange, true); assert.strictEqual(st.passwordChangedAt, null);
    assert.strictEqual((await fetch(b + "/api/password", { headers: { cookie: me } })).status, 405);
    assert.strictEqual((await changePw(b, "", { current: "pw-123", next: "new-password-1" })).status, 401);
    for (const [body, re] of [[{ current: "pw-123", next: "short" }, /at least 8/], [{ current: "pw-123", next: "pw-123" }, /same/], [{ current: "pw-123", next: "        " }, /spaces/], [{ current: "pw-123", next: "x".repeat(201) }, /200/], [{ next: "new-password-1" }, /current/]]) {
      const r = await changePw(b, me, body); assert.strictEqual(r.status, 400); assert.match((await r.json()).message, re);
    }
    assert.strictEqual((await changePw(b, me, null, "{oops")).status, 400);
    const wrong = await changePw(b, me, { current: "nope", next: "new-password-1" });
    assert.strictEqual(wrong.status, 403); assert.strictEqual((await wrong.json()).code, "wrong_password");
    const ok = await changePw(b, me, { current: "pw-123", next: "new-password-1" });
    assert.strictEqual(ok.status, 200);
    const fresh = cookieOf(ok); assert.match(ok.headers.get("set-cookie"), /^glana_session=v1\.\d+\.[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax$/);
    // the record holds a hash, never the password, and is not in the shared documents or backups
    const rec = await store.getAuth(); assert.ok(rec.hash && rec.salt); assert.ok(!JSON.stringify(rec).includes("new-password-1"));
    assert.deepStrictEqual(Object.keys((await (await get(b + "/api/db", { cookie: fresh })).json()).docs), ["team/a"]);
    assert.strictEqual((await get(b + "/api/status", { cookie: me })).status, 401);
    assert.strictEqual((await get(b + "/api/status", { cookie: other })).status, 401);
    const st2 = await (await get(b + "/api/status", { cookie: fresh })).json(); assert.strictEqual(st2.passwordChangedAt, rec.changedAt);
    assert.strictEqual((await signIn(b, "pw-123")).status, 401);
    assert.strictEqual((await signIn(b, "new-password-1")).status, 303);
    // restoring a backup keeps the new password
    await fetch(b + "/api/db", { method: "PUT", headers: { cookie: fresh, "content-type": "application/json" }, body: JSON.stringify({ docs: {} }) });
    assert.strictEqual((await signIn(b, "new-password-1")).status, 303);
    s.close();
    // a fresh copy of the server (Vercel) reads it from the database
    const s2 = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store }); const b2 = await listen(s2);
    assert.strictEqual((await get(b2 + "/api/status", { cookie: fresh })).status, 200);
    assert.strictEqual((await signIn(b2, "pw-123")).status, 401);
    s2.close();
    // forgot it? changing APP_PASSWORD on the server brings the server password back
    const s3 = createServer(configFromEnv({ APP_PASSWORD: "reset-pw" }), { store }); const b3 = await listen(s3);
    assert.strictEqual((await signIn(b3, "new-password-1")).status, 401);
    assert.strictEqual((await signIn(b3, "reset-pw")).status, 303);
    s3.close();
  });
  await t("password: wrong current passwords count toward the sign-in lock", async () => {
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store: DB.MemoryStore() }); const b = await listen(s);
    const me = cookieOf(await signIn(b, "pw-123"));
    for (let i = 0; i < 9; i++) assert.strictEqual((await changePw(b, me, { current: "bad", next: "new-password-1" })).status, 403);
    assert.strictEqual((await changePw(b, me, { current: "bad", next: "new-password-1" })).status, 429);
    assert.strictEqual((await changePw(b, me, { current: "pw-123", next: "new-password-1" })).status, 429);
    assert.strictEqual((await signIn(b, "pw-123")).status, 429);
    s.close();
  });
  // ---------- Settings → People: separate logins, who sees what ----------
  await t("people: accounts with their own password, pages and edit rights", async () => {
    const store = DB.MemoryStore({ "team/ani": { name: "Ani", salary: 900000, salaryHistory: [{ from: "2026-01", salary: 900000 }] }, "months/2026-11": { month: "2026-11", extras: { ani: { amount: 5 } }, final: { rows: [] }, hours: { ani: { worked: 1 } } } });
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store }); const b = await listen(s);
    const login = (u, p) => fetch(b + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: u, password: p }).toString() });
    const api = (cookie, method, p, body) => fetch(b + p, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const owner = cookieOf(await login("", "pw-123"));
    assert.strictEqual((await login("GLANA", "pw-123")).status, 303); // the owner's login also works, any case
    // create: validation
    for (const [body, re] of [[{ login: "x", password: "longenough" }, /login needs/], [{ login: "glana", password: "longenough" }, /owner/], [{ login: "sona", password: "short" }, /at least 8/], [{ login: "sona" }, /password/], [{ login: "sona", password: "longenough", pages: ["secrets"] }, /page/]]) {
      const r = await api(owner, "POST", "/api/users", Object.assign({ action: "create" }, body)); assert.strictEqual(r.status, 400); assert.match((await r.json()).message, re);
    }
    let r = await api(owner, "POST", "/api/users", { action: "create", login: "Sona", name: "Sona", password: "sona-password", edit: true, pages: ["hours", "incidents"] });
    assert.strictEqual(r.status, 200);
    const sonaId = (await r.json()).users[0].id;
    assert.strictEqual((await api(owner, "POST", "/api/users", { action: "create", login: "sona", password: "longenough" })).status, 400); // taken
    r = await api(owner, "POST", "/api/users", { action: "create", login: "viewer", name: "Accountant", password: "viewer-password", pages: ["payroll", "analytics"] });
    const viewId = (await r.json()).users.find((u) => u.login === "viewer").id;
    // nothing secret in the list or in the stored record
    const list = await (await api(owner, "GET", "/api/users")).json();
    assert.ok(!/hash|salt|sona-password/.test(JSON.stringify(list)));
    assert.ok(!JSON.stringify(await store.getAuth()).includes("sona-password"));
    // sign in
    assert.strictEqual((await login("sona", "wrong-password")).status, 401);
    assert.match(await (await login("sona", "wrong-password")).text(), /Wrong login or password/);
    assert.strictEqual((await login("nobody", "sona-password")).status, 401);
    assert.strictEqual((await login("sona", "pw-123")).status, 401); // the owner's password doesn't open someone else's account
    const sr = await login("SONA", "sona-password"); assert.strictEqual(sr.status, 303);
    assert.match(sr.headers.get("set-cookie"), /^glana_session=u1\.[a-z0-9]+\.\d+\.[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax$/);
    const sona = cookieOf(sr), viewer = cookieOf(await login("viewer", "viewer-password"));
    const me = (await (await api(sona, "GET", "/api/status")).json()).me;
    assert.deepStrictEqual(me, { id: sonaId, name: "Sona", login: "sona", owner: false, admin: false, edit: true, pages: ["hours", "incidents"], seesPay: false });
    // Sona (hours + incidents, no pay pages): salaries and pay never reach her browser
    const docs = (await (await api(sona, "GET", "/api/db")).json()).docs;
    assert.deepStrictEqual(docs["team/ani"], { name: "Ani" });
    assert.deepStrictEqual(docs["months/2026-11"], { month: "2026-11", hours: { ani: { worked: 1 } } });
    assert.deepStrictEqual((await (await api(sona, "GET", "/api/db/doc?path=team/ani")).json()).data, { name: "Ani" });
    const op = (cookie, o) => api(cookie, "POST", "/api/db", { ops: [o] });
    r = await op(sona, { op: "update", path: "months/2026-11", data: { hours: { ani: { worked: 160 } } } });
    assert.strictEqual(r.status, 200); assert.ok(!("extras" in (await r.json()).results[0].data));
    assert.strictEqual((await op(sona, { op: "set", path: "months/2026-11/incidents/i1", data: { memberId: "ani", level: "minor", note: "late" } })).status, 200);
    assert.strictEqual((await op(sona, { op: "set", path: "months/2026-12", data: { month: "2026-12" } })).status, 200); // a new month is fine
    for (const o of [{ op: "update", path: "months/2026-11", data: { extras: { ani: { amount: 999999 } } } }, { op: "update", path: "months/2026-11", data: { jira: { parts: 0 } } }, { op: "set", path: "months/2026-11", data: { month: "2026-11" } }, { op: "delete", path: "months/2026-11" },
      { op: "update", path: "team/ani", data: { salary: 1 } }, { op: "set", path: "config/settings", data: { basePct: 1 } }, { op: "set", path: "months/2026-11/jira/p0", data: { tasks: [] } }]) {
      const x = await op(sona, o); assert.strictEqual(x.status, 403, JSON.stringify(o)); assert.strictEqual((await x.json()).code, "forbidden");
    }
    assert.strictEqual((await store.get("months/2026-11")).extras.ani.amount, 5);
    assert.strictEqual((await store.get("team/ani")).salary, 900000);
    // the viewer sees pay but can change nothing
    assert.strictEqual((await (await api(viewer, "GET", "/api/db")).json()).docs["team/ani"].salary, 900000);
    assert.strictEqual((await op(viewer, { op: "update", path: "months/2026-11", data: { hours: { ani: { worked: 2 } } } })).status, 403);
    // admin-only doors
    for (const c of [sona, viewer]) {
      for (const [m, p2, body] of [["GET", "/api/users"], ["POST", "/api/users", { action: "create", login: "evil", password: "longenough", admin: true }], ["GET", "/api/history"], ["GET", "/api/backups"], ["POST", "/api/backups"], ["PUT", "/api/db", { docs: {} }]]) assert.strictEqual((await api(c, m, p2, body)).status, 403, p2);
    }
    assert.strictEqual((await api(viewer, "POST", "/api/jira/search", { from: "2026-11-01", to: "2026-12-01" })).status, 403);
    // each person changes only their own password; the owner's stays
    r = await fetch(b + "/api/password", { method: "POST", headers: { cookie: sona, "content-type": "application/json" }, body: JSON.stringify({ current: "sona-password", next: "sona-password-2" }) });
    assert.strictEqual(r.status, 200); const sona2 = cookieOf(r);
    assert.strictEqual((await api(sona, "GET", "/api/status")).status, 401);
    assert.strictEqual((await api(sona2, "GET", "/api/status")).status, 200);
    assert.strictEqual((await api(owner, "GET", "/api/status")).status, 200);
    assert.strictEqual((await api(viewer, "GET", "/api/status")).status, 200);
    assert.strictEqual((await login("sona", "sona-password")).status, 401);
    // the owner changing their own password keeps the accounts
    r = await fetch(b + "/api/password", { method: "POST", headers: { cookie: owner, "content-type": "application/json" }, body: JSON.stringify({ current: "pw-123", next: "owner-password-2" }) });
    const owner2 = cookieOf(r);
    assert.strictEqual((await api(sona2, "GET", "/api/status")).status, 200);
    assert.strictEqual((await api(owner2, "GET", "/api/users")).status, 200);
    // edit: give Sona the payroll page → she sees pay; lock → signed out at once; unlock; new password by the admin
    r = await api(owner2, "POST", "/api/users", { action: "update", id: sonaId, pages: ["hours", "incidents", "payroll"] });
    assert.strictEqual((await (await api(sona2, "GET", "/api/db")).json()).docs["team/ani"].salary, 900000);
    await api(owner2, "POST", "/api/users", { action: "update", id: sonaId, locked: true });
    assert.strictEqual((await api(sona2, "GET", "/api/status")).status, 401);
    assert.strictEqual((await login("sona", "sona-password-2")).status, 401);
    await api(owner2, "POST", "/api/users", { action: "update", id: sonaId, locked: false, password: "reset-by-admin" });
    assert.strictEqual((await api(sona2, "GET", "/api/status")).status, 401); // old cookie: old password
    const sona3 = cookieOf(await login("sona", "reset-by-admin"));
    // an admin account can manage people, but not lock or remove itself
    await api(owner2, "POST", "/api/users", { action: "update", id: sonaId, admin: true });
    assert.strictEqual((await api(sona3, "GET", "/api/users")).status, 200);
    for (const body of [{ action: "delete", id: sonaId }, { action: "update", id: sonaId, locked: true }, { action: "update", id: sonaId, admin: false }]) assert.strictEqual((await api(sona3, "POST", "/api/users", body)).status, 400);
    // remove
    assert.strictEqual((await api(owner2, "POST", "/api/users", { action: "delete", id: viewId })).status, 200);
    assert.strictEqual((await api(viewer, "GET", "/api/status")).status, 401);
    assert.strictEqual((await api(owner2, "POST", "/api/users", { action: "delete", id: "nope" })).status, 404);
    // forged account cookies
    const [, id, exp, sig] = sona3.split("=")[1].split(".");
    for (const c of [`glana_session=u1.${id}.${Number(exp) + 1}.${sig}`, `glana_session=u1.${viewId}.${exp}.${sig}`, `glana_session=u1.${id}.${exp}.${"A".repeat(43)}`, `glana_session=v1.${exp}.${sig}`]) assert.strictEqual((await api(c, "GET", "/api/status")).status, 401, c);

    // ---------- change history ----------
    const h = (await (await api(owner2, "GET", "/api/history")).json()).entries;
    const kinds = h.map((e) => e.kind);
    for (const k of ["signin", "user", "doc", "password"]) assert.ok(kinds.includes(k), k);
    const hours = h.find((e) => e.kind === "doc" && e.path === "months/2026-11" && e.who === "Sona");
    assert.deepStrictEqual(hours.changes, [{ k: "hours.ani.worked", from: 1, to: 160 }]);
    assert.ok(h.find((e) => e.kind === "user" && e.action === "locked" && e.login === "sona"));
    assert.ok(h.find((e) => e.kind === "user" && e.action === "created" && e.who === "Owner"));
    assert.ok(!/password-2|reset-by-admin|hash|salt/.test(JSON.stringify(h)));
    assert.ok(h[0].at >= h[h.length - 1].at); // newest first
    await op(owner2, { op: "update", path: "team/ani", data: { salary: 1000000 } });
    await op(owner2, { op: "update", path: "team/ani", data: { salary: 1000000 } }); // no change → no entry
    await op(owner2, { op: "delete", path: "months/2026-11/incidents/i1" });
    const h2 = (await (await api(owner2, "GET", "/api/history?limit=3")).json()).entries;
    assert.strictEqual(h2.length, 3);
    assert.deepStrictEqual([h2[0].op, h2[0].path, h2[0].changes.find((c) => c.k === "note").from], ["delete", "months/2026-11/incidents/i1", "late"]);
    assert.deepStrictEqual([h2[1].path, h2[1].label, h2[1].changes], ["team/ani", "Ani", [{ k: "salary", from: 900000, to: 1000000 }]]);
    s.close();
  });
  await t("backups: weekly before the first change, before a restore, on request; the oldest are dropped", async () => {
    const store = DB.MemoryStore({ "team/a": { name: "A" } });
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store }); const b = await listen(s);
    let cookie = AUTH.cookie;
    const api = (method, p, body) => fetch(b + p, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const jump = async (ms) => { Date.now = () => realNow() + ms; cookie = cookieOf(await signIn(b, "pw-123")); }; // cookies last 7 days: sign in again after the clock moves
    assert.deepStrictEqual((await (await api("GET", "/api/backups")).json()).backups, []);
    const realNow = Date.now;
    try {
      await api("POST", "/api/db", { ops: [{ op: "set", path: "team/b", data: { name: "B" } }] });
      await api("POST", "/api/db", { ops: [{ op: "set", path: "team/c", data: { name: "C" } }] });
      let l = (await (await api("GET", "/api/backups")).json()).backups;
      assert.strictEqual(l.length, 1); assert.strictEqual(l[0].reason, "weekly"); assert.strictEqual(l[0].count, 1); // the state before the change
      await jump(6 * 86400000);
      await api("POST", "/api/db", { ops: [{ op: "set", path: "team/d", data: { name: "D" } }] });
      assert.strictEqual((await (await api("GET", "/api/backups")).json()).backups.length, 1);
      await jump(8 * 86400000);
      await api("POST", "/api/db", { ops: [{ op: "set", path: "team/e", data: { name: "E" } }] });
      l = (await (await api("GET", "/api/backups")).json()).backups;
      assert.deepStrictEqual(l.map((x) => [x.reason, x.count]), [["weekly", 4], ["weekly", 1]]);
      await jump(8 * 86400000 + 5000);
      await api("PUT", "/api/db", { docs: { "team/z": { name: "Z" } } });
      l = (await (await api("GET", "/api/backups")).json()).backups;
      assert.deepStrictEqual([l[0].reason, l[0].count], ["before restore", 5]);
      const full = await (await api("GET", "/api/backups/get?id=" + l[0].id)).json();
      assert.strictEqual(full.app, "glana-pay"); assert.deepStrictEqual(Object.keys(full.docs).sort(), ["team/a", "team/b", "team/c", "team/d", "team/e"]);
      assert.strictEqual((await api("GET", "/api/backups/get?id=nope")).status, 404);
      for (let i = 0; i < 12; i++) { await jump(9 * 86400000 + i * 1000); assert.strictEqual((await api("POST", "/api/backups")).status, 200); }
      l = (await (await api("GET", "/api/backups")).json()).backups;
      assert.strictEqual(l.length, 10); assert.ok(l.every((x) => x.reason === "manual"));
    } finally { Date.now = realNow; }
    s.close();
  });
  await t("password: without a database it can't be changed (clear 503)", async () => {
    const r = await changePw(base, AUTH.cookie, { current: "pw-123", next: "new-password-1" });
    assert.strictEqual(r.status, 503); assert.strictEqual((await r.json()).code, "no_database");
  });

  // ---------- Karen's journal (owner only, PIN, kept apart from everything else) ----------
  await t("journal: owner only, PIN first, 30 minutes open, nothing in /api/db, backups or history", async () => {
    const store = DB.MemoryStore({ "team/a": { name: "A" } });
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123", JOURNAL_PIN: "1983" }), { store }); const b = await listen(s);
    const owner = cookieOf(await signIn(b, "pw-123"));
    const api = (cookie, method, p, body) => fetch(b + p, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const jc = (r) => { const m = /glana_journal=([^;]*)/.exec(r.headers.get("set-cookie") || ""); return m ? "glana_journal=" + m[1] : ""; };
    const both = (j) => owner + "; " + j;
    // not signed in: nothing
    assert.strictEqual((await fetch(b + "/api/journal/status")).status, 401);
    // a co-founder with their own login: refused even with the right PIN, and their tries don't lock Karen out
    const mk = await api(owner, "POST", "/api/users", { action: "create", login: "aram", name: "Aram", password: "aram-password", admin: true });
    assert.strictEqual(mk.status, 200);
    const aram = cookieOf(await fetch(b + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "username=aram&password=aram-password" }));
    assert.deepStrictEqual(await (await api(aram, "GET", "/api/journal/status")).json(), { owner: false, ready: false, unlocked: false });
    for (let i = 0; i < 7; i++) { const r = await api(aram, "POST", "/api/journal/unlock", { pin: "1983" }); assert.strictEqual(r.status, 403); assert.strictEqual((await r.json()).code, "not_owner"); }
    for (const [m, p2] of [["GET", "/api/journal"], ["POST", "/api/journal"], ["GET", "/api/journal/backups"], ["POST", "/api/journal/restore"]]) assert.strictEqual((await api(aram, m, p2, m === "POST" ? {} : null)).status, 403, p2);
    // the owner without the PIN: locked
    let st = await (await api(owner, "GET", "/api/journal/status")).json();
    assert.deepStrictEqual([st.owner, st.ready, st.unlocked, st.triesLeft], [true, true, false, 5]);
    assert.strictEqual((await api(owner, "GET", "/api/journal")).status, 401);
    assert.strictEqual((await api(owner, "GET", "/api/journal", null)).headers.get("set-cookie"), null);
    // wrong PIN, then the right one
    let r = await api(owner, "POST", "/api/journal/unlock", { pin: "0000" });
    assert.strictEqual(r.status, 403); assert.deepStrictEqual([(await r.json()).triesLeft], [4]);
    r = await api(owner, "POST", "/api/journal/unlock", { pin: "1983" });
    assert.strictEqual(r.status, 200);
    const out = await r.json(); assert.strictEqual(out.missed, 1); assert.ok(out.missedAt);
    const sc = r.headers.get("set-cookie");
    assert.match(sc, /^glana_journal=j1\.\d+\.[\w-]{43}; Path=\/api\/journal; HttpOnly; SameSite=Strict$/); // no Max-Age: gone when the browser closes
    assert.ok(!sc.includes("1983"));
    const j = jc(r);
    assert.strictEqual((await (await api(owner, "POST", "/api/journal/unlock", { pin: "1983" })).json()).missed, 0); // counted once, then cleared
    // the journal cookie alone, or with someone else's sign-in, opens nothing
    assert.strictEqual((await api(j, "GET", "/api/journal")).status, 401);
    assert.strictEqual((await api(aram + "; " + j, "GET", "/api/journal")).status, 403);
    // a new sign-in in the same browser (after a log out, even as the owner again) needs the PIN again
    await new Promise((r) => setTimeout(r, 5));
    const ownerAgain = cookieOf(await signIn(b, "pw-123")); assert.notStrictEqual(ownerAgain, owner);
    assert.strictEqual((await api(ownerAgain + "; " + j, "GET", "/api/journal")).status, 401);
    assert.strictEqual((await (await api(ownerAgain + "; " + j, "GET", "/api/journal/status")).json()).unlocked, false);
    // write, read, edit, delete
    const e1 = { id: "entry0001", day: "2026-11-29", time: "10:15", text: "  Met the accountant\r\nabout taxes  ", tags: ["Work", "work", " Meetings "] };
    r = await api(both(j), "POST", "/api/journal", { op: "put", entry: e1 });
    assert.strictEqual(r.status, 200);
    const saved = (await r.json()).entry;
    assert.deepStrictEqual([saved.text, saved.tags, saved.time], ["Met the accountant\nabout taxes", ["work", "meetings"], "10:15"]);
    assert.ok(saved.createdAt && saved.updatedAt);
    assert.strictEqual((await api(both(j), "POST", "/api/journal", { op: "put", entry: { id: "entry0002", day: "2026-11-28", text: "Gym", tags: ["personal"] } })).status, 200);
    for (const bad of [{ id: "x", day: "2026-11-29", text: "a" }, { id: "__proto__", day: "2026-11-29", text: "a" }, { id: "entry0003", day: "2026-13-01", text: "a" }, { id: "entry0003", day: "2026-11-29", text: "   " }, { id: "entry0003", day: "2026-11-29", time: "25:00", text: "a" }, { id: "entry0003", day: "2026-11-29", text: "x".repeat(5001) }, { id: "entry0003", day: "2026-11-29", text: "a", tags: ["x".repeat(25)] }, { id: "entry0003", day: "2026-11-29", text: "a", tags: "work" }])
      assert.strictEqual((await api(both(j), "POST", "/api/journal", { op: "put", entry: bad })).status, 400, JSON.stringify(bad).slice(0, 80));
    let list = (await (await api(both(j), "GET", "/api/journal")).json()).entries;
    assert.deepStrictEqual(list.map((x) => x.id), ["entry0001", "entry0002"]); // newest day first
    r = await api(both(j), "POST", "/api/journal", { op: "put", entry: Object.assign({}, e1, { text: "Met the accountant", createdAt: "2000-01-01T00:00:00.000Z" }) });
    assert.strictEqual((await r.json()).entry.createdAt, saved.createdAt); // an edit keeps when it was written
    assert.strictEqual((await api(both(j), "POST", "/api/journal", { op: "delete", id: "entry0002" })).status, 200);
    list = (await (await api(both(j), "GET", "/api/journal")).json()).entries;
    assert.deepStrictEqual(list.map((x) => [x.id, x.text]), [["entry0001", "Met the accountant"]]);
    // kept apart: not in the shared data, the shared backups, a restore, or the change history
    const allDb = JSON.stringify(await (await api(owner, "GET", "/api/db")).json());
    assert.ok(!/accountant|entry0001/.test(allDb));
    assert.strictEqual((await api(owner, "POST", "/api/backups")).status, 200);
    const bl = (await (await api(owner, "GET", "/api/backups")).json()).backups;
    const bfull = JSON.stringify(await (await api(owner, "GET", "/api/backups/get?id=" + bl[0].id)).json());
    assert.ok(!/accountant|entry0001/.test(bfull));
    assert.strictEqual((await api(owner, "PUT", "/api/db", { docs: { "team/b": { name: "B" } } })).status, 200);
    assert.strictEqual(Object.keys(await store.journalAll()).length, 1);
    assert.ok(!/journal|accountant|1983/i.test(JSON.stringify(await store.getLog(500))));
    assert.ok(!JSON.stringify(await store.getAuth()).includes("1983"));
    assert.strictEqual((await api(owner, "GET", "/api/db/doc?path=journal")).status, 400);
    // its own backups: by hand, before a restore; download; restore one
    r = await api(both(j), "POST", "/api/journal/backups"); assert.strictEqual(r.status, 200);
    let jb = (await r.json()).backups; assert.deepStrictEqual(jb.map((x) => [x.reason, x.count]), [["manual", 1], ["weekly", 1]]); // weekly: before the first change of the week
    const file = await (await api(both(j), "GET", "/api/journal/backups/get?id=" + jb[0].id)).json();
    assert.deepStrictEqual([file.app, file.entries.length, file.entries[0].text], ["glana-journal", 1, "Met the accountant"]);
    r = await api(both(j), "POST", "/api/journal/restore", { entries: [{ id: "old00001", day: "2025-01-02", time: "", text: "Old", tags: ["personal"], createdAt: "2025-01-02T10:00:00.000Z", updatedAt: "2025-01-02T10:00:00.000Z" }] });
    assert.strictEqual(r.status, 200); assert.strictEqual((await r.json()).count, 1);
    list = (await (await api(both(j), "GET", "/api/journal")).json()).entries;
    assert.deepStrictEqual(list.map((x) => [x.id, x.createdAt]), [["old00001", "2025-01-02T10:00:00.000Z"]]);
    jb = (await (await api(both(j), "GET", "/api/journal/backups")).json()).backups;
    assert.deepStrictEqual(jb.map((x) => x.reason), ["before restore", "manual", "weekly"]);
    assert.strictEqual((await api(both(j), "POST", "/api/journal/restore", { backupId: jb[0].id })).status, 200);
    assert.deepStrictEqual(Object.keys(await store.journalAll()), ["entry0001"]);
    assert.strictEqual((await api(both(j), "POST", "/api/journal/restore", { entries: [{ id: "bad" }] })).status, 400);
    assert.strictEqual((await api(both(j), "POST", "/api/journal/restore", { app: "glana-pay", docs: {} })).status, 400);
    // admins see no trace of it
    assert.ok(!/journal|accountant/i.test(JSON.stringify(await (await api(aram, "GET", "/api/backups")).json())));
    assert.ok(!/journal|accountant/i.test(JSON.stringify(await (await api(aram, "GET", "/api/history")).json())));
    // lock: the cookie is cleared
    r = await api(both(j), "POST", "/api/journal/lock");
    assert.match(r.headers.get("set-cookie"), /^glana_journal=; Path=\/api\/journal; HttpOnly; SameSite=Strict; Max-Age=0$/);
    // 30 minutes without use: locked again; using it keeps it open
    const realNow = Date.now;
    try {
      const j2 = jc(await api(owner, "POST", "/api/journal/unlock", { pin: "1983" }));
      Date.now = () => realNow() + 29 * 60000; const r2 = await api(both(j2), "GET", "/api/journal"); assert.strictEqual(r2.status, 200);
      const j3 = jc(r2);
      Date.now = () => realNow() + 31 * 60000; assert.strictEqual((await api(both(j2), "GET", "/api/journal")).status, 401);
      assert.strictEqual((await api(both(j3), "GET", "/api/journal")).status, 200);
    } finally { Date.now = realNow; }
    // a forged cookie
    const fake = "glana_journal=j1." + (Date.now() + 3600000) + "." + "A".repeat(43);
    assert.strictEqual((await api(both(fake), "GET", "/api/journal")).status, 401);
    // change the PIN: needs the current one; the old PIN and old open browsers stop working
    const j4 = jc(await api(owner, "POST", "/api/journal/unlock", { pin: "1983" }));
    const j5 = jc(await api(owner, "POST", "/api/journal/unlock", { pin: "1983" }));
    assert.strictEqual((await api(both(j4), "POST", "/api/journal/pin", { current: "1983", next: "12" })).status, 400);
    assert.strictEqual((await api(both(j4), "POST", "/api/journal/pin", { current: "1983", next: "1983" })).status, 400);
    assert.strictEqual((await api(both(j4), "POST", "/api/journal/pin", { current: "0000", next: "2468" })).status, 403);
    r = await api(both(j4), "POST", "/api/journal/pin", { current: "1983", next: "2468" }); assert.strictEqual(r.status, 200);
    const j6 = jc(r);
    assert.strictEqual((await api(both(j6), "GET", "/api/journal")).status, 200);
    assert.strictEqual((await api(both(j5), "GET", "/api/journal")).status, 401);
    assert.strictEqual((await api(owner, "POST", "/api/journal/unlock", { pin: "1983" })).status, 403);
    assert.strictEqual((await api(owner, "POST", "/api/journal/unlock", { pin: "2468" })).status, 200);
    const ja = await store.getJournalAuth(); assert.ok(ja.hash && ja.salt && !JSON.stringify(ja).includes("2468"));
    // changing the owner's password shuts open journals too
    const j7 = jc(await api(owner, "POST", "/api/journal/unlock", { pin: "2468" }));
    s.close();
    // 5 wrong PINs: locked for an hour, even with the right one, and the count survives a restart
    const s2 = createServer(configFromEnv({ APP_PASSWORD: "pw-123", JOURNAL_PIN: "1983" }), { store }); const b2 = await listen(s2);
    const o2 = cookieOf(await signIn(b2, "pw-123"));
    const api2 = (method, p, body) => fetch(b2 + p, { method, headers: { cookie: o2, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    for (let i = 0; i < 4; i++) assert.strictEqual((await api2("POST", "/api/journal/unlock", { pin: "9999" })).status, 403);
    s2.close();
    const s3 = createServer(configFromEnv({ APP_PASSWORD: "pw-123", JOURNAL_PIN: "1983" }), { store }); const b3 = await listen(s3);
    const api3 = (method, p, body) => fetch(b3 + p, { method, headers: { cookie: o2, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    r = await api3("POST", "/api/journal/unlock", { pin: "9999" }); assert.strictEqual(r.status, 429);
    assert.ok((await r.json()).lockedUntil);
    assert.strictEqual((await api3("POST", "/api/journal/unlock", { pin: "2468" })).status, 429);
    st = await (await api3("GET", "/api/journal/status")).json(); assert.ok(st.lockedUntil);
    try {
      Date.now = () => realNow() + 61 * 60000;
      r = await api3("POST", "/api/journal/unlock", { pin: "2468" }); assert.strictEqual(r.status, 200);
      assert.strictEqual((await r.json()).missed, 5);
    } finally { Date.now = realNow; }
    // a new JOURNAL_PIN on the server replaces the one set inside (the way back in after forgetting it)
    s3.close();
    const s4 = createServer(configFromEnv({ APP_PASSWORD: "pw-123", JOURNAL_PIN: "5555" }), { store }); const b4 = await listen(s4);
    const api4 = (cookie, method, p, body) => fetch(b4 + p, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    assert.strictEqual((await api4(o2 + "; " + j7, "GET", "/api/journal")).status, 401);
    assert.strictEqual((await api4(o2, "POST", "/api/journal/unlock", { pin: "2468" })).status, 403);
    assert.strictEqual((await api4(o2, "POST", "/api/journal/unlock", { pin: "5555" })).status, 200);
    assert.deepStrictEqual(Object.keys(await store.journalAll()), ["entry0001"]); // the entries are still there
    s4.close();
    // without JOURNAL_PIN the section stays shut
    const s5 = createServer(configFromEnv({ APP_PASSWORD: "pw-123" }), { store }); const b5 = await listen(s5);
    const o5 = cookieOf(await signIn(b5, "pw-123"));
    assert.deepStrictEqual(await (await fetch(b5 + "/api/journal/status", { headers: { cookie: o5 } })).json(), { owner: true, ready: false, unlocked: false });
    r = await fetch(b5 + "/api/journal/unlock", { method: "POST", headers: { cookie: o5, "content-type": "application/json" }, body: JSON.stringify({ pin: "" }) });
    assert.strictEqual(r.status, 503); assert.strictEqual((await r.json()).code, "not_set_up");
    s5.close();
  });
  await t("journal: changing the owner password shuts it", async () => {
    const store = DB.MemoryStore();
    const s = createServer(configFromEnv({ APP_PASSWORD: "pw-123", JOURNAL_PIN: "1983" }), { store }); const b = await listen(s);
    let owner = cookieOf(await signIn(b, "pw-123"));
    const call = (cookie, method, p, body) => fetch(b + p, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const r = await call(owner, "POST", "/api/journal/unlock", { pin: "1983" });
    const j = /glana_journal=([^;]*)/.exec(r.headers.get("set-cookie"))[0];
    assert.strictEqual((await call(owner + "; " + j, "GET", "/api/journal")).status, 200);
    const ch = await call(owner, "POST", "/api/password", { current: "pw-123", next: "a-new-long-password" });
    assert.strictEqual(ch.status, 200); owner = cookieOf(ch);
    assert.strictEqual((await call(owner + "; " + j, "GET", "/api/journal")).status, 401);
    s.close();
  });
  await t("journal: without a database → clear 503", async () => {
    const r1 = await fetch(base + "/api/journal/status", { headers: AUTH });
    assert.strictEqual(r1.status, 503); assert.strictEqual((await r1.json()).code, "no_database");
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glana-"));
  const file = path.join(tmp, "db.json");
  await dbSuite("file db", DB.FileStore(file));
  await t("file db survives a restart", async () => {
    const again = DB.FileStore(file);
    assert.deepStrictEqual((await again.all()).docs, { "team/a": { name: "A" }, "config/settings": { basePct: 80 } });
  });
  await t("file db keeps the password record, history and backups across restarts and restores", async () => {
    const a = DB.FileStore(file); await a.putAuth({ v: 1, hash: "h" }); await a.addLog({ n: 1 }); await a.addLog({ n: 2 });
    for (const i of [1, 2, 3]) await a.addBackup({ id: "b" + i, at: "2099-01-0" + i, reason: "weekly", docs: { "team/a": { name: "A" + i } } }, 2);
    await a.replaceAll({ "team/b": { name: "B" } });
    const again = DB.FileStore(file);
    assert.deepStrictEqual(await again.getAuth(), { v: 1, hash: "h" });
    assert.deepStrictEqual(await again.getLog(2), [{ n: 2 }, { n: 1 }]);
    assert.deepStrictEqual((await again.listBackups()).map((x) => x.id), ["b3", "b2"]);
    assert.deepStrictEqual((await again.getBackup("b3")).docs, { "team/a": { name: "A3" } });
    assert.strictEqual(await again.getBackup("../db"), null);
  });
  await t("file db keeps the journal in its own file, apart from the shared data", async () => {
    const a = DB.FileStore(file);
    await a.journalPut("e1", { id: "e1", text: "secret" }); await a.putJournalAuth({ hash: "h" });
    await a.addJournalBackup({ id: "jb1", at: "2099-01-01", reason: "manual", docs: { e1: { id: "e1" } } }, 10);
    await a.replaceAll({ "team/c": { name: "C" } });
    const again = DB.FileStore(file);
    assert.deepStrictEqual(await again.journalAll(), { e1: { id: "e1", text: "secret" } });
    assert.deepStrictEqual(await again.getJournalAuth(), { hash: "h" });
    assert.deepStrictEqual((await again.listJournalBackups()).map((x) => x.id), ["jb1"]);
    assert.ok(!fs.readFileSync(file, "utf8").includes("secret"));
    assert.ok(fs.existsSync(path.join(tmp, "journal.json")));
    assert.strictEqual((fs.statSync(path.join(tmp, "journal.json")).mode & 0o077), 0); // only this user can read it
    await again.journalReplace({ e2: { id: "e2" } }); await again.journalDel("e2");
    assert.deepStrictEqual(await DB.FileStore(file).journalAll(), {});
  });
  fs.rmSync(tmp, { recursive: true, force: true });

  // fake Upstash REST API (just the commands store.js uses)
  const hash = new Map(); const kv = new Map(); const list = []; let rev = 0; const seen = [];
  const run = (c) => {
    const [cmd, ...a] = c; seen.push(cmd);
    if (cmd === "LPUSH") { list.unshift(a[1]); return list.length; }
    if (cmd === "LTRIM") { list.length = Math.min(list.length, a[2] + 1); return "OK"; }
    if (cmd === "LRANGE") return list.slice(a[1], a[2] + 1);
    if (/:backup|:journal(backups|backupmeta)?$/.test(String(a[0]))) {
      const hh = kv.get(a[0]) || new Map(); kv.set(a[0], hh);
      if (cmd === "HSET") { for (let i = 1; i < a.length; i += 2) hh.set(a[i], a[i + 1]); return 1; }
      if (cmd === "DEL") { hh.clear(); return 1; }
      if (cmd === "HGET") return hh.has(a[1]) ? hh.get(a[1]) : null;
      if (cmd === "HGETALL") return [...hh].flat();
      if (cmd === "HDEL") { let n = 0; for (const f of a.slice(1)) n += hh.delete(f) ? 1 : 0; return n; }
    }
    if (cmd === "HGETALL") return [...hash].flat();
    if (cmd === "HGET") return hash.has(a[1]) ? hash.get(a[1]) : null;
    if (cmd === "HSET") { for (let i = 1; i < a.length; i += 2) hash.set(a[i], a[i + 1]); return 1; }
    if (cmd === "HDEL") return hash.delete(a[1]) ? 1 : 0;
    if (cmd === "DEL") { hash.clear(); return 1; }
    if (cmd === "INCR") return ++rev;
    if (cmd === "GET" && /:(journal)?auth$/.test(a[0])) return kv.has(a[0]) ? kv.get(a[0]) : null;
    if (cmd === "SET") { kv.set(a[0], a[1]); return "OK"; }
    if (cmd === "GET") return rev ? String(rev) : null;
    throw new Error("unknown " + cmd);
  };
  const upstash = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
      if (req.headers.authorization !== "Bearer up-token") { res.writeHead(401); return res.end(JSON.stringify({ error: "Unauthorized" })); }
      const body = JSON.parse(raw);
      const out = req.url === "/" ? { result: run(body) } : body.map((c) => ({ result: run(c) }));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out));
    });
  });
  const upUrl = await listen(upstash);
  await dbSuite("redis db", DB.storeFromEnv({ KV_REST_API_URL: upUrl, KV_REST_API_TOKEN: "up-token", VERCEL: "1" }, "/nowhere"));
  await t("redis db keeps the password record", async () => {
    const r = DB.RedisStore(upUrl, "up-token"); assert.strictEqual(await r.getAuth(), null);
    await r.putAuth({ v: 1, hash: "h" }); assert.deepStrictEqual(await r.getAuth(), { v: 1, hash: "h" });
    assert.ok(!(await r.all()).docs["auth"]);
  });
  await t("redis db keeps history and backups (in pieces)", async () => {
    const r = DB.RedisStore(upUrl, "up-token");
    await r.addLog({ n: 1 }); await r.addLog({ n: 2 }); assert.deepStrictEqual(await r.getLog(1), [{ n: 2 }]);
    const big = { "team/a": { name: "x".repeat(800000) } };
    for (const i of [1, 2, 3]) await r.addBackup({ id: "b" + i, at: "2099-01-0" + i, reason: "weekly", docs: i === 3 ? big : { "team/a": { name: "A" + i } } }, 2);
    const l = await r.listBackups(); assert.deepStrictEqual(l.map((x) => [x.id, x.parts]), [["b3", 3], ["b2", 1]]);
    assert.deepStrictEqual((await r.getBackup("b3")).docs, big); assert.strictEqual(await r.getBackup("b1"), null);
    assert.deepStrictEqual([...kv.get("glanapay:backups").keys()].sort(), ["b2:0", "b3:0", "b3:1", "b3:2"]);
  });
  await t("redis db keeps the journal under its own keys (in pieces on restore)", async () => {
    const r = DB.RedisStore(upUrl, "up-token");
    await r.journalPut("e1", { id: "e1", text: "secret" });
    assert.deepStrictEqual(await r.journalAll(), { e1: { id: "e1", text: "secret" } });
    assert.ok(!JSON.stringify((await r.all()).docs).includes("secret"));
    await r.putJournalAuth({ hash: "h" }); assert.deepStrictEqual(await r.getJournalAuth(), { hash: "h" });
    const many = {}; for (let i = 0; i < 300; i++) many["e" + i] = { id: "e" + i, text: "y".repeat(2000) };
    await r.journalReplace(many);
    assert.strictEqual(Object.keys(await r.journalAll()).length, 300);
    await r.journalDel("e0"); assert.strictEqual(Object.keys(await r.journalAll()).length, 299);
    await r.addJournalBackup({ id: "jb1", at: "2099-01-01", reason: "manual", docs: many }, 10);
    assert.strictEqual(Object.keys((await r.getJournalBackup("jb1")).docs).length, 300);
    assert.deepStrictEqual((await r.listBackups()).map((x) => x.id), ["b3", "b2"]); // the shared backups are separate
    await r.journalReplace({}); assert.deepStrictEqual(await r.journalAll(), {});
  });
  await t("redis db uses transactions for writes", () => assert.ok(seen.includes("INCR") && seen.includes("HGETALL")));
  await t("redis db: wrong token → clear error", async () => {
    const bad = DB.RedisStore(upUrl, "nope");
    await assert.rejects(bad.all(), (e) => e.code === "unavailable");
  });
  upstash.close();
  await t("database found under any Vercel prefix", () => {
    assert.strictEqual(DB.storeFromEnv({ VERCEL: "1", STORAGE_REST_API_URL: "https://x", STORAGE_REST_API_TOKEN: "t", STORAGE_REST_API_READ_ONLY_TOKEN: "r" }, "/x").kind, "redis");
    assert.strictEqual(DB.storeFromEnv({ VERCEL: "1", STORAGE_REST_API_URL: "https://x" }, "/x"), null);
  });
  await t("Vercel without a database → none (not the read-only disk)", () => assert.strictEqual(DB.storeFromEnv({ VERCEL: "1" }, "/x"), null));
  await t("no database → clear 503", async () => {
    const r = await fetch(base + "/api/db", { headers: AUTH });
    assert.strictEqual(r.status, 503); assert.strictEqual((await r.json()).code, "no_database");
  });

  srv.close(); srvBad.close(); srvNone.close(); jira.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
