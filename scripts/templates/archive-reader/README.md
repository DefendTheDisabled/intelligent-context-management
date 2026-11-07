# ICM archive reader

`read-archive.mjs` reads `.icmsnap` archives of ICM's debug **context snapshots**.

It is dependency-free — it imports only Node built-ins — so it runs as-is:

```
node read-archive.mjs <command> [...]
bun read-archive.mjs <command> [...]
```

## Read this first: plain snapshots can be read directly

ICM writes one snapshot per model request (in ICM 3.x, a header-format **capture**; see
[ICM 3.x captures](#icm-3x-captures)), into
`../context/<sessionID>/<ISO-ms>.json`. **While a session's snapshots are still plain `.json`
files in their own directory, you can grep them, `jq` them, or `ConvertFrom-Json` them
directly.**

The archive commands (`search`, `sessions`, `list`, `cat <archive> <snapshot>`, `extract`,
`verify`) exist for the _archived_ tier. Once a session has been idle long enough, ICM's
maintenance sweep packs that session's whole directory into a single compressed archive beside
it, in `../context/`. The snapshots are still there and still byte-exact — they are just inside
a container now, and these are the tools that open it.

The ICM 3.x capture commands (`requests`, `cat --session`, `diff`) read **both** tiers of one
session together: they list, select and compare captures whether they are plain or archived.

## The three names you will see in `../context/`

| Name                                         | What it is                                                                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<sessionID>/`                               | A live or recent session. Plain `<ISO-ms>.json` snapshots, readable directly.                                                                                                    |
| `<sessionId>.<firstKey>__<lastKey>.icmsnap`  | An archived **generation**. This is what the reader opens.                                                                                                                       |
| `<sessionId>.<firstKey>__<lastKey>.verified` | **Ignore this.** An ICM-internal recovery name — a second name for the very same file as its `.icmsnap`. Enumerating it as an archive would report every archived session twice. |

There is exactly **one** snapshot-name form, `<ISO-ms>.json` — for example
`2026-07-02T04-11-07-882Z.json`. There is no sequence suffix and no legacy form. The stem is a
fixed-width 24-character key, so plain alphabetical sorting is chronological order.

There is exactly **one** archive-name form,
`<sessionId>.<firstKey>__<lastKey>.icmsnap`, where each endpoint is the filename stem of that
generation's first and last snapshot.

A `*.part` file is an **unpublished write** — it may or may not be complete. Ignore it when
grepping; ICM never reads, publishes, or deletes one.

## The six archive commands

Run these from this directory. `--root` defaults to the sibling `../context` directory, so you
normally do not need it.

### `search` — the usual starting point

You have a symptom — a tool name, a callID, an `msgNNNN` ref, an error string, a phase
transition — and you do not know which session it lives in. `search` spans every archive and
reports session, snapshot, and matching line.

```
node read-archive.mjs search "Overflow phase entered" --since 2026-07-01 --context 2
```

`<pattern>` is a **JavaScript regular expression**, so escape regex metacharacters if you mean
them literally. `--since`/`--until` take `YYYY-MM-DD` or a full snapshot key; they use each
archive's header index to skip out-of-range archives **without decompressing them at all**.
`--session <glob>` narrows by session id (`*` and `?`). `--max N` bounds the output.
`--context N` prints N lines either side of each hit. Matching lines are marked `N:` and
context lines `N-`. A very long line — snapshots are often one long line of JSON — is reported
as a window around the match.

### `sessions` — orientation before searching

<!-- Edited by: Partner-GPT 2026-10-27T02:20-05:00 — CP-ctx-079: quarantine entries are observations, not a raw-file census. -->

```
node read-archive.mjs sessions --since 2026-06-01
```

Which sessions are archived, how many snapshots each holds, how large they are raw and
compressed, and over what dates. Header-only, so it is effectively instant across the whole
corpus; headers do not verify payloads. It also reports recorded **quarantine observations**,
unfiltered by the archive date range. These do not establish current raw-file presence or
absence of an archive. Inspect the named generation before deciding what remains unresolved.

### `list` — the step sequence inside one archive

```
node read-archive.mjs list ../context/ses_abc123.2026-07-02T04-11-07-882Z__2026-07-02T09-48-31-104Z.icmsnap
```

Snapshot keys, byte sizes, and names in order, so you can pick the snapshot bracketing an
event. Header-only.

### `cat` — one snapshot, whole, on stdout

```
node read-archive.mjs cat ../context/ses_abc123.2026-07-02T04-11-07-882Z__2026-07-02T09-48-31-104Z.icmsnap 2026-07-02T04-11-07-882Z.json | jq .
```

Byte-identical to what ICM originally wrote. Pipe it into `jq` or `ConvertFrom-Json`.

### `extract` — back to plain files

```
node read-archive.mjs extract ../context/ses_abc123.2026-07-02T04-11-07-882Z__2026-07-02T09-48-31-104Z.icmsnap ./ses_abc123
```

Restores every snapshot as a byte-identical plain `.json` file, for when you would rather use
ordinary tooling — ripgrep across files, per-file diffing, or handing the session to another
tool. With no output directory, it writes to a directory named after the generation. Every
extracted path is confined to the output directory.

### `verify` — is the archive bad, or is the reader wrong?

```
node read-archive.mjs verify ../context/ses_abc123.2026-07-02T04-11-07-882Z__2026-07-02T09-48-31-104Z.icmsnap
```

Walks the framing, checks every declared byte length, recomputes every frame's SHA-256 against
the digest recorded while the original file still existed, and regenerates the header index
from the payload to compare against the stored one. This matters because an archive outlives
its originals by several weeks, during which it is the only copy.

`verify` reports one of three outcomes:

- **PASS** — content integrity and structure both hold.
- **DAMAGED** — the stored header index is damaged but the payload is intact and fully
  recoverable. `extract`, `cat`, and `search` still work normally. The header is an index, not
  an authority: every field in it is recomputable from the payload.
- **FAIL** — a structural or content problem, naming the frame and which integrity property
  failed.

`verify` proves that every frame's bytes still hash to the digest recorded while the originals
existed. It does **not** prove those digests were correct at capture — that comes from ICM
verifying each archive against the live originals before it deletes them.

Exit codes across all commands: `0` success, `1` failure or integrity problem, `2` usage error.

## ICM 3.x captures

ICM 3.x writes one file per captured model request: a single compact JSON object,

```
{"icmSnapshot":1,"header":{…},"request":{…},"sources":{…}}
```

- **`header`** — which request this is and why it was captured: `sessionID`, `assistantMessageID`,
  `attempt`, `revision`; `capture` (`mode`, and under `management` the `reasons`: `phase`,
  `floor`); `phase` (ICM's management mode, the five management-predicate flags and the cycle,
  with `sampledAt`; **`null` means unavailable**, not work phase); `figure` (`done` with ICM's
  projected count, or `pending`, `failed`, `none`); Core's `floor` outcome; the message count.
- **`request`** — Core's final request, **redacted**. `system`, `messages`, `tools`,
  `toolChoice`, `generation`, `cache` and `promptCacheKey` are exactly what Core built. The
  `model` is a descriptor of named values (provider, model ID, route kind, base URL as scheme,
  host and path only, limits). `http` keeps only header names, query names and body keys;
  `providerOptions` only option names; any other field is `{"icm":"omitted"}`. Every redacted
  field is an object with an `"icm"` property, so searching for `"icm":` finds them all.
- **`sources`** — for each message in order, the stored row it came from (`[row]`, or
  `[row, item]` for a tool result), or `null` when Core reports none. `available: false` means
  no source map was retained for this request; every entry is then `null`.

A capture is an observation of the conversation and settings, **not a replayable wire request**.
The model, HTTP settings, provider options and every other request field outside the content
fields are written only as named values, names or an `omitted` marker, so their values (where
headers, query strings, route defaults and credentials live) are not written. What is written,
deliberately: the content fields whole, including any secret the conversation itself holds; the
descriptor's named values; and a base URL's path.

Reading one directly: the conversation is at `.request.messages`, not at the top level.

### `requests` — find the request that brackets an event

```
node read-archive.mjs requests --session ses_abc123 [--since D] [--until D]
```

One line per capture, plain and archived together, in key order: key, tier (`plain` or the
archive's name), `assistantMessageID/attempt`, revision, capture reasons, phase, cycle, figure,
message count and size. Files of another shape (ICM 2.x arrays, earlier ICM 3.x test builds) are
listed as `unrecognized`. If any file is unreadable or an invalid capture, the command prints no
listing: it names each such file on stderr and exits `1`. An archive that cannot be read is named
the same way.

### `cat --session` — one capture

```
node read-archive.mjs cat --session ses_abc123 --key 2026-07-02T04-11-07-882Z
node read-archive.mjs cat --session ses_abc123 --message msg_abc/0 --part request
```

Prints the capture's bytes. A malformed, invalid or unrecognized file is refused with exit `1`,
with or without `--part`. `--message` takes an `assistantMessageID` with an optional `/attempt`;
when it matches captures at several keys (attempts, revisions, or even byte-identical copies
written at different times), the candidates are listed and you choose one by `--key`. If an
invalid file may hold the requested capture (its header names that message with that attempt or
an unreadable one, or it cannot be read at all), the selection fails and names that file. A key
whose plain and archived copies differ, in any byte, is refused and both copies are named, by
`--key` and `--message` alike. `--part header|request|sources` prints that member's
exact bytes, only when the file is in canonical JSON form (as ICM writes it); an edited or
re-encoded file is refused with exit `1`, and plain `cat` still prints it.

### `diff` — what changed between two requests

```
node read-archive.mjs diff --session ses_abc123 <a> <b>
node read-archive.mjs diff --files A.json B.json
```

`<a>` and `<b>` are keys or `assistantMessageID[/attempt]`. Reports header differences,
request-field differences (each descriptor value by name), then messages removed, added, changed
(with an excerpt at the first difference) or moved. A message's identity is its source row and
item, counted by occurrence; a row alone is never the identity. A message without a source is
matched by content and labelled **matched by content**, which never claims they are the same row.
Two messages that both have a source are never matched by content: if the row or item changed,
they appear as removed and added even when their bytes are equal.

## These two files are ICM-owned and will be overwritten

ICM reinstalls `read-archive.mjs` and this `README.md` whenever their shipped content changes,
so **do not annotate them** — your edits will be replaced. This is deliberate: the reader must
be able to parse the archives the installed ICM writes, and a preserved README would go stale
against a changed reader and then quietly misinform.

**Put local notes in a sibling `NOTES.md` in this directory. ICM never reads, writes, or
deletes `NOTES.md`.**

If this reader meets an archive written in a newer container format than it understands, it
refuses to parse it and says so. Start OpenCode once with ICM enabled — that refreshes this
reader — and retry.
