import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync,
}));
vi.mock("@hyperframes/gcp-cloud-run/sdk", () => ({}));
vi.mock("@hyperframes/gcp-cloud-run/terraform", () => ({ getTerraformModuleDir: () => "/tf" }));

const { default: cloudrunCommand, retainedRevisionVars } = await import("./cloudrun.js");

const reply = (stdout: string, status = 0) => ({ status, stdout, stderr: "" });
const outputs = (values: Record<string, unknown>) =>
  reply(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(values).map(([k, value]) => [k, { sensitive: false, value }]),
      ),
    ),
  );

async function deployStopsBeforeApply(output: ReturnType<typeof reply>): Promise<void> {
  spawnSync.mockImplementation((_cmd: string, args: string[]) =>
    args[0] === "output" ? output : reply(""),
  );
  const args = { subcommand: "deploy", project: "demo", image: "img" };
  await expect(
    Promise.resolve(cloudrunCommand.run?.({ args, rawArgs: [], cmd: cloudrunCommand } as never)),
  ).rejects.toThrow("stopping before terraform apply");
  expect(spawnSync.mock.calls.map(([cmd, a]) => `${cmd} ${a[0]}`)).toEqual([
    "gcloud services",
    "terraform init",
    "terraform output",
  ]);
}

beforeEach(() => {
  spawnSync.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("retainedRevisionVars", () => {
  it("keeps the newest revisions of the last deploy, so a render that started before this one can finish", () => {
    spawnSync.mockReturnValue(
      outputs({
        service_url: "https://demo.example",
        tagged_revision_ids: ["a1b2c3d4", "e5f60718", "99aabbcc", "00112233", "44556677"],
      }),
    );
    expect(retainedRevisionVars("/tf")).toEqual([
      "-var",
      'retained_revisions=["a1b2c3d4","e5f60718","99aabbcc"]',
    ]);
    expect(spawnSync.mock.calls[0]?.[1]).toEqual(["output", "-json"]);
  });

  it("keeps nothing on a first deploy or a module from before revision tags", () => {
    spawnSync.mockReturnValue(reply("{}"));
    expect(retainedRevisionVars("/tf")).toEqual([]);
    spawnSync.mockReturnValue(outputs({ service_url: "https://demo.example" }));
    expect(retainedRevisionVars("/tf")).toEqual([]);
    spawnSync.mockReturnValue(outputs({ tagged_revision_ids: [] }));
    expect(retainedRevisionVars("/tf")).toEqual([]);
  });

  // fails without the fix: a failed read counted as no history and the apply dropped every tag.
  it("stops the deploy before apply when the outputs cannot be read", async () => {
    await deployStopsBeforeApply(reply("", 1));
  });

  // fails without the fix: a malformed list counted as no history and the apply dropped every tag.
  it("stops the deploy before apply when the revision list is malformed", async () => {
    await deployStopsBeforeApply(reply("not json"));
    spawnSync.mockReset();
    await deployStopsBeforeApply(reply("[]"));
    spawnSync.mockReset();
    await deployStopsBeforeApply(outputs({ tagged_revision_ids: "a1b2c3d4" }));
    spawnSync.mockReset();
    await deployStopsBeforeApply(outputs({ tagged_revision_ids: ["a1b2c3d4", 7] }));
  });
});
