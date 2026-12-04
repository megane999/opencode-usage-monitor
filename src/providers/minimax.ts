import { sanitizeCredentialError } from "../sanitize.js";
import { getWindowSeverity } from "../severity.js";
import { providerToView } from "../views/index.js";
import {
	defineProvider,
	type ProviderFetchContext,
	type ValidationIssue,
	type ValidationResult,
} from "./contracts.js";
import {
	asRecord,
	createStatusProvider,
	createTimeoutController,
	normalizeEpochMs,
	readNumber,
	readString,
} from "./shared.js";
import type {
	StandardUsageProvider,
	StandardUsageWindow,
	UsagePeriod,
} from "./types.js";

const MINIMAX_REMAINS_URL = "https://www.minimax.io/v1/token_plan/remains";
const MINIMAX_AUTH_FAILURE_CODE = 1004;
const PRIMARY_MODEL_NAME = "general";
const DEFAULT_ROLLING_WINDOW_MS = 5 * 60 * 60 * 1000;
const statusProvider = createStatusProvider("minimax", "MiniMax");

type MinimaxModelEntry = {
	name: string;
	intervalRemainingPercent?: number;
	weeklyRemainingPercent?: number;
	intervalStartMs?: number;
	intervalEndMs?: number;
	weeklyEndMs?: number;
};

export type MinimaxOptions = Readonly<Record<string, never>>;

export const minimaxProviderDefinition = defineProvider<MinimaxOptions>({
	metadata: {
		id: "minimax",
		displayName: "MiniMax",
		catalogOrder: 50,
		officialApi: {
			baseUrls: ["https://www.minimax.io"],
			documentationUrl: "https://platform.minimax.io/docs/m-plan/faq",
			endpoints: [{ method: "GET", path: "/v1/token_plan/remains" }],
		},
	},
	credentialPolicy: {
		allowedSources: ["opencode", "env"],
		defaultCandidates: [
			{ source: "opencode", variant: "minimax", name: "minimax-coding-plan" },
			{ source: "opencode", variant: "minimax", name: "minimax" },
			{ source: "env", variant: "minimax", name: "MINIMAX_API_KEY" },
		],
	},
	parseOptions: parseEmptyOptions,
	fetchUsage: fetchMinimaxUsage,
	present: providerToView,
	resolveCacheScopeMetadata: () => null,
});

async function fetchMinimaxUsage(
	context: ProviderFetchContext<MinimaxOptions>,
): Promise<StandardUsageProvider> {
	if (context.signal.aborted) return statusProvider("error", "cancelled");
	if (context.credential.variant !== "minimax") {
		return statusProvider("error", "invalid credential variant");
	}

	const controller = createTimeoutController(context.timeoutMs, context.signal);
	try {
		const response = await fetch(MINIMAX_REMAINS_URL, {
			headers: {
				Authorization: `Bearer ${context.credential.secret}`,
				Accept: "application/json",
			},
			signal: controller.signal,
		});
		if (response.status === 401 || response.status === 403) {
			return statusProvider("forbidden", "forbidden");
		}
		if (!response.ok) return statusProvider("error", `api ${response.status}`);
		return normalizeMinimaxRemains(await response.json());
	} catch (error: unknown) {
		const message = context.signal.aborted
			? "cancelled"
			: controller.signal.aborted
				? "timeout"
				: sanitizeCredentialError(error, context.credential.secret);
		return statusProvider("error", message);
	} finally {
		controller.dispose();
	}
}

function parseEmptyOptions(input: unknown): ValidationResult<MinimaxOptions> {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return invalidOptions("options", "options must be an object");
	}
	const unknownKey = Object.keys(input)[0];
	return unknownKey
		? invalidOptions(unknownKey, "unknown option")
		: { ok: true, value: Object.freeze({}) };
}

function invalidOptions<T>(path: string, message: string): ValidationResult<T> {
	const issues: readonly ValidationIssue[] = Object.freeze([{ path, message }]);
	return { ok: false, issues };
}

export function normalizeMinimaxRemains(
	raw: unknown,
	nowMs: number = Date.now(),
): StandardUsageProvider {
	const root = asRecord(raw) ?? {};
	const businessError = parseBusinessError(root);
	if (businessError) return businessError;
	const data = asRecord(root.data) ?? root;
	const entries = parseModelEntries(data.model_remains);
	if (entries.length === 0) {
		return {
			id: "minimax",
			displayName: "MiniMax",
			status: "partial",
			statusText: "no usage data",
			windows: [],
			modelBreakdown: [],
			fetchedAt: nowMs,
		};
	}
	const primary =
		entries.find((entry) => entry.name === PRIMARY_MODEL_NAME) ?? entries[0];
	const rolling = normalizeRollingWindow(primary);
	const weekly = normalizeWeeklyWindow(primary);
	const windows = [rolling, weekly].flatMap((window) =>
		window ? [window] : [],
	);
	const modelBreakdown = entries.flatMap((entry) => {
		const usedPercent = usedFromRemaining(entry.intervalRemainingPercent);
		return usedPercent === undefined
			? []
			: [{ id: entry.name, label: entry.name, percentage: usedPercent }];
	});
	const ready = windows.length === 2;

	return {
		id: "minimax",
		displayName: "MiniMax",
		status: ready ? "ready" : "partial",
		...(ready ? {} : { statusText: "partial data" }),
		windows,
		modelBreakdown,
		fetchedAt: nowMs,
	};
}

function parseBusinessError(
	root: Record<string, unknown>,
): StandardUsageProvider | undefined {
	const baseResp = asRecord(root.base_resp);
	if (!baseResp) return undefined;
	const statusCode = readNumber(baseResp.status_code);
	if (statusCode === undefined || statusCode === 0) return undefined;
	if (statusCode === MINIMAX_AUTH_FAILURE_CODE) {
		return statusProvider("forbidden", "forbidden");
	}
	return statusProvider("error", `api ${statusCode}`);
}

function parseModelEntries(raw: unknown): readonly MinimaxModelEntry[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item): MinimaxModelEntry[] => {
		const data = asRecord(item);
		if (!data) return [];
		const name = readString(data.model_name) ?? readString(data.model);
		if (!name) return [];
		return [{
			name,
			intervalRemainingPercent: readNumber(
				data.current_interval_remaining_percent,
			),
			weeklyRemainingPercent: readNumber(
				data.current_weekly_remaining_percent,
			),
			intervalStartMs: normalizeEpochMs(data.start_time),
			intervalEndMs: normalizeEpochMs(data.end_time),
			weeklyEndMs: normalizeEpochMs(data.weekly_end_time),
		}];
	});
}

function normalizeRollingWindow(
	entry: MinimaxModelEntry,
): StandardUsageWindow | undefined {
	const usedPercent = usedFromRemaining(entry.intervalRemainingPercent);
	if (usedPercent === undefined) return undefined;
	const durationMs =
		entry.intervalStartMs !== undefined &&
		entry.intervalEndMs !== undefined &&
		entry.intervalEndMs > entry.intervalStartMs
			? entry.intervalEndMs - entry.intervalStartMs
			: DEFAULT_ROLLING_WINDOW_MS;
	const window = {
		id: "minimax-rolling",
		label: "5h",
		kind: "rolling" as const,
		period: { kind: "rolling" as const, durationMs },
		usage: { kind: "percent" as const, usedPercent },
		percentage: usedPercent,
		...(entry.intervalEndMs === undefined ? {} : { resetAt: entry.intervalEndMs }),
		...(usedPercent >= 100 ? { limitReached: true } : {}),
	} satisfies StandardUsageWindow;
	return { ...window, severity: getWindowSeverity(window) };
}

function normalizeWeeklyWindow(
	entry: MinimaxModelEntry,
): StandardUsageWindow | undefined {
	const usedPercent = usedFromRemaining(entry.weeklyRemainingPercent);
	if (usedPercent === undefined) return undefined;
	const window = {
		id: "minimax-weekly",
		label: "week",
		kind: "weekly" as const,
		period: { kind: "calendar" as const, unit: "week" as const },
		usage: { kind: "percent" as const, usedPercent },
		percentage: usedPercent,
		...(entry.weeklyEndMs === undefined ? {} : { resetAt: entry.weeklyEndMs }),
		...(usedPercent >= 100 ? { limitReached: true } : {}),
	} satisfies StandardUsageWindow;
	return { ...window, severity: getWindowSeverity(window) };
}

function usedFromRemaining(
	remainingPercent: number | undefined,
): number | undefined {
	if (remainingPercent === undefined || !Number.isFinite(remainingPercent)) {
		return undefined;
	}
	return Math.max(100 - remainingPercent, 0);
}
