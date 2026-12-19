import type { MenuItemConstructorOptions } from "electron";

/** A server of the Server menu: one the app keeps, or the one the window shows. */
export interface ServerChoice {
  origin: string;
  /** Who is signed in there (their email), as the app last checked it. */
  user: string | null;
  signedIn: boolean;
  /** The window shows it. */
  shown: boolean;
}

export interface ServerMenuActions {
  /** Shows the server in the window. */
  switchServer(origin: string): void;
  /** The server picker, for a server the app doesn't keep yet. */
  chooseServer(): void;
  /** Asks, then stops keeping the server: its clients and notifications stop; its sign-in stays. */
  forgetServer(origin: string): void;
}

export function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** How the menus name a server: its host, and who is signed in there. */
export function serverLabel(choice: Pick<ServerChoice, "origin" | "user" | "signedIn">): string {
  const who = choice.signedIn ? choice.user : "not signed in";
  return who ? `${hostOf(choice.origin)} — ${who}` : hostOf(choice.origin);
}

/**
 * The Server menu, in the app menu (File on Windows and Linux) and the tray's menu: the servers, with the one the
 * window shows checked, where a click shows another; Other Server… for the server picker; and Remove Server for the
 * servers the app keeps besides the shown one.
 */
export function serverMenuItems(choices: ServerChoice[], actions: ServerMenuActions): MenuItemConstructorOptions[] {
  const removable = choices.filter((choice) => !choice.shown);
  return [
    ...choices.map(
      (choice): MenuItemConstructorOptions => ({ type: "radio", label: serverLabel(choice), checked: choice.shown, click: () => actions.switchServer(choice.origin) }),
    ),
    { type: "separator" },
    { label: "Other Server…", click: () => actions.chooseServer() },
    ...(removable.length
      ? [{ label: "Remove Server", submenu: removable.map((choice): MenuItemConstructorOptions => ({ label: `${hostOf(choice.origin)}…`, click: () => actions.forgetServer(choice.origin) })) }]
      : []),
  ];
}
