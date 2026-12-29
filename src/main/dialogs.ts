/**
 * The app's native dialogs, counted while they are open: the app doesn't restart by itself under one. A dialog that has
 * the focus leaves no window of the app focused, so it would look unused (auto-update.ts).
 */
import { dialog, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue, type OpenDialogOptions, type OpenDialogReturnValue } from "electron";

let open = 0;

export const dialogOpen = (): boolean => open > 0;

async function counted<T>(show: () => Promise<T>): Promise<T> {
  open += 1;
  try {
    return await show();
  } finally {
    open -= 1;
  }
}

export const showMessageBox = (window: BrowserWindow | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue> =>
  counted(() => (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)));

export const showOpenDialog = (window: BrowserWindow | null, options: OpenDialogOptions): Promise<OpenDialogReturnValue> =>
  counted(() => (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)));
