import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RedlinePaths } from "../paths.js";
import { createSyntheticDashboardSnapshot, loadDashboardSnapshot } from "./snapshot.js";

const STATIC_FILES = new Set(["/", "/index.html", "/app.css", "/app.js"]);

function contentType(filePath: string): string {
  switch (extname(filePath)) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    default:
      return "text/html; charset=utf-8";
  }
}

function send(response: ServerResponse, status: number, body: string, type: string): void {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
  });
  response.end(body);
}

export function dashboardRoot(): string {
  return fileURLToPath(new URL("../../dashboard", import.meta.url));
}

export async function startDashboardServer(options: {
  readonly paths: RedlinePaths;
  readonly port: number;
  readonly refreshMs: number;
  readonly stallMs: number;
  readonly host?: string;
}): Promise<{ readonly port: number; close(): Promise<void> }> {
  const requestedHost = options.host ?? "127.0.0.1";
  const host = requestedHost === "localhost" ? "127.0.0.1" : requestedHost;
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new Error("Dashboard binding is restricted to loopback addresses.");
  }
  const staticRoot = dashboardRoot();

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    const authority = request.headers.host?.toLowerCase();
    const localNames = ["localhost", host === "::1" ? "[::1]" : host];
    const allowed = new Set(localNames.flatMap(name => port === 80 ? [name, `${name}:${port}`] : [`${name}:${port}`]));
    if (!authority || !allowed.has(authority) ||
        (request.headers.origin !== undefined && request.headers.origin !== `http://${authority}`) ||
        request.headers["sec-fetch-site"] === "cross-site" || request.headers["sec-fetch-site"] === "same-site" ||
        !request.url?.startsWith("/") || request.url.startsWith("//")) {
      send(response, 403, "Dashboard access denied.", "text/plain; charset=utf-8");
      return;
    }
    if (request.method !== "GET") {
      send(response, 405, "Dashboard actions are read-only.", "text/plain; charset=utf-8");
      return;
    }

    try {
      const url = new URL(request.url, `http://${authority}`);
      if (url.pathname === "/api/snapshot") {
        const snapshot = url.searchParams.get("demo") === "1"
          ? createSyntheticDashboardSnapshot(options.refreshMs)
          : await loadDashboardSnapshot({
              paths: options.paths,
              stallMs: options.stallMs,
              refreshMs: options.refreshMs,
            });
        send(response, 200, `${JSON.stringify(snapshot)}\n`, "application/json; charset=utf-8");
        return;
      }

      if (!STATIC_FILES.has(url.pathname)) {
        send(response, 404, "Not found", "text/plain; charset=utf-8");
        return;
      }

      const fileName = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const filePath = join(staticRoot, fileName);
      const body = await readFile(filePath, "utf8");
      send(response, 200, body, contentType(filePath));
    } catch (error) {
      send(
        response,
        500,
        "Dashboard request failed. Review private diagnostics locally.",
        "text/plain; charset=utf-8",
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  return {
    port,
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
