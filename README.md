# Octomerge for macOS, Windows and Linux

The desktop app of [Octomerge](https://octomerge.dev). It shows your server's web app in a window of
its own, keeps an icon in the tray (the menu bar on macOS) with what needs you, notifies you of what
your agents ask and finish, and runs this computer's worker and browser for you, so one download gets
everything going.

- **The web app** of the server you sign in to, in the app's own window: the same chats, New
  Chat, Settings and everything else, always at the server's own version. Inside the app it adds
  what only the app can do: this computer's worker at the top of the worker menus, with
  **Start** and **Stop**, **Start browser on this computer** in the browser menu, **Open in VS
  Code**, **Reveal in Finder** and **Copy path** in a branch's menu, and Settings → **This
  computer**.
- **A tray icon** with the count of the chats that need you, a menu that lists them with what they ask,
  and the status of your worker, browser and, once you use one, remote, with Start and Stop.
- **Several servers:** sign in to more than one, such as octomerge.dev and your own installation,
  and switch between them in the **Server** menu; each stays active while the window shows another
  ([Several servers at once](#several-servers-at-once)).
- **Notifications** when an agent asks you something, flags its chat or writes to you, a task
  finishes or a chat stops, even while the window is closed. Clicking one shows its chat, on the
  server it came from ([Notifications and links](#notifications-and-links)).
- **This computer's clients:** the app installs and runs the worker and the browser client
  (`otti-worker` and `otti-browser`) for the servers you are signed in to, and keeps them updating
  themselves. On macOS and Linux it can run a remote as well ([A remote beside the
  worker](#a-remote-beside-the-worker)). Octomerge Connect can run the same way. While agents work on it, they keep the computer awake ([Staying awake](#staying-awake)).
- **A macOS VM for your agents** on a Mac with Apple silicon: **Set Up a macOS VM…** creates one and
  connects its worker to your server, approving its sign-in for you, and Settings → **This
  computer** starts, stops and deletes it ([A macOS VM for your
  agents](#a-macos-vm-for-your-agents)).
- **Keyboard shortcuts** and links that open the app (`otti-desktop://session/<id>`).

## Install

Download the build for your computer from the release (see [Releases and updates](#releases-and-updates))
and open it:

| Platform | Files |
| --- | --- |
| macOS 13 or later (Apple silicon and Intel) | `.dmg`, or `.zip` |
| Windows 10 or later (x64) | `-setup-x64.exe` installer, or `.zip` |
| Linux (x64 and arm64) | `.AppImage`, `.deb`, or `.tar.gz` |

- **macOS:** the app is signed with a Developer ID and notarized by Apple: it opens without a warning.
  Notifications on macOS need such a signed build: macOS refuses the notifications of an unsigned
  build, such as one you build from source yourself ("UNErrorDomain error 1" in the app's log). The
  dock badge and the tray's count work either way.
- **Windows:** builds aren't code-signed yet, so SmartScreen shows "Windows protected your PC" when
  you open the installer. Choose **More info**, then **Run anyway**.
- **Check your download** against the release's `SHA256SUMS`: `sha256sum -c SHA256SUMS
  --ignore-missing` on Linux, `shasum -a 256 -c SHA256SUMS --ignore-missing` on macOS, or compare
  `Get-FileHash <file>` with its line on Windows.
- **Linux:** on distributions that restrict unprivileged user namespaces (Ubuntu 24.04 and later),
  Chromium's sandbox needs the AppArmor profile the `.deb` installs; the `.tar.gz` doesn't install
  it, so prefer the `.deb` there, or start it with `--no-sandbox` (the AppImage adds that flag
  itself when it must).

Open the app and choose **Sign in with your browser**: it signs in to Octomerge
(`https://octomerge.dev`). Your browser asks whether to authorize the app. Choose **Authorize**, and
the app is signed in, with full access to your account. With **Let my agents work on this
computer** ticked, as it is at first, the app also starts a worker on this computer ([What the
clients need](#what-the-clients-need)), now and [whenever you log in](#opening-at-login) to it. It
never asks for your password itself, and its window never holds a web session. The sign-in is saved
in the computer's shared otti configuration
(`~/.config/otti/config.json`), which `otti`, `otti-worker` and `otti-browser` on the same
computer use too: if one of them is signed in already, the app uses that sign-in. A sign-in saved
in the earlier format (`r5d_…`) is exchanged in place for one in the current format (`otti_…`)
once your server issues that format, as `otti`, `otti-worker` and `otti-browser` do: it stays the
same sign-in, with the same access, so nothing on the computer has to sign in again.

If that sign-in can't show your chats, such as the sign-in of a computer that `otti-worker`
connected as a remote or that only `otti-browser` uses, the app says so and asks you to sign in,
which gives that same sign-in full access. A remote on this computer then gets what a worker gets,
your secrets included. You can take access away again in your server's Settings → CLI & API.

The browser brings the answer to the app at an address on your own computer (`127.0.0.1`), so a
sign-in page that somebody else sends you can't sign their app in. With a server from before this
page, the browser and the app both show a code to compare instead.

### Uninstalling on Windows

The uninstaller quits the app first, so what your agents run on this computer gets time to clean up. It
deletes everything the app downloaded, its `otti-desktop://` links and its start at login, and asks
whether to delete the app's settings too. Run without its pages (`/S`), it keeps them, unless you add
`--delete-app-data`.

What the clients keep stays: this computer's copy of your projects (`AppData\Local\otti` or the
folder you chose, which the uninstaller names) and, in your home folder, the files of its remote
(`.local\share\otti-desktop`), your browser's Chrome profile (`.local\share\otti-browser`) and the
computer's sign-in (`.config\otti`).

### Other servers

The app connects to `https://octomerge.dev` until you choose another server, such as your own
installation or a test deployment. To choose one:

- choose **Server → Other Server…** in the app menu on macOS, in the File menu on Windows and Linux
  (press Alt to show the menu bar), or in the tray's menu;
- or, on the sign-in screen or on the app's own page when a server can't be shown, hold the
  logo for a moment (click and hold, touch and hold, or focus it with Tab and hold Enter or Space);
- or, signed in, choose **Change server…** next to the server in Settings → This computer.

Each opens the server picker: Octomerge and the servers this computer used, and a field for another
server's `https://` address (plain `http://` only for `localhost`). The window then shows that
server's web app, signed in or not. If you have unsaved changes in a window, the app asks before it
discards them.

### Several servers at once

Sign-ins are kept per server, and the app keeps every server you sign in to. The **Server** menu,
in the app menu (File on Windows and Linux) and in the tray's menu, lists them with who you are on
each, the one the window shows checked: choose another to show it. The servers you are signed in to
stay active while the window shows another one:

- their notifications go on, and what needs you there counts in the badge;
- the worker, browser and Octomerge Connect the app started for each keep running;
- the tray's menu has a submenu for each other server: **Show** it, its worker and browser with
  Start and Stop, and what needs you there.

With several servers, notifications and the window's title name the server; a notification opens its
chat on its server ([Notifications and links](#notifications-and-links)). **Server → Remove Server**
takes a server out of the app: the worker, browser and Octomerge Connect the app runs for it stop, its
notifications end, and its permission to install and run them here is withdrawn. You stay signed in
there for `otti`, `otti-worker` and `otti-browser` on the computer; choose the server with Other
Server… to use it in the app again. Signing out in the app takes the server out too.

Each server's worker keeps a workspace of its own, and each server's browser a Chrome profile of its
own: a worker and a browser for a second server take what a second worker and browser take.
Octomerge Connect keeps its sign-in in `~/.otti-connect`, one server's at a time, so the app runs
another server's with its sign-in and agents in a folder of its own.

Closing the window keeps the app running in the tray. Quit it from the tray's menu; quitting stops
the worker and browser the app started, for every server. If a window holds unsaved changes, quitting,
**Restart to update**, **Reload** and closing a second window ask before they discard them, and before
anything stops. Signing out asks first: it signs out `otti`, `otti-worker`
and `otti-browser` on the computer too, since they share the sign-in. A sign-in made with a device
code is revoked; an API key is only forgotten on this computer, since you may use it elsewhere too
(revoke it in the web app's Settings → CLI & API).

### Notifications and links

While its window isn't in front, the app notifies you when:

- an agent asks you something;
- an agent flags its chat and you haven't looked at it for half a minute;
- a chat you snoozed is back;
- an agent sends you a notification;
- a task finishes and you haven't looked at its chat for half a minute;
- a chat stops unexpectedly.

**This computer** in Settings → Notifications has a switch for each kind, and one for all of them. A
chat that you mute in its menu notifies you of nothing. A server older than the app may have it
notify you of less. The app also notifies you when a new version of it is ready.

Clicking a chat's notification shows its server in the window and opens the chat, from the banner and
from the system's notification center:

- **Windows:** the notification's card in the Notification Center opens its chat also after the
  banner went and after you quit the app. The notification carries a link to its chat (below), which
  Windows opens with the app, starting the app when it isn't running. The app makes itself the
  handler of `otti-desktop://` links whenever it starts; a build from source run without packaging
  doesn't, and its notifications open their chat from the banner only.
- **macOS and Linux:** the click reaches the app while it runs, from the banner and from the
  notification center. A notification left from before the app quit doesn't open its chat.

Links of the app's own scheme open the app from your browser or another app:

| Link | What it opens |
| --- | --- |
| `otti-desktop://session/<id>` | The chat on the server the window shows |
| `otti-desktop://session/<id>?server=<origin>` | The chat on that server, if the app keeps it and you're signed in there (`<origin>` URL-encoded, such as `https%3A%2F%2Foctomerge.dev`) |
| `otti-desktop://new-chat` | New Chat |
| `otti-desktop://settings`, `otti-desktop://settings/about` | Settings |

Any other link of the scheme, and a chat link naming a server the app doesn't keep or that you
aren't signed in to, only shows the app's window.

A link in the app to a web page opens in your browser, and an email address in your mail program. A
link to another app, such as `vscode://…`, opens there once you agree.

## What the clients need

The app gets what the clients run on. If the computer has no [Bun](https://bun.sh) 1.4 or newer,
it downloads Bun's official release for your platform from Bun's GitHub releases; if it has no
[Node.js](https://nodejs.org) 20 or newer, which the worker's terminals, its automatic updates
(npm) and Octomerge Connect's agents use, it downloads the official Node.js LTS release from
nodejs.org. It checks each download against the checksum the app pins and the one the project
publishes, and keeps it in the app's own data folder. It installs the clients at the version your
server expects, from the server's package registry, into the app's data folder too. The browser
uses your computer's default state folder, so starting `otti-browser` by hand later finds the same
browser; the worker keeps its state in a folder of its own (below).

Starting a client installs it, from the package registry of the server you are signed in to. Nothing else asks, so sign in
only to a server you trust to run programs on your computer. With **Let my agents work on this computer** ticked beside the
sign-in's button, these start by themselves once you signed in, and from then on with the app:

- **the worker,** which keeps your projects and runs your agents' commands: they can use the computer's files, as you can.
  It doesn't start beside another worker of yours that keeps your projects here already;
- **Octomerge Connect,** which runs the coding agents you have, when your browser's page says that it covers them;
- **the browser client,** which opens a Chrome of your agents' own when they need one, in an account that has no computer
  yet.

Untick it, and none of them starts until you choose **Start**. A computer that you made a remote gets no such box: it stays
one. A server's page can't start a client by itself that you never started: that takes a click of yours in the app's window.
Settings → **This computer** shows what each server installed and turns **Start with the app** off for each client.
**Revoke** there stops all of a server's clients until you start them again.

- On macOS and Linux, the worker uses Git 2.42 or newer: install Git if your computer doesn't have it.
  On Windows it uses [Git for Windows](https://git-scm.com/download/win), whose Git Bash runs your
  agents' commands. If the computer doesn't have it, the app downloads a copy for itself (70 MB, and
  400 MB unpacked).
- The browser needs Google Chrome. Your agents' Chrome is one of its own, beside yours: its windows are
  dark violet with an octopus in the tab bar, and on a Mac its icon in the Dock wears the octopus too.
  It opens in the background when an agent first opens a tab, and closes after 10 minutes without tabs.
  You can quit it at any time: it opens again, still signed in to its sites, at the next tab.
- Stopping the browser, with **Stop**, by quitting the app or by signing out, leaves your agents'
  Chrome open, with its tabs, and the next start picks it up again.
- On Windows, the app runs each of them in a console without a window, and stops it as Ctrl+C does in a
  terminal.
- Up to version 0.1.17, the app connected a Windows computer as a remote, which keeps no projects. It
  stays that remote after the update. Start the worker beside it in Settings → This computer.

Each client's output is in the app's logs folder and in Settings → This computer. To make the app use
its own Bun and Node.js even when the computer has them, start it with `OTTI_DESKTOP_OWN_RUNTIMES=1`.

### The app's worker and your other workers

The app runs one worker of its own. The worker menus have it at the top, under **This
computer**, whether it runs or not, with its state, or why it didn't start, and **Start** or
**Stop**; so do Settings → This computer and the tray. **Stop** in the window asks first while
your agents work on this computer, or commands or terminals run. The worker keeps its state in a
folder of its own, `~/.local/share/otti-desktop/worker`, and its label is this computer's name
followed by `-desktop` (such as `studio-mac-desktop`), so it is never the same worker as one you
start with `otti-worker`.

On Windows the folder is `%LOCALAPPDATA%\otti`, unless you choose another one, for example on
another disk: it stands with **Change…** beside what starts the worker for the first time, and in
Settings → This computer, where you can change it while the worker is stopped. It has to be on a
disk of the computer that is formatted as NTFS or ReFS, and not in a folder that OneDrive or a
similar program synchronizes. After a change the worker copies your projects to the new folder, and
the old one no longer synchronizes: before you delete it, copy what is only there, such as `.env`
files.

Stopping the worker, with **Stop**, by quitting the app or by signing out, ends the commands and
terminals it runs, also those it ran before it last started again, after a crash or an update. They
are told to end and get up to 10 seconds to clean up, so stopping can take that long.

Workers you start yourself with `otti-worker`, on this computer, in WSL on Windows or anywhere
else, are separate workers. They never stop the app from starting its own, and quitting the app
leaves them running: the app stops only what it started. The worker menus list them with your other
workers and mark the ones that run on this computer "this computer":

- a connected worker or remote with this computer's name and platform, whose state folder is on
  this computer and whose locks there say it runs;
- on Windows, a connected Linux worker or remote whose state folder is in a WSL distribution that
  runs, and whose locks there say it runs in that distribution. The app reads the distribution's
  files at `\\wsl.localhost\<distribution>\` and asks `wsl.exe` only which distributions run: it
  never starts one.

It looks when you sign in, when you change servers, every 30 seconds, and when a worker menu or
Settings opens.

Only a process that holds the app's worker's own state folder keeps the app from starting its
worker, since two copies of one worker can't run: an earlier run's worker the app couldn't take
back, or a worker started by hand with that folder as its `--root`. While it runs, the app shows
it as running ("started outside the app") in the worker menus, Settings → This computer and the
tray, and **Start** comes back once it stops. When the worker is set to start with the app,
the app starts it by itself once that process stops.

If the app ends without stopping its worker (it crashed, or was force quit) and you open it again
soon after, the worker of its earlier run may still be running for a moment: the app shows it as
running, started by an earlier run, and doesn't start a second copy. That worker stops by itself
shortly after, because it can no longer reach the app. Then the app starts its own worker if it
is set to start with the app; otherwise it shows the worker as stopped, says why, and offers
Start.

Earlier versions of the app ran the worker in `otti-worker`'s default state folder
(`~/.local/share/r5d`), labelled with this computer's name. After the update the app starts its
worker under the new label and folder; the earlier worker stays in your list of workers,
disconnected, until you remove it in Settings → Workers, and its state stays in
`~/.local/share/r5d` until you delete it.

### A remote beside the worker

The app can also run a remote. When your chats run on another of your workers, such as one on a
server, their agents can then run commands on this computer too. The remote keeps no copy of your
projects, and runs beside the worker or without it.

Start it in Settings → **This computer**, or under **This computer** in the worker menus, which have
it once you have a worker on another machine. Its label is this computer's name followed by
`-remote`, and its state is in `~/.local/share/otti-desktop/remote`. Its commands get what a
worker's get: your secrets and your account's full access.

### Opening at login

While something starts with the app, the app opens when you log in to this computer, in the tray
without its window, so that your worker and agents are there again after a restart. It doesn't if you
only use the app for your chats. Turn it off with **Open at login** in Settings → This computer, or
where your system lists what it opens: **Startup apps** in Windows' settings, **Login Items** on a Mac,
or your Linux desktop's autostart settings. Once you have chosen, here or there, only that counts.

After an update from a version that didn't do this yet, an app in which something already ran for your
agents stays as it was. A copy that runs with `--user-data-dir`, or from a disk image, can't open at login.

### Staying awake

While agents work on this computer, its worker, browser and Octomerge Connect keep it from going to sleep
by itself, on battery too, whether the app or you started them. The screen may turn off, and closing
a laptop's lid still puts most laptops to sleep. The tray's menu says **Keeping this computer
awake** while they do. Turn it off with **Keep awake while agents work** in Settings → This
computer: it is the same switch as in the worker's and the browser's own settings.

### Shut down from its settings

When you shut down or remove the app's worker or browser in its settings on the server (Settings →
Workers, Settings → Browser, or `otti account workers shutdown` for a worker), it stops by itself.
The app shows it as stopped, not failed, and says why: in Settings → This computer, in the worker
and browser menus and in the tray. It stays stopped, also when the app starts again (after an
update, say), until you start it in the app. From then on **Start with the app** starts it with
the app again. Starting a worker you removed adds it to your account again. A worker or browser that
stops for any other reason, such as a sign-in the server refuses, shows as failed, in its own words.

### Your branches in your editor

A worker keeps a copy of every branch of your projects, current within seconds of a change
wherever an agent works, so the worker on this computer has your agents' work. A branch's menu (a
chat's menu, a branch's heading and header, the Branches pages) opens it here:

- **Open in VS Code** opens the branch's folder in Visual Studio Code, which asks once before it
  opens a folder another app sends it. For another editor, such as PyCharm, choose it in Settings →
  This computer → Branches on this computer: the menus then say **Open in PyCharm**. The app opens
  only folders of a worker's copy on this computer, with the application you chose in its own
  dialog.
- **Reveal in Finder** (Reveal in File Explorer on Windows, Open containing folder on Linux) shows
  the folder in your file manager.
- **Copy path** copies its path.

A project's menu has Reveal and Copy path for the project's folder, which holds a folder for each
branch. The copy is the app's own worker's while it runs, else that of another worker the app
finds on this computer.

The folder is the branch itself, synchronized both ways: what you change there reaches the branch
on every worker, also the one an agent works on, and so do files your editor writes into it (such
as `.idea/`, unless the project ignores it). Don't switch branches there (`git switch`, or your
editor's branch picker): the folder belongs to its branch.

## A macOS VM for your agents

On a Mac with Apple silicon, the app sets up a macOS virtual machine for your agents: choose **Set Up a macOS VM…** in
the app menu, in the tray's menu or in Settings → This computer. Its window says what setup will do before anything
starts:

- a new macOS VM named `otti-macos`, which takes about 30 GB of disk; macOS comes from Apple, a 25 GB download;
- about 20 minutes;
- an administrator account, `otti`, whose password stays in this Mac's login keychain (`otti-macos-vm password`
  prints it);
- full access for agents: sudo without a password, automatic login and no screen lock, so keep the VM for them;
- its worker, named after this computer (`<computer name>-vm`, such as `studio-mac-vm`), signs in to the server the
  window shows. You approve that sign-in, as for any new computer: the window shows its code and opens the approval page.

**Start** installs `otti-macos-vm` from the server's package registry, at the newest release there, as the app
installs the clients: the first time, the app asks you in a dialog to allow it. It then runs `otti-macos-vm
setup`, and the window shows each of its steps with its progress: checking this Mac, downloading and installing macOS,
starting it once, creating the account, starting the VM, preparing macOS, installing the tools, checking Terminal's
privacy permissions, signing the worker in and starting it. What setup warns about, such as a permission it couldn't
give, shows above the steps.

- **Closing the window doesn't stop setup.** Choose Set Up a macOS VM… again to see where it is; the tray's menu
  shows the step it is in, and so does Settings → This computer. One setup runs at a time.
- **When a step fails**, the window says why, and **Try Again** goes on where setup stopped: what it did stays done.
- **Setup stops** when you quit the app (it asks first), sign out of the server, remove the server from the app or
  withdraw its permission to install and run software here. Set Up a macOS VM… then goes on where it stopped.
- **The worker's sign-in.** You approve it, as for any new computer: the window shows the code and opens the approval
  page, and the request shows in the web app and on your phone too. Setup waits meanwhile, for as long as the code works.
- **A VM named `otti-macos` that setup didn't make** is never taken over: setup makes `otti-macos-2` (or the next free
  name) instead, and the window says so before you start. A VM setup made for another server is left alone the same
  way, and one it made for this server goes on where it stopped.

### This Mac's VMs

Settings → This computer → **macOS VMs** lists every macOS VM of `otti-macos-vm` on this Mac, also one you made in a
terminal or set up for another server: what it is doing, its worker and whether that is connected, its macOS, and what
it takes on disk. A setup under way shows its step and progress there, and one that didn't finish offers **Continue
setup…**. On a server whose web app predates the list, the app sets VMs up as before.

- **Start** opens the VM's window, which belongs to `otti-macos-vm` and runs on when you quit the app. A VM whose
  window you closed is paused, and Start resumes it. The worker menu of a chat has the same Start on the row of a worker
  whose VM doesn't run.
- **Stop** shuts macOS down. A VM that setup made shuts down at once, and what an app there hasn't saved is lost. In one
  you made in a terminal, an app that asks about a document can hold it up: after two minutes, the list says why and
  offers **Turn Off…**, which is like pulling its plug.
- **Delete…** asks whether to move the VM to the Trash or to delete it permanently, and shuts it down first when it
  runs. Its disk holds a sign-in with Full access, so the dialog also offers, ticked, to remove its worker from your
  account and sign it out. The app offers that for the worker that uses the VM's own sign-in (`macOS VM (<VM name>)`),
  so a worker of that name on another computer stays. The worker goes first and publishes what it has. When you delete
  the VM permanently and the worker couldn't publish everything, the app names what would be lost and asks again before
  anything changes. A VM you put back from the Trash asks for a new sign-in in its window.

Starting, stopping and deleting take `otti-macos-vm` 0.0.203 or newer. The app installs or updates its own copy, in its
data folder, once you allow it, as for setup. Until then the list comes from the VMs' folders. To manage the VMs from a
terminal, install `otti-macos-vm` yourself (`npm install -g @octomerge/otti-macos-vm --registry <your server's
registry>`).

## Build from source

You need [Bun](https://bun.sh) 1.3 or newer. When Bun resolves versions (`bun add`, `bun update`), `bunfig.toml`
has it take only package versions published at least 3 days ago, except packages the maintainers publish themselves;
`bun install` installs `bun.lock`'s versions.

```sh
bun install
bun run dev            # build and run a development build; edits rebuild and reload
bun run build          # build dist/ (main process, preload and the shell page)
bun run dist:linux     # AppImage, .deb and .tar.gz in release/
bun run dist:win       # NSIS installer and .zip (x64)
bun run dist:mac       # .dmg and .zip for arm64 and x64 (run on a Mac)
bun run typecheck
```

If Bun skipped Electron's download during `bun install`, `bun run dev` downloads it, or run
`node node_modules/electron/install.js`. `bun run icons` regenerates the icons in `assets/` from
the mark (it needs `@napi-rs/canvas`).

On Windows, a run from source has an app ID of its own, and Electron adds a Start menu shortcut named
Electron for it, which you can delete. A Windows package you build has the releases' app ID: once it
has run, the Start menu's Octomerge opens that copy, until the installed app starts again.

A development build can set up and run macOS VMs with an `otti-macos-vm` other than the release, and away from this
Mac's own VMs: `OTTI_DESKTOP_MACOS_VM_CLI` names a program that stands in for `otti-macos-vm` (a `.js`, `.cjs` or `.mjs` file runs
with Node.js), `OTTI_DESKTOP_MACOS_VM_STATE_ROOT` a folder for the VMs (its `--state-root`), and
`OTTI_DESKTOP_MACOS_VM_SETUP_ARGS` more arguments for `setup`, as a JSON array such as
`["--ipsw", "/path/to/restore.ipsw"]`. Other builds ignore them.

The app signs in and reads the machine's otti configuration with `@ricsam/r5d-api`, the API client
that `otti`, `otti-worker` and `otti-browser` use, so all of them share one sign-in. It is a released
package, installed from Octomerge's npm registry (`https://npm.octomerge.dev`, as `.npmrc` says), and
its source is `packages/r5d-api` in [octomergehq/otti](https://github.com/octomergehq/otti).

Packages land in `release/` as `octomerge-<version>-<os>-<arch>.<ext>`. macOS packages need a Mac,
and the Windows installer needs Windows or Wine; the Windows `.zip` builds anywhere.

The layout:

| Path | What it is |
| --- | --- |
| `src/main/` | The main process: the windows, sign-in, how the page's requests get the sign-in (`ui-session.ts`), the UI host for a local UI (`ui-host.ts`), the clients, the macOS VMs (their setup, `macos-vm.ts`, and its window; the list with Start, Stop and Delete, `macos-vms.ts`; `otti-macos-vm` itself, `macos-vm-cli.ts`), the tray and menus |
| `src/preload/` | The preload script, which exposes the bridge as `window.otti`, and the setup window's own (`setup.ts`, `window.ottiSetup`) |
| `src/shared/bridge.ts` | The bridge: every call and event between the page and the main process |
| `src/shared/macos-vm.ts` | What the macOS VM's setup window shows, and its calls |
| `src/shell/` | The app's own small pages: the server picker, when the server's web app can't be shown, and the macOS VM's setup window (`macos-vm.html`) |
| `build.ts` | The build (Bun) |
| `electron-builder.yml` | Packaging |
| `assets/installer.nsh` | What the Windows uninstaller does beyond electron-builder's |

## Builds, forks and updates

The window shows the web app of the server you chose, loaded from the server itself, so the app
always shows the server's own version. `OTTI_DESKTOP_BUILD` at build time decides what
else a build does:

- **Official builds** (`OTTI_DESKTOP_BUILD=official`, made by the project's release process) always
  show the server's web app, and update themselves (below).
- **Fork builds** (the default for any build from source) show the server's web app too, or a UI
  you choose in Settings → This computer → UI source: a folder with `index.html` (your own build of
  the web app), an `http://localhost` development server, or another server's `https://` web app.
  The app serves such a UI on this computer and passes its API requests to your server with the
  sign-in (see [Security](#security)). Fork builds never update themselves.
- **Development builds** (`bun run dev`) behave like fork builds, with developer tools.

The app's own small page appears only for the server picker, when the server can't be reached, when
its web app doesn't start in the app (it is being updated, or older than the app), or when its
address now redirects elsewhere. In the first two cases the app tries again by itself. Fork and
development builds connect to `https://octomerge.dev` at first too, and offer the same server picker.

## Releases and updates

Official releases are published at `https://downloads.octomerge.dev/otti-desktop/<version>/`: the
packages above, the files the app updates from (`latest*.yml` and `.blockmap` files), `SHA256SUMS`,
and `release.json`, which names the version, the source revision it was built from, every file with
its size and SHA-256, and each platform's signing. A published release never changes.
`https://downloads.octomerge.dev/otti-desktop/stable/release.json` names the newest one.

`https://octomerge.dev/download/otti-desktop/<name>` always leads to the newest release's file, so
a link to it never goes stale: `<name>` is a package's file name after `octomerge-<version>-`
(`mac-arm64.dmg`, `mac-x64.dmg`, `setup-x64.exe`, `win-x64.zip`, `linux-x86_64.AppImage`,
`linux-amd64.deb`, `linux-arm64.tar.gz`, …), or `SHA256SUMS` or `release.json` for the release's own.
The download keeps its versioned file name.

In the public repository, [octomergehq/otti-desktop](https://github.com/octomergehq/otti-desktop),
a tag `v<version>` marks the commit with the source a published release was built from. The
repository follows octomerge.dev's releases, so a release's tag arrives with the first of them that
includes its source, sometimes a little after the release itself.

Official builds check that stable channel when they start and every four hours (Settings → This
computer → **Check now** checks at once):

- **Installed from the `.dmg` or `.zip` on macOS, with the Windows installer, or as an AppImage**,
  the app downloads the new version in the background. With **Update automatically** (Settings →
  This computer, on by default) it restarts into it once you aren't using the app, no agent works
  on this computer, no shell is open on it and nothing in the app is unsaved (after a day of
  waiting, a notification says so); **Restart to update** in the tray's menu or in Settings does it at once, with
  the newest version. The worker, browser and other programs the app ran start again after it. On
  macOS a downloaded update also installs when you quit the app. A Windows installation for all
  users waits for **Restart to update**, since its installer asks for an administrator.
- **Installed from a `.deb`, a `.tar.gz` or the Windows `.zip`**, the app says that a new version
  is available and links its download.

What the app checks: it updates only from the https channel built into it, and only from files in
the new version's own folder; every download must match the SHA-512 the channel gives. On macOS it
installs only an update signed by the same Developer ID as the running app; on Windows, once builds
are signed, only an installer signed by the same publisher. Builds from source never update.

To build releases yourself, `scripts/dist.ts` signs when the environment provides electron-builder's
signing variables (documented in the script), and `OTTI_DESKTOP_UPDATE_TEST_FEED` lets a build from
source update from a feed on your own computer, for testing.

## Security

- The sign-in's token stays in the app's main process. The web app calls its API as in a browser,
  and the app adds the token on the way out, only to requests that the main frame of the app's own
  window makes to your server's API (`/api/`, and `/preview-api/` for the images and previews the
  API serves). Iframes in the page (such as an MCP App's sandbox, or an embed), other sites and
  pages the app doesn't trust never get it. The page can't read it: no cookie, storage, answer or
  bridge call holds it.
- The window holds no web session: it sends no cookies to the server and keeps none it sets.
- The window runs with context isolation and the sandbox, without Node integration. Its preload
  exposes only the bridge (`src/shared/bridge.ts`), in the main frame only, and the main process
  answers bridge calls only from the main frame of the app's own window showing the server's web
  app (or the local UI, or the app's own page). Switching servers withdraws the bridge and the
  sign-in from the page before anything else.
- The window can't navigate away from the server's web app: other links open in your browser
  (http and https only), an iframe can't move the window, and only the web app itself opens its
  own pages in another app window. Permission requests (camera, location, …) are denied; the web
  app may only copy to the clipboard and show a video full screen.
- A local UI (fork builds) is served on `127.0.0.1` at a random port. It answers only requests that
  carry a random key made when the app starts, which the app adds to its own window's requests:
  other programs on the computer and pages in your browser are refused. It checks the Host header,
  sends no CORS headers and passes no cookies on.
- Sign-in happens in your browser, never in the app's window. What only a browser session may do
  (such as signing out of browser sessions or deleting the account) opens in your browser.
- The app can only reveal local files in their folder, never open them. Downloads go to your
  Downloads folder.
- A server's page can't start a client by itself that you never started here: that takes a click or a
  key press of yours in the app's window, which the page can't make up, or your choice as you signed
  in. The app can't tell what the page showed you when you clicked, and counts a click for a few
  seconds, so a server that you sign in to can get its clients installed. Choose only servers that
  you trust with that. Settings can withdraw it.
- Installs download each package from the registry's own
  origin, check its SHA-512 against what the server states (the working packages also against the
  release's source revision) and run no package scripts, except a rebuild of the worker's terminal
  library when its prebuilt binary doesn't load on the computer. The front doors' digests are what
  the server reads from its registry, so they are as trustworthy as that registry, as with any npm
  install of them. `otti-macos-vm` installs the same way, once you allowed it in the app's own dialog;
  its digests are the registry's own.
- The web app can't set up a macOS VM: it opens the app's setup window, and only you press Start there. It can ask to
  start and stop the VMs the app lists, and the app asks you in its own dialog before it deletes a VM, turns one off, or
  starts or stops one that is set up for another server. The web app learns that a VM belongs to another server, never
  to which, and neither passwords nor the VMs' folders. Once you cancel the question whether it may install
  `otti-macos-vm`, only a click of yours asks again.
- The macOS VM's setup window is the app's own page, in a session of its own that reaches no network. Its preload
  exposes only the setup's few calls (`src/preload/setup.ts`), never the bridge, and the main process answers them
  only for that window's page. The app asks for the VM worker's sign-in to be approved only after the server confirms
  that the code belongs to the sign-in setup started (named for the VM, asking for Full access).
- Servers must be https (plain http only for localhost).
- Any program or web page can hand the app a link of its scheme (`otti-desktop://`), so a link never
  makes it load an address: a chat link opens a chat only on a server the app keeps and you are
  signed in to, in that server's own web app, and any other link only shows the window.
- Official releases also lock Electron's fuses (no `NODE_OPTIONS` or `--inspect`, the app only from
  its integrity-checked archive). Cookie encryption stays off: the window keeps no cookies, and on
  macOS it would ask the keychain on the first request.

## License

MIT License: see [LICENSE](LICENSE). The Octomerge and Otti names and logos are trademarks that the
license doesn't grant: a build that you distribute needs names and icons of its own (`productName` in
`package.json` and in `electron-builder.yml`, and `assets/icons`).

The app's packaged builds include Electron (MIT License) and Chromium, whose licenses ship with them,
and the open-source libraries its build bundles, under their own licenses.
