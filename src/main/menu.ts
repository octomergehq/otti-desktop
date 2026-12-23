import { app, Menu, type MenuItemConstructorOptions } from "electron";
import { isOfficial } from "./build-info";
import { serverMenuItems, type ServerChoice, type ServerMenuActions } from "./server-menu";

export interface MenuActions extends ServerMenuActions {
  newChat(): void;
  settings(): void;
  /** Opens the macOS VM's setup window; null where this computer can't run macOS VMs (only a Mac with Apple silicon
   * can). */
  setUpMacosVm: (() => void) | null;
  find(): void;
  reload(): void;
  back(): void;
  forward(): void;
  toggleDevTools(): void;
  quit(): void;
}

/** The app menu: macOS's standard menus, and everywhere File → New Chat, Settings, Server (both in the app menu on
 * macOS), Back, Forward, Reload and (in development and fork builds) the developer tools. On a Mac with Apple silicon
 * the app menu also has Set Up a macOS VM…. Installed again when the servers change. */
export function installAppMenu(actions: MenuActions, servers: ServerChoice[]): void {
  const mac = process.platform === "darwin";
  const developer = !isOfficial;
  const server: MenuItemConstructorOptions = { label: "Server", submenu: serverMenuItems(servers, actions) };
  const setUpMacosVm = actions.setUpMacosVm;
  const template: MenuItemConstructorOptions[] = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => actions.settings() },
              server,
              ...(setUpMacosVm ? [{ label: "Set Up a macOS VM…", click: () => setUpMacosVm() }] : []),
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { label: `Quit ${app.name}`, accelerator: "Cmd+Q", click: () => actions.quit() },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        { label: "New Chat", accelerator: "CmdOrCtrl+N", click: () => actions.newChat() },
        ...(mac
          ? []
          : [
              { label: "Settings", accelerator: "CmdOrCtrl+,", click: () => actions.settings() },
              server,
            ]),
        { type: "separator" },
        mac ? { role: "close" } : { label: "Quit", accelerator: "Ctrl+Q", click: () => actions.quit() },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        ...(mac ? [{ role: "pasteAndMatchStyle" as const }] : []),
        { role: "selectAll" },
        { type: "separator" },
        { label: "Search Conversation", accelerator: "CmdOrCtrl+F", click: () => actions.find() },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Back", accelerator: mac ? "Cmd+[" : "Alt+Left", click: () => actions.back() },
        { label: "Forward", accelerator: mac ? "Cmd+]" : "Alt+Right", click: () => actions.forward() },
        { type: "separator" },
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => actions.reload() },
        ...(developer ? [{ label: "Toggle Developer Tools", accelerator: mac ? "Alt+Cmd+I" : "Ctrl+Shift+I", click: () => actions.toggleDevTools() }] : []),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
