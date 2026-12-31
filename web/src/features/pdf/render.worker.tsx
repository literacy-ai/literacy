import { isLinkMention } from "../../../../shared/linkStyles";
import { croppedImageKey } from "../../../../shared/imageCrop";
import { calloutIcon } from "../../../../shared/pageIcon";
import type { ReactNode } from "react";
import { Document, Image, Link, Page, Text, View, pdf } from "@react-pdf/renderer";
import { direction, fonts, glyphs } from "./fonts";
import type { PdfData, PdfSection } from "./exportPdf";

const ink = "#252525", muted = "#65666b", tint = "#f4f5f6", line = "0.7pt solid #dedfe2";
const colors: Record<string, string> = {
  gray: muted, brown: "#85572f", red: "#b5342d", orange: "#ac5108", yellow: "#916900",
  green: "#13715a", blue: "#175ba8", purple: "#7840a4", pink: "#a93673",
};
const caption = { fontSize: 9, color: muted, marginTop: 4, marginBottom: 8 };

function writing(value: string) {
  const dir = direction(value);
  return { direction: dir, textAlign: dir === "rtl" ? "right" : "left" } as const;
}

function safeUrl(href: string, origin: string) {
  if (!href || !URL.canParse(href, origin)) return;
  const u = new URL(href, origin);
  if (["https:", "http:", "mailto:", "tel:"].includes(u.protocol) && !u.username && !u.password) return u.href;
}

function fields(pairs: string[][]) {
  return pairs.map(([label, value], i) => (
    <View key={i} style={{ flexDirection: "row", paddingVertical: 5, borderBottom: line }}>
      <Text style={{ width: "31%", paddingRight: 12, color: muted, ...writing(label) }}>{glyphs(label)}</Text>
      <Text style={{ width: "69%", ...writing(value) }}>{glyphs(value)}</Text>
    </View>
  ));
}

function table(rows: string[][], header = true) {
  if (!rows.length) return null;
  // Stack very wide records so each field gets space to wrap, even across pages.
  if (rows[0].length > 6 && (!header || rows.length === 1)) {
    return rows.map((row, i) => <View key={i} style={{ marginBottom: 12 }}>
      {fields(row.map((value, j) => [String(j + 1), value]))}
    </View>);
  }
  if (rows[0].length > 6) {
    return rows.slice(1).map((row, i) => (
      <View key={i} style={{ marginBottom: 12 }}>
        <Text style={{ fontWeight: 700, backgroundColor: tint, padding: 6, ...writing(row[0]) }} minPresenceAhead={22}>
          {glyphs(row[0] || "Untitled")}
        </Text>
        {fields(row.slice(1).map((cell, j) => [rows[0][j + 1] ?? "", cell]))}
      </View>
    ));
  }
  return rows.map((row, i) => (
    <View key={i} minPresenceAhead={i === 0 && header ? 20 : 0}
      style={{ flexDirection: "row", borderBottom: line, backgroundColor: header && i === 0 ? tint : "white" }}>
      {row.map((value, j) => (
        <Text key={j} style={{ width: 100 / row.length + "%", padding: 6, fontSize: 9.5,
          fontWeight: header && i === 0 ? 700 : 400, ...writing(value) }}>
          {glyphs(value, 9.5)}
        </Text>
      ))}
    </View>
  ));
}

function content(data: PdfData & PdfSection, index: number) {
  const pageTitle = (id: string) => data.pages.get(id) ?? "Deleted page";
  const pageLink = (id: string) => data.pages.has(id) ? data.origin + "/p/" + encodeURIComponent(id) : "";
  function link(href: string, children: ReactNode, color = colors.blue) {
    const src = safeUrl(href, data.origin);
    return src ? <Link src={src} style={{ color }}>{children}</Link> : children;
  }

  function label(part: any): string {
    if (typeof part === "string") return part;
    if (Array.isArray(part)) return part.map(label).join("");
    const p = part?.props ?? {};
    switch (part?.type) {
      case "mention": return "@" + (data.people.get(p.user) || "Unknown user");
      case "pageMention": case "page": return pageTitle(p.pageId);
      case "dateMention": return [p.date, p.time].filter(Boolean).join(" ");
      case "inlineEquation": case "equation": return p.expression || "";
      case "linkMention": return p.title || p.url || "";
      default: return part?.text ?? (part?.content ? label(part.content) : "");
    }
  }

  function inline(parts: any, size: number): ReactNode {
    if (!Array.isArray(parts)) return glyphs(label(parts), size);
    return parts.map((part, i) => {
      const s = isLinkMention(part.type) ? part.props : part.styles ?? {};
      const text = glyphs(label(part), size);
      const target = part.type === "pageMention" ? pageLink(part.props.pageId)
        : part.type === "linkMention" ? part.props.url : part.href;
      return (
        <Text key={i} style={{
          ...(s.bold && { fontWeight: 700 }),
          ...(s.italic && { fontStyle: "italic" }),
          ...(s.strike || s.underline ? { textDecoration: s.strike ? "line-through" : "underline" } : {}),
          ...(colors[s.textColor] && { color: colors[s.textColor] }),
          ...(colors[s.backgroundColor] && { backgroundColor: colors[s.backgroundColor] + "25" }),
          ...(s.code && { backgroundColor: tint, color: "#9f4029" }),
        }}>
          {link(target, part.type === "link" ? inline(part.content, size) : text, colors[s.textColor])}
        </Text>
      );
    });
  }

  const headings: string[] = [];
  function collect(blocks: any[]) {
    for (const block of blocks) {
      if (block.type === "heading") headings.push(label(block.content));
      if (block.children?.length) collect(block.children);
    }
  }
  collect(data.blocks);

  function blockBody(block: any, number: number, indent: number) {
    const { type, content, props: p = {} } = block;
    if (type === "divider") return <View style={{ borderTop: line, marginVertical: 8 }} />;
    if (type === "table") {
      const rows = content.rows.map((r: any) => r.cells.map((cell: any) => label(cell.content ?? cell)));
      return table(rows, !!content.headerRows);
    }
    if (type === "toc") return headings.map((text, i) => <Text key={i} style={{ color: muted, ...writing(text) }}>{glyphs(text)}</Text>);
    if (type === "subpages") return data.children.filter(id => data.pages.has(id)).map(id =>
      <Text key={id} style={writing(pageTitle(id))}>{link(pageLink(id), glyphs(pageTitle(id)))}</Text>);
    if (type === "page") return <Text style={writing(pageTitle(p.pageId))}>{link(pageLink(p.pageId), glyphs(pageTitle(p.pageId)))}</Text>;
    if (type === "image") {
      const img = data.images.get(croppedImageKey(p.url, p.crop));
      if (img) {
        const preferred = p.previewWidth > 0 ? p.previewWidth : img.width;
        const width = Math.min(499 - indent, preferred * 0.75, 535 * img.width / img.height);
        const alignSelf = p.textAlignment === "left" ? "flex-start" : p.textAlignment === "right" ? "flex-end" : "center";
        return <Image src={img.src} style={{ width, height: width * img.height / img.width, alignSelf }} />;
      }
    }
    if (["bookmark", "embed", "image", "file", "video", "audio"].includes(type)) {
      const title = p.name || p.title || (type === "image" ? "Image unavailable" : p.url || type);
      return <View style={{ padding: 9, border: line, borderRadius: 4 }}>
        <Text style={writing(title)}>{link(p.url, glyphs(title))}</Text>
        {p.description && <Text style={caption}>{glyphs(p.description, 9)}</Text>}
      </View>;
    }
    if (type === "equation") return <Text style={{ textAlign: "center" }}>{glyphs(p.expression || "")}</Text>;
    const text = label(content);
    const heading = type === "heading";
    const size = heading ? [19, 16, 13, 12, 11, 11][(p.level || 1) - 1] || 13 : type === "codeBlock" ? 10 : 11;
    const icon = type === "callout" ? calloutIcon(p.emoji) : undefined;
    const image = icon?.upload && data.images.get(icon.upload);
    const prefix = type === "bulletListItem" ? "•  " : type === "numberedListItem" ? number + ".  "
      : type === "checkListItem" ? (p.checked ? "[x]  " : "[ ]  ") : type === "toggleListItem" ? "•  "
      : icon?.text ? icon.text + "  " : "";
    const align = p.textAlignment;
    return <Text minPresenceAhead={heading ? 24 : 0}
      style={{
        fontSize: size, lineHeight: 1.45, ...writing(text), color: colors[p.textColor] ?? ink,
        ...(align === "center" || align === "right" || align === "justify" ? { textAlign: align } : {}),
        ...(heading && { fontWeight: 700, marginTop: 9 }),
        ...(type === "quote" && { borderLeft: "2pt solid #999999", paddingLeft: 10 }),
        ...(type === "callout" || type === "codeBlock" ? { backgroundColor: tint, padding: 10, borderRadius: 4 } : {}),
        ...(type === "codeBlock" && { fontFamily: ["Courier", ...fonts] }),
      }}>
      {image ? <><Image src={image.src} style={{ width: size, height: size, objectFit: "contain" }} />{"  "}</> : glyphs(prefix, size)}
      {inline(content, size)}{!prefix && !text ? " " : null}
    </Text>;
  }

  function blocks(items: any[], depth = 0): ReactNode {
    let number = 0;
    const indent = Math.min(depth, 8) * 15;
    return items.map((block, i) => {
      number = block.type === "numberedListItem" ? block.props?.start || number + 1 : 0;
      return <View key={i}>
        <View style={{ marginLeft: indent, marginBottom: 6 }}>
          {blockBody(block, number, indent)}
          {!!block.props?.caption && <Text style={caption}>{glyphs(block.props.caption, 9)}</Text>}
        </View>
        {block.children?.length ? blocks(block.children, depth + 1) : null}
      </View>;
    });
  }

  return (
    <Page key={index} size="A4" style={{ fontFamily: fonts, fontSize: 11, color: ink, padding: 48 }}>
      <Text style={{ fontSize: 26, fontWeight: 700, marginBottom: 16, ...writing(data.title) }}>
        {glyphs(data.title, 26)}
      </Text>
      {!!data.properties.length && <View style={{ marginBottom: 16 }}>{fields(data.properties)}</View>}
      {data.grid && table(data.grid)}
      {blocks(data.blocks)}
      <Text style={{ position: "absolute", bottom: 20, right: 48, color: muted, fontSize: 9 }} fixed
        render={({ pageNumber, totalPages }) => pageNumber + " / " + totalPages} />
    </Page>
  );
}

self.onmessage = async ({ data }: MessageEvent<PdfData>) => {
  try {
    const document = <Document title={data.sections[0].title} creator="Literacy" producer="Literacy">
      {data.sections.map((section, i) => content({ ...data, ...section }, i))}
    </Document>;
    self.postMessage(await pdf(document).toBlob());
  } catch {
    self.postMessage(null);
  }
};
