export interface Heading { level: number; text: string; line: number }

export function headings(md: string): Heading[] {
  const out: Heading[] = [];
  let fence = false;
  md.split("\n").forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (m) out.push({ level: m[1]!.length, text: m[2]!, line: i });
  });
  return out;
}

/** The first heading whose text contains query (any case), down to the next heading at the same or a higher level. */
export function section(md: string, query: string): string | null {
  const hs = headings(md);
  const q = query.toLowerCase();
  const i = hs.findIndex((h) => h.text.toLowerCase().includes(q));
  if (i < 0) return null;
  const h = hs[i]!;
  const next = hs.slice(i + 1).find((n) => n.level <= h.level);
  return md.split("\n").slice(h.line, next ? next.line : undefined).join("\n").trimEnd();
}

export function outline(md: string): string {
  return headings(md).map((h) => `${"  ".repeat(h.level - 1)}- ${h.text}`).join("\n");
}
