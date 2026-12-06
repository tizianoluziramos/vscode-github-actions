import type {Browser} from "playwright-core";
import * as vscode from "vscode";
import {OpenWorkflowJobLogsCommandArgs} from "../commands/openWorkflowJobLogs";
import {WorkflowStepLogProvider} from "./fileProvider";
import {updateDecorations} from "./formatProvider";
import {createLiveLogBrowser, liveLogSignIn, liveLogSignOut} from "./liveLogBrowser";
import {LiveLine, mergeLines, openLiveLogPage} from "./liveLogSource";
import {getLogInfo} from "./logInfo";
import {buildLogURI} from "./scheme";

type Viewer = {close: () => void; lineCount: number};

export function registerLiveLogViewer(context: vscode.ExtensionContext, provider: WorkflowStepLogProvider) {
  const viewers = new Map<string, Viewer>();
  const chromium = createLiveLogBrowser(context);

  const signIn = async () => {
    try {
      await chromium.signIn();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : "GitHub sign-in failed.");
    }
  };

  context.subscriptions.push(
    {dispose: () => viewers.forEach(viewer => viewer.close())},
    vscode.commands.registerCommand(liveLogSignIn, signIn),
    vscode.commands.registerCommand(liveLogSignOut, async () => {
      viewers.forEach(viewer => viewer.close());
      await chromium.signOut();
    }),
    vscode.workspace.onDidCloseTextDocument(document => viewers.get(document.uri.toString())?.close()),
    vscode.window.tabGroups.onDidChangeTabs(({closed}) => {
      for (const tab of closed) {
        if (!(tab.input instanceof vscode.TabInputText)) continue;
        const key = tab.input.uri.toString();
        const viewer = viewers.get(key);
        if (!viewer) continue;
        const stillOpen = vscode.window.tabGroups.all.some(group =>
          group.tabs.some(other => other.input instanceof vscode.TabInputText && other.input.uri.toString() === key)
        );
        if (!stillOpen) viewer.close();
      }
    }),
    vscode.workspace.onDidChangeTextDocument(({document, contentChanges}) => {
      const viewer = viewers.get(document.uri.toString());
      if (!viewer || !contentChanges.length) return;
      const bottom = viewer.lineCount - 1;
      viewer.lineCount = document.lineCount;
      const info = getLogInfo(document.uri);
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document !== document) continue;
        if (info) updateDecorations(editor, info);
        if (editor.selection.isEmpty && editor.visibleRanges.some(range => range.end.line >= bottom)) {
          const end = document.lineAt(document.lineCount - 1).range.end;
          editor.revealRange(new vscode.Range(end, end));
        }
      }
    }),
    vscode.commands.registerCommand(
      "github-actions.workflow.logs.live",
      async (args: OpenWorkflowJobLogsCommandArgs) => {
        const {
          gitHubRepoContext,
          job: {job}
        } = args;
        const {owner, name: repo, client} = gitHubRepoContext;
        const url = new URL(job.html_url ?? "https://github.com");
        if (url.origin !== "https://github.com" || !url.pathname.endsWith(`/job/${job.id}`)) return;
        const uri = buildLogURI(`%23${job.run_id} - ${job.name}`, owner, repo, job.id);
        const key = uri.toString();
        const show = async () =>
          vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {preview: false});
        if (viewers.has(key)) {
          await show();
          return;
        }
        const controller = new AbortController();
        const {signal} = controller;
        let browser: Browser | undefined;
        let checkTimer: ReturnType<typeof setTimeout> | undefined;
        let renderTimer: ReturnType<typeof setTimeout> | undefined;
        let finishing = false;
        let lines: LiveLine[] = [];
        let pending: LiveLine[] = [];

        const closeBrowser = async () => {
          const current = browser;
          browser = undefined;
          await current?.close();
        };
        const viewer: Viewer = {
          lineCount: 1,
          close: () => {
            controller.abort();
            if (checkTimer) clearTimeout(checkTimer);
            if (renderTimer) clearTimeout(renderTimer);
            void closeBrowser().catch(() => undefined);
            viewers.delete(key);
            provider.removeLiveContent(uri);
          }
        };
        viewers.set(key, viewer);

        const render = (status?: string) => {
          if (!signal.aborted) {
            provider.setLiveContent(uri, [status, ...lines.map(entry => entry.line)].filter(Boolean).join("\n"));
          }
        };
        const receive = (incoming: LiveLine[]) => {
          if (!incoming.length || signal.aborted || finishing) return;
          pending.push(...incoming);
          renderTimer ??= setTimeout(() => {
            renderTimer = undefined;
            lines = mergeLines(lines, pending);
            pending = [];
            render();
          }, 150);
        };

        const finish = async () => {
          finishing = true;
          if (renderTimer) clearTimeout(renderTimer);
          lines = mergeLines(lines, pending);
          pending = [];
          await closeBrowser().catch(() => undefined);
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
              if (!signal.aborted) provider.setLiveContent(uri, String(data));
              return;
            } catch {
              render("GitHub has not published the final job log yet.");
            }
          }
        };

        const checkJob = async () => {
          if (signal.aborted || finishing) return;
          try {
            const {data} = await client.actions.getJobForWorkflowRun({owner, repo, job_id: job.id, request: {signal}});
            if (data.status === "completed") {
              await finish();
              return;
            }
          } catch {
            // Chromium can continue receiving lines if the status request fails.
          }
          if (!signal.aborted) checkTimer = setTimeout(() => void checkJob(), 5000);
        };

        render("Connecting to GitHub live logs…");
        try {
          viewer.lineCount = (await show()).document.lineCount;
          let state = await chromium.getState();
          if (!state) {
            const action = "Sign In";
            const answer = await vscode.window.showInformationMessage(
              "Sign in to GitHub once to follow live logs.",
              action
            );
            if (answer === action && !signal.aborted) await signIn();
            state = await chromium.getState();
          }
          if (signal.aborted) return;
          void checkJob();
          if (!state) {
            render("Run GitHub Actions: Sign In for Live Logs, then reopen this tab.");
            return;
          }
          const launched = await chromium.launch(true);
          if (signal.aborted || finishing) {
            await launched.close();
            return;
          }
          browser = launched;
          const browserContext = await browser.newContext({storageState: state});
          const page = await browserContext.newPage();
          await openLiveLogPage(browser, page, url, receive);
        } catch (error) {
          await closeBrowser().catch(() => undefined);
          if (!finishing) render(error instanceof Error ? error.message : "Could not start GitHub live logs.");
        }
      }
    )
  );
}
