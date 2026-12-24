import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { registerSessionTempFile } from "../src/core/temp-files.ts";

/**
 * Spilled tool output is owned per session, and the runtime is the only thing
 * that knows which sessions have been retired. These tests pin the wiring: a
 * session replaced by /new must still have its files released when the runtime
 * quits, otherwise the leak the ledger exists to close simply moves to every
 * conversation the user walked away from.
 */
describe("AgentSessionRuntime temp-file lifecycle", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	/** Minimal runtime host: no extensions needed, the ledger is the subject. */
	async function createRuntimeHost(options: { persisted?: boolean } = {}) {
		const persisted = options.persisted ?? true;
		const tempDir = join(tmpdir(), `pi-runtime-tempfiles-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider();
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const runtimeOptions = {
			agentDir: tempDir,
			modelRuntime,
			model,
			resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true },
		};
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({ ...runtimeOptions, cwd });
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtimeHost = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: persisted
				? SessionManager.create(tempDir, join(tempDir, "sessions"))
				: SessionManager.inMemory(tempDir),
		});
		await runtimeHost.session.bindExtensions({});

		let disposed = false;
		cleanups.push(async () => {
			if (!disposed) await runtimeHost.dispose();
			faux.unregister();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		});

		return {
			runtimeHost,
			/** A real file owned by the session that is current right now. */
			spillForCurrentSession: (name: string): string => {
				const path = join(tempDir, name);
				writeFileSync(path, "x");
				registerSessionTempFile(path, runtimeHost.session.sessionId);
				return path;
			},
			markDisposed: () => {
				disposed = true;
			},
		};
	}

	it("releases the current session's files at quit", async () => {
		const { runtimeHost, spillForCurrentSession, markDisposed } = await createRuntimeHost();
		const file = spillForCurrentSession("current.log");

		await runtimeHost.dispose();
		markDisposed();

		expect(existsSync(file)).toBe(false);
	});

	it("releases a session's files after /new replaces it", async () => {
		const { runtimeHost, spillForCurrentSession, markDisposed } = await createRuntimeHost();

		const firstFile = spillForCurrentSession("first.log");
		const firstSessionId = runtimeHost.session.sessionId;

		const result = await runtimeHost.newSession();
		expect(result.cancelled).toBe(false);
		await runtimeHost.session.bindExtensions({});
		expect(runtimeHost.session.sessionId).not.toBe(firstSessionId);

		const secondFile = spillForCurrentSession("second.log");

		// Nothing is released while the replacement may still read the paths.
		expect(existsSync(firstFile)).toBe(true);
		expect(existsSync(secondFile)).toBe(true);

		await runtimeHost.dispose();
		markDisposed();

		// Both the retired session and the last one are swept — this is the case
		// that a "current session only" sweep would fail.
		expect(existsSync(firstFile)).toBe(false);
		expect(existsSync(secondFile)).toBe(false);
	});

	it("releases every retired session after several replacements", async () => {
		const { runtimeHost, spillForCurrentSession, markDisposed } = await createRuntimeHost();

		const files = [spillForCurrentSession("a.log")];
		for (let round = 0; round < 3; round++) {
			const result = await runtimeHost.newSession();
			expect(result.cancelled).toBe(false);
			await runtimeHost.session.bindExtensions({});
			files.push(spillForCurrentSession(`${round}.log`));
		}

		await runtimeHost.dispose();
		markDisposed();

		for (const file of files) {
			expect(existsSync(file)).toBe(false);
		}
	});

	it("releases the replaced session's files after a non-persisted fork", async () => {
		// An in-memory fork is the one replacement that mutates the LIVE session's
		// SessionManager instead of building a new one: it rewrites `sessionId` in
		// place before teardown runs. Reading the id at teardown time therefore
		// answers with the fork's id, and the outgoing session's files are never
		// swept — every in-memory fork would leak one session's spill files.
		const { runtimeHost, spillForCurrentSession, markDisposed } = await createRuntimeHost({ persisted: false });

		await runtimeHost.session.prompt("hello");
		const entryId = runtimeHost.session.getUserMessagesForForking()[0].entryId;
		const spilled = spillForCurrentSession("before-fork.log");
		const beforeFork = runtimeHost.session.sessionId;

		const result = await runtimeHost.fork(entryId);
		expect(result.cancelled).toBe(false);
		await runtimeHost.session.bindExtensions({});
		expect(runtimeHost.session.sessionId).not.toBe(beforeFork);

		// Kept while the fork may still read it, released when the runtime quits.
		expect(existsSync(spilled)).toBe(true);
		await runtimeHost.dispose();
		markDisposed();

		expect(existsSync(spilled)).toBe(false);
	});
});
