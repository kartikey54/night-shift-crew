# Working in this repo

What this is: the Night Shift crew. Read `docs/SPEC.md` first; it is the source of truth.

## Rules
- TypeScript, ESM, run by Node 22.18+ directly (`node src/cli.ts`). No build step, no tsx, no ts-node.
  Use only erasable TypeScript syntax: no enums, no namespaces, no parameter properties. Import local
  files with the `.ts` extension.
- One runtime dependency: `@future-agi/omega-core`. Dev tooling is fine if small (typescript for `tsc --noEmit`).
- Tests: `node --test test/` only. Offline. Fakes for git, gh, SonarQube, Tirion and models.
- Small functions, explicit types, no unused code, no duplicated blocks. SonarQube analyses this repo.
- Never log secrets. Mask tokens in any logged command or URL.
- No em-dashes in any text, comments or docs. Plain short sentences.

## Omega API notes (package `@future-agi/omega-core`, types in node_modules/@future-agi/omega-core/dist)
- Workflows: `defineWorkflow({ id, name, steps: [inputStep(), toolStep(id, toolOrName, { arguments }), agentStep(id, agentSpec, { input }), outputStep("final", { inputFrom })] }).workflow`.
  Templates like `{{input.x}}` and `{{nodes.<id>.content.y}}`.
- Tools: `tool({ name, description, inputSchema: { field: "string" }, execute: async (input) => result })`.
- Runner: `new AgentWorkflowRunner({ runtime, agents: [spec], onEvent })` where `runtime = new OmegaRuntime({ tools: ToolRegistry, providers: new ProviderRegistry().register(provider) })`, or `createOmega({ providers, tools }).runtime`.
  `runner.run(workflow, { input })`, `runner.resume(workflow, { input }, { checkpoint })`.
  `onEvent` is awaited; save the checkpoint when `event.kind === "workflow.checkpointed"` (`event.checkpoint`, has `superstep`, `completedNodeIds`, `nextNodeIds`, `state.input`).
- Models: `createProviderFromModel("anthropic:claude-sonnet-5-5")` reads ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL.
- CLI workers: `createShellSubagentProfile({ id, name, command, args, env, timeoutMs })`, `new CommandSubagentRunner().run({ task, profile, sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }), trace, parent: { agentId } })` returns status (succeeded|failed|timed_out|cancelled), exit code, stdout/stderr previews.
  Durable sessions: `SubagentSupervisor` with `FileSubagentSessionStore(path)`.
- Look at the `.d.ts` files before guessing a signature.

## Tirion headless
`tirion -C <dir> --prompt @file --format jsonl --mode build --access workspace --prompt-permission-mode fail-on-ask --session-id <id> [--resume-existing]`.
A recorded stream is in `test/fixtures/tirion-sample.jsonl`: event types stream_header (data.session_id, data.model), tool_call_started/completed, text_delta, completed and session_usage (data.cost.input_tokens, output_tokens, estimated_usd_micros), run_outcome (data.outcome.status).
