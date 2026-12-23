# Private runtime data

Never publish or attach the contents of `evidence/`, `runs/`, `.omega/`,
`data/`, or temporary Nightshift/Tirion directories. These can contain
prompts, source excerpts, paths, issue identifiers, logs, process metadata,
and recovery state. Treat test output, tool events, checkpoints, journals,
session stores, and generated reports as private even after filtering.

Redaction is best effort and cannot recognize every secret or private detail.
Review any proposed public summary manually and publish only a separately
prepared, sanitized summary. Do not publish raw transcripts or checkpoints.
The dashboard accepts loopback bindings only and checks Host and browser Origin headers. It has no authentication for local processes. Do not expose it through a proxy or tunnel.

New files request restrictive permissions where supported. On Windows,
configure appropriate directory ACLs and restrict access to the runtime
directory. Existing permissions and backups are not automatically changed.

Temporary directory removal is attempted in finally blocks with bounded
retries for common file-lock errors. A process crash, forced termination,
persistent lock, or access denial can leave private files behind. Inspect
and securely remove abandoned temporary directories after confirming no
process is using them. Recovery-critical state is not silently rewritten
when filtering would change it. A potentially sensitive state write is
refused and requires local investigation.

Checkpoint and workflow writes use exclusive, randomly named temporary files
in the destination directory and rename them into place. Linked directories
are rejected. This does not protect against a privileged or same-user writer
racing directory changes. Windows ACLs and filesystem rename behavior remain
platform-dependent. A failed cleanup can leave a private temporary file.

Subprocess output is bounded to 4 MiB on stdout and 1 MiB on stderr. Overflow
omits the output and prevents accepting the result. Agent result files are
also bounded. Tool events remain subprocess claims. Pairing and worktree-diff
checks corroborate consistency, but cannot prove a subprocess actually read
or edited a file. Strong provenance would require trusted tool instrumentation.

The current CLI reports both sides of tool events. Nightshift rejects these
claims as authorization for autonomous fixes and proposals, including on
recovery. An independently observed tool executor is required before this
restriction can be lifted. Worktree comparisons alone cannot establish provenance.

Prompts are written to an exclusively created file in a private temporary
directory. The process arguments contain only a reference to that file.
The agent must be able to read it under its configured workspace permissions.
Cleanup is attempted on normal and exceptional exits. Windows file ACLs,
crashes and persistent locks can leave the file behind.

The separate fix-public-summary.json contains allowlisted fields only. Its
containing runtime directory remains private and any export needs review.
