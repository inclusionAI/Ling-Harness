#!/usr/bin/env bash
#
# Build lingcode binaries for all platforms locally.
# Mirrors .github/workflows/build-binaries.yml
#
# Usage:
#   ./scripts/build-binaries.sh [--skip-install] [--skip-deps] [--skip-build] [--offline-model-data] [--platform <platform>] [--out <dir>]
#
# Options:
#   --skip-install       Skip npm ci
#   --skip-deps          Skip installing cross-platform dependencies
#   --skip-build         Skip the package build
#   --offline-model-data Build with bundled model data instead of refreshing it
#   --platform <name>    Build only for specified platform (darwin-arm64, darwin-x64, linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, windows-x64, windows-arm64)
#   --out <dir>          Output directory (default: packages/coding-agent/binaries)
#
# Output:
#   packages/coding-agent/binaries/
#     lingcode-darwin-arm64.tar.gz
#     lingcode-darwin-x64.tar.gz
#     lingcode-linux-x64.tar.gz
#     lingcode-linux-arm64.tar.gz
#     lingcode-linux-x64-musl.tar.gz   (opt-in via --platform; see clipboard note below)
#     lingcode-linux-arm64-musl.tar.gz (opt-in via --platform; see clipboard note below)
#     lingcode-windows-x64.zip
#     lingcode-windows-arm64.zip
#
# musl notes:
#   Bun cross-compiles to bun-linux-<arch>-musl (x86-64 uses the -baseline
#   flavor like gnu x64 does). clipboard 0.3.9 ships no musl .node binary (the
#   @mariozechner/clipboard-linux-*-musl packages are stubs: package.json +
#   README only), so musl archives carry the clipboard JS package but no
#   native binding. At runtime loadClipboardNative() returns null and callers
#   degrade to xclip/xsel/OSC52 - the same path as a gnu host without DISPLAY.
#   Because of that degraded clipboard, musl stays opt-in (--platform) and is
#   not part of the default platform set or the CI release flow.

set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_INSTALL=false
SKIP_DEPS=false
SKIP_BUILD=false
OFFLINE_MODEL_DATA=false
PLATFORM=""
OUTPUT_DIR=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --skip-install)
            SKIP_INSTALL=true
            shift
            ;;
        --skip-deps)
            SKIP_DEPS=true
            shift
            ;;
        --skip-build)
            SKIP_BUILD=true
            shift
            ;;
        --offline-model-data)
            OFFLINE_MODEL_DATA=true
            shift
            ;;
        --platform)
            PLATFORM="$2"
            shift 2
            ;;
        --out)
            OUTPUT_DIR="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Validate platform if specified
if [[ -n "$PLATFORM" ]]; then
    case "$PLATFORM" in
        darwin-arm64|darwin-x64|linux-x64|linux-arm64|linux-x64-musl|linux-arm64-musl|windows-x64|windows-arm64)
            ;;
        *)
            echo "Invalid platform: $PLATFORM"
            echo "Valid platforms: darwin-arm64, darwin-x64, linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, windows-x64, windows-arm64"
            exit 1
            ;;
    esac
fi

if [[ -z "$OUTPUT_DIR" ]]; then
    OUTPUT_DIR="packages/coding-agent/binaries"
fi
if [[ "$OUTPUT_DIR" != /* ]]; then
    OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"
fi

if [[ "$SKIP_INSTALL" == "false" ]]; then
    echo "==> Installing dependencies..."
    npm ci --ignore-scripts
else
    echo "==> Skipping npm ci (--skip-install)"
fi

if [[ "$SKIP_DEPS" == "false" ]]; then
    echo "==> Installing cross-platform native bindings..."
    CLIPBOARD_VERSION=$(node -p "require('./packages/coding-agent/package.json').optionalDependencies['@mariozechner/clipboard']")
    # npm ci only installs optional deps for the current platform. Install the
    # cross-platform packages in isolation so npm does not re-resolve and mutate
    # the workspace dependency graph, which can trigger npm/arborist failures.
    NATIVE_DEPS_DIR=$(mktemp -d)
    cleanup_native_deps() {
        rm -rf "$NATIVE_DEPS_DIR"
    }
    trap cleanup_native_deps EXIT
    printf '%s\n' '{"private":true}' > "$NATIVE_DEPS_DIR/package.json"
    # Use --force to bypass platform checks (os/cpu restrictions in package.json).
    npm install --prefix "$NATIVE_DEPS_DIR" --include=optional --no-save --package-lock=false --force --ignore-scripts \
        @mariozechner/clipboard@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-darwin-arm64@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-darwin-x64@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-linux-x64-gnu@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-linux-arm64-gnu@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-win32-x64-msvc@"$CLIPBOARD_VERSION" \
        @mariozechner/clipboard-win32-arm64-msvc@"$CLIPBOARD_VERSION"
    mkdir -p node_modules/@mariozechner
    for package in \
        clipboard \
        clipboard-darwin-arm64 \
        clipboard-darwin-x64 \
        clipboard-linux-x64-gnu \
        clipboard-linux-arm64-gnu \
        clipboard-win32-x64-msvc \
        clipboard-win32-arm64-msvc; do
        rm -rf "node_modules/@mariozechner/$package"
        cp -R "$NATIVE_DEPS_DIR/node_modules/@mariozechner/$package" node_modules/@mariozechner/
    done
    cleanup_native_deps
    trap - EXIT
else
    echo "==> Skipping cross-platform native bindings (--skip-deps)"
fi

if [[ "$SKIP_BUILD" == "false" ]]; then
    if [[ "$OFFLINE_MODEL_DATA" == "true" ]]; then
        echo "==> Building all packages with bundled model data..."
        npm run build:offline
    else
        echo "==> Building all packages..."
        npm run build
    fi
else
    echo "==> Skipping package build (--skip-build)"
fi

echo "==> Building binaries..."
cd packages/coding-agent

# Clean previous builds
rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR"/{darwin-arm64,darwin-x64,linux-x64,linux-arm64,linux-x64-musl,linux-arm64-musl,windows-x64,windows-arm64}

# Determine which platforms to build
if [[ -n "$PLATFORM" ]]; then
    PLATFORMS=("$PLATFORM")
else
    PLATFORMS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64 windows-arm64)
fi

for platform in "${PLATFORMS[@]}"; do
    echo "Building for $platform..."
    bun_target="bun-$platform"
    # x86-64 targets use the -baseline flavor so the binary also runs on
    # pre-AVX2 CPUs. "*-x64" alone would miss "linux-x64-musl" (ends in -musl).
    if [[ "$platform" == *-x64 || "$platform" == *-x64-musl ]]; then
        bun_target="${bun_target}-baseline"
    fi

    # Bun compiled executables only embed worker scripts when they are passed as
    # explicit build entrypoints. The runtime can still use new URL(...), but the
    # worker must be present in the compiled executable.
    #
    # Disable cwd bunfig.toml autoload so project preload scripts cannot crash the
    # standalone binary before lingcode starts (see #7684).
    if [[ "$platform" == windows-* ]]; then
        bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --target="$bun_target" ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts --outfile "$OUTPUT_DIR/$platform/lingcode.exe"
    else
        bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --target="$bun_target" ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts --outfile "$OUTPUT_DIR/$platform/lingcode"
    fi

    # bun 1.4.4 cross-compiles darwin-arm64 with a valid ad-hoc signature, so a
    # Linux host (the ubuntu release runner) needs no signing step and a missing
    # codesign is not an error. On a macOS host re-sign anyway: it also refreshes
    # the darwin-x64 signature, which bun leaves stale (x64 runs either way;
    # arm64 is the one macOS refuses to start when the signature is invalid).
    if [[ "$platform" == darwin-* ]] && command -v codesign >/dev/null 2>&1; then
        codesign --force --sign - "$OUTPUT_DIR/$platform/lingcode"
    fi
done

echo "==> Creating release archives..."

# Copy shared files to each platform directory
for platform in "${PLATFORMS[@]}"; do
    cp package.json "$OUTPUT_DIR/$platform/"
    cp README.md "$OUTPUT_DIR/$platform/"
    cp CHANGELOG.md "$OUTPUT_DIR/$platform/"
    # License attribution must travel with the artifact: the compiled binary
    # cannot carry them, and MIT/Apache-2.0 both require the notices to ship.
    cp LICENSE "$OUTPUT_DIR/$platform/"
    cp NOTICE "$OUTPUT_DIR/$platform/"
    cp THIRD_PARTY_NOTICES.md "$OUTPUT_DIR/$platform/"
    cp ../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm "$OUTPUT_DIR/$platform/"
    mkdir -p "$OUTPUT_DIR/$platform/theme"
    cp dist/modes/interactive/theme/*.json "$OUTPUT_DIR/$platform/theme/"
    cp -r dist/core/export-html "$OUTPUT_DIR/$platform/"
    cp -r docs "$OUTPUT_DIR/$platform/"
    cp -r examples "$OUTPUT_DIR/$platform/"
    # LingCode: ship built-in lingcode extensions so --lingcode-extensions can
    # load output-anomaly-guard etc. next to the
    # compiled binary (loader scans <exedir>/extensions/lingcode).
    mkdir -p "$OUTPUT_DIR/$platform/extensions"
    cp -r dist/extensions/lingcode "$OUTPUT_DIR/$platform/extensions/"

    # Ship fd and rg next to the binary: tools-manager.ts's getBundledToolPath
    # looks in <exedir>/bin, so a bundled copy means find/grep need no download
    # at startup (offline machines, restricted PATH). Versions and sha256 live
    # in scripts/bundled-tools.json and are shared with the source-run prep.
    echo "==> Bundling fd and rg for $platform..."
    node ../../scripts/prepare-bundled-tools.mjs \
        --platform "$platform" \
        --dest "$OUTPUT_DIR/$platform/bin" \
        --verbose

    # Source stamp: the git state of the tree that was actually compiled. A
    # downstream packaging step must read this from the archive, not from
    # whatever checkout the packaging machine happens to have open.
    # (This script runs from packages/coding-agent, so probe the repo root.)
    #
    # Left empty when there is no work tree (source-archive builds): a non-empty
    # placeholder like "unknown" would be taken as an authoritative sha and
    # suppress a consumer's own checkout fallback.
    SOURCE_GIT_DIRTY="false"
    SOURCE_GIT_SHA=""
    if command -v git >/dev/null 2>&1 && git -C ../.. rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        SOURCE_GIT_SHA="$(git -C ../.. rev-parse --short=12 HEAD 2>/dev/null || true)"
        if ! git -C ../.. diff --quiet --ignore-submodules HEAD 2>/dev/null; then
            SOURCE_GIT_DIRTY="true"
        fi
    fi
    printf '{\n  "schema": 1,\n  "gitSha": "%s",\n  "dirty": "%s",\n  "builtAt": "%s"\n}\n' \
        "$SOURCE_GIT_SHA" "$SOURCE_GIT_DIRTY" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        > "$OUTPUT_DIR/$platform/build-source.json"

    case "$platform" in
        darwin-arm64)
            clipboard_native_package="clipboard-darwin-arm64"
            clipboard_native_file="clipboard.darwin-arm64.node"
            ;;
        darwin-x64)
            clipboard_native_package="clipboard-darwin-x64"
            clipboard_native_file="clipboard.darwin-x64.node"
            ;;
        linux-x64)
            clipboard_native_package="clipboard-linux-x64-gnu"
            clipboard_native_file="clipboard.linux-x64-gnu.node"
            ;;
        linux-arm64)
            clipboard_native_package="clipboard-linux-arm64-gnu"
            clipboard_native_file="clipboard.linux-arm64-gnu.node"
            ;;
        windows-x64)
            clipboard_native_package="clipboard-win32-x64-msvc"
            clipboard_native_file="clipboard.win32-x64-msvc.node"
            ;;
        windows-arm64)
            clipboard_native_package="clipboard-win32-arm64-msvc"
            clipboard_native_file="clipboard.win32-arm64-msvc.node"
            ;;
        # clipboard 0.3.9 的 musl 变体是空壳包(仅 package.json/README,无 .node),
        # musl 归档只带 clipboard JS 主包:运行时 loadClipboardNative() require 失败
        # 返回 null,调用方降级 xclip/xsel/OSC52——与 gnu 无 DISPLAY 环境同一路径。
        linux-x64-musl|linux-arm64-musl)
            clipboard_native_package=""
            clipboard_native_file=""
            ;;
        # 防御臂:未来平台新增进上方 platform 校验集但遗漏此处时,清晰报错而非死在
        # set -u 的 unbound variable(当前 8 平台全覆盖,本臂不可达)。
        *)
            echo "No clipboard native mapping for platform: $platform (add it to the case in build-binaries.sh)" >&2
            exit 1
            ;;
    esac
    mkdir -p "$OUTPUT_DIR/$platform/node_modules/@mariozechner"
    cp -r ../../node_modules/@mariozechner/clipboard "$OUTPUT_DIR/$platform/node_modules/@mariozechner/"
    if [[ -n "$clipboard_native_package" ]]; then
        cp -r ../../node_modules/@mariozechner/$clipboard_native_package "$OUTPUT_DIR/$platform/node_modules/@mariozechner/"
        cp "../../node_modules/@mariozechner/$clipboard_native_package/$clipboard_native_file" \
            "$OUTPUT_DIR/$platform/node_modules/@mariozechner/clipboard/"
    fi

    # Copy terminal input native helpers next to compiled binaries.
    if [[ "$platform" == darwin-* ]]; then
        mkdir -p "$OUTPUT_DIR/$platform/native/darwin/prebuilds/$platform"
        cp ../tui/native/darwin/prebuilds/$platform/darwin-modifiers.node "$OUTPUT_DIR/$platform/native/darwin/prebuilds/$platform/"
    fi
    if [[ "$platform" == windows-* ]]; then
        if [[ "$platform" == "windows-arm64" ]]; then
            win32_arch_dir="win32-arm64"
        else
            win32_arch_dir="win32-x64"
        fi
        mkdir -p "$OUTPUT_DIR/$platform/native/win32/prebuilds/$win32_arch_dir"
        cp ../tui/native/win32/prebuilds/$win32_arch_dir/win32-console-mode.node "$OUTPUT_DIR/$platform/native/win32/prebuilds/$win32_arch_dir/"
    fi
done

# Create archives
cd "$OUTPUT_DIR"

for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        # Windows (zip)
        echo "Creating lingcode-$platform.zip..."
        (cd "$platform" && zip -r ../lingcode-$platform.zip .)
    else
        # Unix platforms (tar.gz) - use wrapper directory for mise compatibility
        echo "Creating lingcode-$platform.tar.gz..."
        mv "$platform" lingcode && tar -czf lingcode-$platform.tar.gz lingcode && mv lingcode "$platform"
    fi
done

# Extract archives for easy local testing
echo "==> Extracting archives for testing..."
for platform in "${PLATFORMS[@]}"; do
    rm -rf "$platform"
    if [[ "$platform" == windows-* ]]; then
        mkdir -p "$platform" && (cd "$platform" && unzip -q ../lingcode-$platform.zip)
    else
        tar -xzf lingcode-$platform.tar.gz && mv lingcode "$platform"
    fi
done

echo ""
echo "==> Build complete!"
echo "Archives available in $OUTPUT_DIR/"
ls -lh *.tar.gz *.zip 2>/dev/null || true
echo ""
echo "Extracted directories for testing:"
for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        echo "  $OUTPUT_DIR/$platform/lingcode.exe"
    else
        echo "  $OUTPUT_DIR/$platform/lingcode"
    fi
done
