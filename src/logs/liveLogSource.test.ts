import {mergeLines, parseStepsPath, stepsPathFromHar, stepsPathFromPage} from "./liveLogSource";

const job = {owner: "owner", repo: "repo", runId: 10, jobId: 30};
const path = "/owner/repo/actions/runs/10/jobs/20/steps";
const html = `<check-steps data-job-status="in_progress" data-job-steps-url="${path}">`;
const har = (jobId: number) =>
  JSON.stringify({
    log: {
      entries: [
        {
          request: {url: `https://github.com/owner/repo/actions/runs/10/job/${jobId}`},
          response: {content: {encoding: "base64", text: Buffer.from(html).toString("base64")}}
        }
      ]
    }
  });

test("finds the internal steps URL only for the selected job", () => {
  expect(stepsPathFromHar(har(job.jobId), job)).toBe(path);
  expect(stepsPathFromHar(har(31), job)).toBeUndefined();
  expect(stepsPathFromPage(html, {...job, runId: 11})).toBeUndefined();
  expect(parseStepsPath(`https://other.example${path}`, job)).toBeUndefined();
  expect(parseStepsPath("20", job)).toBe(path);
});

test("keeps identical text with distinct line IDs and orders overlapping snapshots", () => {
  const line1 = {id: "123-1", line: "Building"};
  const line2 = {id: "123-2", line: "Building"};
  const line10 = {id: "123-10", line: "Building"};
  expect(mergeLines([line1, line10], [line2, line10])).toEqual([line1, line2, line10]);
});
