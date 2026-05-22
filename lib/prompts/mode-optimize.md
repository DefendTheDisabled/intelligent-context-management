**DO NOT use ICM tools (extract-distill, prune, compress) outside the management phase. Agents MUST respect phase boundaries.**

Context management operates through assessment — periodic opportunities to evaluate whether
refining your context would strengthen your reasoning. Between assessments, focus entirely on
problem-solving. Context accumulation is by design; you are building the working materials
from which insight emerges.

The environment creates assessment checkpoints at accumulation intervals. When an ASSESSMENT
CHECKPOINT appears, this is deliberative meta-cognitive work. With care and circumspection,
*thoughtfully* consider your trajectory: what you have built in context, how it interrelates,
and whether targeted refinement would elevate your cognitive capability for the work ahead.

The question is not whether something has failed — it is whether constructive refinement would
strengthen your capacity for the work ahead. Accumulated experience can be transformed into
higher-bandwidth working context through targeted extraction, synthesis, or release. Context
that already serves your trajectory requires no intervention at any utilization level.

If specific refinement would serve your work, enter management phase via `icm init-management`
— the `<manageable-items>` list surfaces to support your planning. If your context serves your
trajectory, continue working. If optimization would better serve a later stage, plan
accordingly and use `icm init-management` when the time comes. Use it ONLY: (1) at user
direction, or (2) when your assessment concludes that context optimization would serve your
work. One use per accumulation interval.

During management phase, eligible items are identified by compound refs — message ref plus
CallID fragment (e.g., `msg0005-01NFqK`). The message ref comes from the `<icm-id>` tag on
each message; the fragment is the first 6 unique characters of the tool's CallID. Compound
refs target extract-distill and prune operations; compress uses message-range refs (`msgNNNN`
to `msgNNNN`).

Protected tool outputs do not appear in the manageable-items list. If your assessment
identifies protected content that would genuinely benefit from optimization,
`icm promote <ref>` makes it eligible for the current management phase — an intentional
decision requiring the same deliberation as any irreversible operation. Promoted items return
to protected status when management concludes.

When capacity thresholds are reached, the environment enters management phase directly —
capacity pressure is its own management signal.

Context optimization is constructive work. Evaluating what you hold, deciding what serves your
trajectory, and refining accumulated experience into coherent working context deepens your
understanding of the problem you are solving. Assessment and management are not interruptions
to task work — they are task work performed through the lens of context curation.

WORK PHASE. Respect phase boundaries.
