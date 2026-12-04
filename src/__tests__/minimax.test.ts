/// <reference types="bun" />

import { afterEach, describe, expect, test } from "bun:test";

import { createCredentialResolver } from "../credentials.js";
import {
	minimaxProviderDefinition,
	normalizeMinimaxRemains,
} from "../providers/minimax.js";
import { providerToView } from "../views/index.js";
import { captureRequest, mockJsonResponse, restoreFetch } from "./_helpers.js";

const MINIMAX_REMAINS_FIXTURE = {
	model_remains: [
		{
			start_time: 1796360400000,
			end_time: 1796378400000,
			remains_time: 67729,
			current_interval_total_count: 0,
			current_interval_usage_count: 0,
			model_name: "general",
			current_weekly_total_count: 0,
			current_weekly_usage_count: 0,
			weekly_start_time: 1795996800000,
			weekly_end_time: 1796601600000,
			weekly_remains_time: 223267729,
			current_interval_status: 1,
			current_interval_remaining_percent: 93,
			current_weekly_status: 1,
			current_weekly_remaining_percent: 96,
		},
		{
			start_time: 1796342400000,
			end_time: 1796428800000,
			remains_time: 50467729,
			current_interval_total_count: 0,
			current_interval_usage_count: 0,
			model_name: "video",
			current_weekly_total_count: 0,
			current_weekly_usage_count: 0,
			weekly_start_time: 1795996800000,
			weekly_end_time: 1796601600000,
			weekly_remains_time: 223267729,
			current_interval_status: 3,
			current_interval_remaining_percent: 100,
			current_weekly_status: 3,
			current_weekly_remaining_percent: 100,
		},
	],
	base_resp: { status_code: 0, status_msg: "success" },
} as const;

const NOW_MS = Date.parse("2026-12-04T12:00:00.000Z");

afterEach(() => {
	restoreFetch();
});

describe("MiniMax provider", () => {
	test("normalizes the official per-model token plan payload", () => {
		const provider = normalizeMinimaxRemains(MINIMAX_REMAINS_FIXTURE, NOW_MS);

		expect(provider).toMatchObject({
			id: "minimax",
			displayName: "MiniMax",
			status: "ready",
			fetchedAt: NOW_MS,
		});
		expect(
			provider.windows.map((window) => ({
				label: window.label,
				kind: window.kind,
				percentage: window.percentage,
				usage: window.usage,
				limitReached: window.limitReached,
			})),
		).toEqual([
			{
				label: "5h",
				kind: "rolling",
				percentage: 7,
				usage: { kind: "percent", usedPercent: 7 },
				limitReached: undefined,
			},
			{
				label: "week",
				kind: "weekly",
				percentage: 4,
				usage: { kind: "percent", usedPercent: 4 },
				limitReached: undefined,
			},
		]);
		expect(provider.windows[0]?.period).toEqual({
			kind: "rolling",
			durationMs: 1796378400000 - 1796360400000,
		});
		expect(provider.windows[0]?.resetAt).toBe(1796378400000);
		expect(provider.windows[1]?.period).toEqual({
			kind: "calendar",
			unit: "week",
		});
		expect(provider.windows[1]?.resetAt).toBe(1796601600000);
		expect(provider.modelBreakdown).toEqual([
			{ id: "general", label: "general", percentage: 7 },
			{ id: "video", label: "video", percentage: 0 },
		]);
		expect(providerToView(provider).metrics.map((metric) => metric.label)).toEqual([
			"5h",
			"week",
		]);
	});

	test("maps a fully consumed window to a reached limit", () => {
		const provider = normalizeMinimaxRemains(
			{
				model_remains: [
					{
						model_name: "general",
						current_interval_remaining_percent: 0,
						current_weekly_remaining_percent: 20,
					},
				],
			},
			NOW_MS,
		);

		expect(provider.windows[0]).toMatchObject({
			label: "5h",
			percentage: 100,
			limitReached: true,
			severity: "critical",
		});
		expect(provider.windows[1]).toMatchObject({
			label: "week",
			percentage: 80,
			severity: "warning",
		});
	});

	test("falls back to a 5h rolling duration when window boundaries are missing", () => {
		const provider = normalizeMinimaxRemains(
			{
				model_remains: [
					{
						model_name: "general",
						current_interval_remaining_percent: 50,
						current_weekly_remaining_percent: 90,
					},
				],
			},
			NOW_MS,
		);

		expect(provider.windows[0]?.period).toEqual({
			kind: "rolling",
			durationMs: 5 * 60 * 60 * 1000,
		});
	});

	test("uses the first entry when the general slot is absent", () => {
		const provider = normalizeMinimaxRemains(
			{
				model_remains: [
					{
						model_name: "video",
						current_interval_remaining_percent: 40,
						current_weekly_remaining_percent: 60,
					},
				],
			},
			NOW_MS,
		);

		expect(provider.status).toBe("ready");
		expect(provider.windows.map((window) => window.label)).toEqual([
			"5h",
			"week",
		]);
		expect(provider.windows[0]?.percentage).toBe(60);
		expect(provider.windows[1]?.percentage).toBe(40);
	});

	test("reads the legacy model field name as an alias for model_name", () => {
		const provider = normalizeMinimaxRemains(
			{
				model_remains: [
					{ model: "general", current_interval_remaining_percent: 10 },
				],
			},
			NOW_MS,
		);

		expect(provider.status).toBe("partial");
		expect(provider.windows[0]).toMatchObject({ percentage: 90 });
		expect(provider.modelBreakdown).toEqual([
			{ id: "general", label: "general", percentage: 90 },
		]);
	});

	test("maps the business login-failure code to forbidden", () => {
		const provider = normalizeMinimaxRemains(
			{
				base_resp: {
					status_code: 1004,
					status_msg: "login fail: Please carry the API secret key",
				},
			},
			NOW_MS,
		);

		expect(provider).toMatchObject({
			id: "minimax",
			status: "forbidden",
			statusText: "forbidden",
		});
		expect(JSON.stringify(provider)).not.toContain("login fail");
	});

	test("maps a non-auth business error code to an api error", () => {
		const provider = normalizeMinimaxRemains(
			{ base_resp: { status_code: 1027, status_msg: "internal error" } },
			NOW_MS,
		);

		expect(provider).toMatchObject({ status: "error", statusText: "api 1027" });
	});

	test("returns partial usage data when the payload has no model entries", () => {
		const provider = normalizeMinimaxRemains(
			{ base_resp: { status_code: 0 }, data: {} },
			NOW_MS,
		);

		expect(provider).toMatchObject({
			status: "partial",
			statusText: "no usage data",
		});
		expect(provider.windows).toEqual([]);
		expect(provider.modelBreakdown).toEqual([]);
	});

	test("drops entries without a model name or usage percentages", () => {
		const provider = normalizeMinimaxRemains(
			{
				model_remains: [
					{ current_interval_remaining_percent: 50 },
					{ model_name: "broken" },
				],
			},
			NOW_MS,
		);

		expect(provider).toMatchObject({
			status: "partial",
			statusText: "partial data",
		});
		expect(provider.windows).toEqual([]);
		expect(provider.modelBreakdown).toEqual([]);
	});

	test("fetches usage with the MiniMax bearer credential", async () => {
		const captured = captureRequest(MINIMAX_REMAINS_FIXTURE);
		const provider = await fetchUsage();

		expect(provider.status).toBe("ready");
		expect(captured.url).toBe("https://www.minimax.io/v1/token_plan/remains");
		expect(captured.headers.Authorization).toBe("Bearer minimax-m-plan-key");
		expect(captured.headers.Accept).toBe("application/json");
	});

	test.each([401, 403])("maps API status %d to forbidden", async (status) => {
		mockJsonResponse({}, status);
		expect(await fetchUsage()).toMatchObject({
			status: "forbidden",
			statusText: "forbidden",
		});
	});

	test("maps an unexpected API status to an error", async () => {
		mockJsonResponse({}, 500);
		expect(await fetchUsage()).toMatchObject({
			status: "error",
			statusText: "api 500",
		});
	});

	test("rejects an unknown credential variant without making a request", async () => {
		const captured = captureRequest(MINIMAX_REMAINS_FIXTURE);

		const provider = await fetchUsage("minimax-m-plan-key", "unknown");

		expect(provider).toMatchObject({
			status: "error",
			statusText: "invalid credential variant",
		});
		expect(captured.url).toBe("");
	});

	test("returns cancelled without making a request when the caller signal is already aborted", async () => {
		const captured = captureRequest(MINIMAX_REMAINS_FIXTURE);
		const caller = new AbortController();
		caller.abort();

		const provider = await fetchUsage("minimax-m-plan-key", "minimax", caller.signal);

		expect(provider).toMatchObject({ status: "error", statusText: "cancelled" });
		expect(captured.url).toBe("");
	});

	test("maps a request timeout without exposing the credential", async () => {
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(new Error("minimax-m-plan-key aborted")), {
				once: true,
			});
			return promise;
		}) as typeof fetch;

		const provider = await fetchUsage("minimax-m-plan-key", "minimax", undefined, 1);
		expect(provider).toMatchObject({ status: "error", statusText: "timeout" });
		expect(JSON.stringify(provider)).not.toContain("minimax-m-plan-key");
	});

	test("exactly redacts the active credential from request failures", async () => {
		const credential = "arbitrary-placeholder";
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: () => Promise.reject(new Error(`failure for ${credential}`)),
		});

		const provider = await fetchUsage(credential);

		expect(provider.statusText).toBe("failure for [redacted]");
		expect(provider.statusText).not.toContain(credential);
	});

	test("prefers the stored minimax-coding-plan credential over later candidates", async () => {
		const reads: string[] = [];
		const resolver = createCredentialResolver({
			readOpenCodeEntry: (entry) => {
				reads.push(`auth:${entry}`);
				return entry === "minimax-coding-plan"
					? "stored-minimax-key"
					: undefined;
			},
			readEnv: (name) => {
				reads.push(`env:${name}`);
				return "environment-minimax-key";
			},
		});

		const resolution = await resolver.resolve(minimaxProviderDefinition.registration);
		expect(resolution).toMatchObject({
			ok: true,
			lease: {
				secret: "stored-minimax-key",
				source: "opencode",
				variant: "minimax",
			},
		});
		expect(reads).toEqual(["auth:minimax-coding-plan"]);
	});

	test("uses only MINIMAX_API_KEY as the automatic environment fallback", async () => {
		const reads: string[] = [];
		const resolver = createCredentialResolver({
			readOpenCodeEntry: (entry) => {
				reads.push(`auth:${entry}`);
				return undefined;
			},
			readEnv: (name) => {
				reads.push(`env:${name}`);
				return name === "MINIMAX_API_KEY" ? "environment-minimax-key" : undefined;
			},
		});

		const resolution = await resolver.resolve(minimaxProviderDefinition.registration);
		expect(resolution).toMatchObject({
			ok: true,
			lease: {
				secret: "environment-minimax-key",
				source: "env",
				variant: "minimax",
			},
		});
		expect(reads).toEqual([
			"auth:minimax-coding-plan",
			"auth:minimax",
			"env:MINIMAX_API_KEY",
		]);
	});
});

async function fetchUsage(
	secret = "minimax-m-plan-key",
	variant = "minimax",
	signal?: AbortSignal,
	timeoutMs = 1000,
) {
	const parsed = minimaxProviderDefinition.registration.parseOptions({});
	expect(parsed.ok).toBe(true);
	if (!parsed.ok) throw new Error("MiniMax options did not parse");
	return parsed.value.fetchUsage({
		credential: {
			secret,
			source: "opencode",
			variant,
			epoch: 1,
		},
		signal: signal ?? new AbortController().signal,
		timeoutMs,
	});
}
