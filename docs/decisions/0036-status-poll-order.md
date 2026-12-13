# 0036 – Keep the local backup status current

- Status: implemented
- Date: 2026-12-13

A status request started before a backup can finish after the refresh that
shows the new run. Applying both replies in arrival order hid the run and
scheduled two timers.

Only the newest request may update the local dashboard, report a connection
error, refresh related views or schedule another poll. Actions such as starting
or cancelling a run still request fresh data immediately. A periodic check for
a missing stick shares an outstanding poll so a slow reply can finish even
when it takes longer than the check interval. The local status request times
out after 15 seconds (three stick checks) so a stalled read cannot prevent
the next attempt. Backup commands are unchanged.
