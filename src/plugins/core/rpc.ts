// ============================================================================
// rpc.ts — symmetric structured-clone RPC for plugin workers.
//
// The host exposes the real SalticusPluginAPI object tree; the worker sees a
// proxy with the same shape. Both directions use the same machinery, which
// is what plugin callbacks need: a function passed as an argument (event
// handler, tree provider, search callback) is registered on the originating
// side and invoked over the wire — INCLUDING its return value, so async
// callbacks like search providers work transparently.
//
// Wire protocol (postMessage structured clone):
//   {t:"call", id, path, args}      — invoke method/callback at path
//   {t:"ret", id, ok, value|error}  — resolve/reject a call
//   {t:"bye"}                       — peer is going away; pending calls reject
//
// Functions inside argument objects are deep-replaced with {$cb} markers
// before crossing. Everything else must be structured-cloneable.
// ============================================================================

export interface RpcWire {
  post(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): void;
}

interface CallMsg { t: "call"; id: number; path: string; args: unknown[] }
interface RetMsg { t: "ret"; id: number; ok: boolean; value?: unknown; error?: string }
interface ByeMsg { t: "bye" }
type WireMsg = CallMsg | RetMsg | ByeMsg;

const CB_MARKER = "$cb";

/** Deep-clone args replacing functions with callback markers. Throws on
 *  circular structures. ArrayBuffers/views pass through untouched. */
export function encodeValue(v: unknown, registerCb: (fn: (...a: unknown[]) => unknown) => string, depth = 0): unknown {
  if (typeof v === "function") return { [CB_MARKER]: registerCb(v as (...a: unknown[]) => unknown) };
  if (v === null || v === undefined) return v;
  if (typeof v !== "object") return v;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v;
  if (depth > 12) throw new Error("rpc: argument graph too deep");
  if (Array.isArray(v)) return v.map((x) => encodeValue(x, registerCb, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (x === undefined) continue;
    out[k] = encodeValue(x, registerCb, depth + 1);
  }
  return out;
}

/** Resolve a dotted path ("workspace.pages" or "@cb.7") against root. */
function resolvePath(root: unknown, path: string): unknown {
  let cur = root;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export class RpcEndpoint {
  private nextId = 1;
  private nextCbId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private callbacks = new Map<string, (...args: unknown[]) => unknown>();
  private localRoot: unknown = null;
  private dead = false;

  constructor(private wire: RpcWire, private readonly side: string) {
    wire.onMessage((msg) => this.handle(msg as WireMsg));
  }

  /** Install the local object tree remote calls dispatch against. */
  serve(root: unknown): void {
    this.localRoot = root;
  }

  private registerCb(fn: (...args: unknown[]) => unknown): string {
    const id = `cb${this.nextCbId++}`;
    this.callbacks.set(id, fn);
    return id;
  }

  /** Drop a registered callback (subscription dispose). */
  releaseCb(id: string): void {
    this.callbacks.delete(id);
  }

  /** Call a remote method. `path` is dotted into the remote's served tree;
   *  the parent object of the final segment is the `this` binding. */
  callRemote(path: string, args: unknown[]): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error(`rpc(${this.side}): peer gone`));
    const id = this.nextId++;
    let encoded: unknown[];
    try {
      encoded = args.map((a) => encodeValue(a, (fn) => this.registerCb(fn))) as unknown[];
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.wire.post({ t: "call", id, path, args: encoded } satisfies CallMsg);
    });
  }

  /** Build a recursive proxy mirroring the remote tree — any property chain
   *  is callable. `proxy.workspace.pages()` calls remote "workspace.pages".
   *  `concrete` maps dotted paths to static values materialized locally
   *  (readonly scalars like ids/versions/dirs can't cross as methods). */
  proxy(concrete: Record<string, unknown> = {}): unknown {
    const make = (path: string): unknown => new Proxy(() => { /* callable target */ }, {
      get: (_t, prop) => {
        if (typeof prop !== "string") return undefined;
        if (prop === "then") return undefined; // don't look like a promise
        const full = path ? `${path}.${prop}` : prop;
        if (full in concrete) return concrete[full];
        return make(full);
      },
      apply: (_t, _thisArg, args) => this.callRemote(path, [...args]),
    });
    return make("");
  }

  private async handle(msg: WireMsg): Promise<void> {
    if (msg.t === "ret") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error ?? "remote error"));
      return;
    }
    if (msg.t === "bye") {
      this.dead = true;
      for (const [, p] of this.pending) p.reject(new Error(`rpc(${this.side}): peer went away`));
      this.pending.clear();
      return;
    }
    if (msg.t === "call") {
      const respond = (ok: boolean, value?: unknown, error?: string) => {
        try {
          this.wire.post({ t: "ret", id: msg.id, ok, value, error } satisfies RetMsg);
        } catch {
          // Value not cloneable — report as error instead.
          try { this.wire.post({ t: "ret", id: msg.id, ok: false, error: "rpc: result not structured-cloneable" } satisfies RetMsg); } catch { /* peer gone */ }
        }
      };
      try {
        // Callback invocation?
        if (msg.path.startsWith("@cb.")) {
          const cb = this.callbacks.get(msg.path.slice(4));
          if (!cb) { respond(false, undefined, `rpc: unknown callback ${msg.path}`); return; }
          const args = msg.args.map((a) => this.decodeValue(a));
          const out = await cb(...args);
          respond(true, encodeValue(out, (fn) => this.registerCb(fn)));
          return;
        }
        // Method invocation against the served tree.
        const parts = msg.path.split(".");
        const method = parts.pop()!;
        const parentPath = parts.join(".");
        const parent = parentPath ? resolvePath(this.localRoot, parentPath) : this.localRoot;
        const fn = parent ? (parent as Record<string, unknown>)[method] : undefined;
        if (typeof fn !== "function") { respond(false, undefined, `rpc: no such method ${msg.path}`); return; }
        const args = msg.args.map((a) => this.decodeValue(a));
        const out = await (fn as (...a: unknown[]) => unknown).apply(parent, args);
        respond(true, encodeValue(out, (fn2) => this.registerCb(fn2)));
      } catch (e) {
        respond(false, undefined, (e as Error).message ?? String(e));
      }
    }
  }

  /** Decode incoming values: callback markers become remote-calling stubs. */
  private decodeValue(v: unknown, depth = 0): unknown {
    if (v === null || v === undefined || typeof v !== "object") return v;
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v;
    const rec = v as Record<string, unknown>;
    if (typeof rec[CB_MARKER] === "string") {
      const cbId = rec[CB_MARKER] as string;
      return (...args: unknown[]) => this.callRemote(`@cb.${cbId}`, args);
    }
    if (depth > 12) return v;
    if (Array.isArray(v)) return v.map((x) => this.decodeValue(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(rec)) out[k] = this.decodeValue(x, depth + 1);
    return out;
  }

  dispose(): void {
    this.dead = true;
    try { this.wire.post({ t: "bye" } satisfies ByeMsg); } catch { /* ignore */ }
    for (const [, p] of this.pending) p.reject(new Error(`rpc(${this.side}): disposed`));
    this.pending.clear();
    this.callbacks.clear();
  }
}

/** Wrap a message-event source (worker / globalThis in a worker) as an RpcWire. */
export function workerWire(target: {
  postMessage(msg: unknown): void;
  addEventListener(type: "message", cb: (ev: MessageEvent) => void): void;
  removeEventListener?(type: "message", cb: (ev: MessageEvent) => void): void;
}): RpcWire {
  return {
    post: (msg) => target.postMessage(msg),
    onMessage: (cb) => target.addEventListener("message", (ev) => cb(ev.data)),
  };
}
