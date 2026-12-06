import {get} from "https";

const github = "https://github.com";
const maxResponseBytes = 4 * 1024 * 1024;
const compareLineIds = new Intl.Collator("en", {numeric: true}).compare;
export const webSessionKey = "github-actions.liveLogs.webSession";

export interface LiveJob {
  owner: string;
  repo: string;
  runId: number;
  jobId: number;
}

export interface LiveLogSection {
  id: string;
  name: string;
  lines: {id: string; line: string}[];
}

function runPath(job: LiveJob): string {
  return `/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/actions/runs/${job.runId}`;
}

export function parseStepsPath(value: string, job: LiveJob): string | undefined {
  try {
    const raw = value.trim();
    const url = new URL(/^\d+$/.test(raw) ? `${runPath(job)}/jobs/${raw}/steps` : raw, github);
    const prefix = `${runPath(job)}/jobs/`;
    if (
      url.origin === github &&
      url.pathname.toLowerCase().startsWith(prefix.toLowerCase()) &&
      /^\d+\/steps$/.test(url.pathname.slice(prefix.length))
    ) {
      return url.pathname;
    }
  } catch {
    return undefined;
  }
}

function requestGitHub(path: string, accept: string, signal: AbortSignal, session?: string): Promise<string> {
  const url = new URL(path, github);
  if (url.origin !== github || !url.pathname.startsWith("/")) {
    return Promise.reject(new Error("Invalid GitHub log URL."));
  }

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {Accept: accept, "User-Agent": "VS Code GitHub Actions"};
    if (accept === "application/json") headers["X-Requested-With"] = "XMLHttpRequest";
    if (session) headers.Cookie = `user_session=${session}`;
    const request = get(url, {headers}, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`GitHub returned HTTP ${response.statusCode ?? "error"}.`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          response.destroy(new Error("GitHub returned an oversized log response."));
        } else {
          chunks.push(chunk);
        }
      });
      response.on("error", reject);
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    const abort = () => request.destroy(new Error("GitHub live log request cancelled."));
    request.on("error", reject);
    request.once("close", () => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, {once: true});
    request.setTimeout(8000, () => request.destroy(new Error("GitHub live log request timed out.")));
  });
}

export function stepsPathFromPage(html: string, job: LiveJob): string | undefined {
  const match = /<check-steps\b[^>]*\bdata-job-steps-url\s*=\s*["']([^"']+)["']/i.exec(html);
  return match ? parseStepsPath(match[1], job) : undefined;
}

export function stepsPathFromHar(contents: string, job: LiveJob): string | undefined {
  const har = JSON.parse(contents) as {
    log?: {entries?: {request?: {url?: string}; response?: {content?: {text?: string; encoding?: string}}}[]};
  };
  const jobUrl = `${github}${runPath(job)}/job/${job.jobId}`.toLowerCase();
  for (const entry of har.log?.entries ?? []) {
    if (entry.request?.url?.split(/[?#]/)[0].toLowerCase() !== jobUrl) continue;
    const content = entry.response?.content;
    if (!content?.text) continue;
    const html = content.encoding === "base64" ? Buffer.from(content.text, "base64").toString("utf8") : content.text;
    const path = stepsPathFromPage(html, job);
    if (path) return path;
  }
}

export async function discoverStepsPath(job: LiveJob, signal: AbortSignal, session?: string) {
  const html = await requestGitHub(`${runPath(job)}/job/${job.jobId}`, "text/html", signal, session);
  return stepsPathFromPage(html, job);
}

export async function readLiveLogSections(path: string, signal: AbortSignal, session?: string) {
  const read = (url: string) => requestGitHub(url, "application/json", signal, session);
  const steps = JSON.parse(await read(path)) as {id: string; name: string; status: string}[];
  const active = steps.filter(step => step.status === "in_progress" && /^[a-f0-9-]{36}$/i.test(step.id));
  return Promise.all(
    active.map(async ({id, name}): Promise<LiveLogSection> => {
      const {lines} = JSON.parse(await read(`${path}/${id}/backscroll`)) as Pick<LiveLogSection, "lines">;
      return {id, name, lines};
    })
  );
}

export function mergeLines(previous: LiveLogSection["lines"], incoming: LiveLogSection["lines"]) {
  const lines = new Map(previous.map(line => [line.id, line]));
  for (const line of incoming) lines.set(line.id, line);
  return [...lines.values()].sort((a, b) => compareLineIds(a.id, b.id)).slice(-5000);
}
