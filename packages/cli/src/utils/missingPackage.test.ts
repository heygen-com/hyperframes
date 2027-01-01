import { describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { isMissingPackageError, isNpxRun, missingPackageMessage } from "./missingPackage.js";

const notFound = (message: string) =>
  Object.assign(new Error(message), { code: "ERR_MODULE_NOT_FOUND" });

describe("isMissingPackageError", () => {
  it("is true when the package itself is absent", () => {
    const err = notFound("Cannot find package '@hyperframes/aws-lambda' imported from /app/cli.js");
    expect(isMissingPackageError(err, "@hyperframes/aws-lambda")).toBe(true);
  });

  it("is false when an installed package is missing one of its own dependencies", () => {
    const err = notFound(
      "Cannot find package 'google-auth-library' imported from /app/node_modules/@hyperframes/gcp-cloud-run/dist/sdk.js",
    );
    expect(isMissingPackageError(err, "@hyperframes/gcp-cloud-run")).toBe(false);
  });

  it("is false for other error codes", () => {
    const err = Object.assign(new Error("Cannot find package '@hyperframes/aws-lambda'"), {
      code: "ERR_UNKNOWN_FILE_EXTENSION",
    });
    expect(isMissingPackageError(err, "@hyperframes/aws-lambda")).toBe(false);
  });
});

describe("missingPackageMessage", () => {
  it("names the command and both install commands for a global install", () => {
    const message = stripVTControlCharacters(
      missingPackageMessage("@hyperframes/aws-lambda", "hyperframes lambda deploy", false),
    );
    expect(message).toContain("hyperframes lambda deploy");
    expect(message).toContain("npm install -g @hyperframes/aws-lambda");
    expect(message).toContain("npm install @hyperframes/aws-lambda");
  });

  // fails without the fix: an npx run was told to `npm install -g`, which its cache never sees.
  it("gives an npx run a command that brings both packages, and no global install", () => {
    const message = stripVTControlCharacters(
      missingPackageMessage("@hyperframes/aws-lambda", "hyperframes lambda deploy", true),
    );
    expect(message).toContain(
      "npx -p @hyperframes/aws-lambda -p hyperframes hyperframes lambda deploy",
    );
    expect(message).toContain("npm install hyperframes @hyperframes/aws-lambda");
    expect(message).toContain("npx hyperframes lambda deploy");
    expect(message).not.toContain("npm install -g");
  });
});

describe("isNpxRun", () => {
  const globalEntry = "/usr/local/lib/node_modules/hyperframes/dist/cli.js";

  it("is true when npm runs the CLI through exec", () => {
    expect(isNpxRun({ npm_command: "exec" }, globalEntry)).toBe(true);
  });

  it("is true when npm_execpath is npx itself", () => {
    expect(
      isNpxRun({ npm_execpath: "/usr/local/lib/node_modules/npm/bin/npx-cli.js" }, globalEntry),
    ).toBe(true);
    expect(isNpxRun({ npm_execpath: "C:\\Program Files\\nodejs\\npx.cmd" }, globalEntry)).toBe(
      true,
    );
  });

  it("is true when the CLI runs from npm's _npx cache", () => {
    expect(isNpxRun({}, "/Users/me/.npm/_npx/1a2b3c/node_modules/hyperframes/dist/cli.js")).toBe(
      true,
    );
    expect(
      isNpxRun(
        {},
        "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\1a2b\\node_modules\\hyperframes\\dist\\cli.js",
      ),
    ).toBe(true);
  });

  it("is false for a global install, even under an npm script", () => {
    expect(isNpxRun({}, globalEntry)).toBe(false);
    expect(
      isNpxRun(
        {
          npm_command: "run-script",
          npm_execpath: "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
        },
        globalEntry,
      ),
    ).toBe(false);
    expect(isNpxRun({}, undefined)).toBe(false);
  });
});
