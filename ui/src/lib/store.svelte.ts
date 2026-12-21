// Application state and polling.

import { api, ApiFailure, optional } from "./api";
import { initBrowserSession } from "./session";
import { newestReach, reachOfCheck, type Reach } from "./check";
import { hasPbs, hasStick, isActive, primaryTarget } from "./derive";
import type {
  ConfigView,
  HealthInfo,
  MachinesResponse,
  PbsCheckResult,
  PbsInfo,
  Run,
  SessionInfo,
  SettingsChange,
  Snapshot,
  Status,
  Target,
} from "./types";

const POLL_RUNNING_MS = 2_000;
const POLL_IDLE_MS = 30_000;
/** While the daemon does not answer, try again more often so the page recovers quickly. */
const POLL_OFFLINE_MS = 5_000;
const MACHINES_MS = 10 * 60_000;

/** A hidden tab asks nothing that reaches the backup server (it may be asleep). */
function hidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function asFailure(e: unknown): ApiFailure {
  return e instanceof ApiFailure ? e : new ApiFailure("other", 0, null, e instanceof Error ? e.message : String(e));
}

/** Data that is loaded separately from /status. Failures are kept, never shown as empty data. */
export interface Loadable<T> {
  state: "loading" | "ok" | "error";
  value: T;
  error: ApiFailure | null;
}

class AppState {
  status = $state<Status | null>(null);
  /** Error of the last status request. With a cached `status` this means "connection lost". */
  fatal = $state<ApiFailure | null>(null);
  /** Time of the last successful status request. */
  lastContact = $state<Date | null>(null);
  /** History of the target the legacy fields of /status describe (the server, or the stick in a stick-only setup). */
  runs = $state<Loadable<Run[]>>({ state: "loading", value: [], error: null });
  /** History of the stick when there is a backup server as well (otherwise the stick's runs are `runs`). */
  stickRuns = $state<Loadable<Run[]>>({ state: "loading", value: [], error: null });
  config = $state<Loadable<ConfigView | null>>({ state: "loading", value: null, error: null });
  /** undefined: not offered by this daemon (404/501); null: not loaded yet. */
  machines = $state<MachinesResponse | null | undefined>(null);
  machinesError = $state<ApiFailure | null>(null);
  healthInfo = $state<HealthInfo | null>(null);
  session = $state<SessionInfo | null | undefined>(null);
  snapshots = $state<{ state: "idle" | "loading" | "ok" | "error"; list: Snapshot[]; error: ApiFailure | null }>({
    state: "idle",
    list: [],
    error: null,
  });
  /** Facts about the server (`GET /pbs`); undefined: not offered by this daemon, null: not loaded yet or failed. */
  pbs = $state<PbsInfo | null | undefined>(null);
  /** The "check connection" action of the server view; kept here so it survives leaving the page. */
  pbsCheck = $state<
    | { state: "idle" }
    | { state: "running"; wake: boolean }
    | { state: "done"; result: PbsCheckResult; wake: boolean }
    | { state: "error"; message: string }
  >({ state: "idle" });
  /** What the newest connection check of this page session found out about the server; kept across new checks. */
  checkReach = $state<Reach | null>(null);
  /** The cancel action of the running backup. */
  cancel = $state<
    | { state: "idle" }
    | { state: "asking" }
    | { state: "sending" }
    | { state: "requested"; runId: string }
    | { state: "error"; kind: "gone" | "cannot" | "other"; message: string }
  >({ state: "idle" });
  now = $state(new Date());
  starting = $state(false);
  startError = $state<{ kind: "conflict" | "other"; message: string } | null>(null);
  /** "Back up to stick now": waiting for the daemon's answer, and why it refused. */
  stickStarting = $state(false);
  stickStartError = $state<{ kind: "conflict" | "other"; message: string } | null>(null);

  #timer: ReturnType<typeof setTimeout> | null = null;
  #pendingPoll: Promise<void> | null = null;
  #pollId = 0;
  #historyId = 0;
  #snapshotsId = 0;
  #configId = 0;
  #machinesId = 0;
  #started = false;
  /** When the list of other computers was last asked for (ms since epoch, 0 = never). */
  #machinesAt = 0;

  get running(): boolean {
    return isActive(this.status?.current_run);
  }

  /** The newest thing known about the server: the last backup run (`/status`) or this page's own check. */
  get reach(): Reach | null {
    return this.status ? newestReach(this.status.pbs, this.checkReach) : null;
  }

  /** Cached data is shown, but the daemon does not answer right now. */
  get offline(): boolean {
    return !!this.status && !!this.fatal;
  }

  start() {
    if (this.#started) return;
    this.#started = true;
    // The history follows the first status: it says which targets there are.
    void this.poll();
    void this.loadConfig();
    void this.loadMachines();
    // The sidebar strip of this PC needs the server's snapshots on every page.
    void this.loadSnapshots();
    api.health().then((h) => (this.healthInfo = h), () => {});
    optional(api.session()).then((s) => (this.session = s), () => (this.session = undefined));
    setInterval(() => (this.now = new Date()), 15_000);
    // The list of other computers lists every group on the backup server: a tab in the
    // background must not ask for it (it would keep a sleeping server awake). Back in
    // front, an outdated list is asked for again.
    // Checked every minute so that a list refreshed on return to the tab ages
    // at most MACHINES_MS (plus a minute) before it is asked for again.
    setInterval(() => void this.refreshMachinesIfDue(), 60_000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void this.poll();
        void this.refreshMachinesIfDue();
      }
    });
    // The address printed by `nestegg ui` opened again in this tab: new session.
    window.addEventListener("hashchange", () => {
      if (initBrowserSession()) {
        this.retry();
        void this.loadMachines();
      }
    });
  }

  /** A periodic stick check must not keep superseding a slow status request. */
  pollIfIdle() {
    return this.#pendingPoll ?? this.poll();
  }

  poll() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#pendingPoll = this.#refreshStatus(++this.#pollId);
    return this.#pendingPoll;
  }

  async #refreshStatus(id: number): Promise<void> {
    const before = this.status;
    const wasRunning = this.running;
    const wasOffline = !!this.fatal;
    try {
      const status = await api.status();
      // Actions need a fresh response. Their callers also wait for any newer poll.
      if (id !== this.#pollId) return this.#pendingPoll ?? undefined;
      this.status = status;
      this.fatal = null;
      this.lastContact = new Date();
    } catch (e) {
      if (id !== this.#pollId) return this.#pendingPoll ?? undefined;
      this.fatal = asFailure(e);
    }
    this.#pendingPoll = null;
    this.now = new Date();
    const after = this.status;
    if (!this.fatal && after) {
      // A run may have started or finished between two polls (timer, CLI, another browser tab):
      // refresh the history and the snapshot list whenever the run ids change.
      const ids = (s: Status | null) => [
        s?.last_run?.id,
        s?.last_success?.id,
        s?.current_run?.id,
        ...(["pbs", "stick"] as const).flatMap((k) => [s?.targets?.[k]?.last_run?.id, s?.targets?.[k]?.current_run?.id]),
      ];
      const changed = !before || JSON.stringify(ids(before)) !== JSON.stringify(ids(after)) || !!before.targets !== !!after.targets ||
        hasPbs(before) !== hasPbs(after) || hasStick(before) !== hasStick(after);
      // Live progress comes from /status. The history shows completed runs.
      if (changed || this.running !== wasRunning || wasOffline) void this.loadRuns();
      // A cancel request is over as soon as the run it was meant for is no longer active.
      if (this.cancel.state === "requested" && after.current_run?.id !== this.cancel.runId) this.cancel = { state: "idle" };
      if (!this.running && (this.cancel.state === "asking" || this.cancel.state === "error")) this.cancel = { state: "idle" };
      // Settings can change elsewhere (another tab, the terminal): keep them fresh.
      if ((!this.running && before) || (wasOffline && this.config.state === "error")) void this.loadConfig();
      if (before && before.last_success?.id !== after.last_success?.id && this.snapshots.state !== "idle") {
        void this.loadSnapshots(true);
      }
    }
    if (hidden() && !this.running) return;
    // A 401 does not heal by waiting: the session ended. Polling resumes when a new
    // token arrives (hashchange) or the user retries.
    if (this.fatal?.kind === "unauthorized") return;
    const delay = this.fatal ? POLL_OFFLINE_MS : this.running ? POLL_RUNNING_MS : POLL_IDLE_MS;
    this.#timer = setTimeout(() => void this.poll(), delay);
  }

  retry() {
    void this.poll();
    void this.loadRuns();
    void this.loadConfig();
  }

  async loadRuns() {
    const id = ++this.#historyId;
    const s = this.status;
    // A daemon with targets has a history per target; an older one (or none known yet) has /runs.
    const primary: Target | null = s?.targets ? primaryTarget(s) : null;
    const both = !!s && hasPbs(s) && hasStick(s);
    await Promise.all([
      this.#load(id, "runs", () => (primary ? api.targetRuns(primary) : api.runs())),
      both ? this.#load(id, "stickRuns", () => api.targetRuns("stick")) : Promise.resolve(),
    ]);
  }

  async #load(id: number, key: "runs" | "stickRuns", fetch: () => Promise<Run[]>) {
    if (this[key].state !== "ok") this[key] = { ...this[key], state: "loading", error: null };
    try {
      const value = await fetch();
      if (id === this.#historyId) this[key] = { state: "ok", value, error: null };
    } catch (e) {
      if (id !== this.#historyId) return;
      // Keep a list loaded earlier (it stays correct up to its age); only a
      // never-loaded list becomes an error state.
      if (this[key].state !== "ok") this[key] = { state: "error", value: [], error: asFailure(e) };
    }
  }

  /** The history of one target. */
  runsOf(target: Target): Loadable<Run[]> {
    const s = this.status;
    if (!s || primaryTarget(s) === target) return this.runs;
    return this.stickRuns;
  }

  async loadConfig() {
    const id = ++this.#configId;
    if (this.config.state !== "ok") this.config = { ...this.config, state: "loading", error: null };
    try {
      const value = await api.config();
      if (id === this.#configId) this.config = { state: "ok", value, error: null };
    } catch (e) {
      if (id !== this.#configId) return;
      if (this.config.state !== "ok") this.config = { state: "error", value: null, error: asFailure(e) };
    }
  }

  /**
   * Save a settings change (`PATCH /config`). On success the new
   * configuration replaces the loaded one and /status is asked again, so the
   * next run and the overdue state follow at once. Rejects with ApiFailure.
   */
  async saveSettings(change: SettingsChange): Promise<ConfigView> {
    try {
      const config = await api.updateConfig(change);
      this.#configId++;
      this.config = { state: "ok", value: config, error: null };
      void this.poll();
      return config;
    } catch (e) {
      const f = asFailure(e);
      // The daemon stopped or the session ended: let the page show it.
      if (f.kind === "daemon" || f.kind === "unauthorized") void this.poll();
      // A failed save can still have changed something (e.g. the timer was
      // switched but not started): show what the daemon has now.
      else void this.loadConfig();
      throw f;
    }
  }

  /** Ask for the other computers again when the list is outdated and the tab is in front. */
  async refreshMachinesIfDue(now = Date.now()) {
    if (hidden() || now - this.#machinesAt < MACHINES_MS) return;
    await this.loadMachines();
  }

  async loadMachines() {
    const id = ++this.#machinesId;
    this.#machinesAt = Date.now();
    try {
      const machines = await optional(api.machines());
      if (id !== this.#machinesId) return;
      this.machines = machines;
      this.machinesError = null;
    } catch (e) {
      if (id !== this.#machinesId) return;
      // Shown as a note in the list; never breaks the page of this PC.
      this.machinesError = asFailure(e);
    }
  }

  async loadSnapshots(force = false) {
    // Only automatically once; after an error the user retries explicitly.
    if (!force && this.snapshots.state !== "idle") return;
    const id = ++this.#snapshotsId;
    this.snapshots = { state: "loading", list: this.snapshots.list, error: null };
    try {
      const list = await api.snapshots();
      if (id !== this.#snapshotsId) return;
      list.sort((a, b) => b.time.localeCompare(a.time));
      this.snapshots = { state: "ok", list, error: null };
    } catch (e) {
      if (id !== this.#snapshotsId) return;
      this.snapshots = { state: "error", list: [], error: asFailure(e) };
    }
  }

  /** Ask the daemon to cancel the running backup (after the user confirmed). */
  async cancelRun() {
    const run = this.status?.current_run;
    if (!run) return;
    this.cancel = { state: "sending" };
    try {
      await api.cancelRun(run.id);
      this.cancel = { state: "requested", runId: run.id };
    } catch (e) {
      const f = asFailure(e);
      // 409 `cannot_cancel`: the run exists but is only just starting or already over. 404: no such
      // run; an older daemon also answered 404 for those two cases, so its text covers all of them.
      if (f.kind === "conflict") this.cancel = { state: "error", kind: "cannot", message: f.message };
      else if (f.kind === "not_found") this.cancel = { state: "error", kind: "gone", message: f.message };
      else this.cancel = { state: "error", kind: "other", message: f.message };
    }
    await this.poll();
  }

  /** Server facts for the server view. Quiet on failure: the view works without them. */
  async loadPbs() {
    try {
      this.pbs = await optional(api.pbs());
    } catch {
      this.pbs = null;
    }
  }

  /**
   * "Check connection": runs the checks of `nestegg check`. Without `wake` a
   * server that sleeps is reported as "not checked" and nothing is woken; the
   * page then offers to wake it, which runs the check again with `wake` (the
   * daemon wakes the server first, which can take minutes).
   */
  async checkPbs(wake = false) {
    if (this.pbsCheck.state === "running") return;
    this.pbsCheck = { state: "running", wake };
    try {
      // An unreachable server is a normal answer (200 with a failed "PBS reachable" item), not an error.
      const result = await api.checkPbs(wake);
      this.pbsCheck = { state: "done", result, wake };
      this.checkReach = reachOfCheck(result) ?? this.checkReach;
    } catch (e) {
      this.pbsCheck = { state: "error", message: asFailure(e).message };
    }
    void this.poll();
    void this.loadPbs();
  }

  /**
   * "Back up to stick now". The daemon answers 202 when the run has started; what happens then
   * (progress, "safe to unplug", a stick that is not plugged in after all) comes from /status.
   */
  async startStickRun() {
    this.stickStarting = true;
    this.stickStartError = null;
    this.startError = null;
    try {
      await api.startTargetRun("stick");
    } catch (e) {
      const f = asFailure(e);
      this.stickStartError = { kind: f.kind === "conflict" ? "conflict" : "other", message: f.message };
    }
    await this.poll();
    this.stickStarting = false;
  }

  async startRun() {
    this.starting = true;
    this.startError = null;
    this.stickStartError = null;
    try {
      await api.startRun();
    } catch (e) {
      const f = asFailure(e);
      this.startError = { kind: f.kind === "conflict" ? "conflict" : "other", message: f.message };
    }
    await this.poll();
    this.starting = false;
  }
}

export const app = new AppState();
