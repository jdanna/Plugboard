/** GitHub's stage 3 automation steps (github-integration-plan.md; integrations/index.ts registers `STEPS3` after the
 *  other GitHub steps): start a workflow, create a draft release, make an issue a sub-issue. Each asks GitHub first, then
 *  keeps the records as GitHub now has them (`remember`). No step publishes a release, merges, pushes or deletes. */
import { type ActionClass, type ActionContext, type Setting } from "../../automations/actions";
import { Invalid } from "../../services/errors";
import { REPLACE, RemoteAction, checkLinked } from "../automations";
import { IntegrationError } from "../base";
import * as connections from "../connections";
import * as sync from "../sync";
import type { GitHub } from "./index";
import { escapeValue } from "./markdown";
import { MAX_INPUTS, addSubIssue, createDraftRelease, dispatchWorkflow, permissionLevel, permissionRefusal } from "./stage3";

/** The longest release notes GitHub takes. */
const MAX_NOTES = 125_000;

function connectionSetting(writesTo: string | null, label = "GitHub"): Setting {
  return { key: "connection_id", type: "integration", label, provider: "github", required: true, ...(writesTo ? { writes_to: writesTo } : {}) };
}

const repoSetting: Setting = { key: "repo", type: "remote_choice", label: "Repository", required: true, choices: "repositories",
  connection_key: "connection_id", placeholder: "owner/name", help: "A repository the connection reaches, or {tokens}" };

/** The optional record column of a step with a connection: it must link records through the same connection. */
function sameConnection(action: RemoteAction, a: ActionContext, key = "field_id") {
  const [f, conn, provider, spec] = action.recordColumn(a, key);
  if (conn.id.toLowerCase() !== String(action.config.connection_id ?? "").toLowerCase()) {
    throw new Invalid(`“${f.name}” links records through another connection. Choose a column that uses the step's connection.`);
  }
  return [f, conn, provider, spec] as const;
}

/** Refuse the step with a clear message when the installation lacks a permission (an owner has not approved the new
 *  permissions yet). Checked before the generic check of what the connection may change. */
function needPermission(a: ActionContext, config: Record<string, any>, key: string, what: string, label: string): void {
  let settings: Record<string, any> | null = null;
  try {
    settings = connections.forWorkspace(a.ctx, a.board.workspace_id, config.connection_id).settings ?? {};
  } catch {
    return; // `connection()` gives its own message
  }
  if (!settings.read_only && permissionLevel(settings, key) < 2) throw new Invalid(permissionRefusal(what, label).message);
}

/** `key = template` lines: the keys as written (they are names, never tokens), each value rendered. */
export function inputLines(template: string): [string, string][] {
  const out: [string, string][] = [];
  for (const raw of String(template ?? "").replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) throw new Invalid(`Inputs: '${line.slice(0, 60)}' is not 'name = value'`);
    const key = line.slice(0, at).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(key)) throw new Invalid(`Inputs: '${key.slice(0, 60)}' is not a valid input name`);
    if (out.some(([k]) => k === key)) throw new Invalid(`Inputs: '${key}' is there twice`);
    out.push([key, line.slice(at + 1).trim()]);
  }
  if (out.length > MAX_INPUTS) throw new Invalid(`Inputs: GitHub takes at most ${MAX_INPUTS} inputs`);
  return out;
}

export class RunWorkflow extends RemoteAction {
  static key = "github.run_workflow";
  static label = "GitHub: start a workflow";
  static description = "Starts a GitHub Actions workflow that has a workflow_dispatch trigger. The run's address goes into the run log. " +
    "With a column that links workflow runs, the item links the new run. The workflow is never started twice for one step. " +
    "Warning: the inputs hold values from the board, which members can type. A workflow that puts ${{ inputs.<name> }} into a run: " +
    "command runs that text as a command. In the workflow, pass each input through env: and use it as \"$NAME\".";
  static settings: Setting[] = [
    connectionSetting("workflows"),
    repoSetting,
    { key: "workflow", type: "remote_choice", label: "Workflow", required: true, choices: "workflows", connection_key: "connection_id", context: ["repo"],
      placeholder: "ci.yml", help: "The workflow's file name. It must have a workflow_dispatch trigger." },
    { key: "ref", type: "template", label: "Branch or tag", placeholder: "main", help: "Empty: the repository's default branch" },
    { key: "inputs", type: "template_long", label: "Inputs", placeholder: "environment = staging\nversion = {Version}",
      help: `One input per line: name = value. The value may use {tokens}. At most ${MAX_INPUTS} inputs. ` +
        "Values from the board are not checked: never put an input straight into a run: command of the workflow." },
    { key: "field_id", type: "record_column", label: "Link the run in (optional)", provider: "github", entities: ["WorkflowRun"],
      help: "A column of this board that links workflow runs through the same connection" },
  ];

  static validate(config: Record<string, any>): void {
    super.validate(config);
    inputLines(config.inputs ?? "");
  }

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    needPermission(a, this.config, "actions", "start workflows", "Actions");
    const [conn, provider] = this.connection(a);
    const column = this.config.field_id ? sameConnection(this, a) : null;
    if (column) checkLinked(this, a, column[0]);
    const api = await connections.api(a.ctx, conn);
    const render = (v: unknown) => String(a.tokens.render(String(v ?? "")) ?? "").trim();
    const inputs = Object.fromEntries(inputLines(this.config.inputs ?? "").map(([k, v]) => [k, render(v)]));
    let out;
    try {
      out = await dispatchWorkflow((provider as GitHub).stage3, api, render(this.config.repo), render(this.config.workflow), render(this.config.ref), inputs);
    } catch (e) {
      if (e instanceof IntegrationError && e.remoteStatus === 422) {
        throw new IntegrationError(`${e.message}. Check that the workflow has a workflow_dispatch trigger, that the branch exists, and that the inputs match the workflow's.`);
      }
      throw e;
    }
    const rec = out.record;
    let linked: unknown = {};
    if (rec) {
      linked = a.ctx.db.tx(() => {
        this.remember(a, conn, "WorkflowRun", rec);
        return column ? this.link(a, column[0], rec) : {};
      });
      if (!linked) throw this.notLinked(a, column![0], rec);
    }
    return { repo: out.repo, workflow: render(this.config.workflow), ref: out.ref, inputs: Object.keys(inputs), workflow_run_id: out.workflow_run_id,
      run_url: out.run_url, html_url: out.html_url, ...(rec ? { record: rec.display } : {}) };
  }
}

export class CreateRelease extends RemoteAction {
  static key = "github.create_release";
  static label = "GitHub: create a draft release";
  static description = "Creates a draft release with a new tag. Plugboard never publishes it: a person publishes it in GitHub. " +
    "The notes are Markdown; column values in them read as plain text.";
  static settings: Setting[] = [
    connectionSetting("Release"),
    repoSetting,
    { key: "tag", type: "template", label: "Tag", required: true, placeholder: "v{Version}", help: "The new tag's name. GitHub makes the tag when the release is published." },
    { key: "target", type: "template", label: "Target", placeholder: "main", help: "The branch or commit the tag points to. Empty: the default branch." },
    { key: "name", type: "template", label: "Name", placeholder: "Release {Version}" },
    { key: "notes", type: "template_long", label: "Notes", placeholder: "## Changes\n{Description}" },
    { key: "field_id", type: "record_column", label: "Link the release in (optional)", provider: "github", entities: ["Release"],
      help: "A column of this board that links releases through the same connection" },
    REPLACE,
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    needPermission(a, this.config, "contents", "create releases", "Contents");
    const [conn, provider] = this.connection(a);
    const column = this.config.field_id ? sameConnection(this, a) : null;
    if (column) checkLinked(this, a, column[0]);
    const api = await connections.api(a.ctx, conn);
    const render = (v: unknown) => String(a.tokens.render(String(v ?? "")) ?? "").trim();
    let notes = String(a.tokens.render(String(this.config.notes ?? ""), { escape: escapeValue }) ?? "").replaceAll("\r\n", "\n").trim();
    if (notes.length > MAX_NOTES) notes = notes.slice(0, MAX_NOTES);
    const values = { repo: render(this.config.repo), tag: render(this.config.tag), target: render(this.config.target), name: render(this.config.name), notes };
    if (!values.tag) throw new Invalid("Tag: empty for this item");
    const rec = await createDraftRelease((provider as GitHub).stage3, api, values);
    const linked = a.ctx.db.tx(() => {
      // A record that GraphQL did not give yet (`partial`): the sync reads it whole. Kept from the REST answer, its next
      // read would differ and tell a change that this step made.
      if (rec.partial) sync.requestSync(a.ctx, conn);
      else this.remember(a, conn, "Release", rec);
      return column ? this.link(a, column[0], rec) : {};
    });
    if (!linked) throw this.notLinked(a, column![0], rec);
    return { record: rec.display, tag: values.tag, draft: true, url: rec.fields.url ?? null };
  }
}

const ROLES: Record<string, string> = { child: "A sub-issue of the other issue", parent: "The parent of the other issue" };

export class AddSubIssue extends RemoteAction {
  static key = "github.add_sub_issue";
  static label = "GitHub: add a sub-issue";
  static description = "Makes one issue a sub-issue of another. Both issues must belong to repositories of the same owner.";
  static settings: Setting[] = [
    { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "github", entities: ["Issue"] },
    { key: "role", type: "select", label: "The item's issue becomes", options: Object.keys(ROLES), labels: ROLES, default: "child" },
    { key: "other", type: "template", label: "Other issue", required: true, placeholder: "#123",
      help: "#123 (the same repository), owner/repo#123, or the issue's address. It may use {tokens}." },
    { key: "replace_parent", type: "toggle", label: "Move a sub-issue that has another parent" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const gh = provider as GitHub;
    const api = await connections.api(a.ctx, conn);
    if (permissionLevel(api.settings, "issues") < 2) throw new Invalid(permissionRefusal("change issues", "Issues").message);
    const other = String(a.tokens.render(String(this.config.other ?? "")) ?? "").trim();
    if (!other) throw new Invalid("Other issue: empty for this item");
    const mine = await gh.locate(api, spec.key, id);
    const own = await gh.stage3.issueByRef(api, `${mine.repo}#${mine.number}`, mine.repo);
    const that = await gh.stage3.issueByRef(api, other, mine.repo);
    if (!own) throw new IntegrationError("GitHub: the item's issue is gone");
    if (!that) throw new Invalid(`Other issue: no issue '${other}' in the connection's repositories`);
    if (that.node === own.node || that.id === own.id) throw new Invalid("Other issue: an issue cannot be its own sub-issue");
    const asChild = this.config.role !== "parent";
    const parent = asChild ? that : own;
    const child = asChild ? own : that;
    await addSubIssue(gh.stage3, api, parent, child, Boolean(this.config.replace_parent));
    // Both changed: the sub-issue's parent, the parent's count. Read both again.
    const recs = await gh.fetch(api, "Issue", [parent.node, child.node]);
    a.ctx.db.tx(() => {
      for (const r of recs) if (!r.deleted) this.remember(a, conn, "Issue", r);
    });
    return { parent: `${parent.repo}#${parent.number}`, sub_issue: `${child.repo}#${child.number}` };
  }
}

/** In the editor's menu order. */
export const STEPS3: ActionClass[] = [RunWorkflow, CreateRelease, AddSubIssue];
