import { tr } from "../../../shared/i18n";
import { useEffect, useState } from "react";
import { invoke } from "../lib/ipc";

const recent = new Map<string, unknown>();

// A stale response must never populate the next session's inspector.
export function usePreview<T>(query: object | null, refreshAttempt = 0) {
  const key = query && JSON.stringify(query);
  const [state, setState] = useState<{key: string; value?: T; error?: string}>();
  useEffect(() => {
    if (!key) return;
    const payload = JSON.parse(key);
    const cacheable = payload.operation === "session_preview" && !payload.live && !!payload.updated;
    if (cacheable && recent.has(key)) {
      const value = recent.get(key) as T;
      recent.delete(key);
      recent.set(key, value);
      setState({key, value});
      return;
    }
    let active = true;
    const requestId = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      invoke<T>("board_preview", { requestId, query: JSON.parse(key) }).then(
        value => {
          if (!active) return;
          if (cacheable) {
            recent.set(key, value);
            if (recent.size > 24) recent.delete(recent.keys().next().value!);
          }
          setState({ key, value });
        },
        () => { if (active) setState({ key, error: tr("プレビューを取得できません") }); },
      );
    }, 80);
    return () => {
      active = false;
      clearTimeout(timer);
      void invoke("cancel_transfer_form", { requestId }).catch(() => {});
    };
  }, [key, refreshAttempt]);
  return state?.key === key ? state : undefined;
}
