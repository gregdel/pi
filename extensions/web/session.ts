import { existsSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// One shared playwright-cli session on a persistent profile, used by
// browser_search and by the browser tool's web mode.
export const WEB_SESSION = "pi-web";

export interface WebPaths {
	profile: string;
	/** Fixed cwd for every pi-web command: playwright-cli namespaces sessions by workspace. */
	dir: string;
	output: string;
	config: string;
}

export function webPaths(): WebPaths {
	const home = homedir();
	const data = process.env.XDG_DATA_HOME || join(home, ".local", "share");
	const cache = process.env.XDG_CACHE_HOME || join(home, ".cache");
	const dir = join(cache, "pi", "web");
	return {
		profile: process.env.PI_WEB_PROFILE || join(data, "pi", "web-profile"),
		dir,
		output: join(dir, "output"),
		config: join(dir, "config.json"),
	};
}

type Exec = ExtensionAPI["exec"];

function chromiumExecutable(): string | undefined {
	return process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH ??
		(existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
}

// Headless Chromium announces itself as "HeadlessChrome" in its user agent, which
// search engines block on sight. Send the regular reduced Chrome user agent for the
// installed major version instead; client hints already report plain Chromium.
async function userAgent(exec: Exec, signal?: AbortSignal): Promise<string | undefined> {
	const executable = chromiumExecutable();
	if (!executable) return undefined;
	const result = await exec(executable, ["--version"], { signal, timeout: 15_000 });
	const major = /(\d+)\.\d+/.exec(result.stdout)?.[1];
	if (result.code !== 0 || !major) {
		throw new Error(`cannot determine the Chromium version from ${executable} --version: ${(result.stdout + result.stderr).trim()}`);
	}
	return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export async function webCli(
	exec: Exec,
	args: string[],
	options: { signal?: AbortSignal; timeout?: number } = {},
): Promise<{ stdout: string; output: string }> {
	const paths = webPaths();
	await mkdir(paths.output, { recursive: true });
	const executable = chromiumExecutable();
	// PLAYWRIGHT_MCP_* variables override the --config file. Pin what web mode needs and
	// clear (empty means unset) what would replace the profile, browser or identity;
	// sandbox, proxy and timeout settings stay inherited.
	const result = await exec("env", [
		...(executable ? [`PLAYWRIGHT_MCP_EXECUTABLE_PATH=${executable}`] : []),
		"PLAYWRIGHT_MCP_ISOLATED=false",
		`PLAYWRIGHT_MCP_USER_DATA_DIR=${paths.profile}`,
		`PLAYWRIGHT_MCP_OUTPUT_DIR=${paths.output}`,
		"PLAYWRIGHT_MCP_HEADLESS=true",
		"PLAYWRIGHT_MCP_EXTENSION=false",
		...["BROWSER", "CDP_ENDPOINT", "CDP_HEADERS", "STORAGE_STATE", "DEVICE", "MOBILE",
			"PROFILE_DIR_NAME", "USER_AGENT"].map((name) => `PLAYWRIGHT_MCP_${name}=`),
		"playwright", "cli", `-s=${WEB_SESSION}`, ...args,
	], { cwd: paths.dir, signal: options.signal, timeout: options.timeout ?? 60_000 });
	const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
	if (result.killed) {
		throw new Error(`playwright cli interrupted (timeout or cancellation)\n${output}`.trim());
	}
	if (result.code !== 0) throw new Error(output || `playwright cli exited with code ${result.code}`);
	return { stdout: result.stdout, output };
}

export async function isWebSessionOpen(exec: Exec, signal?: AbortSignal): Promise<boolean> {
	const { stdout } = await webCli(exec, ["list", "--json"], { signal, timeout: 15_000 });
	try {
		const list = JSON.parse(stdout) as { browsers?: { name?: string; status?: string }[] };
		return list.browsers?.some((b) => b.name === WEB_SESSION && b.status === "open") ?? false;
	} catch {
		throw new Error(`unexpected playwright cli list output: ${stdout.slice(0, 200)}`);
	}
}

// Chromium's SingletonLock holds a hostname and a PID from the PID namespace that
// created it, and its socket lives in that namespace's /tmp: a Chromium in another
// sandbox or on the host cannot be detected reliably. Refuse rather than share.
async function checkProfileLock(profile: string): Promise<void> {
	const lock = join(profile, "SingletonLock");
	const exists = await lstat(lock).then(() => true, () => false);
	if (!exists) return;
	throw new Error(
		`web profile locked: ${profile}. Another Chromium (on the host or in another sandbox) may be using it, ` +
		`or a killed session left a stale lock. Ask the user to close that browser or remove ${lock}.`,
	);
}

/** Navigate pi-web to url, opening the session on the persistent profile if needed. */
export async function openWeb(exec: Exec, url: string, signal?: AbortSignal) {
	if (await isWebSessionOpen(exec, signal)) return webCli(exec, ["goto", url], { signal });
	const paths = webPaths();
	await checkProfileLock(paths.profile);
	await mkdir(paths.profile, { recursive: true });
	const agent = await userAgent(exec, signal);
	// Explicit values override inherited global/project config files (webCli handles the environment).
	await writeFile(paths.config, JSON.stringify({
		browser: {
			isolated: false,
			userDataDir: paths.profile,
			cdpEndpoint: "",
			remoteEndpoint: "",
			launchOptions: { headless: true },
			...(agent ? { contextOptions: { userAgent: agent } } : {}),
		},
		extension: false,
		outputDir: paths.output,
	}), { mode: 0o600 });
	return webCli(exec, ["open", `--config=${paths.config}`, url], { signal });
}

export async function closeWeb(exec: Exec, signal?: AbortSignal) {
	return webCli(exec, ["close"], { signal, timeout: 15_000 });
}
