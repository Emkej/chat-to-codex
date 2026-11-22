# ADR: Progress-aware broker startup

Status: Accepted for CHANGE-016 startup follow-up, 2026-11-22.

The broker validates authoritative request files before opening its listener. Large retained histories can make that necessary recovery exceed the original fixed 20-second startup deadline, causing the initiating client to report failure while its broker is still working.

The spawning client now passes a private Node IPC channel to its broker process. During startup the child emits a throttled progress signal only after completing recovery work: scanning or cleaning an index entry, validating a source record, building a catalog batch, or processing a recovery candidate. The default deadline is a 20-second **idle** deadline, renewed only by a timely valid signal from that child. A caller-supplied `startupTimeoutMs` remains an absolute limit. The parent stops listening and disconnects its channel on success, cancellation or failure; cancellation does not kill an already-spawned broker. No persistent schema or public API changes, and progress conveys no request contents.

This allows a progressing recovery to exceed 20 seconds while retaining a bounded response when progress stops. One blocked filesystem operation or other phase that produces no progress for 20 seconds can still time out; the mechanism cannot distinguish a stalled operation from an unusually slow individual operation. Recovery still reads and validates authoritative command records before serving requests, and the writer lease and existing runtime identity checks remain unchanged. The catalog is built in yielding batches so that IPC messages can be delivered during large rebuilds.
