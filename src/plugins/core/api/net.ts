// ============================================================================
// api/net.ts — network namespaces: audited fetch + loopback servers.
// ============================================================================

import { createServer as httpCreateServer, type Server as HttpServer } from "node:http";
import { need, pluginLog, type ApiBuildContext } from "./context";
import type { NetApi, NetResponse, ServerHandle, ServerRoute } from "./types";

/** Cap response bodies — a plugin can always stream its own fetch outside
 *  the API, but the sanctioned path stays memory-bounded. */
const MAX_BODY = 256 * 1024 * 1024;

function wrapResponse(res: Response): NetResponse {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return {
    status: res.status,
    ok: res.ok,
    headers,
    async bytes() { return new Uint8Array(await res.arrayBuffer()); },
    async text() { return res.text(); },
    async json() { return res.json(); },
  };
}

export function buildNetApi(ctx: ApiBuildContext): NetApi {
  const log = pluginLog(ctx);
  return {
    async fetch(url, opts = {}) {
      need(ctx, "net.http");
      log.debug(`fetch ${opts.method ?? "GET"} ${url}`);
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30_000);
      try {
        const res = await fetch(url, {
          method: opts.method ?? "GET",
          headers: opts.headers,
          body: opts.body as BodyInit | undefined,
          signal: ctrl.signal,
          redirect: "follow",
        });
        const len = Number(res.headers.get("content-length") ?? 0);
        if (len > MAX_BODY) throw new Error(`response too large (${len} bytes)`);
        return wrapResponse(res);
      } finally {
        clearTimeout(timeout);
      }
    },

    async createServer(opts): Promise<ServerHandle> {
      need(ctx, "net.server");
      const routes: ServerRoute[] = opts.routes;
      const host = opts.lan ? "0.0.0.0" : "127.0.0.1";
      const server: HttpServer = httpCreateServer((req, res) => {
        void (async () => {
          try {
            const u = new URL(req.url ?? "/", "http://localhost");
            const query: Record<string, string> = {};
            u.searchParams.forEach((v, k) => { query[k] = v; });
            const path = u.pathname;
            const route = routes.find((r) => r.method === (req.method ?? "GET") && matchPath(r.path, path));
            if (!route) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "not found" }));
              return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = chunks.length ? new Uint8Array(Buffer.concat(chunks)) : null;
            const params = extractParams(route.path, path);
            const out = await route.handler({ params, query, body });
            res.writeHead(out.status ?? 200, out.headers ?? { "content-type": "application/json" });
            res.end(out.body ?? "");
          } catch (e) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: (e as Error).message }));
          }
        })();
      });
      const port = await new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port ?? 0, host, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : 0);
        });
      });
      log.info(`server on ${host}:${port}${opts.lan ? " (LAN-exposed)" : ""}`);
      const handle: ServerHandle = {
        port,
        url: `http://127.0.0.1:${port}`,
        close() { server.close(); },
      };
      ctx.disposers.push(() => { try { server.close(); } catch { /* ignore */ } });
      return handle;
    },
  };
}

/** Routes support ":param" segments — "/items/:id". */
function matchPath(pattern: string, path: string): boolean {
  const pp = pattern.split("/");
  const ap = path.split("/");
  if (pp.length !== ap.length) return false;
  return pp.every((seg, i) => seg.startsWith(":") || seg === ap[i]);
}

function extractParams(pattern: string, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pp = pattern.split("/");
  const ap = path.split("/");
  pp.forEach((seg, i) => {
    if (seg.startsWith(":")) out[seg.slice(1)] = decodeURIComponent(ap[i] ?? "");
  });
  return out;
}
