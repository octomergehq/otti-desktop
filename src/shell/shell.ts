/**
 * The shell page: the app's own small page, built into it. The window shows it for the server picker (the Server menu's
 * Other Server…, or the web app asking), when the server can't be reached, when its address redirects elsewhere,
 * when its web app doesn't start in the app, or when a fork's local UI can't be shown. The main process says which
 * in the page's address; everything else is the connected server's web app.
 *
 * A new install connects to the default server, so the picker isn't offered up front: holding the logo for a moment
 * (a pointer, a finger, or Enter or Space on the focused logo) shows it on every state of this page.
 */
import type { OttiDesktopBridge } from "../shared/bridge";
import { APP_NAME } from "../shared/app-name";
import { DEFAULT_SERVER } from "../shared/servers";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "choose";
const server = params.get("server") ?? "";
const otti: OttiDesktopBridge | undefined = window.otti;

/** How long the logo is held to show the server picker. */
const HOLD_MS = 1_500;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const mark = element<HTMLButtonElement>("mark");
const title = element<HTMLHeadingElement>("title");
const message = element<HTMLParagraphElement>("message");
const detail = element<HTMLParagraphElement>("detail");
const actions = element<HTMLDivElement>("actions");
const form = element<HTMLFormElement>("server-form");
const intro = element<HTMLParagraphElement>("picker-intro");
const servers = element<HTMLUListElement>("servers");
const input = element<HTMLInputElement>("server");
const connect = element<HTMLButtonElement>("connect");
const error = element<HTMLParagraphElement>("error");

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/** A failed bridge call's words, without Electron's prefix. */
const reason = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

function button(text: string, onClick: () => Promise<unknown> | void, primary = false): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  if (primary) node.className = "primary";
  node.addEventListener("click", async () => {
    node.disabled = true;
    try {
      await onClick();
    } catch (failure) {
      showError(reason(failure));
    } finally {
      node.disabled = false;
    }
  });
  actions.append(node);
  return node;
}

function showError(text: string) {
  error.textContent = text;
  error.hidden = !text;
}

/** Connects to `origin`: the window then shows that server's web app (the app reloads it). */
async function useServer(origin: string) {
  if (!otti) return;
  showError("");
  await otti.setServer(origin);
}

/** Calls `action` once `target` has been held for HOLD_MS: a pointer or a finger on it, or Enter or Space while it has
 * the focus. Letting go, moving off it or losing the focus cancels. */
function onHold(target: HTMLElement, action: () => void) {
  let timer: number | null = null;
  const cancel = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    target.classList.remove("holding");
  };
  const start = () => {
    if (timer !== null) return;
    target.classList.add("holding");
    timer = window.setTimeout(() => {
      timer = null;
      target.classList.remove("holding");
      action();
    }, HOLD_MS);
  };
  target.addEventListener("pointerdown", (event) => {
    if (event.button === 0) start();
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave", "blur"]) target.addEventListener(type, cancel);
  target.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (!event.repeat) start();
  });
  target.addEventListener("keyup", (event) => {
    if (event.key === "Enter" || event.key === " ") cancel();
  });
  // A long touch would open the context menu instead.
  target.addEventListener("contextmenu", (event) => event.preventDefault());
}

let pickerShown = false;

/** The server picker: the connected server, the default one and the servers this computer used, and another server's
 * address. */
async function showPicker(introText: string | null) {
  if (pickerShown) {
    input.focus();
    return;
  }
  pickerShown = true;
  form.hidden = false;
  intro.textContent = introText ?? "";
  intro.hidden = !introText;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) return;
    connect.disabled = true;
    try {
      await useServer(value);
    } catch (failure) {
      showError(reason(failure));
    } finally {
      connect.disabled = false;
    }
  });
  const account = otti ? await otti.account().catch(() => null) : null;
  const current = account?.baseUrl || server;
  const choices = [...new Set([current, DEFAULT_SERVER, ...(account?.recentServers ?? [])].filter(Boolean))];
  for (const origin of choices) {
    const item = document.createElement("li");
    const choice = document.createElement("button");
    choice.type = "button";
    const name = document.createElement("span");
    name.className = "host";
    name.textContent = hostOf(origin);
    const note = document.createElement("span");
    note.className = "origin";
    note.textContent = origin === current ? `${origin} · connected` : origin;
    choice.append(name, note);
    choice.title = origin;
    choice.addEventListener("click", () => {
      choice.disabled = true;
      void useServer(origin)
        .catch((failure) => showError(reason(failure)))
        .finally(() => (choice.disabled = false));
    });
    item.append(choice);
    servers.append(item);
  }
  input.focus();
}

function render() {
  if (!otti) {
    title.textContent = APP_NAME;
    message.textContent = "This page is part of the desktop app.";
    return;
  }
  const host = hostOf(server);
  const showDetail = (text: string | null) => {
    detail.textContent = text ?? "";
    detail.hidden = !text;
  };
  onHold(mark, () => void showPicker("Change server"));
  switch (state) {
    case "unreachable":
      title.textContent = `Can't reach ${host}`;
      message.textContent = "The app shows the server's web app, and the server doesn't answer right now. It tries again by itself.";
      showDetail(params.get("detail"));
      button("Try again", () => useServer(server), true);
      button("Open in browser", () => otti.openExternal(server));
      break;
    case "moved": {
      const to = params.get("to") ?? "";
      title.textContent = `${host} has moved`;
      message.textContent = `Its web app is now at ${hostOf(to)}. Sign-ins are kept per address, so you may sign in again there.`;
      button(`Use ${hostOf(to)}`, () => useServer(to), true);
      break;
    }
    case "unsupported":
      title.textContent = `${host}'s web app didn't start here`;
      message.textContent = "The server may be older than this version of the app, or it is being updated. The app tries again by itself.";
      button("Try again", () => useServer(server), true);
      button("Open in browser", () => otti.openExternal(server));
      break;
    case "local":
      title.textContent = "The local UI can't be shown";
      message.textContent = "This build shows the UI chosen in Settings → This computer.";
      showDetail(params.get("detail"));
      button("Use the server's web app", () => otti.setUiSource({ source: "server", local: null }), true);
      button("Try again", async () => {
        const account = await otti.account();
        if (account.baseUrl) await useServer(account.baseUrl);
      });
      break;
    default: {
      // What this computer's own worker is: a remote on Windows, as in the rest of the app.
      const worker = navigator.userAgent.includes("Windows") ? "remote" : "worker";
      title.textContent = "Change server";
      message.textContent = `The app shows a server's web app and runs this computer's ${worker} and browser for it. Sign-ins are kept per server, and a server you're signed in to keeps its notifications, ${worker} and browser while the window shows another.`;
      // Back to the server's web app (a long host name would make a long button: it is in the list below).
      if (server) button("Cancel", () => useServer(server)).title = `Keep ${host}`;
      void showPicker(null);
    }
  }
}

document.title = APP_NAME;
render();
