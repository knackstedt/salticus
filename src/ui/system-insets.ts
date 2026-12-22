/** Conservative system-bar exclusion zones for edge-to-edge Android native
 *  windows, in buffer px. Android 15+ enforces edge-to-edge for the target SDK;
 *  the system bars remain touch-interactive even though the surface extends
 *  behind them. The UT3 uses the standard 24dp status bar and 48dp three-button
 *  navigation bar (48/96 physical px at dpr=2). Desktop native windows have no
 *  such overlay. */
export function systemBarInsets(dpr: number): { top: number; bottom: number } {
  if (process.platform !== "android") return { top: 0, bottom: 0 };
  return { top: Math.round(24 * dpr), bottom: Math.round(48 * dpr) };
}
