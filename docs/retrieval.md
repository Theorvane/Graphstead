# Retrieval and organization

The server indexes section-aware chunks into local multilingual vectors and
combines semantic and literal keyword retrieval. Results retain source revision
and section provenance; canonical Markdown is unchanged. Graph links are derived
from note content and filtered by the same authorization/read semantics.

Search, graph expansion, backlinks and citations consider only notes the caller can
currently read, and filter them before ranking. Links never cross workspaces.

Manual organization is distinct from automatically derived suggestions. Optional
external classification remains default-off and requires explicit source consent
and server-side credentials. No provider key or private classification result is
part of this source snapshot. Synthetic acceptance checks cover retrieval,
organization policy and disabled external inference.
