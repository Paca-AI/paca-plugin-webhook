// Records webhook deliveries on :443 and lists them on :8080. A path starting
// with /fail answers 500.
declare const Bun: {
	serve(options: object): unknown;
	file(path: string): unknown;
};

const received: Array<{
	path: string;
	headers: Record<string, string>;
	body: string;
}> = [];

Bun.serve({
	port: 443,
	tls: {
		cert: Bun.file("/certs/server.crt"),
		key: Bun.file("/certs/server.key"),
	},
	async fetch(request: Request) {
		const { pathname } = new URL(request.url);
		received.push({
			path: pathname,
			headers: Object.fromEntries(request.headers),
			body: await request.text(),
		});
		return new Response(null, {
			status: pathname.startsWith("/fail") ? 500 : 200,
		});
	},
});

Bun.serve({
	port: 8080,
	fetch: () => Response.json(received),
});
