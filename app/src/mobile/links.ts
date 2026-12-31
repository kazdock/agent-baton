import type { Session } from "../lib/board";
import type { Card } from "./data";

export type Launcher = { label: string; url: string };
export type RemoteIds = Pick<Session, "installationId" | "projectId" | "bridgeSessionId">;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function opening(
  cards: readonly Card[],
  provider: string,
  id?: string | null,
  remote?: RemoteIds,
): Launcher | undefined {
  switch (provider) {
    case "Antigravity": {
      const { projectId } = remote ?? {};
      // The adapter reports one installation per Mac. Only the target can supply its project.
      const installationId =
        remote?.installationId && uuid.test(remote.installationId)
          ? remote.installationId
          : cards.find((card) => card.provider === provider && uuid.test(card.installationId ?? ""))?.installationId;
      // Only Remote Control paths are Universal Links on iOS, not the site root.
      if (!installationId) {
        return { label: provider, url: "antigravity://open" };
      }
      const base = `https://antigravity.google.com/r/${installationId}-v2`;
      if (id && uuid.test(id) && projectId && uuid.test(projectId)) {
        const path = encodeURIComponent(`c/${id}?project=${projectId}`);
        return { label: provider, url: `${base}?p=${path}` };
      }
      return { label: provider, url: base };
    }
    case "Claude": {
      const bridge = remote?.bridgeSessionId;
      const base = "https://claude.ai/code";
      return { label: provider, url: id && bridge && /^session_[a-zA-Z0-9]{24}$/.test(bridge) ? `${base}/${bridge}` : base };
    }
    case "Codex":
      return { label: provider, url: id && uuid.test(id) ? `codex://threads/${id}` : "codex://" };
  }
}
