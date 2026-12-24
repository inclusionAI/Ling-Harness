// 守卫 provisional 预览通道的 TUI 侧: message_discard 撤回预览气泡与本次预览创建的工具组件
// (历史回灌的 dangling 组件不删); accept 的提交回放(近空 start + delta 重放)不重复渲染,
// 终渲染交给 message_end。
// handleEvent 是 private async —— 用 prototype 直取, 以最小 fake this 驱动对应分支。
import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

interface FakeComponent {
	render(width: number): string[];
	invalidate(): void;
}

interface FakeBubble extends FakeComponent {
	updateContent(message: unknown, streaming: boolean): void;
}

/** 工具行(真实 ToolExecutionComponent): 折叠标记由 markLatestToolRow 维护。 */
interface FakeToolRow extends FakeComponent {
	setIsLatest(isLatest: boolean): void;
}

interface FakeHost {
	chatContainer: Container;
	streamingComponent?: FakeBubble;
	streamingMessage?: unknown;
	streamingIsPreview: boolean;
	previewToolIds: Set<string>;
	pendingTools: Map<string, FakeComponent>;
	activeStatusIndicator?: { kind: string; dispose(): void };
	workingVisible: boolean;
	isInitialized: boolean;
	ui: { requestRender(): void };
	footer: { invalidate(): void };
	// 仅"新建气泡"分支需要(真实实现用 AssistantMessageComponent, 这里给最小可用替身)
	hideThinkingBlock?: boolean;
	hiddenThinkingLabel?: string;
	outputPad?: number;
	getMarkdownThemeWithSettings?(): unknown;
	getMarkdownTransformers?(): unknown[];
	showStatusIndicator(indicator: { dispose(): void }): void;
	showWorkingStatusIndicator(): void;
	clearStatusIndicator(): void;
	// 仅 tool_execution_start 兜底创建分支需要
	toolOutputExpanded?: boolean;
	settingsManager?: { getShowImages(): boolean; getImageWidthCells(): number };
	getRegisteredToolDefinition?(name: string): unknown;
	session?: { shellCwd: string };
	// 新工具行入列 → 降级上一条最新行(ToolRenderContext.isLatest)
	latestToolRow?: FakeToolRow;
	markLatestToolRow(component: FakeToolRow): void;
}

const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	this: FakeHost,
	event: unknown,
) => Promise<void>;

// 绑真实实现: fake host 只是缺方法的替身, 折叠记账按生产代码跑。
const markLatestToolRow = Reflect.get(InteractiveMode.prototype, "markLatestToolRow") as (
	this: FakeHost,
	component: FakeToolRow,
) => void;

function fakeComponent(): FakeComponent {
	return { render: () => [], invalidate: () => {} };
}

function fakeBubble(): FakeBubble {
	return { ...fakeComponent(), updateContent: vi.fn() };
}

function createHost(): { host: FakeHost; statusShown: unknown[] } {
	const statusShown: unknown[] = [];
	const host: FakeHost = {
		chatContainer: new Container(),
		isInitialized: true,
		streamingIsPreview: false,
		previewToolIds: new Set(),
		pendingTools: new Map(),
		workingVisible: true,
		ui: { requestRender: vi.fn() },
		footer: { invalidate: vi.fn() },
		showStatusIndicator: (indicator) => {
			// 测试里不留 spinner interval(真实实现由 clearStatusIndicator 负责 dispose)
			indicator.dispose();
			statusShown.push(indicator);
		},
		showWorkingStatusIndicator: vi.fn(),
		clearStatusIndicator: vi.fn(),
		markLatestToolRow,
	};
	return { host, statusShown };
}

describe("InteractiveMode message_discard (守卫撤回 provisional 预览)", () => {
	beforeAll(() => {
		// 状态指示器与 AssistantMessageComponent 都要主题
		initTheme("dark");
	});

	test("移除预览气泡与本次预览创建的工具组件, 保留历史回灌的 dangling 组件", async () => {
		const { host, statusShown } = createHost();
		const bubble = fakeBubble();
		const previewTool = fakeComponent();
		const historyTool = fakeComponent(); // 中途压缩后由 renderSessionItems 回灌进 pendingTools 的历史组件
		host.streamingComponent = bubble;
		host.streamingMessage = { role: "assistant" };
		host.streamingIsPreview = true;
		host.pendingTools.set("preview-tc", previewTool);
		host.pendingTools.set("history-tc", historyTool);
		host.previewToolIds.add("preview-tc");
		host.chatContainer.addChild(bubble);
		host.chatContainer.addChild(previewTool);
		host.chatContainer.addChild(historyTool);

		await handleEvent.call(host, { type: "message_discard", reason: "retry", attempt: 2 });

		expect(host.chatContainer.children).not.toContain(bubble);
		expect(host.chatContainer.children).not.toContain(previewTool);
		expect(host.chatContainer.children).toContain(historyTool);
		expect(host.pendingTools.has("preview-tc")).toBe(false);
		expect(host.pendingTools.has("history-tc")).toBe(true);
		expect(host.previewToolIds.size).toBe(0);
		expect(host.streamingComponent).toBeUndefined();
		expect(host.streamingMessage).toBeUndefined();
		expect(host.streamingIsPreview).toBe(false);
		expect(statusShown).toHaveLength(1);
	});

	test("预览在画面时, 提交回放的 message_start 只记状态不重建气泡", async () => {
		const { host } = createHost();
		const bubble = fakeBubble();
		host.streamingComponent = bubble;
		host.streamingIsPreview = true;
		host.chatContainer.addChild(bubble);
		const before = host.chatContainer.children.length;
		const committed = { role: "assistant", content: [] };

		await handleEvent.call(host, { type: "message_start", message: committed });

		expect(host.chatContainer.children.length).toBe(before);
		expect(host.streamingComponent).toBe(bubble);
		expect(host.streamingMessage).toBe(committed);
		expect(bubble.updateContent).not.toHaveBeenCalled();
		// 提交回放 stage 保持(其后的 delta 重放同样跳过)
		expect(host.streamingIsPreview).toBe(true);
	});

	test("预览在画面时, 提交回放的 delta 不重复渲染", async () => {
		const { host } = createHost();
		const bubble = fakeBubble();
		host.streamingComponent = bubble;
		host.streamingIsPreview = true;
		host.chatContainer.addChild(bubble);
		const committed = { role: "assistant", content: [{ type: "text", text: "done" }] };

		await handleEvent.call(host, {
			type: "message_update",
			message: committed,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done", partial: committed },
		});

		expect(bubble.updateContent).not.toHaveBeenCalled();
	});

	test("provisional 预览实时渲染(无气泡则新建, 有则原地更新)", async () => {
		const { host } = createHost();
		host.hideThinkingBlock = true;
		host.hiddenThinkingLabel = "thinking";
		host.outputPad = 0;
		host.getMarkdownThemeWithSettings = () => ({}) as never;
		host.getMarkdownTransformers = () => [];
		const preview = { role: "assistant", content: [] };

		await handleEvent.call(host, { type: "message_start", message: preview, provisional: true });

		expect(host.streamingIsPreview).toBe(true);
		expect(host.streamingComponent).toBeDefined();
		expect(host.chatContainer.children).toHaveLength(1);
	});

	test("tool_execution_start 兜底创建的组件直接置 argsComplete(守卫重建 toolCall 无 update)", async () => {
		const { host } = createHost();
		host.toolOutputExpanded = false;
		host.settingsManager = { getShowImages: () => false, getImageWidthCells: () => 8 };
		host.getRegisteredToolDefinition = () => undefined;
		host.session = { shellCwd: process.cwd() };

		await handleEvent.call(host, {
			type: "tool_execution_start",
			toolCallId: "rebuilt-tc",
			toolName: "Edit",
			args: { file_path: "a.ts" },
		});

		const component = host.pendingTools.get("rebuilt-tc") as unknown as
			| { argsComplete?: boolean; executionStarted?: boolean }
			| undefined;
		expect(component?.argsComplete).toBe(true);
		expect(component?.executionStarted).toBe(true);
		// 兜底创建的行同样登记为最新行(折叠功能的宿主接线)
		expect(host.latestToolRow).toBe(component);
	});

	test("discard 后重采的首个 message_start 恢复正常(新建气泡)", async () => {
		const { host } = createHost();
		await handleEvent.call(host, { type: "message_discard", reason: "retry", attempt: 1 });
		host.hideThinkingBlock = true;
		host.hiddenThinkingLabel = "thinking";
		host.outputPad = 0;
		host.getMarkdownThemeWithSettings = () => ({}) as never;
		host.getMarkdownTransformers = () => [];
		const committed = { role: "assistant", content: [] };

		await handleEvent.call(host, { type: "message_start", message: committed });

		expect(host.chatContainer.children).toHaveLength(1);
		expect(host.streamingComponent).toBeDefined();
		expect(host.streamingMessage).toBe(committed);
	});
});
