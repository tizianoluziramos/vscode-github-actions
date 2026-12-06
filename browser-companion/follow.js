(async () => {
  const pairing = new URLSearchParams(location.hash.slice(1)).get("vscode-live-logs");
  const match = /^(\d+):([a-f0-9]{64})$/.exec(pairing || "");
  if (!match) return;
  const [, port, token] = match;
  history.replaceState(history.state, "", location.pathname + location.search);

  const jobPath = location.pathname;
  const runPath = jobPath.split("/job/")[0];
  let previous = "";
  let failures = 0;
  let stepsUrl;
  const fetchJson = async url => {
    const response = await fetch(url, {
      headers: {Accept: "application/json"},
      cache: "no-store",
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    return response.json();
  };

  while (location.pathname === jobPath) {
    let update;
    try {
      const steps = document.querySelector("check-steps");
      const routes = [...document.querySelectorAll("[data-job-step-backscroll-url]")];
      for (const element of routes) {
        const path = element.getAttribute("data-job-step-backscroll-url");
        const url = new URL(path, location.origin);
        const route = /^(.+\/jobs\/\d+\/steps)\/[a-f0-9-]+\/backscroll$/i.exec(url.pathname);
        if (url.origin === location.origin && route?.[1].startsWith(runPath + "/jobs/")) {
          stepsUrl = route[1];
          break;
        }
      }

      if (steps?.getAttribute("data-job-status") === "completed") {
        update = {status: "completed"};
      } else if (stepsUrl) {
        const active = (await fetchJson(stepsUrl)).filter(step => step.status === "in_progress");
        const sections = await Promise.all(
          active.map(async step => {
            if (!/^[a-f0-9-]+$/i.test(step.id)) throw new Error("Unexpected step ID");
            const data = await fetchJson(`${stepsUrl}/${step.id}/backscroll`);
            return {
              id: step.id,
              name: step.name || "Active step",
              lines: data.lines.slice(-1000).map(line => line.line)
            };
          })
        );
        update = {status: "live", sections};
      } else {
        update = {
          status: "waiting",
          message: "Waiting for GitHub to expose live logs. Sign in in the browser if prompted."
        };
      }
    } catch (error) {
      update = {status: "waiting", message: error.message};
    }

    const serialized = JSON.stringify(update);
    // Keep sending heartbeats so the browser stops polling when the editor closes.
    try {
      if (await chrome.runtime.sendMessage({port: Number(port), token, update})) {
        failures = 0;
        if (update.status === "completed") return;
      } else if (++failures >= 3) {
        return;
      }
    } catch {
      return;
    }
    const delay = update.status === "waiting" && previous === serialized ? 5000 : 2500;
    previous = serialized;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
})();
