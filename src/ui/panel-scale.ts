/** Raster supersampling for html-ui chrome panels. `zoom` already carries the
 *  display density: at dpr 2 a scale-2 panel rasterizes at 4× physical pixels
 *  (16× the logical CSS area), which is a large upload and memory cost on
 *  mobile GPUs. Android uses the native-res raster at high dpr; desktop keeps
 *  the supersampled raster because its edge quality is visibly better. */
export function panelRasterScale(dpr: number, platform = process.platform): number {
  return platform === "android" && dpr >= 1.5 ? 1 : 2;
}
