import type {
  SlashMenuRenderContext,
  SlashMenuRenderer,
  SlashMenuState,
} from "@milkdown/crepe/feature/block-edit";
import { editorViewCtx } from "@milkdown/kit/core";
import { isComposing } from "./events";

const descriptions: Record<string, string> = {
  text: "Start with plain text",
  h1: "A large section heading",
  h2: "A medium section heading",
  h3: "A small section heading",
  h4: "A fourth-level heading",
  h5: "A fifth-level heading",
  h6: "A sixth-level heading",
  quote: "Set a passage apart",
  divider: "A horizontal section break",
  "bullet-list": "An unordered list",
  "ordered-list": "A numbered sequence",
  "task-list": "Track a task with a checkbox",
  code: "Code with language and copy tools",
  table: "Organize content in rows and columns",
};

/** Crepe owns slash detection, filtering, commands and positioning. The host
 * renders its public menu state and consumes only navigation keys while open.
 */
export function renderBlockMenu(
  context: SlashMenuRenderContext,
  options: {
    label?: (item: { key: string; label: string }) => string | undefined;
    description?: (item: { key: string; label: string }) => string | undefined;
  } = {},
): SlashMenuRenderer {
  let state: SlashMenuState = { show: false, filter: "", groups: [], size: 0 };
  let active = 0;
  // Crepe constructs the plugin view before injecting its final EditorView.
  const editorDom = () => context.ctx.get(editorViewCtx)?.dom;
  const list = document.createElement("div");
  list.className = "block-command-list";
  list.id = `block-commands-${crypto.randomUUID()}`;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Insert a block");
  list.lang = "en";
  context.container.append(list);
  const hint = document.createElement("div");
  hint.className = "block-command-hint";
  hint.textContent = "↑↓ Choose · Enter Insert · Esc Keep text";
  hint.lang = "en";
  context.container.append(hint);

  function highlight() {
    for (const option of list.querySelectorAll<HTMLElement>("[role=option]")) {
      const selected = Number(option.dataset.index) === active;
      option.setAttribute("aria-selected", String(selected));
      option.classList.toggle("active", selected);
      if (selected) {
        editorDom()?.setAttribute("aria-activedescendant", option.id);
        // Scroll only the options, never the document behind the floating menu.
        const optionRect = option.getBoundingClientRect(),
          listRect = list.getBoundingClientRect();
        if (optionRect.top < listRect.top) list.scrollTop -= listRect.top - optionRect.top;
        else if (optionRect.bottom > listRect.bottom)
          list.scrollTop += optionRect.bottom - listRect.bottom;
      }
    }
  }
  function clearAria() {
    editorDom()?.removeAttribute("aria-activedescendant");
    editorDom()?.removeAttribute("aria-controls");
    editorDom()?.removeAttribute("aria-expanded");
    editorDom()?.removeAttribute("aria-haspopup");
  }
  const keydown = (event: KeyboardEvent) => {
    if (!state.show || !editorDom()?.contains(event.target as Node) || isComposing(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      context.hide();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Enter") {
      const item = state.groups
        .flatMap((group) => group.items)
        .find((item) => item.index === active);
      if (item) context.run(item);
    } else {
      active =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? state.size - 1
            : (active + (event.key === "ArrowDown" ? 1 : -1) + state.size) % state.size;
      highlight();
    }
  };
  window.addEventListener("keydown", keydown, true);
  return {
    update(next) {
      if (next.filter !== state.filter || !state.show) active = 0;
      state = next;
      list.replaceChildren();
      if (!state.show) {
        clearAria();
        return;
      }
      editorDom()?.setAttribute("aria-controls", list.id);
      editorDom()?.setAttribute("aria-expanded", "true");
      editorDom()?.setAttribute("aria-haspopup", "listbox");
      for (const group of state.groups) {
        const section = document.createElement("div");
        section.className = "block-command-group";
        section.setAttribute("role", "group");
        section.setAttribute("aria-label", group.label);
        const heading = document.createElement("div");
        heading.className = "block-command-heading";
        heading.textContent = group.label;
        section.append(heading);
        for (const item of group.items) {
          const option = document.createElement("div");
          option.className = "block-command-option";
          option.id = `${list.id}-${item.index}`;
          option.dataset.index = String(item.index);
          option.setAttribute("role", "option");
          const icon = document.createElement("span");
          icon.className = "block-command-icon";
          icon.setAttribute("aria-hidden", "true");
          // Icons come exclusively from Crepe's static built-in configuration.
          icon.innerHTML = item.icon;
          const copy = document.createElement("span");
          const title = document.createElement("strong");
          title.textContent = options.label?.(item) ?? item.label;
          const detail = document.createElement("small");
          detail.textContent =
            options.description?.(item) ?? descriptions[item.key] ?? "Insert a Markdown block";
          copy.append(title, detail);
          option.append(icon, copy);
          option.addEventListener("pointermove", () => {
            active = item.index;
            highlight();
          });
          option.addEventListener("pointerdown", (event) => event.preventDefault());
          option.addEventListener("click", () => context.run(item));
          section.append(option);
        }
        list.append(section);
      }
      highlight();
    },
    destroy() {
      window.removeEventListener("keydown", keydown, true);
      clearAria();
      list.remove();
      hint.remove();
    },
  };
}
