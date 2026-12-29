# Linked project coordination

The workspace already stores an undirected graph of direct links between orchestration projects. Users manage each link while both orchestrators are idle. A new link gets its own identity, including when the same projects relink. An ordinary user turn can wake one idle peer. Other messages wait for a user turn. A delivery receipt records delivery, while completion requires a result.

## Starting a run

The user starts a run in the initiating project and reviews the exact brief for each named direct recipient and the limits on the run. Starting one run can enlist two or more direct peers. For example, when A links directly to B and C, both can answer A. The initial scope permits the initiating project's exchanges with each selected peer. B and C can coordinate through their own explicitly approved run if they also have a direct link. Additions to the graph after a run starts do not expand its scope.

Automation and contract sharing default to off in each direction. Existing link records retain their ordinary messaging behavior. Link settings identify the peer and the information that each setting permits. Recipients of a run see their own exchanges and the content the user shared with them.

A run presents its remaining budget, deadline, peer delivery states, results and items that need attention. Manual escalation identifies the project and the reason, so a user can continue there. Stop revokes pending and future work. A reply already delivered remains part of the activity.

## Manual Relay readiness

Use one orchestration project as the hub and select three directly linked orchestration projects in the same workspace. An authorized workspace operator can switch among the four project settings views. The hub operator reviews three individually addressed briefs, then confirms the run. Each peer operator carries out the work in its own project and reviews one bounded plain-text reply addressed to the hub. The hub operator reviews the three attributed replies and confirms run completion. A reply records the peer’s report. Use integration tasks to track work and prerequisites, and approve any exact API contract revision separately.

The product currently routes these runs to manual review with zero generated attempts. See [the operator procedure and qualification coverage](linked-project-coordination-verification.md#manual-relay-readiness-workflow).

| Condition | Operator action |
| --- | --- |
| A peer is missing from the run selector | Check the direct link, orchestration mode and **Allow bounded exchanges** in both directions. |
| A prepared brief or reply needs changes | Choose **Edit** before approving or submitting. |
| A reply submission has an uncertain outcome | Read that peer’s **Exchange details**. If the same review is still available and the reply is absent, retry that submission. |
| The reply deadline passes with a missing reply | The existing run cannot collect the missing reply. The hub can stop it and start a freshly reviewed run if needed. |
| Every current peer replied before the deadline | The hub can confirm completion after the deadline. Task status continues to be tracked independently. |
| A direct link or reviewed grant changes | Recheck authorization and review a fresh run for the affected exchange. |
| The hub stops the run | Accepted replies stay in the run and further new replies and completion are closed. Tell people doing work separately. |

## Delivery and authority

- Bind a run to the initiating project, named endpoints and the direct link identities the user authorized. Capture endpoint and policy versions for the run. Verify current workspace, public orchestration identity, permission and provider at dispatch and before accepting a reply. Permission, provider or policy changes may require a new approval. The link itself survives a provider change.
- Store durable message identity and budget consumption together. Serialize competing claims. An idle peer can claim an eligible item, and a busy peer leaves it queued. Restart can recover work known to be queued. If a provider may already have seen an item, surface it for review before retrying.
- Accept an automatic reply only from the runtime claim for the corresponding run and recipient. Bound each run by a deadline and explicit budgets. A duplicate result, a late result or output for a revoked edge cannot extend the run. Mark completion only when the required outcomes are recorded.
- Limit automatic input to the approved brief and directly authorized run content. Use a provider path with an enforceable tool and context boundary. A step that needs local project access or an unavailable provider path escalates to a user turn. Peer text supplies data and carries no authority over permissions, tools or recipients.
- Keep run state and activity within the authorized workspace. Project views project the records that their project is entitled to see. The activity index needs only routing and status metadata for summaries. Show payloads only in the authorized exchange or approval view.

The initial server increment can qualify scheduling and recovery with synthetic replies. Enable automatic dispatch for a production provider after verifying the participant's configured connection can run the bounded completion with only the approved input. Ordinary project messages currently use the regular orchestrator turn, whose tools and context are unsuitable for this path.

## Integration work and API contracts

An integration task names an owner and dependencies, and records whether its prerequisites and acceptance work are complete. Show a dependency's shared status to participants only where its audience permits. An owner can report its work complete, and unresolved dependencies or blocked work remain visible in the run.

An API contract revision is exact, bounded text with a version. The user reviews the revision and its named direct recipients before sharing. An edit creates another version with its own approval. A withdrawn grant or replaced link stops further delivery under that approval. Declaring a task complete does not share files or publish a revision.

## Qualification

Use three disposable projects representing a public application, a private service and a third client. Test the two-edge graph and the triangle. Exercise busy delivery, concurrent claims and replies, budget exhaustion, deadline, stop, restart between admission and reply, unlink/relink, changes to permission or provider, and project visibility changes. Include legacy link graph and inbox fixtures, and verify the client actions and activity in desktop and Web. Verify that provider replies cannot choose an unauthorized route or continue an expired run, and that task and contract views reveal only their authorized content.
