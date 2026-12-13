import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { encode } from "gpt-tokenizer";
import { describe, expect, it } from "vitest";
import { playbookWords, PLAYBOOK } from "@/lib/playbook";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { NOW, seedUser } from "../helpers/fixtures";

describe("token budget", () => {
  it("keeps the tool list small and the playbook under 300 words, shared with the prompt", async () => {
    const db = await createTestDb();
    await seedUser(db);
    const server = createMcpServer({ db, userId: "u1", now: () => NOW, mail: null });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const tools = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const instructions = client.getInstructions() ?? "";
    const serialized = JSON.stringify(tools);
    const tokens = encode(serialized).length + encode(instructions).length;
    console.log(`tool_definition_tokens=${tokens} tools=${tools.length} instruction_words=${playbookWords(instructions)}`);
    expect(tools.length).toBeLessThanOrEqual(17);
    expect(tools.length).toBeGreaterThanOrEqual(10);
    expect(playbookWords(instructions)).toBeLessThanOrEqual(300);
    expect(instructions).toBe(PLAYBOOK);
    for (const t of tools) expect(t.description!.trim().split(/[.!?]/).filter((s) => s.trim()).length).toBeLessThanOrEqual(2);
    const prompt = await client.getPrompt({ name: "apply_workflow" });
    const promptText = prompt.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("");
    const viaTool = await client.callTool({ name: "get_instructions", arguments: {} });
    const toolText = JSON.parse((viaTool.content as Array<{ text: string }>)[0]!.text).instructions as string;
    expect(promptText).toBe(instructions);
    expect(toolText).toBe(instructions);
  });
});
