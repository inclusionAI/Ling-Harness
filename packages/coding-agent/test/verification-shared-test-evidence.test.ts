// Shared test-evidence contract used by verification-v2.
// These cases cover common test-runner command forms and lock two invariants:
// 1. runner words must be the base verb of an executed shell segment;
// 2. text failure counts must not mistake unittest total counts for failures.
import { describe, expect, it } from "vitest";
import {
	isTestRunnerCommand,
	resolveTestRunner,
	testFailureCount,
} from "../extensions/lingcode/shared/test-evidence.ts";

describe("isTestRunnerCommand", () => {
	it("accepts runner commands, including piped and prefixed forms", () => {
		for (const command of [
			"pytest",
			'python -m pytest tests/unit/test_parser.py -x -q -k "fast or simple" 2>&1 | tail -15',
			"python3 -m unittest discover tests 2>&1 | tail -3",
			"python -m unittest tests.unit.test_core -v 2>&1 | tail -10",
			"cd /workspace/project && go test ./...",
			"go test . -run 'TestParser/parse_input' -v . 2>&1 | tail -3",
			"timeout 300 npx vitest run 2>&1 | tail -3",
			"cd /workspace/project && timeout 300 npx vitest run 2>&1 | tail -3",
			"timeout 400 python -m pytest tests/test_worker.py -q 2>&1 | tail -1",
			"cd /tmp/base-check && go test ./pkg/ -run 'TestEnv|TestCommand' -count=1",
			"(python -m unittest tests.unit.test_core -v 2>&1 | tail -8 &); sleep 1",
			"pnpm test",
			"npm test",
			"npm run test",
			"yarn test",
			"mocha spec/",
			"bun test",
			"cargo test",
			"mvn test",
			"gradle test",
			"node --test",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("rejects runner words used as arguments, package names, assignments, or non-runners", () => {
		for (const command of [
			'pip list 2>/dev/null | grep -i -E "pytest|unittest|runner"',
			"pip install pytest",
			"npm install vitest",
			'git ls-remote https://example.com/repo HEAD 2>&1 | head -3; python3 --version; pip list 2>/dev/null | grep -i -E "pytest|unittest|runner"',
			'grep -rn "pytest" tests/',
			"cat test_result.txt",
			"python --version",
			"python3 --version",
			"eslint foo.ts",
			'echo "using pytest today"',
			"APP_MODULE_PATH=/tmp/e2e/mods /tmp/app-bin --module-debug hit.app 2>&1 >/dev/null",
			"pytest=$(which pytest)",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
	});

	it("accepts v7 runner forms, including env unwrapping and package/workspace suites", () => {
		for (const command of [
			"env -u HTTP_PROXY -u HTTPS_PROXY python -m pytest tests/ -q",
			"env -u A -u B KEY=value python -m pytest tests/",
			"env -i python -m pytest tests/",
			"BABEL_ENV=test npx jest",
			"deno test command/",
			"timeout 120 deno test --allow-read command/",
			"npx ava",
			"timeout 60 npx ava",
			"pnpm -F core test run",
			"timeout 180 pnpm -F core test run",
			"python -m unittest tests.unit.test_math -v",
			"timeout 300 python -m unittest tests.unit.test_math -v",
			"rustc --test tests/tests.rs -o /tmp/tests",
			"timeout 30 rustc --test tests/tests.rs -o /tmp/tests",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("parses env prefixes without losing quoted assignment values", () => {
		for (const command of [
			'env FOO="bar baz" python -m pytest tests/ -q',
			"env FOO='bar baz' python -m pytest tests/ -q",
			'env -iu HTTP_PROXY FOO="bar baz" python -m pytest tests/ -q',
			"env -u=A python -m pytest tests/ -q",
			"env --ignore-environment python -m pytest tests/ -q",
			'env --unset=FOO BAR="a b" python -m pytest tests/ -q',
			'env -S "A=1 B=2" python -m pytest tests/ -q',
			"env -- python -m pytest tests/ -q",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
		for (const command of ["env --help vitest run", "env --unknown-option vitest run"]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
	});

	it("accepts canonical and workspace pnpm forms", () => {
		for (const command of [
			"pnpm -r test",
			"pnpm -r run test",
			"pnpm --filter core test",
			"pnpm --filter=core test",
			"pnpm --filter core run test",
			"pnpm -F core exec vitest run",
			"pnpm -F core ava",
			"yarn ava",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("accepts shell-reserved command boundaries and command substitutions", () => {
		for (const command of [
			"for i in 1 2 3; do go test ./... 2>&1 | tail -1; done",
			'if [ -n "$CI" ]; then python -m pytest tests/ -q; fi',
			"if false; then :; else npx jest 2>&1 | tail -1; fi",
			"out=$(python -m pytest 2>&1 | tail -1)",
			'echo "coverage: $(go test ./... 2>&1)"',
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("accepts runuser and nested shell wrappers", () => {
		for (const command of [
			"runuser -u nobody -- go test -count=1 ./pkg/example/",
			"runuser -u nobody -- env GOCACHE=/tmp/gocache go test -count=1 ./pkg/example/",
			"runuser -u nobody -- bash -c 'cd /workspace/project && env GOCACHE=/tmp/cache go test ./pkg/example/'",
			'runuser -u nobody -- bash -c "cd /workspace/project && env GOCACHE=$(go env GOCACHE) go test ./pkg/example/"',
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("recognizes python -m unittest and grouped uv run", () => {
		expect(isTestRunnerCommand("python -m unittest discover tests 2>&1 | tail -20")).toBe(true);
		expect(isTestRunnerCommand("python -m jobrunner --list 2>/dev/null")).toBe(false);
		expect(
			isTestRunnerCommand(
				"cd /workspace/project && uv sync --group test 2>&1 | tail -2 && uv run --group test pytest tests/unit/test_math.py -x -q",
			),
		).toBe(true);
	});

	it("rejects pnpm test scripts and keeps explicit AVA file runs targeted", () => {
		for (const command of [
			"pnpm test:*",
			"pnpm test:unit",
			"pnpm -F core test:*",
			"pnpm -F core test:unit",
			"pnpm run test:unit",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
		expect(resolveTestRunner("npx ava")).toEqual({
			isRunner: true,
			runner: "ava",
			scope: "full-suite",
		});
		expect(resolveTestRunner("npx ava test/grid.tsx")).toEqual({
			isRunner: true,
			runner: "ava",
			scope: "targeted-test",
		});
		expect(resolveTestRunner('FORCE_COLOR=true npx ava "test/grid.tsx"')).toEqual({
			isRunner: true,
			runner: "ava",
			scope: "targeted-test",
		});
	});

	it("resolves v7 runner scopes without losing targeted detection", () => {
		expect(resolveTestRunner("env -u A python -m pytest tests/")).toEqual({
			isRunner: true,
			runner: "python -m pytest",
			scope: "full-suite",
		});
		expect(resolveTestRunner("pnpm -F core test run")).toEqual({
			isRunner: true,
			runner: "pnpm -F core test run",
			scope: "package-suite",
		});
		expect(resolveTestRunner("rustc --test tests/tests.rs")).toEqual({
			isRunner: true,
			runner: "rustc --test",
			scope: "test-like-build",
		});
		expect(resolveTestRunner("deno test command/foo_test.ts")).toEqual({
			isRunner: true,
			runner: "deno test",
			scope: "targeted-test",
		});
	});

	it("classifies delayed and path-invoked rustc test builds correctly", () => {
		expect(resolveTestRunner("rustc tests/lib.rs --test --edition=2021")).toEqual({
			isRunner: true,
			runner: "rustc",
			scope: "test-like-build",
		});
		expect(resolveTestRunner("/usr/bin/rustc --test tests/lib.rs")).toEqual({
			isRunner: true,
			runner: "rustc --test",
			scope: "test-like-build",
		});
	});

	it("accepts path-invoked interpreters, exec wrappers, and runner entry scripts", () => {
		for (const command of [
			"/usr/bin/python3 -m pytest tests/ -q 2>&1 | tail -5",
			"cd /workspace/project && /usr/bin/python3 -m pytest tests/ -q 2>&1 | tail -5",
			"cd /workspace/project && /usr/bin/python3 -m pytest tests/unit/test_feature.py -x -q",
			"pnpm exec vitest run tests/aspect.test.ts 2>&1 | tail -30",
			"poetry run pytest tests/ -q 2>&1 | tail -3",
			"timeout 120 node /workspace/project/node_modules/vitest/vitest.mjs run --config test/unit/vitest.config.ts 2>&1 | tail -20",
			"./node_modules/.bin/vitest run src/methods/recursive/recursive.test.ts 2>&1 | tail -5",
			"cd /tmp/witness && /workspace/project/node_modules/.bin/vitest run --root /tmp/witness",
			"python3.11 -m pytest tests/ -q",
			"cd /tmp/probes && timeout 120 npx --prefix /workspace/project/packages/core vitest run --config /tmp/probes/vitest.config.ts 2>&1 | tail -20",
			"cd /workspace/project && pnpm mocha --config test/mocha.package.jsonc 2>&1 | tail -5",
			"go test . ./cmd/... 2>&1 | tail -5; echo ===; cat > /tmp/edge.yaml <<'EOF'\non: push\nEOF",
			"cat > cfg <<EOF\nx=1\nEOF\ngo test ./...",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("rejects packaged non-runner tools behind exec wrappers", () => {
		for (const command of [
			"npx --yes eslint src",
			"npx tsc --noEmit",
			"pnpm exec eslint packages/core/src",
			"npx --help vitest",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
	});

	it("rejects npx help/version in BOTH positions (`npx --help vitest` and `npx vitest --help`)", () => {
		// `npx <pkg> --help` 之前在 stripJsRuntimeWrapper 的 flag loop 里被 break
		// (包名不是 flag), help/version 只打印帮助不执行目标包, 应判非 runner。
		// 只覆盖 help/version 紧跟包名的形式(包名后首位 token 即是 flag);
		// `npx vitest run --help` 里 --help 是子命令的实参, 不在此短路范围。
		for (const command of [
			"npx vitest --help",
			"npx vitest -h",
			"npx vitest --version",
			"npx vitest -v",
			"npx --help vitest",
			"npx -h vitest",
			"npx --version vitest",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
		// 对照: 正常运行的 runner 仍应被识别
		for (const command of [
			"npx vitest run",
			"npx --prefix /workspace/project vitest run",
			"npx --yes vitest run",
			"npx vitest run a.test.ts",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(true);
		}
	});

	it("still rejects look-alikes after path normalization", () => {
		for (const command of [
			'pip list 2>/dev/null | grep -i -E "pytest|unittest|runner"',
			"cat > /tmp/probes/probe0.test.ts <<'EOF'\nimport { } from 'vitest';\nEOF",
			"cat > /tmp/probe <<'EOF'\npytest\nEOF",
			"cat > f <<EOF\npytest\nEOF",
			"cat > probe.py <<'PY'\nimport pytest\nPY",
			"cat > f <<'X'\na | b\nvitest run x.test.ts\njest --version\nX",
			'xargs -I{} echo {} <<< "pytest"',
			"node /tmp/custom_check.mjs",
			"pytest=$(which pytest)",
			"npm install vitest",
			"cat > fixture <<'EOF'\ndeno test command/foo_test.ts\npnpm -F core test\nEOF",
			"cat <<EOF\nrustc tests/lib.rs --test\n",
		]) {
			expect(isTestRunnerCommand(command), command).toBe(false);
		}
	});
});

describe("testFailureCount", () => {
	it("parses v7 runner summaries (Deno/AVA/Numba style)", () => {
		expect(testFailureCount("ok | passed: 10; failed: 2 |")).toBe(2);
		expect(testFailureCount("  2 fail\n  10 pass")).toBe(2);
		expect(testFailureCount("1 test failed, 10 passed")).toBe(1);
		expect(testFailureCount("Ran 141 tests\nOK (skipped=4)")).toBe(0);
		expect(testFailureCount("test result: ok. 137 passed; 0 failed")).toBe(0);
		// Mixed summary forms: take the largest count, not the first match.
		expect(testFailureCount("1 failed, 2 failing, 3 tests failed")).toBe(3);
		expect(testFailureCount("3 failing, 1 failed")).toBe(3);
	});

	it("parses common failure summaries", () => {
		expect(testFailureCount("FAILED (failures=1, errors=1, skipped=4)")).toBe(1);
		expect(testFailureCount("FAILED (errors=6)")).toBe(6);
		expect(testFailureCount("Tests 3 failed | 12 passed")).toBe(3);
		expect(testFailureCount("--- FAIL: TestA\n--- FAIL: TestB")).toBe(2);
		expect(testFailureCount("Ran 119 tests in 207.088s\n\nFAILED (failures=1, errors=1, skipped=4)")).toBe(1);
	});
});
