/** SSH's automation step (integrations/ssh/actions.py; integrations/index.ts registers `STEPS`). */
import { type ActionClass, type ActionContext } from "../../automations/actions";
import { Invalid } from "../../services/errors";
import { RemoteAction } from "../automations";
import * as connections from "../connections";
import { type Ssh, SshError } from "./index";

export const MAX_COMMAND = 10_000;

export class SendCommand extends RemoteAction {
  static key = "ssh.send_command";
  static label = "SSH: send a command";
  static description = "Runs a command on the host in its user's shell and waits for it (60 s at most). A status other than 0 " +
    "fails the step; the run log keeps the ends of its output.";
  static settings = [
    { key: "connection_id", type: "integration", label: "Host", provider: "ssh", required: true },
    { key: "command", type: "template_long", label: "Command", required: true, placeholder: "sudo systemctl restart app",
      help: "The user's shell runs this text after it fills in the {tokens}. Cell values go into the command unquoted, so a value " +
        "can add commands of its own: everyone who can change the cells (members, API keys, inbound hooks, imports) can then " +
        "run commands as the SSH user. Put a token in single quotes ('{Branch}') to pass its value as one word. A value that " +
        "holds a single quote can still end the quotes: use only columns that people you trust change." },
  ];
  static outputs = { "$ssh.output": "What the last SSH command printed (stdout)", "$ssh.error": "What the last SSH command wrote to stderr" };

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [conn, provider] = this.connection(a);
    // Values go in as they are: the text is a command line, built from columns as the person setting it up chose. The
    // help text says so, and how to quote a value (INTG-7).
    const command = String(a.tokens.render(this.config.command || "")).trim();
    if (!command) throw new Invalid("Command: empty for this item");
    if (command.length > MAX_COMMAND) throw new Invalid(`Command: longer than ${MAX_COMMAND.toLocaleString("en-US")} characters for this item`);
    const done = await (provider as Ssh).runCommand(await connections.api(a.ctx, conn), command);
    if (done.exit_status !== 0) {
      const how = done.exit_status !== null ? `status ${done.exit_status}` : `signal ${done.signal || "unknown"}`;
      const said = (done.stderr || done.stdout).trim().slice(-500);
      throw new SshError(`The command ended with ${how}` + (said ? `: ${said}` : ""));
    }
    // For later steps: the output as a value, without the line break commands end with ("echo hi" gives "hi").
    const strip = (s: string) => s.replace(/\n$/, "").replace(/\r$/, "");
    a.outputs["$ssh.output"] = strip(done.stdout);
    a.outputs["$ssh.error"] = strip(done.stderr);
    return { ...done };
  }
}

/** In the editor's menu order. */
export const STEPS: ActionClass[] = [SendCommand];
