/**
 * Read 工具的本地前置护栏:设备文件(读起来会挂死)与二进制文件(读进来是 U+FFFD 垃圾)。
 *
 * 两者都是零 I/O 优先:
 * - 设备路径只做字符串比对(不 stat、不做路径归一,/dev/null 故意放行);
 * - 二进制先看扩展名,再对 8KB 样本做 NUL/不可打印字节比例判断。
 *   `.dat`/`.data`/`.idx` 常是纯文本(ML 仓的数据文件),这三个扩展名让样本决定。
 *
 * 已知盲区:FIFO、以及指向设备的符号链接没有覆盖 —— 那需要每次 read 都 stat,
 * 会误伤 /dev/null 这类安全路径。
 */

import { extname } from "node:path";

// Infinite output or blocking input. Checked by path only (no I/O); /dev/null is intentionally absent.
const BLOCKED_DEVICE_PATHS = new Set([
	"/dev/zero",
	"/dev/random",
	"/dev/urandom",
	"/dev/full",
	"/dev/stdin",
	"/dev/tty",
	"/dev/console",
	"/dev/stdout",
	"/dev/stderr",
	"/dev/fd/0",
	"/dev/fd/1",
	"/dev/fd/2",
]);

/** 返回阻断原因,undefined 表示可以继续读。 */
export function getBlockedDeviceReadReason(filePath: string): string | undefined {
	const blocked =
		BLOCKED_DEVICE_PATHS.has(filePath) || (filePath.startsWith("/proc/") && /\/fd\/[012]$/.test(filePath));
	if (!blocked) return undefined;
	return `Cannot read '${filePath}': this device file would block or produce infinite output.`;
}

/** 二进制文件扩展名集合(图片扩展名在调用侧另行排除,走图像处理路径)。 */
export const BINARY_EXTENSIONS = new Set([
	// Images
	".png",
	".jpg",
	".jpeg",
	".gif",
	".bmp",
	".ico",
	".webp",
	".tiff",
	".tif",
	// Videos
	".mp4",
	".mov",
	".avi",
	".mkv",
	".webm",
	".wmv",
	".flv",
	".m4v",
	".mpeg",
	".mpg",
	// Audio
	".mp3",
	".wav",
	".ogg",
	".flac",
	".aac",
	".m4a",
	".wma",
	".aiff",
	".opus",
	// Archives
	".zip",
	".tar",
	".gz",
	".bz2",
	".7z",
	".rar",
	".xz",
	".z",
	".tgz",
	".iso",
	// Executables/binaries
	".exe",
	".dll",
	".so",
	".dylib",
	".bin",
	".o",
	".a",
	".obj",
	".lib",
	".app",
	".msi",
	".deb",
	".rpm",
	// Documents
	".pdf",
	".doc",
	".docx",
	".xls",
	".xlsx",
	".ppt",
	".pptx",
	".odt",
	".ods",
	".odp",
	// Fonts
	".ttf",
	".otf",
	".woff",
	".woff2",
	".eot",
	// Bytecode / VM artifacts
	".pyc",
	".pyo",
	".class",
	".jar",
	".war",
	".ear",
	".node",
	".wasm",
	".rlib",
	// Database files
	".sqlite",
	".sqlite3",
	".db",
	".mdb",
	".idx",
	// Design / 3D
	".psd",
	".ai",
	".eps",
	".sketch",
	".fig",
	".xd",
	".blend",
	".3ds",
	".max",
	// Flash
	".swf",
	".fla",
	// Lock/profiling data
	".lockb",
	".dat",
	".data",
]);

// read 支持的图片扩展名:图片按 magic 判定,扩展名不参与二进制拦截(假 .png 仍按文本读)。
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

/**
 * 名字像二进制、内容常是文本的扩展名:样本可读时由内容决定(纯文本放行)。
 * 其余扩展名保持"名字即拒绝" —— PDF/zip 这类容器头部常是 ASCII,字节嗅探会把它们放进来。
 */
const SAMPLE_DECIDES_EXTENSIONS = new Set([".dat", ".data", ".idx"]);

/** 该路径是否是可交给图片通路的扩展名(magic 说了算,扩展名只决定走哪条解码)。 */
export function hasImageReadExtension(filePath: string): boolean {
	return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/** 8KB 样本、NUL 命中或不可打印字节 > 10% 即判为二进制。 */
export const BINARY_CHECK_BYTES = 8192;

export function isBinarySample(sample: Uint8Array): boolean {
	if (sample.length === 0) return false;
	let nonPrintable = 0;
	for (const byte of sample) {
		if (byte === 0) return true;
		// Printable ASCII is 32-126, plus tab/newline/carriage return.
		if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) nonPrintable += 1;
	}
	return nonPrintable / sample.length > 0.1;
}

/**
 * 判断该文件是否应当拒绝按文本读。扩展名优先(便宜),内容样本兜底无扩展名的二进制。
 * 返回 undefined 表示按文本继续。
 */
export function describeBinaryRead(filePath: string, sample?: Uint8Array): string | undefined {
	const ext = extname(filePath).toLowerCase();
	if (ext && BINARY_EXTENSIONS.has(ext) && !IMAGE_EXTENSIONS.has(ext)) {
		// 可争议的扩展名交给内容;样本拿不到时保持名字拒绝(fail closed)。
		if (!SAMPLE_DECIDES_EXTENSIONS.has(ext) || sample === undefined || isBinarySample(sample)) {
			return `This tool cannot read binary files. The file appears to be a binary ${ext} file. Please use appropriate tools for binary file analysis (for example pdftotext or unzip -p via Bash).`;
		}
	}
	if (sample && isBinarySample(sample)) {
		return `This tool cannot read binary files. ${filePath} appears to contain binary data. Please use appropriate tools for binary file analysis (for example hexdump -C via Bash).`;
	}
	return undefined;
}
