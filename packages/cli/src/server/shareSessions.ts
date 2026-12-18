import type { ShareService } from "../share/service.js";
import { createShareCsrf } from "./shareBoundary.js";

type SessionIdentity = Pick<
  Awaited<ReturnType<ShareService["checkSession"]>>,
  "owner" | "heygen" | "heygenApi"
>;

export function shareSessionKey(value: SessionIdentity) {
  return JSON.stringify([value.owner, value.heygen, value.heygenApi]);
}

export function createShareSessions(create: () => Promise<ShareService>) {
  const sessions = new Map<string, ReturnType<typeof session>>();
  function session() {
    let service: Promise<ShareService> | null = null;
    return {
      get: () => {
        if (service) return service;
        const started = create();
        // A failed start is not kept, so the next request tries again.
        started.catch(() => {
          if (service === started) service = null;
        });
        return (service = started);
      },
      reset: () => {
        service = null;
      },
    };
  }
  return {
    open() {
      const token = createShareCsrf().token;
      if (sessions.size >= 128) {
        const oldest = sessions.keys().next().value;
        if (oldest) sessions.delete(oldest);
      }
      sessions.set(token, session());
      return token;
    },
    get: (token: string) => sessions.get(token),
  };
}
