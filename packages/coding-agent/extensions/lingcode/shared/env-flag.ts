/** 共享 env 布尔开关解析(内置插件共用)。
 *
 * 词表与实现已收敛到 core 的 `utils/env-flag.ts`:on/1/true/yes 与 off/0/false/no,大小写不敏感。
 * 此前插件侧四份手写、三套词表—— `=yes` 落 fallback、core 侧不认 `=on`。
 * 这里保留插件侧的导入点,避免同一词表出现第二份拷贝。 */

export { envFlagEnabled } from "@earendil-works/pi-coding-agent";
