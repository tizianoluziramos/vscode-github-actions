import * as vscode from "vscode";
import {OpenWorkflowJobLogsCommandArgs} from "../commands/openWorkflowJobLogs";
import {updateDecorations} from "./formatProvider";
import {
  discoverStepsPath,
  LiveLogSection,
  mergeLines,
  parseStepsPath,
  readLiveLogSections,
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

      const savedPath = context.workspaceState.get<string>(routeKey);
      let path = savedPath && parseStepsPath(savedPath, liveJob);
      let lastWebSession: string | undefined;
      let resolvedWithSession = false;

      const poll = async () => {
        if (signal.aborted) return;
        let delay = 2500;
        try {
          const {data} = await client.actions.getJobForWorkflowRun({owner, repo, job_id: job.id, request: {signal}});
          if (data.status === "completed") {
            await finish();
            return;
          }
          const webSession = await context.secrets.get(webSessionKey);
          if (resolvedWithSession && webSession !== lastWebSession) {
            path = undefined;
            resolvedWithSession = false;
          }

          if (!path && data.status === "in_progress") {
            path = await discoverStepsPath(liveJob, signal, webSession);
            lastWebSession = webSession;
            resolvedWithSession = !!path && !!webSession;
            if (path && !signal.aborted) await context.workspaceState.update(routeKey, path);
          }

          if (path) {
            const updates = await readLiveLogSections(path, signal, webSession);
            status = updates.length ? "Live · GitHub Actions" : "Live · Waiting for the next step";
            for (const section of updates) {
              sections.set(section.id, {
                ...section,
                lines: mergeLines(sections.get(section.id)?.lines ?? [], section.lines)
              });
            }
          } else {
            status =
              data.status === "in_progress"
                ? "GitHub has not exposed live logs to the current session. Waiting for logs or job completion…"
                : "Waiting for the job to start…";
            delay = 15000;
          }
        } catch (error) {
          status =
            error instanceof SyntaxError
              ? "GitHub did not return live log data. Retrying…"
              : error instanceof Error
              ? error.message
              : "Could not read GitHub live logs.";
          path = undefined;
          delay = 8000;
        }
        renderLive();
        if (!signal.aborted) timer = setTimeout(() => void poll(), delay);
      };

      try {
        await open();
        void poll();
      } catch {
        session.stop();
        void vscode.window.showErrorMessage("Could not open the GitHub Actions live log viewer.");
      }
    })
  );
}
