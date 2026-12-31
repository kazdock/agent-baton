import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { language } from "../../shared/i18n";
import { LanguageSetting } from "./components/LanguageSetting";
import { App } from "./App";
import "./styles.css";
import { installZoom } from "./zoom";

installZoom();
const root = createRoot(document.getElementById("root")!);
const ja = language === "ja";
void invoke<boolean>("python_ready").then(ready => {
  root.render(ready ? <StrictMode><App /></StrictMode> :
    <main style={{ padding: "2rem", maxWidth: "42rem" }}>
      <LanguageSetting />
      <h1>{ja ? "Python 3 の準備が必要です" : "Python 3 is required"}</h1>
      <p>{ja ? "ターミナルで次のコマンドを実行し、Command Line Tools をインストールしてください。"
        : "Run this command in Terminal to install the Xcode Command Line Tools."}</p>
      <pre>xcode-select --install</pre>
      <p>{ja ? "完了したら ⌘Q で Agent Baton を終了し、もう一度開いてください。"
        : "After installation, quit Agent Baton with ⌘Q and reopen it."}</p>
    </main>);
}).catch(error => root.render(<p role="alert">{String(error)}</p>));
