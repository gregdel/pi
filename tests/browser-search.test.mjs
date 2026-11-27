import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const packageFile = process.env.PI_PACKAGE_DIR
	? join(process.env.PI_PACKAGE_DIR, "package.json") : import.meta.url;
const { createJiti } = createRequire(packageFile)("jiti");
const resolver = createJiti(packageFile);
const jiti = createJiti(import.meta.url, {
	fsCache: false, moduleCache: false,
	alias: Object.fromEntries(["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"]
		.map((name) => [name, fileURLToPath(resolver.esmResolve(name === "@earendil-works/pi-ai" ? `${name}/compat` : name))])),
});
const searchFactory = await jiti.import(join(here, "../extensions/browser-search.ts"), { default: true });
const browserFactory = await jiti.import(join(here, "../extensions/browser.ts"), { default: true });
const { ENGINES, extractionScript, unwrapUrl } = await jiti.import(join(here, "../extensions/web/engines.ts"));

const ENV = ["PI_WEB_PROFILE", "XDG_CACHE_HOME", "PI_WEB_SEARCH_ENGINE", "PLAYWRIGHT_MCP_EXECUTABLE_PATH"];
const CHROMIUM = "/opt/test/chromium";

async function environment(t) {
	const dir = await mkdtemp(join(here, ".browser-search-test-"));
	const previous = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
	process.env.PI_WEB_PROFILE = join(dir, "profile");
	process.env.XDG_CACHE_HOME = join(dir, "cache");
	process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH = CHROMIUM;
	delete process.env.PI_WEB_SEARCH_ENGINE;
	t.after(async () => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, profile: join(dir, "profile"), webDir: join(dir, "cache", "pi", "web") };
}

const page = (state, results = [], url = "https://www.google.com/search?q=x") =>
	JSON.stringify(JSON.stringify({ state, url, results }));

// Fake playwright-cli: tracks whether pi-web is open and answers eval from a queue.
function fakeCli({ evals = [], open = false, failOpen = false, failClose = 0 } = {}) {
	const calls = [];
	const state = { open };
	const exec = async (command, args, options) => {
		if (command === CHROMIUM) {
			assert.deepEqual(args, ["--version"]);
			return { stdout: "Chromium 158.0.8127.88 Arch Linux\n", stderr: "", code: 0, killed: false };
		}
		assert.equal(command, "env");
		assert.ok(args.includes(`PLAYWRIGHT_MCP_EXECUTABLE_PATH=${CHROMIUM}`));
		const cli = args.slice(args.indexOf("cli") + 1);
		calls.push({ command, args, cli, options });
		const [session, sub] = cli;
		assert.equal(session, "-s=pi-web");
		const ok = (stdout) => ({ stdout, stderr: "", code: 0, killed: false });
		switch (sub) {
			case "list":
				return ok(JSON.stringify({ browsers: state.open ? [{ name: "pi-web", status: "open" }] : [] }));
			case "open":
				// Like playwright-cli: the daemon starts even when the first navigation fails.
				state.open = true;
				return failOpen ? { stdout: "", stderr: "net::ERR_NAME_NOT_RESOLVED", code: 1, killed: false } : ok("opened");
			case "close":
				if (failClose > 0) { failClose--; return { stdout: "", stderr: "close failed", code: 1, killed: false }; }
				state.open = false;
				return ok("closed");
			case "eval": {
				const next = evals.shift();
				if (next instanceof Error) return { stdout: "", stderr: next.message, code: 1, killed: false };
				return ok(next ?? page("none"));
			}
			default: return ok(`${sub} done`);
		}
	};
	return { calls, exec, state, subs: () => calls.map((c) => c.cli[1]) };
}

function loadSearch(cli) {
	let tool;
	const handlers = new Map();
	const commands = new Map();
	searchFactory({
		registerTool(value) { tool = value; },
		registerCommand(name, value) { commands.set(name, value); },
		on(name, handler) { handlers.set(name, handler); },
		exec: cli.exec,
	});
	const notifications = [];
	const ctx = { ui: { notify(message, level) { notifications.push({ message, level }); } } };
	return {
		tool, commands, notifications, ctx,
		shutdown: () => handlers.get("session_shutdown")({}, ctx),
		search: (params) => tool.execute("t", params, undefined, undefined, ctx),
	};
}

const RESULTS = [
	{ title: "Podman quadlet", url: "https://docs.podman.io/quadlet", snippet: "Healthchecks in quadlet units." },
	{ title: "Bing wrapped", url: `https://www.bing.com/ck/a?!&p=1&u=a1${Buffer.from("https://example.org/a").toString("base64url")}&ntb=1`, snippet: "", site: "https://example.org" },
	{ title: "Google goto", url: "https://www.google.com/goto?url=opaque", snippet: "s", site: "https://docs.podman.io › markdown" },
];

test("tool metadata presents browser_search as an independent, slower search tool", async (t) => {
	await environment(t);
	const { tool, commands } = loadSearch(fakeCli());
	assert.equal(tool.name, "browser_search");
	assert.equal(tool.executionMode, "sequential");
	assert.match(tool.description, /real Chromium browser/);
	assert.doesNotMatch(tool.description + tool.promptGuidelines.join(" "), /pi-web-access|fetch_content/);
	assert.ok(tool.promptGuidelines.some((g) => /never try to solve/.test(g)));
	assert.ok(commands.has("web"));
});

test("first search opens pi-web on the persistent profile from a fixed cwd", async (t) => {
	const env = await environment(t);
	const cli = fakeCli({ evals: [page("results", RESULTS)] });
	const s = loadSearch(cli);
	const result = await s.search({ query: "podman quadlet healthcheck" });

	assert.deepEqual(cli.subs(), ["list", "open", "eval"]);
	const open = cli.calls[1];
	assert.equal(open.options.cwd, env.webDir);
	assert.equal(open.cli.at(-1), "https://www.google.com/search?q=podman%20quadlet%20healthcheck");
	const configPath = open.cli.find((a) => a.startsWith("--config=")).slice("--config=".length);
	const config = JSON.parse(await readFile(configPath, "utf8"));
	assert.equal(config.browser.userDataDir, env.profile);
	assert.equal(config.browser.isolated, false);
	assert.equal(config.browser.launchOptions.headless, true);
	assert.equal(config.browser.contextOptions.userAgent,
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36");
	assert.ok(cli.calls.every((c) => c.options.cwd === env.webDir));
	// Inherited PLAYWRIGHT_MCP_* variables would override the config file.
	for (const assignment of [
		"PLAYWRIGHT_MCP_ISOLATED=false", `PLAYWRIGHT_MCP_USER_DATA_DIR=${env.profile}`,
		`PLAYWRIGHT_MCP_OUTPUT_DIR=${join(env.webDir, "output")}`, "PLAYWRIGHT_MCP_HEADLESS=true",
		"PLAYWRIGHT_MCP_EXTENSION=false", "PLAYWRIGHT_MCP_BROWSER=", "PLAYWRIGHT_MCP_CDP_ENDPOINT=",
		"PLAYWRIGHT_MCP_STORAGE_STATE=", "PLAYWRIGHT_MCP_USER_AGENT=",
	]) assert.ok(open.args.slice(0, open.args.indexOf("playwright")).includes(assignment), assignment);

	const text = result.content[0].text;
	assert.match(text, /^\[google\] 3 results for "podman quadlet healthcheck"/);
	assert.match(text, /1\. Podman quadlet\n {3}https:\/\/docs\.podman\.io\/quadlet\n {3}Healthchecks/);
	assert.match(text, /2\. Bing wrapped\n {3}https:\/\/example\.org\/a\n3\./, "no site line once unwrapped");
	assert.match(text, /3\. Google goto\n {3}https:\/\/www\.google\.com\/goto\?url=opaque\n {3}site: https:\/\/docs\.podman\.io › markdown\n {3}s$/);
	assert.equal(result.details.engine, "google");
	assert.equal(result.details.results[1].url, "https://example.org/a");

	await s.shutdown();
	assert.equal(cli.subs().at(-1), "close");
});

test("an open session is reused with goto; engine and limit reach the page", async (t) => {
	await environment(t);
	const cli = fakeCli({ open: true, evals: [page("results", RESULTS)] });
	await loadSearch(cli).search({ query: "q", engine: "bing", limit: 3 });
	assert.deepEqual(cli.subs(), ["list", "goto", "eval"]);
	assert.equal(cli.calls[1].cli[2], "https://www.bing.com/search?q=q");
	assert.match(cli.calls[2].cli.at(-1), /"limit":3/);
});

test("PI_WEB_SEARCH_ENGINE sets the default engine and is validated", async (t) => {
	await environment(t);
	process.env.PI_WEB_SEARCH_ENGINE = "ddg";
	const cli = fakeCli({ open: true, evals: [page("results", RESULTS)] });
	const s = loadSearch(cli);
	await s.search({ query: "q" });
	assert.equal(cli.calls[1].cli[2], "https://duckduckgo.com/?q=q");
	process.env.PI_WEB_SEARCH_ENGINE = "altavista";
	await assert.rejects(s.search({ query: "q" }), /PI_WEB_SEARCH_ENGINE must be one of/);
});

test("a consent page asks the agent to dismiss it with the web browser", async (t) => {
	await environment(t);
	const cli = fakeCli({ open: true, evals: [page("consent", [], "https://consent.google.com/m?x")] });
	await assert.rejects(loadSearch(cli).search({ query: "q" }), (error) => {
		assert.match(error.message, /consent page/);
		assert.match(error.message, /browser action=open web=true/);
		assert.match(error.message, /https:\/\/consent\.google\.com\/m\?x/);
		return true;
	});
	assert.ok(!cli.subs().includes("close"));
});

test("a CAPTCHA releases the profile and hands off to the user in text", async (t) => {
	const env = await environment(t);
	const cli = fakeCli({ open: true, evals: [page("captcha", [], "https://www.google.com/sorry/index?continue=x")] });
	const s = loadSearch(cli);
	await assert.rejects(s.search({ query: "q" }), (error) => {
		assert.match(error.message, /CAPTCHA\. Do not try to solve it/);
		assert.match(error.message, /engine "ddg" or "bing"/);
		assert.ok(error.message.includes(`chromium --user-data-dir='${env.profile}' 'https://www.google.com/sorry/index?continue=x'`));
		return true;
	});
	assert.equal(cli.subs().at(-1), "close");
	assert.equal(cli.state.open, false);
});

test("a failed first open is still closed on shutdown", async (t) => {
	await environment(t);
	const cli = fakeCli({ failOpen: true });
	const s = loadSearch(cli);
	await assert.rejects(s.search({ query: "q" }), /ERR_NAME_NOT_RESOLVED/);
	await s.shutdown();
	assert.equal(cli.subs().at(-1), "close");
	assert.equal(cli.state.open, false);
});

test("a failed CAPTCHA close is reported and retried on shutdown", async (t) => {
	await environment(t);
	const cli = fakeCli({ open: true, failClose: 1, evals: [page("captcha", [], "https://www.google.com/sorry/x")] });
	const s = loadSearch(cli);
	await assert.rejects(s.search({ query: "q" }), /Closing the pi-web browser failed .*close failed.*may still be in use/s);
	assert.equal(cli.state.open, true);
	await s.shutdown();
	assert.equal(cli.subs().at(-1), "close");
	assert.equal(cli.state.open, false);
});

test("zero parsed results is an error, never an empty success", async (t) => {
	await environment(t);
	const cli = fakeCli({ open: true, evals: [page("none")] });
	await assert.rejects(loadSearch(cli).search({ query: "q" }), /no parsable results/);
	await assert.rejects(loadSearch(fakeCli()).search({ query: "  " }), /non-empty query/);
});

test("extraction reruns when the page navigates during evaluation", async (t) => {
	await environment(t);
	const destroyed = new Error("Error: Execution context was destroyed, most likely because of a navigation");
	const cli = fakeCli({ open: true, evals: [destroyed, page("results", RESULTS)] });
	const result = await loadSearch(cli).search({ query: "q", engine: "bing" });
	assert.equal(result.details.results.length, 3);
	assert.deepEqual(cli.subs(), ["list", "goto", "eval", "eval"]);

	const failing = fakeCli({ open: true, evals: [new Error("boom")] });
	await assert.rejects(loadSearch(failing).search({ query: "q" }), /boom/);
});

test("an existing SingletonLock refuses to open the profile", async (t) => {
	const env = await environment(t);
	await mkdir(env.profile, { recursive: true });
	await symlink("otherhost-123", join(env.profile, "SingletonLock"));
	const cli = fakeCli();
	await assert.rejects(loadSearch(cli).search({ query: "q" }), (error) => {
		assert.match(error.message, /web profile locked/);
		assert.ok(error.message.includes(join(env.profile, "SingletonLock")));
		return true;
	});
	assert.deepEqual(cli.subs(), ["list"]);
});

test("searches are paced per engine and capped per window", async (t) => {
	await environment(t);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	// Record the delays the pacer requests, and advance the clock only while one is
	// pending so that real I/O in the search path never moves fake time.
	const delays = [];
	const pending = [];
	const mockedSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) => {
		delays.push(ms);
		pending.push(ms);
		return mockedSetTimeout(() => { pending.splice(pending.indexOf(ms), 1); fn(...args); }, ms);
	};
	t.after(() => { globalThis.setTimeout = mockedSetTimeout; });
	const cli = fakeCli({ open: true });
	const s = loadSearch(cli);
	const run = async (params) => {
		delays.length = 0;
		cli.calls.length = 0;
		const promise = s.search(params);
		let settled = false;
		promise.then(() => { settled = true; }, () => { settled = true; });
		for (let i = 0; i < 10_000 && !settled; i++) {
			await new Promise((resolve) => setImmediate(resolve));
			if (pending.length) t.mock.timers.tick(Math.ceil(Math.max(...pending)));
		}
		return promise;
	};
	// Each fake search fails after navigation (no results), which still counts.
	const searchOnce = (engine) => run({ query: "q", engine }).catch(() => delays.slice());
	assert.deepEqual(await searchOnce("google"), []);
	const [waited] = await searchOnce("google");
	assert.ok(waited >= 7_000 && waited <= 13_000, `google interval with jitter (10 s ± 30 %), got ${waited}`);
	assert.deepEqual(await searchOnce("bing"), [], "intervals are per engine");
	for (let i = 3; i < 30; i++) await searchOnce(i % 2 ? "bing" : "ddg");
	await assert.rejects(run({ query: "q", engine: "bing" }), /budget reached/);
	assert.deepEqual(cli.subs(), []);
});

test("/web status reports profile, session and budget", async (t) => {
	const env = await environment(t);
	const s = loadSearch(fakeCli({ open: true }));
	await s.commands.get("web").handler("", s.ctx);
	const { message } = s.notifications.at(-1);
	assert.ok(message.includes(`profile: ${env.profile}`));
	assert.match(message, /session: pi-web open/);
	assert.match(message, /default engine: google/);
	assert.match(message, /searches: 0\/30/);
});

test("browser web=true drives pi-web from the fixed cwd and closes it on shutdown", async (t) => {
	const env = await environment(t);
	const cli = fakeCli();
	let tool;
	const handlers = new Map();
	browserFactory({
		registerTool(value) { tool = value; },
		on(name, handler) { handlers.set(name, handler); },
		exec: cli.exec,
	});
	const ctx = {
		cwd: env.dir,
		sessionManager: { getSessionId: () => "s" },
		ui: { notify() {} },
	};
	const run = (params) => tool.execute("t", params, undefined, undefined, ctx);
	await assert.rejects(run({ action: "open", url: "https://example.org", web: true, headed: true }), /headed is not available/);
	await run({ action: "open", url: "https://example.org", web: true });
	await run({ action: "click", target: "e3", web: true });
	assert.deepEqual(cli.subs(), ["list", "open", "click"]);
	assert.ok(cli.calls.every((c) => c.options.cwd === env.webDir));
	assert.equal(cli.calls[1].cli.at(-1), "https://example.org/");
	await handlers.get("session_shutdown")({}, ctx);
	assert.equal(cli.subs().at(-1), "close");
});

test("redirect links are unwrapped only when the destination is recoverable", () => {
	const encoded = Buffer.from("https://example.org/x?y=1").toString("base64url");
	assert.equal(unwrapUrl(`https://www.bing.com/ck/a?!&&p=abc&u=a1${encoded}&ntb=1`), "https://example.org/x?y=1");
	assert.equal(unwrapUrl("https://www.bing.com/ck/a?u=zz"), "https://www.bing.com/ck/a?u=zz");
	assert.equal(unwrapUrl("https://www.google.com/url?q=https://example.org/&sa=U"), "https://example.org/");
	assert.equal(unwrapUrl("https://www.google.com/goto?url=opaque"), "https://www.google.com/goto?url=opaque");
	assert.equal(unwrapUrl("https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F"), "https://example.org/");
	assert.equal(unwrapUrl("https://example.org/page"), "https://example.org/page");
});

test("extraction scripts are valid JavaScript functions", () => {
	for (const engine of Object.values(ENGINES)) {
		const fn = new Function(`return (${extractionScript(engine, 5)});`)();
		assert.equal(typeof fn, "function");
	}
});
