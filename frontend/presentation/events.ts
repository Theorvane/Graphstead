import type { KeyboardEvent as ReactKeyboardEvent } from "react";
export function isComposing(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  return "nativeEvent" in event ? event.nativeEvent.isComposing : event.isComposing;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "요청을 처리하지 못했습니다.";
}
