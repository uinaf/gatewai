import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

type Server = {
	readonly handler: (request: Request) => Promise<Response>;
	readonly dispose: () => Promise<void>;
};

const isServer = (module: Record<string, unknown>): module is Server =>
	typeof module.handler === "function" && typeof module.dispose === "function";

const root = new URL("../dist/", import.meta.url);
const clientDir = normalize(fileURLToPath(new URL("client/", root)));

const loaded: Record<string, unknown> = await import(new URL("server/index.js", root).href);
if (!isServer(loaded)) throw new Error("dist/server/index.js exports no handler and dispose");
const server = loaded;

const TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".png": "image/png",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".woff2": "font/woff2",
};

const staticFile = async (pathname: string) => {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return undefined;
	}
	if (decoded === "/" || decoded.toLowerCase().endsWith(".html")) return undefined;
	const file = normalize(join(clientDir, decoded));
	if (!file.startsWith(clientDir)) return undefined;
	const info = await stat(file).catch(() => undefined);
	return info?.isFile() ? { file, size: info.size } : undefined;
};

const MAX_BODY_BYTES = 64 * 1024;

class BodyTooLarge extends Error {}

const readBody = async (req: IncomingMessage) => {
	const chunks: Array<Buffer> = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = Buffer.from(chunk);
		size += buffer.byteLength;
		if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
};

const toRequest = async (req: IncomingMessage, origin: string): Promise<Request> => {
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (Array.isArray(value)) for (const item of value) headers.append(name, item);
		else if (value !== undefined) headers.set(name, value);
	}
	const method = req.method ?? "GET";
	return new Request(new URL(req.url ?? "/", origin), {
		method,
		headers,
		body: method === "GET" || method === "HEAD" ? null : await readBody(req),
	});
};

const send = async (response: Response, res: ServerResponse, head: boolean) => {
	res.statusCode = response.status;
	for (const [name, value] of response.headers) {
		if (name === "set-cookie") continue;
		res.setHeader(name, value);
	}
	const cookies = response.headers.getSetCookie();
	if (cookies.length > 0) res.setHeader("set-cookie", cookies);
	if (head || response.body === null) {
		res.end();
		return;
	}
	const reader = response.body.getReader();
	res.once("close", () => {
		if (!res.writableFinished) reader.cancel().catch(() => undefined);
	});
	await pipeline(
		Readable.from(
			(async function* () {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return;
					yield value;
				}
			})(),
		),
		res,
	);
};

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 3000);
const origin = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

const warm = await server.handler(new Request(new URL("/healthz", origin)));
if (!warm.ok) {
	console.error(`startup check failed: /healthz ${warm.status} ${await warm.text()}`);
	await server.dispose();
	process.exit(1);
}

const http = createServer((req, res) => {
	const handle = async () => {
		const { pathname } = new URL(req.url ?? "/", origin);
		const asset =
			req.method === "GET" || req.method === "HEAD" ? await staticFile(pathname) : undefined;
		if (asset) {
			res.writeHead(200, {
				"content-type": TYPES[extname(asset.file)] ?? "application/octet-stream",
				"content-length": asset.size,
				"cache-control": pathname.startsWith("/assets/")
					? "public, max-age=31536000, immutable"
					: "public, max-age=3600",
			});
			if (req.method === "HEAD") res.end();
			else await pipeline(createReadStream(asset.file), res);
			return;
		}
		await send(await server.handler(await toRequest(req, origin)), res, req.method === "HEAD");
	};
	handle().catch((cause: unknown) => {
		if (res.destroyed && !res.writableFinished) return;
		if (cause instanceof BodyTooLarge) {
			res.writeHead(413, { "content-type": "text/plain", connection: "close" });
			res.end();
			return;
		}
		console.error("request failed", cause);
		if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
		res.end();
	});
});

http.listen(port, host, () => console.log(`gatewai-console listening on ${origin}`));

const DRAIN_MS = 8_000;

const drain = () =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			http.closeAllConnections();
			resolve();
		}, DRAIN_MS);
		http.close(() => {
			clearTimeout(timer);
			resolve();
		});
		http.closeIdleConnections();
	});

let stopping: Promise<void> | undefined;

const stop = () => {
	if (stopping) return;
	console.log("gatewai-console draining");
	setTimeout(() => {
		console.error("shutdown deadline exceeded; an in-flight usage batch may be incomplete");
		process.exit(1);
	}, 9_000).unref();
	stopping = drain()
		.then(() => server.dispose())
		.then(
			() => process.exit(0),
			(cause: unknown) => {
				console.error("dispose failed", cause);
				process.exit(1);
			},
		);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
