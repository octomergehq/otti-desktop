import { EventEmitter } from "node:events";
import fs from "node:fs";
import { shell } from "electron";
import {
  assertClientConfigWritable,
  advanceTransientDevicePollBackoff,
  clearClientConfigCredential,
  ClientConfigWriteError,
  defaultClientDeviceName,
  isEarlierFormatAccountCredential,
  readClientConfigFile,
  saveIssuedCredential,
  swapEarlierFormatCredential,
  type CredentialSwapOutcome,
  type SwappableConnection,
} from "@ricsam/r5d-api/client-login";
import { clientConfigSignIn, clientCredentialKind, defaultClientConfigPath, type ClientCredential } from "@ricsam/r5d-api/client-connection";
import { credentialAllows, normalizeCredentialScopes } from "@ricsam/r5d-api/credential-scopes";
import { CONNECT_NAME } from "../shared/app-name";
import type { ServerAccount, SignInState } from "../shared/bridge";
import { msSince, thisMoment, type Moment } from "./elapsed";
import { describeError, errorOf, requestJson, sleep, clientHeaders, type JsonResult } from "./http";
import { log } from "./log";
import { settings, updateSettings } from "./settings";
import { waitForSignInAnswer, type SignInCallback } from "./sign-in-callback";

/** The credential client the server knows this app as, and what it asks for: Full access,
 * so that the same sign-in also runs this computer's worker and browser. */
export const DESKTOP_CLIENT_ID = "otti-desktop";
const REQUESTED_SCOPES = ["full"] as const;
/** Octomerge Connect as the server knows it, and what it asks for: to run this computer's coding agents for the
 * person's chats, nothing else. */
const CONNECT_CLIENT_ID = "otti-connect";
const CONNECT_SCOPES = ["agents"] as const;
/** How long the browser waits at the app's address for the app to be signed in, before it goes on to the page that says
 * so: usually far less. */
const BROWSER_HOLD_MS = 5_000;
/** How long the app looks for Octomerge Connect's sign-in once its own is approved: the page approves both, one right
 * after the other. A server whose page doesn't know the second never answers it. */
const CONNECT_SIGN_IN_WAIT_MS = 12_000;

/** How long the app waits before it asks a server again to swap a sign-in of the earlier format, by why the last
 * request didn't: the server still issues the earlier format or predates the swap (it may switch while the app runs,
 * which can be for days), another client of this computer held the lock (it saves the new sign-in, which the app then
 * reads), or the server was out of reach or the file couldn't be saved. */
const SWAP_RETRY_MS = { unavailable: 6 * 60 * 60_000, busy: 60_000, failed: 5 * 60_000 } as const;

type AuthStatus = {
  authenticated: boolean;
  source: string;
  credentialId: string | null;
  credentialType: "device" | "api_key" | null;
  scopes: string[];
  workerLabel?: string | null;
  user: { id: string; email: string; name: string | null; handle?: string | null; image?: string | null };
};

/** How long the server lets a sign-in be decided, counted here from when it started it: one with a code, and one whose
 * answer the browser brings here, longer, since the person may have to sign up first. It also names the end, but by its own
 * clock, and this computer's may be minutes or hours away from that. It answers itself that a sign-in has expired. */
const SIGN_IN_LASTS_MS = { code: 10 * 60_000, page: 30 * 60_000 };

type DeviceStart = { requestId: string; deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresAt: string; intervalMs: number };
type DevicePoll =
  | { status: "pending"; expiresAt: string; intervalMs: number }
  | { status: "approved"; credentialId: string; scopes?: string[]; token?: string; upgraded?: true }
  | { status: "denied" | "expired" | "consumed" };

/** A sign-in as the app asks the server for the decision on it. */
type SignInRequest = Pick<DeviceStart, "requestId" | "deviceCode"> & { intervalMs?: number };

/** A sign-in that the server started, for the person to decide in their browser. */
interface StartedSignIn {
  /** The app's own. */
  app: SignInRequest;
  /** Octomerge Connect's, which is decided along with it; null where it can't use one. */
  connect: SignInRequest | null;
  /** The page that asks the person. */
  page: string;
  /** The code that the page shows too, for the person to compare; null where it asks without one. */
  userCode: string | null;
  expiresAt: string;
  /** Where the browser brings the answer, on this computer; null for one with a code, whose decision the app asks the
   * server for. */
  callback: SignInCallback | null;
}

class SignInFailure extends Error {
  constructor(
    message: string,
    readonly reason: "denied" | "expired" | "error",
  ) {
    super(message);
  }
}

/**
 * Octomerge Connect's own sign-in, which the app asks for together with its own, so that the person approves both on one
 * page instead of two. They stay two sign-ins: each allows only its own, and can be ended on its own. Signing out in the
 * app ends both.
 */
export interface ConnectSignIn {
  /** Whether Octomerge Connect can use one at `origin`: it runs on this system, and isn't signed in there yet. */
  wanted(origin: string): boolean;
  /** Keeps the approved one where Octomerge Connect reads it, and starts Octomerge Connect. Throws when it can't be kept. */
  save(origin: string, token: string): Promise<void>;
  /** The person left it out, and approved the app alone. */
  leftOut(origin: string): void;
  /** Forgets those the app keeps, once Octomerge Connect stopped, and answers their tokens. The app's own sign-in in WSL goes
   * with them. */
  end(origin: string): Promise<string[]>;
}

/** What the app knows of one server's sign-in. */
interface ServerState {
  /** The server's answer the last time it was asked (GET /api/otti/auth/status), or who was signed in the last
   * time it answered while it is out of reach; null when not signed in. */
  status: AuthStatus | null;
  /** Why the sign-in couldn't be checked just now (the server out of reach), or null. */
  error: string | null;
  retryTimer: NodeJS.Timeout | null;
  /** The newest check started: an older one that answers later changes nothing. */
  checks: number;
}

/**
 * The servers' sign-ins, and the one the window shows (`server`). The sign-ins are the machine's shared otti
 * configuration (`defaultClientConfigPath`, one sign-in per server), so otti, otti-worker and otti-browser on this
 * computer use the same ones. The app checks each server's sign-in on its own: every server it keeps stays signed
 * in whichever one the window shows. The tokens never leave the main process.
 */
export class AccountService extends EventEmitter<{ account: [ServerAccount]; "sign-in": [SignInState]; unauthorized: [origin: string]; config: [] }> {
  readonly configPath = defaultClientConfigPath();
  private readonly states = new Map<string, ServerState>();
  private signInState: SignInState = { state: "idle" };
  private signInAbort: AbortController | null = null;
  /** The configuration as last read, kept while the file is unchanged: the token is read for every API request the
   * window makes. */
  private configCache: { mtimeMs: number; size: number; values: ReturnType<typeof readClientConfigFile> } | null = null;
  /** What the configuration held when it was last read (undefined before the first read). */
  private configSeen: string | undefined;
  /** Per server, the sign-in of the earlier format the app last asked it to swap, when it may ask again, and whether
   * the asks keep failing (the server out of reach, say), which is said once until another answer comes. */
  private readonly swapAttempts = new Map<string, { value: string; at: Moment; againAfterMs: number; failing: boolean }>();
  /** The app's swaps, one after the other (they take the same lock beside the configuration), and each server's while
   * it is under way. */
  private swapQueue: Promise<void> = Promise.resolve();
  private readonly swapping = new Map<string, Promise<void>>();
  /** The servers being signed out of: no swap starts there meanwhile, which could save its new secret again. */
  private readonly signingOut = new Set<string>();
  /** The server whose sign-in in the app is under way, from `device/start` until its poll ends (it has saved what the
   * approval issued, or the sign-in ended), with that sign-in's signal: no swap starts there meanwhile. A swap writes
   * the entry it read before its request, so one that started then would save the earlier sign-in's new secret over
   * the sign-in just saved. */
  private readonly signingIn = new Map<string, AbortSignal>();
  /** Per server, Octomerge Connect's sign-in that was asked for with the app's, until it is saved or won't come. */
  private readonly connectSignIns = new Map<string, Promise<void>>();

  constructor(private readonly connect: ConnectSignIn) {
    super();
  }

  /** Waits for `origin`'s sign-in of Octomerge Connect while one that was asked for with the app's is under way: started
   * meanwhile, it would ask for another. */
  async connectSignedIn(origin: string): Promise<void> {
    await this.connectSignIns.get(origin);
  }

  /** The server the window shows. */
  get server(): string | null {
    return settings().server;
  }

  private state(origin: string): ServerState {
    let state = this.states.get(origin);
    if (!state) {
      state = { status: null, error: null, retryTimer: null, checks: 0 };
      this.states.set(origin, state);
    }
    return state;
  }

  /** The machine's otti configuration, read again only when the file changed (otti on this computer may sign in or
   * out at any time). A change after the first read is announced (`config`), so the servers' sign-ins are checked
   * again. */
  private config(): ReturnType<typeof readClientConfigFile> {
    const stat = fs.statSync(this.configPath, { throwIfNoEntry: false });
    if (!stat) {
      this.configCache = null;
      this.configRead({});
      return {};
    }
    if (this.configCache && this.configCache.mtimeMs === stat.mtimeMs && this.configCache.size === stat.size) return this.configCache.values;
    const values = readClientConfigFile(this.configPath);
    this.configCache = { mtimeMs: stat.mtimeMs, size: stat.size, values };
    this.configRead(values);
    return values;
  }

  private configRead(values: ReturnType<typeof readClientConfigFile>) {
    const seen = JSON.stringify(values);
    const changed = this.configSeen !== undefined && this.configSeen !== seen;
    this.configSeen = seen;
    if (changed) this.emit("config");
  }

  /** The bearer for `origin` (the shown server by default): the configuration's sign-in for it, read anew whenever the
   * file changed, so a sign-in or sign-out by otti on this computer takes effect here too. */
  token(origin = this.server): string | null {
    if (!origin) return null;
    return this.savedCredential(origin)?.value ?? null;
  }

  /** `origin`'s sign-in in the configuration, as the clients take it from there: its device sign-in's token, else
   * the API key saved for it. */
  private savedCredential(origin: string): ClientCredential | null {
    try {
      const signIn = clientConfigSignIn(this.config(), this.configPath, origin);
      if (signIn?.token) return { value: signIn.token, type: "token", source: { kind: "config", path: this.configPath, explicit: false } };
      if (signIn?.apiKey) return { value: signIn.apiKey, type: "apiKey", source: { kind: "config", path: this.configPath, explicit: false } };
      return null;
    } catch (error) {
      log.warn("Can't read the otti configuration:", describeError(error));
      return null;
    }
  }

  /** The configuration read again at once, so that a change made just now is used, and announced (`config`). */
  private rereadConfig(): void {
    this.configCache = null;
    try {
      this.config();
    } catch (error) {
      log.warn("Can't read the otti configuration:", describeError(error));
    }
  }

  /**
   * Swaps `origin`'s sign-in for one in the current format (`otti_…`) while the configuration keeps it in the earlier
   * one (`r5d_…`), as otti, otti-worker and otti-browser do when they start (`swapEarlierFormatCredential`): the server
   * gives the same credential a new secret, with its access, and it is saved in place under the lock that the
   * computer's clients share, so nothing signs in again, and a client still running with the earlier secret goes on
   * with it until it starts again. It runs beside the check that asked for it, since either secret signs in until the
   * earlier format is retired; the app takes the new one from the file, as any change there. The app may run for days,
   * so while the server can't swap yet it asks again later (`SWAP_RETRY_MS`). Nothing is said while the server still
   * issues the earlier format or predates the swap.
   */
  private swapEarlierFormat(origin: string): void {
    if (this.signingOut.has(origin) || this.signingIn.has(origin)) return;
    const credential = this.savedCredential(origin);
    if (!credential || !isEarlierFormatAccountCredential(credential.value)) return;
    const last = this.swapAttempts.get(origin);
    if (last?.value === credential.value && msSince(last.at) < last.againAfterMs) return;
    // Under way: no other check asks again until it answers.
    this.swapAttempts.set(origin, { value: credential.value, at: thisMoment(), againAfterMs: Number.POSITIVE_INFINITY, failing: last?.value === credential.value && last.failing });
    const run = this.swapQueue.then(() => this.swap(origin, credential)).catch((error: unknown) => log.warn(`The swap of the sign-in to ${origin} stopped:`, describeError(error)));
    this.swapQueue = run;
    this.swapping.set(origin, run);
    void run.then(() => {
      if (this.swapping.get(origin) === run) this.swapping.delete(origin);
    });
  }

  /** Waits for `origin`'s swap while one is under way. */
  private async swapped(origin: string): Promise<void> {
    await this.swapping.get(origin);
  }

  private async swap(origin: string, credential: ClientCredential): Promise<void> {
    let outcome: CredentialSwapOutcome<SwappableConnection>;
    try {
      outcome = await swapEarlierFormatCredential({ origin, credential }, { headers: clientHeaders() });
    } catch (error) {
      outcome = { swapped: false, reason: "failed", detail: describeError(error), connection: { origin, credential } };
    }
    const failing = this.swapAttempts.get(origin)?.failing === true;
    const askAgainIn = (ms: number, stillFailing = false) => this.swapAttempts.set(origin, { value: credential.value, at: thisMoment(), againAfterMs: ms, failing: stillFailing });
    if (outcome.swapped) {
      this.swapAttempts.delete(origin);
      if (outcome.by === "this")
        log.info(`Swapped this computer's sign-in to ${origin} for one in the current format (otti_…), saved in ${outcome.configPath}: the same sign-in, with the same access.`);
    } else if (outcome.reason === "not_saved" || outcome.reason === "current") {
      // The file holds another sign-in for the server now, or none: the next check looks at that one.
      this.swapAttempts.delete(origin);
    } else if (outcome.reason === "unavailable") {
      askAgainIn(SWAP_RETRY_MS.unavailable);
    } else if (outcome.reason === "busy") {
      log.info(`Another client on this computer is swapping the sign-in to ${origin} for one in the current format: the app takes the new one from the file.`);
      askAgainIn(SWAP_RETRY_MS.busy);
    } else if (outcome.reason === "failed") {
      // Said once while the asks keep failing (a server out of reach is checked every 30 seconds): another answer, or a
      // swap, ends it.
      if (!failing)
        log.warn(
          `Couldn't swap this computer's sign-in to ${origin} for one in the current format (${outcome.detail}): the app goes on with it and asks again every few minutes, without saying so again until the server answers.`,
        );
      askAgainIn(SWAP_RETRY_MS.failed, true);
    } else if (outcome.reason === "elsewhere") {
      // Another computer's copy of this sign-in was swapped and uses the new secret: asking again changes nothing.
      // This copy keeps working until the earlier format is retired, which signs it out.
      log.warn(`This computer's sign-in to ${origin} can't be swapped for one in the current format: ${outcome.detail}`);
    }
    // The file changed (this swap, or another client's sign-in or swap): the app uses what it holds now.
    if (outcome.swapped || outcome.reason === "not_saved" || outcome.reason === "current") this.rereadConfig();
  }

  /** The sign-in at `origin` (the shown server by default), as the app last checked it. */
  account(origin = this.server): ServerAccount {
    const state = origin ? this.states.get(origin) : undefined;
    const scopes = state?.status ? normalizeCredentialScopes(state.status.scopes ?? []) : [];
    const user = state?.status?.user;
    return {
      baseUrl: origin ?? "",
      signedIn: !!state?.status?.authenticated,
      user: user
        ? {
            id: user.id,
            name: user.name ?? user.email,
            email: user.email,
            handle: typeof user.handle === "string" ? user.handle : user.email.split("@")[0] ?? user.email,
            image: typeof user.image === "string" ? user.image : null,
          }
        : null,
      scopes,
      canRunWorker: credentialAllows(scopes, "full"),
      credentialFile: this.token(origin) ? this.configPath : null,
      recentServers: settings().recentServers,
      problem: state?.error ?? null,
    };
  }

  canRunBrowser(origin = this.server): boolean {
    const status = origin ? this.states.get(origin)?.status : null;
    return !!status?.authenticated && credentialAllows(normalizeCredentialScopes(status.scopes ?? []), "browser");
  }

  private emitAccount(origin: string) {
    this.emit("account", this.account(origin));
  }

  private setSignIn(state: SignInState) {
    this.signInState = state;
    this.emit("sign-in", state);
  }

  signInStatus(): SignInState {
    return this.signInState;
  }

  /** Checks the saved sign-in for `origin` (the shown server by default) with the server (GET /api/otti/auth/status). */
  async refresh(origin = this.server): Promise<ServerAccount> {
    if (!origin) return this.account(origin);
    const state = this.state(origin);
    const check = ++state.checks;
    const token = this.token(origin);
    if (!token) {
      state.status = null;
      state.error = null;
      this.emitAccount(origin);
      return this.account(origin);
    }
    // A sign-in of the earlier format is swapped beside this check.
    this.swapEarlierFormat(origin);
    let status: AuthStatus | null = state.status;
    let error: string | null = null;
    try {
      const result = await requestJson(`${origin}/api/otti/auth/status`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
      if (result.status === 401 || result.status === 403) {
        status = null;
        if (check === state.checks)
          updateSettings((current) => {
            delete current.knownAccounts[origin];
          });
      } else if (result.ok && result.body && typeof result.body === "object") {
        status = result.body as AuthStatus;
        const known = status;
        if (check === state.checks)
          updateSettings((current) => {
            current.knownAccounts[origin] = { authenticated: true, source: known.source, credentialId: known.credentialId, credentialType: known.credentialType, scopes: known.scopes, workerLabel: known.workerLabel ?? null, user: known.user };
          });
      } else {
        error = `${origin} couldn't check the sign-in: ${errorOf(result).message}`;
        status ??= knownAccount(origin);
      }
    } catch (failure) {
      // Out of reach: show who was signed in the last time, and try again soon.
      error = `Can't reach ${origin}: ${describeError(failure)}`;
      status ??= knownAccount(origin);
    }
    // A newer check (a sign-in, a change of the configuration) decides.
    if (check !== state.checks || this.states.get(origin) !== state) return this.account(origin);
    state.status = status;
    state.error = error;
    if (error && !state.retryTimer)
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        if (this.states.get(origin) === state) void this.refresh(origin);
      }, 30_000);
    this.emitAccount(origin);
    return this.account(origin);
  }

  /** Shows `origin`: the window's server from now on. Sign-ins at other servers stay as they are. */
  async setServer(origin: string): Promise<ServerAccount> {
    if (origin !== this.server) {
      this.cancelSignIn();
      updateSettings((current) => {
        current.server = origin;
        current.recentServers = [origin, ...current.recentServers.filter((item) => item !== origin)].slice(0, 10);
      });
    }
    return this.refresh(origin);
  }

  /** Forgets what the app knows of `origin`'s sign-in (the sign-in itself stays in the configuration). */
  forget(origin: string): void {
    const state = this.states.get(origin);
    if (state?.retryTimer) clearTimeout(state.retryTimer);
    this.states.delete(origin);
    updateSettings((current) => {
      delete current.knownAccounts[origin];
    });
  }

  /** Whether a sign-in waits for the person's answer in their browser. */
  get awaitingSignIn(): boolean {
    return this.signInState.state === "waiting";
  }

  cancelSignIn(): void {
    this.signInAbort?.abort();
    this.signInAbort = null;
    if (this.signInState.state === "waiting") this.setSignIn({ state: "idle" });
  }

  /**
   * Signs in through the person's browser: opens the server's page there, which asks whether to authorize the app, and
   * takes the answer that the browser brings back to this computer (`waitForSignInAnswer`). A server from before that
   * page shows its approval page instead, with a code to compare, and the app polls for the decision.
   * A device sign-in already saved for the server that allows less than Full access is upgraded in place (sent as the
   * start's bearer), so the other clients on this computer keep working with the same credential.
   * Where Octomerge Connect isn't signed in yet, its sign-in is asked for as well (`ConnectSignIn`), if it may start here
   * after it (`withConnect`): the person asked for this one with a click, since a page can't start it by itself, and
   * didn't say, now or before, that no agents work on this computer.
   */
  async signIn(withConnect: boolean): Promise<SignInState> {
    const origin = this.server;
    if (!origin) {
      const failed: SignInState = { state: "failed", reason: "error", message: "Choose a server first." };
      this.setSignIn(failed);
      return failed;
    }
    this.cancelSignIn();
    const abort = new AbortController();
    this.signInAbort = abort;
    /** Whether `finish` took over the sign-in (and with it `signingIn`). */
    let finishing = false;
    try {
      assertClientConfigWritable(this.configPath, "No sign-in was started.");
      // The machine's sign-in for the server, in either format (`otti_…`, or `r5d_…` before the swap).
      const accountCredential = () => {
        const saved = this.token(origin);
        return saved && clientCredentialKind(saved) === "account" ? saved : null;
      };
      let savedAccount = accountCredential();
      let before: AuthStatus | null = null;
      if (savedAccount) {
        await this.refresh(origin);
        before = this.states.get(origin)?.status ?? null;
        // A sign-in of the earlier format was swapped meanwhile (the check asks for it): the same credential, which
        // the upgrade below names by its current secret, as `otti auth login` does.
        await this.swapped(origin);
        savedAccount = accountCredential();
      }
      const beforeScopes = before ? normalizeCredentialScopes(before.scopes ?? []) : [];
      if (before?.authenticated && credentialAllows(beforeScopes, "full")) {
        const approved: SignInState = { state: "approved", account: this.account(origin) };
        this.setSignIn(approved);
        return approved;
      }
      // Only a device sign-in is added to in place; the server issues a new credential otherwise.
      const upgradeToken = before?.credentialType === "device" && !before.workerLabel ? savedAccount : null;
      // No swap starts for this server from here until the poll has saved what the approval issues, and one under way
      // ends first (`signingIn`). A sign-in replaced meanwhile by a newer one leaves it to that one.
      if (abort.signal.aborted) return this.signInState;
      this.signingIn.set(origin, abort.signal);
      await this.swapped(origin);
      const deviceName = defaultClientDeviceName();
      const connect = withConnect && this.connect.wanted(origin);
      const started =
        (await this.startInBrowser(origin, deviceName, connect, upgradeToken, abort.signal)) ?? (await this.startWithCode(origin, deviceName, connect, upgradeToken, abort.signal));
      if (abort.signal.aborted) return this.signInState;
      const waiting: SignInState = {
        state: "waiting",
        userCode: started.userCode,
        verificationUri: started.page,
        verificationUriComplete: started.page,
        expiresAt: started.expiresAt,
        agents: started.connect !== null,
      };
      this.setSignIn(waiting);
      await openInBrowser(started.page);
      finishing = true;
      const approved = this.finish(origin, started, upgradeToken, beforeScopes, abort.signal);
      if (started.connect) this.collectConnectSignIn(origin, started.connect, approved, abort.signal);
      return waiting;
    } catch (error) {
      if (abort.signal.aborted) return this.signInState;
      const failed: SignInState = {
        state: "failed",
        reason: error instanceof SignInFailure ? error.reason : "error",
        message: error instanceof ClientConfigWriteError ? error.message : error instanceof SignInFailure ? error.message : `Can't sign in: ${describeError(error)}`,
      };
      this.setSignIn(failed);
      return failed;
    } finally {
      // `finish` ends it once it has saved what the approval issued; any other way out of here ends it now.
      if (!finishing) this.endSigningIn(origin, abort.signal);
    }
  }

  private endSigningIn(origin: string, signal: AbortSignal): void {
    if (this.signingIn.get(origin) === signal) this.signingIn.delete(origin);
  }

  /** Starts a sign-in that the person authorizes with one click, in the browser on this computer. Null where that
   * doesn't work: with a server from before it, or where the app can't wait for the answer here. */
  private async startInBrowser(origin: string, deviceName: string, withConnect: boolean, upgradeToken: string | null, signal: AbortSignal): Promise<StartedSignIn | null> {
    let callback: SignInCallback;
    try {
      callback = await waitForSignInAnswer();
    } catch (error) {
      log.warn("The app can't wait for the browser's answer on this computer, so the sign-in takes a code:", describeError(error));
      return null;
    }
    signal.addEventListener("abort", () => callback.close(), { once: true });
    try {
      const started = await requestJson(`${origin}/api/auth/device/desktop`, {
        method: "POST",
        body: { deviceName, callback: callback.url, agents: withConnect },
        headers: upgradeToken ? { authorization: `Bearer ${upgradeToken}` } : {},
        timeoutMs: 20_000,
        signal,
      });
      // A server that doesn't know this route takes it for one that needs a sign-in.
      if ([401, 403, 404].includes(started.status)) {
        callback.close();
        return null;
      }
      const { url, agents, expiresAt, ...app } = startOf<SignInRequest & { url: string; expiresAt: string; agents?: SignInRequest }>(origin, started);
      return { app, connect: (withConnect && agents) || null, page: ownPage(origin, url).toString(), userCode: null, expiresAt, callback };
    } catch (error) {
      callback.close();
      throw error;
    }
  }

  /** Starts one whose approval page shows a code, for the person to compare with the app's. */
  private async startWithCode(origin: string, deviceName: string, withConnect: boolean, upgradeToken: string | null, signal: AbortSignal): Promise<StartedSignIn> {
    const started = await requestJson(`${origin}/api/auth/device/start`, {
      method: "POST",
      body: { deviceName, client: DESKTOP_CLIENT_ID, scopes: [...REQUESTED_SCOPES] },
      headers: upgradeToken ? { authorization: `Bearer ${upgradeToken}` } : {},
      timeoutMs: 20_000,
      signal,
    });
    const app = startOf<DeviceStart>(origin, started);
    // After the app's own: a server that takes only so many sign-ins from one address takes that one first.
    const connect = withConnect ? await this.startConnectSignIn(origin, deviceName, signal) : null;
    return { app, connect, page: approvalPage(origin, app, connect), userCode: app.userCode, expiresAt: app.expiresAt, callback: null };
  }

  /** What the person decided about a sign-in; null once it ran out, or `signal` stopped it. */
  private async decided(origin: string, { app, connect, page, callback }: StartedSignIn, signal: AbortSignal): Promise<Exclude<DevicePoll, { status: "pending" }> | null> {
    // By a clock that nobody sets meanwhile.
    const until = performance.now() + (callback ? SIGN_IN_LASTS_MS.page : SIGN_IN_LASTS_MS.code);
    if (!callback) return this.decision(origin, app, until, signal);
    const waiting = new AbortController();
    const answer = await Promise.race([callback.answer, sleep(Math.max(0, until - performance.now()), AbortSignal.any([signal, waiting.signal]))]);
    waiting.abort();
    if (!answer) return null;
    if (answer.code === null) return { status: "denied" };
    void sleep(BROWSER_HOLD_MS, signal).then(() => callback.goOn(page));
    // The app has had one half of each device code since the start, and the browser brought the other.
    for (const request of [app, connect]) if (request) request.deviceCode += `.${answer.code}`;
    return this.decision(origin, app, until, signal, 0);
  }

  /** What the person decided about a device sign-in, asked of the server again and again; null once `until` has passed
   * (`performance.now()`), or `signal` stopped it. `firstDelayMs`: before the first poll, the server's interval unless told
   * otherwise. */
  private async decision(origin: string, start: SignInRequest, until: number, signal: AbortSignal, firstDelayMs?: number): Promise<Exclude<DevicePoll, { status: "pending" }> | null> {
    let intervalMs = start.intervalMs || 5_000;
    let nextDelayMs = firstDelayMs ?? intervalMs;
    let transientBackoffMs = 1_000;
    while (performance.now() < until) {
      await sleep(Math.min(nextDelayMs, Math.max(0, until - performance.now())), signal);
      if (signal.aborted) return null;
      let polled;
      try {
        polled = await requestJson(`${origin}/api/auth/device/poll/${encodeURIComponent(start.requestId)}`, {
          method: "POST",
          body: { deviceCode: start.deviceCode },
          timeoutMs: 20_000,
          signal,
        });
      } catch {
        if (signal.aborted) return null;
        const retry = advanceTransientDevicePollBackoff(intervalMs, transientBackoffMs);
        nextDelayMs = retry.delayMs;
        transientBackoffMs = retry.nextBackoffMs;
        continue;
      }
      if (polled.status === 429) {
        const body = polled.body as { intervalMs?: unknown } | null;
        if (typeof body?.intervalMs === "number") intervalMs = body.intervalMs;
        nextDelayMs = intervalMs;
        continue;
      }
      if (polled.status === 408 || polled.status >= 500) {
        const retry = advanceTransientDevicePollBackoff(intervalMs, transientBackoffMs);
        nextDelayMs = retry.delayMs;
        transientBackoffMs = retry.nextBackoffMs;
        continue;
      }
      if (polled.status !== 200) throw new SignInFailure(`${origin} rejected the sign-in: ${polled.status} ${errorOf(polled).message}`, "error");
      transientBackoffMs = 1_000;
      const state = polled.body as DevicePoll;
      if (state.status !== "pending") return state;
      intervalMs = state.intervalMs || intervalMs;
      nextDelayMs = intervalMs;
    }
    return null;
  }

  /** Finishes the app's sign-in once the person decided it. Resolves with whether it was approved. */
  private async finish(origin: string, started: StartedSignIn, upgradeToken: string | null, beforeScopes: string[], signal: AbortSignal): Promise<boolean> {
    try {
      const state = await this.decided(origin, started, signal);
      if (signal.aborted) return false;
      if (state?.status === "approved") {
        if (typeof state.token === "string" && state.token) {
          const token = state.token;
          await saveIssuedCredential({
            configPath: this.configPath,
            origin,
            credential: { token },
            headers: clientHeaders(),
            unsaved: (detail, revoked) =>
              `The sign-in was approved, but it can't be saved to ${this.configPath}: ${detail}. ${revoked ? "The credential was revoked again." : "Revoke this device in the server's settings."}`,
          });
          this.configCache = null;
          // A new credential replaced an earlier one that couldn't be upgraded: sign that one out.
          if (upgradeToken && upgradeToken !== token) void revoke(origin, upgradeToken);
        } else if (!(state.upgraded && upgradeToken)) {
          throw new SignInFailure(`${origin} approved the sign-in but sent no credential. Try again.`, "error");
        }
        await this.refresh(origin);
        if (signal.aborted) return false;
        this.setSignIn({ state: "approved", account: this.account(origin) });
        return true;
      }
      if (!state || state.status === "expired") throw new SignInFailure("The sign-in expired before it was approved. Try again.", "expired");
      // The person's own Cancel in the browser is an answer, not a failure: the window offers to sign in, as before.
      if (state.status === "denied" && started.callback) {
        this.setSignIn({ state: "idle" });
        return false;
      }
      if (state.status === "denied") throw new SignInFailure("The sign-in was denied.", "denied");
      if (upgradeToken) {
        await this.refresh(origin);
        const status = this.states.get(origin)?.status ?? null;
        const after = normalizeCredentialScopes(status?.scopes ?? []);
        if (status && after.join(",") !== normalizeCredentialScopes(beforeScopes).join(",")) {
          this.setSignIn({ state: "approved", account: this.account(origin) });
          return true;
        }
      }
      throw new SignInFailure("This sign-in was already used. Try again.", "error");
    } catch (error) {
      if (signal.aborted) return false;
      log.warn("Sign-in failed:", describeError(error));
      this.setSignIn({
        state: "failed",
        reason: error instanceof SignInFailure ? error.reason : "error",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      started.callback?.goOn(started.page);
      started.callback?.close();
      if (this.signInAbort?.signal === signal) this.signInAbort = null;
      // Saved, or ended: a swap may start for this server again.
      this.endSigningIn(origin, signal);
    }
  }

  /** Starts Octomerge Connect's sign-in. Null when the server starts none: it then asks for its own when it starts. */
  private async startConnectSignIn(origin: string, deviceName: string, signal: AbortSignal): Promise<DeviceStart | null> {
    try {
      const started = await requestJson(`${origin}/api/auth/device/start`, {
        method: "POST",
        body: { deviceName, client: CONNECT_CLIENT_ID, scopes: [...CONNECT_SCOPES] },
        timeoutMs: 5_000,
        signal,
      });
      if (started.status === 201 && started.body && typeof started.body === "object") return started.body as DeviceStart;
      log.info(`${origin} started no sign-in for ${CONNECT_NAME}: ${started.status} ${errorOf(started).message}`);
    } catch (error) {
      if (!signal.aborted) log.info(`${CONNECT_NAME}'s sign-in wasn't started:`, describeError(error));
    }
    return null;
  }

  /**
   * Takes Octomerge Connect's sign-in once the app's own is `approved`, and saves it. Whatever goes wrong with it changes
   * nothing about the app's: Octomerge Connect asks for its own when it starts.
   */
  private collectConnectSignIn(origin: string, start: SignInRequest, approved: Promise<boolean>, signal: AbortSignal): void {
    const collected = (async () => {
      if (!(await approved)) return;
      const state = await this.decision(origin, start, performance.now() + CONNECT_SIGN_IN_WAIT_MS, signal, 0);
      if (state?.status === "denied") this.connect.leftOut(origin);
      if (state?.status !== "approved" || !state.token) {
        log.info(`${CONNECT_NAME} wasn't signed in with the app (${state?.status ?? "not answered"}).`);
        return;
      }
      try {
        await this.connect.save(origin, state.token);
        log.info(`${CONNECT_NAME} was signed in to ${origin} with the app.`);
      } catch (error) {
        // Nothing keeps it: it is revoked again rather than left behind.
        log.warn(`${CONNECT_NAME}'s sign-in can't be saved:`, describeError(error));
        void revoke(origin, state.token);
      }
    })()
      .catch((error: unknown) => log.warn(`${CONNECT_NAME}'s sign-in failed:`, describeError(error)))
      .finally(() => {
        if (this.connectSignIns.get(origin) === collected) this.connectSignIns.delete(origin);
      });
    this.connectSignIns.set(origin, collected);
  }

  /** Whether the sign-in saved for `origin` is an API key: the configuration keeps it as `apiKey`, or the server
   * said so when the sign-in was last checked. An API key may be in use on other computers too. */
  isApiKey(origin = this.server): boolean {
    if (!origin) return false;
    try {
      const signIn = clientConfigSignIn(this.config(), this.configPath, origin);
      if (signIn?.apiKey && !signIn.token) return true;
    } catch {
      // Unreadable: decide by what the server said last.
    }
    const known: unknown = this.states.get(origin)?.status ?? settings().knownAccounts[origin];
    return !!known && typeof known === "object" && (known as { credentialType?: unknown }).credentialType === "api_key";
  }

  /** Signs this computer out of `origin` and removes the sign-in from the configuration. A device sign-in is revoked on
   * the server, as `otti auth logout` does; an API key is only forgotten here, since other computers may use it too
   * (it can be revoked in the web app's Settings). */
  async signOut(origin = this.server): Promise<ServerAccount> {
    if (!origin) return this.signOutOf(origin);
    // No swap starts while the sign-in goes, and one under way ends first: either would save its new secret again.
    this.signingOut.add(origin);
    try {
      await this.swapped(origin);
      return await this.signOutOf(origin);
    } finally {
      this.signingOut.delete(origin);
    }
  }

  private async signOutOf(origin: string | null): Promise<ServerAccount> {
    const token = this.token(origin);
    const apiKey = this.isApiKey(origin);
    if (origin === this.server) this.cancelSignIn();
    if (origin) for (const connectToken of await this.connect.end(origin)) await revoke(origin, connectToken);
    if (origin && token) {
      if (!apiKey) {
        try {
          const result = await requestJson(`${origin}/api/otti/auth/logout`, { method: "POST", body: {}, headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
          if (!result.ok && result.status !== 401) log.warn(`Sign-out on ${origin} answered ${result.status}: ${errorOf(result).message}`);
        } catch (error) {
          log.warn(`Sign-out couldn't reach ${origin}:`, describeError(error));
        }
      }
      try {
        clearClientConfigCredential(this.configPath, origin, token);
      } catch (error) {
        log.error("Can't clear the sign-in from the configuration:", describeError(error));
      }
      this.configCache = null;
    }
    if (!origin) return this.account(origin);
    const state = this.state(origin);
    // A check that was under way answers for the sign-in that is gone.
    state.checks += 1;
    state.status = null;
    state.error = null;
    if (origin === this.server) this.setSignIn({ state: "idle" });
    this.emitAccount(origin);
    return this.account(origin);
  }
}

/** Who was signed in at `origin` the last time it answered (no secrets), while it is out of reach. */
function knownAccount(origin: string): AuthStatus | null {
  const known = settings().knownAccounts[origin] as AuthStatus | undefined;
  return known && typeof known === "object" && known.user && Array.isArray(known.scopes) ? known : null;
}

async function revoke(origin: string, token: string) {
  try {
    await requestJson(`${origin}/api/otti/auth/logout`, { method: "POST", body: {}, headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
  } catch {
    // Best effort.
  }
}

/** What a server answered when it started a sign-in; throws what went wrong when it started none. */
function startOf<T>(origin: string, started: JsonResult): T {
  if (started.status === 201 && started.body && typeof started.body === "object") return started.body as T;
  const reason = errorOf(started).message;
  throw new SignInFailure(
    started.status === 400 && /client/i.test(reason)
      ? `${origin} doesn't offer sign-in for this app yet (${reason}).`
      : `${origin} did not start the sign-in: ${started.status} ${reason}`,
    "error",
  );
}

/** A page that the server sent for the person's decision: only an http(s) page of the server itself is opened. */
function ownPage(origin: string, url: string): URL {
  let page: URL;
  try {
    page = new URL(url, origin);
  } catch {
    throw new SignInFailure("The server sent an approval link that isn't a URL.", "error");
  }
  if ((page.protocol !== "https:" && page.protocol !== "http:") || page.origin !== origin)
    throw new SignInFailure("The server sent an approval link for another site; the sign-in was not opened.", "error");
  return page;
}

/** The address of the approval page with the app's own code, and with the code of Octomerge Connect's sign-in
 * (`agents`), which the page shows beside it. The page leads back to the app (`from`). */
function approvalPage(origin: string, start: DeviceStart, connectStart: DeviceStart | null): string {
  const page = ownPage(origin, start.verificationUriComplete);
  if (connectStart) page.searchParams.set("agents", connectStart.userCode);
  page.searchParams.set("from", "app");
  return page.toString();
}

async function openInBrowser(page: string) {
  try {
    await shell.openExternal(page);
  } catch (error) {
    log.warn("Can't open the sign-in's page:", describeError(error));
  }
}
