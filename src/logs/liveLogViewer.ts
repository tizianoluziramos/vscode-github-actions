import * as vscode from "vscode";
import {OpenWorkflowJobLogsCommandArgs} from "../commands/openWorkflowJobLogs";
import {updateDecorations} from "./formatProvider";
import {createLiveLogRelay, LiveLogSection, LiveLogUpdate} from "./liveLogRelay";
import {cacheLogInfo, getLogInfo, deleteLogInfo} from "./logInfo";
import {parseLog} from "./model";

const scheme = "gh-actions-live";
const command = "github-actions.workflow.logs.live";

type LiveLogSession = {
  text: string;
  stop: () => void;
  reconnect: () => Promise<void>;
};

export function registerLiveLogViewer(context: vscode.ExtensionContext) {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  const sessions = new Map<string, LiveLogSession>();
  context.subscriptions.push(
    changed,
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
        await existing.reconnect();
        return;
      }

      const sections = new Map<string, LiveLogSection>();
      let status = "Waiting for the GitHub Actions Live Logs browser companion…";
      let stopped = false;
      let lastUpdate = Date.now();
      let finalizing = false;
      let checkingStatus = false;
      let monitor: ReturnType<typeof setInterval> | undefined;
      let relay: Awaited<ReturnType<typeof createLiveLogRelay>> | undefined;
      const session: LiveLogSession = {
        text: status,
        stop: () => {
          stopped = true;
          if (monitor) clearInterval(monitor);
          relay?.dispose();
          sessions.delete(key);
          deleteLogInfo(uri);
        },
        reconnect: async () => {
          if (!stopped && !finalizing && relay) await connectBrowser();
        }
      };
      sessions.set(key, session);

      const render = (raw: string) => {
        if (stopped) return;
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
          ...[...sections.values()].flatMap(section => [`##[group]${section.name}`, ...section.lines])
        ];
        render(raw.join("\n"));
      };
      const finish = async () => {
        if (finalizing || stopped) return;
        finalizing = true;
        if (monitor) clearInterval(monitor);
        setTimeout(() => relay?.dispose(), 0);
        const {owner, name: repo, client} = gitHubRepoContext;
        for (const delay of [0, 2000, 5000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          if (stopped) return;
          try {
            const {data} = await client.actions.downloadJobLogsForWorkflowRun({owner, repo, job_id: job.id});
            render(String(data));
            sections.clear();
            return;
          } catch {
            status = "Job completed. The final log could not be downloaded. Showing the last received lines.";
            renderLive();
          }
        }
      };
      const receive = (update: LiveLogUpdate) => {
        lastUpdate = Date.now();
        if (update.status === "completed") {
          void finish();
          return;
        }
        if (update.status === "live") {
          status = update.sections.length
            ? "Live · Latest 1,000 lines per active step"
            : "Live · Waiting for the next step";
          for (const section of update.sections) sections.set(section.id, section);
        } else {
          status = update.message;
        }
        renderLive();
      };

      const connectBrowser = async () => {
        if (!relay) return;
        url.hash = new URLSearchParams({"vscode-live-logs": `${relay.port}:${relay.token}`}).toString();
        if (!(await vscode.env.openExternal(vscode.Uri.parse(url.toString())))) {
          status = "Could not open the GitHub job in the browser.";
          renderLive();
        }
      };
      const checkStatus = async () => {
        if (stopped || finalizing || checkingStatus) return;
        checkingStatus = true;
        if (Date.now() - lastUpdate > 15_000) {
          status = "Waiting for the browser companion. Keep the paired GitHub job tab open.";
          renderLive();
        }
        const {owner, name: repo, client} = gitHubRepoContext;
        try {
          const {data} = await client.actions.getJobForWorkflowRun({owner, repo, job_id: job.id});
          if (data.status === "completed") void finish();
        } catch {
          // The browser connection may still deliver logs while the REST API is unavailable.
        } finally {
          checkingStatus = false;
        }
      };

      try {
        relay = await createLiveLogRelay(receive);
        if (stopped) {
          relay.dispose();
          return;
        }
        await open();
        if (stopped) return;
        monitor = setInterval(() => void checkStatus(), 15_000);
        await connectBrowser();
      } catch {
        session.stop();
        void vscode.window.showErrorMessage("Could not start the GitHub Actions live log viewer.");
      }
    })
  );
}
