import * as vscode from "vscode";
import {OpenWorkflowJobLogsCommandArgs} from "../commands/openWorkflowJobLogs";
import {updateDecorations} from "./formatProvider";
import {
  discoverStepsPath,
  LiveLogSection,
  mergeLines,
  parseStepsPath,
  readLiveLogSections,
  stepsPathFromHar,
  webSessionKey
} from "./liveLogSource";
import {cacheLogInfo, getLogInfo, deleteLogInfo} from "./logInfo";
import {parseLog} from "./model";

const scheme = "gh-actions-live";
const command = "github-actions.workflow.logs.live";

type LiveLogSession = {
  text: string;
  stop: () => void;
};

export function registerLiveLogViewer(context: vscode.ExtensionContext) {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  const sessions = new Map<string, LiveLogSession>();
  context.subscriptions.push(
    changed,
    vscode.commands.registerCommand("github-actions.liveLogs.setWebSession", async () => {
      const value = await vscode.window.showInputBox({
        title: "GitHub.com web session for live logs",
        prompt: "Enter the user_session cookie value, or submit an empty value to remove the saved session",
        password: true,
        ignoreFocusOut: true,
        validateInput: input =>
          !input || /^[a-zA-Z0-9_%+/=-]+$/.test(input) ? undefined : "Enter only the cookie value."
      });
      if (value === undefined) return;
      if (value) await context.secrets.store(webSessionKey, value);
      else await context.secrets.delete(webSessionKey);
    }),
    {dispose: () => sessions.forEach(session => session.stop())},
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      onDidChange: changed.event,
      provideTextDocumentContent: uri =>
        sessions.get(uri.toString())?.text ?? "Use Follow live logs to start a session."
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === scheme) {
        sessions.get(document.uri.toString())?.stop();
      }
    }),
    vscode.workspace.onDidChangeTextDocument(({document, contentChanges}) => {
      const info = document.uri.scheme === scheme ? getLogInfo(document.uri) : undefined;
      if (!info || !contentChanges.length) return;
      const previousLastLine = contentChanges[0].range.end.line;
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document !== document) continue;
        updateDecorations(editor, info);
        if (editor.visibleRanges.some(range => range.end.line >= previousLastLine)) {
          editor.revealRange(new vscode.Range(document.lineCount - 1, 0, document.lineCount - 1, 0));
        }
      }
    }),
    vscode.commands.registerCommand(command, async (args: OpenWorkflowJobLogsCommandArgs) => {
      const {
        gitHubRepoContext,
        job: {job}
      } = args;
      const url = new URL(job.html_url ?? "https://github.com");
      if (url.origin !== "https://github.com" || !url.pathname.endsWith(`/job/${job.id}`)) {
        void vscode.window.showInformationMessage("Live logs are available for job pages on GitHub.com.");
        return;
      }
      const uri = vscode.Uri.from({
        scheme,
        authority: gitHubRepoContext.owner,
        path: `/${gitHubRepoContext.name}/#${job.run_id} - ${job.name}`,
        query: String(job.id)
      });
      const key = uri.toString();
      const open = async () =>
        vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {preview: false});
      const existing = sessions.get(key);
      if (existing) {
        await open();
        return;
      }

      const sections = new Map<string, LiveLogSection>();
      let status = "Connecting to GitHub live logs…";
      const controller = new AbortController();
      const {signal} = controller;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const session: LiveLogSession = {
        text: status,
        stop: () => {
          controller.abort();
          if (timer) clearTimeout(timer);
          sessions.delete(key);
          deleteLogInfo(uri);
        }
      };
      sessions.set(key, session);

      const render = (raw: string) => {
        if (signal.aborted) return;
        const info = parseLog(raw);
        const text = info.updatedLogLines.join("\n");
        if (text === session.text) return;
        session.text = text;
        cacheLogInfo(uri, info);
        changed.fire(uri);
      };
      const renderLive = () => {
        const raw = [
          status,
          ...[...sections.values()].flatMap(section => [
            `##[group]${section.name}`,
            ...section.lines.map(line => line.line)
          ])
        ];
        render(raw.join("\n"));
      };
      const {owner, name: repo, client} = gitHubRepoContext;
      const liveJob = {owner, repo, jobId: job.id, runId: job.run_id};
      const routeKey = `liveLogs.stepsPath:${owner}/${repo}/${job.run_id}/${job.id}`;

      const finish = async () => {
        for (const delay of [0, 2000, 5000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          if (signal.aborted) return;
          try {
            const {data} = await client.actions.downloadJobLogsForWorkflowRun({
              owner,
              repo,
              job_id: job.id,
              request: {signal}
            });
            render(String(data));
            sections.clear();
            return;
          } catch {
            status = "Job completed. The final log could not be downloaded. Showing the last received lines.";
            renderLive();
          }
        }
      };

      const resolvePath = async (webSession?: string) => {
        const saved = context.workspaceState.get<string>(routeKey);
        if (saved) return parseStepsPath(saved, liveJob);
        const discovered = await discoverStepsPath(liveJob, signal, webSession).catch(() => undefined);
        if (discovered || signal.aborted) return discovered;
        const importHar = "Import HAR";
        const enterPath = "Enter internal job ID or steps URL";
        const choice = await vscode.window.showQuickPick([importHar, enterPath], {
          title: "Link this job to GitHub's live logs",
          placeHolder: "GitHub did not expose this job's live log route"
        });
        if (choice === importHar) {
          const files = await vscode.window.showOpenDialog({
            canSelectMany: false,
            filters: {"HTTP Archive": ["har"]},
            openLabel: "Find live log route"
          });
          if (!files?.length) return;
          const contents = await vscode.workspace.fs.readFile(files[0]);
          const path = stepsPathFromHar(Buffer.from(contents).toString("utf8"), liveJob);
          if (!path) throw new Error("The HAR does not contain the live log route for this job.");
          return path;
        }
        if (choice === enterPath) {
          const value = await vscode.window.showInputBox({
            title: "GitHub Actions live log route",
            prompt: "Enter the internal job ID or the /jobs/…/steps URL from the job's network capture.",
            validateInput: input =>
              parseStepsPath(input, liveJob) ? undefined : "Enter the internal ID or a steps URL for this run."
          });
          if (value) return parseStepsPath(value, liveJob);
        }
      };

      const poll = async (path: string, webSession?: string) => {
        if (signal.aborted) return;
        let delay = 2500;
        try {
          const {data} = await client.actions.getJobForWorkflowRun({owner, repo, job_id: job.id, request: {signal}});
          if (data.status === "completed") {
            await finish();
            return;
          }
          const updates = await readLiveLogSections(path, signal, webSession);
          status = updates.length ? "Live · GitHub Actions" : "Live · Waiting for the next step";
          for (const section of updates) {
            sections.set(section.id, {
              ...section,
              lines: mergeLines(sections.get(section.id)?.lines ?? [], section.lines)
            });
          }
        } catch (error) {
          status =
            error instanceof SyntaxError
              ? "GitHub did not return log JSON. Check the web session."
              : error instanceof Error
              ? error.message
              : "Could not read GitHub live logs.";
          delay = 8000;
        }
        renderLive();
        if (!signal.aborted) timer = setTimeout(() => void poll(path, webSession), delay);
      };

      try {
        await open();
        const webSession = await context.secrets.get(webSessionKey);
        const path = await resolvePath(webSession);
        if (signal.aborted) return;
        if (!path) {
          render("Live logs were not linked. Close the tab and run Follow live logs again to retry.");
          return;
        }
        await context.workspaceState.update(routeKey, path);
        void poll(path, webSession);
      } catch (error) {
        render(
          error instanceof SyntaxError
            ? "The selected file is not a valid HAR."
            : error instanceof Error
            ? error.message
            : "Could not start the GitHub Actions live log viewer."
        );
      }
    })
  );
}
