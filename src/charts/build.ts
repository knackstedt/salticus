import type { EChartsCoreOption } from "echarts/core";
import type { ThemeName } from "../app/store";
import { tokens } from "../app/theme";
import type { BoardContent } from "../board/model";
import { boardChartData, type CategorySeries } from "../sheet/kanban";
import { evaluateRangeValues, scalarDisplay } from "../sheet/formula";
import { activeSheet, colName, parseRange, type Sheet, type SheetChart, type SheetChartSource, type SpreadsheetContent } from "../sheet/model";
import { sheetRichSpans } from "../sheet/richtext";
import { plainRichText } from "../text/rich-text";

export interface ChartRenderInput {
  type: SheetChart["type"];
  title: string;
  source: SheetChartSource;
  currentBook?: SpreadsheetContent;
  currentSheet?: Sheet;
  resolveBook?: (pageRef: string) => SpreadsheetContent | null;
  resolveBoard?: (pageRef: string) => BoardContent | null;
  theme: ThemeName;
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function chartLabel(text: string): string {
  return plainRichText(sheetRichSpans(text));
}

export function rangeChartData(book: SpreadsheetContent, sheet: Sheet, rangeText: string): CategorySeries | null {
  const range = parseRange(rangeText);
  if (!range) return null;
  const values = evaluateRangeValues({ book, sheet }, range);
  for (; values.length > 1 && values[values.length - 1]!.every(v => v == null || v === "");) values.pop();
  if (!values.length || !values[0]!.length) return null;
  const rows = values.length;
  const cols = values[0]!.length;
  const nonEmptyRow0 = values[0]!.some(v => v !== null && v !== "");
  const headerRow = rows > 1 && nonEmptyRow0 && values[0]!.slice(1).some(v => typeof v === "string" && v.trim() !== "" && !isNum(v));
  const headerCol = cols > 1 && rows > 1 && values.slice(1).some(row => typeof row[0] === "string" && row[0]!.trim() !== "" && !isNum(row[0]));
  const r0 = headerRow ? 1 : 0;
  const c0 = headerCol ? 1 : 0;
  if (r0 >= rows || c0 >= cols) return null;
  const categories: string[] = [];
  for (let r = r0; r < rows; r++) {
    const label = headerCol ? chartLabel(scalarDisplay(values[r]![0] ?? "")) : `${r + 1}`;
    categories.push(label || `Row ${r + 1}`);
  }
  const series: CategorySeries["series"] = [];
  for (let c = c0; c < cols; c++) {
    const vals: number[] = [];
    let numeric = 0;
    for (let r = r0; r < rows; r++) {
      const v = values[r]![c];
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0;
      if (typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))) numeric++;
      vals.push(n);
    }
    if (!numeric) continue;
    const rawName = headerRow ? chartLabel(scalarDisplay(values[0]![c] ?? "")) : "";
    series.push({ name: rawName || colName(c), values: vals });
  }
  if (!series.length) {
    const vals: number[] = [];
    for (let r = r0; r < rows; r++) {
      const v = values[r]![c0 - 1] ?? values[r]![0];
      vals.push(isNum(v) ? v : 0);
    }
    series.push({ name: "Values", values: vals });
  }
  return { categories, series };
}

function shadeColor(hexColor: string, factor: number): string {
  const h = hexColor.replace("#", "").slice(0, 6);
  const n = parseInt(h, 16);
  const r = Math.round(((n >> 16) & 255) * factor);
  const g = Math.round(((n >> 8) & 255) * factor);
  const b = Math.round((n & 255) * factor);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function chartColors(theme: ThemeName): string[] {
  return theme === "dark"
    ? ["#6ee7b7", "#818cf8", "#fbbf24", "#f472b6", "#38bdf8", "#a3e635", "#fb7185", "#c084fc"]
    : ["#0f766e", "#4f46e5", "#d97706", "#be185d", "#0284c7", "#65a30d", "#e11d48", "#7c3aed"];
}

function baseOption(data: CategorySeries, type: SheetChart["type"], title: string, theme: ThemeName): EChartsCoreOption {
  const t = tokens(theme);
  const palette = chartColors(theme);
  const axis = {
    axisLine: { lineStyle: { color: t.line } },
    axisTick: { show: false },
    axisLabel: { color: t.textDim, fontSize: 11, fontFamily: "Inter" },
    splitLine: { lineStyle: { color: t.lineSoft, width: 1 } },
  };
  return {
    backgroundColor: t.bgElev,
    color: palette,
    textStyle: { fontFamily: "Inter", color: t.text },
    title: title ? {
      text: title,
      left: 18,
      top: 12,
      textStyle: { color: t.text, fontSize: 16, fontWeight: 600, fontFamily: "Inter" },
    } : undefined,
    legend: data.series.length > 1 || type === "pie" ? {
      bottom: 8,
      icon: "roundRect",
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { color: t.textDim, fontSize: 11, fontFamily: "Inter" },
    } : undefined,
    grid: type === "pie" ? undefined : {
      left: 54,
      right: 24,
      top: title ? 54 : 28,
      bottom: data.series.length > 1 ? 48 : 34,
    },
    xAxis: type === "pie" || type === "scatter" ? undefined : {
      type: "category",
      data: data.categories,
      boundaryGap: type === "bar",
      ...axis,
      splitLine: { show: false },
    },
    yAxis: type === "pie" || type === "scatter" ? undefined : {
      type: "value",
      ...axis,
      axisLine: { show: false },
    },
  } as EChartsCoreOption;
}

export function categoryChartOption(data: CategorySeries, type: SheetChart["type"], title: string, theme: ThemeName): EChartsCoreOption {
  const t = tokens(theme);
  const palette = chartColors(theme);
  const option = baseOption(data, type, title, theme) as Record<string, unknown>;
  if (type === "pie") {
    const values = data.series[0]?.values ?? [];
    option.series = [{
      type: "pie",
      radius: ["42%", "68%"],
      center: ["50%", title ? "55%" : "50%"],
      avoidLabelOverlap: true,
      padAngle: 2,
      itemStyle: {
        borderRadius: 6,
        borderColor: t.bg,
        borderWidth: 2,
        shadowBlur: 8,
        shadowOffsetY: 3,
        shadowColor: theme === "dark" ? "rgba(0,0,0,0.30)" : "rgba(15,23,42,0.16)",
      },
      label: { color: t.textDim, fontSize: 11, formatter: "{b}\n{d}%" },
      labelLine: { lineStyle: { color: t.line } },
      data: data.categories.map((name, i) => ({ name, value: values[i] ?? 0 })),
    }];
    return option as EChartsCoreOption;
  }
  if (type === "scatter") {
    const axisStyle = {
      axisTick: { show: false },
      axisLabel: { color: t.textDim, fontSize: 11, fontFamily: "Inter" },
      splitLine: { lineStyle: { color: t.lineSoft, width: 1 } },
    };
    option.xAxis = { type: "value", ...axisStyle, axisLine: { lineStyle: { color: t.line } } };
    option.yAxis = { type: "value", ...axisStyle, axisLine: { show: false } };
    option.series = data.series.map((s, si) => ({
      name: s.name,
      type: "scatter",
      symbolSize: 9,
      itemStyle: { color: palette[si % palette.length], opacity: 0.88, shadowBlur: 5, shadowOffsetY: 2, shadowColor: "rgba(0,0,0,0.24)" },
      data: s.values.map((v, i) => [i + 1, v]),
    }));
    return option as EChartsCoreOption;
  }
  option.series = data.series.map((s, si) => {
    const color = palette[si % palette.length]!;
    if (type === "bar") {
      return {
        name: s.name,
        type: "bar",
        data: s.values,
        barMaxWidth: 34,
        label: {
          show: true,
          position: "top",
          color: t.textDim,
          fontSize: 10,
          fontFamily: "Inter",
          formatter: (p: { value: unknown }) => typeof p.value === "number" && Math.abs(p.value) < 1e6 ? String(Math.round(p.value * 100) / 100) : "",
        },
        itemStyle: {
          color: {
            type: "linear", x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color },
              { offset: 1, color: shadeColor(color, 0.72) },
            ],
          },
          borderRadius: [5, 5, 0, 0],
          shadowBlur: 7,
          shadowOffsetY: 3,
          shadowColor: theme === "dark" ? "rgba(0,0,0,0.32)" : "rgba(15,23,42,0.18)",
        },
        emphasis: { itemStyle: { color } },
      };
    }
    return {
      name: s.name,
      type: "line",
      data: s.values,
      smooth: 0.42,
      symbol: "circle",
      symbolSize: 7,
      lineStyle: { width: 3, color, shadowBlur: 5, shadowOffsetY: 2, shadowColor: "rgba(0,0,0,0.22)" },
      itemStyle: { color, borderColor: t.bg, borderWidth: 2, shadowBlur: 5, shadowOffsetY: 2, shadowColor: "rgba(0,0,0,0.24)" },
      areaStyle: type === "area" ? {
        color: {
          type: "linear", x: 0, y: 0, x2: 0, y2: 1,
          colorStops: [
            { offset: 0, color: color + "66" },
            { offset: 1, color: color + "04" },
          ],
        },
      } : undefined,
    };
  });
  return option as EChartsCoreOption;
}

export function chartDataFromSource(input: ChartRenderInput): CategorySeries | null {
  if (input.source.kind === "kanban") {
    const board = input.source.pageId ? input.resolveBoard?.(input.source.pageId) : null;
    return board ? boardChartData(board, input.source.metric ?? "cards") : null;
  }
  const book = input.source.sheet
    ? input.resolveBook?.(input.source.sheet) ?? null
    : input.currentBook ?? null;
  if (!book) return null;
  const sheet = input.currentBook === book && input.currentSheet ? input.currentSheet : activeSheet(book);
  return rangeChartData(book, sheet, input.source.range ?? "A1:B8");
}

export function buildChartOption(input: ChartRenderInput): EChartsCoreOption | null {
  const data = chartDataFromSource(input);
  return data ? categoryChartOption(data, input.type, input.title, input.theme) : null;
}
