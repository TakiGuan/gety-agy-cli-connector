// src/index.ts
import { Connector } from "@gety-ai/connector-sdk";

// src/agy_log.ts
import { del, upsert } from "@gety-ai/connector-sdk";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
var SESSION_DOC_TYPE = "agy_cli:session";
var MAX_CONTENT_BYTES = 3 * 1024 * 1024;
var READ_CHUNK_SIZE = 64 * 1024;
var MAX_TOOL_SUMMARY_CHARS = 140;
var SUBAGENT_MESSAGE_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+priority=\S+\s+content=([\s\S]*?)(?:\n?<\/SYSTEM_MESSAGE>|$)/i;
var encoder = new TextEncoder();
var decoder = new TextDecoder("utf-8");
function isKnownSubagent(source) {
  return Boolean(source.summary?.parentConversationId) || (source.summary?.nestingDepth ?? 0) > 0;
}
function isIndexableAgySession(session, includeSubagents) {
  return (includeSubagents || !session.subagent) && session.userMessageCount > 0 && session.assistantMessageCount > 0;
}
async function listAgySessionSources(agyHome, signal) {
  const brainDir = join(agyHome, "brain");
  let entries;
  try {
    entries = [];
    for await (const entry of Deno.readDir(brainDir)) {
      if (signal.aborted) {
        return { sessions: [], complete: false };
      }
      entries.push(entry);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        `Antigravity CLI brain directory not found: ${brainDir}. Run agy at least once to create it.`
      );
    }
    throw error;
  }
  const summaries = readConversationSummaries(agyHome);
  const sessions = [];
  let complete = true;
  for (const entry of entries) {
    if (signal.aborted) {
      return { sessions, complete: false };
    }
    if (!entry.isDirectory || entry.name.startsWith(".")) {
      continue;
    }
    const conversationId = entry.name;
    const logsDir = join(brainDir, conversationId, ".system_generated", "logs");
    const transcript = await locateTranscript(logsDir);
    if (transcript.kind === "error") {
      complete = false;
      continue;
    }
    if (transcript.kind === "missing") {
      continue;
    }
    const annotationTitle = await readAnnotationTitle(agyHome, conversationId);
    const summary = summaries.get(conversationId);
    sessions.push({
      conversationId,
      transcriptPath: transcript.path,
      transcriptName: transcript.name,
      mtimeMs: transcript.mtimeMs,
      size: transcript.size,
      annotationTitle,
      summary,
      metaFingerprint: buildMetaFingerprint(annotationTitle, summary)
    });
  }
  sessions.sort(
    (a, b) => a.mtimeMs - b.mtimeMs || a.conversationId.localeCompare(b.conversationId)
  );
  return { sessions, complete };
}
function readConversationSummaries(agyHome) {
  const dbPath = join(agyHome, "conversation_summaries.db");
  const result = /* @__PURE__ */ new Map();
  const tmpRoot = mkdtempSync(join(tmpdir(), "gety-agy-cli-"));
  const tmpDb = join(tmpRoot, "conversation_summaries.db");
  try {
    try {
      copyFileSync(dbPath, tmpDb);
    } catch (error) {
      if (isNotFound(error)) {
        return result;
      }
      throw error;
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        copyFileSync(`${dbPath}${suffix}`, `${tmpDb}${suffix}`);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }
    const db = new DatabaseSync(tmpDb, { readOnly: false });
    try {
      const stmt = db.prepare(
        `SELECT conversation_id, title, workspace_uris, project_id, agent_name,
					parent_conversation_id, nesting_depth, last_modified_time
				FROM conversation_summaries`
      );
      for (const raw of stmt.iterate()) {
        if (!isRecord(raw)) {
          continue;
        }
        const conversationId = nonEmptyString(raw.conversation_id);
        if (conversationId == null) {
          continue;
        }
        result.set(conversationId, {
          conversationId,
          title: nonEmptyString(raw.title),
          workspaceRoots: parseWorkspaceUris(raw.workspace_uris),
          projectId: nonEmptyString(raw.project_id),
          agentName: nonEmptyString(raw.agent_name),
          parentConversationId: nonEmptyString(raw.parent_conversation_id),
          nestingDepth: typeof raw.nesting_depth === "number" && Number.isFinite(raw.nesting_depth) ? raw.nesting_depth : 0,
          lastModifiedAt: parseTimestamp(raw.last_modified_time)
        });
      }
    } catch (error) {
      console.warn(
        `Skipping Antigravity CLI conversation_summaries.db enrichment: ${error}`
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
  return result;
}
async function readAnnotationTitle(agyHome, conversationId) {
  const path = join(agyHome, "annotations", `${conversationId}.pbtxt`);
  try {
    const text = await Deno.readTextFile(path);
    return parsePbtxtTitle(text);
  } catch (error) {
    if (isNotFound(error)) {
      return void 0;
    }
    throw error;
  }
}
function parsePbtxtTitle(text) {
  const match = /(?:^|\n)\s*title\s*:\s*((?:"(?:[^"\\]|\\.)*"\s*)+)/.exec(text);
  if (match == null) {
    return void 0;
  }
  const literals = [...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)];
  if (literals.length === 0) {
    return void 0;
  }
  const combined = literals.map((part) => decodePbtxtString(part[1])).join("").trim();
  return combined === "" ? void 0 : oneLine(combined);
}
function decodePbtxtString(escaped) {
  const bytes = [];
  for (let i = 0; i < escaped.length; i += 1) {
    const ch = escaped[i];
    if (ch !== "\\" || i + 1 >= escaped.length) {
      const codePoint = escaped.codePointAt(i);
      const charStr = String.fromCodePoint(codePoint);
      for (const b of encoder.encode(charStr)) {
        bytes.push(b);
      }
      if (codePoint > 65535) {
        i += 1;
      }
      continue;
    }
    const next = escaped[i + 1];
    if (/[0-7]/.test(next)) {
      const octMatch = /^[0-7]{1,3}/.exec(escaped.slice(i + 1));
      if (octMatch != null) {
        bytes.push(parseInt(octMatch[0], 8) & 255);
        i += octMatch[0].length;
        continue;
      }
    }
    if (next === "x" || next === "X") {
      const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(escaped.slice(i + 2));
      if (hexMatch != null) {
        bytes.push(parseInt(hexMatch[0], 16) & 255);
        i += 1 + hexMatch[0].length;
        continue;
      }
    }
    if (next === "u" && /^[0-9a-fA-F]{4}/.test(escaped.slice(i + 2))) {
      const cp = parseInt(escaped.slice(i + 2, i + 6), 16);
      for (const b of encoder.encode(String.fromCharCode(cp))) {
        bytes.push(b);
      }
      i += 5;
      continue;
    }
    if (next === "U" && /^[0-9a-fA-F]{8}/.test(escaped.slice(i + 2))) {
      const cp = parseInt(escaped.slice(i + 2, i + 10), 16);
      if (cp <= 1114111) {
        for (const b of encoder.encode(String.fromCodePoint(cp))) {
          bytes.push(b);
        }
      }
      i += 9;
      continue;
    }
    const simple = {
      a: 7,
      b: 8,
      f: 12,
      n: 10,
      r: 13,
      t: 9,
      v: 11,
      "\\": 92,
      '"': 34,
      "'": 39,
      "?": 63
    };
    if (next in simple) {
      bytes.push(simple[next]);
      i += 1;
      continue;
    }
    for (const b of encoder.encode(next)) {
      bytes.push(b);
    }
    i += 1;
  }
  return decoder.decode(new Uint8Array(bytes));
}
async function parseAgySessionFile(source, options, signal) {
  if (!options.includeSubagents && isKnownSubagent(source)) {
    return null;
  }
  const accumulator = emptyAccumulator();
  const knownSubagent = isKnownSubagent(source);
  for await (const line of readJsonlLines(source.transcriptPath, signal)) {
    applyRawLine(accumulator, line, knownSubagent, options);
  }
  if (signal.aborted) {
    return null;
  }
  const session = sessionFromAccumulator(accumulator, source, options);
  return isIndexableAgySession(session, options.includeSubagents) ? session : null;
}
function buildAgySessionUpdate(session) {
  const metadata = {
    url: session.url,
    source: "agy-cli",
    source_path: session.sourcePath,
    session_id: session.id,
    message_count: session.messageCount,
    user_message_count: session.userMessageCount,
    assistant_message_count: session.assistantMessageCount,
    tool_call_count: session.toolCallCount,
    is_subagent: session.subagent,
    content_truncated: session.contentTruncated
  };
  if (session.workspaceRoots.length > 0) {
    metadata.workspace_roots = session.workspaceRoots;
    metadata.project = session.workspaceRoots[0];
  } else if (session.projectId != null) {
    metadata.project = session.projectId;
  }
  if (session.projectId != null) {
    metadata.project_id = session.projectId;
  }
  if (session.model != null) {
    metadata.model = session.model;
  }
  if (session.startedAt != null) {
    metadata.created_at = session.startedAt;
  }
  if (session.parentConversationId != null) {
    metadata.parent_session_id = session.parentConversationId;
  }
  if (session.agentName != null) {
    metadata.agent_name = session.agentName;
  }
  if (session.parseErrors > 0) {
    metadata.parse_errors = session.parseErrors;
  }
  return upsert({
    id: agySessionDocId(session.id),
    title: session.title,
    content: session.content,
    content_format: "markdown",
    doc_updated_at: session.updatedAt,
    doc_type: SESSION_DOC_TYPE,
    original_file_size: session.sourceSize,
    metadata
  });
}
function buildAgySessionDelete(session) {
  return del(agySessionDocId(session.id));
}
function agySessionDocId(conversationId) {
  return `agy-cli:session:${conversationId}`;
}
function extractUserPromptText(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  const openTag = "<USER_REQUEST>";
  const closeTag = "</USER_REQUEST>";
  const openIndex = normalized.indexOf(openTag);
  if (openIndex !== -1) {
    const bodyStart = openIndex + openTag.length;
    const trailingMarker = findTrailingMetadataStart(normalized, bodyStart);
    const searchWindow = trailingMarker === -1 ? normalized : normalized.slice(0, trailingMarker);
    const closeIndex = searchWindow.lastIndexOf(closeTag);
    if (closeIndex >= bodyStart) {
      return cleanMessageText(normalized.slice(bodyStart, closeIndex));
    }
  }
  const stripped = normalized.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "");
  return cleanMessageText(stripped);
}
function extractSubagentPrompt(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = SUBAGENT_MESSAGE_RE.exec(normalized);
  if (match == null) {
    return null;
  }
  const sender = match[1];
  const prompt = cleanMessageText(match[2]);
  if (prompt == null) {
    return null;
  }
  return { sender, prompt };
}
function parseWorkspaceUris(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const paths = [];
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.trim() === "") {
      continue;
    }
    const resolved = fileUriToPath(entry.trim());
    if (resolved !== "" && !paths.includes(resolved)) {
      paths.push(resolved);
    }
  }
  return paths;
}
function fileUriToPath(uri, os = Deno.build.os) {
  if (!uri.startsWith("file://")) {
    return uri;
  }
  const winDriveMatch = /^file:\/\/\/([A-Za-z]:\/.*)$/i.exec(uri);
  if (winDriveMatch != null) {
    const decoded = safeDecodeUri(winDriveMatch[1]);
    return os === "windows" ? decoded.replaceAll("/", "\\") : decoded;
  }
  try {
    return fileURLToPath(uri);
  } catch {
    return safeDecodeUri(uri.replace(/^file:\/\//, ""));
  }
}
function parseTimestamp(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return void 0;
  }
  const input = typeof value === "string" ? normalizeTimestampString(value) : value;
  const date = new Date(input);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970) {
    return void 0;
  }
  return date.toISOString();
}
function summarizeToolCall(call) {
  const name = nonEmptyString(call.name);
  if (name == null) {
    return null;
  }
  const args = isRecord(call.args) ? call.args : {};
  if (name === "run_command") {
    const summary = unwrappedString(args.toolSummary);
    if (summary != null) {
      return `${name}: ${truncateInline(summary)}`;
    }
    const command = unwrappedString(args.CommandLine);
    return command == null ? name : `${name}: ${inlineCode(truncateInline(command))}`;
  }
  if (name === "read_file" || name === "edit_file" || name === "write_file") {
    const path = unwrappedString(args.Path);
    return path == null ? name : `${name}: ${inlineCode(oneLine(path))}`;
  }
  if (name === "search_web") {
    const query = unwrappedString(args.query);
    return query == null ? name : `${name}: ${inlineCode(truncateInline(query))}`;
  }
  if (name === "call_mcp_tool") {
    const server = unwrappedString(args.ServerName);
    const tool = unwrappedString(args.ToolName);
    if (server != null && tool != null) {
      return `${name}: ${inlineCode(`${server}/${tool}`)}`;
    }
    return tool == null ? name : `${name}: ${inlineCode(tool)}`;
  }
  if (name === "invoke_subagent") {
    const role = unwrappedString(args.Role) ?? unwrappedString(args.TypeName);
    return role == null ? name : `${name}: ${truncateInline(role)}`;
  }
  if (name === "manage_task" || name === "manage_subagents") {
    const action = unwrappedString(args.Action);
    return action == null ? name : `${name}: ${inlineCode(action)}`;
  }
  if (name === "run_workflow") {
    const desc = unwrappedString(args.Description);
    return desc == null ? name : `${name}: ${truncateInline(desc)}`;
  }
  return name;
}
function applyRawLine(accumulator, line, knownSubagent, options) {
  if (!shouldParseLine(line, knownSubagent, options)) {
    return;
  }
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    accumulator.parseErrors += 1;
    return;
  }
  if (!isRecord(record)) {
    return;
  }
  applyRecord(accumulator, record, knownSubagent, options);
}
function shouldParseLine(line, knownSubagent, options) {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed[0] !== "{") {
    return false;
  }
  const prefix = trimmed.slice(0, 180);
  if (prefix.includes('"type":"GENERIC"') || prefix.includes('"type": "GENERIC"')) {
    return false;
  }
  if (prefix.includes('"type":"USER_INPUT"') || prefix.includes('"type": "USER_INPUT"') || prefix.includes('"type":"PLANNER_RESPONSE"') || prefix.includes('"type": "PLANNER_RESPONSE"')) {
    return true;
  }
  if (prefix.includes('"type":"SYSTEM_MESSAGE"') || prefix.includes('"type": "SYSTEM_MESSAGE"')) {
    return knownSubagent || options.includeSubagents || prefix.includes('"step_index":0') || prefix.includes('"step_index": 0');
  }
  return trimmed.includes('"USER_INPUT"') || trimmed.includes('"PLANNER_RESPONSE"') || (knownSubagent || options.includeSubagents) && trimmed.includes('"SYSTEM_MESSAGE"');
}
function applyRecord(accumulator, record, knownSubagent, options) {
  const type = nonEmptyString(record.type);
  if (type == null) {
    return;
  }
  const createdAt = parseTimestamp(record.created_at);
  if (type === "USER_INPUT") {
    const rawContent = typeof record.content === "string" ? record.content : "";
    const text2 = extractUserPromptText(rawContent);
    if (text2 == null) {
      return;
    }
    recordTimestamp(accumulator, createdAt);
    finishCurrentRound(accumulator);
    accumulator.currentRound = emptyRound();
    accumulator.currentRound.userMessages.push(text2);
    accumulator.firstPrompt ??= text2;
    accumulator.messageCount += 1;
    accumulator.userMessageCount += 1;
    return;
  }
  if (type === "SYSTEM_MESSAGE") {
    const rawContent = typeof record.content === "string" ? record.content : "";
    const subagentPrompt = extractSubagentPrompt(rawContent);
    if (subagentPrompt == null) {
      return;
    }
    const isInitialPrompt = record.step_index === 0 || knownSubagent || accumulator.userMessageCount === 0;
    if (!isInitialPrompt && !accumulator.sawSubagentSystemPrompt) {
      return;
    }
    accumulator.sawSubagentSystemPrompt = true;
    accumulator.inferredParentId ??= subagentPrompt.sender;
    if (!options.includeSubagents) {
      return;
    }
    recordTimestamp(accumulator, createdAt);
    finishCurrentRound(accumulator);
    accumulator.currentRound = emptyRound();
    accumulator.currentRound.userMessages.push(subagentPrompt.prompt);
    accumulator.firstPrompt ??= subagentPrompt.prompt;
    accumulator.messageCount += 1;
    accumulator.userMessageCount += 1;
    return;
  }
  if (type !== "PLANNER_RESPONSE") {
    return;
  }
  const model = nonEmptyString(record.model);
  if (model != null) {
    accumulator.model = model;
  }
  if (options.includeToolCalls && Array.isArray(record.tool_calls)) {
    for (const item of record.tool_calls) {
      if (!isRecord(item)) {
        continue;
      }
      const summary = summarizeToolCall(item);
      if (summary == null) {
        continue;
      }
      ensureRound(accumulator).toolCalls.push(summary);
      accumulator.toolCallCount += 1;
    }
  }
  const text = typeof record.content === "string" ? cleanMessageText(record.content) : null;
  if (text != null) {
    recordTimestamp(accumulator, createdAt);
    ensureRound(accumulator).assistantMessages.push(text);
    accumulator.messageCount += 1;
    accumulator.assistantMessageCount += 1;
  }
}
function emptyAccumulator() {
  return {
    sawSubagentSystemPrompt: false,
    messageCount: 0,
    userMessageCount: 0,
    assistantMessageCount: 0,
    toolCallCount: 0,
    parseErrors: 0,
    rounds: [],
    currentRound: null
  };
}
function sessionFromAccumulator(accumulator, source, options) {
  finishCurrentRound(accumulator);
  const parentConversationId = source.summary?.parentConversationId ?? accumulator.inferredParentId;
  const subagent = isKnownSubagent(source) || accumulator.sawSubagentSystemPrompt && parentConversationId != null;
  const workspaceRoots = source.summary?.workspaceRoots ?? [];
  const title = chooseTitle(source, accumulator);
  const updatedAt = accumulator.lastMessageAt ?? source.summary?.lastModifiedAt ?? new Date(source.mtimeMs).toISOString();
  const rendered = renderSessionContent(title, accumulator.rounds, {
    id: source.conversationId,
    workspaceRoots,
    model: accumulator.model,
    parentConversationId,
    agentName: source.summary?.agentName,
    subagent,
    homeDir: options.homeDir ?? ""
  });
  return {
    id: source.conversationId,
    title,
    sourcePath: source.transcriptPath,
    sourceSize: source.size,
    url: pathToFileURL(source.transcriptPath).href,
    startedAt: accumulator.startedAt,
    updatedAt,
    workspaceRoots,
    projectId: source.summary?.projectId,
    model: accumulator.model,
    agentName: source.summary?.agentName,
    parentConversationId,
    subagent,
    messageCount: accumulator.messageCount,
    userMessageCount: accumulator.userMessageCount,
    assistantMessageCount: accumulator.assistantMessageCount,
    toolCallCount: accumulator.toolCallCount,
    parseErrors: accumulator.parseErrors,
    contentTruncated: rendered.truncated,
    content: rendered.content
  };
}
function chooseTitle(source, accumulator) {
  return cleanTitle(source.annotationTitle) ?? cleanTitle(source.summary?.title) ?? firstPromptTitle(accumulator.firstPrompt) ?? source.conversationId;
}
function cleanTitle(value) {
  const cleaned = value?.trim();
  if (!cleaned) {
    return null;
  }
  return oneLine(cleaned);
}
function firstPromptTitle(prompt) {
  if (prompt == null) {
    return null;
  }
  const firstParagraph = prompt.split(/\n\s*\n/)[0]?.trim();
  if (!firstParagraph) {
    return null;
  }
  const line = oneLine(firstParagraph);
  return line.length > 120 ? `${line.slice(0, 120)}\u2026` : line;
}
function renderSessionContent(title, rounds, meta) {
  const lines = [`# ${oneLine(title) || "Untitled Antigravity CLI session"}`];
  const sessionLines = renderSessionMeta(meta);
  if (sessionLines.length > 0) {
    lines.push("", "## Session", "", ...sessionLines);
  }
  let content = lines.join("\n");
  let bytes = encoder.encode(content).byteLength;
  let truncated = false;
  for (const round of rounds) {
    const roundLines = [];
    if (round.userMessages.length > 0) {
      roundLines.push("## User", "", round.userMessages.join("\n\n"));
    }
    if (round.assistantMessages.length > 0) {
      if (roundLines.length > 0) {
        roundLines.push("");
      }
      roundLines.push(
        "## Antigravity CLI",
        "",
        round.assistantMessages.join("\n\n")
      );
    }
    if (round.toolCalls.length > 0) {
      if (roundLines.length > 0) {
        roundLines.push("");
      }
      roundLines.push(
        "## Tool Calls",
        "",
        ...round.toolCalls.map((toolCall) => `- ${toolCall}`)
      );
    }
    if (roundLines.length === 0) {
      continue;
    }
    const block = `

---

${roundLines.join("\n")}`;
    const blockBytes = encoder.encode(block).byteLength;
    if (bytes + blockBytes > MAX_CONTENT_BYTES) {
      truncated = true;
      const remaining = MAX_CONTENT_BYTES - bytes;
      if (remaining > 0 && rounds.length === 1) {
        content += clampUtf8(block, remaining).trimEnd();
      }
      break;
    }
    content += block;
    bytes += blockBytes;
  }
  return { content, truncated };
}
function renderSessionMeta(meta) {
  const lines = [];
  if (meta.id !== "") {
    lines.push(`- Session ID: ${inlineCode(meta.id)}`);
  }
  if (meta.workspaceRoots.length === 1) {
    lines.push(
      `- Workspace: ${inlineCode(tildeHome(meta.workspaceRoots[0], meta.homeDir))}`
    );
  } else if (meta.workspaceRoots.length > 1) {
    lines.push(
      "- Workspace:",
      ...meta.workspaceRoots.map(
        (root) => `  - ${inlineCode(tildeHome(root, meta.homeDir))}`
      )
    );
  }
  if (meta.model != null) {
    lines.push(`- Model: ${inlineCode(meta.model)}`);
  }
  if (meta.subagent && meta.parentConversationId != null) {
    lines.push(`- Parent Session: ${inlineCode(meta.parentConversationId)}`);
  }
  if (meta.agentName != null) {
    lines.push(`- Agent: ${inlineCode(meta.agentName)}`);
  }
  return lines;
}
async function locateTranscript(logsDir) {
  const candidates = [
    "transcript_full.jsonl",
    "transcript.jsonl"
  ];
  for (const name of candidates) {
    const path = join(logsDir, name);
    try {
      const stat = await Deno.stat(path);
      if (!stat.isFile) {
        continue;
      }
      return {
        kind: "found",
        path,
        name,
        mtimeMs: stat.mtime?.getTime() ?? 0,
        size: stat.size
      };
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        continue;
      }
      if (error instanceof Deno.errors.NotCapable) {
        throw error;
      }
      return { kind: "error" };
    }
  }
  return { kind: "missing" };
}
async function* readJsonlLines(path, signal) {
  const file = await Deno.open(path, { read: true });
  const streamDecoder = new TextDecoder();
  const chunk = new Uint8Array(READ_CHUNK_SIZE);
  let buffer = "";
  try {
    while (!signal.aborted) {
      const bytesRead = await file.read(chunk);
      if (bytesRead == null) {
        break;
      }
      buffer += streamDecoder.decode(chunk.subarray(0, bytesRead), {
        stream: true
      });
      let lineEnd = buffer.indexOf("\n");
      while (lineEnd >= 0) {
        yield trimLineEnding(buffer.slice(0, lineEnd));
        buffer = buffer.slice(lineEnd + 1);
        lineEnd = buffer.indexOf("\n");
      }
    }
    if (!signal.aborted) {
      buffer += streamDecoder.decode();
      if (buffer.trim() !== "") {
        yield trimLineEnding(buffer);
      }
    }
  } finally {
    file.close();
  }
}
function buildMetaFingerprint(annotationTitle, summary) {
  return JSON.stringify({
    a: annotationTitle ?? "",
    t: summary?.title ?? "",
    w: summary?.workspaceRoots ?? [],
    p: summary?.projectId ?? "",
    n: summary?.agentName ?? "",
    r: summary?.parentConversationId ?? "",
    d: summary?.nestingDepth ?? 0
  });
}
function findTrailingMetadataStart(text, fromIndex) {
  const candidates = [
    text.indexOf("\n<ADDITIONAL_METADATA>", fromIndex),
    text.indexOf("\n<USER_SETTINGS_CHANGE>", fromIndex)
  ].filter((index) => index !== -1);
  return candidates.length === 0 ? -1 : Math.min(...candidates);
}
function recordTimestamp(accumulator, timestamp) {
  if (timestamp == null) {
    return;
  }
  accumulator.startedAt ??= timestamp;
  accumulator.lastMessageAt = timestamp;
}
function ensureRound(accumulator) {
  if (accumulator.currentRound == null) {
    accumulator.currentRound = emptyRound();
  }
  return accumulator.currentRound;
}
function finishCurrentRound(accumulator) {
  const round = accumulator.currentRound;
  if (round == null) {
    return;
  }
  if (round.userMessages.length > 0 || round.assistantMessages.length > 0 || round.toolCalls.length > 0) {
    accumulator.rounds.push(round);
  }
  accumulator.currentRound = null;
}
function emptyRound() {
  return {
    userMessages: [],
    assistantMessages: [],
    toolCalls: []
  };
}
function unwrappedString(value) {
  if (typeof value !== "string") {
    return void 0;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return void 0;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("{") && trimmed.endsWith("}") || trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim() === "" ? void 0 : parsed;
      }
    } catch {
    }
  }
  return trimmed;
}
function normalizeTimestampString(value) {
  const trimmed = value.trim();
  const goLike = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/.exec(trimmed);
  if (goLike != null) {
    const frac = goLike[3] ? `.${goLike[3].slice(0, 3).padEnd(3, "0")}` : "";
    const tz = goLike[4] ?? "Z";
    return `${goLike[1]}T${goLike[2]}${frac}${tz}`;
  }
  return trimmed;
}
function tildeHome(path, homeDir) {
  const home = homeDir.replace(/[\\/]+$/, "");
  if (!home) {
    return path;
  }
  const normPath = path.replaceAll("\\", "/");
  const normHome = home.replaceAll("\\", "/");
  const isWindowsStyle = /^[A-Za-z]:\//.test(normHome);
  const left = isWindowsStyle ? normPath.toLowerCase() : normPath;
  const right = isWindowsStyle ? normHome.toLowerCase() : normHome;
  if (left === right || left.startsWith(`${right}/`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}
function inlineCode(value) {
  const runs = value.match(/`+/g) ?? [];
  const fenceLen = runs.reduce((max, run) => Math.max(max, run.length), 0) + 1;
  const fence = "`".repeat(fenceLen);
  const padded = value.startsWith("`") || value.endsWith("`") || value.startsWith(" ") || value.endsWith(" ") ? ` ${value} ` : value;
  return `${fence}${padded}${fence}`;
}
function clampUtf8(text, maxBytes) {
  const encoded = encoder.encode(text);
  if (encoded.byteLength <= maxBytes) {
    return text;
  }
  let end = maxBytes;
  while (end > 0 && (encoded[end] & 192) === 128) {
    end -= 1;
  }
  return decoder.decode(encoded.subarray(0, end));
}
function truncateInline(value) {
  const line = oneLine(value);
  return line.length > MAX_TOOL_SUMMARY_CHARS ? `${line.slice(0, MAX_TOOL_SUMMARY_CHARS - 1)}\u2026` : line;
}
function cleanMessageText(text) {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  return cleaned === "" ? null : cleaned;
}
function oneLine(value) {
  return value.replace(/\s+/g, " ").trim();
}
function nonEmptyString(value) {
  if (typeof value !== "string") {
    return void 0;
  }
  const trimmed = value.trim();
  return trimmed === "" ? void 0 : trimmed;
}
function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
function isNotFound(error) {
  return error?.code === "ENOENT" || error instanceof Deno.errors.NotFound;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function trimLineEnding(line) {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

// src/index.ts
var STATE_SCHEMA_VERSION = 1;
var AgyCliConnector = class extends Connector {
  async *poll() {
    yield* pollAgyCli(
      {
        agyHome: this.expandHome("~/.gemini/antigravity-cli"),
        homeDir: this.homeDir,
        includeToolCalls: this.config.include_tool_calls === true,
        includeSubagents: this.config.include_subagents === true
      },
      this.lastState,
      this.signal
    );
  }
};
async function* pollAgyCli(options, lastState, signal) {
  const configOptions = {
    includeToolCalls: options.includeToolCalls,
    includeSubagents: options.includeSubagents
  };
  const state = initialState(lastState, configOptions);
  const forceReindex = state !== lastState;
  const previousSessions = state.sessions ?? {};
  const listing = await listAgySessionSources(options.agyHome, signal);
  if (signal.aborted) {
    return;
  }
  let complete = listing.complete;
  const currentSessions = {};
  const currentIndexed = /* @__PURE__ */ new Set();
  let reparsed = false;
  for (const source of listing.sessions) {
    if (signal.aborted) {
      return;
    }
    const previous = previousSessions[source.conversationId];
    if (!sessionNeedsParse(source, previous)) {
      currentSessions[source.conversationId] = previous;
      if (previous.indexed) {
        currentIndexed.add(previous.session_id);
      }
      continue;
    }
    if (!options.includeSubagents && isKnownSubagent(source)) {
      reparsed = true;
      currentSessions[source.conversationId] = {
        session_id: source.conversationId,
        transcript_name: source.transcriptName,
        mtime_ms: source.mtimeMs,
        size: source.size,
        meta_fingerprint: source.metaFingerprint,
        indexed: false
      };
      continue;
    }
    let session;
    try {
      session = await parseAgySessionFile(
        source,
        {
          includeToolCalls: options.includeToolCalls,
          includeSubagents: options.includeSubagents,
          homeDir: options.homeDir
        },
        signal
      );
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      if (error instanceof Deno.errors.NotFound) {
        complete = false;
        continue;
      }
      throw error;
    }
    if (signal.aborted) {
      return;
    }
    reparsed = true;
    currentSessions[source.conversationId] = {
      session_id: source.conversationId,
      transcript_name: source.transcriptName,
      mtime_ms: source.mtimeMs,
      size: source.size,
      meta_fingerprint: source.metaFingerprint,
      indexed: session != null
    };
    if (session != null) {
      currentIndexed.add(session.id);
      yield { updates: [buildAgySessionUpdate(session)] };
    }
  }
  if (forceReindex && !complete) {
    return;
  }
  if (!complete) {
    for (const [id, previous] of Object.entries(previousSessions)) {
      currentSessions[id] ??= previous;
    }
  }
  const known = state.indexed_sessions ?? [];
  const { deleted, indexed } = reconcileSessions(
    known,
    currentIndexed,
    complete
  );
  const indexedSet = new Set(indexed);
  if (state === lastState && !reparsed && deleted.length === 0 && Object.keys(currentSessions).length === Object.keys(previousSessions).length && indexedSet.size === known.length && known.every((id) => indexedSet.has(id))) {
    return;
  }
  yield {
    updates: deleted.map((id) => buildAgySessionDelete({ id })),
    state: nextState(currentSessions, indexed, configOptions)
  };
}
function initialState(state, options) {
  if (state?.schema_version !== STATE_SCHEMA_VERSION || state.include_tool_calls !== options.includeToolCalls || state.include_subagents !== options.includeSubagents) {
    const indexed = state?.indexed_sessions ?? Object.values(state?.sessions ?? {}).flatMap(
      (entry) => entry.indexed ? [entry.session_id] : []
    );
    return nextState({}, indexed, options);
  }
  return state;
}
function sessionNeedsParse(source, previous) {
  return previous == null || previous.transcript_name !== source.transcriptName || previous.mtime_ms !== source.mtimeMs || previous.size !== source.size || previous.meta_fingerprint !== source.metaFingerprint;
}
function reconcileSessions(known, current, complete) {
  const deleted = complete ? known.filter((id) => !current.has(id)) : [];
  const indexed = complete ? [...current] : [...current, ...known];
  return { deleted, indexed };
}
function nextState(sessions, indexedSessions, options) {
  return {
    schema_version: STATE_SCHEMA_VERSION,
    include_tool_calls: options.includeToolCalls,
    include_subagents: options.includeSubagents,
    sessions: Object.fromEntries(
      Object.entries(sessions).sort(
        ([left], [right]) => left.localeCompare(right)
      )
    ),
    indexed_sessions: [...new Set(indexedSessions)].sort()
  };
}
export {
  AgyCliConnector as default,
  initialState,
  nextState,
  pollAgyCli,
  reconcileSessions,
  sessionNeedsParse
};
//# sourceMappingURL=main.js.map
