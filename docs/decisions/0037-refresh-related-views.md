# 0037 – Keep related views current during slow reads

- Status: implemented
- Date: 2026-12-13

The dashboard already draws live progress from the status response. Read the
history when the run or target changes, after reconnection or on request.
Each history, snapshot, settings and machine refresh ignores superseded replies.
Restore retries share a pending read for the same job. Resetting the flow also
invalidates a pending error. Only the current job schedules another check.

On the hub page, each type of read is shared within the current session.
After a change the list is read afresh. A 401 ends the session only if its
request is still current. Reads have deadlines so a stalled connection cannot
block polling indefinitely. The machine list allows five minutes because the
hub queries PBS separately for each backup group.

Concurrent hub clients share one pending PBS overview, including the cache
write and any error. After four minutes the hub falls back to the last saved
overview marked unreachable. Each response still reads the latest local registrations. No state
transaction stays open during network I/O. Commands are handled individually.
