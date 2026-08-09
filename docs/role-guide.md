# Nxtlinq Authorization Gateway Role Guide

This guide tells each participant what they need to do to use the Nxtlinq
Authorization Gateway. Start with the role that matches your responsibility;
most people do not need to understand or operate every part of the system.

In this guide, a **Host** is the application or orchestration system that starts
an ACP Agent, creates its sessions, and presents results or approval prompts to
the user. Buzz is one possible Host, but the roles and integration contract are
not specific to Buzz.

## Choose your role

| Role | Primary responsibility | Start here |
|---|---|---|
| Host integrator | Add the Gateway wrapper to an ACP Host. | [Host integrator](#host-integrator) |
| Deployment operator | Install and configure the Gateway, trust store, and receipts. | [Deployment operator](#deployment-operator) |
| Project authorization owner | Define and sign the maximum authority for one project. | [Project authorization owner](#project-authorization-owner) |
| Agent provider | Supply the existing ACP Agent behind the Gateway. | [Agent provider](#agent-provider) |
| End user | Select a project and use the Agent through the Host. | [End user](#end-user) |
| Nxtlinq maintainer | Publish and support the authorization components and contract. | [Nxtlinq maintainer](#nxtlinq-maintainer) |

A person may hold more than one role in a small deployment, but the permissions
remain separate. Creating a Host workspace, project, or community does not
automatically make that person a project authorization owner or deployment
operator. The Host decides who may configure integrations; signing authority
and trust-store permissions must be assigned separately.

## How the roles connect

```text
Project authorization owner
  └─ signs project policy and gives keyId + public key to operator

Deployment operator
  └─ trusts that key and configures project, trust store, and receipts

Host integrator
  └─ launches Gateway around the selected existing ACP Agent

End user
  └─ selects the project and makes requests through the Host
```

The Agent runs behind this boundary:

```text
End user -> ACP Host -> Nxtlinq Gateway -> Existing ACP Agent
```

## Host integrator

This is the engineering team responsible for integrating an ACP Host with
external Agent processes.

### You must

1. Support an executable wrapper separately from the downstream Agent
   identity.
2. Compose the process as `Gateway arguments + -- + Agent command and
   arguments`.
3. Pass the operator-selected project root as the ACP session `cwd`.
4. Preserve ACP request IDs, streaming messages, and unknown `_meta` fields in
   both directions.
5. Treat a Nxtlinq `deny` as final.
6. Decide what the Host does after a Nxtlinq `allow`: ask the user,
   auto-approve, or reject according to Host policy.
7. Keep wrapper configuration outside downstream Agent control.

Recommended configuration shape:

```yaml
agent:
  command: /usr/local/bin/existing-acp-agent
  args: []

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

### You do not need to

- Implement the Nxtlinq policy engine.
- Import a Nxtlinq SDK into the Host.
- Create or sign project manifests.
- Change the Host's approval UX to match the Reference Demo.
- Implement automatic `allow_once` behavior for Nxtlinq.

### Your completion test

- A denied handler executes zero times.
- An allowed handler executes no more than once.
- The session `cwd` matches the configured project root.
- Nxtlinq decision metadata survives the round trip.

For the complete wire and launch contract, read the
[ACP Host Integration Guide](acp-host-integration.md).

## Deployment operator

This role operates the Host deployment. It may be an administrator, platform
team, or a local operator in a single-user installation.

### You must

1. Install Node.js 22 or newer and `@nxtlinq/authorization-gateway`.
2. Select the absolute project root used by both `--project` and ACP session
   `cwd`.
3. Store `trust.json` and trusted public keys outside Agent-writable project
   files.
4. Create a private receipt directory outside Agent control.
5. Enroll only public keys approved for policy signing.
6. Protect the Gateway configuration, trust store, and optional receipt signing
   key from the Agent.
7. Revoke a signer by setting `"revoked": true` or removing its trust entry
   according to deployment policy.

Example trust store:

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

Example launch:

```bash
nxtlinq-authorization-gateway \
  --adapter acp \
  --project /projects/company-api \
  --trust-store /operator/nxtlinq/trust.json \
  --receipt-dir /operator/nxtlinq/receipts \
  -- /usr/local/bin/existing-acp-agent
```

### You do not need to

- Possess the project owner's private signing key.
- Edit the signed project policy.
- Decide which ACP approval option the Host presents to a user.

### Your completion test

- The Gateway accepts a policy signed by an enrolled, active key.
- An unknown or revoked `signerKeyId` fails closed.
- Removing the project-local `public.key` does not affect Gateway trust
  verification.
- Changing the trust store during an active session causes later sensitive
  requests to fail closed.

## Project authorization owner

This role decides the maximum actions permitted for one project and controls
the policy signing authority. It may be a repository owner, security owner, or
another explicitly appointed person.

### You must

1. Create or obtain an Ed25519 signing key. Keep the production private key
   outside the project.
2. Initialize the project using the corresponding public key and stable key ID:

   ```bash
   nxtlinq-attest init \
     --public-key /secure/keys/project-owner-public.pem \
     --key-id project-owner-2026
   ```

3. Edit `nxtlinq/agent.manifest.json` to define the project identity,
   `nxtlinq-authorization-gateway` audience, scope, and capabilities.
4. Sign the finished project artifact:

   ```bash
   nxtlinq-attest sign \
     --private-key /secure/keys/project-owner-private.pem
   ```

5. Give the deployment operator only the `signerKeyId` and public key.
6. Re-sign after any covered project artifact or authorization policy changes.
7. Request revocation when the private key is lost, exposed, retired, or no
   longer authorized.

Minimum authorization fields relevant to the Gateway:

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
    }
  ]
}
```

Attest 3.x requires the legacy `scope` array to be non-empty. The marker above
is not exercised in this structured-capability example; filesystem decisions
come from `capabilities`.

### You do not need to

- Give the private key to the Host, the Gateway, or the deployment operator.
- Configure ACP transport or the Host approval interface.
- Put the trust store inside the project.

The project-local `nxtlinq/public.key` may remain for standalone Attest signing
and local integrity checks. When the Gateway supplies a trust store, the
external trust-store key selected by `signerKeyId` is authoritative.

### Your completion test

```bash
nxtlinq-attest verify \
  --trust-store /operator/nxtlinq/trust.json \
  --audience nxtlinq-authorization-gateway
```

Run this after the operator has created a representative trust store, or let
the operator perform the trusted verification independently.

## Agent provider

This role supplies the existing ACP Agent executable.

### You must

1. Continue to implement valid ACP request, response, streaming, and session
   behavior.
2. Send sensitive operations through ACP methods enforced by the Gateway.
3. When using `session/request_permission` for a protocol-neutral operation,
   place its canonical action in `toolCall._meta.nxtlinq.action`.
4. Preserve the session ID and use the Host-provided project context.

### You usually do not need to

- Import the Nxtlinq SDK.
- Read the trust store.
- Sign project policy.
- Implement Host approval behavior.

Direct filesystem, process, network, or MCP operations that do not cross the
Gateway are outside its message-layer guarantee. If those paths must be
controlled, the deployment needs an enforcing broker, Agent-side guard, or OS
sandbox.

## End user

This is the person using an ACP Host to work with an Agent.

### You do

1. Select the project or workspace configured by the Host.
2. Ask the Agent to perform work.
3. Respond to approval prompts when the Host chooses to show them.
4. Read the Host's allowed or denied result.

### You do not need to

- Write a manifest.
- Manage public or private keys.
- Configure a trust store.
- Start the Gateway manually when the Host integration is configured.

A request may still be rejected after Nxtlinq allows it because the Host or
user may narrow authority. A Nxtlinq denial cannot be overridden by the Host or
user.

## Nxtlinq maintainer

Nxtlinq supplies and maintains:

- `@nxtlinq/attest` for manifest creation, signing, and verification.
- `@nxtlinq/authorization-gateway` and its ACP adapter.
- The versioned `nxtlinq.authorization/v1` canonical action contract.
- Fail-closed policy evaluation and redacted decision receipts.
- Integration documentation, Reference Demo, and conformance tests.

Nxtlinq does not own the Host's approval UX, the Agent's direct execution
paths, project policy choices, or deployment trust enrollment.

## Production handoff summary

| From | To | Deliverable |
|---|---|---|
| Nxtlinq | Host integrator | Gateway package, Host Integration Guide, and Reference Demo. |
| Agent provider | Host integrator | Existing ACP Agent command, arguments, and required environment names. |
| Project authorization owner | Deployment operator | Signed project policy, stable `signerKeyId`, and public key. Never the private key. |
| Deployment operator | Host configuration | Project root, trust-store path, receipt path, and Gateway launch arguments. |
| Host | End user | Project selection and approval/result experience. |

The integration is ready for a real-Agent E2E test when these handoffs are
complete and the Host passes the conformance checklist in the
[ACP Host Integration Guide](acp-host-integration.md#host-conformance-checklist).
