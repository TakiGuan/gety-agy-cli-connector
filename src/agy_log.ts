import { del, type Doc, type DocUpdate, upsert } from '@gety-ai/connector-sdk';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

type JsonValue = Exclude<Doc['metadata'], undefined>;

export type TranscriptFileName = 'transcript_full.jsonl' | 'transcript.jsonl';

export interface AgyConversationSummary {
	conversationId: string;
	title?: string;
	workspaceRoots: string[];
	projectId?: string;
	agentName?: string;
	parentConversationId?: string;
	nestingDepth: number;
	lastModifiedAt?: string;
}

export interface AgySessionSource {
	conversationId: string;
	transcriptPath: string;
	transcriptName: TranscriptFileName;
	mtimeMs: number;
	size: number;
	annotationTitle?: string;
	summary?: AgyConversationSummary;
	metaFingerprint: string;
}

export interface AgySessionListing {
	sessions: AgySessionSource[];
	complete: boolean;
}

export interface ParseAgySessionOptions {
	includeToolCalls: boolean;
	includeSubagents: boolean;
	homeDir?: string;
}

export interface AgySession {
	id: string;
	title: string;
	sourcePath: string;
	sourceSize: number;
	url: string;
	startedAt?: string;
	updatedAt: string;
	workspaceRoots: string[];
	projectId?: string;
	model?: string;
	agentName?: string;
	parentConversationId?: string;
	subagent: boolean;
	messageCount: number;
	userMessageCount: number;
	assistantMessageCount: number;
	toolCallCount: number;
	parseErrors: number;
	contentTruncated: boolean;
	content: string;
}

interface RawToolCall {
	name?: unknown;
	args?: unknown;
}

interface TranscriptRecord {
	step_index?: unknown;
	source?: unknown;
	type?: unknown;
	status?: unknown;
	created_at?: unknown;
	model?: unknown;
	content?: unknown;
	tool_calls?: unknown;
}

interface ConversationRound {
	userMessages: string[];
	assistantMessages: string[];
	toolCalls: string[];
}

interface SessionContentMeta {
	id: string;
	workspaceRoots: readonly string[];
	model?: string;
	parentConversationId?: string;
	agentName?: string;
	subagent: boolean;
	homeDir: string;
}

interface ParseAccumulator {
	firstPrompt?: string;
	startedAt?: string;
	lastMessageAt?: string;
	model?: string;
	inferredParentId?: string;
	sawSubagentSystemPrompt: boolean;
	messageCount: number;
	userMessageCount: number;
	assistantMessageCount: number;
	toolCallCount: number;
	parseErrors: number;
	rounds: ConversationRound[];
	currentRound: ConversationRound | null;
}

const SESSION_DOC_TYPE = 'agy_cli:session';
const MAX_CONTENT_BYTES = 3 * 1024 * 1024;
const READ_CHUNK_SIZE = 64 * 1024;
const MAX_TOOL_SUMMARY_CHARS = 140;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBAGENT_MESSAGE_RE =
	/\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+priority=\S+\s+content=([\s\S]*?)(?:\n?<\/SYSTEM_MESSAGE>|$)/i;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function isKnownSubagent(
	source: Pick<AgySessionSource, 'summary'>,
): boolean {
	return Boolean(source.summary?.parentConversationId) ||
		(source.summary?.nestingDepth ?? 0) > 0;
}

export function isIndexableAgySession(
	session: Pick<
		AgySession,
		'subagent' | 'userMessageCount' | 'assistantMessageCount'
	>,
	includeSubagents: boolean,
): boolean {
	return (includeSubagents || !session.subagent) &&
		session.userMessageCount > 0 &&
		session.assistantMessageCount > 0;
}

export async function listAgySessionSources(
	agyHome: string,
	signal: AbortSignal,
): Promise<AgySessionListing> {
	const brainDir = join(agyHome, 'brain');
	let entries: Deno.DirEntry[];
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
				`Antigravity CLI brain directory not found: ${brainDir}. Run agy at least once to create it.`,
			);
		}
		throw error;
	}

	const summaries = readConversationSummaries(agyHome);
	const sessions: AgySessionSource[] = [];
	let complete = true;

	for (const entry of entries) {
		if (signal.aborted) {
			return { sessions, complete: false };
		}
		if (!entry.isDirectory || entry.name.startsWith('.')) {
			continue;
		}

		const conversationId = entry.name;
		const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
		const transcript = await locateTranscript(logsDir);
		if (transcript.kind === 'error') {
			complete = false;
			continue;
		}
		if (transcript.kind === 'missing') {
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
			metaFingerprint: buildMetaFingerprint(annotationTitle, summary),
		});
	}

	sessions.sort((a, b) =>
		a.mtimeMs - b.mtimeMs || a.conversationId.localeCompare(b.conversationId)
	);
	return { sessions, complete };
}

export function readConversationSummaries(
	agyHome: string,
): Map<string, AgyConversationSummary> {
	const dbPath = join(agyHome, 'conversation_summaries.db');
	const result = new Map<string, AgyConversationSummary>();
	const tmpRoot = mkdtempSync(join(tmpdir(), 'gety-agy-cli-'));
	const tmpDb = join(tmpRoot, 'conversation_summaries.db');

	try {
		try {
			copyFileSync(dbPath, tmpDb);
		} catch (error) {
			if (isNotFound(error)) {
				return result;
			}
			throw error;
		}

		for (const suffix of ['-wal', '-shm', '-journal']) {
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
				FROM conversation_summaries`,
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
					nestingDepth: typeof raw.nesting_depth === 'number' &&
							Number.isFinite(raw.nesting_depth)
						? raw.nesting_depth
						: 0,
					lastModifiedAt: parseTimestamp(raw.last_modified_time),
				});
			}
		} catch (error) {
			console.warn(
				`Skipping Antigravity CLI conversation_summaries.db enrichment: ${error}`,
			);
		} finally {
			db.close();
		}
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}

	return result;
}

export async function readAnnotationTitle(
	agyHome: string,
	conversationId: string,
): Promise<string | undefined> {
	const path = join(agyHome, 'annotations', `${conversationId}.pbtxt`);
	try {
		const text = await Deno.readTextFile(path);
		return parsePbtxtTitle(text);
	} catch (error) {
		if (isNotFound(error)) {
			return undefined;
		}
		throw error;
	}
}

export function parsePbtxtTitle(text: string): string | undefined {
	const match = /(?:^|\n)\s*title\s*:\s*((?:"(?:[^"\\]|\\.)*"\s*)+)/.exec(text);
	if (match == null) {
		return undefined;
	}

	const literals = [...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)];
	if (literals.length === 0) {
		return undefined;
	}

	const combined = literals
		.map((part) => decodePbtxtString(part[1]))
		.join('')
		.trim();
	return combined === '' ? undefined : oneLine(combined);
}

export function decodePbtxtString(escaped: string): string {
	const bytes: number[] = [];
	for (let i = 0; i < escaped.length; i += 1) {
		const ch = escaped[i];
		if (ch !== '\\' || i + 1 >= escaped.length) {
			const codePoint = escaped.codePointAt(i)!;
			const charStr = String.fromCodePoint(codePoint);
			for (const b of encoder.encode(charStr)) {
				bytes.push(b);
			}
			if (codePoint > 0xffff) {
				i += 1;
			}
			continue;
		}

		const next = escaped[i + 1];
		if (/[0-7]/.test(next)) {
			const octMatch = /^[0-7]{1,3}/.exec(escaped.slice(i + 1));
			if (octMatch != null) {
				bytes.push(parseInt(octMatch[0], 8) & 0xff);
				i += octMatch[0].length;
				continue;
			}
		}

		if (next === 'x' || next === 'X') {
			const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(escaped.slice(i + 2));
			if (hexMatch != null) {
				bytes.push(parseInt(hexMatch[0], 16) & 0xff);
				i += 1 + hexMatch[0].length;
				continue;
			}
		}

		if (next === 'u' && /^[0-9a-fA-F]{4}/.test(escaped.slice(i + 2))) {
			const cp = parseInt(escaped.slice(i + 2, i + 6), 16);
			for (const b of encoder.encode(String.fromCharCode(cp))) {
				bytes.push(b);
			}
			i += 5;
			continue;
		}

		if (next === 'U' && /^[0-9a-fA-F]{8}/.test(escaped.slice(i + 2))) {
			const cp = parseInt(escaped.slice(i + 2, i + 10), 16);
			if (cp <= 0x10ffff) {
				for (const b of encoder.encode(String.fromCodePoint(cp))) {
					bytes.push(b);
				}
			}
			i += 9;
			continue;
		}

		const simple: Record<string, number> = {
			a: 0x07,
			b: 0x08,
			f: 0x0c,
			n: 0x0a,
			r: 0x0d,
			t: 0x09,
			v: 0x0b,
			'\\': 0x5c,
			'"': 0x22,
			"'": 0x27,
			'?': 0x3f,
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

export async function parseAgySessionFile(
	source: AgySessionSource,
	options: ParseAgySessionOptions,
	signal: AbortSignal,
): Promise<AgySession | null> {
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
	return isIndexableAgySession(session, options.includeSubagents)
		? session
		: null;
}

export function parseAgySessionLines(
	lines: readonly string[],
	source: AgySessionSource,
	options: ParseAgySessionOptions,
): AgySession {
	const accumulator = emptyAccumulator();
	const knownSubagent = isKnownSubagent(source);
	for (const line of lines) {
		applyRawLine(accumulator, line, knownSubagent, options);
	}
	return sessionFromAccumulator(accumulator, source, options);
}

export function buildAgySessionUpdate(session: AgySession): DocUpdate {
	const metadata: Record<string, JsonValue> = {
		url: session.url,
		source: 'agy-cli',
		source_path: session.sourcePath,
		session_id: session.id,
		message_count: session.messageCount,
		user_message_count: session.userMessageCount,
		assistant_message_count: session.assistantMessageCount,
		tool_call_count: session.toolCallCount,
		is_subagent: session.subagent,
		content_truncated: session.contentTruncated,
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
		content_format: 'markdown',
		doc_updated_at: session.updatedAt,
		doc_type: SESSION_DOC_TYPE,
		original_file_size: session.sourceSize,
		metadata,
	});
}

export function buildAgySessionDelete(
	session: Pick<AgySession, 'id'>,
): DocUpdate {
	return del(agySessionDocId(session.id));
}

export function agySessionDocId(conversationId: string): string {
	return `agy-cli:session:${conversationId}`;
}

export function extractUserPromptText(content: string): string | null {
	const normalized = content.replace(/\r\n/g, '\n');
	const openTag = '<USER_REQUEST>';
	const closeTag = '</USER_REQUEST>';
	const openIndex = normalized.indexOf(openTag);
	if (openIndex !== -1) {
		const bodyStart = openIndex + openTag.length;
		const trailingMarker = findTrailingMetadataStart(normalized, bodyStart);
		const searchWindow = trailingMarker === -1
			? normalized
			: normalized.slice(0, trailingMarker);
		const closeIndex = searchWindow.lastIndexOf(closeTag);
		if (closeIndex >= bodyStart) {
			return cleanMessageText(normalized.slice(bodyStart, closeIndex));
		}
	}

	const stripped = normalized
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
	return cleanMessageText(stripped);
}

export function extractSubagentPrompt(
	content: string,
): { sender: string; prompt: string } | null {
	const normalized = content.replace(/\r\n/g, '\n');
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

export function parseWorkspaceUris(raw: unknown): string[] {
	if (typeof raw !== 'string' || raw.trim() === '') {
		return [];
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) {
		return [];
	}

	const paths: string[] = [];
	for (const entry of parsed) {
		if (typeof entry !== 'string' || entry.trim() === '') {
			continue;
		}
		const resolved = fileUriToPath(entry.trim());
		if (resolved !== '' && !paths.includes(resolved)) {
			paths.push(resolved);
		}
	}
	return paths;
}

export function fileUriToPath(
	uri: string,
	os: typeof Deno.build.os = Deno.build.os,
): string {
	if (!uri.startsWith('file://')) {
		return uri;
	}

	const winDriveMatch = /^file:\/\/\/([A-Za-z]:\/.*)$/i.exec(uri);
	if (winDriveMatch != null) {
		const decoded = safeDecodeUri(winDriveMatch[1]);
		return os === 'windows' ? decoded.replaceAll('/', '\\') : decoded;
	}

	try {
		return fileURLToPath(uri);
	} catch {
		return safeDecodeUri(uri.replace(/^file:\/\//, ''));
	}
}

export function parseTimestamp(value: unknown): string | undefined {
	if (typeof value !== 'string' && typeof value !== 'number') {
		return undefined;
	}
	const input = typeof value === 'string'
		? normalizeTimestampString(value)
		: value;
	const date = new Date(input);
	if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970) {
		return undefined;
	}
	return date.toISOString();
}

export function summarizeToolCall(call: RawToolCall): string | null {
	const name = nonEmptyString(call.name);
	if (name == null) {
		return null;
	}

	const args = isRecord(call.args) ? call.args : {};
	if (name === 'run_command') {
		const summary = unwrappedString(args.toolSummary);
		if (summary != null) {
			return `${name}: ${truncateInline(summary)}`;
		}
		const command = unwrappedString(args.CommandLine);
		return command == null
			? name
			: `${name}: ${inlineCode(truncateInline(command))}`;
	}

	if (name === 'read_file' || name === 'edit_file' || name === 'write_file') {
		const path = unwrappedString(args.Path);
		return path == null ? name : `${name}: ${inlineCode(oneLine(path))}`;
	}

	if (name === 'search_web') {
		const query = unwrappedString(args.query);
		return query == null
			? name
			: `${name}: ${inlineCode(truncateInline(query))}`;
	}

	if (name === 'call_mcp_tool') {
		const server = unwrappedString(args.ServerName);
		const tool = unwrappedString(args.ToolName);
		if (server != null && tool != null) {
			return `${name}: ${inlineCode(`${server}/${tool}`)}`;
		}
		return tool == null ? name : `${name}: ${inlineCode(tool)}`;
	}

	if (name === 'invoke_subagent') {
		const role = unwrappedString(args.Role) ?? unwrappedString(args.TypeName);
		return role == null ? name : `${name}: ${truncateInline(role)}`;
	}

	if (name === 'manage_task' || name === 'manage_subagents') {
		const action = unwrappedString(args.Action);
		return action == null ? name : `${name}: ${inlineCode(action)}`;
	}

	if (name === 'run_workflow') {
		const desc = unwrappedString(args.Description);
		return desc == null ? name : `${name}: ${truncateInline(desc)}`;
	}

	return name;
}

function applyRawLine(
	accumulator: ParseAccumulator,
	line: string,
	knownSubagent: boolean,
	options: ParseAgySessionOptions,
): void {
	if (!shouldParseLine(line, knownSubagent, options)) {
		return;
	}

	let record: unknown;
	try {
		record = JSON.parse(line);
	} catch {
		accumulator.parseErrors += 1;
		return;
	}
	if (!isRecord(record)) {
		return;
	}
	applyRecord(accumulator, record as TranscriptRecord, knownSubagent, options);
}

function shouldParseLine(
	line: string,
	knownSubagent: boolean,
	options: ParseAgySessionOptions,
): boolean {
	const trimmed = line.trim();
	if (trimmed === '' || trimmed[0] !== '{') {
		return false;
	}

	const prefix = trimmed.slice(0, 180);
	if (
		prefix.includes('"type":"GENERIC"') || prefix.includes('"type": "GENERIC"')
	) {
		return false;
	}

	if (
		prefix.includes('"type":"USER_INPUT"') ||
		prefix.includes('"type": "USER_INPUT"') ||
		prefix.includes('"type":"PLANNER_RESPONSE"') ||
		prefix.includes('"type": "PLANNER_RESPONSE"')
	) {
		return true;
	}

	if (
		prefix.includes('"type":"SYSTEM_MESSAGE"') ||
		prefix.includes('"type": "SYSTEM_MESSAGE"')
	) {
		return knownSubagent || options.includeSubagents ||
			prefix.includes('"step_index":0') || prefix.includes('"step_index": 0');
	}

	return trimmed.includes('"USER_INPUT"') ||
		trimmed.includes('"PLANNER_RESPONSE"') ||
		((knownSubagent || options.includeSubagents) &&
			trimmed.includes('"SYSTEM_MESSAGE"'));
}

function applyRecord(
	accumulator: ParseAccumulator,
	record: TranscriptRecord,
	knownSubagent: boolean,
	options: ParseAgySessionOptions,
): void {
	const type = nonEmptyString(record.type);
	if (type == null) {
		return;
	}

	const createdAt = parseTimestamp(record.created_at);

	if (type === 'USER_INPUT') {
		const rawContent = typeof record.content === 'string' ? record.content : '';
		const text = extractUserPromptText(rawContent);
		if (text == null) {
			return;
		}
		recordTimestamp(accumulator, createdAt);
		finishCurrentRound(accumulator);
		accumulator.currentRound = emptyRound();
		accumulator.currentRound.userMessages.push(text);
		accumulator.firstPrompt ??= text;
		accumulator.messageCount += 1;
		accumulator.userMessageCount += 1;
		return;
	}

	if (type === 'SYSTEM_MESSAGE') {
		const rawContent = typeof record.content === 'string' ? record.content : '';
		const subagentPrompt = extractSubagentPrompt(rawContent);
		if (subagentPrompt == null) {
			return;
		}
		const isInitialPrompt = record.step_index === 0 || knownSubagent ||
			accumulator.userMessageCount === 0;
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

	if (type !== 'PLANNER_RESPONSE') {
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
			const summary = summarizeToolCall(item as RawToolCall);
			if (summary == null) {
				continue;
			}
			ensureRound(accumulator).toolCalls.push(summary);
			accumulator.toolCallCount += 1;
		}
	}

	const text = typeof record.content === 'string'
		? cleanMessageText(record.content)
		: null;
	if (text != null) {
		recordTimestamp(accumulator, createdAt);
		ensureRound(accumulator).assistantMessages.push(text);
		accumulator.messageCount += 1;
		accumulator.assistantMessageCount += 1;
	}
}

function emptyAccumulator(): ParseAccumulator {
	return {
		sawSubagentSystemPrompt: false,
		messageCount: 0,
		userMessageCount: 0,
		assistantMessageCount: 0,
		toolCallCount: 0,
		parseErrors: 0,
		rounds: [],
		currentRound: null,
	};
}

function sessionFromAccumulator(
	accumulator: ParseAccumulator,
	source: AgySessionSource,
	options: ParseAgySessionOptions,
): AgySession {
	finishCurrentRound(accumulator);

	const parentConversationId = source.summary?.parentConversationId ??
		accumulator.inferredParentId;
	const subagent = isKnownSubagent(source) ||
		(accumulator.sawSubagentSystemPrompt && parentConversationId != null);
	const workspaceRoots = source.summary?.workspaceRoots ?? [];
	const title = chooseTitle(source, accumulator);
	const updatedAt = accumulator.lastMessageAt ??
		source.summary?.lastModifiedAt ??
		new Date(source.mtimeMs).toISOString();
	const rendered = renderSessionContent(title, accumulator.rounds, {
		id: source.conversationId,
		workspaceRoots,
		model: accumulator.model,
		parentConversationId,
		agentName: source.summary?.agentName,
		subagent,
		homeDir: options.homeDir ?? '',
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
		content: rendered.content,
	};
}

function chooseTitle(
	source: AgySessionSource,
	accumulator: ParseAccumulator,
): string {
	return cleanTitle(source.annotationTitle) ??
		cleanTitle(source.summary?.title) ??
		firstPromptTitle(accumulator.firstPrompt) ??
		source.conversationId;
}

function cleanTitle(value: string | undefined): string | null {
	const cleaned = value?.trim();
	if (!cleaned) {
		return null;
	}
	return oneLine(cleaned);
}

function firstPromptTitle(prompt: string | undefined): string | null {
	if (prompt == null) {
		return null;
	}
	const firstParagraph = prompt.split(/\n\s*\n/)[0]?.trim();
	if (!firstParagraph) {
		return null;
	}
	const line = oneLine(firstParagraph);
	return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

function renderSessionContent(
	title: string,
	rounds: readonly ConversationRound[],
	meta: SessionContentMeta,
): { content: string; truncated: boolean } {
	const lines = [`# ${oneLine(title) || 'Untitled Antigravity CLI session'}`];
	const sessionLines = renderSessionMeta(meta);
	if (sessionLines.length > 0) {
		lines.push('', '## Session', '', ...sessionLines);
	}

	let content = lines.join('\n');
	let bytes = encoder.encode(content).byteLength;
	let truncated = false;

	for (const round of rounds) {
		const roundLines: string[] = [];
		if (round.userMessages.length > 0) {
			roundLines.push('## User', '', round.userMessages.join('\n\n'));
		}
		if (round.assistantMessages.length > 0) {
			if (roundLines.length > 0) {
				roundLines.push('');
			}
			roundLines.push(
				'## Antigravity CLI',
				'',
				round.assistantMessages.join('\n\n'),
			);
		}
		if (round.toolCalls.length > 0) {
			if (roundLines.length > 0) {
				roundLines.push('');
			}
			roundLines.push(
				'## Tool Calls',
				'',
				...round.toolCalls.map((toolCall) => `- ${toolCall}`),
			);
		}

		if (roundLines.length === 0) {
			continue;
		}

		const block = `\n\n---\n\n${roundLines.join('\n')}`;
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

function renderSessionMeta(meta: SessionContentMeta): string[] {
	const lines: string[] = [];
	if (meta.id !== '') {
		lines.push(`- Session ID: ${inlineCode(meta.id)}`);
	}
	if (meta.workspaceRoots.length === 1) {
		lines.push(
			`- Workspace: ${
				inlineCode(tildeHome(meta.workspaceRoots[0], meta.homeDir))
			}`,
		);
	} else if (meta.workspaceRoots.length > 1) {
		lines.push(
			'- Workspace:',
			...meta.workspaceRoots.map((root) =>
				`  - ${inlineCode(tildeHome(root, meta.homeDir))}`
			),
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

async function locateTranscript(
	logsDir: string,
): Promise<
	| {
		kind: 'found';
		path: string;
		name: TranscriptFileName;
		mtimeMs: number;
		size: number;
	}
	| { kind: 'missing' }
	| { kind: 'error' }
> {
	const candidates: TranscriptFileName[] = [
		'transcript_full.jsonl',
		'transcript.jsonl',
	];
	for (const name of candidates) {
		const path = join(logsDir, name);
		try {
			const stat = await Deno.stat(path);
			if (!stat.isFile) {
				continue;
			}
			return {
				kind: 'found',
				path,
				name,
				mtimeMs: stat.mtime?.getTime() ?? 0,
				size: stat.size,
			};
		} catch (error) {
			if (error instanceof Deno.errors.NotFound) {
				continue;
			}
			if (error instanceof Deno.errors.NotCapable) {
				throw error;
			}
			return { kind: 'error' };
		}
	}
	return { kind: 'missing' };
}

async function* readJsonlLines(
	path: string,
	signal: AbortSignal,
): AsyncGenerator<string> {
	const file = await Deno.open(path, { read: true });
	const streamDecoder = new TextDecoder();
	const chunk = new Uint8Array(READ_CHUNK_SIZE);
	let buffer = '';

	try {
		while (!signal.aborted) {
			const bytesRead = await file.read(chunk);
			if (bytesRead == null) {
				break;
			}

			buffer += streamDecoder.decode(chunk.subarray(0, bytesRead), {
				stream: true,
			});
			let lineEnd = buffer.indexOf('\n');
			while (lineEnd >= 0) {
				yield trimLineEnding(buffer.slice(0, lineEnd));
				buffer = buffer.slice(lineEnd + 1);
				lineEnd = buffer.indexOf('\n');
			}
		}

		if (!signal.aborted) {
			buffer += streamDecoder.decode();
			if (buffer.trim() !== '') {
				yield trimLineEnding(buffer);
			}
		}
	} finally {
		file.close();
	}
}

export function buildMetaFingerprint(
	annotationTitle: string | undefined,
	summary: AgyConversationSummary | undefined,
): string {
	return JSON.stringify({
		a: annotationTitle ?? '',
		t: summary?.title ?? '',
		w: summary?.workspaceRoots ?? [],
		p: summary?.projectId ?? '',
		n: summary?.agentName ?? '',
		r: summary?.parentConversationId ?? '',
		d: summary?.nestingDepth ?? 0,
	});
}

function findTrailingMetadataStart(text: string, fromIndex: number): number {
	const candidates = [
		text.indexOf('\n<ADDITIONAL_METADATA>', fromIndex),
		text.indexOf('\n<USER_SETTINGS_CHANGE>', fromIndex),
	].filter((index) => index !== -1);
	return candidates.length === 0 ? -1 : Math.min(...candidates);
}

function recordTimestamp(
	accumulator: ParseAccumulator,
	timestamp: string | undefined,
): void {
	if (timestamp == null) {
		return;
	}
	accumulator.startedAt ??= timestamp;
	accumulator.lastMessageAt = timestamp;
}

function ensureRound(accumulator: ParseAccumulator): ConversationRound {
	if (accumulator.currentRound == null) {
		accumulator.currentRound = emptyRound();
	}
	return accumulator.currentRound;
}

function finishCurrentRound(accumulator: ParseAccumulator): void {
	const round = accumulator.currentRound;
	if (round == null) {
		return;
	}
	if (
		round.userMessages.length > 0 ||
		round.assistantMessages.length > 0 ||
		round.toolCalls.length > 0
	) {
		accumulator.rounds.push(round);
	}
	accumulator.currentRound = null;
}

function emptyRound(): ConversationRound {
	return {
		userMessages: [],
		assistantMessages: [],
		toolCalls: [],
	};
}

function unwrappedString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	if (trimmed === '') {
		return undefined;
	}
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith('{') && trimmed.endsWith('}')) ||
		(trimmed.startsWith('[') && trimmed.endsWith(']'))
	) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === 'string') {
				return parsed.trim() === '' ? undefined : parsed;
			}
		} catch {
			// Fall back to the original string.
		}
	}
	return trimmed;
}

function normalizeTimestampString(value: string): string {
	const trimmed = value.trim();
	const goLike =
		/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/
			.exec(trimmed);
	if (goLike != null) {
		const frac = goLike[3] ? `.${goLike[3].slice(0, 3).padEnd(3, '0')}` : '';
		const tz = goLike[4] ?? 'Z';
		return `${goLike[1]}T${goLike[2]}${frac}${tz}`;
	}
	return trimmed;
}

function tildeHome(path: string, homeDir: string): string {
	const home = homeDir.replace(/[\\/]+$/, '');
	if (!home) {
		return path;
	}

	const normPath = path.replaceAll('\\', '/');
	const normHome = home.replaceAll('\\', '/');
	const isWindowsStyle = /^[A-Za-z]:\//.test(normHome);
	const left = isWindowsStyle ? normPath.toLowerCase() : normPath;
	const right = isWindowsStyle ? normHome.toLowerCase() : normHome;

	if (left === right || left.startsWith(`${right}/`)) {
		return `~${path.slice(home.length)}`;
	}
	return path;
}

function inlineCode(value: string): string {
	const runs = value.match(/`+/g) ?? [];
	const fenceLen = runs.reduce((max, run) => Math.max(max, run.length), 0) + 1;
	const fence = '`'.repeat(fenceLen);
	const padded = value.startsWith('`') || value.endsWith('`') ||
			value.startsWith(' ') || value.endsWith(' ')
		? ` ${value} `
		: value;
	return `${fence}${padded}${fence}`;
}

function clampUtf8(text: string, maxBytes: number): string {
	const encoded = encoder.encode(text);
	if (encoded.byteLength <= maxBytes) {
		return text;
	}
	let end = maxBytes;
	while (end > 0 && (encoded[end] & 0xc0) === 0x80) {
		end -= 1;
	}
	return decoder.decode(encoded.subarray(0, end));
}

function truncateInline(value: string): string {
	const line = oneLine(value);
	return line.length > MAX_TOOL_SUMMARY_CHARS
		? `${line.slice(0, MAX_TOOL_SUMMARY_CHARS - 1)}…`
		: line;
}

function cleanMessageText(text: string): string | null {
	const cleaned = text.replace(/\r\n/g, '\n').trim();
	return cleaned === '' ? null : cleaned;
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed === '' ? undefined : trimmed;
}

function safeDecodeUri(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function isNotFound(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === 'ENOENT' ||
		error instanceof Deno.errors.NotFound;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimLineEnding(line: string): string {
	return line.endsWith('\r') ? line.slice(0, -1) : line;
}

export function isUuid(value: string): boolean {
	return UUID_RE.test(value);
}
