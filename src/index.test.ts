import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	agySessionDocId,
	type AgySessionSource,
	buildAgySessionUpdate,
	buildMetaFingerprint,
	extractSubagentPrompt,
	extractUserPromptText,
	fileUriToPath,
	isIndexableAgySession,
	parseAgySessionLines,
	parsePbtxtTitle,
	parseTimestamp,
	parseWorkspaceUris,
	summarizeToolCall,
} from './agy_log.ts';
import {
	type AgyState,
	initialState,
	pollAgyCli,
	reconcileSessions,
	sessionNeedsParse,
} from './index.ts';

const SAMPLE_ID = '47eaec4d-4773-4d8d-a7b5-db9f18d58919';
const SUBAGENT_ID = 'f5027114-8c67-4148-a740-ee42eefa5e12';

function sampleSource(
	overrides: Partial<AgySessionSource> = {},
): AgySessionSource {
	const summary = overrides.summary ?? {
		conversationId: SAMPLE_ID,
		title: 'Proxy setup guide',
		workspaceRoots: ['/home/alice/work/demo'],
		projectId: 'default-cli-project',
		nestingDepth: 0,
		lastModifiedAt: '2026-11-23T14:29:39.140Z',
	};
	return {
		conversationId: SAMPLE_ID,
		transcriptPath:
			`/home/alice/.gemini/antigravity-cli/brain/${SAMPLE_ID}/.system_generated/logs/transcript_full.jsonl`,
		transcriptName: 'transcript_full.jsonl',
		mtimeMs: Date.parse('2026-11-23T14:30:00.000Z'),
		size: 2048,
		annotationTitle: 'Proxy setup guide',
		summary,
		metaFingerprint: buildMetaFingerprint('Proxy setup guide', summary),
		...overrides,
	};
}

Deno.test('extractUserPromptText unwraps USER_REQUEST and drops metadata blocks', () => {
	const raw = [
		'<USER_REQUEST>',
		'Inspect proxy settings for agy CLI.',
		'</USER_REQUEST>',
		'<ADDITIONAL_METADATA>',
		'The current local time is: 2026-11-23T22:00:00+08:00.',
		'</ADDITIONAL_METADATA>',
		'<USER_SETTINGS_CHANGE>',
		'Model changed.',
		'</USER_SETTINGS_CHANGE>',
	].join('\n');

	assert.equal(
		extractUserPromptText(raw),
		'Inspect proxy settings for agy CLI.',
	);
});

Deno.test('extractSubagentPrompt parses parent conversation message', () => {
	const raw = [
		'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
		'',
		'<SYSTEM_MESSAGE>',
		`[Message] timestamp=2026-11-23T06:37:42Z sender=${SAMPLE_ID} priority=MESSAGE_PRIORITY_HIGH content=List every loaded skill and its path.`,
		'</SYSTEM_MESSAGE>',
	].join('\n');

	assert.deepEqual(extractSubagentPrompt(raw), {
		sender: SAMPLE_ID,
		prompt: 'List every loaded skill and its path.',
	});
});

Deno.test('extractSubagentPrompt ignores system notices and task completions', () => {
	const systemNotice =
		'<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T12:49:22Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] Restarted.\n</SYSTEM_MESSAGE>';
	const taskDone =
		`<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T12:49:22Z sender=${SAMPLE_ID}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task finished.\n</SYSTEM_MESSAGE>`;

	assert.equal(extractSubagentPrompt(systemNotice), null);
	assert.equal(extractSubagentPrompt(taskDone), null);
});

Deno.test('parsePbtxtTitle handles UTF-8, quotes, and octal UTF-8 escapes', () => {
	assert.equal(
		parsePbtxtTitle('title:"agy CLI 代理调研与 antigravity-proxy 部署"\n'),
		'agy CLI 代理调研与 antigravity-proxy 部署',
	);
	assert.equal(
		parsePbtxtTitle('title: "Fix \\"quoted\\" path\\\\dir"'),
		'Fix "quoted" path\\dir',
	);
	// "中文" in UTF-8 octal: \344\270\255\346\226\207
	assert.equal(
		parsePbtxtTitle('title:"\\344\\270\\255\\346\\226\\207 title"'),
		'中文 title',
	);
});

Deno.test('parseWorkspaceUris and fileUriToPath decode Windows and POSIX URIs', () => {
	assert.equal(
		fileUriToPath('file:///C:/Users/Alice/Work/My%20Repo', 'windows'),
		'C:\\Users\\Alice\\Work\\My Repo',
	);
	assert.equal(
		fileUriToPath('file:///C:/Users/Alice/Work/Demo', 'linux'),
		'C:/Users/Alice/Work/Demo',
	);
	assert.deepEqual(
		parseWorkspaceUris(
			'["file:///home/alice/repo-a","file:///home/alice/repo-a"]',
		),
		['/home/alice/repo-a'],
	);
});

Deno.test('parseTimestamp handles Go SQLite datetime strings and rejects zero date', () => {
	assert.equal(
		parseTimestamp('2026-11-23 14:29:39.1407659+00:00'),
		'2026-11-23T14:29:39.140Z',
	);
	assert.equal(parseTimestamp('0001-01-01 00:00:00+00:00'), undefined);
	assert.equal(
		parseTimestamp('2026-11-23T14:45:07Z'),
		'2026-11-23T14:45:07.000Z',
	);
});

Deno.test('summarizeToolCall unwraps double-encoded JSON arg strings', () => {
	assert.equal(
		summarizeToolCall({
			name: 'read_file',
			args: { Path: '"C:\\\\Users\\\\Alice\\\\README.md"' },
		}),
		'read_file: `C:\\Users\\Alice\\README.md`',
	);
	assert.equal(
		summarizeToolCall({
			name: 'run_command',
			args: {
				CommandLine: '"git status"',
				toolSummary: '"Check git status"',
			},
		}),
		'run_command: Check git status',
	);
	assert.equal(
		summarizeToolCall({
			name: 'call_mcp_tool',
			args: { ServerName: '"exa"', ToolName: '"web_fetch_exa"' },
		}),
		'call_mcp_tool: `exa/web_fetch_exa`',
	);
});

Deno.test('parseAgySessionLines renders clean markdown without thinking or tool outputs', () => {
	const lines = [
		JSON.stringify({
			step_index: 0,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			status: 'DONE',
			created_at: '2026-11-23T14:00:00Z',
			content:
				'<USER_REQUEST>\nHow do I configure the proxy?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nLocal time\n</ADDITIONAL_METADATA>',
		}),
		JSON.stringify({
			step_index: 1,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-11-23T14:00:05Z',
			model: 'gemini-4-neon-xhigh',
			thinking: 'Secret internal reasoning that must never be indexed.',
			tool_calls: [
				{
					name: 'read_file',
					args: { Path: '"/home/alice/work/demo/config.json"' },
				},
			],
		}),
		JSON.stringify({
			step_index: 2,
			source: 'MODEL',
			type: 'GENERIC',
			status: 'DONE',
			created_at: '2026-11-23T14:00:06Z',
			content: 'Huge raw tool output that must never be indexed.',
		}),
		JSON.stringify({
			step_index: 3,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-11-23T14:00:10Z',
			model: 'gemini-4-neon-xhigh',
			thinking: 'More private thought.',
			content: 'Set `HTTPS_PROXY` or deploy the proxy config.',
		}),
	];

	const session = parseAgySessionLines(lines, sampleSource(), {
		includeToolCalls: false,
		includeSubagents: false,
		homeDir: '/home/alice',
	});

	assert.equal(isIndexableAgySession(session, false), true);
	assert.equal(session.title, 'Proxy setup guide');
	assert.equal(session.userMessageCount, 1);
	assert.equal(session.assistantMessageCount, 1);
	assert.equal(session.toolCallCount, 0);
	assert.equal(session.startedAt, '2026-11-23T14:00:00.000Z');
	assert.equal(session.updatedAt, '2026-11-23T14:00:10.000Z');
	assert.match(session.content, /^# Proxy setup guide/);
	assert.match(
		session.content,
		/- Session ID: `47eaec4d-4773-4d8d-a7b5-db9f18d58919`/,
	);
	assert.match(session.content, /- Workspace: `~\/work\/demo`/);
	assert.match(session.content, /- Model: `gemini-4-neon-xhigh`/);
	assert.match(session.content, /## User\n\nHow do I configure the proxy\?/);
	assert.match(
		session.content,
		/## Antigravity CLI\n\nSet `HTTPS_PROXY` or deploy the proxy config\./,
	);
	assert.doesNotMatch(session.content, /Secret internal reasoning/);
	assert.doesNotMatch(session.content, /Huge raw tool output/);
	assert.doesNotMatch(session.content, /## Tool Calls/);

	const update = buildAgySessionUpdate(session);
	assert.equal(update.kind, 'upsert');
	assert.equal(update.doc.id, agySessionDocId(SAMPLE_ID));
	assert.equal(update.doc.doc_type, 'agy_cli:session');
	assert.equal(update.doc.content_format, 'markdown');
});

Deno.test('parseAgySessionLines includes tool call summaries when enabled', () => {
	const lines = [
		JSON.stringify({
			step_index: 0,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			created_at: '2026-11-23T14:00:00Z',
			content: '<USER_REQUEST>\nRun checks.\n</USER_REQUEST>',
		}),
		JSON.stringify({
			step_index: 1,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			created_at: '2026-11-23T14:00:02Z',
			model: 'gemini-4-neon-xhigh',
			tool_calls: [
				{
					name: 'run_command',
					args: {
						CommandLine: '"deno task test"',
						toolSummary: '"Run unit tests"',
					},
				},
			],
		}),
		JSON.stringify({
			step_index: 2,
			source: 'MODEL',
			type: 'GENERIC',
			content: 'stdout still excluded',
		}),
		JSON.stringify({
			step_index: 3,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			created_at: '2026-11-23T14:00:05Z',
			model: 'gemini-4-neon-xhigh',
			content: 'All tests passed.',
		}),
	];

	const session = parseAgySessionLines(lines, sampleSource(), {
		includeToolCalls: true,
		includeSubagents: false,
	});

	assert.equal(session.toolCallCount, 1);
	assert.match(
		session.content,
		/## Tool Calls\n\n- run_command: Run unit tests/,
	);
	assert.doesNotMatch(session.content, /stdout still excluded/);
});

Deno.test('parseAgySessionLines skips prompt-only sessions', () => {
	const lines = [
		JSON.stringify({
			step_index: 0,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			created_at: '2026-11-23T14:00:00Z',
			content: '<USER_REQUEST>\nStill thinking...\n</USER_REQUEST>',
		}),
	];

	const session = parseAgySessionLines(lines, sampleSource(), {
		includeToolCalls: false,
		includeSubagents: false,
	});
	assert.equal(isIndexableAgySession(session, false), false);
});

Deno.test('state helpers detect metadata changes and reconcile deletes safely', () => {
	const source = sampleSource();
	const prev = {
		session_id: source.conversationId,
		transcript_name: source.transcriptName,
		mtime_ms: source.mtimeMs,
		size: source.size,
		meta_fingerprint: source.metaFingerprint,
		indexed: true,
	};
	assert.equal(sessionNeedsParse(source, prev), false);
	assert.equal(
		sessionNeedsParse({ ...source, metaFingerprint: 'renamed' }, prev),
		true,
	);

	const reset = initialState(
		{
			schema_version: 1,
			include_tool_calls: false,
			include_subagents: false,
			sessions: { [SAMPLE_ID]: prev },
			indexed_sessions: [SAMPLE_ID],
		},
		{ includeToolCalls: true, includeSubagents: false },
	);
	assert.deepEqual(reset.sessions, {});
	assert.deepEqual(reset.indexed_sessions, [SAMPLE_ID]);

	assert.deepEqual(
		reconcileSessions([SAMPLE_ID, SUBAGENT_ID], new Set([SAMPLE_ID]), true),
		{ deleted: [SUBAGENT_ID], indexed: [SAMPLE_ID] },
	);
	assert.deepEqual(
		reconcileSessions([SAMPLE_ID, SUBAGENT_ID], new Set([SAMPLE_ID]), false),
		{ deleted: [], indexed: [SAMPLE_ID, SAMPLE_ID, SUBAGENT_ID] },
	);
});

Deno.test('pollAgyCli supports incremental sync, rename updates, subagents toggle, and deletes', async () => {
	const root = await Deno.makeTempDir({ prefix: 'agy-connector-test-' });
	try {
		const agyHome = join(root, '.gemini', 'antigravity-cli');
		const mainLogs = join(
			agyHome,
			'brain',
			SAMPLE_ID,
			'.system_generated',
			'logs',
		);
		const subLogs = join(
			agyHome,
			'brain',
			SUBAGENT_ID,
			'.system_generated',
			'logs',
		);
		const annotationsDir = join(agyHome, 'annotations');
		await Deno.mkdir(mainLogs, { recursive: true });
		await Deno.mkdir(subLogs, { recursive: true });
		await Deno.mkdir(annotationsDir, { recursive: true });

		await Deno.writeTextFile(
			join(annotationsDir, `${SAMPLE_ID}.pbtxt`),
			'title:"Initial Title"\n',
		);

		const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
		try {
			db.exec(`
				CREATE TABLE conversation_summaries (
					conversation_id text PRIMARY KEY,
					title text NOT NULL DEFAULT '',
					workspace_uris text NOT NULL DEFAULT '[]',
					project_id text NOT NULL DEFAULT '',
					agent_name text NOT NULL DEFAULT '',
					parent_conversation_id text NOT NULL DEFAULT '',
					nesting_depth integer NOT NULL DEFAULT 0,
					last_modified_time datetime NOT NULL DEFAULT ''
				);
			`);
			const insert = db.prepare(
				`INSERT INTO conversation_summaries
				(conversation_id, title, workspace_uris, project_id, agent_name, parent_conversation_id, nesting_depth, last_modified_time)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			insert.run(
				SAMPLE_ID,
				'Initial Title',
				'["file:///home/alice/repo"]',
				'default-cli-project',
				'',
				'',
				0,
				'2026-11-23 14:10:00+00:00',
			);
			insert.run(
				SUBAGENT_ID,
				'',
				'["file:///home/alice/repo"]',
				'default-cli-project',
				'self',
				SAMPLE_ID,
				1,
				'2026-11-23 14:11:00+00:00',
			);
		} finally {
			db.close();
		}

		await Deno.writeTextFile(
			join(mainLogs, 'transcript_full.jsonl'),
			[
				JSON.stringify({
					step_index: 0,
					source: 'USER_EXPLICIT',
					type: 'USER_INPUT',
					created_at: '2026-11-23T14:00:00Z',
					content: '<USER_REQUEST>\nHello agy\n</USER_REQUEST>',
				}),
				JSON.stringify({
					step_index: 1,
					source: 'MODEL',
					type: 'PLANNER_RESPONSE',
					created_at: '2026-11-23T14:00:05Z',
					model: 'gemini-4-neon-xhigh',
					content: 'Hello human!',
				}),
			].join('\n') + '\n',
		);

		await Deno.writeTextFile(
			join(subLogs, 'transcript_full.jsonl'),
			[
				JSON.stringify({
					step_index: 0,
					source: 'SYSTEM',
					type: 'SYSTEM_MESSAGE',
					created_at: '2026-11-23T14:10:00Z',
					content:
						`<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T14:10:00Z sender=${SAMPLE_ID} priority=MESSAGE_PRIORITY_HIGH content=Check loaded skills.\n</SYSTEM_MESSAGE>`,
				}),
				JSON.stringify({
					step_index: 1,
					source: 'MODEL',
					type: 'PLANNER_RESPONSE',
					created_at: '2026-11-23T14:10:05Z',
					model: 'gemini-3.5-flash-lite',
					content: 'Reported skills to parent.',
				}),
			].join('\n') + '\n',
		);

		const signal = new AbortController().signal;

		// Poll 1: indexes only top-level session by default.
		const run1 = await collectPoll(
			pollAgyCli(
				{
					agyHome,
					homeDir: '/home/alice',
					includeToolCalls: false,
					includeSubagents: false,
				},
				null,
				signal,
			),
		);
		assert.equal(run1.upserts.length, 1);
		assert.equal(run1.upserts[0].id, agySessionDocId(SAMPLE_ID));
		assert.equal(run1.upserts[0].title, 'Initial Title');
		assert.equal(run1.deletes.length, 0);
		assert.ok(run1.state != null);

		// Poll 2: unchanged files produce zero batches.
		const run2 = await collectPoll(
			pollAgyCli(
				{
					agyHome,
					homeDir: '/home/alice',
					includeToolCalls: false,
					includeSubagents: false,
				},
				run1.state,
				signal,
			),
		);
		assert.equal(run2.batches, 0);

		// Poll 3: renaming via annotations re-indexes only the renamed session.
		await Deno.writeTextFile(
			join(annotationsDir, `${SAMPLE_ID}.pbtxt`),
			'title:"Renamed Title"\n',
		);
		const run3 = await collectPoll(
			pollAgyCli(
				{
					agyHome,
					homeDir: '/home/alice',
					includeToolCalls: false,
					includeSubagents: false,
				},
				run1.state,
				signal,
			),
		);
		assert.equal(run3.upserts.length, 1);
		assert.equal(run3.upserts[0].title, 'Renamed Title');

		// Poll 4: enabling include_subagents indexes the subagent too.
		const run4 = await collectPoll(
			pollAgyCli(
				{
					agyHome,
					homeDir: '/home/alice',
					includeToolCalls: false,
					includeSubagents: true,
				},
				run3.state,
				signal,
			),
		);
		assert.equal(run4.upserts.length, 2);
		const subDoc = run4.upserts.find((d) =>
			d.id === agySessionDocId(SUBAGENT_ID)
		);
		assert.ok(subDoc != null);
		assert.match(subDoc.content ?? '', /Parent Session:/);

		// Poll 5: disabling include_subagents deletes the subagent doc.
		const run5 = await collectPoll(
			pollAgyCli(
				{
					agyHome,
					homeDir: '/home/alice',
					includeToolCalls: false,
					includeSubagents: false,
				},
				run4.state,
				signal,
			),
		);
		assert.deepEqual(run5.deletes, [agySessionDocId(SUBAGENT_ID)]);
	} finally {
		await Deno.remove(root, { recursive: true });
	}
});

async function collectPoll(
	generator: AsyncGenerator<import('@gety-ai/connector-sdk').PollResult>,
): Promise<{
	batches: number;
	upserts: import('@gety-ai/connector-sdk').Doc[];
	deletes: string[];
	state: AgyState | null;
}> {
	let batches = 0;
	const upserts: import('@gety-ai/connector-sdk').Doc[] = [];
	const deletes: string[] = [];
	let state: AgyState | null = null;
	for await (const result of generator) {
		batches += 1;
		if (result.state !== undefined) {
			state = result.state as AgyState;
		}
		for (const update of result.updates) {
			if (update.kind === 'upsert') {
				upserts.push(update.doc);
			} else {
				deletes.push(update.id);
			}
		}
	}
	return { batches, upserts, deletes, state };
}
