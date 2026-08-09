# Changelog

## 0.3.0 - 2026-08-10

### Added

- `--check` mode for verifying the project, signed policy, external trust
  store, and receipt destination without starting a downstream Agent.
- A persistent Buzz user-project example with independently verifiable allow
  and deny receipts.
- A clean reset command for removing generated demo keys, signatures,
  environment files, trust state, and receipts.

### Changed

- The Buzz reference launcher now exercises signed `mcp:connect` policy and
  preserves the Host approval step for allowed permission requests.
- Buzz documentation now distinguishes the project owner's signer key from
  the deployment operator's external trust enrollment.
- The Buzz walkthrough reflects the integrated Settings and Agent preset UI;
  end users no longer enter raw wrapper arguments or trust environment flags.

### Security

- Setup checking rejects trust stores or receipt destinations inside the
  Agent-writable project.
- Setup checking validates private receipt-directory ownership without
  creating state or starting an Agent.
- Published examples contain no generated private keys, trust stores,
  receipts, `.env`, signatures, or project public keys.

## 0.2.0 - 2026-08-06

- Published the protocol-neutral authorization boundary and ACP adapter with
  trusted project binding, policy enforcement, and redacted receipts.
