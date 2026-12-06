import {randomBytes} from "crypto";
import {createServer} from "http";

const maxRequestBytes = 2 * 1024 * 1024;

export interface LiveLogSection {
  id: string;
  name: string;
  lines: string[];
}

function isSection(value: unknown): value is LiveLogSection {
  const section = value as Partial<LiveLogSection> | null;
  return (
    !!section &&
    typeof section.id === "string" &&
    typeof section.name === "string" &&
    Array.isArray(section.lines) &&
    section.lines.every(line => typeof line === "string")
  );
}

export type LiveLogUpdate =
  | {status: "live"; sections: LiveLogSection[]}
  | {status: "waiting"; message: string}
  | {status: "completed"};

export async function createLiveLogRelay(onUpdate: (update: LiveLogUpdate) => void) {
  const token = randomBytes(32).toString("hex");
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/logs" || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxRequestBytes) {
        response.writeHead(413).end();
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        const update = JSON.parse(Buffer.concat(chunks).toString("utf8")) as LiveLogUpdate;
        if (
          update.status !== "completed" &&
          !(update.status === "waiting" && typeof update.message === "string") &&
          !(update.status === "live" && Array.isArray(update.sections) && update.sections.every(isSection))
        ) {
          response.writeHead(400).end();
          return;
        }
        onUpdate(update);
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
    });
    request.on("error", () => response.destroy());
  });
  server.requestTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const {port} = server.address() as {port: number};
  return {port, token, dispose: () => server.close()};
}
