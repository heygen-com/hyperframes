import { PREVIEW_NONCE_HEADER, previewProof } from "@hyperframes/core/preview-proof";
export type PreviewConfigEnv = Record<string, string | undefined>;
type ConfigRequest = Pick<import("node:http").IncomingMessage, "headers" | "socket">;

function signed(config: Record<string, unknown>, req?: ConfigRequest) {
  const { localAddress: address, localPort: port } = req?.socket ?? {};
  const nonce = req?.headers[PREVIEW_NONCE_HEADER];
  const proof = address && port ? previewProof(nonce, { address, port }, config) : null;
  return proof ? { ...config, proof } : null;
}

/** The project `hyperframes preview` started this server for; none for a Studio started by hand. */
export function previewedProject(env: PreviewConfigEnv): { id: string; dir: string } | undefined {
  const { HYPERFRAMES_PREVIEW_PROJECT_NAME: id, HYPERFRAMES_PREVIEW_PROJECT_DIR: dir } = env;
  return id && dir ? { id, dir } : undefined;
}

export function previewConfigPayload(
  env: PreviewConfigEnv,
  pid = process.pid,
  version = "dev",
  req?: ConfigRequest,
): Record<string, unknown> | null {
  const previewed = previewedProject(env);
  // A Studio started by hand serves many projects: it proves only that it is this user's, never a project.
  if (!previewed) return signed({ isStudio: true }, req);

  const browserGpuMode = env.HYPERFRAMES_PREVIEW_BROWSER_GPU_MODE;
  const wrapperPid = Number(env.HYPERFRAMES_PREVIEW_WRAPPER_PID);
  const config = {
    isHyperframes: true,
    pid,
    projectName: previewed.id,
    projectDir: previewed.dir,
    serverBuildSignature: null,
    ...(browserGpuMode ? { browserGpuMode } : {}),
    ...(wrapperPid ? { wrapperPid } : {}),
    version,
  };
  return signed(config, req) ?? config;
}
