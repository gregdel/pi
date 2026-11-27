import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolExecutionMode } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	ENGINE_NAMES, ENGINES, extractionScript, parseExtraction,
	type EngineName, type SearchResult,
} from "./web/engines.ts";
import { closeWeb, isWebSessionOpen, openWeb, webCli, webPaths } from "./web/session.ts";

const DEFAULT_LIMIT = 8;
const BUDGET = 30;
const BUDGET_WINDOW_MS = 10 * 60_000;
const JITTER = 0.3;
const ENGINE_HOSTS = /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com)$/;

interface SearchParams {
	query: string;
	engine?: EngineName;
	limit?: number;
}

interface SearchDetails {
	engine: EngineName;
	query: string;
	url: string;
	results: SearchResult[];
}

function defaultEngine(): EngineName {
	const value = process.env.PI_WEB_SEARCH_ENGINE;
	if (!value) return "google";
	if (!(ENGINE_NAMES as readonly string[]).includes(value)) {
		throw new Error(`PI_WEB_SEARCH_ENGINE must be one of ${ENGINE_NAMES.join(", ")}`);
	}
	return value as EngineName;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function formatResults(engine: EngineName, query: string, results: SearchResult[]): string {
	const lines = [`[${engine}] ${results.length} results for ${JSON.stringify(query)}`];
	results.forEach((r, i) => {
		lines.push(`${i + 1}. ${r.title}`, `   ${r.url}`);
		// Opaque redirects (Google /goto): show where the result leads.
		if (r.site && ENGINE_HOSTS.test(new URL(r.url).hostname)) lines.push(`   site: ${r.site}`);
		if (r.snippet) lines.push(`   ${r.snippet}`);
	});
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	const history: number[] = [];
	const lastByEngine = new Map<EngineName, number>();
	let opened = false;

	async function pace(engine: EngineName, signal?: AbortSignal) {
		const now = Date.now();
		while (history.length && history[0] <= now - BUDGET_WINDOW_MS) history.shift();
		if (history.length >= BUDGET) {
			const minutes = Math.ceil((history[0] + BUDGET_WINDOW_MS - now) / 60_000);
			throw new Error(
				`browser_search budget reached (${BUDGET} searches per ${BUDGET_WINDOW_MS / 60_000} minutes). ` +
				`Read the results you already have; searching is possible again in about ${minutes} min.`,
			);
		}
		const last = lastByEngine.get(engine);
		if (last !== undefined) {
			const interval = ENGINES[engine].interval * (1 + (Math.random() * 2 - 1) * JITTER);
			const wait = last + interval - now;
			if (wait > 0) await sleep(wait, signal);
		}
		const at = Date.now();
		lastByEngine.set(engine, at);
		history.push(at);
	}

	async function extract(name: EngineName, limit: number, signal?: AbortSignal) {
		// Engines may redirect or reload once after load (Bing does); the in-page
		// script then dies with the old document, so rerun it on the new one.
		for (let attempt = 1; ; attempt++) {
			try {
				const { stdout } = await webCli(
					pi.exec.bind(pi), ["eval", "--raw", extractionScript(ENGINES[name], limit)], { signal },
				);
				return parseExtraction(stdout);
			} catch (error) {
				if (attempt >= 3 || !/Execution context was destroyed/.test(String(error))) throw error;
			}
		}
	}

	pi.registerTool({
		name: "browser_search",
		label: "Browser Search",
		description:
			"Search the web like a person, in a real Chromium browser with a persistent profile " +
			"(Google by default; also DuckDuckGo and Bing). Slower than API-based search and limited " +
			"to a few searches per minute, but works where API search is blocked, rate-limited or returns " +
			"poor results, and sees the same results page a user would. Read results with browser " +
			"action=open web=true.",
		promptSnippet:
			"Search via a real browser (slower; useful when API-based search is blocked or poor)",
		promptGuidelines: [
			"browser_search is slower and rate-limited; prefer faster search tools when they work, and switch to browser_search when they are blocked, rate-limited, erroring, or return irrelevant results.",
			"To read a page that other fetch tools cannot (blocked, challenge page, 403, empty or JavaScript-only content), use browser action=open web=true, then snapshot or find.",
			"If browser_search reports a CAPTCHA, never try to solve it: switch engine, or ask the user in plain text to clear it as the error explains.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Search query, as typed into the engine's search box" }),
			engine: Type.Optional(StringEnum(ENGINE_NAMES, {
				description: "Search engine; default google (or PI_WEB_SEARCH_ENGINE)",
			})),
			limit: Type.Optional(Type.Integer({
				minimum: 1, maximum: 20, description: `Maximum results; default ${DEFAULT_LIMIT}`,
			})),
		}),
		executionMode: "sequential" as ToolExecutionMode,

		async execute(_toolCallId, params, signal, onUpdate) {
			const { query, limit = DEFAULT_LIMIT } = params as SearchParams;
			if (!query.trim()) throw new Error("browser_search requires a non-empty query");
			const name = (params as SearchParams).engine ?? defaultEngine();
			const engine = ENGINES[name];
			const searchUrl = engine.searchUrl(query);

			await pace(name, signal);
			onUpdate?.({
				content: [{ type: "text", text: `${engine.label}: ${query}` }],
				details: { engine: name, query, url: searchUrl, results: [] } satisfies SearchDetails,
			});

			// Track before opening: a failed first navigation can leave the daemon running.
			opened = true;
			await openWeb(pi.exec.bind(pi), searchUrl, signal);
			const page = await extract(name, limit, signal);

			const others = ENGINE_NAMES.filter((n) => n !== name).map((n) => `"${n}"`).join(" or ");
			if (page.state === "consent") {
				throw new Error(
					`${name} showed a consent page instead of results. Open ${page.url} with browser ` +
					`action=open web=true, dismiss it (prefer "Reject all"), then retry; the choice persists ` +
					`in the browser profile. Alternatively retry with engine ${others}.`,
				);
			}
			if (page.state === "captcha") {
				// Release the profile so the user can open it in a browser on the host.
				let released = "";
				try {
					await closeWeb(pi.exec.bind(pi));
					opened = false;
				} catch (error) {
					released = ` Closing the pi-web browser failed (${error instanceof Error ? error.message : String(error)}), ` +
						`so the profile may still be in use: the user should run /web status first and wait until the session is closed.`;
				}
				throw new Error(
					`${name} blocked the search with a CAPTCHA. Do not try to solve it. Retry with engine ` +
					`${others}, or ask the user in plain text to clear it on the host by running ` +
					`chromium --user-data-dir='${webPaths().profile}' '${page.url}', solving the challenge, ` +
					`closing the window, and then telling you to retry.${released}`,
				);
			}
			if (page.results.length === 0) {
				throw new Error(
					`${name} returned no parsable results for ${JSON.stringify(query)} (${page.url}). ` +
					`The page may have changed or have no results: inspect it with browser action=snapshot web=true, ` +
					`or retry with engine ${others}.`,
				);
			}
			return {
				content: [{ type: "text", text: formatResults(name, query, page.results) }],
				details: { engine: name, query, url: page.url, results: page.results } satisfies SearchDetails,
			};
		},
	});

	pi.registerCommand("web", {
		description: "Show the browser_search profile and session status",
		getArgumentCompletions: (prefix) =>
			["status"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const sub = args.trim() || "status";
			if (sub !== "status") {
				ctx.ui.notify(`Unknown /web subcommand: ${sub}. Available: status`, "warning");
				return;
			}
			const paths = webPaths();
			let session: string;
			try {
				session = (await isWebSessionOpen(pi.exec.bind(pi))) ? "open" : "closed";
			} catch (error) {
				session = `unknown (${error instanceof Error ? error.message : String(error)})`;
			}
			const now = Date.now();
			const used = history.filter((t) => t > now - BUDGET_WINDOW_MS).length;
			let engine: string;
			try {
				engine = defaultEngine();
			} catch (error) {
				engine = error instanceof Error ? error.message : String(error);
			}
			ctx.ui.notify([
				`profile: ${paths.profile}`,
				`session: pi-web ${session}`,
				`default engine: ${engine}`,
				`searches: ${used}/${BUDGET} in the last ${BUDGET_WINDOW_MS / 60_000} min`,
			].join("\n"), "info");
		},
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!opened) return;
		try {
			await closeWeb(pi.exec.bind(pi));
			opened = false;
		} catch (error) {
			ctx.ui.notify(`Could not close browser pi-web: ${String(error)}`, "warning");
		}
	});
}
