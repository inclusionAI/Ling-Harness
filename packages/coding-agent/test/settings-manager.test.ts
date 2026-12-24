import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";

describe("SettingsManager", () => {
	const testDir = join(process.cwd(), "test-settings-tmp");
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");

	beforeEach(() => {
		// Clean up and create fresh directories
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".lingcode"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Create initial settings file
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					defaultModel: "claude-sonnet",
				}),
			);

			// Create SettingsManager (simulates lingcode starting up)
			const manager = SettingsManager.create(projectDir, agentDir);

			// Simulate user editing settings.json externally to add enabledModels
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.enabledModels = ["claude-opus-4-5", "gpt-5.2-codex"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes thinking level via Shift+Tab
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// Verify enabledModels is preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe("high");
			expect(savedSettings.theme).toBe("dark");
			expect(savedSettings.defaultModel).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultModel: "claude-sonnet",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User adds custom settings externally
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.shellPath = "/bin/zsh";
			currentSettings.extensions = ["/path/to/extension.ts"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes theme
			manager.setTheme("light");
			await manager.flush();

			// Verify all settings preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.extensions).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toBe("light");
		});

		it("should let in-memory changes override file changes for same key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User externally sets thinking level to "low"
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.defaultThinkingLevel = "low";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// But then changes it via UI to "high"
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// In-memory change should win
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultThinkingLevel).toBe("high");
		});
	});

	describe("packages migration", () => {
		it("should keep local-only extensions in extensions array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensions: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getExtensionPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:shitty-extensions",
							extensions: ["extensions/oracle.ts"],
							skills: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:shitty-extensions",
				extensions: ["extensions/oracle.ts"],
				skills: [],
			});
		});
	});

	describe("reload", () => {
		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					extensions: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					extensions: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("should keep previous settings when file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
		});
	});

	describe("theme setting", () => {
		it("stores slash-separated automatic theme settings separately from fixed theme names", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "light/dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTheme()).toBeUndefined();
			expect(manager.getThemeSetting()).toBe("light/dark");

			manager.setTheme("solarized-light/tokyo-night");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.theme).toBe("solarized-light/tokyo-night");
		});
	});

	describe("error tracking", () => {
		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, ".lingcode", "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir);
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors.map((e) => e.scope).sort()).toEqual(["global", "project"]);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, ".lingcode", "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});

		it("should read default project trust from global settings only", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			writeFileSync(
				join(projectDir, ".lingcode", "settings.json"),
				JSON.stringify({ defaultProjectTrust: "never" }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("always");
		});

		it("should default invalid project trust settings to ask", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "sometimes" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("ask");
		});
	});

	describe("project settings directory creation", () => {
		it("should not create .lingcode folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO .lingcode folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .lingcode folder that beforeEach created
			rmSync(join(projectDir, ".lingcode"), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir);

			// .lingcode folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, ".lingcode"))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create .lingcode folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO .lingcode folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .lingcode folder that beforeEach created
			rmSync(join(projectDir, ".lingcode"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir);

			// .lingcode folder should NOT exist yet
			expect(existsSync(join(projectDir, ".lingcode"))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now .lingcode folder should exist
			expect(existsSync(join(projectDir, ".lingcode"))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, ".lingcode", "settings.json"))).toBe(true);
		});
	});

	describe("terminal capability overrides", () => {
		it("maps explicit values and omits auto values", () => {
			const getOverrides = (terminal: NonNullable<Settings["terminal"]>) =>
				SettingsManager.inMemory({ terminal }).getTerminalCapabilityOverrides();

			expect(getOverrides({ images: false, trueColor: false, hyperlinks: false })).toEqual({
				images: null,
				trueColor: false,
				hyperlinks: false,
			});
			expect(getOverrides({ images: "kitty", trueColor: true, hyperlinks: true })).toEqual({
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			});
			expect(getOverrides({ images: "auto", trueColor: "auto", hyperlinks: "auto" })).toEqual({});
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("externalEditor", () => {
		const originalVisual = process.env.VISUAL;
		const originalEditor = process.env.EDITOR;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

		function setEditorEnv(visual?: string, editor?: string): void {
			if (visual === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = visual;
			if (editor === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = editor;
		}

		afterEach(() => {
			setEditorEnv(originalVisual, originalEditor);
			if (originalPlatform) {
				Object.defineProperty(process, "platform", originalPlatform);
			}
		});

		it("should resolve editor commands by precedence", () => {
			setEditorEnv("vim", "nano");
			expect(SettingsManager.inMemory({ externalEditor: "code --wait" }).getExternalEditorCommand()).toBe(
				"code --wait",
			);
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("vim");

			setEditorEnv(undefined, "emacs");
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("emacs");
		});

		it("should fall back to platform defaults", () => {
			setEditorEnv();
			Object.defineProperty(process, "platform", { value: "win32" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("notepad");

			Object.defineProperty(process, "platform", { value: "darwin" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");

			Object.defineProperty(process, "platform", { value: "linux" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");
		});
	});

	describe("TUI mode", () => {
		it("defaults to regular and persists fullscreen mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("regular");

			manager.setTuiMode("fullscreen");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("fullscreen");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("fullscreen");
		});

		it("falls back to regular for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("regular");
		});

		it("does not recognize the old uiMode setting", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ uiMode: "fullscreen" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("regular");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");
		expect(manager.getFullscreenCopyOnSelect()).toBe(true);

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		manager.setFullscreenCopyOnSelect(false);
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");
		expect(savedSettings.fullscreenCopyOnSelect).toBe(false);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir);
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
		expect(reloadedManager.getFullscreenCopyOnSelect()).toBe(true);
	});

	describe("outputPad", () => {
		it("should default to 1 and persist binary values", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);

			manager.setOutputPad(0);
			await manager.flush();

			expect(manager.getOutputPad()).toBe(0);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.outputPad).toBe(0);
		});

		it("should treat unsupported outputPad values as default padding", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ outputPad: 2 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);
		});
	});

	describe("markdown.mermaid", () => {
		it("defaults to streaming and persists rendering modes", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getMermaidRenderingMode()).toBe("streaming");

			manager.setMermaidRenderingMode("final");
			await manager.flush();

			expect(manager.getMermaidRenderingMode()).toBe("final");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.markdown.mermaid).toBe("final");
		});

		it("falls back to streaming for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "sometimes" } }));

			expect(SettingsManager.create(projectDir, agentDir).getMermaidRenderingMode()).toBe("streaming");
		});
	});

	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("defaultTools", () => {
		it("loads global defaults and lets project settings replace them", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["Read", "Bash"]);

			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["grep"]);
		});

		it("preserves an empty tool list", () => {
			expect(SettingsManager.inMemory({ defaultTools: [] }).getDefaultTools()).toEqual([]);
			expect(SettingsManager.inMemory().getDefaultTools()).toBeUndefined();
		});

		it("resolves +name/-name entries against the built-in defaults", () => {
			expect(SettingsManager.inMemory({ defaultTools: ["+find", "-Write"] }).getDefaultTools()).toEqual([
				"Read",
				"Bash",
				"Edit",
				"find",
			]);
		});

		it("lets a project list of +name/-name entries modify the global selection", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ defaultTools: ["-Bash"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["Read"]);
		});

		it("lets a project list of plain names replace the global selection", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));
			writeFileSync(
				join(projectDir, ".lingcode", "settings.json"),
				JSON.stringify({ defaultTools: ["grep", "find"] }),
			);

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["grep", "find"]);
		});

		it("repairs a project list mixing plain names with modifiers before layering", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));
			writeFileSync(
				join(projectDir, ".lingcode", "settings.json"),
				JSON.stringify({ defaultTools: ["grep", "+find"] }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			// 混用在 --tools 是硬错误;settings 无法退出,丢弃 modifier 并保留具名选择,同时报告。
			expect(manager.getDefaultTools()).toEqual(["grep"]);
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([
				expect.stringContaining("cannot be mixed with +name/-name entries"),
			]);
		});

		it("treats a project empty list as selecting no built-in tools", () => {
			// 空数组是"纯具名列表"的边界:every() 空真,漏判会让项目层锁不定工具。
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ defaultTools: [] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual([]);
		});

		it("treats a project empty list as selecting no built-in tools on top of global modifiers", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+find"] }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ defaultTools: [] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual([]);
		});

		it("ignores a non-array value and reports it", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: null }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultTools()).toBeUndefined();
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([
				expect.stringContaining("defaultTools = null is not an array"),
			]);
		});

		it("drops entries the setting cannot express and reports them", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultTools: ["grep*", "+g*", 42, "Read", "+find"] }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			// 具名条目保留(选择收窄),无法表达的部分被丢弃并报告,而不是静默变成 0 工具或全量默认。
			expect(manager.getDefaultTools()).toEqual(["Read"]);
			const messages = manager.drainErrors().map((entry) => entry.error.message);
			expect(messages).toHaveLength(1);
			expect(messages[0]).toContain("Invalid defaultTools entries (ignored)");
			expect(messages[0]).toContain("* patterns are only supported by --tools and --exclude-tools");
			expect(messages[0]).toContain("42 is not a tool name");
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".lingcode", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("getShellPath", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("should return an absolute shellPath unchanged", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/zsh" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe("/bin/zsh");
		});

		it("should expand ~ in shellPath", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellPath: "~/.local/bin/agent-shell-sandbox" }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(join(homedir(), ".local/bin/agent-shell-sandbox"));
		});

		it("should expand a bare ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(homedir());
		});
	});
});

describe("SettingsManager compaction token settings", () => {
	const testDir = join(process.cwd(), "test-settings-compaction-tmp");
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");

	beforeEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
		mkdirSync(agentDir, { recursive: true });
	});
	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	it("falls back to defaults when loaded token values are invalid, and records a settings error", () => {
		// 装载期消毒: 非法值被剥除并经 settings error 通道报告一次,getter 热路径永不 throw。
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				compaction: {
					reserveTokens: "16384",
					keepRecentTokens: 500,
					modelOverrides: { "anthropic/big": { reserveTokens: -1 }, "anthropic/bad": "nope" },
				},
			}),
		);
		const manager = SettingsManager.create(projectDir, agentDir);

		expect(manager.getCompactionSettings()).toMatchObject({
			enabled: true,
			reserveTokens: 16384,
			keepRecentTokens: 500,
		});
		expect(manager.drainErrors().some((error) => /Invalid compaction token settings/.test(error.error.message))).toBe(
			true,
		);
	});

	it("resolves per-model overrides ahead of ordinary settings without recording errors", () => {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				compaction: {
					reserveTokens: 16384,
					modelOverrides: { "anthropic/x": { reserveTokens: 65536, keepRecentTokens: 40000 } },
				},
			}),
		);
		const manager = SettingsManager.create(projectDir, agentDir);

		expect(manager.getCompactionSettings({ provider: "anthropic", id: "x" })).toMatchObject({
			enabled: true,
			reserveTokens: 65536,
			keepRecentTokens: 40000,
		});
		expect(manager.getCompactionSettings({ provider: "anthropic", id: "y" })).toMatchObject({
			enabled: true,
			reserveTokens: 16384,
			keepRecentTokens: 20000,
		});
		expect(manager.drainErrors()).toEqual([]);
	});

	// The 16384 default only fits a 16k-output model: on a 200K/32K model it delays
	// compaction to 91.8%, where the request clamp cuts the answer to ~12.3k (1k of
	// visible text with a 16k thinking budget). An unset reserve is derived from the
	// model; an explicitly configured one is used as written.
	describe("compaction token policy", () => {
		function createManager(): SettingsManager {
			return SettingsManager.create(projectDir, agentDir);
		}

		it("derives the reserve from the model when nothing is configured", () => {
			const settings = createManager().getCompactionSettings({
				provider: "anthropic",
				id: "sonnet",
				contextWindow: 200000,
				maxTokens: 32000,
			});

			expect(settings).toEqual({
				enabled: true,
				reserveTokens: 34048,
				keepRecentTokens: 20000,
				reserveTokensRequested: 16384,
				keepRecentTokensRequested: 20000,
				reserveSource: "default-derived",
				reserveClamped: false,
				keepRecentClamped: false,
				// min(16384, 0.8 * 34048 = 27238, 32000) + min(16384, 17024, 32000)
				summaryTokensUpperBound: 16384 + 16384,
				limitTokens: 200_000 - 34048,
			});
		});

		it("uses an explicitly configured reserve as written (no derivation, no floor)", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ compaction: { reserveTokens: 8192, keepRecentTokens: 20000 } }),
			);

			const settings = createManager().getCompactionSettings({
				provider: "anthropic",
				id: "sonnet",
				contextWindow: 200000,
				maxTokens: 32000,
			});

			expect(settings).toMatchObject({
				reserveTokens: 8192,
				reserveTokensRequested: 8192,
				reserveSource: "settings",
				reserveClamped: false,
			});
			// 0.8 * 8192 still bounds the summary for a small reserve.
			// Worst case for one compaction: 0.8 share + the split-turn prefix share.
			expect(settings.summaryTokensUpperBound).toBe(6553 + 4096);
		});

		it("lets a per-model override win over the derived value", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ compaction: { modelOverrides: { "anthropic/sonnet": { reserveTokens: 40960 } } } }),
			);

			const settings = createManager().getCompactionSettings({
				provider: "anthropic",
				id: "sonnet",
				contextWindow: 200000,
				maxTokens: 32000,
			});

			expect(settings).toMatchObject({
				reserveTokens: 40960,
				reserveTokensRequested: 40960,
				reserveSource: "model-override",
				reserveClamped: false,
			});
			// The raised reserve must not raise the summary output cap with it.
			expect(settings.summaryTokensUpperBound).toBe(16384 + 16384);
		});

		it("shrinks the retained tail when the threshold cannot hold it", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ compaction: { reserveTokens: 16384, keepRecentTokens: 20000 } }),
			);

			const settings = createManager().getCompactionSettings({
				provider: "local",
				id: "small",
				contextWindow: 32768,
				maxTokens: 4096,
			});

			// Reserve 16,384 = half the window, so it is kept as configured; threshold
			// 16,384, worst-case summary 4,096 + 4,096 = 8,192 (history + split-turn
			// prefix shares, both capped by the model), so the 20k tail is capped to
			// 8,192 to keep a compacted context under the threshold.
			expect(settings).toMatchObject({
				reserveTokens: 16384,
				reserveTokensRequested: 16384,
				reserveClamped: false,
				keepRecentTokens: 8192,
				keepRecentTokensRequested: 20000,
				keepRecentClamped: true,
			});
		});

		it("clamps a reserve above half the window and reports it", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 40960 } }));

			const settings = createManager().getCompactionSettings({
				provider: "local",
				id: "small",
				contextWindow: 32768,
				maxTokens: 4096,
			});

			expect(settings).toMatchObject({
				reserveTokens: 16384,
				reserveTokensRequested: 40960,
				reserveClamped: true,
			});
			expect(settings.keepRecentClamped).toBe(true);
		});

		it("keeps the static default when the model window is unknown", () => {
			const settings = createManager().getCompactionSettings({ provider: "anthropic", id: "sonnet" });

			expect(settings).toMatchObject({
				reserveTokens: 16384,
				keepRecentTokens: 20000,
				reserveSource: "default",
				reserveClamped: false,
			});
		});
	});
});
