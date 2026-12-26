import type { KeyboardEvent as ReactKeyboardEvent } from "react";
export function isComposing(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  // Some Korean IME commit keys report keyCode 229 after isComposing turns false.
  return native.isComposing || native.keyCode === 229;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "요청을 처리하지 못했습니다.";
}
