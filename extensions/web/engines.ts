export const ENGINE_NAMES = ["google", "ddg", "bing"] as const;
export type EngineName = (typeof ENGINE_NAMES)[number];

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	/** Displayed site and breadcrumb, e.g. "https://docs.podman.io › markdown". */
	site?: string;
}

export interface PageState {
	state: "results" | "consent" | "captcha" | "none";
	url: string;
	results: SearchResult[];
}

interface EngineConfig {
	/** Result title anchors. */
	anchor: string;
	/** Snippet element inside the result container; a text heuristic is the fallback. */
	snippet: string;
	captchaUrl: string;
	captchaSelector: string;
	captchaText: string;
	consentUrl: string;
	consentSelector: string;
}

export interface Engine {
	name: EngineName;
	label: string;
	/** Minimum milliseconds between searches on this engine. */
	interval: number;
	searchUrl(query: string): string;
	config: EngineConfig;
}

const NEVER = "(?!)";

// Selectors prefer structure over generated class names. Verified against live
// pages on 2026-11-27; re-check when an engine starts returning no results.
export const ENGINES: Record<EngineName, Engine> = {
	google: {
		name: "google",
		label: "Google",
		interval: 10_000,
		searchUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
		config: {
			anchor: "#search a:has(h3)",
			snippet: "[data-sncf], .VwiC3b",
			captchaUrl: "^https://[^/]+/sorry/",
			captchaSelector: "#captcha-form, form[action*='/sorry/'], iframe[src*='recaptcha']",
			captchaText: "unusual traffic from your computer network",
			consentUrl: "^https://consent\\.",
			consentSelector: "form[action*='consent.google']",
		},
	},
	ddg: {
		name: "ddg",
		label: "DuckDuckGo",
		interval: 5_000,
		searchUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
		config: {
			anchor: "article[data-testid='result'] a[data-testid='result-title-a']",
			snippet: "[data-result='snippet']",
			captchaUrl: NEVER,
			captchaSelector: ".anomaly-modal__modal, #challenge-form",
			captchaText: NEVER,
			consentUrl: NEVER,
			consentSelector: ":not(*)",
		},
	},
	bing: {
		name: "bing",
		label: "Bing",
		interval: 5_000,
		searchUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
		config: {
			anchor: "#b_results > li.b_algo h2 a",
			snippet: ".b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4",
			captchaUrl: "^https://[^/]+/(?:turing|challenge)",
			captchaSelector: "#turingcaptcha, iframe[src*='challenges.cloudflare.com'], #cf-turnstile",
			captchaText: NEVER,
			consentUrl: NEVER,
			consentSelector: ":not(*)",
		},
	},
};

/**
 * In-page extraction, run with `playwright cli eval`. Polls until results or an
 * interstitial appear (JS-rendered pages), then returns a JSON string.
 */
export function extractionScript(engine: Engine, limit: number, timeoutMs = 8_000): string {
	const cfg = JSON.stringify({ ...engine.config, limit, timeoutMs });
	return `async () => {
	const cfg = ${cfg};
	const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
	const textOf = (e) => clean(e && (e.innerText || e.textContent));
	const has = (sel) => { try { return !!document.querySelector(sel); } catch { return false; } };
	const check = () => {
		const url = location.href;
		const body = document.body ? document.body.innerText : "";
		if (new RegExp(cfg.captchaUrl).test(url) || has(cfg.captchaSelector) || new RegExp(cfg.captchaText, "i").test(body)) return "captcha";
		if (new RegExp(cfg.consentUrl).test(url) || has(cfg.consentSelector)) return "consent";
		return document.querySelector(cfg.anchor) ? "results" : "none";
	};
	const deadline = Date.now() + cfg.timeoutMs;
	let state = check();
	while (state === "none" && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		state = check();
	}
	const results = [];
	if (state === "results") {
		const seen = new Set();
		for (const a of document.querySelectorAll(cfg.anchor)) {
			if (results.length >= cfg.limit) break;
			const href = a.href;
			if (!/^https?:/.test(href) || seen.has(href)) continue;
			seen.add(href);
			const title = textOf(a.querySelector("h3") || a);
			if (!title) continue;
			// Climb to the largest ancestor that still holds only this result.
			let box = a;
			while (box.parentElement && box.parentElement !== document.body &&
				box.parentElement.querySelectorAll(cfg.anchor).length === 1) box = box.parentElement;
			let snippet = textOf(box.querySelector(cfg.snippet));
			if (!snippet) {
				const lines = (box.innerText || "").split("\\n").map(clean)
					.filter((l) => l.length > 40 && l !== title && !l.includes("›"));
				snippet = lines.join(" ");
			}
			const site = textOf(box.querySelector("cite")).slice(0, 120);
			results.push({ title, url: href, snippet: snippet.slice(0, 300), site });
		}
	}
	return JSON.stringify({ state, url: location.href, results });
}`;
}

/** Unwrap engine redirect links where the destination is recoverable. */
export function unwrapUrl(href: string): string {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return href;
	}
	// Bing: /ck/a?...&u=a1<base64url destination>
	if (/(^|\.)bing\.com$/.test(url.hostname) && url.pathname === "/ck/a") {
		const u = url.searchParams.get("u");
		if (u?.startsWith("a1")) {
			try {
				const decoded = Buffer.from(u.slice(2), "base64url").toString("utf8");
				if (/^https?:\/\//.test(decoded)) return decoded;
			} catch {
				// Keep the redirect.
			}
		}
		return href;
	}
	// Google: legacy /url?q=<destination>. /goto links are opaque and kept as is.
	if (/(^|\.)google\.[a-z.]+$/.test(url.hostname) && url.pathname === "/url") {
		const q = url.searchParams.get("q") ?? url.searchParams.get("url");
		if (q && /^https?:\/\//.test(q)) return q;
	}
	// DuckDuckGo: //duckduckgo.com/l/?uddg=<destination>
	if (/(^|\.)duckduckgo\.com$/.test(url.hostname) && url.pathname === "/l/") {
		const target = url.searchParams.get("uddg");
		if (target && /^https?:\/\//.test(target)) return target;
	}
	return href;
}

export function parseExtraction(raw: string): PageState {
	// eval --raw prints the returned value JSON-encoded: here, a JSON string.
	let value: unknown = JSON.parse(raw.trim());
	if (typeof value === "string") value = JSON.parse(value);
	const page = value as PageState;
	if (!page || typeof page.state !== "string" || !Array.isArray(page.results)) {
		throw new Error(`unexpected extraction result: ${raw.slice(0, 200)}`);
	}
	return {
		state: page.state,
		url: String(page.url ?? ""),
		results: page.results.map((r) => ({
			title: String(r.title),
			url: unwrapUrl(String(r.url)),
			snippet: String(r.snippet ?? ""),
			...(r.site ? { site: String(r.site) } : {}),
		})),
	};
}
