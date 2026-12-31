import type { Command, CommandGroup } from "../../components/CommandPalette";
import type { SearchResult } from "../../../../shared/types";

export type Scope = "All" | "Pages" | "Commands";
export type Action = { id: string; group: string; command: Command; label: string; text: string };

export function indexCommands(groups: CommandGroup[]) {
  return groups.flatMap(({ label: group, commands }) => commands.map(command => ({
    id: `:${group}:${command.id ?? command.label}`,
    group, command, label: command.label.toLowerCase().replace(/…$/, ""),
    text: (command.label + " " + (command.keywords ?? "")).toLowerCase(),
  })));
}

export function combinedResults(pages: SearchResult[], actions: Action[], scope: Scope, query: string) {
  if (scope === "Pages") return pages;
  if (!query && scope === "All") {
    const quick = actions.filter(a => a.group === "Quick actions" && a.command.id !== "search").slice(0, 3);
    return [...pages.slice(0, 5), ...quick];
  }
  if (scope === "All" && query.length < 2) return pages;
  const q = query.toLowerCase();
  const terms = q.split(/\s+/);
  const matching = actions.filter(a => terms.every(t => a.text.includes(t)));
  // Names come before search words, so "delete" offers Delete block before Move page to Trash.
  const score = (a: Action) => a.label === q ? 0 : a.label.startsWith(q) ? 1 : a.label.includes(q) ? 2 : 3;
  if (scope === "Commands") return matching.sort((a, b) => score(a) - score(b));
  // Exact titles win ties. Show a few relevant actions near the top without
  // disturbing the relative order of page results or matching single letters.
  const hits = matching
    .filter(a => a.command.id !== "search" && !a.command.onlyInCommands)
    .sort((a, b) => score(a) - score(b)).slice(0, 3);
  if (!hits.length) return pages;
  const first = pages[0]?.title.toLowerCase();
  const lead = (score(hits[0]) === 0 && first !== q) || (score(hits[0]) <= 2 && !first?.includes(q));
  const cut = lead ? 0 : 3;
  return [...pages.slice(0, cut), ...hits, ...pages.slice(cut)];
}
