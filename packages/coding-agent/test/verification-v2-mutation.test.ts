// mutation 快照单测:路径锚仓根(子目录 cwd 不丢子树外改动)、产物噪声名单、引号路径解码。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureMutationSnapshot, detectMutation } from "../extensions/lingcode/verification-v2/mutation.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).toString();
}

describe("mutation 快照", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-mutation-"));
		git(cwd, ["init", "-q"]);
		git(cwd, ["config", "user.email", "t@t"]);
		git(cwd, ["config", "user.name", "t"]);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
		git(cwd, ["add", "-A"]);
		git(cwd, ["commit", "-qm", "base"]);
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("非 git 目录 → 返回 manifest 快照(旧 skip 契约已由 no-git 降级取代);无改动不判 mutation", () => {
		// snapshot 分支的新增/噪声用例见 verification-v2-snapshot.test.ts;此处保留非 git 冒烟。
		const plain = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-mutation-plain-"));
		try {
			const pre = captureMutationSnapshot(plain);
			expect(pre?.mode).toBe("snapshot");
			expect(detectMutation(pre).mutated).toBe(false);
			expect(detectMutation(undefined).mutated).toBe(false);
		} finally {
			fs.rmSync(plain, { recursive: true, force: true });
		}
	});

	it("子目录 cwd 下,仓根新增 untracked 也检出(路径锚仓根)", () => {
		const sub = path.join(cwd, "sub");
		fs.mkdirSync(sub);
		fs.writeFileSync(path.join(sub, "keep.txt"), "tracked");
		git(cwd, ["add", "-A"]);
		git(cwd, ["commit", "-qm", "sub"]);
		const pre = captureMutationSnapshot(sub);
		expect(pre).toBeDefined();
		fs.writeFileSync(path.join(cwd, "root-new.txt"), "reviewer wrote this\n");
		const result = detectMutation(pre);
		expect(result.mutated).toBe(true);
		expect(result.addedUntracked).toContain("root-new.txt");
	});

	it("tracked 文件被改 / HEAD 被挪动都算 mutation", () => {
		const pre = captureMutationSnapshot(cwd);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		expect(detectMutation(pre).changedTracked).toContain("a.ts");

		const pre2 = captureMutationSnapshot(cwd);
		git(cwd, ["add", "-A"]);
		git(cwd, ["commit", "-qm", "cheat"]);
		const result = detectMutation(pre2);
		expect(result.headChanged).toBe(true);
		expect(result.mutated).toBe(true);
	});

	it("产物噪声:仓根 dist/ 与任意层 node_modules/coverage 不误判", () => {
		fs.mkdirSync(path.join(cwd, "packages/foo"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "packages/foo/keep.txt"), "tracked");
		git(cwd, ["add", "-A"]);
		git(cwd, ["commit", "-qm", "pkg"]);
		const pre = captureMutationSnapshot(cwd);
		for (const rel of [
			"dist/out.js",
			"packages/foo/node_modules/x.js",
			"packages/foo/coverage/lcov.info",
			".DS_Store",
			"npm-debug.log",
			"editor.txt.swp",
		]) {
			const abs = path.join(cwd, rel);
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			fs.writeFileSync(abs, "artifact");
		}
		expect(detectMutation(pre).mutated).toBe(false);
	});

	it("嵌套 dist/build 仍算 mutation(只在仓根当噪声)", () => {
		fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "src/keep.txt"), "tracked");
		git(cwd, ["add", "-A"]);
		git(cwd, ["commit", "-qm", "src"]);
		const pre = captureMutationSnapshot(cwd);
		fs.mkdirSync(path.join(cwd, "src/build"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "src/build/steps.ts"), "cheated");
		expect(detectMutation(pre).mutated).toBe(true);
	});

	it("引号路径解码后再比对(非 ASCII/空格)", () => {
		const pre = captureMutationSnapshot(cwd);
		fs.writeFileSync(path.join(cwd, "wéird name.txt"), "x\n");
		const result = detectMutation(pre);
		expect(result.mutated).toBe(true);
		expect(result.addedUntracked).toContain("wéird name.txt");
	});

	it("会话导出 html 不误判,人写的 html 交付物照样算", () => {
		const pre = captureMutationSnapshot(cwd);
		fs.writeFileSync(path.join(cwd, "lingcode-session-2026-09-07T10-00-00-000Z_d97339c6.html"), "<html>");
		expect(detectMutation(pre).mutated).toBe(false);

		const pre2 = captureMutationSnapshot(cwd);
		fs.writeFileSync(path.join(cwd, "login-session-view.html"), "<html>");
		expect(detectMutation(pre2).addedUntracked).toContain("login-session-view.html");
	});

	it("pre 存在的 untracked 被删 → removedUntracked", () => {
		fs.writeFileSync(path.join(cwd, "wip.txt"), "main agent WIP\n");
		const pre = captureMutationSnapshot(cwd);
		fs.rmSync(path.join(cwd, "wip.txt"));
		const result = detectMutation(pre);
		expect(result.mutated).toBe(true);
		expect(result.removedUntracked).toContain("wip.txt");
	});
});
