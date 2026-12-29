# Fare Atlas Matrix rollout and rollback

This is an offline preparation procedure. Obtain deployment approval before any
production operation. Keep automatic Matrix scheduling disabled. Live searches
require separate authorization.

## Preflight

1. Confirm the release, previous release, service account and absolute dashboard
   database path. Use the existing dashboard database, never a demo or test copy.
   Check free space for a backup, rehearsal copy and retained rollback data.
2. Require the tested Node 22.23.5 runtime or a compatible release supporting
   SQLite transaction state and JSON functions. Keep the pinned flight-cli f61e303
   Python 3.12 environment at `/home/api/flight-testing/flight-cli/.venv312`.
   Include the dashboard TypeScript, public assets and Python adapter in the release.
   A core-only TypeScript build omits the dashboard. Do not replace the CLI or its lockfile.
3. From the staged release, run the following offline checks. The browser test needs
   Chromium and localhost access. Confirm there were no skips.

```sh
npm run check && npm run build && npm run lint
node --import tsx --test --experimental-test-isolation=none test/matrix.test.ts test/matrix-guard.test.ts
node --import tsx --test --experimental-test-isolation=none --test-name-pattern='Matrix dashboard' test/flight-dashboard.test.ts
/home/api/flight-testing/flight-cli/.venv312/bin/python -I -B -c 'import flight_cli.client as c, stamina; assert callable(c.MatrixClient._post_once) and hasattr(c, "_CALENDAR_BROWNOUT_RETRIES") and callable(stamina.set_active)'
```

## Backup and rehearsal

After approval, record the current service settings and pause writers, including
dashboard and monitoring processes. Keep them stopped throughout migration.
Unset `FARE_ATLAS_MATRIX`. Set `DB` to the verified absolute path and `BACKUPS` to a
private persistent directory outside Git. Use a fresh shell with these variables set.

```sh
set -eu
umask 077
unset FARE_ATLAS_MATRIX
test -f "${DB:?}" && test -d "${BACKUPS:?}" || exit 1
SAVE=$(mktemp -d "$BACKUPS/atlas.XXXXXXXX")
echo "$SAVE"
python3 - "$DB" "$SAVE/before.sqlite" <<'PY'
import pathlib, sqlite3, sys
source = sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True)
backup = sqlite3.connect(sys.argv[2])
source.backup(backup)
assert backup.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
assert not backup.execute("PRAGMA foreign_key_check").fetchall()
backup.close()
source.close()
PY
cp "$SAVE/before.sqlite" "$SAVE/rehearsal.sqlite"
node --import tsx dashboard/matrix-prepare.ts --db "$SAVE/rehearsal.sqlite" --free-swo
node --import tsx dashboard/matrix-prepare.ts --db "$SAVE/rehearsal.sqlite" --free-swo
```

Check original table counts, watch settings, fares, jobs, alerts and airport costs.
The acceptance baseline adds nullable job verification_provider and alert flight_run_id
and job_id columns, matrix_windows, matrix_attempts, matrix_attempt_time,
matrix_calendar_prices and matrix_summaries. Existing alerts remain historical.
The explicit `--free-swo` flag sets only SWO USD parking to zero and requires a matching
row. Schema creation and the settings transaction are separate. On any failure,
keep writers stopped and inspect the copy before proceeding.

## Approved cutover

Run only after a successful rehearsal, using the same release and database identity.

```sh
node --import tsx dashboard/matrix-prepare.ts --db "$DB" --free-swo
```

Activate the staged release through the existing service manager. Keep the Matrix
opt-in unset in the service environment. Start the dashboard first. Inspect routes,
watchlists, airport costs, alerts, provider labels, existing scheduler settings and
the Matrix attempt count. Restore only the previously authorized non-Matrix workers.
Do not add a timer. Keep notifications off during any separately approved test.

Review watch thresholds and adult count before enabling manual collection.
A 60-day window and five comparisons consume all six slots on a fresh budget.
Use maxComparisons=5 for that scope. A 300-day calendar consumes five slots and
leaves at most one verification. A full five-airport comparison of that calendar
requires a separately reviewed budget change or later fresh discovery. Attempts
expire after 24 hours and discovery prices also age out after 24 hours. Never
clear the attempt ledger or cooldowns to resume.

## Rollback

Disable collection and stop all writers. Preserve the failed database and matching
WAL, SHM or journal files together in a separate private directory. Record any
post-backup activity. A snapshot restore discards subsequent changes, including
attempts and holds. Reconcile those changes before resuming operations, and respect
the full rolling budget and all service holds. If any attempts are uncertain, leave
Matrix off for at least 24 hours after the last possible attempt and longer if restricted.

Restore the previous release and a fresh copy of `$SAVE/before.sqlite` at the original
path with the original ownership and permissions. Ensure no sidecars from another
database remain at that path. Do not drop columns or reuse a stale WAL. Verify
`PRAGMA integrity_check` returns ok and `PRAGMA foreign_key_check` returns no rows.
Check original watch and cost settings, alerts and history before reopening the
previous service. Keep Matrix disabled.

## Independent route release

Disable the legacy Google monitor at boot. Keep both monitoring workers
inactive and the Matrix timer disabled. Stop the dashboard before the final
backup. With the backup verified as above, run the first two commands twice
on the rehearsal copy. Repeat on the production database only after checking
the rehearsal.

```sh
node --import tsx dashboard/matrix-routes-prepare.ts --db "$SAVE/rehearsal.sqlite"
node --import tsx dashboard/matrix-preview.ts --db "$SAVE/rehearsal.sqlite"
node --import tsx dashboard/matrix-routes-prepare.ts --db "$DB"
node --import tsx dashboard/matrix-preview.ts --db "$DB"
```

Preparation requires the 17 original watches and stopped Matrix control.
It normalizes priority, archives FCO, AKL, DUB and KIX, and enrolls the
remaining 13. It adds the attempt kind, persistent suspension, cycle and
task tables. Compare all history, thresholds, costs, jobs, attempts and
alerts with the backup. Verify integrity, foreign keys, stopped mode, no
execution time, 65 routes, 325 windows and the effective six-request limit.
Start only the dashboard and inspect Search queue, Settings and history.
On failure follow Rollback above with all writers stopped.

Each pair starts its rolling 300 departures on its first search. The worker
visits every pair before advancing to the next block. A long outage can
expire departure dates. The worker skips past dates and retains checkpoints.
The next sweep waits for completion and at least 24 hours from the start.
One qualifying pair per block can be verified within existing watch caps.
The dashboard must be open for local notifications. Estimates assume no
verification, interruptions or manual usage.

Use matrix-monitor-prepare.ts with the 13 enrolled watch IDs and
`--daily-attempts` while stopped to configure a lower cap from 1 to 6.
Never clear attempts, checkpoints or provider cooldowns. A restriction sets
a persistent review hold, including for manual requests. Stop the timer,
investigate the cause and confirm provider permission before any operator
recovery. Expiration alone does not authorize a retry. Live activation
requires separate approval.
