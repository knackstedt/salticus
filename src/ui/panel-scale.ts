/** Raster supersampling for html-ui chrome panels. `zoom` already carries the
 *  display density: at dpr 2 a scale-2 panel rasterizes at 4× physical pixels
 *  (16× the logical CSS area), which is invisible quality but a large upload
 *  and memory cost on mobile GPUs. At high dpr, scale 1 is already native-res. */
export function panelRasterScale(dpr: number): number {
  return dpr >= 1.5 ? 1 : 2;
}
