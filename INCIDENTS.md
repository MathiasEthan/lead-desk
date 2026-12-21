# Incidents

## 1. "Leads that come in late at night are missing from the next morning's summary."

The issue was found when exploring the summary/digest code. AWS Lambda runs in UTC even in `ap-south-1`, so `digestWindow` parsing `start` (`${ymd}T00:00:00`) without a timezone offset caused `start` to resolve to `00:00 UTC` (`05:30 IST`), silently dropping leads created between `00:00` and `05:29 IST` (late night / post-midnight). After initially experimenting with removing offsets (`47d781b`), the final fix explicitly anchors the entire digest window (`ymd`, `start`, and `end`) to IST (`+05:30`) regardless of the server's local timezone.

**Fix summary (`47d781b`, updated):**
- In `server/lib/digest.js` (`digestWindow`), restored `IST_OFFSET_MS` when computing `ymd` ("yesterday" in IST) and used explicit `+05:30` offsets on both `start` (`${ymd}T00:00:00.000+05:30`) and `end` (`${ymd}T23:59:59.999+05:30`).
- Updated `test/leads.test.js` (`daily digest covers full yesterday IST window including late night under UTC server timezone`) to set `TZ=UTC`, seed leads across IST day boundaries (`00:15`, `02:30`, `14:00`, `23:50` IST vs prior/next day), and assert exact inclusion/exclusion.

## 2. "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

Upon opening the `app.js` code, the initialisation of today's leads to 0 stood out as it was right in the beginning of the file. This seemed counter intuitive to me, given the database setup, so I modified it to a query returning the count of leads for today. This fixed the possible live site/developer's laptop issue. I was not sure how to write a test for this, so I had an AI agent guide me. After doing this, I realised my original fix was not enough, due to AWS lambda recycling stale instances, as explained by the agent. So i moved the query into the `/stats` request, so that it's rerun on each call instead of once at the creation of the app.

**Fix summary (commits `47d781b`, `a25bdea`):**
- In `47d781b`, replaced the `let leadsToday = 0` initialization in `server/app.js` with an initial `SELECT COUNT(*) AS count FROM leads WHERE created_at LIKE ?` query at `createApp` startup and removed `leadsToday += 1`.
- In `a25bdea`, removed the in-memory `leadsToday` and `counterDay` state completely and moved the `SELECT COUNT(*) AS count FROM leads WHERE created_at LIKE ?` query into the `GET /api/stats` handler using `clock().toISOString().slice(0, 10)`.
- Updated `startTestServer` in `test/helpers.js` to accept a shared `db` and added a test in `test/leads.test.js` covering multiple instances, cold starts, duplicate submissions, and day rollovers.

## 3. "The leads list takes several seconds to load now that we have a few hundred leads."

The fix was apparent, running a query within a `.map` is bad practice, so I ran the query once and then ran the `.map` on the returned object. The issue was apparent when looking at how the `/leads` endpoint executes.

**Fix summary (commit `3300d95`):**
- In `server/app.js` (`GET /api/leads`), replaced the per-lead queries inside `leads.map(...)` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and a `LEFT JOIN` subquery counting `notes` grouped by `lead_id`, then mapped `owner_name` and `notes_count` from the returned rows.
- Added a test in `test/leads.test.js` asserting `owner_name` and `notes_count` are returned without extra per-lead queries.

## 4. "A sales manager says she can see leads that belong to the Accounts team."

Again, the fix was obvious when looking at `access.js`. I added the necessary second conditions for a manager, to align with the comments above, as the previous condition just had manager and admin in a single or condition. In addition, `GET /api/leads/:id` and `POST /api/leads/:id/notes` were also scoped with `leadScope` so managers and members cannot access out-of-scope leads directly by ID.

**Fix summary (`47d781b`, updated):**
- In `server/lib/access.js` (`leadScope`), separated `manager` from `admin` (`if (user.role === 'admin' || user.role === 'manager')`) so `admin` sees all leads (`1 = 1`) and `manager` is scoped to `leads.team = ?` (`[user.team]`).
- In `server/app.js`, added `findScopedLead` and used it in `GET /api/leads/:id` and `POST /api/leads/:id/notes` to enforce `leadScope(req.user)`.
- Added `sales manager only sees sales leads and cannot access accounts leads` in `test/leads.test.js` verifying list, detail, and note scoping across roles and teams.

## 5. "After the latest database migration, the notes on every lead show up empty."

The fix was obvious, the query was checking the newly created `content` column, which would obviously be null. Changing `content` to `body` in the condition fixed the issue.

**Fix summary (commit `adf5fb5`):**
- In `server/migrations/003_notes_content.sql`, changed `UPDATE notes SET content = body WHERE content IS NOT NULL;` to `UPDATE notes SET content = body WHERE body IS NOT NULL;`.
- Added a test in `test/leads.test.js` verifying note `text` and `content` are non-null when creating and reading notes.

NOTE: A new migration would need to be applied on the production database with the new query `UPDATE notes SET content = body WHERE body IS NOT NULL;`, or one can just restart the server, as migrations are applied upon initialization. 

## 6. "Some people get our thank-you message twice, and their lead shows up twice in the list."

The fix was not apparent instantly. First I moved the confirmation to execute after the record was created, and then after that, upon examining how this was being called I realised it was creating a unique ID at submission time, and not checking for duplicates before inserting, which is not good practice. So I added a duplicate check and a new migration where it enforces the unique index. The migration will fail if the production database already has duplicate values.

**Fix summary (commit `adf5fb5`):**
- In `server/app.js` (`POST /api/leads`), moved `mailer.send(...)` after the `INSERT INTO leads` statement, added a pre-insert `SELECT id FROM leads WHERE submission_id = ?` duplicate check returning `200` with the existing `id`, and added a `catch` block for SQLite `UNIQUE constraint failed` (`errcode === 2067`) on concurrent retries so duplicate requests return `200` without resending the thank-you email.
- Added `server/migrations/004_unique_submission_id.sql` to create a partial unique index `idx_leads_submission_id` on `leads (submission_id) WHERE submission_id IS NOT NULL`.
- Added tests in `test/leads.test.js` for duplicate `submission_id` handling, missing/distinct `submission_id` requests, and concurrent duplicate inserts hitting the unique constraint.
