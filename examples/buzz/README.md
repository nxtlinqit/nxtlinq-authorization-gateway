# Buzz Reference Demo Guide

> **Demo only:** this guide runs a deterministic Reference Agent, an ephemeral
> manifest, and an ephemeral trust store to demonstrate the authorization path.
> Production Hosts must launch `nxtlinq-authorization-gateway` around their real
> ACP Agent. See the [ACP Host Integration Guide](../../docs/acp-host-integration.md)
> for the supported integration contract.

Buzz's `buzz-acp` process is the ACP Client: it starts an ACP Agent and carries
messages between that Agent and the Buzz relay. The Nxtlinq Gateway is inserted as
the command that `buzz-acp` starts:

```text
Buzz Desktop / relay
        |
        v
     buzz-acp                         ACP Client
        |
        v
  nxtlinq-authorization-gateway       trust + policy boundary
        |
        v
  ACP Agent (Reference, Goose, …)     actual Agent
```

## Run the safe demo through Buzz

Build the Gateway once:

```bash
cd /path/to/authorization-gateway
yarn
yarn build
```

In Buzz Desktop, keep the **ACP harness command** as `buzz-acp`. Set the
Agent/runtime **custom command** to the absolute path below and leave its
arguments empty:

```text
/path/to/authorization-gateway/bin/nxtlinq-buzz-demo-agent.mjs
```

The reference agent advertises one fixed ACP model named
`Nxtlinq Reference Demo` (`nxtlinq-reference`). This is a deterministic demo
engine rather than an LLM; the model entry lets clients such as Buzz discover
and select the harness without requiring an external model provider or API key.

For Buzz channel turns, the reference agent also follows the reply target in
the Buzz prompt and publishes its final result with `buzz messages send
--reply-to`. ACP `agent_message_chunk` remains activity telemetry; it is not a
substitute for the threaded channel reply.

The demo launcher explicitly passes `BUZZ_RELAY_URL`, `BUZZ_PRIVATE_KEY`, and
`BUZZ_AUTH_TAG` through the Gateway so the Buzz-specific response adapter can
sign and publish that reply. This is a narrow adapter opt-in: the generic Gateway
continues to strip ambient credentials unless each variable is named with
`--pass-env`.

For a command-line `buzz-acp` development setup, use the same executable:

```bash
BUZZ_PRIVATE_KEY=<existing-buzz-development-identity> \
BUZZ_RELAY_URL=ws://localhost:3000 \
BUZZ_ACP_AGENT_COMMAND=/absolute/path/to/authorization-gateway/bin/nxtlinq-buzz-demo-agent.mjs \
BUZZ_ACP_AGENT_ARGS= \
buzz-acp
```

The launcher creates an ephemeral signed project policy and external trust
store. For this isolated demo only, it maps Buzz's session `cwd` to that
temporary project before verification. It prints the temporary locations to
the Agent log, never to ACP stdout. In a Buzz channel handled by this Agent,
try:

- `read .env` — denied; the protected handler runs zero times.
- `npm publish` — denied; the protected handler runs zero times.
- `read README.md` — allowed, then an explicit safe handler reads the file.
- `node --version` — allowed, then an explicit shell-free handler runs Node.

The Reference Agent sends standard `session/request_permission` requests and
places the protocol-neutral action under `toolCall._meta.nxtlinq.action`. The
Gateway verifies it against signed policy. On allow, Buzz selects the option whose
kind is `allow_once`; on deny, the Gateway selects `reject_once` without
forwarding the request. Each result includes decision metadata and a receipt ID.

You can also test the executable without Buzz by running `yarn demo:buzz-agent`
and speaking ACP NDJSON on stdin/stdout. The automated test suite exercises the
same Buzz-shaped protocol path.

## Compare the demo with production

The bundled command is intentionally self-contained:

```text
nxtlinq-buzz-demo-agent
  -> creates ephemeral demo policy
  -> starts nxtlinq-authorization-gateway
  -> starts the deterministic Reference Agent
```

Do not deploy that launcher as a production Agent. In production, the project
authorization owner creates and signs the real manifest before Buzz starts the
Gateway.

## Production command wrapping

Once the project has a real signed manifest and operator-controlled trust
store, Buzz can launch the Gateway directly and place the real Agent after `--`:

```text
agent command:
  /absolute/path/to/authorization-gateway/bin/nxtlinq-authorization-gateway.mjs

agent arguments:
  --project
  /absolute/path/to/project
  --trust-store
  /operator-controlled/nxtlinq/trust.json
  --receipt-dir
  /operator-controlled/nxtlinq/receipts
  --
  /absolute/path/to/real-acp-agent
  <real-agent-arguments...>
```

Add `--pass-env NAME` for each credential that the real Agent genuinely needs.
The Gateway deliberately does not forward all of `buzz-acp`'s environment.

This command wrapping is enough for attestation and session binding. It is not
by itself enough to enforce every real Agent tool. See the integration gap
below.

## Production responsibility boundary

Buzz does not implement Nxtlinq policy evaluation. Its minimum integration is
to provide an administrator-controlled executable wrapper configuration while
preserving the selected downstream Agent identity.

Buzz owns its behavior after a Nxtlinq allow. It may automatically select
`allow_once`, present an approval UI, or reject the operation according to its
own product policy. A Nxtlinq deny is final and is returned without forwarding
the permission request to Buzz.

For the wrapper integration, Buzz needs to:

1. Launch the Gateway around the selected ACP Agent.
2. Send the administrator-selected workspace as ACP session `cwd`.
3. Preserve ACP `_meta` fields and structured decision evidence.
4. Keep trust-store, receipt, and launch configuration outside Agent control.

Filesystem, terminal, MCP, network, or OS operations that do not cross this ACP
connection are outside the Gateway guarantee. Buzz may route those paths through
additional guards or sandboxing according to its own deployment requirements.

The complete command, protocol behavior, decision semantics, configuration
ownership, and conformance checklist are defined in the
[ACP Host Integration Guide](../../docs/acp-host-integration.md).
