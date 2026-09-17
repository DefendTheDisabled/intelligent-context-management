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

---

# Third-party notices — CP-ctx-058 Phase B model tokenizer assets

The ICM product package additionally ships four vendored tokenizer vocabularies, counted by two npm
backends it declares but does not ship. Every file below is pinned by byte length and SHA-256 in
`lib/accounting/qualified-inventory.json`, which is the authority; the copies beside this file are
the licence texts those pins oblige.

## Vendored model assets

- **Kimi K3** — `moonshotai/Kimi-K3` at revision `f831ab66814297da540d832a5235f8e904f29d06`. Ships
  `assets/kimi-k3/tiktoken.model` (2,795,286 bytes). Licence: the repository's own `LICENSE`, 3,065
  bytes, SHA-256 `20c797ce19af0c17de52c6afb144644768a591c521655f5ebf5712c9850f2887`, retained here as
  `kimi-k3-License.txt`. It is **not** a standard OSI licence. It expressly includes model
  "configuration files" in "Software" and grants use, copy, modify, publish, distribute, sublicense
  and sell, conditioned on retaining the notice and on legal compliance. Two further conditions
  apply to commercial use: a Model-as-a-Service business exceeding US$20M aggregate revenue in any
  consecutive 12 months requires a separate agreement with Moonshot beforehand, and a commercial
  product exceeding 100M monthly active users or US$20M monthly revenue must prominently display
  "Kimi K3". Internal use and official or certified inference are excepted. The counting rule's
  pattern and special-token map are transcribed from the same revision's `tokenization_kimi.py`
  (16,145 bytes, SHA-256 `f28ea66e2d862a2a5814970b2ce40c2f7d8296ff09aed90a7e7def689b906944`) and
  `encoding_k3.py` (26,304 bytes, SHA-256
  `49ff03305fdc4be26867972788d36150b67f8a9e852e62bb7959d87482223676`); no Python is shipped or run.
- **GLM-5.3** — `zai-org/GLM-5.3` at revision `aca966e4e02791568aa6a4ced368624b3d897f42`. Ships
  `assets/glm-5-3/tokenizer.json` (20,217,442 bytes) and `tokenizer_config.json` (761 bytes).
  Licence: the repository's own `LICENSE`, 4,263 bytes, SHA-256
  `96e1622099fc9d6b70c9760f007d99e66d7497eec636b63c60fe208401e9170c`, retained here as
  `glm-5-3-License.txt`. Also **not** a standard OSI licence: it grants the same broad rights under
  notice and legal-compliance conditions, and requires only that a Model-as-a-Service business
  exceeding US$10B aggregate 12-month revenue pass Z.AI's security review before commercial use.
- **DeepSeek V4 Pro** — `deepseek-ai/DeepSeek-V4-Pro` at revision
  `b5968e9190ef611bbf34a7229255be88a0e937c1`. Ships `assets/deepseek-v4-pro/tokenizer.json`
  (6,367,146 bytes) and `tokenizer_config.json` (801 bytes). MIT, 1,084 bytes, SHA-256
  `f2c6c602815669d292889e5be8c802f2ed950653b77999b1584e8e6aed25d040`, retained here as
  `deepseek-v4-pro-MIT.txt`. Retain the copyright and permission notice in copies and substantial
  portions.
- **Gemma-4 E4B** — `google/gemma-4-E4B-it` at revision
  `ee0ef6023621cff504d758262d4e04895a5af4a2`. Ships `assets/gemma-4-e4b-it/tokenizer.json`
  (32,169,626 bytes) and `tokenizer_config.json` (3,082 bytes). **The pinned repository tree carries
  no `LICENSE` file** — a retained exact-revision tree response lists nine paths and none of them is
  one. Its model card declares `license: apache-2.0` and links Google's Gemma-4 licence page, which
  returned 200 and redirected to "Apache License 2.0 | Gemma" (`/gemma/apache_2`, 259,127 HTML bytes,
  SHA-256 `7c6d6cc608a14c2f3539d008dd2b177628e8cf9e249c483fe040a423171e5fee`), whose body carries the
  Apache License 2.0 terms. Google's terms page states that the older custom Gemma terms apply to the
  models listed in its appendix and that "For Gemma 4 terms, see the Gemma 4 license", so those
  earlier click-through terms are not silently imported. **The authoritative provenance is Google's
  retained page, not the backend's copy**; the Apache-2.0 text retained here as `Apache-2.0.txt` is
  the standard text that page carries. Apache-2.0 §4 requires supplying the licence, marking modified
  files, retaining pertinent notices, and carrying any NOTICE attribution — this file is that
  attribution, and no shipped file is modified.

## Backend packages

These are declared npm dependencies. ICM pins and verifies their installed bytes but does not
redistribute them.

- **`@huggingface/tokenizers` 0.2.0** — Apache-2.0, integrity
  `sha512-LidMHe1FpcSYH4vcSjXooda34pC0M8m1gmDOv7SQi6Iv+ib1zX7J3sHBCC9/3FPCkn2k1b55FneVqMRxrr99pg==`,
  tagged source commit `e480fc097a59cab66dbbe516ae8ad82d0e263c25`. It executes the three
  `tokenizer.json` vocabularies above. Its published tarball **does** carry a `LICENSE` (11,357
  bytes, SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`) but publishes
  **no `NOTICE` file**, so a local copy and this attribution are retained.
- **`tiktoken` 1.0.22** — MIT, integrity
  `sha512-PKvy1rVF1RibfF3JlXBSP0Jrcw2uq3yXdgcEXtKTYn3QJ/cBRBHDnrJ5jHky+MENZ6DIPwNUGWpkVx+7joCpNA==`.
  It executes the Kimi K3 ranks through its `tiktoken/lite` export. **Its published npm tarball ships
  no licence file of any kind** — verified in a clean install tree — so the MIT text is supplied by
  ICM instead, taken from the upstream repository at commit
  `4c8b748e07992c00386f3180af5c574b27b65139` (1,078 bytes, SHA-256
  `418cb499b436128d653d79941333a5437b7be2ea9213dcc2f04d15d5d2c51d86`), source
  `https://raw.githubusercontent.com/dqbd/tiktoken/4c8b748e07992c00386f3180af5c574b27b65139/LICENSE`,
  and retained here as `tiktoken-MIT.txt`. The inventory records this package's `license.file` as
  `null` for that reason: the obligation moves to the shipped copy rather than lapsing.

`Apache-2.0.txt` is one text discharging two distinct obligations — Gemma-4's and
`@huggingface/tokenizers`' — and is pinned by both assets. The licence closure is a union, so a
shared file is named once and every asset naming it must agree on its bytes.

## Provenance and gating

Every repository revision above was read from the public model API and every file fetched by exact
revision. All four repositories reported `gated:false` at HTTP 200 under requests carrying **no
authorization header**; anonymous direct retrieval of each shipped asset reproduced its pinned byte
length and SHA-256. No terms gate was accepted and no credential was used. A future revision that
becomes gated is a new asset identity and returns for terms review rather than inheriting this
result.

The Gemini 3.1 association is **a candidate mapping with hosted parity pending**, not an equivalence:
`googleapis/python-genai` at commit `9052efddccae9f91e699d9b76e0d5a3e032637f5` maps the exact API
model `gemini-3.1-pro-preview` to `gemma4` and thence to `google/gemma-4-E4B-it`
(`_local_tokenizer_loader.py`, 8,045 bytes, SHA-256
`eff7d8520c4656655cd42d3a7e981093fbd9cee8017db255c58df5112174df3c`). That is mapping evidence, not
server-parity evidence.

Selection evidence, conformance populations, licence retrieval records and measured costs remain in
the outer context-management repository at
`Artifacts_Agents/relay-files/2026-09-11T17-15_report_cp-ctx-058-b1-backend-selection.md`. As with
CP-ctx-053, the product runtime performs no network, Python, subprocess, package-install, or
native-ABI work.
