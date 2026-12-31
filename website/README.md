# Literacy website

The marketing site for Literacy: one static page in plain HTML, CSS and a little JavaScript. No build step and no dependencies at run time.

```
website/
  index.html        the page
  styles.css        all styles (light and dark follow the system setting)
  main.js           small enhancements: view tabs, videos, copy buttons
  favicon.svg, apple-touch-icon.png
  assets/
    logo.svg        the brand mark
    og.png          social preview (a copy of brand/social-preview.png)
    shots/          screenshots, 2x WebP, -light and -dark, plus manifest.json with sizes
    video/          short MP4 loops (H.264), -light and -dark
  scripts/
    capture.mts     makes every screenshot and video from a running Literacy server
    review.mts      opens the site in Chromium and saves review screenshots
    review/         review screenshots (gitignored)
```

## Preview locally

Any static file server works. From the repository root:

```bash
python3 -m http.server --bind 127.0.0.1 -d website 8080
```

Or run the review script, which serves the site itself and checks it:

```bash
npx tsx website/scripts/review.mts --sections
```

It opens the page at 1440 px and 390 px wide, in light and dark, saves the whole page to `website/scripts/review/` in parts from top to bottom (`1440-light-1.png`, `1440-light-2.png` and so on, because a single capture of a page this tall came out with sections repeated or out of order), plus one shot per section with `--sections`. It fails on broken images, sideways scrolling or console errors. It uses port 4320; pass `--port` to change it (4300 to 4330).

## Desktop downloads

- **Download app** opens the macOS, Windows and Linux chooser. It links to six installers in the latest GitHub release. Without JavaScript, visitors get a link to the release instead.
- The macOS and Windows tabs explain the warning for unsigned apps. Remove each note once that system’s installers are [signed](../.github/RELEASING.md#unsigned-releases). The [web app’s download page](../web/src/components/DesktopDownloads.tsx) has the same note.
- Previews check the links against the [desktop asset names](../desktop/app/releaseAssets.mjs) without contacting GitHub. With `--sections`, look for `*-downloads.png` in `website/scripts/review/sections/`.
- Publish the website only after all six installers are public. The publication check blocks until they are. The [web app’s download page](../web/src/components/DesktopDownloads.tsx) links to the same files. Future desktop versions need no site edits or server upgrades.

## Website checks and publication

The **Website** workflow checks relevant pull requests and pushes to `main`. It runs Chromium against a fresh directory containing the public page and its assets. Scripts for capturing screenshots, the screenshot manifest and review output stay out of the deployment.

To check a draft locally with Node 24, run `node website/scripts/review.mts --stage "$(mktemp -d)/site"` from the repository root. Staging skips screenshots. The publication workflow adds `--verify-downloads` to check all six GitHub URLs using anonymous HEAD requests. Missing installers block publication.

1. Choose GitHub Actions as the [Pages source](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages). Restrict the `github-pages` environment to `main` and require approval.
2. When ready to publish, set the repository variable `WEBSITE_PUBLISH` to `enabled`. [Automatic releases](../.github/RELEASING.md) then publishes pending site changes on pushes to `main`, subject to environment approvals. When the same push releases Desktop, the site waits for its installers.
3. For a manual run, choose **Actions → Website → Run workflow** on `main`. Leave **Publish the checked site to GitHub Pages** unchecked for a rehearsal. To publish, check the box and approve the deployment after reviewing the commit. If `main` moves, start a new run.

## Re-capture the screenshots

`capture.mts` starts a Literacy server from any checkout with the full sample content, signs in the fictional sample people (Maya Chen, Sam Rivera, Alex Kim), adds the extra pages, comments, inbox items and shares the shots need, and saves light and dark screenshots to `assets/shots/` and videos to `assets/video/`. Each run uses a new, temporary data folder.

Run it against a clean copy of the commit you want to show, not a working tree that is being edited:

```bash
mkdir -p /tmp/lit && git archive HEAD | tar -x -C /tmp/lit
ln -s "$PWD/node_modules" /tmp/lit/node_modules
npx tsx website/scripts/capture.mts /tmp/lit --build
```

Options:

- `--port 4310`: the server port (4300 to 4330). The script stops if the port is busy.
- `--build`: run `npm run build` in the app folder first (it also builds when `dist/` is missing).
- `--only hero,board` captures just the requested shots. Available names include `hero iphone android editor slash comments share inbox search commands import templates agents board table calendar list peek gallery sidebar collab agent`.
- `--keep-data`: keep the temporary data folder.
- `--sync-html`: only copy the image sizes from `assets/shots/manifest.json` into `index.html`.

Install Playwright’s browsers with `npx playwright install chromium webkit`. The iPhone and Android shots use the mobile app’s layout and user agent in emulated WebKit and Chromium. Capture both with `--only iphone,android`. The site adds the device frames. The README uses a screenshot of the rendered `.phones` element at desktop width.

Videos need `ffmpeg` on the `PATH`. Without it the script saves only the poster images, and the page shows those. After every run the script updates the `width` and `height` of the images in `index.html`.

Look at the new images before publishing them.

## Rules for the copy

- Give offline notes and shared work equal weight. Call the choices Local and Server. Both use the same desktop app. Mobile apps connect to a server.
- Link “Download app” to `#desktop` and “Run it yourself” to `#self-host`. Keep GitHub and Discord in the navigation at every width.
- Open links that leave the site in a new tab, with `target="_blank" rel="noopener" aria-describedby="new-tab"`. Installer downloads and links within the page stay in the same tab.
- Notion is a trademark of Notion Labs, Inc. Use the name only to describe and compare. No Notion logos, screenshots or copy. Keep the footer disclaimer.
- No real people's names or details. Screenshots use the fictional sample people.
