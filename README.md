<div align="center">

<img src="brand/logo.svg" alt="" width="72">

# Literacy

**Open-source notes, wikis and databases.**<br>
Write offline and keep your notes on your computer, without an account.<br>
Connect to a shared server to build a wiki and plan projects with your team.

[Work locally](#work-locally) · [Work with a team](#work-with-a-team) · [Mobile](#on-your-phone) · [Run a server](#run-it-yourself) · [AI agents](docs/agents.md) · [Support](#support-and-questions) · [Discord](https://discord.gg/Te9xsHqrX3)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/hero-dark.webp">
  <img src="website/assets/shots/hero-light.webp" alt="A private Kyoto itinerary with travel notes and a packing checklist, alongside a team wiki in the sidebar" width="900">
</picture>

</div>

## Work locally

Keep a journal, link reading notes or plan a trip with a packing list and a calendar. Create separate workspaces for different projects. No server setup or Docker required.

[Install Literacy Desktop](desktop/README.md#install-and-connect) and choose **Work on this computer**. Use **Literacy → Local Backups** to review [automatic backups](desktop/README.md#local-backups-and-recovery) or choose a different drive.

## Work with a team

Keep drafts private, share a project plan and edit it together in real time. Open your team’s server in a browser or connect the [desktop app](desktop/README.md#install-and-connect).

<p align="center">
  <img src="docs/media/live-collaboration.gif" alt="Two people editing a launch plan together, with each person’s cursor and changes visible to the other" width="900">
</p>

The same desktop app works offline and with your team. Switch in **Settings → Local or server**. To [copy a workspace](docs/workspace-files.md) between them, export and import a `.literacy` file. The copies don’t sync.

## On your phone

Check a list, capture an idea or update a shared board. Open your Literacy server in a mobile browser or [build the iPhone and Android apps from source](mobile/README.md). Workspaces stored only on your computer stay there.

<p align="center">
  <a href="docs/media/mobile.webp"><img src="docs/media/mobile.webp" width="470" alt="A Kyoto itinerary on iPhone alongside a shared trip board on Android."></a>
</p>

## Run it yourself

If you have a [server release](docs/deploy.md#docker-compose-self-hosting), save its `compose.yaml` in a new folder, create a `data` directory there and run `docker compose up -d`. To build from source, use Git and Docker Compose.

```bash
git clone https://github.com/literacy-ai/literacy.git
cd literacy
mkdir -p data
docker compose up -d --build
```

Visit [localhost:18370](http://localhost:18370) to open your personal workspace. To keep personal and work notes separate, choose **New workspace** from the workspace menu.

**Keep this setup local.** Anyone who can reach it can open your notes. For a shared server, [configure HTTPS, access controls and OpenID Connect](docs/deploy.md#shared-sign-in) with Google, Keycloak or another compatible provider.

## What you can do

<p align="center">
  <a href="website/assets/shots/search-light.webp"><img src="website/assets/shots/search-light.webp" alt="Search results with matching text and filters" width="49%"></a>
  <a href="website/assets/shots/commands-dark.webp"><img src="website/assets/shots/commands-dark.webp" alt="The command palette showing actions for the current page and their shortcuts" width="49%"></a>
</p>

<p align="center">
  <a href="website/assets/shots/board-light.webp"><img src="website/assets/shots/board-light.webp" alt="Trip tasks grouped by status on a board" width="49%"></a>
  <a href="website/assets/shots/table-dark.webp"><img src="website/assets/shots/table-dark.webp" alt="The same tasks in a table with owners and priorities in dark mode" width="49%"></a>
</p>

- **Organize your notes.** Type `/page` to create a child page or `@` to link to an existing one. Removing a link leaves the page intact.
- **Track projects.** View the same database as a table, board, calendar, list or gallery. Each linked view can keep its own filters, sorts and grouping.
- **Review changes.** Restore earlier versions from page history. On a shared server, discuss changes in comments and mention teammates.
- **Find pages and actions.** Search pages, database rows and commands with **Cmd+K**. Type `>` first or press **Cmd+P** for commands only. Use **Ctrl** on Windows and Linux.
- **Bring your notes.** Select several files together in **Settings → Import & export**. Keep related files in one ZIP to preserve links, folders and [Notion relations](docs/notion-import.md).
- **Take your work with you.** Export a page as Markdown or PDF. Choose **Include subpages** to bring along its readable children.
- **Connect AI agents.** Through your server’s [MCP connection](docs/agents.md), your agent can read, write and organize content across your workspaces with your permissions.

## Updating Literacy

**Desktop** checks GitHub Releases for updates, even when you use only local workspaces. Restart when prompted or quit normally. The app backs up local data before upgrading the database. [Source builds](desktop/README.md#build-from-source) need a rebuild.

**Docker Compose.** Wait for edits to sync and [back up your server](docs/deploy.md#backups). Keep the database volume and `data` folder. For the release Compose file, run these commands in the installation directory.

```bash
docker compose pull literacy
docker compose up -d --no-deps --wait literacy
```

For a source installation, update the checkout and rebuild.

```bash
git pull --ff-only
docker compose up -d --build
```

Literacy applies database changes on startup. In a connected app, use the green update button or check **Settings → About**.

[Upgrades and rollback](docs/deploy.md#upgrades-and-rollback) · [Desktop app updates](desktop/README.md#updates)

## Guides

- [Install and connect the desktop app](desktop/README.md#install-and-connect)
- [Connect Claude, ChatGPT and other MCP clients](docs/agents.md)
- [Host one or more workspaces](docs/deploy.md#workspaces-and-access)
- [Back up and restore your server](docs/backups.md)

## Support and questions

[Chat on Discord](https://discord.gg/Te9xsHqrX3) · [Search issues](https://github.com/literacy-ai/literacy/issues?q=is%3Aissue) · [Ask a question](https://github.com/literacy-ai/literacy/issues/new?template=question.md) · [Report a bug](https://github.com/literacy-ai/literacy/issues/new?template=bug.md)

[Report security issues privately](SECURITY.md). Keep passwords and private workspace data out of public issues and Discord.

## Contributing

[Read the contribution guide](CONTRIBUTING.md) to set up a development environment, run tests and submit changes.

## License

[MIT](LICENSE)

Literacy is an independent project. It is not affiliated with, endorsed by or sponsored by Notion Labs, Inc. "Notion" is a trademark of Notion Labs, Inc., used here only to describe compatibility and familiarity.
