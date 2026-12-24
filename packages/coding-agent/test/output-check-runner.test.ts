/**
 * LingCode: 测 ExtensionRunner.emitOutputCheck 的 OR 语义
 * (收集所有 output_check handler 的 {retry}, 任一 retry:true → 返回 {retry:true})。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { discoverAndLoadExtensions } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createModelRegistry } from "./model-runtime-test-utils.ts";

async function makeRunner(tempDir: string, extCode: string) {
	const extensionsDir = path.join(tempDir, "extensions");
	fs.mkdirSync(extensionsDir, { recursive: true });
	fs.writeFileSync(path.join(extensionsDir, "oc.ts"), extCode);
	const sessionManager = SessionManager.inMemory();
	const authStorage = AuthStorage.create(path.join(tempDir, "auth.json"));
	const modelRegistry = await createModelRegistry(authStorage);
	const result = await discoverAndLoadExtensions([], tempDir, tempDir);
	return new ExtensionRunner(result.extensions, result.runtime, tempDir, sessionManager, modelRegistry);
}

function msg(text: string): any {
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
}

describe("ExtensionRunner.emitOutputCheck (OR 语义)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-oc-test-"));
	});
	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("handler 返回 {retry:true} → emitOutputCheck 返回 {retry:true}", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("RETRY")) return { retry: true };
				});
			}
		`,
		);
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("please RETRY"), messageLength: 0 });
		expect(r).toEqual({ retry: true });
	});

	it("handler 不返回 → emitOutputCheck 返回 undefined", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("RETRY")) return { retry: true };
				});
			}
		`,
		);
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("normal text"), messageLength: 0 });
		expect(r).toBeUndefined();
	});

	it("无 output_check handler → 返回 undefined (gate 不装钩子)", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("message_end", () => {});
			}
		`,
		);
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("whatever"), messageLength: 0 });
		expect(r).toBeUndefined();
		expect(runner.hasHandlers("output_check")).toBe(false);
	});

	it("多 handler OR: 任一 retry:true → {retry:true}", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("A")) return { retry: true };
				});
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("B")) return { retry: true };
				});
			}
		`,
		);
		expect(
			await runner.emitOutputCheck({ type: "output_check", message: msg("hit B only"), messageLength: 0 }),
		).toEqual({ retry: true });
		expect(
			await runner.emitOutputCheck({ type: "output_check", message: msg("hit A only"), messageLength: 0 }),
		).toEqual({ retry: true });
		expect(
			await runner.emitOutputCheck({ type: "output_check", message: msg("neither"), messageLength: 0 }),
		).toBeUndefined();
	});

	it("handler 抛错不中断,上报 emitError,不影响其他 handler", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", () => { throw new Error("boom"); });
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("OK")) return { retry: true };
				});
			}
		`,
		);
		const errs: any[] = [];
		runner.onError((e) => errs.push(e));
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("OK"), messageLength: 0 });
		expect(r).toEqual({ retry: true }); // 第二个 handler 仍执行
		expect(errs.some((e) => e.event === "output_check")).toBe(true);
	});

	it("handler 返回 thinkingOff → emitOutputCheck 透传(主会话兜底轮依赖该字段, 白名单不得丢)", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("LENGTH")) {
						return { retry: true, retryHint: "reasoning disabled", thinkingOff: true };
					}
				});
			}
		`,
		);
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("hit LENGTH"), messageLength: 0 });
		expect(r).toEqual({ retry: true, retryHint: "reasoning disabled", thinkingOff: true });
	});

	it("handler 未返回 thinkingOff → 结果不带该字段(guided 轮与兜底轮可区分)", async () => {
		const runner = await makeRunner(
			tempDir,
			`
			export default function(pi) {
				pi.on("output_check", (e) => {
					if (e.message.content[0].text.includes("GUIDED")) {
						return { retry: true, retryHint: "re-issue" };
					}
				});
			}
		`,
		);
		const r = await runner.emitOutputCheck({ type: "output_check", message: msg("GUIDED"), messageLength: 0 });
		expect(r).toEqual({ retry: true, retryHint: "re-issue" });
		expect(r?.thinkingOff).toBeUndefined();
	});
});
