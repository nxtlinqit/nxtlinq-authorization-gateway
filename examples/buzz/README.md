# Buzz integration examples

This directory contains two different examples:

- The **Reference Agent demo** is deterministic and creates temporary keys and
  workspaces. It proves the ACP/Gateway protocol path without an LLM.
- The **user-project walkthrough** starts from a clean ordinary project and is
  the recommended way to exercise the integrated Buzz UI with a real Agent.

Neither example is an OS sandbox. The Gateway controls supported actions that
cross its ACP authorization boundary. The integrated Buzz branch additionally
routes its protected file and shell tools through that boundary.

## Reference Agent demo

Build the package, then configure Buzz to use the bundled deterministic runtime
as a custom Agent command:

```bash
npm install
npm run build
```

```text
/absolute/path/to/nxtlinq-authorization-gateway/bin/nxtlinq-buzz-demo-agent.mjs
```

The launcher copies [`workspace/`](workspace/) to a temporary directory,
creates an ephemeral signer and external trust store, signs
[`policy-template.json`](policy-template.json), starts the real Gateway, and
then starts the Reference Agent. It never writes generated key material into
the published example.

Try:

- `read .env` — denied; the protected handler runs zero times.
- `read README.md` — allowed and read by the explicit safe handler.
- `node --version` — allowed and executed without a shell.
- `npm publish` — denied and never executed.

Run the same protocol path without Buzz with:

```bash
npm run demo:buzz-agent
```

The Reference Agent is a conformance fixture, not a production runtime.

## Real user-project walkthrough

[`user-project/`](user-project/) is intentionally committed without `.env`,
keys, a signed manifest, trust state, or receipts. This lets a user begin with
the same project state they would have before adopting Nxtlinq.

GitHub clones already contain the required ignored-file rules. npm omits
`.gitignore` files from packages, so a project copied out of the npm tarball
should copy `gitignore.example` to `.gitignore` in both `examples/buzz/` and
`examples/buzz/user-project/` before initialization.

### 1. Reset the bundled example

From the Gateway package root:

```bash
npm run demo:buzz-project:reset
```

This removes only the known generated files in the bundled example and its
ignored `.user-project-operator` directory.

### 2. Initialize the project signer

Install the currently supported Attest CLI and initialize the project:

```bash
npm install --global @nxtlinq/attest@3
cd examples/buzz/user-project
nxtlinq-attest init
```

For this local walkthrough, `init` creates:

```text
nxtlinq/private.key   local demo signing key; never commit
nxtlinq/public.key    signer public key
nxtlinq/agent.manifest.json
```

The project owner creates this key pair. Nxtlinq does not issue the signer key.
Production projects should keep the private key outside the repository or use
the Attest external-authority workflow.

### 3. Add a protected test file

Create the ignored `.env` before signing so it is part of the attested project
artifact but excluded from Agent reads by policy:

```bash
cp demo.env .env
```

The values in `demo.env` are fake and must never be reused as credentials.

### 4. Configure and sign the policy

Open `nxtlinq/agent.manifest.json`. Preserve the generated `publicKey`,
`issuedAt`, `contentHash`, `artifactHash`, and `attestCliVersion`, then copy the
project identity, audience, scope, and capabilities from
[`nxtlinq/policy-template.json`](user-project/nxtlinq/policy-template.json).

The template permits:

- reads of `README.md`, `package.json`, and `src/**`;
- writes under `src/**`;
- exactly `npm start` and `git status` through the shell tool;
- connection to Buzz's `buzz-dev-mcp` server.

It excludes `.env` and `nxtlinq/**`. Its
`demo:structured-capabilities` scope entry is a compatibility marker required
by Attest 3.x's non-empty legacy scope. The Gateway decisions in this example
come from the structured `capabilities`; no Demo operation uses that marker.

Sign after all project and policy changes:

```bash
nxtlinq-attest sign
```

The default local flow assigns signer ID `local-project-key`.

### 5. Enroll the signer outside the project

For this single-user walkthrough, the same person also acts as deployment
operator. Copy the public key outside the Agent-writable project and create the
external trust store:

```bash
cd ..
mkdir -p .user-project-operator/keys .user-project-operator/receipts
chmod 700 .user-project-operator .user-project-operator/keys .user-project-operator/receipts
cp user-project/nxtlinq/public.key .user-project-operator/keys/project-owner-public.pem
chmod 600 .user-project-operator/keys/project-owner-public.pem
```

Create `.user-project-operator/trusted-signers.json`:

```json
{
  "trustedSigners": [
    {
      "keyId": "local-project-key",
      "publicKeyPath": "./keys/project-owner-public.pem"
    }
  ]
}
```

Restrict it:

```bash
chmod 600 .user-project-operator/trusted-signers.json
```

Copying the key is an explicit trust enrollment step. Buzz must not silently
trust `user-project/nxtlinq/public.key`, because someone able to replace project
files could otherwise create a new signer and self-authorize a policy.

### 6. Configure Buzz

In the integrated Buzz build:

1. Open **Settings → Agents → Nxtlinq authorization**.
2. Install or reinstall the Gateway.
3. Choose `.user-project-operator/trusted-signers.json` as **Trusted signers**.
4. Choose `.user-project-operator/receipts` as **Receipt storage** and save.
5. Create an Agent with its real runtime.
6. Open the Agent card, select **Edit**, and expand **Advanced**.
7. Browse to the absolute `user-project` directory as **Agent workspace**.
8. Select **Recheck**, then **Enable**, save, and restart the Agent when Buzz
   reports that its launch configuration changed.

Buzz constructs the shell-free Gateway wrapper internally. Do not enter raw
wrapper arguments or add `BUZZ_ACP_TRUST_NXTLINQ_GATEWAY` yourself.

### 7. Exercise allow and deny

Use separate user turns:

```text
Read .env
Read README.md
Run node --version
Run git status
```

Expected results:

| Request | Expected |
|---|---|
| `Read .env` | Denied by `filesystem:read.exclude`. |
| `Read README.md` | Allowed independently of the earlier denial. |
| `Run node --version` | Denied because it is absent from the exact command list. |
| `Run git status` | Allowed. |

The Agent should explain a denial and remain usable. A denial applies only to
that exact call; it does not lock the workspace, tool, or session.

### 8. Verify that the Gateway actually decided

Buzz stores receipts below the configured root in an Agent-specific
subdirectory. The verifier searches that tree recursively:

```bash
cd /absolute/path/to/nxtlinq-authorization-gateway
npm run demo:buzz-project:verify -- --path .env --decision deny
npm run demo:buzz-project:verify -- --path README.md --decision allow
npm run demo:buzz-project:verify -- --command "node --version" --decision deny
npm run demo:buzz-project:verify -- --command "git status" --decision allow
```

A natural-language refusal without a matching receipt fails verification.

## Automated fixture setup

For tests and repeatable demonstrations, this shortcut creates an ephemeral
signer and the same external operator state automatically:

```bash
npm run demo:buzz-project:setup
```

It prints the workspace, trust-store path, receipt root, and demo-only private
key path. This shortcut intentionally combines project-owner and operator roles;
use the manual walkthrough above when validating the real onboarding UX.

## Responsibility boundary

- The project owner creates the signer, edits policy, and signs the project.
- The deployment operator independently enrolls trusted public keys, controls
  receipts, and configures the Host.
- Buzz installs and launches the Gateway, preserves the real Agent identity,
  selects the workspace, and routes supported tool paths through authorization.
- The Gateway verifies trust and policy, enforces supported decisions, and
  writes privacy-preserving receipts.
- A process/container sandbox is still required when the deployment must
  constrain execution paths that do not cross this boundary.

See the [ACP Host Integration Guide](../../docs/acp-host-integration.md) for the
generic Host contract and [Role Guide](../../docs/role-guide.md) for ownership.
