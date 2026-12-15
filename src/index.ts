import { Connector, type PollResult } from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import {
	type AgySession,
	type AgySessionSource,
	buildAgySessionDelete,
	buildAgySessionUpdate,
	isKnownSubagent,
	listAgySessionSources,
	parseAgySessionFile,
	type TranscriptFileName,
} from './agy_log.ts';

export interface AgySessionStateEntry {
	session_id: string;
	transcript_name: TranscriptFileName;
	mtime_ms: number;
	size: number;
	meta_fingerprint: string;
	indexed: boolean;
}

export interface AgyState {
	schema_version?: number;
	include_tool_calls?: boolean;
	include_subagents?: boolean;
	sessions?: Record<string, AgySessionStateEntry>;
	indexed_sessions?: string[];
}

export interface AgyOptions {
	includeToolCalls: boolean;
	includeSubagents: boolean;
}

export interface AgyPollOptions extends AgyOptions {
	agyHome: string;
	homeDir: string;
}

const STATE_SCHEMA_VERSION = 1;

export default class AgyCliConnector extends Connector<
	ManifestConfig,
	AgyState
> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		yield* pollAgyCli(
			{
				agyHome: this.expandHome('~/.gemini/antigravity-cli'),
				homeDir: this.homeDir,
				includeToolCalls: this.config.include_tool_calls === true,
				includeSubagents: this.config.include_subagents === true,
			},
			this.lastState,
			this.signal,
		);
	}
}

export async function* pollAgyCli(
	options: AgyPollOptions,
	lastState: AgyState | null | undefined,
	signal: AbortSignal,
): AsyncGenerator<PollResult, void, unknown> {
	const configOptions: AgyOptions = {
		includeToolCalls: options.includeToolCalls,
		includeSubagents: options.includeSubagents,
	};
	const state = initialState(lastState, configOptions);
	const forceReindex = state !== lastState;
	const previousSessions = state.sessions ?? {};
	const listing = await listAgySessionSources(options.agyHome, signal);
	if (signal.aborted) {
		return;
	}

	let complete = listing.complete;
	const currentSessions: Record<string, AgySessionStateEntry> = {};
	const currentIndexed = new Set<string>();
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
				indexed: false,
			};
			continue;
		}

		let session: AgySession | null;
		try {
			session = await parseAgySessionFile(
				source,
				{
					includeToolCalls: options.includeToolCalls,
					includeSubagents: options.includeSubagents,
					homeDir: options.homeDir,
				},
				signal,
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
			indexed: session != null,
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
		complete,
	);
	const indexedSet = new Set(indexed);

	if (
		state === lastState &&
		!reparsed &&
		deleted.length === 0 &&
		Object.keys(currentSessions).length ===
			Object.keys(previousSessions).length &&
		indexedSet.size === known.length &&
		known.every((id) => indexedSet.has(id))
	) {
		return;
	}

	yield {
		updates: deleted.map((id) => buildAgySessionDelete({ id })),
		state: nextState(currentSessions, indexed, configOptions),
	};
}

export function initialState(
	state: AgyState | null | undefined,
	options: AgyOptions,
): AgyState {
	if (
		state?.schema_version !== STATE_SCHEMA_VERSION ||
		state.include_tool_calls !== options.includeToolCalls ||
		state.include_subagents !== options.includeSubagents
	) {
		const indexed = state?.indexed_sessions ??
			Object.values(state?.sessions ?? {}).flatMap((entry) =>
				entry.indexed ? [entry.session_id] : []
			);
		return nextState({}, indexed, options);
	}
	return state;
}

export function sessionNeedsParse(
	source: Pick<
		AgySessionSource,
		'transcriptName' | 'mtimeMs' | 'size' | 'metaFingerprint'
	>,
	previous: AgySessionStateEntry | undefined,
): boolean {
	return previous == null ||
		previous.transcript_name !== source.transcriptName ||
		previous.mtime_ms !== source.mtimeMs ||
		previous.size !== source.size ||
		previous.meta_fingerprint !== source.metaFingerprint;
}

export function reconcileSessions(
	known: readonly string[],
	current: ReadonlySet<string>,
	complete: boolean,
): { deleted: string[]; indexed: string[] } {
	const deleted = complete ? known.filter((id) => !current.has(id)) : [];
	const indexed = complete ? [...current] : [...current, ...known];
	return { deleted, indexed };
}

export function nextState(
	sessions: Record<string, AgySessionStateEntry>,
	indexedSessions: Iterable<string>,
	options: AgyOptions,
): AgyState {
	return {
		schema_version: STATE_SCHEMA_VERSION,
		include_tool_calls: options.includeToolCalls,
		include_subagents: options.includeSubagents,
		sessions: Object.fromEntries(
			Object.entries(sessions).sort(([left], [right]) =>
				left.localeCompare(right)
			),
		),
		indexed_sessions: [...new Set(indexedSessions)].sort(),
	};
}
