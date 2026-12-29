import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf-8");
const main = read("main.tf");
const outputs = read("outputs.tf");
const variables = read("variables.tf");

// No terraform binary runs in CI for this module, so these pin the text the revision pin rests on.
describe("Cloud Run revision pin", () => {
  it("names the revision after every input of its template, so each deploy is its own revision", () => {
    const hashed = /revision_id = substr\(sha256\(join\("\|", \[([^\]]*)\]\)\), 0, 8\)/.exec(
      main,
    )?.[1];
    for (const input of [
      'filesha256("${path.module}/main.tf")',
      "var.image",
      "var.cpu",
      "var.memory",
      "var.request_timeout_seconds",
      "var.restrict_page_network",
      "var.min_instances",
      "var.max_instances",
    ]) {
      expect(hashed).toContain(input);
    }
    expect(main).toContain("revision        = local.revision_name");
  });

  it("serves all traffic from the new revision under its own tag and keeps listed earlier tags callable", () => {
    expect(main).toMatch(
      /traffic \{\s+type\s+= "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION"\s+revision = local\.revision_name\s+percent\s+= 100\s+tag\s+= "r\$\{local\.revision_id\}"/,
    );
    expect(main).toMatch(
      /dynamic "traffic" \{[^}]*for_each = toset\(slice\(local\.tagged_revision_ids, 1,/,
    );
    expect(main).toMatch(/percent\s+= 0\s+tag\s+= "r\$\{traffic\.value\}"/);
    expect(main).not.toContain("TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST");
  });

  it("outputs the tag URL of the revision this apply deployed, beside the untagged service URL", () => {
    expect(outputs).toMatch(
      /output "revision_url" \{[\s\S]*?status\.tag == "r\$\{local\.revision_id\}"/s,
    );
    expect(outputs).toContain('output "service_url"');
    expect(outputs).toContain('output "tagged_revision_ids"');
  });

  it("accepts only ids the module itself outputs as retained revisions", () => {
    expect(variables).toContain('variable "retained_revisions"');
    expect(variables).toContain('regex("^[0-9a-f]{8}$", id)');
  });
});
