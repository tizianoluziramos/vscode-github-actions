import {mergeLines, parseStepsPath, stepsPathFromPage} from "./liveLogSource";

const job = {owner: "owner", repo: "repo", runId: 10, jobId: 30};
const path = "/owner/repo/actions/runs/10/jobs/20/steps";
const html = `<check-steps data-job-status="in_progress" data-job-steps-url="${path}">`;
test("discovers the steps route from the job page and rejects unrelated routes", () => {
  expect(stepsPathFromPage(html, job)).toBe(path);
  expect(stepsPathFromPage(html, {...job, runId: 11})).toBeUndefined();
  expect(stepsPathFromPage('<check-steps data-job-status="in_progress">', job)).toBeUndefined();
  expect(parseStepsPath(`https://other.example${path}`, job)).toBeUndefined();
  expect(parseStepsPath("20", job)).toBeUndefined();
});

test("keeps identical text with distinct line IDs and orders overlapping snapshots", () => {
  const line1 = {id: "123-1", line: "Building"};
  const line2 = {id: "123-2", line: "Building"};
  const line10 = {id: "123-10", line: "Building"};
  expect(mergeLines([line1, line10], [line2, line10])).toEqual([line1, line2, line10]);
});
