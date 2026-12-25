import * as echarts from "echarts/core";
import { BarChart, LineChart, PieChart, ScatterChart } from "echarts/charts";
import {
  DatasetComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  TransformComponent,
} from "echarts/components";
import type { EChartsCoreOption, EChartsType } from "echarts/core";
import { installNativeChartPlatform, painterOf } from "./native-painter";
import type { ChartImage } from "./native-canvas";
import type { RunCache } from "../text/run-cache";

let registered = false;

function registerECharts(): void {
  if (registered) return;
  registered = true;
  echarts.use([
    BarChart,
    LineChart,
    PieChart,
    ScatterChart,
    DatasetComponent,
    DataZoomComponent,
    GridComponent,
    LegendComponent,
    TitleComponent,
    TooltipComponent,
    TransformComponent,
  ]);
}

class NativeChartDom {
  nodeName = "DIV";
  style: Record<string, string> = {};
  clientWidth: number;
  clientHeight: number;
  offsetLeft = 0;
  offsetTop = 0;
  innerHTML = "";
  constructor(width: number, height: number) {
    this.clientWidth = width;
    this.clientHeight = height;
  }
  setAttribute(): void {}
  appendChild<T>(child: T): T { return child; }
  insertBefore<T>(child: T): T { return child; }
  removeChild<T>(child: T): T { return child; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

/** A persistent headless ECharts instance rasterized into native RGBA. */
export class NativeEChart {
  private dom: NativeChartDom;
  private chart: EChartsType;
  private width: number;
  private height: number;
  readonly dpr: number;

  constructor(width: number, height: number, dpr: number, cache: RunCache | null) {
    registerECharts();
    installNativeChartPlatform(cache);
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dpr = Math.max(1, dpr);
    this.dom = new NativeChartDom(this.width, this.height);
    this.chart = echarts.init(this.dom as unknown as HTMLElement, null, {
      renderer: "native" as never,
      width: this.width,
      height: this.height,
      devicePixelRatio: this.dpr,
      ssr: true,
    });
  }

  setOption(option: EChartsCoreOption): void {
    const next = { ...(option as Record<string, unknown>), animation: false } as EChartsCoreOption;
    this.chart.setOption(next, { notMerge: true, lazyUpdate: false, silent: true });
    this.chart.getZr().refreshImmediately(true);
  }

  resize(width: number, height: number, dpr = this.dpr): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dom.clientWidth = this.width;
    this.dom.clientHeight = this.height;
    void dpr;
    this.chart.resize({ width: this.width, height: this.height });
    this.chart.getZr().refreshImmediately(true);
  }

  image(): ChartImage | null {
    this.chart.getZr().refreshImmediately(true);
    return painterOf(this.chart)?.image() ?? null;
  }

  dispose(): void {
    this.chart.dispose();
  }
}

export function renderNativeChart(option: EChartsCoreOption, width: number, height: number,
  dpr: number, cache: RunCache | null): ChartImage | null {
  const chart = new NativeEChart(width, height, dpr, cache);
  try {
    chart.setOption(option);
    return chart.image();
  } finally {
    chart.dispose();
  }
}
