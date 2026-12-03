# CHANGE-020 preliminary prototype

On 2026-12-03 a disposable Node.js v24.15.0 WSL prototype imported the existing `OutputTail` with Node's experimental TypeScript transform and used a temporary child process. It copied the buffer directly for feasibility only; this private access is not a proposed production interface. The temporary script was deleted.

- The child emitted 1,966,092 bytes to stdout over 649.6 ms. The retained tail was 262,144 bytes, marked truncated, and ended with the final marker.
- A simulated observer disconnected for 200 ms; the child completed and the observer read a nonempty snapshot after reconnect. Four snapshots were read; the maximum local copy/decode time was 1.366 ms.
- Prototype-process CPU time was 22.5 ms and RSS delta was 10,371,072 bytes. These are one-run measurements, not end-to-end or peak-memory results. Node emitted its expected experimental-transform warning.
- This did not exercise stderr, actual broker/CLI/watch/GUI transport, terminal-read races, a real slow client, end-to-end latency, or Windows rendering. Those remain acceptance checks in CHANGE-020.
