// State of the hub page: the session, the data and the polling.
//
// A 401 on any request of the current session (except the login itself) means the session has
// ended: the data is dropped and the login is shown again. Answers that arrive after the session
// changed (logout, a new login) are ignored, also their 401: they must not end a newer session.
//
// Reads of the same kind share the request that is running, and only the newest request's answer
// counts: a slow, older answer must not bring back a removed computer or a revoked code, and an
// older error must not hide newer data. After a change (code created or revoked, computer
// removed) a fresh read is started, so the list cannot come from before the change. Changes are
// never shared or dropped: each call sends its own request.

import { asHubFailure, hubApi, type HubFailure } from "./api";
import type { HubInfo, HubMachines, JoinCodeInfo } from "./types";

/** The list while nothing is open. */
const POLL_IDLE_MS = 60_000;
/** While "Add computer" is open: the new computer appears by itself. */
const POLL_FAST_MS = 5_000;
const CLOCK_MS = 5_000;

export type Phase = "checking" | "login" | "in";

type ReadResult<T> = { value: T } | { error: HubFailure };

/** One kind of read: callers share the running request; only the newest request's answer is applied. */
class LatestRead<T> {
  #seq = 0;
  #running: Promise<void> | null = null;

  constructor(
    private readonly fetch: () => Promise<T>,
    private readonly apply: (result: ReadResult<T>) => void,
  ) {}

  /** Forget every running request: its answer is not applied (the session changed). */
  reset() {
    this.#seq++;
    this.#running = null;
  }

  /**
   * Resolves once the newest answer is applied. `fresh`: start a new request even if one is
   * running (after a change, or when the administrator asks), which makes the running one stale.
   */
  async read(fresh: boolean): Promise<void> {
    let mine = this.#running && !fresh ? this.#running : this.#start();
    await mine;
    // A newer request was started meanwhile: the caller waits for the answer that counts.
    while (this.#running && this.#running !== mine) {
      mine = this.#running;
      await mine;
    }
  }

  #start(): Promise<void> {
    const seq = ++this.#seq;
    const run = (async () => {
      let result: ReadResult<T>;
      try {
        result = { value: await this.fetch() };
      } catch (e) {
        result = { error: asHubFailure(e) };
      }
      if (seq !== this.#seq) return;
      this.#running = null;
      this.apply(result);
    })();
    this.#running = run;
    return run;
  }
}

export class HubState {
  phase = $state<Phase>("checking");
  /** The login is shown because a session ended (not on the first visit). */
  ended = $state(false);
  /** The first `GET /session` got no answer: the hub itself is not reachable. */
  startError = $state<HubFailure | null>(null);
  hub = $state<HubInfo | null>(null);
  hubError = $state<HubFailure | null>(null);
  machines = $state<HubMachines | null>(null);
  machinesError = $state<HubFailure | null>(null);
  codes = $state<JoinCodeInfo[] | null>(null);
  codesError = $state<HubFailure | null>(null);
  now = $state(new Date());

  #fast = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #started = false;
  /** Changes whenever the session changes; answers of an earlier session are ignored. */
  #session = 0;
  #check = 0;

  #hubRead = new LatestRead(
    () => hubApi.hub(),
    (r) => {
      if ("value" in r) {
        this.hub = r.value;
        this.hubError = null;
      } else if (!this.#endedBy(r.error)) this.hubError = r.error;
    },
  );
  #machinesRead = new LatestRead(
    () => hubApi.machines(),
    (r) => {
      if ("value" in r) {
        this.machines = r.value;
        this.machinesError = null;
      } else {
        if (this.#endedBy(r.error)) return;
        this.machinesError = r.error;
      }
      this.now = new Date();
    },
  );
  #codesRead = new LatestRead(
    () => hubApi.joinCodes(),
    (r) => {
      if ("value" in r) {
        this.codes = r.value;
        this.codesError = null;
      } else if (!this.#endedBy(r.error)) this.codesError = r.error;
    },
  );

  /** Cached data is shown, but the hub did not answer the last request. */
  get offline(): boolean {
    return !!this.machines && this.machinesError?.status === 0;
  }

  start() {
    if (this.#started) return;
    this.#started = true;
    setInterval(() => (this.now = new Date()), CLOCK_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.phase === "in") void this.refresh();
    });
    void this.checkSession();
  }

  async checkSession() {
    const check = ++this.#check;
    this.startError = null;
    // Only the newest check decides, and only while the page still waits for it.
    const current = () => check === this.#check && this.phase === "checking";
    try {
      const s = await hubApi.session();
      if (!current()) return;
      if (s.logged_in) this.enter();
      else this.phase = "login";
    } catch (e) {
      if (!current()) return;
      this.startError = asHubFailure(e);
      // The hub answered, but not with a session: the login decides.
      if (this.startError.status !== 0) this.phase = "login";
    }
  }

  /** Rejects with the hub's failure (401 wrong password, 429 `rate_limited`, 0 no answer). */
  async login(password: string) {
    await hubApi.login(password);
    this.ended = false;
    this.enter();
  }

  async logout() {
    // From now on nothing of this session is applied or asked again, whatever the hub answers.
    this.#leave();
    try {
      await hubApi.logout();
    } finally {
      this.clear();
      this.ended = false;
      this.phase = "login";
    }
  }

  endSession() {
    if (this.phase !== "in") return;
    this.clear();
    this.ended = true;
    this.phase = "login";
  }

  /** A 401 of the current session ends it. Returns whether it did. */
  #endedBy(failure: HubFailure): boolean {
    if (!failure.unauthorized) return false;
    this.endSession();
    return true;
  }

  /** Stop polling and forget the running reads; answers that still arrive are not applied. */
  #leave() {
    this.#session++;
    this.#check++;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#hubRead.reset();
    this.#machinesRead.reset();
    this.#codesRead.reset();
  }

  private clear() {
    this.#leave();
    // An open dialog goes away with the page; it cannot close its fast polling any more.
    this.#fast = 0;
    this.hub = null;
    this.hubError = null;
    this.machines = null;
    this.machinesError = null;
    this.codes = null;
    this.codesError = null;
  }

  private enter() {
    this.#leave();
    this.phase = "in";
    this.startError = null;
    void this.loadHub();
    void this.refresh();
  }

  /** Ask more often while the "Add computer" dialog is open. Calls nest (open/close pairs). */
  setFast(on: boolean) {
    this.#fast = Math.max(0, this.#fast + (on ? 1 : -1));
    if (on && this.phase === "in") void this.refresh();
  }

  private schedule() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.phase !== "in") return;
    // Every refresh asks the backup server for all groups. A hidden tab waits: the
    // page refreshes as soon as it is in front again (`visibilitychange` in start()).
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    this.#timer = setTimeout(() => void this.refresh(), this.#fast > 0 ? POLL_FAST_MS : POLL_IDLE_MS);
  }

  /** `fresh`: ask anew even if a read is running (the administrator asked, or something changed). */
  async refresh(fresh = false) {
    const session = this.#session;
    await Promise.all([this.loadMachines(fresh), this.loadCodes(fresh)]);
    if (session === this.#session) this.schedule();
  }

  async loadHub(fresh = false) {
    await this.#hubRead.read(fresh);
    return this.hub;
  }

  loadMachines(fresh = false) {
    return this.#machinesRead.read(fresh);
  }

  loadCodes(fresh = false) {
    return this.#codesRead.read(fresh);
  }

  /**
   * A change of the current session. A 401 ends that session; one that arrives after the session
   * changed is only passed on. Resolves with whether the session is still the same.
   */
  async #change<T>(send: () => Promise<T>): Promise<{ value: T; same: boolean }> {
    const session = this.#session;
    try {
      const value = await send();
      return { value, same: session === this.#session };
    } catch (e) {
      if (session === this.#session) this.#endedBy(asHubFailure(e));
      throw e;
    }
  }

  async createCode(note: string) {
    const { value: code, same } = await this.#change(() => hubApi.createJoinCode(note));
    if (same) void this.loadCodes(true);
    return code;
  }

  async revoke(codeId: string) {
    const session = this.#session;
    try {
      await this.#change(() => hubApi.revokeJoinCode(codeId));
    } catch (e) {
      // Already used, expired or revoked elsewhere: the code is gone either way.
      if (asHubFailure(e).status !== 404) throw e;
    }
    if (session !== this.#session) return;
    if (this.codes) this.codes = this.codes.filter((c) => c.code_id !== codeId);
    void this.loadCodes(true);
  }

  /** Rejects with 503 (`pbs_unreachable`) or `pbs_refused`; a 404 counts as removed. */
  async remove(machineId: string): Promise<"removed" | "gone"> {
    const session = this.#session;
    let result: "removed" | "gone" = "removed";
    try {
      await this.#change(() => hubApi.removeMachine(machineId));
    } catch (e) {
      if (asHubFailure(e).status !== 404) throw e;
      result = "gone";
    }
    if (session !== this.#session) return result;
    if (this.machines) this.machines = { ...this.machines, machines: this.machines.machines.filter((m) => m.machine_id !== machineId) };
    void this.loadMachines(true);
    return result;
  }
}

export const hub = new HubState();
