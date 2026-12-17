import type { ProcResult, ProcRunner } from "../../src/proc.ts";

export interface Call {
  cmd: string;
  args: string[];
  cwd: string;
  input?: string;
}

export type Responder = (call: Call) => Partial<ProcResult> | undefined;

/** A ProcRunner that records calls and answers from `respond` (default: exit 0, empty output). */
export function fakeProc(respond: Responder = () => undefined): { run: ProcRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: ProcRunner = async (cmd, args, options) => {
    const call: Call = { cmd, args: [...args], cwd: options.cwd };
    if (options.input !== undefined) call.input = options.input;
    calls.push(call);
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...respond(call) };
  };
  return { run, calls };
}
