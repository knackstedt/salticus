import type { SheetChartSource, SheetChartType } from "../sheet/model";

export interface ChartDocument {
  v: 1;
  type: SheetChartType;
  title: string;
  source: SheetChartSource;
}

export function emptyChartDocument(): ChartDocument {
  return {
    v: 1,
    type: "bar",
    title: "Chart",
    source: { kind: "range", range: "A1:B8" },
  };
}

export function normalizeChartDocument(data: unknown): ChartDocument {
  const raw = data as Partial<ChartDocument> | undefined;
  return {
    v: 1,
    type: raw?.type === "line" || raw?.type === "area" || raw?.type === "pie" || raw?.type === "scatter" ? raw.type : "bar",
    title: raw?.title || "Chart",
    source: { ...(raw?.source ?? { kind: "range", range: "A1:B8" }) },
  };
}

export function chartText(data: unknown): string {
  const doc = normalizeChartDocument(data);
  return `${doc.title}\n${doc.source.kind}\n${doc.source.sheet ?? doc.source.pageId ?? ""}\n${doc.source.range ?? ""}`;
}
