import type { WikiClient, WorkspaceService, Note } from "../contracts/wiki";

/** Platform-independent use cases. The injected client owns transport/auth. */
export function createWorkspaceService(client: WikiClient): WorkspaceService {
  return {
    async refresh() {
      const [notes, status, policy, jev] = await Promise.all([
        client("/notes"),
        client("/status"),
        client("/organization/settings"),
        client("/jev/settings"),
      ]);
      return { notes, status, policy, jev };
    },
    async save(note, body) {
      const result = await client<{ id: string }>("/notes" + (note.id ? "/" + note.id : ""), {
        method: note.id ? "PUT" : "POST",
        body: {
          title: note.title,
          body,
          ...(note.id ? { rev: note.rev } : {}),
        },
      });
      return client<Note>("/notes/" + result.id);
    },
  };
}
