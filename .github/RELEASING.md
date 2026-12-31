# Testing and releases

| When | What GitHub Actions runs | What ships |
| --- | --- | --- |
| Branch push or pull request | Typecheck, build, unit tests, client tests and Chromium smoke tests | Nothing |
| Pull request affecting the website or native mobile app | Website review or unsigned mobile builds | Nothing |
| Push or merge to `main` | [Automatic releases](workflows/automatic.yml) plans changes, runs CI once and checks each selected build | Enabled components with pending changes |
| Run **Automatic releases** manually | Read-only comparison with published versions | Nothing |
| Run **CI** manually | Full browser suite on one or all engines. Releases don’t run it, so run it before a release when the change is risky. | Nothing |
| Run **Release Literacy** | CI plus both server images, demo, database upgrade and backup recovery | Server image and Compose file if approved |
| Run **Release Literacy** with both dry run and rehearsal checked | One shared CI run, server images, six desktop targets, both mobile builds and website review | Nothing |
| Run **Literacy Desktop** | CI plus six native builds, each checked to open a local workspace | Installers and update manifests if approved |
| Run **Website** | Staged site review including downloads | GitHub Pages if approved |

The workflows stop at publication. Each operator chooses when to pull images and update a server. GitHub Actions has no access to the live installation.

## Release from a pull request

1. Open a PR. Leave it unlabeled for a patch. For a bigger change add `release:minor` or `release:major` before merging. Create these optional labels once in the repository.
2. Merge to `main`. The workflow waits one minute when publishing is enabled so nearby merges can share a run. A newer merge takes over if the tested commit is out of date. Direct pushes to `main` follow the same rules.
3. Check the **Automatic releases** summary. It lists the comparison commit, candidate versions and enabled outputs. A manual run of this workflow only previews the plan.
4. Review any required environment approvals. For hands-off releases, restrict the signing and publishing environments to protected `main` and configure their approval policies accordingly.

| Output | Version | Typical changes | Repository variable to enable |
| --- | --- | --- | --- |
| Server with Web | `vX.Y.Z` | Editor, backend, shared code, server image or Compose | `SERVER_RELEASES=enabled` |
| Desktop | `desktop-vX.Y.Z` | Electron, bundled database, or anything that changes the bundled web app and backend | `DESKTOP_RELEASES=enabled` after [signing setup](#desktop-releases) or the [unsigned setup](#unsigned-releases) |
| Mobile | `mobile-vX.Y.Z` | Native apps and bundled launcher | `MOBILE_RELEASES=enabled` after [Android signing setup](../mobile/README.md#enable-github-releases) |
| Website | No version | Published site and assets | `WEBSITE_PUBLISH=enabled` after [Pages setup](../website/README.md#website-checks-and-publication) |

All switches default to off. Releases work from a private repository too, and become visible when it turns public. Pages requires a public repository. **Setting a switch opts that component into automatic publication on the next push to main.** Clear its variable to pause. Manual build and rehearsal workflows remain available. Mobile publishes an Android APK and tagged source for iPhone. It never submits to stores.

### How selection works

- Each output starts with a first release. Afterward, compare the full Git tree against the latest stable release tag for that component or the last successful Pages deployment. A skipped run, a failed check or another component shipping cannot erase pending changes.
- [Build inputs](scripts/inputs.mjs) include dependencies, build files, native resources and shipped documentation such as `docs/agents.md`. Deletions and both paths of a rename count. Unknown inputs select all components. Update the map and [tests](scripts/inputs.test.mjs) when adding build dependencies.
- Ordinary docs, tests and fully reverted changes create no new releases. A later merge can still pick up earlier changes awaiting publication.
- Versions advance separately from the last tag, with the checked-in package version as a minimum. An unlabelled desktop fix after `desktop-v1.2.3` produces `desktop-v1.2.4`. The largest requested bump wins for each affected component across grouped PRs. Build jobs set versions in disposable checkouts, without committing version bumps.
- An open PR covers its branch pushes. Main and releases run normal CI with Chromium smoke tests. The full browser suite (Chromium, Firefox and WebKit) is a manual **CI** run. Each selected build also has its own checks.
- After a failure, inspect the job log. Rerun all jobs at the current main revision to recompute the plan. If a tag, draft or registry upload was partially created, inspect it before retrying. Missing history or an unpublished stable tag stops planning. Never move a shipped tag.

## Rehearsals

Combined rehearsals in private repositories keep builds as private Actions artifacts for one day. They include Docker archives, test installers, an iOS Simulator app and a debug APK. They use no publisher credentials, tags, registry pushes or website deployments. A regular dry run keeps no builds.

After fixing a build, enter its name in **Retry specific builds** to check just those targets, for example `server,linux,win`. This skips the shared test suite. Leave the field empty for the full rehearsal. Partial checks cannot publish.

Protect main and release tags when repository rules are available. Require **Typecheck and build**, **Desktop and mobile tests** and **Smoke tests (Chromium)** on pull requests. Leave the path-filtered jobs optional. Restrict signing and publishing environments to trusted maintainers on main.

## Server releases

1. Run **Actions → Release Literacy** on `main`. Choose `patch`, `minor` or `major`. A first minor release creates `v0.1.0`. Leave the dry run checked to test without publishing. A dry run can read the previous image.
2. Review the version and commit. To enable distribution, including automatic releases, set the repository variable `SERVER_RELEASES` to `enabled`. Leaving it unset prevents publication.
3. Start a new run with the box cleared. The workflow verifies main, loads the tested Linux amd64 and arm64 images, publishes a versioned index, attaches `compose.yaml` to the GitHub release and promotes the same digest to `ghcr.io/literacy-ai/literacy:latest`. The image tag omits the `v`.
4. Confirm the digest in the release notes. Each operator decides when to [update their installation](../docs/deploy.md#upgrades-and-rollback). Open tabs can still request the previous release’s hashed web assets.

GitHub creates new packages as private, and no workflow changes that. Make the `literacy` package public in the organization’s package settings when the repository goes public.

If main moved, start a new run. If a version already exists, inspect the registry and release before retrying. Never replace a shipped version. If only promotion failed, verify the versioned digest before repairing `latest`. Server releases leave GitHub’s **Latest** release for Desktop.

## Desktop releases

**Actions → Literacy Desktop → Run workflow** defaults to a dry run. It builds and tests the same app for local and server use on macOS, Windows and Linux, each on x64 and Arm64. A dry run uses no publisher credentials, uploads no installers and creates no tags. Native runners may consume Actions minutes.

Each of the six builds opens a local workspace in the packaged app, starts the bundled PostgreSQL, closes live connections and verifies shutdown. Shared desktop unit tests run in CI. A targeted retry runs just the selected platforms.

The fuller desktop checks (native updates, keyboard and window behavior, sign-in, backups, recovery, upgrades and server switching) run locally with `npm run test:packaged:interactive` in `desktop`. See the [desktop guide](../desktop/README.md) for the upgrade check.

### Before the first public release

1. Run a dry run. Check all six jobs. Test installation, backup recovery and upgrades on each supported system before offering downloads.
2. Review the public publisher names and redistribution rights for bundled software. Use dedicated release credentials. Certificate details can identify the publisher.
3. Protect the signing environments below and `desktop-release` with review and access restricted to `main`. Dry runs skip the signing environments.

| Environment | Variables | Secrets |
| --- | --- | --- |
| `desktop-sign-mac` | `DESKTOP_PUBLISHER` (Developer ID Application certificate SHA-1 fingerprint), `MAC_API_KEY_ID`, `MAC_API_ISSUER` | `DESKTOP_CERTIFICATE` (base64 P12), `DESKTOP_CERTIFICATE_PASSWORD`, `MAC_API_KEY` (App Store Connect P8 contents) |
| `desktop-sign-win` | `DESKTOP_PUBLISHER` (full certificate subject as printed by PowerShell) | `DESKTOP_CERTIFICATE` (base64 PFX), `DESKTOP_CERTIFICATE_PASSWORD` |
| `desktop-sign-linux` | None | None |

### Unsigned releases

You can publish before you have Apple and Windows certificates. macOS apps then get an ad hoc signature, which Apple silicon requires, and Windows apps stay unsigned. Neither names a publisher, and both systems warn users on first launch.

1. Create the `desktop-release` environment, restricted to `main`.
2. Leave every setting for `desktop-sign-mac` and `desktop-sign-win` in the table empty.
3. Set the repository variable `DESKTOP_UNSIGNED=enabled`.
4. Do a dry run, then follow [Publishing a desktop version](#publishing-a-desktop-version). Never upload installers built on your own computer.

Each system is checked separately. A complete certificate always signs. A partial one fails the build, and so does a missing one without `DESKTOP_UNSIGNED`. If only one system has a certificate, set the variable on the other one’s signing environment instead of the whole repository.

| System | Updates while unsigned | When you add a certificate |
| --- | --- | --- |
| macOS | The app checks the release manifest and offers a download link. macOS only replaces an app with one from the same publisher. | Users install the first signed version by hand. Later versions install themselves. |
| Windows | Automatic. The installer must match the hash in the release manifest. | The first signed version installs automatically. After that, the app accepts only that publisher. |
| Linux | Automatic | No change |

Once both certificates work, delete `DESKTOP_UNSIGNED` and remove the notes about warnings from the [website](../website/README.md#desktop-downloads) and [desktop guide](../desktop/README.md#install-and-connect). Never go back to unsigned builds: installed signed apps on macOS and Windows would reject them.

### Publishing a desktop version

1. Finish the signing and upgrade checks above. Automatic builds use the planned Desktop version. A manual release selects the next patch or a higher version explicitly set in the package and lockfile.
2. Set `DESKTOP_RELEASES=enabled`. Merge a change or run **Literacy Desktop** on `main` with the dry run box cleared.
3. Approve signing if prompted. Signed macOS builds submit the app and disk image to Apple. The jobs test the packaged apps and stage only the installers and Mac update ZIPs. Approve publication if prompted after all jobs pass.
4. The final job checks the target commit and version again, writes six update manifests and publishes the assets and SHA-256 checksums. If a run fails, inspect any draft and tag before retrying. Never replace a shipped version.
5. Verify the downloads against the checksums and try an upgrade. After the first successful release, update the installation note in the [desktop guide](../desktop/README.md#install-and-connect).

Reserve GitHub’s **Latest** release for Desktop. The website, browser download page and updater use stable asset names there. Each update downloads from the exact version named in its manifest. Server releases keep their own container `latest` tag.

### Desktop and server compatibility

- Test the new desktop with a previous server and the new server with a previous desktop. Check sign-in, opening a workspace, switching servers and checking for updates.
- Keep the `LiteracyDesktop/1` marker, login and workspace readiness checks, desktop sign-in endpoints and existing preload events working. Detect optional capabilities before using them. Connected workspaces use the server’s own interface and API.
- Local mode ships its own matching server and web interface. Run the local data upgrade check separately from connected mode.
