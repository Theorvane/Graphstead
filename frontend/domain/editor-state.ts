import type { EditorDocument } from "../contracts/wiki";
export interface EditorState {
  note: EditorDocument | null;
  raw: string;
  dirty: boolean;
  conflict: boolean;
}
export type Update<T> = T | ((previous: T) => T);
export type EditorAction =
  | { field: "note"; value: Update<EditorDocument | null> }
  | { field: "raw"; value: Update<string> }
  | { field: "dirty" | "conflict"; value: Update<boolean> };
/** Document state is independent of React and browser APIs. */
export const initialEditorState: EditorState = {
  note: null,
  raw: "",
  dirty: false,
  conflict: false,
};
function resolve<T>(previous: T, value: Update<T>): T {
  return typeof value === "function" ? (value as (previous: T) => T)(previous) : value;
}
export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.field) {
    case "note":
      return { ...state, note: resolve(state.note, action.value) };
    case "raw":
      return { ...state, raw: resolve(state.raw, action.value) };
    case "dirty":
      return { ...state, dirty: resolve(state.dirty, action.value) };
    case "conflict":
      return { ...state, conflict: resolve(state.conflict, action.value) };
  }
}
