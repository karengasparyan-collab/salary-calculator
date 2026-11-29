# Glana Pay Calculator

Monthly pay for Glana employees: **base (80% of current salary) + performance bonus (0–60% of base) + optional extra**,
calculated from three inputs: Jira tasks, office hours, and logged misconduct.

```
Bonus = BasePaid × Bonus% × AttendanceGate × (1 − EthicsDeduction)
Total = BasePaid + Bonus + Extra
```

The full rules are in [`docs/SPEC.md`](docs/SPEC.md). If the spec and `engine.js` ever disagree, `engine.js` wins.

## Files

| File | What it is |
|---|---|
| `index.html` | The page: layout and styles (sidebar navigation, top bar with the pay month, payslip side panel; icon rail on tablets, bottom bar on phones). |
| `engine.js` | All the pay math. Pure functions, no DOM. Runs in the browser, the server and the tests. |
| `app.js` | The app: tabs, payslip, Jira pull and CSV import, hours import, incidents, team, analytics, history, settings, storage. |
| `login.html` | The sign-in page (same colors and fonts as the app). |
| `server.js` | Small Node server: serves the site behind a sign-in page (separate logins and permissions), reads Jira with an API token, stores the shared data, keeps the change history and backups. No packages needed. |
| `store.js` | Shared data storage: a file on this computer, or Upstash Redis on Vercel. |
| `api/index.js`, `vercel.json` | Runs the same server on Vercel. |
| `test_engine.js` | 56 unit tests of the engine with hand-checked values. |
| `tests/server.test.js` | Server tests: Jira paging, query checks, sign-in and cookie, which files are served, shared data (file, Redis). |
| `tests/e2e.js` | Browser test of the full month flow, including Pull from Jira (820,800 AMD worked example). |
| `tests/e2e_features.js`, `tests/seed.js` | Browser test of people and permissions, analytics, history, salary history, taxes, the payday reminder and backups, on ten months of made-up data. |
| `tests/e2e_journal.js` | Browser test of the private **Karen** section: PIN, writing, day/week/month, calendar, search, backups, locking, phone layout. |

## Put it online with Vercel (one time, about 10 minutes)

1. **Create the project.** On vercel.com: *Add New → Project → Import* `salary-calculator`.
   Framework preset: *Other*. Leave everything else as it is and press *Deploy*.
2. **Add the shared database.** In the project: *Storage → Create Database → Upstash for Redis* (free plan),
   and connect it to this project. Vercel adds its connection settings for you.
3. **Add the secrets.** *Settings → Environment Variables*, add these:

   | Name | Value |
   |---|---|
   | `APP_PASSWORD` | a long password for the site (share it only with the founders) |
   | `JIRA_EMAIL` | the Atlassian account e-mail that owns the API token |
   | `JIRA_API_TOKEN` | the token from https://id.atlassian.com/manage-profile/security/api-tokens |
   | `JOURNAL_PIN` | the PIN of Karen's private section (see below). Without it that section stays shut. |

4. **Redeploy.** *Deployments → … → Redeploy*, so the new settings are picked up.
5. **Open the site.** Type your `APP_PASSWORD` on the sign-in page (you stay signed in for 7 days). Settings → Backup lets you load data you already have.

Every change pushed to `main` is published automatically. Other branches get their own preview link.

## Use your own domain (bought from internet.am)

The code needs no change for this: it works on any address. Two places to set up, Vercel and internet.am.
Below, `example.am` stands for your domain.

1. **Tell Vercel about the domain.** In the project: *Settings → Domains → Add*, type `example.am`, and accept
   the suggestion to also add `www.example.am` (one of them redirects to the other).
   Vercel then lists the DNS records it wants. **Copy the values from that screen**; they are the right ones for
   your project. They usually look like this:

   | Type | Name (host) | Value |
   |---|---|---|
   | `A` | `@` (empty, the domain itself) | `76.76.21.21` (or the IP Vercel shows) |
   | `CNAME` | `www` | `cname.vercel-dns.com` (or the `…vercel-dns…com` value Vercel shows) |

2. **Add the records at internet.am.** Sign in to your account on internet.am, open the domain, and find its
   DNS management (DNS records / zone editor). Add the two records above exactly as Vercel shows them,
   and delete any old `A` record for `@` or `CNAME` for `www` that points somewhere else (a parking page).
   - If the domain's DNS is not hosted at internet.am (no records page), use the other way instead:
     change the domain's **name servers** to `ns1.vercel-dns.com` and `ns2.vercel-dns.com`, and Vercel
     creates the records itself.

3. **Wait.** Usually minutes, sometimes a few hours. The Domains page turns to *Valid Configuration*, and
   Vercel issues the HTTPS certificate on its own. Then open `https://example.am`; it asks for the same
   password as before.

If it still says *Invalid Configuration* after a few hours, check the records from any computer:

```bash
nslookup example.am
```

```bash
nslookup www.example.am
```

The first must answer with Vercel's IP, the second with the Vercel `CNAME`. Anything else means an old record
is still there, or the name servers are not the ones you edited.

## Connecting Jira

The calculator reads Jira in one of two ways. It never changes anything in Jira.

| Where the page runs | How it reads Jira |
|---|---|
| Inside Claude (the artifact) | Your Atlassian connector. Nothing to set up. |
| As a website (Vercel or `npm start`) | The server, with a Jira API token. The token stays on the server; the browser never sees it. |

On your own computer:

1. Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens with an account that can see
   the GOD, PRJ and AWE projects.
2. Copy `.env.example` to `.env` and fill in `JIRA_EMAIL`, `JIRA_API_TOKEN` and `APP_PASSWORD`.
3. Start it:

   ```bash
   npm start
   ```

4. Open http://localhost:8080, sign in (user `glana`, your `APP_PASSWORD`), go to **Jira tasks → Pull from Jira**.

How a pull works: one request per month of the 3-month window (the pay month and the two before it). The server builds
the JQL itself (`project in (GOD, PRJ, AWE) AND issuetype in ("Task", "Subtask", "Bug") AND resolved >= … AND resolved < …`),
follows Jira's `nextPageToken` until the last page, and returns only the fields the calculator uses (no e-mails).
If a page comes back full with no next-page marker, the date range is split and asked again.
The per-month counts are shown after every pull so a missing month is easy to spot.

The Jira CSV export (*Export → Export CSV (all fields)*) still works as a fallback on the same tab.

## Where the data is saved

- **Inside Claude:** the shared artifact database.
- **On Vercel:** the Upstash Redis database. Everyone with the password sees the same data, and changes show up
  on the other founder's screen within a few seconds.
- **`npm start` on your computer:** the file `data/db.json` (never committed).
- **Opened as a plain file:** this browser only.
- **Settings → Backup** downloads everything as one file, and restores it. **Try sample data** never touches saved data.

## More than the monthly calculation

- **Analytics** (left menu, under Insights): payroll by month, each person's bonus %, score, pay and attendance over
  time, on-time delivery, first-time acceptance, incidents, a leaderboard, highlights in plain words, a score map and
  a per-employee summary for the last 12 months or a calendar year (with CSV export). Hover or tap a chart for the
  exact numbers. Every month is recalculated with today's settings.
- **Salary history** (Team → Edit): when you change a salary you choose the month it counts from. Earlier months keep
  the earlier salary, so past payslips and analytics don't change after a raise.
- **Taxes on payslips** (Settings, off by default): shows income tax, funded pension and stamp duty withheld and the
  net pay in hand, on the payslip, the payroll table and the CSV. Pay itself is not changed. The rates are the
  Armenian ones in `engine.js` (`DEFAULT_SETTINGS.tax`); check them with your accountant.
- **Payslips as PDF:** the *PDF* button on a payslip, or *Payslips (PDF)* on the Payroll page for everyone at once,
  opens the browser's print window; choose "Save as PDF".
- **Payday reminder** (Settings): in the days before payday a banner says what the month about to be paid still
  needs (Jira tasks, hours, saved results).

## Karen: the private section

**Karen** (left menu, under *Private*) is the owner's journal: what you did, day by day, work and personal.

- **Writing:** type what you did and press *Add* (or Ctrl + Enter). The time is filled in for you; pick another day
  or time if it was earlier. Tags: *Work*, *Personal*, or type your own in "+ tag".
- **Looking back:** *Day*, *Week* and *Month* views with arrows, a calendar that is darker on days you wrote more
  (click a day to open it), how many entries this week and month, how many days in a row, tag counts (click one to
  see only those), and a search over everything.
- **Backup (only you):** *Download* (a file you can restore), *As text* (easy to read), *Restore* from a file. The
  server also keeps its own copies of the journal: once a week, before every restore, and on *Back up now*; the last
  10. The shared backups in Settings never contain the journal.

Who can open it:

- Everyone who is signed in sees *Karen* in the menu, and it asks for the PIN.
- **Only the owner's login** (the one that signs in with `APP_PASSWORD`) gets past it, and only with the PIN.
  A co-founder with their own login is refused even with the right PIN, admins included. So give the co-founders
  their own logins (Settings → People) and keep the owner password to yourself.
- The PIN is `JOURNAL_PIN` in Vercel. You can change it inside the section (*PIN*). Forgot it? Change `JOURNAL_PIN`
  in Vercel and redeploy: that PIN works again, and the entries stay.

How it is protected (on the server, not only in the page):

- Without the PIN the server sends no entries at all. After the PIN, a second cookie opens the section for
  **30 minutes**, renewed while you use it, and forgotten when the browser closes. It is `HttpOnly`,
  `SameSite=Strict`, sent only to `/api/journal`, and signed with a key made from the PIN and the owner password:
  changing either one locks every open browser. *Lock* closes it at once and clears the entries from the page.
- **5 wrong PINs lock the section for an hour**, even with the right PIN. The count is kept in the database, so a
  restart doesn't reset it. After you open it, the page tells you how many wrong tries there were since last time.
- Entries are kept under their own database keys: not in the shared data (`/api/db`), not in the shared backups,
  untouched by "Restore from backup", and never written to the change history. The PIN set inside the section is
  stored only as a salted scrypt hash. Nothing from the journal is saved in the browser.
- On your own computer (`npm start`) the journal is `data/journal.json`, readable only by your user.

## Security

- Salaries are confidential. Without `APP_PASSWORD` the server only listens on this computer (127.0.0.1) and refuses
  to start on a public address. On Vercel the site stays locked (a plain "set APP_PASSWORD" message) until it is set.
- **Sign-in page.** With `APP_PASSWORD` set, the site shows its own sign-in page at `/login` (no browser popup). Until
  you sign in, every page sends you to `/login` and every `/api/…` request answers `401` with JSON; `index.html`,
  `app.js` and `engine.js` are not sent. Only the password is asked (`APP_USER` is no longer needed).
- **Staying signed in.** A correct password sets a cookie that lasts 7 days. It is `HttpOnly` (page scripts can't read
  it), `SameSite=Lax`, and `Secure` on Vercel and anywhere behind HTTPS (only plain `http://` on your own computer
  leaves `Secure` out, or the browser would never send it back). The server keeps no list of sessions: the cookie is
  an expiry time signed with HMAC-SHA256, using a key made from `APP_PASSWORD`. It can't be forged or extended, and it
  never contains the password.
- **People (separate logins).** Settings → People, for admins. Add a person with a name, a login and a password
  (you type the password and tell it to them). For each person choose: *View only*, *View and edit*, or *Admin*, and
  which pages they see (Payroll, Jira tasks, Hours, Incidents, Team, Analytics). **Lock** signs a person out at once
  and stops them signing in until you unlock them; **Remove** deletes the account. The server enforces all of it:
  a view-only account's changes are refused, only admins reach Settings, People, History and backups, and a person
  without the Payroll or Analytics page is never sent salaries or pay (the server strips them before answering).
  The **owner** is the account that signs in with `APP_PASSWORD` (login `glana`, or the login left empty). It can do
  everything and can't be locked or removed. Passwords are stored only as salted scrypt hashes.
- **Change history.** The History page (admins) lists who changed what, newest first: salaries, hours, incidents,
  extras, settings, Jira pulls, saved results, accounts, sign-ins, restores. The last 2,000 entries are kept beside
  the data, so restoring a backup doesn't erase them. Passwords never appear in it.
- **Automatic backups.** The server keeps its own copies: one before the first change of each week, one before every
  restore, and one whenever an admin presses *Back up now* (Settings → Backup). The last 10 are kept and can be
  downloaded or restored there.
- **Changing the password:** Settings → Password (needs the shared database). Everyone changes their own; an
  admin can also set a new one for someone in People. Type the current password and the new one twice. The new one is stored only as a salted scrypt hash, in its own database key: it is not part of the
  shared documents, not in backups, and "Restore from backup" doesn't touch it. That person's other browsers are
  signed out at once (on Vercel, other running copies of the server notice within 5 seconds); the browser that made
  the change stays in. Other people's sign-ins are not affected.
  Wrong "current password" tries count toward the same 10-tries lock as the sign-in page.
- **Forgot the password set in Settings?** Change `APP_PASSWORD` in Vercel and redeploy. The stored password is tied
  to the `APP_PASSWORD` it replaced, so a new `APP_PASSWORD` makes it stop working and the new one works again.
- **Signing everyone out:** change the password in Settings, or change `APP_PASSWORD` in Vercel and redeploy. Every
  old cookie stops working at once.
  `SESSION_SECRET` is optional: if you set it, it is mixed into the signing key too (changing it also signs everyone
  out, without changing the password). You don't need to add it.
- **Log out** is the button at the right end of the top bar. It removes the cookie from that browser.
- **Wrong passwords:** 10 wrong tries from one address lock sign-in for that address for 15 minutes (people already
  signed in keep working). The password is compared in constant time. On Vercel the count is kept in the running
  server's memory, so it can restart when Vercel starts a fresh copy of the server; use a long password.
- Put the site behind HTTPS when it is online (Vercel, Render, Railway, Fly.io and similar do this for you).
- After sign-in the server only serves `index.html`, `app.js` and `engine.js`, never `.env` or the server code.

## Tests

```bash
npm test
```

```bash
npm run test:e2e
```

The browser test needs Playwright with Chromium. Screenshots are written to `tests/screenshots/`.
