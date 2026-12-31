# Literacy Desktop

One app lets you write offline or connect to a [Literacy server](../README.md#run-it-yourself). You can switch later without reinstalling. No Docker, database setup or server account is required to work locally.

## Install and connect

Choose your operating system and processor on the website or in **Settings → Download desktop app** in the browser. Both download the official installer directly from [GitHub Releases](https://github.com/literacy-ai/literacy/releases). If there is no desktop release yet, [build from source](#build-from-source).

| Platform | Installation |
| --- | --- |
| macOS | Open the disk image, drag **Literacy** to **Applications** and launch it. |
| Windows | Run the Literacy installer. It installs for the current user. |
| Linux | Save the AppImage as `Literacy.AppImage` in a writable folder, make it executable and open it. Keep the filename stable for pinned shortcuts. |

The macOS and Windows apps aren’t signed with a publisher certificate yet, so both systems show a warning the first time. Download only from the links above. You can compare the file with `SHA256SUMS` on the release page.

- **macOS:** Open Literacy once and close the warning. Go to **System Settings → Privacy & Security**, scroll to **Security** and click **Open Anyway**. The button stays for about an hour after you try to open the app.
- **Windows:** If SmartScreen appears, click **More info → Run anyway**. Smart App Control in Windows 11 can block unsigned apps with no such option. In that case, use Literacy in the browser.

Local discovery checks `localhost:18370` only. Include the port in the server address if you changed it. Remote servers require HTTPS. Connect only to a server you trust.

- To work offline, choose **Work on this computer**. To join a team, choose **Connect to a server**, enter its address and click **Connect**. Use **Back** or press **Esc** to return to the two choices.
- For Google or another OpenID Connect provider, choose **Continue**. Sign in using your default browser on the same device. Literacy reopens your workspace automatically. You can close the confirmation tab.
- Open **Settings → Local or server** to view, copy or change the address. Your current workspace stays open until the next server loads a workspace or sign-in screen. Press **Esc** to cancel.
- Each server address, including its port, has separate cookies and preferences. On Windows and Linux, press **Alt** to reveal the menu with **Literacy → Local or Server…**.
- If the connection drops while editing, leave the window open until changes sync.

## Local workspaces

| Platform | Build requirements | Location of local data |
| --- | --- | --- |
| macOS, Apple silicon or Intel | Xcode command line tools | `~/Library/Application Support/Literacy Desktop/OnDevice` |
| Windows x64 or Windows 11 on Arm | Use a licensed Visual Studio C++ developer prompt with the x64 CRT in `VCToolsRedistDir`. The build copies Microsoft-signed [redistributable libraries](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files) beside PostgreSQL. On Arm only PostgreSQL uses [x64 emulation](https://learn.microsoft.com/en-us/windows/arm/apps-on-arm-x86-emulation). | `%LOCALAPPDATA%\Literacy Desktop\OnDevice` |
| Linux x64 or Arm64 | A glibc desktop with libstdc++, OpenSSL 3, Kerberos, zstd, lz4, zlib, AppImage support and the Electron sandbox enabled | `$XDG_CONFIG_HOME/Literacy Desktop/OnDevice` (defaults to `~/.config`) |

- Working locally starts the regular Literacy backend and a private database for your OS user. Both stop when the last local window closes.
- Choose **Connect** to use an existing server. The local backend and database stay stopped.
- With one window open, click the workspace name in the sidebar. Choose **Work on this computer…** to go local, or **Connect to a server…** to go back. The app suggests the last server you used.
- **Settings → Local or server** shows where you are and lets you switch. The app menu also has **Literacy → Local or Server…**, whatever web version the connected server runs.
- On this computer, pages stay private to your OS account. Sharing, invitations and agent connections are hidden. Lock your screen when you step away.
- To move a copy, export a `.literacy` archive in **Settings → Import & export** and import it at the destination. Keep the archive private. Changes do not sync between copies.

### Local backups and recovery

Open **Literacy → Local Backups** to see the last copy, choose a private folder or change the storage limit. On Windows and Linux, press **Alt** for the app menu.

- The app checks every 15 minutes and on clean shutdown. It backs up the local workspaces together once a day when the database changes. It also takes a separate copy before a schema upgrade. If that copy fails, the upgrade stops.
- The default folder is `Literacy Backups` next to `OnDevice`. Copies include the private database key, port and attachments. They are unencrypted. Use a private folder on a different drive to protect against device loss. Changing the location leaves earlier copies in place.
- The app keeps up to seven days of daily copies and one upgrade copy. The 5 GiB default budget covers stored data, excluding file system overhead and temporary staging. The latest daily and upgrade copies stay protected even if they exceed the budget together. A single copy larger than the limit needs a higher setting.
- A new backup needs space for another database and any new files, with 5 GiB left free. Unchanged attachments can share space with earlier backups on drives that support hard links. Treat backup files as read-only.
- The app uses [pg_basebackup](https://www.postgresql.org/docs/18/app-pgbasebackup.html) and checks the database and attachment files before rotating copies. The [file verifier](https://www.postgresql.org/docs/18/app-pgverifybackup.html) uses the manifest. Literacy checks the version-specific control file against its SHA-256 entry separately. Full recovery and transaction log replay are tested in the packaged suite, not on every backup.
- A failed backup leaves the previous copy available. A failure at quit appears on the next local launch. Pending editor drafts belong to the editing profile. They are outside the database backup.

To restore a copy on the same platform and processor, use a compatible desktop build. For rollback, use the pre-upgrade copy and the previous build.

1. Quit Literacy and wait for PostgreSQL to stop. Move the current `OnDevice` folder to a private location so you can return to it.
2. In `Literacy Backups`, open the database folder and the desired dated folder. Check `backup.json` for the time and upgrade flag. Copy its entire `OnDevice` folder to the empty location above, preserving private permissions. On macOS, use `cp -pR`.
3. Reopen Literacy. Check your workspaces, search and attachments before resuming edits. Changes after the backup remain in the folder you moved aside.

Local workspaces and servers use the same migrations. Each applies pending changes in one transaction. Literacy refuses unknown migrations, incompatible database versions and incomplete stores missing required paths.

Before switching PostgreSQL major versions, test a separate [database upgrade](https://www.postgresql.org/docs/17/upgrading.html) on each platform. Never relabel the existing data directory.

## Pages and tabs

Choose **File → New Window** to work in two workspaces side by side. Windows share your sign-in and server. Each has its own tabs and workspace switcher. Close the other windows before changing servers.

Closing the last tab leaves Literacy open with **Search pages and commands** and, if you can create pages, **New page**. In **Settings → Preferences → Open on start**, choose **Last visited page** or **Empty workspace**. Closing every tab also clears the last page.

| Action | macOS | Windows and Linux |
| --- | --- | --- |
| New window | Cmd+Shift+N | Ctrl+Shift+N |
| Search pages | Cmd+K | Ctrl+K |
| Run a command on the open page or preview | Cmd+P | Ctrl+P |
| New page inside the current page | Cmd+N | Ctrl+N |
| Pick a page for a new tab | Cmd+T | Ctrl+T |
| Close the active tab | Cmd+W | Ctrl+W |
| Reopen a closed tab | Cmd+Shift+T | Ctrl+Shift+T |

**New page** and **New database** create a child of the editable page or preview in front. With no page open, both use the root of Private. **New private page** always uses that root. On a fresh page, click **Database** to turn the page itself into a table.

Press **Esc** to cancel the picker without creating a tab. In a browser, turn on **Show page tabs** in Preferences to use the strip. Use **+** to pick a page. The browser keeps its own tab and window shortcuts.

## Notifications

Mentions, replies and other Inbox items can show as system notifications while a Literacy window is open, even in the background or minimized. Click one to bring that window forward at the item. If you quit Literacy, they stop until you open it again.

The app icon shows when your Inbox has unread items:

| Platform | Unread badge |
| --- | --- |
| macOS | A count on the Dock icon, up to 99+ |
| Windows | A red dot on the taskbar button |
| Linux | A count on the launcher icon, on desktops that support launcher badges |

- Turn notifications on or off in **Settings → Notifications**. Mutes there apply to the desktop app too.
- To silence Literacy system-wide, use **System Settings → Notifications** on macOS, **Settings → System → Notifications** on Windows or your desktop’s notification settings on Linux.

## Build from source

Use Node.js 24 and npm on the target operating system and processor. See [platform requirements](#local-workspaces). From the repository root run

```sh
npm ci
cd desktop
npm ci
npm test
npm run build
npm run test:packaged
```

- The build compiles the shared web app, bundles the server and verifies pinned PostgreSQL 17 and PostgreSQL 18 backup tools. The installer is in `desktop/dist`.
- `npm test` and `npm run test:packaged` run without opening windows. The latter checks the packaged local server, shutdown, backups and recovery using temporary profiles. Set `LITERACY_TEST_POSTGRES=1` for the database recovery tests in `npm test`.
- GitHub’s desktop build [splits the suite across six runners](../.github/RELEASING.md#desktop-releases). **`npm run test:packaged:interactive` opens and focuses real app windows.** Only run it on a dedicated, unlocked desktop.
- For an upgrade check, set `LITERACY_UPGRADE_FROM` to the previous build’s absolute `desktop/dist` path before running the interactive suite. The test reopens the same disposable profile with the candidate and checks server sign-in, a local note and an uploaded file. Test the OS installer separately.
- With no release settings, the Mac app uses an ad hoc signature and the Windows app is unsigned. Source builds require rebuilding to update the installed app.
- `npm start` runs the development shell against a server. Quit other copies first. Use a packaged build to test local workspaces.
- Linux needs Chromium sandbox support. If the AppImage cannot run with the sandbox enabled, use the web app.

## Updates

Official builds check GitHub Releases 15 seconds after launch and every hour. The app downloads and verifies updates automatically, even before sign-in. Changing workspace servers leaves the update source unchanged.

- **Settings → About → Check for updates** checks the app and, if connected, the server. **Literacy → Check for Updates** does the same.
- **Restart to update** installs the verified download after edits sync and the local database stops. You can also let it install on a normal quit.
- **Reload to update** refreshes a connected server’s web interface. The app checks it every five minutes and when you reconnect or return.
- **On a Mac, unsigned builds can’t replace themselves.** When a new version is out, Literacy offers a link to its disk image. Quit Literacy, replace the app in **Applications** and choose **Open Anyway** again. Your notes and settings stay in place. Windows and Linux builds update on their own.
- Offline work continues when an update check fails. Choose **Try again** or wait for the next check.

### Compatibility

- **Connected workspaces** load the interface provided by the server. Desktop and server versions can differ.
- **Local workspaces** use the interface, backend and database bundled with Desktop. They update together.
- **Source builds** need a one-time manual installation of an official release to receive GitHub updates. Sync edits and quit Literacy before replacing the app. Keep the application data folder.

See the [desktop release guide](../.github/RELEASING.md#desktop-releases) for signing and publication.
