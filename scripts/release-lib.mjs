// release-lib —— 发布链路的共享实现(releasePackages 与通用构建/打包 helper)。
//
// 为什么要抽模块:codemode 冒烟块曾 verbatim 粘贴进多个发布入口(含 packages 清单、
// run()/currentBinaryPlatform() 等双胞胎实现),单侧改动必然漂移 —— 曾被迫做两遍同步编辑。
// 规则:新入口零粘贴;各入口的 --out / --skip-* 参数面与归档命名策略留在入口内。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export const releasePackages = [
	{ directory: "packages/telemetry", name: "@earendil-works/pi-telemetry" },
	{ directory: "packages/ai", name: "@earendil-works/pi-ai" },
	{ directory: "packages/tui", name: "@earendil-works/pi-tui" },
	{ directory: "packages/agent", name: "@earendil-works/pi-agent-core" },
	{ directory: "packages/codemode", name: "@earendil-works/pi-codemode" },
	{ directory: "packages/session-backends/sqlite-node", name: "@earendil-works/pi-session-backend-sqlite-node" },
	{ directory: "packages/coding-agent", name: "@inclusionAI/lingcode" },
];

/** spawnSync 封装(capture=捕获 stdout;env=注入环境)。失败抛出带命令行的错误。 */
export function run(command, args, options = {}) {
	console.log(`$ ${[command, ...args].join(" ")}`);
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		encoding: "utf8",
		env: options.env ? { ...process.env, ...options.env } : undefined,
		shell: process.platform === "win32",
		stdio: options.capture ? ["inherit", "pipe", "inherit"] : "inherit",
	});

	if (result.status !== 0) {
		throw new Error(`Command failed: ${[command, ...args].join(" ")}`);
	}

	return result.stdout ?? "";
}

export function readPackageJson(directory) {
	return JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
}

/** sha256 of a file, single shared implementation for the release scripts. */
export function sha256File(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function commandExists(command) {
	return spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
}

export function isInsidePath(child, parent) {
	const relativePath = relative(parent, child);
	return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

export function prepareOutputDirectory(options, repoRoot, tempPrefix = "lingcode-local-release-") {
	if (!options.outDir) {
		return mkdtempSync(join(tmpdir(), tempPrefix));
	}

	const outDir = resolve(options.outDir);

	if (isInsidePath(outDir, repoRoot)) {
		throw new Error(`Output directory must be outside the repository: ${outDir}`);
	}

	if (existsSync(outDir)) {
		if (!options.force) {
			throw new Error(`Output directory already exists. Use --force to replace: ${outDir}`);
		}
		rmSync(outDir, { force: true, recursive: true });
	}

	mkdirSync(outDir, { recursive: true });
	return outDir;
}

export function fileSpecifier(fromDirectory, file) {
	const relativePath = relative(fromDirectory, file).replaceAll("\\", "/");
	return `file:${relativePath.startsWith(".") ? relativePath : `./${relativePath}`}`;
}

export function currentBinaryPlatform() {
	if (process.platform === "win32") return process.arch === "arm64" ? "windows-arm64" : "windows-x64";
	if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
	if (process.platform === "linux") return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
	throw new Error(`Unsupported binary platform: ${process.platform} ${process.arch}`);
}

export function createLingcodeShim(installDirectory) {
	const binDirectory = join(installDirectory, "node_modules", ".bin");
	if (process.platform === "win32") {
		if (existsSync(join(binDirectory, "lingcode.cmd"))) {
			writeFileSync(join(installDirectory, "lingcode.cmd"), '@ECHO off\r\n"%~dp0node_modules\\.bin\\lingcode.cmd" %*\r\n');
			writeFileSync(join(installDirectory, "lingcode.ps1"), '& "$PSScriptRoot/node_modules/.bin/lingcode.ps1" @args\n');
			return;
		}
		writeFileSync(join(installDirectory, "lingcode.cmd"), '@ECHO off\r\n"%~dp0node_modules\\.bin\\lingcode.exe" %*\r\n');
		writeFileSync(join(installDirectory, "lingcode.ps1"), '& "$PSScriptRoot/node_modules/.bin/lingcode.exe" @args\n');
		return;
	}
	symlinkSync(join("node_modules", ".bin", "lingcode"), join(installDirectory, "lingcode"));
}

export function packPackage(pkg, tarballDirectory) {
	const packageJson = readPackageJson(pkg.directory);
	if (packageJson.name !== pkg.name) {
		throw new Error(`${pkg.directory}/package.json has name ${packageJson.name}, expected ${pkg.name}`);
	}

	const output = run("npm", ["pack", "--json", "--pack-destination", tarballDirectory], {
		capture: true,
		cwd: pkg.directory,
	});
	// npm <11.6 returns an array; newer npm returns an object keyed by package name.
	const parsed = JSON.parse(output);
	const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
	return join(tarballDirectory, packed.filename);
}

/**
 * codemode 二进制冒烟的单一实现:守住 Bun 嵌入入口 —— build-binaries.sh 漏传
 * worker 入口时 bun build 照常成功, 二进制要到 codemode 工具运行时才炸(曾发生过的一次漏传回归)。
 *
 * 平台匹配本机 → 运行 scripts/smoke-test-codemode-binary.mjs(贯穿式:spawn 二进制 + 假
 * provider, 等 worker 输出 marker)。交叉编译目标本机无法执行 → 冒烟在此**缺位是事实**:
 * 静态 grep 嵌入字符串挡不住"编译目标配置错"(此前出现过此类配置错),做出来只会是假绿里
 * 的宽心 —— 所以如实响亮警告(多行块 + 结尾汇总再警示由调用方用返回值做),显式
 * --skip-smoke-test 才压成一行。返回 {ran, skipped}:ran=真跑过;skipped=显式跳过;
 * 两者皆非 = 缺位(警告已打, 结尾汇总需再警示)。
 */
export function runCodemodeSmoke(binaryPlatform, binaryDirectory, repoRoot, options = {}) {
	const binaryName = binaryPlatform.startsWith("windows-") ? "lingcode.exe" : "lingcode";
	const binaryPath = join(binaryDirectory, binaryName);
	if (binaryPlatform === currentBinaryPlatform()) {
		run("node", ["scripts/smoke-test-codemode-binary.mjs", binaryPath], { cwd: repoRoot });
		return { ran: true, skipped: false };
	}
	if (options.skipSmokeTest) {
		console.log(`▶ 跳过 codemode 二进制冒烟(--skip-smoke-test:交叉编译 ${binaryPlatform},本机 ${currentBinaryPlatform()} 无法运行)`);
		return { ran: false, skipped: true };
	}
	console.log("⚠  codemode 二进制冒烟在本机缺位(交叉编译,无法运行目标二进制):");
	console.log(`     目标 ${binaryPlatform} / 本机 ${currentBinaryPlatform()}。`);
	console.log("     冒烟守的是 Bun 嵌入入口(bun build 绿 ≠ worker 在):该类漏传回归此刻不被覆盖,");
	console.log("     平台匹配的 home 或 CI 上跑 scripts/smoke-test-codemode-binary.mjs 才算覆盖;");
	console.log("     确认接受再传 --skip-smoke-test 显式跳过。");
	return { ran: false, skipped: false };
}
