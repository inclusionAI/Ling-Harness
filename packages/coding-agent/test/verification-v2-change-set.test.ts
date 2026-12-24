// verification-v2 材料层单测:base ref 与改动集(committed / uncommitted / untracked 通吃)。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	collectChangeSet,
	headSha,
	isGitRepo,
	packDigest,
	resolveBaseRef,
} from "../extensions/lingcode/verification-v2/change-set.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).toString();
}

describe("base ref 与改动集", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-"));
		git(cwd, ["init", "-q"]);
		git(cwd, ["config", "user.email", "t@t"]);
		git(cwd, ["config", "user.name", "t"]);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "base"]);
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("非 git 目录 → 报错(不猜)", () => {
		const plain = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-plain-"));
		expect(isGitRepo(plain)).toBe(false);
		expect(resolveBaseRef(plain).error).toBeTruthy();
		fs.rmSync(plain, { recursive: true, force: true });
	});

	it("commit 之后仍拿得到改动(git diff <base> 语义)", () => {
		const base = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "change"]);
		const changeSet = collectChangeSet(cwd, base);
		expect(changeSet.files).toContain("a.ts");
		expect(changeSet.diffStat).toContain("a.ts");
	});

	it("未 commit 的改动同样在改动集里", () => {
		const base = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 3;\n");
		const changeSet = collectChangeSet(cwd, base);
		expect(changeSet.files).toContain("a.ts");
	});

	it("untracked 新文件进 files(diff 不含它,必须单独补)", () => {
		const base = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "new.ts"), "export const n = 1;\n");
		expect(collectChangeSet(cwd, base).files).toContain("new.ts");
	});

	it("无改动 → files 为空(gate 与工具都据此跳过)", () => {
		const base = headSha(cwd) ?? "";
		expect(collectChangeSet(cwd, base).files).toEqual([]);
	});

	it("session 锚点优先于 merge-base;显式入参优先于锚点", () => {
		const first = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 4;\n");
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "second"]);
		const bySession = resolveBaseRef(cwd, { sessionAnchor: first });
		expect(bySession.baseRef).toBe(first);
		expect(bySession.source).toBe("session");
		const explicit = resolveBaseRef(cwd, { explicit: first, sessionAnchor: "HEAD" });
		expect(explicit.source).toBe("explicit");
		expect(explicit.baseRef).toBe(first);
	});

	it("无 upstream 且无锚点 → 报错,不退化成 HEAD(否则已提交改动从审查里消失)", () => {
		const head = headSha(cwd) ?? "";
		const resolution = resolveBaseRef(cwd);
		expect(resolution.baseRef).toBeUndefined();
		expect(resolution.error).toBeTruthy();
		expect(resolution.baseRef).not.toBe(head);
	});

	it("有 upstream → 用 merge-base(而不是 HEAD)", () => {
		const first = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "b.ts"), "export const b = 1;\n");
		git(cwd, ["add", "b.ts"]);
		git(cwd, ["commit", "-qm", "second"]);
		const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
		git(cwd, ["config", "remote.origin.url", "."]);
		git(cwd, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
		git(cwd, ["update-ref", `refs/remotes/origin/${branch}`, first]);
		git(cwd, ["config", `branch.${branch}.remote`, "origin"]);
		git(cwd, ["config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
		const resolution = resolveBaseRef(cwd);
		expect(resolution.baseRef).toBe(first);
		expect(resolution.source).toBe("merge-base");
	});

	it("digest 对请求原文与改动集敏感", () => {
		const base = headSha(cwd) ?? "";
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 5;\n");
		const changeSet = collectChangeSet(cwd, base);
		expect(packDigest("task A", changeSet)).not.toBe(packDigest("task B", changeSet));
	});
});
