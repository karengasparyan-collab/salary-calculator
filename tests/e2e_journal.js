/* Browser check of the owner's private section ("Karen"): the PIN screen, writing, the day / week / month views,
 * the calendar, search, tags, editing, backups, the PIN change, locking, a co-founder being kept out, and the phone
 * layout. Usage: node tests/e2e_journal.js   (SHOTS=<folder> also saves screenshots there) */
const assert = require("assert");
const path = require("path");
const { chromium } = require("playwright");
const { createServer, configFromEnv } = require("../server.js");
const { MemoryStore } = require("../store.js");

let pass = 0, fail = 0;
async function step(name, fn) { try { await fn(); pass++; console.log("ok   " + name); } catch (e) { fail++; console.log("FAIL " + name + "\n      " + String(e.message).split("\n").slice(0, process.env.VERBOSE ? 14 : 1).join("\n      ")); } }
const SHOTS = process.env.SHOTS || "";

(async () => {
  const store = MemoryStore({ "team/a": { name: "Ani", salary: 900000, jiraName: "Ani" } });
  // A few weeks written before today (fixed clock: Saturday 28 November 2026, 18:40)
  const NOW = new Date(2026, 10, 28, 18, 40);
  const iso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const texts = [["09:30", "Payroll review with the accountant", ["work"]], ["13:00", "Lunch with Aram, talked about hiring a designer", ["work", "meetings"]], ["19:30", "Gym, 40 minutes", ["personal"]], ["11:00", "Fixed the hours import for November", ["work"]], ["21:00", "Read two chapters", ["personal"]]];
  let n = 0;
  for (let back = 1; back <= 26; back++) {
    if (back % 4 === 0) continue;
    const d = new Date(NOW); d.setDate(d.getDate() - back);
    for (let j = 0; j < 1 + (back % 3); j++) {
      const [time, text, tags] = texts[(back + j) % texts.length];
      await store.journalPut("seed" + String(++n).padStart(4, "0"), { id: "seed" + String(n).padStart(4, "0"), day: iso(d), time, text, tags, createdAt: d.toISOString(), updatedAt: d.toISOString() });
    }
  }
  const srv = createServer(configFromEnv({ APP_PASSWORD: "pw-123456", JOURNAL_PIN: "1983" }), { store });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const browser = await chromium.launch();
  const errs = [];
  const open = async (opts, login, pw) => {
    const ctx = await browser.newContext(Object.assign({ acceptDownloads: true }, opts));
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/status of 40[13]/.test(m.text())) errs.push("console: " + m.text()); });
    await page.clock.setFixedTime(NOW);
    await page.goto(base + "/login"); if (login) await page.fill("#username", login); await page.fill("#password", pw); await page.click("#signIn"); await page.waitForURL(base + "/");
    await page.waitForFunction(() => window.__glana && window.__glana.S.mode === "server");
    return page;
  };
  const tab = async (page, t) => { await page.evaluate((k) => document.querySelector(`nav.tabs [data-tab="${k}"]`).click(), t); await page.waitForTimeout(250); };
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + ".png"), fullPage: true }); };
  const toastIs = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById("toast").textContent), re.source);
  const page = await open({ viewport: { width: 1440, height: 900 } }, "", "pw-123456");

  await step("the Karen section is in the sidebar, under Private", async () => {
    assert.strictEqual(await page.$$eval("nav.tabs button", (x) => x.map((e) => e.dataset.tab).join(",")), "payroll,tasks,hours,incidents,analytics,team,settings,history,karen");
    assert.match(await page.innerText("nav.tabs"), /Private\s*Karen/i);
  });
  await step("opening it asks for the PIN; nothing of the journal is in the page yet", async () => {
    await tab(page, "karen");
    await page.waitForSelector(".kx-pin input");
    assert.match(await page.innerText("#view"), /Private section\. Enter the PIN/);
    assert.ok(!(await page.content()).includes("accountant"));
    assert.strictEqual(await page.isVisible(".top .month"), false); // the pay month means nothing here
    assert.strictEqual(await page.title(), "Karen · Glana Pay");
    await shot(page, "1-lock");
  });
  await step("a wrong PIN says how many tries are left", async () => {
    await page.fill(".kx-pin input", "0000"); await page.press(".kx-pin input", "Enter");
    await page.waitForFunction(() => /Wrong PIN\. 4 tries left/.test(document.querySelector(".kx-msg").textContent));
  });
  await step("the right PIN opens it, and says a wrong try happened", async () => {
    await page.fill(".kx-pin input", "1983"); await page.press(".kx-pin input", "Enter");
    await page.waitForSelector(".kx-add");
    assert.match(await page.innerText("#view"), /1 wrong PIN try since you last opened/);
    await page.click('[data-action="k-notice-ok"]');
    assert.strictEqual(await page.locator(".banner").count(), 0);
  });
  await step("today is empty; writing an entry with Ctrl+Enter adds it with the current time and the Work tag", async () => {
    assert.match(await page.innerText(".kx-empty"), /Nothing written today yet/);
    await page.fill(".kx-add textarea", "Planned the private journal\nwith tags and a calendar");
    await page.press(".kx-add textarea", "Control+Enter");
    await toastIs(page, /^Added$/);
    const li = page.locator(".kx-day .kx-e").first();
    assert.strictEqual(await li.locator("time").innerText(), "18:40");
    assert.strictEqual(await li.locator(".kx-text").innerText(), "Planned the private journal\nwith tags and a calendar");
    assert.strictEqual(await li.locator(".chip").innerText(), "Work");
    assert.strictEqual(await page.inputValue(".kx-add textarea"), "");
    assert.strictEqual(await page.evaluate(() => document.activeElement.matches(".kx-add textarea")), true);
  });
  await step("a new tag, Personal instead of Work, and another day and time", async () => {
    await page.fill(".kx-add textarea", "Dinner with family");
    await page.click('.kx-add [data-tag="work"]'); await page.click('.kx-add [data-tag="personal"]');
    await page.fill(".kx-newtag", "Family"); await page.press(".kx-newtag", "Enter");
    assert.strictEqual(await page.getAttribute('.kx-add [data-tag="family"]', "aria-pressed"), "true");
    assert.strictEqual(await page.inputValue(".kx-add textarea"), "Dinner with family"); // the half-written text survives the redraw
    await page.fill('.kx-add input[name="day"]', "2026-11-27"); await page.fill('.kx-add input[name="time"]', "20:15");
    await page.click('.kx-add button[type="submit"]');
    await page.waitForFunction(() => document.querySelector(".kx-period").textContent === "Friday 27 November 2026"); // shown on its day
    const texts = await page.$$eval(".kx-e .kx-text", (x) => x.map((e) => e.textContent));
    assert.strictEqual(texts[texts.length - 1], "Dinner with family"); // morning to evening
    assert.match(await page.innerText(".kx-e:last-child .chips"), /Personal\s*Family/);
  });
  await step("week and month views, previous and next, back to today", async () => {
    await page.click('[data-action="k-view"][data-v="week"]');
    assert.strictEqual(await page.innerText(".kx-period"), "23 Nov – 29 Nov 2026");
    assert.strictEqual(await page.locator(".kx-day").count(), 5); // Mon..Sat, minus the Tuesday without entries
    await page.click('[data-action="k-prev"]');
    assert.strictEqual(await page.innerText(".kx-period"), "16 Nov – 22 Nov 2026");
    await page.click('[data-action="k-view"][data-v="month"]');
    assert.strictEqual(await page.innerText(".kx-period"), "November 2026");
    const days = await page.locator(".kx-day").count(); assert.ok(days >= 20, String(days));
    await page.click('[data-action="k-today"]');
    assert.strictEqual(await page.innerText(".kx-period"), "Saturday 28 November 2026");
    await shot(page, "2-today");
  });
  await step("the calendar shades days by how much was written; clicking a day opens it", async () => {
    assert.strictEqual(await page.innerText(".kx-calh b"), "November 2026");
    assert.strictEqual(await page.getAttribute('.kx-cal [data-day="2026-11-24"]', "data-lv"), "0");
    assert.notStrictEqual(await page.getAttribute('.kx-cal [data-day="2026-11-26"]', "data-lv"), "0");
    assert.match(await page.getAttribute(".kx-cal .today", "data-day"), /2026-11-28/);
    await page.click('.kx-cal [data-day="2026-11-21"]');
    assert.strictEqual(await page.innerText(".kx-period"), "Saturday 21 November 2026");
    await page.click('[data-action="k-cal"][data-dir="-1"]');
    assert.strictEqual(await page.innerText(".kx-calh b"), "October 2026");
    assert.strictEqual(await page.innerText(".kx-period"), "October 2026");
  });
  await step("overall numbers and tag counts; a tag filters the list", async () => {
    await page.click('[data-action="k-today"]'); await page.click('[data-action="k-view"][data-v="month"]');
    const all = await page.evaluate(() => window.__glana.S.k.entries.length);
    assert.match(await page.innerText(".kx-stats"), new RegExp(`${all}\\s*in all`));
    assert.match(await page.innerText(".kx-stats"), /4\s*days in a row/); // the 28th back to the 25th; the 24th is empty
    await page.click('.kx-tagsum [data-tag="personal"]');
    const tags = await page.$$eval(".kx-e .chips", (x) => x.map((e) => e.textContent));
    assert.ok(tags.length && tags.every((t) => /Personal/.test(t)));
    await page.click('[data-action="k-filter"][data-tag=""]');
  });
  await step("search finds entries across every month and keeps the cursor in the box", async () => {
    await page.click(".kx-q"); await page.keyboard.type("accountant");
    assert.strictEqual(await page.evaluate(() => document.activeElement.classList.contains("kx-q")), true);
    assert.match(await page.innerText(".kx-period"), /^Search: \d+ entries$/);
    const t = await page.$$eval(".kx-e .kx-text", (x) => x.map((e) => e.textContent));
    assert.ok(t.length > 2 && t.every((x) => /accountant/i.test(x)));
    await page.fill(".kx-q", ""); await page.dispatchEvent(".kx-q", "input");
  });
  await step("edit and delete an entry", async () => {
    await page.click('[data-action="k-today"]');
    await page.hover(".kx-e"); await page.click('.kx-e [data-action="k-edit"]');
    await page.fill(".kx-editform textarea", "Planned the private journal (edited)");
    await page.fill('.kx-editform input[name="tags"]', "work, ideas");
    await page.click('.kx-editform button[type="submit"]');
    await toastIs(page, /^Saved$/);
    assert.strictEqual(await page.innerText(".kx-e .kx-text"), "Planned the private journal (edited)");
    assert.match(await page.innerText(".kx-e .chips"), /Work\s*Ideas/);
    page.once("dialog", (d) => d.accept());
    await page.hover(".kx-e"); await page.click('.kx-e [data-action="k-del"]');
    await toastIs(page, /Entry deleted/);
    assert.match(await page.innerText(".kx-empty"), /Nothing written today yet/);
  });
  await step("backups: download the journal (JSON and text), back up now, the list is only here", async () => {
    let [dl] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="k-dl"]')]);
    assert.strictEqual(dl.suggestedFilename(), "Karen journal 2026-11-28.json");
    const data = JSON.parse(require("fs").readFileSync(await dl.path(), "utf8"));
    assert.strictEqual(data.app, "glana-journal"); assert.ok(data.entries.length > 30);
    [dl] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="k-dl-txt"]')]);
    const txt = require("fs").readFileSync(await dl.path(), "utf8");
    assert.match(txt, /^Friday 27 November 2026\n {2}13:00 {2}Lunch with Aram[^\n]*\n[^\n]*\n {2}20:15 {2}Dinner with family {2}\[Personal, Family\]\n\nThursday 26/);
    await page.click('[data-action="k-bk-now"]'); await toastIs(page, /Backup made/);
    assert.ok((await page.locator(".kx-bk li").count()) >= 1);
    // the shared backups in Settings don't contain it
    const shared = await page.evaluate(async () => { const r = await fetch("api/backups", { method: "POST" }); const l = (await r.json()).backups; return (await fetch("api/backups/get?id=" + l[0].id)).text(); });
    assert.ok(!/accountant|Dinner with family/.test(shared));
    await shot(page, "3-month");
  });
  await step("restore a backup file (a copy is kept first)", async () => {
    const file = { name: "j.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "glana-journal", version: 1, entries: [{ id: "back0001", day: "2026-11-28", time: "08:00", text: "From the file", tags: ["work"] }] })) };
    page.once("dialog", (d) => d.accept());
    await page.setInputFiles('input[data-file="journal"]', file);
    await toastIs(page, /Journal restored: 1 entry/);
    assert.strictEqual(await page.innerText(".kx-e .kx-text"), "From the file");
    await page.waitForFunction(() => /Before a restore/.test((document.querySelector(".kx-bk") || {}).textContent || ""));
    page.once("dialog", (d) => d.accept());
    await page.click('.kx-bk li:has-text("Before a restore") [data-action="k-bk-restore"]');
    await toastIs(page, /Journal restored: \d\d+ entries/);
  });
  await step("lock: the entries leave the page", async () => {
    await page.click('[data-action="k-lock"]');
    await page.waitForSelector(".kx-pin input");
    assert.strictEqual(await page.evaluate(() => window.__glana.S.k.entries), null);
    assert.ok(!(await page.content()).includes("accountant"));
  });
  await step("change the PIN: the old one stops working", async () => {
    await page.fill(".kx-pin input", "1983"); await page.press(".kx-pin input", "Enter"); await page.waitForSelector(".kx-pinform");
    await page.fill('.kx-pinform [name="current"]', "1983"); await page.fill('.kx-pinform [name="next"]', "2468"); await page.fill('.kx-pinform [name="again"]', "2468");
    await page.click('.kx-pinform button'); await toastIs(page, /PIN changed/);
    await page.click('[data-action="k-lock"]'); await page.waitForSelector(".kx-pin input");
    await page.fill(".kx-pin input", "1983"); await page.press(".kx-pin input", "Enter");
    await page.waitForFunction(() => /Wrong PIN/.test(document.querySelector(".kx-msg").textContent));
    await page.fill(".kx-pin input", "2468"); await page.press(".kx-pin input", "Enter"); await page.waitForSelector(".kx-add");
  });
  await step("30 minutes without use: it locks by itself", async () => {
    await page.clock.setFixedTime(new Date(NOW.getTime() + 31 * 60000));
    await page.waitForSelector(".kx-pin input", { timeout: 15000 });
    assert.match(await page.innerText(".kx-msg"), /Locked after 30 minutes/);
  });
  await step("a reload in the same browser opens straight away while it is still open", async () => {
    await page.clock.setFixedTime(NOW);
    await page.fill(".kx-pin input", "2468"); await page.press(".kx-pin input", "Enter"); await page.waitForSelector(".kx-add");
    await page.reload(); await page.waitForFunction(() => window.__glana && window.__glana.S.mode === "server");
    await page.waitForSelector(".kx-add");
  });
  await step("a co-founder with their own admin login sees the PIN screen, and the right PIN is refused", async () => {
    const r = await page.evaluate(async () => (await fetch("api/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "create", login: "aram", name: "Aram", password: "aram-password", admin: true }) })).status);
    assert.strictEqual(r, 200);
    const aram = await open({ viewport: { width: 1440, height: 900 } }, "aram", "aram-password");
    await tab(aram, "karen"); await aram.waitForSelector(".kx-pin input");
    await aram.fill(".kx-pin input", "2468"); await aram.press(".kx-pin input", "Enter");
    await aram.waitForFunction(() => /only with Karen's own login/.test(document.querySelector(".kx-msg").textContent));
    assert.ok(!(await aram.content()).includes("accountant"));
    // and the history admins read says nothing about it
    await tab(aram, "history"); await aram.waitForSelector("ol.hist");
    assert.ok(!/journal|accountant|Karen/i.test(await aram.innerText("#view")));
    await aram.context().close();
  });
  await step("same browser, two tabs: logging out in one and in as someone else wipes the open journal in the other", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const A = await ctx.newPage(); A.on("pageerror", (e) => errs.push("pageerror: " + e.message)); await A.clock.setFixedTime(NOW);
    await A.goto(base + "/login"); await A.fill("#password", "pw-123456"); await A.click("#signIn"); await A.waitForURL(base + "/");
    await A.waitForFunction(() => window.__glana && window.__glana.S.mode === "server");
    await tab(A, "karen"); await A.waitForSelector(".kx-pin input"); await A.fill(".kx-pin input", "2468"); await A.press(".kx-pin input", "Enter"); await A.waitForSelector(".kx-add");
    await A.click('[data-action="k-view"][data-v="month"]');
    assert.ok((await A.content()).includes("accountant"));
    const B = await ctx.newPage(); await B.clock.setFixedTime(NOW); await B.goto(base + "/"); await B.waitForFunction(() => window.__glana && window.__glana.S.mode === "server");
    await B.click("#logoutForm button"); await B.waitForURL(base + "/login");
    await A.waitForURL(base + "/login"); // the other tab followed at once
    assert.ok(!(await A.content()).includes("accountant"));
    await B.fill("#username", "aram"); await B.fill("#password", "aram-password"); await B.click("#signIn"); await B.waitForURL(base + "/");
    await B.waitForFunction(() => window.__glana && window.__glana.S.mode === "server");
    await tab(B, "karen"); await B.waitForSelector(".kx-pin input");
    assert.ok(!(await B.content()).includes("accountant"));
    // and with the page left open without any "storage" message (another browser profile, a missed event): the server
    // check on focus catches it
    const C = await ctx.newPage(); await C.goto(base + "/"); await C.waitForFunction(() => window.__glana && window.__glana.S.me && window.__glana.S.me.login === "aram");
    await C.evaluate(() => { window.__glana.S.me = Object.assign({}, window.__glana.S.me, { id: "owner", owner: true }); }); // pretend this tab still thinks it is the owner
    await C.evaluate(() => window.dispatchEvent(new Event("focus")));
    await C.waitForFunction(() => window.__glana && window.__glana.S.me && window.__glana.S.me.id !== "owner"); // reloaded as who it really is
    await ctx.close();
  });
  await step("phone, dark: fits the screen (no sideways scroll), the PIN screen too", async () => {
    const ph = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" }, "", "pw-123456");
    await tab(ph, "karen"); await ph.waitForSelector(".kx-pin input");
    await shot(ph, "4-phone-lock");
    await ph.fill(".kx-pin input", "2468"); await ph.press(".kx-pin input", "Enter"); await ph.waitForSelector(".kx-add");
    await ph.click('[data-action="k-view"][data-v="week"]');
    assert.ok(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "scrolls sideways");
    assert.strictEqual(await ph.isVisible('.kx-e [data-action="k-edit"]'), true); // no hover on phones: the buttons show
    await shot(ph, "5-phone-week");
    await ph.context().close();
  });
  await step("laptop, dark", async () => {
    const d = await open({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" }, "", "pw-123456");
    await tab(d, "karen"); await d.waitForSelector(".kx-pin input");
    await d.fill(".kx-pin input", "2468"); await d.press(".kx-pin input", "Enter"); await d.waitForSelector(".kx-add");
    await d.click('[data-action="k-view"][data-v="week"]');
    assert.ok(await d.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "scrolls sideways");
    await shot(d, "6-laptop-dark");
    await d.context().close();
  });
  await step("no errors in the browser console", async () => { assert.deepStrictEqual(errs, []); });

  await browser.close(); srv.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
