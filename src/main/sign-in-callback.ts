import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";

/** What the browser brought: the half of the device code that completes the sign-in; null when the person refused it. */
export type SignInAnswer = { code: string | null };

/** Where the app waits for the browser's answer to a sign-in. */
export interface SignInCallback {
  /** The address the server sends the browser to: a port on 127.0.0.1 that the system chose, and a random path. */
  readonly url: string;
  /** The browser's answer, once it has brought one. */
  readonly answer: Promise<SignInAnswer>;
  /** Sends the browser on to `page`, which says what became of the sign-in: now, if it waits here, and when it comes. */
  goOn(page: string): void;
  /** Stops listening. */
  close(): void;
}

/**
 * Waits on this computer for the answer to a sign-in that the person decides in their browser (RFC 8252, a loopback
 * redirect). It is what makes a code to compare unnecessary: whoever authorizes the sign-in, their browser brings the
 * answer to an app on the same computer, never to somebody else's.
 *
 * Other programs and pages can reach the port too. Only a request with the random path is answered, and what it brings is
 * worth nothing without the app's own half of the device code, which never leaves the app but to the server. Another user
 * of the computer could bring an answer of their own, and sign the app in to their account (`fromThisUser`).
 */
export async function waitForSignInAnswer(): Promise<SignInCallback> {
  const path = `/${randomBytes(24).toString("base64url")}`;
  let origin = "";
  let answered: (answer: SignInAnswer) => void = () => undefined;
  const answer = new Promise<SignInAnswer>((resolve) => (answered = resolve));
  let onward: string | null = null;
  /** The browser's requests, held until there is a page to send it on to. */
  const held = new Set<ServerResponse>();
  const send = (response: ServerResponse, page: string) =>
    response.writeHead(302, { location: page, "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" }).end();

  const server = http.createServer((request, response) => {
    const { pathname, searchParams } = URL.parse(request.url ?? "", origin) ?? {};
    const code = searchParams?.get("code") || null;
    if (request.method !== "GET" || `http://${request.headers.host}` !== origin || pathname !== path || (!code && !searchParams?.has("error")) || !fromThisUser(request.socket)) {
      response.writeHead(404, { "cache-control": "no-store", connection: "close" }).end();
      return;
    }
    answered({ code });
    if (onward) return void send(response, onward);
    held.add(response);
    response.once("close", () => held.delete(response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });

  return {
    url: `${origin}${path}`,
    answer,
    goOn: (page) => {
      onward = page;
      for (const response of held) send(response, page);
      held.clear();
    },
    close: () => void server.close(),
  };
}

/**
 * Whether a program of the person's own sent the request. Asked on Linux, whose process list shows every user of the
 * computer the page that the app opened: another one could authorize the sign-in for their own account there and bring the
 * answer here, and the app's programs would then run for them. The system's table of connections names each one's user, and
 * only while it is open, as a browser that waits for the answer keeps it; one that is gone already has no ports here any
 * more. Root's programs count as well: nothing here keeps them out. Not asked in WSL, whose person uses a browser of
 * Windows', which that table names root's, or not at all.
 */
function fromThisUser({ remotePort, localPort }: Socket): boolean {
  if (process.platform !== "linux" || /microsoft/i.test(os.release())) return true;
  if (remotePort === undefined || localPort === undefined) return false;
  const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
  const from = `:${hex(remotePort)}`, to = `0100007F:${hex(localPort)}`;
  let table = "";
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"])
    try {
      table += fs.readFileSync(file, "utf8");
    } catch {
      // A system without it can't say.
    }
  if (!table) return true;
  const connections = table.split("\n").map((line) => line.trim().split(/\s+/)).filter(([, local, remote]) => local?.endsWith(from) && remote?.endsWith(to));
  return connections.length > 0 && connections.every(([, , , state, , , , user]) => state === "01" && (user === "0" || user === String(process.getuid!())));
}
