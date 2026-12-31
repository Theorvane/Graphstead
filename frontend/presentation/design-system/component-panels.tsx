import React, { useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import * as Tabs from "@radix-ui/react-tabs";
import { OPTION_COLORS } from "./contrast";
import { Icon, Section } from "./ui";

const VARIANTS = [
  ["Primary", "pri", "Save page"],
  ["Secondary", "line", "Duplicate"],
  ["Ghost", "", "Cancel"],
  ["Destructive", "danger", "Delete"],
] as const;
/** Pinned states use the same rules as the real pseudo-classes in design-system.css. */
const STATES = ["Default", "Hover", "Focus", "Disabled"] as const;

export function ComponentsPanel() {
  const [name, setName] = useState("Product notes"),
    [notify, setNotify] = useState(true),
    [current, setCurrent] = useState("Workspace overview");
  return (
    <>
      <Section title="Buttons" description="Use one primary button per view.">
        <div className="ds-buttons">
          {VARIANTS.map(([label, variant, text]) => (
            <div className="ds-button-row" key={label}>
              <b>{label}</b>
              <ul>
                {STATES.map((state) => (
                  <li key={state}>
                    <button
                      type="button"
                      className={"btn " + variant}
                      data-demo={state === "Default" ? undefined : state.toLowerCase()}
                      disabled={state === "Disabled"}
                    >
                      {text}
                    </button>
                    <span>{state}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Section>
      <Section title="Fields" description="Labels stay visible. Errors say how to recover.">
        <div className="ds-fields">
          <label>
            <span>Page name</span>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            <span>Search</span>
            <span className="ds-search">
              <Icon name="search" />
              <input type="search" placeholder="Search pages" />
            </span>
          </label>
          <label>
            <span>Notebook</span>
            <input className="field" data-demo="focus" defaultValue="Research" />
            <small>Keyboard focus</small>
          </label>
          <label>
            <span>Link</span>
            <input className="field" aria-invalid="true" defaultValue="graphstead" />
            <small className="ds-error">Add https:// to the start of the link.</small>
          </label>
          <label>
            <span>Revision</span>
            <input className="field" disabled value="12" readOnly />
            <small>Set automatically</small>
          </label>
          <div className="ds-switch-row">
            <span id="ds-notify">Notify me about replies</span>
            <Switch.Root
              className="switch"
              checked={notify}
              onCheckedChange={setNotify}
              aria-labelledby="ds-notify"
            />
          </div>
        </div>
      </Section>
      <Section title="Navigation" description="Select a row to move the current marker.">
        <div className="ds-split">
          <ul className="ds-nav-demo" aria-label="Sidebar example">
            {["Workspace overview", "Delivery roadmap", "Onboarding guide", "Interview themes"].map(
              (title) => (
                <li key={title}>
                  <button
                    type="button"
                    className="ds-nav-item"
                    aria-current={current === title ? "page" : undefined}
                    onClick={() => setCurrent(title)}
                  >
                    <Icon name="note" />
                    {title}
                  </button>
                </li>
              ),
            )}
          </ul>
          <dl className="ds-legend">
            <div>
              <dt>Current</dt>
              <dd>Accent edge and icon, semibold label, selected fill</dd>
            </div>
            <div>
              <dt>Hover</dt>
              <dd>Raised fill, no color change</dd>
            </div>
            <div>
              <dt>Focus</dt>
              <dd>Two pixel ring in the focus color</dd>
            </div>
          </dl>
        </div>
      </Section>
      <Section title="Callouts" description="Use a callout when missing it would cost the reader.">
        <div className="ds-callouts">
          {(
            [
              ["note", "info", "Pages stay as plain Markdown, so you can export them at any time."],
              ["ok", "in", "Your changes are saved and ready to search."],
              ["warn", "warn", "This page changed somewhere else. Your edits are still here."],
              ["x", "danger", "Deleting a page also removes its links from other pages."],
            ] as const
          ).map(([icon, tone, text]) => (
            <p key={tone} style={{ background: `var(--${tone}-soft)` }}>
              <span style={{ color: `var(--${tone})` }}>
                <Icon name={icon} />
              </span>
              {text}
            </p>
          ))}
        </div>
      </Section>
      <Section title="Tags and options" description="Collection options use eight quiet hues.">
        <div className="ds-tag-groups">
          <div>
            <h3>Tags</h3>
            <p>
              <span className="tag">planning</span>
              <span className="tag auto">
                <Icon name="auto" />
                suggested
              </span>
              <span className="tag kw">word match</span>
              <span className="tag se">related</span>
              <span className="tag warn">outdated</span>
            </p>
          </div>
          <div>
            <h3>Options</h3>
            <p>
              {OPTION_COLORS.map((color) => (
                <span key={color} className={`property-option color-${color}`}>
                  {color[0].toUpperCase() + color.slice(1)}
                </span>
              ))}
            </p>
          </div>
        </div>
      </Section>
    </>
  );
}

const ROWS = [
  ["Block editor polish", "In progress", "High", "Mina", "Jan 8"],
  ["Citation previews", "To do", "Medium", "Theo", "Jan 15"],
  ["Import from Markdown", "Done", "Low", "Ari", "Dec 18"],
  ["Sidebar keyboard model", "Done", "Medium", "Mina", "Dec 12"],
  ["Graph filters", "To do", "Low", "Noor", "Jan 22"],
] as const;
const STATUS_COLOR: Record<string, string> = {
  "To do": "gray",
  "In progress": "blue",
  Done: "green",
};
const PRIORITY_COLOR: Record<string, string> = { High: "red", Medium: "yellow", Low: "gray" };
const Status = ({ value }: { value: string }) => (
  <span className={`property-option color-${STATUS_COLOR[value]}`}>{value}</span>
);
const Priority = ({ value }: { value: string }) => (
  <span className={`property-option color-${PRIORITY_COLOR[value]}`}>{value}</span>
);

function CollectionPattern() {
  return (
    <Tabs.Root defaultValue="table" className="ds-frame col-shell ds-col-shell">
      <div className="col-header">
        <h3 className="col-title-input">Product roadmap</h3>
        <div className="col-tabbar">
          <Tabs.List className="col-view-tabs" aria-label="Collection view">
            {(
              [
                ["table", "Table", "table"],
                ["board", "Board", "folder"],
                ["list", "List", "list"],
              ] as const
            ).map(([value, label, icon]) => (
              <Tabs.Trigger key={value} value={value} className="col-view-tab">
                <Icon name={icon} />
                {label}
              </Tabs.Trigger>
            ))}
          </Tabs.List>
        </div>
      </div>
      <Tabs.Content value="table" className="col-canvas">
        <div className="col-table-wrap" role="region" aria-label="Roadmap table" tabIndex={0}>
          <table className="col-table">
            <thead>
              <tr>
                <th className="col-col-title">Name</th>
                <th>Status</th>
                <th>Priority</th>
                <th>Owner</th>
                <th>Due</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map(([title, status, priority, owner, due]) => (
                <tr key={title}>
                  <td>{title}</td>
                  <td>
                    <Status value={status} />
                  </td>
                  <td>
                    <Priority value={priority} />
                  </td>
                  <td>{owner}</td>
                  <td className="col-num">{due}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Tabs.Content>
      <Tabs.Content value="board" className="col-canvas">
        <div className="col-board" role="region" aria-label="Roadmap board" tabIndex={0}>
          {Object.keys(STATUS_COLOR).map((status) => {
            const cards = ROWS.filter((row) => row[1] === status);
            return (
              <section className="col-board-col" key={status} aria-label={status}>
                <div className="col-board-col-head">
                  <Status value={status} />
                  <span>{cards.length}</span>
                </div>
                <div className="col-board-cards">
                  {cards.map(([title, , priority, owner, due]) => (
                    <article className="col-card" key={title}>
                      <b>{title}</b>
                      <div className="col-card-props">
                        <Priority value={priority} />
                        <span>{owner}</span>
                        <span className="col-num">{due}</span>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      </Tabs.Content>
      <Tabs.Content value="list" className="col-canvas">
        <ul className="col-list">
          {ROWS.map(([title, status, , , due]) => (
            <li className="col-list-row" key={title}>
              <span className="col-list-title">{title}</span>
              <span className="col-list-meta">
                <Status value={status} />
                <span className="col-num">{due}</span>
              </span>
            </li>
          ))}
        </ul>
      </Tabs.Content>
    </Tabs.Root>
  );
}

function AssistantPattern() {
  const [prompt, setPrompt] = useState(""),
    [open, setOpen] = useState(false);
  return (
    <div className="ds-frame ds-assistant">
      <div className="agent-panel">
        <div className="agent-quick-chips">
          {["Summarize", "Improve writing", "Suggest links"].map((action) => (
            <button
              type="button"
              className="agent-chip"
              key={action}
              onClick={() => setPrompt(action + " on this page")}
            >
              {action}
            </button>
          ))}
        </div>
        <div className="agent-stream">
          <div className="agent-msg-user">
            <p className="agent-user-bubble">What is left before the roadmap review?</p>
          </div>
          <div className="agent-msg-assistant">
            <div className="agent-steps-box">
              <button
                type="button"
                className="agent-steps-toggle"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                <span className="agent-step-ok">
                  <Icon name="ok" />
                </span>
                Read 2 pages
                <span className="agent-mode-tag">On this device</span>
              </button>
              {open && (
                <ul className="agent-steps-list">
                  <li>Delivery roadmap</li>
                  <li>Meeting decisions</li>
                </ul>
              )}
            </div>
            <p className="agent-answer-body">
              Two items are open: citation previews and graph filters. Citation previews are due
              first, on January 15.
            </p>
            <div className="agent-cites">
              {["Delivery roadmap", "Meeting decisions"].map((title, index) => (
                <button type="button" className="agent-cite-pill" key={title}>
                  <span className="agent-cite-num">{index + 1}</span>
                  {title}
                </button>
              ))}
            </div>
            <div className="agent-msg-actions">
              <button type="button" className="btn pri">
                Insert into page
              </button>
              <button type="button" className="btn">
                Copy
              </button>
            </div>
          </div>
        </div>
        <form className="agent-composer" onSubmit={(event) => event.preventDefault()}>
          <label className="vh" htmlFor="ds-assistant-prompt">
            Ask about your workspace
          </label>
          <textarea
            id="ds-assistant-prompt"
            className="agent-composer-input"
            rows={2}
            placeholder="Ask about your workspace"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
          <div className="agent-composer-bar">
            <span>Entire workspace</span>
            <button
              type="submit"
              className="agent-send-btn"
              aria-label="Send"
              disabled={!prompt.trim()}
            >
              <Icon name="up" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function PatternsPanel() {
  return (
    <>
      <Section
        title="Collections"
        description="Sample data. Switch views to compare how the same items read."
      >
        <CollectionPattern />
      </Section>
      <Section
        title="Assistant"
        description="Sample conversation, nothing is sent. The answer card carries its sources and one primary action."
      >
        <AssistantPattern />
      </Section>
      <Section title="Page" description="Title, quiet metadata, then an even reading rhythm.">
        <div className="ds-frame ds-page-demo">
          <p className="ds-type-title">Workspace overview</p>
          <div className="page-metadata">
            <span>141 source words</span>
            <span>Revision 3</span>
            <span className="tag">planning</span>
          </div>
          <div className="md">
            <p>Graphstead keeps every idea as plain Markdown and connects related pages.</p>
            <blockquote>Write first. Structure appears as pages reference each other.</blockquote>
            <p>
              Read the <span className="ds-link">Delivery roadmap</span> or run{" "}
              <code>make check</code>.
            </p>
          </div>
        </div>
      </Section>
    </>
  );
}
