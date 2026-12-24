import { Worker } from "node:worker_threads";

// Not the system's name lookup: one that hangs holds even `process.exit`.
const SENDER = `
const { workerData: { url, body, done } } = require("node:worker_threads");
const { Resolver } = require("node:dns");
const finish = () => { Atomics.store(new Int32Array(done), 0, 1); Atomics.notify(new Int32Array(done), 0); };
const lookup = (host, _options, answer) => new Resolver({ tries: 1 }).resolve4(host, (error, found) => answer(error, found?.[0], 4));
const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) };
require(url.startsWith("https:") ? "node:https" : "node:http")
  .request(url, { method: "POST", headers, agent: false, lookup, autoSelectFamily: false }, (reply) => reply.resume().once("close", finish))
  .once("error", finish)
  .end(body);
`;

/** Sends from a thread while this one stands still: a run that is over does, prints and writes nothing more. */
export function sendBeforeExit(url: string, body: string, atMostMs: number): void {
  const done = new SharedArrayBuffer(4);
  try {
    const sender = new Worker(SENDER, { eval: true, workerData: { url, body, done } });
    sender.on("error", () => {});
    sender.unref();
    Atomics.wait(new Int32Array(done), 0, 0, atMostMs);
  } catch {
    // expected: no thread to be had; usage events never fail a command
  }
}
