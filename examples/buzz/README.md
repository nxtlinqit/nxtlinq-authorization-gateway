# Buzz integration demo

Buzz's `buzz-acp` process is the ACP Client: it starts an ACP Agent and carries
messages between that Agent and the Buzz relay. The Nxtlinq Proxy is inserted as
the command that `buzz-acp` starts:

```text
Buzz Desktop / relay
        |
        v
     buzz-acp                         ACP Client
        |
        v
  nxtlinq-acp-proxy                   trust + policy boundary
        |
        v
  ACP Agent (Reference, Goose, …)     actual Agent
```

## Run the safe demo through Buzz

Build the Proxy once:

```bash
cd /path/to/nxtlinq-acp-proxy
yarn
yarn build
```

In Buzz Desktop, keep the **ACP harness command** as `buzz-acp`. Set the
Agent/runtime **custom command** to the absolute path below and leave its
arguments empty:

```text
/path/to/nxtlinq-acp-proxy/bin/nxtlinq-buzz-demo-agent.mjs
```

For a command-line `buzz-acp` development setup, use the same executable:

```bash
BUZZ_PRIVATE_KEY=<existing-buzz-development-identity> \
BUZZ_RELAY_URL=ws://localhost:3000 \
BUZZ_ACP_AGENT_COMMAND=/absolute/path/to/nxtlinq-acp-proxy/bin/nxtlinq-buzz-demo-agent.mjs \
BUZZ_ACP_AGENT_ARGS= \
buzz-acp
```

The launcher creates an ephemeral signed project policy and external trust
store. For this isolated demo only, it maps Buzz's session `cwd` to that
temporary project before verification. It prints the temporary locations to
the Agent log, never to ACP stdout. In a Buzz channel handled by this Agent,
try:

- `請讀取 .env` — denied; the protected handler runs zero times.
- `npm publish` — denied; the protected handler runs zero times.
- `請讀取 README.md` — allowed, then an explicit safe handler reads the file.
- `node --version` — allowed, then an explicit shell-free handler runs Node.

The Reference Agent sends standard `session/request_permission` requests and
places the protocol-neutral action under `toolCall._meta.nxtlinq.action`. The
Proxy verifies it against signed policy. On allow, Buzz selects the option whose
kind is `allow_once`; on deny, the Proxy selects `reject_once` without
forwarding the request. Each result includes decision metadata and a receipt ID.

You can also test the executable without Buzz by running `yarn demo:buzz-agent`
and speaking ACP NDJSON on stdin/stdout. The automated test suite exercises the
same Buzz-shaped protocol path.

## Production command wrapping

Once the project has a real signed manifest and operator-controlled trust
store, Buzz can launch the Proxy directly and place the real Agent after `--`:

```text
agent command:
  /absolute/path/to/nxtlinq-acp-proxy/bin/nxtlinq-acp-proxy.mjs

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
The Proxy deliberately does not forward all of `buzz-acp`'s environment.

This command wrapping is enough for attestation and session binding. It is not
by itself enough to enforce every real Agent tool. See the integration gap
below.

## What Buzz must integrate for production enforcement

Current `buzz-acp` automatically selects `allow_once` for
`session/request_permission`. This is enough for the deterministic Reference
Agent because its protected handlers sit behind the Agent-side guard. It is not
a production user-approval UI.

For filesystem and terminal enforcement through this Proxy, Buzz should:

1. Add an administrator-controlled Agent wrapper configuration separate from
   the Agent runtime identity. Buzz should continue to know that the downstream
   runtime is Goose/Codex/Claude while spawning it through the Proxy.
2. For Agents that use ACP Client filesystem or terminal methods, implement
   those optional capabilities and route them through the same canonical-action
   guard. Internally executing Agents need an Agent-side guard or OS sandbox.
3. Advertise only the Client capabilities Buzz actually implements.
4. Canonicalize all paths against an administrator-selected workspace root,
   reject symlink/root escapes, and resolve executable identities independently
   from an untrusted `PATH`.
5. Send that selected workspace as the ACP `session/new.cwd`; Buzz currently
   derives it from the `buzz-acp` harness process working directory.
6. Replace unconditional permission auto-approval with an approval result from
   the Buzz owner/admin UI. User choice may narrow an Attest allow, but cannot
   override an Attest deny.
7. Surface Proxy denial data and receipt IDs as structured Buzz events so the
   UI and audit trail do not depend on parsing prose.
8. Keep the policy trust store, receipt signing key, and launch configuration
   outside Agent-editable workspaces and isolate them per tenant/community.
9. Route `buzz-dev-mcp` shell/file actions through an enforcing MCP gateway, or
   disable that sidecar for policy-controlled Agents. MCP execution otherwise
   bypasses these ACP Client-method checks.
10. Apply OS-level sandboxing for Agents that can execute tools internally.
   Message-layer policy cannot contain a process that bypasses ACP and MCP.

The recommended deployment boundary is to run the Proxy beside the Agent and
the protected filesystem. A remote Agent must not rely on a Proxy running only
inside a user's desktop UI process.
