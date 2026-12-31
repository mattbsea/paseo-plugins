import type { NativeSyntheticEvent, TextInputKeyPressEventData } from "react-native";

export type WebKeyPressEvent = NativeSyntheticEvent<
  TextInputKeyPressEventData & {
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  }
>;

export function isSendKey(event: WebKeyPressEvent["nativeEvent"]): boolean {
  if (event.key !== "Enter" || event.shiftKey === true) return false;
  return event.isComposing !== true && event.keyCode !== 229;
}

export function isSaveKey(event: WebKeyPressEvent["nativeEvent"]): boolean {
  return (event.key === "s" || event.key === "S") && (event.metaKey === true || event.ctrlKey === true);
}
