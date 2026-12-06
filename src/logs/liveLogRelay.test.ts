import {readFileSync} from "fs";
import {runInNewContext} from "vm";
import {createLiveLogRelay, LiveLogUpdate} from "./liveLogRelay";

test("relays growing snapshots while the same step is active", async () => {
  const updates: LiveLogUpdate[] = [];
  const relay = await createLiveLogRelay(update => updates.push(update));
  const stepId = "f0000000-0000-0000-0000-000000000001";
  const runPath = "/owner/repo/actions/runs/10";
  const stepsPath = `${runPath}/jobs/20/steps`;
  const source = readFileSync("browser-companion/follow.js", "utf8");
  let count = 0;

  try {
    await runInNewContext(source, {
      AbortSignal,
      URL,
      URLSearchParams,
      location: {
        origin: "https://github.com",
        pathname: `${runPath}/job/30`,
        search: "",
        hash: `#vscode-live-logs=${relay.port}:${relay.token}`
      },
      history: {replaceState: () => undefined},
      document: {
        querySelector: () => ({getAttribute: () => (count < 3 ? "in_progress" : "completed")}),
        querySelectorAll: () => [{getAttribute: () => `${stepsPath}/${stepId}/backscroll`}]
      },
      fetch: (path: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            path === stepsPath
              ? [{id: stepId, name: "Build", status: "in_progress"}]
              : {lines: Array.from({length: ++count}, (_, index) => ({line: `LIVE_TEST ${index + 1}`}))}
        }),
      setTimeout: (callback: () => void) => callback(),
      chrome: {
        runtime: {
          sendMessage: async ({update}: {update: LiveLogUpdate}) => {
            const response = await fetch(`http://127.0.0.1:${relay.port}/logs`, {
              method: "POST",
              headers: {Authorization: `Bearer ${relay.token}`},
              body: JSON.stringify(update)
            });
            return response.ok;
          }
        }
      }
    });

    expect(updates).toEqual([
      ...[1, 2, 3].map(length => ({
        status: "live",
        sections: [{id: stepId, name: "Build", lines: Array.from({length}, (_, index) => `LIVE_TEST ${index + 1}`)}]
      })),
      {status: "completed"}
    ]);
  } finally {
    relay.dispose();
  }
});
