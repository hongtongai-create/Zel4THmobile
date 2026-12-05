/**
 * Shared parsing for SKILL.md text: the name a document gives itself, its
 * description, and the loose check that pasted text is markdown at all.
 * The store, link imports and the hub's no-network install path all use these.
 */

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function slug(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Frontmatter name first, then the first heading, so a pasted SKILL.md names itself. */
export function nameFromMarkdown(markdown: string): string | null {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(markdown);
  if (frontmatter) {
    const line = /^name:\s*(.+)$/m.exec(frontmatter[1] ?? "");
    const candidate = slug((line?.[1] ?? "").trim().replace(/^["']|["']$/g, ""));
    if (candidate && NAME_PATTERN.test(candidate)) return candidate;
  }
  const heading = /^#\s+(.+)$/m.exec(markdown);
  const fromHeading = heading ? slug(heading[1] ?? "") : "";
  return fromHeading && NAME_PATTERN.test(fromHeading) ? fromHeading : null;
}

export function descriptionFromMarkdown(markdown: string): string {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(markdown);
  if (frontmatter) {
    const line = /^description:\s*(.+)$/m.exec(frontmatter[1] ?? "");
    if (line?.[1]) return line[1].trim().replace(/^["']|["']$/g, "").slice(0, 400);
  }
  const heading = /^#\s+(.+)$/m.exec(markdown);
  return heading?.[1]?.trim().slice(0, 400) ?? "";
}

export function looksLikeMarkdown(text: string): boolean {
  if (/^---\n/.test(text)) return true;
  if (text.includes("\n") && /^#\s+/m.test(text)) return true;
  return text.length > 40 && text.includes("\n");
}
