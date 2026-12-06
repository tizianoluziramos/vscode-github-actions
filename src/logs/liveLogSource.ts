import type {Browser, Page} from "playwright-core";

// SharedWorker and backscroll interception adapted from stare. See STARE-LICENSE.txt.
export interface LiveLine {
  id: string;
  line: string;
}

interface AliveMessage {
  channel?: string;
  data?: {data?: {lines?: {lineID: string; line: string}[]}};
}

export function parseWorkerLines(message: unknown): LiveLine[] {
  const payload = message as AliveMessage | null;
  if (typeof payload?.channel !== "string" || !payload.channel.startsWith("actions_results:")) return [];
  const lines = payload.data?.data?.lines;
  if (!Array.isArray(lines)) return [];
  return lines.flatMap(entry =>
    typeof entry?.lineID === "string" && typeof entry.line === "string" ? [{id: entry.lineID, line: entry.line}] : []
  );
}

const lineOrder = new Intl.Collator("en", {numeric: true});
export function mergeLines(previous: LiveLine[], incoming: LiveLine[]): LiveLine[] {
  const byId = new Map(previous.map(entry => [entry.id, entry]));
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => lineOrder.compare(a.id, b.id)).slice(-5000);
}

const relay = "__githubActionsVscodeLiveLogs";

export async function openLiveLogPage(
  browser: Browser,
  page: Page,
  url: URL,
  receive: (lines: LiveLine[]) => void
): Promise<void> {
  const stepsPrefix = url.pathname.replace(/\/job\/\d+$/, "/jobs/");
  let lastStreamLine = 0;
  await page.exposeBinding(relay, ({frame}, message: unknown) => {
    if (frame !== page.mainFrame() || new URL(page.url()).origin !== url.origin) return;
    const lines = parseWorkerLines(message);
    if (lines.length) {
      lastStreamLine = Date.now();
      receive(lines);
    }
  });
  await page.addInitScript(binding => {
    const NativeWorker = globalThis.SharedWorker;
    if (!NativeWorker) return;
    const globals = globalThis as typeof globalThis & Record<string, (message: unknown) => Promise<void>>;
    globalThis.SharedWorker = class extends NativeWorker {
      constructor(url: string | URL, options?: string | WorkerOptions) {
        super(url, options);
        this.port.addEventListener("message", ({data}: MessageEvent<AliveMessage>) => {
          if (typeof data?.channel === "string" && data.channel.startsWith("actions_results:")) {
            void globals[binding](data).catch(() => undefined);
          }
        });
        this.port.start();
      }
    };
  }, relay);
  page.on("response", response => {
    const source = new URL(response.url());
    if (
      response.ok() &&
      source.origin === url.origin &&
      source.pathname.startsWith(stepsPrefix) &&
      /\/steps\/[\w-]+\/backscroll$/.test(source.pathname)
    ) {
      void response
        .json()
        .then((data: {lines?: LiveLine[]}) => {
          if (Array.isArray(data.lines)) {
            receive(data.lines.filter(entry => typeof entry?.id === "string" && typeof entry.line === "string"));
          }
        })
        .catch(() => undefined);
    }
  });
  let historyPath: string | undefined;
  try {
    const response = await page.goto(url.href, {waitUntil: "domcontentloaded", timeout: 25000});
    if (!browser.isConnected()) return;
    if (response?.status() === 404 || new URL(page.url()).pathname.startsWith("/login")) {
      throw new Error("GitHub did not open this job. Check your live logs sign-in and repository access.");
    }
    if (!(await page.locator("check-steps[data-logged-in]").count())) {
      const signedIn = await page
        .locator('meta[name="user-login"]')
        .getAttribute("content", {timeout: 5000})
        .catch(() => null);
      if (!signedIn) throw new Error("GitHub web sign-in has expired. Run GitHub Actions: Sign In for Live Logs.");
    }
  } catch (error) {
    if (!browser.isConnected()) return;
    if (!(error instanceof Error) || !error.message.includes("ERR_CERT_AUTHORITY_INVALID")) throw error;

    // Playwright's request client uses Node's trusted CA store, which can include a different proxy CA.
    const response = await page.request.get(url.href, {maxRedirects: 0, timeout: 12000});
    if (!response.ok()) throw error;
    historyPath = /<check-steps\b[^>]*\bdata-job-steps-url\s*=\s*["']([^"']+)["']/i.exec(await response.text())?.[1];
    if (!historyPath) throw error;
  }

  const readHistory = async () => {
    try {
      // Use the same authenticated history requests as the page if the worker goes quiet.
      const steps =
        historyPath ??
        (await page.locator("check-steps[data-job-steps-url]").getAttribute("data-job-steps-url", {timeout: 2000}));
      const jobSteps = new URL(steps ?? "", url);
      if (
        jobSteps.origin !== url.origin ||
        !jobSteps.pathname.startsWith(stepsPrefix) ||
        !/^\d+\/steps$/.test(jobSteps.pathname.slice(stepsPrefix.length))
      )
        return;
      const requestOptions = {
        timeout: 8000,
        maxRedirects: 0,
        headers: {Accept: "application/json", "X-Requested-With": "XMLHttpRequest"}
      };
      const response = await page.request.get(jobSteps.href, requestOptions);
      const status = response.ok() ? ((await response.json()) as {id: string; status: string}[]) : [];
      const active = status.filter(step => step.status === "in_progress" && /^[\w-]{1,64}$/.test(step.id));
      for (const step of active) {
        const history = await page.request.get(`${jobSteps.href}/${step.id}/backscroll`, requestOptions);
        if (history.ok()) {
          const data = (await history.json()) as {lines?: LiveLine[]};
          if (Array.isArray(data.lines)) {
            receive(data.lines.filter(entry => typeof entry?.id === "string" && typeof entry.line === "string"));
          }
        }
      }
    } catch {
      // Playwright cancels outstanding requests when the browser closes.
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const pollHistory = async () => {
    if (page.isClosed()) return;
    if (Date.now() - lastStreamLine >= 4000) await readHistory();
    if (!page.isClosed()) timer = setTimeout(() => void pollHistory(), 4000);
  };
  page.once("close", () => {
    if (timer) clearTimeout(timer);
  });
  void pollHistory();
}
