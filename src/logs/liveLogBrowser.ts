import {fork} from "child_process";
import {existsSync} from "fs";
import {resolve} from "path";
import type {BrowserContext} from "playwright-core";
import * as vscode from "vscode";

export const liveLogSignIn = "github-actions.liveLogs.signIn";
export const liveLogSignOut = "github-actions.liveLogs.signOut";
const sessionKey = "github-actions.liveLogs.chromiumState";
type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export function createLiveLogBrowser(context: vscode.ExtensionContext) {
  let installation: Promise<void> | undefined;
  let signingIn: Promise<void> | undefined;

  const launch = async (headless: boolean) => {
    if (Number(process.versions.node.split(".")[0]) < 18) {
      throw new Error("Live logs require a newer version of VS Code Desktop.");
    }
    const {chromium} = await import("playwright-core");
    const systemChromium =
      process.platform === "linux" && existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined;
    if (!systemChromium && !existsSync(chromium.executablePath())) {
      installation ??= Promise.resolve(
        vscode.window.withProgress(
          {location: vscode.ProgressLocation.Notification, title: "Installing Chromium for GitHub Actions live logs"},
          () =>
            new Promise<void>((resolveInstall, reject) => {
              const cli = resolve(context.extensionPath, "node_modules", "playwright-core", "cli.js");
              const installer = fork(cli, ["install", "chromium", "--no-shell"], {
                env: {...process.env, ELECTRON_RUN_AS_NODE: "1"},
                stdio: "ignore"
              });
              installer.once("error", reject);
              installer.once("exit", code => {
                if (code === 0) resolveInstall();
                else reject(new Error("Could not install Chromium for GitHub Actions live logs."));
              });
            })
        )
      ).finally(() => {
        installation = undefined;
      });
      await installation;
    }
    const proxy = vscode.workspace.getConfiguration("http").get<string>("proxy") || process.env.HTTPS_PROXY;
    return chromium.launch({
      headless,
      executablePath: systemChromium,
      channel: systemChromium ? undefined : "chromium",
      proxy: proxy ? {server: proxy} : undefined
    });
  };

  const signIn = () => {
    signingIn ??= (async () => {
      const browser = await launch(false);
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Sign in to GitHub in the Chromium window",
            cancellable: true
          },
          async (_progress, token) => {
            const cancellation = token.onCancellationRequested(() => void browser.close());
            try {
              const browserContext = await browser.newContext();
              const page = await browserContext.newPage();
              await page.goto("https://github.com/login", {waitUntil: "domcontentloaded"});
              // GitHub may redirect through passkey or two-factor pages before the session is ready.
              const deadline = Date.now() + 5 * 60_000;
              while (!page.isClosed() && !token.isCancellationRequested && Date.now() < deadline) {
                const {cookies} = await browserContext.storageState();
                if (
                  cookies.some(
                    cookie => cookie.name === "user_session" && cookie.domain.replace(/^\./, "") === "github.com"
                  )
                ) {
                  const state: StorageState = {
                    origins: [],
                    cookies: cookies.filter(
                      cookie =>
                        cookie.domain.replace(/^\./, "") === "github.com" &&
                        ["user_session", "__Host-user_session_same_site", "logged_in"].includes(cookie.name)
                    )
                  };
                  await context.secrets.store(sessionKey, JSON.stringify(state));
                  return;
                }
                await new Promise(resolveWait => setTimeout(resolveWait, 750));
              }
              if (!token.isCancellationRequested) throw new Error("GitHub sign-in did not complete.");
            } catch (error) {
              if (!token.isCancellationRequested) throw error;
            } finally {
              cancellation.dispose();
            }
          }
        );
      } finally {
        await browser.close();
      }
    })().finally(() => {
      signingIn = undefined;
    });
    return signingIn;
  };

  return {
    async getState(): Promise<StorageState | undefined> {
      const state = await context.secrets.get(sessionKey);
      return state ? (JSON.parse(state) as StorageState) : undefined;
    },
    launch,
    signIn,
    async signOut() {
      await context.secrets.delete(sessionKey);
    }
  };
}
