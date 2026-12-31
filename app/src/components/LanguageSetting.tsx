import { language, preference, preferenceKey } from "../../../shared/i18n";

export function LanguageSetting() {
  return <label className="language-setting">
    {language === "ja" ? "表示言語" : "Language"}{" "}
    <select aria-label={language === "ja" ? "表示言語" : "Language"} defaultValue={preference ?? "system"} onChange={event => {
      localStorage.setItem(preferenceKey, event.currentTarget.value);
      location.reload();
    }}>
      <option value="system">{language === "ja" ? "システム設定に従う" : "System default"}</option>
      <option value="ja">日本語</option>
      <option value="en">English</option>
    </select>
  </label>;
}
