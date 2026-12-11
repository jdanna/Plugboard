/** GitHub's own automation steps (github-integration-plan.md 4.9; integrations/index.ts registers `STEPS` after the
 *  provider's generic steps). Each asks GitHub first, then keeps the record as GitHub now has it (`remember`), so the
 *  webhook of the same change is no news. No step merges, pushes or deletes. */
import { type ActionClass, type ActionContext, type Setting } from "../../automations/actions";
import { Invalid } from "../../services/errors";
import { RemoteAction } from "../automations";
import * as connections from "../connections";
import type { GitHub } from "./index";
import { escapeValue } from "./markdown";
import { PEOPLE_STEPS } from "./people";
import { splitList } from "./status";

/** GitHub refuses a comment longer than this. */
const MAX_COMMENT = 65_536;

function column(entities: string[], extra: Setting = {}): Setting {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "github", entities, ...extra };
}

export class Comment extends RemoteAction {
  static key = "github.comment";
  static label = "GitHub: comment on the issue or pull request";
  static description = "Adds a comment as the GitHub App. The comment is Markdown; column values in it read as plain text.";
  static settings = [
    column(["Issue", "PullRequest"]),
    { key: "body", type: "template_long", label: "Comment", required: true, placeholder: "**{Name}** is now {Status}." },
    { key: "link_row", type: "toggle", label: "Add a link to the item" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    let body = String(a.tokens.render(this.config.body || "", { escape: escapeValue }) ?? "").replaceAll("\r\n", "\n").trim();
    if (this.config.link_row) {
      const url = String(a.tokens.render("{$row.url}") ?? "").trim();
      if (/^https?:\/\//.test(url)) body = `${body}${body ? "\n\n" : ""}[Open in Plugboard](${url})`;
    }
    if (!body) throw new Invalid("Comment: empty for this item");
    if (body.length > MAX_COMMENT) body = body.slice(0, MAX_COMMENT);
    const { record, url } = await (provider as GitHub).comment(await connections.api(a.ctx, conn), spec.key, id, body);
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, record));
    return { record: record.display, comment_url: url };
  }
}

const STATES: Record<string, string> = { close: "Close", reopen: "Reopen" };
const REASONS: Record<string, string> = { completed: "Completed", not_planned: "Not planned", duplicate: "Duplicate" };

export class SetState extends RemoteAction {
  static key = "github.set_state";
  static label = "GitHub: close or reopen";
  static description = "Closes the issue or pull request (an issue with a reason), or opens it again.";
  static settings = [
    column(["Issue", "PullRequest"]),
    { key: "state", type: "select", label: "Change", options: Object.keys(STATES), labels: STATES, default: "close" },
    { key: "reason", type: "select", label: "Reason (issues)", options: Object.keys(REASONS), labels: REASONS, default: "completed" },
    { key: "duplicate_of", type: "template", label: "Duplicate of (issues)", placeholder: "#123",
      help: "With the reason Duplicate: the other issue, as #123, owner/repo#123 or its address" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const reopen = this.config.state === "reopen";
    const values: Record<string, unknown> = { state: reopen ? "open" : "closed" };
    if (!reopen && spec.key === "Issue") {
      const reason = REASONS[this.config.reason] ? String(this.config.reason) : "completed";
      values.state_reason = reason;
      if (reason === "duplicate") {
        const other = String(a.tokens.render(this.config.duplicate_of || "") ?? "").trim();
        if (!other) throw new Invalid("Duplicate of: empty for this item");
        values.duplicate_of = other;
      }
    }
    const rec = await (provider as GitHub).update(await connections.api(a.ctx, conn), spec.key, id, values);
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { record: rec.display, state: values.state, ...(values.state_reason ? { reason: values.state_reason } : {}) };
  }
}

const LABEL_ACTIONS: Record<string, string> = { add: "Add", remove: "Remove" };

export class Labels extends RemoteAction {
  static key = "github.labels";
  static label = "GitHub: add or remove labels";
  static description = "Adds labels to the issue or pull request, or removes them. Other labels stay.";
  static settings = [
    column(["Issue", "PullRequest"]),
    { key: "action", type: "select", label: "Change", options: Object.keys(LABEL_ACTIONS), labels: LABEL_ACTIONS, default: "add" },
    { key: "repo", type: "remote_choice", label: "Only in this repository (optional)", choices: "repositories", connection_key: "field_id",
      placeholder: "Any repository", help: "Records of other repositories are left alone. It also narrows the list of labels." },
    { key: "labels", type: "remote_choice", label: "Labels", required: true, choices: "labels", connection_key: "field_id", context: ["repo"],
      placeholder: "Choose a label", help: "A label of the list, or names separated by commas, or {tokens}" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const typed = String(a.tokens.render(this.config.labels || "") ?? "").trim();
    let labels = splitList(typed);
    if (!labels.length) throw new Invalid("Labels: empty for this item");
    const remove = this.config.action === "remove";
    const api = await connections.api(a.ctx, conn);
    const gh = provider as GitHub;
    const only = String(a.tokens.render(this.config.repo || "") ?? "").trim();
    let where: { repo: string } | null = null;
    if (only) {
      where = await gh.locate(api, spec.key, id);
      // By id: a repository that was renamed after the step was saved is still the same one.
      if (gh.repo(api, where.repo).node_id !== gh.repo(api, only).node_id) return { skipped: `The record is in ${where.repo}, not in ${only}` };
    }
    // A label name can hold a comma ("bug, urgent"): the whole text is one label when the repository has that label.
    if (labels.length > 1 && (await gh.hasLabel(api, (where ?? (await gh.locate(api, spec.key, id))).repo, typed))) labels = [typed];
    // A list, not joined text: each value is one label.
    const rec = await gh.update(api, spec.key, id, { [remove ? "labels_remove" : "labels_add"]: labels });
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { record: rec.display, [remove ? "removed" : "added"]: labels };
  }
}

/** In the editor's menu order. */
export const STEPS: ActionClass[] = [Comment, SetState, Labels, ...PEOPLE_STEPS];
