# Third-party notices — CP-ctx-053 selected ordinary body counter

The ICM product package includes a count-only WebAssembly asset derived from the following pinned
material:

- **oh-my-pi / utok Claude core**, commit `c4da0d08e8275659f3e09cf381c7df7018a19025`, MIT. See `oh-my-pi-MIT.txt`.
- **ctok 1.2.0**, commit `db492d54e457a235ff62a7283d449736a7d9342e`, MIT. Its measured vocabulary supplied the compact embedded vocabulary. See `ctok-MIT.txt`.
- **xutf 1.4.0**, crates.io package SHA-256 `a14f3ca7038796715a5f5fd1c22aac21423b4f86fd9ef5585ef1744a5cfc573e`, MIT. See `xutf-MIT.txt`.
- **ruzstd 0.9.0**, crates.io package SHA-256 `a252f5e20f038fe7b4ea53e073e65398d652c864cc162fc77c56c2f13717b888`, MIT. See `ruzstd-MIT.txt`.
- **Unicode data**, Unicode 15.1/16.0-derived compatibility tables. See `Unicode-License.txt`.

The product driver is `lib/accounting/wasm-body-counter.ts`; the Phase-B research CLI
`count-body.mjs` is not imported or packaged as the driver. Durable source, generator, candidate
manifest, license provenance, and conformance evidence remain in the outer context-management
repository at commit `ec7db2bcb936b17ee6beb37643ce6d8e6ecdb73f`, under
`testing/estimator-accounting/cp-ctx-053/candidates/utok-wasm-v5/`. The product runtime requires only
the checked WebAssembly asset and standard JavaScript host APIs; it performs no network, Python,
subprocess, package-install, or native-ABI work.
