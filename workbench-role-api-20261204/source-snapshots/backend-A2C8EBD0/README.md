# Deployed backend source, 2026-12-03

This is the source snapshot for the workbench executable with SHA-256
`A2C8EBD0BA1070D9C433F20E6F0535491320F120E69818BEE31FC992E091A185`.
It preserves the backend independently of the in-progress source at the repository root.
The two browser-extension files included here are embedded by Rust at compile time.
The active browser extension is versioned separately at the repository root.

The production build uses the normal repository manifest path. A build run inside this archive is for offline checks only. Restoring this version requires comparing and applying the snapshot to the intended build root before using the existing deployment procedure.
