# ACP Host Integration Guide

Status: integration contract for `@nxtlinq/authorization-gateway` 0.3.x

This guide is for ACP hosts and orchestration systems such as Buzz. It defines
the supported process boundary and the minimum configuration needed to place
Nxtlinq between an ACP Client and an existing ACP Agent.

The Host does not implement Nxtlinq policy evaluation and does not need to
import a Nxtlinq SDK.

For action-oriented instructions for every participant, start with the
[Nxtlinq Authorization Gateway Role Guide](role-guide.md). This document is the
detailed contract for the Host integrator role.

## Integration outcome

The Host launches one wrapper command around its selected ACP Agent:

```text
ACP Host
   |
   | ACP newline-delimited JSON-RPC over stdin/stdout
   v
nxtlinq-authorization-gateway
   |
   | unchanged ACP transport for forwarded messages
   v
Existing ACP Agent
```

The Gateway verifies the signed project policy, binds it to ACP sessions,
evaluates supported sensitive requests, and writes redacted decision receipts.

## Installation

Requirements:

- Node.js 22 or newer.
- A project initialized and signed with `@nxtlinq/attest`.
- An operator-controlled trust store outside the Agent-editable project.
- An operator-controlled receipt directory.

Install the Gateway:

```bash
npm install --global @nxtlinq/authorization-gateway
```

The production executable is:

```text
nxtlinq-authorization-gateway
```

`nxtlinq-buzz-demo-agent` is a deterministic demonstration harness. It is not
the production integration entry point.

## Launch contract

The Host places its existing Agent command after `--`:

```bash
nxtlinq-authorization-gateway \
  --adapter acp \
  --project /absolute/path/to/project \
  --trust-store /operator/nxtlinq/trust.json \
  --receipt-dir /operator/nxtlinq/receipts \
  -- /absolute/path/to/acp-agent <agent-arguments...>
```

Required configuration:

| Field | Owner | Requirement |
|---|---|---|
| `project` | Host operator | Absolute path to the attested project root. |
| `trust-store` | Host operator | Must be outside Agent control and not group/world writable. |
| `receipt-dir` | Host operator | Private output directory for allow/deny receipts. |
| downstream command | Host | Existing ACP Agent identity, executable, and arguments. |

Optional configuration:

| Option | Meaning |
|---|---|
| `--check` | Verify project, trust, signature, and receipt destination without starting an Agent. |
| `--audience <value>` | Expected signed audience. Default: `nxtlinq-authorization-gateway`. |
| `--mode observe` | Record policy results without blocking validly bound sessions. |
| `--mode enforce` | Enforce signed policy. This is the production default. |
| `--pass-env <name>` | Pass one explicitly named environment variable to the Agent. Repeatable. |
| `--receipt-private-key <path>` | Independently sign receipts with an Ed25519 key. |
| `--receipt-key-id <id>` | Identity for the receipt signing key. |
| `--require-signed-receipts` | Refuse startup unless receipt signing is configured. |

The Gateway starts the Agent with `shell: false`, uses the project root as its
working directory, and forwards only a small baseline environment plus names
explicitly selected with `--pass-env`.

## Recommended Host configuration model

Keep the Agent identity separate from the wrapper configuration:

```yaml
agent:
  command: /usr/local/bin/goose
  args: [acp]

authorizationWrapper:
  command: /usr/local/bin/nxtlinq-authorization-gateway
  args:
    - --adapter
    - acp
    - --project
    - /projects/company-api
    - --trust-store
    - /operator/nxtlinq/trust.json
    - --receipt-dir
    - /operator/nxtlinq/receipts
    - --
```

The Host composes `wrapper.args + agent.command + agent.args`. A Host that only
supports one custom command can set that command to the Gateway and include the
real Agent after `--`.

The wrapper configuration, trust store, and receipt credentials must not be
modifiable by the Agent.

## Project policy

The signed policy lives inside the protected project. A `public.key` may also
be present for the standalone local `nxtlinq-attest` workflow, but the Gateway
does not use it as a trust input:

```text
project/
  nxtlinq/
    agent.manifest.json
    agent.manifest.sig
```

The authorization key lives in operator-controlled configuration:

```text
operator-controlled/
  trust.json
  keys/
    project-owner.pem
```

The project authorization owner edits and signs the manifest. Buzz or another
Host only selects the project root; it does not create, edit, or sign policy.

Example authorization ceiling:

```json
{
  "signerKeyId": "project-owner-2026",
  "aud": ["nxtlinq-authorization-gateway"],
  "scope": ["demo:structured-capabilities"],
  "capabilities": [
    {
      "type": "filesystem:read",
      "include": ["README.md", "src/**"],
      "exclude": [".env"]
    },
    {
      "type": "terminal:execute",
      "commands": ["npm test"]
    }
  ]
}
```

The non-empty `scope` value is retained for Attest 3.x compatibility. This
example is enforced through `capabilities`; the marker is not an authorization
rule used by the Gateway flow.

The corresponding trust store selects the authoritative public key:

```json
{
  "trustedSigners": [
    {
      "keyId": "project-owner-2026",
      "publicKeyPath": "./keys/project-owner.pem"
    }
  ]
}
```

The signed `signerKeyId` must match exactly one trust-store entry. The Gateway
verifies the manifest signature directly with that external key. It does not
compare against or trust the project's `nxtlinq/public.key` or
`manifest.publicKey`.

## ACP behavior

The Gateway currently treats these ACP Agent-to-Client methods as sensitive:

| ACP method | Canonical action |
|---|---|
| `fs/read_text_file` | `filesystem:read` |
| `fs/write_text_file` | `filesystem:write` |
| `terminal/create` | `terminal:execute` |
| `session/request_permission` | Action supplied in `toolCall._meta.nxtlinq.action` |

Session policy is bound during `session/new`, `session/load`, `session/resume`,
or `session/fork`. The Host must send the operator-selected workspace as the
session `cwd` and must not allow the Agent to substitute a different project
root.

For protocol-neutral permission requests, the Agent supplies:

```json
{
  "jsonrpc": "2.0",
  "id": "tool-call-1",
  "method": "session/request_permission",
  "params": {
    "sessionId": "session-1",
    "toolCall": {
      "toolCallId": "tool-call-1",
      "title": "read README.md",
      "kind": "other",
      "status": "pending",
      "_meta": {
        "nxtlinq": {
          "contractVersion": "nxtlinq.authorization/v1",
          "action": {
            "type": "filesystem:read",
            "resource": "/absolute/path/to/project/README.md"
          }
        }
      }
    },
    "options": [
      { "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" },
      { "optionId": "reject-1", "name": "Reject once", "kind": "reject_once" }
    ]
  }
}
```

ACP `_meta` is an extension field. The Host must preserve unknown `_meta`
content when forwarding requests and responses.

## Decision semantics

Nxtlinq decisions and Host approval are separate layers:

- `allow` means the requested operation is within the verified signed ceiling.
- The Host may auto-approve, ask a user, or reject an allowed operation.
- `deny` is final. The Host cannot expand the signed ceiling.
- For a denied permission request, the Gateway selects a reject option by its
  ACP `kind`; it does not forward the request to the Host.
- For an allowed permission request, the Gateway forwards the request and adds
  decision evidence to the Host response before returning it to the Agent.

The Host must select permission options by `kind`, not by hard-coded option ID.

Evidence attached under `result._meta.nxtlinq` contains:

```json
{
  "decision": "allow",
  "reason": "in_scope",
  "capability": "filesystem:read",
  "receiptId": "550e8400-e29b-41d4-a716-446655440000",
  "policyDigest": "sha256-hex",
  "actionDigest": "sha256-hex"
}
```

A direct blocked operation that cannot use an ACP reject option receives JSON-RPC
error `-32041` with `reason`, `capability`, and `receiptId` in `error.data`.

## Responsibility boundary

Nxtlinq owns:

- Manifest, artifact, signer, audience, expiry, and revocation verification.
- Canonical action validation and fail-closed policy evaluation.
- Denial enforcement for supported requests that cross the Gateway.
- Redacted decision receipts and optional independent receipt signatures.

The Host owns:

- Wrapper configuration and preservation of the downstream Agent identity.
- Selecting the project workspace used for ACP session creation.
- Its own approval behavior after a Nxtlinq allow.
- Display, storage, or ingestion of structured decision metadata.
- Routing additional tool paths through an enforcing boundary when desired.

The project authorization owner owns:

- Manifest contents and signing authority.

The deployment operator owns trust-store enrollment and revocation. The
project owner delivers a stable `signerKeyId` and verified public key, never
the private key. Nxtlinq supplies the tooling and format, not the project's
signer key.

## Security boundary

The Gateway is a message-layer authorization boundary, not an operating-system
sandbox. It controls supported operations that actually cross its ACP
connection. An Agent that directly reads files, starts processes, opens network
connections, or connects to MCP outside that path is outside this guarantee.

Hosts may use an Agent-side guard, protected broker, MCP gateway, or OS/container
sandbox for additional execution paths. Those choices are Host deployment
policy and are not required for basic ACP wrapper integration.

## Host conformance checklist

Before declaring an integration complete, verify that the Host:

1. Launches the Gateway as the wrapper around an unchanged ACP Agent.
2. Keeps wrapper and trust configuration outside Agent control.
3. Sends the administrator-selected project as ACP session `cwd`.
4. Preserves ACP request IDs, streaming messages, and `_meta` extensions.
5. Does not turn a Nxtlinq deny into an allow.
6. Preserves structured Nxtlinq evidence in permission responses.
7. Confirms a denied handler executes zero times.
8. Confirms an allowed handler executes no more than once.
9. Confirms receipt files do not contain secret values or raw action inputs.

## ACP Host integration handoff

An ACP Host team only needs to confirm:

1. Can the Host configure an executable wrapper separately from Agent identity?
2. Can it pass an administrator-selected project `cwd` during session creation?
3. Does it preserve ACP `_meta` and structured response metadata bidirectionally?

The bundled deterministic Reference Demo can be run independently at any time
with `npm run demo` to verify the Gateway's fixed allow and deny behavior. It
does not require a Host integration.

Once the Host capabilities above are confirmed, the teams can configure the
same Gateway wrapper topology with the real Host and a real ACP Agent for an
integration E2E test.
