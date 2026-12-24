import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";

const DEFAULT_TOOLS = ["Bash", "Edit", "Read", "Write"];

/**
 * `LINGCODE_CODEMODE` forces the codemode presentation mode: `off` forces the real `codemode` tool
 * off, `on` forces it on with the default presentation, and `only` forces it on and hides the
 * direct declarations. The switch applies after `defaultTools`/`--tools`/`--exclude-tools` have
 * been resolved, and an unrecognized value or an exclude pattern that matches the tool fails the
 * session instead of silently running a different mode.
 */
describe("LINGCODE_CODEMODE switch", () => {
	let tempDir: string;
	let agentDir: string;
	let previous: string | undefined;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-codemode-switch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		previous = process.env.LINGCODE_CODEMODE;
	});

	afterEach(() => {
		if (previous === undefined) delete process.env.LINGCODE_CODEMODE;
		else process.env.LINGCODE_CODEMODE = previous;
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	function writeSettings(settings: unknown): void {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
	}

	function activeNames(session: AgentSession): string[] {
		return session.getActiveToolNames().sort();
	}

	function registeredNames(session: AgentSession): string[] {
		return session.getAllTools().map((tool) => tool.name);
	}

	function declaredNames(session: AgentSession): string[] {
		return session.agent.state.tools.map((tool) => tool.name);
	}

	async function createSession(
		options: { tools?: string[]; excludeTools?: string[]; noTools?: "all" | "builtin" } = {},
	): Promise<AgentSession> {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory(tempDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [createCodemodeExtension()],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager,
			resourceLoader,
			...options,
		});
		await session.bindExtensions({});
		return session;
	}

	it("forces codemode on when the default selection omits it", async () => {
		writeSettings({ defaultTools: ["Read"] });
		process.env.LINGCODE_CODEMODE = "on";

		const session = await createSession();
		try {
			expect(activeNames(session)).toEqual(["Read", "codemode"]);
		} finally {
			session.dispose();
		}
	});

	it("forces codemode off and unregisters it when defaultTools adds it", async () => {
		writeSettings({ defaultTools: ["Read", "codemode"] });
		process.env.LINGCODE_CODEMODE = "off";

		const session = await createSession();
		try {
			expect(activeNames(session)).toEqual(["Read"]);
			expect(registeredNames(session)).not.toContain("codemode");
		} finally {
			session.dispose();
		}
	});

	it("forces codemode off when the allowlist lists it", async () => {
		process.env.LINGCODE_CODEMODE = "off";

		const session = await createSession({ tools: ["Read", "codemode"] });
		try {
			expect(activeNames(session)).toEqual(["Read"]);
			expect(registeredNames(session)).not.toContain("codemode");
		} finally {
			session.dispose();
		}
	});

	it("forces codemode on when the allowlist omits it", async () => {
		process.env.LINGCODE_CODEMODE = "on";

		const session = await createSession({ tools: ["Read"] });
		try {
			expect(activeNames(session)).toEqual(["Read", "codemode"]);
		} finally {
			session.dispose();
		}
	});

	it("forces codemode on over a modifier selection", async () => {
		process.env.LINGCODE_CODEMODE = "on";

		const session = await createSession({ tools: ["-codemode"] });
		try {
			expect(activeNames(session)).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
		} finally {
			session.dispose();
		}
	});

	it("forces codemode off over a modifier selection", async () => {
		process.env.LINGCODE_CODEMODE = "off";

		const session = await createSession({ tools: ["+codemode"] });
		try {
			expect(activeNames(session)).toEqual(DEFAULT_TOOLS);
			expect(registeredNames(session)).not.toContain("codemode");
		} finally {
			session.dispose();
		}
	});

	it("activates only codemode with --no-builtin-tools or --no-tools", async () => {
		process.env.LINGCODE_CODEMODE = "on";

		for (const noTools of ["builtin", "all"] as const) {
			const session = await createSession({ noTools });
			try {
				expect(activeNames(session), `noTools=${noTools}`).toEqual(["codemode"]);
			} finally {
				session.dispose();
			}
		}
	});

	it("keeps direct declarations when off in codemode.mode only", async () => {
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "only" } });
		process.env.LINGCODE_CODEMODE = "off";

		const session = await createSession();
		try {
			expect(activeNames(session)).toEqual(DEFAULT_TOOLS);
			expect(registeredNames(session)).not.toContain("codemode");
			const read = session.agent.state.tools.find((tool) => tool.name === "Read");
			expect(read).toBeDefined();
			expect(read!.description).not.toContain("Codemode:");
		} finally {
			session.dispose();
		}
	});

	it("applies codemode.mode when the switch is unset", async () => {
		delete process.env.LINGCODE_CODEMODE;
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "only" } });

		const session = await createSession();
		try {
			expect(declaredNames(session)).toEqual(["codemode"]);
			expect(activeNames(session)).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
		} finally {
			session.dispose();
		}
	});

	it("activates codemode and hides direct declarations with only when the default selection omits it", async () => {
		writeSettings({ defaultTools: ["Read"] });
		process.env.LINGCODE_CODEMODE = "only";

		const session = await createSession();
		try {
			expect(activeNames(session)).toEqual(["Read", "codemode"]);
			expect(declaredNames(session)).toEqual(["codemode"]);
		} finally {
			session.dispose();
		}
	});

	it("forces the only presentation and overrides codemode.mode", async () => {
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "on" } });
		process.env.LINGCODE_CODEMODE = "only";

		const session = await createSession();
		try {
			expect(declaredNames(session)).toEqual(["codemode"]);
			expect(activeNames(session)).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
		} finally {
			session.dispose();
		}
	});

	it("forces the default presentation and overrides codemode.mode", async () => {
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "only" } });
		process.env.LINGCODE_CODEMODE = "on";

		const session = await createSession();
		try {
			expect(declaredNames(session).sort()).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
			const read = session.agent.state.tools.find((tool) => tool.name === "Read");
			expect(read!.description).toContain("Codemode: `tools.Read(args)`");
		} finally {
			session.dispose();
		}
	});

	it("keeps the presentation captured at session creation when the env changes", async () => {
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "on" } });
		process.env.LINGCODE_CODEMODE = "only";
		const session = await createSession();
		try {
			expect(declaredNames(session)).toEqual(["codemode"]);

			// A later env change must not re-read the mode on a loadout rebuild or a reload.
			process.env.LINGCODE_CODEMODE = "on";
			session.setActiveToolsByName([...DEFAULT_TOOLS, "codemode"]);
			expect(declaredNames(session)).toEqual(["codemode"]);

			await session.reload();
			expect(declaredNames(session)).toEqual(["codemode"]);
		} finally {
			session.dispose();
		}
	});

	it("keeps each session's mode independent when the env changes between sessions", async () => {
		writeSettings({ defaultTools: [...DEFAULT_TOOLS, "codemode"], codemode: { mode: "on" } });
		process.env.LINGCODE_CODEMODE = "on";
		const onSession = await createSession();
		try {
			expect(declaredNames(onSession).sort()).toEqual([...DEFAULT_TOOLS, "codemode"].sort());

			process.env.LINGCODE_CODEMODE = "only";
			const onlySession = await createSession();
			try {
				expect(declaredNames(onlySession)).toEqual(["codemode"]);

				// A rebuild of the first session keeps its creation-time mode.
				onSession.setActiveToolsByName([...DEFAULT_TOOLS, "codemode"]);
				expect(declaredNames(onSession).sort()).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
			} finally {
				onlySession.dispose();
			}
		} finally {
			onSession.dispose();
		}
	});

	it("rejects an unrecognized value", async () => {
		process.env.LINGCODE_CODEMODE = "maybe";

		await expect(createSession()).rejects.toThrow(/LINGCODE_CODEMODE must be off, on, or only/);
	});

	it("rejects the retired numeric and boolean spellings", async () => {
		for (const value of ["1", "0", "true", "false", "yes", "no"]) {
			process.env.LINGCODE_CODEMODE = value;
			await expect(createSession(), `LINGCODE_CODEMODE=${value}`).rejects.toThrow(
				/LINGCODE_CODEMODE must be off, on, or only/,
			);
		}
	});

	it("wins over a literal exclude entry", async () => {
		process.env.LINGCODE_CODEMODE = "on";

		const session = await createSession({ excludeTools: ["codemode"] });
		try {
			expect(activeNames(session)).toEqual([...DEFAULT_TOOLS, "codemode"].sort());
		} finally {
			session.dispose();
		}
	});

	it("rejects an exclude pattern that matches codemode when forcing on", async () => {
		process.env.LINGCODE_CODEMODE = "on";

		await expect(createSession({ excludeTools: ["code*"] })).rejects.toThrow(/exclude entry "code\*"/);
		await expect(createSession({ excludeTools: ["*"] })).rejects.toThrow(/exclude entry "\*"/);
	});

	it("reports the raw switch value in the exclude conflict", async () => {
		process.env.LINGCODE_CODEMODE = " only ";

		await expect(createSession({ excludeTools: ["code*"] })).rejects.toThrow(/^LINGCODE_CODEMODE=" only " conflicts/);
	});

	it("rejects an exclude pattern that matches codemode for the only mode", async () => {
		process.env.LINGCODE_CODEMODE = "only";

		await expect(createSession({ excludeTools: ["code*"] })).rejects.toThrow(/LINGCODE_CODEMODE="only" conflicts/);
	});

	it("normalizes values and leaves unset or empty alone", async () => {
		writeSettings({ defaultTools: ["Read"] });

		const cases: Array<[string | undefined, string[]]> = [
			[undefined, ["Read"]],
			["", ["Read"]],
			[" ON ", ["Read", "codemode"]],
			[" OFF ", ["Read"]],
		];
		for (const [value, expected] of cases) {
			if (value === undefined) delete process.env.LINGCODE_CODEMODE;
			else process.env.LINGCODE_CODEMODE = value;
			const session = await createSession();
			try {
				expect(activeNames(session), `LINGCODE_CODEMODE=${JSON.stringify(value)}`).toEqual(expected);
			} finally {
				session.dispose();
			}
		}
	});

	it("keeps the mode across session.reload() in both directions", async () => {
		writeSettings({ defaultTools: ["Read"] });
		process.env.LINGCODE_CODEMODE = "on";
		let session = await createSession();
		try {
			await session.reload();
			expect(activeNames(session)).toEqual(["Read", "codemode"]);
		} finally {
			session.dispose();
		}

		writeSettings({ defaultTools: ["Read", "codemode"] });
		process.env.LINGCODE_CODEMODE = "off";
		session = await createSession();
		try {
			await session.reload();
			expect(activeNames(session)).toEqual(["Read"]);
			expect(registeredNames(session)).not.toContain("codemode");
		} finally {
			session.dispose();
		}
	});
});
