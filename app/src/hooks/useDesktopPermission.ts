import { tr } from "../../../shared/i18n";
import { invoke } from "../lib/ipc";
import { createContext, useLayoutEffect, useEffect, useEffectEvent, useRef, useState } from "react";

type Status = { trusted: boolean; bundled: boolean };
type Guide = {
  reason: string;
  resume?: () => void;
  alternative?: { label: string; run: () => void };
  shortcut?: boolean;
};
export type PermissionControls = ReturnType<typeof useDesktopPermission>;
export const PermissionContext = createContext<PermissionControls | null>(null);

export function useDesktopPermission(onGrant: () => void, onNotice: (message: string) => void) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [guide, setGuide] = useState<Guide | null>(null);
  const pending = useRef<Guide | null>(null);
  const last = useRef<Status>(undefined);
  const generation = useRef(0);
  const reads = useRef(0);

  function present(value: Guide | null) {
    pending.current = value;
    setGuide(value);
  }
  function show(value: Guide | null) {
    generation.current++;
    present(value);
  }
  function update(next: Status) {
    const granted = next.trusted && last.current?.trusted === false;
    const action = pending.current;
    last.current = next;
    setStatus(previous => previous?.trusted === next.trusted && previous.bundled === next.bundled ? previous : next);
    setError("");
    if (granted) onGrant();
    if (next.trusted && action && (granted || action.resume || action.shortcut)) {
      present(null);
      action.resume?.();
      if (action.shortcut) onNotice(tr("元のアプリに戻り、ショートカットをもう一度押してください。"));
    } else if (!next.trusted && action) {
      setGuide(action);
    }
  }
  async function read() {
    const id = ++reads.current;
    try {
      const next = await invoke<Status>("desktop_permission");
      if (id === reads.current) update(next);
    } catch (cause) {
      if (id !== reads.current) return;
      setError(String(cause));
      setGuide(pending.current);
    }
  }
  const poll = useEffectEvent(() => {
    if (!document.hidden) void read();
  });
  useEffect(() => {
    const check = () => poll();
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    const timer = guide || !status?.trusted ? window.setInterval(check, guide ? 650 : 2500) : undefined;
    return () => {
      ++reads.current;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [!!guide, status?.trusted]);

  function requirePermission(action: Guide & { resume: () => void }) {
    show(null);
    const id = generation.current;
    pending.current = action;
    void read();
    return () => {
      if (id === generation.current) show(null);
    };
  }
  function report(cause: unknown, id: number) {
    if (id === generation.current && /アクセシビリティ|permission_denied/.test(String(cause))) {
      show({ reason: tr("画面操作に必要な許可を確認してください。") });
    }
  }
  return { status, guide, error, show, requirePermission, report, generation };
}

// A dialog or transfer row owns its request only while the same target is available.
export function usePermissionForTarget(access: PermissionControls, target: string | undefined) {
  const cancel = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => cancel.current?.(), [target]);
  return {
    ...access,
    requirePermission(action: Guide & { resume: () => void }) {
      if (target !== undefined) cancel.current = access.requirePermission(action);
    },
  };
}
