# ADR: Derived request history index

Status: Accepted by user, 2026-11-22. Applies to CHANGE-016 performance follow-up.

## Context

History retains up to 30 days of patch and command records. Reading every body for the first list after a restart or mutation can exceed the observational deadline, even when only ten metadata rows are requested.

## Decision

Keep the existing request JSON files authoritative. Store a versioned, owner-only, per-record derived history index beside each store, containing only list metadata and the source file identity. Atomically replace index entries after successful source writes and rebuild entries while startup maintenance reads legacy records. Validate the source identity and index checksum before using an entry. If an entry is absent, stale, malformed or cannot be written, fall back to the source record; history reads do not repair or write state. Crash recovery never treats the index as an approval or execution authority. Existing records require no migration and rollback may discard the derived index.

## Consequences

The first startup on an existing installation still reads existing bodies to build the index, and a missing or corrupt entry can require a body read until the next maintenance or write. Patch maintenance uses indexed metadata to select candidates and rechecks their authoritative records before mutation. Command startup continues to validate authoritative records to recover running processes without relying on the derived index; matching index entries are not rewritten. Each list still checks record metadata and therefore scales with the number of files, but need not read indexed bodies. The index contains workspace identifiers, command executable and reason, so it has the same owner-only storage boundary as request records; it contains no patch, command arguments beyond the executable, or captured output.

Startup tolerates a missing or inaccessible index directory and falls back to source records. When an orphaned index entry is identified, failure to remove it is surfaced rather than silently retaining metadata beyond the source's retention. Removal deletes the derived entry first; an inaccessible index defers source deletion until cleanup can be retried, while retention visibility still applies.
