import {mergeLines, parseWorkerLines} from "./liveLogSource";

test("uses the same IDs for results messages and the HTTP backscroll", () => {
  const line = {id: "123-1", line: "Building"};
  const message = {
    channel: "actions_results:job",
    data: {
      data: {
        lines: [
          {lineID: line.id, line: line.line},
          {lineID: "123-2", line: line.line}
        ]
      }
    }
  };
  expect(mergeLines([line], parseWorkerLines(message))).toEqual([line, {id: "123-2", line: line.line}]);
  expect(parseWorkerLines({...message, channel: "check_runs:job"})).toEqual([]);
});
