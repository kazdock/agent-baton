import { invoke as call, type InvokeArgs } from "@tauri-apps/api/core";
import { backendText } from "../../../shared/i18n";
export { Channel } from "@tauri-apps/api/core";

export async function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  try {
    return await call<T>(command, args);
  } catch (error) {
    throw typeof error === "string" && !error.startsWith("{") ? backendText(error) : error;
  }
}
