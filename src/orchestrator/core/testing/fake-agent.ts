/**
 * A fake ACP agent for tests: `node fake-agent.ts`. It speaks real ACP over
 * stdio through the SDK's agent side and never calls a model.
 *
 * The prompt text picks the scenario:
 *   "edit <abs path>"  thought + message chunks, a plan, an edit tool call that
 *                      asks for permission, then a diff and "Done." (end_turn)
 *   "hang"             one chunk, a permission request, then waits for cancel
 *   "crash"            one chunk, then the process exits with code 3
 *   "refuse"           stops with `refusal`
 *   "fail"             the prompt request fails with an error
 *   "env"              answers with MAESTRO_SESSION from its environment
 *   "whoami"           answers with the ACP session id it was called with
 *   "slow"             answers after 300 ms (or stops at once on cancel)
 *   "links"            answers with the `resource_link` blocks it received, as JSON
 *   "images"           answers with the `image` blocks it received (type and decoded size), as JSON
 *   "mcp"              answers with how its session was opened and the MCP servers it was given, as JSON
 *   anything else      echoes the text (end_turn)
 * After a session is opened it sends an `available_commands_update`.
 * Env: FAKE_ACP_AUTH=1 makes opening a session fail with "auth required";
 *      FAKE_ACP_LEGACY_MODES=1 sends only the legacy mode list;
 *      FAKE_ACP_RESTORE=resume advertises `session/resume`;
 *      FAKE_ACP_RESTORE=load advertises `session/load` only, and replays a
 *        fixed history (a user message, an agent message, a tool call, a title)
 *        before it answers;
 *      FAKE_ACP_RESTORE unset advertises neither;
 *      FAKE_ACP_RESTORE_FAIL=1 makes resume and load fail (the session is unknown).
 * Args: `--images` advertises that it accepts images in a prompt.
 */
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

const update = acp.methods.client.session.update;
const cancels = new Map<string, () => void>();
let model = "fast";
let mode = "ask";
let counter = 0;

const legacy = !!process.env.FAKE_ACP_LEGACY_MODES;
const restore = process.env.FAKE_ACP_RESTORE || "";
const images = process.argv.includes("--images");
/** How the session was opened and with which MCP servers. */
let openedWith: { via: string; servers: acp.McpServer[] } = { via: "", servers: [] };

const commands: acp.AvailableCommand[] = [
  { name: "review", description: "Review the changes", input: { hint: "what to look at" } },
  { name: "compact", description: "Summarise the conversation" },
];

type Client = { notify: (method: typeof update, params: acp.SessionNotification) => Promise<void> };

/** What every way of opening a session answers with; the command list follows right after. */
function opened(client: Client, sessionId: string) {
  if (process.env.FAKE_ACP_AUTH) throw acp.RequestError.authRequired(undefined, "run `fake login`");
  setTimeout(() => {
    client
      .notify(update, { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: commands } })
      .catch(() => {});
  }, 0);
  return { configOptions: configOptions(), ...(legacy ? { modes } : {}) };
}

function known(sessionId: string): void {
  if (process.env.FAKE_ACP_RESTORE_FAIL) throw acp.RequestError.resourceNotFound(`session ${sessionId}`);
}
const modes: acp.SessionModeState = {
  currentModeId: mode,
  availableModes: [
    { id: "ask", name: "Ask" },
    { id: "code", name: "Code", description: "Edits without asking" },
  ],
};
function configOptions(): acp.SessionConfigOption[] {
  if (legacy) return [];
  return [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: model,
      options: [
        { value: "fast", name: "Fast" },
        { value: "smart", name: "Smart", description: "Slower" },
      ],
    },
    { type: "boolean", id: "telemetry", name: "Telemetry", currentValue: false },
  ];
}

const app = acp
  .agent({ name: "fake-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: "fake-agent", version: "0.0.1" },
    agentCapabilities: {
      ...(restore === "resume" ? { sessionCapabilities: { resume: {} } } : restore === "load" ? { loadSession: true } : {}),
      ...(images ? { promptCapabilities: { image: true } } : {}),
    },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params, client }) => {
    openedWith = { via: "new", servers: params.mcpServers };
    const sessionId = `fake-${process.pid}`;
    return { sessionId, ...opened(client, sessionId) };
  })
  .onRequest(acp.methods.agent.session.resume, ({ params, client }) => {
    known(params.sessionId);
    openedWith = { via: "resume", servers: params.mcpServers ?? [] };
    return opened(client, params.sessionId);
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    known(params.sessionId);
    openedWith = { via: "load", servers: params.mcpServers };
    const sessionId = params.sessionId;
    const replay = (u: acp.SessionUpdate) => client.notify(update, { sessionId, update: u });
    await replay({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed question" } });
    await replay({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } });
    await replay({ sessionUpdate: "tool_call", toolCallId: "replayed-call", title: "Replayed tool", status: "completed" });
    await replay({ sessionUpdate: "session_info_update", title: "Loaded title" });
    return opened(client, sessionId);
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    if (params.configId === "model" && typeof params.value === "string") model = params.value;
    return { configOptions: configOptions() };
  })
  .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
    mode = params.modeId;
    await client.notify(update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: mode },
    });
    return {};
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    cancels.get(params.sessionId)?.();
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const sessionId = params.sessionId;
    const first = params.prompt[0];
    const text = first && first.type === "text" ? first.text : "";
    const send = (u: acp.SessionUpdate) => client.notify(update, { sessionId, update: u });
    const say = (t: string) => send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
    const cancelled = new Promise<"cancelled">((resolve) => cancels.set(sessionId, () => resolve("cancelled")));

    if (text.startsWith("edit ")) {
      const file = text.slice(5).trim();
      const toolCallId = `call-${++counter}`;
      await send({ sessionUpdate: "session_info_update", title: "Edit a file" });
      await send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
      await send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " hard." } });
      await say("I will ");
      await say("edit it.");
      await send({
        sessionUpdate: "plan",
        entries: [{ content: "Edit the file", priority: "high", status: "in_progress" }],
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Edit file",
        kind: "edit",
        status: "pending",
        locations: [{ path: file }],
      });
      const answer = await client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId, title: "Edit file" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      if (answer.outcome.outcome !== "selected" || answer.outcome.optionId !== "yes") {
        await send({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
        await say("Not allowed.");
        return { stopReason: answer.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
      }
      await send({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      await client.request(acp.methods.client.fs.writeTextFile, { sessionId, path: file, content: "one\ntwo\n" });
      const back = await client.request(acp.methods.client.fs.readTextFile, { sessionId, path: file });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "diff", path: file, oldText: "one\n", newText: back.content }],
      });
      await send({
        sessionUpdate: "plan",
        entries: [{ content: "Edit the file", priority: "high", status: "completed" }],
      });
      await send({ sessionUpdate: "usage_update", used: 1200, size: 200000 });
      await say("Done.");
      return { stopReason: "end_turn" };
    }
    if (text === "hang") {
      await say("Working");
      // Not awaited: a cancel must also settle this request on the client side.
      client
        .request(acp.methods.client.session.requestPermission, {
          sessionId,
          toolCall: { toolCallId: `call-${++counter}`, title: "Run rm", kind: "execute", rawInput: { command: "rm -rf x" } },
          options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
        })
        .catch(() => {});
      return { stopReason: await cancelled };
    }
    if (text === "crash") {
      await say("About to crash");
      process.stderr.write("fake-agent: boom\n");
      setTimeout(() => process.exit(3), 20);
      await cancelled;
      return { stopReason: "end_turn" };
    }
    if (text === "refuse") return { stopReason: "refusal" };
    if (text === "fail") throw acp.RequestError.internalError(undefined, "model overloaded");
    if (text === "slow") {
      const how = await Promise.race([cancelled, new Promise<"done">((resolve) => setTimeout(() => resolve("done"), 300))]);
      if (how === "cancelled") return { stopReason: "cancelled" };
      await say("slow done");
      return { stopReason: "end_turn" };
    }
    if (text === "whoami") await say(`acp=${sessionId}`);
    else if (text.startsWith("links")) {
      const links = params.prompt.flatMap((b) => (b.type === "resource_link" ? [{ name: b.name, uri: b.uri }] : []));
      await say(`links=${JSON.stringify(links)}`);
    } else if (text.startsWith("images")) {
      const got = params.prompt.flatMap((b) =>
        b.type === "image" ? [{ mime: b.mimeType, bytes: Buffer.from(b.data, "base64").length }] : []
      );
      await say(`images=${JSON.stringify(got)}`);
    } else if (text === "mcp") await say(`mcp=${JSON.stringify(openedWith)}`);
    else if (text === "env") await say(`session=${process.env.MAESTRO_SESSION ?? ""}`);
    else await say(`echo: ${text}`);
    return { stopReason: "end_turn" };
  });

const conn = app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>
  )
);
conn.closed.then(
  () => process.exit(0),
  () => process.exit(0)
);
