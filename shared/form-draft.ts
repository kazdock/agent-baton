import type {
  DraftResult,
  Provider,
  RouteTarget,
  Source,
} from "../shared/transfer-types";

export type { RouteTarget };

export type SourceSelection = { provider: string; sessionId: string; scope: "since" | "latest" };
export type FormDraft = {
  sources?: SourceSelection[];
  provider: Provider | "";
  routes: Partial<Record<Provider, string>>;
  note: string;
  scope: string;
  pendingToken?: string;
  manualContent?: boolean;
};

export type SavedFormDraft = FormDraft & { revision: string };

// Draft identities survive hiding, disabling and temporarily uninstalling an adapter.

function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) &&
    !/^(baton|constructor|prototype|tostring|valueof|hasownproperty|isprototypeof|propertyisenumerable|tolocalestring)$/i.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function initialDraft(source?: Source): FormDraft {
  return {
    sources: source && [{ provider: source.provider, sessionId: source.id, scope: "since" }],
    provider: source?.defaultProvider ?? "",
    routes: source?.defaults ? { ...source.defaults } : {},
    note: "",
    scope: "since",
  };
}

export function encodeRouteValue(target: RouteTarget): string {
  return JSON.stringify(target);
}

export function parseRouteValue(value: string): RouteTarget | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (!isNonEmptyString(record.p) || !isProvider(record.pr)) {
      return null;
    }
    switch (record.k) {
      case "member":
        return isNonEmptyString(record.m)
          ? { k: "member", p: record.p, pr: record.pr, m: record.m }
          : null;
      case "new":
        return { k: "new", p: record.p, pr: record.pr };
      case "join":
      case "recent":
        return isNonEmptyString(record.s)
          ? { k: record.k, p: record.p, pr: record.pr, s: record.s }
          : null;
      case "return":
        return isNonEmptyString(record.m) && isNonEmptyString(record.slot)
          ? {
              k: "return",
              p: record.p,
              pr: record.pr,
              m: record.m,
              slot: record.slot,
            }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function parseSavedDraft(raw: string): SavedFormDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const provider = isProvider(record.provider) ? record.provider : "";
  const routes: Partial<Record<Provider, string>> = {};
  if (
    record.routes &&
    typeof record.routes === "object" &&
    !Array.isArray(record.routes)
  ) {
    for (const [key, value] of Object.entries(
      record.routes as Record<string, unknown>,
    )) {
      if (isProvider(key) && typeof value === "string") {
        routes[key] = value;
      }
    }
  }
  const note = typeof record.note === "string" ? record.note : "";
  const scope =
    record.scope === "latest" || record.scope === "ref"
      ? record.scope
      : "since";
  const revision = typeof record.revision === "string" ? record.revision : "";
  const pendingToken =
    typeof record.pendingToken === "string" && record.pendingToken.length > 0
      ? record.pendingToken
      : undefined;

  return {
    sources: Array.isArray(record.sources) ? record.sources : undefined,
    provider,
    routes,
    note,
    scope,
    ...(record.manualContent === true ? { manualContent: true } : {}),
    ...(pendingToken ? { pendingToken } : {}),
    revision,
  };
}

export function isDraftAlreadySubmitted(
  draft: FormDraft,
  source: Source,
): boolean {
  // A return handoff can move to a different group while keeping its send row.
  const send = draft.pendingToken?.match(/^(\d+:\d+):[^:]+$/)?.[1];
  if (!send) return false;
  return (
    source.confirmedTokens?.some((token) => token.startsWith(`${send}:`)) ??
    false
  );
}

export function resolveRouteForProvider(
  savedRoute: string | undefined,
  provider: Provider,
  source: Source,
): { value?: string; lostExplicitTarget: boolean } {
  const providerOptions = source.options.filter(
    (item) => item.provider === provider,
  );
  if (providerOptions.length === 0) {
    return { value: undefined, lostExplicitTarget: false };
  }
  if (!savedRoute) {
    return { value: source.defaults[provider], lostExplicitTarget: false };
  }
  if (providerOptions.some((item) => item.value === savedRoute)) {
    return { value: savedRoute, lostExplicitTarget: false };
  }

  const parsed = parseRouteValue(savedRoute);
  if (!parsed || parsed.pr !== provider) {
    // A pre-member-ID route can refer to either a linked slot or a new chat.
    return { value: undefined, lostExplicitTarget: true };
  }

  const findParsed = (predicate: (target: RouteTarget) => boolean) =>
    providerOptions.find((item) => {
      const target = parseRouteValue(item.value);
      return target !== null && predicate(target);
    });

  if (parsed.k === "member" || parsed.k === "return") {
    const sameMember = providerOptions.find(item => item.memberId === parsed.m) ??
      findParsed(target => target.k === "member" && target.m === parsed.m);
    if (sameMember) {
      return { value: sameMember.value, lostExplicitTarget: false };
    }
    return { value: undefined, lostExplicitTarget: true };
  }

  if (parsed.k === "new") {
    const fresh = providerOptions.find(item => item.kind === "new");
    if (fresh) return { value: fresh.value, lostExplicitTarget: false };
    return { value: undefined, lostExplicitTarget: true };
  }

  if (parsed.k === "recent" || parsed.k === "join") {
    const restored = providerOptions.find(item => item.sessionId === parsed.s);
    if (restored) {
      return { value: restored.value, lostExplicitTarget: false };
    }
    return { value: undefined, lostExplicitTarget: true };
  }

  return { value: undefined, lostExplicitTarget: true };
}

export type ReconciledDraftResult =
  | { action: "clear" }
  | {
      action: "keep";
      draft: SavedFormDraft;
      needsTarget: boolean;
      changed: boolean;
      lostRoute?: RouteTarget | null;
    };

export function reconcileDraft(
  draft: SavedFormDraft,
  source: Source,
): ReconciledDraftResult {
  if (isDraftAlreadySubmitted(draft, source)) {
    return { action: "clear" };
  }

  const availableProviders = new Set(source.options.map((item) => item.provider));
  const providerUnavailable =
    draft.provider !== "" && !availableProviders.has(draft.provider);
  const nextProvider: Provider | "" =
    draft.sources?.length ? draft.provider : draft.provider || source.defaultProvider;

  const nextRoutes: Partial<Record<Provider, string>> = {};
  let needsTarget = providerUnavailable;
  let lostRoute: RouteTarget | null =
    providerUnavailable && draft.provider && draft.routes[draft.provider]
      ? parseRouteValue(draft.routes[draft.provider]!)
      : null;

  if (providerUnavailable && draft.provider && draft.routes[draft.provider]) {
    nextRoutes[draft.provider] = draft.routes[draft.provider];
  }

  for (const provider of availableProviders) {
    const savedRoute = draft.routes[provider];
    const resolved = resolveRouteForProvider(savedRoute, provider, source);
    if (resolved.value) {
      nextRoutes[provider] = resolved.value;
    } else if (resolved.lostExplicitTarget && savedRoute) {
      // Preserve the lost explicit route so both display and submit keep
      // requiring reselection instead of falling back to defaults.
      nextRoutes[provider] = savedRoute;
      if (provider === nextProvider) {
        needsTarget = true;
        lostRoute = parseRouteValue(savedRoute);
      }
    } else if (provider !== nextProvider && source.defaults[provider]) {
      // Keep non-active providers ready with their current default when switching later.
      nextRoutes[provider] = source.defaults[provider];
    }
  }

  const nextScope =
    draft.scope === "latest" || draft.scope === "ref" ? draft.scope : "since";
  const nextDraft: SavedFormDraft = {
    ...draft,
    provider: nextProvider,
    routes: nextRoutes,
    scope: nextScope,
  };

  const changed = !isSameDraftContent(draft, nextDraft);
  return {
    action: "keep",
    draft: nextDraft,
    needsTarget,
    changed,
    ...(needsTarget ? { lostRoute } : {}),
  };
}

export function applyTransferResultToDraft(
  draft: FormDraft,
  result: DraftResult,
): FormDraft {
  const nextRoutes: Partial<Record<Provider, string>> = { ...draft.routes };
  if (result.pairId) {
    for (const [provider, value] of Object.entries(nextRoutes) as [
      Provider,
      string | undefined,
    ][]) {
      if (!value) continue;
      const parsed = parseRouteValue(value);
      if (!parsed) continue;
      if (
        result.memberId &&
        result.provider === provider &&
        (parsed.k === "new" || parsed.k === "recent" || parsed.k === "join")
      ) {
        nextRoutes[provider] = encodeRouteValue({
          k: "member",
          p: result.pairId,
          pr: provider,
          m: result.memberId,
        });
      } else if (parsed.p === "new") {
        if (parsed.k === "new") {
          nextRoutes[provider] = encodeRouteValue({
            k: "new",
            p: result.pairId,
            pr: parsed.pr,
          });
        } else if (parsed.k === "recent") {
          nextRoutes[provider] = encodeRouteValue({
            k: "recent",
            p: result.pairId,
            pr: parsed.pr,
            s: parsed.s,
          });
        }
      }
    }
  }
  return {
    ...draft,
    routes: nextRoutes,
    ...(result.token ? { pendingToken: result.token } : {}),
  };
}

export function isSameDraftContent(a: FormDraft, b: FormDraft): boolean {
  if (
    JSON.stringify(a.sources) !== JSON.stringify(b.sources) ||
    a.provider !== b.provider ||
    a.note !== b.note ||
    !!a.manualContent !== !!b.manualContent ||
    a.scope !== b.scope
  ) {
    return false;
  }
  const keys = new Set([
    ...Object.keys(a.routes),
    ...Object.keys(b.routes),
  ]) as Set<Provider>;
  for (const key of keys) {
    if ((a.routes[key] ?? "") !== (b.routes[key] ?? "")) return false;
  }
  return true;
}
