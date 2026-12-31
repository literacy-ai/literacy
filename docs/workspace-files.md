# Copy a Literacy workspace

You can copy a workspace between servers or between your computer and a server with the [desktop app’s local workspace option](../desktop/README.md#local-workspaces).

1. Open the workspace you want to copy and wait for your edits to finish saving.
2. In **Settings → Import & export → Export workspace**, select **Download .literacy**.
3. Open the destination. In **Literacy Desktop**, use **Settings → Local or server** to switch. In **Settings → Import & export → Literacy**, choose the file without unpacking it.
4. Select **Open workspace**. Check your pages, files and database views before inviting anyone or retiring the original.

Each import creates a new workspace. You own it and have sole access at first. Existing workspaces stay in place. Changes don’t sync between copies.

**Keep the file private.** It is unencrypted. It may contain private notes, deleted pages, earlier versions, comments and files.

Property recovery history and private ownership records for former members stay on the original server. Full server backups include them. Restore any deleted or converted columns you want in the copy before exporting.

## What comes across

- Pages you can read, including nested pages, templates, editor formatting, page settings, icons, covers and favorites.
- Databases, rows, property types, views, saved filters and sorts, and relations within the copy. Personal filter, sort and grouping changes stay in your tab until reload unless you choose **Save for everyone**.
- Attachments stored on the server. External images and embeds remain external.
- Comments and replies, versions of pages you can edit, and Trash items you can restore. The destination’s Trash retention policy applies to the original deletion dates.
- Page links and mentions within the copy. Unavailable targets stay unavailable. A shared page whose parent is inaccessible becomes a private root. Individually shared rows go into a private table called **Shared rows**, with their properties and a new default view.

The exporting account maps to the importing account. Other people’s contributions remain, but their account references are disconnected and can display as unknown. Invite people again if needed. Review workspace pages before inviting members, who will have full access to shared roots by default. Private and restricted content stays restricted.

Pages with sharing unlinked from their parent start with access for the importer only. Inviting someone to the parent won’t give them access to those pages.

The file excludes account records, credentials, invitations, individual sharing grants, server settings and notification history. Use an [encrypted server backup](backups.md) to restore all workspaces and their access rules together.

## Access and other formats

- On a server, sign in as a workspace owner or member. The destination account must be allowed to create a workspace. Guests and agent tokens cannot transfer workspaces. On the demo, imports are off, but a guest can export their own sandbox.
- For Markdown and CSV ZIP files, use the Markdown importer. It adds pages to the open workspace. Renaming a ZIP does not convert its contents.
- See the [size limits](backups.md#portable-export-limits). If a file is damaged or uses an unsupported version, the import fails without creating a partial workspace.

## File format, version 1

A `.literacy` file is a ZIP archive. You can inspect a copy with any ZIP reader. The JSON files use UTF-8. Timestamps are Unix milliseconds.

| Entry | Contents |
| --- | --- |
| `workspace.json` | Manifest with `format` set to `literacy`, `version` set to `1`, workspace name and icon, exporting user ID, source origin, pages and attachments |
| `documents/<page-id>.json` | Current document for a page with `document: true`. Contains a ProseMirror content tree, comment threads and block edits |
| `history/<version-id>.json` | One document per entry in the page’s history, using the same layout |
| `attachments/<name>` | Original bytes under the stored filename. File blocks carry display names |

The manifest stores page hierarchy, database schemas, row values, placement, appearance and version metadata. Each attachment lists the pages that grant access to it. The importer assigns new page, version and upload IDs, then rewrites structured references. Text and code samples stay literal.

See the [manifest and document schemas](../server/features/workspaceArchive.ts) and [editor schema](../shared/schema.ts) for the field definitions.
