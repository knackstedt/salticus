import { describe, expect, test } from "bun:test";
import { DropboxStore, OneDriveStore } from "../../src/plugins/builtin/cloud-sync/providers/dropbox";
import { DROPBOX_LOOPBACK_PORT, oauthConfigFor } from "../../src/plugins/builtin/cloud-sync/oauth";
import { confluenceAttachmentInfo, confluenceAttachmentName } from "../../src/plugins/builtin/cloud-sync/providers/confluence";
import { makeIssueClient } from "../../src/plugins/builtin/cloud-sync/issues";
import type { Api, IssueSource } from "../../src/plugins/builtin/cloud-sync/types";

function response(obj: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {},
    async text() { return JSON.stringify(obj); },
    async bytes() { return new TextEncoder().encode(JSON.stringify(obj)); },
  };
}

describe("cloud provider protocol details", () => {
  test("dropbox listing preserves display-case paths while matching the root case-insensitively", async () => {
    const calls: string[] = [];
    const api = {
      net: {
        async fetch(url: string) {
          calls.push(url);
          return response({
            entries: [{
              ".tag": "file",
              path_lower: "/salticus/notes/Mixed Case.md",
              path_display: "/Salticus/Notes/Mixed Case.md",
              id: "id:1", rev: "1", size: 3,
            }],
            has_more: false,
          });
        },
      },
    } as unknown as Api;
    const store = new DropboxStore(api, { accessToken: "token" }, "salticus");
    expect(await store.list()).toMatchObject([{ path: "Notes/Mixed Case.md" }]);
    expect(calls[0]).toContain("list_folder");
  });

  test("confluence attachment names stay decodable and overlong names fail explicitly", () => {
    const path = "Notes/Unicode ✓/Mixed Case.md";
    const name = confluenceAttachmentName(path, 7);
    expect(confluenceAttachmentInfo(name)).toMatchObject({ path, pageVersion: 7 });
    expect(confluenceAttachmentInfo(name)!.path).toBe(path);
    expect(() => confluenceAttachmentName(`${"very-long/".repeat(30)}note.md`, 1)).toThrow(/too long/);
  });


  test("oauth redirect policy matches provider loopback rules", () => {
    expect(oauthConfigFor("dropbox", "client").fixedLoopbackPort).toBe(DROPBOX_LOOPBACK_PORT);
    expect(oauthConfigFor("onedrive", "client").loopbackHost).toBe("localhost");
    expect(oauthConfigFor("googledrive", "client").fixedLoopbackPort).toBeUndefined();
  });

  test("onedrive large uploads use 320 KiB-aligned upload-session chunks", async () => {
    const ranges: string[] = [];
    const api = {
      net: {
        async fetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string }) {
          if (url.includes("/createUploadSession")) return response({ uploadUrl: "https://upload.example/session" });
          if (url === "https://upload.example/session") {
            ranges.push(String(init.headers?.["content-range"] ?? ""));
            return response({});
          }
          return response({}, 409);
        },
      },
    } as unknown as Api;
    const chunk = 320 * 1024 * 16;
    const bytes = new Uint8Array(chunk + 1);
    await new OneDriveStore(api, { accessToken: "token" }, "Salticus").write("big.bin", bytes);
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toBe(`bytes 0-${chunk - 1}/${bytes.length}`);
    expect(ranges[1]).toBe(`bytes ${chunk}-${chunk}/${bytes.length}`);
  });

  test("jira enhanced search posts bounded JQL and follows nextPageToken", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const api = {
      net: {
        async fetch(_url: string, init: { body?: string }) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          bodies.push(body);
          if (!body.nextPageToken) {
            return response({
              issues: [{ id: "1", key: "ABC-1", fields: { summary: "one", status: { name: "To Do" }, labels: [], description: null } }],
              nextPageToken: "next", isLast: false,
            });
          }
          return response({
            issues: [{ id: "2", key: "ABC-2", fields: { summary: "two", status: { name: "Done" }, labels: [], description: null } }],
            isLast: true,
          });
        },
      },
    } as unknown as Api;
    const source: IssueSource = { id: "j", provider: "jira", label: "j", project: "project=ABC", baseUrl: "https://jira.example", enabled: true, createdAt: 1 };
    const rows = await makeIssueClient(api, source, "token").list();
    expect(rows.map(r => r.key)).toEqual(["ABC-1", "ABC-2"]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ jql: "project=ABC", maxResults: 100 });
    expect(bodies[1]!.nextPageToken).toBe("next");
    expect(bodies[0]!.fields).toContain("summary");
  });
});
