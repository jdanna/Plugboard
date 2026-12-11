/** GitHub steps that name people (github-integration-plan.md, section 4.12): assign people, ask people for a review,
 *  and copy the people of an issue or a pull request into a People column. A person of Plugboard is a GitHub account
 *  only through a link (services/identities.ts): "Link GitHub" in Settings → My account, or a GitHub sign-in. A person
 *  or an account without a link is named in the run's log and skipped; the step does the rest. */
import { type ActionContext, StopAutomation } from "../../automations/actions";
import type { Field, User } from "../../models";
import { Invalid } from "../../services/errors";
import * as identities from "../../services/identities";
import { RowService } from "../../services/rows";
import { RemoteAction } from "../automations";
import * as connections from "../connections";
import type { Api } from "../http";
import * as records from "../records";
import { notApplied } from "./applied";
import type { GitHub } from "./index";
import { splitList } from "./status";

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function column(entities: string[]) {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "github", entities };
}

const PEOPLE_COLUMN = { key: "people_field_id", type: "field", field_types: ["people"], label: "People column" };

/** The People column of the step (`people_field_id`) on the item's board. */
function peopleColumn(a: ActionContext, step: RemoteAction, key: string, required: boolean): Field | null {
  const id = step.config?.[key] ?? null;
  if (!id) {
    if (required) throw new Invalid("Choose a People column");
    return null;
  }
  const f = a.graph.field(id);
  if (!f || f.type !== "people" || f.board_id !== a.row.board_id) throw new Invalid("The People column no longer exists");
  return f;
}

/** The people of a People column on the item. */
function peopleIn(a: ActionContext, f: Field): string[] {
  const v = (a.row.data ?? {})[f.id];
  return Array.isArray(v) ? v.map(String) : [];
}

/** The GitHub logins of people: GitHub names each linked account by its id (`GET /user/{id}`). The stored login is
 *  never used as it is: its account may have renamed itself, and someone else may have taken the old login. A changed
 *  login is kept on the link. `missing`: the names of the people without a link, or whose account GitHub did not name. */
async function loginsOf(a: ActionContext, api: Api, provider: GitHub, userIds: string[]): Promise<{ logins: string[]; missing: string[] }> {
  const links = identities.accountsOf(a.ctx, "github", userIds);
  const logins: string[] = [];
  const missing: string[] = [];
  for (const uid of userIds) {
    const link = links.get(uid);
    if (!link) {
      missing.push(a.graph.userName(uid) || uid);
      continue;
    }
    const r = await provider.call(api, "GET", `/user/${encodeURIComponent(link.external_id)}`, { ok: [404] });
    const body = (r.jsonOr({}) ?? {}) as Record<string, any>;
    const login: string | null = r.status < 400 && String(body.id ?? "") === link.external_id && typeof body.login === "string" ? body.login : null;
    if (login && LOGIN.test(login) && login !== link.login) {
      a.ctx.db.tx(() => identities.refreshLogin(a.ctx, "github", link.external_id, login));
    }
    if (login && LOGIN.test(login)) {
      if (!logins.some((l) => l.toLowerCase() === login!.toLowerCase())) logins.push(login);
    } else missing.push(a.graph.userName(uid) || uid);
  }
  return { logins, missing };
}

/** The people that a step names: a People column of the item, and logins or `org/team` names in a template. */
function named(a: ActionContext, step: RemoteAction): { userIds: string[]; logins: string[]; teams: string[]; bad: string[] } {
  const f = peopleColumn(a, step, "people_field_id", false);
  const userIds = f ? peopleIn(a, f) : [];
  const logins: string[] = [], teams: string[] = [], bad: string[] = [];
  for (const raw of splitList(a.tokens.render(step.config.logins || ""))) {
    const name = raw.replace(/^@/, "");
    if (TEAM.test(name)) teams.push(name);
    else if (LOGIN.test(name)) logins.push(name);
    else bad.push(raw);
  }
  return { userIds, logins, teams, bad };
}

/** GitHub logins → their account ids, in one GraphQL query. A login that GitHub does not know is left out. */
async function accountIds(api: Api, provider: GitHub, logins: string[]): Promise<Map<string, string>> {
  const list = logins.slice(0, 50);
  const query = `query AccountIds(${list.map((_, i) => `$l${i}: String!`).join(", ")}) { ${list.map((_, i) => `u${i}: user(login: $l${i}) { databaseId login }`).join(" ")} }`;
  const { data } = await provider.gql(api, query, Object.fromEntries(list.map((l, i) => [`l${i}`, l])));
  const out = new Map<string, string>();
  list.forEach((l, i) => {
    const u = data?.[`u${i}`];
    if (u && (typeof u.databaseId === "number" || typeof u.databaseId === "string")) out.set(l, String(u.databaseId));
  });
  return out;
}

function unique(list: string[]): string[] {
  const seen = new Set<string>();
  return list.filter((x) => (seen.has(x.toLowerCase()) ? false : (seen.add(x.toLowerCase()), true)));
}

/** The log's part about the people who were left out. */
function skipped(missing: string[], bad: string[]): Record<string, unknown> {
  return {
    ...(missing.length ? { skipped_people: missing, skipped_reason: "No linked GitHub account (Settings → My account → Link GitHub)" } : {}),
    ...(bad.length ? { skipped_names: bad } : {}),
  };
}

export class Assign extends RemoteAction {
  static key = "github.assign";
  static label = "GitHub: assign people";
  static description = "Assigns people to the issue or pull request. Other assignees stay. People without a linked GitHub account are skipped.";
  static settings = [
    column(["Issue", "PullRequest"]),
    { ...PEOPLE_COLUMN, label: "People column (optional)", help: "The people of this column on the item, by their linked GitHub accounts" },
    { key: "logins", type: "template", label: "GitHub users (optional)", placeholder: "octocat, {Owner}", help: "Logins separated by commas, or {tokens}" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const want = named(a, this);
    const api = await connections.api(a.ctx, conn);
    const gh = provider as GitHub;
    const { logins, missing } = await loginsOf(a, api, gh, want.userIds);
    const all = unique([...logins, ...want.logins]);
    if (!all.length) throw new StopAutomation(missing.length ? `No one to assign: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no linked GitHub account` : "No one to assign for this item");
    const rec = await gh.update(api, spec.key, id, { assignees_add: all.join(", ") });
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { record: rec.display, assigned: all, ...skipped(missing, [...want.bad, ...want.teams]), ...notApplied({ assignees_add: all }, rec) };
  }
}

export class RequestReview extends RemoteAction {
  static key = "github.request_review";
  static label = "GitHub: ask for a review";
  static description = "Asks people or teams to review the pull request. People without a linked GitHub account are skipped.";
  static settings = [
    column(["PullRequest"]),
    { ...PEOPLE_COLUMN, label: "People column (optional)", help: "The people of this column on the item, by their linked GitHub accounts" },
    { key: "logins", type: "template", label: "GitHub users or teams (optional)", placeholder: "octocat, my-org/reviewers",
      help: "Logins or organization/team names separated by commas, or {tokens}" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const want = named(a, this);
    const api = await connections.api(a.ctx, conn);
    const gh = provider as GitHub;
    const { logins, missing } = await loginsOf(a, api, gh, want.userIds);
    const all = unique([...logins, ...want.logins, ...want.teams]);
    if (!all.length) throw new StopAutomation(missing.length ? `No one to ask: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no linked GitHub account` : "No one to ask for a review for this item");
    const rec = await gh.update(api, spec.key, id, { reviewers_add: all.join(", ") });
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { record: rec.display, requested: all, ...skipped(missing, want.bad) };
  }
}

const WHO: Record<string, string> = { assignees: "Assignees", author: "Author", reviewers: "Requested reviewers" };
const MODES: Record<string, string> = { replace: "Replace the column's people", add: "Add to the column's people" };

export class CopyPeople extends RemoteAction {
  static key = "github.copy_people";
  static label = "GitHub: copy people to a People column";
  static description = "Sets a People column of the item to the people of the issue or pull request, by their linked GitHub accounts. " +
    "GitHub users without a link, or who are not members of the workspace, are skipped. Changes nothing in GitHub.";
  static writes = false;
  static settings = [
    column(["Issue", "PullRequest"]),
    { key: "who", type: "select", label: "People", options: Object.keys(WHO), labels: WHO, default: "assignees" },
    { ...PEOPLE_COLUMN, required: true },
    { key: "mode", type: "select", label: "Change", options: Object.keys(MODES), labels: MODES, default: "replace" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const id = this.linkedId(a, f);
    const target = peopleColumn(a, this, "people_field_id", true)!;
    const who = WHO[this.config.who] ? String(this.config.who) : "assignees";
    if (who === "reviewers" && spec.key !== "PullRequest") throw new Invalid("Requested reviewers: only a pull request has them");
    let fields = records.getMany(a.ctx, conn.id, spec.key, [id]).get(id)?.fields ?? null;
    if (!fields) {
      const [rec] = await provider.fetch(await connections.api(a.ctx, conn), spec.key, [id]);
      if (!rec) throw new StopAutomation(`The ${spec.label ?? "record"} is gone from GitHub`);
      fields = rec.fields ?? {};
    }
    // A requested team (`org/team`) is not a person.
    const logins = unique(splitList(fields[who]).map((l) => l.replace(/^@/, "")).filter((l) => LOGIN.test(l)));
    // A link names an account by its id: GitHub gives the account of each login now (a login can change hands).
    const people = new Map<string, string>();
    if (logins.length && identities.linksOf(a.ctx, "github").length) {
      const ids = await accountIds(await connections.api(a.ctx, conn), provider as GitHub, logins);
      const byId = identities.peopleOf(a.ctx, "github", { ids: [...ids.values()] });
      for (const [login, accountId] of ids) {
        const uid = byId.get(accountId);
        if (uid) people.set(login.toLowerCase(), uid);
      }
    }
    a.graph.workspaceUsers(a.board.workspace_id);
    const members = a.graph.loadedMembers(a.board.workspace_id, true);
    const found: string[] = [];
    const missing: string[] = [];
    for (const login of logins) {
      const uid = people.get(login.toLowerCase());
      const user: User | undefined = uid ? members.get(uid) : undefined;
      if (user) {
        if (!found.includes(user.id)) found.push(user.id);
      } else missing.push(login);
    }
    const value = this.config.mode === "add" ? [...new Set([...peopleIn(a, target), ...found])] : found;
    a.ctx.db.tx(() => new RowService(a.ctx, a.actor).update(a.row, { [target.id]: value.length ? value : null }));
    return {
      record: fields.number ? `#${fields.number}` : id, copied: found.map((u) => a.graph.userName(u)),
      ...(missing.length ? { skipped_people: missing, skipped_reason: "No linked Plugboard person in this workspace" } : {}),
    };
  }
}

export const PEOPLE_STEPS = [Assign, RequestReview, CopyPeople];
