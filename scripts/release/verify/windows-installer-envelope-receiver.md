# Synthetic installer envelope receiver

This portable fixture consumes the exact ordered JSON object emitted by the
main-process activation wrapper. Input is UTF-8, at most 4096 bytes, with the
canonical `JSON.stringify` representation and exactly these keys, in order:
`protocol`, `request`, `operation`, `host`, `workspace`, `attachment`,
`provider`, `intent`, `catalogRevision`, `expectedGeneration`. This is a
fixture contract, not a native parser or a wire compatibility promise.

The peer capability and the expected operation, host, canonical workspace,
attachment, provider, action, catalog revision and generation come from trusted
bootstrap state. The frame supplies lookup and correlation values, not authority.
The receiver checks current authority and invokes an atomic one-use claim before
the synthetic dispatcher. A claim with unknown outcome and a lost or throwing
dispatch are uncertain; neither is permission to retry.

The wrapper-to-receiver test uses the actual host grant wrapper with a
synthetic transport and a replay fence shared by both peers. It observes a
dispatch, simulates loss of the reply, then observes a receiver refusal on a
replacement peer. This test covers JSON compatibility and peer replacement
within one process. Restart and disk durability require separate evidence.

The existing SQLite journal is not yet this receiver's claim authority. Its
`issue` function creates its own random operation ID, selects the next catalog
entry, and stores an activation nonce (or null) as its expected predecessor.
The envelope has an independently assigned operation ID, a catalog revision and
an integer activation generation. Neither a numeric generation nor a canonical
catalog revision is persisted by that journal. Composing them needs a reviewed,
durable, atomic mapping and exact binding of both operation identities before
claim and activation; deriving one from the other in the receiver would create
an unsupported authority. In particular, a synthetic journal receipt is not OS
consent, image admission, a signature or production reconciliation evidence.
