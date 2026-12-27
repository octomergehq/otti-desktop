/**
 * Runs a client's Node launcher (the bin of @octomerge/otti-worker, otti-browser or
 * otti-connect) inside the app's own executable acting as Node (ELECTRON_RUN_AS_NODE).
 * It removes that variable before the launcher starts the client, so the client, and every
 * process the client starts, sees the person's ordinary environment. (On Windows the worker
 * and the browser run in a console of their own instead: client-console.ts.)
 *
 * Usage: <app executable> client-host.cjs <bin file> [client arguments…]
 */
import { pathToFileURL } from "node:url";

const bin = process.argv[2];
if (!bin) {
  process.stderr.write("client-host: no client to run\n");
  process.exit(2);
}
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.ELECTRON_NO_ATTACH_CONSOLE;
// The launcher reads its arguments from argv[2] on: drop this script's own path.
process.argv.splice(1, 1);
import(pathToFileURL(bin).href).catch((error: unknown) => {
  process.stderr.write(`client-host: can't start ${bin}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
