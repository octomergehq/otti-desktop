import { productName } from "../../package.json";

/** The app's name, as its menus, dialogs and notifications say it: package.json's `productName`. electron-builder.yml
 * gives the packages the same one, so a build that takes another name changes it in both. */
export const APP_NAME: string = productName;

/** The connector that runs the coding agents signed in on this computer, by its own name. */
export const CONNECT_NAME = "Octomerge Connect";
