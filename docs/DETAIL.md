# Archive purge

Permanently deletes sessions you have archived, instead of leaving them on disk forever.

## Why a plugin is needed

Archiving is deliberately non-destructive in DeepSeek Harness. It adds the session id to
the workspace registry's archive set, which hides the session from every list while keeping
its conversation log, its projection cache, and its place in the workspace. Neither the
workspace registry nor the session persistence backend exposes a delete operation — both
document deletion as out-of-band maintenance. Removing an archived session completely
therefore means cleaning three separate places under the harness home (`~/.dsh`, or
`$DSH_HOME` when set):

| Location | Contains |
|---|---|
| `sessions/<project>/<session-id>/` | the conversation log (`session.v4.jsonl.zstd`) |
| `session_projcache/sessions/<session-id>.json` | the projection checkpoint cache |
| `storages/workspace.json` | the archive set and workspace session lists |

## Using it

**From the sidebar.** Show archived sessions (the sidebar's view filter), then right-click
an archived session. Its menu gains a red **Delete permanently** entry, below the built-in
actions. Choosing it opens a confirmation dialog naming the session; only after you confirm
does anything get removed, and a toast reports the result.

The entry appears only for archived sessions — an active or merely unarchived session never
shows it.

**From the agent.** The plugin also adds an `archive_purge` tool:

- `dryRun: true` reports which archived sessions would be deleted, and what each occupies,
  without changing anything.
- Without `dryRun` it deletes every archived session.
- `ids` limits the work to specific archived session ids.

Both callers run the same implementation: the Host service drops the archive set and
workspace entries first, then removes the on-disk artifacts, so no surface can re-attach a
half-deleted session.

## Limitations

- The purge is not transactional. If a file is locked (for example while the session is open
  elsewhere) that path is reported as a failure and stays on disk. Re-running finishes the
  job for ids still archived.
- Only the shipped JSONL persistence backend's layout is handled. A different backend keeps
  its artifacts elsewhere and is out of scope.
- The sidebar entry is a right-click action only. There is no separate settings page.
