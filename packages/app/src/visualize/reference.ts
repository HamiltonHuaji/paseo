import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";

const PREFIX = "\ue200visualize\ue202";
const END = "\ue201";
const Reference = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^(?:\/(?!\/)|[A-Za-z]:[\\/]).+\.html$/i)
    .refine((path) => !/[\p{Cc}]/u.test(path) && !path.split(/[\\/]/).includes("..")),
  title: z.string().max(250).optional(),
  mode: z.literal("wide").optional(),
});

export interface VisualizationReference {
  kind: "visualization";
  path: string;
  title?: string;
  wide: boolean;
  index: number;
}
type Part = VisualizationReference | { kind: "markdown"; text: string; offset: number };

function parseReference(line: string, index: number): VisualizationReference | null {
  if (!line.startsWith(PREFIX) || !line.endsWith(END)) return null;
  try {
    const result = Reference.safeParse(JSON.parse(line.slice(PREFIX.length, -1)));
    if (!result.success) return null;
    const { path, title, mode } = result.data;
    return { kind: "visualization", path, title, wide: mode === "wide", index };
  } catch {
    return null;
  }
}

// Only assistant prose opts in. A marker in a quoted transcript or a code example is literal.
export function splitVisualizations(source: string, streaming: boolean): Part[] | null {
  if (!source.includes("\ue200")) return null;
  const parts: Part[] = [];
  let offset = 0;
  let count = 0;
  function markdown(end: number) {
    const text = source.slice(offset, end);
    if (text.trim()) parts.push({ kind: "markdown", text, offset });
  }
  const paragraphs = fromMarkdown(source).children.filter((node) => node.type === "paragraph");
  let p = 0;
  for (const match of source.matchAll(/^ {0,3}(\ue200[^\r\n]*)\r?(?:\n|$)/gm)) {
    const start = match.index;
    const line = match[1]!.trimEnd();
    while (p < paragraphs.length && paragraphs[p]!.position!.end.offset! <= start) p++;
    const paragraph = paragraphs[p];
    const marker = start + match[0].indexOf("\ue200");
    if (
      !paragraph ||
      !paragraph.children.some(
        (child) =>
          child.type === "text" &&
          child.position!.start.offset! <= marker &&
          child.position!.end.offset! > marker,
      )
    )
      continue;
    const ref = parseReference(line, count);
    if (
      !ref &&
      !(
        streaming &&
        start + match[0].length === source.length &&
        !match[0].endsWith("\n") &&
        (PREFIX.startsWith(line) || (line.startsWith(PREFIX) && !line.includes(END)))
      )
    )
      continue;
    markdown(start);
    if (ref) {
      parts.push(ref);
      count++;
    }
    offset = start + match[0].length;
  }
  if (!offset) return null;
  markdown(source.length);
  return parts;
}
