import { DEFAULT_CURSOR_AGENT_URL } from "@cursor-harness-provider/native";

export const PROVIDER_ID = "cursor";
/** Deliberately distinct from the installed pi-cursor API. No global API registry changes. */
export const CURSOR_NATIVE_API = "cursor-native-rust";
/** Inference route, matching the native default; api2 is the OAuth/control endpoint.
 * Same constant as native's DEFAULT_CURSOR_AGENT_URL — never a private copy. */
export const AGENT_URL = DEFAULT_CURSOR_AGENT_URL;
export const HOST_NAMESPACE = "pi:cursor-native:v1";
