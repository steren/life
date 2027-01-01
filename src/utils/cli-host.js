/**
 * Thin cross-runtime CLI host adapter (Deno, Bun, and Node.js).
 *
 * All functions exchange standard Web / ECMAScript types (`Uint8Array`,
 * `string`, `URL`, `Promise`) so `life.js` and `src/` remain free of
 * Node-specific `Buffer`, `node:path`, `node:url`, `node:sqlite`, or
 * synchronous `fs.*Sync` / `process.exit` calls.
 */

const textDecoder = new TextDecoder();

/**
 * Converts a `file:` WHATWG `URL` (or URL string) to a host filesystem path
 * without `node:url`. Handles percent-encoding and Windows drive prefixes.
 */
export function urlToPath(urlOrString) {
    const u = urlOrString instanceof URL ? urlOrString : new URL(urlOrString);
    if (u.protocol !== 'file:') {
        throw new Error(`Expected file: URL, received ${u.protocol}`);
    }
    let pathname = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) {
        pathname = pathname.slice(1);
    }
    return pathname;
}

/**
 * Pure string basename helper (supports `/` and `\`).
 */
export function baseName(filePath) {
    const trimmed = String(filePath).replace(/[\\/]+$/, '');
    const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Pure string path join helper preserving `/` (or `\` on Windows paths).
 */
export function joinPath(...parts) {
    const clean = parts.filter(p => p !== undefined && p !== null && p !== '').map(String);
    if (clean.length === 0) return '.';
    const sep = clean[0].includes('\\') && !clean[0].includes('/') ? '\\' : '/';
    return clean
        .map((part, idx) => {
            if (idx === 0) return part.replace(/[\\/]+$/, '');
            return part.replace(/^[\\/]+|[\\/]+$/g, '');
        })
        .join(sep);
}

/**
 * Cross-runtime entrypoint check using standard `import.meta.main`
 * (Deno, Bun, Node 22.18+/24+), with a URL fallback for older runtimes.
 */
export function isMainModule(importMeta) {
    if (!importMeta) return false;
    if (typeof importMeta.main === 'boolean') {
        return importMeta.main;
    }
    const entryArg = globalThis.process?.argv?.[1];
    if (!entryArg || !importMeta.url) return false;
    try {
        const selfPath = urlToPath(importMeta.url);
        const normalizedEntry = entryArg.replace(/\\/g, '/').replace(/^\.\//, '');
        return selfPath === normalizedEntry || selfPath.endsWith(`/${normalizedEntry}`);
    } catch {
        return false;
    }
}

/**
 * Cross-runtime CLI arguments array (excluding runtime binary and script path).
 */
export function getCliArgs() {
    if (globalThis.Deno?.args) {
        return Array.from(globalThis.Deno.args);
    }
    if (globalThis.Bun?.argv) {
        return globalThis.Bun.argv.slice(2);
    }
    if (globalThis.process?.argv) {
        return globalThis.process.argv.slice(2);
    }
    return [];
}

/**
 * Sets the process exit status at the outer CLI boundary without abruptly
 * terminating in-flight async cleanup in embedders.
 */
export function applyExitCode(code) {
    if (code === 0) return;
    if (globalThis.process) {
        globalThis.process.exitCode = code;
    } else if (typeof globalThis.Deno?.exit === 'function') {
        globalThis.Deno.exit(code);
    }
}

function randomHexSuffix() {
    const bytes = new Uint8Array(6);
    if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

let nodeFsPromises = null;
async function getPosixFs() {
    if (!nodeFsPromises) {
        // Dynamic specifier keeps static module graphs free of `node:*` in Deno / browsers.
        const specifier = 'node:fs/promises';
        nodeFsPromises = await import(specifier);
    }
    return nodeFsPromises;
}

function resolveTarget(pathOrUrl) {
    return pathOrUrl instanceof URL ? urlToPath(pathOrUrl) : String(pathOrUrl);
}

export const cliHost = {
    isInteractive() {
        if (
            typeof globalThis.Deno?.stdin?.isTerminal === 'function' &&
            typeof globalThis.Deno?.stdout?.isTerminal === 'function'
        ) {
            return Boolean(globalThis.Deno.stdin.isTerminal() && globalThis.Deno.stdout.isTerminal());
        }
        return Boolean(globalThis.process?.stdin?.isTTY && globalThis.process?.stdout?.isTTY);
    },

    async promptLine(promptText) {
        if (typeof globalThis.Deno?.stdin?.isTerminal === 'function' && typeof globalThis.prompt === 'function') {
            const ans = globalThis.prompt(String(promptText || '').replace(/\s+$/, ''));
            return ans === null ? null : String(ans);
        }
        const stdin = globalThis.process?.stdin;
        const stdout = globalThis.process?.stdout;
        if (!stdin || !stdout) return null;
        const specifier = 'node:readline/promises';
        const readlineMod = await import(specifier);
        const rl = readlineMod.createInterface({ input: stdin, output: stdout });
        try {
            return await rl.question(String(promptText || ''));
        } catch {
            return null;
        } finally {
            rl.close();
        }
    },

    async exists(pathOrUrl) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.stat) {
            try {
                await globalThis.Deno.stat(target);
                return true;
            } catch {
                return false;
            }
        }
        const fsp = await getPosixFs();
        try {
            await fsp.access(target);
            return true;
        } catch {
            return false;
        }
    },

    async stat(pathOrUrl) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.stat) {
            const info = await globalThis.Deno.stat(target);
            return { isDirectory: Boolean(info.isDirectory), size: Number(info.size || 0) };
        }
        const fsp = await getPosixFs();
        const info = await fsp.stat(target);
        return { isDirectory: info.isDirectory(), size: Number(info.size || 0) };
    },

    async readDir(pathOrUrl) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.readDir) {
            const names = [];
            for await (const entry of globalThis.Deno.readDir(target)) {
                names.push(entry.name);
            }
            return names.sort();
        }
        const fsp = await getPosixFs();
        const names = await fsp.readdir(target);
        return names.sort();
    },

    async readBytes(pathOrUrl) {
        if (pathOrUrl instanceof URL && pathOrUrl.protocol !== 'file:' && typeof fetch === 'function') {
            const res = await fetch(pathOrUrl);
            if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${pathOrUrl}`);
            return new Uint8Array(await res.arrayBuffer());
        }
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.readFile) {
            return await globalThis.Deno.readFile(target);
        }
        if (globalThis.Bun?.file) {
            return new Uint8Array(await globalThis.Bun.file(target).arrayBuffer());
        }
        const fsp = await getPosixFs();
        const buf = await fsp.readFile(target);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    async openRandomAccess(pathOrUrl) {
        if (pathOrUrl instanceof URL && pathOrUrl.protocol !== 'file:') {
            const bytes = await this.readBytes(pathOrUrl);
            return {
                size: bytes.byteLength,
                async readSlice(offset, length) {
                    return bytes.subarray(offset, offset + length);
                },
                async close() {}
            };
        }
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.open) {
            const file = await globalThis.Deno.open(target, { read: true });
            const info = await file.stat();
            return {
                size: Number(info.size || 0),
                async readSlice(offset, length) {
                    if (length <= 0) return new Uint8Array(0);
                    await file.seek(offset, globalThis.Deno.SeekMode.Start);
                    const out = new Uint8Array(length);
                    let filled = 0;
                    while (filled < length) {
                        const n = await file.read(out.subarray(filled));
                        if (n === null || n === 0) break;
                        filled += n;
                    }
                    return filled === length ? out : out.subarray(0, filled);
                },
                async close() {
                    try { file.close(); } catch {}
                }
            };
        }
        const fsp = await getPosixFs();
        const fh = await fsp.open(target, 'r');
        const info = await fh.stat();
        return {
            size: Number(info.size || 0),
            async readSlice(offset, length) {
                if (length <= 0) return new Uint8Array(0);
                const out = new Uint8Array(length);
                let filled = 0;
                while (filled < length) {
                    const { bytesRead } = await fh.read(out, filled, length - filled, offset + filled);
                    if (bytesRead === 0) break;
                    filled += bytesRead;
                }
                return filled === length ? out : out.subarray(0, filled);
            },
            async close() {
                try { await fh.close(); } catch {}
            }
        };
    },

    async readStream(pathOrUrl) {
        if (pathOrUrl instanceof URL && pathOrUrl.protocol !== 'file:' && typeof fetch === 'function') {
            const res = await fetch(pathOrUrl);
            if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} fetching ${pathOrUrl}`);
            return res.body;
        }
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.open) {
            const file = await globalThis.Deno.open(target, { read: true });
            return file.readable;
        }
        if (globalThis.Bun?.file) {
            return globalThis.Bun.file(target).stream();
        }
        const fsSpecifier = 'node:fs';
        const fsMod = await import(fsSpecifier);
        const nodeStream = fsMod.createReadStream(target);
        const iterator = nodeStream[Symbol.asyncIterator]();
        return new ReadableStream({
            async pull(controller) {
                try {
                    const { value, done } = await iterator.next();
                    if (done) {
                        controller.close();
                        return;
                    }
                    const bytes = value instanceof Uint8Array
                        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                        : new Uint8Array(value);
                    controller.enqueue(bytes);
                } catch (err) {
                    controller.error(err);
                }
            },
            cancel() {
                nodeStream.destroy();
            }
        });
    },

    async readText(pathOrUrl) {
        const bytes = await this.readBytes(pathOrUrl);
        return textDecoder.decode(bytes);
    },

    async readStdinBytes() {
        const stream = globalThis.Deno?.stdin?.readable
            || (typeof globalThis.Bun?.stdin?.stream === 'function' ? globalThis.Bun.stdin.stream() : null)
            || globalThis.process?.stdin;
        if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
            throw new Error('Standard input stream is not available in this runtime.');
        }
        const chunks = [];
        let totalLength = 0;
        const encoder = new TextEncoder();
        for await (const chunk of stream) {
            const bytes = chunk instanceof Uint8Array
                ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                : encoder.encode(String(chunk));
            chunks.push(bytes);
            totalLength += bytes.byteLength;
        }
        const out = new Uint8Array(totalLength);
        let offset = 0;
        for (const c of chunks) {
            out.set(c, offset);
            offset += c.byteLength;
        }
        return out;
    },

    async writeBytes(pathOrUrl, uint8Array) {
        const target = resolveTarget(pathOrUrl);
        const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array);
        if (globalThis.Deno?.writeFile) {
            await globalThis.Deno.writeFile(target, bytes);
            return;
        }
        if (globalThis.Bun?.write) {
            await globalThis.Bun.write(target, bytes);
            return;
        }
        const fsp = await getPosixFs();
        await fsp.writeFile(target, bytes);
    },

    async writeBytesAtomic(pathOrUrl, uint8Array) {
        const target = resolveTarget(pathOrUrl);
        const tmpPath = `${target}.tmp-${randomHexSuffix()}`;
        const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array);
        try {
            await this.writeBytes(tmpPath, bytes);
            if (globalThis.Deno?.rename) {
                await globalThis.Deno.rename(tmpPath, target);
            } else {
                const fsp = await getPosixFs();
                await fsp.rename(tmpPath, target);
            }
        } catch (err) {
            await this.remove(tmpPath).catch(() => {});
            throw err;
        }
    },

    async writeText(pathOrUrl, text) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.writeTextFile) {
            await globalThis.Deno.writeTextFile(target, text);
            return;
        }
        const bytes = new TextEncoder().encode(text);
        await this.writeBytes(target, bytes);
    },

    async mkdir(pathOrUrl) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.mkdir) {
            await globalThis.Deno.mkdir(target, { recursive: true });
            return;
        }
        const fsp = await getPosixFs();
        await fsp.mkdir(target, { recursive: true });
    },

    async copyFile(srcPathOrUrl, destPathOrUrl) {
        const src = resolveTarget(srcPathOrUrl);
        const dest = resolveTarget(destPathOrUrl);
        if (globalThis.Deno?.copyFile) {
            await globalThis.Deno.copyFile(src, dest);
            return;
        }
        const fsp = await getPosixFs();
        await fsp.copyFile(src, dest);
    },

    async remove(pathOrUrl) {
        const target = resolveTarget(pathOrUrl);
        if (globalThis.Deno?.remove) {
            await globalThis.Deno.remove(target);
            return;
        }
        const fsp = await getPosixFs();
        await fsp.unlink(target);
    }
};
