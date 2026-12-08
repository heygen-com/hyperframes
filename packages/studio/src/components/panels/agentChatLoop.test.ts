import { describe, expect, it } from "vitest";
import {
  DEEP_SEARCH_INSTRUCTION,
  THINK_INSTRUCTION,
  runAgentTurn,
  type AgentCallableTool,
  type AgentChatMessage,
  type AgentCompletion,
  type AgentFileClient,
} from "./agentChatLoop";
import { readAgentSse } from "./agentStream";

function completion(
  content: string,
  toolCalls: AgentCompletion["toolCalls"] = [],
): AgentCompletion {
  return { content, toolCalls };
}

describe("runAgentTurn", () => {
  it("writes HTML through the file client, then calls a studio tool", async () => {
    const files: string[] = [];
    const calls: string[] = [];
    const client: AgentFileClient = {
      list: async () => ["index.html"],
      read: async () => ({ content: "<html></html>", missing: false }),
      write: async (path, content) => {
        files.push(`${path}:${content}`);
        return { ok: true };
      },
    };
    const studio: AgentCallableTool[] = [
      {
        name: "studio_seek",
        description: "Seek the preview.",
        inputSchema: { type: "object", properties: { time: { type: "number" } } },
        execute: async (input) => {
          calls.push(JSON.stringify(input));
          return { ok: true };
        },
      },
    ];
    const scripts: AgentCompletion[] = [
      completion("", [
        {
          id: "call_write",
          name: "write_project_file",
          arguments: JSON.stringify({ path: "index.html", content: "<html><h1>Title</h1></html>" }),
        },
      ]),
      completion("", [
        { id: "call_seek", name: "studio_seek", arguments: JSON.stringify({ time: 1.5 }) },
      ]),
      completion("Updated the title."),
    ];
    const seenTools: string[][] = [];
    const result = await runAgentTurn({
      history: [],
      userText: "Change the title",
      files: client,
      studioTools: studio,
      complete: async (messages, tools) => {
        seenTools.push(tools.map((tool) => tool.function.name));
        expect(messages.some((message) => message.role === "system")).toBe(true);
        const next = scripts.shift();
        if (!next) throw new Error("unexpected round");
        return next;
      },
      onDelta: () => undefined,
    });

    expect(files).toEqual(["index.html:<html><h1>Title</h1></html>"]);
    expect(calls).toEqual(['{"time":1.5}']);
    expect(result.assistantText).toBe("Updated the title.");
    expect(result.stopped).toBe("done");
    expect(seenTools[0]).toContain("write_project_file");
    expect(seenTools[0]).toContain("studio_seek");
    const toolMessages = result.messages.filter(
      (message): message is AgentChatMessage => message.role === "tool",
    );
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.content).toContain('"ok":true');
  });

  it("returns a version conflict to the model instead of writing again", async () => {
    let writes = 0;
    const client: AgentFileClient = {
      list: async () => [],
      read: async () => ({ content: "", missing: true }),
      write: async () => {
        writes += 1;
        return { ok: false, error: "The file changed.", currentContent: "<html>new</html>" };
      },
    };
    const followUp: AgentChatMessage[] = [];
    await runAgentTurn({
      history: [],
      userText: "Overwrite",
      files: client,
      studioTools: [],
      complete: async (messages) => {
        if (messages.some((message) => message.role === "tool")) {
          followUp.push(...messages.filter((message) => message.role === "tool"));
          return completion("I will re-read it.");
        }
        return completion("", [
          {
            id: "call_write",
            name: "write_project_file",
            arguments: JSON.stringify({ path: "../secret.html", content: "nope" }),
          },
          {
            id: "call_write_ok",
            name: "write_project_file",
            arguments: JSON.stringify({ path: "index.html", content: "<html></html>" }),
          },
        ]);
      },
    });
    expect(writes).toBe(1);
    expect(followUp[0]?.content).toContain("Path must be a project text file.");
    expect(followUp[1]?.content).toContain("The file changed.");
    expect(followUp[1]?.content).toContain("<html>new</html>");
  });
});

describe("runAgentTurn modes", () => {
  it("adds Think and Deep Search instructions to the system message", async () => {
    let system = "";
    await runAgentTurn({
      history: [],
      userText: "Tighten the title",
      modes: { think: true, deepSearch: true },
      files: {
        list: async () => [],
        read: async () => ({ content: "", missing: true }),
        write: async () => ({ ok: true }),
      },
      studioTools: [],
      complete: async (messages) => {
        system = typeof messages[0]?.content === "string" ? messages[0].content : "";
        return completion("ok");
      },
    });
    expect(system).toContain(THINK_INSTRUCTION);
    expect(system).toContain(DEEP_SEARCH_INSTRUCTION);
  });
});

describe("runAgentTurn history", () => {
  it("drops the oldest turns before the request passes the server limit", async () => {
    const history = Array.from({ length: 120 }, (_, index) => ({
      role: "user" as const,
      content: `turn ${index}`,
    }));
    let sent = 0;
    await runAgentTurn({
      history,
      userText: "continue",
      files: {
        list: async () => [],
        read: async () => ({ content: "", missing: true }),
        write: async () => ({ ok: true }),
      },
      studioTools: [],
      complete: async (messages) => {
        sent = messages.length;
        expect(messages.length).toBeLessThanOrEqual(80);
        expect(messages[0]?.role).toBe("system");
        expect(messages[messages.length - 1]?.content).toBe("continue");
        expect(messages.some((message) => message.content === "turn 0")).toBe(false);
        return completion("ok");
      },
    });
    expect(sent).toBe(80);
  });

  it("keeps each remaining tool result attached to its assistant tool_calls", async () => {
    const history: AgentChatMessage[] = [];
    for (let index = 0; index < 40; index += 1) {
      history.push({ role: "user", content: `turn ${index}` });
      history.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call_${index}`,
            type: "function",
            function: { name: "list_project_files", arguments: "{}" },
          },
        ],
      });
      history.push({ role: "tool", tool_call_id: `call_${index}`, content: "{}" });
    }
    await runAgentTurn({
      history,
      userText: "continue",
      files: {
        list: async () => [],
        read: async () => ({ content: "", missing: true }),
        write: async () => ({ ok: true }),
      },
      studioTools: [],
      complete: async (messages) => {
        expect(messages.length).toBeLessThanOrEqual(80);
        expect(toolProtocolOk(messages)).toBe(true);
        return completion("ok");
      },
    });
  });
});

describe("runAgentTurn abort", () => {
  it("returns the user message when the provider request is aborted", async () => {
    const controller = new AbortController();
    const result = await runAgentTurn({
      history: [],
      userText: "Tighten the title",
      signal: controller.signal,
      files: {
        list: async () => [],
        read: async () => ({ content: "", missing: true }),
        write: async () => ({ ok: true }),
      },
      studioTools: [],
      complete: async () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    expect(result.stopped).toBe("done");
    expect(result.messages.some((message) => message.content === "Tighten the title")).toBe(true);
  });
});

describe("runAgentTurn paths", () => {
  it("writes a nested file whose name has a space", async () => {
    const written: string[] = [];
    await runAgentTurn({
      history: [],
      userText: "Save",
      files: {
        list: async () => ["src/my file.html"],
        read: async () => ({ content: "", missing: true }),
        write: async (path, content) => {
          written.push(`${path}:${content}`);
          return { ok: true };
        },
      },
      studioTools: [],
      complete: async (messages) => {
        if (messages.some((message) => message.role === "tool")) return completion("saved");
        return completion("", [
          {
            id: "call_write",
            name: "write_project_file",
            arguments: JSON.stringify({ path: "src/my file.html", content: "<html></html>" }),
          },
        ]);
      },
    });
    expect(written).toEqual(["src/my file.html:<html></html>"]);
  });

  it("lists only project text files", async () => {
    let listed = "";
    await runAgentTurn({
      history: [],
      userText: "List",
      files: {
        list: async () => ["index.html", "media/clip.mp4", "src/my file.html"],
        read: async () => ({ content: "", missing: true }),
        write: async () => ({ ok: true }),
      },
      studioTools: [],
      complete: async (messages) => {
        const tool = messages.find((message) => message.role === "tool");
        if (tool && typeof tool.content === "string") {
          listed = tool.content;
          return completion("listed");
        }
        return completion("", [{ id: "call_list", name: "list_project_files", arguments: "{}" }]);
      },
    });
    expect(listed).toContain("index.html");
    expect(listed).toContain("src/my file.html");
    expect(listed).not.toContain("clip.mp4");
  });
});

function toolProtocolOk(messages: AgentChatMessage[]): boolean {
  const pending = new Set<string>();
  for (const message of messages) {
    if (!acceptProtocolMessage(message, pending)) return false;
  }
  return pending.size === 0;
}

function acceptProtocolMessage(message: AgentChatMessage, pending: Set<string>): boolean {
  if (message.role === "assistant") return acceptAssistant(message, pending);
  if (message.role === "tool")
    return Boolean(message.tool_call_id && pending.delete(message.tool_call_id));
  return pending.size === 0;
}

function acceptAssistant(message: AgentChatMessage, pending: Set<string>): boolean {
  if (pending.size > 0) return false;
  for (const call of message.tool_calls ?? []) pending.add(call.id);
  return true;
}

describe("readAgentSse", () => {
  it("assembles deltas and the final tool call", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"kind":"delta","text":"Hel"}\n\n',
      'data: {"kind":"delta","text":"lo"}\n\n',
      'data: {"kind":"done","content":"Hello","toolCalls":[{"id":"call_1","name":"studio_look","arguments":"{}"}]}\n\n',
    ];
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
    );
    const deltas: string[] = [];
    const result = await readAgentSse(response, (text) => deltas.push(text));
    expect(deltas).toEqual(["Hel", "lo"]);
    expect(result).toEqual({
      content: "Hello",
      toolCalls: [{ id: "call_1", name: "studio_look", arguments: "{}" }],
    });
  });

  it("surfaces a fallback notice without treating it as model text", async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"kind":"notice","message":"Switched to meta/llama:free"}\n\n'),
          );
          controller.enqueue(encoder.encode('data: {"kind":"delta","text":"ready"}\n\n'));
          controller.enqueue(
            encoder.encode('data: {"kind":"done","content":"ready","toolCalls":[]}\n\n'),
          );
          controller.close();
        },
      }),
    );
    const deltas: string[] = [];
    const result = await readAgentSse(response, (text) => deltas.push(text));
    expect(deltas).toEqual(["ready"]);
    expect(result.notice).toBe("Switched to meta/llama:free");
    expect(result.content).toBe("ready");
  });
});
