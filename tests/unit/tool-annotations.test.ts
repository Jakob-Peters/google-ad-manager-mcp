import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { ALL_TOOLS } = await import("../../src/tools/index.js");
const { createGamMcpServer } = await import("../../src/mcp-factory.js");
const { TOOL_GROUPS, TOOL_GROUP_VALUES, GROUP_META_KEY, SELF_CONTAINED_WRITES, annotationsFor } = await import(
  "../../src/tools/groups.js"
);

/**
 * Every tool must carry MCP annotations and an access group, and both must
 * survive the trip through the SDK to what a client sees in tools/list — that
 * is what MCP clients and access-control proxies read.
 */

describe("tool access groups (src/tools/groups.ts)", () => {
  it("maps every catalog tool to a valid group, and nothing else", () => {
    const catalog = ALL_TOOLS.map((t) => t.name).sort();
    const mapped = Object.keys(TOOL_GROUPS).sort();
    expect(mapped).toEqual(catalog);
    for (const group of Object.values(TOOL_GROUPS)) expect(TOOL_GROUP_VALUES).toContain(group);
  });

  it("gives every tool a title and a defined readOnlyHint", () => {
    for (const tool of ALL_TOOLS) {
      const a = annotationsFor(tool);
      expect(a.title, tool.name).toMatch(/^GAM: /);
      expect(typeof a.readOnlyHint, tool.name).toBe("boolean");
      expect(a.destructiveHint, tool.name).toBe(false);
      expect(a.openWorldHint, tool.name).toBe(true);
    }
  });

  it("keeps readOnlyHint consistent with the group", () => {
    for (const tool of ALL_TOOLS) {
      const group = TOOL_GROUPS[tool.name];
      const { readOnlyHint } = annotationsFor(tool);
      if (group === "write") expect(readOnlyHint, tool.name).toBe(false);
      else if (SELF_CONTAINED_WRITES.has(tool.name)) expect(readOnlyHint, tool.name).toBe(false);
      else expect(readOnlyHint, tool.name).toBe(true);
    }
  });

  it("classifies the report tools as reporting and nothing as write (v1 is read-only)", () => {
    const reporting = Object.entries(TOOL_GROUPS)
      .filter(([, g]) => g === "reporting")
      .map(([n]) => n)
      .sort();
    expect(reporting).toEqual(["gam_report_metadata", "gam_run_report", "gam_saved_reports"]);
    expect(Object.values(TOOL_GROUPS)).not.toContain("write");
  });
});

describe("tools/list exposes annotations and _meta", () => {
  it("every listed tool has annotations.readOnlyHint and a valid gam/group", async () => {
    const server = createGamMcpServer();
    const client = new Client({ name: "annotations-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
      for (const tool of tools) {
        expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
        expect(tool.annotations?.title, tool.name).toBeTruthy();
        const group = tool._meta?.[GROUP_META_KEY];
        expect(TOOL_GROUP_VALUES, `${tool.name} group=${String(group)}`).toContain(group);
        expect(group, tool.name).toBe(TOOL_GROUPS[tool.name]);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
