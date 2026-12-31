# Import from Notion

For a project with related databases, export their nearest common parent as **HTML**. Turn on **Include subpages**, keep folders for subpages and include files. This gives Literacy the best chance of matching the rows to one another.

1. Choose the workspace in Literacy. Use a temporary workspace for a first pass.
2. Open **Settings → Import & export → Notion**. Keep **Import as private** checked until you have reviewed the result. Clearing it gives workspace members access to the imported tree, including personal pages in the archive.
3. Drop the original ZIP into the dialog. Leave the files inside it. Check the [import limits](#import-limits) for large exports.
4. Read the warnings. Open a nested page and check one record in each database. Compare the items below against Notion before sharing.

Each upload creates a new copy. Importing another ZIP will not update an earlier import. Relations can only resolve between rows in the same import.

## What to check

| Item | Expected result | Check after import |
| --- | --- | --- |
| Pages | Nested pages, row bodies and local page links | Repeated titles, missing destinations and external cover links |
| Text | Headings, formatting, code, lists, tasks, quotes, callouts and equations | HTML carries more formatting, toggle structure, colors and icons than Markdown. Notion's toggle headings become regular headings with their content nested below. Every heading folds in Literacy |
| Layout | Simple tables stay tables. Side-by-side columns stack in reading order | Column layout, custom icons and complex nested blocks |
| Files | Included images, audio, video and files use local storage. Recognized file properties add local files to the row page | Open a file and check its contents. External URLs can expire |
| Database fields | HTML can describe field types and choices. CSV types are inferred from values | Empty properties, dates, time zones, currencies, labels with commas and unused choices |
| Relations | Links to identifiable rows in one destination database become relations | Check both directions. A whole-workspace ZIP can omit the relationship itself |
| People | Unambiguous names or email addresses can match existing accounts. Unmatched people stay as text | Check names before assigning work. Importing does not invite anyone |
| Formulas and rollups | Exported results are snapshots | Changes to inputs will not recalculate those values |
| Views | Data opens as a table. A linked database with one status field can also get a generated **By status** board | Check grouping, default status choices, order, filters, sorts and hidden properties. Rebuild other views as needed |
| Sharing | The destination chosen in Literacy controls access | Recreate sharing deliberately. Notion membership, permissions, comment threads and version history do not transfer |

Notion [exports one database view at a time](https://www.notion.com/help/export-your-content). A filtered export can also include extra rows or properties in companion files. Literacy keeps those records when possible. A filter is never an access rule.

If a relation is missing, check whether the ZIP contains both databases and the relation values. Try a parent-page export if the workspace export omitted them. Keep the original workspace and archive until you have checked the result.

## Import limits

- Upload one ZIP up to 1 GiB. All parts together can expand to 2 GiB, including any nested ZIPs.
- Keep Markdown, HTML, plain text pages and CSV files under 8 MiB each and 64 MiB combined. The per-file limit also applies to standalone imports.
- A ZIP can contain up to 20,000 entries across 64 export parts. Folder depth is limited to 128 levels and ZIP directory metadata to 16 MiB.
- If an export is too large, export smaller branches separately. Keep related databases together.
- Two imports can run at once per app process. If both slots are busy, try again in 30 seconds.
