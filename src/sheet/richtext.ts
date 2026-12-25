// Spreadsheet cell display/legacy-compatibility adapters for the shared
// inline rich-text pipeline. WYSIWYG cells store optional spans beside their
// plain concatenated text; parseInline is retained only to interpret older
// markdown-ish cell saves and clipboard markdown.
import { parseInline } from "../editor/clipmd";
import { plainRichText, type RichInlineSpan } from "../text/rich-text";
import type { SheetCell } from "./model";

export function sheetRichSpans(text: string): RichInlineSpan[] {
  if (!text) return [];
  return parseInline(text).map(span => ({
    text: span.text,
    style: {
      family: span.patch.family,
      weight: span.patch.weight,
      italic: span.patch.italic,
      sizePx: span.patch.sizePx,
      color: span.patch.color,
      highlight: span.patch.highlight,
      code: span.patch.code,
      underline: span.patch.underline,
      strikethrough: span.patch.strikethrough,
    },
  }));
}

/** Display spans for a committed cell. Real WYSIWYG spans win when they
 *  partition the stored cell text; sheetRichSpans remains only the backwards-
 *  compatibility path for markdown-ish pre-WYSIWYG saves. Evaluated formula
 *  output has no source-span mapping and is plain. */
export function sheetDisplayRichSpans(cell: SheetCell | undefined, display: string): RichInlineSpan[] {
  const raw = cell?.v ?? "";
  if (display === raw && !raw.startsWith("=")) {
    if (cell?.spans && plainRichText(cell.spans) === raw) return cell.spans;
    return sheetRichSpans(display);
  }
  return [{ text: display }];
}
