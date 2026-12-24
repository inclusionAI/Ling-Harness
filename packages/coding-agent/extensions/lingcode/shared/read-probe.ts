/** Read 工具调用的路径归一(探针侧与内置 Read 同基准)。
 *
 * tool_result 事件里的 `input` 是模型原样给出的字符串:`@` 前缀、`file://` URL、Unicode
 * 空格(如 U+00A0/U+202F)、`~/` 展开都由内置 Read 的路径解析处理。扩展侧探针(bg-shell 的
 * outputReadAt、subagent 的 consumedAt)若自己用 `path.resolve` 手搓,这些写法会解析成不同
 * 路径 → 已读/已消费状态永远不置位,同一条通知每个注入点重投。收敛于此。
 */

import { resolveToCwd } from "@earendil-works/pi-coding-agent";

/** Resolve a Read call's `file_path` against the session shell cwd, like the built-in Read. */
export function resolveReadProbePath(filePath: string, cwd: string): string {
	return resolveToCwd(filePath, cwd);
}
