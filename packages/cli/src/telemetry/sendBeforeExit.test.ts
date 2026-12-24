import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { expect, it, onTestFinished } from "vitest";
import { sendBeforeExit } from "./sendBeforeExit.js";

// In a thread of its own, as this one stands still while it sends.
const SERVER = `
const { parentPort, workerData } = require("node:worker_threads");
const server = require("node:http").createServer((request, reply) => {
  let body = "";
  request.on("data", (part) => (body += part));
  request.on("end", () => { parentPort.postMessage(body); if (workerData.answers) reply.end("ok"); });
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
`;

async function server(answers: boolean) {
  const worker = new Worker(SERVER, { eval: true, workerData: { answers } });
  onTestFinished(() => void worker.terminate());
  const [port] = await once(worker, "message");
  return { url: `http://blocked.invalid:${port}/batch/`, received: once(worker, "message") };
}

it("delivers while nothing else in the process runs", async () => {
  const { url, received } = await server(true);
  let otherWork = 0;
  const timer = setInterval(() => (otherWork += 1), 1);
  sendBeforeExit(url, "127.0.0.1", '{"batch":["ü"]}', 5_000);
  clearInterval(timer);
  expect(otherWork).toBe(0);
  expect((await received)[0]).toBe('{"batch":["ü"]}');
});

it("goes on after the time it was given when no answer comes", async () => {
  const { url, received } = await server(false);
  const asked = performance.now();
  sendBeforeExit(url, "127.0.0.1", "{}", 300);
  expect(performance.now() - asked).toBeLessThan(2_000);
  expect((await received)[0]).toBe("{}");
});

it("goes on at once when nobody is there", () => {
  const asked = performance.now();
  sendBeforeExit("http://blocked.invalid:1/", "127.0.0.1", "{}", 30_000);
  expect(performance.now() - asked).toBeLessThan(10_000);
});
