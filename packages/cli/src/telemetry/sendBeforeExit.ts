import { Worker } from "node:worker_threads";

// `address` is one this process has reached, so a name that is blocked on this computer stays blocked here.
const SENDER = `
const { workerData: { url, address, body, done } } = require("node:worker_threads");
const { isIP } = require("node:net");
const finish = () => { Atomics.store(new Int32Array(done), 0, 1); Atomics.notify(new Int32Array(done), 0); };
const lookup = (_host, _options, answer) => answer(null, address, isIP(address));
const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) };
require(url.startsWith("https:") ? "node:https" : "node:http")
  .request(url, { method: "POST", headers, agent: false, lookup, autoSelectFamily: false }, (reply) => reply.resume().once("close", finish))
  .once("error", finish)
  .end(body);
`;

/** Sends from a thread while this one stands still: a run that is over does, prints and writes nothing more. */
export function sendBeforeExit(url: string, address: string, body: string, atMostMs: number): void {
  const done = new SharedArrayBuffer(4);
  try {
    const workerData = { url, address, body, done };
    const sender = new Worker(SENDER, { eval: true, workerData, execArgv: [] });
    sender.on("error", () => {});
    sender.unref();
    Atomics.wait(new Int32Array(done), 0, 0, atMostMs);
  } catch {}
}
