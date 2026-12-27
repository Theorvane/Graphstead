# Isolated A1 local-model fixture

This manifest records the PM-authorized existing project model for synthetic
local testing only. No model binary is distributed in this repository or image.
No production/shared cache is modified. Provisioning is separate from runtime;
runtime remains offline/local-files-only in a bounded Linux process.

## Provenance and license evidence

The [fixed Qdrant model card](https://huggingface.co/Qdrant/paraphrase-multilingual-MiniLM-L12-v2-onnx-Q/blob/faf4aa4225822f3bc6376869cb1164e8e3feedd0/README.md)
declares Apache-2.0 and identifies the artifact as a quantized ONNX port of
`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`. Its README Git blob
is `e2ebbcd42a609cdd56c946747a18f9c5fecbf454` (855 bytes).
The [linked upstream card at the observed revision](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/blob/e8f8c211226b894fcb81acc59f3b34ba3efd5f42/README.md)
also declares Apache-2.0. Neither inspected model repository lists a separate
LICENSE file. These are publisher declarations, not an invented license inferred
from the library. The [official Apache-2.0 terms](https://www.apache.org/licenses/LICENSE-2.0)
include the reproduction/use grants and redistribution/notice requirements.
This task makes unmodified private test copies and does not redistribute weights.

## Exact approved assets

Repository: `Qdrant/paraphrase-multilingual-MiniLM-L12-v2-onnx-Q`.
Fixed revision: `faf4aa4225822f3bc6376869cb1164e8e3feedd0`.
Resolve URL prefix (append only a filename from the table):
`https://huggingface.co/Qdrant/paraphrase-multilingual-MiniLM-L12-v2-onnx-Q/resolve/faf4aa4225822f3bc6376869cb1164e8e3feedd0/`.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| model_optimized.onnx | 235052644 | 634d0f66c29dc934c8fa72b8a4fe91dd4d420a22f1d82a241058d4316e659a99 |
| tokenizer.json | 17083009 | fa685fc160bbdbab64058d4fc91b60e62d207e8dc60b9af5c002c5ab946ded00 |
| tokenizer_config.json | 1416 | 0666eebf692422757e1dddf3c9fb1ded73ba3dc726c5828671fc89e45bf3609f |
| special_tokens_map.json | 964 | 8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835 |
| config.json | 673 | c8ec081fdad2df991bf5abbf18418fec7a5cdaa421f60ffb060a30040b8c376f |

Total: **252138706 bytes**. All five sizes and SHA-256 values were verified after
the scoped public download and before any loading. The files live only in a
private disposable task cache; no local/private paths are recorded here.

## Loading and remaining acceptance

Mount a verified task copy read-only. The runtime selects that exact local model
directory through FastEmbed's `specific_model_path`, sets `local_files_only=True`
and offline flags, and selects only `CPUExecutionProvider`. No mutable remote
revision, fallback download or substitute model is selected at runtime. The
projection fingerprint includes the file contents, tokenizer/config assets,
library versions, dimensions, batching, thread count and CPU/unprefixed mode.

Provisioning/hash verification is separate from native inference or full-stack
acceptance. At `27825dcac2afae5219a77c19145e19d9254d3cdd`, a bounded Linux
preflight with networking disabled and a read-only model mount produced two finite
384-dimensional synthetic vectors in 1.484 seconds. The same approved files then
supported the actual local service acceptance documented in
[the A1 contract](knowledge-loop-a1.md). This is successful small inference, not
native resource stress or atomic generation-switch evidence; remaining gates are
in [#35](https://github.com/Theorvane/Graphstead/issues/35).
All five source hashes were unchanged after testing. Receipt cleanup removed the
staged cache, containers, volumes and network; the separate original task cache
and provisioning receipt were also removed before releasing the slot. No shared
cache was changed, model binaries entered no commit/image, and no provider was
contacted. Never prune another task's volumes or cache.

## Optional acceptance-harness fixture

After PM grants the full-stack slot, pass `--model-fixture` with the approved
private task cache to `scripts/acceptance.py`. No-option behavior is unchanged.
Only an owned private `graphstead-a1-model--…/multilingual-snapshot` directly
under an approved local temporary root is accepted; relative/traversal paths,
symlink directories/files, hardlinks, missing/extra files and wrong sizes/hashes
are rejected. Every byte is hashed while copying into the new acceptance root's
`test-results/model-fixture`, which is excluded from Docker build contexts.
Both app/worker receive only that verified copy as a read-only bind mount with
host-path creation disabled. No source path or host secrets directory is mounted.

Validation/copy/mount selection occurs inside the existing receipt-cleanup
boundary before any container launch. Normal cleanup removes the copied cache
with its synthetic root; `--keep` deliberately retains it until receipt cleanup.
The original task cache remains the task owner's separate cleanup obligation.
The option never downloads, mutates a shared cache, substitutes embeddings or
changes the checked-in production Compose definition.
