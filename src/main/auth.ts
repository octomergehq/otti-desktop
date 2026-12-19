import { EventEmitter } from "node:events";
import fs from "node:fs";
import { shell } from "electron";
import {
  assertClientConfigWritable,
  advanceTransientDevicePollBackoff,
  clearClientConfigCredential,
  ClientConfigWriteError,
  defaultClientDeviceName,
  readClientConfigFile,
  saveIssuedCredential,
} from "@ricsam/r5d-api/client-login";
import { clientConfigSignIn, clientCredentialKind, defaultClientConfigPath } from "@ricsam/r5d-api/client-connection";
import { credentialAllows, normalizeCredentialScopes } from "@ricsam/r5d-api/credential-scopes";
import type { ServerAccount, SignInState } from "../shared/bridge";
import { describeError, errorOf, requestJson, sleep, clientHeaders } from "./http";
import { log } from "./log";
import { settings, updateSettings } from "./settings";

/** The credential client the server knows this app as, and what it asks for: Full access,
 * so that the same sign-in also runs this computer's worker and browser. */
export const DESKTOP_CLIENT_ID = "otti-desktop";
const REQUESTED_SCOPES = ["full"] as const;

type AuthStatus = {
  authenticated: boolean;
  source: string;
  credentialId: string | null;
  credentialType: "device" | "api_key" | null;
  scopes: string[];
  workerLabel?: string | null;
  user: { id: string; email: string; name: string | null; handle?: string | null; image?: string | null };
};

type DeviceStart = { requestId: string; deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresAt: string; intervalMs: number };
type DevicePoll =
  | { status: "pending"; expiresAt: string; intervalMs: number }
  | { status: "approved"; credentialId: string; scopes?: string[]; token?: string; upgraded?: true }
  | { status: "denied" | "expired" | "consumed" };

class SignInFailure extends Error {
  constructor(
    message: string,
    readonly reason: "denied" | "expired" | "error",
  ) {
    super(message);
  }
}

/** What the app knows of one server's sign-in. */
interface ServerState {
  /** The server's answer the last time it was asked (GET /api/r5dctl/auth/status), or who was signed in the last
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
    try {
      const signIn = clientConfigSignIn(this.config(), this.configPath, origin);
      return signIn?.token ?? signIn?.apiKey ?? null;
    } catch (error) {
      log.warn("Can't read the otti configuration:", describeError(error));
      return null;
    }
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

  /** Checks the saved sign-in for `origin` (the shown server by default) with the server (GET /api/r5dctl/auth/status). */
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
    let status: AuthStatus | null = state.status;
    let error: string | null = null;
    try {
      const result = await requestJson(`${origin}/api/r5dctl/auth/status`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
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

  cancelSignIn(): void {
    this.signInAbort?.abort();
    this.signInAbort = null;
    if (this.signInState.state === "waiting") this.setSignIn({ state: "idle" });
  }

  /**
   * The device sign-in: asks the server for a code, opens the approval page in the system
   * browser and polls until the person approves it there. A device sign-in already saved for
   * the server that allows less than Full access is upgraded in place (sent as the start's
   * bearer), so the other clients on this computer keep working with the same credential.
   */
  async signIn(): Promise<SignInState> {
    const origin = this.server;
    if (!origin) {
      const failed: SignInState = { state: "failed", reason: "error", message: "Choose a server first." };
      this.setSignIn(failed);
      return failed;
    }
    this.cancelSignIn();
    const abort = new AbortController();
    this.signInAbort = abort;
    try {
      assertClientConfigWritable(this.configPath, "No sign-in was started.");
      const saved = this.token(origin);
      const savedAccount = saved && clientCredentialKind(saved) === "account" ? saved : null;
      let before: AuthStatus | null = null;
      if (savedAccount) {
        await this.refresh(origin);
        before = this.states.get(origin)?.status ?? null;
      }
      const beforeScopes = before ? normalizeCredentialScopes(before.scopes ?? []) : [];
      if (before?.authenticated && credentialAllows(beforeScopes, "full")) {
        const approved: SignInState = { state: "approved", account: this.account(origin) };
        this.setSignIn(approved);
        return approved;
      }
      // Only a device sign-in is added to in place; the server issues a new credential otherwise.
      const upgradeToken = before?.credentialType === "device" && !before.workerLabel ? savedAccount : null;
      const started = await requestJson(`${origin}/api/auth/device/start`, {
        method: "POST",
        body: { deviceName: defaultClientDeviceName(), client: DESKTOP_CLIENT_ID, scopes: [...REQUESTED_SCOPES] },
        headers: upgradeToken ? { authorization: `Bearer ${upgradeToken}` } : {},
        timeoutMs: 20_000,
        signal: abort.signal,
      });
      if (started.status !== 201 || !started.body || typeof started.body !== "object") {
        const reason = errorOf(started).message;
        throw new SignInFailure(
          started.status === 400 && /client/i.test(reason)
            ? `${origin} doesn't offer sign-in for this app yet (${reason}).`
            : `${origin} did not start the sign-in: ${started.status} ${reason}`,
          "error",
        );
      }
      const start = started.body as DeviceStart;
      const waiting: SignInState = {
        state: "waiting",
        userCode: start.userCode,
        verificationUri: start.verificationUri,
        verificationUriComplete: start.verificationUriComplete,
        expiresAt: start.expiresAt,
      };
      this.setSignIn(waiting);
      await openApprovalPage(origin, start.verificationUriComplete);
      void this.poll(origin, start, upgradeToken, beforeScopes, abort.signal);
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
    }
  }

  private async poll(origin: string, start: DeviceStart, upgradeToken: string | null, beforeScopes: string[], signal: AbortSignal) {
    const expiresAtMs = new Date(start.expiresAt).getTime();
    let intervalMs = start.intervalMs || 5_000;
    let nextDelayMs = intervalMs;
    let transientBackoffMs = 1_000;
    try {
      while (Date.now() < expiresAtMs) {
        await sleep(Math.min(nextDelayMs, Math.max(0, expiresAtMs - Date.now())), signal);
        if (signal.aborted) return;
        let polled;
        try {
          polled = await requestJson(`${origin}/api/auth/device/poll/${encodeURIComponent(start.requestId)}`, {
            method: "POST",
            body: { deviceCode: start.deviceCode },
            timeoutMs: 20_000,
            signal,
          });
        } catch {
          if (signal.aborted) return;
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
        if (state.status === "pending") {
          intervalMs = state.intervalMs || intervalMs;
          nextDelayMs = intervalMs;
          continue;
        }
        if (state.status === "approved") {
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
          if (signal.aborted) return;
          this.setSignIn({ state: "approved", account: this.account(origin) });
          return;
        }
        if (state.status === "expired") throw new SignInFailure("The sign-in expired before it was approved. Try again.", "expired");
        if (state.status === "denied") throw new SignInFailure("The sign-in was denied.", "denied");
        if (upgradeToken) {
          await this.refresh(origin);
          const status = this.states.get(origin)?.status ?? null;
          const after = normalizeCredentialScopes(status?.scopes ?? []);
          if (status && after.join(",") !== normalizeCredentialScopes(beforeScopes).join(",")) {
            this.setSignIn({ state: "approved", account: this.account(origin) });
            return;
          }
        }
        throw new SignInFailure("This sign-in was already used. Try again.", "error");
      }
      throw new SignInFailure("The sign-in expired before it was approved. Try again.", "expired");
    } catch (error) {
      if (signal.aborted) return;
      log.warn("Sign-in failed:", describeError(error));
      this.setSignIn({
        state: "failed",
        reason: error instanceof SignInFailure ? error.reason : "error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (this.signInAbort?.signal === signal) this.signInAbort = null;
    }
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
    const token = this.token(origin);
    const apiKey = this.isApiKey(origin);
    if (origin === this.server) this.cancelSignIn();
    if (origin && token) {
      if (!apiKey) {
        try {
          const result = await requestJson(`${origin}/api/r5dctl/auth/logout`, { method: "POST", body: {}, headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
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
    await requestJson(`${origin}/api/r5dctl/auth/logout`, { method: "POST", body: {}, headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
  } catch {
    // Best effort.
  }
}

/** Opens the approval page in the system browser: only an http(s) page of the server itself. */
async function openApprovalPage(origin: string, url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    throw new SignInFailure("The server sent an approval link that isn't a URL.", "error");
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== origin)
    throw new SignInFailure("The server sent an approval link for another site; the sign-in was not opened.", "error");
  try {
    await shell.openExternal(parsed.toString());
  } catch (error) {
    log.warn("Can't open the approval page:", describeError(error));
  }
}
