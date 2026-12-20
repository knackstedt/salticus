// ============================================================================
// api/context.ts — shared context for host-side API construction.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import type { PluginPermission } from "../manifest";

export interface ApiBuildContext {
  pluginId: string;
  granted: Set<PluginPermission>;
  mode: "inproc" | "worker";
  /** Disposers run when the plugin unloads — every namespace registers its
   *  listeners/subscriptions here so deactivation is leak-free. */
  disposers: ((() => void) | (() => Promise<void>))[];
}

const log = createLogger();

/** Throw when the plugin lacks `perm` — the error text is what worker
 *  plugins see across the wire, so keep it actionable. */
export function need(ctx: ApiBuildContext, perm: PluginPermission): void {
  if (!ctx.granted.has(perm)) {
    throw new Error(`plugin "${ctx.pluginId}" lacks permission "${perm}"`);
  }
}

export function pluginLog(ctx: ApiBuildContext) {
  const tag = `plugin:${ctx.pluginId}`;
  return {
    info: (msg: string) => log.info(tag, msg),
    warn: (msg: string) => log.warn(tag, msg),
    error: (msg: string) => log.error(tag, msg),
    debug: (msg: string) => log.debug(tag, msg),
  };
}

/** Register a disposer, returning it wrapped so double-dispose is harmless. */
export function track<T extends (() => void) | (() => Promise<void>)>(ctx: ApiBuildContext, fn: T): T {
  ctx.disposers.push(fn);
  return fn;
}
