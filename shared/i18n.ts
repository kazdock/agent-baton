import backendEnglish from "./backend-en.json";
import english from "./en.json";

export const preferenceKey = "baton.language";
function storedLanguage() {
  try { return localStorage.getItem(preferenceKey); }
  catch { return null; }
}
export const preference = storedLanguage();
const system = typeof navigator === "undefined" ? "ja" : navigator.language || "en";
export const language = preference === "ja" || preference === "en" ? preference : system.startsWith("ja") ? "ja" : "en";
if (typeof document !== "undefined") document.documentElement.lang = language;

// The Japanese source string doubles as a typed message key. Interpolation is
// single-pass so values such as titles and conversation text remain untouched.
type Args<Key extends string, Values extends unknown[] = []> =
  Key extends `${string}{${Values["length"]}}${string}` ? Args<Key, [...Values, unknown]> : Values;

export function tr<Key extends keyof typeof english>(key: Key, ...values: Args<Key>): string {
  return (language === "ja" ? key : english[key]).replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)]));
}

// Only translate known system messages. Never rewrite conversation text,
// serialized diagnostics, identifiers or arbitrary third-party output.
export function backendText(message: string): string {
  if (language === "ja") return message;
  if (Object.hasOwn(backendEnglish, message)) return backendEnglish[message as keyof typeof backendEnglish];
  return message
    .replace(/^(.+) で新しい会話を始めるには、(.+) のフォルダ登録が必要です。$/, (_, provider, folder) =>
      `Register ${folder === "作業フォルダ" ? "the working folder" : folder} in ${provider} to start a new conversation.`)
    .replace(/^(.+) の新規会話用の作業フォルダを確認できませんでした。$/, "Cannot verify the working folder for a new conversation in $1.")
    .replace(/^Jev の判定に失敗しました（HTTP (\d+)）。$/, "Jev evaluation failed (HTTP $1).")
    .replace(/^このフォルダに対応する (.+) プロジェクトを特定できません。$/, "Cannot identify the $1 project for this folder.")
    .replace(/^(.+) の画面構造を確認できません。$/, "Cannot verify the $1 window layout.")
    .replace(/^(.+) の (.+) から必要な項目を読み取れませんでした。$/, "Cannot read the required fields from $2 in $1.")
    .replace(/^(.+) でアーカイブを確認できません。追加の確認画面や会話の状態を確認してください。$/, "Cannot verify archiving in $1. Check for a confirmation prompt or review the conversation status.")
    .replace(/^新規会話（(.+)）$/, "New conversation ($1)")
    .replace(/^「(.+)」を認識できません。$/, "Unknown shortcut: $1")
    .replace(/^「(.+)」はアプリ内で使用しています。$/, "$1 is reserved by the app.")
    .replace(/^「(.+)」を登録できません。ほかの組み合わせを試してください。/, "Cannot register $1. Try a different shortcut. ")
    .replace(/^OpenAI 要約に失敗しました（HTTP (\d+)）。$/, "OpenAI summary failed (HTTP $1).")
    .replace(/^Keychain を(読み取れ|更新でき)ません（(-?\d+)）。$/, "Keychain error ($2).")
    .replace(/^(.+)がタイムアウトしました（(\d+)秒）。$/, "Operation timed out after $2 seconds.");
}
