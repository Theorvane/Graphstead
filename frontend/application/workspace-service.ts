import type { WikiClient, WorkspaceService, Note } from "../contracts/wiki";

/** Instance-wide settings belong to the instance owner; other members get none. */
function unlessForbidden<T>(fallback: T) {
  return (error: unknown): T => {
    if (error instanceof Error && "status" in error && error.status === 403) return fallback;
    throw error;
  };
}

/** Platform-independent use cases. The injected client owns transport/auth. */
export function createWorkspaceService(client: WikiClient) {
  return {
    async refresh(notesRead = client("/notes")) {
      const [notes, status, policy, jev] = await Promise.all([
        notesRead,
        client("/status"),
        client("/organization/settings").catch(unlessForbidden({ enabled: false, rev: 1 })),
        client("/jev/settings").catch(unlessForbidden(null)),
      ]);
      return { notes, status, policy, jev };
    },
    async save(note, body) {
      const result = await client<{ id: string }>("/notes" + (note.id ? "/" + note.id : ""), {
        method: note.id ? "PUT" : "POST",
        body: {
          title: note.title,
          body,
          ...(note.id ? { rev: note.rev } : note.parent_id ? { parent_id: note.parent_id } : {}),
        },
      });
      return client<Note>("/notes/" + result.id);
    },
  } satisfies WorkspaceService;
}
