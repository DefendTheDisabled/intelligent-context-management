# ICM versus compaction: an exploratory replay study (October 2026)

## Summary

**The mechanism.** With ICM (Intelligent Context Management), the agent doing the work decides what serves that work and keeps it, verbatim or as extracts and summaries, and it compresses, distills or prunes what it judges spent. OpenCode's built-in compaction works differently. On the build tested, a separate pass summarizes older history, cutting each tool output it is given at 2,000 characters, and keeps a recent tail verbatim; each later compaction rewrites the previous summary. This study asks whether that difference shows up in what the agent still holds after several management cycles.

**What we did.** We replayed four recorded harness-development sessions, two by Claude Opus 5.5 and two by GPT-6.1-Sol. At each of the six points where the agent had managed its context with ICM, we also ran OpenCode's compaction on a text-and-tool reconstruction of the same history. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered questions about pertinent session material from each resulting context.

**What we found.** After three and after six management cycles, in all four sessions and against both compaction variants, the agent using ICM held markedly more of the pertinent material in context, answerable without re-reading. The comparator was stock-prompt compaction of a reasoning-free reconstruction, forced at ICM's own management points. At the 6th point the family means were:
- Claude: 93.6% for the agent using ICM, against 45.2% and 63.3% for the two compaction variants;
- GPT: 93.0%, against 40.9% and 43.4%.

The lead held under blind re-adjudication and a compaction-favouring scoring bound (§4.2). It was largest where the two mechanisms differ most, and where the questions deliberately concentrated: older material, and values deep in long tool outputs (§4.1).

**What we expect it means.** With ICM, what the agent judges it needs can stay in its context instead of being summarized away, and in this study the pertinent material largely did. So we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference from the mechanism and these results; the study did not measure task performance directly, and larger contexts carry costs of their own (§5).

**Scope.** This is an exploratory replay of four purposively selected sessions, not a formal benchmark.
- **The question mix.** It deliberately favoured older material and values beyond the 2,000-character cut, where compaction is most at risk, so the magnitudes depend on it. At the 6th point, on recent visible material, the Claude lead over the enlarged-tail variant was about 5 points.
- **The comparator.** Compaction was not run at its natural trigger, and it never saw the session's reasoning.
- **The reader** could not re-read files.
- **Size.** ICM's contexts were larger, and larger contexts may explain some of the lead. At the first point, in the three cases within the size tolerance, the size-matched compaction variant won once, tied once and nearly tied once. For Claude it was within tolerance at the 3rd point and just outside it at the 6th; the later GPT comparisons are confounded with size.
- **Repeated rewriting.** The study shows the lead after three and six cycles. It could not isolate the specific mechanism of loss from compaction rewriting its summary repeatedly (§4.6).

Two independent methods audits found no invalidating defect in this bounded replay, and this report uses their narrower wording throughout. §8 lists what a formal benchmark would need.

## 1. The question

**With ICM**, the agent itself decides, by its judgment of the work ahead, what to keep raw, extract, distill, compress into a summary block or prune. What it keeps can carry forward verbatim, without being rewritten at every cycle, until the agent chooses to manage it again.

**OpenCode's compaction**, on the build tested, replaces older history with a model-written summary and keeps a small verbatim tail of recent messages. Before summarizing, it cuts each earlier tool output at 2,000 characters. Each later compaction updates the previous summary.

**Why several cycles.** An earlier single-transform pilot (§9.1) found no average advantage for ICM over a size-matched summary plus verbatim tail. The working hypothesis for this study was that the two approaches differ across cycles. The study measured the difference after three and six cycles, but could not isolate the specific mechanism of loss from repeated rewriting (§4.6).

**The question as tested.** At successive management points in real sessions, how much pertinent material does each representation hold that a reader with no tools can answer from?

**Terms used below:**
- a *replay* uses the recorded sequence of the original work rather than re-running the working agent;
- an *arm* is one context variant given to the reader;
- a *checkpoint* is a point where ICM offers the agent an assessment of its context, as opposed to a *capacity entry*, where management opens because context is near its limit;
- *frozen* scores are the original, locked scores; every later figure is a labelled sensitivity beside them.

## 2. Design

### 2.1 Sessions

The sessions are four recorded harness-development sessions: agents doing engineering work on our own agent harness, across two projects. Each has at least six ICM management points, and the first six were replayed.

| Label | Model | ICM mode |
|---|---|---|
| Claude session 1, Claude session 2 | Claude Opus 5.5 | compact |
| GPT session 1, GPT session 2 | GPT-6.1-Sol | optimize |

ICM's *compact mode* is one of ICM's own management modes. It is not OpenCode's compaction.

**How they were chosen.** A shortlist of 18 Claude and 21 GPT candidates came from an outcome-free filter: a recent ICM build, at least five management events, and work not about ICM itself. The study's author then picked the four:
- one Claude session had been the feasibility worked example and a pilot event;
- one GPT session replaced two earlier candidates, to match the current build era and a single recording process;
- the remaining two balanced the two projects.

No ranking of the other candidates was recorded, and the four were not drawn at random. Before questions were written, qualification inspected where ICM kept material in two sessions and computed ICM's sizes and management patterns in all four; no result from this replay existed then. Reusing a pilot session means the sample was not wholly untouched. Eligibility requires that management occurred, so sessions where ICM never managed are excluded by construction.

**Counterevidence to outcome-based selection.**
- In the pilot, the agent using ICM had lost the reused Claude session's event to the size-matched compaction variant.
- One GPT session was kept although qualification showed that 55 of 68 traced early identifiers carried at its first point were gone by its second.

### 2.2 Arms and controls

- **ICM.** The recorded post-management context at each point, rendered for the quiz without reasoning.
- **C-prod.** OpenCode's compaction run on a reconstruction of the same history's text and tool calls, without reasoning or management-only calls: stock prompt, default verbatim tail, production effort. These are production *settings*, not the production pipeline (§2.4).
- **C-match.** The same, with only the budget for verbatim recent text enlarged toward ICM's net size.
  - Each compaction arm generated its own summaries. The experiment changed only the rules for retaining the verbatim tail, not the summarization prompt or procedure.
  - The target was ICM's net size: estimated tokens excluding the shared start block and the verified duplicate text that management calls leave behind. The tail budget at each point was that target minus the size of C-prod's summary at the same point.
  - From the second point, the enlarged tail was capped below the material appended since the previous compaction. In an uncapped dry run on the study's host build, with a mock model, a tail reaching back across an earlier compaction made the host anchor the next update on an *older* summary, dropping a generation. The scored run had no stale anchors. The cap leaves C-match smaller than ICM, especially on GPT.
  - Achieved sizes are reported as they came out and were never regenerated to fit. Within ±15% of the target counts as matched; size ratios in §4.5 use this net basis, not the gross ranges in the headline tables.
- **Shared start block.** Each session's stored start-of-session state, 33–46K estimated tokens, was kept outside every compaction and given identically to every arm of that session.
- **Controls:**
  - *ceiling*: each item's source evidence;
  - *floor*: the start block only;
  - *recency*: the start block plus the latest segment, raw;
  - *ICM-net*: ICM's context minus the verified duplicate text.
- **Summarizer.** Each session's own model family: Opus 5.5 at maximum effort, or GPT-6.1-Sol.
  - There were 48 accepted compactions, and all finished normally.
  - All 40 after the first point updated the latest preceding summary.

### 2.3 Cadence: forced at ICM's points

Compaction ran at each of ICM's six management points, not where it would fire on its own.

- **Claude.** All 12 points were ICM checkpoint entries at 410,875–632,067 tokens, 42–65% of ICM's 968,000-token usable window. OpenCode's own automatic compaction fires near its usable limit, about 872K tokens for Opus 5.5. These entry sizes were all below that configured trigger, so by the first point automatic compaction would not yet have run.
- **GPT.**
  - 8 of the 12 points were capacity entries at 440–480K tokens of a 492K usable window. The recorded first GPT entry was near the trigger; the other first entry's size is unrecorded.
  - The other 4 were checkpoints at 323–426K.
- **Naturally triggered compaction was not tested.** The Opus auditor estimated about 2–3 natural compactions per session over these spans, against the 6 run here. That is an estimate, not a count; establishing one needs a replay with the host's own trigger accounting.

Two views of what forced cadence does were recorded.
- **The study's operator** held that:
  - compacting at ICM's points still captures the repeated lossy rewriting at issue;
  - a later trigger leaves more history for a single pass to summarize, which gives that pass more material it might lose, though not everything old needs to persist;
  - long work compacts many times anyway;
  - many users compact proactively to stay around 200–400K tokens.
- **The auditors' counterpoint:**
  - before a natural trigger, raw history is kept with no loss, so forcing an earlier lossy step removes compaction's main retention advantage;
  - forcing also cuts the other way: it gives compaction smaller histories to summarize, at breakpoints ICM chose.

Neither view is a measured counterfactual. This study estimates the comparison **when compaction is applied at the same points**.

### 2.4 What the compactor saw

- **No reasoning.** On the host build tested, the production compaction path can forward the session's reasoning parts to the summarizer; the compaction arms received none.
  - The reconstruction also omits management-only narrative and calls.
  - ICM's products were made by the working agent with its deliberation available. Leaving reasoning out of the reader's input for every arm therefore does not equalize what each representation drew on.
  - The direction favours ICM; the magnitude is unknown. A reasoning-as-text sensitivity was not run.
- **The stock prompt.** It was used because our harness's own compaction prompt applies only in projects with its state system.
  - The stock prompt asks for constraints, decisions, critical facts and exact identifiers.
  - In the pilot, the harness-prompt arm scored 74.2% against stock's 76.9% over three events. This study did not vary the prompt, so its effect here is unknown.

### 2.5 The reader

- **Who read.** A fresh Claude Opus 5.5 at xhigh effort, with every tool denied.
- **How it answered.** It was asked to abstain rather than guess, and to say where an answer could be found. A *pointer* (a statement of where the answer could be retrieved) earned no credit.
- **What was quizzed.** Three reader samples for each main-arm context at the 1st, 3rd and 6th points, plus control calls: 140 calls and 2,785 graded answers.

This measures what a context holds, answerable without re-reading, not what the work could recover with tools. In the study's required wording, it measures **Opus recovery from Claude-generated against GPT-generated contexts**: the same Opus reader compared ICM with compaction within each source family. It is not a comparison of Claude and GPT as readers.

### 2.6 Questions

**Who wrote them.** There are 109 frozen items, 27 or 28 per session, written by eight GPT-6.1-Sol writers.
- **What the writers saw:** source-quoted timelines of each session's goals and constraints, and slices of the raw non-management stream, later segments included.
- **What they did not see:** the ICM contexts, the compaction outputs, or any annotation of what later work used. They were told not to choose items by observed later use, though they could infer use from the stream.

**What each item records:**
- its originating evidence;
- when the answer became knowable;
- the later goal that makes it pertinent;
- any later change to it.

Four blind key audits checked the answer keys against the evidence.

**Pertinent against incidental.** Items were *labelled* pertinent if, on the session's goal-and-constraint timeline, later goals depend on them, and incidental if not. Releasing incidental material is appropriate management, not loss. Within each cell:
- an item counts only at points where its ceiling, the source evidence alone, earned at least 0.75 credit;
- its class is judged at that point;
- three GPT items stop being pertinent before the 6th point and are excluded there.

**The mix was steered on purpose.** The writers' brief said "Prefer early material" and "Include some values that appear only deep inside a long tool output, past its first 2,000 characters", which is exactly where compaction cuts. It also asked one writer per session for 10–14 items from the first segment alone. Separately, the writers' file reader truncated lines over 2,000 characters, so selection may lean away from long single-line content.

### 2.7 Grading and scores

Twelve fresh GPT-6.1-Sol grader sessions were used, one per session and point. Responses were shuffled under random codes, and the map of arms was withheld.
- **Objective items** are scored by regular expressions, with the grader as an agreement check. Seven answers the grader disputed were scored wrong; §4.2 re-adjudicates them.
- **Other items** are scored from the grader's judgment of each key element.

A score is the share of available credit on eligible items, with partial credit for partial answers and none for a pointer. It is averaged over reader samples within each session, then equally over the two sessions of a family.

### 2.8 Gate

The instrument had to pass before results were read, and it passed:
- the ceiling answered 100% of objective items (80% required);
- the floor scored 2.0% (25% allowed);
- the grader agreed with the regular expressions on 98.2% of 1,083 answered objective responses;
- every compaction and quiz slot was complete.

One item failed its ceiling at the first point and is excluded there. Keeping it would lower the Claude C-match score at that point from 83.3% to 78.3%, so the filter helps compaction.

These are checks of this run, not proof of general scorer reliability.

## 3. Primary results (frozen)

Pertinent recall by family. Sizes are thousands of estimated tokens (characters ÷ 4), including the 33–46K start block.

| Family | Point | Agent using ICM | C-prod | C-match |
|---|---|---|---|---|
| Claude | 1st | 91.9% (56–57K) | 79.4% (39–57K) | 83.3% (39–53K) |
| | 3rd | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| | 6th | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 1st | 100% (206–267K) | 49.8% (42–51K) | 99.2% (191–250K) |
| | 3rd | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| | 6th | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

Eligible pertinent items per family were 19, 28 and 43 (Claude) and 21, 28 and 39 (GPT) at the three points.

**Per session,** pertinent recall in % (agent using ICM / C-prod / C-match):

| Session | 1st | 3rd | 6th |
|---|---|---|---|
| Claude session 1 | 95.0 / 70.0 / 66.7 | 97.4 / 57.7 / 48.7 | 95.2 / 52.3 / 75.8 |
| Claude session 2 | 88.9 / 88.9 / 100 | 91.1 / 62.2 / 64.4 | 92.1 / 38.1 / 50.8 |
| GPT session 1 | 100 / 69.7 / 100 | 92.9 / 35.7 / 64.3 | 90.0 / 47.5 / 50.0 |
| GPT session 2 | 100 / 30.0 / 98.3 | 83.3 / 21.4 / 42.9 | 95.9 / 34.2 / 36.8 |

**Reading the tables:**
- **Where ICM leads, and where not.** At the 3rd and 6th scored points, the agent using ICM led in every session against both variants. At the 1st point the results are mixed (§4.5).
- **Across cycles.** Only three of the six points were scored. At those three, the family means for ICM ranged from 88.1% to 100%, with one session as low as 83.3%. Both compaction arms declined from the 1st point to the 3rd; C-match on Claude and C-prod on GPT recovered partly at the 6th.
  - These are snapshots of a growing item set, and the gaps are not monotonic.
  - They do not measure loss accumulated through repeated rewriting.
- **Sizes.** Net of the start block, C-prod held about 4–17K tokens: a 3.3–10.2K-token summary and a short tail. ICM held 11–228K.
- **Management patterns**, described from two sessions per mode at the scored points, and not a ranking of models or modes:
  - compact-mode Claude consolidated history into blocks phase by phase, keeping its contexts at 56–169K;
  - optimize-mode GPT kept much more raw material, at 175–267K, and refined it with distillations.
- **Incidental items, descriptive only.** C-prod answered none of the 18 incidental items; every one is a small fact from a tool output. The ICM contexts answered 0–12.5% of them (Claude) and 25–50% (GPT). At the 6th point, three of the four incidental items ICM answered were recent. The incidental items were not matched to the pertinent ones in form or source, so their difference does not measure judgment.
- **First-point misses**. Of the 52 items the ceiling answered at the 1st point, classified by where C-prod's first summarizer could see them:
  - on items visible in that summarizer's input, the reader missed 50.0% of available credit from C-prod;
  - on items lying past the 2,000-character cut, it missed 75.5% from C-prod and 44.4% from the agent using ICM; some of those items the agent had released, and others came from outputs it had compressed;
  - no credit was missed on items in C-prod's verbatim tail, whether read from C-prod or from ICM, or on items in C-match's own tail.

  More than half of this set lay outside the first compactor's view. That reflects the brief, not the distribution of needed facts in ordinary work.
- **The agent's choices**, in a traceable subset of 47 of the 107 items asked, which is not representative:
  - compact-mode Claude put pertinent values into compressed blocks, and the reader recovered them at 90–100%, against 36–67% from C-prod's rewriting of the same history;
  - optimize-mode GPT kept pertinent material raw;
  - both agents released incidental items, and released pertinent items rarely. At the 1st point the Claude agent released two pertinent items, which the reader then recovered at 25% against C-prod's 100%: a real cost of that choice.

## 4. Sensitivities (labelled; the frozen result above is unchanged)

Gaps below are in percentage points.

### 4.1 Where the lead lies: visibility, age and origin

*Hidden* means the item's source starts at or past the 2,000th character of a tool output. *Segment* is the stretch of the session, between management points, that the item came from.

Pertinent recall in %, pooled within each family (n = eligible items):

| Family | Point | Stratum | n | ICM | C-prod | C-match |
|---|---|---|---|---|---|---|
| Claude | 3rd | hidden | 9 | 81 | 35 | 35 |
| | 3rd | visible | 19 | 100 | 72 | 68 |
| | 6th | hidden | 12 | 80 | 8 | 36 |
| | 6th | visible | 31 | 99 | 60 | 74 |
| | 6th | segment 1 | 19 | 95 | 37 | 50 |
| | 6th | segments 4–6 | 17 | 95 | 62 | 85 |
| | 6th | visible and segments 4–6 | 14 | 98 | 75 | 93 |
| GPT | 3rd | hidden | 15 | 93 | 13 | 47 |
| | 3rd | visible | 13 | 82 | 46 | 62 |
| | 6th | hidden | 18 | 94 | 28 | 33 |
| | 6th | visible | 21 | 92 | 52 | 52 |
| | 6th | segment 1 | 18 | 90 | 25 | 28 |
| | 6th | segments 4–6 | 16 | 100 | 72 | 69 |
| | 6th | visible and segments 4–6 | 11 | 100 | 82 | 73 |

**The item mix at the 6th point:**

| Family | Hidden | From segment 1 |
|---|---|---|
| Claude | 28% | 19 of 43 |
| GPT | 46% | 18 of 39 |

**Recent visible material, 6th point, per session,** recall in %:

| Session | n | ICM | C-prod | C-match |
|---|---|---|---|---|
| Claude session 1 | 9 | 96 | 72 | 100 |
| Claude session 2 | 5 | 100 | 80 | 80 |
| GPT session 1 | 6 | 100 | 100 | 100 |
| GPT session 2 | 5 | 100 | 60 | 40 |

- **Visible items only.** On these, the agent using ICM still led both variants in all four sessions at the 3rd and 6th points.
- **Recent visible material.**
  - The Claude family lead over C-match is about 5 points.
  - Against C-match it is reversed in Claude session 1 and zero in GPT session 1, which also ties C-prod.
- **Strata.** The agent using ICM led C-prod in every pooled family-level visibility and age stratum at the 3rd and 6th points. Some finer strata tie, such as Claude's single agent-text item at the 3rd point.
- **Where the near-size Claude lead lies.** Mainly in older material and in values past the cut, so the size of every gap depends on the mix.

**Historical against governing values,** 6th point, recall in % (ICM / C-prod / C-match). A *historical* item asks for a value as first established; a *governing* item asks what governs now.

| Family | Historical | Governing |
|---|---|---|
| Claude | 90 / 31 / 59 (n=26) | 100 / 68 / 71 (n=17) |
| GPT | 86 / 32 / 47 (n=19) | 99 / 50 / 40 (n=20) |

**By where the item came from,** 6th point, recall in %. These are the displayed origin groups; for Claude they cover 42 of the 43 eligible items.

| Origin | Claude | GPT |
|---|---|---|
| user or directing-agent turns | 100 / 63 / 69 (n=16) | 100 / 67 / 50 (n=12) |
| tool outputs | 89 / 36 / 61 (n=22) | 91 / 26 / 39 (n=23) |
| the agent's own text | 92 / 38 / 50 (n=4) | 83 / 50 / 50 (n=4) |

The difference is therefore not only ICM's verbatim protection of user turns.

### 4.2 Scoring: blind re-adjudication and a compaction-favouring bound

**Why.** The frozen scoring could erase content a reader did know:
- an answer marked "not in context" scored zero even when it stated part of the answer;
- a correct value stated with doubt was scored as a contradiction;
- literal regular expressions could miss correct paraphrases.

**The rule.** A written rule was committed before the adjudicator was dispatched, 22 seconds earlier, and its hash was checked at ingest. That was **after** the frozen results and the audits, so this is a post-result sensitivity, not a pre-registration of the study. The rule:
- judges each key element separately;
- counts a stated value even when hedged;
- records uncertainty rather than treating it as contradiction;
- gives no credit for a location;
- requires identifiers exactly but accepts meaning in any wording;
- scores incompatible alternatives zero.

**The packet.** It held 62 responses from every arm, stripped of arm, point and sample, shuffled and coded:
- 42 non-empty "not in context" answers;
- 7 hedged-correct answers zeroed by the doubt rule;
- 13 other disagreements between regular expressions and the grader.

**The adjudicator** was one fresh GPT session. It judged all 62, and 36 credits changed.

**The bound.** The GPT methods auditor's *favourable bound* deliberately over-credits the compaction arms. It applies only to eligible pertinent responses in C-prod and C-match:
- full credit to a "not in context" response whose answer text is non-empty, and to a disputed objective response;
- for other answered objective responses, the larger of the original credit and the grader's element score;
- otherwise, the original credit.

ICM's scores are left unchanged. The bound covers these scoring classes only, not the design limits.

Pertinent recall in %, frozen / adjudicated / bound (the bound leaves ICM unchanged):

| Family | Point | ICM | C-prod | C-match |
|---|---|---|---|---|
| Claude | 1st | 91.9 / 91.9 / – | 79.4 / 79.4 / 79.4 | 83.3 / 85.0 / 90.0 |
| | 3rd | 94.3 / 94.3 / – | 60.0 / 65.5 / 68.9 | 56.6 / 62.1 / 66.8 |
| | 6th | 93.6 / 94.7 / – | 45.2 / 47.5 / 47.5 | 63.3 / 63.3 / 63.3 |
| GPT | 1st | 100 / 100 / – | 49.8 / 52.1 / 54.8 | 99.2 / 100 / 100 |
| | 3rd | 88.1 / 90.5 / – | 28.6 / 28.6 / 28.6 | 53.6 / 54.4 / 57.1 |
| | 6th | 93.0 / 93.0 / – | 40.9 / 43.9 / 47.4 | 43.4 / 43.8 / 44.3 |

- **Leads.** Under both the adjudication and the bound, every 3rd- and 6th-point session-level lead stays positive. The smallest is Claude session 1 against C-match at the 6th point, 19.4 points.
- **A second check.** Substituting the grader's score for the regular-expression score on every non-disputed answered objective response, with the other handling unchanged, moves GPT's 6th point to 95.5 / 44.8 / 43.4 and leaves Claude's 6th point unchanged.

### 4.3 How much compaction's loss a pointer could locate: a hypothetical scenario

At the 6th point, a census covered every eligible pertinent item that a reader abstained on while giving a pointer: one row per item and arm, 56 in all. For each row, the pointer from the first sample that gave one was judged by hand, by meaning, against the saved session evidence and the named sources, some of them read as current or pinned files:
- **valid:** following it reaches the answer;
- **partial:** the source is named only loosely, or holds only part of the answer;
- **invalid:** the named source does not hold the answer.

After the independent verification, every negative verdict that had rested on the absence of a literal phrase was re-judged by meaning, and six changed. The counts below are final.

| Arm | Pertinent items abstained on | With a pointer | Valid | Partial | Invalid |
|---|---|---|---|---|---|
| ICM | 4 | 4 | 4 | 0 | 0 |
| C-prod | 40 | 29 | 19 | 7 | 3 |
| C-match | 36 | 23 | 21 | 1 | 1 |

**The idealized scenario** applies to the 6th point only. It assumes that every valid pointer is followed, with perfect retrieval and answering, and credits each item-and-arm pointer to all three reader samples. The last column gives the same full hypothetical credit to partial pointers too. 6th-point pertinent recall in % would then become:

| Family | Arm | Frozen | Valid pointers followed | Valid or partial followed |
|---|---|---|---|---|
| Claude | ICM | 93.6 | 97.6 | 97.6 |
| | C-prod | 45.2 | 63.9 | 77.9 |
| | C-match | 63.3 | 79.5 | 80.3 |
| GPT | ICM | 93.0 | 97.2 | 97.2 |
| | C-prod | 40.9 | 69.3 | 71.8 |
| | C-match | 43.4 | 79.3 | 79.3 |

- **Leads.** All four session-level leads stay positive, but the smallest shrinks to **1.3 points**: Claude session 1 against C-match, 95.2 against 93.9.
- **How much was locatable.** About 48% of C-prod's abstained items had a pointer judged valid (65% counting partial pointers, which do not fully locate the answer), and about 58% of C-match's (61%).
- **Limits.** This is not a tool-enabled result.
  - Whether an agent would follow the pointers, and what re-reading would cost in time and tokens, were not measured.
  - It is not an upper bound on recovery either, since other searches might find unpointed items.
  - A file that held the answer during the session may not have returned the same answer at the 6th point.

### 4.4 Paired item evidence

**Item wins and losses for the agent using ICM at the 6th point:**

| Against | Claude session 1 | Claude session 2 | GPT session 1 | GPT session 2 |
|---|---|---|---|---|
| C-prod | +13 / −1 | +12 / 0 | +9 / 0 | +13 / 0 |
| C-match | +6 / −1 | +10 / 0 | +8 / 0 | +12 / 0 |

**Family gap** (ICM minus compaction, in points), with 95% item-bootstrap intervals from 10,000 resamples within sessions:

| Against | Family | 1st | 3rd | 6th |
|---|---|---|---|---|
| C-prod | Claude | 12.5 [−8.6, 33.6] | 34.3 [18.6, 50.4] | 48.4 [34.4, 62.1] |
| | GPT | 50.2 [30.6, 68.8] | 59.5 [41.7, 77.4] | 52.1 [37.1, 66.6] |
| C-match | Claude | 8.6 [−7.8, 24.4] | 37.7 [22.4, 53.4] | 30.4 [17.5, 43.9] |
| | GPT | 0.8 [0.0, 2.5] | 34.5 [17.9, 52.4] | 49.5 [34.3, 64.3] |

- **What the intervals show.** They exclude zero at the 3rd and 6th points. At the 1st point they include zero for Claude, and reach zero for GPT against C-match.
- **What they cover.** Resampling of these purposive items within these sessions only, not variation between sessions. With two sessions per family, there is no inference across sessions.
- **Cross-check.** The Opus auditor's separately written calculation agreed with the listed strata, item composition, paired counts and mean gaps. It shared the study's row-binding and item-location helpers, so it is not independent grading. Its bootstrap interval ends differed by up to about 1 point, from different random draws.

### 4.5 Size, and the first point where compaction tied or won

C-match was meant to remove size as an explanation. It succeeded only in part. Size ratios below are C-match's achieved net size divided by ICM's net size.

- **At the 1st point,** three sessions were within the size tolerance, and C-match won once, tied once and nearly tied once:

  | Session | Size ratio | ICM (%) | C-match (%) |
  |---|---|---|---|
  | Claude session 2 | 0.92 | 88.9 | 100 |
  | GPT session 1 | 0.94 | 100 | 100 |
  | GPT session 2 | 0.93 | 100 | 98.3 (ties under adjudication) |

  In Claude session 2, C-prod's size and ICM's both round to 57K, and C-prod tied ICM at 88.9%. Claude session 1's C-match was not matched at this point (0.41). The pilot's single-transform size-matched arm likewise beat ICM, 93.8% against 88.7% (§9.1).
- **Claude, later points.** At the 3rd point C-match was matched (0.89 and 0.92) and trailed by 27–49 points per session. At the 6th it was just outside the tolerance (0.83 and 0.84) and trailed by 19–41. That lead lies mainly in older and past-the-cut material (§4.1). No measurement here bounds how much the remaining size difference explains.
- **GPT, later points.** The tail cap kept C-match well below ICM's net size, with ratios as low as 0.13 at the 6th point, so the later GPT gaps are confounded with size. The recency control (start block plus latest segment raw, 73–139K) scored 43.4% against ICM's 93.0% at the 6th point, but it is smaller than ICM in GPT session 2.

The size basis throughout is serialized characters ÷ 4, not provider token counts.

### 4.6 The specific mechanism of repeated rewriting: not isolated

The lead after three and six cycles is measured above. This section is about a narrower question: how much of it comes specifically from compaction rewriting its summary repeatedly, as opposed to what its first summary already lost.

The intended mechanism test was a cohort fixed at the 1st point: items correct in all three reader samples from both ICM and C-prod, answered by the ceiling, and held by the agent outside management-call text. These would be tracked to the 3rd and 6th points while the later session did not restate them. The test needed at least six such items per session and found no opportunity:
- the cohort held nine items across the four sessions, and the next segment restated eight of them;
- the ninth was still unrestated at the 3rd point, where the reader answered it 3 of 3 times from ICM's context while both compaction arms abstained 3 of 3 times. It was restated before the 6th point;
- so there was one comparable item at the 3rd point and none at the 6th.

This replay cannot separate loss caused by repeated rewriting from initial loss. Testing it needs designed content, or a session stream built to withhold restatements.

## 5. What this shows, what we expect it means, and its scope

**Shown.** In these four sessions, after three and after six management cycles, the agent using ICM held more pertinent material in context, answerable without re-reading, than stock-prompt compaction of a reasoning-free reconstruction forced at ICM's own management points. The direction survived blind re-adjudication and a compaction-favouring scoring bound.

**How the results bear on the mechanism.**
- **Where the mechanisms differ most, the lead was largest.** At the 6th point, on items past the 2,000-character cut, the reader scored 80% (Claude) and 94% (GPT) from ICM's context, against 8–36% and 28–33% from the compaction variants. On items from the first segment the figures were 95% and 90%, against 37–50% and 25–28% (§4.1). The questions deliberately favoured these places, so the size of the gap depends on that choice. At the 6th point, on recent visible material, the Claude lead over the enlarged-tail variant was about 5 points.
- **An example of how ICM carried values forward.** Compact-mode Claude put pertinent values into compressed blocks, and the reader recovered them at 90–100%, against 36–67% from C-prod's compaction of the same history. This was a traceable subset, not a representative one. It shows how those values carried forward in ICM, not why the reader recovered fewer of them from C-prod (§3).
- **Those choices also cost something.** At the 1st point the Claude agent released two pertinent items that compaction kept, and on items past the cut the reader missed 44.4% of available credit from ICM's context (§3).
- **Larger contexts may explain some of the lead.** ICM's contexts were larger. Where sizes matched at the 1st point, the size-matched compaction variant won once, tied once and nearly tied once (§4.5). The study shows what was held, not that the agent's selection beats a summary of the same size.

**What we expect it means for task performance (inference; not measured here).**
- **Why we expect an improvement.** An agent works from what its context holds. When pertinent material has been summarized away, the agent must either re-read it or work without it. At the 6th point, the reader abstained on 40 pertinent items from C-prod's contexts and 36 from C-match's. Of these, 19 and 21 had a pointer judged to locate the answer in the evidence checked. Whether an agent would re-read them, and at what cost, was not measured (§4.3). When the agent's context holds what it needs, neither re-reading nor working without it arises. We therefore expect better task performance from the agent using ICM on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier.
- **Costs the study did not measure either.** Larger contexts cost tokens and may be harder for a model to read; managing and reprocessing context takes work of its own; and an agent sometimes releases material it later needs.
- **The end-to-end evidence so far.** The one end-to-end case study (§9.2) compared configurations on a near-ceiling task. Its outcomes, pass rate, speed and beyond-test probes, do not isolate the effect of retaining context.
- **Next step.** Measuring task performance directly is the deferred live phase (§8).

**How to read it:**
- **The unit is agent plus tool.**
  - With ICM, the agent chose what to keep, extract, distill, compress or prune by its judgment of the work ahead.
  - Compaction is a single host summarizer pass with a 2,000-character tool-output cut and a small verbatim tail.
  - Releasing an incidental item is appropriate management, not loss.
- **Management patterns** are described from two sessions per family. They do not rank models or modes.
- **The reader.** This measures Opus recovery from Claude-generated against GPT-generated contexts (§2.5).
- **Contamination.** The risk from public benchmarks is lower; exact training exposure is unknown.

**Not claimed:**
- superiority over naturally triggered, deployed production compaction;
- accumulated degradation from six compaction generations;
- that equal-size compaction loses;
- that ICM's judgment is generally better;
- measured task performance: whether the agent does its work better, or produces better coding or reasoning outcomes, was not measured here. Better performance is the expected consequence stated above, not a finding;
- any model or mode ranking;
- inferential significance across sessions;
- any tool-enabled recovery result: the pointer figures in §4.3 are a hypothetical credit scenario;
- that the countervailing design channels below make the comparison conservative;
- independence from size, prompt, reasoning access, cadence or trajectory.

**Further disclosures:**
- **Conditional on ICM's own trajectory.** The replayed session is the one the ICM-managed agent produced.
  - One channel can favour ICM: pertinence is judged against later goals, which were shaped by what the agent kept.
  - One can favour compaction: the replayed stream contains the agent's own restatements and re-reads, which can refresh what compaction lost.
  - Their net direction is unknown. The Opus auditor's proxy compared items whose pertinence rests on a later goal with items pertinent when first knowable, as gaps to C-prod at the 6th point:
    - Claude 45 points (n=10) against 49 (n=33): no larger gap in this proxy comparison;
    - GPT 63 (n=15) against 45 (n=24): larger where conditioning could act, though confounded.

    The proxy does not rule out trajectory bias in either direction.
- **Potential countervailing channels; net effects not measured.** These could work in compaction's favour. They are possible offsets, not bounds, and do not prove the comparison conservative:
  - the start block outside compaction lightens the summarizer's load and is immune to rewriting; the floor's 2.0% shows it answers few items alone;
  - compaction ran at ICM's chosen breakpoints;
  - ICM contexts reached 267K estimated tokens against about 45K for C-prod, so any long-context reader degradation counts against ICM; it was not measured;
  - the ceiling filter's directly computed effect favours compaction (§2.8).

## 6. How the methods were checked

1. **Pipeline reviews, during the study.** The design, the build and the results each had an independent review by a GPT model. They checked that the pipeline and arithmetic were right. The results review recomputed the results from the raw run data: no blocking finding, four should-fix and two minor findings, and one note, all addressed.

After seeing the frozen results, the study's operator asked for the methods to be checked for appropriateness and bias before public sharing. That produced two further steps:

2. **Methods audits.** Two fresh audits examined whether the methods were appropriate and biased. One was GPT-6.1-Sol and one Claude Opus 5.5, neither given the project's accumulated working state, and both saw the frozen results.
   - Neither found an invalidating defect in the bounded replay; both required narrower claims, and the GPT audit required a re-analysis of scoring edge cases first.
   - The GPT audit reported six material findings; the Opus audit five material and six minor.
   - Their findings produced the comparator's precise name, the cadence scope, the disclosed item mix and its strata, the "answerable without re-reading" wording, the size statements, the dropped "judgment" claim, the paired evidence, the pointer census and the re-adjudication.
   - The Opus audit named a blind spot shared by the study's designer and its coordinating agent, both Opus models: the questions were aimed at compaction's known weak points, and the earlier pipeline reviews did not examine that framing.
3. **Revision verification.** A further fresh GPT session verified the revised analysis independently: no blocking finding, two should-fix and two minor. It recomputed the frozen, adjudicated and bound figures and 96 stratum values, and confirmed:
   - that the adjudication rule was committed before dispatch;
   - that the packet was masked to arm;
   - that adjudicated credits were applied symmetrically.

   The author then fixed all four findings, including re-judging the pointer verdicts in §4.3. The verifier did not re-check that final set of verdicts.

**Limits of these checks.**
- They are reviews of one study, not replication.
- The verification spot-checked 6 of the 56 pointer verdicts and did not certify every answer key.
- Arm masking hid the treatment fields; it did not guarantee that an answer's wording could never suggest its origin.
- They test whether the claims follow from the evidence, not whether a different design would agree.

## 7. Costs

Actual token usage for the original run and its later analysis:

| Model work | Input tokens | Output tokens |
|---|---|---|
| Opus 5.5 compaction (24 accepted calls) | 3.60M | 0.90M |
| Opus 5.5 reader (140 calls) | 25.49M | 0.569M |
| GPT-6.1-Sol compaction (24 calls) | 0.97M | 0.107M |
| GPT-6.1-Sol timeline checks, item writers and key audits | 144.6M | not reported here |
| GPT-6.1-Sol graders (12 sessions) | 10.97M | not reported here |
| Later: one results review and the re-adjudication (GPT) | 4.84M and 0.35M | not reported here |

- **Totals.** Opus came to about 29.1M input and 1.47M output tokens. The GPT timeline checks, writers, key audits and graders came to 155.6M input; GPT compaction, the results review and the re-adjudication are reported separately above. The two methods audits' own usage is not included, so this is not an all-in study cost.
- **The overrun.** The item writers alone took 120.46M, far over plan: a session's cumulative input is its steps times its mean context, and the writers ran 580 steps at about 208K tokens of context. After the overrun, the study enforced a metered check after each remaining stage.
- **Time.** The model stages took about 6.6 hours of wall time, about 4.5 hours of it working. That is not the total research time.
- These are token counts, not billing.

## 8. What a formal benchmark would need

Taken together, the audits imply these requirements:
1. **A natural-trigger arm.** Compact only where the raw replay crosses the configured trigger, using the host's actual accounting, and quiz at the same checkpoints.
2. **One-factor sensitivities.** Vary each of these alone:
   - reasoning supplied to the compactor as text;
   - the harness's own compaction prompt, in a project where it applies.
3. **A random draw of sessions** from a recorded shortlist, including short, unsuccessful and no-management sessions where they bear on the claim.
4. **An item mix balanced or weighted by design, and disclosed,** by visibility, age, origin, and historical against governing values.
5. **Matched incidental items,** of the same form, source and difficulty as the pertinent ones, if a judgment measure is wanted.
6. **A reader with tools,** or a measured re-acquisition cost, so that re-readable facts are not scored as lost.
7. **An adjudicated scoring rule fixed before the run,** applied masked to arm. It should keep elements separate from confidence, record uncertainty rather than penalize it, and treat identifier questions separately from meaning questions, with confusable wrong answers in calibration.
8. **More sessions,** so that variation between sessions can be estimated.

A live phase, which would compare how agents actually perform after each system curates their context, is deferred until a suitable task type and an accurate way to judge it exist.

## 9. Earlier evidence

### 9.1 Pilot: one transform per event

Before the replay, a pilot compared a single management event against a single compaction, at three events from harness-development sessions. A tools-disabled Opus 5.5 reader answered the questions. Its scoring gave half credit for a correct pointer, and the bracketed figures below are answer-only.
- **Results:**
  - agent using ICM: 88.7% (87.4%);
  - stock-prompt compaction: 76.9% (69.5%);
  - the harness's compaction prompt: 74.2% (65.0%);
  - compaction with a verbatim tail sized to about ICM's context: **93.8% (92.0%)**. That arm finished 1–9% larger than ICM.
- **Against the size-matched arm,** ICM won one event, lost one and tied one.
- **A faulty key.** One faulty answer key falsely marked ICM's and the two default arms' answers on one question as contradictions, erasing their partial credit. Restoring that partial credit would give ICM 91.5%, still 2.4 points behind the size-matched arm. The two default arms would get the same uplift, so ICM's margins over them are unchanged. The frozen scores stand.
- **What the pilot shows.** No average selection advantage for ICM over summary plus a recent tail at similar size. It does not show equivalence, or that size explains everything. Its default-arm lead was consistent with ICM simply keeping more.
- **How it led to this study.** That result prompted the multi-cycle replay above.

### 9.2 SWE-Marathon, one long task (October 2026)

**What it was.** An end-to-end test on one of SWE-Marathon's twenty tasks, `kubernetes-rust-rewrite`. It was a case study of end-to-end results, a different question from the replay's.
- All scored runs were configured for Claude Opus 5.5 at xhigh effort, with a 1M-token window and a 10-hour budget. Nine of the twelve had positive evidence of no model fallback; for the other three it is unknown.
- Three configurations of OpenCode with ICM ran inside a reduced, single-agent version of our harness: bridge tools only, with no subagents, skills, web access or state system.
  - optimize mode, with notices sent only with one request;
  - optimize mode, with stored notices;
  - compact mode.
- Claude Code 2.1.302 was the fourth configuration.
- Each configuration had three scored runs, in three paired rounds. Every agent ran natively on Windows 10, with the task in its Linux image.

**What it found.**
- **Pass/fail was near ceiling and did not discriminate.** 11 of the 12 scored runs passed all 1,407 protected tests; one optimize run with stored notices missed a single hidden test. The task's visible tests nearly are its specification, so it asks little of framing or design.
- **Speed and cost.** Claude Code was fastest in every round: 111, 117 and 376 minutes, against 337–544 for the passing ICM runs. At list price, a proxy rather than what was paid, it was cheaper in two of three rounds.
- **Context.** Observed ICM peaks were 35–51% of the window, with no overflow withholding observed. Claude Code ran to 96–97% and compacted once or twice. No failure was attributed to either system's context handling in these runs; that does not show compaction was costless to the work.
- **Code quality beyond the tests: an association, not a cause.**
  - *The probes.* 59 black-box behaviour probes were written from the reference before any agent code was opened, though this strand was added after six results had been read. The 20 aspirational probes, which test behaviour beyond the core, had no fully passing calibration implementation. Every probe gave the same result across repeats.
  - *The codebases.* Only six retained codebases exist, unevenly distributed: two from request-only optimize, two from compact, one from stored-notice optimize and one from Claude Code, all from passing runs; the first six scored runs kept no code. Claude Code is represented only by its long run.
  - *The split.* The compact and stored-notice optimize codebases passed 17–19 of the 20 aspirational probes; the other optimize configuration and Claude Code passed 12–13. Core probes were close, 36–39 of 39.
  - *What it tracks.* The higher-scoring agents ran more commands touching the reference and kept working longer after their last observed failure. These are proxies, not measures of what was learned or of time since a full pass. The data cannot attribute the probe difference to ICM or to the extra work, nor show the extra work was proportionate; the comparison with Claude Code also differs in host, prompt and protocols.
  - *The ratings.* Blinded reviewer ratings from two model families did not yield a reliable comparison.
- **Earlier thinking under request-only notices.** In the configuration whose notices were sent only with one request, on the analysed transitions between management applications, billing growth strongly suggested that the provider silently dropped Claude's earlier thinking after the temporary notices were removed.
  - The analysis excluded transitions below 1,500 output tokens. It is an inference from billing, not a per-block receipt; its frequency and performance cost were not measured.
  - By that billing indicator, the stored-notice configurations showed no such deficit between management applications. That is not proof of parity over a whole run.

One task with three runs per configuration is a case study, not a statistic. The runs were ended, and the end-to-end question passed to designing a more discriminating benchmark.

## 10. Data and reproduction

**What stays private.** The four replayed sessions are private working sessions on our own harness. We do not publish their records, the questions and answer keys (which quote them), the model contexts, or the per-item answers and scores.

**What is shared.** This report: its method, and its aggregate, per-session, stratified and sensitivity results.

Publishing these does not let an outside reader reproduce the exact replay, because its inputs are private.
