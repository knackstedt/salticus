// ============================================================================
// api/registries.ts — ai, cloud, users, render registry namespaces.
//
// These are API surfaces only (no shipped consumer plugins in v1) — the
// registries are real and routable, validated by test fixtures.
// ============================================================================

import { registry } from "../registry";
import { need, track, type ApiBuildContext } from "./context";
import type { AiApi, CloudApi, UsersApi, RenderApi } from "./types";

export function buildAiApi(ctx: ApiBuildContext): AiApi {
  return {
    registerProvider(def) {
      need(ctx, "ai.provider");
      return track(ctx, registry.addAiProvider({ pluginId: ctx.pluginId, ...def }));
    },
    listProviders() {
      return [...registry.aiProviders.values()].map((p) => ({ id: p.id, label: p.label, pluginId: p.pluginId }));
    },
    async complete(providerId, req) {
      const p = registry.aiProviders.get(`${ctx.pluginId}:${providerId}`)
        ?? [...registry.aiProviders.values()].find((x) => x.id === providerId);
      if (!p) throw new Error(`unknown ai provider "${providerId}"`);
      return p.complete(req);
    },
  };
}

export function buildCloudApi(ctx: ApiBuildContext): CloudApi {
  return {
    registerProvider(def) {
      need(ctx, "cloud.provider");
      return track(ctx, registry.addCloudProvider({ pluginId: ctx.pluginId, ...def }));
    },
    listProviders() {
      return [...registry.cloudProviders.values()].map((p) => ({ id: p.id, label: p.label, pluginId: p.pluginId }));
    },
  };
}

export function buildUsersApi(ctx: ApiBuildContext): UsersApi {
  return {
    registerMentionResolver(def) {
      need(ctx, "users.write");
      return track(ctx, registry.addMentionResolver({ pluginId: ctx.pluginId, ...def }));
    },
    async resolveMention(query) {
      need(ctx, "users.read");
      const out: { label: string; detail?: string; ref: string }[] = [];
      for (const r of registry.mentionResolvers.values()) {
        try {
          const hits = await r.resolve(query);
          out.push(...hits);
        } catch { /* one bad resolver doesn't block others */ }
      }
      return out;
    },
    formatEmailRef(addr, display) {
      return display ? `[${display}](mailto:${addr})` : `[${addr}](mailto:${addr})`;
    },
  };
}

export function buildRenderApi(ctx: ApiBuildContext): RenderApi {
  return {
    registerPipeline(def) {
      need(ctx, "render.export");
      return track(ctx, registry.addRenderPipeline({ pluginId: ctx.pluginId, ...def }));
    },
    listPipelines() {
      return [...registry.renderPipelines.values()].map((p) => ({ id: p.id, label: p.label, pluginId: p.pluginId }));
    },
    async run(pipelineId, pageIds, outDir) {
      need(ctx, "render.export");
      const p = registry.renderPipelines.get(`${ctx.pluginId}:${pipelineId}`)
        ?? [...registry.renderPipelines.values()].find((x) => x.id === pipelineId);
      if (!p) throw new Error(`unknown render pipeline "${pipelineId}"`);
      return p.render(pageIds, outDir);
    },
  };
}
