import { randomBytes } from "node:crypto";
import { heygenApiBase } from "../auth/client.js";
import { resolveCloudAuthHeaders } from "../cloud/auth.js";
import { ApiError, DriveSyncError, LeaseLostError } from "./sync/errors.js";
import type {
  LeaseAnswer,
  LeaseHolder,
  LeasePort,
  ProjectToken,
  TokenAccess,
} from "./sync/types.js";

const ACQUIRE_TIMEOUT_MS = 10_000;

export interface DriveApi {
  mint(access: TokenAccess, cliRunId?: string): Promise<ProjectToken>;
  lease(cliRunId: string): LeasePort;
}

export const newRunId = (): string => randomBytes(12).toString("base64url");

interface ErrorBody {
  error?: { code?: string; message?: string };
  holder?: LeaseHolder;
}

export function createDriveApi(options: {
  projectId: string;
  spaceId?: string;
  fetchImpl?: typeof fetch;
}): DriveApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const project = `${heygenApiBase().url}/v1/drive/projects/${encodeURIComponent(options.projectId)}`;

  async function call(method: string, path: string, body: unknown, timeoutMs?: number) {
    const headers: Record<string, string> = {
      ...(await resolveCloudAuthHeaders()),
      "content-type": "application/json",
      ...(options.spaceId ? { "x-space-id": options.spaceId } : {}),
    };
    const reply = await fetchImpl(`${project}${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const parsed = (await reply.json().catch(() => null)) as
      | (ErrorBody & Record<string, unknown>)
      | null;
    if (!reply.ok) {
      throw new ApiError(
        reply.status,
        parsed?.error?.code ?? "error",
        parsed?.error?.message ?? "",
        parsed,
      );
    }
    return parsed ?? {};
  }

  return {
    async mint(access, cliRunId) {
      const body = cliRunId ? { access, cli_run_id: cliRunId } : { access };
      try {
        return (await call("POST", "/sync/token", body)) as unknown as ProjectToken;
      } catch (error) {
        if (error instanceof ApiError && error.apiCode === "lease_not_held") {
          throw new LeaseLostError();
        }
        throw error;
      }
    },
    lease(cliRunId) {
      const sessionId = newRunId();
      return {
        // fallow-ignore-next-line complexity
        async acquire(): Promise<LeaseAnswer> {
          try {
            const answer = await call(
              "POST",
              "/lease",
              { client_type: "cli", client_session_id: sessionId, cli_run_id: cliRunId },
              ACQUIRE_TIMEOUT_MS,
            );
            const status = answer["status"];
            const leaseId = answer["lease_id"];
            if (
              (status !== "acquired" && status !== "renewed") ||
              typeof leaseId !== "string" ||
              leaseId === ""
            ) {
              throw new ApiError(
                200,
                "bad_lease_answer",
                "The drive API sent a lease answer the CLI couldn't read.",
                answer,
              );
            }
            const ttl = Number(answer["ttl_s"]);
            return {
              kind: "acquired",
              leaseId,
              renewed: status === "renewed",
              ...(Number.isFinite(ttl) && ttl > 0 ? { ttlS: ttl } : {}),
            };
          } catch (error) {
            if (error instanceof ApiError && error.apiCode === "not_enabled") {
              throw new DriveSyncError(
                "Editing from the CLI isn't available for your workspace yet. Nothing was uploaded.",
                "edit_not_enabled",
              );
            }
            if (error instanceof ApiError && error.apiCode === "lease_held") {
              const body = error.body as ErrorBody | null;
              return { kind: "held", holder: body?.holder ?? null };
            }
            throw error;
          }
        },
        async release(id) {
          await call(
            "DELETE",
            "/lease",
            { lease_id: id, cli_run_id: cliRunId },
            ACQUIRE_TIMEOUT_MS,
          );
        },
      };
    },
  };
}
