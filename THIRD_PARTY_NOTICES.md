# Third-party notices

## opencode-dynamic-context-pruning (DCP)

Portions of Intelligent Context Management derive from opencode-dynamic-context-pruning (DCP) by Daniel Smolsky (tarquinen) and contributors: https://github.com/Tarquinen/opencode-dynamic-context-pruning

DCP code from before its February 3, 2026 change to AGPL-3.0 is used under DCP's original MIT licence, reproduced below. DCP code written after that change is used under the MIT licence with Daniel Smolsky's permission, granted November 18, 2026.

```
MIT License

Copyright (c) 2025 tarquinen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Tokenizer data and counting engines

ICM's token counters ship compiled engines and packed tokenizer tables derived from third-party
material, each under its own licence. Their sources, pinned revisions and licence texts are listed
in `NOTICES.md`, with the licence files beside it: in this repository at
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md), and in a built packet at
`licenses/NOTICES.md`.

## npm packages shipped in the packet

A built packet carries three npm packages in its `node_modules/` folder and runs them:

- `@anthropic-ai/tokenizer` 0.0.4, ICM's fallback token counter. Its `package.json` says Apache-2.0,
  while the `LICENSE` file it ships, kept in the packet, is MIT text ("Copyright 2023 Anthropic,
  PBC.").
- `tiktoken` 1.0.22, which `@anthropic-ai/tokenizer` loads. MIT. The npm package carries no licence
  file, so its licence is reproduced below, from https://github.com/dqbd/tiktoken/blob/main/LICENSE.
- `gpt-tokenizer` 3.4.0, ICM's o200k token counter. MIT; its `LICENSE` file is kept in the packet.

### tiktoken

```
MIT License

Copyright (c) 2022 OpenAI, Shantanu Jain

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
