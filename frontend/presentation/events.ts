import type { KeyboardEvent as ReactKeyboardEvent } from "react";
export function isComposing(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  // Some Korean IME commit keys report keyCode 229 after isComposing turns false.
  return native.isComposing || native.keyCode === 229;
}
export function errorMessage(
  error: unknown,
  translate?: (key: "errors.requestFailed" | "errors.citationAnchorTooLong") => string,
): string {
  if (error instanceof Error) {
    if ("code" in error && error.code === "CITATION_ANCHOR_TOO_LONG" && translate) {
      return translate("errors.citationAnchorTooLong");
    }
    if ("code" in error && error.code === "REQUEST_FAILED" && translate) {
      return translate("errors.requestFailed");
    }
    return error.message;
  }
  return translate ? translate("errors.requestFailed") : "Request failed";
}
